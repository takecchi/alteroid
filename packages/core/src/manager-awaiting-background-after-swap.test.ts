import { afterEach, describe, expect, it, vi } from 'vitest';

import { AWAITING_BACKGROUND_HOLD_LIMIT_MS } from './job-awaiting-background.js';
import { createManagerPool, type ManagerPool } from './manager.js';
import { fakeRunnerClient } from './runner-client.test-support.js';
import type {
  RunnerClient,
  RunnerEntry,
  RunnerManagerState,
  RunnerResumeCommand,
} from './runner-protocol.js';
import { fakeRunnerRegistry } from './runner-registry.test-support.js';
import type { Job, JobLease } from './schema.js';
import { createMemoryStores } from './testing.js';

// 背景処理（作業者・背景のコマンド）の完了待ちで閉じた `done`（`Job.awaitingBackgroundSince` が上限の内）の担当は、
// 次のターンを CLI が完了の知らせで起こす。器が入れ替わってセッションが runner から消えると、その知らせは背景処理ごと消える。
// ここが縛るのは、そのとき取り直し（`reattachRunner`）と起動時の引き取り（`restore`）が担当を resume で起こし、
// 起こす一言が「待っていた背景処理は止まった。手元を確かめて続けよ」と言うこと、そして名簿から消えたことを ⚠ の印で見せること。
// ただの `done`・上限を過ぎた印・runner にまだ居るセッションは、今までどおり起こさない（対照）。
// 2026-11-30 01:29Z の器の入れ替えで、作業者を待っていた mgr-e7046e6f が誰にも起こされず約2.5時間止まった。

const CLOCK = Date.parse('2026-11-30T01:30:00.000Z');

/** 前の器が握っていたが、期限が切れている（関門は通る）。 */
const EXPIRED: JobLease = {
  runnerId: 'runner-a',
  instanceId: 'boot-1',
  fence: 4,
  grantedAt: new Date(CLOCK - 2 * 3_600_000).toISOString(),
  seenAt: new Date(CLOCK - 3_600_000).toISOString(),
  ttlMs: 1_000,
};

function entryOf(overrides: Partial<RunnerEntry> = {}): RunnerEntry {
  return {
    label: 'runner-a',
    state: 'connected',
    runnerId: 'runner-a',
    since: '2026-11-01T00:00:00.000Z',
    revision: { status: 'unheard' },
    instanceId: 'boot-2',
    instanceSince: new Date(CLOCK - 60_000).toISOString(),
    ...overrides,
  };
}

function jobOf(overrides: Partial<Job> = {}): Job {
  return {
    id: 'mgr-1',
    managerId: 'mgr-1',
    createdAt: '2026-11-30T00:00:00.000Z',
    updatedAt: '2026-11-30T01:20:00.000Z',
    status: 'done',
    summary: '作業者に調べさせている委譲',
    request: '調べて直して',
    cwd: '/work/project',
    sessionId: 'sess-mgr-1',
    runnerId: 'runner-a',
    lease: EXPIRED,
    // 器の入れ替えの9分前に、作業者を残してターンを閉じた
    awaitingBackgroundSince: new Date(CLOCK - 9 * 60_000).toISOString(),
    ...overrides,
  };
}

interface Env {
  pool: ManagerPool;
  resumes: RunnerResumeCommand[];
  /** runner が開いているセッション（`list()` が返すもの）。 */
  sessions: Map<string, RunnerManagerState>;
  /** 名簿の行（観測の欄を後から書き換える）。 */
  entries: RunnerEntry[];
}

async function build(job: Job): Promise<Env> {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  vi.setSystemTime(CLOCK);
  const env: Env = {
    pool: undefined as unknown as ManagerPool,
    resumes: [],
    sessions: new Map(),
    entries: [entryOf()],
  };
  const client: RunnerClient = fakeRunnerClient({
    runnerId: 'runner-a',
    async resume(command) {
      env.resumes.push(command);
      env.sessions.set(command.managerId, {
        liveBackgroundTasks: 0,
        managerId: command.managerId,
        status: 'running',
        cwd: command.cwd,
        request: command.request,
        waiting: [],
        sessionId: command.sessionId,
      });
      return { cwd: command.cwd };
    },
    async list() {
      return [...env.sessions.values()];
    },
  });
  const stores = createMemoryStores();
  await stores.jobs.putJob(job);
  const registry = fakeRunnerRegistry({
    async list() {
      return [client];
    },
    async get(runnerId) {
      return runnerId === 'runner-a' ? client : null;
    },
    async select() {
      throw new Error('この検証では使わない');
    },
    async register() {
      /* この検証では使わない。 */
    },
    async unregister() {
      /* この検証では使わない。 */
    },
    vacate() {
      /* この検証では使わない。 */
    },
    entries() {
      return env.entries.map((entry) => ({ ...entry }));
    },
    noteManagerFailed() {
      /* この検証では使わない。 */
    },
    subscribe() {
      return () => {};
    },
    async stop() {},
  });
  env.pool = createManagerPool({
    stores,
    post: () => undefined,
    runners: registry,
    now: () => Date.now(),
  });
  return env;
}

async function statusOf(pool: ManagerPool): Promise<string | undefined> {
  return (await pool.list()).find((m) => m.managerId === 'mgr-1')?.status;
}

afterEach(() => {
  vi.useRealTimers();
});

describe('背景処理待ちの done は、器が入れ替わってセッションが消えたら取り直しで起こされる', () => {
  it('同じ runner の取り直し: resume が撃たれ、一言が「背景処理は器と一緒に止まった。手元を確かめて続けよ」と言い、台帳は running へ戻る', async () => {
    const env = await build(jobOf());
    await env.pool.reattachRunner('runner-a');
    await vi.advanceTimersByTimeAsync(2_000);

    expect(env.resumes.map((command) => command.managerId)).toEqual(['mgr-1']);
    const message = env.resumes[0]?.message ?? '';
    expect(message).toContain('[system] runner の器が作り直された。');
    expect(message).toContain('完了を待っていた背景処理');
    expect(message).toContain('完了の知らせは来ない');
    expect(message).toContain('確かめてから、続きを進めよ');
    expect(await statusOf(env.pool)).toBe('running');
    await env.pool.stop();
  });

  it('デーモンの起動時の引き取り（restore）: runner に居ない背景待ちの done も resume で起こす', async () => {
    const env = await build(jobOf());
    await env.pool.restore();
    await vi.advanceTimersByTimeAsync(2_000);

    expect(env.resumes.map((command) => command.managerId)).toEqual(['mgr-1']);
    expect(env.resumes[0]?.message ?? '').toContain('完了の知らせは来ない');
    expect(await statusOf(env.pool)).toBe('running');
    await env.pool.stop();
  });

  it('対照: 背景待ちの印の無い done（手が空いただけ）は、取り直しでも起動時の引き取りでも起こさない', async () => {
    const env = await build(jobOf({ awaitingBackgroundSince: undefined }));
    await env.pool.restore();
    await env.pool.reattachRunner('runner-a');
    await vi.advanceTimersByTimeAsync(2_000);

    expect(env.resumes).toEqual([]);
    expect(await statusOf(env.pool)).toBe('done');
    await env.pool.stop();
  });

  it('対照: 印が上限（AWAITING_BACKGROUND_HOLD_LIMIT_MS）を過ぎた done は、終わった委譲として起こさない', async () => {
    const env = await build(
      jobOf({
        awaitingBackgroundSince: new Date(
          CLOCK - AWAITING_BACKGROUND_HOLD_LIMIT_MS - 60_000,
        ).toISOString(),
      }),
    );
    await env.pool.restore();
    await env.pool.reattachRunner('runner-a');
    await vi.advanceTimersByTimeAsync(2_000);

    expect(env.resumes).toEqual([]);
    expect(await statusOf(env.pool)).toBe('done');
    await env.pool.stop();
  });

  it('対照: runner にセッションがまだ居る（器は入れ替わっていない）背景待ちの done は、取り直しで起こさない', async () => {
    const env = await build(jobOf());
    env.sessions.set('mgr-1', {
      liveBackgroundTasks: 2,
      managerId: 'mgr-1',
      status: 'done',
      cwd: '/work/project',
      request: '調べて直して',
      waiting: [],
      sessionId: 'sess-mgr-1',
    });
    await env.pool.reattachRunner('runner-a');
    await vi.advanceTimersByTimeAsync(2_000);

    expect(env.resumes).toEqual([]);
    await env.pool.stop();
  });
});

describe('背景処理待ちの done のセッションが名簿から消えたら、⚠ の印（sessionMissingKind: unlisted）が立つ', () => {
  async function adoptedThenUnlisted(job: Job) {
    const env = await build(job);
    // デーモンの起動時に、runner がまだ背景待ちのセッションを開いていた（引き取るだけで resume しない）
    env.sessions.set('mgr-1', {
      liveBackgroundTasks: 2,
      managerId: 'mgr-1',
      status: 'done',
      cwd: '/work/project',
      request: '調べて直して',
      waiting: [],
      sessionId: 'sess-mgr-1',
    });
    await env.pool.restore();
    // その後、生存確認がそのセッションの居ない一覧を名乗る
    vi.setSystemTime(CLOCK + 10_000);
    env.entries = [
      entryOf({ sessions: [], sessionsObservedAt: new Date(CLOCK + 10_000).toISOString() }),
    ];
    const found = (await env.pool.list()).find((m) => m.managerId === 'mgr-1');
    await env.pool.stop();
    return { env, found };
  }

  it('背景待ちの done は印が立つ', async () => {
    const { env, found } = await adoptedThenUnlisted(jobOf());
    expect(env.resumes).toEqual([]);
    expect(found?.sessionMissingKind).toBe('unlisted');
    expect(found?.sessionMissingSince).toBe(new Date(CLOCK + 10_000).toISOString());
  });

  it('対照: 背景待ちの印の無い done は印が立たない（手が空いて畳まれているのが正常な回がある）', async () => {
    const { found } = await adoptedThenUnlisted(jobOf({ awaitingBackgroundSince: undefined }));
    expect(found?.sessionMissingSince).toBeUndefined();
    expect(found?.sessionMissingKind).toBeUndefined();
  });
});
