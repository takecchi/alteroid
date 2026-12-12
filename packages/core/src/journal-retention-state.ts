import { journalRetentionClassLabel } from './journal-retention-format.js';
import {
  JOURNAL_RETENTION_CLASSES,
  JOURNAL_RETENTION_SPECS,
  type JournalRetentionClass,
} from './journal-retention.js';
import type { JournalEntry, JournalEntryType } from './schema.js';
import type { JournalStore } from './store.js';

/**
 * 区分ごとの「ここまで消した」。日誌の中の `journal_retention` の done の行から作る（表は持たない）。
 * 読み手（journal_read・GET /journal・approval_trace・診断）が「保持期間で消した」と「記録が無い」を別の文で言うための材料。
 */
export interface JournalRetentionClassState {
  class: JournalRetentionClass;
  /** 最新の done の行の日数。0 は「消さない設定」 */
  days: number;
  /** 最新の done の行の走り方 */
  mode: 'dry' | 'on';
  /** 最新の done の行の時刻 */
  lastRunAt: string;
  /** on の done の行の `newestDeletedAt` の最大。この時刻以前の対象は消した。1行も消していなければ `null` */
  deletedThroughAt: string | null;
  /** 読めた範囲の on の done の行の `deleted` の合計（`truncated` が真なら、それより多い） */
  totalDeleted: number;
  /** 最新の done の行で、`before` より古い対象がもう残っていない */
  complete: boolean;
}

export interface JournalRetentionState {
  /** 区分の順。done の行が1つも無い区分は含めない */
  classes: JournalRetentionClassState[];
  /** 走査の上限で打ち切った（古い走行の `deletedThroughAt` / `totalDeleted` を見落としているかもしれない） */
  truncated: boolean;
}

type RetentionEntry = Extract<JournalEntry, { type: 'journal_retention' }>;

/**
 * `journal_retention` の行（新しい順）から状態を作る純関数。done 以外の行は読まない。
 * `deletedThroughAt` を最大で取る理由: 後の走行が何も消さなかった日（`newestDeletedAt: null`）に、それまでの「ここまで消した」を忘れないため。
 */
export function buildJournalRetentionState(
  rowsNewestFirst: readonly RetentionEntry[],
  truncated = false,
): JournalRetentionState {
  const found = new Map<JournalRetentionClass, JournalRetentionClassState>();
  for (const row of rowsNewestFirst) {
    if (row.phase !== 'done') continue;
    for (const item of row.classes) {
      const current = found.get(item.class);
      if (current === undefined) {
        found.set(item.class, {
          class: item.class,
          days: item.days,
          mode: row.mode,
          lastRunAt: row.at,
          deletedThroughAt: null,
          totalDeleted: 0,
          complete: item.complete,
        });
      }
      if (row.mode !== 'on') continue;
      const state = found.get(item.class)!;
      state.totalDeleted += item.deleted;
      const newest = item.newestDeletedAt;
      if (
        newest !== null &&
        (state.deletedThroughAt === null || Date.parse(newest) > Date.parse(state.deletedThroughAt))
      ) {
        state.deletedThroughAt = newest;
      }
    }
  }
  return {
    classes: JOURNAL_RETENTION_CLASSES.flatMap((cls) => {
      const state = found.get(cls);
      return state === undefined ? [] : [state];
    }),
    truncated,
  };
}

// 走査の上限: 1日に 1〜2 行（plan は件数のまとめで大きい）。全履歴を毎回読まないための歯止めで、超えたら `truncated` を立てる。
export const JOURNAL_RETENTION_STATE_SCAN_ROWS = 120;
const SCAN_PAGE = 40;

/**
 * 日誌から最新の走行を新しい順に読み、状態を作る。
 * 全区分の「ここまで消した」が見つかれば、それより古い行は読まない（on の走行は後ろの走行ほど新しい範囲を消すので、最新の非 null が最大）。
 */
export async function readJournalRetentionState(
  journal: Pick<JournalStore, 'listPage'>,
): Promise<JournalRetentionState> {
  const rows: RetentionEntry[] = [];
  let after: { id: string; at: string } | undefined;
  for (;;) {
    const page = await journal.listPage({
      types: ['journal_retention'],
      order: 'desc',
      limit: SCAN_PAGE,
      ...(after === undefined ? {} : { after }),
    });
    for (const entry of page.entries) {
      if (entry.type === 'journal_retention') rows.push(entry);
    }
    const state = buildJournalRetentionState(rows);
    if (
      state.classes.length === JOURNAL_RETENTION_CLASSES.length &&
      state.classes.every((item) => item.deletedThroughAt !== null)
    ) {
      return state;
    }
    if (page.next === null) return state;
    if (rows.length >= JOURNAL_RETENTION_STATE_SCAN_ROWS) {
      return buildJournalRetentionState(rows, true);
    }
    after = page.next;
  }
}

export interface JournalRetentionReadWindow {
  /** 頼まれた種別。未指定（または空）なら全種別 */
  types?: readonly JournalEntryType[] | undefined;
  /** 頼まれた窓の始点（ISO） */
  since?: string | undefined;
  /** 並び順。(b) の「読み切った」が古い側の端を指すのは `desc` のときだけ */
  order?: 'asc' | 'desc' | undefined;
  /** 返したページの後ろに続きが在る（`next` が `null` でない）。語の検索で探し切れていないときも真にする */
  hasMore: boolean;
  /** 返した行のうち、いちばん古い時刻。0件なら `null` */
  oldestReturnedAt: string | null;
}

/** 返した行のいちばん古い時刻（並び順によらず最小）。0件なら `null` */
export function oldestReturnedAtOf(entries: readonly { at: string }[]): string | null {
  let oldest: string | null = null;
  for (const entry of entries) {
    if (oldest === null || Date.parse(entry.at) < Date.parse(oldest)) oldest = entry.at;
  }
  return oldest;
}

export interface JournalRetentionTouched {
  class: JournalRetentionClass;
  /** その区分が消す行の種別 */
  types: readonly JournalEntryType[];
  days: number;
  deletedThroughAt: string;
}

/**
 * 実際に読んだ範囲が、消した範囲（区分ごとの `deletedThroughAt` 以前）にかかる区分。消していない区分・種別が重ならない区分は出さない。
 * journal_read と GET /journal の両方がこの1本を通る（注記を付ける条件を2箇所に書かない）。
 *
 * 「since が無い」を「いちばん古い側まで頼んだ」と見なさない: 新しい側の20件だけを読む普通の呼びにまで毎回注記が付くため。
 * - since が明示されていれば、窓の始点が消した範囲にかかるか（since ≦ deletedThroughAt）だけで決める。窓が消した範囲より後ろなら、読み切っても付けない。
 * - since が無ければ、(b) desc で読み切った（古い側の端まで読んだ。0件を含む）か、(c) 返した行のいちばん古い時刻が消した範囲の中のときだけ付ける。
 *   (b) を desc に限るのは、asc の続きのページが読み切っても古い側には触れていないため（asc の先頭ページは (c) で付く）。
 */
export function journalRetentionTouched(
  state: JournalRetentionState,
  window: JournalRetentionReadWindow,
): JournalRetentionTouched[] {
  const requested = window.types === undefined || window.types.length === 0 ? null : window.types;
  const oldestMs =
    window.oldestReturnedAt === null ? Number.NaN : Date.parse(window.oldestReturnedAt);
  const readToOldestEnd = window.order !== 'asc' && !window.hasMore;
  const touched: JournalRetentionTouched[] = [];
  for (const item of state.classes) {
    if (item.deletedThroughAt === null) continue;
    const spec = JOURNAL_RETENTION_SPECS[item.class];
    if (requested !== null && !spec.types.some((type) => requested.includes(type))) continue;
    const throughMs = Date.parse(item.deletedThroughAt);
    const reached =
      window.since !== undefined
        ? Date.parse(window.since) <= throughMs
        : readToOldestEnd || oldestMs <= throughMs;
    if (!reached) continue;
    touched.push({
      class: item.class,
      types: spec.types,
      days: item.days,
      deletedThroughAt: item.deletedThroughAt,
    });
  }
  return touched;
}

/**
 * 「保持期間で消した」の1文。地平の注記（日誌の最古がここ。それより前は判定できない）とは別の文にする:
 * あちらは「日誌がそこまで遡れない」、こちらは「器の保持期間の掃除が消した」で、読み手の次の一手が違う。
 */
export function describeJournalRetentionNote(touched: JournalRetentionTouched): string {
  return (
    `${journalRetentionClassLabel(touched.class)}（${touched.types.join('・')}）は保持期間（${touched.days} 日）の掃除で、` +
    `${touched.deletedThroughAt} 以前を消した。この範囲に行が見えないのは、記録が無かったのではなく消したため。`
  );
}
