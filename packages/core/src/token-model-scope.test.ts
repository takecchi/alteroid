import { describe, expect, it } from 'vitest';

import { limitScopeOf, modelFamilyOf } from './token-model-scope.js';

const FABLE_NOTICE = "You've used your included Fable usage for this week";

describe('modelFamilyOf', () => {
  it.each([
    ['fable', 'fable'],
    ['opus', 'opus'],
    ['claude-fable-5-2', 'fable'],
    ['claude-sonnet-5-5[1m]', 'sonnet'],
    ['Claude-HAIKU-4-5', 'haiku'],
  ] as const)('別名・完全な id %s は系列 %s と読む', (model, family) => {
    expect(modelFamilyOf(model)).toBe(family);
  });

  it('系列の語を含まない・無いモデルは undefined', () => {
    expect(modelFamilyOf('gpt-5')).toBeUndefined();
    expect(modelFamilyOf(undefined)).toBeUndefined();
  });
});

describe('limitScopeOf', () => {
  describe('規則1: 全体の枠の種別は鍵まるごと', () => {
    it.each(['five_hour', 'seven_day', 'overage'])('%s は global', (kind) => {
      expect(limitScopeOf({ facts: { kind } })).toEqual({ kind: 'global' });
    });

    it('構造化された global は、文言に系列の名前があっても勝つ', () => {
      expect(
        limitScopeOf({
          facts: { kind: 'seven_day' },
          noticeText: "You've hit your Opus limit",
          model: 'opus',
        }),
      ).toEqual({ kind: 'global' });
    });
  });

  describe('規則2: モデルの枠の種別は系列', () => {
    it('seven_day_opus は opus（rate_limit_type）', () => {
      expect(limitScopeOf({ facts: { kind: 'seven_day_opus' }, model: 'fable' })).toEqual({
        kind: 'model',
        family: 'opus',
        basis: 'rate_limit_type',
      });
    });

    it('seven_day_sonnet は sonnet（rate_limit_type）', () => {
      expect(limitScopeOf({ facts: { kind: 'seven_day_sonnet' } })).toEqual({
        kind: 'model',
        family: 'sonnet',
        basis: 'rate_limit_type',
      });
    });
  });

  describe('規則3: seven_day_overage_included は文言 → セッションのモデル → global の順', () => {
    const facts = { kind: 'seven_day_overage_included' };

    it('文言から系列が読めればそれ（notice_text）', () => {
      expect(limitScopeOf({ facts, noticeText: FABLE_NOTICE, model: 'opus' })).toEqual({
        kind: 'model',
        family: 'fable',
        basis: 'notice_text',
      });
    });

    it('文言から読めなければセッションのモデル（session_model）', () => {
      expect(
        limitScopeOf({
          facts,
          noticeText: "You've hit your weekly limit",
          model: 'claude-fable-5-2',
        }),
      ).toEqual({
        kind: 'model',
        family: 'fable',
        basis: 'session_model',
      });
    });

    it('どちらも無ければ global', () => {
      expect(limitScopeOf({ facts })).toEqual({ kind: 'global' });
    });
  });

  describe('規則4: 種別が無い・知らない語は文言から読む', () => {
    it.each([
      ["You've hit your Opus limit", 'opus'],
      ["You've reached your Sonnet limit", 'sonnet'],
      [FABLE_NOTICE, 'fable'],
      ["You've hit your haiku limit · resets Nov 11", 'haiku'],
    ] as const)('文言「%s」は系列 %s（notice_text）', (noticeText, family) => {
      expect(limitScopeOf({ noticeText })).toEqual({
        kind: 'model',
        family,
        basis: 'notice_text',
      });
      expect(limitScopeOf({ facts: { kind: 'seven_day_future' }, noticeText })).toEqual({
        kind: 'model',
        family,
        basis: 'notice_text',
      });
    });
  });

  describe('規則5: 見分けられないときは鍵まるごと', () => {
    it('知らない rateLimitType と文言なしは global', () => {
      expect(limitScopeOf({ facts: { kind: 'seven_day_future' }, model: 'opus' })).toEqual({
        kind: 'global',
      });
    });

    it('系列の名前を持たない文言は、セッションのモデルがあっても global', () => {
      for (const noticeText of [
        "You've hit your weekly limit",
        "You've hit your 5-hour limit",
        "You've hit your session limit",
      ]) {
        expect(limitScopeOf({ noticeText, model: 'fable' })).toEqual({ kind: 'global' });
      }
    });

    it('何も無い観測は global', () => {
      expect(limitScopeOf({})).toEqual({ kind: 'global' });
    });
  });
});
