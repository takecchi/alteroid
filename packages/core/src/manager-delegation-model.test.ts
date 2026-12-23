import { describe, expect, it, vi } from 'vitest';

import { createManagerPool } from './manager.js';
import { fakeRunnerClient } from './runner-client.test-support.js';
import {
  RUNNER_CAPABILITY_MANAGER_SET_MODEL,
  RUNNER_CAPABILITY_MODEL_PLACEMENT,
  createRunnerRegistry,
  type RunnerEvent,
  type RunnerResumeCommand,
  type RunnerStartCommand,
} from './runner-protocol.js';
import type { InboxEvent } from './schema.js';
import { createMemoryStores } from './testing.js';

// 委譲ごとのマネージャーのモデル（manager_start / manager_send の model）: 起動・再開・走行中の切り替え・別の委譲に影響しない・
// 古い runner の断り・記録の再読み込みを、外から見える結果（runner に飛んだ命令・台帳・manager_list 用の像）で縛る。

interface Options {
  capabilities: string[];
  setModel?: (managerId: string, model: string) => Promise<boolean>;
  /** setModel の口そのものを持たない偽（古い版の HttpRunner 相当） */
  withoutSetModelPort?: boolean;
}

function build(options: Options, stores = createMemoryStores()) {
  const runnerId = 'runner-primary';
  const starts: RunnerStartCommand[] = [];
  const resumes: RunnerResumeCommand[] = [];
  const sends: { managerId: string; text: string }[] = [];
  const setModels: { managerId: string; model: string }[] = [];
  let emit: ((event: RunnerEvent) => void) | null = null;
  const runner = fakeRunnerClient({
    runnerId,
    async connect(onEvent) {
      emit = onEvent;
      onEvent({
        type: 'hello',
        runnerId,
        capabilities: options.capabilities,
      } satisfies RunnerEvent);
    },
    async start(command) {
      starts.push(command);
      return { cwd: command.cwd };
    },
    async resume(command) {
      resumes.push(command);
      return { cwd: command.cwd };
    },
    async send(managerId, text) {
      sends.push({ managerId, text });
      return true;
    },
    async setProfile() {
      return { ok: true as const };
    },
    ...(options.withoutSetModelPort === true
      ? {}
      : {
          async setModel(managerId: string, model: string) {
            setModels.push({ managerId, model });
            return options.setModel === undefined ? true : options.setModel(managerId, model);
          },
        }),
  });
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
    sends,
    setModels,
    push: (event: RunnerEvent) => {
      if (emit === null) throw new Error('connect されていない');
      emit(event);
    },
  };
}

const FULL = [RUNNER_CAPABILITY_MODEL_PLACEMENT, RUNNER_CAPABILITY_MANAGER_SET_MODEL];

async function settle(): Promise<void> {
  for (let i = 0; i < 8; i += 1) await Promise.resolve();
  await new Promise((resolve) => setTimeout(resolve, 0));
}

/** セッションを畳んで、次の送信が resume になる状態にする */
async function closeSession(s: ReturnType<typeof build>, managerId: string): Promise<void> {
  s.push({
    type: 'session',
    managerId,
    sessionId: 'sess-1',
    sessionGeneration: 'gen-1',
  } as RunnerEvent);
  await settle();
  s.push({
    type: 'report',
    managerId,
    text: '終わった',
    status: 'done',
  } as RunnerEvent);
  await settle();
  s.push({
    type: 'closed',
    managerId,
    sessionGeneration: 'gen-1',
    status: 'done',
    reason: 'test',
  } as RunnerEvent);
  await settle();
}

describe('manager_start の model', () => {
  it('指定すると起動命令の models.manager に載り、記録に出所 delegation で残る', async () => {
    const s = build({ capabilities: FULL });
    const summary = await s.pool.start({ request: '調べて', model: 'claude-sonnet-5-5' });
    expect(s.starts[0]?.models).toEqual({ manager: 'claude-sonnet-5-5' });
    expect(summary.modelPlacement).toMatchObject({
      manager: 'claude-sonnet-5-5',
      managerOrigin: 'delegation',
    });
    await s.pool.stop();
  });

  it('委譲の指定は設定より優先し、設定の作業者の層は保つ', async () => {
    const s = build({ capabilities: FULL });
    await s.stores.modelSettings.set('manager', { model: 'opus', updatedBy: 'test' });
    await s.stores.modelSettings.set('worker', { model: 'haiku', updatedBy: 'test' });
    const summary = await s.pool.start({ request: '調べて', model: 'claude-sonnet-5-5' });
    expect(s.starts[0]?.models).toEqual({ manager: 'claude-sonnet-5-5', worker: 'haiku' });
    expect(summary.modelPlacement?.managerOrigin).toBe('delegation');
    await s.pool.stop();
  });

  it('指定が無ければ今までどおり（設定があれば設定・出所の印は付かない）', async () => {
    const s = build({ capabilities: FULL });
    await s.stores.modelSettings.set('manager', { model: 'opus', updatedBy: 'test' });
    const summary = await s.pool.start({ request: '調べて' });
    expect(s.starts[0]?.models).toEqual({ manager: 'opus' });
    expect(summary.modelPlacement?.managerOrigin).toBeUndefined();
    await s.pool.stop();
  });

  it('同じ runner の別の委譲には影響しない', async () => {
    const s = build({ capabilities: FULL });
    await s.pool.start({ request: 'いち', model: 'claude-sonnet-5-5' });
    const second = await s.pool.start({ request: 'に' });
    expect(s.starts[0]?.models).toEqual({ manager: 'claude-sonnet-5-5' });
    expect(s.starts[1]?.models).toBeUndefined();
    expect(second.modelPlacement).toBeUndefined();
    await s.pool.stop();
  });

  it('model-placement を名乗らない古い runner には送らず、委譲ごとの指定向けの文言で断る（記録も残さない）', async () => {
    const s = build({ capabilities: [] });
    await expect(s.pool.start({ request: '調べて', model: 'claude-sonnet-5-5' })).rejects.toThrow(
      /この委譲のマネージャーのモデルに claude-sonnet-5-5 が指定されている.*モデルの受け取りを名乗っていない/,
    );
    expect(s.starts).toEqual([]);
    expect(await s.pool.list()).toEqual([]);
    await s.pool.stop();
  });

  it('指定なしなら、古い runner でも今までどおり起こせる', async () => {
    const s = build({ capabilities: [] });
    await s.pool.start({ request: '調べて' });
    expect(s.starts).toHaveLength(1);
    await s.pool.stop();
  });
});

describe('manager_send の model（走っているセッション）', () => {
  it('setModel を呼び、成功してから本文を届け、記録を delegation にして reportedManager を捨てる', async () => {
    const s = build({ capabilities: FULL });
    await s.stores.modelSettings.set('manager', { model: 'opus', updatedBy: 'test' });
    const summary = await s.pool.start({ request: '調べて' });
    s.push({
      type: 'session',
      managerId: summary.managerId,
      sessionId: 'sess-1',
      sessionGeneration: 'gen-1',
      reportedModel: 'claude-opus-5-5',
    } as RunnerEvent);
    await vi.waitFor(async () => {
      expect((await s.pool.get(summary.managerId))?.modelPlacement?.reportedManager).toBe(
        'claude-opus-5-5',
      );
    });
    const result = await s.pool.send(summary.managerId, '続けて', { model: 'claude-sonnet-5-5' });
    expect(result.outcome).toBe('delivered');
    expect(s.setModels).toEqual([{ managerId: summary.managerId, model: 'claude-sonnet-5-5' }]);
    expect(s.sends.map((entry) => entry.managerId)).toEqual([summary.managerId]);
    const seen = await s.pool.get(summary.managerId);
    expect(seen?.modelPlacement).toMatchObject({
      manager: 'claude-sonnet-5-5',
      managerOrigin: 'delegation',
    });
    expect(seen?.modelPlacement?.managerSwitchedAt).toBeDefined();
    // 古い id との食い違いを誤表示しない
    expect(seen?.modelPlacement?.reportedManager).toBeUndefined();
    const journal = JSON.stringify(await s.stores.journal.list({ types: ['decision'] }));
    expect(journal).toContain('claude-sonnet-5-5');
    await s.pool.stop();
  });

  it('model-placement 無し・manager-set-model 無しの runner は、本文も届けず断る（setModel は呼ばない）', async () => {
    const s = build({ capabilities: [RUNNER_CAPABILITY_MODEL_PLACEMENT] });
    const summary = await s.pool.start({ request: '調べて' });
    const result = await s.pool.send(summary.managerId, '続けて', { model: 'claude-sonnet-5-5' });
    expect(result.outcome).not.toBe('delivered');
    expect(result.detail).toContain('manager-set-model');
    expect(result.detail).toContain('本文も届けていない');
    expect(s.setModels).toEqual([]);
    expect(s.sends).toEqual([]);
    expect((await s.pool.get(summary.managerId))?.modelPlacement).toBeUndefined();
    await s.pool.stop();
  });

  it('口そのものを持たない runner（古い版）も、黙って成功にせず断る', async () => {
    const s = build({ capabilities: FULL, withoutSetModelPort: true });
    const summary = await s.pool.start({ request: '調べて' });
    const result = await s.pool.send(summary.managerId, '続けて', { model: 'claude-sonnet-5-5' });
    expect(result.outcome).not.toBe('delivered');
    expect(s.sends).toEqual([]);
    await s.pool.stop();
  });

  it('setModel が投げたら、本文を届けず、記録も変えない', async () => {
    const s = build({
      capabilities: FULL,
      setModel: async () => {
        throw new Error('SDK が拒否した');
      },
    });
    const summary = await s.pool.start({ request: '調べて' });
    const result = await s.pool.send(summary.managerId, '続けて', { model: 'claude-sonnet-5-5' });
    expect(result.outcome).not.toBe('delivered');
    expect(result.detail).toContain('SDK が拒否した');
    expect(s.sends).toEqual([]);
    expect((await s.pool.get(summary.managerId))?.modelPlacement).toBeUndefined();
    await s.pool.stop();
  });

  it('同じ値の指定は切り替えない（setModel を呼ばず、本文は届く）', async () => {
    const s = build({ capabilities: FULL });
    const summary = await s.pool.start({ request: '調べて', model: 'claude-sonnet-5-5' });
    const result = await s.pool.send(summary.managerId, '続けて', { model: 'claude-sonnet-5-5' });
    expect(result.outcome).toBe('delivered');
    expect(s.setModels).toEqual([]);
    await s.pool.stop();
  });

  it('指定が無ければ記録の値を保つ（setModel も呼ばない）', async () => {
    const s = build({ capabilities: FULL });
    const summary = await s.pool.start({ request: '調べて', model: 'claude-sonnet-5-5' });
    await s.pool.send(summary.managerId, '続けて');
    expect(s.setModels).toEqual([]);
    expect((await s.pool.get(summary.managerId))?.modelPlacement?.manager).toBe(
      'claude-sonnet-5-5',
    );
    await s.pool.stop();
  });

  it('別の委譲には影響しない', async () => {
    const s = build({ capabilities: FULL });
    const a = await s.pool.start({ request: 'いち' });
    const b = await s.pool.start({ request: 'に' });
    await s.pool.send(a.managerId, '続けて', { model: 'claude-sonnet-5-5' });
    expect((await s.pool.get(b.managerId))?.modelPlacement).toBeUndefined();
    expect(s.setModels.map((entry) => entry.managerId)).toEqual([a.managerId]);
    await s.pool.stop();
  });
});

describe('manager_send の model（止まっている委譲の再開）', () => {
  it('再開命令の models.manager に載り、記録に delegation で残る', async () => {
    const s = build({ capabilities: FULL });
    const summary = await s.pool.start({ request: '調べて' });
    await closeSession(s, summary.managerId);
    const result = await s.pool.send(summary.managerId, '続きを', { model: 'claude-sonnet-5-5' });
    expect(result.outcome).toBe('delivered');
    expect(s.resumes.at(-1)?.models).toEqual({ manager: 'claude-sonnet-5-5' });
    expect(s.setModels).toEqual([]);
    expect((await s.pool.get(summary.managerId))?.modelPlacement).toMatchObject({
      manager: 'claude-sonnet-5-5',
      managerOrigin: 'delegation',
    });
    await s.pool.stop();
  });

  it('省略した再開は、前回指定したモデルを保って再送する', async () => {
    const s = build({ capabilities: FULL });
    const summary = await s.pool.start({ request: '調べて', model: 'claude-sonnet-5-5' });
    await closeSession(s, summary.managerId);
    const result = await s.pool.send(summary.managerId, '続きを');
    expect(result.outcome).toBe('delivered');
    expect(s.resumes.at(-1)?.models).toEqual({ manager: 'claude-sonnet-5-5' });
    await s.pool.stop();
  });

  it('model-placement を名乗らない runner は、再開せず断る（本文を届けない・記録を書き換えない）', async () => {
    const s = build({ capabilities: [] });
    const summary = await s.pool.start({ request: '調べて' });
    await closeSession(s, summary.managerId);
    const result = await s.pool.send(summary.managerId, '続きを', { model: 'claude-sonnet-5-5' });
    expect(result.outcome).not.toBe('delivered');
    expect(result.detail).toContain(
      'この委譲のマネージャーのモデルに claude-sonnet-5-5 が指定されている',
    );
    expect(result.detail).toContain('本文も届けていない');
    expect(s.resumes).toEqual([]);
    expect((await s.pool.get(summary.managerId))?.modelPlacement).toBeUndefined();
    await s.pool.stop();
  });

  it('記録を再読み込みしても（別のプールで開き直しても）指定が保たれ、再開に載る', async () => {
    const stores = createMemoryStores();
    const first = build({ capabilities: FULL }, stores);
    const summary = await first.pool.start({ request: '調べて', model: 'claude-sonnet-5-5' });
    await closeSession(first, summary.managerId);
    const second = build({ capabilities: FULL }, stores);
    const seen = await second.pool.get(summary.managerId);
    expect(seen?.modelPlacement).toMatchObject({
      manager: 'claude-sonnet-5-5',
      managerOrigin: 'delegation',
    });
    const result = await second.pool.send(summary.managerId, '続きを');
    expect(result.outcome).toBe('delivered');
    expect(second.resumes.at(-1)?.models).toEqual({ manager: 'claude-sonnet-5-5' });
    await first.pool.stop();
    await second.pool.stop();
  });
});
