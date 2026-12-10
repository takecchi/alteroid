import { describe, expect, it, vi } from 'vitest';

import type { ExitCauseFacts } from './exit-cause.js';
import { createManagerPool, type ManagerPool } from './manager.js';
import { fakeRunnerClient } from './runner-client.test-support.js';
import {
  createRunnerRegistry,
  runnerEventSchema,
  type RunnerClient,
  type RunnerEvent,
  type RunnerManagerState,
} from './runner-protocol.js';
import type { Job } from './schema.js';
import type { Stores } from './store.js';
import { createMemoryStores } from './testing.js';

interface ManualRunner {
  runner: RunnerClient;
  alive: RunnerManagerState[];
  closed(managerId: string, reason: string, exitCause?: ExitCauseFacts): void;
  revived(managerId: string): void;
}

function manualRunner(): ManualRunner {
  let emit: ((event: RunnerEvent) => void) | null = null;
  const alive: RunnerManagerState[] = [];
  const runner = fakeRunnerClient({
    runnerId: 'runner-primary',
    async connect(onEvent) {
      emit = onEvent;
    },
    async stop(managerId) {
      const at = alive.findIndex((entry) => entry.managerId === managerId);
      if (at !== -1) alive.splice(at, 1);
    },
    async list() {
      return [...alive];
    },
    async setProfile() {
      return { ok: true as const };
    },
  });
  // 境界（runnerEventSchema）を実際に通す: 欄の無い古い runner の closed が落ちないことは、ここを通さないと測れない
  function send(raw: RunnerEvent): void {
    const parsed = runnerEventSchema.safeParse(JSON.parse(JSON.stringify(raw)) as unknown);
    if (!parsed.success) throw new Error(`境界で落ちた: ${parsed.error.message}`);
    emit?.(parsed.data);
  }
  return {
    runner,
    alive,
    closed(managerId, reason, exitCause) {
      const at = alive.findIndex((entry) => entry.managerId === managerId);
      if (at !== -1) alive.splice(at, 1);
      send({
        type: 'closed',
        managerId,
        status: 'failed',
        reason,
        ...(exitCause === undefined ? {} : { exitCause }),
      });
    },
    // 自動の起こし直しの代わり: runner に載せ直し、1ターン報告させる（`failed` の重複として捨てられないよう、状態を動かす）
    revived(managerId) {
      alive.push({
        liveBackgroundTasks: 0,
        managerId,
        status: 'running',
        cwd: '/work/project',
        request: '調べて',
        waiting: [],
      });
      send({ type: 'report', managerId, text: '起こし直されて報告した', status: 'done' });
    },
  };
}

async function runningSetup(
  managerId: string,
): Promise<{ pool: ManagerPool; stores: Stores; fake: ManualRunner }> {
  const job: Job = {
    id: managerId,
    createdAt: '2026-12-10T00:00:00.000Z',
    updatedAt: '2026-12-10T00:00:00.000Z',
    status: 'running',
    summary: '調べ物',
    request: '調べて',
    cwd: '/work/project',
    sessionId: `sess-${managerId}`,
    runnerId: 'runner-primary',
  };
  const stores = createMemoryStores();
  await stores.jobs.putJob(job);
  const fake = manualRunner();
  fake.alive.push({
    liveBackgroundTasks: 0,
    managerId,
    status: 'running',
    cwd: '/work/project',
    request: '調べて',
    waiting: [],
    sessionId: job.sessionId,
  });
  const inbox: unknown[] = [];
  const pool = createManagerPool({
    stores,
    post: (event) => inbox.push(event),
    runners: createRunnerRegistry([fake.runner]),
  });
  await pool.restore();
  await vi.waitFor(() => {
    if (inbox.length === 0) throw new Error('reattach の知らせがまだ届いていない');
  });
  return { pool, stores, fake };
}

async function failureLinesOf(stores: Stores, managerId: string): Promise<string[]> {
  return (await stores.journal.list())
    .filter((entry) => entry.type === 'exchange')
    .map((entry) => (entry as { text: string }).text)
    .filter((text) => text.startsWith(`[障害] [${managerId}]`));
}

async function listedOf(pool: ManagerPool, managerId: string) {
  const found = (await pool.list()).find((m) => m.managerId === managerId);
  if (!found) throw new Error(`${managerId} が一覧に居ない`);
  return found;
}

// 起こし直しの代わり: 落ちた担当へ送り直す（`send()` が台帳を `running` へ戻す。report では終端の `failed` は動かない）
async function sendAgain(pool: ManagerPool, fake: ManualRunner, managerId: string): Promise<void> {
  fake.alive.push({
    liveBackgroundTasks: 0,
    managerId,
    status: 'running',
    cwd: '/work/project',
    request: '調べて',
    waiting: [],
  });
  await pool.send(managerId, '続けて');
  expect((await listedOf(pool, managerId)).status).not.toBe('failed');
}

const EXITED = 'マネージャーのセッションが落ちた: Error: Claude Code process exited with code 1';
const AUTH: ExitCauseFacts = {
  kind: 'auth',
  basis: 'この CLI から届いた出来事 3 件・init は届いていた・assistant.error=authentication_failed',
};

describe('closed.exitCause が、[障害] の行と台帳まで届く', () => {
  it('判定と材料が [障害] の行の末尾に乗り、既存の行（器の資源・cgroup）はそのまま残る', async () => {
    const { pool, stores, fake } = await runningSetup('mgr-auth');
    fake.closed('mgr-auth', EXITED, AUTH);
    await vi.waitFor(async () => {
      expect(await failureLinesOf(stores, 'mgr-auth')).toHaveLength(1);
    });
    const [line] = await failureLinesOf(stores, 'mgr-auth');
    expect(line).toContain(EXITED);
    expect(line).toContain('器の資源による落ち方かどうかは');
    expect(line).toContain('落ちた理由の判定（確認ではない）: 認証');
    expect(line).toContain(`判定に使った材料: ${AUTH.basis}`);
    // 1 回目は続きの数えを出さない
    expect(line).not.toContain('続けて');

    const listed = await listedOf(pool, 'mgr-auth');
    expect(listed.lastExitCause).toEqual({ ...AUTH, at: expect.any(String) as unknown as string });
    expect(listed.exitCauseStreak).toMatchObject({ kind: 'auth', count: 1 });
    await pool.stop();
  });

  it('同じ担当が同じ判定で続けて落ちると、回数と最初の時刻が [障害] の行に乗る', async () => {
    const { pool, stores, fake } = await runningSetup('mgr-loop');
    fake.closed('mgr-loop', EXITED, AUTH);
    await vi.waitFor(async () => {
      expect(await failureLinesOf(stores, 'mgr-loop')).toHaveLength(1);
    });
    const firstAt = (await listedOf(pool, 'mgr-loop')).exitCauseStreak?.firstAt;
    expect(firstAt).toBeDefined();

    for (const round of [2, 3]) {
      await sendAgain(pool, fake, 'mgr-loop');
      fake.closed('mgr-loop', EXITED, AUTH);
      await vi.waitFor(async () => {
        expect(await failureLinesOf(stores, 'mgr-loop')).toHaveLength(round);
      });
    }

    // 日誌の並びは同じ時刻の行どうしで前後しうるので、行の位置ではなく中身で探す
    const lines = await failureLinesOf(stores, 'mgr-loop');
    expect(lines.filter((line) => !line.includes('続けて'))).toHaveLength(1);
    expect(lines.filter((line) => line.includes('続けて 2 回目'))).toHaveLength(1);
    const third = lines.filter((line) => line.includes('続けて 3 回目'));
    expect(third).toHaveLength(1);
    expect(third[0]).toContain(`最初は ${firstAt ?? ''}`);
    expect((await listedOf(pool, 'mgr-loop')).exitCauseStreak).toMatchObject({
      kind: 'auth',
      count: 3,
      firstAt,
    });
    await pool.stop();
  });

  it('判定が替わったら続きは数え直す', async () => {
    const { pool, stores, fake } = await runningSetup('mgr-switch');
    fake.closed('mgr-switch', EXITED, AUTH);
    await vi.waitFor(async () => {
      expect(await failureLinesOf(stores, 'mgr-switch')).toHaveLength(1);
    });
    await sendAgain(pool, fake, 'mgr-switch');
    fake.closed('mgr-switch', EXITED, { kind: 'quota', basis: '最後の api_retry: status=429' });
    await vi.waitFor(async () => {
      expect(await failureLinesOf(stores, 'mgr-switch')).toHaveLength(2);
    });
    const lines = await failureLinesOf(stores, 'mgr-switch');
    const quota = lines.filter((line) => line.includes('枠（利用上限・429）'));
    expect(quota).toHaveLength(1);
    expect(quota[0]).not.toContain('続けて');
    expect((await listedOf(pool, 'mgr-switch')).exitCauseStreak).toMatchObject({
      kind: 'quota',
      count: 1,
    });
    await pool.stop();
  });

  it('起こし直されて report が届くと lastExitCause は下りるが、続きの数えは残る', async () => {
    const { pool, stores, fake } = await runningSetup('mgr-stale');
    fake.closed('mgr-stale', EXITED, AUTH);
    await vi.waitFor(async () => {
      expect(await failureLinesOf(stores, 'mgr-stale')).toHaveLength(1);
    });
    fake.revived('mgr-stale');
    await vi.waitFor(async () => {
      expect(Object.hasOwn(await listedOf(pool, 'mgr-stale'), 'lastExitCause')).toBe(false);
    });
    expect((await listedOf(pool, 'mgr-stale')).exitCauseStreak).toMatchObject({ count: 1 });
    await pool.stop();
  });

  it('古い runner（exitCause 欄なし）の closed も通り、判定の行は足さない', async () => {
    const { pool, stores, fake } = await runningSetup('mgr-old');
    fake.closed('mgr-old', EXITED);
    await vi.waitFor(async () => {
      expect(await failureLinesOf(stores, 'mgr-old')).toHaveLength(1);
    });
    const [line] = await failureLinesOf(stores, 'mgr-old');
    expect(line).not.toContain('落ちた理由の判定');
    const listed = await listedOf(pool, 'mgr-old');
    expect(Object.hasOwn(listed, 'lastExitCause')).toBe(false);
    expect(Object.hasOwn(listed, 'exitCauseStreak')).toBe(false);
    await pool.stop();
  });
});
