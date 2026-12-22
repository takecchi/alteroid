import { describe, expect, it, vi } from 'vitest';

import { createManagerPool } from './manager.js';
import { fakeRunnerClient } from './runner-client.test-support.js';
import {
  RUNNER_CAPABILITY_MODEL_PLACEMENT,
  createRunnerRegistry,
  type RunnerEvent,
  type RunnerResumeCommand,
  type RunnerStartCommand,
} from './runner-protocol.js';
import type { InboxEvent } from './schema.js';
import { createMemoryStores } from './testing.js';

// 設定（stores.modelSettings）で置いたマネージャー・作業者のモデルが、起動命令に載る・走行中は変わらない・
// 能力の無い runner は黙って落とさず断る・SDK が報告した実際の id が残って食い違いが出る、を外から見える結果で縛る。

function build(options: { capable: boolean }) {
  const runnerId = 'runner-primary';
  const starts: RunnerStartCommand[] = [];
  const resumes: RunnerResumeCommand[] = [];
  let emit: ((event: RunnerEvent) => void) | null = null;
  const runner = fakeRunnerClient({
    runnerId,
    workspacePath: '/work/project',
    workspacePathKnown: true,
    async connect(onEvent) {
      emit = onEvent;
      onEvent({
        type: 'hello',
        runnerId,
        capabilities: options.capable ? [RUNNER_CAPABILITY_MODEL_PLACEMENT] : [],
      } satisfies RunnerEvent);
    },
    async start(command): Promise<{ cwd: string }> {
      starts.push(command);
      return { cwd: command.cwd };
    },
    async resume(command): Promise<{ cwd: string }> {
      resumes.push(command);
      return { cwd: command.cwd };
    },
    async setProfile() {
      return { ok: true as const };
    },
  });
  const stores = createMemoryStores();
  const inbox: InboxEvent[] = [];
  const pool = createManagerPool({
    stores,
    post: (event) => inbox.push(event),
    runners: createRunnerRegistry([runner]),
  });
  return {
    pool,
    stores,
    starts,
    resumes,
    push: (event: RunnerEvent) => {
      if (emit === null) throw new Error('connect されていない');
      emit(event);
    },
  };
}

async function setting(
  stores: ReturnType<typeof createMemoryStores>,
  layer: 'manager' | 'worker',
  model: string,
) {
  await stores.modelSettings.set(layer, { model, updatedBy: 'test' });
}

describe('マネージャー・作業者のモデルの配線', () => {
  it('設定を置くと次の起動命令に models が載り、委譲の記録に残る', async () => {
    const s = build({ capable: true });
    await setting(s.stores, 'manager', 'claude-opus-5-5');
    await setting(s.stores, 'worker', 'sonnet');
    const summary = await s.pool.start({ request: '調べて' });
    expect(s.starts[0]?.models).toEqual({ manager: 'claude-opus-5-5', worker: 'sonnet' });
    expect(summary.modelPlacement).toMatchObject({ manager: 'claude-opus-5-5', worker: 'sonnet' });
    await s.pool.stop();
  });

  it('設定が無ければ models は載らない（runner の環境変数のまま・古い runner でも起こせる）', async () => {
    const s = build({ capable: false });
    const summary = await s.pool.start({ request: '調べて' });
    expect(s.starts[0]?.models).toBeUndefined();
    expect(summary.modelPlacement).toBeUndefined();
    await s.pool.stop();
  });

  it('設定を外すと次の委譲から載らなくなる', async () => {
    const s = build({ capable: true });
    await setting(s.stores, 'manager', 'opus');
    await s.pool.start({ request: 'いち' });
    await s.stores.modelSettings.remove('manager');
    await s.pool.start({ request: 'に' });
    expect(s.starts[0]?.models).toEqual({ manager: 'opus' });
    expect(s.starts[1]?.models).toBeUndefined();
    await s.pool.stop();
  });

  it('設定があるのに runner が能力を名乗っていなければ、起動を失敗として返し、記録も残さない', async () => {
    const s = build({ capable: false });
    await setting(s.stores, 'manager', 'claude-opus-5-5');
    await expect(s.pool.start({ request: '調べて' })).rejects.toThrow(
      /モデルの受け取りを名乗っていない/,
    );
    expect(s.starts).toEqual([]);
    expect(await s.pool.list()).toEqual([]);
    await s.pool.stop();
  });

  it('走行中の委譲の指定は、設定を変えても変わらない（modelsInUse は起動時の値を使う）', async () => {
    const s = build({ capable: true });
    await setting(s.stores, 'worker', 'claude-sonnet-5-5');
    await s.pool.start({ request: '調べて' });
    await setting(s.stores, 'worker', 'haiku');
    const inUse = await s.pool.modelsInUse();
    // 系列ごとに1つ: 設定は haiku、走行中の委譲は sonnet の版つき id
    expect(inUse).toContain('claude-sonnet-5-5');
    expect(inUse).toContain('haiku');
    await s.pool.stop();
  });

  it('session イベントの実際の id が残り、食い違い（帯の名前・完全な id）が表示に出る', async () => {
    const s = build({ capable: true });
    await setting(s.stores, 'manager', 'claude-opus-5-5');
    const summary = await s.pool.start({ request: '調べて' });
    s.push({
      type: 'session',
      managerId: summary.managerId,
      sessionId: 'sess-1',
      sessionGeneration: 'gen-1',
      reportedModel: 'claude-opus-5-6',
    } satisfies RunnerEvent);
    await vi.waitFor(async () => {
      const seen = await s.pool.get(summary.managerId);
      expect(seen?.modelPlacement?.reportedManager).toBe('claude-opus-5-6');
    });
    const entries = await s.stores.journal.list({ types: ['exchange'] });
    expect(JSON.stringify(entries)).toContain('claude-opus-5-6');
    await s.pool.stop();
  });
});
