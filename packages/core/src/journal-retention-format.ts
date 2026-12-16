import { describeRecordExclusions } from './record-retention.js';

// 型だけの最小の形（`JournalRetentionEntryLike`）で受ける: web・CLI が core の本体（zod など）を引き込まずに、日誌の1行表示を同じ文にするため。
// `schema.ts` の `_AssertJournalRetentionMatchesLikeType` が、日誌の行がこの形を満たすことを縛る。
export interface JournalRetentionEntryLike {
  mode: 'dry' | 'on';
  phase: 'plan' | 'done';
  classes: readonly {
    class: string;
    days: number;
    skipped?: 'disabled' | undefined;
    target: { count: number; capped: boolean };
    remaining: { count: number; capped: boolean };
    deleted: number;
    complete: boolean;
  }[];
  records?:
    | {
        archive: RetentionRecordKindLike;
        sessionEntries: RetentionRecordKindLike;
      }
    | undefined;
  stoppedBy?: 'max_rows' | 'time_budget' | undefined;
  error?: string | undefined;
}

/** 退避・委譲の生ログの保持の結果の、文にするのに要る部分。 */
export interface RetentionRecordKindLike {
  days: number;
  skipped?: 'disabled' | 'unsupported' | undefined;
  target: { count: number; bytes: number };
  deferred: number;
  deleted: { count: number; bytes: number };
  excluded: Readonly<Record<string, number>>;
}

const RECORD_KIND_LABEL = { archive: '退避', sessionEntries: '委譲の生ログ' } as const;

function bytesLabel(bytes: number): string {
  if (bytes >= 1024 * 1024 * 1024) return `${(bytes / 1024 / 1024 / 1024).toFixed(1)}GB`;
  if (bytes >= 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)}MB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)}KB`;
  return `${bytes}B`;
}

function summarizeRecordKind(
  kind: keyof typeof RECORD_KIND_LABEL,
  item: RetentionRecordKindLike,
  consumed: boolean,
): string {
  const label = RECORD_KIND_LABEL[kind];
  if (item.skipped === 'disabled') return `${label} 消さない設定（0日）`;
  if (item.skipped === 'unsupported') return `${label} この構成には無い`;
  const body = consumed
    ? `${item.deleted.count}件（${bytesLabel(item.deleted.bytes)}）を消した`
    : `対象 ${item.target.count}件（${bytesLabel(item.target.bytes)}）`;
  const deferred = item.deferred > 0 ? `・上限で翌日以降に回す ${item.deferred}件` : '';
  const excluded = describeRecordExclusions(item.excluded);
  return `${label}（${item.days}日） ${body}${deferred}${excluded === '' ? '' : `・除外 ${excluded}`}`;
}

const CLASS_LABEL: Readonly<Record<string, string>> = {
  metrics: '計測',
  system_events: '器の自己診断',
  tool_use: '道具の使用',
};

/** 区分の人向けの呼び名（読み手の「保持期間で消した」の文が使う）。知らない区分は名前のまま。 */
export function journalRetentionClassLabel(cls: string): string {
  return CLASS_LABEL[cls] ?? cls;
}

/** `GET /journal/retention` の応答の、文にするのに要る部分の形（型だけ。生成 spec の応答がそのまま入る）。 */
export interface JournalRetentionReadoutLike {
  config: {
    mode: 'on' | 'dry' | 'off';
    days: Readonly<Record<string, number>>;
    at: string | null;
    maxRows: number;
  };
  classes: readonly {
    class: string;
    lastRun: {
      mode: 'dry' | 'on';
      at: string;
      skipped: boolean;
      target: { count: number; capped: boolean };
      remaining: { count: number; capped: boolean };
      oldestAt: string | null;
      deleted: number;
      complete: boolean;
      stoppedBy: 'max_rows' | 'time_budget' | null;
      error: string | null;
    } | null;
    deletedThroughAt: string | null;
  }[];
  lastRunAt: string | null;
  nextRunAt: string | null;
  truncated: boolean;
}

const MODE_LABEL = {
  on: '消す',
  dry: 'dry（数えるだけ。何も消していない）',
  off: 'off（走らせない）',
} as const;

function daysLabel(days: number): string {
  return days === 0 ? '消さない' : `${days}日`;
}

/**
 * Web の帯の1行。取得に失敗したときの文は呼び側が持つ（ここは読めた応答だけを文にする）。
 * 例: `保持: 消す／計測 30日・器の自己診断 30日・道具の使用 14日／最後の走行 2026-12-12T20:00:00.000Z`
 */
export function describeJournalRetentionBand(readout: JournalRetentionReadoutLike): string {
  const days = readout.classes
    .map(
      (item) =>
        `${CLASS_LABEL[item.class] ?? item.class} ${daysLabel(readout.config.days[item.class] ?? 0)}`,
    )
    .join('・');
  const deleted = readout.classes
    .filter((item) => item.deletedThroughAt !== null)
    .map(
      (item) =>
        `${CLASS_LABEL[item.class] ?? item.class}は ${item.deletedThroughAt ?? ''} 以前を消した`,
    );
  const parts = [
    `保持: ${MODE_LABEL[readout.config.mode]}`,
    days,
    `最後の走行 ${readout.lastRunAt ?? 'まだ無い'}`,
    ...deleted,
  ];
  if (readout.truncated) parts.push('（古い走行は読み切れていない）');
  return parts.join('／');
}

/** CLI の本文。区分ごとに1〜2行。「以上」の印と、dry は数えただけであることを落とさない。 */
export function describeJournalRetentionLines(readout: JournalRetentionReadoutLike): string[] {
  const { config } = readout;
  const lines = [
    `日誌の保持期間: ${MODE_LABEL[config.mode]}`,
    `設定: 走行 ${config.at ?? '（走らせない）'}・1回の上限 ${config.maxRows}行（環境変数 ALTEROID_JOURNAL_RETENTION* で変える）`,
    `最後の走行: ${readout.lastRunAt ?? 'まだ無い'} / 次の走行: ${readout.nextRunAt ?? 'なし（off）'}`,
  ];
  for (const item of readout.classes) {
    const label = CLASS_LABEL[item.class] ?? item.class;
    const days = daysLabel(config.days[item.class] ?? 0);
    const run = item.lastRun;
    if (run === null) {
      lines.push(`${label}（${days}）: 走行の記録が無い`);
    } else if (run.skipped) {
      lines.push(`${label}（${days}）: 消さない設定（0日）。数えも消しもしていない`);
    } else {
      const counted = `対象 ${countLabel(run.target)}・残り ${countLabel(run.remaining)}`;
      const body =
        run.mode === 'dry'
          ? `${counted}（数えただけで消していない）`
          : `${run.deleted}件を消した・${counted}${run.complete ? '' : '（まだ古い行が残る）'}`;
      lines.push(`${label}（${days}）: ${body}`);
      const extra = [
        run.oldestAt === null ? null : `残っている最も古い行 ${run.oldestAt}`,
        run.stoppedBy === null ? null : STOPPED_BY_LABEL[run.stoppedBy],
        run.error === null ? null : `失敗: ${run.error}`,
      ].filter((part): part is string => part !== null);
      if (extra.length > 0) lines.push(`  ${extra.join('。')}`);
    }
    if (item.deletedThroughAt !== null) {
      lines.push(`  ${item.deletedThroughAt} 以前の対象は消した`);
    }
  }
  if (readout.truncated) {
    lines.push(
      '古い走行は走査の上限で読み切れていない（消したことがあるのに、上で「消していない」と出ている区分があるかもしれない）',
    );
  }
  return lines;
}

const STOPPED_BY_LABEL = {
  max_rows: '1回の上限の行数に達して止めた',
  time_budget: '1回の時間の上限に達して止めた',
} as const;

function countLabel(count: { count: number; capped: boolean }): string {
  return `${count.count}件${count.capped ? '以上' : ''}`;
}

/** 日誌の1行表示。例: `保持（dry）: 計測 対象 120件以上・残り 40件 / 道具の使用 消さない設定` */
export function summarizeJournalRetention(entry: JournalRetentionEntryLike): string {
  const head =
    entry.mode === 'dry'
      ? '保持（dry・消していない）'
      : entry.phase === 'plan'
        ? '保持（消す前の記録）'
        : '保持（消した）';
  const parts = entry.classes.map((item) => {
    const label = CLASS_LABEL[item.class] ?? item.class;
    if (item.skipped === 'disabled') return `${label} 消さない設定（0日）`;
    const body =
      entry.mode === 'on' && entry.phase === 'done'
        ? `${item.deleted}件を消した・残り ${countLabel(item.remaining)}${item.complete ? '' : '（まだ古い行が残る）'}`
        : `対象 ${countLabel(item.target)}・残り ${countLabel(item.remaining)}`;
    return `${label} ${body}`;
  });
  const consumed = entry.mode === 'on' && entry.phase === 'done';
  if (entry.records !== undefined) {
    parts.push(
      summarizeRecordKind('archive', entry.records.archive, consumed),
      summarizeRecordKind('sessionEntries', entry.records.sessionEntries, consumed),
    );
  }
  const stopped = entry.stoppedBy === undefined ? '' : `。${STOPPED_BY_LABEL[entry.stoppedBy]}`;
  const failed = entry.error === undefined ? '' : `。失敗: ${entry.error}`;
  return `${head}: ${parts.length === 0 ? '区分なし' : parts.join(' / ')}${stopped}${failed}`;
}
