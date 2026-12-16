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

describe('PgSessionStore.sessionFootprints() — 本文を読まずにセッションごとの大きさを数える', () => {
  it('主と子（subpath）の行を1つの鍵にまとめ、別の鍵とは混ぜない', async () => {
    await seed();

    const footprints = await stores.sessionStore.sessionFootprints();

    const byKey = new Map(footprints.map((fp) => [`${fp.projectKey}/${fp.sessionId}`, fp]));
    expect(byKey.get('proj-1/sess-1')?.rows).toBe(3);
    expect(byKey.get('proj-1/sess-2')?.rows).toBe(1);
    expect(byKey.get('proj-1/sess-1')?.bytes).toBeGreaterThan(0);
    // 索引（`sessions`）は主と子で別の行だが、時刻は鍵ごとの最新に1つへまとまる
    expect(byKey.get('proj-1/sess-1')?.updatedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    expect(footprints).toHaveLength(2);
  });

  it('行が無ければ空', async () => {
    expect(await stores.sessionStore.sessionFootprints()).toEqual([]);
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
