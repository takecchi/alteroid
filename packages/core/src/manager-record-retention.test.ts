import { describe, expect, it, vi } from 'vitest';

import { createManagerPool } from './manager.js';
import { fakeRunnerClient } from './runner-client.test-support.js';
import {
  createRunnerRegistry,
  type RunnerClient,
  type RunnerEvent,
  type RunnerManagerState,
  type RunnerResumeCommand,
} from './runner-protocol.js';
import type { Job } from './schema.js';
import { createMemoryStores } from './testing.js';

const OLD = '2026-11-01T00:00:00.000Z';
const NOW = '2026-12-17T00:00:00.000Z';
// 14 日前
const BEFORE = '2026-12-03T00:00:00.000Z';

function doneJob(id: string, over: Partial<Job> = {}): Job {
  return {
    id,
    createdAt: OLD,
    updatedAt: OLD,
    status: 'done',
    summary: '調べ物',
    sessionId: `sess-${id}`,
    projectKey: 'proj-1',
    runnerId: 'runner-primary',
    ...over,
  };
}

function trackingRunner(resumeGate?: Promise<void>): {
  runner: RunnerClient;
  resumeCalls: RunnerResumeCommand[];
} {
  const resumeCalls: RunnerResumeCommand[] = [];
  const runner = fakeRunnerClient({
    runnerId: 'runner-primary',
    async resume(command): Promise<{ cwd: string }> {
      resumeCalls.push(command);
      if (resumeGate) await resumeGate;
      return { cwd: command.cwd };
    },
    async setProfile() {
      return { ok: true as const };
    },
  });
  return { runner, resumeCalls };
}

async function setup(jobs: Job[], resumeGate?: Promise<void>) {
  const stores = createMemoryStores();
  for (const job of jobs) await stores.jobs.putJob(job);
  const { runner, resumeCalls } = trackingRunner(resumeGate);
  const pool = createManagerPool({
    stores,
    post: () => {},
    runners: createRunnerRegistry([runner]),
    now: () => Date.parse(NOW),
  });
  await pool.restore();
  return { stores, pool, resumeCalls };
}

describe('retentionCheckOf() — 保持の掃除が消してはいけない委譲を理由つきで言う', () => {
  it.each([
    ['running', { status: 'running' as const }, 'running'],
    // `restore()` が返事待ちの委譲を起こし直して running にする。どちらでも消さないことを縛る（理由は状態が決める）
    ['waiting_human（restore で running に戻る）', { status: 'waiting_human' as const }, 'running'],
    ['lost', { status: 'lost' as const }, 'lost'],
    ['背景処理待ち', { awaitingBackgroundSince: OLD }, 'awaiting_background'],
    [
      '預かった伝言',
      { heldMessages: [{ text: 'x', heldAt: OLD, reason: 'declined' }] },
      'held_messages',
    ],
    ['枠で止まって自動で起こし直す予定', { usageStoppedAt: OLD }, 'usage_stopped'],
    ['まだ日数に達していない', { updatedAt: '2026-12-10T00:00:00.000Z' }, 'not_old_enough'],
  ] as const)('%s は %s で除外される', async (_label, over, reason) => {
    const { pool } = await setup([doneJob('mgr-a', over as Partial<Job>)]);

    expect(await pool.retentionCheckOf('mgr-a', { updatedBefore: BEFORE })).toEqual({
      kind: 'excluded',
      reason,
    });
  });

  it('終端で古く、何も保留していない委譲は ok。台帳に無い id は missing', async () => {
    const { pool } = await setup([doneJob('mgr-a')]);

    expect(await pool.retentionCheckOf('mgr-a', { updatedBefore: BEFORE })).toEqual({ kind: 'ok' });
    expect(await pool.retentionCheckOf('mgr-nothing', { updatedBefore: BEFORE })).toEqual({
      kind: 'missing',
    });
  });

  it('送信の途中の委譲は sending で除外される（送信が終われば外れる）', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const { pool } = await setup([doneJob('mgr-a')], gate);

    const sending = pool.send('mgr-a', 'こんにちは');
    // 送信が runner の resume で止まっている間
    for (let i = 0; i < 50; i += 1) await Promise.resolve();
    expect(await pool.retentionCheckOf('mgr-a')).toEqual({ kind: 'excluded', reason: 'sending' });

    release();
    await sending;
    expect((await pool.retentionCheckOf('mgr-a')).kind).toBe('excluded');
    expect(await pool.retentionCheckOf('mgr-a')).not.toEqual({
      kind: 'excluded',
      reason: 'sending',
    });
  });
});

describe('retentionCheckOf({ excludeAttached }) — 退避の保持だけが、runner で生きているセッションを守る', () => {
  /** runner で走っていた委譲を拾い直し、report で done にする（セッションは閉じない＝ attached のまま）。 */
  async function attachedDone() {
    const stores = createMemoryStores();
    await stores.jobs.putJob(doneJob('mgr-a', { status: 'running', cwd: '/work/project' }));
    let emit: ((event: RunnerEvent) => void) | null = null;
    const alive: RunnerManagerState[] = [
      {
        liveBackgroundTasks: 0,
        managerId: 'mgr-a',
        status: 'running',
        cwd: '/work/project',
        request: '調べて',
        waiting: [],
        sessionId: 'sess-mgr-a',
      },
    ];
    const runner = fakeRunnerClient({
      runnerId: 'runner-primary',
      async connect(onEvent) {
        emit = onEvent;
      },
      async list() {
        return [...alive];
      },
      async setProfile() {
        return { ok: true as const };
      },
    });
    // 拾い直しと report は OLD に起きた（`updatedAt` が古いまま、日数の理由に当たらない）
    const pool = createManagerPool({
      stores,
      post: () => {},
      runners: createRunnerRegistry([runner]),
      now: () => Date.parse(OLD),
    });
    await pool.restore();
    emit!({ type: 'report', managerId: 'mgr-a', text: '終わった', status: 'done' });
    await vi.waitFor(async () => {
      expect((await stores.jobs.getJob('mgr-a'))?.status).toBe('done');
    });
    return { pool, stores };
  }

  it('attached の done の像は、excludeAttached を渡すと live_session で除外される', async () => {
    const { pool } = await attachedDone();

    expect(
      await pool.retentionCheckOf('mgr-a', { updatedBefore: BEFORE, excludeAttached: true }),
    ).toEqual({ kind: 'excluded', reason: 'live_session' });
  });

  it('excludeAttached を渡さない判定（生ログの消去・markSessionPurged）は attached を見ない（この変更で生ログの側の条件を変えていない）', async () => {
    const { pool } = await attachedDone();

    expect(await pool.retentionCheckOf('mgr-a', { updatedBefore: BEFORE })).toEqual({ kind: 'ok' });
  });

  it('状態の理由が先: running の像は attached でも running と数える（live_session へ潰さない）', async () => {
    const { pool } = await setup([doneJob('mgr-a', { status: 'running' })]);

    expect(
      await pool.retentionCheckOf('mgr-a', { updatedBefore: BEFORE, excludeAttached: true }),
    ).toEqual({ kind: 'excluded', reason: 'running' });
  });

  it('runner にセッションの無い done の像（restore が載せただけ）は、excludeAttached を渡しても ok', async () => {
    const { pool } = await setup([doneJob('mgr-a')]);

    expect(
      await pool.retentionCheckOf('mgr-a', { updatedBefore: BEFORE, excludeAttached: true }),
    ).toEqual({ kind: 'ok' });
  });
});

describe('markSessionPurged() — 印は ManagerPool を通し、条件を確かめてから立てる', () => {
  it('条件に合えば印を台帳へ書く（状態は done のまま）', async () => {
    const { pool, stores } = await setup([doneJob('mgr-a')]);

    const mark = await pool.markSessionPurged('mgr-a', { updatedBefore: BEFORE });

    expect(mark).toEqual({ kind: 'marked', at: NOW });
    const job = await stores.jobs.getJob('mgr-a');
    expect(job?.sessionPurgedAt).toBe(NOW);
    expect(job?.status).toBe('done');
    // 2回目は条件を見直さず、印はそのまま
    expect(await pool.markSessionPurged('mgr-a', { updatedBefore: BEFORE })).toEqual({
      kind: 'already_marked',
      at: NOW,
    });
  });

  it('除外される委譲には印を立てず、台帳にも書かない', async () => {
    const { pool, stores } = await setup([
      doneJob('mgr-held', { heldMessages: [{ text: 'x', heldAt: OLD, reason: 'declined' }] }),
      doneJob('mgr-lost', { status: 'lost' }),
    ]);

    expect(await pool.markSessionPurged('mgr-held', { updatedBefore: BEFORE })).toEqual({
      kind: 'excluded',
      reason: 'held_messages',
    });
    expect(await pool.markSessionPurged('mgr-lost', { updatedBefore: BEFORE })).toEqual({
      kind: 'excluded',
      reason: 'lost',
    });
    expect(await pool.markSessionPurged('mgr-none', { updatedBefore: BEFORE })).toEqual({
      kind: 'missing',
    });
    expect((await stores.jobs.getJob('mgr-held'))?.sessionPurgedAt).toBeUndefined();
    expect((await stores.jobs.getJob('mgr-lost'))?.sessionPurgedAt).toBeUndefined();
  });

  it('台帳へ書けなければ投げ、印は像にも残らない（消す前提を作らない）', async () => {
    const { pool, stores } = await setup([doneJob('mgr-a')]);
    // 像を先に作る（send は像を読み込む。ここでは resume を投げない読みで十分）
    await pool.get('mgr-a');
    const original = stores.jobs.putJob.bind(stores.jobs);
    stores.jobs.putJob = async () => {
      throw new Error('台帳が書けない');
    };

    await expect(pool.markSessionPurged('mgr-a', { updatedBefore: BEFORE })).rejects.toThrow(
      '台帳が書けない',
    );

    stores.jobs.putJob = original;
    expect((await stores.jobs.getJob('mgr-a'))?.sessionPurgedAt).toBeUndefined();
    expect(await pool.markSessionPurged('mgr-a', { updatedBefore: BEFORE })).toEqual({
      kind: 'marked',
      at: NOW,
    });
  });
});

describe('印のある委譲への manager_send', () => {
  it('resume を投げる前に session_missing で断り、状態は done のまま動かない', async () => {
    const { pool, stores, resumeCalls } = await setup([doneJob('mgr-a')]);
    await pool.markSessionPurged('mgr-a', { updatedBefore: BEFORE });

    const result = await pool.send('mgr-a', '続きをお願い');

    expect(result.outcome).toBe('session_missing');
    expect(result.detail).toContain('保持の期限');
    expect(result.detail).toContain('新しく委譲すること');
    expect(resumeCalls).toHaveLength(0);
    expect((await stores.jobs.getJob('mgr-a'))?.status).toBe('done');
    expect((await pool.get('mgr-a'))?.status).toBe('done');
  });

  it('再起動（新しい ManagerPool）をまたいでも、印は台帳から読まれて断る', async () => {
    const first = await setup([doneJob('mgr-a')]);
    await first.pool.markSessionPurged('mgr-a', { updatedBefore: BEFORE });
    const { runner, resumeCalls } = trackingRunner();
    const restarted = createManagerPool({
      stores: first.stores,
      post: () => {},
      runners: createRunnerRegistry([runner]),
      now: () => Date.parse(NOW),
    });
    await restarted.restore();

    const result = await restarted.send('mgr-a', '続きをお願い');

    expect(result.outcome).toBe('session_missing');
    expect(resumeCalls).toHaveLength(0);
  });

  it('印の無い委譲への send は今までどおり resume で届く（印の判定が他へ漏れない）', async () => {
    const { pool, resumeCalls } = await setup([doneJob('mgr-a')]);

    const result = await pool.send('mgr-a', '続きをお願い');

    expect(result.outcome).not.toBe('session_missing');
    expect(resumeCalls).toHaveLength(1);
  });

  it('印を立てている最中（台帳へ書き終わる前）に始まった send も resume を投げない', async () => {
    const { pool, stores, resumeCalls } = await setup([doneJob('mgr-a')]);
    const original = stores.jobs.putJob.bind(stores.jobs);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    stores.jobs.putJob = async (job) => {
      await gate;
      return original(job);
    };

    const marking = pool.markSessionPurged('mgr-a', { updatedBefore: BEFORE });
    const sending = await pool.send('mgr-a', '続き');
    release();
    await marking;

    expect(sending.outcome).toBe('session_missing');
    expect(resumeCalls).toHaveLength(0);
  });
});
