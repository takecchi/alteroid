import { describe, expect, it } from 'vitest';

import {
  describeJournalRetentionBand,
  describeJournalRetentionLines,
  summarizeJournalRetention,
  type JournalRetentionEntryLike,
  type JournalRetentionReadoutLike,
  type RetentionRecordKindLike,
} from './journal-retention-format.js';

const base: JournalRetentionReadoutLike = {
  config: {
    mode: 'dry',
    days: { metrics: 30, system_events: 30, tool_use: 0 },
    at: '05:00',
    maxRows: 10,
  },
  classes: [
    { class: 'metrics', lastRun: null, deletedThroughAt: null },
    { class: 'tool_use', lastRun: null, deletedThroughAt: '2026-09-01T00:00:00.000Z' },
  ],
  lastRunAt: null,
  nextRunAt: null,
  truncated: true,
};

describe('describeJournalRetentionBand', () => {
  it('mode・区分ごとの日数（0 は消さない）・最後の走行・ここまで消した区分・読み切れていないことを1行で言う', () => {
    const band = describeJournalRetentionBand(base);
    expect(band).toContain('保持: dry（数えるだけ。何も消していない）');
    expect(band).toContain('計測 30日・道具の使用 消さない');
    expect(band).toContain('最後の走行 まだ無い');
    expect(band).toContain('道具の使用は 2026-09-01T00:00:00.000Z 以前を消した');
    expect(band).toContain('古い走行は読み切れていない');
    expect(band).not.toContain('\n');
  });
});

describe('summarizeJournalRetention — 退避・生ログの保持（records）', () => {
  const kind = (over: Partial<RetentionRecordKindLike> = {}): RetentionRecordKindLike => ({
    days: 7,
    target: { count: 3, bytes: 3 * 1024 * 1024 },
    deferred: 0,
    deleted: { count: 2, bytes: 2 * 1024 * 1024 },
    excluded: { running: 4, guard_denied: 1 },
    ...over,
  });
  const entry = (over: Partial<JournalRetentionEntryLike> = {}): JournalRetentionEntryLike => ({
    mode: 'on',
    phase: 'done',
    classes: [],
    records: { archive: kind(), sessionEntries: kind({ days: 14, skipped: 'disabled' }) },
    ...over,
  });

  it('done は消した件数・大きさと、除外の理由別の件数を言う', () => {
    const line = summarizeJournalRetention(entry());
    expect(line).toContain('退避（7日） 2件（2.0MB）を消した');
    expect(line).toContain(
      '除外 走行中 4 / guard が拒否（古い走行では、像のある委譲の行をすべてここへ数えていた） 1',
    );
    expect(line).toContain('委譲の生ログ 消さない設定（0日）');
  });

  it('plan と dry は対象を言い、消したとは言わない。上限で回した分も言う', () => {
    const plan = summarizeJournalRetention(
      entry({ phase: 'plan', records: { archive: kind({ deferred: 5 }), sessionEntries: kind() } }),
    );
    expect(plan).toContain('退避（7日） 対象 3件（3.0MB）・上限で翌日以降に回す 5件');
    expect(plan).not.toContain('を消した');
    const dry = summarizeJournalRetention(entry({ mode: 'dry' }));
    expect(dry).toContain('対象 3件');
    expect(dry).not.toContain('を消した');
  });

  it('records が無い古い行は今までどおりの文', () => {
    const line = summarizeJournalRetention({ mode: 'on', phase: 'done', classes: [] });
    expect(line).toBe('保持（消した）: 区分なし');
  });
});

describe('describeJournalRetentionLines', () => {
  it('走行の記録が無い区分は、無いと言う', () => {
    const lines = describeJournalRetentionLines(base);
    expect(lines).toContain('計測（30日）: 走行の記録が無い');
  });
});
