import { describe, expect, it } from 'vitest';

import {
  describeVacuumFullResult,
  type JournalEntryInput,
  type VacuumFullResult,
} from '@alteroid/core';

import { createVacuumFullReporter } from './boot-vacuum-full.js';

const RESULT: VacuumFullResult = {
  at: '2026-12-17T20:10:00.000Z',
  mark: {
    tables: ['journal', 'archive'],
    availableBytes: 8e9,
    requestedBy: '実行環境の持ち主による操作',
    requestedAt: '2026-12-17T01:00:00.000Z',
  },
  outcomes: [
    { table: 'archive', beforeBytes: 1e9, afterBytes: 2e8, ms: 5_000, state: 'vacuumed' },
    {
      table: 'journal',
      beforeBytes: 6.4e9,
      afterBytes: null,
      ms: 0,
      state: 'skipped',
      reason: 'insufficient_space',
    },
  ],
};

function fakeJournal(fail = false) {
  const appended: JournalEntryInput[] = [];
  return {
    appended,
    journal: {
      append: async (entry: JournalEntryInput) => {
        if (fail) throw new Error('日誌に書けない');
        appended.push(entry);
        return { ...entry, id: 'x', at: '2026-12-17T00:00:00.000Z' } as never;
      },
    },
  };
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

describe('起動の途中で打った VACUUM FULL の結果を、日誌と標準出力に残す', () => {
  it('⭐ 結果は表ごとの前後の大きさ・かかった時間・飛ばした理由を1行にする', () => {
    expect(describeVacuumFullResult(RESULT)).toBe(
      '起動の途中の VACUUM FULL（実行環境の持ち主による操作が 2026-12-17T01:00:00.000Z に印を立てた。入れられた空き 8.00 GB）: ' +
        'archive=1.00 GB → 0.20 GB（5.0 秒）; ' +
        'journal=飛ばした（空き不足。大きさ 6.40 GB）',
    );
  });

  it('⭐ 日誌を渡す前に届いた結果は預かり、渡したときに decision として1行書く', async () => {
    const lines: string[] = [];
    const reporter = createVacuumFullReporter(
      (text) => lines.push(text),
      () => undefined,
    );
    const { journal, appended } = fakeJournal();

    reporter.note(RESULT);
    expect(lines).toHaveLength(1);
    expect(appended).toEqual([]);

    reporter.attach(journal);
    await settle();

    expect(appended).toEqual([
      {
        type: 'decision',
        decision: '人間が立てた印に従って、起動の途中で VACUUM FULL を打った',
        grounds: describeVacuumFullResult(RESULT),
      },
    ]);
  });

  it('日誌に書けなくても投げず、標準エラーに1行出す', async () => {
    const errors: string[] = [];
    const reporter = createVacuumFullReporter(
      () => undefined,
      (text) => errors.push(text),
    );
    reporter.attach(fakeJournal(true).journal);

    reporter.note(RESULT);
    await settle();

    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain('日誌に書けない');
  });
});
