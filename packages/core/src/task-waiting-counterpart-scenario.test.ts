import { describe, expect, it } from 'vitest';

import { buildActivityDigest } from './digest.js';
import { createManagerPool } from './manager.js';
import { createProfileService } from './profile-service.js';
import {
  createRunnerRegistry,
  type RunnerEvent,
  type RunnerManagerState,
} from './runner-protocol.js';
import { fakeRunnerClient } from './runner-client.test-support.js';
import type { Job, PendingApproval, Task } from './schema.js';
import type { Stores } from './store.js';
import { NAMELESS_WAITING_BUDGET } from './task-nameless-waiting.js';
import { createMemoryStores } from './testing.js';
import { createCloneTools } from './tools.js';

// #6888: 委譲が報告由来の done で止まった後にクローンが置き直した waiting（#6887 の事例）を、
// 置いた場（道具の結果）・毎回の発意の入力（digest の待ち行列の節）・一覧の印で名指しする。器は状態を動かさない。

const MIN = 60_000;
const GRACE = 30 * MIN;
const T0 = Date.parse('2026-10-29T00:00:00.000Z');
const iso = (ms: number): string => new Date(ms).toISOString();

function waitingTask(id: string, over: Partial<Task> = {}): Task {
  return {
    id,
    createdAt: iso(T0),
    updatedAt: iso(T0),
    status: 'waiting',
    origin: 'human',
    title: `${id} の仕事`,
    body: `${id} の本文`,
    originConversationId: `conv-${id}`,
    ...over,
  };
}

function job(id: string, taskId: string, over: Partial<Job>): Job {
  return {
    id,
    createdAt: iso(T0),
    updatedAt: iso(T0),
    status: 'running',
    summary: '調べ物',
    taskId,
    ...over,
  };
}

async function callTool(
  stores: Stores,
  name: string,
  args: Record<string, unknown>,
): Promise<string> {
  const tools = createCloneTools({
    stores,
    emit: () => undefined,
    memoryCause: () => 'clone',
    conversationId: () => undefined,
  });
  const found = tools.find((entry) => entry.name === name);
  if (found === undefined) throw new Error(`${name} が無い`);
  const reply = await found.handler(args as never, {});
  return (reply.content ?? []).map((block) => (block.type === 'text' ? block.text : '')).join('');
}

async function queueSection(stores: Stores): Promise<string> {
  const digest = await buildActivityDigest(stores, { since: new Date(Date.now() - 24 * 60 * MIN) });
  const start = digest.indexOf('## 待ち行列の先頭');
  expect(start).toBeGreaterThanOrEqual(0);
  const end = digest.indexOf('\n\n', start);
  return digest.slice(start, end < 0 ? undefined : end);
}

const NAMELESS_HEAD = '- 待つ相手の居ない waiting:';

describe('#6887 の再現: 報告由来の done で止まった委譲の task を、クローンが waiting に置き直した', () => {
  function fakeRunner() {
    let emit: ((event: RunnerEvent) => void) | null = null;
    const alive: RunnerManagerState[] = [];
    const runner = fakeRunnerClient({
      runnerId: 'runner-primary',
      async connect(onEvent) {
        emit = onEvent;
      },
      async list() {
        return [...alive];
      },
    });
    return {
      runner,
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

  // 委譲の終わり（endedAt = T0）の後、猶予を過ぎた見回りが needs_decision へ戻し、クローンがそれを reason 付きで waiting に置き直す
  async function reproduce() {
    const clock = { at: T0 };
    const stores = createMemoryStores();
    const fake = fakeRunner();
    const registry = createRunnerRegistry([fake.runner]);
    const pool = createManagerPool({
      stores,
      post: () => undefined,
      runners: registry,
      profile: createProfileService({ stores, runners: registry }),
      now: () => clock.at,
    });
    await pool.restore();
    await stores.tasks.add({ ...waitingTask('t-1'), status: 'queued' });
    const started = await pool.start({ request: '調べる', taskId: 't-1' });
    fake.push({ type: 'report', managerId: started.managerId, text: '終わった', status: 'done' });
    await settle();
    clock.at = T0 + GRACE + MIN;
    await pool.repairStrandedTasks();
    expect((await stores.tasks.get('t-1'))?.status).toBe('needs_decision');
    const toolText = await callTool(stores, 'task_set_status', {
      taskId: 't-1',
      status: 'waiting',
      reason: 'マネージャーの追加報告を待つ',
    });
    return { stores, pool, clock, toolText };
  }

  it('道具の結果に、待つ相手が居ないという断りが付く', async () => {
    const { toolText, stores } = await reproduce();
    expect(toolText).toContain('task t-1 を needs_decision から waiting へ移した');
    expect(toolText).toContain('待つ相手');
    expect((await stores.tasks.get('t-1'))?.status).toBe('waiting');
  });

  it('発意の入力の待ち行列の節が、その task を日誌の文を逐語で添えて名指しする', async () => {
    const { stores } = await reproduce();
    const section = await queueSection(stores);
    expect(section).toContain(`${NAMELESS_HEAD} 1 件`);
    expect(section).toContain('t-1 t-1 の仕事 / 最後に waiting にした時刻 ');
    expect(section).toContain(
      '日誌の文: task の状態を変えた（t-1）: needs_decision → waiting（マネージャーの追加報告を待つ）',
    );
  });

  it('見回りは置き直された waiting を動かさない（器は状態を動かさず、名指しだけする）', async () => {
    const { stores, pool, clock } = await reproduce();
    clock.at += 24 * 60 * MIN;
    await pool.repairStrandedTasks();
    expect((await stores.tasks.get('t-1'))?.status).toBe('waiting');
  });

  it('task_list の一覧で、その行に印が付く', async () => {
    const { stores } = await reproduce();
    expect(await callTool(stores, 'task_list', {})).toContain('⚠ 待つ相手が居ない');
  });
});

describe('待つ相手が居る waiting は名指ししない', () => {
  const ANSWERED_AT = iso(T0 + MIN);
  const approval = (over: Partial<PendingApproval>): PendingApproval => ({
    id: 'ap-1',
    createdAt: iso(T0),
    question: '聞きたいこと',
    ...over,
  });

  async function seeded(opts: { jobs?: Job[]; approvals?: PendingApproval[] }): Promise<Stores> {
    const stores = createMemoryStores();
    await stores.tasks.add(waitingTask('t-1'));
    for (const row of opts.jobs ?? []) await stores.jobs.putJob(row);
    for (const row of opts.approvals ?? []) await stores.jobs.putApproval(row);
    return stores;
  }

  async function namedBy(stores: Stores): Promise<{ section: string; tool: string }> {
    const section = await queueSection(stores);
    const tool = await callTool(stores, 'task_list', {});
    return { section, tool };
  }

  async function expectNotNamed(stores: Stores): Promise<void> {
    const { section, tool } = await namedBy(stores);
    expect(section).not.toContain(NAMELESS_HEAD);
    expect(tool).not.toContain('⚠ 待つ相手が居ない');
  }

  it('走っている委譲が結び付いている', async () => {
    await expectNotNamed(await seeded({ jobs: [job('j-1', 't-1', { status: 'running' })] }));
  });

  it('背景処理待ちの保留の内の done の委譲が結び付いている', async () => {
    const held = job('j-1', 't-1', {
      status: 'done',
      awaitingBackgroundSince: iso(Date.now() - 60 * MIN),
    });
    await expectNotNamed(await seeded({ jobs: [held] }));
  });

  it('報告由来 done の猶予の内の委譲が結び付いている', async () => {
    const justEnded = job('j-1', 't-1', { status: 'done', endedAt: iso(Date.now() - 5 * MIN) });
    await expectNotNamed(await seeded({ jobs: [justEnded] }));
  });

  it('その task に答えの無い問いが結び付いている', async () => {
    await expectNotNamed(await seeded({ approvals: [approval({ taskIds: ['t-1'] })] }));
  });

  it('起点の会話に答えの無い問いが在る', async () => {
    await expectNotNamed(await seeded({ approvals: [approval({ conversationId: 'conv-t-1' })] }));
  });

  it('答え済みの問いしか無いときは名指しする', async () => {
    const answered = approval({ conversationId: 'conv-t-1', answeredAt: ANSWERED_AT });
    const { section } = await namedBy(await seeded({ approvals: [answered] }));
    expect(section).toContain(`${NAMELESS_HEAD} 1 件`);
  });

  it('委譲の台帳に読めない行があるときは、名指しせず判定できなかったと断る（0 件とは書かない）', async () => {
    const stores = await seeded({});
    stores.jobs.listJobsWithUnreadable = async () => ({
      jobs: [],
      unreadable: [{ reason: '壊れている' }],
    });
    const { section, tool } = await namedBy(stores);
    expect(section).toContain(`${NAMELESS_HEAD} 判定できなかった`);
    expect(section).not.toContain('  - t-1 ');
    expect(tool).not.toContain('⚠ 待つ相手が居ない');
  });
});

describe('名指しの行は文字数の予算で締まり、件数は全件で出る', () => {
  it('300 件の待つ相手の居ない waiting でも、行は予算に収まり件数は 300 件と出る', async () => {
    const stores = createMemoryStores();
    for (let i = 0; i < 300; i += 1) {
      await stores.tasks.add(
        waitingTask(`w-${String(i).padStart(3, '0')}`, { title: 'あ'.repeat(200) }),
      );
    }
    const section = await queueSection(stores);
    expect(section).toContain(`${NAMELESS_HEAD} 300 件`);
    const listing = section.slice(section.indexOf(NAMELESS_HEAD));
    const listingEnd = listing.indexOf('\n（読み方は');
    expect(listing.slice(0, listingEnd).length).toBeLessThan(NAMELESS_WAITING_BUDGET + 400);
    expect(listing).toMatch(/…ほか \d+ 件は省略（全 300 件/);
  });

  it('日誌を引くのは名指しする先頭の数件だけ', async () => {
    const stores = createMemoryStores();
    for (let i = 0; i < 30; i += 1)
      await stores.tasks.add(waitingTask(`w-${String(i).padStart(2, '0')}`));
    const queries: unknown[] = [];
    const list = stores.journal.list.bind(stores.journal);
    stores.journal.list = async (query) => {
      if (query?.q !== undefined) queries.push(query.q);
      return list(query);
    };
    await queueSection(stores);
    expect(queries.length).toBeLessThanOrEqual(5);
  });

  it('日誌に waiting にした行が無い task は、行を落とさず理由の記録なしと出す', async () => {
    const stores = createMemoryStores();
    await stores.tasks.add(waitingTask('t-1'));
    expect(await queueSection(stores)).toContain('理由の記録なし');
  });
});
