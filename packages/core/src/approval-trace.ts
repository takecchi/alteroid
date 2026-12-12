import { DIGEST_RESET_JOURNAL_HEAD, EXCHANGE_KIND_GAUGE_PREFIX } from './exchange-kind.js';
import { excerptLine, renderListing } from './excerpt.js';
import { readJournalRetentionState } from './journal-retention-state.js';
import { scanJournalPages } from './journal-scan.js';
import { wrapJournalStore } from './journal-wrap.js';
import { describeAnsweredVia } from './schema.js';
import type { JournalEntry, JournalEntryInput, PendingApproval } from './schema.js';
import type { JournalStore, Stores } from './store.js';
import { describeTraceAction } from './trace-action.js';
import { CLONE_ACTOR_ID, CLONE_SUB_ACTOR_PREFIX } from './usage.js';

// inbound の `exchange` に印を立てない: ターンの途中で書かれた別の inbound まで錨に見えるため
export function stampAnsweredApproval(
  entry: JournalEntryInput,
  approvalId: string | null,
): JournalEntryInput {
  if (approvalId === null) return entry;
  switch (entry.type) {
    case 'decision':
    case 'memory_update':
    case 'tool_use':
      return { ...entry, answeredApprovalId: approvalId };
    case 'exchange':
      return entry.role === 'outbound' ? { ...entry, answeredApprovalId: approvalId } : entry;
    default:
      return entry;
  }
}

// 道具を1本ずつ直さない: 次に足す道具が印を落としても何も赤くならないため
// currentApprovalId は呼ぶたびに読む: 道具が書くのはターンの途中なので、作った時点の値で凍らせると外れるため
export function stampingJournal(
  journal: JournalStore,
  currentApprovalId: () => string | null,
): JournalStore {
  return wrapJournalStore(journal, {
    append: (entry) => journal.append(stampAnsweredApproval(entry, currentApprovalId())),
  });
}

// 無制限にしない: 受信箱が詰まると答えのターンが遠くなり、その間の `tool_use` が数百行になりうるため
export const APPROVAL_TRACE_SCAN_LIMIT = 5000;

const APPROVAL_TRACE_ACTION_LIMIT = 500;

export const APPROVAL_TRACE_STATES = [
  'unanswered',
  'withdrawn',
  'paired',
  'no_turn_start',
  'turn_before_recording',
  'unstamped_actions',
  'no_actions',
  // 答えの時刻が、保持期間の掃除が道具の記録（tool_use）を消した範囲にかかる。「行動が無い」ではなく「消したので判定できない」
  'tool_use_pruned',
] as const;

export type ApprovalTraceState = (typeof APPROVAL_TRACE_STATES)[number];

export interface ApprovalTrace {
  approval: PendingApproval;
  state: ApprovalTraceState;
  questionEntry: JournalEntry | null;
  answerEntry: JournalEntry | null;
  turnStarts: JournalEntry[];
  actions: JournalEntry[];
  actionsOmitted: number;
  unstampedInTurn: number;
  scanned: number;
  truncated: boolean;
  /** `state` が `tool_use_pruned` のとき、道具の記録を消した範囲の終わり（この時刻以前を消した）。それ以外は `null` */
  toolUsePrunedThroughAt: string | null;
}

// 本文でも見る: 印が立つ前の入口は本文でしか見つからず、拾えないと `turn_before_recording` が `no_turn_start` に倒れるため
function isTurnStartFor(entry: JournalEntry, approvalId: string): boolean {
  if (entry.type !== 'exchange' || entry.with !== 'self' || entry.role !== 'inbound') return false;
  return (
    entry.answeredApprovalId === approvalId ||
    entry.text.includes(`human_answer approvalId=${approvalId}`)
  );
}

function isTurnBoundary(entry: JournalEntry): boolean {
  return (
    entry.type === 'exchange' &&
    entry.role === 'inbound' &&
    (entry.with === 'human' || entry.with === 'self')
  );
}

// 蒸留を数えない: 答えのターンと並行して走りうるため
function isCloneAction(entry: JournalEntry): boolean {
  switch (entry.type) {
    case 'decision':
      return true;
    case 'memory_update':
      return entry.cause === 'clone';
    case 'tool_use':
      return entry.actor === CLONE_ACTOR_ID || entry.actor.startsWith(CLONE_SUB_ACTOR_PREFIX);
    case 'exchange':
      // 計器の行は丸ごと行動でない: 個別に除くと、新しい計器の行を足すたびに行動へ数えられる誤りが戻るため
      // `with: 'human'` は除かない: 計器の行は `self` / `manager` でしか書かれず、人間への返事はモデルの本文が接頭辞なしで書かれるので、返事が `[計器] ` で始まっても行動である
      if (entry.with !== 'human' && entry.text.startsWith(EXCHANGE_KIND_GAUGE_PREFIX)) return false;
      // 過去の日誌に残る、固定文を全文へ戻した観測の行は行動でない（`[判断]` の頭なので計器の除外では拾えない。書き手はもう無い）
      if (entry.text.startsWith(DIGEST_RESET_JOURNAL_HEAD)) return false;
      return entry.role === 'outbound' && (entry.with === 'human' || entry.with === 'self');
    default:
      return false;
  }
}

async function toolUsePrunedThroughAtFor(
  journal: JournalStore,
  answeredAt: string,
): Promise<string | null> {
  const state = await readJournalRetentionState(journal);
  const toolUse = state.classes.find((item) => item.class === 'tool_use');
  const through = toolUse?.deletedThroughAt ?? null;
  return through !== null && Date.parse(answeredAt) <= Date.parse(through) ? through : null;
}

export async function traceApproval(
  stores: Pick<Stores, 'jobs' | 'journal'>,
  approvalId: string,
): Promise<ApprovalTrace | null> {
  const approval = await stores.jobs.getApproval(approvalId);
  if (!approval) return null;

  let questionEntry: JournalEntry | null = null;
  let answerEntry: JournalEntry | null = null;
  const wantAnswer = approval.answeredAt !== undefined;
  await scanJournalPages(
    stores.journal,
    { types: ['escalation'], since: approval.createdAt, order: 'asc' },
    (page) => {
      for (const entry of page) {
        if (entry.type !== 'escalation' || entry.approvalId !== approvalId) continue;
        if (entry.answeredAt !== undefined) answerEntry ??= entry;
        else if (entry.withdrawnAt === undefined) questionEntry ??= entry;
      }
      return !(questionEntry !== null && (!wantAnswer || answerEntry !== null));
    },
    { maxScanned: APPROVAL_TRACE_SCAN_LIMIT },
  );

  const base = {
    approval,
    questionEntry,
    answerEntry,
    turnStarts: [] as JournalEntry[],
    actions: [] as JournalEntry[],
    actionsOmitted: 0,
    unstampedInTurn: 0,
    scanned: 0,
    truncated: false,
    toolUsePrunedThroughAt: null as string | null,
  };
  if (approval.withdrawnAt !== undefined) return { ...base, state: 'withdrawn' };
  if (approval.answeredAt === undefined) return { ...base, state: 'unanswered' };

  const turnStarts: JournalEntry[] = [];
  const actions: JournalEntry[] = [];
  let actionsOmitted = 0;
  let unstampedInTurn = 0;
  let inStampedTurn = false;
  const { scanned, truncated } = await scanJournalPages(
    stores.journal,
    {
      types: ['exchange', 'decision', 'memory_update', 'tool_use'],
      since: approval.answeredAt,
      order: 'asc',
    },
    (page) => {
      for (const entry of page) {
        if (isTurnStartFor(entry, approvalId)) {
          turnStarts.push(entry);
          inStampedTurn = entry.type === 'exchange' && entry.answeredApprovalId === approvalId;
          continue;
        }
        if (isTurnBoundary(entry)) {
          inStampedTurn = false;
          continue;
        }
        const stamp = 'answeredApprovalId' in entry ? entry.answeredApprovalId : undefined;
        if (stamp === approvalId) {
          if (actions.length < APPROVAL_TRACE_ACTION_LIMIT) actions.push(entry);
          else actionsOmitted += 1;
        } else if (inStampedTurn && isCloneAction(entry)) {
          unstampedInTurn += 1;
        }
      }
    },
    // 頁を上限と同じ大きさにして1本で読む（#5089）: 500 行ずつだと、pg は頁ごとに「答えの後の候補の全部」を引いて並べ直すので、
    // 答えが古いほど往復と並べ直しが積み重なる（偽のデータで 7 日前の答えに 21 頁・444ms）。行の処理は頁をまたいで同じなので、結果は変わらない。
    // ヒープに載るのは上限の 5,000 行までで、無制限にはならない
    { maxScanned: APPROVAL_TRACE_SCAN_LIMIT, pageSize: APPROVAL_TRACE_SCAN_LIMIT },
  );

  const stampedStart = turnStarts.some(
    (entry) => entry.type === 'exchange' && entry.answeredApprovalId === approvalId,
  );
  const found: ApprovalTraceState =
    actions.length + actionsOmitted > 0
      ? 'paired'
      : turnStarts.length === 0
        ? 'no_turn_start'
        : !stampedStart
          ? 'turn_before_recording'
          : unstampedInTurn > 0
            ? 'unstamped_actions'
            : 'no_actions';
  // 「行動が見つからない」と「見つからなくなった」を分ける: 印を持つ行（承認に結び付く tool_use）は掃除が消さないが、
  // 印を持たない道具の記録は消す。答えの時刻が消した範囲にかかるなら、その区間の行動の有無を日誌からは言えない
  const prunedThroughAt =
    found === 'no_actions' || found === 'turn_before_recording'
      ? await toolUsePrunedThroughAtFor(stores.journal, approval.answeredAt)
      : null;
  const state: ApprovalTraceState = prunedThroughAt === null ? found : 'tool_use_pruned';
  return {
    ...base,
    state,
    toolUsePrunedThroughAt: prunedThroughAt,
    turnStarts,
    actions,
    actionsOmitted,
    unstampedInTurn,
    scanned,
    truncated,
  };
}

export { describeTraceAction } from './trace-action.js';

interface ApprovalTraceRenderOptions {
  budget: number | null;
  summaryLimit: number | null;
  detailHint: string;
}

function describeMissingPair(trace: ApprovalTrace): string {
  const window = trace.truncated
    ? `（答えの後 ${trace.scanned} 行までしか見ていない。この窓の外に在りうる）`
    : '';
  switch (trace.state) {
    case 'unanswered':
      return 'まだ答えが無い。';
    case 'withdrawn':
      return `答えは無い（${trace.approval.withdrawnAt} に取り下げ）。`;
    case 'no_turn_start':
      return `答えを受けたターンの入口の行が無い。まだ配られていないか、見た窓の外である${window}。`;
    case 'turn_before_recording':
      return (
        '答えを受けたターンは在るが、答えと行動を対で記録し始める前のものである。' +
        '⟹ 行動が無いのではなく、記録していない（issue #847 の案B より前の答え）。'
      );
    case 'unstamped_actions':
      return (
        `⚠️ 答えのターンの区間に、この承認の印を持たないクローンの行動が ${trace.unstampedInTurn} 件在る。` +
        '記録が動いていない疑いがある（区間の終わりは推定で、人間が API から直接書いた判断も混ざりうる）。'
      );
    case 'no_actions':
      return `答えの後にこの承認に紐づいた行動は記録されていない${window}。`;
    case 'tool_use_pruned':
      return (
        `保持期間で道具の記録を消したので判定できない（答えの時刻 ${trace.approval.answeredAt} は、` +
        `道具の使用（tool_use）の記録を ${trace.toolUsePrunedThroughAt ?? '?'} 以前まで消した範囲にかかる）。` +
        '⟹ 行動が無かったのではなく、記録を消した。'
      );
    case 'paired':
      return '';
  }
}

export function renderApprovalTrace(
  trace: ApprovalTrace,
  options: ApprovalTraceRenderOptions,
): string {
  const { approval } = trace;
  const cut = (text: string) =>
    options.summaryLimit === null ? text : excerptLine(text, options.summaryLimit);
  const lines = [
    `承認 ${approval.id}（${approval.createdAt}）`,
    `問い: ${cut(approval.question)}` +
      (trace.questionEntry === null
        ? '（日誌に問いの行が見当たらない）'
        : `（日誌 ${trace.questionEntry.id}）`),
  ];
  if (approval.answeredAt === undefined) {
    lines.push(`答え: ${describeMissingPair(trace)}`);
    return lines.join('\n');
  }
  lines.push(
    `答え（${approval.answeredAt}）: ${cut(approval.answer ?? '')}` +
      // 記録が無い行では何も足さない: 「わからない」を「operator ではない」に化けさせないため
      (approval.answeredVia === undefined
        ? ''
        : `（回答経路: ${describeAnsweredVia(approval.answeredVia)}）`) +
      (trace.answerEntry === null
        ? '（日誌に答えの行が見当たらない）'
        : `（日誌 ${trace.answerEntry.id}）`),
  );
  lines.push(
    trace.turnStarts.length === 0
      ? 'ターンの入口: 無い'
      : `ターンの入口: ${trace.turnStarts.map((entry) => `${entry.id}（${entry.at}）`).join(', ')}`,
  );
  if (trace.state !== 'paired') {
    lines.push(`その後の行動: ${describeMissingPair(trace)}`);
    return lines.join('\n');
  }
  const total = trace.actions.length + trace.actionsOmitted;
  lines.push(`その後の行動（この承認の印を持つもの。古い順）: ${total} 件`);
  const items = trace.actions.map(
    (entry) => `- ${entry.id}（${entry.at}）${cut(describeTraceAction(entry))}`,
  );
  lines.push(
    options.budget === null
      ? items.join('\n')
      : renderListing(items, {
          budget: options.budget,
          omitted: ({ rest, shown }) =>
            `…ほか ${rest} 件は省略（古い順に先頭から ${shown} 件だけ出した）。`,
        }),
  );
  if (trace.actionsOmitted > 0) {
    lines.push(`…印を持つ行動のうち ${trace.actionsOmitted} 件は数えただけで持っていない。`);
  }
  if (trace.unstampedInTurn > 0) {
    lines.push(
      `⚠️ 同じターンの区間に、印を持たないクローンの行動が ${trace.unstampedInTurn} 件在る（区間の終わりは推定）。`,
    );
  }
  if (trace.truncated) {
    lines.push(`（答えの後 ${trace.scanned} 行までしか見ていない。これより後の行動は含まれない）`);
  }
  lines.push(options.detailHint);
  return lines.join('\n');
}
