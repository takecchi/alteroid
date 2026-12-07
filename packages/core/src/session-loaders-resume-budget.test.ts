import type { SessionStore, SessionStoreEntry } from '@anthropic-ai/claude-agent-sdk';
import { describe, expect, it } from 'vitest';

import { LOOP_YIELD_CHARS } from './loop-yield.js';
import { PEER_META_ENTRY_TYPE, RESUME_PEER_BUDGET_CHARS } from './resume-peers.js';
import { RESUME_SUBAGENT_BUDGET_CHARS } from './resume-subagents.js';
import { SessionLoaders } from './session-loaders.js';
import type { JournalEntryInput } from './schema.js';

// resume で戻す作業者・peer の記録を選ぶ間、(1) ループへ順番を返すこと (2) 選んだものだけを読み直し、
// 読み直しで読めなくなった・大きくなったものを日誌に残すこと。測る段で本文を抱えない作りの歯。

const at = (second: number) => `2026-10-01T00:00:${String(second).padStart(2, '0')}.000Z`;

type Loader = (callIndex: number) => SessionStoreEntry[] | null;

// subpath ごとの読み方。callIndex は、その subpath を読むのが何回目か（0 始まり）
function storeOf(loaders: Record<string, Loader>): SessionStore {
  const calls = new Map<string, number>();
  return {
    append: async () => undefined,
    listSubkeys: async () => Object.keys(loaders),
    load: async (key) => {
      const subpath = key.subpath ?? '';
      const index = calls.get(subpath) ?? 0;
      calls.set(subpath, index + 1);
      const loader = loaders[subpath];
      if (loader === undefined) return null;
      return loader(index);
    },
  };
}

function loadersOf(store: SessionStore): { loaders: SessionLoaders; journal: JournalEntryInput[] } {
  const journal: JournalEntryInput[] = [];
  const loaders = new SessionLoaders({
    stores: { sessionStore: store, sessionTranscriptTail: undefined },
    runners: { get: async () => null },
    journal: async (entry) => {
      journal.push(entry);
    },
    journalExchange: async () => undefined,
    stopped: () => false,
    sighting: () => ({ instanceId: undefined }) as never,
    swapNote: () => '',
  });
  return { loaders, journal };
}

function groundsOf(entry: JournalEntryInput | undefined): string {
  return entry?.type === 'decision' ? entry.grounds : '';
}

const small = (second: number): SessionStoreEntry[] => [
  { type: 'user', timestamp: at(second), text: 'small' },
];
const huge = (second: number, chars: number): SessionStoreEntry[] => [
  { type: 'user', timestamp: at(second), text: 'x'.repeat(chars) },
];
const peerRecord = (second: number, extra: SessionStoreEntry[] = []): SessionStoreEntry[] => [
  { type: PEER_META_ENTRY_TYPE, provider: 'codex', threadId: 't', relPath: 'rollout-t.jsonl' },
  { type: 'event', timestamp: at(second), payload: 'p' },
  ...extra,
];

describe('作業者の記録を選ぶ間のループ', () => {
  it('測っている間にループへ順番を返す（大きい候補を並べても、積んでおいた印が解決より前に回る）', async () => {
    const order: string[] = [];
    const bigEntry = (second: number): SessionStoreEntry[] => [
      { type: 'user', timestamp: at(second), text: 'x'.repeat(LOOP_YIELD_CHARS) },
      { type: 'user', timestamp: at(second), text: 'y'.repeat(LOOP_YIELD_CHARS) },
    ];
    const { loaders } = loadersOf(
      storeOf({
        'subagents/agent-a': () => bigEntry(1),
        'subagents/agent-b': () => bigEntry(2),
        'subagents/agent-c': () => bigEntry(3),
      }),
    );

    setImmediate(() => order.push('immediate'));
    const result = await loaders.loadSubagents('mgr-1', 'proj', 'sess').then((value) => {
      order.push('resolved');
      return value;
    });

    expect(order).toEqual(['immediate', 'resolved']);
    expect(result.map((item) => item.subpath)).toEqual([
      'subagents/agent-c',
      'subagents/agent-b',
      'subagents/agent-a',
    ]);
  });
});

describe('作業者の記録を選んだ後の読み直し', () => {
  it('読み直したら大きくなっていて合計が上限を超える作業者は戻さず、上限に入らなかったものとして日誌に名前を残す', async () => {
    const { loaders, journal } = loadersOf(
      storeOf({
        'subagents/agent-grown': (call) =>
          call === 0 ? small(9) : huge(9, RESUME_SUBAGENT_BUDGET_CHARS + 1),
        'subagents/agent-stable': () => small(5),
      }),
    );

    const result = await loaders.loadSubagents('mgr-1', 'proj', 'sess');

    expect(result.map((item) => item.subpath)).toEqual(['subagents/agent-stable']);
    expect(journal).toHaveLength(1);
    expect(groundsOf(journal[0])).toContain('合計の上限');
    expect(groundsOf(journal[0])).toContain('subagents/agent-grown');
    expect(groundsOf(journal[0])).not.toContain('読めずに');
  });

  it('読み直しで読めなかった作業者は、読めずに戻さなかったものとして日誌に名前を残し、他は戻す', async () => {
    const { loaders, journal } = loadersOf(
      storeOf({
        'subagents/agent-flaky': (call) => {
          if (call === 0) return small(9);
          throw new Error('読み直しで落ちた（テストの偽物）');
        },
        'subagents/agent-stable': () => small(5),
      }),
    );

    const result = await loaders.loadSubagents('mgr-1', 'proj', 'sess');

    expect(result.map((item) => item.subpath)).toEqual(['subagents/agent-stable']);
    expect(journal).toHaveLength(1);
    expect(groundsOf(journal[0])).toContain(
      '読めずに戻さなかった作業者 1 件: subagents/agent-flaky',
    );
    expect(groundsOf(journal[0])).not.toContain('合計の上限');
  });
});

describe('peer の記録を選んだ後の読み直し', () => {
  it('選ぶ順（新しい順）で返す', async () => {
    const { loaders, journal } = loadersOf(
      storeOf({
        'peers/old': () => peerRecord(1),
        'peers/new': () => peerRecord(8),
      }),
    );

    const result = await loaders.loadPeers('mgr-1', 'proj', 'sess');

    expect(result.map((item) => item.peerId)).toEqual(['new', 'old']);
    expect(journal).toEqual([]);
  });

  it('読み直したら大きくなっていて合計が上限を超える peer は戻さず、上限に入らなかったものとして日誌に名前を残す', async () => {
    const { loaders, journal } = loadersOf(
      storeOf({
        'peers/grown': (call) =>
          call === 0 ? peerRecord(9) : peerRecord(9, huge(9, RESUME_PEER_BUDGET_CHARS + 1)),
        'peers/stable': () => peerRecord(5),
      }),
    );

    const result = await loaders.loadPeers('mgr-1', 'proj', 'sess');

    expect(result.map((item) => item.peerId)).toEqual(['stable']);
    expect(groundsOf(journal[0])).toContain('合計の上限');
    expect(groundsOf(journal[0])).toContain('grown');
  });

  it('読み直しで読めなかった peer は、読めずに戻さなかったものとして日誌に名前を残す', async () => {
    const { loaders, journal } = loadersOf(
      storeOf({
        'peers/flaky': (call) => {
          if (call === 0) return peerRecord(9);
          throw new Error('読み直しで落ちた（テストの偽物）');
        },
        'peers/stable': () => peerRecord(5),
      }),
    );

    const result = await loaders.loadPeers('mgr-1', 'proj', 'sess');

    expect(result.map((item) => item.peerId)).toEqual(['stable']);
    expect(groundsOf(journal[0])).toContain('読めずに戻さなかった peer 1 件: flaky');
  });
});
