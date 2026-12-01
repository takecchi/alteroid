import { afterEach, describe, expect, it, vi } from 'vitest';

import { describeTreeTasks } from './clone-tools-manager-describe.js';
import { createManagerPool, type ManagerPool, type ManagerSummary } from './manager.js';
import type { RunnerFleetOverview, RunnerOverview } from './manager.js';
import { FakeRunnerClientBase } from './runner-client.test-support.js';
import {
  createRunnerRegistry,
  runnerExecutionResourcesSchema,
  runnerManagerStateSchema,
  type RunnerEvent,
  type RunnerManagerState,
} from './runner-protocol.js';
import type { Job } from './schema.js';
import { createMemoryStores } from './testing.js';
import { createCloneTools } from './tools.js';

// 委譲の木が器の pids に占めるスレッド数・プロセス数（#6905）。数えは runner の pid の走査（`apps/runner/src/tasks-tree.test.ts`）で、
// `GET /managers` の `treeTasks` と `/health` の `tasks.byDelegation` で届く。
// ここが縛るのは、
//   - 形: schema が新しい欄を通す（通さないと zod が黙って落とし、運びの途中で消える）
//   - 運び: runner の一覧の欄が、名簿の観測を通って `ManagerSummary.treeTasks` に載る。欄の無い runner では欄を作らない
//   - 出す場所: manager_list の行の注記と、runner_list（resources: true）の1行。値が無ければ何も出さない（0 と書かない）

function summaryOf(overrides: Partial<ManagerSummary> = {}): ManagerSummary {
  return {
    managerId: 'mgr-1',
    status: 'running',
    live: true,
    cwd: '/work',
    request: '直して',
    startedAt: '2026-11-30T00:00:00.000Z',
    updatedAt: '2026-11-30T00:00:00.000Z',
    waiting: [],
    treeTasks: { threads: 312, processes: 41 },
    ...overrides,
  };
}

describe('schema が新しい欄を通す', () => {
  const baseState = {
    managerId: 'mgr-1',
    status: 'running',
    cwd: '/work',
    request: '直して',
    waiting: [],
    liveBackgroundTasks: 0,
  };

  it('runnerManagerStateSchema は treeTasks を落とさない。無ければ無いまま', () => {
    expect(
      runnerManagerStateSchema.parse({ ...baseState, treeTasks: { threads: 312, processes: 41 } })
        .treeTasks,
    ).toEqual({ threads: 312, processes: 41 });
    expect(runnerManagerStateSchema.parse(baseState)).not.toHaveProperty('treeTasks');
  });

  it('runnerExecutionResourcesSchema は tasks の byDelegation・othersDelegations・unattributed を落とさない', () => {
    const tasks = {
      threads: 900,
      processes: 300,
      zombies: 0,
      byDelegation: [{ managerId: 'mgr-aaaaaaaa', threads: 312, processes: 41 }],
      othersDelegations: { count: 2, threads: 40, processes: 9 },
      unattributed: { threads: 30, processes: 12 },
    };
    expect(runnerExecutionResourcesSchema.parse({ tasks }).tasks).toEqual(tasks);
  });
});

describe('manager_list の行の注記（describeTreeTasks）', () => {
  it('⭐ スレッド数とプロセス数を名乗る', () => {
    expect(describeTreeTasks(summaryOf())).toContain(
      '器の pids: この委譲の木 312 スレッド・41 プロセス',
    );
  });

  it('値が無い（分からない）ときは何も出さない。0 とは書かない', () => {
    expect(describeTreeTasks(summaryOf({ treeTasks: undefined }))).toBeNull();
  });

  it('木が無い（0/0。CLI を畳んだ委譲）ときも出さない', () => {
    expect(describeTreeTasks(summaryOf({ treeTasks: { threads: 0, processes: 0 } }))).toBeNull();
  });
});

// ---- 運び: runner の一覧 → 名簿の観測 → ManagerSummary → manager_list ----

class ListingRunner extends FakeRunnerClientBase {
  readonly runnerId = 'runner-a';
  alive: RunnerManagerState[] = [];

  async connect(onEvent: (event: RunnerEvent) => unknown): Promise<void> {
    await onEvent({ type: 'hello', runnerId: this.runnerId });
  }
  async list(): Promise<RunnerManagerState[]> {
    return this.alive;
  }
  async setProfile() {
    return { ok: true as const };
  }
}

function runningJob(id: string): Job {
  return {
    id,
    createdAt: '2026-11-30T05:00:00.000Z',
    updatedAt: '2026-11-30T05:30:00.000Z',
    status: 'running',
    summary: '試験を流している',
    request: '直して',
    cwd: '/work/project',
    sessionId: `sess-${id}`,
    runnerId: 'runner-a',
  };
}

function stateOf(
  managerId: string,
  treeTasks?: { threads: number; processes: number },
): RunnerManagerState {
  return {
    managerId,
    status: 'running',
    cwd: '/work/project',
    request: '直して',
    waiting: [],
    sessionId: `sess-${managerId}`,
    liveBackgroundTasks: 0,
    ...(treeTasks === undefined ? {} : { treeTasks }),
  };
}

afterEach(() => {
  vi.useRealTimers();
});

async function textOf(
  tools: ReturnType<typeof createCloneTools>,
  name: string,
  args: Record<string, unknown> = {},
): Promise<string> {
  const tool = tools.find((entry) => entry.name === name);
  if (!tool) throw new Error(`${name} が無い`);
  const result = await tool.handler(args as never, {});
  return (result.content ?? []).map((block) => (block.type === 'text' ? block.text : '')).join('');
}

describe('運び（runner の一覧の欄が ManagerSummary と manager_list に載る）', () => {
  it('⭐ 数えた委譲には treeTasks が載り、欄の無い runner の委譲には作らない', async () => {
    vi.useFakeTimers({
      toFake: ['Date', 'setTimeout', 'setInterval', 'clearTimeout', 'clearInterval'],
    });
    vi.setSystemTime(new Date('2026-11-30T06:00:00.000Z'));
    const stores = createMemoryStores();
    await stores.jobs.putJob(runningJob('mgr-heavy'));
    await stores.jobs.putJob(runningJob('mgr-folded'));
    await stores.jobs.putJob(runningJob('mgr-old-runner'));
    const runner = new ListingRunner();
    runner.alive = [
      stateOf('mgr-heavy', { threads: 312, processes: 41 }),
      stateOf('mgr-folded', { threads: 0, processes: 0 }),
      stateOf('mgr-old-runner'),
    ];
    const registry = createRunnerRegistry([runner]);
    const pool = createManagerPool({ stores, post: () => undefined, runners: registry });
    await pool.restore();

    // 生存確認の1周（10秒）で `/managers` が聞かれる
    await vi.advanceTimersByTimeAsync(10_000);

    const listed = new Map((await pool.list()).map((m) => [m.managerId, m]));
    expect(listed.get('mgr-heavy')?.treeTasks).toEqual({ threads: 312, processes: 41 });
    expect(listed.get('mgr-folded')?.treeTasks).toEqual({ threads: 0, processes: 0 });
    expect(Object.hasOwn(listed.get('mgr-old-runner') ?? {}, 'treeTasks')).toBe(false);

    const notUsed = () => {
      throw new Error('この歯では使わない');
    };
    const stub = {
      list: async () => pool.list(),
      denials: () => [],
      runnerBacklog: () => [],
      runnerReportedModels: () => undefined,
      start: notUsed,
      send: notUsed,
      abort: notUsed,
    } as unknown as ManagerPool;
    const tools = createCloneTools({
      stores,
      emit: () => undefined,
      memoryCause: () => 'clone',
      conversationId: () => undefined,
      managers: stub,
    });
    const text = await textOf(tools, 'manager_list');

    expect(text).toContain('器の pids: この委譲の木 312 スレッド・41 プロセス');
    // 値の無い委譲・木の無い委譲には出さない（注記は1回だけ）
    expect(text.match(/器の pids: この委譲の木/g)?.length).toBe(1);

    await pool.stop();
    await registry.stop();
  });
});

// ---- runner_list（resources: true）の1行 ----

function runnerOverview(tasks: Record<string, unknown> | undefined): RunnerOverview {
  return {
    label: 'runner-1',
    state: 'connected',
    since: '2026-11-30T00:00:00.000Z',
    runnerId: 'rid-1',
    workspacePath: '/work/r1',
    instanceId: 'inst-1',
    instanceSince: '2026-11-30T00:01:00.000Z',
    managers: [],
    revision: { status: 'unheard' },
    resources: {
      pids: { current: 650, max: 1000 },
      ...(tasks === undefined
        ? {}
        : { tasks: { threads: 900, processes: 300, zombies: 0, ...tasks } }),
    },
  } as RunnerOverview;
}

async function runnerListText(overview: RunnerOverview): Promise<string> {
  const fleet: RunnerFleetOverview = {
    runners: [overview],
    unassigned: [],
    daemonRevision: { status: 'unknown' },
  };
  const pool = {
    async runners() {
      return fleet;
    },
  } as unknown as ManagerPool;
  const tools = createCloneTools({
    stores: createMemoryStores(),
    emit: () => undefined,
    memoryCause: () => 'clone',
    conversationId: () => undefined,
    managers: pool,
  });
  return textOf(tools, 'runner_list', { resources: true });
}

describe('runner_list の委譲ごとのスレッド（resources: true）', () => {
  it('⭐ 委譲ごと・畳んだ分・どの委譲にも属さないものを1行で出す', async () => {
    const text = await runnerListText(
      runnerOverview({
        byDelegation: [
          { managerId: 'mgr-xxxxxxxx', threads: 312, processes: 41 },
          { managerId: 'mgr-yyyyyyyy', threads: 120, processes: 20 },
        ],
        othersDelegations: { count: 2, threads: 40, processes: 9 },
        unattributed: { threads: 30, processes: 12 },
      }),
    );

    expect(text).toContain(
      '委譲ごとのスレッド: mgr-xxxxxxxx 312 / mgr-yyyyyyyy 120 / ほか 2 本 40 / どの委譲にも属さない 30',
    );
  });

  it('欄が無い（古い runner・走査しない構成・走査が読めなかった）ときは行を出さない', async () => {
    const text = await runnerListText(runnerOverview({}));

    expect(text).toContain('pids: 650 / 1000');
    expect(text).not.toContain('委譲ごとのスレッド');
  });
});
