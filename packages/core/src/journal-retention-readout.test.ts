import { afterAll, describe, expect, it, vi } from 'vitest';

import {
  buildJournalRetentionReadout,
  nextJournalRetentionRunAt,
} from './journal-retention-readout.js';
import { buildJournalRetentionState } from './journal-retention-state.js';

// 時間帯をテストの側で Asia/Tokyo に固定する: 器の時間帯に任せると CI（UTC）と手元（JST）で期待値が食い違うため
// vi.hoisted にする: import が先に評価されると、後からの代入は効かないため
const tzBeforeThisFile = vi.hoisted(() => {
  const before = process.env.TZ;
  process.env.TZ = 'Asia/Tokyo';
  return before;
});

afterAll(() => {
  if (tzBeforeThisFile === undefined) delete process.env.TZ;
  else process.env.TZ = tzBeforeThisFile;
});

// ローカル時刻で作る（実装がローカル日付で「今日走ったか」を決めるため。TZ に依らず同じ形になる）
const local = (hour: number, minute = 0, dayOffset = 0) =>
  new Date(2026, 5, 10 + dayOffset, hour, minute, 0, 0);
const at = { hour: 5, minute: 0 };

describe('nextJournalRetentionRunAt', () => {
  it('off（または時刻が無い）なら null', () => {
    expect(nextJournalRetentionRunAt({ mode: 'off', at }, null, local(3))).toBeNull();
    expect(nextJournalRetentionRunAt({ mode: 'dry', at: null }, null, local(3))).toBeNull();
  });

  it('今日まだ走っていなくて時刻の前なら、今日の時刻', () => {
    expect(nextJournalRetentionRunAt({ mode: 'dry', at }, null, local(3))).toBe(
      local(5).toISOString(),
    );
  });

  it('今日まだ走っていなくて時刻を過ぎていれば「いま」（次の刻みで走る）', () => {
    const now = local(8);
    expect(nextJournalRetentionRunAt({ mode: 'on', at }, null, now)).toBe(now.toISOString());
  });

  it('今日もう走っていれば、明日の時刻', () => {
    expect(nextJournalRetentionRunAt({ mode: 'on', at }, local(5, 1).toISOString(), local(8))).toBe(
      local(5, 0, 1).toISOString(),
    );
  });
});

describe('buildJournalRetentionReadout', () => {
  it('走行が無ければ区分は lastRun null で、設定だけが出る', () => {
    const out = buildJournalRetentionReadout({
      config: {
        mode: 'dry',
        days: { metrics: 30, system_events: 30, tool_use: 90 },
        at,
        maxRows: 10,
      },
      latestDone: null,
      state: buildJournalRetentionState([]),
      now: local(3),
    });
    expect(out.config.at).toBe('05:00');
    expect(out.classes.map((item) => item.lastRun)).toEqual([null, null, null]);
    expect(out.lastRunAt).toBeNull();
  });
});
