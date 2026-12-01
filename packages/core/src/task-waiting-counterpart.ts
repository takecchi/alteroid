import type { Job, PendingApproval, Task } from './schema.js';
import type { Stores } from './store.js';
import { isAwaitingBackgroundHold } from './job-awaiting-background.js';
import { isManagerInFlight } from './job-status-running.js';
import { isWithinTaskFollowGrace } from './task-follow-grace.js';

// `waiting`（PRD: 委譲か人間の返事を待っている）の task に、待つ相手が結び付いているかの判定。判定を持つのはこのファイルだけで、
// クローンの道具・発意の入力・HTTP API・CLI・画面はここを使う（各口で書き直さない）。器は状態を動かさない: 名指しするだけで、戻す・押す・閉じるはクローンが決める。
// 報告の本文は読まない（返事の文面から約束を機械で読み取らない）。結び付きは `Job.taskId`・承認待ちの `taskIds` / `conversationId` の構造だけで見る。

/**
 * manager: 走っている委譲（保留・猶予の内を含む）が結び付いている / approval: 答えの無い問いが task か起点の会話に在る /
 * none: どちらも無い / unknown: 台帳を読めず、無いと言い切れない（名指ししない。none に倒さない）。
 */
export const WAITING_COUNTERPARTS = ['manager', 'approval', 'none', 'unknown'] as const;
export type WaitingCounterpart = (typeof WAITING_COUNTERPARTS)[number];

type DelegationJob = Pick<Job, 'status' | 'taskId' | 'awaitingBackgroundSince' | 'endedAt'>;

/**
 * 結び付いた task を、まだ倒さない委譲か（走っている・背景処理待ちの保留の内・報告由来 done の猶予の内）。
 * 見回りが倒す線と同じ3つ（`selectWaitingReplyTasks` と共有する。線が2か所に割れると、片方だけが名指しの対象になる）。
 */
export function isDelegationKeepingTaskWaiting(job: DelegationJob, nowMs: number): boolean {
  return (
    isManagerInFlight(job.status) ||
    isAwaitingBackgroundHold(job, nowMs) ||
    isWithinTaskFollowGrace(job, nowMs)
  );
}

export function collectDelegatedTaskIds(
  jobs: readonly DelegationJob[],
  nowMs: number,
): Set<string> {
  const delegated = new Set<string>();
  for (const job of jobs) {
    if (isDelegationKeepingTaskWaiting(job, nowMs) && job.taskId !== undefined) {
      delegated.add(job.taskId);
    }
  }
  return delegated;
}

/** 判定の材料（委譲の台帳と承認待ちの台帳）。`complete` が偽なら、その軸は読めない行・読み失敗があり、無いとは言い切れない。 */
export interface WaitingCounterpartLedger {
  delegatedTaskIds: ReadonlySet<string>;
  jobsComplete: boolean;
  questionTaskIds: ReadonlySet<string>;
  questionConversationIds: ReadonlySet<string>;
  approvalsComplete: boolean;
}

export function buildWaitingCounterpartLedger(input: {
  jobs: readonly DelegationJob[] | null;
  jobsUnreadable: number;
  approvals: readonly Pick<PendingApproval, 'taskIds' | 'conversationId'>[] | null;
  approvalsUnreadable: number;
  nowMs: number;
}): WaitingCounterpartLedger {
  const questionTaskIds = new Set<string>();
  const questionConversationIds = new Set<string>();
  for (const approval of input.approvals ?? []) {
    for (const taskId of approval.taskIds ?? []) questionTaskIds.add(taskId);
    if (approval.conversationId !== undefined) questionConversationIds.add(approval.conversationId);
  }
  return {
    delegatedTaskIds: collectDelegatedTaskIds(input.jobs ?? [], input.nowMs),
    jobsComplete: input.jobs !== null && input.jobsUnreadable === 0,
    questionTaskIds,
    questionConversationIds,
    approvalsComplete: input.approvals !== null && input.approvalsUnreadable === 0,
  };
}

/**
 * 台帳を読む。読み失敗は投げずに、その軸を `complete: false` にする（呼び手が「判定できなかった」と断れるように）。
 * `pendingOnly: true` は答えが無く取り下げられてもいない問いだけ（`approvalStateOf` が 'unanswered'）。
 */
export async function readWaitingCounterpartLedger(
  stores: Pick<Stores, 'jobs'>,
  nowMs: number,
): Promise<WaitingCounterpartLedger> {
  let jobs: readonly DelegationJob[] | null = null;
  let jobsUnreadable = 0;
  try {
    const read = await stores.jobs.listJobsWithUnreadable();
    jobs = read.jobs;
    jobsUnreadable = read.unreadable.length;
  } catch {
    // 読めなかった軸は null のまま（complete が偽になり、unknown へ倒れる）
  }
  let approvals: readonly Pick<PendingApproval, 'taskIds' | 'conversationId'>[] | null = null;
  let approvalsUnreadable = 0;
  try {
    const read = await stores.jobs.listApprovals({ pendingOnly: true });
    approvals = read.entries;
    approvalsUnreadable = read.unreadable.length;
  } catch {
    // 同上
  }
  return buildWaitingCounterpartLedger({
    jobs,
    jobsUnreadable,
    approvals,
    approvalsUnreadable,
    nowMs,
  });
}

/** `waiting` の task だけに判定する（それ以外は `undefined`）。見つかった相手は読めない行があっても有効で、`none` だけが読み切れたときに限る。 */
export function judgeWaitingCounterpart(
  task: Pick<Task, 'id' | 'status' | 'originConversationId'>,
  ledger: WaitingCounterpartLedger,
): WaitingCounterpart | undefined {
  if (task.status !== 'waiting') return undefined;
  if (task.id !== '') return 'manager'; // MUTATION
  if (ledger.delegatedTaskIds.has(task.id)) return 'manager';
  if (
    ledger.questionTaskIds.has(task.id) ||
    (task.originConversationId !== undefined &&
      ledger.questionConversationIds.has(task.originConversationId))
  ) {
    return 'approval';
  }
  return ledger.jobsComplete && ledger.approvalsComplete ? 'none' : 'unknown';
}
