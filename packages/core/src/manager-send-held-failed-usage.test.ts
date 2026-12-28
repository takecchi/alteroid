import { describe, expect, it } from 'vitest';

import { createManagerPool, type ManagerPoolOptions } from './manager.js';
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
import { captureStderr, createMemoryStores } from './testing.js';

// 預かり（世代の食い違い＋背景処理で畳めない）の最中に、枠の印が立ったまま failed で終端した委譲へ manager_send したら、
// 見回りは今どおり枠の起こし直しを待ち（#4854）、manager_send だけは resume を試して預かった順に届ける（#7048）。

const JOB: Job = {
  id: 'mgr-held-failed',
  managerId: 'mgr-held-failed',
  createdAt: '2026-10-16T00:00:00.000Z',
  updatedAt: '2026-10-16T01:00:00.000Z',
  status: 'running',
  summary: '調べもの',
  request: '調べておいて',
  cwd: '/work/project',
  sessionId: 'sess-1',
  runnerId: 'runner-primary',
};

const LIMIT_TEXT = "You've hit your weekly limit · resets Oct 20, 3am (UTC)";

function fakeRunner() {
  let emit: ((event: RunnerEvent) => void) | null = null;
  const alive: RunnerManagerState[] = [];
  const resumes: RunnerResumeCommand[] = [];
  const sends: { managerId: string; text: string }[] = [];
  // `resumeGate`: resume を外から開けるまで返さない。1本目の resume が走っている間に2本目の契機を流すため
  const behavior: { background: number; failResume: boolean; resumeGate?: Promise<void> } = {
    background: 0,
    failResume: false,
  };
  const runner = fakeRunnerClient({
    runnerId: 'runner-primary',
    async connect(onEvent) {
      emit = onEvent;
    },
    async start(command): Promise<{ cwd: string }> {
      return { cwd: command.cwd };
    },
    async resume(command): Promise<{ cwd: string }> {
      resumes.push(command);
      if (behavior.resumeGate !== undefined) await behavior.resumeGate;
      if (behavior.failResume) throw new Error('resume が落ちた（fork 拒否の想定）');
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
    async send(managerId, text) {
      sends.push({ managerId, text });
      return true;
    },
    async stop(managerId) {
      const at = alive.findIndex((state) => state.managerId === managerId);
      if (at >= 0) alive.splice(at, 1);
    },
    async list() {
      return alive.map((state) => ({
        ...state,
        waiting: [],
        liveBackgroundTasks: behavior.background,
      }));
    },
    async setProfile(): Promise<RunnerProfileResult> {
      return { ok: false, error: 'この検証では使わない' };
    },
  });
  return {
    runner,
    resumes,
    sends,
    behavior,
    alive,
    push(event: RunnerEvent): void {
      if (emit === null) throw new Error('connect されていない');
      emit(event);
    },
  };
}

async function settle(): Promise<void> {
  for (let i = 0; i < 20; i += 1) await Promise.resolve();
  await new Promise((resolve) => setTimeout(resolve, 0));
}

function gate(): { promise: Promise<void>; open: () => void } {
  let open: () => void = () => undefined;
  const promise = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { promise, open };
}

/** 現役の鍵が ready（自動の起こし直しが動く）か cooling（動かない）か。 */
type KeyState = 'ready' | 'cooling';

async function setup(key: KeyState) {
  const stores = createMemoryStores();
  await stores.jobs.putJob(JOB);
  const fake = fakeRunner();
  const registry = createRunnerRegistry([fake.runner]);
  const inbox: InboxEvent[] = [];
  let identity = { tokenId: 'tok-old', generation: 10 };
  const availability: ManagerPoolOptions['tokenAvailability'] = async (tokenId) =>
    tokenId === 'tok-new' && key === 'ready' ? 'ready' : 'cooling';
  const pool = createManagerPool({
    stores,
    post: (event) => inbox.push(event),
    runners: registry,
    profile: createProfileService({ stores, runners: registry }),
    tokenIdentity: () => ({ ...identity }),
    tokenAvailability: availability,
  });
  await pool.restore();
  // 背景処理 1 本を残した done（背景処理の完了で起きるターンの前段）
  fake.alive.push({
    liveBackgroundTasks: 1,
    managerId: JOB.id,
    status: 'running',
    cwd: JOB.cwd ?? '/work/project',
    request: JOB.request ?? '調べておいて',
    waiting: [],
    sessionId: 'sess-1',
  });
  fake.push({ type: 'report', managerId: JOB.id, text: '終わった', status: 'done' } as RunnerEvent);
  await settle();
  fake.behavior.background = 1;
  fake.resumes.length = 0;
  fake.sends.length = 0;
  const rotate = (): void => {
    identity = { tokenId: 'tok-new', generation: 11 };
  };
  return { pool, fake, stores, inbox, rotate };
}

type Harness = Awaited<ReturnType<typeof setup>>;

async function jobOf(s: Harness): Promise<Job | undefined> {
  return (await s.stores.jobs.listJobs()).find((entry) => entry.id === JOB.id);
}

async function heldTexts(s: Harness): Promise<string[]> {
  return ((await jobOf(s))?.heldMessages ?? []).map((item) => item.text);
}

async function releasedDecisions(s: Harness) {
  return (await s.stores.journal.list({ types: ['decision'] })).filter((e) =>
    JSON.stringify(e).includes('届けずに捨てた'),
  );
}

/**
 * 古い鍵で 429 の印 → 鍵が回る → 預かり（`first`）→ exited with code 1 で failed。
 * `failWake` なら、終端時の自動の起こし直しの resume を落とす（器の fork 拒否などの想定）。
 * 戻ったとき: failed・印あり・預かり `[first]`。resume の記録は空にしてある。
 */
async function heldThenFailed(s: Harness, first: string, options: { failWake?: boolean } = {}) {
  s.rotate();
  s.fake.push({
    type: 'usage_notice',
    managerId: JOB.id,
    notice: { kind: 'reached', text: LIMIT_TEXT },
  } as RunnerEvent);
  await settle();
  expect((await s.pool.send(JOB.id, first)).outcome).toBe('held');
  s.fake.behavior.background = 0;
  s.fake.alive.length = 0;
  s.fake.behavior.failResume = options.failWake === true;
  await captureStderr(async () => {
    s.fake.push({
      type: 'closed',
      managerId: JOB.id,
      status: 'failed',
      reason: 'Error: Claude Code process exited with code 1',
    } as RunnerEvent);
    await settle();
  });
  s.fake.behavior.failResume = false;
  const job = await jobOf(s);
  expect(job?.status).toBe('failed');
  expect(job?.usageStoppedAt).toBeDefined();
  expect(await heldTexts(s)).toEqual([first]);
  s.fake.resumes.length = 0;
}

function expectInOrder(text: string, parts: string[]): void {
  const at = parts.map((part) => text.indexOf(part));
  for (const [index, position] of at.entries()) {
    expect(position, `${parts[index] ?? ''} が本文に無い`).toBeGreaterThanOrEqual(0);
  }
  expect([...at].sort((a, b) => a - b)).toEqual(at);
}

describe('預かり中に枠の印付きで failed へ終端した委譲への manager_send は resume を試す（#7048）', () => {
  it('前提: 現役の鍵が ready なら、終端の時点で自動の起こし直しが resume し、預かりも届く', async () => {
    const s = await setup('ready');
    s.rotate();
    s.fake.push({
      type: 'usage_notice',
      managerId: JOB.id,
      notice: { kind: 'reached', text: LIMIT_TEXT },
    } as RunnerEvent);
    await settle();
    expect((await s.pool.send(JOB.id, '伝言A')).outcome).toBe('held');
    s.fake.behavior.background = 0;
    s.fake.alive.length = 0;
    s.fake.push({
      type: 'closed',
      managerId: JOB.id,
      status: 'failed',
      reason: 'Error: Claude Code process exited with code 1',
    } as RunnerEvent);
    await settle();
    expect(s.fake.resumes).toHaveLength(1);
    expect((await jobOf(s))?.usageStoppedAt).toBeUndefined();
    await s.pool.deliverHeldMessages?.();
    expect(await heldTexts(s)).toEqual([]);
    await s.pool.stop();
  });

  it('⭐ 自動の起こし直しが resume に失敗して印が残った後、manager_send は resume を試し、預かった順に届ける', async () => {
    const s = await setup('ready');
    await heldThenFailed(s, '伝言A', { failWake: true });

    const second = await s.pool.send(JOB.id, '伝言B');

    expect(second.outcome, second.detail).toBe('delivered');
    expect(s.fake.resumes).toHaveLength(1);
    expectInOrder(s.fake.resumes[0]?.message ?? '', ['伝言A', '伝言B']);
    expect(await heldTexts(s)).toEqual([]);
    expect(await releasedDecisions(s)).toHaveLength(0);
    await s.pool.stop();
  });

  it('⭐ 現役の鍵が冷却中でも manager_send は resume を試す。その後また 429 で落ちても、本文は日誌に残り、印も残る', async () => {
    const s = await setup('cooling');
    await heldThenFailed(s, '伝言A');

    const second = await s.pool.send(JOB.id, '伝言B');
    expect(second.outcome, second.detail).toBe('delivered');
    expect(s.fake.resumes).toHaveLength(1);
    expectInOrder(s.fake.resumes[0]?.message ?? '', ['伝言A', '伝言B']);

    // 起こしたセッションが同じ枠に当たって落ちる（預かりの無い経路と同じ動き）
    s.fake.push({
      type: 'report',
      managerId: JOB.id,
      text: `[failed] ${LIMIT_TEXT}`,
      status: 'done',
      failure: { code: 'rate_limit', via: 'assistant', status: 429 },
    } as RunnerEvent);
    await settle();

    expect((await jobOf(s))?.usageStoppedAt).toBeDefined();
    const outbound = (await s.stores.journal.list({ types: ['exchange'] })).filter((e) => {
      const text = JSON.stringify(e);
      return text.includes('伝言A') && text.includes('伝言B');
    });
    expect(outbound.length).toBeGreaterThanOrEqual(1);
    expect(await releasedDecisions(s)).toHaveLength(0);
    await s.pool.stop();
  });

  it('見回り（poll）は今どおり resume せず、枠の起こし直しを待って預かりを保つ（#4854）', async () => {
    const s = await setup('cooling');
    await heldThenFailed(s, '伝言A');

    await s.pool.deliverHeldMessages?.();

    expect(s.fake.resumes).toHaveLength(0);
    expect(await heldTexts(s)).toEqual(['伝言A']);
    expect(await releasedDecisions(s)).toHaveLength(0);
    await s.pool.stop();
  });

  it('⭐ manager_send の resume が落ちても、本文は返さず預かったまま（順序も崩れない）、返事で「枠の起こし直しを待っている」と理由を言う', async () => {
    const s = await setup('cooling');
    await heldThenFailed(s, '伝言A');

    s.fake.behavior.failResume = true;
    let second: Awaited<ReturnType<typeof s.pool.send>> | undefined;
    await captureStderr(async () => {
      second = await s.pool.send(JOB.id, '伝言B');
    });

    expect(s.fake.resumes).toHaveLength(1);
    expect(second?.outcome).toBe('held');
    expect(second?.detail).toContain('枠の起こし直しを待っている');
    expect(second?.detail).toContain('いま resume を試したが届かなかった');
    expect(second?.detail).toContain('預かっている 2 通');
    expect(second?.detail).not.toContain('残っている背景処理を捨ててよいなら');
    expect(await heldTexts(s)).toEqual(['伝言A', '伝言B']);
    expect(await releasedDecisions(s)).toHaveLength(0);
    await s.pool.stop();
  });

  it('⭐ 預かりが 2 通以上のとき、manager_send の resume が成功したら古い順に全部届く', async () => {
    const s = await setup('cooling');
    await heldThenFailed(s, '伝言A');
    s.fake.behavior.failResume = true;
    await captureStderr(async () => {
      expect((await s.pool.send(JOB.id, '伝言B')).outcome).toBe('held');
    });
    expect(await heldTexts(s)).toEqual(['伝言A', '伝言B']);
    s.fake.behavior.failResume = false;
    s.fake.resumes.length = 0;

    const third = await s.pool.send(JOB.id, '伝言C');

    expect(third.outcome, third.detail).toBe('delivered');
    expect(third.detail).toContain('3 通');
    expect(s.fake.resumes).toHaveLength(1);
    expectInOrder(s.fake.resumes[0]?.message ?? '', ['伝言A', '伝言B', '伝言C']);
    expect(await heldTexts(s)).toEqual([]);
    await s.pool.stop();
  });

  describe('枠の起こし直しと重ねない（resume を2回打たない・印を二重に下ろさない）', () => {
    it('manager_send の resume の最中に枠の起こし直しが来ても、待って重ねない（resume は1回）', async () => {
      const s = await setup('cooling');
      await heldThenFailed(s, '伝言A');
      const resumeGate = gate();
      s.fake.behavior.resumeGate = resumeGate.promise;

      const sending = s.pool.send(JOB.id, '伝言B');
      await settle();
      expect(s.fake.resumes).toHaveLength(1);
      const waking = s.pool.resumeStoppedByUsage();
      await settle();
      resumeGate.open();
      s.fake.behavior.resumeGate = undefined;
      const [sent, nudged] = await Promise.all([sending, waking]);

      expect(sent.outcome, sent.detail).toBe('delivered');
      expect(nudged).toEqual([]);
      expect(s.fake.resumes).toHaveLength(1);
      const joined = (await s.stores.journal.list({ types: ['decision'] })).filter((e) =>
        JSON.stringify(e).includes('重ねて起こさない'),
      );
      expect(joined).toHaveLength(1);
      // 印は manager_send でも重なった起こし直しでも下ろさない（成功の報告で1回だけ下りる。預かりの無い経路と同じ）
      expect((await jobOf(s))?.usageStoppedAt).toBeDefined();
      s.fake.push({
        type: 'report',
        managerId: JOB.id,
        text: '続きを終えた',
        status: 'done',
      } as RunnerEvent);
      await settle();
      expect((await jobOf(s))?.usageStoppedAt).toBeUndefined();
      await s.pool.stop();
    });

    it('枠の起こし直しの resume の最中に manager_send が来たら、重ねて resume せず預かったまま、そう言う', async () => {
      const s = await setup('cooling');
      await heldThenFailed(s, '伝言A');
      const resumeGate = gate();
      s.fake.behavior.resumeGate = resumeGate.promise;

      const waking = s.pool.resumeStoppedByUsage();
      await settle();
      expect(s.fake.resumes).toHaveLength(1);
      const sent = await s.pool.send(JOB.id, '伝言B');

      expect(sent.outcome).toBe('held');
      expect(sent.detail).toContain('重ねて resume しなかった');
      expect(s.fake.resumes).toHaveLength(1);
      resumeGate.open();
      s.fake.behavior.resumeGate = undefined;
      await waking;
      await settle();
      expect(s.fake.resumes).toHaveLength(1);
      // 起き直した後の見回りで、預かった順に生きたセッションへ届く
      await s.pool.deliverHeldMessages?.();
      expect(await heldTexts(s)).toEqual([]);
      expectInOrder(s.fake.sends.map((entry) => entry.text).join('\n'), ['伝言A', '伝言B']);
      expect(s.fake.resumes).toHaveLength(1);
      await s.pool.stop();
    });

    it('manager_send で起こした後に鍵の回転の起こし直しが来ても、走っている担当へ resume を重ねない', async () => {
      const s = await setup('cooling');
      await heldThenFailed(s, '伝言A');
      expect((await s.pool.send(JOB.id, '伝言B')).outcome).toBe('delivered');

      await s.pool.resumeStoppedByUsage();

      expect(s.fake.resumes).toHaveLength(1);
      await s.pool.stop();
    });
  });

  it('短い間に manager_send が並んで来ても resume は1本だけ走り、後から来た伝言は終わったセッション向けの言い方で預かり、起き直した後に届く', async () => {
    const s = await setup('cooling');
    await heldThenFailed(s, '伝言A');
    const resumeGate = gate();
    s.fake.behavior.resumeGate = resumeGate.promise;

    const first = s.pool.send(JOB.id, '伝言B');
    await settle();
    const second = await s.pool.send(JOB.id, '伝言C');
    expect(second.outcome).toBe('held');
    expect(second.detail).toContain('枠(利用上限)で止まったまま終わっている');
    expect(second.detail).not.toContain('残っている背景処理を捨ててよいなら');
    resumeGate.open();
    s.fake.behavior.resumeGate = undefined;
    expect((await first).outcome).toBe('delivered');
    expect(s.fake.resumes).toHaveLength(1);
    expectInOrder(s.fake.resumes[0]?.message ?? '', ['伝言A', '伝言B']);
    expect(await heldTexts(s)).toEqual(['伝言C']);

    await s.pool.deliverHeldMessages?.();
    expect(await heldTexts(s)).toEqual([]);
    expect(s.fake.sends.map((entry) => entry.text).join('\n')).toContain('伝言C');
    expect(s.fake.resumes).toHaveLength(1);
    await s.pool.stop();
  });

  it('対照: 預かりが無ければ、印付きの failed への manager_send は resume を試す（直した後の動きはこれと揃う）', async () => {
    const s = await setup('cooling');
    s.rotate();
    s.fake.push({
      type: 'usage_notice',
      managerId: JOB.id,
      notice: { kind: 'reached', text: LIMIT_TEXT },
    } as RunnerEvent);
    await settle();
    s.fake.behavior.background = 0;
    s.fake.alive.length = 0;
    s.fake.push({
      type: 'closed',
      managerId: JOB.id,
      status: 'failed',
      reason: 'Error: Claude Code process exited with code 1',
    } as RunnerEvent);
    await settle();
    const job = await jobOf(s);
    expect(job?.status).toBe('failed');
    expect(job?.usageStoppedAt).toBeDefined();

    await s.pool.send(JOB.id, '直接の伝言');
    expect(s.fake.resumes).toHaveLength(1);
    await s.pool.stop();
  });
});
