import { describe, expect, it } from 'vitest';

import type { Db } from './db.js';
import { createPgStoresFromDb } from './index.js';
import { currentPgQueryTimeoutMs, PG_LONG_QUERY_TIMEOUT_MS } from './pg-timeouts.js';

// 問い合わせを打った時点で掛かっている期限だけを記録し、打った問い合わせは失敗させる偽の器
function recordingDb(): { db: Db; seen: (number | undefined)[] } {
  const seen: (number | undefined)[] = [];
  const record = () => {
    seen.push(currentPgQueryTimeoutMs());
    return Promise.reject(new Error('偽の器'));
  };
  const db = new Proxy(
    {},
    {
      get: (_target, property) =>
        property === 'transaction' || property === 'execute' ? record : undefined,
    },
  ) as unknown as Db;
  return { db, seen };
}

describe('日誌の保持期間の口は、長い期限で打つ', () => {
  // 既定の 30 秒で切ると、期限を過ぎた行を数十万行なめる走行（最初の on の走行は特に）が毎日同じ所で落ち、1行も消せないまま止まるため
  it.each([
    [
      'retentionStats',
      (j: ReturnType<typeof createPgStoresFromDb>['journal']) =>
        j.retentionStats('tool_use', new Date(), 100),
    ],
    [
      'retentionThroughAt',
      (j: ReturnType<typeof createPgStoresFromDb>['journal']) =>
        j.retentionThroughAt('tool_use', new Date(), 100),
    ],
    [
      'toolUseCounts',
      (j: ReturnType<typeof createPgStoresFromDb>['journal']) =>
        j.toolUseCounts(null, new Date().toISOString(), new Date()),
    ],
    [
      'pruneRetentionBatch',
      (j: ReturnType<typeof createPgStoresFromDb>['journal']) =>
        j.pruneRetentionBatch('tool_use', new Date(), new Date().toISOString(), 100),
    ],
  ] as const)('%s', async (_name, call) => {
    const { db, seen } = recordingDb();
    const { journal } = createPgStoresFromDb(db);
    await expect(call(journal)).rejects.toThrow('偽の器');
    expect(seen.length).toBeGreaterThan(0);
    expect(seen.every((ms) => ms === PG_LONG_QUERY_TIMEOUT_MS)).toBe(true);
  });
});
