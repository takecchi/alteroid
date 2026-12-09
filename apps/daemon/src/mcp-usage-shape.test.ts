import { summarizeUsage, type UsageResetRow } from '@alteroid/core';
import { describe, expect, it } from 'vitest';

import {
  USAGE_SECTIONS,
  shapeUsageAggregate,
  usageAttempts,
  type ResetsFolded,
} from './mcp-usage-shape.js';

describe('usage_read の sections は実在する欄の名前だけ', () => {
  it('totals 以外の名前は、集計の内訳か集計の欄として実在する', () => {
    const breakdown = summarizeUsage([], []);
    const { data } = shapeUsageAggregate(
      {
        breakdown,
        unrecordedManagers: [],
        unreadableRows: [],
        unmeteredRows: [],
        resets: [],
      },
      { top: 1 },
    );
    const real = new Set([...Object.keys(data.breakdown as object), ...Object.keys(data)]);
    for (const name of USAGE_SECTIONS) {
      if (name === 'totals') expect(real.has('total')).toBe(true);
      else expect(real.has(name)).toBe(true);
    }
  });
});

describe('usage_read の resets は、数え直しのあった行だけを返し、返さない分は件数で出す', () => {
  // 時刻は UTC の昼にする: 台帳の日はデーモンのローカル時刻で切るので、日付の境目の近くだと器の TZ で結果が変わるため
  const resets: UsageResetRow[] = [
    { layer: 'clone', managerId: 'clone', resets: 0 },
    { layer: 'manager', managerId: 'mgr-zero-1', resets: 0 },
    { layer: 'manager', managerId: 'mgr-zero-2', resets: 0 },
    { layer: 'manager', managerId: 'mgr-sep', resets: 4, lastResetAt: '2026-09-15T03:00:00.000Z' },
    { layer: 'manager', managerId: 'mgr-in-1', resets: 1, lastResetAt: '2026-12-09T03:00:00.000Z' },
    { layer: 'manager', managerId: 'mgr-in-2', resets: 2, lastResetAt: '2026-12-09T04:00:00.000Z' },
    {
      layer: 'manager',
      managerId: 'mgr-later',
      resets: 1,
      lastResetAt: '2026-12-10T03:00:00.000Z',
    },
    { layer: 'manager', managerId: 'mgr-no-time', resets: 3 },
  ];
  const source = { breakdown: summarizeUsage([], []), unrecordedManagers: [], resets };
  const ids = (data: Record<string, unknown>) =>
    (data.resets as UsageResetRow[]).map((row) => row.managerId);

  it('期間を渡すと、resets が 1 以上で最後の数え直しの日が期間に入る行だけ。0 回・期間外・判定できない行は件数だけ', () => {
    const { data } = shapeUsageAggregate(source, { from: '2026-12-09', to: '2026-12-09' });
    expect(ids(data)).toEqual(['mgr-in-1', 'mgr-in-2']);
    expect(data.resetsFolded).toEqual({
      noReset: 3,
      lastResetOutsidePeriod: 2,
      lastResetAtUnknown: 1,
    });
  });

  it('返した行と件数の内訳を足すと、店が返した基準の数と一致する', () => {
    const { data, lists } = shapeUsageAggregate(source, {
      from: '2026-12-09',
      to: '2026-12-09',
      sections: ['totals', 'resets'],
    });
    const folded = data.resetsFolded as ResetsFolded;
    const returned = (data.resets as UsageResetRow[]).length;
    expect(
      returned + folded.noReset + folded.lastResetOutsidePeriod + folded.lastResetAtUnknown,
    ).toBe(resets.length);
    expect(lists?.resets).toEqual({
      total: resets.length,
      returned,
      omitted: resets.length - returned,
    });
  });

  it('from だけ・to だけでも、片側の期間で絞る', () => {
    expect(ids(shapeUsageAggregate(source, { from: '2026-12-09' }).data)).toEqual([
      'mgr-in-1',
      'mgr-in-2',
      'mgr-later',
    ]);
    expect(ids(shapeUsageAggregate(source, { to: '2026-12-08' }).data)).toEqual(['mgr-sep']);
  });

  it('期間を渡さない呼びでも 0 回の行は返さず件数に畳む（期間で落とす行は無い）', () => {
    const { data, lists } = shapeUsageAggregate(source, {});
    expect(ids(data)).toEqual(['mgr-sep', 'mgr-in-1', 'mgr-in-2', 'mgr-later', 'mgr-no-time']);
    expect(data.resetsFolded).toEqual({
      noReset: 3,
      lastResetOutsidePeriod: 0,
      lastResetAtUnknown: 0,
    });
    // top・sections を渡さない呼びの lists の有無は従来どおり
    expect(lists).toBeUndefined();
  });

  it('sections に resets が無ければ、行も件数の内訳も返さない（lists に総数だけ残る）', () => {
    const { data, lists } = shapeUsageAggregate(source, {
      from: '2026-12-09',
      to: '2026-12-09',
      sections: ['totals'],
    });
    expect(data.resets).toBeUndefined();
    expect(data.resetsFolded).toBeUndefined();
    expect(lists?.resets).toEqual({ total: resets.length, returned: 0, omitted: resets.length });
  });
});

describe('縮める段の並び', () => {
  it('要求 → top を減らす → 合計だけ。要求が小さければそれ以上の top は試さない', () => {
    expect(usageAttempts({}).map((a) => a.step)).toEqual([
      'requested',
      'top=50',
      'top=20',
      'top=10',
      'top=5',
      'totals-only',
    ]);
    expect(usageAttempts({ top: 20 }).map((a) => a.step)).toEqual([
      'requested',
      'top=10',
      'top=5',
      'totals-only',
    ]);
  });
});
