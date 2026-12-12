import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { verifyJournalStoreRetentionContract } from './journal-retention-contract.js';
import { isJournalRetentionTarget, JOURNAL_RETENTION_CLASSES } from './journal-retention.js';
import type { JournalEntry } from './schema.js';
import { createMemoryStores } from './testing.js';

const setNow = (iso: string): void => {
  vi.setSystemTime(new Date(iso));
};

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
});

afterEach(() => {
  vi.useRealTimers();
});

describe('verifyJournalStoreRetentionContract（インメモリ）', () => {
  it('インメモリは契約を満たす', async () => {
    const stores = createMemoryStores();
    await expect(
      verifyJournalStoreRetentionContract(stores.journal, { setNow }),
    ).resolves.toBeUndefined();
  });

  it('区分を見ずに古い行を全部消す実装は、守る行を消すので落ちる', async () => {
    const stores = createMemoryStores();
    const careless = {
      ...stores.journal,
      pruneRetentionBatch: async (
        _cls: unknown,
        before: Date,
        throughAt: string,
        limit: number,
      ) => {
        // 全種別を対象にする（区分の条件を外した実装）
        const all = await stores.journal.list({ order: 'asc' });
        const victims = all
          .filter(
            (e) => Date.parse(e.at) < before.getTime() && Date.parse(e.at) <= Date.parse(throughAt),
          )
          .slice(0, limit);
        return { deleted: victims.length, newestDeletedAt: victims.at(-1)?.at ?? null };
      },
    };
    await expect(verifyJournalStoreRetentionContract(careless, { setNow })).rejects.toThrow();
  });

  it('before ちょうどの行まで消す実装は落ちる', async () => {
    const stores = createMemoryStores();
    const inclusive = {
      ...stores.journal,
      pruneRetentionBatch: (
        cls: Parameters<typeof stores.journal.pruneRetentionBatch>[0],
        before: Date,
        throughAt: string,
        limit: number,
      ) =>
        stores.journal.pruneRetentionBatch(cls, new Date(before.getTime() + 1), throughAt, limit),
    };
    await expect(verifyJournalStoreRetentionContract(inclusive, { setNow })).rejects.toThrow();
  });

  it('limit を無視する実装は落ちる', async () => {
    const stores = createMemoryStores();
    const unlimited = {
      ...stores.journal,
      pruneRetentionBatch: (
        cls: Parameters<typeof stores.journal.pruneRetentionBatch>[0],
        before: Date,
        throughAt: string,
      ) => stores.journal.pruneRetentionBatch(cls, before, throughAt, 1_000_000),
    };
    await expect(verifyJournalStoreRetentionContract(unlimited, { setNow })).rejects.toThrow(
      'limit',
    );
  });

  it('数えに上限を掛けず capped を立てない実装は落ちる', async () => {
    const stores = createMemoryStores();
    const uncapped = {
      ...stores.journal,
      retentionStats: async (...args: Parameters<typeof stores.journal.retentionStats>) => {
        const stats = await stores.journal.retentionStats(args[0], args[1], 1_000_000);
        return stats;
      },
    };
    await expect(verifyJournalStoreRetentionContract(uncapped, { setNow })).rejects.toThrow('上限');
  });
});

describe('isJournalRetentionTarget（構造の欄だけで決める）', () => {
  const at = '2026-01-01T00:00:00.000Z';
  const base = { id: 'x', at };

  it('区分は3つ', () => {
    expect([...JOURNAL_RETENTION_CLASSES]).toEqual(['metrics', 'system_events', 'tool_use']);
  });

  it('計測の種別だけが metrics', () => {
    const timing: JournalEntry = {
      ...base,
      type: 'turn_timing',
      triggers: [],
      batchSize: 1,
      kinds: ['normal'],
      succeeded: true,
      totalMs: 1,
      phases: {},
    };
    expect(isJournalRetentionTarget('metrics', timing)).toBe(true);
    expect(isJournalRetentionTarget('tool_use', timing)).toBe(false);
    expect(
      isJournalRetentionTarget('metrics', {
        ...base,
        type: 'decision',
        decision: 'd',
        grounds: 'g',
      }),
    ).toBe(false);
  });

  it('system_events は許可リストの source で、鍵が配達した印（via）を持たないものだけ。本文の文言は見ない', () => {
    const event = (source: string, extra: object = {}): JournalEntry => ({
      ...base,
      type: 'external_event',
      source,
      summary: 'runner が止まった',
      ...extra,
    });
    expect(isJournalRetentionTarget('system_events', event('runner'))).toBe(true);
    expect(isJournalRetentionTarget('system_events', event('heap-high'))).toBe(true);
    expect(isJournalRetentionTarget('system_events', event('github'))).toBe(false);
    // 自己診断の名前を名乗っても、鍵を通ったものは連携の合図
    expect(
      isJournalRetentionTarget(
        'system_events',
        event('runner', { via: { keyId: 'k', name: 'n' } }),
      ),
    ).toBe(false);
    expect(isJournalRetentionTarget('metrics', event('runner'))).toBe(false);
  });

  it('tool_use は承認に結び付く行（answeredApprovalId あり）を対象にしない', () => {
    const toolUse = (extra: object = {}): JournalEntry => ({
      ...base,
      type: 'tool_use',
      actor: 'clone',
      tool: 'Bash',
      ...extra,
    });
    expect(isJournalRetentionTarget('tool_use', toolUse())).toBe(true);
    expect(isJournalRetentionTarget('tool_use', toolUse({ answeredApprovalId: 'a' }))).toBe(false);
  });
});
