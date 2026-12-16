import {
  createManualTokenTry,
  createMemoryStores,
  createTokenPoolService,
  createTokenRotator,
  fakeCloneHost,
  type AgentToken,
  type Stores,
  type TokenCandidateVerdict,
} from '@alteroid/core';
import { beforeEach, describe, expect, it } from 'vitest';

import { createApp } from './app.js';

const OPERATOR = { authorization: 'Bearer test-token' };
const T0 = Date.parse('2026-12-15T00:00:00.000Z');
const FABLE_LIMIT = "You've hit your Fable limit · resets Dec 18, 6am (Asia/Tokyo)";
const FABLE = 'claude-fable-5';
const OPUS = 'claude-opus-4-8';

let stores: Stores;

function row(overrides: Partial<AgentToken> & { id: string; order: number }): AgentToken {
  return { label: overrides.id, source: 'stored', value: `value-${overrides.id}`, ...overrides };
}

function buildApp(verdicts: Record<string, TokenCandidateVerdict>) {
  const rotator = createTokenRotator({
    stores,
    probe: { probe: () => Promise.reject(new Error('probe は呼ばれない')) },
    spread: { spread: () => Promise.resolve({ placed: [], failed: [] }) as never },
    now: () => new Date(T0),
  });
  const tokenTry = createManualTokenTry({
    listTokens: () => stores.tokens.list(),
    trial: {
      model: FABLE,
      modelsInUse: () => [FABLE, OPUS],
      trial: (_token, options) =>
        Promise.resolve(verdicts[options?.model ?? ''] ?? { verdict: 'usable' as const }),
    },
    recordTrialVerdict: (input) => rotator.recordTrialVerdict(input),
    recordTrialSuccess: (input) => rotator.recordTrialSuccess(input),
    onOutcome: () => Promise.resolve(),
    now: () => T0,
  });
  return createApp({
    clone: fakeCloneHost({}),
    stores,
    token: 'test-token',
    shutdown: () => undefined,
    now: () => new Date(T0),
    tokens: createTokenPoolService({ stores }),
    tokenTry,
  });
}

beforeEach(async () => {
  stores = createMemoryStores();
  await stores.tokens.replace([
    row({ id: 'tok-live', order: 0 }),
    row({
      id: 'tok-cooling',
      order: 1,
      cooldownUntil: T0 + 5 * 60 * 60 * 1000,
      cooldownSource: 'quota_reset',
      lastRejectedAt: new Date(T0).toISOString(),
      lastRejectedReason: '前に拒否された',
    }),
  ]);
  await stores.tokens.writeActive({
    tokenId: 'tok-live',
    generation: 1,
    rotatedAt: new Date(T0).toISOString(),
  });
});

describe('POST /tokens/:id/try の系列ごとの結果', () => {
  it('全体の冷却中の鍵で fable が拒否・opus が通ると、models が系列ごとに返り、fable の冷却が書かれ全体の冷却は消える', async () => {
    const app = buildApp({
      [FABLE]: { verdict: 'unusable', reason: FABLE_LIMIT, retryAt: T0 + 3 * 24 * 3_600_000 },
    });

    const res = await app.request('/tokens/tok-cooling/try', {
      method: 'POST',
      headers: OPERATOR,
    });

    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      result: 'passed',
      cooldownCleared: true,
      models: [
        { family: 'fable', kind: 'rejected', reason: FABLE_LIMIT, cooldownKept: true },
        { family: 'opus', kind: 'passed', cooldownCleared: true },
      ],
    });

    const list = await app.request('/tokens', { headers: OPERATOR });
    const view = (await list.json()) as {
      tokens: { id: string; cooldownUntil?: number; modelCooldowns?: Record<string, unknown> }[];
    };
    const cooled = view.tokens.find((one) => one.id === 'tok-cooling');
    expect(cooled?.cooldownUntil).toBeUndefined();
    expect(Object.keys(cooled?.modelCooldowns ?? {})).toEqual(['fable']);
    expect(JSON.stringify(view)).not.toContain('value-tok-cooling');
  });
});
