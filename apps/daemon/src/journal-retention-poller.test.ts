import {
  createMemoryStores,
  JOURNAL_RETENTION_TOOL_USE_COUNTS_MAX,
  type JournalEntry,
  type JournalEntryInput,
  type JournalStore,
} from '@alteroid/core';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { readJournalRetentionConfig } from './journal-retention-config.js';
import {
  runJournalRetentionOnce,
  startJournalRetentionPolling,
  type JournalRetentionPoller,
} from './journal-retention-poller.js';

// 時間帯をテストの側で Asia/Tokyo に固定する: 器の時間帯に任せると CI（UTC）と手元で食い違いうるため
const tzBeforeThisFile = vi.hoisted(() => {
  const before = process.env.TZ;
  process.env.TZ = 'Asia/Tokyo';
  return before;
});

afterAll(() => {
  if (tzBeforeThisFile === undefined) delete process.env.TZ;
  else process.env.TZ = tzBeforeThisFile;
});

type RetentionRow = Extract<JournalEntry, { type: 'journal_retention' }>;

const DAYS = { metrics: 30, system_events: 30, tool_use: 90 } as const;
const AT = { hour: 5, minute: 0 };
// ローカル時刻で組む（ポーラーの「その日」「05:00」はローカル。TZ に依存させない）
const local = (month: number, day: number, hour: number, minute = 0): Date =>
  new Date(2026, month - 1, day, hour, minute, 0, 0);

const quietStderr = () => vi.spyOn(process.stderr, 'write').mockImplementation(() => true);

async function putAt(journal: JournalStore, at: string, input: JournalEntryInput): Promise<void> {
  vi.setSystemTime(new Date(at));
  await journal.append(input);
}

const toolUse = (n: number): JournalEntryInput => ({
  type: 'tool_use',
  actor: 'clone',
  tool: n % 2 === 0 ? 'Bash' : 'Read',
  input: { n },
});
const timing: JournalEntryInput = {
  type: 'turn_timing',
  triggers: [],
  batchSize: 1,
  kinds: ['normal'],
  succeeded: true,
  totalMs: 1,
  phases: {},
};

async function retentionRows(journal: JournalStore): Promise<RetentionRow[]> {
  const rows = await journal.list({ types: ['journal_retention'], order: 'asc' });
  return rows.filter((row): row is RetentionRow => row.type === 'journal_retention');
}

async function countOf(journal: JournalStore, type: JournalEntry['type']): Promise<number> {
  return (await journal.list({ types: [type] })).length;
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  quietStderr();
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const pollers: JournalRetentionPoller[] = [];
function startPoller(
  journal: JournalStore,
  over: Partial<Parameters<typeof startJournalRetentionPolling>[0]['config']> = {},
): JournalRetentionPoller {
  const poller = startJournalRetentionPolling({
    journal,
    config: { mode: 'on', days: DAYS, at: AT, maxRows: 1000, ...over },
    batchPauseMs: 0,
    sleep: async () => undefined,
  });
  pollers.push(poller);
  return poller;
}
afterEach(() => {
  for (const poller of pollers.splice(0)) poller.stop();
});

describe('ポーラーの日付の判定', () => {
  it('05:00 前は走らず、過ぎると走り、同じ日は二度目を走らない', async () => {
    const { journal } = createMemoryStores();
    vi.setSystemTime(local(3, 10, 4, 59));
    expect((await startPoller(journal).refresh())?.kind).toBe('not_due');
    expect(await retentionRows(journal)).toEqual([]);

    vi.setSystemTime(local(3, 10, 5, 1));
    const second = startPoller(journal);
    expect((await second.refresh())?.kind).toBe('ran');
    expect((await retentionRows(journal)).map((row) => row.phase)).toEqual(['plan', 'done']);

    vi.setSystemTime(local(3, 10, 23, 0));
    expect((await startPoller(journal).refresh())?.kind).toBe('already_done');
    expect(await retentionRows(journal)).toHaveLength(2);
  });

  it('再起動（新しいポーラー）をまたいでも、その日の done が日誌に在れば走らない。翌日は走る', async () => {
    const stores = createMemoryStores();
    vi.setSystemTime(local(3, 10, 6, 0));
    expect((await startPoller(stores.journal).refresh())?.kind).toBe('ran');
    vi.setSystemTime(local(3, 10, 7, 0));
    // 別のポーラー（再起動した別のプロセスと同じ: 状態はメモリに持たない）
    expect((await startPoller(stores.journal).refresh())?.kind).toBe('already_done');
    vi.setSystemTime(local(3, 11, 5, 5));
    expect((await startPoller(stores.journal).refresh())?.kind).toBe('ran');
  });

  it('plan だけで done が無い日（走行の途中で落ちた）は、その日のうちに走り直す', async () => {
    const { journal } = createMemoryStores();
    vi.setSystemTime(local(3, 10, 5, 2));
    await journal.append({
      type: 'journal_retention',
      mode: 'on',
      phase: 'plan',
      classes: [],
    });
    vi.setSystemTime(local(3, 10, 6, 0));
    expect((await startPoller(journal).refresh())?.kind).toBe('ran');
  });

  it('off は何も書かない', async () => {
    const { journal } = createMemoryStores();
    vi.setSystemTime(local(3, 10, 6, 0));
    expect(await startPoller(journal, { mode: 'off' }).refresh()).toBeNull();
    expect(await retentionRows(journal)).toEqual([]);
  });
});

describe('dry', () => {
  it('数えて done を1行書くだけで、1行も消さない', async () => {
    const { journal } = createMemoryStores();
    for (let i = 0; i < 4; i++) await putAt(journal, `2025-09-0${i + 1}T00:00:00.000Z`, toolUse(i));
    await putAt(journal, '2026-01-01T00:00:00.000Z', timing);
    vi.setSystemTime(local(3, 10, 6, 0));
    const poller = startPoller(journal, { mode: 'dry' });
    expect((await poller.refresh())?.kind).toBe('ran');

    expect(await countOf(journal, 'tool_use')).toBe(4);
    expect(await countOf(journal, 'turn_timing')).toBe(1);
    const rows = await retentionRows(journal);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ mode: 'dry', phase: 'done' });
    const tool = rows[0]!.classes.find((item) => item.class === 'tool_use')!;
    expect(tool).toMatchObject({ deleted: 0, newestDeletedAt: null, complete: false });
    expect(tool.target).toEqual({ count: 4, capped: false });
    expect(rows[0]!.toolUseCounts).toBeUndefined();
  });
});

describe('on', () => {
  it('plan → 消す → done の順に書き、区分の外の行は消さない', async () => {
    const { journal } = createMemoryStores();
    for (let i = 0; i < 3; i++) await putAt(journal, `2025-09-0${i + 1}T00:00:00.000Z`, toolUse(i));
    await putAt(journal, '2025-09-05T00:00:00.000Z', {
      type: 'exchange',
      with: 'human',
      role: 'inbound',
      text: '守る行',
      conversationId: 'c1',
    });
    await putAt(journal, '2026-01-01T00:00:00.000Z', timing);
    await putAt(journal, '2026-03-09T00:00:00.000Z', toolUse(99));
    vi.setSystemTime(local(3, 10, 6, 0));

    const outcome = await startPoller(journal).refresh();
    expect(outcome?.kind).toBe('ran');

    const rows = await retentionRows(journal);
    expect(rows.map((row) => `${row.mode}/${row.phase}`)).toEqual(['on/plan', 'on/done']);
    const [plan, done] = rows;
    expect(plan!.classes.find((item) => item.class === 'tool_use')).toMatchObject({
      throughAt: '2025-09-03T00:00:00.000Z',
      deleted: 0,
    });
    expect(plan!.toolUseCounts).toEqual(
      expect.arrayContaining([
        { day: '2025-09-01', actor: 'clone', tool: 'Bash', count: 1 },
        { day: '2025-09-02', actor: 'clone', tool: 'Read', count: 1 },
        { day: '2025-09-03', actor: 'clone', tool: 'Bash', count: 1 },
      ]),
    );
    expect(done!.classes.find((item) => item.class === 'tool_use')).toMatchObject({
      deleted: 3,
      newestDeletedAt: '2025-09-03T00:00:00.000Z',
      complete: true,
    });
    expect(done!.classes.find((item) => item.class === 'metrics')).toMatchObject({
      deleted: 1,
      complete: true,
    });
    // 残るのは、守る行と、期限の内の tool_use
    expect(await countOf(journal, 'tool_use')).toBe(1);
    expect(await countOf(journal, 'exchange')).toBe(1);
    expect(await countOf(journal, 'turn_timing')).toBe(0);
  });

  it('0件の日も done を書く（黙って止まっているのと区別する）', async () => {
    const { journal } = createMemoryStores();
    vi.setSystemTime(local(3, 10, 6, 0));
    await startPoller(journal).refresh();
    const rows = await retentionRows(journal);
    expect(rows.map((row) => row.phase)).toEqual(['plan', 'done']);
    expect(rows[1]!.classes.every((item) => item.deleted === 0 && item.complete)).toBe(true);
    // 消す tool_use が無い日は、件数のまとめも載せない
    expect(rows[0]!.toolUseCounts).toBeUndefined();
  });

  it('days=0 の区分は skipped: disabled で、数えも消しもしない', async () => {
    const { journal } = createMemoryStores();
    for (let i = 0; i < 2; i++) await putAt(journal, `2025-09-0${i + 1}T00:00:00.000Z`, toolUse(i));
    vi.setSystemTime(local(3, 10, 6, 0));
    await startPoller(journal, { days: { ...DAYS, tool_use: 0 } }).refresh();
    const done = (await retentionRows(journal)).at(-1)!;
    expect(done.classes.find((item) => item.class === 'tool_use')).toMatchObject({
      skipped: 'disabled',
      deleted: 0,
    });
    expect(await countOf(journal, 'tool_use')).toBe(2);
  });

  it('上限で止まり（stoppedBy: max_rows）、翌日に続きを消す', async () => {
    const { journal } = createMemoryStores();
    for (let i = 0; i < 6; i++) await putAt(journal, `2025-09-0${i + 1}T00:00:00.000Z`, toolUse(i));
    vi.setSystemTime(local(3, 10, 6, 0));
    await startPoller(journal, { maxRows: 4 }).refresh();

    const day1 = (await retentionRows(journal)).at(-1)!;
    expect(day1.stoppedBy).toBe('max_rows');
    expect(day1.classes.find((item) => item.class === 'tool_use')).toMatchObject({
      deleted: 4,
      complete: false,
    });
    expect(await countOf(journal, 'tool_use')).toBe(2);

    // 1回目の後に挟む状態: 新しく期限を過ぎる行（2回目で初めて対象になる）が増え、1回目の plan が日誌に在る
    await putAt(journal, '2025-12-01T00:00:00.000Z', toolUse(10));
    vi.setSystemTime(local(3, 11, 6, 0));
    await startPoller(journal, { maxRows: 4 }).refresh();

    const day2 = (await retentionRows(journal)).at(-1)!;
    expect(day2.stoppedBy).toBeUndefined();
    expect(day2.classes.find((item) => item.class === 'tool_use')).toMatchObject({
      deleted: 3,
      complete: true,
    });
    expect(await countOf(journal, 'tool_use')).toBe(0);
  });

  it('上限は区分で按分する: 先頭の区分が使い切って tool_use を飢えさせない', async () => {
    const { journal } = createMemoryStores();
    for (let i = 0; i < 6; i++) await putAt(journal, `2025-12-0${i + 1}T00:00:00.000Z`, timing);
    for (let i = 0; i < 6; i++) await putAt(journal, `2025-09-0${i + 1}T00:00:00.000Z`, toolUse(i));
    vi.setSystemTime(local(3, 10, 6, 0));
    await startPoller(journal, { maxRows: 6 }).refresh();
    const done = (await retentionRows(journal)).at(-1)!;
    // metrics が 6 行ぜんぶ取るのではなく、残りを残りの区分の数で割った分（3区分で 6 行 → 2 行）まで
    expect(done.classes.find((item) => item.class === 'metrics')!.deleted).toBe(2);
    expect(done.classes.find((item) => item.class === 'tool_use')!.deleted).toBe(4);
  });

  it('例外は error 欄に入れて done を書き、次の日に再挑戦する', async () => {
    const stores = createMemoryStores();
    const { journal } = stores;
    for (let i = 0; i < 3; i++) await putAt(journal, `2025-09-0${i + 1}T00:00:00.000Z`, toolUse(i));
    let fail = true;
    const flaky: JournalStore = {
      ...journal,
      pruneRetentionBatch: (...args) =>
        fail ? Promise.reject(new Error('接続が切れた')) : journal.pruneRetentionBatch(...args),
    };
    vi.setSystemTime(local(3, 10, 6, 0));
    expect((await startPoller(flaky).refresh())?.kind).toBe('ran');
    const failed = (await retentionRows(journal)).at(-1)!;
    expect(failed.phase).toBe('done');
    expect(failed.error).toContain('接続が切れた');
    expect(await countOf(journal, 'tool_use')).toBe(3);

    vi.setSystemTime(local(3, 10, 12, 0));
    expect((await startPoller(flaky).refresh())?.kind).toBe('already_done');

    fail = false;
    vi.setSystemTime(local(3, 11, 6, 0));
    expect((await startPoller(flaky).refresh())?.kind).toBe('ran');
    expect(await countOf(journal, 'tool_use')).toBe(0);
    expect((await retentionRows(journal)).at(-1)!.error).toBeUndefined();
  });

  it('停止（signal）で中断したら、残りは消さず done に中断を書く', async () => {
    const { journal } = createMemoryStores();
    for (let i = 0; i < 6; i++) await putAt(journal, `2025-09-0${i + 1}T00:00:00.000Z`, toolUse(i));
    vi.setSystemTime(local(3, 10, 6, 0));
    const controller = new AbortController();
    await runJournalRetentionOnce({
      journal,
      mode: 'on',
      days: DAYS,
      maxRows: 1000,
      now: () => new Date(),
      batchRows: 2,
      sleep: async () => controller.abort(),
      signal: controller.signal,
    });
    expect(await countOf(journal, 'tool_use')).toBe(4);
    const done = (await retentionRows(journal)).at(-1)!;
    expect(done.error).toContain('停止');
  });

  it('時間の上限（stoppedBy: time_budget）で止める', async () => {
    const { journal } = createMemoryStores();
    for (let i = 0; i < 4; i++) await putAt(journal, `2025-09-0${i + 1}T00:00:00.000Z`, toolUse(i));
    vi.setSystemTime(local(3, 10, 6, 0));
    await runJournalRetentionOnce({
      journal,
      mode: 'on',
      days: DAYS,
      maxRows: 1000,
      timeBudgetMs: 0,
    });
    const done = (await retentionRows(journal)).at(-1)!;
    expect(done.stoppedBy).toBe('time_budget');
    expect(await countOf(journal, 'tool_use')).toBe(4);
  });
});

describe('tool_use の件数のまとめを二重に数えない', () => {
  const sumOf = (rows: RetentionRow[]): number =>
    rows
      .filter((row) => row.phase === 'plan')
      .flatMap((row) => row.toolUseCounts ?? [])
      .reduce((sum, item) => sum + item.count, 0);

  it('時間の上限で消し残した行は、翌日の plan で数え直さない（直前の plan の throughAt の後だけ数える）', async () => {
    const { journal } = createMemoryStores();
    for (let i = 0; i < 5; i++) await putAt(journal, `2025-09-0${i + 1}T00:00:00.000Z`, toolUse(i));
    vi.setSystemTime(local(3, 10, 6, 0));
    // 1日目: plan で5行を数えたが、時間の上限で1行も消さずに止まる
    await runJournalRetentionOnce({
      journal,
      mode: 'on',
      days: DAYS,
      maxRows: 1000,
      timeBudgetMs: 0,
    });
    expect(await countOf(journal, 'tool_use')).toBe(5);

    // 1日目の後に挟む状態: 新しく期限を過ぎる行が2行増える
    await putAt(journal, '2025-10-01T00:00:00.000Z', toolUse(20));
    await putAt(journal, '2025-10-02T00:00:00.000Z', toolUse(21));
    vi.setSystemTime(local(3, 11, 6, 0));
    await startPoller(journal).refresh();

    expect(await countOf(journal, 'tool_use')).toBe(0);
    // 消えた7行に対し、まとめの合計も7（5 + 2）。残した5行を2日目に数え直していれば12になる
    expect(sumOf(await retentionRows(journal))).toBe(7);
  });

  it('⭐ 消している途中で失敗したら、消した分だけを done に書き、翌日に続きから消す（数え漏れも二重数えもしない）', async () => {
    const { journal } = createMemoryStores();
    for (let i = 0; i < 6; i++) await putAt(journal, `2025-09-0${i + 1}T00:00:00.000Z`, toolUse(i));
    let batches = 0;
    let failSecondBatch = true;
    const flaky: JournalStore = {
      ...journal,
      pruneRetentionBatch: (...args) => {
        batches += 1;
        if (failSecondBatch && batches === 2) {
          return Promise.reject(new Error('Client was closed and is not queryable'));
        }
        return journal.pruneRetentionBatch(...args);
      },
    };
    const runOn = (store: JournalStore) =>
      startJournalRetentionPolling({
        journal: store,
        config: { mode: 'on', days: DAYS, at: AT, maxRows: 1000 },
        batchRows: 2,
        batchPauseMs: 0,
        sleep: async () => undefined,
      }).refresh();

    vi.setSystemTime(local(3, 10, 6, 0));
    expect((await runOn(flaky))?.kind).toBe('ran');
    const day1 = (await retentionRows(journal)).at(-1)!;
    expect(day1.phase).toBe('done');
    expect(day1.error).toContain('Client was closed');
    // 1バッチ目（古い2行）は消え、done はその2行だけを消したと言う。古い順に消すので、残るのは新しい側の4行
    expect(day1.classes.find((item) => item.class === 'tool_use')).toMatchObject({
      deleted: 2,
      newestDeletedAt: '2025-09-02T00:00:00.000Z',
      complete: false,
    });
    expect(await countOf(journal, 'tool_use')).toBe(4);

    // 1日目の後に挟む状態: 新しく期限を過ぎる行が1行増え、1日目の plan（6行を数えた）が日誌に在る
    await putAt(journal, '2025-10-01T00:00:00.000Z', toolUse(30));
    failSecondBatch = false;
    vi.setSystemTime(local(3, 11, 6, 0));
    expect((await runOn(flaky))?.kind).toBe('ran');
    const day2 = (await retentionRows(journal)).at(-1)!;
    expect(day2.error).toBeUndefined();
    expect(day2.classes.find((item) => item.class === 'tool_use')).toMatchObject({
      deleted: 5,
      complete: true,
    });
    expect(await countOf(journal, 'tool_use')).toBe(0);
    // 消えた7行に対し、まとめの合計も7（1日目の6 + 2日目に増えた1）。消し残した4行を2日目に数え直していれば11になる
    expect(sumOf(await retentionRows(journal))).toBe(7);
  });

  it('消す前（数える段）で失敗したら、plan を書かず1行も消さない。翌日に最初からやり直す', async () => {
    const { journal } = createMemoryStores();
    for (let i = 0; i < 3; i++) await putAt(journal, `2025-09-0${i + 1}T00:00:00.000Z`, toolUse(i));
    let fail = true;
    const flaky: JournalStore = {
      ...journal,
      toolUseCounts: (...args) =>
        fail ? Promise.reject(new Error('期限切れ')) : journal.toolUseCounts(...args),
    };
    vi.setSystemTime(local(3, 10, 6, 0));
    await startPoller(flaky).refresh();
    const rows = await retentionRows(journal);
    expect(rows.map((row) => row.phase)).toEqual(['done']);
    expect(rows[0]!.error).toContain('期限切れ');
    expect(await countOf(journal, 'tool_use')).toBe(3);

    fail = false;
    vi.setSystemTime(local(3, 11, 6, 0));
    await startPoller(flaky).refresh();
    expect(await countOf(journal, 'tool_use')).toBe(0);
    expect(sumOf(await retentionRows(journal))).toBe(3);
  });

  it('done の行を書けずに落ちたら、その日のうちに走り直し、消した行を数え直さない', async () => {
    const { journal } = createMemoryStores();
    for (let i = 0; i < 3; i++) await putAt(journal, `2025-09-0${i + 1}T00:00:00.000Z`, toolUse(i));
    let failDone = true;
    const flaky: JournalStore = {
      ...journal,
      append: (input) =>
        failDone && input.type === 'journal_retention' && input.phase === 'done'
          ? Promise.reject(new Error('接続が切れた'))
          : journal.append(input),
    };
    vi.setSystemTime(local(3, 10, 6, 0));
    await expect(startPoller(flaky).refresh()).rejects.toThrow('接続が切れた');
    expect(await countOf(journal, 'tool_use')).toBe(0);
    expect((await retentionRows(journal)).map((row) => row.phase)).toEqual(['plan']);

    failDone = false;
    vi.setSystemTime(local(3, 10, 6, 10));
    expect((await startPoller(flaky).refresh())?.kind).toBe('ran');
    expect((await retentionRows(journal)).at(-1)!.phase).toBe('done');
    expect(sumOf(await retentionRows(journal))).toBe(3);
  });

  it('組の数が上限を超えたら、載せなかった分を toolUseCountsOverflow に件数で足す', async () => {
    const { journal } = createMemoryStores();
    vi.setSystemTime(new Date('2025-09-01T00:00:00.000Z'));
    for (let i = 0; i < JOURNAL_RETENTION_TOOL_USE_COUNTS_MAX + 2; i++) {
      await journal.append({ type: 'tool_use', actor: `a${i}`, tool: 'Bash', input: {} });
    }
    vi.setSystemTime(local(3, 10, 6, 0));
    await runJournalRetentionOnce({
      journal,
      mode: 'on',
      days: DAYS,
      maxRows: 1_000_000,
      batchPauseMs: 0,
      sleep: async () => undefined,
    });
    const plan = (await retentionRows(journal)).find((row) => row.phase === 'plan')!;
    expect(plan.toolUseCounts).toHaveLength(JOURNAL_RETENTION_TOOL_USE_COUNTS_MAX);
    expect(plan.toolUseCountsOverflow).toBe(2);
  });
});

describe('環境変数', () => {
  // 既定は 2026-12-16 のオーナーの決定で dry → on・tool_use 90 → 14 日に変えた（本番は dry のまま1行も消さず、DB が太り続けたため）
  it('既定: on・30/30/14 日・05:00・50万行', () => {
    const config = readJournalRetentionConfig({});
    expect(config.mode).toBe('on');
    expect(config.days).toEqual({ metrics: 30, system_events: 30, tool_use: 14 });
    expect(config.at).toEqual({ hour: 5, minute: 0 });
    expect(config.maxRows).toBe(500_000);
    expect(config.notes).toEqual([]);
  });

  it('不正な mode は既定の on ではなく dry に倒して知らせる（消す側へ倒さない）', () => {
    const config = readJournalRetentionConfig({ ALTEROID_JOURNAL_RETENTION: 'yes' });
    expect(config.mode).toBe('dry');
    expect(config.notes.join('\n')).toContain('ALTEROID_JOURNAL_RETENTION="yes"');
    expect(readJournalRetentionConfig({ ALTEROID_JOURNAL_RETENTION: ' ON ' }).mode).toBe('on');
    expect(readJournalRetentionConfig({ ALTEROID_JOURNAL_RETENTION: 'off' }).mode).toBe('off');
  });

  it('days: 0 は消さない。1〜6 は 7 に上げて知らせる。読めない値は既定', () => {
    const config = readJournalRetentionConfig({
      ALTEROID_JOURNAL_RETENTION_METRICS_DAYS: '0',
      ALTEROID_JOURNAL_RETENTION_SYSTEM_EVENTS_DAYS: '3',
      ALTEROID_JOURNAL_RETENTION_TOOL_USE_DAYS: 'abc',
    });
    expect(config.days).toEqual({ metrics: 0, system_events: 7, tool_use: 14 });
    expect(config.notes).toHaveLength(2);
    expect(config.notes.join('\n')).toContain('7 日に上げる');
    expect(
      readJournalRetentionConfig({ ALTEROID_JOURNAL_RETENTION_TOOL_USE_DAYS: '7' }).notes,
    ).toEqual([]);
  });

  it('時刻と行数の上限', () => {
    const config = readJournalRetentionConfig({
      ALTEROID_JOURNAL_RETENTION_AT: '03:30',
      ALTEROID_JOURNAL_RETENTION_MAX_ROWS: '1000',
    });
    expect(config.at).toEqual({ hour: 3, minute: 30 });
    expect(config.maxRows).toBe(1000);
    expect(readJournalRetentionConfig({ ALTEROID_JOURNAL_RETENTION_AT: 'off' }).at).toBeNull();
    expect(readJournalRetentionConfig({ ALTEROID_JOURNAL_RETENTION_MAX_ROWS: '0' }).maxRows).toBe(
      500_000,
    );
  });
});
