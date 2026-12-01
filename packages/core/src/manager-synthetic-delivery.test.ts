import { describe, expect, it } from 'vitest';

import { createManagerPool } from './manager.js';
import { createProfileService } from './profile-service.js';
import { fakeRunnerClient } from './runner-client.test-support.js';
import {
  createRunnerRegistry,
  runnerMessageCommandSchema,
  runnerResumeCommandSchema,
  type RunnerEvent,
  type RunnerManagerState,
  type RunnerProfileResult,
  type RunnerResumeCommand,
} from './runner-protocol.js';
import type { Job } from './schema.js';
import { createMemoryStores } from './testing.js';

// デーモン → runner へ渡す伝言のうち、alteroid だけで組んだ1通（鍵の回転の起こし直し・再起動の知らせ）だけが synthetic を名乗る。
// クローンの言葉（`caller`）は名乗らない。

const ID = 'mgr-synthetic';

const JOB: Job = {
  id: ID,
  managerId: ID,
  createdAt: '2026-10-25T00:00:00.000Z',
  updatedAt: '2026-10-25T01:00:00.000Z',
  status: 'running',
  summary: '調べもの',
  request: '調べておいて',
  cwd: '/work/project',
  sessionId: 'sess-synthetic',
  runnerId: 'runner-primary',
};

interface Delivered {
  text: string;
  synthetic: boolean | undefined;
}

function fakeRunner() {
  let emit: ((event: RunnerEvent) => void) | null = null;
  const alive: RunnerManagerState[] = [];
  const sends: Delivered[] = [];
  const resumes: RunnerResumeCommand[] = [];
  const runner = fakeRunnerClient({
    runnerId: 'runner-primary',
    async connect(onEvent) {
      emit = onEvent;
    },
    async resume(command): Promise<{ cwd: string }> {
      resumes.push(command);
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
    async send(_managerId, text, _attachments, synthetic) {
      sends.push({ text, synthetic });
      return true;
    },
    async stop(managerId) {
      const at = alive.findIndex((state) => state.managerId === managerId);
      if (at >= 0) alive.splice(at, 1);
    },
    async list() {
      return alive.map((state) => ({ ...state, waiting: [], liveBackgroundTasks: 0 }));
    },
    async setProfile(): Promise<RunnerProfileResult> {
      return { ok: false, error: 'この検証では使わない' };
    },
  });
  return {
    runner,
    sends,
    resumes,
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

async function setup() {
  const stores = createMemoryStores();
  await stores.jobs.putJob(JOB);
  const fake = fakeRunner();
  const registry = createRunnerRegistry([fake.runner]);
  const clock = { now: Date.parse('2026-10-26T00:00:00.000Z') };
  const key = { generation: 1, availability: 'ready' as 'ready' | 'cooling' };
  const pool = createManagerPool({
    stores,
    post: () => undefined,
    runners: registry,
    profile: createProfileService({ stores, runners: registry }),
    now: () => clock.now,
    tokenIdentity: () => ({ tokenId: 'tok-a', generation: key.generation }),
    tokenAvailability: async () => key.availability,
  });
  await pool.restore();
  return { pool, fake, stores, clock, key };
}

describe('再起動後の resume（restartNudge）', () => {
  it('⭐ 再起動の知らせを載せる resume は messageSynthetic: true を持つ', async () => {
    const s = await setup();
    const withMessage = s.fake.resumes.filter((command) => command.message !== undefined);
    expect(withMessage.length).toBeGreaterThan(0);
    for (const command of withMessage) expect(command.messageSynthetic).toBe(true);
    await s.pool.stop();
  });
});

describe('send の mode ごとの synthetic', () => {
  it('⭐ caller（クローンの伝言）は、生きたセッションへの send でも起こし直しの resume でも synthetic を名乗らない', async () => {
    const s = await setup();
    s.fake.resumes.length = 0;
    await s.pool.send(ID, 'クローンの伝言');
    await settle();
    const delivered = [
      ...s.fake.sends.map((entry) => entry.synthetic),
      ...s.fake.resumes.filter((c) => c.message !== undefined).map((c) => c.messageSynthetic),
    ];
    expect(delivered.length).toBeGreaterThan(0);
    for (const value of delivered) expect(value).toBeUndefined();
    await s.pool.stop();
  });

  it('⭐ 枠で止まった担当を鍵の回転で起こし直す送り（usage-rotation）は synthetic を名乗る', async () => {
    const s = await setup();
    s.key.availability = 'cooling';
    s.fake.push({
      type: 'closed',
      managerId: ID,
      status: 'failed',
      reason:
        "マネージャーのセッションが落ちた: You've hit your individual spend limit for this account.",
    } as RunnerEvent);
    await settle();
    expect((await s.stores.jobs.listJobs())[0]?.usageStoppedAt).toBeDefined();
    s.fake.resumes.length = 0;
    s.fake.sends.length = 0;
    s.key.generation = 2;
    s.key.availability = 'ready';
    await s.stores.tokens.replace([
      {
        id: 'tok-a',
        label: 'a',
        order: 0,
        updatedAt: new Date(s.clock.now + 60_000).toISOString(),
      },
    ]);
    s.clock.now += 120_000;

    expect(await s.pool.resumeStoppedByUsage()).toEqual([ID]);
    const delivered = [
      ...s.fake.sends.map((entry) => entry.synthetic),
      ...s.fake.resumes.filter((c) => c.message !== undefined).map((c) => c.messageSynthetic),
    ];
    expect(delivered.length).toBeGreaterThan(0);
    for (const value of delivered) expect(value).toBe(true);
    await s.pool.stop();
  });
});

describe('runner の口の schema（版のずれ）', () => {
  it('message の命令は synthetic の有無のどちらも受ける', () => {
    expect(runnerMessageCommandSchema.safeParse({ text: 'a' }).success).toBe(true);
    expect(runnerMessageCommandSchema.safeParse({ text: 'a', synthetic: true }).success).toBe(true);
    expect(runnerMessageCommandSchema.parse({ text: 'a', synthetic: true }).synthetic).toBe(true);
  });

  it('resume の命令は messageSynthetic の有無のどちらも受ける', () => {
    const base = { managerId: 'm', sessionId: 's', cwd: '/w', request: 'r', message: 'x' };
    expect(runnerResumeCommandSchema.safeParse(base).success).toBe(true);
    expect(
      runnerResumeCommandSchema.parse({ ...base, messageSynthetic: true }).messageSynthetic,
    ).toBe(true);
  });
});
