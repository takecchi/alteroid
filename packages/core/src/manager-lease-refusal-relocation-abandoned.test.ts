import { describe, expect, it } from 'vitest';

import { createManagerPool, type ManagerPool } from './manager.js';
import { fakeRunnerClient } from './runner-client.test-support.js';
import type {
  RunnerClient,
  RunnerEntry,
  RunnerLiveness,
  RunnerManagerState,
} from './runner-protocol.js';
import { fakeRunnerRegistry } from './runner-registry.test-support.js';
import type { InboxEvent, Job, JobLease } from './schema.js';
import type { Stores } from './store.js';
import { createMemoryStores } from './testing.js';

// 器が名簿から一時的に外れて（lost）移送が貸し出しの関門に断られ、器が名乗り直して移送が関門を通らないまま止んだとき、
// 断りの記録（`leaseRefusal`）が像に残らないことを保証する。残ると、ずっと後の別の断り1回で
// 「N 分以上、貸し出しの関門に断られ続けている」と事実と違う長引きを知らせ（実例: runner 5台・1時間に2回の名簿外れで
// 「1時間0分以上・13回」）、無音の見張りもその委譲を見なくなる。
// 時計は `createManagerPool({ now })` へ渡す偽の時計で進める（関門・長引き・無音の見張りはどれもこの時計を読む）。
// 梯子の `setTimeout` は実時間のまま: 試験は梯子の周を `reattachRunner` で直に回し、実時間で梯子が割り込んでも
// 同じ周がもう一度走るだけで、ここで見る結果（知らせの通数）は変わらない。

const MINUTE = 60_000;
const START = Date.parse('2026-12-28T00:00:00.000Z');

const PROLONGED = /貸し出しの関門に断られ続けている/;
const RESOLVED = /貸し出しの関門を通った/;
const SILENT = /出来事が無い/;

function sessionOf(managerId: string): RunnerManagerState {
  return {
    liveBackgroundTasks: 0,
    managerId,
    status: 'running',
    cwd: '/work/project',
    request: '続きをやって',
    waiting: [],
    sessionId: `sess-${managerId}`,
  };
}

interface FakeRunner {
  client: RunnerClient;
  resumes: string[];
  sessions: Map<string, RunnerManagerState>;
}

function fakeRunner(runnerId: string): FakeRunner {
  const resumes: string[] = [];
  const sessions = new Map<string, RunnerManagerState>();
  const client = fakeRunnerClient({
    runnerId,
    async resume(command): Promise<{ cwd: string }> {
      resumes.push(command.managerId);
      sessions.set(command.managerId, sessionOf(command.managerId));
      return { cwd: command.cwd };
    },
    async send() {
      return true;
    },
    async stop(managerId) {
      sessions.delete(managerId);
    },
    async list() {
      return [...sessions.values()];
    },
  });
  return { client, resumes, sessions };
}

async function settle(): Promise<void> {
  for (let i = 0; i < 60; i += 1) await new Promise<void>((r) => setImmediate(r));
}

interface Env {
  pool: ManagerPool;
  stores: Stores;
  inbox: InboxEvent[];
  x: FakeRunner;
  y: FakeRunner;
  now: () => number;
  advance: (ms: number) => void;
  /** 名簿の state と、名簿が最後に名乗りを聞けた時刻（`lastSeenAt`。いまから `agoMs` 前）を書き換える。 */
  setRunner: (runnerId: string, state: RunnerLiveness, agoMs?: number) => void;
  /** 真の間、`putJob` が投げる（`persist-failed` を作る）。 */
  setBroken: (broken: boolean) => void;
}

/** 委譲 `mgr-1` の宛先は `runner-x`。名簿には `runner-x` と `runner-y` が並ぶ（どちらも connected）。 */
async function build(options: { job: Job; xHolds: boolean }): Promise<Env> {
  let clock = START;
  const now = (): number => clock;
  const base = createMemoryStores();
  await base.jobs.putJob(options.job);
  let broken = false;
  const stores: Stores = {
    ...base,
    jobs: {
      ...base.jobs,
      putJob: async (job) => {
        if (broken) throw new Error('台帳に書けない（試験用）');
        await base.jobs.putJob(job);
      },
    },
  };
  const x = fakeRunner('runner-x');
  const y = fakeRunner('runner-y');
  if (options.xHolds) x.sessions.set('mgr-1', sessionOf('mgr-1'));
  const clients = new Map<string, RunnerClient>([
    ['runner-x', x.client],
    ['runner-y', y.client],
  ]);
  const entries: RunnerEntry[] = ['runner-x', 'runner-y'].map((runnerId) => ({
    label: runnerId,
    state: 'connected',
    runnerId,
    since: '2026-12-01T00:00:00.000Z',
    lastSeenAt: new Date(clock).toISOString(),
    revision: { status: 'unheard' },
  }));
  const registry = fakeRunnerRegistry({
    async list() {
      return [...clients.values()];
    },
    async get(runnerId) {
      return clients.get(runnerId) ?? null;
    },
    async select() {
      throw new Error('使わない');
    },
    async register() {},
    async unregister() {},
    vacate() {},
    entries() {
      return entries.map((entry) => ({ ...entry }));
    },
    noteManagerFailed() {},
    subscribe() {
      return () => {};
    },
    async stop() {},
  });
  const inbox: InboxEvent[] = [];
  const pool = createManagerPool({ stores, post: (e) => inbox.push(e), runners: registry, now });
  return {
    pool,
    stores,
    inbox,
    x,
    y,
    now,
    advance: (ms) => {
      clock += ms;
    },
    setRunner: (runnerId, state, agoMs = 0) => {
      for (const entry of entries) {
        if (entry.runnerId !== runnerId) continue;
        entry.state = state;
        entry.lastSeenAt = new Date(clock - agoMs).toISOString();
      }
    },
    setBroken: (value) => {
      broken = value;
    },
  };
}

function jobOf(overrides: Partial<Job> = {}): Job {
  return {
    id: 'mgr-1',
    managerId: 'mgr-1',
    createdAt: '2026-12-27T23:00:00.000Z',
    updatedAt: '2026-12-27T23:59:00.000Z',
    status: 'running',
    summary: '走行中の委譲',
    request: '続きをやって',
    cwd: '/work/project',
    sessionId: 'sess-mgr-1',
    runnerId: 'runner-x',
    lastReportAt: '2026-12-27T23:59:00.000Z',
    ...overrides,
  };
}

function leaseOf(runnerId: string): JobLease {
  return {
    runnerId,
    instanceId: `boot-${runnerId}`,
    fence: 4,
    grantedAt: new Date(START - 2_000).toISOString(),
    seenAt: new Date(START - 1_000).toISOString(),
    ttlMs: 10 * MINUTE,
  };
}

function texts(inbox: readonly InboxEvent[], pattern: RegExp): string[] {
  return inbox.flatMap((event) =>
    event.type === 'manager_message' && pattern.test(event.text) ? [event.text] : [],
  );
}

/** 元の器 `runner-x` が名簿から外れ、移送先 `runner-y` の挑みが関門に断られ（2周）、`runner-x` が名乗り直して移送が止むまで。 */
async function flapAndBack(env: Env): Promise<void> {
  // 名簿は 30 秒黙ってから lost に倒す（`HEARTBEAT_LOST_MS`）。最後に聞けた時刻はそこで止まる。
  env.setRunner('runner-x', 'lost', 30_000);
  env.pool.relocateFrom('runner-x');
  await settle();
  env.advance(20_000);
  await env.pool.reattachRunner('runner-y');
  await settle();
  // 名乗り直した: 名簿は connected へ戻すが、購読者は呼ばない（`#markSeen`）ので `runner-x` の取り直しは起きない。
  env.setRunner('runner-x', 'connected');
  // 梯子の次の周: 元の器が lost でなくなったので、移送は関門を通らずに止む。
  await env.pool.reattachRunner('runner-y');
  await settle();
}

describe('移送が関門を通らないまま止んだら、断りの記録を片付ける', () => {
  it('前提: 名簿外れの間の移送は held で断られ、移送先では起こさない（長引きはまだ知らせない）', async () => {
    const env = await build({ job: jobOf({ lease: leaseOf('runner-x') }), xHolds: true });
    await env.pool.restore();
    await settle();
    await flapAndBack(env);
    expect(env.y.resumes).toEqual([]);
    expect(env.x.resumes).toEqual([]);
    expect(texts(env.inbox, PROLONGED)).toEqual([]);
    const journal = await env.stores.journal.list({ types: ['decision'] });
    expect(
      journal.some(
        (entry) => entry.type === 'decision' && entry.decision.includes('引き取りを見送った'),
      ),
    ).toBe(true);
    await env.pool.stop();
  });

  it('名乗り直して移送が止んだ 1 時間後に、また 1 回断られても、長引き（N 分以上断られ続けている）を知らせない', async () => {
    const env = await build({ job: jobOf({ lease: leaseOf('runner-x') }), xHolds: true });
    await env.pool.restore();
    await settle();
    await flapAndBack(env);

    // 1 時間、runner-x は名乗り続ける（名簿の最後に聞けた時刻は進み続ける）。
    env.advance(60 * MINUTE);
    env.setRunner('runner-x', 'connected');
    // 2 回目の名簿外れ: 移送の挑みが 1 回断られる。
    env.setRunner('runner-x', 'lost', 30_000);
    env.pool.relocateFrom('runner-x');
    await settle();

    expect(texts(env.inbox, PROLONGED)).toEqual([]);
    expect(env.y.resumes).toEqual([]);
    await env.pool.stop();
  });

  it('片付いた後は、無音の見張りがその委譲を見る（30 分出来事が無ければ知らせる）', async () => {
    const env = await build({ job: jobOf({ lease: leaseOf('runner-x') }), xHolds: true });
    await env.pool.restore();
    await settle();
    await flapAndBack(env);

    await env.pool.noteSilentManagers();
    env.advance(31 * MINUTE);
    env.setRunner('runner-x', 'connected');
    await env.pool.noteSilentManagers();

    const silent = texts(env.inbox, SILENT);
    expect(silent).toHaveLength(1);
    expect(silent[0]).toContain('mgr-1');
    await env.pool.stop();
  });

  it('元の器の取り直しが「委譲を抱えている」と答えたときも片付ける（移送先の梯子の周を待たない）', async () => {
    const env = await build({ job: jobOf({ lease: leaseOf('runner-x') }), xHolds: true });
    await env.pool.restore();
    await settle();
    env.setRunner('runner-x', 'lost', 30_000);
    env.pool.relocateFrom('runner-x');
    await settle();
    // 元の器が名乗り直し、その取り直しが走る（`hello` の形）。移送先 runner-y の梯子の周はまだ来ていない。
    env.setRunner('runner-x', 'connected');
    await env.pool.reattachRunner('runner-x');
    await settle();

    await env.pool.noteSilentManagers();
    env.advance(31 * MINUTE);
    env.setRunner('runner-x', 'connected');
    await env.pool.noteSilentManagers();
    expect(texts(env.inbox, SILENT)).toHaveLength(1);
    await env.pool.stop();
  });

  it('長引きを知らせた後に移送が止んだら、「解けた」で閉じる', async () => {
    // 名乗りを 10 分30秒以上聞けていない間は held が解けて移送されてしまうので、名乗りは最近聞けたまま lost に倒す（#4454 の誤判定の形）。
    const env = await build({ job: jobOf({ lease: leaseOf('runner-x') }), xHolds: true });
    await env.pool.restore();
    await settle();
    env.setRunner('runner-x', 'lost', 1_000);
    env.pool.relocateFrom('runner-x');
    await settle();
    env.advance(16 * MINUTE);
    env.setRunner('runner-x', 'lost', 1_000);
    await env.pool.reattachRunner('runner-y');
    await settle();
    expect(texts(env.inbox, PROLONGED)).toHaveLength(1);

    env.setRunner('runner-x', 'connected');
    await env.pool.reattachRunner('runner-y');
    await settle();
    const resolved = texts(env.inbox, RESOLVED);
    expect(resolved).toHaveLength(1);
    expect(resolved[0]).toContain('mgr-1');
    expect(env.y.resumes).toEqual([]);
    await env.pool.stop();
  });
});

describe('宛先の器自身の挑みで積んだ断りは、移送をやめる枝で片付けない（本当に引き取れない場面の知らせを消さない）', () => {
  it('held: 宛先 runner-x が名乗っていても、runner-y の貸し出しに断られ続けるなら 15 分で長引きを知らせる', async () => {
    // 宛先 runner-x にセッションが無く、貸し出しは runner-y（名乗り続けている）が握ったまま。
    const env = await build({ job: jobOf({ lease: leaseOf('runner-y') }), xHolds: false });
    await env.pool.reattachRunner('runner-x');
    await settle();
    for (let i = 0; i < 4; i += 1) {
      env.advance(4 * MINUTE);
      env.setRunner('runner-y', 'connected');
      // runner-y の取り直し: 委譲の宛先 runner-x は名乗っているので移送をやめる枝を通る。
      await env.pool.reattachRunner('runner-y');
      await env.pool.reattachRunner('runner-x');
      await settle();
    }
    const notices = texts(env.inbox, PROLONGED);
    expect(notices).toHaveLength(1);
    expect(notices[0]).toContain('held');
    expect(env.x.resumes).toEqual([]);
    await env.pool.stop();
  });

  it('persist-failed: 宛先 runner-x の挑みが台帳に書けないまま続くなら 15 分で長引きを知らせる', async () => {
    const env = await build({ job: jobOf(), xHolds: false });
    env.setBroken(true);
    await env.pool.reattachRunner('runner-x');
    await settle();
    for (let i = 0; i < 4; i += 1) {
      env.advance(4 * MINUTE);
      await env.pool.reattachRunner('runner-y');
      await env.pool.reattachRunner('runner-x');
      await settle();
    }
    const notices = texts(env.inbox, PROLONGED);
    expect(notices).toHaveLength(1);
    expect(notices[0]).toContain('persist-failed');
    expect(env.x.resumes).toEqual([]);
    await env.pool.stop();
  });
});
