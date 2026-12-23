import { describe, expect, it } from 'vitest';

import {
  delegationModelRefusedMessage,
  delegationModelSwitchRefusedMessage,
  describeManagerModelStatus,
  managerModelStatusOf,
  withDelegationManagerModel,
} from './model-placement.js';

// 委譲ごとの指定の表示（manager_list の「モデル」の行の元）: 出所のラベル・実際の id との食い違い・切り替え後の未観測。

describe('managerModelStatusOf（委譲ごとの指定）', () => {
  it('出所が delegation なら「委譲ごとの指定」と出す（runner の環境変数ではない）', () => {
    const status = managerModelStatusOf({
      placement: {
        manager: 'claude-sonnet-5-5',
        managerOrigin: 'delegation',
        placedAt: '2026-01-01T00:00:00.000Z',
      },
    });
    expect(status.manager.origin).toBe('delegation');
    expect(describeManagerModelStatus(status)).toContain('委譲ごとの指定');
  });

  it('出所の印が無い既存の記録は、従来どおり「設定」', () => {
    const status = managerModelStatusOf({
      placement: { manager: 'opus', placedAt: '2026-01-01T00:00:00.000Z' },
    });
    expect(status.manager.origin).toBe('setting');
  });

  it('指定が無ければ runner の環境変数', () => {
    const status = managerModelStatusOf({ runnerModels: { manager: 'opus' } });
    expect(status.manager.origin).toBe('runner');
  });

  it('実際に走った id が指定と食い違えば、委譲ごとの指定でも食い違いを出す', () => {
    const status = managerModelStatusOf({
      placement: {
        manager: 'claude-sonnet-5-5',
        managerOrigin: 'delegation',
        reportedManager: 'claude-opus-5-5',
        placedAt: '2026-01-01T00:00:00.000Z',
      },
    });
    expect(status.manager.mismatch).toBe(true);
    expect(describeManagerModelStatus(status)).toContain('食い違');
  });

  it('切り替えた後で init が未観測なら、そう言う（古い id との食い違いは出さない）', () => {
    const switched = withDelegationManagerModel(
      {
        manager: 'claude-opus-5-5',
        reportedManager: 'claude-opus-5-5',
        reportedAt: '2026-01-01T00:00:00.000Z',
        placedAt: '2026-01-01T00:00:00.000Z',
      },
      'claude-sonnet-5-5',
      '2026-01-02T00:00:00.000Z',
      'switched',
    );
    expect(switched.reportedManager).toBeUndefined();
    expect(switched.managerOrigin).toBe('delegation');
    const status = managerModelStatusOf({ placement: switched });
    expect(status.manager.mismatch).toBe(false);
    expect(status.manager.reportedNote).toContain('切り替え後の init はまだ観測していない');
  });

  it('withDelegationManagerModel は作業者の層を持ち越す', () => {
    const next = withDelegationManagerModel(
      { manager: 'opus', worker: 'haiku', placedAt: '2026-01-01T00:00:00.000Z' },
      'claude-sonnet-5-5',
      '2026-01-02T00:00:00.000Z',
      'placed',
    );
    expect(next.worker).toBe('haiku');
    expect(next.manager).toBe('claude-sonnet-5-5');
    expect(next.managerSwitchedAt).toBeUndefined();
  });
});

describe('古い runner への断りの文言', () => {
  it('model-placement 無しと manager-set-model 無しは別の文言で、どちらも何もしていないと言う', () => {
    const placement = delegationModelRefusedMessage('r1', 'claude-sonnet-5-5');
    const setModel = delegationModelSwitchRefusedMessage('r1', 'claude-sonnet-5-5');
    expect(placement).not.toBe(setModel);
    expect(setModel).toContain('manager-set-model');
    expect(setModel).toContain('本文も届けていない');
  });
});
