import { describe, expect, it } from 'vitest';

import {
  CUT_OFF_AGENT_TASKS_LIMIT,
  PENDING_BACKGROUND_TASK_OUTPUT_LIMIT,
  RunnerCutOffWorkers,
} from './runner-cut-off-workers.js';

// 経緯（#7035）: ここには `consumeCutOff`（打ち切りの記録の消費）・`recordPendingNotification` / `drainPendingNotifications`
// （次の道具の結果へ相乗りさせる注記の待ち行列）・`cutOffTasks`（打ち切った背景処理の一覧）の試験が在った。
// 作業者を待たせるのをやめ、注記を入力の流れでの知らせに替えたので、その欄ごと外した。

describe('RunnerCutOffWorkers — isCutOff は消費されない（Issue #1554）', () => {
  it('recordCutOff した agentId は isCutOff で true。記録していなければ false', () => {
    const state = new RunnerCutOffWorkers();
    expect(state.isCutOff('agent-1')).toBe(false);
    state.recordCutOff('agent-1');
    expect(state.isCutOff('agent-1')).toBe(true);
    expect(state.isCutOff('agent-1')).toBe(true);
  });

  it(`上限（${CUT_OFF_AGENT_TASKS_LIMIT}件）を超えたら、いちばん古い記録から捨てる（FIFO）`, () => {
    const state = new RunnerCutOffWorkers();
    for (let n = 0; n < CUT_OFF_AGENT_TASKS_LIMIT; n += 1) {
      state.recordCutOff(`agent-${n}`);
    }
    expect(state.isCutOff('agent-0')).toBe(true);

    state.recordCutOff(`agent-${CUT_OFF_AGENT_TASKS_LIMIT}`);
    expect(state.isCutOff('agent-0')).toBe(false);
    expect(state.isCutOff('agent-1')).toBe(true);
    expect(state.isCutOff(`agent-${CUT_OFF_AGENT_TASKS_LIMIT}`)).toBe(true);
  });

  it('recordCutOff は delete→add で挿入順を末尾へ動かす（既に在る鍵を書き直しても、上限に達するまで捨てられない）', () => {
    const state = new RunnerCutOffWorkers();
    for (let n = 0; n < CUT_OFF_AGENT_TASKS_LIMIT; n += 1) {
      state.recordCutOff(`agent-${n}`);
    }
    state.recordCutOff('agent-0');
    state.recordCutOff(`agent-${CUT_OFF_AGENT_TASKS_LIMIT}`);
    expect(state.isCutOff('agent-1')).toBe(false);
    expect(state.isCutOff('agent-0')).toBe(true);
  });
});

describe('RunnerCutOffWorkers — 打ち切った作業者が残した背景処理の出力（recordPendingBackgroundTaskOutput / drainPendingBackgroundTaskOutputs。Issue #1554）', () => {
  it('1件も控えていなければ drainPendingBackgroundTaskOutputs は空配列を返す', () => {
    const state = new RunnerCutOffWorkers();
    expect(state.drainPendingBackgroundTaskOutputs()).toEqual([]);
  });

  it('recordPendingBackgroundTaskOutput で積んだ分が drainPendingBackgroundTaskOutputs で全件、積んだ順に取れる', () => {
    const state = new RunnerCutOffWorkers();
    state.recordPendingBackgroundTaskOutput({
      agentId: 'agent-1',
      taskId: 'bg-1',
      command: 'pnpm test',
      outputFile: '/tmp/out-1.txt',
    });
    state.recordPendingBackgroundTaskOutput({
      agentId: 'agent-1',
      taskId: 'bg-2',
      outputFile: null,
    });
    expect(state.drainPendingBackgroundTaskOutputs()).toEqual([
      { agentId: 'agent-1', taskId: 'bg-1', command: 'pnpm test', outputFile: '/tmp/out-1.txt' },
      { agentId: 'agent-1', taskId: 'bg-2', outputFile: null },
    ]);
  });

  it('drain すると控えは空になる（同じ内容を2回取れない）', () => {
    const state = new RunnerCutOffWorkers();
    state.recordPendingBackgroundTaskOutput({
      agentId: 'agent-1',
      taskId: 'bg-1',
      outputFile: '/tmp/out.txt',
    });
    expect(state.drainPendingBackgroundTaskOutputs()).toHaveLength(1);
    expect(state.drainPendingBackgroundTaskOutputs()).toEqual([]);
  });

  it('同じ agentId の複数件は、それぞれ別の要素として積まれる（重複排除しない。Set ではなく配列）', () => {
    const state = new RunnerCutOffWorkers();
    state.recordPendingBackgroundTaskOutput({
      agentId: 'agent-1',
      taskId: 'bg-1',
      outputFile: '/tmp/a.txt',
    });
    state.recordPendingBackgroundTaskOutput({
      agentId: 'agent-1',
      taskId: 'bg-2',
      outputFile: '/tmp/b.txt',
    });
    expect(state.drainPendingBackgroundTaskOutputs()).toHaveLength(2);
  });

  it(`上限（${PENDING_BACKGROUND_TASK_OUTPUT_LIMIT}件）を超えたら、いちばん古い記録から捨てる（FIFO）`, () => {
    const state = new RunnerCutOffWorkers();
    for (let n = 0; n < PENDING_BACKGROUND_TASK_OUTPUT_LIMIT; n += 1) {
      state.recordPendingBackgroundTaskOutput({
        agentId: 'agent-1',
        taskId: `bg-${n}`,
        outputFile: `/tmp/${n}.txt`,
      });
    }
    state.recordPendingBackgroundTaskOutput({
      agentId: 'agent-1',
      taskId: `bg-${PENDING_BACKGROUND_TASK_OUTPUT_LIMIT}`,
      outputFile: `/tmp/${PENDING_BACKGROUND_TASK_OUTPUT_LIMIT}.txt`,
    });

    const drained = state.drainPendingBackgroundTaskOutputs();
    expect(drained).toHaveLength(PENDING_BACKGROUND_TASK_OUTPUT_LIMIT);
    expect(drained.some((item) => item.taskId === 'bg-0')).toBe(false);
    expect(drained.some((item) => item.taskId === 'bg-1')).toBe(true);
    expect(
      drained.some((item) => item.taskId === `bg-${PENDING_BACKGROUND_TASK_OUTPUT_LIMIT}`),
    ).toBe(true);
  });
});
