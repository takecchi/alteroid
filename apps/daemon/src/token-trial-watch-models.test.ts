import {
  captureStderr,
  createMemoryStores,
  type AgentToken,
  type Stores,
  type TokenCandidateVerdict,
  type TokenRotationOutcome,
} from '@alteroid/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { startTokenTrialWatch } from './token-trial-watch.js';

const AT = Date.parse('2026-12-15T00:00:00.000Z');
const HOUR = 60 * 60 * 1000;
const FABLE = 'claude-fable-5';
const OPUS = 'claude-opus-4-8';
const SONNET = 'claude-sonnet-5-5';

const IGNORED: TokenRotationOutcome = { kind: 'ignored', signal: 'none', why: 'テスト' };

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

function modelCooldown(until: number) {
  return { until, rejectedAt: '2026-12-15T00:00:00.000Z', reason: 'x' };
}

async function seed(stores: Stores, tokens: AgentToken[]): Promise<void> {
  await stores.tokens.replace(tokens);
  await stores.tokens.writeActive({ tokenId: 'active', generation: 1, rotatedAt: '' });
}

const ACTIVE: AgentToken = { id: 'active', label: 'active', order: 0, value: 'v-active' };

// 試した順に「success / verdict : モデル」を残す
async function runOnce(input: {
  token: AgentToken;
  modelsInUse: string[];
  verdicts?: Record<string, TokenCandidateVerdict>;
}) {
  const stores = createMemoryStores();
  await seed(stores, [ACTIVE, input.token]);
  const tried: string[] = [];
  const recorded: string[] = [];
  const watch = startTokenTrialWatch({
    stores,
    trial: {
      model: input.modelsInUse[0],
      modelsInUse: () => input.modelsInUse,
      trial: (_token, options) => {
        tried.push(options?.model ?? '-');
        return Promise.resolve(input.verdicts?.[options?.model ?? '-'] ?? { verdict: 'usable' });
      },
    },
    recordTrialVerdict: (arg) => {
      recorded.push(`verdict:${arg.model ?? '-'}`);
      return Promise.resolve('written');
    },
    recordTrialSuccess: (arg) => {
      recorded.push(`success:${arg.model ?? '-'}`);
      return Promise.resolve(IGNORED);
    },
    onOutcome: () => Promise.resolve(),
    tickMs: 5,
    now: () => AT,
  });
  await vi.advanceTimersByTimeAsync(30);
  watch.stop();
  return { tried, recorded };
}

describe('token-trial-watch: 試す系列を鍵の冷却に合わせる', () => {
  it('Fable だけ冷えた鍵は fable だけ試し、通れば fable の記録を消す', async () => {
    const { tried, recorded } = await runOnce({
      token: {
        id: 'k',
        label: 'k',
        order: 1,
        value: 'v-k',
        modelCooldowns: { fable: modelCooldown(AT + 3 * HOUR) },
      },
      modelsInUse: [FABLE, OPUS, SONNET],
    });

    expect(tried).toEqual([FABLE]);
    expect(recorded).toEqual([`success:${FABLE}`]);
  });

  it('全体の冷却の鍵は、使われている系列を全部試し、系列ごとに記録する', async () => {
    const { tried, recorded } = await runOnce({
      token: { id: 'k', label: 'k', order: 1, value: 'v-k', cooldownUntil: AT + 3 * HOUR },
      modelsInUse: [FABLE, OPUS],
      verdicts: {
        [FABLE]: { verdict: 'unusable', reason: 'fable の上限', retryAt: AT + 4 * HOUR },
      },
    });

    expect(tried).toEqual([FABLE, OPUS]);
    expect(recorded).toEqual([`verdict:${FABLE}`, `success:${OPUS}`]);
  });

  it('使っていない系列だけ冷えた鍵は試さない', async () => {
    const { tried, recorded } = await runOnce({
      token: {
        id: 'k',
        label: 'k',
        order: 1,
        value: 'v-k',
        modelCooldowns: { haiku: modelCooldown(AT + 3 * HOUR) },
      },
      modelsInUse: [FABLE, OPUS],
    });

    expect(tried).toEqual([]);
    expect(recorded).toEqual([]);
  });

  it('全部の系列が通らなければ、連続不通過は系列の数ではなく鍵ごとに1回と数える', async () => {
    const stderr = await captureStderr(async () => {
      await runOnce({
        token: { id: 'k', label: 'k', order: 1, value: 'v-k', cooldownUntil: AT + 3 * HOUR },
        modelsInUse: [FABLE, OPUS],
        verdicts: {
          [FABLE]: { verdict: 'unusable', reason: 'a', retryAt: AT + 4 * HOUR },
          [OPUS]: { verdict: 'unusable', reason: 'b', retryAt: AT + 4 * HOUR },
        },
      });
    });

    const lines = stderr.filter((line) => line.includes('認証トークンの試し'));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('連続不通過: 1');
  });
});
