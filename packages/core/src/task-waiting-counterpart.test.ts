import { describe, expect, it } from 'vitest';

import type { Job, PendingApproval, Task } from './schema.js';
import { createMemoryStores } from './testing.js';
import {
  judgeWaitingCounterpart,
  readWaitingCounterpartLedger,
  type WaitingCounterpart,
} from './task-waiting-counterpart.js';

const MIN = 60 * 1000;
const HOUR = 60 * MIN;
const NOW = Date.parse('2026-12-01T12:00:00.000Z');
const iso = (ms: number): string => new Date(ms).toISOString();

const waitingTask: Task = {
  id: 'task-1',
  createdAt: iso(NOW - 48 * HOUR),
  updatedAt: iso(NOW - 40 * HOUR),
  status: 'waiting',
  origin: 'human',
  title: '待ちの task',
  body: '本文',
  originConversationId: 'conv-1',
};

const job = (over: Partial<Job>): Job => ({
  id: 'job-1',
  createdAt: iso(NOW - 48 * HOUR),
  updatedAt: iso(NOW - 40 * HOUR),
  status: 'running',
  summary: '委譲',
  ...over,
});

const approval = (over: Partial<PendingApproval>): PendingApproval => ({
  id: 'ap-1',
  createdAt: iso(NOW - HOUR),
  question: '聞きたいこと',
  ...over,
});

async function judge(
  seed: { jobs?: Job[]; approvals?: PendingApproval[] },
  task: Task = waitingTask,
  tweak?: (stores: ReturnType<typeof createMemoryStores>) => void,
): Promise<WaitingCounterpart | undefined> {
  const stores = createMemoryStores();
  for (const row of seed.jobs ?? []) await stores.jobs.putJob(row);
  for (const row of seed.approvals ?? []) await stores.jobs.putApproval(row);
  tweak?.(stores);
  return judgeWaitingCounterpart(task, await readWaitingCounterpartLedger(stores, NOW));
}

describe('judgeWaitingCounterpart', () => {
  it('結び付いた委譲も答えの無い問いも無い waiting は none', async () => {
    expect(await judge({})).toBe('none');
  });

  it('走っている委譲が結び付いた waiting は manager', async () => {
    expect(await judge({ jobs: [job({ status: 'running', taskId: 'task-1' })] })).toBe('manager');
  });

  it('別の task に結び付いた委譲は、この task の相手にならない', async () => {
    expect(await judge({ jobs: [job({ status: 'running', taskId: 'other' })] })).toBe('none');
  });

  it('背景処理待ちの保留の内の done は manager', async () => {
    const held = job({
      status: 'done',
      taskId: 'task-1',
      awaitingBackgroundSince: iso(NOW - HOUR),
    });
    expect(await judge({ jobs: [held] })).toBe('manager');
  });

  it('報告由来 done の猶予（30 分）の内は manager、過ぎたら none', async () => {
    const endedAgo = (ms: number): Job =>
      job({ status: 'done', taskId: 'task-1', endedAt: iso(NOW - ms) });
    expect(await judge({ jobs: [endedAgo(29 * MIN)] })).toBe('manager');
    expect(await judge({ jobs: [endedAgo(31 * MIN)] })).toBe('none');
  });

  it('task の id を taskIds に持つ答えの無い問いがあれば approval', async () => {
    expect(await judge({ approvals: [approval({ taskIds: ['task-1'] })] })).toBe('approval');
  });

  it('起点の会話に答えの無い問いがあれば approval', async () => {
    expect(await judge({ approvals: [approval({ conversationId: 'conv-1' })] })).toBe('approval');
  });

  it('答え済み・取り下げ済みの問いは相手にならない', async () => {
    const answered = approval({ id: 'a', conversationId: 'conv-1', answeredAt: iso(NOW - MIN) });
    const withdrawn = approval({ id: 'b', conversationId: 'conv-1', withdrawnAt: iso(NOW - MIN) });
    expect(await judge({ approvals: [answered, withdrawn] })).toBe('none');
  });

  it('委譲の台帳を読めなかった waiting は none ではなく unknown', async () => {
    const result = await judge({}, waitingTask, (stores) => {
      stores.jobs.listJobsWithUnreadable = async () => {
        throw new Error('読めない');
      };
    });
    expect(result).toBe('unknown');
  });

  it('承認待ちに読めない行があるとき、相手が見つからない waiting は unknown', async () => {
    const result = await judge({}, waitingTask, (stores) => {
      stores.jobs.listApprovals = async () => ({
        entries: [],
        unreadable: [{ reason: '壊れている' }],
      });
    });
    expect(result).toBe('unknown');
  });

  it('読めない行があっても、見つかった委譲は manager のまま', async () => {
    const result = await judge(
      { jobs: [job({ status: 'running', taskId: 'task-1' })] },
      waitingTask,
      (stores) => {
        stores.jobs.listApprovals = async () => {
          throw new Error('読めない');
        };
      },
    );
    expect(result).toBe('manager');
  });

  it('waiting 以外の task には判定しない', async () => {
    expect(await judge({}, { ...waitingTask, status: 'queued' })).toBeUndefined();
  });
});
