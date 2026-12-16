import {
  DEFAULT_ARCHIVE_RETENTION_DAYS,
  DEFAULT_SESSION_RETENTION_DAYS,
  JOURNAL_RETENTION_CLASSES,
  placedEnvValue,
  readNumberEnv,
  type JournalRetentionClass,
  type TimeOfDay,
} from '@alteroid/core';

import { readTimeOfDayEnv } from './schedule.js';

export const JOURNAL_RETENTION_MODE_ENV = 'ALTEROID_JOURNAL_RETENTION';
export const JOURNAL_RETENTION_AT_ENV = 'ALTEROID_JOURNAL_RETENTION_AT';
export const JOURNAL_RETENTION_MAX_ROWS_ENV = 'ALTEROID_JOURNAL_RETENTION_MAX_ROWS';

export const JOURNAL_RETENTION_DAYS_ENVS: Readonly<Record<JournalRetentionClass, string>> = {
  metrics: 'ALTEROID_JOURNAL_RETENTION_METRICS_DAYS',
  system_events: 'ALTEROID_JOURNAL_RETENTION_SYSTEM_EVENTS_DAYS',
  tool_use: 'ALTEROID_JOURNAL_RETENTION_TOOL_USE_DAYS',
};

export const DEFAULT_JOURNAL_RETENTION_DAYS: Readonly<Record<JournalRetentionClass, number>> = {
  metrics: 30,
  system_events: 30,
  tool_use: 14,
};

/** 診断の窓の最大（7日。`apps/cli/src/diagnostics.ts`）。これより短く切ると、診断が読む範囲を保持期間が先に消す。 */
export const JOURNAL_RETENTION_MIN_DAYS = 7;
const JOURNAL_RETENTION_MAX_DAYS = 36_500;

export const DEFAULT_JOURNAL_RETENTION_AT = '05:00';
export const DEFAULT_JOURNAL_RETENTION_MAX_ROWS = 500_000;
const JOURNAL_RETENTION_MAX_ROWS_CEILING = 100_000_000;

export const ARCHIVE_RETENTION_DAYS_ENV = 'ALTEROID_ARCHIVE_RETENTION_DAYS';
export const SESSION_RETENTION_DAYS_ENV = 'ALTEROID_SESSION_RETENTION_DAYS';

export type JournalRetentionMode = 'on' | 'dry' | 'off';

/** 退避（archive）と委譲の生ログ（session_entries）を消すまでの日数。0 は「消さない」。日誌の保持と同じ走行・同じ mode で動く。 */
export interface RecordRetentionDays {
  archive: number;
  sessionEntries: number;
}

export interface JournalRetentionConfig {
  mode: JournalRetentionMode;
  recordDays: RecordRetentionDays;
  /** 区分ごとの日数。0 は「消さない」 */
  days: Record<JournalRetentionClass, number>;
  /** 走行を始める時刻（ローカル。他の日次の時刻と同じ）。`off` なら `null` */
  at: TimeOfDay | null;
  /** 1回の走行で消す行の上限（全区分の合計） */
  maxRows: number;
  notes: string[];
}

function readMode(env: NodeJS.ProcessEnv, notes: string[]): JournalRetentionMode {
  const raw = placedEnvValue(env, JOURNAL_RETENTION_MODE_ENV);
  if (raw === null) return 'on';
  const value = raw.toLowerCase();
  if (value === 'on' || value === 'dry' || value === 'off') return value;
  // 不正値は既定（on）ではなく dry へ倒す: 止めるつもりの綴り違い（`of` など）で黙って消し続けないため
  notes.push(
    `${JOURNAL_RETENTION_MODE_ENV}="${raw}" は on / dry / off として読めないので dry を使う`,
  );
  return 'dry';
}

function readDays(env: NodeJS.ProcessEnv, cls: JournalRetentionClass, notes: string[]): number {
  const name = JOURNAL_RETENTION_DAYS_ENVS[cls];
  const fallback = DEFAULT_JOURNAL_RETENTION_DAYS[cls];
  const days = readNumberEnv(env[name], {
    fallback,
    min: 0,
    max: JOURNAL_RETENTION_MAX_DAYS,
    floor: true,
    onProblem: (_problem, raw) => {
      notes.push(
        `${name}="${raw}" は 0〜${JOURNAL_RETENTION_MAX_DAYS} の日数として読めないので既定 ${fallback} を使う`,
      );
    },
  });
  if (days > 0 && days < JOURNAL_RETENTION_MIN_DAYS) {
    notes.push(
      `${name}="${days}" は診断の窓（最大 ${JOURNAL_RETENTION_MIN_DAYS} 日）より短いので ${JOURNAL_RETENTION_MIN_DAYS} 日に上げる（0 なら消さない）`,
    );
    return JOURNAL_RETENTION_MIN_DAYS;
  }
  return days;
}

function readRecordDays(
  env: NodeJS.ProcessEnv,
  name: string,
  fallback: number,
  notes: string[],
): number {
  return readNumberEnv(env[name], {
    fallback,
    min: 0,
    max: JOURNAL_RETENTION_MAX_DAYS,
    floor: true,
    onProblem: (_problem, raw) => {
      notes.push(
        `${name}="${raw}" は 0〜${JOURNAL_RETENTION_MAX_DAYS} の日数として読めないので既定 ${fallback} を使う`,
      );
    },
  });
}

export function readJournalRetentionConfig(
  env: NodeJS.ProcessEnv = process.env,
): JournalRetentionConfig {
  const notes: string[] = [];
  const mode = readMode(env, notes);
  const days = Object.fromEntries(
    JOURNAL_RETENTION_CLASSES.map((cls) => [cls, readDays(env, cls, notes)]),
  ) as Record<JournalRetentionClass, number>;
  const at = readTimeOfDayEnv(env, JOURNAL_RETENTION_AT_ENV, DEFAULT_JOURNAL_RETENTION_AT, notes);
  const maxRows = readNumberEnv(env[JOURNAL_RETENTION_MAX_ROWS_ENV], {
    fallback: DEFAULT_JOURNAL_RETENTION_MAX_ROWS,
    min: 1,
    max: JOURNAL_RETENTION_MAX_ROWS_CEILING,
    floor: true,
    onProblem: (_problem, raw) => {
      notes.push(
        `${JOURNAL_RETENTION_MAX_ROWS_ENV}="${raw}" は 1〜${JOURNAL_RETENTION_MAX_ROWS_CEILING} の行数として読めないので既定 ${DEFAULT_JOURNAL_RETENTION_MAX_ROWS} を使う`,
      );
    },
  });
  const recordDays: RecordRetentionDays = {
    archive: readRecordDays(env, ARCHIVE_RETENTION_DAYS_ENV, DEFAULT_ARCHIVE_RETENTION_DAYS, notes),
    sessionEntries: readRecordDays(
      env,
      SESSION_RETENTION_DAYS_ENV,
      DEFAULT_SESSION_RETENTION_DAYS,
      notes,
    ),
  };
  return { mode, days, recordDays, at, maxRows, notes };
}
