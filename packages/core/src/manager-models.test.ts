import { describe, expect, it } from 'vitest';

import {
  collectRunnerModelLines,
  describeManagerModels,
  managerModelsOf,
  MODEL_UNKNOWN_LABEL,
  RUNNER_MODELS_UNVERIFIED,
} from './manager-models.js';
import { fakeManagerPool } from './manager-pool.test-support.js';

const POOL = {
  runnerReportedModels: (id: string) => {
    if (id === 'r1') return { manager: 'opus', worker: 'sonnet' };
    if (id === 'half') return { worker: 'haiku' };
    return undefined;
  },
};

describe('managerModelsOf（#3921・#3947）', () => {
  it('runner が名乗ったモデルを返す', () => {
    expect(managerModelsOf(POOL, { runnerId: 'r1' })).toEqual({
      managerModel: 'opus',
      workerModel: 'sonnet',
    });
  });

  it('片方だけ名乗られたら、名乗られた側だけ返す', () => {
    expect(managerModelsOf(POOL, { runnerId: 'half' })).toEqual({ workerModel: 'haiku' });
  });

  it('取れないものは欄ごと載せない（既定で埋めない）', () => {
    expect(managerModelsOf(POOL, { runnerId: 'r2' })).toEqual({});
    expect(managerModelsOf(POOL, {})).toEqual({});
    expect(managerModelsOf(undefined, { runnerId: 'r1' })).toEqual({});
    expect(
      managerModelsOf(fakeManagerPool({ runnerReportedModels: () => undefined }), {
        runnerId: 'r1',
      }),
    ).toEqual({});
  });
});

describe('managerModelsOf: 設定で置いたモデルが付く委譲', () => {
  const placement = { manager: 'claude-opus-5-5', reportedManager: 'claude-opus-5-6' };
  it('指定（設定）・実際・食い違いを modelStatus に載せ、managerModel は置いた値にする', () => {
    const models = managerModelsOf(POOL, { runnerId: 'r1', modelPlacement: placement });
    expect(models.managerModel).toBe('claude-opus-5-5');
    expect(models.workerModel).toBe('sonnet');
    expect(models.modelStatus?.manager).toMatchObject({
      requested: 'claude-opus-5-5',
      origin: 'setting',
      reported: 'claude-opus-5-6',
      mismatch: true,
    });
    // 作業者の実際の id は取れないので、作らずに理由を出す
    expect(models.modelStatus?.worker.reported).toBeUndefined();
    expect(models.modelStatus?.worker.reportedNote).toBeDefined();
    expect(describeManagerModels(models)).toContain('食い違う');
  });
  it('置いていない委譲は今までと同じ（modelStatus は付かない）', () => {
    expect(managerModelsOf(POOL, { runnerId: 'r1' }).modelStatus).toBeUndefined();
  });
});

describe('describeManagerModels', () => {
  it('取れない側は「不明」と書く', () => {
    expect(describeManagerModels({ managerModel: 'opus', workerModel: 'sonnet' })).toBe(
      'マネージャー opus / 作業者 sonnet',
    );
    expect(describeManagerModels({ workerModel: 'haiku' })).toBe(
      'マネージャー 不明 / 作業者 haiku',
    );
    expect(describeManagerModels({})).toBe('マネージャー 不明 / 作業者 不明');
  });
});

describe('collectRunnerModelLines（#3947）', () => {
  const runners = async () => ({
    runners: [
      { label: 'a', state: 'connected', runnerId: 'r1' },
      { label: 'b', state: 'connected', runnerId: 'r2' },
      { label: 'c', state: 'lost', runnerId: 'r3' },
      { label: 'd', state: 'connected' },
      { label: '', state: 'vacating', runnerId: 'half' },
    ],
  });

  it('接続中の runner ごとに名乗ったモデルを出し、名乗っていなければ不明と書く', async () => {
    expect(
      await collectRunnerModelLines({ runners, runnerReportedModels: POOL.runnerReportedModels }),
    ).toEqual([
      'runner a: マネージャー opus / 作業者 sonnet',
      `runner b: ${MODEL_UNKNOWN_LABEL}`,
      'runner half: マネージャー 不明 / 作業者 haiku',
    ]);
  });

  it('名乗りを引く口が何も返さないプールは、接続中の runner を不明と書く', async () => {
    expect(
      await collectRunnerModelLines({ runners, runnerReportedModels: () => undefined }),
    ).toEqual([
      `runner a: ${MODEL_UNKNOWN_LABEL}`,
      `runner b: ${MODEL_UNKNOWN_LABEL}`,
      `runner half: ${MODEL_UNKNOWN_LABEL}`,
    ]);
  });

  it('runner の一覧が読めなければ「確かめられなかった」と言う', async () => {
    const failing = async () => {
      throw new Error('boom');
    };
    expect(
      await collectRunnerModelLines({ runners: failing, runnerReportedModels: () => undefined }),
    ).toEqual([RUNNER_MODELS_UNVERIFIED]);
  });
});
