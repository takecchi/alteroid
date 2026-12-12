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
  stoppedBy?: 'max_rows' | 'time_budget' | undefined;
  error?: string | undefined;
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
  const stopped = entry.stoppedBy === undefined ? '' : `。${STOPPED_BY_LABEL[entry.stoppedBy]}`;
  const failed = entry.error === undefined ? '' : `。失敗: ${entry.error}`;
  return `${head}: ${parts.length === 0 ? '区分なし' : parts.join(' / ')}${stopped}${failed}`;
}
