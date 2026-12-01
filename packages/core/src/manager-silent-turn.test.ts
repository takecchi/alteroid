import { afterEach, describe, expect, it, vi } from 'vitest';

import { describeSilentTurn } from './clone-tools-manager-describe.js';
import { AWAITING_BACKGROUND_HOLD_LIMIT_MS } from './job-awaiting-background.js';
import { createManagerPool, type ManagerPool, type ManagerSummary } from './manager.js';
import {
  MANAGER_SILENT_TURN_MS,
  silentTurnOf as silentTurnOfRecord,
} from './manager-silent-turn.js';
import { FakeRunnerClientBase, fakeRunnerClient } from './runner-client.test-support.js';
import {
  createRunnerRegistry,
  type RunnerClient,
  type RunnerEntry,
  type RunnerEvent,
  type RunnerManagerState,
  type RunnerResumeCommand,
} from './runner-protocol.js';
import { fakeRunnerRegistry } from './runner-registry.test-support.js';
import type { Job, JobLease } from './schema.js';
import { countManagerSituation, describeSituationParts } from './situation.js';
import { createMemoryStores } from './testing.js';

// 担当の手番（running・背景処理の完了待ちで閉じた done）のまま、報告も動きも 60 分無い委譲を「黙っている」と読む（#6883）。
// 止まり方（担当の固まり・器だけの消失・知らせの欠落・器の入れ替え）は問わない。印を出すだけで、起こし直さない・止めない・知らせない。
// ここが縛るのは、
//   - 線: 59 分では立たず 60 分で立つ。手番の外（返事待ち・ただの done・問いが開いている）では立たない。`updatedAt` は動きに数えない
//   - 長い作業: 作業者の tool_use が流れ続けていれば、何時間たっても立たない
//   - デーモンの再起動の直後: 台帳の時刻が古い委譲が一度に立たない。出来事が無ければ、見始めてから 60 分で立つ（見落とさない）
//   - 器の入れ替えの直後: resume で起こした委譲は一度に立たない。起こした後に黙れば 60 分で立つ
// 閾値の値そのものも縛るため、ここへ字面で置く。
const MINUTE = 60_000;
const THRESHOLD_MS = 60 * MINUTE;

// 走りかけの処理を残していない委譲が既定（#6887 より前の線の試験は、この既定のまま読む）。残している done は `doneWithLiveWork` で明示する
const silentTurnOf = (
  record: Parameters<typeof silentTurnOfRecord>[0],
  nowMs: number,
  observingSinceMs: number,
  doneWithLiveWork = false,
) => silentTurnOfRecord(record, nowMs, observingSinceMs, doneWithLiveWork);

describe('MANAGER_SILENT_TURN_MS', () => {
  it('60 分である（値を変えるときはこの定数1か所と、この試験を変える）', () => {
    expect(MANAGER_SILENT_TURN_MS).toBe(THRESHOLD_MS);
  });
});

describe('silentTurnOf（線の引き方）', () => {
  const NOW = Date.parse('2026-11-30T10:00:00.000Z');
  const BOOT = NOW - 5 * 60 * MINUTE;
  const ago = (ms: number) => new Date(NOW - ms).toISOString();
  function job(overrides: Partial<Job> = {}): Job {
    return {
      id: 'mgr-1',
      createdAt: '2026-11-30T00:00:00.000Z',
      updatedAt: ago(0),
      status: 'running',
      summary: 's',
      lastReportAt: ago(THRESHOLD_MS),
      ...overrides,
    };
  }

  it('running で最後の報告から 59 分では立たず、60 分で立つ（根拠は activity・起点は最後の報告）', () => {
    expect(
      silentTurnOf(
        { job: job({ lastReportAt: ago(THRESHOLD_MS - MINUTE) }), waiting: [] },
        NOW,
        BOOT,
      ),
    ).toBeUndefined();
    expect(silentTurnOf({ job: job(), waiting: [] }, NOW, BOOT)).toEqual({
      since: ago(THRESHOLD_MS),
      basis: 'activity',
    });
  });

  it('最後の動きは lastEventAt・lastReportAt・turnStartedAt の遅いほう（どれか1つが新しければ立たない）', () => {
    const old = ago(3 * THRESHOLD_MS);
    const fresh = ago(MINUTE);
    for (const recent of ['lastEventAt', 'lastReportAt', 'turnStartedAt'] as const) {
      const record = {
        job: job({
          lastReportAt: recent === 'lastReportAt' ? fresh : old,
          turnStartedAt: recent === 'turnStartedAt' ? fresh : old,
        }),
        lastEventAt: recent === 'lastEventAt' ? fresh : old,
        waiting: [],
      };
      expect(silentTurnOf(record, NOW, BOOT), recent).toBeUndefined();
    }
  });

  it('updatedAt は動きに数えない（デーモン自身の書き込み・退避の運び直しで進むため）', () => {
    expect(silentTurnOf({ job: job({ updatedAt: ago(0) }), waiting: [] }, NOW, BOOT)?.basis).toBe(
      'activity',
    );
  });

  it('背景処理の完了待ちで閉じた done（印が上限の内）は担当の手番なので立つ。上限を過ぎた印は立たない', () => {
    const awaiting = job({ status: 'done', awaitingBackgroundSince: ago(THRESHOLD_MS) });
    expect(silentTurnOf({ job: awaiting, waiting: [] }, NOW, BOOT)?.basis).toBe('activity');
    const expired = job({
      status: 'done',
      lastReportAt: ago(AWAITING_BACKGROUND_HOLD_LIMIT_MS + MINUTE),
      awaitingBackgroundSince: ago(AWAITING_BACKGROUND_HOLD_LIMIT_MS + MINUTE),
    });
    expect(
      silentTurnOf({ job: expired, waiting: [] }, NOW, NOW - 24 * THRESHOLD_MS),
    ).toBeUndefined();
  });

  it('手番の外では立たない: waiting_human・ただの done・終端・クローンへの問いが開いている running', () => {
    const stale = ago(5 * THRESHOLD_MS);
    for (const status of ['waiting_human', 'done', 'failed', 'lost', 'stopped'] as const) {
      expect(
        silentTurnOf(
          { job: job({ status, lastReportAt: stale }), waiting: [] },
          NOW,
          BOOT - THRESHOLD_MS * 10,
        ),
        status,
      ).toBeUndefined();
    }
    expect(
      silentTurnOf({ job: job({ lastReportAt: stale }), waiting: [{}] }, NOW, BOOT),
    ).toBeUndefined();
  });

  it('走りかけの処理を残した done は担当の手番なので、最後の動きから 59 分では立たず 60 分で立つ（根拠は activity）', () => {
    const done = (lastReportAt: string) => ({
      job: job({ status: 'done', lastReportAt }),
      waiting: [],
    });
    expect(silentTurnOf(done(ago(THRESHOLD_MS - MINUTE)), NOW, BOOT, true)).toBeUndefined();
    expect(silentTurnOf(done(ago(THRESHOLD_MS)), NOW, BOOT, true)).toEqual({
      since: ago(THRESHOLD_MS),
      basis: 'activity',
    });
  });

  it('走りかけの処理を残していないただの done は、何時間たっても立たない', () => {
    expect(
      silentTurnOf(
        { job: job({ status: 'done', lastReportAt: ago(5 * THRESHOLD_MS) }), waiting: [] },
        NOW,
        BOOT - 10 * THRESHOLD_MS,
        false,
      ),
    ).toBeUndefined();
  });

  it('走りかけの処理が在っても、クローンへの問いが開いている（waiting が空でない）done は立たない。running 以外の終端・waiting_human も立たない', () => {
    const stale = ago(5 * THRESHOLD_MS);
    expect(
      silentTurnOf(
        { job: job({ status: 'done', lastReportAt: stale }), waiting: [{}] },
        NOW,
        BOOT,
        true,
      ),
    ).toBeUndefined();
    for (const status of ['waiting_human', 'failed', 'lost', 'stopped'] as const) {
      expect(
        silentTurnOf(
          { job: job({ status, lastReportAt: stale }), waiting: [] },
          NOW,
          BOOT - 10 * THRESHOLD_MS,
          true,
        ),
        status,
      ).toBeUndefined();
    }
  });

  it('動きが見始めた時刻より前なら、起点を見始めた時刻へ寄せる（根拠は observing-since）', () => {
    const observing = NOW - THRESHOLD_MS + MINUTE;
    const record = { job: job({ lastReportAt: ago(10 * THRESHOLD_MS) }), waiting: [] };
    expect(silentTurnOf(record, NOW, observing)).toBeUndefined();
    expect(silentTurnOf(record, NOW + MINUTE, observing)).toEqual({
      since: new Date(observing).toISOString(),
      basis: 'observing-since',
    });
  });

  it('時刻が1つも読めない running も、見始めた時刻から数える（見落とさない）', () => {
    const record = { job: job({ lastReportAt: undefined }), waiting: [] };
    expect(silentTurnOf(record, BOOT + THRESHOLD_MS, BOOT)).toEqual({
      since: new Date(BOOT).toISOString(),
      basis: 'observing-since',
    });
  });
});

// ---- プールを通す: 時計は `createManagerPool({ now })` を進める ----

const START = Date.parse('2026-11-30T06:00:00.000Z');

class TalkingRunner extends FakeRunnerClientBase {
  readonly runnerId = 'runner-a';
  alive: RunnerManagerState[] = [];
  #onEvent: ((event: RunnerEvent) => unknown) | null = null;

  async connect(onEvent: (event: RunnerEvent) => unknown): Promise<void> {
    this.#onEvent = onEvent;
    await onEvent({ type: 'hello', runnerId: this.runnerId });
  }
  async list(): Promise<RunnerManagerState[]> {
    return this.alive;
  }
  async stop(managerId: string): Promise<void> {
    this.alive = this.alive.filter((entry) => entry.managerId !== managerId);
  }
  async setProfile() {
    return { ok: true as const };
  }
  async push(event: RunnerEvent): Promise<void> {
    await this.#onEvent?.(event);
    for (let i = 0; i < 20; i += 1) await new Promise<void>((resolve) => setImmediate(resolve));
  }
}

function runningJob(id: string, lastReportAt: string): Job {
  return {
    id,
    createdAt: '2026-11-29T20:00:00.000Z',
    updatedAt: lastReportAt,
    status: 'running',
    summary: '長い作業',
    request: '直して',
    cwd: '/work/project',
    sessionId: `sess-${id}`,
    runnerId: 'runner-a',
    lastReportAt,
  };
}

// `liveTasks` は runner が観測している背景処理の本数（委譲 id ごと）。書いた done は、背景処理待ちの印の無いまま走りかけの処理を残した委譲
async function livePool(jobs: readonly Job[], liveTasks: Readonly<Record<string, number>> = {}) {
  const stores = createMemoryStores();
  const runner = new TalkingRunner();
  for (const job of jobs) {
    await stores.jobs.putJob(job);
    const awaiting = job.status === 'done' && job.awaitingBackgroundSince !== undefined;
    const observedTasks = liveTasks[job.id];
    runner.alive.push({
      liveBackgroundTasks: observedTasks ?? (awaiting ? 1 : 0),
      managerId: job.id,
      status: awaiting || observedTasks !== undefined ? 'done' : 'running',
      cwd: '/work/project',
      request: '直して',
      waiting: [],
      sessionId: `sess-${job.id}`,
    });
  }
  const registry = createRunnerRegistry([runner]);
  let clock = START;
  const pool = createManagerPool({
    stores,
    post: () => undefined,
    runners: registry,
    now: () => clock,
  });
  await pool.restore();
  return {
    pool,
    runner,
    advance: (ms: number) => {
      clock += ms;
    },
    silentOf: async (id: string) => (await pool.list()).find((m) => m.managerId === id)?.silentTurn,
    close: async () => {
      await pool.stop();
      await registry.stop();
    },
  };
}

function workerToolUse(managerId: string): RunnerEvent {
  return { type: 'tool_use', managerId, actor: `worker:${managerId}:worker`, tool: 'Bash' };
}

describe('長い作業: 作業者の tool_use が流れ続けていれば、黙っているとは出さない', () => {
  it('作業者の tool_use が 10 分ごとに 3 時間届けば立たず、止まってから 59 分では立たず 60 分で立つ', async () => {
    const env = await livePool([runningJob('mgr-long', new Date(START).toISOString())]);
    try {
      for (let i = 0; i < 18; i += 1) {
        env.advance(10 * MINUTE);
        await env.runner.push(workerToolUse('mgr-long'));
        expect(await env.silentOf('mgr-long'), `${String((i + 1) * 10)} 分`).toBeUndefined();
      }
      const lastEventAt = new Date(START + 180 * MINUTE).toISOString();
      env.advance(THRESHOLD_MS - MINUTE);
      expect(await env.silentOf('mgr-long')).toBeUndefined();
      env.advance(MINUTE);
      expect(await env.silentOf('mgr-long')).toEqual({ since: lastEventAt, basis: 'activity' });
      // 動きが戻れば、次の読みでは下りる（印は算出するだけで、台帳に残らない）
      await env.runner.push(workerToolUse('mgr-long'));
      expect(await env.silentOf('mgr-long')).toBeUndefined();
    } finally {
      await env.close();
    }
  });

  // 担当は作業者を残して背景処理の完了待ちでターンを閉じ（done・awaitingBackgroundSince）、作業者だけが長い試験を回している形。
  // 実際の日誌（2026-11-30 06:12Z〜06:34Z の mgr-ea4fd611）でも、担当の Stop の後に担当の tool_use は無く、作業者の tool_use だけが 10 分未満の間隔で届いていた
  it('背景処理待ちの done: 担当が黙っていても作業者の tool_use が 10 分ごとに 3 時間届けば立たず、止まってから 59 分では立たず 60 分で立つ', async () => {
    const closedAt = new Date(START).toISOString();
    const env = await livePool([
      {
        ...runningJob('mgr-bg', closedAt),
        status: 'done',
        awaitingBackgroundSince: closedAt,
      },
    ]);
    try {
      const listed = (await env.pool.list()).find((m) => m.managerId === 'mgr-bg');
      expect(listed?.status).toBe('done');
      for (let i = 0; i < 18; i += 1) {
        env.advance(10 * MINUTE);
        await env.runner.push(workerToolUse('mgr-bg'));
        expect(await env.silentOf('mgr-bg'), `${String((i + 1) * 10)} 分`).toBeUndefined();
      }
      const lastEventAt = new Date(START + 180 * MINUTE).toISOString();
      env.advance(THRESHOLD_MS - MINUTE);
      expect(await env.silentOf('mgr-bg')).toBeUndefined();
      env.advance(MINUTE);
      expect(await env.silentOf('mgr-bg')).toEqual({ since: lastEventAt, basis: 'activity' });
      // 3 時間のあいだ担当のターンは始まっていない（印は背景処理待ちの done のまま判じた）
      expect((await env.pool.list()).find((m) => m.managerId === 'mgr-bg')?.status).toBe('done');
    } finally {
      await env.close();
    }
  });
});

describe('走りかけの処理を残した done（背景処理待ちの印の無いもの）', () => {
  it('runner が背景処理を観測している done には、動きが止まってから 59 分では印が付かず、60 分で付く。観測の無い done には付かない', async () => {
    // 生存確認の1周（10秒）で `/managers` が聞かれ、観測が名簿に載る
    vi.useFakeTimers({
      toFake: ['Date', 'setTimeout', 'setInterval', 'clearTimeout', 'clearInterval'],
    });
    vi.setSystemTime(START);
    const closedAt = new Date(START).toISOString();
    const done = (id: string): Job => ({ ...runningJob(id, closedAt), status: 'done' });
    const env = await livePool([done('mgr-live'), done('mgr-plain')], {
      'mgr-live': 2,
      'mgr-plain': 0,
    });
    try {
      await vi.advanceTimersByTimeAsync(10_000);
      const listed = (await env.pool.list()).find((m) => m.managerId === 'mgr-live');
      expect(listed?.status).toBe('done');
      expect(listed?.liveBackgroundTasks).toBe(2);
      expect(listed?.awaitingBackground).toBeUndefined();
      env.advance(THRESHOLD_MS - MINUTE);
      expect(await env.silentOf('mgr-live')).toBeUndefined();
      env.advance(MINUTE);
      expect(await env.silentOf('mgr-live')).toEqual({ since: closedAt, basis: 'activity' });
      expect(await env.silentOf('mgr-plain')).toBeUndefined();
    } finally {
      await env.close();
    }
  });
});

describe('デーモンの再起動の直後: 一度に全部は出さず、黙っている委譲は見落とさない', () => {
  it('台帳の最後の報告が何時間も前の running が3本あっても、起動の直後には1本も立たない。出来事が無ければ見始めてから 60 分で全部立つ', async () => {
    const stale = new Date(START - 5 * THRESHOLD_MS).toISOString();
    const ids = ['mgr-a', 'mgr-b', 'mgr-c'];
    const env = await livePool(ids.map((id) => runningJob(id, stale)));
    try {
      const listed = await env.pool.list();
      expect(listed.map((m) => m.silentTurn)).toEqual([undefined, undefined, undefined]);
      expect(countManagerSituation(listed).silentTurn).toBe(0);

      // mgr-b だけ作業者が動き続ける
      env.advance(30 * MINUTE);
      await env.runner.push(workerToolUse('mgr-b'));
      env.advance(THRESHOLD_MS - 30 * MINUTE - MINUTE);
      expect(countManagerSituation(await env.pool.list()).silentTurn).toBe(0);

      env.advance(MINUTE);
      const after = await env.pool.list();
      const observing = new Date(START).toISOString();
      expect(Object.fromEntries(after.map((m) => [m.managerId, m.silentTurn]))).toEqual({
        'mgr-a': { since: observing, basis: 'observing-since' },
        'mgr-b': undefined,
        'mgr-c': { since: observing, basis: 'observing-since' },
      });
    } finally {
      await env.close();
    }
  });

  it('見始める10分前の報告も、見始めた時刻へ寄せる: 見始めてから59分では立たず、60分で立つ（再起動の前の分は数えない）', async () => {
    const env = await livePool([runningJob('mgr-r', new Date(START - 10 * MINUTE).toISOString())]);
    try {
      env.advance(THRESHOLD_MS - MINUTE);
      expect(await env.silentOf('mgr-r')).toBeUndefined();
      env.advance(MINUTE);
      expect(await env.silentOf('mgr-r')).toEqual({
        since: new Date(START).toISOString(),
        basis: 'observing-since',
      });
    } finally {
      await env.close();
    }
  });
});

// ---- 器の入れ替え: 取り直し（`reattachRunner`）で resume する ----

const CLOCK = Date.parse('2026-11-30T01:30:00.000Z');

const EXPIRED: JobLease = {
  runnerId: 'runner-a',
  instanceId: 'boot-1',
  fence: 4,
  grantedAt: new Date(CLOCK - 2 * 3_600_000).toISOString(),
  seenAt: new Date(CLOCK - 3_600_000).toISOString(),
  ttlMs: 1_000,
};

function entryOf(): RunnerEntry {
  return {
    label: 'runner-a',
    state: 'connected',
    runnerId: 'runner-a',
    since: '2026-11-01T00:00:00.000Z',
    revision: { status: 'unheard' },
    instanceId: 'boot-2',
    instanceSince: new Date(CLOCK - 60_000).toISOString(),
  };
}

async function swappedPool(jobs: readonly Job[], resumeFails: ReadonlySet<string> = new Set()) {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  vi.setSystemTime(CLOCK);
  const resumes: RunnerResumeCommand[] = [];
  const sessions = new Map<string, RunnerManagerState>();
  const client: RunnerClient = fakeRunnerClient({
    runnerId: 'runner-a',
    async resume(command) {
      resumes.push(command);
      if (resumeFails.has(command.managerId)) throw new Error('resume に失敗した（試験用）');
      sessions.set(command.managerId, {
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
      return [...sessions.values()];
    },
  });
  const stores = createMemoryStores();
  for (const job of jobs) await stores.jobs.putJob(job);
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
      return [entryOf()];
    },
    noteManagerFailed() {
      /* この検証では使わない。 */
    },
    subscribe() {
      return () => {};
    },
    async stop() {},
  });
  const pool: ManagerPool = createManagerPool({
    stores,
    post: () => undefined,
    runners: registry,
    now: () => Date.now(),
  });
  return { pool, resumes };
}

function swappedJob(id: string, overrides: Partial<Job> = {}): Job {
  return {
    id,
    managerId: id,
    createdAt: '2026-11-29T20:00:00.000Z',
    updatedAt: '2026-11-30T01:20:00.000Z',
    status: 'running',
    summary: '作業者に調べさせている委譲',
    request: '調べて直して',
    cwd: '/work/project',
    sessionId: `sess-${id}`,
    runnerId: 'runner-a',
    lease: EXPIRED,
    // 最後の報告は入れ替えの3時間前（長いターンの途中）
    lastReportAt: new Date(CLOCK - 3 * THRESHOLD_MS).toISOString(),
    ...overrides,
  };
}

afterEach(() => {
  vi.useRealTimers();
});

describe('器の入れ替えの直後: resume で起こした委譲は一度に出さず、起こした後に黙れば見落とさない', () => {
  it('running 2本と背景処理待ちの done 1本が取り直しで resume されると、直後には1本も立たない。その後 59 分では立たず 60 分で全部立つ', async () => {
    const jobs = [
      swappedJob('mgr-1'),
      swappedJob('mgr-2'),
      swappedJob('mgr-3', {
        status: 'done',
        awaitingBackgroundSince: new Date(CLOCK - 9 * MINUTE).toISOString(),
      }),
    ];
    const env = await swappedPool(jobs);
    await env.pool.restore();
    await env.pool.reattachRunner('runner-a');
    await vi.advanceTimersByTimeAsync(2_000);
    expect(env.resumes.map((c) => c.managerId).sort()).toEqual(['mgr-1', 'mgr-2', 'mgr-3']);
    const resumedAt = Date.now();

    expect((await env.pool.list()).map((m) => m.silentTurn)).toEqual([
      undefined,
      undefined,
      undefined,
    ]);

    vi.setSystemTime(resumedAt + THRESHOLD_MS - MINUTE);
    expect(countManagerSituation(await env.pool.list()).silentTurn).toBe(0);
    vi.setSystemTime(resumedAt + THRESHOLD_MS + MINUTE);
    const after = await env.pool.list();
    expect(after.map((m) => m.silentTurn?.basis)).toEqual(['activity', 'activity', 'activity']);
    await env.pool.stop();
  });

  it('resume に失敗して running のまま残った委譲は見落とさない: 見始めてから59分では立たず60分で立ち、注記は［セッション無し］の印を指す', async () => {
    const env = await swappedPool([swappedJob('mgr-x')], new Set(['mgr-x']));
    await env.pool.restore();
    await env.pool.reattachRunner('runner-a');
    await vi.advanceTimersByTimeAsync(2_000);
    expect(env.resumes.map((c) => c.managerId)).toContain('mgr-x');
    const read = async () => (await env.pool.list()).find((m) => m.managerId === 'mgr-x');

    vi.setSystemTime(CLOCK + THRESHOLD_MS - MINUTE);
    expect((await read())?.silentTurn).toBeUndefined();
    vi.setSystemTime(CLOCK + THRESHOLD_MS);
    const listed = await read();
    expect(listed?.status).toBe('running');
    expect(listed?.sessionMissingSince).toBeDefined();
    // 最後の報告は3時間前だが、それはこのプールが見始める前の分で、起点は見始めた時刻（器の入れ替えの観測）
    expect(listed?.silentTurn).toEqual({
      since: new Date(CLOCK).toISOString(),
      basis: 'observing-since',
    });
    expect(listed === undefined ? '' : describeSilentTurn(listed)).toContain('同じ行の印');
    await env.pool.stop();
  });
});

// ---- 出す場所: いまの全体・manager_list の注記 ----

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
    silentTurn: { since: '2026-11-30T01:00:00.000Z', basis: 'activity' },
    ...overrides,
  };
}

describe('出す場所', () => {
  it('いまの全体: 横断する軸として本数と断りを出し、区分の合計には足さない', () => {
    const managers = [summaryOf(), summaryOf({ managerId: 'mgr-2', silentTurn: undefined })];
    const counts = countManagerSituation(managers);
    expect(counts.silentTurn).toBe(1);
    expect(counts.running).toBe(2);
    const parts = describeSituationParts({
      managers,
      runners: [],
      at: Date.parse('2026-11-30T02:00:00.000Z'),
    });
    const delegation = parts.find((p) => p.name === 'delegation')?.line ?? '';
    expect(delegation).toContain('担当の手番のまま報告も動きも 60 分以上無いのは 1 本');
    expect(parts.some((p) => p.name === 'silentTurnNotice')).toBe(true);
    const quiet = describeSituationParts({
      managers: [summaryOf({ silentTurn: undefined })],
      runners: [],
      at: Date.parse('2026-11-30T02:00:00.000Z'),
    });
    expect(quiet.some((p) => p.name === 'silentTurnNotice')).toBe(false);
    expect(quiet.find((p) => p.name === 'delegation')?.line ?? '').not.toContain('黙って');
  });

  it('行の注記: 止まり方が分からないときは manager_report で確かめよと言い、起こし直さないと名乗る', () => {
    const note = describeSilentTurn(summaryOf()) ?? '';
    expect(note).toContain('⚠ 黙っている');
    expect(note).toContain('最後の動きは 2026-11-30T01:00:00.000Z');
    expect(note).toContain('manager_report');
    expect(note).toContain('自動では起こし直さない');
    expect(describeSilentTurn(summaryOf({ silentTurn: undefined }))).toBeNull();
  });

  it('行の注記: 見始めた時刻が起点のときは、それより前の動きは分からないと名乗る', () => {
    const note =
      describeSilentTurn(
        summaryOf({ silentTurn: { since: '2026-11-30T01:00:00.000Z', basis: 'observing-since' } }),
      ) ?? '';
    expect(note).toContain('デーモンがこの委譲を見始めた時刻');
  });

  it('行の注記: 枠で止まっている委譲では、枠の ⚠ を指すだけにする（止まり方を2つの文で説明しない）', () => {
    const note =
      describeSilentTurn(summaryOf({ usageStoppedAt: '2026-11-30T00:30:00.000Z' })) ?? '';
    expect(note).toContain('上の ⚠ 枠(利用上限)で止まっている を見ること');
    expect(note).not.toContain('manager_report');
  });

  it('行の注記: 宛先の消失・runner 消失・セッション無しが付いた委譲では、その印を指すだけにする', () => {
    expect(describeSilentTurn(summaryOf({ runnerVanished: true })) ?? '').toContain(
      '宛先の runner が名簿から消えている を見ること',
    );
    for (const overrides of [
      { runnerLostSince: '2026-11-30T00:30:00.000Z' },
      { sessionMissingSince: '2026-11-30T00:30:00.000Z' },
    ]) {
      const note = describeSilentTurn(summaryOf(overrides)) ?? '';
      expect(note).toContain('同じ行の印');
      expect(note).not.toContain('manager_report');
    }
  });
});
