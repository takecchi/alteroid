import { VACUUM_FULL_TABLES, type VacuumFullResult } from '@alteroid/core';
import pg from 'pg';
import { afterEach, describe, expect, it } from 'vitest';

import { createPgStores } from './index.js';
import { openPgVacuumSession, PgVacuumFullStore, runVacuumFullOnBoot } from './vacuum-full.js';
import {
  createMigratedTestDb,
  realPostgresUrl,
  type TestDbHandle,
} from './test-db.test-support.js';

// 実物の PostgreSQL でだけ測れる: ロック待ちは接続が2本要る（PGlite は1本）。専用の接続の `SET lock_timeout` と `VACUUM` が同じ接続を通ることも、実物の接続でだけ確かめられる。

const handles: TestDbHandle[] = [];
const holders: pg.Client[] = [];
afterEach(async () => {
  for (const holder of holders.splice(0)) await holder.end().catch(() => undefined);
  for (const handle of handles.splice(0)) await handle.close();
});

const GB = 1e9;
const MARK = {
  tables: [...VACUUM_FULL_TABLES],
  availableBytes: 100 * GB,
  requestedBy: '実行環境の持ち主による操作',
  requestedAt: '2026-12-17T00:00:00.000Z',
};

async function freshDb() {
  const created = await createMigratedTestDb();
  handles.push(created.client);
  const url = created.client.connectionUrl;
  if (url === undefined) throw new Error('実物の PostgreSQL の URL が無い');
  return { ...created, url };
}

describe.skipIf(realPostgresUrl() === undefined)(
  '起動の途中の VACUUM FULL（実物の PostgreSQL）',
  () => {
    it('⭐ 別の接続が表を ACCESS EXCLUSIVE で握っていても、ロック待ちの上限で切れて飛ばし、残りの表は縮む', async () => {
      const { db, client, url } = await freshDb();
      await client.exec(
        `insert into archive (id, session_id, at, body) select 'a' || g, 's', now(), repeat('x', 400) from generate_series(1, 3000) g`,
      );
      await client.exec(`delete from archive where id not like '%0'`);
      await new PgVacuumFullStore(db).request(MARK);

      const holder = new pg.Client({ connectionString: url });
      holders.push(holder);
      await holder.connect();
      await holder.query('begin');
      // archive は SHARE（大きさの測りは通り、VACUUM FULL の ACCESS EXCLUSIVE だけが待たされる）、session_entries は ACCESS EXCLUSIVE（測りの段で待たされる）
      await holder.query('lock table archive in share mode');
      await holder.query('lock table session_entries in access exclusive mode');

      const result = await runVacuumFullOnBoot(db, {
        openSession: openPgVacuumSession(url),
        lockTimeoutMs: 300,
        warn: () => undefined,
      });
      const byTable = Object.fromEntries((result?.outcomes ?? []).map((o) => [o.table, o]));
      expect(byTable.archive).toMatchObject({ state: 'skipped', reason: 'lock_timeout' });
      expect(byTable.archive?.beforeBytes).toBeGreaterThan(0);
      expect(byTable.archive?.ms).toBeLessThan(5_000);
      expect(byTable.session_entries).toMatchObject({ state: 'skipped', reason: 'lock_timeout' });
      expect(byTable.journal?.state).toBe('vacuumed');

      // 握りを外せば、次の印で縮む（飛ばした表が壊れていない）
      await holder.query('rollback');
      const store = new PgVacuumFullStore(db);
      const sizeOf = async () =>
        Number(
          (await client.query<{ n: string }>(`select pg_total_relation_size('archive') as n`))
            .rows[0]?.n,
        );
      const bloated = await sizeOf();
      // 同じクラスタで別の試験が開けている長いトランザクションが、消した行の回収を止めることがある（別の DB のものでも止まる）。止まっている間は縮まないので、縮むまで打ち直す
      let retry: VacuumFullResult | null = null;
      for (let attempt = 0; attempt < 40 && (await sizeOf()) > bloated * 0.5; attempt += 1) {
        await store.request({ ...MARK, tables: ['archive'] });
        retry = await runVacuumFullOnBoot(db, { openSession: openPgVacuumSession(url) });
        await client.exec('select pg_sleep(0.25)');
      }
      expect(retry?.outcomes[0]).toMatchObject({ table: 'archive', state: 'vacuumed' });
      expect(await sizeOf()).toBeLessThan(bloated * 0.5);
    }, 120_000);

    it('⭐ createPgStores は migrate の直後に印を読んで打ち、印を下ろし、結果を呼び手へ1度だけ渡す', async () => {
      const { db, client, url } = await freshDb();
      await client.exec(
        `insert into archive (id, session_id, at, body) select 'a' || g, 's', now(), repeat('x', 400) from generate_series(1, 3000) g`,
      );
      await client.exec(`delete from archive where id not like '%0'`);
      await new PgVacuumFullStore(db).request({ ...MARK, tables: ['archive'] });

      const results: VacuumFullResult[] = [];
      const stores = await createPgStores({
        url,
        onVacuumFull: (result) => results.push(result),
        onError: () => undefined,
      });
      try {
        expect(results).toHaveLength(1);
        expect(results[0]?.outcomes[0]).toMatchObject({ table: 'archive', state: 'vacuumed' });
        const state = await new PgVacuumFullStore(stores.db).read();
        expect(state.mark).toBeNull();
        expect(state.lastResult).toEqual(results[0]);
      } finally {
        await stores.close();
      }

      // 次の起動では打たない
      const again: VacuumFullResult[] = [];
      const second = await createPgStores({
        url,
        onVacuumFull: (result) => again.push(result),
        onError: () => undefined,
      });
      await second.close();
      expect(again).toEqual([]);
    }, 120_000);
  },
);
