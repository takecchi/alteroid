import { describe, expect, it } from 'vitest';

import { createMemoryStores } from './testing.js';
import {
  DEFAULT_TOKEN_ROTATION_SETTINGS,
  tokenAvailabilityAt,
  type AgentToken,
} from './token-pool.js';
import { createTokenRotator, type TokenRotatorObservation } from './token-rotator.js';
import type { RateLimitFacts } from './usage-limits.js';

const AT = '2026-11-09T12:00:00.000Z';
const NOW = Date.parse(AT);
const HOUR = 60 * 60 * 1000;
const FABLE_NOTICE = "You've used your included Fable usage for this week";

function harness() {
  const stores = createMemoryStores();
  const rotator = createTokenRotator({
    stores,
    probe: { probe: () => Promise.resolve({ verdict: 'usable' as const }) },
    spread: { spread: () => Promise.resolve([{ target: 'runner-primary', ok: true }]) },
    now: () => new Date(NOW),
  });
  return { stores, rotator };
}

async function seed(h: ReturnType<typeof harness>): Promise<void> {
  await h.stores.tokens.replace([
    { id: 'tok-a', label: 'first', value: 'value-a', order: 0 },
    { id: 'tok-b', label: 'second', value: 'value-b', order: 1 },
  ]);
  await h.stores.tokens.writeActive({ tokenId: 'tok-a', generation: 1, rotatedAt: AT });
}

async function rowOf(h: ReturnType<typeof harness>, id: string): Promise<AgentToken> {
  const row = (await h.stores.tokens.list()).find((token) => token.id === id);
  if (row === undefined) throw new Error(`行が無い: ${id}`);
  return row;
}

function rejected(
  facts: RateLimitFacts,
): Pick<TokenRotatorObservation, 'facts' | 'transition' | 'statusNow'> {
  return { facts: { status: 'rejected', ...facts }, transition: 'rejected', statusNow: 'rejected' };
}

const assigned = { tokenId: 'tok-a' };

describe('回し手: 系列だけの上限を系列だけの冷却として書く（#6973 の (a)）', () => {
  it('fable のセッションから seven_day_overage_included の rejected が届いた鍵は、系列 fable だけが冷える', async () => {
    const h = harness();
    await seed(h);

    const outcome = await h.rotator.coolAssigned({
      ...rejected({
        kind: 'seven_day_overage_included',
        resetsAt: NOW + 3 * HOUR,
      }),
      model: 'claude-fable-5-2',
      observedBy: assigned,
    });

    expect(outcome).toMatchObject({
      kind: 'cooled',
      modelFamily: 'fable',
      cooldownUntil: NOW + 3 * HOUR,
    });
    const row = await rowOf(h, 'tok-a');
    expect(row.modelCooldowns?.fable).toMatchObject({
      until: NOW + 3 * HOUR,
      source: 'quota_reset',
      rateLimitType: 'seven_day_overage_included',
    });
    expect(row).not.toHaveProperty('cooldownUntil');
    expect(row).not.toHaveProperty('lastRejectedAt');
    // (a) は保守側: モデルを知らない読み手には冷却中に見える
    expect(tokenAvailabilityAt(row, NOW)).toBe('cooling');
  });

  it('文言から系列が読めれば、セッションのモデルより文言を採る', async () => {
    const h = harness();
    await seed(h);

    const outcome = await h.rotator.coolAssigned({
      ...rejected({ kind: 'seven_day_overage_included', resetsAt: NOW + HOUR }),
      notice: { kind: 'reached', text: FABLE_NOTICE },
      model: 'opus',
      observedBy: assigned,
    });

    expect(outcome).toMatchObject({ kind: 'cooled', modelFamily: 'fable' });
    expect((await rowOf(h, 'tok-a')).modelCooldowns).toHaveProperty('fable');
  });

  it('rateLimitType も文言も無い観測は鍵まるごと冷える', async () => {
    const h = harness();
    await seed(h);

    const outcome = await h.rotator.coolAssigned({
      ...rejected({ resetsAt: NOW + HOUR }),
      model: 'claude-fable-5-2',
      observedBy: assigned,
    });

    expect(outcome.kind).toBe('cooled');
    expect(outcome).not.toHaveProperty('modelFamily');
    const row = await rowOf(h, 'tok-a');
    expect(row.cooldownUntil).toBe(NOW + HOUR);
    expect(row).not.toHaveProperty('modelCooldowns');
  });

  it('全体の枠（seven_day）は、文言に系列の名前があっても鍵まるごと', async () => {
    const h = harness();
    await seed(h);

    await h.rotator.coolAssigned({
      ...rejected({ kind: 'seven_day', resetsAt: NOW + HOUR }),
      notice: { kind: 'reached', text: "You've hit your Opus limit" },
      model: 'opus',
      observedBy: assigned,
    });

    const row = await rowOf(h, 'tok-a');
    expect(row.cooldownUntil).toBe(NOW + HOUR);
    expect(row).not.toHaveProperty('modelCooldowns');
  });

  it('他の系列だけが冷えている鍵に鍵まるごとの上限が届いても、その事実を落とさない', async () => {
    const h = harness();
    await seed(h);
    await h.rotator.coolAssigned({
      ...rejected({ kind: 'seven_day_opus', resetsAt: NOW + 2 * HOUR }),
      observedBy: assigned,
    });

    const outcome = await h.rotator.coolAssigned({
      ...rejected({ kind: 'five_hour', resetsAt: NOW + HOUR }),
      observedBy: assigned,
    });

    expect(outcome.kind).toBe('cooled');
    const row = await rowOf(h, 'tok-a');
    expect(row.cooldownUntil).toBe(NOW + HOUR);
    expect(row.modelCooldowns?.opus?.until).toBe(NOW + 2 * HOUR);
  });

  it('同じ系列が既に冷えている鍵へは書き直さない（already_cooling）', async () => {
    const h = harness();
    await seed(h);
    const first = {
      ...rejected({ kind: 'seven_day_opus', resetsAt: NOW + 2 * HOUR }),
      observedBy: assigned,
    };
    await h.rotator.coolAssigned(first);

    const second = await h.rotator.coolAssigned(first);

    expect(second.kind).toBe('already_cooling');
  });

  it('failover の観測（observe）でも系列だけを書く。回すかどうかの判定は今と同じで、冷えた現役から次の鍵へ回る', async () => {
    const h = harness();
    await seed(h);
    await h.stores.tokens.writeSettings({
      ...DEFAULT_TOKEN_ROTATION_SETTINGS,
      distribution: 'failover',
    });

    const outcome = await h.rotator.observe({
      ...rejected({ kind: 'seven_day_sonnet', resetsAt: NOW + HOUR }),
      observedBy: { tokenId: 'tok-a', generation: 1 },
    });

    expect(outcome.kind).toBe('rotated');
    const row = await rowOf(h, 'tok-a');
    expect(row.modelCooldowns?.sonnet?.until).toBe(NOW + HOUR);
    expect(row).not.toHaveProperty('cooldownUntil');
  });
});

describe('回し手: 成功は試した・走ったモデルの系列だけ消す', () => {
  async function seedFableAndGlobalCooled(h: ReturnType<typeof harness>): Promise<void> {
    await seed(h);
    await h.rotator.coolAssigned({
      ...rejected({ kind: 'seven_day_overage_included', resetsAt: NOW + 3 * HOUR }),
      model: 'fable',
      observedBy: assigned,
    });
  }

  const origin = {
    source: 'turn_success' as const,
    observedBy: { tokenId: 'tok-a', generation: 1 },
  };

  it('opus のターンの成功では fable の冷却が消えない', async () => {
    const h = harness();
    await seedFableAndGlobalCooled(h);

    await h.rotator.reconsider({
      reason: 'turn_succeeded',
      current: { verdict: { verdict: 'usable' }, origin },
      model: 'opus',
    });

    expect((await rowOf(h, 'tok-a')).modelCooldowns).toHaveProperty('fable');
  });

  it('fable のターンの成功なら fable の冷却が消える', async () => {
    const h = harness();
    await seedFableAndGlobalCooled(h);

    await h.rotator.reconsider({
      reason: 'turn_succeeded',
      current: { verdict: { verdict: 'usable' }, origin },
      model: 'claude-fable-5-2',
    });

    expect(await rowOf(h, 'tok-a')).not.toHaveProperty('modelCooldowns');
  });

  it('account_probe の usable は系列の冷却を残す（モデルを使わない）', async () => {
    const h = harness();
    await seedFableAndGlobalCooled(h);

    await h.rotator.reconsider({
      reason: 'account_probe',
      current: {
        verdict: { verdict: 'usable' },
        origin: { source: 'account_probe', observedBy: { tokenId: 'tok-a', generation: 1 } },
      },
    });

    expect((await rowOf(h, 'tok-a')).modelCooldowns).toHaveProperty('fable');
  });

  it('試しの拒否は文言で系列を見分けて書き、試しの成功は試したモデルの系列だけ消す', async () => {
    const h = harness();
    await seed(h);

    await h.rotator.recordTrialVerdict({
      tokenId: 'tok-b',
      verdict: { verdict: 'unusable', reason: "You've hit your Opus limit", retryAt: NOW + HOUR },
      model: 'fable',
    });
    const cooled = await rowOf(h, 'tok-b');
    expect(cooled.modelCooldowns?.opus?.until).toBe(NOW + HOUR);
    expect(cooled).not.toHaveProperty('cooldownUntil');

    await h.rotator.recordTrialSuccess({ tokenId: 'tok-b', model: 'fable' });
    expect((await rowOf(h, 'tok-b')).modelCooldowns).toHaveProperty('opus');

    await h.rotator.recordTrialSuccess({ tokenId: 'tok-b', model: 'opus' });
    expect(await rowOf(h, 'tok-b')).not.toHaveProperty('modelCooldowns');
  });

  it('試しの拒否の文言から系列が読めなければ鍵まるごとの記録になる', async () => {
    const h = harness();
    await seed(h);

    await h.rotator.recordTrialVerdict({
      tokenId: 'tok-b',
      verdict: {
        verdict: 'unusable',
        reason: 'rate_limit_event が rejected を運んだ',
        retryAt: NOW + HOUR,
      },
      model: 'fable',
    });

    const row = await rowOf(h, 'tok-b');
    expect(row.cooldownUntil).toBe(NOW + HOUR);
    expect(row).not.toHaveProperty('modelCooldowns');
  });
});
