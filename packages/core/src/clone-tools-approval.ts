// 人間への確認と承認（ask_human / request_permission / approvals_list / approval_trace / approval_withdraw）の道具。
// `tools.ts` から呼ぶ（`createCloneTools` が並びのまま連結する）。このファイルから `tools.ts` を import しない（一方向）。

import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { approvalShape, noteDroppedRecord, reasonOf } from './dropped-record.js';
import { readAttachmentLimits } from './attachment.js';
import {
  checkAndBindOutboundAttachments,
  checkOutboundAttachmentsWithoutConversation,
  releaseOutboundAttachments,
  type OutboundAttachmentResult,
} from './outbound-attachments.js';
import { attachmentLines, journalLeftBound } from './clone-tools-attach.js';
import { collapseErrorCause } from './error-cause.js';
import { renderApprovalTrace, traceApproval } from './approval-trace.js';
import { stripNulDeep } from './nul-guard.js';
import { validatePermissionRequest } from './permission-rule.js';
import {
  describePage,
  excerpt,
  excerptLine,
  fillListingBudget,
  page,
  renderListing,
  renderListingEntry,
  renderListingFromEnd,
} from './excerpt.js';
import { commandHeadWord, type RecentDenial } from './denial-shape.js';
import {
  PERMISSION_GRANT_CONSENT_PHRASE,
  approvalQuestionSchema,
  type PendingApproval,
} from './schema.js';
import {
  describeQuestionLines,
  describeQuestionsViolation,
  summarizeQuestions,
} from './approval-choices.js';
import { UnreadableApprovalError, describeUnreadableApprovals, type Stores } from './store.js';
import {
  describeBlankViolation,
  describeIntRangeViolation,
  describeStringLengthViolation,
  formatIntRangeJa,
  formatStringLengthJa,
} from './tool-arg-checks.js';
import { tool, text, appendJournalOrThrow, type ToolText } from './clone-tools-common.js';
import type { ToolContext, CloneToolsShared } from './clone-tools-context.js';

const APPROVAL_LIST_BUDGET = 8_000;

const APPROVAL_QUESTION_EXCERPT = 200;

// 一覧の「宛先」行に埋まる managerId・requestId の上限。超えた分は excerpt の注記で切ったと分かる:
// 長い id が1件あると一覧の予算を1件で使い切り、古い件の詳細が押し出されるため（#6620）。
// journal_read の見出し（#6618）の 80 字に揃える。全文読み（id 指定）では掛けない
const APPROVAL_LISTING_ADDRESS_FIELD = 80;

function describeUnreadableApproval(id: string): string {
  return `承認待ち ${id} は在るが読めない（壊れた行。消されたのではない。id は合っている）。行は書き換えていない。`;
}

const APPROVAL_PAGE = 8_000;

// `APPROVAL_LIST_BUDGET` と値が同じでも使い回さない: 片方だけ直したくなったとき一緒に動くため
const APPROVAL_TRACE_BUDGET = 8_000;

const APPROVAL_TRACE_SUMMARY_EXCERPT = 200;

const APPROVAL_TITLE_EXCERPT = 60;

// 詳細が予算に入りきらないときに出す、全件の短い索引の字数の予算と件名の長さ（#4997）: 索引だけで出力が際限なく育たないため。
// 詳細はこの索引が使った分を `APPROVAL_LIST_BUDGET` から引いた残りで出すので、一覧の全体は今と同じ大きさに収まる
const APPROVAL_INDEX_BUDGET = 4_000;

const APPROVAL_INDEX_TITLE_EXCERPT = 30;

// 索引が食い尽くしても、詳細に最低これだけは残す
const APPROVAL_DETAIL_MIN_BUDGET = 2_000;

function approvalTitle(question: string): string {
  const firstLine = (question.split('\n', 1)[0] ?? '').trim();
  // 空の札を出さない: 空欄は「名前が無い」のか「取り忘れ」なのか区別できないため、1行目が空なら全体を潰した抜粋へ落とす
  return excerpt(
    firstLine === '' ? question.replace(/\s+/g, ' ').trim() : firstLine,
    APPROVAL_TITLE_EXCERPT,
  );
}

// 道具の名前を受け取る: 決め打ちにすると、request_permission から呼んでも ask_human と名乗るため（#6490）
type ApprovalAskingTool = 'ask_human' | 'request_permission';

class ApprovalNotRecordedError extends Error {
  constructor(tool: ApprovalAskingTool, approval: PendingApproval, cause: unknown) {
    super(formatApprovalNotRecordedMessage(tool, approval, cause));
    this.name = 'ApprovalNotRecordedError';
  }
}

function formatApprovalNotRecordedMessage(
  tool: ApprovalAskingTool,
  approval: PendingApproval,
  cause: unknown,
): string {
  const shape = approvalShape(approval);
  const reason = collapseErrorCause(cause);
  return [
    '⚠⚠ 未記録・確認は人間へ届いていない・やり直してよい',
    `${tool} は承認待ちキューへの記録に失敗した。人間はまだこの質問を見ていない。`,
    `記録できなかった確認: ${shape}`,
    `理由: ${reason}`,
    'やり直してよい（同じ内容でもう一度呼べる。id は呼ぶたびに新しく振られるので重複は起きない）。',
  ].join('\n');
}

const PERMISSION_EVIDENCE_EXCERPT = 400;

// クローンの要約を挟まない: 要約の誤りが承認画面へ載るのを防ぐため。見つからないときも1行で言う: 黙って省くと「証拠が無い」ことが読めないため
export function describePermissionEvidence(
  rule: string,
  recentDenials: (() => readonly RecentDenial[]) | undefined,
): string {
  if (recentDenials === undefined) {
    return '直前の拒否: この層は拒否の記録を読む口を持たない（照合していない）。';
  }
  const wrapped = /^([A-Za-z][A-Za-z0-9_]*)\((.*)\)$/s.exec(rule);
  const tool = wrapped?.[1];
  const content = wrapped?.[2]?.replace(/:\*$/, '');
  const headWord = content === undefined ? undefined : commandHeadWord(content);
  if (tool === undefined || headWord === undefined) {
    return '直前の拒否: 規則から道具と先頭の語が取れないので、照合していない。';
  }
  const found = [...recentDenials()]
    .reverse()
    .find((it) => it.tool === tool && it.headWord === headWord);
  if (found === undefined) {
    return `直前の拒否: この規則と照合できる直前の拒否（${tool} / 先頭の語 ${headWord}）は、このセッションの記録に無い。`;
  }
  const parts = [
    `時刻 ${found.at}`,
    `道具 ${found.tool}`,
    `先頭の語 ${headWord}`,
    found.reasonType === undefined
      ? undefined
      : `分類 ${excerptLine(found.reasonType, PERMISSION_EVIDENCE_EXCERPT)}`,
    found.reason === undefined
      ? undefined
      : `理由 ${excerptLine(found.reason, PERMISSION_EVIDENCE_EXCERPT)}`,
    found.message === undefined
      ? undefined
      : `拒否文 ${excerptLine(found.message, PERMISSION_EVIDENCE_EXCERPT)}`,
    // 器の原文ではなく alteroid の照合の結果なので、原文の欄とは別に最後へ置く（#5431）
    found.grantMiss === undefined ? undefined : `（ここからは器の原文ではない） ${found.grantMiss}`,
  ].filter((part): part is string => part !== undefined);
  return `直前の拒否（器が返した原文。クローンの要約ではない。長い欄は ${PERMISSION_EVIDENCE_EXCERPT} 字で切る）: ${parts.join(' / ')}`;
}

/** 承認待ちの行へ写す、問いを出したターンが答えていた task の id（空なら欄ごと付けない）。 */
function approvalTaskIdsEntry(context: ToolContext): { taskIds?: string[] } {
  const ids = context.currentTaskIds?.() ?? [];
  return ids.length === 0 ? {} : { taskIds: [...ids] };
}

/** 委譲の起点の会話（`Job.conversationId`）。読めない・見つからないときも `undefined`。 */
// 読めないときに断らない: 起点は承認を会話へ結ぶための手がかりで、無くても従来どおり会話の無い承認として積めるため
async function jobConversationOf(
  stores: Stores,
  managerId: string | undefined,
): Promise<string | undefined> {
  if (managerId === undefined) return undefined;
  try {
    return (await stores.jobs.listJobs()).find((job) => job.id === managerId)?.conversationId;
  } catch {
    return undefined;
  }
}

type ApprovalReadOutcome =
  { kind: 'unreadable' } | { kind: 'missing' } | { kind: 'found'; approval: PendingApproval };

// 引数の検査。断る文を返す（通れば null）
function describeApprovalsListViolation(offset: number): string | null {
  return describeIntRangeViolation('offset', offset, { min: 0 });
}

// `UnreadableApprovalError` だけを断りの値にする: 器の障害まで飲み込むと「壊れている」に化けて見えなくなるため
async function readApprovalForFullText(
  jobs: Stores['jobs'],
  id: string,
): Promise<ApprovalReadOutcome> {
  let approval: PendingApproval | null;
  try {
    approval = await jobs.getApproval(id);
  } catch (error) {
    if (error instanceof UnreadableApprovalError) return { kind: 'unreadable' };
    throw error;
  }
  if (!approval) return { kind: 'missing' };
  return { kind: 'found', approval };
}

function renderApprovalsListMissing(id: string): string {
  return `承認待ち ${id} は無い（id が違う）。`;
}

// 答えが付いた件も取り下げた件も読める: 「その質問が何だったか」は終端が付いた後にこそ要るため
// 状態の語は、時刻だけでなく回答・取り下げの中身（本文に出すもの）も見て決める: 状態の語と本文を同じ事実から言うため
function describeApprovalEvent(at: string | undefined, word: string): string {
  return at === undefined ? `${word}（時刻の記録が無い）` : `${at} に${word}`;
}

// 回答の本文の出し方（approvals_list と approval_withdraw で共有）。空文字・空白だけの本文も「（本文なし）」にする: task の題（`taskTitleFromBody`）と同じ規則にそろえるため
function renderApprovalAnswer(answer: string | undefined): string {
  return answer === undefined || answer.trim() === '' ? '（本文なし）' : answer;
}

function describeApprovalFullStatus(approval: PendingApproval): string {
  const answered = approval.answeredAt !== undefined || approval.answer !== undefined;
  const withdrawn = approval.withdrawnAt !== undefined || approval.withdrawnReason !== undefined;
  const answeredText = describeApprovalEvent(approval.answeredAt, '回答済み');
  const withdrawnText = describeApprovalEvent(approval.withdrawnAt, '取り下げ');
  if (answered && withdrawn) return `${answeredText}（${withdrawnText}も記録されている）`;
  if (answered) return answeredText;
  if (withdrawn) return withdrawnText;
  return '回答待ち';
}

function renderApprovalFullHead(approval: PendingApproval): string {
  const status = describeApprovalFullStatus(approval);
  return (
    `${approval.id}（${approval.createdAt}）` +
    status +
    (approval.jobId === undefined
      ? ''
      : ` / 宛先 managerId: "${approval.jobId}"` +
        (approval.requestId === undefined ? '' : `, requestId: "${approval.requestId}"`))
  );
}

function renderApprovalFullBody(approval: PendingApproval): string {
  return [
    `質問: ${approval.question}`,
    ...(approval.context === undefined ? [] : [`背景: ${approval.context}`]),
    ...(approval.attachments === undefined || approval.attachments.length === 0
      ? []
      : [attachmentLines(approval.attachments, '').trimStart()]),
    ...(approval.questions === undefined
      ? []
      : [`設問:\n${describeQuestionLines(approval.questions).join('\n')}`]),
    ...(approval.answer === undefined ? [] : [`回答: ${renderApprovalAnswer(approval.answer)}`]),
    ...(approval.withdrawnReason === undefined
      ? []
      : [`取り下げた理由: ${approval.withdrawnReason}`]),
  ].join('\n\n');
}

function renderApprovalFullTail(approval: PendingApproval, part: ReturnType<typeof page>): string {
  return part.more
    ? `\n\n…（ここで切れている。続きは approvals_list id=${approval.id} offset=${part.to}）`
    : '';
}

function renderApprovalFull(approval: PendingApproval, offset: number): string {
  const head = renderApprovalFullHead(approval);
  const body = renderApprovalFullBody(approval);
  const part = page(body, offset, APPROVAL_PAGE);
  const tail = renderApprovalFullTail(approval, part);
  return `${head}（${describePage(part)}）\n\n${part.body}${tail}`;
}

// ここで全順序にする（`createdAt` 昇順、同着は `id` 昇順）: この一覧は予算で切るので、並びがストア実装依存だと切り落とされる側が構成によって変わるため
// ストア側の `orderBy` は消さない: 消すと pg が大きな表を未整列のまま全件返してからここで並べることになるため
function sortPendingApprovals(entries: readonly PendingApproval[]): PendingApproval[] {
  // `createdAt` はスキーマで日時として検められているので `Date.parse` は NaN にならない（表記が混ざっても実時刻で比べる）
  return [...entries].sort(
    (a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt) || a.id.localeCompare(b.id),
  );
}

function renderApprovalsListEmpty(unreadableNote: string | null): string {
  return unreadableNote === null
    ? '（人間の回答待ちは無い）'
    : `（読めた回答待ちは無い）\n${unreadableNote}`;
}

function renderApprovalListItems(pending: readonly PendingApproval[]): string[] {
  return pending.map((approval) =>
    renderListingEntry({
      id: approval.id,
      title: approvalTitle(approval.question),
      // 更新は出さない: 回答待ちだけの一覧では `approvalUpdatedAt` が常に `createdAt` と同じで、同じ時刻の2回目は情報にならないため（読み方は説明文が持つ）
      createdAt: approval.createdAt,
      summary: excerptLine(approval.question, APPROVAL_QUESTION_EXCERPT),
      extra: [
        approval.questions === undefined || approval.questions.length === 0
          ? null
          : `  ${summarizeQuestions(approval.questions)}（詳細は approvals_list id=<id>）`,
        approval.jobId === undefined
          ? null
          : `  宛先: managerId: "${excerpt(approval.jobId, APPROVAL_LISTING_ADDRESS_FIELD)}"` +
            (approval.requestId === undefined
              ? ''
              : `, requestId: "${excerpt(approval.requestId, APPROVAL_LISTING_ADDRESS_FIELD)}"`),
      ],
    }),
  );
}

function renderApprovalListNotes(unreadableNote: string | null): string[] {
  return [
    '（質問は抜粋。全文は approvals_list id=<id> で取れる。答えが付いた件・取り下げた件も id で開けて、回答/取り下げ理由もそこに出る）',
    ...(unreadableNote === null ? [] : [unreadableNote]),
  ];
}

// 詳細が予算に入りきれば、今どおり作成の古い順に全件の詳細を出す
function renderApprovalListAll(items: readonly string[], notes: readonly string[]): string {
  return [
    renderListing(items, { budget: APPROVAL_LIST_BUDGET, omitted: () => '' }),
    ...notes,
    '（並び順: 作成時刻の昇順。同じ作成時刻なら id の昇順で全順序にしてある。保存先の実装には依存しない）',
  ].join('\n');
}

// 索引の行は `- ` で始めない: `- ` は1件の詳細（id・件名／作成・更新／概要）の頭として読まれるため
// 予算に入りきらなければ古い側を件数で省く: 重複を確かめたいのは新しく積んだ側のため
function renderApprovalListIndexLines(pending: readonly PendingApproval[]): string {
  return renderListingFromEnd(
    pending.map(
      (approval) =>
        `・${approval.id}（${approval.createdAt}）${excerpt(approvalTitle(approval.question), APPROVAL_INDEX_TITLE_EXCERPT)}`,
    ),
    {
      budget: APPROVAL_INDEX_BUDGET,
      omitted: ({ rest }) => `…索引も古い側の ${rest} 件を省いた（id で開ける）。`,
    },
  );
}

function renderApprovalListDetailOmitted(args: { rest: number; shown: number }): string {
  const { rest, shown } = args;
  return `…ほか ${rest} 件は詳細を省略（新しい順に先頭から ${shown} 件だけ出した。残りは上の索引の id で approvals_list id=<id> として開ける）。`;
}

// 入りきらないときは、全件の短い索引を頭に出し、詳細は新しい順に入るだけ出す（#4997）:
// 重複を確かめる口なのに、古い順に先頭から切ると、いちばん要る新しく積んだ問いが必ず落ちるため
function renderApprovalListIndexed(args: {
  pending: readonly PendingApproval[];
  items: readonly string[];
  notes: readonly string[];
}): string {
  const { pending, items, notes } = args;
  const indexLines = renderApprovalListIndexLines(pending);
  const newestFirst = [...items].reverse();
  return [
    `回答待ちは ${pending.length} 件ある。まず索引（id・作成時刻・件名。作成の古い順）:`,
    indexLines,
    '',
    '詳細（新しい順）:',
    renderListing(newestFirst, {
      budget: Math.max(APPROVAL_DETAIL_MIN_BUDGET, APPROVAL_LIST_BUDGET - indexLines.length),
      omitted: renderApprovalListDetailOmitted,
    }),
    ...notes,
    '（索引の並び: 作成時刻の昇順。同じ作成時刻なら id の昇順。詳細はその逆順。保存先の実装には依存しない）',
  ].join('\n');
}

type ApprovalWithdrawRead =
  { kind: 'unreadable' } | { kind: 'missing' } | { kind: 'found'; approval: PendingApproval };

type ApprovalWithdrawWrite =
  | { kind: 'unreadable' }
  | { kind: 'written' }
  | { kind: 'lost'; settledNow: PendingApproval | undefined };

// 引数の検査。断る文を返す（通れば null）
function describeApprovalWithdrawViolation(reason: string): string | null {
  return (
    describeStringLengthViolation('reason', reason, { min: 1 }) ??
    describeBlankViolation('reason', reason)
  );
}

// `UnreadableApprovalError` だけを「読めない」にし、ほかは投げ直す
async function readApprovalForWithdraw(
  jobs: Stores['jobs'],
  id: string,
): Promise<ApprovalWithdrawRead> {
  let existing: PendingApproval | null;
  try {
    existing = await jobs.getApproval(id);
  } catch (error) {
    if (error instanceof UnreadableApprovalError) return { kind: 'unreadable' };
    throw error;
  }
  if (!existing) return { kind: 'missing' };
  return { kind: 'found', approval: existing };
}

function renderApprovalWithdrawMissing(id: string): string {
  return `承認待ち ${id} は無い（id が違う）。`;
}

// 回答済み・取り下げ済みの断り（どちらでもなければ null）。回答済みを先に見る。読んだ直後と書き込みの後の両方で使う
function renderApprovalWithdrawSettled(id: string, row: PendingApproval): string | null {
  if (row.answeredAt !== undefined) {
    return (
      `${id} は既に ${row.answeredAt} に回答済みなので取り下げられない` +
      `（回答: ${renderApprovalAnswer(row.answer)}）。`
    );
  }
  if (row.withdrawnAt !== undefined) {
    return `${id} は既に ${row.withdrawnAt} に取り下げ済み（理由: ${row.withdrawnReason ?? ''}）。`;
  }
  return null;
}

// 読み直す1操作で書く: 写しを丸ごと書き戻すと、読んでから書くまでの間に入った人間の回答を消してしまうため
// `UnreadableApprovalError` だけを「読めない」にし、ほかは投げ直す
async function writeApprovalWithdrawn(
  jobs: Stores['jobs'],
  id: string,
  withdrawnAt: string,
  reason: string,
): Promise<ApprovalWithdrawWrite> {
  let settledNow: PendingApproval | undefined;
  let written: PendingApproval | null;
  try {
    written = await jobs.updateApproval(id, (current) => {
      if (current.answeredAt !== undefined || current.withdrawnAt !== undefined) {
        settledNow = current;
        return null;
      }
      return { ...current, withdrawnAt, withdrawnReason: reason };
    });
  } catch (error) {
    if (error instanceof UnreadableApprovalError) return { kind: 'unreadable' };
    throw error;
  }
  return written === null ? { kind: 'lost', settledNow } : { kind: 'written' };
}

// 自分で閉じたことは日誌に残す: 人間が後から否定するための材料は台帳だけでなく日誌にも要るため
async function journalApprovalWithdrawn(
  journal: Stores['journal'],
  existing: PendingApproval,
  id: string,
  withdrawnAt: string,
  reason: string,
): Promise<void> {
  await appendJournalOrThrow(
    'approval_withdraw',
    journal,
    {
      type: 'escalation',
      question: existing.question,
      approvalId: id,
      ...(existing.jobId === undefined ? {} : { managerId: existing.jobId }),
      withdrawnAt,
      withdrawnReason: reason,
    },
    'act-completed',
  );
}

function renderApprovalWithdrawn(id: string, existing: PendingApproval): string {
  const waiting =
    existing.jobId === undefined
      ? ''
      : ` ⚠️ この確認はマネージャー ${existing.jobId} のものである` +
        (existing.requestId === undefined ? '' : `（requestId: "${existing.requestId}"）`) +
        '。取り下げてもそのマネージャーは自動では解放されない——待ったままなら、' +
        '自分から manager_send（decision 付き）で答えて始末をつけること。';
  return `${id} を取り下げた。${waiting}`;
}

type PermissionRequestInput = {
  rule: string;
  allows: string[];
  denies: string[];
  reason: string;
};

// reason の上限: reason はそのまま質問文と承認画面の背景に載るので、長文で承認画面が埋まらないよう抑える（#6490）
const PERMISSION_REASON_MAX = 1000;

// 検算（規則と例の食い違い）→ reason の順に見て、最初に当たった断りの理由を返す。通れば null
function describePermissionRequestViolation(request: PermissionRequestInput): string | null {
  const { rule, allows, denies, reason } = request;
  const validation = validatePermissionRequest({ rule, allows, denies });
  if (!validation.ok) return validation.reason;
  return (
    describeStringLengthViolation('reason', reason, { min: 1, max: PERMISSION_REASON_MAX }) ??
    describeBlankViolation('reason', reason)
  );
}

function renderPermissionRequestRefusal(violation: string): string {
  return `request_permission を拒否した（キューに積んでいない）: ${violation}`;
}

// 質問文は `context.recentDenials` を読む（呼んだ時点の拒否の添えが載る）
function buildPermissionQuestion(
  request: PermissionRequestInput,
  recentDenials: ToolContext['recentDenials'],
): string {
  const { rule, allows, denies, reason } = request;
  return (
    `以降 ${rule} を聞かずに通してよいか。理由: ${reason}\n` +
    `通る例: ${allows.join(' / ')}\n通らない例: ${denies.join(' / ')}\n` +
    `${describePermissionEvidence(rule, recentDenials)}\n` +
    `許可するなら「${PERMISSION_GRANT_CONSENT_PHRASE}」とだけ答える（句点や言い換えがあると記録しない）。`
  );
}

// `randomUUID()` → `new Date()` → `approvalTaskIdsEntry(context)` の順で呼ぶ
function buildPermissionApproval(params: {
  request: PermissionRequestInput;
  question: string;
  conversationId: string | undefined;
  context: ToolContext;
}): PendingApproval {
  const { request, question, conversationId, context } = params;
  const { rule, allows, denies, reason } = request;
  return {
    id: randomUUID(),
    createdAt: new Date().toISOString(),
    question,
    context: reason,
    permissionRequest: { rule, allows: [...allows], denies: [...denies] },
    ...(conversationId === undefined ? {} : { conversationId }),
    ...approvalTaskIdsEntry(context),
  };
}

// 積む → 器への知らせ → 日誌 の順。
// 知らせを日誌より先にする: 承認の行を積んだ時点で人間には確認が届いているので、日誌が書けなくても画面へ知らせ、問いを出した控えも残すため（#6490）。
// 日誌が書けなければ、知らせた後で「完了済み・未記録」の例外で終わる
async function enqueuePermissionApproval(params: {
  stores: Stores;
  context: ToolContext;
  approval: PendingApproval;
  conversationId: string | undefined;
}): Promise<void> {
  const { stores, context, approval, conversationId } = params;
  try {
    await stores.jobs.putApproval(approval);
  } catch (error) {
    noteDroppedRecord('承認待ち', approvalShape(approval), error);
    throw new ApprovalNotRecordedError('request_permission', approval, error);
  }
  context.noteQuestionAsked?.(conversationId);
  context.emit({ type: 'ask_human', approvalId: approval.id, question: approval.question });
  await appendJournalOrThrow(
    'request_permission',
    stores.journal,
    {
      type: 'escalation',
      question: approval.question,
      approvalId: approval.id,
    },
    'act-completed',
  );
}

function renderPermissionQueued(id: string): string {
  return (
    `承認待ちキューに積んだ（${id}）。人間が「${PERMISSION_GRANT_CONSENT_PHRASE}」とちょうど答え、` +
    'かつ許可されたアカウント経由の回答だった場合だけ、以降この規則に一致する Bash が自動で通る。'
  );
}

type AskHumanInput = {
  question: string;
  context?: string;
  questions?: NonNullable<PendingApproval['questions']>;
  managerId?: string;
  requestId?: string;
  attachments?: string[];
};

type AskHumanAttached = Extract<OutboundAttachmentResult, { ok: true }>;

// 設問（questions）→ question の順に見て、最初に当たった断りの理由を返す。通れば null
function describeAskHumanViolation(input: AskHumanInput): string | null {
  const { question, questions } = input;
  if (questions !== undefined) {
    const violation = describeQuestionsViolation(questions);
    if (violation !== null) return violation;
  }
  return (
    describeStringLengthViolation('question', question, { min: 1 }) ??
    describeBlankViolation('question', question)
  );
}

function renderAskHumanRefusal(violation: string): string {
  return `承認待ちには積まなかった: ${violation}`;
}

// 宛先の会話は次の順に決める: ① 人間のターンの会話（`getConversationId()`。人間の発言・回答のターンだけが持つ）→ ② `managerId` の委譲の起点（`Job.conversationId`）→ ③ 作業会話（`getWorkConversationId()`。内部ターンでは、読んでいる報告の委譲の起点 = `Turn.originConversationId`）。
// ②を③（報告ターンの起点）より先に見る: 別の委譲 Y の報告を読んでいるターンで、委譲 X の確認を回すこともあるため。
// ①を②より先にする（Why not「委譲の起点を人間の会話より先に」）: 人間が会話 B で話している最中の確認を、別の会話で頼まれた委譲の会話に出すと、B の人が答えを見失うため（#4216。試験は clone-manager-origin-conversation.test.ts の「ask_human: 人間の会話のターンでは、これまでどおり…」）
async function resolveAskHumanConversationId(params: {
  stores: Stores;
  managerId: string | undefined;
  getConversationId: CloneToolsShared['getConversationId'];
  getWorkConversationId: CloneToolsShared['getWorkConversationId'];
}): Promise<string | undefined> {
  const { stores, managerId, getConversationId, getWorkConversationId } = params;
  return (
    getConversationId() ?? (await jobConversationOf(stores, managerId)) ?? getWorkConversationId()
  );
}

// 添付の検査と、会話があれば結び付け。落ちたら何も結ばず、承認待ちに積まない（断りの戻りを返す）。
// 会話が無いときは結ぶ先が無いので、1時間で消える添付（どこにも結ばれておらず保存の印も無い）を断る
async function bindAskHumanAttachments(params: {
  context: ToolContext;
  stores: Stores;
  attachmentIds: readonly string[] | undefined;
  conversationId: string | undefined;
}): Promise<{ kind: 'bound'; attached: AskHumanAttached } | { kind: 'refused'; result: ToolText }> {
  const { context, stores, attachmentIds, conversationId } = params;
  if (attachmentIds === undefined || attachmentIds.length === 0) {
    return { kind: 'bound', attached: { ok: true, refs: [], newlyBound: [] } };
  }
  const limits = context.attachmentLimits ?? readAttachmentLimits().limits;
  const attached =
    conversationId === undefined
      ? await checkOutboundAttachmentsWithoutConversation(stores, attachmentIds, { limits })
      : await checkAndBindOutboundAttachments(stores, attachmentIds, { conversationId, limits });
  if (!attached.ok) {
    await journalLeftBound('ask_human', stores, attached);
    return { kind: 'refused', result: text(renderAskHumanRefusal(attached.message)) };
  }
  return { kind: 'bound', attached };
}

// `randomUUID()` → `new Date()` → `approvalTaskIdsEntry(context)` の順で呼ぶ
function buildAskHumanApproval(params: {
  input: AskHumanInput;
  conversationId: string | undefined;
  context: ToolContext;
  attachments: AskHumanAttached['refs'];
}): PendingApproval {
  const { input, conversationId, context, attachments } = params;
  const { question, context: background, questions, managerId, requestId } = input;
  return {
    id: randomUUID(),
    createdAt: new Date().toISOString(),
    question,
    ...(background === undefined ? {} : { context: background }),
    ...(questions === undefined || questions.length === 0 ? {} : { questions }),
    ...(managerId === undefined ? {} : { jobId: managerId }),
    ...(requestId === undefined ? {} : { requestId }),
    ...(conversationId === undefined ? {} : { conversationId }),
    ...(attachments.length === 0 ? {} : { attachments }),
    ...approvalTaskIdsEntry(context),
  };
}

// 積む → 器への知らせ → 日誌 の順（request_permission の enqueuePermissionApproval と同じ）。
// 知らせを日誌より先にする: 承認の行を積んだ時点で人間には確認が届いているので、日誌が書けなくても画面へ知らせ、問いを出した控えも残すため（#6490）。
// 日誌が書けなければ、知らせた後で「完了済み・未記録」の例外で終わる。
// ターンの会話があれば conversationId はそれと同じ（宛先の連鎖の先頭）なので、知らせは1回だけ呼ぶ
async function enqueueAskHumanApproval(params: {
  stores: Stores;
  context: ToolContext;
  approval: PendingApproval;
  conversationId: string | undefined;
  newlyBound: readonly string[];
}): Promise<void> {
  const { stores, context, approval, conversationId, newlyBound } = params;
  try {
    await stores.jobs.putApproval(approval);
  } catch (error) {
    noteDroppedRecord('承認待ち', approvalShape(approval), error);
    const notRecorded = new ApprovalNotRecordedError('ask_human', approval, error);
    // 積めなかった確認に添付を結んだままにしない: 結んだままだと、掃除が未結び付けとして消す前に1時間ぶん居座る
    if (conversationId !== undefined) {
      try {
        await releaseOutboundAttachments(stores, newlyBound, conversationId);
      } catch (releaseError) {
        notRecorded.message += `\n⚠ 添付の結び付けが会話 ${conversationId} に残った（戻せなかった）: ${newlyBound.join(', ')}（${reasonOf(releaseError)}）`;
      }
    }
    throw notRecorded;
  }
  context.noteQuestionAsked?.(conversationId);
  context.emit({ type: 'ask_human', approvalId: approval.id, question: approval.question });
  await appendJournalOrThrow(
    'ask_human',
    stores.journal,
    {
      type: 'escalation',
      question: approval.question,
      approvalId: approval.id,
    },
    'act-completed',
  );
}

function renderAskHumanQueued(id: string, attachmentCount: number): string {
  const withNote = attachmentCount === 0 ? '' : `（添付 ${attachmentCount} 件つき）`;
  return `承認待ちキューに積んだ${withNote}（${id}）。回答は後から届く。`;
}

export function approvalTools(context: ToolContext, shared: CloneToolsShared) {
  const { stores, getConversationId, getWorkConversationId } = shared;
  return [
    // 取り下げても `deny` は自動で飛ばさない: 取り下げの場面で人間は何も言っておらず、機械が人間の承認を偽造することになるため
    tool(
      'ask_human',
      [
        '人間に確認する。記憶に根拠が無いことだけをここへ回す。',
        'これは承認待ちキューに積むだけで、人間の応答を待たない。',
        '止まるのはこの件だけであり、他の仕事は進めてよい。',
        '回答は後から受信箱に届く。',
        '不要になったら approval_withdraw で理由付きで取り下げられる（未回答のうちだけ）。',
        '複数の案から選んでもらうときは、question の本文に (a)(b)(c) を書くより questions を使うほうが人間が答えやすい（選択肢を押して答えられる）。',
        'questions は任意で、question（全体の前置き・背景）は必須のまま。',
        '画像やファイルを見せて判断してもらうなら attachments に id を渡す（承認待ちの画面に出る。検査に1つでも落ちたら、積まずに断る）。',
        '各設問は { id, prompt, options: [{ id, label, description?, recommended? }], multiple?, allowOther? }。',
        'id は設問が承認待ちの中で、選択肢は設問の中で一意にする。multiple: true で複数選択、allowOther は既定 true（選択肢の最後に自由入力の「その他」が付く）。',
        'あなたの推しの選択肢には recommended: true を付ける。',
        '例: question: "デプロイ先を決めたい"、questions: [{ id: "target", prompt: "デプロイ先は？", options: [{ id: "railway", label: "Railway", recommended: true }, { id: "fly", label: "Fly.io" }] }, { id: "notify", prompt: "通知する先（複数可）", multiple: true, allowOther: false, options: [{ id: "slack", label: "Slack" }, { id: "mail", label: "メール" }] }]。',
        '人間の回答は「Q1 デプロイ先は？: (a) Railway［推奨］ / その他: …」のような文に畳まれて届き、構造（設問 id → 選んだ選択肢 id）も添えられる。未回答の設問は「未回答」と出る。',
      ].join(' '),
      {
        question: z.string().describe('人間への質問。何を判断してほしいかを具体的に'),
        context: z.string().optional().describe('判断に必要な背景'),
        questions: z
          .array(approvalQuestionSchema)
          .optional()
          .describe(
            '選んで答えてほしい設問（任意）。設問の id は一意、選択肢の id は設問の中で一意（重複は断られる）。' +
              '複数案の提示は question に (a)(b)(c) を書かずこちらへ',
          ),
        managerId: z
          .string()
          .optional()
          .describe('マネージャーからの確認を人間に回す場合、その manager_id'),
        // 生ログの id では通らない: `request_id` は生ログの `tool_use_id` や API の request id とは名前空間が違うため
        requestId: z
          .string()
          .optional()
          .describe(
            'マネージャーからの確認を人間に回す場合、受信箱に届いた requestId。' +
              '人間の回答をこの確認へ返すために必要なので、managerId と必ず対で渡すこと。' +
              '⚠️ 通るのは受信箱に確認として届いた requestId だけである（生ログから拾った id は通らない。形の詳細は manager_send の requestId）',
          ),
        attachments: z
          .array(z.string().min(1))
          .optional()
          .describe(
            '添える添付の id（file_put の応答の id、または人間が添えた添付の id）。承認待ちの画面に出る（画像はその場で表示、それ以外はダウンロード）。' +
              '1件に添えられる個数・合計には人間の発言と同じ上限がある。' +
              'どこにも結ばれていない添付は、確認の宛先の会話へ結ばれる。宛先の会話が無いときは結べないので、file_keep で保存の印を付けた添付だけ渡せる',
          ),
      },
      async (args) => {
        const violation = describeAskHumanViolation(args);
        if (violation !== null) return text(renderAskHumanRefusal(violation));

        const conversationId = await resolveAskHumanConversationId({
          stores,
          managerId: args.managerId,
          getConversationId,
          getWorkConversationId,
        });
        const bound = await bindAskHumanAttachments({
          context,
          stores,
          attachmentIds: args.attachments,
          conversationId,
        });
        if (bound.kind === 'refused') return bound.result;
        const { refs, newlyBound } = bound.attached;
        await context.flushReply?.();
        const approval = buildAskHumanApproval({
          input: args,
          conversationId,
          context,
          attachments: refs,
        });
        await enqueueAskHumanApproval({ stores, context, approval, conversationId, newlyBound });
        return text(renderAskHumanQueued(approval.id, refs.length));
      },
    ),

    // 自己矛盾した要求はキューに積む前に拒否する: 人間の確認画面に壊れた要求を出さないため
    // 許可の記録はここで持たない: 道具から許可を書く経路は作らないため
    tool(
      'request_permission',
      [
        '特定の Bash コマンドの規則を、以降は聞かずに通してよいか人間に確認する。',
        'rule は Bash(<完全なコマンド>) の完全一致か、Bash(<前方一致>:*) の前方一致（語境界で切る）。',
        'allows にはその規則が通すべき具体例、denies には通ってはならない具体例を挙げる——',
        '両方とも検算する（allows が1つでも規則に一致しない・denies が1つでも一致してしまうなら、',
        'この道具はキューに積む前に拒否する）。',
        '積むだけで人間の応答は待たない。人間が定型文でちょうど答えなければ許可は記録されない。',
        '質問文には、同じ道具・同じ先頭の語の直前の拒否（器が返した理由の原文・時刻）が自動で添えられる（コマンドの値は添えない）。',
      ].join(' '),
      {
        rule: z.string().describe('Bash(<完全な文字列>) または Bash(<前方一致>:*) の形の規則'),
        allows: z
          .array(z.string())
          .describe('この規則が通すべき具体的なコマンド例（1件以上、全部が規則に一致すること）'),
        denies: z
          .array(z.string())
          .describe('この規則が拒むべき具体的なコマンド例（1件以上、1件も規則に一致しないこと）'),
        reason: z.string().describe('なぜこの許可が要るか。人間が承認画面で読む理由文'),
      },
      async (args) => {
        // 検算は承認の行に残る値と同じもので行う: 入口で NUL が落ちるので、落とす前の値で検算すると通ったはずの要求が自己矛盾するため
        const request = stripNulDeep(args);
        const violation = describePermissionRequestViolation(request);
        if (violation !== null) return text(renderPermissionRequestRefusal(violation));

        const conversationId = getWorkConversationId();
        const question = buildPermissionQuestion(request, context.recentDenials);
        await context.flushReply?.();
        const approval = buildPermissionApproval({ request, question, conversationId, context });
        await enqueuePermissionApproval({ stores, context, approval, conversationId });
        return text(renderPermissionQueued(approval.id));
      },
    ),

    tool(
      'approvals_list',
      [
        'いま人間の回答を待っている件の一覧。',
        '人間が席に居ないあいだに溜まる。溜まっていても他の仕事は進めてよい。',
        '一覧の質問は抜粋で、全文が要る1件は id を渡して取る。',
        '一覧の各件は作成時刻だけを出す（回答待ちだけの一覧なので、更新はいつも作成と同じ）。',
      ].join(' '),
      {
        id: z
          .string()
          .optional()
          .describe('この1件を全文で読む（一覧に出ている id）。他の条件は無視される'),
        offset: z
          .number()
          .optional()
          .describe(`id で全文を読むとき、何文字目から読むか（${formatIntRangeJa({ min: 0 })}）`),
      },
      async ({ id, offset = 0 }) => {
        const offsetError = describeApprovalsListViolation(offset);
        if (offsetError !== null) return text(offsetError);
        if (id !== undefined) {
          const read = await readApprovalForFullText(stores.jobs, id);
          if (read.kind === 'unreadable') return text(describeUnreadableApproval(id));
          if (read.kind === 'missing') return text(renderApprovalsListMissing(id));
          return text(renderApprovalFull(read.approval, offset));
        }

        const approvalList = await stores.jobs.listApprovals({ pendingOnly: true });
        const pending = sortPendingApprovals(approvalList.entries);
        // 読めない行は一覧から消さず、件数と id で言う
        const unreadableNote = describeUnreadableApprovals(approvalList.unreadable);
        if (pending.length === 0) return text(renderApprovalsListEmpty(unreadableNote));
        const items = renderApprovalListItems(pending);
        const notes = renderApprovalListNotes(unreadableNote);
        if (fillListingBudget(items, APPROVAL_LIST_BUDGET, false).rest === 0) {
          return text(renderApprovalListAll(items, notes));
        }
        return text(renderApprovalListIndexed({ pending, items, notes }));
      },
    ),

    // `approvals_list` の `id` モードへ相乗りさせない: 承認の口（`ask_human` / `approvals_list`）の形を変えないと決めているため
    tool(
      'approval_trace',
      [
        '承認への人間の答えと、その答えを受けたターンで自分が取った行動（判断・記憶の更新・道具・返答）を対で並べる。',
        '答えの後で自分が何をしたか、答えと行動が食い違っていないかを確かめるための口で、解釈や一般化は足さない。',
        '対が無いときは、まだ答えが無い／ターンが無い／記録を始める前の答え／記録が動いていない疑い、を分けて言う。',
        '行動は抜粋で、全文は日誌の id を journal_read に渡して取る。',
      ].join(' '),
      {
        id: z.string().describe('承認の id（approvals_list や日誌の escalation に出ている id）'),
      },
      async ({ id }) => {
        let trace: Awaited<ReturnType<typeof traceApproval>>;
        try {
          trace = await traceApproval(stores, id);
        } catch (error) {
          if (error instanceof UnreadableApprovalError) return text(describeUnreadableApproval(id));
          throw error;
        }
        if (trace === null) return text(`承認 ${id} は無い（id が違う）。`);
        return text(
          renderApprovalTrace(trace, {
            budget: APPROVAL_TRACE_BUDGET,
            summaryLimit: APPROVAL_TRACE_SUMMARY_EXCERPT,
            detailHint: '（行動は抜粋。全文は journal_read id=<日誌の id> で取れる）',
          }),
        );
      },
    ),

    // 自動 `deny` は選択肢として持たない: 取り下げの場面で人間は何も言っておらず、機械が人間の承認を偽造することになるため
    // `jobId`/`requestId` を持つ件を取り下げ不可にしない: マネージャー自体が既に停止している場合に詰むため
    tool(
      'approval_withdraw',
      [
        '未回答の承認待ちを、理由付きで取り下げる。行は消えず、取り下げた事実と理由が残る。',
        '回答済みの件は取り下げられない（先に answered ならここでは断られる）。',
        '⚠️ マネージャーからの許可確認を人間へ回した件（jobId/requestId 付き）を取り下げても、',
        'そのマネージャーは自動では解放されない——待ったままなら manager_send（decision 付き）で',
        '自分から答えること。ここでの取り下げは「人間の承認キューから消す」だけである。',
      ].join(' '),
      {
        id: z.string().describe('approvals_list に出ている id'),
        reason: z
          .string()
          .describe(
            `なぜ取り下げるか（不要になった経緯・自分で答えを見つけた等。${formatStringLengthJa({ min: 1 })}）。` +
              '人間はこれを読んで後から否定する',
          ),
      },
      async ({ id, reason }) => {
        const reasonError = describeApprovalWithdrawViolation(reason);
        if (reasonError !== null) return text(reasonError);
        const read = await readApprovalForWithdraw(stores.jobs, id);
        if (read.kind === 'unreadable') return text(describeUnreadableApproval(id));
        if (read.kind === 'missing') return text(renderApprovalWithdrawMissing(id));
        const existing = read.approval;
        const settledRefusal = renderApprovalWithdrawSettled(id, existing);
        if (settledRefusal !== null) return text(settledRefusal);
        const withdrawnAt = new Date().toISOString();
        const write = await writeApprovalWithdrawn(stores.jobs, id, withdrawnAt, reason);
        if (write.kind === 'unreadable') return text(describeUnreadableApproval(id));
        if (write.kind === 'lost') {
          const lostRefusal =
            write.settledNow === undefined
              ? null
              : renderApprovalWithdrawSettled(id, write.settledNow);
          return text(lostRefusal ?? renderApprovalWithdrawMissing(id));
        }
        await journalApprovalWithdrawn(stores.journal, existing, id, withdrawnAt, reason);
        return text(renderApprovalWithdrawn(id, existing));
      },
    ),
  ];
}
