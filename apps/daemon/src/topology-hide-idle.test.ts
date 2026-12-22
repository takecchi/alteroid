import {
  createMemoryStores,
  fakeCloneHost,
  type CloneHost,
  type JournalEntry,
  type ManagerSummary,
} from '@alteroid/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createApp } from './app.js';
import { createJournalBus } from './journal-bus.js';
import { topologyResponseSchema } from './openapi.js';
import { cloneManagerLink, createTopologyActivityTracker } from './topology-activity.js';
import {
  TOPOLOGY_MANAGERS_CHAR_BUDGET,
  TOPOLOGY_REQUEST_LIMIT,
  buildTopologySnapshot,
  createTopologyService,
  isIdleLongOnTopology,
  type TopologyInputs,
} from './topology.js';

const NOW = Date.parse('2026-10-04T10:00:00.000Z');
const HOUR = 60 * 60 * 1000;
const iso = (offsetMs: number) => new Date(NOW + offsetMs).toISOString();

// 既定は「手が空いて 2 時間たち、印が何も無い done」: 隠す側。各試験が1つだけ崩す。
function manager(id: string, overrides: Record<string, unknown> = {}): ManagerSummary {
  return {
    managerId: id,
    status: 'done',
    live: true,
    cwd: '/work',
    request: `依頼 ${id}`,
    startedAt: iso(-3 * HOUR),
    updatedAt: iso(-2 * HOUR),
    doneSince: iso(-2 * HOUR),
    runnerListedAt: iso(-1_000),
    waiting: [],
    ...overrides,
  } as ManagerSummary;
}

function inputs(overrides: Partial<TopologyInputs> = {}): TopologyInputs {
  return {
    nowMs: NOW,
    turn: null,
    usageBlocked: false,
    storage: { state: 'unknown' },
    runners: [],
    managers: [],
    activity: createTopologyActivityTracker(),
    ...overrides,
  };
}

const idleLong = (overrides: Record<string, unknown>) =>
  isIdleLongOnTopology(manager('m', overrides), NOW, HOUR);

describe('isIdleLongOnTopology: 隠す（手が空いて 1 時間たち、印が無い）', () => {
  it('done で doneSince から 1 時間超', () => {
    expect(idleLong({})).toBe(true);
  });

  it('ちょうど 1 時間でも隠す（以上）', () => {
    expect(idleLong({ doneSince: iso(-HOUR) })).toBe(true);
  });

  it('done で doneSince が無ければ updatedAt から数える', () => {
    expect(idleLong({ doneSince: undefined })).toBe(true);
    expect(idleLong({ doneSince: undefined, updatedAt: iso(-60_000) })).toBe(false);
  });

  it('done は doneSince から数える（updatedAt は done の後も進む）', () => {
    expect(idleLong({ updatedAt: iso(-1_000) })).toBe(true);
    expect(idleLong({ doneSince: iso(-60_000), updatedAt: iso(-3 * HOUR) })).toBe(false);
  });

  it('stopped で updatedAt から 1 時間超', () => {
    expect(idleLong({ status: 'stopped', doneSince: undefined })).toBe(true);
    expect(idleLong({ status: 'stopped', updatedAt: iso(-60_000) })).toBe(false);
  });

  it('未 push 観測が「空で完全」なら隠す', () => {
    expect(
      idleLong({
        lastUnpushedWorkObservation: {
          kind: 'observed',
          at: iso(-2 * HOUR),
          cwd: '/work',
          worktrees: [],
        },
      }),
    ).toBe(true);
  });

  it('空の配列・0 本は「印なし」', () => {
    expect(
      idleLong({ toolUseStallPending: [], classifierDenials: [], liveBackgroundTasks: 0 }),
    ).toBe(true);
    expect(idleLong({ detachedProcesses: 0 })).toBe(true);
  });
});

describe('isIdleLongOnTopology: 隠さない（迷うものは出す側）', () => {
  it('1 時間たっていない', () => {
    expect(idleLong({ doneSince: iso(-HOUR + 1) })).toBe(false);
  });

  it.each(['running', 'waiting_human', 'failed', 'lost', 'bogus'])(
    '状態が %s なら、時間がたっていても隠さない',
    (status) => {
      expect(idleLong({ status })).toBe(false);
    },
  );

  it('時刻が読めなければ隠さない', () => {
    expect(idleLong({ doneSince: 'not-a-date' })).toBe(false);
    expect(idleLong({ doneSince: undefined, updatedAt: 'not-a-date' })).toBe(false);
    expect(idleLong({ status: 'stopped', updatedAt: 'not-a-date' })).toBe(false);
  });

  it.each<[string, Record<string, unknown>]>([
    [
      '背景処理待ち',
      { awaitingBackground: { tasks: 1, withheldReports: 0, breakdown: 'x', since: iso(-HOUR) } },
    ],
    ['枠で止まっている', { usageStoppedAt: iso(-2 * HOUR) }],
    [
      '返事待ち',
      { waiting: [{ requestId: 'r', kind: 'permission', summary: 's', askedAt: iso(-HOUR) }] },
    ],
    ['直近のターンが失敗', { lastFailure: { at: iso(-2 * HOUR), kind: 'x', message: 'm' } }],
    ['畳まれた未報告', { lastUnreported: { at: iso(-2 * HOUR) } }],
    ['セッションが closed で畳まれた', { lastSystemError: { at: iso(-2 * HOUR) } }],
    ['器が黙った', { runnerLostSince: iso(-2 * HOUR) }],
    ['器の名簿から消えた', { runnerVanished: true }],
    ['器の一覧に載っていない', { sessionMissingSince: iso(-2 * HOUR) }],
    ['届けられない伝言', { heldMessages: { count: 1, oldestHeldAt: iso(-2 * HOUR) } }],
    ['預かりのファイル', { rescueStash: { count: 1, totalBytes: 1, latestAt: iso(-2 * HOUR) } }],
    ['peer の確認待ち', { pendingPeerApprovals: { count: 1, oldestSince: iso(-2 * HOUR) } }],
    ['担当の手番が黙っている', { silentTurn: { since: iso(-2 * HOUR) } }],
    ['道具の待ちの矛盾', { toolUseStallPending: [{ toolUseId: 't' }] }],
    ['分類器の拒否が上限超え', { classifierDenials: [{ peer: 'p' }] }],
    ['生きた背景処理', { liveBackgroundTasks: 1 }],
    ['切り離したプロセス', { detachedProcesses: 1 }],
    [
      '未 push が残っている',
      {
        lastUnpushedWorkObservation: {
          kind: 'observed',
          at: iso(-2 * HOUR),
          cwd: '/work',
          worktrees: [{ path: '/work', branch: 'b', unpushed: 1 }],
        },
      },
    ],
    [
      '未 push が観測できなかった',
      {
        lastUnpushedWorkObservation: { kind: 'unavailable', at: iso(-2 * HOUR), reason: 'x' },
      },
    ],
    [
      '未 push の観測が途中で打ち切り',
      {
        lastUnpushedWorkObservation: {
          kind: 'observed',
          at: iso(-2 * HOUR),
          cwd: '/work',
          worktrees: [],
          stoppedEarly: true,
        },
      },
    ],
  ])('%s', (_name, overrides) => {
    expect(idleLong(overrides)).toBe(false);
  });
});

describe('buildTopologySnapshot の hideIdleAfterMs', () => {
  const fixture = () => [
    manager('hide-1'),
    manager('hide-2'),
    manager('hide-3'),
    manager('recent', { doneSince: iso(-60_000) }),
    manager('run', { status: 'running', startedAt: iso(-60_000), updatedAt: iso(-1_000) }),
    manager('failed-mark', { lastFailure: { at: iso(-2 * HOUR), kind: 'x', message: 'm' } }),
  ];

  it('隠した本数を managersHidden で言い、managers から除く', () => {
    const snapshot = buildTopologySnapshot(inputs({ managers: fixture(), hideIdleAfterMs: HOUR }));
    expect(topologyResponseSchema.parse(snapshot)).toBeTruthy();
    expect(snapshot.managersHidden).toBe(3);
    expect(snapshot.managers.map((m) => m.managerId).sort()).toEqual([
      'failed-mark',
      'recent',
      'run',
    ]);
  });

  it('隠したものが無ければ managersHidden は欄ごと無い', () => {
    const snapshot = buildTopologySnapshot(
      inputs({ managers: [manager('run', { status: 'running' })], hideIdleAfterMs: HOUR }),
    );
    expect(snapshot).not.toHaveProperty('managersHidden');
  });

  it('引数なしの応答は今と同じ（managersHidden 無し・同じ並び）。隠すものが無い引数とも同じ', () => {
    const without = buildTopologySnapshot(inputs({ managers: fixture() }));
    expect(without).not.toHaveProperty('managersHidden');
    expect(without.managers.map((m) => m.managerId)).toEqual([
      'run',
      'recent',
      'failed-mark',
      'hide-1',
      'hide-2',
      'hide-3',
    ]);
    const nothingToHide = buildTopologySnapshot(
      inputs({ managers: fixture(), hideIdleAfterMs: 100 * HOUR }),
    );
    expect(JSON.stringify(nothingToHide)).toBe(JSON.stringify(without));
  });

  it('隠した委譲の線は返さない', () => {
    const activity = createTopologyActivityTracker();
    const at = iso(-2000);
    const push = (e: unknown) => activity.record({ id: 'x', at, ...(e as object) } as JournalEntry);
    push({ type: 'exchange', with: 'manager', role: 'outbound', text: 't', managerId: 'hide-1' });
    push({ type: 'exchange', with: 'manager', role: 'outbound', text: 't', managerId: 'recent' });
    const keys = (hide: number | undefined) =>
      buildTopologySnapshot(
        inputs({
          activity,
          managers: fixture(),
          ...(hide === undefined ? {} : { hideIdleAfterMs: hide }),
        }),
      ).links.map((l) => l.key);
    expect(keys(undefined)).toContain(cloneManagerLink('hide-1'));
    expect(keys(HOUR)).not.toContain(cloneManagerLink('hide-1'));
    expect(keys(HOUR)).toContain(cloneManagerLink('recent'));
  });

  it('隠した行は予算を食わない: 予算いっぱいの古い仕事なしが居ても、最近終わった委譲が載る', () => {
    const big = 'あ'.repeat(TOPOLOGY_REQUEST_LIMIT);
    // 新しく始まった順に載るので、古い仕事なしのほうを「後に始まった」ことにして予算を先に食わせる
    const stale = Array.from({ length: 400 }, (_, i) =>
      manager(`stale-${String(i).padStart(3, '0')}`, {
        request: big,
        startedAt: iso(-HOUR - i),
      }),
    );
    const recent = manager('recent', {
      startedAt: iso(-10 * HOUR),
      doneSince: iso(-5 * 60_000),
      updatedAt: iso(-5 * 60_000),
    });
    const overflowing = buildTopologySnapshot(inputs({ managers: [...stale, recent] }));
    expect(overflowing.managers.some((m) => m.managerId === 'recent')).toBe(false);
    expect(JSON.stringify(overflowing.managers).length).toBeLessThanOrEqual(
      TOPOLOGY_MANAGERS_CHAR_BUDGET + 1000,
    );

    const hidden = buildTopologySnapshot(
      inputs({ managers: [...stale, recent], hideIdleAfterMs: HOUR }),
    );
    expect(hidden.managers.map((m) => m.managerId)).toEqual(['recent']);
    expect(hidden.managersHidden).toBe(400);
    expect(hidden).not.toHaveProperty('managersOmitted');
  });
});

describe('createTopologyService の hideIdleAfterMs', () => {
  it('結果の使い回しは絞りの値ごとに分ける（引数なしの分と混ぜない）', async () => {
    let listCalls = 0;
    const service = createTopologyService({
      clone: {
        usageBlocked: false,
        activeTurn: () => null,
        managers: {
          listWithUnreadable: async () => {
            listCalls += 1;
            return {
              managers: [manager('hide-1'), manager('run', { status: 'running' })],
              unreadable: [],
            };
          },
        },
      },
      activity: createTopologyActivityTracker(),
      storage: { current: () => ({ state: 'unknown' }) },
      modelsOf: () => ({}),
      now: () => NOW,
    });

    const all = await service.snapshot({ maxAgeMs: 10_000 });
    const hidden = await service.snapshot({ maxAgeMs: 10_000, hideIdleAfterMs: HOUR });
    expect(all.managers).toHaveLength(2);
    expect(all).not.toHaveProperty('managersHidden');
    expect(hidden.managers.map((m) => m.managerId)).toEqual(['run']);
    expect(hidden.managersHidden).toBe(1);
    expect(listCalls).toBe(2);

    // 同じ値は使い回す
    expect(await service.snapshot({ maxAgeMs: 10_000, hideIdleAfterMs: HOUR })).toBe(hidden);
    expect(await service.snapshot({ maxAgeMs: 10_000 })).toBe(all);
    expect(listCalls).toBe(2);
  });
});

describe('GET /topology と /topology/stream の hideIdleAfterMs', () => {
  beforeEach(() => {
    vi.useFakeTimers({
      toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'],
    });
    vi.setSystemTime(NOW);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  function setup(managers: ManagerSummary[]) {
    const stores = createMemoryStores();
    const bus = createJournalBus(stores.journal);
    return createApp({
      clone: fakeCloneHost({
        usageBlocked: false,
        managers: {
          listWithUnreadable: async () => ({ managers, unreadable: [] }),
        } as unknown as CloneHost['managers'],
      }),
      stores: { ...stores, journal: bus.journal },
      token: 'test-token',
      shutdown: () => undefined,
      journalEvents: bus,
    });
  }

  const managers = () => [manager('hide-1'), manager('run', { status: 'running' })];

  it('GET: 引数があれば落として managersHidden を返し、無ければ今のまま', async () => {
    const app = setup(managers());
    const hidden = topologyResponseSchema.parse(
      await (await app.request(`/topology?hideIdleAfterMs=${String(HOUR)}`)).json(),
    );
    expect(hidden.managers.map((m) => m.managerId)).toEqual(['run']);
    expect(hidden.managersHidden).toBe(1);

    const plain = (await (await app.request('/topology')).json()) as Record<string, unknown>;
    expect(plain).not.toHaveProperty('managersHidden');
    expect((plain['managers'] as { managerId: string }[]).map((m) => m.managerId)).toEqual([
      'run',
      'hide-1',
    ]);
  });

  it.each(['0', '-5', 'abc', '1.5', ''])('GET: 不正な値 %j は 400', async (value) => {
    const app = setup(managers());
    expect((await app.request(`/topology?hideIdleAfterMs=${value}`)).status).toBe(400);
    expect((await app.request(`/topology/stream?hideIdleAfterMs=${value}`)).status).toBe(400);
  });

  it('stream: 引数があれば落とした snapshot を流す', async () => {
    const app = setup(managers());
    const response = await app.request(`/topology/stream?hideIdleAfterMs=${String(HOUR)}`);
    expect(response.status).toBe(200);
    const reader = (response.body as ReadableStream<Uint8Array>).getReader();
    let raw = '';
    const decoder = new TextDecoder();
    void (async () => {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) return;
        raw += decoder.decode(value, { stream: true });
      }
    })();
    await vi.advanceTimersByTimeAsync(1);
    const data = raw
      .split('\n')
      .find((line) => line.startsWith('data:'))
      ?.slice(5);
    const snapshot = topologyResponseSchema.parse(JSON.parse(data ?? 'null'));
    expect(snapshot.managers.map((m) => m.managerId)).toEqual(['run']);
    expect(snapshot.managersHidden).toBe(1);
    await reader.cancel();
  });
});
