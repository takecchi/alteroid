import { describe, expect, it } from 'vitest';

import { turnReachedModel } from './turn-reached-model.js';

const ZERO = {
  inputTokens: 0,
  outputTokens: 0,
  cacheReadInputTokens: 0,
  cacheCreationInputTokens: 0,
};

describe('turnReachedModel: 失敗の無いターンが実際にモデルへ届いたか（#6951）', () => {
  it('mainLoop の tokens がどれか 0 でなければ届いた', () => {
    for (const key of Object.keys(ZERO) as (keyof typeof ZERO)[]) {
      expect(turnReachedModel({ models: {}, mainLoopUsage: { ...ZERO, [key]: 1 } })).toBe(true);
    }
  });

  it('🔴 mainLoop の tokens が全部 0 なら届いていない（num_turns が正でも tokens を採る）', () => {
    expect(turnReachedModel({ models: {}, numTurns: 0, mainLoopUsage: ZERO })).toBe(false);
    expect(turnReachedModel({ models: {}, numTurns: 1, mainLoopUsage: ZERO })).toBe(false);
  });

  it('mainLoop が読めなければ num_turns で決める', () => {
    expect(turnReachedModel({ models: {}, numTurns: 0 })).toBe(false);
    expect(turnReachedModel({ models: {}, numTurns: 2 })).toBe(true);
  });

  it('どちらも載らない provider（Codex の完了したターン）は届いたとみなす', () => {
    expect(turnReachedModel({ models: {} })).toBe(true);
    expect(turnReachedModel(undefined)).toBe(true);
  });
});
