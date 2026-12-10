import {
  DAILY_REPORT_KIND,
  MEMORY_TIDY_KIND,
  RESERVED_SCHEDULE_KIND_ENV_KEYS,
  SELF_INITIATIVE_KIND,
  TASK_TIDY_KIND,
  type ReservedScheduleKind,
} from '@alteroid/core';
import { describe, expect, it } from 'vitest';

import {
  DEFAULT_INITIATIVE_EVERY_MINUTES,
  DEFAULT_REPORT_LOOKBACK_DAYS,
  DEFAULT_TASK_TIDY_AT,
  MIN_INITIATIVE_EVERY_MINUTES,
  buildSchedule,
  readScheduleConfig,
} from './schedule.js';

describe('定期ジョブの設定', () => {
  // `toEqual` を `toContain` へ緩めない: 緩めると、順序が変わっても増えても落ちなくなるため。
  it('何も設定しなくても日報・発意 tick・記憶の棚卸しが仕込まれる', () => {
    const config = readScheduleConfig({});

    expect(config.dailyReportAt).toEqual({ hour: 22, minute: 0 });
    expect(config.initiativeEveryMinutes).toBe(DEFAULT_INITIATIVE_EVERY_MINUTES);
    expect(config.memoryTidyAt).toEqual({ hour: 3, minute: 0 });
    expect(config.taskTidyAt).toEqual({ hour: 4, minute: 0 });
    expect(config.notes).toEqual([]);
    expect(buildSchedule(config).map((entry) => entry.kind)).toEqual([
      DAILY_REPORT_KIND,
      SELF_INITIATIVE_KIND,
      MEMORY_TIDY_KIND,
      TASK_TIDY_KIND,
    ]);
  });

  it('待ち行列の棚卸し（task_tidy）は既定 04:00。off で外れ、読めない値は既定へ落として知らせる', () => {
    expect(DEFAULT_TASK_TIDY_AT).toBe('04:00');
    expect(readScheduleConfig({ ALTEROID_TASK_TIDY_AT: '05:30' }).taskTidyAt).toEqual({
      hour: 5,
      minute: 30,
    });

    const off = readScheduleConfig({ ALTEROID_TASK_TIDY_AT: 'off' });
    expect(off.taskTidyAt).toBeNull();
    expect(buildSchedule(off).map((entry) => entry.kind)).toEqual([
      DAILY_REPORT_KIND,
      SELF_INITIATIVE_KIND,
      MEMORY_TIDY_KIND,
    ]);

    const broken = readScheduleConfig({ ALTEROID_TASK_TIDY_AT: 'よる' });
    expect(broken.taskTidyAt).toEqual({ hour: 4, minute: 0 });
    expect(broken.notes).toHaveLength(1);
    expect(broken.notes[0]).toContain('ALTEROID_TASK_TIDY_AT');
  });

  it('棚卸しの既定時刻は日報の既定時刻と重ならない', () => {
    const config = readScheduleConfig({});
    expect(config.memoryTidyAt).not.toEqual(config.dailyReportAt);
  });

  it('締め時刻と間隔は人間が変えられる', () => {
    const config = readScheduleConfig({
      ALTEROID_DAILY_REPORT_AT: '07:30',
      ALTEROID_INITIATIVE_EVERY: '15',
      ALTEROID_REPORT_LOOKBACK_DAYS: '7',
    });

    expect(config.dailyReportAt).toEqual({ hour: 7, minute: 30 });
    expect(config.initiativeEveryMinutes).toBe(15);
    expect(config.reportLookbackDays).toBe(7);
    expect(config.notes).toEqual([]);
  });

  it('off で外せる（方針は設定で開けられなければならない、の裏返し）', () => {
    const config = readScheduleConfig({
      ALTEROID_DAILY_REPORT_AT: 'off',
      ALTEROID_INITIATIVE_EVERY: 'off',
      ALTEROID_MEMORY_TIDY_AT: 'off',
      ALTEROID_TASK_TIDY_AT: 'off',
    });

    expect(config.dailyReportAt).toBeNull();
    expect(config.initiativeEveryMinutes).toBeNull();
    expect(config.memoryTidyAt).toBeNull();
    expect(config.taskTidyAt).toBeNull();
    expect(buildSchedule(config)).toEqual([]);
  });

  it('棚卸しだけを off にしても、日報と発意 tick は残る', () => {
    const config = readScheduleConfig({ ALTEROID_MEMORY_TIDY_AT: 'off' });

    expect(config.memoryTidyAt).toBeNull();
    expect(buildSchedule(config).map((entry) => entry.kind)).toEqual([
      DAILY_REPORT_KIND,
      SELF_INITIATIVE_KIND,
      TASK_TIDY_KIND,
    ]);
  });

  it('棚卸しの時刻も人間が変えられる。読めない値は既定へ落として知らせる', () => {
    expect(readScheduleConfig({ ALTEROID_MEMORY_TIDY_AT: '05:30' }).memoryTidyAt).toEqual({
      hour: 5,
      minute: 30,
    });

    const broken = readScheduleConfig({ ALTEROID_MEMORY_TIDY_AT: 'よる' });
    expect(broken.memoryTidyAt).toEqual({ hour: 3, minute: 0 });
    expect(broken.notes).toHaveLength(1);
    expect(broken.notes[0]).toContain('ALTEROID_MEMORY_TIDY_AT');
  });

  it('読めない値は黙って無視せず、既定へ落として人間に知らせる', () => {
    const config = readScheduleConfig({
      ALTEROID_DAILY_REPORT_AT: 'あさ',
      ALTEROID_INITIATIVE_EVERY: '-3',
    });

    expect(config.dailyReportAt).toEqual({ hour: 22, minute: 0 });
    expect(config.initiativeEveryMinutes).toBe(DEFAULT_INITIATIVE_EVERY_MINUTES);
    expect(config.notes).toHaveLength(2);
  });

  it('自発の起動の周期は、下限（1分）未満なら notes へ落として既定へ倒す。下限ちょうどと小数は採用する（#4014）', () => {
    const read = (raw: string) => readScheduleConfig({ ALTEROID_INITIATIVE_EVERY: raw });
    expect(MIN_INITIATIVE_EVERY_MINUTES).toBe(1);
    for (const ok of ['1', '1.5']) {
      expect(read(ok).initiativeEveryMinutes).toBe(Number(ok));
    }
    expect(read('1').notes).toEqual([]);
    expect(read('2').notes).toEqual([]);
    // 整数でない値は、起動側が切り捨てる値を notes で言う（黙って別の周期にしない）。
    expect(read('1.5').notes).toEqual([
      'ALTEROID_INITIATIVE_EVERY="1.5" は整数でないので 1 分として扱う',
    ]);
    expect(read('59.9').notes).toEqual([
      'ALTEROID_INITIATIVE_EVERY="59.9" は整数でないので 59 分として扱う',
    ]);
    for (const low of ['0.00001', '0.999999', '-5', 'soon']) {
      const config = read(low);
      expect(config.initiativeEveryMinutes).toBe(DEFAULT_INITIATIVE_EVERY_MINUTES);
      expect(config.notes).toHaveLength(1);
      expect(config.notes[0]).toContain(`"${low}"`);
    }
    expect(read('0.00001').notes[0]).toBe(
      'ALTEROID_INITIATIVE_EVERY="0.00001" は下限 1 分を下回っているので既定 55 を使う',
    );
    expect(read('0').initiativeEveryMinutes).toBeNull();
    expect(read('0').notes).toEqual([]);
  });

  it('空文字は「未指定」として扱う（CLI 側の解釈と揃える）', () => {
    const config = readScheduleConfig({ ALTEROID_DAILY_REPORT_AT: '  ' });
    expect(config.dailyReportAt).toEqual({ hour: 22, minute: 0 });
    expect(config.notes).toEqual([]);
  });
});

describe('予約 kind → 環境変数の対応が、実在する口を指している', () => {
  const PROBE: Readonly<Record<ReservedScheduleKind, string>> = {
    [DAILY_REPORT_KIND]: '05:30',
    [SELF_INITIATIVE_KIND]: '7',
    [MEMORY_TIDY_KIND]: '01:15',
    [TASK_TIDY_KIND]: '02:45',
  };

  it('表の全行について、その環境変数を置くと readScheduleConfig の答えが動く', () => {
    const base = readScheduleConfig({});
    for (const [kind, envKey] of Object.entries(RESERVED_SCHEDULE_KIND_ENV_KEYS)) {
      const probe = PROBE[kind as ReservedScheduleKind];
      const config = readScheduleConfig({ [envKey]: probe });
      expect(config.notes, `${envKey}="${probe}" が読めない値として弾かれた`).toEqual([]);
      expect(
        JSON.stringify(config),
        `【赤の意味】${kind} に対応づけた ${envKey} を置いても readScheduleConfig の答えが` +
          '1バイトも動かない。この環境変数は実在しないか、もう読まれていない——' +
          'RESERVED_SCHEDULE_KIND_ENV_KEYS（packages/core/src/schedule.ts）の行が嘘になっている',
      ).not.toBe(JSON.stringify(base));
    }
  });

  it('表に載っている環境変数の名前が、この repo の読み手と一致している', () => {
    for (const [, envKey] of Object.entries(RESERVED_SCHEDULE_KIND_ENV_KEYS)) {
      const config = readScheduleConfig({ [envKey]: 'よめない' });
      expect(config.notes.join('\n'), `${envKey} を置いても注記に名前が出ない`).toContain(envKey);
    }
  });

  it('kind と環境変数が取り違えられていない（動く欄が kind ごとに違う）', () => {
    const daily = readScheduleConfig({
      [RESERVED_SCHEDULE_KIND_ENV_KEYS[DAILY_REPORT_KIND]]: '05:30',
    });
    expect(daily.dailyReportAt).toEqual({ hour: 5, minute: 30 });
    expect(daily.memoryTidyAt).toEqual({ hour: 3, minute: 0 });

    const tidy = readScheduleConfig({
      [RESERVED_SCHEDULE_KIND_ENV_KEYS[MEMORY_TIDY_KIND]]: '01:15',
    });
    expect(tidy.memoryTidyAt).toEqual({ hour: 1, minute: 15 });
    expect(tidy.dailyReportAt).toEqual({ hour: 22, minute: 0 });
    expect(tidy.taskTidyAt).toEqual({ hour: 4, minute: 0 });

    const taskTidy = readScheduleConfig({
      [RESERVED_SCHEDULE_KIND_ENV_KEYS[TASK_TIDY_KIND]]: '02:45',
    });
    expect(taskTidy.taskTidyAt).toEqual({ hour: 2, minute: 45 });
    expect(taskTidy.memoryTidyAt).toEqual({ hour: 3, minute: 0 });

    const initiative = readScheduleConfig({
      [RESERVED_SCHEDULE_KIND_ENV_KEYS[SELF_INITIATIVE_KIND]]: '7',
    });
    expect(initiative.initiativeEveryMinutes).toBe(7);
    expect(initiative.dailyReportAt).toEqual({ hour: 22, minute: 0 });
  });
});

describe('readScheduleConfig — 上限を超える値は既定へ倒す（#4723）', () => {
  it('⭐ ALTEROID_INITIATIVE_EVERY が1年（525600 分）を超えたら、既定へ倒して note に残す（Invalid Date で tick が連射されないように）', () => {
    const config = readScheduleConfig({ ALTEROID_INITIATIVE_EVERY: '1e12' });
    expect(config.initiativeEveryMinutes).toBe(DEFAULT_INITIATIVE_EVERY_MINUTES);
    expect(config.notes.join('\n')).toContain('ALTEROID_INITIATIVE_EVERY="1e12"');
  });

  it('ALTEROID_INITIATIVE_EVERY のちょうど1年は受け、1分でも超えたら既定へ倒す', () => {
    expect(readScheduleConfig({ ALTEROID_INITIATIVE_EVERY: '525600' }).initiativeEveryMinutes).toBe(
      525_600,
    );
    expect(readScheduleConfig({ ALTEROID_INITIATIVE_EVERY: '525601' }).initiativeEveryMinutes).toBe(
      DEFAULT_INITIATIVE_EVERY_MINUTES,
    );
  });

  it('⭐ ALTEROID_REPORT_LOOKBACK_DAYS が上限を超えたら、既定へ倒して note に残す（日付が Invalid Date にならないように）', () => {
    const config = readScheduleConfig({ ALTEROID_REPORT_LOOKBACK_DAYS: '1e9' });
    expect(config.reportLookbackDays).toBe(DEFAULT_REPORT_LOOKBACK_DAYS);
    expect(config.notes.join('\n')).toContain('ALTEROID_REPORT_LOOKBACK_DAYS="1e9"');
    expect(readScheduleConfig({ ALTEROID_REPORT_LOOKBACK_DAYS: '365' }).reportLookbackDays).toBe(
      365,
    );
  });
});

describe('readScheduleConfig — ALTEROID_REPORT_LOOKBACK_DAYS（注意文の全文・既定・範囲・丸めを固定する）', () => {
  const KEY = 'ALTEROID_REPORT_LOOKBACK_DAYS';
  const read = (raw: string | undefined) => {
    const config = readScheduleConfig(raw === undefined ? {} : { [KEY]: raw });
    return { days: config.reportLookbackDays, notes: config.notes };
  };
  const unreadable = (raw: string) =>
    `${KEY}="${raw}" は日数として読めないので既定 ${DEFAULT_REPORT_LOOKBACK_DAYS} を使う`;

  it('未設定・空・空白だけは、知らせずに既定', () => {
    for (const raw of [undefined, '', '  ']) {
      expect(read(raw)).toEqual({ days: DEFAULT_REPORT_LOOKBACK_DAYS, notes: [] });
    }
  });

  it('読めない値と負の値は、日数として読めないと言って既定へ', () => {
    for (const raw of ['abc', '-1', '-0.5', 'NaN', 'Infinity', '-Infinity']) {
      expect(read(raw), raw).toEqual({
        days: DEFAULT_REPORT_LOOKBACK_DAYS,
        notes: [unreadable(raw)],
      });
    }
    expect(read('  abc  ').notes).toEqual([unreadable('abc')]);
  });

  it('上限（365）を超える値は、上限の断りつきで既定へ', () => {
    expect(read('365.5')).toEqual({
      days: DEFAULT_REPORT_LOOKBACK_DAYS,
      notes: [
        `${KEY}="365.5" は上限 365 日を超えているので既定 ${DEFAULT_REPORT_LOOKBACK_DAYS} を使う`,
      ],
    });
  });

  it('0 と上限ちょうどは採り、小数は切り捨て、知らせない（前後の空白は無視）', () => {
    expect(read('0')).toEqual({ days: 0, notes: [] });
    expect(read('365')).toEqual({ days: 365, notes: [] });
    expect(read('1.9')).toEqual({ days: 1, notes: [] });
    expect(read('0.9')).toEqual({ days: 0, notes: [] });
    expect(read(' 7 ')).toEqual({ days: 7, notes: [] });
  });
});
