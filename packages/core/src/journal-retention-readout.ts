import { localDate } from './schedule.js';
import {
  JOURNAL_RETENTION_CLASSES,
  type JournalRetentionClass,
  type JournalRetentionCount,
} from './journal-retention.js';
import {
  readJournalRetentionState,
  type JournalRetentionState,
} from './journal-retention-state.js';
import type { JournalEntry } from './schema.js';
import type { JournalStore } from './store.js';

// 走行の行は1日に plan と done の2行。最新の done を探すだけなので、ポーラーの前回探し（LOOKBACK_ROWS）と同じ幅で足りる
const LATEST_DONE_SCAN_ROWS = 40;

type RetentionRow = Extract<JournalEntry, { type: 'journal_retention' }>;

/** 読む口に渡す「いま効いている設定」。デーモンの `JournalRetentionConfig` の部分集合（core が daemon を知らないための形） */
export interface JournalRetentionReadoutConfig {
  mode: 'on' | 'dry' | 'off';
  days: Readonly<Record<JournalRetentionClass, number>>;
  at: { hour: number; minute: number } | null;
  maxRows: number;
}

export interface JournalRetentionReadoutClass {
  class: JournalRetentionClass;
  /** 最後の走行がこの区分を数えた・消したときの値。最後の走行が無い、またはその行に区分が無ければ `null` */
  lastRun: {
    mode: 'dry' | 'on';
    at: string;
    /** 0日（消さない設定）で数えも消しもしなかった */
    skipped: boolean;
    target: JournalRetentionCount;
    remaining: JournalRetentionCount;
    oldestAt: string | null;
    /** その走行で消した件数（dry は 0） */
    deleted: number;
    complete: boolean;
    stoppedBy: 'max_rows' | 'time_budget' | null;
    error: string | null;
  } | null;
  /** on で消した最も新しい時刻（この時刻以前の対象は消した）。1行も消していなければ `null` */
  deletedThroughAt: string | null;
}

export interface JournalRetentionReadout {
  config: {
    mode: 'on' | 'dry' | 'off';
    days: Record<JournalRetentionClass, number>;
    /** `HH:MM`。`off` なら `null` */
    at: string | null;
    maxRows: number;
  };
  classes: JournalRetentionReadoutClass[];
  lastRunAt: string | null;
  /** 次に走る見込み。`off` なら `null`。時刻を過ぎていて今日まだ走っていないときは「いま」（次の刻みで走る） */
  nextRunAt: string | null;
  /** 走査の上限に当たった（古い走行の `deletedThroughAt` を見落としているかもしれない） */
  truncated: boolean;
}

function pad2(value: number): string {
  return String(value).padStart(2, '0');
}

/**
 * 次に走る見込み。ポーラーと同じ規則（ローカル日付で今日の done が無く、`at` を過ぎたら走る）を、書き写さずに結果だけ引く:
 * 今日もう走っていれば明日の `at`、まだなら今日の `at`（過ぎていれば「いま」）。
 */
export function nextJournalRetentionRunAt(
  config: Pick<JournalRetentionReadoutConfig, 'mode' | 'at'>,
  lastRunAt: string | null,
  now: Date,
): string | null {
  if (config.mode === 'off' || config.at === null) return null;
  const { hour, minute } = config.at;
  const ranToday = lastRunAt !== null && localDate(new Date(lastRunAt)) === localDate(now);
  const day = new Date(now.getFullYear(), now.getMonth(), now.getDate() + (ranToday ? 1 : 0));
  const at = new Date(day.getFullYear(), day.getMonth(), day.getDate(), hour, minute, 0, 0);
  return (at.getTime() < now.getTime() ? now : at).toISOString();
}

export function buildJournalRetentionReadout(input: {
  config: JournalRetentionReadoutConfig;
  latestDone: RetentionRow | null;
  state: JournalRetentionState;
  now: Date;
}): JournalRetentionReadout {
  const { config, latestDone, state, now } = input;
  const lastRunAt = latestDone?.at ?? null;
  return {
    config: {
      mode: config.mode,
      days: { ...config.days },
      at: config.at === null ? null : `${pad2(config.at.hour)}:${pad2(config.at.minute)}`,
      maxRows: config.maxRows,
    },
    classes: JOURNAL_RETENTION_CLASSES.map((cls): JournalRetentionReadoutClass => {
      const item = latestDone?.classes.find((candidate) => candidate.class === cls);
      return {
        class: cls,
        lastRun:
          latestDone === null || item === undefined
            ? null
            : {
                mode: latestDone.mode,
                at: latestDone.at,
                skipped: item.skipped === 'disabled',
                target: item.target,
                remaining: item.remaining,
                oldestAt: item.oldestAt,
                deleted: item.deleted,
                complete: item.complete,
                stoppedBy: latestDone.stoppedBy ?? null,
                error: latestDone.error ?? null,
              },
        deletedThroughAt: state.classes.find((s) => s.class === cls)?.deletedThroughAt ?? null,
      };
    }),
    lastRunAt,
    nextRunAt: nextJournalRetentionRunAt(config, lastRunAt, now),
    truncated: state.truncated,
  };
}

/** 日誌から最新の done の行を読む（無ければ `null`）。 */
export async function readLatestJournalRetentionDone(
  journal: Pick<JournalStore, 'listPage'>,
): Promise<RetentionRow | null> {
  const page = await journal.listPage({
    types: ['journal_retention'],
    order: 'desc',
    limit: LATEST_DONE_SCAN_ROWS,
  });
  for (const entry of page.entries) {
    if (entry.type === 'journal_retention' && entry.phase === 'done') return entry;
  }
  return null;
}

export async function readJournalRetentionReadout(
  journal: Pick<JournalStore, 'listPage'>,
  config: JournalRetentionReadoutConfig,
  now: Date = new Date(),
): Promise<JournalRetentionReadout> {
  const [latestDone, state] = await Promise.all([
    readLatestJournalRetentionDone(journal),
    readJournalRetentionState(journal),
  ]);
  return buildJournalRetentionReadout({ config, latestDone, state, now });
}
