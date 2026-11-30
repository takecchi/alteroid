import { afterEach, describe, expect, it, vi } from 'vitest';

import { describeDetachedProcesses } from './clone-tools-manager-describe.js';
import { createManagerPool, type ManagerSummary } from './manager.js';
import { detachedProcessesWhileDoneOf } from './manager-detached-processes.js';
import { FakeRunnerClientBase } from './runner-client.test-support.js';
import {
  createRunnerRegistry,
  type RunnerEvent,
  type RunnerManagerState,
} from './runner-protocol.js';
import type { Job } from './schema.js';
import { countManagerSituation, describeSituationParts } from './situation.js';
import { createMemoryStores } from './testing.js';

// `&`・`nohup`・`setsid` で切り離したプロセスを残して done で閉じた委譲を、印として出す（#6886）。
// 本数は runner の pid の走査が数え（`apps/runner/src/tasks-detached.test.ts`）、`GET /managers` の `detachedProcesses` で届く。
// ここが縛るのは、
//   - 線: done で 1 本以上のときだけ立つ。running・waiting_human・0 本・分からない（欄が無い）では立たない
//   - 運び: runner の一覧の欄が、名簿の観測を通って `ManagerSummary.detachedProcesses` に載る。欄の無い runner では欄を作らない
//   - 出す場所: いまの全体の本数と断り、manager_list の行の注記。起こし直さないと名乗る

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
    detachedProcesses: 3,
    ...overrides,
  };
}

describe('detachedProcessesWhileDoneOf（線の引き方）', () => {
  it('done で 1 本以上なら本数を返す', () => {
    expect(detachedProcessesWhileDoneOf({ status: 'done', detachedProcesses: 3 })).toBe(3);
  });

  it('0 本・分からない（欄が無い）では立たない（取れない軸に印を作らない）', () => {
    expect(detachedProcessesWhileDoneOf({ status: 'done', detachedProcesses: 0 })).toBeUndefined();
    expect(detachedProcessesWhileDoneOf({ status: 'done' })).toBeUndefined();
  });

  it('done 以外（担当かクローンの手番・終端）では立たない', () => {
    for (const status of ['running', 'waiting_human', 'failed', 'lost', 'stopped'] as const) {
      expect(detachedProcessesWhileDoneOf({ status, detachedProcesses: 3 })).toBeUndefined();
    }
  });
});

describe('出す場所', () => {
  it('いまの全体: 横断する軸として本数と断りを出し、区分の合計には足さない', () => {
    const managers = [
      summaryOf(),
      summaryOf({ managerId: 'mgr-2', detachedProcesses: 0 }),
      summaryOf({ managerId: 'mgr-3', status: 'running' }),
    ];
    const counts = countManagerSituation(managers);
    expect(counts.detachedProcesses).toBe(1);
    expect(counts.idle).toBe(2);
    expect(counts.running).toBe(1);
    const parts = describeSituationParts({
      managers,
      runners: [],
      at: Date.parse('2026-11-30T02:00:00.000Z'),
    });
    const delegation = parts.find((p) => p.name === 'delegation')?.line ?? '';
    expect(delegation).toContain(
      'done のまま、CLI の木の外へ切り離された生きたプロセスを残しているのは 1 本',
    );
    const notice = parts.find((p) => p.name === 'detachedProcessesNotice')?.line ?? '';
    expect(notice).toContain('「手が空いている」は「仕事を終えて空いた」を意味しない');
  });

  it('いまの全体: 立った委譲が無ければ、行も断りも1文字も出さない', () => {
    const parts = describeSituationParts({
      managers: [summaryOf({ detachedProcesses: undefined })],
      runners: [],
      at: Date.parse('2026-11-30T02:00:00.000Z'),
    });
    expect(parts.some((p) => p.name === 'detachedProcessesNotice')).toBe(false);
    expect(parts.find((p) => p.name === 'delegation')?.line ?? '').not.toContain('切り離された');
  });

  it('行の注記: 本数を名乗り、知らせが来ないこと・確かめ方・起こし直さないことを言う', () => {
    const note = describeDetachedProcesses(summaryOf()) ?? '';
    expect(note).toContain('⚠ 切り離したプロセスが残っている');
    expect(note).toContain('生きたプロセスが 3 本ある');
    expect(note).toContain('終わっても担当は起こされない');
    expect(note).toContain('manager_report');
    expect(note).toContain('manager_send');
    expect(note).toContain('自動では起こし直さない');
    expect(describeDetachedProcesses(summaryOf({ status: 'running' }))).toBeNull();
  });
});

// ---- 運び: runner の一覧 → 名簿の観測 → ManagerSummary ----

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

function stateOf(managerId: string, detachedProcesses?: number): RunnerManagerState {
  return {
    managerId,
    status: 'done',
    cwd: '/work/project',
    request: '直して',
    waiting: [],
    sessionId: `sess-${managerId}`,
    liveBackgroundTasks: 0,
    ...(detachedProcesses === undefined ? {} : { detachedProcesses }),
  };
}

afterEach(() => {
  vi.useRealTimers();
});

describe('運び（runner の一覧の欄が ManagerSummary に載る）', () => {
  it('⭐ 背景処理待ち 0 本の done でも、runner が数えた切り離したプロセスの本数が載り、manager_list の印が立つ', async () => {
    vi.useFakeTimers({
      toFake: ['Date', 'setTimeout', 'setInterval', 'clearTimeout', 'clearInterval'],
    });
    vi.setSystemTime(new Date('2026-11-30T06:00:00.000Z'));
    const stores = createMemoryStores();
    await stores.jobs.putJob(doneJob('mgr-busy'));
    await stores.jobs.putJob(doneJob('mgr-idle'));
    await stores.jobs.putJob(doneJob('mgr-old-runner'));
    const runner = new ListingRunner();
    runner.alive = [stateOf('mgr-busy', 36), stateOf('mgr-idle', 0), stateOf('mgr-old-runner')];
    const registry = createRunnerRegistry([runner]);
    const pool = createManagerPool({ stores, post: () => undefined, runners: registry });
    await pool.restore();

    // 生存確認の1周（10秒）で `/managers` が聞かれる
    await vi.advanceTimersByTimeAsync(10_000);

    const listed = new Map((await pool.list()).map((m) => [m.managerId, m]));
    expect(listed.get('mgr-busy')?.liveBackgroundTasks).toBe(0);
    expect(listed.get('mgr-busy')?.detachedProcesses).toBe(36);
    expect(listed.get('mgr-idle')?.detachedProcesses).toBe(0);
    // 欄の無い runner（古い・走査しない構成）の委譲は「分からない」: 0 を作らない
    expect(listed.get('mgr-old-runner')).toBeDefined();
    expect(Object.hasOwn(listed.get('mgr-old-runner') ?? {}, 'detachedProcesses')).toBe(false);

    const counts = countManagerSituation([...listed.values()]);
    expect(counts.detachedProcesses).toBe(1);

    await pool.stop();
    await registry.stop();
  });
});
