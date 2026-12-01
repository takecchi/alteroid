import { afterEach, describe, expect, it, vi } from 'vitest';

import { describeBackgroundWhileDone } from './clone-tools-manager-describe.js';
import { createManagerPool, type ManagerPool, type ManagerSummary } from './manager.js';
import { backgroundTasksWhileDoneOf } from './manager-background-while-done.js';
import { FakeRunnerClientBase } from './runner-client.test-support.js';
import {
  createRunnerRegistry,
  type RunnerEvent,
  type RunnerManagerState,
} from './runner-protocol.js';
import type { Job } from './schema.js';
import { countManagerSituation, describeSituationParts } from './situation.js';
import { createMemoryStores } from './testing.js';
import { createCloneTools } from './tools.js';

// 背景処理の完了待ちに入らないまま、runner が観測している背景処理を残して done で閉じた委譲を、印として出す（#6887）。
// 報告の本文は読まない（PRD「委譲の終わり方」）。材料は `liveBackgroundTasks` だけ。
// ここが縛るのは、
//   - 線: done で背景処理待ちの区分の外、観測 1 本以上のときだけ立つ。running・waiting_human・終端・背景処理待ち・0 本・分からないでは立たない
//   - 出す場所: いまの全体の本数と断り、manager_list の件数と行の注記。起こし直さないと名乗る
//   - 運び: runner の観測が `pool.list()` の `liveBackgroundTasks` を通って印になる

function summaryOf(overrides: Partial<ManagerSummary> = {}): ManagerSummary {
  return {
    managerId: 'mgr-1',
    status: 'done',
    live: true,
    cwd: '/work',
    request: '直して',
    startedAt: '2026-11-30T00:00:00.000Z',
    updatedAt: '2026-11-30T00:00:00.000Z',
    waiting: [],
    liveBackgroundTasks: 2,
    ...overrides,
  };
}

describe('backgroundTasksWhileDoneOf（線の引き方）', () => {
  it('done で背景処理待ちの区分の外、観測が 1 本以上なら本数を返す', () => {
    expect(backgroundTasksWhileDoneOf({ status: 'done', liveBackgroundTasks: 2 })).toBe(2);
  });

  it('0 本・分からない（欄が無い）では立たない（取れない軸に印を作らない）', () => {
    expect(backgroundTasksWhileDoneOf({ status: 'done', liveBackgroundTasks: 0 })).toBeUndefined();
    expect(backgroundTasksWhileDoneOf({ status: 'done' })).toBeUndefined();
  });

  it('done 以外（担当かクローンの手番・終端）では立たない', () => {
    for (const status of ['running', 'waiting_human', 'failed', 'lost', 'stopped'] as const) {
      expect(
        backgroundTasksWhileDoneOf({ status, liveBackgroundTasks: 2 }),
        status,
      ).toBeUndefined();
    }
  });

  it('背景処理待ちの区分に居る done では立たない（そちらは「背景処理待ち」と「黙っている」が見ている）', () => {
    expect(
      backgroundTasksWhileDoneOf({
        status: 'done',
        liveBackgroundTasks: 2,
        awaitingBackground: { since: '2026-11-30T00:00:00.000Z' },
      } as Pick<ManagerSummary, 'status' | 'awaitingBackground' | 'liveBackgroundTasks'>),
    ).toBeUndefined();
  });
});

describe('出す場所', () => {
  it('いまの全体: 横断する軸として本数と断りを出し、区分の合計には足さない', () => {
    const managers = [
      summaryOf(),
      summaryOf({ managerId: 'mgr-2', liveBackgroundTasks: 0 }),
      summaryOf({ managerId: 'mgr-3', status: 'running' }),
    ];
    const counts = countManagerSituation(managers);
    expect(counts.backgroundWhileDone).toBe(1);
    expect(counts.idle).toBe(2);
    expect(counts.running).toBe(1);
    const parts = describeSituationParts({
      managers,
      runners: [],
      at: Date.parse('2026-11-30T02:00:00.000Z'),
    });
    const delegation = parts.find((p) => p.name === 'delegation')?.line ?? '';
    expect(delegation).toContain(
      'done のまま、背景処理の完了待ちに入らずに背景処理を残しているのは 1 本' +
        '（status が done の委譲の内側。上の区分とは足し合わせない）。',
    );
    const notice = parts.find((p) => p.name === 'backgroundWhileDoneNotice')?.line ?? '';
    expect(notice).toContain('「手が空いている」は「仕事を終えて空いた」を意味しない');
    expect(notice).toContain('（読み方は〈背景処理を残した done の委譲〉）');
  });

  it('いまの全体: 立った委譲が無ければ、行も断りも1文字も出さない', () => {
    const parts = describeSituationParts({
      managers: [summaryOf({ liveBackgroundTasks: undefined })],
      runners: [],
      at: Date.parse('2026-11-30T02:00:00.000Z'),
    });
    expect(parts.some((p) => p.name === 'backgroundWhileDoneNotice')).toBe(false);
    expect(parts.find((p) => p.name === 'delegation')?.line ?? '').not.toContain(
      '背景処理の完了待ちに入らずに',
    );
  });

  it('行の注記: 本数を名乗り、確かめ方・促し方・起こし直さないことを言う', () => {
    const note = describeBackgroundWhileDone(summaryOf()) ?? '';
    expect(note).toContain('⚠ 背景処理を残している');
    expect(note).toContain('背景処理が 2 本ある');
    expect(note).toContain('終わっても担当を起こすとは限らない');
    expect(note).toContain('manager_report');
    expect(note).toContain('manager_send');
    expect(note).toContain('自動では起こし直さない');
    expect(describeBackgroundWhileDone(summaryOf({ status: 'running' }))).toBeNull();
  });
});

// ---- 運び: runner の一覧 → 名簿の観測 → ManagerSummary → manager_list ----

class ListingRunner extends FakeRunnerClientBase {
  readonly runnerId = 'runner-a';
  alive: RunnerManagerState[] = [];

  async connect(onEvent: (event: RunnerEvent) => unknown): Promise<void> {
    await onEvent({ type: 'hello', runnerId: this.runnerId });
  }
  async list(): Promise<RunnerManagerState[]> {
    return this.alive;
  }
  async setProfile() {
    return { ok: true as const };
  }
}

function doneJob(id: string): Job {
  return {
    id,
    createdAt: '2026-11-30T05:00:00.000Z',
    updatedAt: '2026-11-30T05:30:00.000Z',
    status: 'done',
    summary: '試験を流している',
    request: '直して',
    cwd: '/work/project',
    sessionId: `sess-${id}`,
    runnerId: 'runner-a',
    lastReportAt: '2026-11-30T05:30:00.000Z',
  };
}

function stateOf(managerId: string, liveBackgroundTasks?: number): RunnerManagerState {
  return {
    managerId,
    status: 'done',
    cwd: '/work/project',
    request: '直して',
    waiting: [],
    sessionId: `sess-${managerId}`,
    // 欄の無い（古い）runner を作るため、undefined のときは欄ごと外す（型は必須なので断ってキャストする）
    ...(liveBackgroundTasks === undefined ? {} : { liveBackgroundTasks }),
  } as RunnerManagerState;
}

afterEach(() => {
  vi.useRealTimers();
});

describe('運び（runner の観測が印になる）', () => {
  it('⭐ 背景処理待ちの印の無い done でも、runner が観測した背景処理の本数が載り、いまの全体と manager_list の印が立つ', async () => {
    vi.useFakeTimers({
      toFake: ['Date', 'setTimeout', 'setInterval', 'clearTimeout', 'clearInterval'],
    });
    vi.setSystemTime(new Date('2026-11-30T06:00:00.000Z'));
    const stores = createMemoryStores();
    await stores.jobs.putJob(doneJob('mgr-busy'));
    await stores.jobs.putJob(doneJob('mgr-idle'));
    await stores.jobs.putJob(doneJob('mgr-old-runner'));
    const runner = new ListingRunner();
    runner.alive = [stateOf('mgr-busy', 3), stateOf('mgr-idle', 0), stateOf('mgr-old-runner')];
    const registry = createRunnerRegistry([runner]);
    const pool = createManagerPool({ stores, post: () => undefined, runners: registry });
    await pool.restore();

    // 生存確認の1周（10秒）で `/managers` が聞かれる
    await vi.advanceTimersByTimeAsync(10_000);

    const listed = await pool.list();
    const byId = new Map(listed.map((m) => [m.managerId, m]));
    expect(byId.get('mgr-busy')?.liveBackgroundTasks).toBe(3);
    expect(byId.get('mgr-busy')?.awaitingBackground).toBeUndefined();
    expect(byId.get('mgr-idle')?.liveBackgroundTasks).toBe(0);
    // 欄の無い runner の委譲は「分からない」: 0 を作らない
    expect(Object.hasOwn(byId.get('mgr-old-runner') ?? {}, 'liveBackgroundTasks')).toBe(false);
    expect(countManagerSituation(listed).backgroundWhileDone).toBe(1);

    const notUsed = () => {
      throw new Error('この歯では使わない');
    };
    const stub = {
      list: async () => pool.list(),
      denials: () => [],
      runnerBacklog: () => [],
      runnerReportedModels: () => undefined,
      start: notUsed,
      send: notUsed,
      abort: notUsed,
    } as unknown as ManagerPool;
    const tools = createCloneTools({
      stores,
      emit: () => undefined,
      memoryCause: () => 'clone',
      conversationId: () => undefined,
      managers: stub,
    });
    const tool = tools.find((entry) => entry.name === 'manager_list');
    if (!tool) throw new Error('manager_list が無い');
    const result = await tool.handler({} as never, {});
    const text = (result.content ?? [])
      .map((block) => (block.type === 'text' ? block.text : ''))
      .join('');
    expect(text).toContain(
      'done のまま背景処理を残している 1 本（横断する軸。他の区分とは足し合わせない）',
    );
    expect(text).toContain('⚠ 背景処理を残している: done だが');
    expect(text).toContain('背景処理が 3 本ある');
    expect(text.match(/⚠ 背景処理を残している/g)?.length).toBe(
      // 件数の説明（COUNTS_BACKGROUND_WHILE_DONE）が 1 回と、立った 1 行の注記が 1 回
      2,
    );

    await pool.stop();
    await registry.stop();
  });
});
