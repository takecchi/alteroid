import { describe, expect, it } from 'vitest';

import { verifyModelSettingStoreContract } from './model-setting-contract.js';
import {
  MODEL_SETTING_LAYERS,
  MODEL_SETTING_MAX_LENGTH,
  isModelSettingLayer,
  parseModelSettingValue,
} from './model-settings.js';
import { modelFamilyOf } from './token-model-scope.js';
import { createMemoryStores } from './testing.js';

describe('parseModelSettingValue', () => {
  it.each([
    'opus',
    'sonnet',
    'claude-opus-5-5',
    'claude-opus-5-5[1m]',
    'opus[1m]',
    'まだ無いモデル',
  ])('既知の一覧に無くても通す: %s', (raw) => {
    expect(parseModelSettingValue(raw)).toEqual({ ok: true, model: raw });
  });

  it('前後の空白を落とす', () => {
    expect(parseModelSettingValue('  claude-opus-5-5\n')).toEqual({
      ok: true,
      model: 'claude-opus-5-5',
    });
  });

  it.each(['', '   ', '\t\n'])('空は断る: %j', (raw) => {
    expect(parseModelSettingValue(raw).ok).toBe(false);
  });

  it.each(['claude opus', 'claude\topus', 'opus\u0000', 'op\u0007us', 'op\u200bus', 'op\u3000us'])(
    '空白・制御文字・不可視の文字を含むものは断る: %j',
    (raw) => {
      expect(parseModelSettingValue(raw).ok).toBe(false);
    },
  );

  it('128 字までは通し、129 字は断る', () => {
    expect(parseModelSettingValue('a'.repeat(MODEL_SETTING_MAX_LENGTH)).ok).toBe(true);
    expect(parseModelSettingValue('a'.repeat(MODEL_SETTING_MAX_LENGTH + 1)).ok).toBe(false);
  });
});

describe('層の名前', () => {
  it('受け付けるのは clone・manager・worker の3つだけ', () => {
    expect([...MODEL_SETTING_LAYERS]).toEqual(['clone', 'manager', 'worker']);
    expect(isModelSettingLayer('worker')).toBe(true);
    expect(isModelSettingLayer('distill')).toBe(false);
    expect(isModelSettingLayer('peer:codex')).toBe(false);
  });
});

// 版を変えても、鍵の上限の系列（`token-model-scope.ts`）の見分けはずれない
describe('版つきの id でも系列が変わらない', () => {
  it.each([
    ['claude-opus-5-5', 'opus'],
    ['claude-opus-5-6[1m]', 'opus'],
    ['claude-sonnet-5-5', 'sonnet'],
    ['claude-fable-1', 'fable'],
    ['claude-haiku-4-5-20251001', 'haiku'],
    ['opus', 'opus'],
  ])('%s は %s', (model, family) => {
    expect(modelFamilyOf(model)).toBe(family);
  });
});

describe('ModelSettingStore（インメモリ）', () => {
  it('契約を満たす', async () => {
    await verifyModelSettingStoreContract(createMemoryStores().modelSettings);
  });
});
