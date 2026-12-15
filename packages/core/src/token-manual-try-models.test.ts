import { describe, expect, it, vi } from 'vitest';

import type { TokenCandidateVerdict } from './token-candidate.js';
import { createManualTokenTry } from './token-manual-try.js';
import type { AgentToken } from './token-pool.js';
import { foldModelsByFamily } from './token-model-scope.js';

const AT = Date.parse('2026-12-15T00:00:00.000Z');
const FABLE_LIMIT = "You've hit your Fable limit · resets Dec 18, 6am (Asia/Tokyo)";

const USABLE: TokenCandidateVerdict = { verdict: 'usable' };
const FABLE_REJECTED: TokenCandidateVerdict = {
  verdict: 'unusable',
  reason: FABLE_LIMIT,
  retryAt: AT + 3 * 24 * 3_600_000,
};

function setup(input: {
  token: AgentToken;
  modelsInUse?: string[];
  verdicts: Record<string, TokenCandidateVerdict>;
  model?: string;
}) {
  const order: string[] = [];
  const recordTrialSuccess = vi.fn((arg: { tokenId: string; model?: string }) => {
    order.push(`success:${arg.model ?? '-'}`);
    return Promise.resolve({ kind: 'ignored' as const, signal: 'none' as const, why: 'テスト' });
  });
  const recordTrialVerdict = vi.fn((arg: { tokenId: string; model?: string }) => {
    order.push(`verdict:${arg.model ?? '-'}`);
    return Promise.resolve('written' as const);
  });
  const trial = vi.fn((_token: unknown, options?: { model?: string }) =>
    Promise.resolve(input.verdicts[options?.model ?? '-'] ?? USABLE),
  );
  const tryer = createManualTokenTry({
    listTokens: () => Promise.resolve([input.token]),
    trial: {
      ...(input.model === undefined ? {} : { model: input.model }),
      ...(input.modelsInUse === undefined ? {} : { modelsInUse: () => input.modelsInUse! }),
      trial,
    },
    recordTrialSuccess,
    recordTrialVerdict,
    onOutcome: () => Promise.resolve(),
    now: () => AT,
  });
  return { tryer, trial, recordTrialSuccess, recordTrialVerdict, order };
}

const globallyCooling: AgentToken = {
  id: 'a',
  label: 'a',
  order: 0,
  value: 'v-a',
  cooldownUntil: AT + 3_600_000,
};

describe('手動の試しを系列ごとにする', () => {
  it('全体の冷却中の鍵で fable が拒否・opus が通ると、系列ごとに返し、fable の冷却を書き、opus で全体の冷却を解く', async () => {
    const { tryer, order, recordTrialVerdict, recordTrialSuccess } = setup({
      token: globallyCooling,
      model: 'claude-fable-5',
      modelsInUse: ['claude-fable-5', 'claude-opus-4-8'],
      verdicts: { 'claude-fable-5': FABLE_REJECTED },
    });

    const result = await tryer.try('a');

    expect(result).toMatchObject({
      kind: 'passed',
      cooldownCleared: true,
      models: [
        {
          family: 'fable',
          model: 'claude-fable-5',
          kind: 'rejected',
          reason: FABLE_LIMIT,
          cooldownKept: true,
        },
        { family: 'opus', model: 'claude-opus-4-8', kind: 'passed', cooldownCleared: true },
      ],
    });
    expect(recordTrialVerdict).toHaveBeenCalledWith({
      tokenId: 'a',
      verdict: FABLE_REJECTED,
      model: 'claude-fable-5',
    });
    expect(recordTrialSuccess).toHaveBeenCalledWith({ tokenId: 'a', model: 'claude-opus-4-8' });
    expect(order).toEqual(['verdict:claude-fable-5', 'success:claude-opus-4-8']);
  });

  it('冷却中でない鍵は、どの系列の結果でも何も書かない', async () => {
    const { tryer, recordTrialVerdict, recordTrialSuccess } = setup({
      token: { id: 'a', label: 'a', order: 0, value: 'v-a' },
      modelsInUse: ['claude-fable-5', 'claude-opus-4-8'],
      verdicts: { 'claude-fable-5': FABLE_REJECTED },
    });

    const result = await tryer.try('a');

    expect(result).toMatchObject({
      kind: 'passed',
      cooldownCleared: false,
      models: [
        { family: 'fable', kind: 'rejected', cooldownKept: false },
        { family: 'opus', kind: 'passed', cooldownCleared: false },
      ],
    });
    expect(recordTrialVerdict).not.toHaveBeenCalled();
    expect(recordTrialSuccess).not.toHaveBeenCalled();
  });

  it('opus を先に試して通っても、試す前の状態で冷却中だった fable の拒否は記録する', async () => {
    const { tryer, order } = setup({
      token: globallyCooling,
      modelsInUse: ['claude-opus-4-8', 'claude-fable-5'],
      verdicts: { 'claude-fable-5': FABLE_REJECTED },
    });

    await tryer.try('a');

    expect(order).toEqual(['success:claude-opus-4-8', 'verdict:claude-fable-5']);
  });

  it('系列だけ冷えた鍵は、その系列だけ記録し、ほかの系列は何も書かない', async () => {
    const { tryer, order } = setup({
      token: {
        id: 'a',
        label: 'a',
        order: 0,
        value: 'v-a',
        modelCooldowns: {
          fable: { until: AT + 3_600_000, rejectedAt: '2026-12-15T00:00:00.000Z', reason: 'x' },
        },
      },
      modelsInUse: ['claude-fable-5', 'claude-opus-4-8'],
      verdicts: {},
    });

    const result = await tryer.try('a');

    expect(order).toEqual(['success:claude-fable-5']);
    expect(result).toMatchObject({
      models: [
        { family: 'fable', kind: 'passed', cooldownCleared: true },
        { family: 'opus', kind: 'passed', cooldownCleared: false },
      ],
    });
  });

  it('全部拒否なら rejected、全部判定できなければ undecidable', async () => {
    const rejected = setup({
      token: globallyCooling,
      modelsInUse: ['claude-fable-5', 'claude-opus-4-8'],
      verdicts: { 'claude-fable-5': FABLE_REJECTED, 'claude-opus-4-8': FABLE_REJECTED },
    });
    expect((await rejected.tryer.try('a')).kind).toBe('rejected');

    const undecided = setup({
      token: globallyCooling,
      modelsInUse: ['claude-fable-5'],
      verdicts: { 'claude-fable-5': { verdict: 'undecidable', reason: '時間切れ' } },
    });
    expect(await undecided.tryer.try('a')).toMatchObject({
      kind: 'undecidable',
      reason: '時間切れ',
      models: [{ family: 'fable', kind: 'undecidable' }],
    });
  });

  it('modelsInUse が無ければ今どおりモデルの 1 回だけ試す', async () => {
    const { tryer, trial } = setup({
      token: globallyCooling,
      model: 'claude-opus-4-8',
      verdicts: {},
    });

    const result = await tryer.try('a');

    expect(trial).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({
      kind: 'passed',
      models: [{ family: 'opus', model: 'claude-opus-4-8' }],
    });
  });

  it('モデルも modelsInUse も無ければ、モデルを指さず 1 回試し、models は載せない', async () => {
    const { tryer, trial } = setup({ token: globallyCooling, verdicts: {} });

    const result = await tryer.try('a');

    expect(trial).toHaveBeenCalledTimes(1);
    expect(trial.mock.calls[0]).toHaveLength(1);
    expect(result).not.toHaveProperty('models');
  });
});

describe('foldModelsByFamily', () => {
  it('系列の重なりを先に出た1つに畳み、系列が分からない文字列は落とさない', () => {
    expect(
      foldModelsByFamily(['claude-opus-4-8', 'opus', 'claude-sonnet-5-5', 'my-gateway-model']),
    ).toEqual(['claude-opus-4-8', 'claude-sonnet-5-5', 'my-gateway-model']);
  });
});
