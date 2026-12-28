import { describe, expect, it } from 'vitest';

import { createManagerPool } from './manager.js';
import { createProfileService } from './profile-service.js';
import { fakeRunnerClient } from './runner-client.test-support.js';
import {
  createRunnerRegistry,
  type RunnerEvent,
  type RunnerManagerState,
  type RunnerProfileResult,
  type RunnerResumeCommand,
} from './runner-protocol.js';
import type { InboxEvent, Job } from './schema.js';
import type { Stores } from './store.js';
import { createMemoryStores } from './testing.js';

// 枠の起こし直しが走っている最中に supersedes で後継を立てても、前任を起こさない（#7050）。
// 入口の確かめ（#4861 / #4865）は resume より前の1回だけなので、resume が返るまでの間に立った後継は、
// resume の直前・直後と `running` を書く直前の見直しでしか拾えない。

const ID = 'mgr-old';

const JOB: Job = {
  id: ID,
  managerId: ID,
  createdAt: '2026-10-15T00:00:00.000Z',
  updatedAt: '2026-10-15T01:00:00.000Z',
  status: 'running',
  summary: '監査',
  request: '監査して',
  cwd: '/work/project',
  sessionId: 'sess-old',
  runnerId: 'runner-primary',
};

function fakeRunner() {
  let emit: ((event: RunnerEvent) => void) | null = null;
  const alive: RunnerManagerState[] = [];
  const resumes: RunnerResumeCommand[] = [];
  const starts: string[] = [];
  const control: {
    resumeGate?: Promise<void>;
    startGate?: Promise<void>;
    startFails?: boolean;
    // 真なら stop を受けても一覧から消えない（畳めたと確かめられない形）
    stopIgnored?: boolean;
  } = {};
  const runner = fakeRunnerClient({
    runnerId: 'runner-primary',
    async connect(onEvent) {
      emit = onEvent;
    },
    async start(command): Promise<{ cwd: string }> {
      starts.push(command.managerId);
      if (control.startGate !== undefined) await control.startGate;
      if (control.startFails === true) throw new Error('起動に失敗');
      return { cwd: command.cwd };
    },
    async resume(command): Promise<{ cwd: string }> {
      resumes.push(command);
      if (control.resumeGate !== undefined) await control.resumeGate;
      alive.push({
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
    async send() {
      return true;
    },
    async stop(managerId) {
      if (control.stopIgnored === true) return;
      const at = alive.findIndex((state) => state.managerId === managerId);
      if (at >= 0) alive.splice(at, 1);
    },
    async list() {
      return [...alive];
    },
    async setProfile(): Promise<RunnerProfileResult> {
      return { ok: false, error: 'この検証では使わない' };
    },
  });
  return {
    runner,
    resumes,
    starts,
    control,
    isAlive: (managerId: string) => alive.some((state) => state.managerId === managerId),
    // セッションが落ちた（closed）ことを runner の一覧にも写す
    forget(managerId: string): void {
      const at = alive.findIndex((state) => state.managerId === managerId);
      if (at >= 0) alive.splice(at, 1);
    },
    push(event: RunnerEvent): void {
      if (emit === null) throw new Error('connect されていない');
      emit(event);
    },
  };
}

async function settle(): Promise<void> {
  for (let i = 0; i < 40; i += 1) await Promise.resolve();
  await new Promise((resolve) => setTimeout(resolve, 0));
  for (let i = 0; i < 40; i += 1) await Promise.resolve();
  await new Promise((resolve) => setTimeout(resolve, 0));
}

async function failedByUsage(options: { sessionLoadGate?: { promise?: Promise<void> } } = {}) {
  const base = createMemoryStores();
  const loadGate = options.sessionLoadGate;
  // 生ログの預け先を持つ形: resume の材料を引いている間（runner.resume を出す前）で止められる
  const stores: Stores =
    loadGate === undefined
      ? base
      : {
          ...base,
          sessionStore: {
            append: async () => undefined,
            load: async () => {
              if (loadGate.promise !== undefined) await loadGate.promise;
              return null;
            },
          },
        };
  await stores.jobs.putJob(loadGate === undefined ? JOB : { ...JOB, projectKey: '-work-project' });
  const fake = fakeRunner();
  const registry = createRunnerRegistry([fake.runner]);
  const inbox: InboxEvent[] = [];
  const pool = createManagerPool({
    stores,
    post: (event) => inbox.push(event),
    runners: registry,
    profile: createProfileService({ stores, runners: registry }),
    synthesizedNoticeWindowMs: 0,
  });
  await pool.restore();
  fake.forget(ID);
  fake.push({
    type: 'closed',
    managerId: ID,
    status: 'failed',
    reason:
      "マネージャーのセッションが落ちた: You've hit your individual spend limit for this account.",
  } as RunnerEvent);
  await settle();
  expect((await stores.jobs.listJobs())[0]?.usageStoppedAt).toBeDefined();
  fake.resumes.length = 0;
  return { pool, fake, stores, inbox };
}

function noticesContaining(inbox: readonly InboxEvent[], needle: string): string[] {
  return inbox.flatMap((event) =>
    event.type === 'manager_message' && event.text.includes(needle) ? [event.text] : [],
  );
}

function rewokenNotices(inbox: readonly InboxEvent[]): string[] {
  return noticesContaining(inbox, '新しい鍵で起こし直した');
}

function gate(): { promise: Promise<void>; open: () => void } {
  let open: () => void = () => undefined;
  const promise = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { promise, open };
}

async function failureLines(stores: ReturnType<typeof createMemoryStores>): Promise<string[]> {
  return (await stores.journal.list({ types: ['exchange'] }))
    .map((e) => ('text' in e ? e.text : ''))
    .filter((text) => text.includes('届かなかった'));
}

describe('枠の起こし直しが走っている最中に supersedes で後継を立てても、前任は起き上がらない（#7050）', () => {
  it('対照: 起こし直しが終わった後（走っていない）に後継を立てれば、前任はその後起こされない', async () => {
    const s = await failedByUsage();
    const successor = await s.pool.start({ request: '後継', supersedes: ID });
    expect(await s.pool.resumeStoppedByUsage()).toEqual([]);
    expect(await s.pool.settleStalledUsageWakes()).toEqual([]);
    expect(s.fake.resumes).toHaveLength(0);
    expect((await s.stores.jobs.listJobs()).find((j) => j.id === ID)?.supersededBy).toBe(
      successor.managerId,
    );
    await s.pool.stop();
  });

  it('⭐ 起こし直しの resume が返る前に後継を立てたら、前任は起き上がらない（後継あり・起こし直しの知らせも出ない）', async () => {
    const s = await failedByUsage();
    let open: () => void = () => undefined;
    s.fake.control.resumeGate = new Promise<void>((resolve) => {
      open = resolve;
    });

    // 鍵の回転（またはその他の起こし直しの契機）で前任の起こし直しが始まり、runner の resume で止まっている
    const waking = s.pool.resumeStoppedByUsage();
    await settle();
    expect(s.fake.resumes).toHaveLength(1);

    // その間に後継を立てる（前任は台帳の上では failed のまま）
    const successor = await s.pool.start({ request: '後継', supersedes: ID });
    open();
    const nudged = await waking;
    await settle();

    const old = (await s.stores.jobs.listJobs()).find((j) => j.id === ID);
    expect(old?.supersededBy).toBe(successor.managerId);
    // 前任は起き上がらない（起こし直しの成果として数えない・知らせない・running にしない）
    expect(nudged, `nudged=${JSON.stringify(nudged)} status=${String(old?.status)}`).toEqual([]);
    expect(rewokenNotices(s.inbox)).toEqual([]);
    expect(old?.status).toBe('failed');
    // resume の途中だった分は畳んである（runner に前任のセッションが残らない）
    expect(s.fake.isAlive(ID)).toBe(false);
    // 「届かなかった」の失敗としては数えない
    expect(await failureLines(s.stores)).toEqual([]);
    // 印は下りていて、以後の起こし直しでも起こさない
    expect(old?.usageStoppedAt).toBeUndefined();
    expect(await s.pool.resumeStoppedByUsage()).toEqual([]);
    expect(await s.pool.settleStalledUsageWakes()).toEqual([]);
    expect(s.fake.resumes).toHaveLength(1);
    await s.pool.stop();
  });

  it('resume の材料を引いている間に後継が立ったら、runner へ resume を出さない', async () => {
    const loadGate: { promise?: Promise<void> } = {};
    const s = await failedByUsage({ sessionLoadGate: loadGate });
    const load = gate();
    loadGate.promise = load.promise;

    const waking = s.pool.resumeStoppedByUsage();
    await settle();
    expect(s.fake.resumes).toHaveLength(0);
    const successor = await s.pool.start({ request: '後継', supersedes: ID });
    load.open();
    expect(await waking).toEqual([]);
    await settle();

    expect(s.fake.resumes).toHaveLength(0);
    const old = (await s.stores.jobs.listJobs()).find((j) => j.id === ID);
    expect(old?.status).toBe('failed');
    expect(rewokenNotices(s.inbox)).toEqual([]);
    expect(noticesContaining(s.inbox, `後継 ${successor.managerId} が立ったので`)).toHaveLength(1);
    await s.pool.stop();
  });

  it('畳んだときの知らせは「起こし直した」ではなく「後継が立ったので起こさなかった（畳んだ）」と言う', async () => {
    const s = await failedByUsage();
    const resume = gate();
    s.fake.control.resumeGate = resume.promise;

    const waking = s.pool.resumeStoppedByUsage();
    await settle();
    const successor = await s.pool.start({ request: '後継', supersedes: ID });
    resume.open();
    await waking;
    await settle();

    expect(rewokenNotices(s.inbox)).toEqual([]);
    const notices = noticesContaining(s.inbox, '起こさなかった');
    expect(notices).toHaveLength(1);
    expect(notices[0]).toContain(`[${ID}] 後継 ${successor.managerId} が立ったので`);
    expect(notices[0]).toContain('畳んだ');
    expect(notices[0]).toContain('status=failed のまま');
    expect(notices[0]).not.toContain('manager_stop');
    await s.pool.stop();
  });

  it('前任を畳めたと確かめられなかったら、黙らず manager_stop で止めるよう知らせる（起こし直したとは言わない）', async () => {
    const s = await failedByUsage();
    const resume = gate();
    s.fake.control.resumeGate = resume.promise;
    s.fake.control.stopIgnored = true;

    const waking = s.pool.resumeStoppedByUsage();
    await settle();
    await s.pool.start({ request: '後継', supersedes: ID });
    resume.open();
    expect(await waking).toEqual([]);
    await settle();

    const old = (await s.stores.jobs.listJobs()).find((j) => j.id === ID);
    expect(old?.status).toBe('failed');
    expect(rewokenNotices(s.inbox)).toEqual([]);
    const notices = noticesContaining(s.inbox, '起こさなかった');
    expect(notices).toHaveLength(1);
    expect(notices[0]).toContain('止まったと確かめられなかった（not_stopped）');
    expect(notices[0]).toContain('manager_stop');
    await s.pool.stop();
  });

  it('引き継ぎの最中に resume が返ったら起こさず、後継の起動が失敗したら印が残っていて次の起こし直しで前任を起こす', async () => {
    const s = await failedByUsage();
    const resume = gate();
    const start = gate();
    s.fake.control.resumeGate = resume.promise;
    s.fake.control.startGate = start.promise;
    s.fake.control.startFails = true;

    const waking = s.pool.resumeStoppedByUsage();
    await settle();
    expect(s.fake.resumes).toHaveLength(1);
    // 後継の起動が runner で止まっている（引き継ぎの最中）
    const starting = s.pool.start({ request: '後継', supersedes: ID });
    await settle();
    resume.open();
    expect(await waking).toEqual([]);
    await settle();

    expect(s.fake.isAlive(ID)).toBe(false);
    expect(rewokenNotices(s.inbox)).toEqual([]);
    const pendingNotices = noticesContaining(s.inbox, '後継を立てている最中だったので');
    expect(pendingNotices).toHaveLength(1);
    expect(pendingNotices[0]).toContain('次の起こし直しで改めて起こす');
    expect((await s.stores.jobs.listJobs()).find((j) => j.id === ID)?.usageStoppedAt).toBeDefined();

    start.open();
    await expect(starting).rejects.toThrow('起動に失敗');
    s.fake.control.resumeGate = undefined;
    s.fake.control.startGate = undefined;

    // 印が残っているので、次の起こし直しで前任を起こす（後継が立たなかったので二重にはならない）
    expect(await s.pool.resumeStoppedByUsage()).toEqual([ID]);
    await settle();
    expect(s.fake.resumes).toHaveLength(2);
    expect(rewokenNotices(s.inbox)).toHaveLength(1);
    await s.pool.stop();
  });

  it('作業者の落ちからの起こし直し（wakeForWorkerLimit）でも、resume が返る前に後継が立ったら前任を起こさない', async () => {
    const stores = createMemoryStores();
    await stores.jobs.putJob(JOB);
    const fake = fakeRunner();
    const registry = createRunnerRegistry([fake.runner]);
    const inbox: InboxEvent[] = [];
    let availability: 'ready' | 'cooling' = 'cooling';
    const pool = createManagerPool({
      stores,
      post: (event) => inbox.push(event),
      runners: registry,
      profile: createProfileService({ stores, runners: registry }),
      synthesizedNoticeWindowMs: 0,
      tokenIdentity: () => ({ tokenId: 'tok-b', generation: 2 }),
      tokenAvailability: async () => availability,
    });
    await pool.restore();
    // 回転前の鍵で作業者が落ち、担当は done で手を止め、セッションも閉じた（現役の鍵はまだ ready でないので起こさない）
    fake.push({
      type: 'note',
      managerId: ID,
      text: '作業者（tool_use toolu-1）だけが利用上限で落ちた。',
      workerLimit: { raw: "You've hit your weekly limit", preRotationKey: true },
    } as RunnerEvent);
    fake.push({ type: 'report', managerId: ID, text: '終わった', status: 'done' } as RunnerEvent);
    await settle();
    fake.push({ type: 'closed', managerId: ID, status: 'done' } as RunnerEvent);
    fake.forget(ID);
    await settle();
    const before = (await stores.jobs.listJobs()).find((j) => j.id === ID);
    expect(before?.status).toBe('done');
    expect(before?.workerLimitStopped).toBeDefined();
    expect(before?.usageStoppedAt).toBeUndefined();
    fake.resumes.length = 0;

    const resume = gate();
    fake.control.resumeGate = resume.promise;
    availability = 'ready';
    const waking = pool.resumeStoppedByUsage();
    await settle();
    expect(fake.resumes).toHaveLength(1);
    const successor = await pool.start({ request: '後継', supersedes: ID });
    resume.open();
    expect(await waking).toEqual([]);
    await settle();

    const old = (await stores.jobs.listJobs()).find((j) => j.id === ID);
    expect(old?.supersededBy).toBe(successor.managerId);
    expect(old?.status).toBe('done');
    expect(old?.workerLimitStopped).toBeUndefined();
    expect(fake.isAlive(ID)).toBe(false);
    const recovered = (await stores.journal.list({ types: ['exchange'] }))
      .map((e) => ('text' in e ? e.text : ''))
      .filter((text) => text.includes('起こし直した') && text.includes('作業者の落ち'));
    expect(recovered).toEqual([]);
    expect(await failureLines(stores)).toEqual([]);
    expect(noticesContaining(inbox, `後継 ${successor.managerId} が立ったので`)).toHaveLength(1);
    // 印は戻らないので、以後の掃きでも起こさない
    expect(await pool.settleStalledUsageWakes()).toEqual([]);
    expect(fake.resumes).toHaveLength(1);
    await pool.stop();
  });

  it('依頼者の manager_send は、後継が立っていても見直しの対象にしない（従来どおり前任へ届ける）', async () => {
    const s = await failedByUsage();
    const successor = await s.pool.start({ request: '後継', supersedes: ID });
    const result = await s.pool.send(ID, '前任にも一言');
    expect(result.outcome).toBe('delivered');
    expect(s.fake.resumes).toHaveLength(1);
    expect((await s.stores.jobs.listJobs()).find((j) => j.id === ID)?.supersededBy).toBe(
      successor.managerId,
    );
    await s.pool.stop();
  });
});
