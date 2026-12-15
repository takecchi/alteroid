import { describe, expect, it } from 'vitest';

import {
  agentTokenSchema,
  markTokenUnusable,
  markTokenUsable,
  normalizeTokenPool,
  toAgentTokenView,
  tokenAvailabilityAt,
  tokenAvailabilityFor,
  tokenCoolingUntil,
  type AgentToken,
} from './token-pool.js';

const AT = '2026-11-09T12:00:00.000Z';
const NOW = Date.parse(AT);
const HOUR = 60 * 60 * 1000;
const FABLE_NOTICE = "You've used your included Fable usage for this week";

const base: AgentToken = { id: 'tok-a', label: 'a', value: 'value-a', order: 0 };

const fableScope = { kind: 'model', family: 'fable', basis: 'notice_text' } as const;

function fableCooled(token: AgentToken = base): AgentToken {
  return markTokenUnusable(
    token,
    {
      at: AT,
      message: FABLE_NOTICE,
      resets: { at: NOW + 3 * HOUR, source: 'quota_reset' },
      rateLimitType: 'seven_day_overage_included',
    },
    fableScope,
  );
}

describe('markTokenUnusable（系列だけ）', () => {
  it('model scope は modelCooldowns.fable だけを書き、全体の欄と weeklyReset には触らない', () => {
    const cooled = fableCooled();

    expect(cooled.modelCooldowns).toEqual({
      fable: {
        until: NOW + 3 * HOUR,
        source: 'quota_reset',
        rejectedAt: AT,
        reason: FABLE_NOTICE,
        rateLimitType: 'seven_day_overage_included',
      },
    });
    expect(cooled).not.toHaveProperty('cooldownUntil');
    expect(cooled).not.toHaveProperty('cooldownSource');
    expect(cooled).not.toHaveProperty('lastRejectedAt');
    expect(cooled).not.toHaveProperty('lastRejectedReason');
    expect(cooled).not.toHaveProperty('weeklyReset');
  });

  it('週の文言でも、model scope なら weeklyReset を書かない', () => {
    const cooled = markTokenUnusable(
      base,
      {
        at: AT,
        message: "You've hit your Opus limit · resets Nov 11, 10pm (Asia/Tokyo)",
        fallbackCooldownMs: 5 * HOUR,
      },
      { kind: 'model', family: 'opus', basis: 'notice_text' },
    );
    expect(cooled).not.toHaveProperty('weeklyReset');
    expect(cooled.modelCooldowns?.opus?.source).toBe('default');
  });

  it('同じ系列の記録が先の期限を持つとき、推測は記録を後ろへ動かさない（nextCooldownUntil を系列に使う）', () => {
    const again = markTokenUnusable(
      fableCooled(),
      { at: AT, message: FABLE_NOTICE, fallbackCooldownMs: 5 * HOUR },
      fableScope,
    );
    expect(again.modelCooldowns?.fable?.until).toBe(NOW + 3 * HOUR);
  });

  it('別の系列の記録は上書きしない', () => {
    const both = markTokenUnusable(
      fableCooled(),
      { at: AT, message: "You've hit your Opus limit", fallbackCooldownMs: HOUR },
      { kind: 'model', family: 'opus', basis: 'notice_text' },
    );
    expect(Object.keys(both.modelCooldowns ?? {}).sort()).toEqual(['fable', 'opus']);
  });

  it('scope が無い・global なら今と同じ（全体の欄を書き、modelCooldowns は作らない）', () => {
    const observation = {
      at: AT,
      message: "You've hit your weekly limit",
      resets: { at: NOW + HOUR, source: 'quota_reset' as const },
    };
    for (const cooled of [
      markTokenUnusable(base, observation),
      markTokenUnusable(base, observation, { kind: 'global' }),
    ]) {
      expect(cooled.cooldownUntil).toBe(NOW + HOUR);
      expect(cooled.lastRejectedReason).toBe("You've hit your weekly limit");
      expect(cooled).not.toHaveProperty('modelCooldowns');
    }
  });
});

describe('markTokenUsable（系列）', () => {
  it('family を渡されたら、その系列だけ消し、他の系列の冷却は消さない', () => {
    const both = markTokenUnusable(
      fableCooled(),
      { at: AT, message: "You've hit your Opus limit", fallbackCooldownMs: HOUR },
      { kind: 'model', family: 'opus', basis: 'notice_text' },
    );

    const afterOpus = markTokenUsable(both, AT, { family: 'opus' });

    expect(Object.keys(afterOpus.modelCooldowns ?? {})).toEqual(['fable']);
  });

  it('opus のターンが成功しても fable の冷却は残る（全体の欄だけが消える）', () => {
    const token: AgentToken = {
      ...fableCooled(),
      cooldownUntil: NOW + HOUR,
      cooldownSource: 'quota_reset',
      lastRejectedAt: AT,
      lastRejectedReason: "You've hit your weekly limit",
    };

    const next = markTokenUsable(token, AT, { family: 'opus' });

    expect(next.modelCooldowns?.fable?.until).toBe(NOW + 3 * HOUR);
    expect(next).not.toHaveProperty('cooldownUntil');
    expect(next).not.toHaveProperty('lastRejectedAt');
  });

  it('最後の系列を消したら modelCooldowns の欄ごと無くなる', () => {
    expect(markTokenUsable(fableCooled(), AT, { family: 'fable' })).not.toHaveProperty(
      'modelCooldowns',
    );
  });

  it('family が無ければ modelCooldowns には触らない', () => {
    const next = markTokenUsable(fableCooled(), AT);
    expect(next.modelCooldowns?.fable?.until).toBe(NOW + 3 * HOUR);
  });
});

describe('tokenAvailabilityAt / tokenAvailabilityFor / tokenCoolingUntil', () => {
  it('tokenAvailabilityAt: 系列の冷却が生きていれば cooling（保守側）', () => {
    expect(tokenAvailabilityAt(fableCooled(), NOW)).toBe('cooling');
  });

  it('tokenAvailabilityAt: 系列の冷却が過ぎれば ready（掃除はしないので記録は残る）', () => {
    const cooled = fableCooled();
    expect(tokenAvailabilityAt(cooled, NOW + 4 * HOUR)).toBe('ready');
    expect(cooled.modelCooldowns?.fable).toBeDefined();
  });

  it('tokenAvailabilityFor: fable だけ冷えた鍵は opus / sonnet では ready、fable では cooling', () => {
    const cooled = fableCooled();
    expect(tokenAvailabilityFor(cooled, ['opus', 'sonnet'], NOW)).toBe('ready');
    expect(tokenAvailabilityFor(cooled, ['fable'], NOW)).toBe('cooling');
    expect(tokenAvailabilityFor(cooled, ['opus', 'fable'], NOW)).toBe('cooling');
  });

  it('tokenAvailabilityFor: 全体の冷却なら、どの系列でも cooling', () => {
    const globallyCooled: AgentToken = { ...base, cooldownUntil: NOW + HOUR };
    for (const family of ['fable', 'opus', 'sonnet', 'haiku'] as const) {
      expect(tokenAvailabilityFor(globallyCooled, [family], NOW)).toBe('cooling');
    }
  });

  it('tokenAvailabilityFor: 外した・失効した鍵は系列に関わらずそのまま言う', () => {
    expect(tokenAvailabilityFor({ ...base, disabledAt: AT }, ['opus'], NOW)).toBe('disabled');
    expect(tokenAvailabilityFor({ ...base, invalidatedAt: AT }, ['opus'], NOW)).toBe('invalidated');
  });

  it('tokenCoolingUntil: 全体の期限と系列の期限のうち、いちばん遅いもの（過ぎたものも含む）', () => {
    const token: AgentToken = { ...fableCooled(), cooldownUntil: NOW - HOUR };
    expect(tokenCoolingUntil(token)).toBe(NOW + 3 * HOUR);
    expect(tokenCoolingUntil({ ...base, cooldownUntil: NOW + HOUR })).toBe(NOW + HOUR);
    expect(tokenCoolingUntil(base)).toBeUndefined();
  });

  it('view（recovery 付き）からも読める', () => {
    const view = toAgentTokenView(fableCooled());
    expect(view.modelCooldowns?.fable?.recovery).toBe('unknown');
    expect(tokenAvailabilityAt(view, NOW)).toBe('cooling');
    expect(tokenCoolingUntil(view)).toBe(NOW + 3 * HOUR);
  });
});

describe('モデルの系列の冷却の保存と引き継ぎ', () => {
  it('agentTokenSchema は modelCooldowns を通し、知らない系列は通さない', () => {
    const cooled = fableCooled();
    expect(agentTokenSchema.parse(cooled).modelCooldowns).toEqual(cooled.modelCooldowns);
    expect(
      agentTokenSchema.safeParse({
        ...cooled,
        modelCooldowns: { gpt: cooled.modelCooldowns?.fable },
      }).success,
    ).toBe(false);
  });

  it('normalizeTokenPool: 値が同じなら引き継ぎ、値が変わったら引き継がない', () => {
    const cooled = fableCooled();
    const options = { now: () => new Date(AT), newId: () => 'new-id' };

    const [same] = normalizeTokenPool(
      [{ id: 'tok-a', label: 'renamed', order: 0 }],
      [cooled],
      options,
    );
    const [replaced] = normalizeTokenPool(
      [{ id: 'tok-a', label: 'a', value: 'value-other', order: 0 }],
      [cooled],
      options,
    );

    expect(same?.modelCooldowns).toEqual(cooled.modelCooldowns);
    expect(replaced).not.toHaveProperty('modelCooldowns');
  });
});
