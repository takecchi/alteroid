import { describe, expect, it } from 'vitest';

import {
  describeJournalRetentionBand,
  describeJournalRetentionLines,
  type JournalRetentionReadoutLike,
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

describe('describeJournalRetentionLines', () => {
  it('走行の記録が無い区分は、無いと言う', () => {
    const lines = describeJournalRetentionLines(base);
    expect(lines).toContain('計測（30日）: 走行の記録が無い');
  });
});
