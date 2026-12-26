import {
  JOURNAL_RETENTION_CLASSES,
  JOURNAL_RETENTION_TOOL_USE_COUNTS_MAX,
  localDate,
  reasonOf,
  summarizeJournalRetention,
  writeStderrLine,
  type JournalEntry,
  type JournalEntryInput,
  type JournalRetentionClass,
  type JournalStore,
  type JournalToolUseCount,
  type TimeOfDay,
} from '@alteroid/core';

import type { JournalRetentionConfig } from './journal-retention-config.js';
import { startPeriodicRun } from './periodic-runner.js';
import {
  executeRecordRetention,
  planRecordRetention,
  recordPlanErrors,
  recordsOfPlan,
  type RecordRetentionPlan,
  type RecordRetentionRecords,
  type RecordRetentionSettings,
} from './record-retention.js';

// 起きる刻み。走るかどうかは日誌の最新の `journal_retention` の行から毎回引く（表を足さない）ので、再起動をまたいでも二重に走らない。
export const JOURNAL_RETENTION_TICK_MS = 10 * 60_000;
/** 区分ごとの件数の数え上げの上限（`retentionStats` の `cap`）。これを越えたら「N件以上」と言う。 */
export const JOURNAL_RETENTION_STATS_CAP = 100_000;
/** 1バッチ1文で消す行数。長いロックを取らないための小分け。 */
export const JOURNAL_RETENTION_BATCH_ROWS = 5_000;
/** バッチの間の休み。他の書き手（日誌への追記）に DB を譲る。 */
export const JOURNAL_RETENTION_BATCH_PAUSE_MS = 200;
/** 1回の走行の時間の上限。残りは翌日に回す。 */
export const JOURNAL_RETENTION_TIME_BUDGET_MS = 10 * 60_000;
/** 退避・生ログの掃除の時間の上限。日誌の区分と同じ長さを別に持つ（区分が使い切っても records は進む）。 */
export const RECORD_RETENTION_TIME_BUDGET_MS = 10 * 60_000;

const DAY_MS = 24 * 60 * 60_000;
// 前回の plan を探すために読む行数。1日に plan と done の2行なので、約20日分
const LOOKBACK_ROWS = 40;

type RetentionRow = Extract<JournalEntry, { type: 'journal_retention' }>;
type RetentionInput = Extract<JournalEntryInput, { type: 'journal_retention' }>;
type ClassResult = RetentionInput['classes'][number];

export interface JournalRetentionRunOptions {
  readonly journal: JournalStore;
  readonly mode: 'on' | 'dry';
  readonly days: Readonly<Record<JournalRetentionClass, number>>;
  /** 1回の走行で消す行の上限（全区分の合計） */
  readonly maxRows: number;
  readonly now?: () => Date;
  readonly signal?: AbortSignal | undefined;
  readonly sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  readonly timeBudgetMs?: number;
  readonly batchRows?: number;
  readonly batchPauseMs?: number;
  readonly statsCap?: number;
  /** 退避・委譲の生ログの保持。日誌の区分の後に、同じ走行・同じ mode で処理する。無ければ走らせない */
  readonly records?: RecordRetentionSettings;
  /** 退避・生ログの時間の上限（日誌の区分の `timeBudgetMs` とは別枠） */
  readonly recordsTimeBudgetMs?: number;
}

export interface JournalRetentionRunResult {
  readonly mode: 'on' | 'dry';
  readonly entry: RetentionRow;
  readonly deleted: number;
}

function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted === true) return resolve();
    const timer = setTimeout(done, ms);
    const onAbort = () => done();
    function done() {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function skippedResult(cls: JournalRetentionClass, before: Date): ClassResult {
  // 0日は「消さない設定」: 数えも消しもしない。`complete` は「消す予定の古い行が残っていない」の意味なので、消さない区分は真にする
  return {
    class: cls,
    days: 0,
    before: before.toISOString(),
    skipped: 'disabled',
    target: { count: 0, capped: false },
    remaining: { count: 0, capped: false },
    oldestAt: null,
    deleted: 0,
    newestDeletedAt: null,
    complete: true,
  };
}

function laterOf(a: string | null, b: string | null): string | null {
  if (a === null) return b;
  if (b === null) return a;
  return Date.parse(b) > Date.parse(a) ? b : a;
}

/** 直前の plan の `tool_use` の `throughAt`。件数のまとめを二重に数えないための起点（`afterAt`）。 */
async function previousToolUsePlanThroughAt(journal: JournalStore): Promise<string | null> {
  const page = await journal.listPage({
    types: ['journal_retention'],
    order: 'desc',
    limit: LOOKBACK_ROWS,
  });
  for (const entry of page.entries) {
    if (entry.type !== 'journal_retention' || entry.phase !== 'plan') continue;
    const through = entry.classes.find((item) => item.class === 'tool_use')?.throughAt;
    if (through !== undefined) return through;
  }
  return null;
}

function toolUseCountsForRow(counts: readonly JournalToolUseCount[]): {
  toolUseCounts: JournalToolUseCount[];
  overflow: number;
} {
  const ordered = [...counts].sort(
    (a, b) =>
      b.count - a.count ||
      a.day.localeCompare(b.day) ||
      a.actor.localeCompare(b.actor) ||
      a.tool.localeCompare(b.tool),
  );
  const kept = ordered.slice(0, JOURNAL_RETENTION_TOOL_USE_COUNTS_MAX);
  const overflow = ordered
    .slice(JOURNAL_RETENTION_TOOL_USE_COUNTS_MAX)
    .reduce((sum, item) => sum + item.count, 0);
  return { toolUseCounts: kept, overflow };
}

/**
 * 1回の走行。dry は数えて done を1行書くだけ。on は plan を書いてから小分けに消し、数え直して done を書く。
 * 例外は error 欄に入れて done を書く（次の日に再挑戦する。黙って止まらず、止まったことが日誌に残る）。
 */
export async function runJournalRetentionOnce(
  options: JournalRetentionRunOptions,
): Promise<JournalRetentionRunResult> {
  const { journal, mode, days, maxRows, signal } = options;
  const now = options.now ?? (() => new Date());
  const sleep = options.sleep ?? sleepAbortable;
  const timeBudgetMs = options.timeBudgetMs ?? JOURNAL_RETENTION_TIME_BUDGET_MS;
  const recordsTimeBudgetMs = options.recordsTimeBudgetMs ?? RECORD_RETENTION_TIME_BUDGET_MS;
  const batchRows = options.batchRows ?? JOURNAL_RETENTION_BATCH_ROWS;
  const batchPauseMs = options.batchPauseMs ?? JOURNAL_RETENTION_BATCH_PAUSE_MS;
  const statsCap = options.statsCap ?? JOURNAL_RETENTION_STATS_CAP;

  const startMs = now().getTime();
  const beforeOf = (cls: JournalRetentionClass): Date =>
    new Date(startMs - (days[cls] ?? 0) * DAY_MS);
  const results = new Map<JournalRetentionClass, ClassResult>();
  const throughOf = new Map<JournalRetentionClass, string>();
  const orderedResults = (): ClassResult[] =>
    JOURNAL_RETENTION_CLASSES.flatMap((cls) => {
      const found = results.get(cls);
      return found === undefined ? [] : [found];
    });

  const restat = async (cls: JournalRetentionClass): Promise<void> => {
    const before = beforeOf(cls);
    const stats = await journal.retentionStats(cls, before, statsCap);
    const current = results.get(cls);
    results.set(cls, {
      class: cls,
      days: days[cls],
      before: before.toISOString(),
      target: stats.target,
      remaining: stats.remaining,
      oldestAt: stats.oldestAt,
      ...(current?.throughAt === undefined ? {} : { throughAt: current.throughAt }),
      deleted: current?.deleted ?? 0,
      newestDeletedAt: current?.newestDeletedAt ?? null,
      complete: stats.target.count === 0,
    });
  };

  let stoppedBy: 'max_rows' | 'time_budget' | undefined;
  let error: string | undefined;
  let totalDeleted = 0;
  const recordSettings = options.records;
  let recordPlan: RecordRetentionPlan | undefined;
  let records: RecordRetentionRecords | undefined;
  const addError = (message: string): void => {
    error = error === undefined ? message : `${error}／${message}`;
  };
  // 退避と生ログの plan は読むだけ。失敗しても日誌の区分の掃除は止めない（独立した掃除で、翌日にやり直せる）
  const planRecords = async (): Promise<RecordRetentionPlan | undefined> => {
    if (recordSettings === undefined) return undefined;
    try {
      return await planRecordRetention(recordSettings, new Date(startMs));
    } catch (cause) {
      addError(`退避・生ログの対象を決められなかった: ${reasonOf(cause)}`);
      return undefined;
    }
  };

  try {
    if (mode === 'dry') {
      for (const cls of JOURNAL_RETENTION_CLASSES) {
        if (days[cls] === 0) results.set(cls, skippedResult(cls, beforeOf(cls)));
        else await restat(cls);
      }
      recordPlan = await planRecords();
      if (recordSettings !== undefined && recordPlan !== undefined) {
        records = recordsOfPlan(recordSettings, recordPlan);
        for (const message of recordPlanErrors(recordPlan)) addError(message);
      }
    } else {
      // 上限は区分ごとに按分する: 先頭の区分（計測）が上限を使い切ると、行数の大半を占める tool_use がいつまでも消えないため。
      // 使い残しは後ろの区分へ回る（残りを残りの区分の数で割る）ので、少ない区分の分は無駄にならない。
      let rowsLeft = maxRows;
      const enabled = JOURNAL_RETENTION_CLASSES.filter((cls) => days[cls] > 0);
      for (const cls of JOURNAL_RETENTION_CLASSES) {
        if (days[cls] === 0) {
          results.set(cls, skippedResult(cls, beforeOf(cls)));
          continue;
        }
        const enabledLeft = enabled.length - enabled.indexOf(cls);
        const share = Math.max(0, Math.floor(rowsLeft / enabledLeft));
        const before = beforeOf(cls);
        const throughAt = share > 0 ? await journal.retentionThroughAt(cls, before, share) : null;
        await restat(cls);
        const stats = results.get(cls)!;
        if (throughAt !== null) {
          throughOf.set(cls, throughAt);
          results.set(cls, { ...stats, throughAt, complete: false });
          rowsLeft -= stats.target.capped ? share : Math.min(share, stats.target.count);
        }
      }

      const toolThrough = throughOf.get('tool_use');
      const planEntry: RetentionInput = {
        type: 'journal_retention',
        mode: 'on',
        phase: 'plan',
        classes: orderedResults(),
      };
      if (toolThrough !== undefined) {
        const afterAt = await previousToolUsePlanThroughAt(journal);
        const counted = toolUseCountsForRow(
          await journal.toolUseCounts(afterAt, toolThrough, beforeOf('tool_use')),
        );
        planEntry.toolUseCounts = counted.toolUseCounts;
        if (counted.overflow > 0) planEntry.toolUseCountsOverflow = counted.overflow;
      }
      recordPlan = await planRecords();
      if (recordSettings !== undefined && recordPlan !== undefined) {
        planEntry.records = recordsOfPlan(recordSettings, recordPlan);
      }
      // 消す前に書く: 先に消すと、途中で落ちたとき「消したのに件数のまとめが無い」行ができる
      await journal.append(planEntry);

      outer: for (const cls of JOURNAL_RETENTION_CLASSES) {
        const throughAt = throughOf.get(cls);
        if (throughAt === undefined) continue;
        const before = beforeOf(cls);
        for (;;) {
          if (signal?.aborted === true) {
            error = 'デーモンの停止で途中で止めた（残りは次の回）';
            break outer;
          }
          if (now().getTime() - startMs >= timeBudgetMs) {
            stoppedBy = 'time_budget';
            break outer;
          }
          const batch = await journal.pruneRetentionBatch(cls, before, throughAt, batchRows);
          totalDeleted += batch.deleted;
          const current = results.get(cls)!;
          results.set(cls, {
            ...current,
            deleted: current.deleted + batch.deleted,
            newestDeletedAt: laterOf(current.newestDeletedAt, batch.newestDeletedAt),
          });
          if (batch.deleted < batchRows) break;
          await sleep(batchPauseMs, signal);
        }
      }
      for (const cls of enabled) await restat(cls);
      if (stoppedBy === undefined && orderedResults().some((item) => !item.complete)) {
        stoppedBy = 'max_rows';
      }

      // 日誌の区分の後に、退避・生ログを消す。日誌の掃除が落ちた・止められた回は走らせない（残りは次の回）
      if (recordSettings !== undefined && recordPlan !== undefined && error === undefined) {
        // 日誌の区分とは別枠の時間: 区分が時間を使い切った日でも、退避・生ログは自分の枠で進む
        const recordsStartMs = now().getTime();
        const execution = await executeRecordRetention(recordSettings, recordPlan, {
          now,
          stop: () => {
            if (signal?.aborted === true) return 'aborted';
            if (now().getTime() - recordsStartMs >= recordsTimeBudgetMs) return 'time_budget';
            return undefined;
          },
        });
        records = execution.records;
        if (execution.error !== undefined) addError(execution.error);
        if (execution.stoppedBy !== undefined) stoppedBy = execution.stoppedBy;
        else if (execution.deferred) stoppedBy ??= 'max_rows';
      } else if (recordSettings !== undefined && recordPlan !== undefined) {
        records = recordsOfPlan(recordSettings, recordPlan);
      }
      // 消した後に足す: 先に足すと `error` が立ち、決められた側の種類まで消すのを止めてしまう
      if (recordPlan !== undefined) {
        for (const message of recordPlanErrors(recordPlan)) addError(message);
      }
    }
  } catch (cause) {
    addError(reasonOf(cause));
  }

  const done: RetentionInput = {
    type: 'journal_retention',
    mode,
    phase: 'done',
    classes: orderedResults(),
    ...(records === undefined ? {} : { records }),
    ...(stoppedBy === undefined ? {} : { stoppedBy }),
    ...(error === undefined ? {} : { error }),
  };
  const entry = (await journal.append(done)) as RetentionRow;
  writeStderrLine(`alteroidd: 日誌の${summarizeJournalRetention(entry)}\n`);
  return { mode, entry, deleted: totalDeleted };
}

function atTimeOnDay(day: Date, time: TimeOfDay): Date {
  return new Date(day.getFullYear(), day.getMonth(), day.getDate(), time.hour, time.minute, 0, 0);
}

export type JournalRetentionTick =
  | { readonly kind: 'not_due' }
  | { readonly kind: 'already_done' }
  | { readonly kind: 'ran'; readonly result: JournalRetentionRunResult };

export interface JournalRetentionPollerOptions extends Omit<
  JournalRetentionRunOptions,
  'mode' | 'days' | 'maxRows'
> {
  readonly config: Pick<JournalRetentionConfig, 'mode' | 'days' | 'at' | 'maxRows'>;
  readonly intervalMs?: number;
}

export interface JournalRetentionPoller {
  refresh(): Promise<JournalRetentionTick | null>;
  stop(): void;
  /** いま走っている回が終わる（走っていなければすぐ）。停止のとき、`signal` で中断した後に done の行が書かれるのを待つ。失敗は返さない。 */
  whenIdle(): Promise<void>;
}

/**
 * 日誌の最新の done の行から「今日はもう走ったか」を引く（ローカル日付。他の日次の時刻と同じ扱い）。
 * plan だけで done が無い行（走行の途中で落ちた）は数えない: 数えると、その日は走り直されない。
 */
async function ranToday(journal: JournalStore, now: Date): Promise<boolean> {
  const page = await journal.listPage({
    types: ['journal_retention'],
    order: 'desc',
    limit: LOOKBACK_ROWS,
  });
  const latestDone = page.entries.find(
    (entry) => entry.type === 'journal_retention' && entry.phase === 'done',
  );
  return latestDone !== undefined && localDate(new Date(latestDone.at)) === localDate(now);
}

/** 1日1回、`config.at` を過ぎてからその日の done が無ければ走らせる。`off`（または時刻が `off`）なら何もしない。 */
export function startJournalRetentionPolling(
  options: JournalRetentionPollerOptions,
): JournalRetentionPoller {
  const { config, intervalMs, ...runOptions } = options;
  if (config.mode === 'off' || config.at === null) {
    return { refresh: async () => null, stop: () => {}, whenIdle: async () => {} };
  }
  const { mode, at } = { mode: config.mode, at: config.at };
  const now = options.now ?? (() => new Date());

  const tick = async (): Promise<JournalRetentionTick> => {
    const current = now();
    if (current.getTime() < atTimeOnDay(current, at).getTime()) return { kind: 'not_due' };
    if (await ranToday(options.journal, current)) return { kind: 'already_done' };
    const result = await runJournalRetentionOnce({
      ...runOptions,
      mode,
      days: config.days,
      maxRows: config.maxRows,
    });
    return { kind: 'ran', result };
  };

  let running: Promise<unknown> | null = null;
  const tracked = (): Promise<JournalRetentionTick> => {
    const promise = tick();
    running = promise;
    const clear = () => {
      if (running === promise) running = null;
    };
    promise.then(clear, clear);
    return promise;
  };

  const periodic = startPeriodicRun({
    intervalMs: intervalMs ?? JOURNAL_RETENTION_TICK_MS,
    signal: options.signal,
    run: tracked,
  });
  return {
    refresh: () => periodic.refresh(),
    stop: () => periodic.stop(),
    whenIdle: async () => {
      await running?.catch(() => undefined);
    },
  };
}
