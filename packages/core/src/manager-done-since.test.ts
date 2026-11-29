import { describe, expect, it } from 'vitest';

import {
  isManagerFoldCandidate,
  MANAGER_FOLD_CANDIDATE_IDLE_THRESHOLD_MS,
} from './manager-fold-candidate.js';
import { createManagerPool } from './manager.js';
import { fakeRunnerClient } from './runner-client.test-support.js';
import type { RunnerEvent } from './runner-protocol.js';
import { fakeRunnerRegistry } from './runner-registry.test-support.js';
import type { InboxEvent, Job, RescueWorktree } from './schema.js';
import { createMemoryStores } from './testing.js';

// `Job.doneSince`（`done` へ入った時刻。`done` の間は進めない）を、書き込みの1本の口（`#persist`）の外から縛る。
// 自動の畳みの「手が空いてから6時間」の起点が `updatedAt` だった頃は、`done` のまま届く `rescue_ref` や
// 未 push の観測の書き込みが起点を戻し続け、候補が永久に0本だった。
// 実時間では待たない: 時計は注入し、出来事を1件ずつ流してマイクロタスクを流しきる。

const JOB_ID = 'mgr-done-since';
const RUNNER_ID = 'runner-primary';
const T0 = '2026-11-01T00:00:00.000Z';
const HOUR_MS = 3_600_000;

async function settle(): Promise<void> {
  for (let i = 0; i < 200; i += 1) await Promise.resolve();
}

const rescuedTree: RescueWorktree = {
  relativePath: 'work/a',
  branch: 'feat/a',
  at: T0,
  pushed: { ref: `refs/alteroid-rescue/${JOB_ID}/a-1234abcd`, commit: 'a'.repeat(40), at: T0 },
};

async function open(options: { job?: Partial<Job> } = {}) {
  let emit = null as ((event: RunnerEvent) => void) | null;
  let nowMs = Date.parse(T0);
  const runner = fakeRunnerClient({
    runnerId: RUNNER_ID,
    async connect(onEvent) {
      emit = onEvent;
    },
    async list() {
      return [];
    },
    async setProfile() {
      return { ok: true as const };
    },
    async unpushedWork() {
      return { cwd: '/work/project', worktrees: [] };
    },
  });
  const registry = fakeRunnerRegistry({
    list: () => Promise.resolve([runner]),
    get: (runnerId) => Promise.resolve(runnerId === RUNNER_ID ? runner : null),
  });
  const stores = createMemoryStores();
  await stores.jobs.putJob({
    id: JOB_ID,
    createdAt: T0,
    updatedAt: T0,
    status: 'running',
    summary: '調べ物',
    request: '調べて',
    cwd: '/work/project',
    sessionId: 'sess-1',
    runnerId: RUNNER_ID,
    ...options.job,
  });
  const inbox: InboxEvent[] = [];
  const pool = createManagerPool({
    stores,
    now: () => nowMs,
    post: (event) => inbox.push(event),
    runners: registry,
  });
  await pool.restore();
  await settle();
  return {
    pool,
    advanceHours(hours: number) {
      nowMs += hours * HOUR_MS;
    },
    nowIso: () => new Date(nowMs).toISOString(),
    async push(event: RunnerEvent): Promise<void> {
      emit?.(event);
      await settle();
    },
    async reportDone(): Promise<void> {
      emit?.({
        type: 'report',
        managerId: JOB_ID,
        reportId: `rep-${nowMs}`,
        text: '終わった',
        status: 'done',
      });
      await settle();
    },
    async rescueRef(): Promise<void> {
      emit?.({ type: 'rescue_ref', managerId: JOB_ID, worktrees: [rescuedTree] });
      await settle();
    },
    async job(): Promise<Job> {
      const job = await stores.jobs.getJob(JOB_ID);
      if (job === null) throw new Error('台帳に行が無い');
      return job;
    },
    async summary() {
      const found = (await pool.list()).find((m) => m.managerId === JOB_ID);
      if (found === undefined) throw new Error('一覧に居ない');
      return found;
    },
  };
}

describe('Job.doneSince（done へ入った時刻。done の間は進めない）', () => {
  it('done へ入った書き込みで「いま」が入り、done のまま rescue_ref の書き込みが繰り返し届いても動かない（updatedAt は進む）', async () => {
    const s = await open();
    s.advanceHours(1);
    await s.reportDone();
    const doneAt = s.nowIso();
    expect((await s.job()).status).toBe('done');
    expect((await s.job()).doneSince).toBe(doneAt);

    for (let i = 0; i < 4; i += 1) {
      s.advanceHours(0.5);
      await s.rescueRef();
    }
    const job = await s.job();
    expect(job.status).toBe('done');
    expect(job.doneSince).toBe(doneAt);
    expect(job.updatedAt).toBe(s.nowIso());
    expect(job.updatedAt > doneAt).toBe(true);
    await s.pool.stop();
  });

  it('done のまま未 push の観測の書き込みが繰り返し届いても動かない', async () => {
    const s = await open();
    await s.reportDone();
    const doneAt = s.nowIso();
    for (let i = 0; i < 3; i += 1) {
      s.advanceHours(1);
      await s.pool.unpushedWork(JOB_ID);
    }
    const job = await s.job();
    expect(job.doneSince).toBe(doneAt);
    expect(job.lastUnpushedWorkObservation).toBeDefined();
    expect(job.updatedAt).toBe(s.nowIso());
    await s.pool.stop();
  });

  it('done から6時間たてば、その間に書き込みが続いて updatedAt が新しくても畳む候補になる', async () => {
    const s = await open();
    await s.reportDone();
    const candidateAt = (now: Date, doneSince: string | undefined) =>
      isManagerFoldCandidate(
        {
          status: 'done',
          hasAwaitingBackgroundSignal: false,
          awaitingBackgroundSignalVersionConfirmed: true,
          activityKind: 'active',
          hasHeldMessages: false,
          lastTurnEndedAt: doneSince,
        },
        now,
      );

    s.advanceHours(5);
    await s.rescueRef();
    const before = await s.summary();
    expect(candidateAt(new Date(s.nowIso()), before.doneSince)).toBe(false);

    s.advanceHours(MANAGER_FOLD_CANDIDATE_IDLE_THRESHOLD_MS / HOUR_MS - 5 + 0.01);
    await s.rescueRef();
    const after = await s.summary();
    expect(after.updatedAt).toBe(s.nowIso());
    expect(candidateAt(new Date(s.nowIso()), after.doneSince)).toBe(true);
    await s.pool.stop();
  });

  it('done→running→done で doneSince が付け直される（running の間は欄が無い）', async () => {
    const s = await open();
    await s.reportDone();
    const firstDoneAt = s.nowIso();
    expect((await s.job()).doneSince).toBe(firstDoneAt);

    s.advanceHours(2);
    await s.push({
      type: 'ask',
      managerId: JOB_ID,
      requestId: 'req-1',
      kind: 'question',
      summary: '確認',
      askedAt: s.nowIso(),
    });
    const waiting = await s.job();
    expect(waiting.status).not.toBe('done');
    expect(waiting.doneSince).toBeUndefined();

    s.advanceHours(2);
    await s.reportDone();
    const again = await s.job();
    expect(again.status).toBe('done');
    expect(again.doneSince).toBe(s.nowIso());
    expect(again.doneSince).not.toBe(firstDoneAt);
    await s.pool.stop();
  });

  it('欄の無い既存の done は、次の書き込みで「いま」が入る（畳みが遅れるだけで早まらない）', async () => {
    const s = await open({ job: { status: 'done', updatedAt: T0 } });
    expect((await s.job()).doneSince).toBeUndefined();
    s.advanceHours(10);
    await s.rescueRef();
    expect((await s.job()).doneSince).toBe(s.nowIso());
    await s.pool.stop();
  });

  it('ManagerSummary は doneSince を写し、done でない間は載せない', async () => {
    const s = await open();
    expect((await s.summary()).doneSince).toBeUndefined();
    await s.reportDone();
    expect((await s.summary()).doneSince).toBe(s.nowIso());
    await s.pool.stop();
  });
});
