import {
  dailyReportEntry,
  isEnvOffSpelling,
  memoryTidyEntry,
  parseTimeOfDay,
  placedEnvValue,
  readNumberEnv,
  SCHEDULE_EVERY_MINUTES_MAX,
  selfInitiativeEntry,
  taskTidyEntry,
  type ScheduleEntry,
  type TimeOfDay,
} from '@alteroid/core';

import { readEveryMinutes } from './env-every-minutes.js';

interface ScheduleConfig {
  dailyReportAt: TimeOfDay | null;
  initiativeEveryMinutes: number | null;
  // 日報と別の時刻にする: 同じ時刻だと片方が受信箱で待ち、日報の中身が棚卸しの報告で薄まるため。
  memoryTidyAt: TimeOfDay | null;
  // 記憶の整理（03:00）とも別の時刻にする: 同じ時刻だと両方のターンが受信箱で順番待ちになり、整理の開始が遅れるため。
  taskTidyAt: TimeOfDay | null;
  reportLookbackDays: number;
  notes: string[];
}

const DEFAULT_DAILY_REPORT_AT = '22:00';
// 人間が話しかけてくる時間帯を避ける: 棚卸しは記憶を書き換えるターンで、走っている間は受信箱の他の仕事が待つため。
export const DEFAULT_MEMORY_TIDY_AT = '03:00';
export const DEFAULT_TASK_TIDY_AT = '04:00';
/**
 * 発意 tick の既定間隔（分）。
 *
 * 60 にしない: tick の瞬間がプロンプトキャッシュの失効と重なると、そのターンは文脈を全部書き直す最も高い1回になるため。
 * `compose.yaml` の `${ALTEROID_INITIATIVE_EVERY:-55}` とこの値は揃える: 別の値で固定すると、compose 経由の起動ではこの定数が一度も使われないため。
 */
export const DEFAULT_INITIATIVE_EVERY_MINUTES = 55;
// 下限は 1 分: 起動側（`selfInitiativeEntry`）が 1 分へ切り上げるので、読み取りで通すと入れた値と違う周期で黙って動くため。切り上げて採るのではなく既定へ倒す。
export const MIN_INITIATIVE_EVERY_MINUTES = 1;
export const DEFAULT_REPORT_LOOKBACK_DAYS = 3;
// 後追いで遡る日数の上限（#4723）: 上限が無いと、遡る起点の日付が Invalid Date になり後追いが壊れるため。1年より前の日報を後から書かせる理由は無い
const MAX_REPORT_LOOKBACK_DAYS = 365;

// 「HH:MM または off」の環境変数。未設定なら既定、off なら null、読めなければ注意を足して既定
export function readTimeOfDayEnv(
  env: NodeJS.ProcessEnv,
  name: string,
  defaultAt: string,
  notes: string[],
): TimeOfDay | null {
  const raw = placedEnvValue(env, name);
  if (raw === null) return parseTimeOfDay(defaultAt);
  if (isEnvOffSpelling(raw)) return null;
  const parsed = parseTimeOfDay(raw);
  if (parsed === null) {
    notes.push(`${name}="${raw}" は HH:MM として読めないので既定 ${defaultAt} を使う`);
    return parseTimeOfDay(defaultAt);
  }
  return parsed;
}

export function readScheduleConfig(env: NodeJS.ProcessEnv = process.env): ScheduleConfig {
  const notes: string[] = [];

  const dailyReportAt = readTimeOfDayEnv(
    env,
    'ALTEROID_DAILY_REPORT_AT',
    DEFAULT_DAILY_REPORT_AT,
    notes,
  );
  const memoryTidyAt = readTimeOfDayEnv(
    env,
    'ALTEROID_MEMORY_TIDY_AT',
    DEFAULT_MEMORY_TIDY_AT,
    notes,
  );
  const taskTidyAt = readTimeOfDayEnv(env, 'ALTEROID_TASK_TIDY_AT', DEFAULT_TASK_TIDY_AT, notes);

  // 上限はクローンの道具の `every` と揃える（#4723）: 上限が無いと次の発火時刻が Invalid Date になり、tick が約1ms周期で連射されるため。
  // 整数でない値は起動側（`selfInitiativeEntry`）が切り捨てる: 黙って別の周期で動かさず、実際に使う値を言う。
  const initiative = readEveryMinutes(env, 'ALTEROID_INITIATIVE_EVERY', {
    defaultMinutes: DEFAULT_INITIATIVE_EVERY_MINUTES,
    minMinutes: MIN_INITIATIVE_EVERY_MINUTES,
    max: { minutes: SCHEDULE_EVERY_MINUTES_MAX, text: `${SCHEDULE_EVERY_MINUTES_MAX} 分（1年）` },
    noteNonInteger: true,
  });
  notes.push(...initiative.notes);
  const initiativeEveryMinutes = initiative.everyMinutes;

  const reportLookbackDays = readNumberEnv(env['ALTEROID_REPORT_LOOKBACK_DAYS'], {
    fallback: DEFAULT_REPORT_LOOKBACK_DAYS,
    min: 0,
    max: MAX_REPORT_LOOKBACK_DAYS,
    floor: true,
    onProblem: (problem, raw) => {
      // 下限（負）の側は「読めない」と同じ文: 上限の側だけ別の文で言う
      const overMax = problem === 'out-of-range' && Number(raw) > MAX_REPORT_LOOKBACK_DAYS;
      notes.push(
        overMax
          ? `ALTEROID_REPORT_LOOKBACK_DAYS="${raw}" は上限 ${MAX_REPORT_LOOKBACK_DAYS} 日を超えているので既定 ${DEFAULT_REPORT_LOOKBACK_DAYS} を使う`
          : `ALTEROID_REPORT_LOOKBACK_DAYS="${raw}" は日数として読めないので既定 ${DEFAULT_REPORT_LOOKBACK_DAYS} を使う`,
      );
    },
  });

  return {
    dailyReportAt,
    initiativeEveryMinutes,
    memoryTidyAt,
    taskTidyAt,
    reportLookbackDays,
    notes,
  };
}

export function buildSchedule(config: ScheduleConfig): ScheduleEntry[] {
  const entries: ScheduleEntry[] = [];
  if (config.dailyReportAt !== null) {
    entries.push(dailyReportEntry({ at: config.dailyReportAt }));
  }
  if (config.initiativeEveryMinutes !== null) {
    entries.push(selfInitiativeEntry({ everyMinutes: config.initiativeEveryMinutes }));
  }
  if (config.memoryTidyAt !== null) {
    entries.push(memoryTidyEntry({ at: config.memoryTidyAt }));
  }
  if (config.taskTidyAt !== null) {
    entries.push(taskTidyEntry({ at: config.taskTidyAt }));
  }
  return entries;
}
