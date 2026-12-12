import {
  addTaskRow,
  editTaskRow,
  isTaskClosed,
  listTaskRows,
  moveTaskRow,
  prepareTask,
  setTaskRowKeep,
  setTaskRowStatus,
  taskStatusSchema,
  UnreadableTaskError,
} from '@alteroid/core';
import type { Task, TaskPlacement, TaskRow, TaskStatus } from '@alteroid/core';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { Db } from './db.js';
import { createPgStoresFromDb, type PgStores } from './index.js';
import { tasks } from './schema.js';
import { createMigratedTestDb, type TestDbHandle } from './test-db.test-support.js';

// #6965: PgTaskStore は既定の一覧と書き込みで閉じた行を読まない。
// ここが測るのは「読まなくしても、並び・状態・一覧が全行を読んでいたときと同じ」ことと、読まなくしたことで変わる唯一の観測（壊れた閉じた行）。

let client: TestDbHandle;
let db: Db;
let stores: PgStores;

beforeEach(async () => {
  ({ client, db } = await createMigratedTestDb());
  stores = createPgStoresFromDb(db);
});

afterEach(async () => {
  await client.close();
});

const NOW = '2026-01-01T00:00:00.000Z';
const LATER = '2026-01-02T00:00:00.000Z';

function make(id: string, origin: Task['origin'], status: TaskStatus = 'queued'): Task {
  return {
    id,
    createdAt: NOW,
    updatedAt: NOW,
    status,
    origin,
    title: id,
    body: id,
    ...(isTaskClosed(status) ? { closedAt: NOW, closedBy: 'clone' } : {}),
  };
}

async function plant(rows: readonly TaskRow[]): Promise<void> {
  await db
    .insert(tasks)
    .values(rows.map((row) => ({ id: row.task.id, rank: row.rank, task: row.task })));
}

async function rawRanks(): Promise<Record<string, number>> {
  const rows = await db.select({ id: tasks.id, rank: tasks.rank }).from(tasks);
  return Object.fromEntries(rows.map((row) => [row.id, row.rank]));
}

describe('TaskStore（pg）は閉じた行を読まずに、全行を読んだときと同じ並びと状態を作る（#6965）', () => {
  it('閉じた行が開いた行と rank で重なり・割り込んでいても、各操作の結果・一覧の順・保存される rank が全行に core の規則を当てた答えと一致する', async () => {
    // 1 と、その次の double の間には中点が無い: その間への挿入は開いている行の振り直しを起こす
    const tight = 1 + Number.EPSILON;
    let expected: TaskRow[] = [
      { rank: 1, task: make('o-h1', 'human') },
      { rank: 1, task: make('c-h-same-rank', 'human', 'done') },
      { rank: tight, task: make('o-tight', 'self') },
      { rank: 1.5, task: make('c-between', 'self', 'cancelled') },
      { rank: 2048, task: make('o-a', 'manager') },
      { rank: 3000, task: make('c-h-after', 'human', 'done') },
      { rank: 4096, task: make('o-b', 'external') },
      { rank: -5, task: make('c-front', 'self', 'done') },
      { rank: 99999, task: make('c-back', 'human', 'cancelled') },
    ];
    await plant(expected);

    // 旧来（全行を読む）の答えは、同じ core の行操作を全行に当てて作る
    const steps: { label: string; store: () => Promise<unknown>; full: () => unknown }[] = [];
    const step = <R>(
      label: string,
      store: () => Promise<R>,
      full: (rows: TaskRow[]) => { rows: TaskRow[]; result: R },
    ) =>
      steps.push({
        label,
        store,
        full: () => {
          const next = full(expected);
          expected = next.rows;
          return next.result;
        },
      });
    const add = (task: Task, placement?: TaskPlacement) =>
      step(
        `add ${task.id}`,
        () => stores.tasks.add(task, placement),
        (rows) => addTaskRow(rows, prepareTask(task), placement),
      );
    const move = (id: string, placement: TaskPlacement) =>
      step(
        `move ${id}`,
        () => stores.tasks.move(id, placement),
        (rows) => moveTaskRow(rows, id, placement),
      );
    const setStatus = (id: string, status: TaskStatus) =>
      step(
        `setStatus ${id} ${status}`,
        () => stores.tasks.setStatus(id, status, { by: 'clone', at: LATER }),
        (rows) => setTaskRowStatus(rows, id, status, { by: 'clone', at: LATER }),
      );

    // 既定の置き場所（開いている human の最後の直後）が、閉じた human の行を見ない
    add(make('h-new', 'human'));
    // 中点の無い隙間への挿入: 開いている行だけが振り直され、閉じた行の rank は動かない
    add(make('tight-insert', 'self'), { kind: 'before', anchorId: 'o-tight' });
    move('o-b', { kind: 'front' });
    add(make('back', 'self'), { kind: 'back' });
    // 閉じた行はアンカーにならない
    move('o-a', { kind: 'after', anchorId: 'c-between' });
    add(make('anchor-closed', 'self'), { kind: 'before', anchorId: 'c-back' });
    // 閉じた行そのものへの操作（対象の行だけは閉じていても読む）
    move('c-front', { kind: 'front' });
    step(
      'setKeep c-back',
      () => stores.tasks.setKeep('c-back', true),
      (rows) => setTaskRowKeep(rows, 'c-back', true),
    );
    step(
      'edit c-back',
      () => stores.tasks.edit('c-back', { body: 'x' }, { at: LATER }),
      (rows) => editTaskRow(rows, 'c-back', { body: 'x' }, { at: LATER }),
    );
    setStatus('c-back', 'done');
    setStatus('c-back', 'queued');
    setStatus('c-h-same-rank', 'queued');
    setStatus('o-h1', 'done');
    setStatus('o-h1', 'waiting');
    add(make('c-between', 'self'));
    add(make('after-reopen', 'human'));

    for (const { label, store, full } of steps) {
      const want = full();
      expect({ label, result: await store() }).toEqual({ label, result: want });
    }

    // 一覧の答えも全行に core の並べ方を当てて作る（読める行の中身まで比べる）
    expect((await stores.tasks.list({ includeClosed: true })).entries).toEqual(
      listTaskRows(expected, true),
    );
    expect((await stores.tasks.list()).entries).toEqual(listTaskRows(expected, false));
    expect(await rawRanks()).toEqual(
      Object.fromEntries(expected.map((row) => [row.task.id, row.rank])),
    );
    // 振り直しは実際に起きている（起きていなければこの試験は隙間の尽きた場合を測っていない）。閉じた行の rank は動かない
    expect((await rawRanks())['c-between']).toBe(1.5);
    expect((await rawRanks())['o-tight']).not.toBe(tight);
  });

  it('既定の一覧に出るかどうかが、全ての状態の値について core の isTaskClosed と一致する', async () => {
    const statuses = taskStatusSchema.options;
    await plant(
      statuses.map((status, index) => ({ rank: index, task: make(status, 'self', status) })),
    );
    const open = (await stores.tasks.list()).entries.map((task) => task.id);
    expect(open).toEqual(statuses.filter((status) => !isTaskClosed(status)));
    const all = (await stores.tasks.list({ includeClosed: true })).entries.map((task) => task.id);
    expect([...all].sort()).toEqual([...statuses].sort());
  });

  it('status が閉じた値で他の欄が壊れた行は既定の一覧の unreadable に出ず、includeClosed では出る。status の読めない行は既定でも出る', async () => {
    await stores.tasks.add(make('ok', 'self'));
    await db.insert(tasks).values([
      { id: 'broken-done', rank: 1, task: { id: 'broken-done', status: 'done' } },
      { id: 'broken-cancelled', rank: 1, task: { id: 'broken-cancelled', status: 'cancelled' } },
      { id: 'broken-weird', rank: 1, task: { id: 'broken-weird', status: 'weird' } },
      { id: 'broken-no-status', rank: 1, task: { id: 'broken-no-status', createdAt: NOW } },
      { id: 'broken-number-status', rank: 1, task: { id: 'broken-number-status', status: 5 } },
      { id: 'broken-null-status', rank: 1, task: { id: 'broken-null-status', status: null } },
    ]);

    const byDefault = await stores.tasks.list();
    expect(byDefault.entries.map((task) => task.id)).toEqual(['ok']);
    expect(byDefault.unreadable.map((row) => row.id).sort()).toEqual([
      'broken-no-status',
      'broken-null-status',
      'broken-number-status',
      'broken-weird',
    ]);

    const withClosed = await stores.tasks.list({ includeClosed: true });
    expect(withClosed.unreadable.map((row) => row.id).sort()).toEqual([
      'broken-cancelled',
      'broken-done',
      'broken-no-status',
      'broken-null-status',
      'broken-number-status',
      'broken-weird',
    ]);

    // 書き込みは対象の行を閉じていても読むので、壊れた閉じた行への操作は今までどおり断られ、同じ id の add は existed
    await expect(
      stores.tasks.setStatus('broken-done', 'queued', { by: 'clone', at: LATER }),
    ).rejects.toBeInstanceOf(UnreadableTaskError);
    await expect(stores.tasks.setKeep('broken-cancelled', true)).rejects.toBeInstanceOf(
      UnreadableTaskError,
    );
    expect((await stores.tasks.add(make('broken-done', 'self'))).kind).toBe('existed');
  });
});
