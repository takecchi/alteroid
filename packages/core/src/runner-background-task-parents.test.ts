import { describe, expect, it } from 'vitest';

import {
  BACKGROUND_TASK_PARENTS_LIMIT,
  RunnerBackgroundTaskParents,
} from './runner-background-task-parents.js';

describe('RunnerBackgroundTaskParents — 背景処理を起こした作業者の控え', () => {
  it('parentTaskId を持つ要素だけ控え、完了後（一覧から外れた後）も引ける', () => {
    const parents = new RunnerBackgroundTaskParents();
    parents.noteLiveSet([
      { id: 'agent-1' },
      { id: 'bash-1', parentTaskId: 'agent-1' },
      { id: 'bash-own' },
    ]);
    parents.noteLiveSet([]);

    expect(parents.parentOf('bash-1')).toBe('agent-1');
    expect(parents.parentOf('bash-own')).toBeUndefined();
    expect(parents.parentOf('agent-1')).toBeUndefined();
  });

  it('wasListed は一度でも一覧に載った id だけ true（外れた後も残る。親として名指されただけの id は false）', () => {
    const parents = new RunnerBackgroundTaskParents();
    parents.noteLiveSet([{ id: 'agent-1' }, { id: 'bash-1', parentTaskId: 'agent-fg' }]);
    parents.noteLiveSet([]);

    expect(parents.wasListed('agent-1')).toBe(true);
    expect(parents.wasListed('bash-1')).toBe(true);
    expect(parents.wasListed('agent-fg')).toBe(false);
  });

  it('上限を超えたら古い順に捨てる（新しい控えは残る）', () => {
    const parents = new RunnerBackgroundTaskParents();
    const tasks = Array.from({ length: BACKGROUND_TASK_PARENTS_LIMIT + 1 }, (_, i) => ({
      id: `bash-${String(i)}`,
      parentTaskId: 'agent-1',
    }));
    parents.noteLiveSet(tasks);

    expect(parents.parentOf('bash-0')).toBeUndefined();
    expect(parents.parentOf(`bash-${String(BACKGROUND_TASK_PARENTS_LIMIT)}`)).toBe('agent-1');
  });
});
