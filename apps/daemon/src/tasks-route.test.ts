import {
  createManagerPool,
  createMemoryStores,
  createRunnerRegistry,
  fakeCloneHost,
} from '@alteroid/core';
import type { Job, Stores, Task } from '@alteroid/core';
import { describe, expect, it } from 'vitest';

import { createApp } from './app.js';

function setup(stores: Stores = createMemoryStores()) {
  const clone = fakeCloneHost({
    managers: createManagerPool({ stores, post: () => {}, runners: createRunnerRegistry() }),
  });
  const app = createApp({ clone, stores, token: 'test-token', shutdown: () => {} });
  const get = (path: string) =>
    app.request(path, { method: 'GET', headers: { authorization: 'Bearer test-token' } });
  return { stores, get, app };
}

const AT = '2026-10-01T00:00:00.000Z';
const task = (id: string, overrides: Partial<Task> = {}): Task => ({
  id,
  createdAt: AT,
  updatedAt: AT,
  status: 'queued',
  origin: 'self',
  title: id,
  body: `${id}の本文`,
  ...overrides,
});

describe('GET /tasks（読むだけの口）', () => {
  it('開いている行を並び順で返し、閉じた行は includeClosed=true のときだけ後ろに足す', async () => {
    const { stores, get } = setup();
    await stores.tasks.add(task('a'));
    await stores.tasks.add(task('b'), { kind: 'front' });
    await stores.tasks.add(task('c'));
    await stores.tasks.setStatus('c', 'done', { reason: '済んだ', by: 'human', at: AT });

    const open = await get('/tasks');
    expect(open.status).toBe(200);
    const openBody = (await open.json()) as { entries: Task[]; unreadable: unknown[] };
    expect(openBody.entries.map((entry) => entry.id)).toEqual(['b', 'a']);
    expect(openBody.unreadable).toEqual([]);

    const all = await get('/tasks?includeClosed=true');
    const allBody = (await all.json()) as { entries: Task[] };
    expect(allBody.entries.map((entry) => entry.id)).toEqual(['b', 'a', 'c']);
    expect(allBody.entries[2]?.closedReason).toBe('済んだ');
  });

  it('本文を切らずに返す', async () => {
    const { stores, get } = setup();
    const long = 'あ'.repeat(5_000);
    await stores.tasks.add(task('a', { body: long }));
    const body = (await (await get('/tasks')).json()) as { entries: Task[] };
    expect(body.entries[0]?.body).toBe(long);
  });

  it('includeClosed の不正な値は 400', async () => {
    const { get } = setup();
    expect((await get('/tasks?includeClosed=yes')).status).toBe(400);
  });

  it('`/tasks` の集合に PATCH / PUT / DELETE は無い（POST は P7c-1 で積む口になった）', async () => {
    const { app } = setup();
    for (const method of ['PATCH', 'PUT', 'DELETE']) {
      const response = await app.request('/tasks', {
        method,
        headers: { authorization: 'Bearer test-token', 'content-type': 'application/json' },
        body: '{}',
      });
      expect(response.status, method).toBe(404);
    }
  });
});

describe('GET /tasks の waitingCounterpart（待つ相手。waiting の行にだけ付く計算値）', () => {
  type Row = Task & { waitingCounterpart?: string };
  const rowsOf = async (response: Response): Promise<Map<string, Row>> => {
    const body = (await response.json()) as { entries: Row[] };
    return new Map(body.entries.map((entry) => [entry.id, entry]));
  };
  const job = (id: string, taskId: string): Job => ({
    id,
    createdAt: AT,
    updatedAt: AT,
    status: 'running',
    summary: '調べ物',
    taskId,
  });

  it('待つ相手が居ない waiting は none、走っている委譲が結び付いていれば manager、答えの無い問いが在れば approval', async () => {
    const { stores, get } = setup();
    await stores.tasks.add(task('nameless', { status: 'waiting', originConversationId: 'c-1' }));
    await stores.tasks.add(task('delegated', { status: 'waiting' }));
    await stores.tasks.add(task('asked', { status: 'waiting', originConversationId: 'c-2' }));
    await stores.jobs.putJob(job('j-1', 'delegated'));
    await stores.jobs.putApproval({
      id: 'ap-1',
      createdAt: AT,
      question: '聞きたいこと',
      conversationId: 'c-2',
    });
    const rows = await rowsOf(await get('/tasks'));
    expect(rows.get('nameless')?.waitingCounterpart).toBe('none');
    expect(rows.get('delegated')?.waitingCounterpart).toBe('manager');
    expect(rows.get('asked')?.waitingCounterpart).toBe('approval');
  });

  it('waiting 以外の行には欄が出ない', async () => {
    const { stores, get } = setup();
    await stores.tasks.add(task('q', { status: 'queued' }));
    await stores.tasks.add(task('n', { status: 'needs_decision' }));
    const rows = await rowsOf(await get('/tasks'));
    expect('waitingCounterpart' in (rows.get('q') ?? {})).toBe(false);
    expect('waitingCounterpart' in (rows.get('n') ?? {})).toBe(false);
  });

  it('委譲の台帳を読み切れなかった waiting は none ではなく unknown', async () => {
    const { stores, get } = setup();
    await stores.tasks.add(task('w', { status: 'waiting' }));
    stores.jobs.listJobsWithUnreadable = async () => ({
      jobs: [],
      unreadable: [{ reason: '壊れている' }],
    });
    expect((await rowsOf(await get('/tasks'))).get('w')?.waitingCounterpart).toBe('unknown');
  });
});
