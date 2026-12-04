import { describeAnsweredVia } from '@alteroid/core/answered-via';
import {
  approvalStateOf as coreApprovalStateOf,
  isApprovalFieldSet,
  type ApprovalState,
} from '@alteroid/core/approval-state';
import { PERMISSION_GRANT_CONSENT_PHRASE } from '@alteroid/core/permission-grant-consent';
import { lazy, Suspense, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { Link } from 'react-router';

import { formatRelativeAtMinute, useMinuteNow } from '~/lib/use-now';
import { isApprovalSending, markApprovalSending, useApprovalSending } from '~/lib/approval-sending';

import {
  ApprovalCard,
  ErrorNote,
  type ApprovalQuestionsAnswer,
  type ApprovalQuestionsDraft,
} from '@alteroid/ui';
import { useAnswerApproval, useAuth } from '@alteroid/swr';
import {
  chatDraftEpoch,
  formatDateTime,
  settleStoredApprovalDraft,
  summarizeQuestions,
} from '@alteroid/logic';
import type { PendingApproval } from '@alteroid/logic';

// `lazy` で読む（`routes/chat.tsx` と同じ）: バンドル予算のため、最初の読み込みへ入れない
const MessageAttachments = lazy(() => import('~/components/message-attachments'));

export function isApprovalAnswered(approval: PendingApproval): boolean {
  return isApprovalFieldSet(approval.answeredAt);
}

/** 両方 true の行が来たら取り下げを優先する。 */
export function isApprovalWithdrawn(approval: PendingApproval): boolean {
  return isApprovalFieldSet(approval.withdrawnAt);
}

/** 承認の状態は画面ごとに導かず、core の 1 つの関数で決める（`@alteroid/core/answered-via`）。両方立った行は取り下げ。 */
export function approvalStateOf(approval: PendingApproval): ApprovalState {
  return coreApprovalStateOf(approval);
}

/** 日付なしの入口を返す。回答済み詳細の日付はデーモンの `localDate()` で決まり id だけでは組めないので、入口が正しい日へ replace で移す。 */
export function approvalDetailPath(approvalId: string): string {
  return `/approvals/item/${encodeURIComponent(approvalId)}`;
}

export interface SentApprovalDraft {
  text: string;
  questions?: ApprovalQuestionsDraft;
}

export function ApprovalAnswerCard({
  approval,
  draft,
  onDraftChange,
  questionsDraft,
  onQuestionsDraftChange,
  onAnswered,
  onFailed,
  hideFailureWhenSettled = false,
  bulkError,
  bulkBusy = false,
  onSendingChange,
  footer,
  trailing,
  showSettledAt = false,
}: {
  approval: PendingApproval;
  draft?: string;
  onDraftChange?: (text: string) => void;
  questionsDraft?: ApprovalQuestionsDraft;
  onQuestionsDraftChange?: (draft: ApprovalQuestionsDraft) => void;
  /** `sent`（実際に送ったもの）と同じときだけ親は畳む。応答を待つ間に打ち足した分を消さないため。 */
  onAnswered?: (sent: SentApprovalDraft) => void;
  onFailed?: (error: unknown) => void;
  hideFailureWhenSettled?: boolean;
  bulkError?: string;
  bulkBusy?: boolean;
  onSendingChange?: (sending: boolean) => void;
  footer?: ReactNode;
  trailing?: ReactNode;
  showSettledAt?: boolean;
}) {
  const answerApproval = useAnswerApproval();
  const now = useMinuteNow();
  const [busy, setBusy] = useState(false);
  // state は次の描画まで古いので、同じ描画の中の2回目の押下は ref で止める。
  const sendingRef = useRef(false);
  // 画面を離れて戻ってきたカード（作り直された）にも、送っている途中であることを伝える
  const sendingElsewhere = useApprovalSending(approval.id);
  const [failure, setFailure] = useState<unknown>(undefined);
  const [ownDraft, setOwnDraft] = useState('');
  const currentDraft = draft ?? ownDraft;
  const changeDraft = onDraftChange ?? setOwnDraft;

  const state = approvalStateOf(approval);

  // 資格が読めるまでは言わない（`undefined`）。daemon は持ち主の鍵・認証無効（`open`）の回答を operator とし、core は operator の許可を記録しない
  const auth = useAuth();
  const permissionRecording: 'records' | 'not-recorded-operator' | undefined =
    auth.status === 'ready' && auth.account !== null
      ? 'records'
      : (auth.status === 'ready' && auth.operator) || auth.status === 'open'
        ? 'not-recorded-operator'
        : undefined;

  async function send(request: () => Promise<void>, sent: SentApprovalDraft) {
    // 送信中（このカード・まとめ送信・アンマウント前の別のカード）は何もしない: 同じ承認を二重に送らない。
    if (sendingRef.current || bulkBusy || isApprovalSending(approval.id)) return;
    sendingRef.current = true;
    markApprovalSending(approval.id, true);
    // 送り始めた時点の epoch: 応答までにログアウトを挟んだら、保存側の下書きを書き戻さない
    const epoch = chatDraftEpoch();
    onSendingChange?.(true);
    setBusy(true);
    setFailure(undefined);
    try {
      await request();
      // 保存側の下書きもここで畳む: 応答を待つ間に画面を離れていると、画面の onAnswered は届かず（アンマウント済み）、
      // 戻ったときに送る前の下書きが読み直されて「送らなかった下書き」として出るため
      settleStoredApprovalDraft(approval.id, sent, epoch);
      onAnswered?.(sent);
    } catch (caught) {
      setFailure(caught);
      onFailed?.(caught);
    } finally {
      sendingRef.current = false;
      markApprovalSending(approval.id, false);
      setBusy(false);
      onSendingChange?.(false);
    }
  }

  async function submit(text: string) {
    if (text.trim() === '') return;
    await send(() => answerApproval(approval.id, text), { text, questions: undefined });
  }

  async function submitQuestions({ selections, supplement }: ApprovalQuestionsAnswer) {
    if (selections.length === 0 && supplement === undefined) return;
    await send(
      () =>
        answerApproval(approval.id, supplement, selections.length === 0 ? undefined : selections),
      { text: '', questions: questionsDraft },
    );
  }

  const hasFailure =
    failure !== undefined &&
    failure !== null &&
    !(hideFailureWhenSettled && state !== 'unanswered');
  const errors =
    hasFailure || bulkError !== undefined ? (
      <>
        <ErrorNote error={hasFailure ? failure : undefined} />
        {bulkError !== undefined && (
          <ErrorNote
            error={`まとめて送った回答は通らなかった: ${bulkError}`}
            className={hasFailure ? 'mt-2' : undefined}
          />
        )}
      </>
    ) : undefined;

  return (
    <ApprovalCard
      state={state}
      time={
        <>
          <span>{formatDateTime(approval.createdAt)}</span>
          <span>({formatRelativeAtMinute(approval.createdAt, now)})</span>
          {showSettledAt && state === 'answered' && approval.answeredAt != null && (
            <span>回答: {formatDateTime(approval.answeredAt)}</span>
          )}
          {showSettledAt && state === 'withdrawn' && approval.withdrawnAt != null && (
            <span>取り下げ: {formatDateTime(approval.withdrawnAt)}</span>
          )}
        </>
      }
      jobLink={
        approval.jobId !== undefined && approval.jobId !== null ? (
          <>
            {'マネージャー: '}
            <Link to={`/managers/${approval.jobId}`} className="hover:underline">
              詳細を見る
            </Link>
          </>
        ) : undefined
      }
      question={approval.question}
      context={approval.context ?? undefined}
      attachments={
        approval.attachments !== undefined && approval.attachments.length > 0 ? (
          <Suspense fallback={null}>
            <MessageAttachments attachments={approval.attachments} />
          </Suspense>
        ) : undefined
      }
      answer={approval.answer ?? undefined}
      /* 記録が無い古い行では渡さない（「わからない」を「operator ではない」に化けさせない）。 */
      answeredVia={approval.answeredVia ? describeAnsweredVia(approval.answeredVia) : undefined}
      withdrawnReason={approval.withdrawnReason ?? undefined}
      draft={currentDraft}
      onDraftChange={changeDraft}
      onSubmit={(text) => void submit(text)}
      questions={approval.questions ?? undefined}
      questionsSummary={
        approval.questions && approval.questions.length > 0
          ? summarizeQuestions(approval.questions)
          : undefined
      }
      onSubmitQuestions={(answer) => void submitQuestions(answer)}
      // 許可の承認だけ定型文を送る: core は答えがちょうどこの文のときだけ許可を記録するため（既定の「はい、進めてよい」では記録されない）
      {...(approval.permissionRequest === undefined
        ? {}
        : {
            allowAnswer: PERMISSION_GRANT_CONSENT_PHRASE,
            allowRecordsPermission: permissionRecording,
          })}
      {...(questionsDraft === undefined || onQuestionsDraftChange === undefined
        ? {}
        : { questionsDraft, onQuestionsDraftChange })}
      busy={busy || bulkBusy || sendingElsewhere}
      footer={footer}
      error={errors}
      trailing={trailing}
    />
  );
}
