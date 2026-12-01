import { excerptLine, renderListing } from './excerpt.js';
import type { JournalEntry, Task } from './schema.js';
import type { JournalStore } from './store.js';
import { taskStatusChangeHead } from './task-tools.js';
import {
  judgeWaitingCounterpart,
  type WaitingCounterpartLedger,
} from './task-waiting-counterpart.js';
import { NAMELESS_WAITING_MARK } from './task-waiting-mark.js';

// 発意 tick の入力の「待ち行列の先頭」に足す、待つ相手の居ない waiting の名指し。器は状態を動かさない（戻す・押す・閉じるはクローンが決める）。
// 24 時間のしきい値（`BACKLOG_WAITING_STALE_MS`）は掛けない: 古さで雑音を減らす線は、結び付かない waiting を隠す側に倒れる（#6888）。
// 件数は全件で数え、行は文字数の予算で締める（件数だけで締めない。`listing-and-detail`）。

/** 日誌から理由を引く先頭の件数。予算に入らない行の分まで日誌を読まない。 */
export const NAMELESS_WAITING_REASON_LOOKUP_LIMIT = 5;
export const NAMELESS_WAITING_BUDGET = 1_200;
const NAMELESS_WAITING_TITLE_EXCERPT = 80;
const NAMELESS_WAITING_REASON_EXCERPT = 160;
// task id で絞った decision の新しい側から、waiting への遷移の行を探す幅。task を触った行（足す・並べる・状態を変える）が数件混ざる程度で足りる
const NAMELESS_WAITING_JOURNAL_SCAN = 20;

type ReasonLookup =
  { kind: 'found'; at: string; decision: string } | { kind: 'absent' } | { kind: 'unreadable' };

interface NamelessWaitingRow {
  id: string;
  title: string;
  updatedAt: string;
  /** 日誌を引いた先頭の数件だけ持つ（残りは引かない） */
  reason: ReasonLookup | undefined;
}

export interface NamelessWaitingView {
  /** 待つ相手が居ないと分かった waiting。並びは task の並びのまま（全件。件数はここから数える） */
  rows: NamelessWaitingRow[];
  /** 台帳を読み切れず、居るとも居ないとも言えない waiting の件数（名指ししない） */
  undetermined: number;
}

// decision の文は解釈しない。「waiting への遷移の行」かだけを、`taskStatusChangeEntry` が書く見出しで見分ける
function isWaitingTransitionDecision(taskId: string, decision: string): boolean {
  const head = taskStatusChangeHead(taskId);
  if (!decision.startsWith(head)) return false;
  return /^[a-z_]+ → waiting(?:（|$)/.test(decision.slice(head.length));
}

function lastWaitingTransition(entries: readonly JournalEntry[], taskId: string): ReasonLookup {
  for (const entry of entries) {
    if (entry.type !== 'decision') continue;
    if (entry.target?.kind !== 'task' || entry.target.id !== taskId) continue;
    if (!isWaitingTransitionDecision(taskId, entry.decision)) continue;
    return { kind: 'found', at: entry.at, decision: entry.decision };
  }
  return { kind: 'absent' };
}

async function lookupReason(
  journal: Pick<JournalStore, 'list'>,
  task: Task,
): Promise<ReasonLookup> {
  try {
    const entries = await journal.list({
      types: ['decision'],
      q: task.id,
      order: 'desc',
      limit: NAMELESS_WAITING_JOURNAL_SCAN,
    });
    return lastWaitingTransition(entries, task.id);
  } catch {
    return { kind: 'unreadable' };
  }
}

/** `tasks` の並びのまま数える（器は並べ直さない）。日誌を引くのは先頭の数件だけ。 */
export async function readNamelessWaiting(
  journal: Pick<JournalStore, 'list'>,
  tasks: readonly Task[],
  ledger: WaitingCounterpartLedger,
): Promise<NamelessWaitingView> {
  const nameless: Task[] = [];
  let undetermined = 0;
  for (const task of tasks) {
    const counterpart = judgeWaitingCounterpart(task, ledger);
    if (counterpart === 'none') nameless.push(task);
    else if (counterpart === 'unknown') undetermined += 1;
  }
  const rows: NamelessWaitingRow[] = [];
  for (const [index, task] of nameless.entries()) {
    rows.push({
      id: task.id,
      title: task.title,
      updatedAt: task.updatedAt,
      reason:
        index < NAMELESS_WAITING_REASON_LOOKUP_LIMIT
          ? await lookupReason(journal, task)
          : undefined,
    });
  }
  return { rows, undetermined };
}

function describeRow(row: NamelessWaitingRow): string {
  const head = `  - ${row.id} ${excerptLine(row.title, NAMELESS_WAITING_TITLE_EXCERPT)} / `;
  const { reason } = row;
  if (reason === undefined) return `${head}最終更新 ${row.updatedAt}（理由は日誌から引いていない）`;
  if (reason.kind === 'found') {
    return `${head}最後に waiting にした時刻 ${reason.at} / 日誌の文: ${excerptLine(reason.decision, NAMELESS_WAITING_REASON_EXCERPT)}`;
  }
  return reason.kind === 'absent'
    ? `${head}理由の記録なし（日誌に waiting にした行が見つからない。最終更新 ${row.updatedAt}）`
    : `${head}理由の記録なし（日誌を読めなかった。最終更新 ${row.updatedAt}）`;
}

/** 名指しする件も確かめられなかった件も無ければ空（1字も足さない）。`'failed'` は判定の材料そのものを作れなかった回。 */
export function describeNamelessWaitingLines(view: NamelessWaitingView | 'failed'): string[] {
  if (view === 'failed') {
    return [
      '- 待つ相手の居ない waiting: 判定できなかった（0 件だったのではない。task_list の印で確かめられる）',
    ];
  }
  const undeterminedNote =
    view.undetermined === 0
      ? ''
      : `（ほか ${view.undetermined} 件の waiting は委譲か承認待ちを読み切れず、居るとも居ないとも確かめられていない）`;
  if (view.rows.length === 0) {
    return view.undetermined === 0
      ? []
      : [`- 待つ相手の居ない waiting: 判定できなかった${undeterminedNote}`];
  }
  return [
    `- 待つ相手の居ない waiting: ${view.rows.length} 件${undeterminedNote}`,
    renderListing(view.rows.map(describeRow), {
      budget: NAMELESS_WAITING_BUDGET,
      omitted: ({ rest, total }) =>
        `  - …ほか ${rest} 件は省略（全 ${total} 件。task_list で「${NAMELESS_WAITING_MARK}」の行が見える）`,
    }),
  ];
}
