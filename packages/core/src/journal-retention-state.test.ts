import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  DAEMON_JOURNAL_ONLY_EVENT_SOURCES,
  DAEMON_RESERVED_EVENT_SOURCES,
  isDaemonSelfNotice,
  isReservedEventSource,
} from './daemon-self-notice.js';
import {
  buildJournalRetentionState,
  describeJournalRetentionNote,
  journalRetentionTouched,
  oldestReturnedAtOf,
  JOURNAL_RETENTION_STATE_SCAN_ROWS,
  readJournalRetentionState,
} from './journal-retention-state.js';
import { JOURNAL_RETENTION_SYSTEM_EVENT_SOURCES } from './journal-retention.js';
import type { JournalEntry, JournalEntryInput } from './schema.js';
import { createMemoryStores } from './testing.js';

type RetentionInput = Extract<JournalEntryInput, { type: 'journal_retention' }>;
type ClassResult = RetentionInput['classes'][number];

function classResult(over: Partial<ClassResult> & Pick<ClassResult, 'class'>): ClassResult {
  return {
    days: 30,
    before: '2026-01-01T00:00:00.000Z',
    target: { count: 0, capped: false },
    remaining: { count: 0, capped: false },
    oldestAt: null,
    deleted: 0,
    newestDeletedAt: null,
    complete: true,
    ...over,
  };
}

function row(
  at: string,
  over: Partial<Omit<RetentionInput, 'type' | 'classes'>> & { classes: ClassResult[] },
): Extract<JournalEntry, { type: 'journal_retention' }> {
  return { type: 'journal_retention', id: `r-${at}`, at, mode: 'on', phase: 'done', ...over };
}

describe('buildJournalRetentionState', () => {
  it('on の done の行の newestDeletedAt の最大を deletedThroughAt にし、何も消さなかった後の走行で忘れない', () => {
    const state = buildJournalRetentionState([
      row('2026-03-03T05:00:00.000Z', { classes: [classResult({ class: 'metrics' })] }),
      row('2026-03-02T05:00:00.000Z', {
        classes: [
          classResult({
            class: 'metrics',
            deleted: 7,
            newestDeletedAt: '2026-02-01T00:00:00.000Z',
          }),
        ],
      }),
      row('2026-03-01T05:00:00.000Z', {
        classes: [
          classResult({
            class: 'metrics',
            deleted: 3,
            newestDeletedAt: '2026-01-15T00:00:00.000Z',
          }),
        ],
      }),
    ]);
    expect(state.classes).toEqual([
      {
        class: 'metrics',
        days: 30,
        mode: 'on',
        lastRunAt: '2026-03-03T05:00:00.000Z',
        deletedThroughAt: '2026-02-01T00:00:00.000Z',
        totalDeleted: 10,
        complete: true,
      },
    ]);
    expect(state.truncated).toBe(false);
  });

  it('dry の行と plan の行は deletedThroughAt に数えない（消していない・消す前）', () => {
    const state = buildJournalRetentionState([
      row('2026-03-02T05:00:00.000Z', {
        mode: 'dry',
        classes: [classResult({ class: 'tool_use', days: 90, complete: false })],
      }),
      row('2026-03-01T06:00:00.000Z', {
        phase: 'plan',
        classes: [
          classResult({
            class: 'tool_use',
            deleted: 0,
            newestDeletedAt: '2026-01-01T00:00:00.000Z',
          }),
        ],
      }),
    ]);
    expect(state.classes).toEqual([
      {
        class: 'tool_use',
        days: 90,
        mode: 'dry',
        lastRunAt: '2026-03-02T05:00:00.000Z',
        deletedThroughAt: null,
        totalDeleted: 0,
        complete: false,
      },
    ]);
  });

  it('days・mode・complete は最新の done の行のもの（設定を変えた後の姿）', () => {
    const state = buildJournalRetentionState([
      row('2026-03-03T05:00:00.000Z', {
        mode: 'dry',
        classes: [classResult({ class: 'system_events', days: 14 })],
      }),
      row('2026-03-02T05:00:00.000Z', {
        classes: [
          classResult({
            class: 'system_events',
            days: 30,
            deleted: 1,
            newestDeletedAt: '2026-02-01T00:00:00.000Z',
          }),
        ],
      }),
    ]);
    expect(state.classes[0]).toMatchObject({
      days: 14,
      mode: 'dry',
      deletedThroughAt: '2026-02-01T00:00:00.000Z',
    });
  });
});

describe('readJournalRetentionState（日誌から読む）', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('行が無ければ区分は空', async () => {
    const stores = createMemoryStores();
    expect(await readJournalRetentionState(stores.journal)).toEqual({
      classes: [],
      truncated: false,
    });
  });

  it('日誌に書いた done の行から引く', async () => {
    const stores = createMemoryStores();
    vi.setSystemTime(new Date('2026-03-01T05:00:00.000Z'));
    await stores.journal.append({
      type: 'journal_retention',
      mode: 'on',
      phase: 'done',
      classes: [
        classResult({
          class: 'tool_use',
          days: 90,
          deleted: 5,
          newestDeletedAt: '2025-12-01T00:00:00.000Z',
        }),
      ],
    });
    const state = await readJournalRetentionState(stores.journal);
    expect(state.classes).toHaveLength(1);
    expect(state.classes[0]).toMatchObject({
      class: 'tool_use',
      deletedThroughAt: '2025-12-01T00:00:00.000Z',
      totalDeleted: 5,
    });
  });

  it('走査の上限を越えたら truncated を立てる（古い走行を見落としているかもしれない）', async () => {
    const stores = createMemoryStores();
    for (let i = 0; i < JOURNAL_RETENTION_STATE_SCAN_ROWS + 5; i++) {
      vi.setSystemTime(new Date(Date.UTC(2026, 0, 1) + i * 60_000));
      await stores.journal.append({
        type: 'journal_retention',
        mode: 'dry',
        phase: 'done',
        classes: [classResult({ class: 'metrics' })],
      });
    }
    const state = await readJournalRetentionState(stores.journal);
    expect(state.truncated).toBe(true);
  });
});

describe('journalRetentionTouched と名乗りの文', () => {
  const state = buildJournalRetentionState([
    row('2026-03-02T05:00:00.000Z', {
      classes: [
        classResult({ class: 'metrics', deleted: 2, newestDeletedAt: '2026-02-01T00:00:00.000Z' }),
        classResult({ class: 'tool_use', days: 90 }),
      ],
    }),
  ]);

  // 読んだ範囲の事実（next が在る・返した行が消した範囲より新しい）。何も重ならない普通の呼び
  const newestPage = {
    order: 'desc' as const,
    hasMore: true,
    oldestReturnedAt: '2026-03-01T00:00:00.000Z',
  };

  it('since が消した範囲の中なら、その区分だけ出る（消していない区分は出ない）', () => {
    const touched = journalRetentionTouched(state, {
      ...newestPage,
      since: '2026-01-20T00:00:00.000Z',
    });
    expect(touched.map((item) => item.class)).toEqual(['metrics']);
  });

  it('since が消した範囲より後ろなら出ない（読み切っても）。ちょうど境界は出る（その行も消えている）', () => {
    const after = { ...newestPage, since: '2026-02-01T00:00:01.000Z' };
    expect(journalRetentionTouched(state, after)).toEqual([]);
    expect(journalRetentionTouched(state, { ...after, hasMore: false })).toEqual([]);
    expect(
      journalRetentionTouched(state, { ...newestPage, since: '2026-02-01T00:00:00.000Z' }),
    ).toHaveLength(1);
  });

  it('新しい側の1ページだけを読んだ呼び（since なし・next あり・返した行が新しい）には付かない', () => {
    expect(journalRetentionTouched(state, newestPage)).toEqual([]);
  });

  it('0件で読み切った呼び（desc・next なし）には付く', () => {
    expect(
      journalRetentionTouched(state, { order: 'desc', hasMore: false, oldestReturnedAt: null }),
    ).toHaveLength(1);
  });

  it('(c) 返した行のいちばん古い時刻が消した範囲の中なら、next が在っても付く', () => {
    expect(
      journalRetentionTouched(state, {
        ...newestPage,
        oldestReturnedAt: '2026-02-01T00:00:00.000Z',
      }),
    ).toHaveLength(1);
    expect(
      journalRetentionTouched(state, {
        ...newestPage,
        oldestReturnedAt: '2026-02-01T00:00:01.000Z',
      }),
    ).toEqual([]);
  });

  it('asc の先頭ページは (c) で付く。asc の続きのページは読み切っても付かない', () => {
    const first = {
      order: 'asc' as const,
      hasMore: true,
      oldestReturnedAt: '2026-01-05T00:00:00.000Z',
    };
    expect(journalRetentionTouched(state, first)).toHaveLength(1);
    expect(
      journalRetentionTouched(state, {
        ...first,
        hasMore: false,
        oldestReturnedAt: '2026-03-01T00:00:00.000Z',
      }),
    ).toEqual([]);
  });

  it('頼んだ種別が区分の種別と重ならなければ出ない', () => {
    const read = { order: 'desc' as const, hasMore: false, oldestReturnedAt: null };
    expect(journalRetentionTouched(state, { ...read, types: ['exchange'] })).toEqual([]);
    expect(journalRetentionTouched(state, { ...read, types: ['turn_usage'] })).toHaveLength(1);
    expect(journalRetentionTouched(state, { ...read, types: [] })).toHaveLength(1);
  });

  it('oldestReturnedAtOf は並び順によらず最小を返し、0件なら null', () => {
    expect(oldestReturnedAtOf([])).toBeNull();
    expect(
      oldestReturnedAtOf([
        { at: '2026-03-02T00:00:00.000Z' },
        { at: '2026-01-02T00:00:00.000Z' },
        { at: '2026-02-02T00:00:00.000Z' },
      ]),
    ).toBe('2026-01-02T00:00:00.000Z');
  });

  it('文は「消した」と言い、地平の文（判定できない）の言い回しを使わない', () => {
    const [touched] = journalRetentionTouched(state, {
      order: 'desc',
      hasMore: false,
      oldestReturnedAt: null,
    });
    const note = describeJournalRetentionNote(touched!);
    expect(note).toContain('保持期間（30 日）の掃除で');
    expect(note).toContain('2026-02-01T00:00:00.000Z 以前を消した');
    expect(note).toContain('記録が無かったのではなく消したため');
    expect(note).not.toContain('判定できない');
  });
});

describe('予約 source（POST /events の入口）', () => {
  it('自己診断の許可リストの source は、全部が入口で予約されている（外から名乗って消させない）', () => {
    for (const source of JOURNAL_RETENTION_SYSTEM_EVENT_SOURCES) {
      expect(isReservedEventSource(source), source).toBe(true);
    }
  });

  it('日誌だけの予約は、許可リストのうち受信箱の予約に無いものと一致する', () => {
    const inboxReserved = new Set<string>(DAEMON_RESERVED_EVENT_SOURCES);
    const missing = JOURNAL_RETENTION_SYSTEM_EVENT_SOURCES.filter(
      (source) => !inboxReserved.has(source),
    );
    expect([...DAEMON_JOURNAL_ONLY_EVENT_SOURCES].sort()).toEqual([...missing].sort());
  });

  it('日誌だけの予約を足しても、受信箱の知らせの畳み（isDaemonSelfNotice）は変わらない', () => {
    for (const source of DAEMON_JOURNAL_ONLY_EVENT_SOURCES) {
      expect(
        isDaemonSelfNotice({
          type: 'external',
          id: 'evt',
          at: '2026-10-07T00:00:00.000Z',
          source,
          payload: { text: 'x' },
        }),
        source,
      ).toBe(false);
    }
  });
});
