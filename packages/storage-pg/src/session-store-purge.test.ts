import { and, eq } from 'drizzle-orm';
import { beforeEach, describe, expect, it } from 'vitest';

import type { Db } from './db.js';
import { createPgStoresFromDb, type PgStores } from './index.js';
import { sessionEntries, sessions } from './schema.js';
import { createMigratedTestDb, type TestDbHandle } from './test-db.test-support.js';

let client: TestDbHandle;
let db: Db;
let stores: PgStores;

const KEY = { projectKey: 'proj-1', sessionId: 'sess-1' };
const OTHER = { projectKey: 'proj-1', sessionId: 'sess-2' };

beforeEach(async () => {
  ({ client, db } = await createMigratedTestDb());
  stores = createPgStoresFromDb(db);
});

async function seed(): Promise<void> {
  await stores.sessionStore.append(KEY, [
    { type: 'user', uuid: 'main-1', text: 'a' },
    { type: 'assistant', uuid: 'main-2', text: 'b' },
  ]);
  await stores.sessionStore.append({ ...KEY, subpath: 'subagents/agent-1' }, [
    { type: 'user', uuid: 'sub-1', text: 'c' },
  ]);
  await stores.sessionStore.append(OTHER, [{ type: 'user', uuid: 'other-1', text: 'd' }]);
}

describe('PgSessionStore.sessionPresence() — 渡した鍵のうち生ログが残っている鍵と索引の時刻を引く', () => {
  it('渡した鍵だけを返し、渡していない鍵は行があっても返さない', async () => {
    await seed();

    const presence = await stores.sessionStore.sessionPresence([KEY]);

    expect(presence).toHaveLength(1);
    expect(presence[0]).toMatchObject({ projectKey: 'proj-1', sessionId: 'sess-1' });
    // 索引（`sessions`）は主と子で別の行だが、時刻は鍵ごとの最新に1つへまとまる
    expect(presence[0]?.updatedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
  });

  it('索引の時刻は主と子のうち最新の行のもの', async () => {
    await seed();
    await db
      .update(sessions)
      .set({ updatedAt: new Date('2026-01-01T00:00:00.000Z') })
      .where(and(eq(sessions.sessionId, 'sess-1'), eq(sessions.subpath, '')));
    await db
      .update(sessions)
      .set({ updatedAt: new Date('2026-02-01T00:00:00.000Z') })
      .where(and(eq(sessions.sessionId, 'sess-1'), eq(sessions.subpath, 'subagents/agent-1')));

    const [row] = await stores.sessionStore.sessionPresence([KEY]);

    expect(row?.updatedAt).toBe('2026-02-01T00:00:00.000Z');
  });

  it('行の無い鍵・NUL を含む鍵は返さず、同じ鍵を重ねて渡しても1行', async () => {
    await seed();

    const presence = await stores.sessionStore.sessionPresence([
      KEY,
      KEY,
      OTHER,
      { projectKey: 'proj-1', sessionId: 'never-written' },
      { projectKey: 'proj-1', sessionId: 'sess\u00001' },
    ]);

    expect(presence.map((row) => row.sessionId).sort()).toEqual(['sess-1', 'sess-2']);
  });

  it('索引（sessions）の行が無くても、生ログが残っていれば時刻 null で返す', async () => {
    await seed();
    await db.delete(sessions).where(eq(sessions.sessionId, 'sess-2'));

    expect(await stores.sessionStore.sessionPresence([OTHER])).toEqual([
      { projectKey: 'proj-1', sessionId: 'sess-2', updatedAt: null },
    ]);
  });

  it('1文の束（500鍵）を越える数の鍵を渡しても、束の境の向こうの鍵を落とさない', async () => {
    await seed();
    const filler = Array.from({ length: 1_000 }, (_, i) => ({
      projectKey: 'proj-1',
      sessionId: `missing-${i}`,
    }));

    const presence = await stores.sessionStore.sessionPresence([...filler, KEY, OTHER]);

    expect(presence.map((row) => row.sessionId).sort()).toEqual(['sess-1', 'sess-2']);
  });

  it('鍵を渡さなければ空', async () => {
    await seed();
    expect(await stores.sessionStore.sessionPresence([])).toEqual([]);
  });
});

describe('PgSessionStore.sessionFootprint() — 本文を読まずに1つの鍵の大きさを数える', () => {
  it('主と子（subpath）の行を1つの鍵にまとめ、別の鍵とは混ぜない', async () => {
    await seed();

    const main = await stores.sessionStore.sessionFootprint(KEY);
    const other = await stores.sessionStore.sessionFootprint(OTHER);

    expect(main.rows).toBe(3);
    expect(main.bytes).toBeGreaterThan(0);
    expect(other.rows).toBe(1);
  });

  it('行が無ければ 0 行・0 バイト', async () => {
    expect(await stores.sessionStore.sessionFootprint(KEY)).toEqual({ rows: 0, bytes: 0 });
  });
});

describe('PgSessionStore.purgeSession() — 主と子の全行と索引を1つのトランザクションで消す', () => {
  it('主・子・索引の全部が消え、別のセッションは残る', async () => {
    await seed();

    const purged = await stores.sessionStore.purgeSession(KEY);

    expect(purged).toEqual({ rows: 3, sessions: 2 });
    const remaining = await db.select().from(sessionEntries);
    expect(remaining.map((row) => row.uuid)).toEqual(['other-1']);
    expect((await db.select().from(sessions)).map((row) => row.sessionId)).toEqual(['sess-2']);
    expect(await stores.sessionStore.load(KEY)).toBeNull();
    expect(await stores.sessionStore.load({ ...KEY, subpath: 'subagents/agent-1' })).toBeNull();
  });

  it('無い鍵は何も消さず 0 を返す（2回目も同じ）', async () => {
    await seed();
    await stores.sessionStore.purgeSession(KEY);

    expect(await stores.sessionStore.purgeSession(KEY)).toEqual({ rows: 0, sessions: 0 });
    expect(await db.select().from(sessionEntries)).toHaveLength(1);
  });

  it('索引の DELETE が失敗したら、主と子の DELETE もロールバックされる（半端な状態を残さない）', async () => {
    await seed();
    await client.exec(`
      CREATE OR REPLACE FUNCTION forbid_sessions_delete() RETURNS trigger AS $$
      BEGIN
        RAISE EXCEPTION 'forbid_sessions_delete: 仕込んだ失敗';
      END;
      $$ LANGUAGE plpgsql;
    `);
    await client.exec(`
      CREATE TRIGGER sessions_forbid_delete
        BEFORE DELETE ON sessions
        FOR EACH ROW
        EXECUTE FUNCTION forbid_sessions_delete();
    `);

    await expect(stores.sessionStore.purgeSession(KEY)).rejects.toThrow(
      /Failed query: delete from "sessions"/,
    );

    const remaining = await db.select().from(sessionEntries);
    expect(remaining.map((row) => row.uuid).sort()).toEqual([
      'main-1',
      'main-2',
      'other-1',
      'sub-1',
    ]);
  });

  it('NUL を含む鍵は何もしない', async () => {
    await seed();

    expect(
      await stores.sessionStore.purgeSession({ projectKey: 'proj\u0000-1', sessionId: 'sess-1' }),
    ).toEqual({ rows: 0, sessions: 0 });
    expect(await db.select().from(sessionEntries)).toHaveLength(4);
  });
});
