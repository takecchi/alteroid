import { describe, expect, it } from 'vitest';

import { decideCloneModel } from './clone.js';
import { reportedModelMismatch } from './model-match.js';
import { placementFromSettings } from './model-placement.js';
import { foldModelsByFamily, modelFamilyOf } from './token-model-scope.js';
import { trialModelsOf } from './token-trial.js';

describe('reportedModelMismatch（指定と SDK が報告した id の比べ方）', () => {
  it('帯の名前は系列が同じなら一致', () => {
    expect(reportedModelMismatch('opus', 'claude-opus-5-5')).toBe(false);
    expect(reportedModelMismatch('opus', 'claude-sonnet-5-5')).toBe(true);
  });
  it('系列が分からない報告は食い違いにしない', () => {
    expect(reportedModelMismatch('opus', 'my-gateway-model')).toBe(false);
  });
  it('完全な id は日付の接尾辞と [1m] を許し、版が違えば食い違う', () => {
    expect(reportedModelMismatch('claude-opus-5-5', 'claude-opus-5-5-20260101')).toBe(false);
    expect(reportedModelMismatch('claude-opus-5-5[1m]', 'claude-opus-5-5')).toBe(false);
    expect(reportedModelMismatch('claude-opus-5-5', 'claude-opus-5-6')).toBe(true);
  });
  it('完全な id の前方一致は一致にしない（日付の接尾辞だけを許す）', () => {
    expect(reportedModelMismatch('claude-opus-5-5', 'claude-opus-5')).toBe(true);
    expect(reportedModelMismatch('claude-opus-5', 'claude-opus-5-5')).toBe(true);
    expect(reportedModelMismatch('claude-opus-5-5', 'claude-opus-5-5-preview')).toBe(true);
    expect(reportedModelMismatch('claude-opus-5-5-20260101', 'claude-opus-5-5')).toBe(false);
  });
});

describe('decideCloneModel（設定 > 環境変数 > 既定）', () => {
  const none = { state: 'ok', settings: {} } as const;
  it('設定が無ければ環境変数、無ければ既定', () => {
    expect(decideCloneModel(none, { ALTEROID_CLONE_MODEL: 'sonnet' })).toMatchObject({
      model: 'sonnet',
      source: 'env',
    });
    expect(decideCloneModel(none, {}).source).toBe('default');
  });
  it('設定があれば環境変数より優先', () => {
    const read = {
      state: 'ok',
      settings: { clone: { model: 'claude-opus-5-5', updatedAt: 'x', updatedBy: 'y' } },
    } as const;
    expect(decideCloneModel(read, { ALTEROID_CLONE_MODEL: 'sonnet' })).toEqual({
      model: 'claude-opus-5-5',
      source: 'setting',
    });
  });
  it('読めないときは環境変数の既定で、読めなかった理由を持つ', () => {
    const decided = decideCloneModel({ state: 'unreadable', reason: '壊れている' }, {});
    expect(decided.settingsUnreadable).toBe('壊れている');
  });
});

describe('placementFromSettings', () => {
  it('manager・worker だけを取り出し、clone だけなら none', () => {
    expect(
      placementFromSettings({
        state: 'ok',
        settings: { clone: { model: 'opus', updatedAt: 'x', updatedBy: 'y' } },
      }),
    ).toEqual({ kind: 'none' });
    expect(placementFromSettings({ state: 'unreadable', reason: 'r' })).toEqual({
      kind: 'unreadable',
      reason: 'r',
    });
  });
});

describe('版つき id でも鍵の系列の見分けがずれない', () => {
  it('modelFamilyOf は版つき・[1m] 付きでも同じ系列', () => {
    expect(modelFamilyOf('claude-opus-5-5')).toBe('opus');
    expect(modelFamilyOf('claude-opus-5-6[1m]')).toBe('opus');
    expect(modelFamilyOf('claude-sonnet-5-5')).toBe('sonnet');
  });
  it('foldModelsByFamily は同じ系列を先頭の1つに畳む', () => {
    expect(foldModelsByFamily(['claude-opus-5-5', 'opus', 'claude-sonnet-5-5'])).toEqual([
      'claude-opus-5-5',
      'claude-sonnet-5-5',
    ]);
  });
  it('試しの口は非同期の modelsInUse でも系列ごとに1つ試す', async () => {
    const models = await trialModelsOf({
      model: 'opus',
      modelsInUse: () => Promise.resolve(['claude-opus-5-5', 'claude-opus-5-6', 'sonnet']),
    });
    expect(models.map((m) => m.family)).toEqual(['opus', 'sonnet']);
    expect(models[0]?.model).toBe('claude-opus-5-5');
  });
});
