import { VACUUM_FULL_TABLES, type VacuumFullMark, type VacuumFullResult } from '@alteroid/core';
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { Db } from './db.js';
import { daemonState } from './schema.js';
import { createMigratedTestDb, type TestDbHandle } from './test-db.test-support.js';
import {
  PgVacuumFullStore,
  runVacuumFullOnBoot,
  VACUUM_FULL_LAST_RESULT_KEY,
  VACUUM_FULL_MARK_KEY,
  type OpenVacuumSession,
} from './vacuum-full.js';

// 人間が立てた印に従って、起動の途中で VACUUM FULL を1回だけ打つ

let client: TestDbHandle;
let db: Db;
let store: PgVacuumFullStore;

beforeEach(async () => {
  ({ client, db } = await createMigratedTestDb());
  store = new PgVacuumFullStore(db);
});

afterEach(async () => {
  await client.close();
});

const GB = 1e9;

function mark(over: Partial<VacuumFullMark> = {}): VacuumFullMark {
  return {
    tables: [...VACUUM_FULL_TABLES],
    availableBytes: 100 * GB,
    requestedBy: '実行環境の持ち主による操作',
    requestedAt: '2026-12-17T00:00:00.000Z',
    ...over,
  };
}

// 本物の接続を使わず、打たれた文を記録する。接続（セッション）ごとに文を分けて持つ
function recordingSessions(failures: Record<string, unknown> = {}) {
  const sessions: string[][] = [];
  const open: OpenVacuumSession = () => {
    const statements: string[] = [];
    sessions.push(statements);
    return Promise.resolve({
      exec: (statement: string) => {
        statements.push(statement);
        const table = /^VACUUM \(FULL, ANALYZE\) (\w+)$/.exec(statement)?.[1];
        if (table !== undefined && table in failures) return Promise.reject(failures[table]);
        return Promise.resolve();
      },
      close: () => Promise.resolve(),
    });
  };
  return { open, sessions };
}

// 本物の VACUUM を打つ接続。PGlite は接続が1本なので同じ接続へ流す。実物の PostgreSQL は別の接続を張る
function realSessions(): OpenVacuumSession {
  return () =>
    Promise.resolve({
      exec: (statement: string) => client.exec(statement),
      close: () => Promise.resolve(),
    });
}

async function bloat(table: 'journal' | 'archive' | 'session_entries', rows: number) {
  if (table === 'journal') {
    await client.exec(
      `insert into journal (id, at, type, entry) select 'j' || g, now(), 'decision', jsonb_build_object('pad', repeat('x', 400)) from generate_series(1, ${String(rows)}) g`,
    );
    await client.exec('delete from journal where seq % 10 <> 0');
  } else if (table === 'archive') {
    await client.exec(
      `insert into archive (id, session_id, at, body) select 'a' || g, 's', now(), repeat('x', 400) from generate_series(1, ${String(rows)}) g`,
    );
    await client.exec(`delete from archive where id not like '%0'`);
  } else {
    await client.exec(
      `insert into session_entries (project_key, session_id, entry) select 'p', 's', jsonb_build_object('pad', repeat('x', 400)) from generate_series(1, ${String(rows)}) g`,
    );
    await client.exec('delete from session_entries where seq % 10 <> 0');
  }
}

async function markRow(): Promise<string | undefined> {
  const rows = await db
    .select({ value: daemonState.value })
    .from(daemonState)
    .where(eq(daemonState.key, VACUUM_FULL_MARK_KEY));
  return rows[0]?.value ?? undefined;
}

describe('起動の途中の VACUUM FULL', () => {
  it('印が無ければ何もしない（接続も開かない・結果も書かない）', async () => {
    const { open, sessions } = recordingSessions();
    expect(await runVacuumFullOnBoot(db, { openSession: open })).toBeNull();
    expect(sessions).toEqual([]);
    expect((await store.read()).lastResult).toBeNull();
  });

  it('印は1回で下りる: 打つ前に消えているので、打つ途中で失敗しても次の起動では打たない', async () => {
    await store.request(mark());
    const { open, sessions } = recordingSessions();
    const failing: OpenVacuumSession = () => {
      throw new Error('接続を開けない');
    };
    // 接続すら開けなくても投げず、印は既に下りている
    const first = await runVacuumFullOnBoot(db, { openSession: failing, warn: () => undefined });
    expect(first?.outcomes.every((outcome) => outcome.state === 'skipped')).toBe(true);
    expect(await markRow()).toBeUndefined();
    expect((await store.read()).mark).toBeNull();

    expect(await runVacuumFullOnBoot(db, { openSession: open })).toBeNull();
    expect(sessions).toEqual([]);
  });

  it('同時に2つの起動が印を見ても、印を消せた1つだけが打つ', async () => {
    await store.request(mark());
    const { open, sessions } = recordingSessions();
    const results = await Promise.all([
      runVacuumFullOnBoot(db, { openSession: open }),
      runVacuumFullOnBoot(db, { openSession: open }),
    ]);
    expect(results.filter((result) => result !== null)).toHaveLength(1);
    // 表ごとに1接続: 2回打たれていれば 6 本になる
    expect(sessions).toHaveLength(VACUUM_FULL_TABLES.length);
  });

  it('空き容量の無い印・許可していない表を含む印は、印として入らない', async () => {
    const noSpace = { ...mark() } as Partial<VacuumFullMark>;
    delete noSpace.availableBytes;
    await expect(store.request(noSpace as VacuumFullMark)).rejects.toThrow('印が不正');
    await expect(store.request(mark({ availableBytes: 0 }))).rejects.toThrow('印が不正');
    await expect(
      store.request(mark({ tables: ['journal; drop table memory'] as unknown as never })),
    ).rejects.toThrow('印が不正');
    await expect(store.request(mark({ tables: [] }))).rejects.toThrow('印が不正');
    expect(await markRow()).toBeUndefined();
  });

  it('器へ直に入った空き不明の印は、打たずに印だけ下ろす', async () => {
    await client.exec(
      `insert into daemon_state (key, value) values ('${VACUUM_FULL_MARK_KEY}', '{"tables":["journal"],"requestedBy":"x","requestedAt":"y"}')`,
    );
    const { open, sessions } = recordingSessions();
    const lines: string[] = [];
    expect(
      await runVacuumFullOnBoot(db, { openSession: open, warn: (line) => lines.push(line) }),
    ).toBeNull();
    expect(sessions).toEqual([]);
    expect(await markRow()).toBeUndefined();
    expect(lines.join('')).toContain('印が不正');
  });

  it('印を読み戻せる（立てた人・時刻・空き容量・表）。同じ口で下ろせて、下ろすものが無ければ false', async () => {
    await store.request(mark({ tables: ['archive'], availableBytes: 5 * GB }));
    expect((await store.read()).mark).toEqual(
      mark({ tables: ['archive'], availableBytes: 5 * GB }),
    );
    expect(await store.cancel()).toBe(true);
    expect((await store.read()).mark).toBeNull();
    expect(await store.cancel()).toBe(false);
  });

  it('⭐ 空き不足の表は打たずに飛ばし、理由が最後の結果に残る', async () => {
    await bloat('journal', 2000);
    await store.request(mark({ availableBytes: 1 }));
    const { open, sessions } = recordingSessions();
    const result = await runVacuumFullOnBoot(db, { openSession: open });
    expect(sessions).toEqual([]);
    expect(result?.outcomes.map((o) => [o.table, o.state, o.reason])).toEqual(
      expect.arrayContaining(
        VACUUM_FULL_TABLES.map((table) => [table, 'skipped', 'insufficient_space']),
      ),
    );
    for (const outcome of result?.outcomes ?? []) {
      expect(outcome.beforeBytes).toBeGreaterThan(0);
      expect(outcome.afterBytes).toBeNull();
    }
    expect((await store.read()).lastResult).toEqual(result);
  });

  it('入れられた空き容量が表の大きさと同じなら打つ（以上で足りる）。1バイト足りなければ飛ばす', async () => {
    await store.request(mark({ tables: ['archive'], availableBytes: 1 }));
    const probe = await runVacuumFullOnBoot(db, { openSession: recordingSessions().open });
    const size = probe?.outcomes[0]?.beforeBytes ?? 0;
    expect(size).toBeGreaterThan(0);

    await store.request(mark({ tables: ['archive'], availableBytes: size - 1 }));
    const short = recordingSessions();
    const shortResult = await runVacuumFullOnBoot(db, { openSession: short.open });
    expect(shortResult?.outcomes[0]?.reason).toBe('insufficient_space');
    expect(short.sessions).toEqual([]);

    await store.request(mark({ tables: ['archive'], availableBytes: size }));
    const enough = recordingSessions();
    const enoughResult = await runVacuumFullOnBoot(db, { openSession: enough.open });
    expect(enoughResult?.outcomes[0]?.state).toBe('vacuumed');
    expect(enough.sessions).toHaveLength(1);
  });

  it('⭐ 小さい表から順に、表ごとの接続で lock_timeout 30 秒を SET してから VACUUM (FULL, ANALYZE) を打つ', async () => {
    await bloat('journal', 3000);
    await bloat('archive', 1000);
    await store.request(mark());
    const { open, sessions } = recordingSessions();
    const result = await runVacuumFullOnBoot(db, { openSession: open });
    const bySize = [...(result?.outcomes ?? [])].sort(
      (a, b) => (a.beforeBytes ?? 0) - (b.beforeBytes ?? 0),
    );
    expect(result?.outcomes.map((o) => o.table)).toEqual(bySize.map((o) => o.table));
    expect(result?.outcomes.at(-1)?.table).toBe('journal');
    expect(sessions.map((statements) => statements[0])).toEqual(
      sessions.map(() => 'SET lock_timeout = 30000'),
    );
    expect(sessions.map((statements) => statements.at(-1))).toEqual(
      (result?.outcomes ?? []).map((o) => `VACUUM (FULL, ANALYZE) ${o.table}`),
    );
  });

  it('⭐ 失敗した表・ロック待ちが切れた表は飛ばして、残りの表へ進む（投げない）', async () => {
    await store.request(mark());
    const lockTimeout = Object.assign(new Error('canceling statement due to lock timeout'), {
      code: '55P03',
    });
    const { open } = recordingSessions({
      archive: lockTimeout,
      journal: new Error('disk full'),
    });
    const result = await runVacuumFullOnBoot(db, { openSession: open });
    const byTable = Object.fromEntries((result?.outcomes ?? []).map((o) => [o.table, o]));
    expect(byTable.archive).toMatchObject({ state: 'skipped', reason: 'lock_timeout' });
    expect(byTable.journal).toMatchObject({
      state: 'skipped',
      reason: 'failed',
      detail: expect.stringContaining('disk full') as unknown,
    });
    expect(byTable.session_entries).toMatchObject({ state: 'vacuumed' });
    expect((await store.read()).lastResult).toEqual(result);
  });

  it('⭐ 実際に VACUUM FULL が走って、消した後に残った空きが縮む', async () => {
    await bloat('journal', 4000);
    await bloat('archive', 2000);
    await bloat('session_entries', 2000);
    const before = await client.query<{ n: string }>('select count(*) as n from journal');
    const sizes = async () =>
      Object.fromEntries(
        await Promise.all(
          VACUUM_FULL_TABLES.map(async (table) => {
            const row = await client.query<{ n: string }>(
              `select pg_total_relation_size('${table}') as n`,
            );
            return [table, Number(row.rows[0]?.n)] as const;
          }),
        ),
      );
    const bloated = await sizes();
    // 同じクラスタで別の試験が開けている長いトランザクションが、消した行の回収を止めることがある（別の DB のものでも止まる。実物の PostgreSQL）。止まっている間は縮まないので、縮むまで打ち直す
    let result: VacuumFullResult | null = null;
    for (let attempt = 0; attempt < 40; attempt += 1) {
      await store.request(mark());
      result = await runVacuumFullOnBoot(db, { openSession: realSessions() });
      const now = await sizes();
      if (VACUUM_FULL_TABLES.every((table) => now[table]! < bloated[table]! * 0.5)) break;
      await client.exec('select pg_sleep(0.25)');
    }
    expect(result?.outcomes).toHaveLength(3);
    const now = await sizes();
    for (const outcome of result?.outcomes ?? []) {
      expect(outcome.state, outcome.table).toBe('vacuumed');
      expect(outcome.afterBytes, outcome.table).toBe(now[outcome.table]);
      expect(now[outcome.table]!, outcome.table).toBeLessThan(bloated[outcome.table]! * 0.5);
    }
    // 残した行は消えていない
    const after = await client.query<{ n: string }>('select count(*) as n from journal');
    expect(Number(after.rows[0]?.n)).toBe(Number(before.rows[0]?.n));
  }, 60_000);

  it('結果は「最後の結果」として読め、次の印を立てても残る。印が下りた後の読みでは mark は null', async () => {
    await store.request(mark({ tables: ['archive'] }));
    const result = await runVacuumFullOnBoot(db, { openSession: recordingSessions().open });
    const raw = await client.query<{ value: string }>(
      `select value from daemon_state where key = '${VACUUM_FULL_LAST_RESULT_KEY}'`,
    );
    expect(JSON.parse(raw.rows[0]?.value ?? 'null')).toEqual(result);
    await store.request(mark({ tables: ['journal'] }));
    const state = await store.read();
    expect(state.mark?.tables).toEqual(['journal']);
    expect(state.lastResult).toEqual(result);
  });
});
