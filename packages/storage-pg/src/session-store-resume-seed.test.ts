import { randomBytes } from 'node:crypto';

import { SKIP_PRECOMPACT_THRESHOLD_BYTES, selectResumeSeed } from '@alteroid/core';
import type { SessionStoreEntry } from '@anthropic-ai/claude-agent-sdk';
import { sql } from 'drizzle-orm';
import { beforeEach, describe, expect, it } from 'vitest';

import type { Db } from './db.js';
import { rowsOf } from './db.js';
import { createPgStoresFromDb, type PgStores } from './index.js';
import { createMigratedTestDb } from './test-db.test-support.js';

let db: Db;
let stores: PgStores;

const KEY = { projectKey: 'proj-seed', sessionId: 'sess-seed' };

beforeEach(async () => {
  ({ db } = await createMigratedTestDb());
  stores = createPgStoresFromDb(db);
});

const pad = 'x'.repeat(20_000);

function chainRow(id: string): SessionStoreEntry {
  return { type: 'user', uuid: id, parentUuid: 'p', message: { content: `${id} ${pad}` } };
}

const boundary: SessionStoreEntry = {
  type: 'system',
  subtype: 'compact_boundary',
  uuid: 'boundary',
  parentUuid: null,
};
const title: SessionStoreEntry = { type: 'custom-title', customTitle: 'T' };

/** 閾値を超える並び: 会話 → 鎖に乗らない行 → 会話 → 境目 → 要約後の会話。 */
function bigTranscript(): SessionStoreEntry[] {
  const before = Array.from({ length: 270 }, (_, i) => chainRow(`pre-${String(i)}`));
  return [
    ...before.slice(0, 2),
    title,
    ...before.slice(2),
    boundary,
    chainRow('after-0'),
    chainRow('after-1'),
  ];
}

async function kindsOf(): Promise<{ kind: string | null; line_bytes: number | null }[]> {
  const result = await db.execute(sql`select kind, line_bytes from session_entries order by seq`);
  return rowsOf(result) as { kind: string | null; line_bytes: number | null }[];
}

describe('PgSessionStore の resume 用の読み出し', () => {
  it('append は新しい行に kind と line_bytes を必ず入れる', async () => {
    await stores.sessionStore.append(KEY, [chainRow('a'), title, boundary]);
    const rows = await kindsOf();
    expect(rows.map((row) => row.kind)).toEqual(['chain', 'nonchain', 'boundary']);
    expect(rows.every((row) => typeof row.line_bytes === 'number' && row.line_bytes > 0)).toBe(
      true,
    );
  });

  it('未判定の行が在るあいだは、閾値を超えていても全件を返す', async () => {
    await stores.sessionStore.append(KEY, bigTranscript());
    await db.execute(sql`update session_entries set kind = null, line_bytes = null where seq = 1`);
    const seed = await stores.sessionStore.loadForResume(KEY);
    expect(seed?.reduced).toBe(false);
    expect(seed?.reason).toBe('unclassified-rows');
    expect(seed?.entries).toHaveLength(bigTranscript().length);
  });

  it('埋め直しの後は減らし、結果は同じ並びに純粋関数を掛けたものと一致する。load() は全件のまま', async () => {
    const entries = bigTranscript();
    await stores.sessionStore.append(KEY, entries);
    // 既存の行（列が無かった頃に積んだ行）を再現する
    await db.execute(sql`update session_entries set kind = null, line_bytes = null`);

    const result = await stores.sessionStore.backfillKinds({ batchRows: 50 });
    expect(result).toEqual({ updated: entries.length, batches: 6, aborted: false });
    expect((await kindsOf()).every((row) => row.kind !== null && row.line_bytes !== null)).toBe(
      true,
    );

    const all = await stores.sessionStore.load(KEY);
    expect(all).toHaveLength(entries.length);
    const seed = await stores.sessionStore.loadForResume(KEY);
    expect(seed?.reduced).toBe(true);
    expect(seed?.reason).toBe('after-last-boundary');
    expect(seed?.entries).toEqual(selectResumeSeed(all ?? []));
    expect(seed?.entries.length).toBeLessThan(entries.length);
    expect(seed?.totalBytes).toBeGreaterThan(SKIP_PRECOMPACT_THRESHOLD_BYTES);
    expect(seed?.sentBytes).toBeLessThan(seed?.totalBytes ?? 0);
  });

  it('閾値以下なら、全件を返す', async () => {
    await stores.sessionStore.append(KEY, [chainRow('a'), boundary, chainRow('b')]);
    const seed = await stores.sessionStore.loadForResume(KEY);
    expect(seed?.reduced).toBe(false);
    expect(seed?.reason).toBe('under-threshold');
  });

  it('閾値を超えていても境目が無ければ、全件を返す', async () => {
    const noBoundary = bigTranscript().filter((entry) => entry.uuid !== 'boundary');
    await stores.sessionStore.append(KEY, noBoundary);
    const seed = await stores.sessionStore.loadForResume(KEY);
    expect(seed?.reduced).toBe(false);
    expect(seed?.reason).toBe('no-boundary');
    expect(seed?.entries).toHaveLength(noBoundary.length);
  });

  it('作業者の記録（subpath が空でない）は数えない', async () => {
    await stores.sessionStore.append(KEY, [chainRow('main')]);
    await stores.sessionStore.append({ ...KEY, subpath: 'subagents/agent-1' }, bigTranscript());
    const seed = await stores.sessionStore.loadForResume(KEY);
    expect(seed?.entries).toHaveLength(1);
  });

  it('束は行数に加えて大きさの予算でも締まる（大きな行が混ざると束が分かれる。予算を超える1行は単独の束）', async () => {
    // 圧縮されない中身にする: `pg_column_size` は圧縮後の大きさなので、同じ字の繰り返しでは大きさが見えない
    const heavy = (id: string, bytes: number): SessionStoreEntry => ({
      type: 'user',
      uuid: id,
      parentUuid: 'p',
      message: { content: randomBytes(bytes / 2).toString('hex') },
    });
    const entries = [heavy('a', 4_000), heavy('b', 4_000), heavy('big', 60_000), heavy('c', 4_000)];
    await stores.sessionStore.append(KEY, entries);
    await db.execute(sql`update session_entries set kind = null, line_bytes = null`);
    // 予算 20KB: 行数の上限（200）では1束に収まるが、a+b / big（単独）/ c の3束に分かれる
    const result = await stores.sessionStore.backfillKinds({ batchBytes: 20_000 });
    expect(result).toEqual({ updated: entries.length, batches: 3, aborted: false });
    expect((await kindsOf()).every((row) => row.kind !== null)).toBe(true);

    // 対照: 予算が十分なら1束
    await db.execute(sql`update session_entries set kind = null, line_bytes = null`);
    const single = await stores.sessionStore.backfillKinds({ batchBytes: 1_000_000_000 });
    expect(single.batches).toBe(1);
  });

  it('打ち切りの signal が立てば、埋め直しは止まる', async () => {
    await stores.sessionStore.append(KEY, [chainRow('a'), chainRow('b')]);
    await db.execute(sql`update session_entries set kind = null, line_bytes = null`);
    const controller = new AbortController();
    controller.abort();
    const result = await stores.sessionStore.backfillKinds({ signal: controller.signal });
    expect(result).toEqual({ updated: 0, batches: 0, aborted: true });
  });
});
