import { describe, expect, it } from 'vitest';

import {
  formatQueueElapsed,
  formatQueueStatusForCli,
  formatQueueStatusLine,
  labelOfQueueKind,
  queueStatusParts,
} from './queue-status.js';

const NOW = Date.parse('2026-06-01T00:10:00.000Z');
const ago = (seconds: number) => new Date(NOW - seconds * 1000).toISOString();

describe('formatQueueElapsed', () => {
  it.each([
    [0, '0秒'],
    [12_000, '12秒'],
    [59_999, '59秒'],
    [60_000, '1分0秒'],
    [192_000, '3分12秒'],
    [3_840_000, '1時間4分'],
    [-5_000, '0秒'],
  ])('%i ms は %s', (ms, expected) => {
    expect(formatQueueElapsed(ms)).toBe(expected);
  });
});

describe('labelOfQueueKind', () => {
  it('human_message は自分の会話かで変わる', () => {
    expect(labelOfQueueKind('human_message', true)).toBe('この会話の前の発言');
    expect(labelOfQueueKind('human_message', false)).toBe('別の会話の発言');
  });

  it('種類ごとのラベル', () => {
    expect(labelOfQueueKind('human_answer', false)).toBe('確認への回答');
    expect(labelOfQueueKind('timer', false)).toBe('定期の仕事');
    expect(labelOfQueueKind('external', false)).toBe('外部からの知らせ');
    expect(labelOfQueueKind('self_initiative', false)).toBe('発意');
    expect(labelOfQueueKind('manager_message', false)).toBe('担当からの報告');
    expect(labelOfQueueKind('distill', false)).toBe('記憶の整理');
  });

  it('知らない種類は「別の仕事」へ倒れ、生の値を出さない（デーモンと画面の版がずれる）', () => {
    expect(labelOfQueueKind('brand_new_kind', false)).toBe('別の仕事');
    expect(labelOfQueueKind('', true)).toBe('別の仕事');
  });
});

describe('queueStatusParts / formatQueueStatusLine', () => {
  const status = {
    pending: [
      { state: 'queued', ahead: 4 },
      { state: 'queued', ahead: 2 },
    ],
    current: { kinds: ['timer'], ownConversation: false, startedAt: ago(83) },
  };

  it('queued の最小の ahead と、処理中の種類・経過を1行にする', () => {
    expect(formatQueueStatusLine(status, NOW)).toBe(
      '前に 2 件 · いま処理中: 定期の仕事（1分23秒）',
    );
  });

  it('ahead が 0 なら「次の番」', () => {
    expect(
      queueStatusParts({ pending: [{ state: 'queued', ahead: 0 }], current: null }, NOW).ahead,
    ).toBe('次の番');
  });

  it('queued が無ければ前の件数は出さない。複数の種類は「・」で繋ぐ', () => {
    const line = formatQueueStatusLine(
      {
        pending: [{ state: 'running' }],
        current: {
          kinds: ['human_message', 'timer', 'mystery'],
          ownConversation: true,
          startedAt: ago(5),
        },
      },
      NOW,
    );
    expect(line).toBe('いま処理中: この会話の前の発言・定期の仕事・別の仕事（5秒）');
  });

  it('何も出すものが無ければ null', () => {
    expect(formatQueueStatusLine({ pending: [], current: null }, NOW)).toBeNull();
  });

  it('startedAt が読めなければ経過を出さない', () => {
    expect(
      formatQueueStatusLine(
        { pending: [], current: { kinds: ['timer'], ownConversation: false, startedAt: 'x' } },
        NOW,
      ),
    ).toBe('いま処理中: 定期の仕事');
  });
});

describe('formatQueueStatusForCli', () => {
  it('「順番を待っている（前に 2 件 · いま処理中: 定期の仕事、3分12秒）」', () => {
    expect(
      formatQueueStatusForCli(
        {
          pending: [{ state: 'queued', ahead: 2 }],
          current: { kinds: ['timer'], ownConversation: false, startedAt: ago(192) },
        },
        NOW,
      ),
    ).toBe('順番を待っている（前に 2 件 · いま処理中: 定期の仕事、3分12秒）');
  });

  it('出すものが無ければ従来の文言', () => {
    expect(formatQueueStatusForCli({ pending: [], current: null }, NOW)).toBe('順番を待っている');
  });
});
