import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { basename } from 'node:path';

import type { query, SessionKey, SessionStore } from '@anthropic-ai/claude-agent-sdk';

import type {
  AgentContentBlock,
  AgentEvent,
  AgentRuntimeFacts,
  AgentTurnEnded,
  AgentTurnUsage,
} from './agent-events.js';
import type {
  AgentContextOutcome,
  AgentPreCompactRecord,
  AgentPreToolDecision,
  AgentPreToolRecord,
  AgentToolAuditFailureRecord,
  AgentToolAuditRecord,
} from './agent-hooks.js';
import type {
  AgentClonePlugin,
  AgentCloneDriver,
  AgentCloneSession,
  AgentCloneSessionSpec,
  AgentCloneTools,
} from './agent-clone-session.js';
import type { AgentProvider } from './agent-ports.js';
import type { AgentInputImage, AgentUserInput } from './agent-session.js';
import { ClaudeCloneDriver } from './claude-clone-driver.js';
import { CLAUDE_PROVIDER } from './claude-provider.js';
import { describeArchiveContinuityForJournal } from './archive-continuity.js';
import {
  CONTEXT_USAGE_READ_TIMEOUT_MS,
  contextUsageObservationOf,
  contextUsageWithin,
  failedContextUsageObservation,
} from './context-usage.js';
import {
  CLONE_INTERRUPT_TIMEOUT_MS,
  controlRequestWithin,
  ControlRequestTimeoutError,
} from './control-deadline.js';
import {
  completedTimerRoundVerdict,
  restoredInboxEventVerdict,
  type RestoredInboxEventVerdict,
} from './inbox-staleness.js';
import { resolveTokenSavingExcerpt } from './token-saving-switches.js';
import {
  describeAnthropicRoute,
  describeToolSearch,
  inspectAnthropicRoute,
  inspectToolSearch,
  type AnthropicRouteLayer,
} from './anthropic-route-env.js';
import { collectRunnerModelLines, collectRunnerRouteLines } from './manager-models.js';
import { distillSucceededEntry } from './distill-gap.js';
import { describeFirstTurnToolSearch } from './boot-tool-search-observed.js';
import { stampingJournal } from './approval-trace.js';
import { redactErrorText } from './denial-input-head.js';
import {
  WorkerLimitNotices,
  workerLimitIdentities,
  workerLimitLabel,
} from './runner-worker-limit-notice.js';
import { excerpt } from './excerpt.js';
import { readHumanTurnContext } from './human-turn-context.js';
import {
  EXTERNAL_JOURNAL_LIMIT,
  hasReportFiles,
  humanConversationHeader,
  humanTurnFlowLines,
  humanTurnText,
  isManagerReport,
  managerPrompt,
  managerReportBatchRender,
  externalBatchPrompt,
  externalBatchUnrenderedIds,
  mixedSignalBatchPrompt,
  MANAGER_REPORT_BODY_LIMIT,
  payloadText,
  renderPayload,
  type ConfirmationLiveness,
  type ExternalEvent,
  type HumanMessage,
  type ManagerOrigin,
  type ManagerReportMessage,
  type MixableSignal,
  type MixedBatchItem,
} from './clone-batch-prompts.js';
import { CloneBatchMerge, externalMergeKey, MERGED_BATCH_SIZE_LIMIT } from './clone-batch-merge.js';
import { CloneDailyReport } from './clone-daily-report.js';
import { CloneTaskTidy } from './clone-task-tidy.js';
import { CloneDenialJournal } from './clone-denial-journal.js';
import { CloneDigest } from './clone-digest.js';
import { CloneApprovalAnswers } from './clone-approval-answers.js';
import { buildHumanAnswerPrompt } from './clone-human-answer-prompt.js';
import {
  describeFailedTimerRetryClause,
  describeRestoreUnreadPassEnd,
  describeRestoreUnreadPassStart,
  describeStaleRedeliveryDropped,
  redeliveredLiveHeadline,
  redeliveryNoticeFor,
} from './clone-redelivery-text.js';
import { CloneGraves } from './clone-graves.js';
import { CloneToolUseJournal } from './clone-tool-use-journal.js';
import {
  MAX_UTF8_BYTES_PER_CODE_POINT,
  readTranscriptTail,
  tailOf,
} from './clone-transcript-tail.js';
export { MAX_UTF8_BYTES_PER_CODE_POINT };
import {
  EXCHANGE_KIND_DECISION_PREFIX,
  EXCHANGE_KIND_FAILURE_PREFIX,
  EXCHANGE_KIND_GAUGE_PREFIX,
  EXCHANGE_KIND_RECOVERY_PREFIX,
  EXCHANGE_KIND_REPLY_PREFIX,
  EXCHANGE_KIND_THINNING_PREFIX,
} from './exchange-kind.js';
import {
  DAEMON_ATTACHMENT_USAGE_SOURCE,
  DAEMON_CLONE_SESSION_SOURCE,
  DAEMON_RUNNER_REGISTRY_SOURCE,
  DAEMON_TOKEN_POOL_REOPENED_SOURCE,
  isDaemonSelfNotice,
  staleObservedRecoveryNoticeEvent,
} from './daemon-self-notice.js';
import {
  inboxCollapseKey,
  isHumanOriginated,
  removeInboxEventsAndStopDelivery,
} from './inbox-backlog.js';
export { isHumanOriginated };
import {
  inboxEventShape,
  journalEntryShape,
  noteBackgroundFailure,
  noteDroppedInboxEvent,
  noteDroppedRecord,
  noteDuplicateHumanAnswer,
  noteInboxEventKeptInMemoryOnly,
  noteCloneSessionIdNotRecorded,
  noteInboxEventLost,
  noteInboxEventRefused,
  noteUnreadableRecord,
  reasonOf,
} from './dropped-record.js';
import { readNumberEnv, unreadableEnvRecordNote } from './env-value-not-used.js';
import type {
  AnswerApprovalVia,
  ChatQueuePending,
  ChatQueueStatus,
  ClonePluginLoadObservation,
  CloneHost,
  InterruptOutcome,
  InterruptTarget,
  PendingMessage,
  PendingMessageState,
  PostPersistOutcome,
  ReopenSessionOptions,
  ReopenSessionResult,
  SessionRefusalWindow,
} from './host.js';
import { HELD_FORCE_FOLD_AFTER_MS } from './held-messages.js';
import { cloneSessionReopenedNudge, type NudgeTask, RunnerOwedWake } from './runner-owed-wake.js';
import { createRunnerRegistry, type RunnerClient } from './runner-protocol.js';
import {
  createManagerPool,
  type CodexAuthRunnerSync,
  type ManagerPool,
  type ManagerPoolOptions,
  type ManagerSummary,
  type WorkerToolEvent,
} from './manager.js';
import {
  describeMemoryDuplicateHeadings,
  describeMemoryTidyTargets,
  renderMemoryDocuments,
  renderMemoryDocumentsWithBake,
} from './memory.js';
import { MODEL_SETTINGS_APPLIES_FROM, type ModelSettingsRead } from './model-settings.js';
import { resolveModelTier } from './model-tier.js';
import { heuristicChars } from './quantity.js';
import { resolvePermissionModeFor, type PermissionModeName } from './permission-mode.js';
import { resolveEnvSwitch } from './env-switch.js';
import { placedEnvValue } from './placed-env.js';
import type { ProfileApplier } from './profile.js';
import { resolveCredentialRows, type CredentialService } from './credential-service.js';
import type { McpServerService } from './mcp-server-service.js';
import { type DelegatedPermissionRuleService } from './delegated-permission-rules.js';
import type { McpServers } from './mcp-servers.js';
import { isManagerInFlight } from './job-status-running.js';
import type { PluginDistributionService } from './plugin-distribution-service.js';
import { PLUGIN_SCOPES_FOR_CLONE, extractPluginsForScopes } from './plugin-extract.js';
import { describePluginLoadForJournal } from './plugin-load-journal.js';
import { summarizeRemovedForJournal } from './plugin-removed-summary.js';
import type { ProfileService } from './profile-service.js';
import { describeSituationUnavailable } from './situation.js';
import { autoCloseRepliedTasks, opensHumanTask } from './task-auto-done.js';
import type { TurnReplyVia } from './task-auto-done.js';
import { isTaskClosed } from './task.js';
import type { AttachmentRef, TurnFailureKind } from './schema.js';
import { DEFAULT_TOKEN_COOLDOWN_MS } from './token-pool.js';
import { parseNoticeResetAt } from './usage-reset-text.js';
import type { RunnerRegistry } from './runner-protocol.js';
import {
  buildCloneSystemPrompt,
  buildDistillPrompt,
  buildExternalEventPrompt,
  buildSelfInitiativePrompt,
  buildTimerPrompt,
} from './prompt.js';
import { DAILY_REPORT_KIND, TASK_TIDY_KIND, localDate } from './schedule.js';
import type { ScheduleStatus } from './schedule.js';
import type {
  ApprovalSelection,
  ChatStreamEvent,
  ContextUsageObservation,
  InboxEvent,
  InboxEventType,
  JournalEntry,
  JournalEntryInput,
  PendingApproval,
  PermissionGrant,
  ScheduledRequest,
} from './schema.js';
import {
  describePermissionRuleMissCause,
  explainPermissionRuleMiss,
  matchPermissionRule,
} from './permission-rule.js';
import { commandHeadWord } from './denial-shape.js';
import { resolveBuildRevision, resolveBuildTime } from './revision.js';
import type { CloneRuntimeFacts, SelfFacts } from './self.js';
import { UnreadableApprovalError } from './store.js';
import type { PendingInboxEvent, Stores } from './store.js';
import { createCloneMcpServer, createCloneTools, type ToolContext } from './tools.js';
import { CloneDelivery } from './clone-delivery.js';
import { CloneProgress } from './clone-progress.js';
import { CloneDistillMemoryState } from './clone-distill-memory-state.js';
import { ClonePromptSnapshotState, type ClonePromptSnapshot } from './clone-prompt-snapshot.js';
import { quotaNoticeOfEnded, quotaNoticeOfError } from './clone-distill-quota-notice.js';
import { describeReopenArchive } from './clone-reopen.js';
import {
  describeFailureJournalLine,
  describeHeldEscalationJournal,
  describeHumanFailureLine,
  describeRefusalHaltedJournal,
  describeRefusalStreakJournal,
  describeThinnedHumanFailure,
  describeUnproductiveUsageBlockFoldJournal,
  refusalOfFailure,
} from './clone-failure-text.js';
import {
  REFUSAL_AUTO_REOPEN_ACTOR,
  REFUSAL_STREAK_THRESHOLD,
  describeRefusalHalted,
  describeRefusalNotReopened,
  describeRefusalReopened,
  resolveRefusalAutoReopen,
} from './clone-refusal.js';
import { CloneNotices } from './clone-notices.js';
import {
  CloneTurnNotices,
  RECOVERED_FOLD_KINDS,
  type RecoveredFoldKind,
} from './clone-turn-notices.js';
import { CloneSdkSession } from './clone-sdk-session.js';
import { attachmentCopiesDir } from './attachment-fetch.js';
import type { TurnAttachmentLimits } from './attachment.js';
import { resolveTurnAttachmentGroups } from './attachment-turn.js';
import {
  redactImagesInEntries,
  redactImagesInTranscriptYielding,
} from './transcript-image-redaction.js';
import { canonicalizeTranscriptLinesYielding } from './transcript-canonical-lines.js';
import { inspectBashEnvDump, resolveEffectiveBashEnvGuard } from './bash-env-guard.js';
import { createSecretValueRedactor, type SecretValueRedactor } from './secret-value-redaction.js';
import { stripNul } from './nul-guard.js';
import { composeTurnInputText, turnInputEntry, type TurnInputText } from './turn-input.js';
import { buildTurnInputEntry, type TurnInputObservation } from './turn-input-observation.js';
import { CloneTaskIntake } from './clone-task-intake.js';
import { CloneTurnInput } from './clone-turn-input.js';
import { CloneUsageLedger } from './clone-usage-ledger.js';
import { TurnTimer } from './turn-timing.js';
import { turnReachedModel } from './turn-reached-model.js';
import type { AccountUsageState } from './usage-snapshot.js';
import type { DelegationModelVerifier } from './delegation-model.js';
import { CLONE_ACTOR_ID, CLONE_DISTILL_ACTOR_ID } from './usage.js';
import {
  classifyFailedTurnUsageNotice,
  classifyUsageNotice,
  describeUsageNotice,
  mergeRateLimitFacts,
  rateLimitMemoryKey,
  usageTransitionOf,
  type RateLimitFacts,
  type UsageLimitNotice,
} from './usage-limits.js';
import type { TokenRotatorObservation } from './token-rotator.js';
import { assistantFailureOf, turnFailureKindOf, type SdkFailure } from './sdk-failure.js';
import { describeProbeError } from './usage-probe.js';
import {
  describeDroppedSignals,
  describeDroppedSignalsForJournal,
  describeSettledDroppedSignalsForJournal,
  digestOfDroppedSignal,
  DROPPED_SIGNAL_NOTICE_MAX,
  mergeDroppedSignals,
  type DroppedSignalDigest,
} from './dropped-signals.js';
import { readDroppedSignalsFromJournal } from './dropped-signals-journal.js';
import {
  classifyContextWindowFailure,
  type ContextWindowFailure,
} from './context-window-failure.js';

export {
  DAEMON_ATTACHMENT_USAGE_SOURCE,
  DAEMON_RUNNER_REGISTRY_SOURCE,
  DAEMON_TOKEN_POOL_REOPENED_SOURCE,
  isDaemonSelfNotice,
  staleObservedRecoveryNoticeEvent,
};
export {
  staleObservedRecoveryForBlockedKey,
  tokenPoolReopenedPayload,
  type TokenPoolReopenedPayload,
} from './daemon-self-notice.js';

// row-folded は待ち行列から抜かない: 抜くと `CloneBatchMerge.mergedExternalBatch` の束ね読み（件数と全件の届いた時刻）が消えるため
type PendingCollapseVerdict = 'pass' | 'folded' | 'row-folded';

/** SSE の `text` には入れない: Web の `pendingOwnLines` がこの区切りありとなしの両方で照合するため。 */
const REPLY_MESSAGE_SEPARATOR = '\n\n';

/** 未書き込みの分だけを見る: ターンの先頭や承認カードで割った直後（`replyWritten`）に区切りを置くと、行頭に空行が付くため。 */
function appendReply(turn: Turn, text: string): void {
  if (turn.replySeparatorPending && text.length > 0) {
    turn.replySeparatorPending = false;
    if (turn.reply.slice(turn.replyWritten).trim().length > 0) {
      turn.reply += REPLY_MESSAGE_SEPARATOR;
    }
  }
  turn.reply += text;
}

export const CLONE_MODEL = 'opus';

// セッションを開くときにだけ読み直す（`#openSessionModel`）: 走行中の SDK セッションのモデルは差し替えられず、途中で読み直すと蒸留のサイドクエリだけがずれるため
export const CLONE_MODEL_ENV_KEY = 'ALTEROID_CLONE_MODEL';

export function resolveCloneModel(env: NodeJS.ProcessEnv = process.env): string {
  return resolveModelTier(env, CLONE_MODEL_ENV_KEY, CLONE_MODEL);
}

export type CloneModelSource = 'setting' | 'env' | 'default';

export interface CloneModelDecision {
  model: string;
  source: CloneModelSource;
  /** 設定が読めなかったときの理由。読めないときは環境変数の既定へ倒すが、倒したことは見える形で残す。 */
  settingsUnreadable?: string;
}

/**
 * クローンのセッションを開くときのモデルを決める。優先は「設定 > 環境変数 `ALTEROID_CLONE_MODEL` > 組み込みの既定」。
 * 設定が読めないときは、開くのを止めず環境変数の既定で開く（クローンが止まると人間が設定を直す入口も要らなくなるため）。
 * 黙らない: 呼び手が `settingsUnreadable` を日誌と `self_status` に出す。
 */
export function decideCloneModel(
  read: ModelSettingsRead,
  env: NodeJS.ProcessEnv = process.env,
): CloneModelDecision {
  const fromEnv = {
    model: resolveCloneModel(env),
    source: placedCloneModel(env) === null ? ('default' as const) : ('env' as const),
  };
  if (read.state === 'unreadable') return { ...fromEnv, settingsUnreadable: read.reason };
  const setting = read.settings.clone?.model;
  return setting === undefined ? fromEnv : { model: setting, source: 'setting' };
}

// 「既定と違うか」で言い換えない: 置いた値が既定と同じでも「置いた」であり、`self_status` が返すのは承認が置かれているかのため
export function placedCloneModel(env: NodeJS.ProcessEnv = process.env): string | null {
  return placedEnvValue(env, CLONE_MODEL_ENV_KEY);
}

export const CLONE_PERMISSION_MODE_ENV_KEY = 'ALTEROID_CLONE_PERMISSION_MODE';

// 切れる口を消さない: 順序付けは方針であり、「切れない」にすると器が優先順位を握って動かせなくなるため
export const CLONE_HUMAN_PRIORITY_ENV_KEY = 'ALTEROID_CLONE_HUMAN_PRIORITY';

// 未設定・空・空白は有効のまま: 「読めなかった」を「切られた」と読むと、変数が届かなかっただけの器で人間の待ちが黙って戻るため
export function resolveCloneHumanPriority(env: NodeJS.ProcessEnv = process.env): boolean {
  return resolveEnvSwitch(env, CLONE_HUMAN_PRIORITY_ENV_KEY, true, 'クローンの人間優先の設定');
}

export function resolveClonePermissionMode(
  env: NodeJS.ProcessEnv = process.env,
): PermissionModeName {
  return resolvePermissionModeFor(env, CLONE_PERMISSION_MODE_ENV_KEY);
}

export function placedClonePermissionMode(env: NodeJS.ProcessEnv = process.env): string | null {
  return placedEnvValue(env, CLONE_PERMISSION_MODE_ENV_KEY);
}

/** 生ログの大きさの測りの結果。測れなかった理由を分けて持つ。 */
type RawLogMeasure =
  | { readonly state: 'measured'; readonly bytes: number | null }
  | { readonly state: 'no_store' }
  | { readonly state: 'no_project_key' }
  | { readonly state: 'failed' };

// この値を上げない: 巨大セッションを resume すると JSON.parse の結果が V8 ヒープ 4 GiB を使い切って落ちるため（天井の半分 ÷ 展開倍率4 ＝ 512 MiB）
const RESUME_SIZE_BUDGET_BYTES = 512 * 1024 * 1024;

// 使い切ったら諦める: 恒常的な失敗で回り続けないため
export const DAILY_REPORT_RETRY_DELAYS_MS: readonly number[] = [
  10 * 60_000,
  30 * 60_000,
  2 * 3_600_000,
  6 * 3_600_000,
  12 * 3_600_000,
];

// 使い切っても諦めず、最後の間隔で拾えるまで続ける: 起動時の読み直しは1回きりで、諦めると前の器の未読（人間の発言・報告）が次の再起動まで誰にも配られないため
const RESTORE_UNREAD_RETRY_DELAYS_MS: readonly number[] = [1_000, 5_000, 15_000, 60_000];

// 外部の合図の窓（と、合成した報告の窓）の既定 2.5 秒: 外部の合図のバーストが1束に収まる桁で、人間以外の合図にだけ掛かる遅延として許せる上限のため。報告の窓は別（`REPORT_SETTLE_MS`）
const INBOX_SETTLE_MS = 2500;

// 範囲外の上限: 長すぎる待ちは、マネージャーの報告や外部の合図の返事をいつまでも遅らせるため
const INBOX_SETTLE_MS_MAX = 10_000;

export const INBOX_SETTLE_MS_ENV_KEY = 'ALTEROID_INBOX_SETTLE_MS';

const INBOX_SETTLE_MS_UNREADABLE_WHAT = '暇なときの束ね待ちの設定';

// 0 は無効（従来どおり、届いた合図が即ターンになる）
export function resolveInboxSettleMs(env: NodeJS.ProcessEnv = process.env): number {
  return readNumberEnv(env[INBOX_SETTLE_MS_ENV_KEY], {
    fallback: INBOX_SETTLE_MS,
    min: 0,
    max: INBOX_SETTLE_MS_MAX,
    floor: true,
    onProblem: unreadableEnvRecordNote(INBOX_SETTLE_MS_ENV_KEY, INBOX_SETTLE_MS_UNREADABLE_WHAT, {
      'not-number': `数値として読めない。既定の ${String(INBOX_SETTLE_MS)}ms で走る`,
      'out-of-range': `0〜${String(INBOX_SETTLE_MS_MAX)}ms の外は待ちにならない。既定の ${String(INBOX_SETTLE_MS)}ms で走る`,
    }),
  });
}

// 報告だけ外部の合図より長く待つ（#5400）: 報告は 44 秒間隔で届く連鎖が多く、2.5 秒では束ならない（batchSize=1 が 8 割強）。
// 固定窓（先頭の報告が着いてから W だけ。後続で延ばさない）: 延ばすと、報告が続く限り返事がいつまでも返らないため。
// 外部の合図の待ちには広げない: 外部は人間が待つ返事に近いものが混ざり、2.5 秒の桁で足りているため
const REPORT_SETTLE_MS = 30_000;

// 範囲外の上限: 2 分を超える待ちは、担当が「報告→返事待ち」で進む作業の全体を止めるため
const REPORT_SETTLE_MS_MAX = 120_000;

export const REPORT_SETTLE_MS_ENV_KEY = 'ALTEROID_REPORT_SETTLE_MS';

const REPORT_SETTLE_MS_UNREADABLE_WHAT = '暇なときの報告の束ね待ちの設定';

// 0 は無効（報告も、届いた時点で即ターンになる。外部の合図の待ちは `resolveInboxSettleMs` が別に持つ）
export function resolveReportSettleMs(env: NodeJS.ProcessEnv = process.env): number {
  return readNumberEnv(env[REPORT_SETTLE_MS_ENV_KEY], {
    fallback: REPORT_SETTLE_MS,
    min: 0,
    max: REPORT_SETTLE_MS_MAX,
    floor: true,
    onProblem: unreadableEnvRecordNote(REPORT_SETTLE_MS_ENV_KEY, REPORT_SETTLE_MS_UNREADABLE_WHAT, {
      'not-number': `数値として読めない。既定の ${String(REPORT_SETTLE_MS)}ms で走る`,
      'out-of-range': `0〜${String(REPORT_SETTLE_MS_MAX)}ms の外は待ちにならない。既定の ${String(REPORT_SETTLE_MS)}ms で走る`,
    }),
  });
}

// 待つのはマネージャーの報告と外部の合図だけ: 人間・許可確認・質問・timer・蒸留・自発・token-pool の「鍵が戻った」は待たせない
// runner-registry・attachment-usage の知らせは待つ: 器の入れ替えの知らせの直後に restored の報告が続くと、先頭の知らせが単独ターンになるため
// token-pool は待たない: 枠の解除は `post()` の印と `unshift` が担い待ちには依らないが、復帰の合図そのものを遅らせない（直前に1件へ絞られていて束ねる相手も少ない）
function isSettleCandidate(event: InboxEvent): boolean {
  if (event.type === 'manager_message') return event.kind === 'report';
  if (event.type === 'external') return !tokenPoolReopenedSourceOf(event);
  return false;
}

// 待ちの長さは待たされる合図の種別で選ぶ: 報告だけ長い窓、外部の合図は従来の窓
// 長い窓の対象は「機構が合成していない報告」だけ（`synthesized` な報告は対象外）: 担当の失敗・停止の知らせ（世代の 409・停止・quotaStop）は
// manager.ts の `#emit` が `kind: 'report'`・`synthesized: true` で出すので、報告として数えると 30 秒待たされる。対象外の合成の報告は
// 従来どおり待ち候補のまま短い窓（外部と同じ 2.5 秒・人間起点だけで切る）で扱い、振る舞いを変えない
// 報告の長い窓の打ち切りは「合成していない報告以外が届いたら」へ広げる（人間起点だけにしない）: 人間以外の割り込み
// （質問・許可確認・合成の失敗の知らせ・外部の合図・自発や定期の tick・shutdown の蒸留）が最大 30 秒待たされ、`stop()` は shutdown の蒸留の完了を待つので同じだけ止まるため。
// 短い窓（外部）は従来どおり人間起点だけで切る
function isPlainReport(event: InboxEvent): boolean {
  return event.type === 'manager_message' && event.kind === 'report' && event.synthesized !== true;
}

function settleWaitFor(
  event: InboxEvent,
  reportMs: number,
  externalMs: number,
): { ms: number; interruptWhen: (queued: InboxEvent) => boolean } {
  if (isPlainReport(event)) {
    return { ms: reportMs, interruptWhen: (queued) => !isPlainReport(queued) };
  }
  return { ms: externalMs, interruptWhen: isHumanOriginated };
}

// 失敗のたびに後退する: 毎分1ターンにしないため。末尾を超えたら末尾の間隔で配り直し続ける（回数で打ち切らない: 打ち切ると週次の回は次の週まで走らず、「時刻が来たら必ずクローンに届く」に反するため）
const FAILED_TURN_RETRY_DELAYS_MS: readonly number[] = [10, 30, 120, 360, 720].map(
  (minutes) => minutes * 60_000,
);

const SCHEDULE_STORE_ATTEMPTS = 3;
const SCHEDULE_STORE_RETRY_MS = 200;

const FORGET_RETRY_ATTEMPTS = 3;
const FORGET_RETRY_MS = 200;

// 65,535 を上げない: `IN (...)` のバインドパラメータ上限で、`removeMany` の DELETE に条件を足すなら下げること
const RESTORE_STALE_REMOVE_CHUNK_MAX_IDS = 65_535;

// 無限に粘らない: 器が詰まったまま合図が届き続けるたびに終わらない待ちが積み上がるため
const REMEMBER_RETRY_ATTEMPTS = 3;
const REMEMBER_RETRY_MS = 200;

// 合わなければ諦めて次の発火に譲る: 古い本文で走らないことが最優先のため
const SCHEDULE_CLAIM_ROUNDS = 3;

// 閾値は回数ではなく文字数にする: 回数だと、小さい本文の再試行と1回あたりの持ち越しが大きい本物の事故を区別できないため
const UNPRODUCTIVE_USAGE_BLOCK_FOLD_CHAR_THRESHOLD = 200_000;

function withNoticeTextResetsAt(notice: UsageLimitNotice, at: number): UsageLimitNotice {
  if (notice.resetsAt !== undefined) return notice;
  const resetsAt = parseNoticeResetAt(notice.text, { at, withinMs: DEFAULT_TOKEN_COOLDOWN_MS });
  return resetsAt === undefined ? notice : { ...notice, resetsAt };
}

function tokenPoolReopenedSourceOf(event: InboxEvent): boolean {
  return event.type === 'external' && event.source === DAEMON_TOKEN_POOL_REOPENED_SOURCE;
}

// synthesized な manager_message は無条件に再武装しない: 機構が合成した失敗の知らせは枠が開いた証拠にならず、1ターン回して 429 を踏むだけのため
// この判定へ `resetsAt` の比較を畳み込まない: `event` だけを見る純関数でなくなり、インスタンス状態が要るため
function usageBlockAlwaysRearms(event: InboxEvent): boolean {
  return (
    isHumanOriginated(event) ||
    (event.type === 'manager_message' && event.synthesized !== true) ||
    tokenPoolReopenedSourceOf(event)
  );
}

/**
 * 背景処理が終わってから CLI が完了の知らせでターンを起こすまでを待つ長さ（`RunnerOwedWake#blocksInputClose`。#6917）。
 * runner の `INPUT_CLOSE_OWED_WAKE_GRACE_MS` と同じ1分: 起こすのは本体の中ですぐ（秒の単位）で、長くしても閉じるのが遅れるだけで知らせは失わない。
 */
const CLONE_INPUT_CLOSE_OWED_WAKE_GRACE_MS = 60_000;

/** 作業者（サブエージェント）の背景処理の種類。runner の `BACKGROUND_AGENT_TASK_TYPE` と同じ値。 */
const CLONE_BACKGROUND_AGENT_TASK_TYPE = 'local_agent';

export interface CloneOptions {
  stores: Stores;
  provider?: Pick<AgentProvider, 'id' | 'capabilities'>;
  queryFn?: typeof query;
  driver?: AgentCloneDriver;
  // カレントディレクトリに依存させない: 別の場所から起動した途端に resume が迷子になるため
  cwd?: string;
  /**
   * 添付の上限の注入口（#4128 段2）。省略時は道具・担い手のプールが `readAttachmentLimits()`（環境変数）を直接読む。
   * 置き場の実際の構成（外部ストレージを使うか）と上限の別枠を揃えたいデーモンは、ここへ置き場と同じ値を渡す。
   */
  attachmentLimits?: TurnAttachmentLimits;
  runners?: RunnerRegistry;
  sessionStore?: SessionStore;
  managers?: ManagerPool;
  env?: NodeJS.ProcessEnv;
  // `env` と別に持つ: 書き写し後の `process.env` を子へ渡すと、正本から外した名前の古い値が子に残り続けるため
  childEnvBase?: NodeJS.ProcessEnv;
  credentials?: () => Record<string, string>;
  tokenIdentity?: () => { tokenId: string; generation: number; fingerprint?: string } | undefined;
  /**
   * マネージャープールへ渡す現役の身元。省略すれば `tokenIdentity` と同じ（#6633）。
   * 分ける理由: 配り方 balanced ではクローン自身の鍵（`tokenIdentity`）が割り当てで決まり、委譲の比べる先（現役）と一致しないため。
   */
  managerTokenIdentity?: ManagerPoolOptions['tokenIdentity'];
  /** マネージャープールへそのまま渡す（`ManagerPoolOptions['tokenAssignment']`。#6633）。クローン自身は読まない。 */
  managerTokenAssignment?: ManagerPoolOptions['tokenAssignment'];
  /** マネージャープールへそのまま渡す（`ManagerPoolOptions['tokenAvailability']`）。クローン自身は読まない。 */
  tokenAvailability?: ManagerPoolOptions['tokenAvailability'];
  // クローンは回すかどうかを判断しない: 枠に当たるとこのループはターンを回さないので、判断をここへ置くと一番要るときに動かないため
  onUsageObservation?: (observation: TokenRotatorObservation) => Promise<void>;
  onWorkerToolEvent?: (event: WorkerToolEvent) => void;
  // ここで状態を動かさない: `#usageBlocked` を降ろす・保持分を取り出すのは `#pump` の先頭だけで、崩すと隙間に居た合図が1件取り残されるため
  onTokenSessionRecycled?: () => void;
  syncRunnerToken?: (runner: RunnerClient) => Promise<void>;
  /** 鍵の回転で runner へ撒いた結果（#4725）。担い手のプールへそのまま渡す（`ManagerPoolOptions.agentTokenPushes`）。 */
  agentTokenPushes?: ManagerPoolOptions['agentTokenPushes'];
  permissionMode?: PermissionModeName;
  humanPriority?: boolean;
  mergedBatchLimit?: number;
  /** 暇なときに届いた外部の合図を、束ねるために待つ長さ（ms）。0 で無効。省略は環境変数→既定 */
  inboxSettleMs?: number;
  /** 暇なときに届いた報告を、束ねるために待つ長さ（ms。固定窓）。0 で無効。省略は環境変数→既定（30 秒） */
  reportSettleMs?: number;
  dailyReportRetryDelaysMs?: readonly number[];
  restoreUnreadRetryDelaysMs?: readonly number[];
  contextUsageTimeoutMs?: number;
  /**
   * 起動後の最初の本セッションのターン（蒸留を除く）で文脈占有が取れたとき、ToolSearch が実際に効いたかの1行を、プロセスの起動につき1回だけ渡す（#4921）。
   * 出し先（標準出力・日誌）はデーモンが持つ: 起動時の1行（`toolSearchRoute`、#4269）と同じ層から並べて出すため。
   */
  onFirstTurnToolSearch?: (line: string) => Promise<void>;
  /** 人間の「止める」操作が `interrupt` の答えを待つ期限（既定 {@link CLONE_INTERRUPT_TIMEOUT_MS}。#4664）。試験が短くするための口。 */
  interruptTimeoutMs?: number;
  /**
   * 背景処理の完了で CLI が起こすはずのターンを待って、入力を閉じる（鍵の付け替え・文脈窓の詰め直し・開き直し）のを控える長さ
   * （既定 {@link CLONE_INPUT_CLOSE_OWED_WAKE_GRACE_MS}。#6917）。試験が短くするための口。
   */
  inputCloseOwedWakeGraceMs?: number;
  /**
   * 鍵の付け替えを、生きている背景処理のために控える上限（既定 {@link HELD_FORCE_FOLD_AFTER_MS}＝15 分。担当の鍵の回転の待ちと同じ。#6929）。
   * 過ぎたら背景処理を打ち切って閉じる。試験が短くするための口。人間の開き直しと文脈窓の詰め直しには掛けない。
   */
  tokenRecycleBackgroundWaitMs?: number;
  profile?: ProfileApplier;
  // デーモンが作った同じインスタンスを渡す: 別のインスタンスを持つと直列化の意味が消え、層ごとに違う本文が残るため
  profileService?: ProfileService;
  credentialService?: CredentialService;
  // 鍵の名前は daemon から受け取る: core は daemon の定数を import できない（依存の向きが逆）ため
  // 伏せるのは `#childEnv()` の最後にする: 正本やプロファイルが同じ名前を重ねてきても生き残らせないため
  withheldEnvKeys?: readonly string[];
  mcpServerService?: McpServerService;
  /**
   * plugin を runner へ配る1本道。**デーモンが作った同じインスタンスを渡すこと**（`mcpServerService`
   * と同じ理由）。クローン自身はこれを読まない（クローンは記憶ストアの plugin を直に展開する）。
   */
  pluginDistributionService?: PluginDistributionService;
  /**
   * 人間が承認した許可を、委譲先（マネージャー・作業者）のセッションの許可規則として runner へ配る1本道（#4952）。
   * **デーモンが作った同じインスタンスを渡すこと**（`mcpServerService` と同じ理由。名乗りの降ろし直しと許可の足し引きの配布を同じ列で直列化する）。
   * クローン自身の本セッションには効かせない（クローンは `#onPreToolUse` で許可を直に見る）。
   */
  permissionRuleService?: DelegatedPermissionRuleService;
  /**
   * Codex の ChatGPT ログインの正本の持ち主。**デーモンが作った同じインスタンスを渡すこと**
   * （`mcpServerService` と同じ理由。runner が名乗るたびの降ろし直しと、runner からの書き戻しが
   * マネージャーのプールを通る）。
   */
  codexAuthService?: CodexAuthRunnerSync;
  /**
   * アカウント全体の利用状況（claude.ai 側の値）を読む口。外さない: 人間が見られるものをクローンが見られないのは能力の削除で、重い委譲を続けてよいかの判断材料でもあるため。
   */
  accountUsage?: () => AccountUsageState;
  /**
   * 鍵ごとの枠の最後の観測を読む口（#6633）。外さない: 人間が `GET /tokens` / Web / CLI で見られる鍵ごとの枠を、クローンだけ見られないのは能力の削除のため。
   */
  tokenLoads?: () => readonly { tokenId: string; state: AccountUsageState }[];
  /**
   * `manager_start` / `manager_send` の `model` を確かめる口（`createDelegationModelVerifier`。デーモンが候補の一覧・本物の1ターン・現役の鍵の識別を束ねて渡す）。
   * 無ければ `model` の指定は断る（確認を飛ばさない）。蒸留のサイドクエリの context には渡さない（`managers` を渡さないのと同じ）。
   */
  delegationModelVerifier?: DelegationModelVerifier;
  // ここで `Scheduler` を作り直さない: デーモン側が組み立てるため
  scheduler?: () => ScheduleStatus[];
  onScheduledRunNotStarted?: (kind: string, delayMs?: number) => void;
  /** 定期の依頼の回 `at` を引き受けた（`claimRun` が通った）。スケジューラが、長引いている回を配り直さないように知らせる。 */
  onScheduledRunClaimed?: (kind: string, at: string) => void;
  // ここで環境変数を読み直さない: 事実はデーモン側が組み立て、読み直すと出所が2つになるため
  self?: SelfFacts;
  /**
   * 道具の MCP サーバを組み立てる関数。主にテスト用（既定は `createCloneMcpServer`）。
   * `createSdkMcpServer` は道具を transport の裏へ隠すので、差し替えて `context` を控えたうえで本物を呼ぶ。
   */
  mcpServerFactory?: typeof createCloneMcpServer;
}

export type Listener = (event: ChatStreamEvent) => void;

export interface Turn {
  conversationId: string | null;
  /**
   * 内部ターンの仕事が属する会話（委譲の起点）。マネージャーからの一件のターンだけが、その委譲の
   * `Job.conversationId` を載せる。会話のあるターンでは null（属する会話は `conversationId` そのもの）。
   */
  // `conversationId` に入れない: 入れると返答がその会話へ書かれ、`task_say` がその会話を「いまの会話」として断るため
  originConversationId: string | null;
  /**
   * このターンが承認待ちへの回答（`human_answer`）から起きたものであれば、その承認の id。それ以外は null。
   */
  approvalId: string | null;
  text: string;
  // 日誌へ書く本文の元は `text` にしない: 道具の実行は直前の assistant メッセージの処理完了前に始まりうり、受信中に見えていた前半が欠けるため
  reply: string;
  replyWritten: number;
  /** `reply_attach` で返信に添えた控え。 */
  replyAttachments: AttachmentRef[];
  /** `replyAttachments` のうち、ここまでを日誌へ書いた（件数）。 */
  replyAttachmentsWritten: number;
  /** 直前の assistant メッセージを処理し終えた時点の `reply.length`（そのメッセージの片の範囲を知る）。 */
  replyMessageStart: number;
  // 区切りは前のメッセージの末尾ではなく次のメッセージの先頭（`replyMessageStart` より後ろ）に置く: 弾かれたメッセージの分を外す切り詰めで、区切りごと外れるようにするため
  replySeparatorPending: boolean;
  streamed: boolean;
  // 本文は `text` へ入れずここへ置く: 支出上限の文言がそのまま「クローンの応答」になり、日報の本文にまでなるため
  rejected: SdkFailure | null;
  failure: string | null;
  // 配列にする: 「1ターンに複数回」の compaction を否定できないため
  compactions: CompactionObservation[];
  /**
   * このターンの中で拒否の合図（`refusal` イベント）が届いたときの印。
   * `case 'refusal'` が付け、`#reportFailure` が失敗の分類（`#noteRefusal`）に使う。
   * 答えが返ったターンでは読まない（降格して再試行し、通ったターンは数えない）。
   */
  refusal?: { category: string | null };
  resolve: () => void;
  // `cause` は呼び手（モデル）に申告させない: 書き忘れ・書き間違いがそのまま計器の値になるため
  kind: 'normal' | 'distill';
  /** このターンを含む受信箱の1回分の時計（#5086）。受信箱のループの外で回したターンには無い */
  timer: TurnTimer | null;
}

// スキーマ側から引く: 二重に定義すると、どちらかを直し忘れたときに型は緑のまま日誌の形だけがずれるため
type TurnUsageEntry = Extract<JournalEntry, { type: 'turn_usage' }>;

type CompactionObservation = NonNullable<TurnUsageEntry['compactions']>[number];

// 文字列で返さない: 呼び出し側（日報）が成否を判別できず、エラーの文言を応答として保存してしまうため
export type TurnOutcome =
  | { status: 'answered'; text: string }
  | {
      status: 'failed';
      reason: string;
      // 真なら合図は捨てられず配り直されるので、呼び出し側は「もう書いた」痕跡を残さない。`Clone#heldForUsage`（Set）とは別物
      heldForUsage: boolean;
    };

// `Clone#chooseBatch` の戻り値。メソッドの宣言に `{` を書かない: 字面を見る pin（`methodBody`）が宣言の後ろの最初の `{` を本体の始まりと読むため
type ChosenBatch = { batch: InboxEvent[]; run: () => Promise<void> };

export function createClone(options: CloneOptions): CloneHost {
  return new Clone(options);
}

// 回答の拒否のエラーは協力者のファイルへ移した。`clone.js` から import している呼び元（approval-choices-clone.test.ts ほか）を壊さないよう、ここから再 export する
export {
  ApprovalAlreadySettledError,
  InvalidApprovalSelectionsError,
} from './clone-approval-answers.js';

class Clone implements CloneHost {
  readonly #stores: Stores;
  readonly #permissionRuleService: DelegatedPermissionRuleService | undefined;
  readonly #driver: AgentCloneDriver;
  // 最初の本セッションのターンの終わりで立てる（文脈占有が取れたかに関わらず）: 取れなかった回の次に出すと「最初のターン」の観測でなくなるため。プロセスの起動で数え直す（#4921）
  #firstTurnToolSearchSettled = false;
  // ターンの終わりの文脈占有の観測を、`done` の後ろで1本ずつ直列に走らせる鎖（前の観測が終わってから次を始める）。末尾は決して拒否されない
  #contextUsageChain: Promise<void> = Promise.resolve();
  // 鎖に積んだが終わっていない観測の数。セッションを閉じる・差し替える経路が「待つべきか」を同期で見るため
  #contextUsagePending = 0;
  // `stop()` が閉じる前の最後の待ち（`#closeContextUsage`）を抜けた後は true。以後に届いた `turn_ended` は観測を積まない（積むと、閉じたセッションへ聞いて偽の失敗の行になる）
  #contextUsageClosed = false;
  readonly #onFirstTurnToolSearch: ((line: string) => Promise<void>) | undefined;
  readonly #cwd: string | undefined;
  readonly #attachmentLimits: TurnAttachmentLimits | undefined;
  /** 前回日誌へ書いた plugin の一覧の指紋（`#plugins`）。空は ''。 */
  #lastPluginsDigest = '';
  /** 前回日誌へ書いた、init の plugin の読み込み結果の指紋（`#apply` の `session_started`）。 */
  #lastPluginLoadDigest: string | null = null;
  // 節約スイッチ（`token-saving-switches.ts`）。構築時に1回だけ読み、以後 env を読み直さない（`#inboxSettleMs` と同じ形）
  readonly #tokenSavingExcerpt: boolean;
  readonly #sessionStore: SessionStore | undefined;
  /** 直前に人間の発言のターンを回した会話。会話が切り替わったことを次のターンの入力で名乗るため。 */
  // 永続化しない: 起動の後の最初の回は日誌から直前の人間の発言の会話を探す（`#runHumanTurn`）。resume で文脈が戻っても、戻らなくても、日誌の側は残っているため
  #lastHumanConversationId: string | null = null;
  /** 前の人間の発言のターンの後に、人間の発言以外のターン（定期の回・報告・発意・回答など）を回したか。この会話の流れが文脈の奥へ押しやられた印。 */
  #otherTurnSinceHumanTurn = false;
  // いまのターンの間に起きた会話への返答と委譲の控え（#5469 P5 の自動 done。`#runTurn` が作り直し、`turn_ended` が読む）。
  // `Turn` に載せない: `Turn` は試験が欄を全部書いて作る型で、欄を足すと無関係の試験が壊れるため。ターンは同時に1つしか走らない
  #turnReplies: {
    startedAt: string;
    replied: Map<string, TurnReplyVia>;
    /** このターンで委譲に頼んだ（manager_start・manager_send）委譲の `Job.taskId`。 */
    delegated: Set<string>;
    /** このターンが入力として読んだ人間の発言の id（task の id と同じ）。 */
    readSignalIds: ReadonlySet<string>;
    /** 回答のターンが答えた承認の `taskIds`。 */
    answeredTaskIds: ReadonlySet<string>;
    /** このターンの `task_say` が書いた先の task の id。 */
    said: Set<string>;
    /** このターンで問い（ask_human・request_permission）を出した会話。 */
    asked: Set<string>;
  } = {
    startedAt: new Date(0).toISOString(),
    replied: new Map(),
    delegated: new Set(),
    readSignalIds: new Set(),
    answeredTaskIds: new Set(),
    said: new Set(),
    asked: new Set(),
  };
  readonly #managers: ManagerPool;
  // 本セッションと蒸留のサイドクエリで同じものを使う: 片方だけ帯が違うと、蒸留＝人格の書き手だけが別の頭になるため。
  // 書くのはセッションを開くとき（`#openSessionModel`）だけ。開いている途中で設定が変わっても、そのセッションの蒸留・上限の観測・プロンプトの控えは変わらない
  #model: string;
  /** 構築時に渡された環境（セッションを開くたびに、設定が無いときの既定としてここから解く）。 */
  readonly #envSource: NodeJS.ProcessEnv;
  readonly #self: SelfFacts | undefined;
  /** `#model` の出所（`self_status` の材料）。 */
  #modelSource: CloneModelSource;
  /** 設定が読めず環境変数の既定で開いたときの理由。次に設定が読めたら消える。 */
  #modelSettingsUnreadable: string | undefined;
  // `#observedPermissionMode` と1本にしない: 頼んだ値と SDK が init で報告した値の片方だけだと、頼んだ値が通っていないことに気づけないため
  readonly #permissionMode: PermissionModeName;
  readonly #humanPriority: boolean;
  readonly #mergedBatchLimit: number;
  readonly #inboxSettleMs: number;
  readonly #reportSettleMs: number;
  readonly #restoreUnreadRetryDelays: readonly number[];
  readonly #contextUsageTimeoutMs: number;
  readonly #interruptTimeoutMs: number;
  /**
   * CLI のターンの開きと、背景処理の完了で CLI が起こすはずのターン（借り）。入力を閉じる時機（`#inputStream`）だけが読む（#6917）。
   * 報告・会話・受信箱の流れはこれを読まない。
   */
  readonly #owedWake = new RunnerOwedWake();
  /** 入力を閉じるのを、借りのために控える長さ（`CloneOptions#inputCloseOwedWakeGraceMs`）。 */
  readonly #inputCloseOwedWakeGraceMs: number;
  /** 借りの猶予が過ぎたら入力の読み手を起こし直すタイマー（`#wakeAfterOwedGrace`）。重ねて張らない。 */
  #owedGraceWakeTimer: ReturnType<typeof setTimeout> | undefined;
  /** 鍵の付け替えを背景処理のために控える上限（`CloneOptions#tokenRecycleBackgroundWaitMs`）。 */
  readonly #tokenRecycleBackgroundWaitMs: number;
  /** 上限に届いたら入力の読み手を起こし直すタイマー（`#wakeAtTokenRecycleBackgroundDeadline`）。重ねて張らない。 */
  #tokenRecycleBackgroundWaitTimer: ReturnType<typeof setTimeout> | undefined;
  /** 「背景処理のために鍵の付け替えを控えている」を日誌へ書いた依頼（最初に頼まれた時刻）。同じ依頼で二度書かない。 */
  #tokenRecycleHoldNotedFor: number | undefined;
  /** 完了の知らせが運んだ出力の置き場所（task id → output_file）。畳んだ先への一言に載せる。セッションを閉じたら捨てる。 */
  readonly #taskOutputFiles = new Map<string, string>();
  /**
   * 日報（`clone-daily-report.ts`）。作り直しの間隔が constructor のオプションで決まるので、constructor の中で作る。
   * 口は呼ばれるまで読まない関数で組む。口は Promise を直に返す（`async` で包まない）: `await` の段を増やさないため。
   */
  readonly #daily: CloneDailyReport;
  /** 待ち行列の棚卸し（定期ジョブ task_tidy。`clone-task-tidy.ts`）。口の組み方は `#daily` と同じ。 */
  readonly #taskTidy: CloneTaskTidy;
  readonly #mcpServerFactory: typeof createCloneMcpServer;

  // 蒸留のサイドクエリの init はここへ反映しない: 別の SDK セッションのため
  #sdkModel: string | null = null;
  #effort: string | null = null;
  #claudeCodeVersion: string | null = null;
  #apiKeySource: string | null = null;
  #observedPermissionMode: string | null = null;
  // `null`（init 未観測）と `[]`（SDK が0本と報告）を畳まない: `self.ts` 側で区別する手段が無くなるため
  #mcpServersInfo: Array<{ name: string; status: string }> | null = null;
  // 登録が変わって、走っているセッションへまだ置き直していない。立てたまま次のターンの境界まで持ち越す
  #mcpServersPending = false;
  #mcpServersApplying = false;
  #unsubscribeMcpServersPushed: (() => void) | undefined;
  // `null` は「観測していない」（init に `plugins` が無いときも前の観測を残さず `null` へ戻す）。`at` は init を受けた時刻
  #pluginLoadInfo: ClonePluginLoadObservation | null = null;
  // ここで `getContextUsage()` を呼ばない: `detail: 'full'` は token-count API を呼ぶので、`turn_ended` が既に呼んだ戻り値を代入するだけにするため
  #lastContextUsage: ContextUsageObservation | null = null;
  /**
   * 拒否の記録（`clone-denial-journal.ts`）。拒否の記憶・直近の拒否・許可 DB に一致して allow した控えと、その `onForget` の日誌を持つ。
   * field 初期化で作る: 口は呼ばれるまで読まない関数だけで組む（`#permissionMode` は constructor の中で入る）。
   * 口は Promise を直に返す（`async` で包まない）: `await` の段を増やさないため。
   */
  readonly #denials = new CloneDenialJournal({
    journal: (entry) => this.#journal(entry),
    permissionMode: () => this.#permissionMode,
  });
  /**
   * 道具の呼びの日誌（`clone-tool-use-journal.ts`）。`tool_use` の行（成功・失敗・検証落ち・入力が読めず断られた分）と、その id の記憶を持つ。
   * field 初期化で作る: 口は呼ばれるまで読まない関数だけで組む（`#env` と `#sdkSession` は constructor の中で入る）。
   * 口は Promise を直に返す（`async` で包まない）: `await` の段を増やさないため。
   */
  readonly #toolUseJournal = new CloneToolUseJournal({
    journal: (entry) => this.#journal(entry),
    env: () => this.#env,
    turnApprovalId: () => this.#sdkSession.turn?.approvalId,
  });

  /**
   * 承認への回答の配達と許可の記録（`clone-approval-answers.ts`）。`answerApproval` の本体・配達の印・失敗したターンの差し戻し・起動時の拾い直しを持つ。
   * field 初期化で作る: 口は呼ばれるまで読まない関数だけで組む（`#stores` と `#permissionRuleService` は constructor の中で入る）。
   * 口は Promise を直に返す（`async` で包まない）: `await` の段を増やさないため。
   */
  readonly #approvals = new CloneApprovalAnswers({
    stores: () => this.#stores,
    journal: (entry) => this.#journal(entry),
    post: (event) => this.post(event),
    permissionRuleService: () => this.#permissionRuleService,
    untilStopped: (label, read) => this.#untilStopped(label, read),
    bootedAt: () => this.#bootedAt,
  });

  // 台帳（消費）が積まれたかで代用しない: 「いくら使ったか」の軸であって「答えが返ったか」の軸ではないため
  #sessionAnswered = false;

  /** `#ensureQuery` がセッションを開いた回数。開き直しの断りを「開き直した後のセッション」にだけ載せるための通し番号。 */
  #sessionOrdinal = 0;

  /**
   * **このセッションで、もう1度 `held` に入ったか**（`#noteContextWindowFold` の doc「`held` は1回きり」）。
   * セッションごとに戻す（`#sessionAnswered` と同じ場所）。
   */
  #heldInSession = false;

  // セッションごとには戻さない: 開き直した新しいセッションでも答えないまま畳み直す連なりを数えるため
  #heldEscalationStreak = 0;

  /**
   * **答えを返せないまま、安全分類器（safeguards）に拒否で終わったターンの連続数**（`#noteRefusal`）。
   * 種類（人間の発言・内部のターン）は問わない。答えが返ったターンで 0 へ戻し、
   * 開き直したら（手動・自動とも）0 へ戻す。**セッションを跨いで持つ**（`#heldEscalationStreak` と同じ）。
   */
  #refusalStreak = 0;
  /** 連続の中で最後に付いた category（付かなければ `null`）。 */
  #refusalCategory: string | null = null;
  /** 連続の最初に弾かれた時刻（ms）。 */
  #refusalSince: number | null = null;
  /** 最後に弾かれたときの session id。 */
  #refusalSessionId: string | null = null;
  /**
   * 自動の開き直しを止めているか（1回きりの止め）。自動で開き直したセッションが1度も答えないまま
   * また弾かれたら立てる。解けるのは、答えが返ったとき（`#sessionAnswered` と同じ場所）か、
   * 人間が手動で開き直したとき（`reopenSession`）。
   *
   * ターン数上限ではない（`#noteContextWindowFold` の「暴走の止め」と同じ考え方）: 止まるのは自動の開き直しだけで、ターンは回り続ける。
   * 黙って止めない: 日誌に `[判断]`、人間へ1行を必ず出す。
   */
  #autoReopenHalted = false;
  /**
   * 自動で開き直したときの、開き直しを受けた時点のセッション通し番号。これより大きい番号のセッションが
   * 「自動で開き直した後のセッション」（`#distillMemory` の `armedAtOrdinal` と同じ読み方）。手動の開き直しで `null` へ戻す。
   */
  #autoReopenedAtOrdinal: number | null = null;

  /**
   * このセッションが1度も答えを返さないまま、枠の合図（`reached`）の下で `#pushInput` へ積んだ文字数の合計。
   * 閾値（{@link UNPRODUCTIVE_USAGE_BLOCK_FOLD_CHAR_THRESHOLD}）に達したら、文脈窓の実測を待たずに畳んで作り直す
   * （`#noteUnproductiveUsageBlockFold`）。`#ensureQuery` と成功した `result`（`#sessionAnswered` と同じ場所）で 0 へ戻す。
   *
   * - 枠が閉じている間も再試行は本物のターンで、応答は空でも resume 素材が捨てられず、待ち行列・状況の断り書きが毎回積み重なるため畳む
   * - 回数では測らない: 数十バイトの tick と数十KBの実運用ターンで積む量が桁で違い、回数の閾値は試験の再試行数と本物の事故の回数の間に引けない
   * - ターン数上限ではない（`#noteContextWindowFold` の「暴走の止め」の doc と同じ考え方）: 数えるのは持ち越しを畳むかどうかで、再試行の回数・頻度は変えない。
   *   1度も答えていない持ち越しは保存する価値が無く、止めて悪くなるものが無い
   */
  #usageBlockedAccumulatedChars = 0;

  readonly #delivery = new CloneDelivery();

  // 配送の束（`#delivery`）には入れない: あちらは受信箱の遷移で、これは `#emit` の出口の側の状態のため
  readonly #progress = new CloneProgress();

  // タイマーを持たない: 「枠が開いたか」を無料で知る方法が無く、試行の契機は新しい合図が届いたときに限るため
  #usageBlocked: UsageLimitNotice | null = null;
  // `UsageLimitNotice` の欄にしない: 通知は日誌・`usage_limited` へ渡る形で、鍵の身元を運ぶ型ではないため。`#usageBlocked` が null の間は読まない（降ろす所で消さない: 立てる所が毎回上書きするため）
  #usageBlockedAtTokenId: string | undefined;
  // `#usageBlocked` とは別に持つ: 作業者だけが落ちてもクローンは動けるので、枠の印にも鍵の回転にも繋がない（#4911）
  readonly #workerLimitNotices = new WorkerLimitNotices();
  #restoringUnread = false;
  // 待ち行列から外すだけにしない: `#restoreUnread` は消した後にこれから積むので、消した合図が配られてしまうため
  readonly #droppedWhileRestoring = new Set<string>();
  // `#restoringUnread` が立つ前から控える: 起動直後の `post` の書き込みを `claimPending()` が「前の器の未読」として拾い、同じ発言に2回応えるため
  readonly #postedBeforeRestored = new Set<string>();
  #restorePassFinished = false;
  // 待ち行列は id で重複排除しないのでここで畳む: ライブ配達と拾い直し配達が同じ `human_answer` を2回運びうるため
  readonly #handledHumanAnswerIds = new Set<string>();
  /** `#pump` が1ターンを回す間に `#reportFailure` が呼ばれたか。ターンの前に下ろし、`finally` で読む（#4633）。 */
  #pumpTurnFailed = false;
  /** 受信箱の1回分（束ねた合図1つ）の時計（#5086）。`#pump` が作り、終わりに1行を日誌へ書いて捨てる */
  #turnTimer: TurnTimer | null = null;
  /** そのときの失敗の理由（外した合図の日誌の行に添える）。 */
  #pumpTurnFailureReason = '';
  /**
   * 枠以外の理由で失敗したターンで、処理されないまま受信箱から外れた合図の要旨（#4633 の案C）。
   * 次の通常ターンの入力に添え、そのターンが失敗せずに終わったら消す（失敗したら次のターンでもう一度添える）。
   * 器が入れ替わっても残るのは日誌の「処理されないまま受信箱から外した」の行（要旨を構造化した欄つき）で、起動時に `#restoreDroppedSignals` がここへ組み直す。
   */
  #droppedSignals: DroppedSignalDigest[] = [];
  /** 起動時の組み直し。最初の通常ターンの入力を組む前に待つ（`#pump` で起こし、待つ側が受け取って空にする）。投げない。 */
  #droppedRestore: Promise<void> | null = null;
  /** 上限を超えて要旨を落とした件数。 */
  #droppedSignalsOverflowed = 0;
  /** いまのターンの入力に添えた要旨の id。 */
  #droppedSignalsShown: ReadonlySet<string> = new Set();

  // これより後に回答された行は拾い直さない: `answerApproval` の配達の途中の行を拾うと、同じ合図を2回 `post` し、2回目の回答を古い回答で上書きしうるため
  readonly #bootedAt = new Date().toISOString();
  // 保持した発言を新しい発言と1ターンに束ねない: 束ねた回が再び枠に当たると、新しい発言も保持へ戻り、人間は受け取られたかを判断できなくなるため。`#deferred` と別に持つ: 解除のたびに空になるため
  readonly #heldForUsage = new Set<string>();
  /**
   * 受信箱から取り出して処理中の合図（まとめ読みした分を含む）。`interruptTurn` が「止める対象の発言が
   * いま処理中か」を同期で引くための控えで、待ち行列にも `#deferred` にも居ない区間を埋める。
   * `started` はターンが一度でも始まったか（始まる前の準備中と、終わった後の後始末を分ける）。
   */
  #inFlight: {
    readonly events: readonly InboxEvent[];
    started: boolean;
    /** 受信箱から取り出した時刻（ISO）。まとめ読みで束を組み直しても最初の値を引き継ぐ。モデルへ渡った時刻ではない（`queueStatus` の `startedAt`）。 */
    readonly since: string;
    /** 束の本文に中身が出なかった合図の id（`turn_input` の `signals[].rendered: false`）。束の本文を組む関数が返した値を、`#runExternalBatch` などが置く。 */
    unrenderedIds?: ReadonlySet<string>;
  } | null = null;
  /** このターンの `notices.situation` の行ごとの長さ（`turn_input` の `situationParts`）。`#prepareTurn` が置き、`#settleTurn` が下ろす。 */
  #turnSituationParts: Record<string, number> | undefined = undefined;
  /**
   * 新しい合図が届いたので枠の解除を試す、という印。`post()` は印を立てるだけで、解除は `#pump` の先頭でだけ行う:
   * `post()` は `#pump` の `await` の隙間に同期で割り込むので、そこで状態遷移まで済ませると、隙間に居た合図が1件取り残される。
   */
  #releaseRequested = false;

  /**
   * 墓標と見失ったセッションの印を立て、拾い直す協力者（`clone-graves.ts`）。
   * field 初期化で先に作る: constructor の `withProjectKeyProbe` のクロージャが `noteProjectKey` を呼ぶため。口は呼ばれるまで読まない関数だけで組む（`#stores` などは constructor の中で入る）。
   * 口は Promise を直に返す（`async` で包まない）: `await` の段を増やさないため。
   */
  readonly #graves = new CloneGraves({
    stores: () => this.#stores,
    journal: (entry) => this.#journal(entry),
    distill: (transcriptTail, options) => this.#distillFromTranscript(transcriptTail, options),
    transcriptPath: () => this.#distillMemory.transcriptPath,
    redactSecrets: (text) => this.#secretValueRedactor().redactText(text),
    sdkSessionId: () => this.#sdkSession.sdkSessionId,
    isStopped: () => this.#sdkSession.stopped,
    isInboxClosed: () => this.#delivery.inbox.closed,
    currentTokenKey: () => this.#currentTokenKey(),
  });
  // 1回ごとには日誌へ書かない: 「保持 N 件×再武装 M 回」を「抑止 M 回」に置き換えるだけのため。解除を試した瞬間の1行（「枠の解除を試す」）へまとめる
  #usageBlockSuppressedRearms = 0;
  // `#usageBlockSuppressedRearms` と1本にしない: 増える契機（`post()` 側と `#pump` 側）が違うため
  #usageBlockFoldedInternalFailures = 0;

  // 配達回数と1つの数に潰さない: `claimPending()` は未読の全行の回数を進めるので、2件以上を同時に拾い直した回の回数は器が入れ替わった回数であり、どの合図が原因かを言えないため
  #restoredCohort = 0;
  readonly #notices = new CloneNotices();
  /**
   * まとめ読みの判定と取り出し（`clone-batch-merge.ts`）。状態は持たず、上限・待ち行列・枠で保持した id（同じ Set を参照で渡す）・配り直しの控え・断り書きの置き場を口から読み書きする。
   * field 初期化で作る: 口は呼ばれるまで読まない関数だけで組む（`#mergedBatchLimit` は constructor の中で入る）。全部同期（`#pump` の `await` の段を増やさない）。
   * `#heldForUsage` と `#notices` より後ろに置く: 参照で受けるため。
   */
  readonly #batchMerge = new CloneBatchMerge({
    mergedBatchLimit: () => this.#mergedBatchLimit,
    inbox: () => this.#delivery.inbox,
    redeliveryState: () => this.#delivery.redeliveryState,
    heldForUsage: this.#heldForUsage,
    notices: this.#notices,
  });

  /**
   * ターン入口の断り書き 4 本（`clone-turn-notices.ts`。いまの全体の節・前提の断り・枠の回復の1節・戻っていた担当の知らせの畳みの判定）。状態は書かない。
   * field 初期化で作る: 口は呼ばれるまで読まない関数だけで組む（`#managers`・`#stores` は constructor の中で入る）。
   * 呼び元（`#prepareTurn`・`#pump`）の `await`・`.catch` は元のまま: 協力者のメソッドは `async` のまま移し、外側を包み直さない。
   */
  readonly #turnNotices = new CloneTurnNotices({
    managers: () => this.#managers,
    cloneModel: () => this.#model,
    stores: () => this.#stores,
    queuedInMemory: () => this.#queuedInMemoryCount(),
  });

  readonly #distillMemory = new CloneDistillMemoryState();
  /**
   * 本セッションが実際に焼いたプロンプトと、直近のターン境界の文脈占有の中身（メモリ上のみ・上書きで1件）。
   * 蒸留のサイドクエリ（`#distillFromTranscript`）では置かない: 本セッションの値を、別の SDK セッションの値で上書きしないため。
   */
  readonly #promptSnapshot = new ClonePromptSnapshotState();
  /**
   * 直近の状況の要約（digest）を組み立てる協力者（`clone-digest.ts`）。日誌は書かない。
   * 口は呼ばれるまで読まない関数で組む（`#stores`・`#managers`・`#tokenSavingExcerpt` は constructor の中で入る）。
   * `Clone` 側の呼びは `await this.#digest.x()` の 1 段のまま: `await` の段を増やさないため。
   */
  readonly #digest = new CloneDigest(
    {
      stores: () => this.#stores,
      managers: () => this.#managers,
      tokenSavingExcerpt: () => this.#tokenSavingExcerpt,
    },
    this.#distillMemory,
  );
  /**
   * ターンの入力を組む殻（`clone-turn-input.ts`。蒸留の区間の断り・文脈窓の畳みの断り・記憶の載せ直し・人間の操作の節の読み出しと控えの更新）。
   * 控えの時刻・id は協力者の中だけで書く（`#buildSessionSpec` が読み始めの時刻へ戻すのは `resetCarriedAt`）。
   * 口は呼ばれるまで読まない関数で組む（`#stores` は constructor の中で入り、`#sessionOrdinal` は動く）。
   * 呼び元 `#runTurn` の `await`・評価の順は元のまま: 協力者のメソッドは `async`／同期のまま移し、外側を包み直さない。
   */
  readonly #turnInput = new CloneTurnInput(
    {
      stores: () => this.#stores,
      env: () => this.#env,
      sessionOrdinal: () => this.#sessionOrdinal,
      journal: (entry) => this.#journal(entry),
    },
    this.#distillMemory,
  );
  /**
   * 人間の依頼の Task の取り込みと、その結果を名乗る断り書きの待ち行列の節（`clone-task-intake.ts`）。
   * 状態は協力者の中だけで書く（取り込み中の追加 `#taskOpens`・積めなかった発言の id）。外の 2 箇所（`#closeWithdrawnTasks`・`#autoCloseRepliedTasks`）は
   * `await Promise.all(this.#tasks.pendingOpens())` と読む: 読み口は同期で、`await` の段を増やさない。
   * 口は呼ばれるまで読まない関数で組む（`#stores` は constructor の中で入る）。
   * 呼び元 `#record`（`void`）・`#prepareTurn`（`await timer.time(...)`）の呼び方は元のまま: 協力者のメソッドは `async`／同期のまま移し、外側を包み直さない。
   */
  readonly #tasks = new CloneTaskIntake({
    stores: () => this.#stores,
    journal: (entry) => this.#journal(entry),
  });
  /**
   * 消費の台帳（`clone-usage-ledger.ts`）。`usage` ストアへ積み、`turn_usage` の行と数え直し・失敗の跡を日誌へ残す。状態は持たない（読むだけ）。
   * 口は呼ばれるまで読まない関数で組む（`#stores`・`#provider` は constructor の中で入り、`#sdkSession` はこの後ろで作る）。
   * 呼び元 `stop()`・`#read`・`#distillFromTranscript`・`#applyTurnEnded` の呼び方は元のまま: 協力者のメソッドは `async` のまま移し、外側を包み直さない。
   * 観測（`#observeDistillQuota`・`#observeContextUsage`・`#noteFirstTurnToolSearch`）は台帳ではないので、ここへ移していない。
   */
  readonly #usage = new CloneUsageLedger({
    journal: (entry) => this.#journal(entry),
    usage: () => this.#stores.usage,
    provider: () => this.#provider,
    query: () => this.#sdkSession.query,
    sessionTokenIdentity: () => this.#sdkSession.sessionTokenIdentity,
  });
  readonly #sdkSession = new CloneSdkSession<AgentCloneSession, AgentUserInput>();
  readonly #env: NodeJS.ProcessEnv;
  readonly #childEnvBase: NodeJS.ProcessEnv;
  // 値ではなく関数を持つ: 値だと構築時に凍り、回し手が差し替えたトークンが永久に届かないため
  readonly #credentials: (() => Record<string, string>) | undefined;
  readonly #tokenIdentity:
    (() => { tokenId: string; generation: number; fingerprint?: string } | undefined) | undefined;
  readonly #provider: Pick<AgentProvider, 'id' | 'capabilities'>;
  readonly #onUsageObservation:
    ((observation: TokenRotatorObservation) => Promise<void>) | undefined;
  readonly #onTokenSessionRecycled: (() => void) | undefined;
  // 鍵は枠の種類だけにしない: アカウントはトークンのプールで複数あり、`kind` だけだと別々のアカウントの事実が同じ欄を踏み合うため。状態をそのまま回し手へ流さない: `rate_limit_event` はターンの頭ごとに来て、同じ `rejected` で毎ターン回そうとするため
  readonly #rateLimits = new Map<string, RateLimitFacts>();
  // 畳むたびには日誌へ書かない: `folded` へ足すだけにして、次に `transition` が定まった回にまとめて吐き出す（日誌の肥大化を作り直さないため）。同じ会話の連打は「跨いだ」に数えない
  readonly #rateLimitCrossFold = new Map<
    string,
    { lastConversationId: string | null; folded: Set<string | null> }
  >();
  readonly #profile: ProfileApplier | undefined;
  readonly #profileService: ProfileService | undefined;
  // 読み出し専用の窓だけを持つ: 置いて配る操作（`apply` / `syncRunner`）は `createManagerPool` へ渡した同じインスタンスの役目のため
  readonly #credentialService: CredentialService | undefined;
  readonly #withheldEnvKeys: readonly string[];
  readonly #accountUsage: (() => AccountUsageState) | undefined;
  readonly #tokenLoads:
    (() => readonly { tokenId: string; state: AccountUsageState }[]) | undefined;
  readonly #delegationModelVerifier: DelegationModelVerifier | undefined;
  readonly #scheduler: (() => ScheduleStatus[]) | undefined;
  readonly #onScheduledRunNotStarted: ((kind: string, delayMs?: number) => void) | undefined;
  readonly #onScheduledRunClaimed: ((kind: string, at: string) => void) | undefined;
  readonly #timerTurnRetries = new Map<string, { at: string; attempts: number }>();

  constructor(options: CloneOptions) {
    const {
      stores,
      provider,
      queryFn,
      driver,
      cwd,
      attachmentLimits,
      runners,
      sessionStore,
      managers,
      env,
      childEnvBase,
      credentials,
      tokenIdentity,
      managerTokenIdentity,
      managerTokenAssignment,
      tokenAvailability,
      onUsageObservation,
      onWorkerToolEvent,
      onTokenSessionRecycled,
      syncRunnerToken,
      agentTokenPushes,
      permissionMode,
      humanPriority,
      mergedBatchLimit,
      inboxSettleMs,
      reportSettleMs,
      dailyReportRetryDelaysMs,
      restoreUnreadRetryDelaysMs,
      contextUsageTimeoutMs,
      onFirstTurnToolSearch,
      interruptTimeoutMs,
      inputCloseOwedWakeGraceMs,
      tokenRecycleBackgroundWaitMs,
      profile,
      profileService,
      credentialService,
      withheldEnvKeys,
      mcpServerService,
      pluginDistributionService,
      permissionRuleService,
      codexAuthService,
      accountUsage,
      tokenLoads,
      delegationModelVerifier,
      scheduler,
      onScheduledRunNotStarted,
      onScheduledRunClaimed,
      self,
      mcpServerFactory,
    } = options;
    this.#stores = stores;
    this.#permissionRuleService = permissionRuleService;
    this.#provider = provider ?? CLAUDE_PROVIDER;
    this.#driver =
      driver ?? new ClaudeCloneDriver({ ...(queryFn === undefined ? {} : { queryFn }) });
    this.#cwd = cwd;
    this.#attachmentLimits = attachmentLimits;
    this.#sessionStore =
      sessionStore === undefined
        ? undefined
        : withProjectKeyProbe(
            sessionStore,
            (projectKey) => {
              this.#graves.noteProjectKey(projectKey);
            },
            () => this.#secretValueRedactor(),
          );
    const envSource = env ?? process.env;
    this.#envSource = envSource;
    // 最初のセッションを開くまでの値（環境変数の既定）。開くたびに `#openSessionModel` が設定込みで決め直す
    this.#model = resolveCloneModel(envSource);
    this.#modelSource = placedCloneModel(envSource) === null ? 'default' : 'env';
    this.#permissionMode = permissionMode ?? resolveClonePermissionMode(envSource);
    this.#humanPriority = humanPriority ?? resolveCloneHumanPriority(envSource);
    this.#mergedBatchLimit = mergedBatchLimit ?? MERGED_BATCH_SIZE_LIMIT;
    this.#inboxSettleMs = inboxSettleMs ?? resolveInboxSettleMs(envSource);
    this.#reportSettleMs = reportSettleMs ?? resolveReportSettleMs(envSource);
    this.#tokenSavingExcerpt = resolveTokenSavingExcerpt(envSource);
    this.#daily = new CloneDailyReport(
      {
        stores: () => this.#stores,
        journal: (entry) => this.#journal(entry),
        runInternal: (text) => this.#runInternal(text),
        post: (event) => {
          this.post(event);
        },
        tokenSavingExcerpt: () => this.#tokenSavingExcerpt,
      },
      this.#digest,
      dailyReportRetryDelaysMs ?? DAILY_REPORT_RETRY_DELAYS_MS,
    );
    this.#taskTidy = new CloneTaskTidy({
      stores: () => this.#stores,
      journal: (entry) => this.#journal(entry),
      runInternal: (text) => this.#runInternal(text),
    });
    this.#restoreUnreadRetryDelays = restoreUnreadRetryDelaysMs ?? RESTORE_UNREAD_RETRY_DELAYS_MS;
    this.#contextUsageTimeoutMs = contextUsageTimeoutMs ?? CONTEXT_USAGE_READ_TIMEOUT_MS;
    this.#onFirstTurnToolSearch = onFirstTurnToolSearch;
    this.#interruptTimeoutMs = interruptTimeoutMs ?? CLONE_INTERRUPT_TIMEOUT_MS;
    this.#inputCloseOwedWakeGraceMs =
      inputCloseOwedWakeGraceMs ?? CLONE_INPUT_CLOSE_OWED_WAKE_GRACE_MS;
    this.#tokenRecycleBackgroundWaitMs = tokenRecycleBackgroundWaitMs ?? HELD_FORCE_FOLD_AFTER_MS;
    this.#env = envSource;
    this.#childEnvBase = childEnvBase ?? envSource;
    this.#credentials = credentials;
    this.#tokenIdentity = tokenIdentity;
    this.#onUsageObservation = onUsageObservation;
    this.#onTokenSessionRecycled = onTokenSessionRecycled;
    this.#profile = profile;
    this.#profileService = profileService;
    this.#credentialService = credentialService;
    this.#withheldEnvKeys = withheldEnvKeys ?? [];
    this.#accountUsage = accountUsage;
    this.#tokenLoads = tokenLoads;
    this.#delegationModelVerifier = delegationModelVerifier;
    this.#scheduler = scheduler;
    this.#onScheduledRunNotStarted = onScheduledRunNotStarted;
    this.#onScheduledRunClaimed = onScheduledRunClaimed;
    this.#self = self;
    this.#mcpServerFactory = mcpServerFactory ?? createCloneMcpServer;
    // 開き直さない: 開き直すと文脈の連続性が切れるため。ターンの途中は待ち、境界で置き直す
    this.#unsubscribeMcpServersPushed = mcpServerService?.onPushed(() => {
      this.#mcpServersPending = true;
      void this.#applyMcpServersAtBoundary();
    });
    this.#managers =
      managers ??
      createManagerPool({
        stores,
        ...(profileService === undefined ? {} : { profile: profileService }),
        ...(credentialService === undefined ? {} : { credentials: credentialService }),
        ...(mcpServerService === undefined ? {} : { mcpServers: mcpServerService }),
        ...(pluginDistributionService === undefined ? {} : { plugins: pluginDistributionService }),
        ...(permissionRuleService === undefined ? {} : { permissionRules: permissionRuleService }),
        ...(codexAuthService === undefined ? {} : { codexAuth: codexAuthService }),
        // マネージャーからの報告・質問も、人間の発言と同じ受信箱を通る。
        post: (event) => this.post(event),
        runners: runners ?? createRunnerRegistry([]),
        // クローンの側とプールの側で別々の回し手へ渡さない: 同じ1本へ集めるから、世代の照合が「同じ当たりで1回だけ」を保証できるため
        ...((managerTokenIdentity ?? tokenIdentity) === undefined
          ? {}
          : { tokenIdentity: managerTokenIdentity ?? tokenIdentity }),
        ...(managerTokenAssignment === undefined
          ? {}
          : { tokenAssignment: managerTokenAssignment }),
        ...(tokenAvailability === undefined ? {} : { tokenAvailability }),
        ...(onUsageObservation === undefined ? {} : { onUsageObservation }),
        ...(onWorkerToolEvent === undefined ? {} : { onWorkerToolEvent }),
        ...(syncRunnerToken === undefined ? {} : { syncRunnerToken }),
        ...(agentTokenPushes === undefined ? {} : { agentTokenPushes }),
        ...(attachmentLimits === undefined ? {} : { attachmentLimits }),
        tokenSavingExcerpt: this.#tokenSavingExcerpt,
      });
    // 握り潰さない: 生き残ると HTTP は答え続け、受信箱は積まれ続けたまま誰も気づかない（落ちて再起動すれば `#restoreUnread` が配り直す）
    // `.catch(...)` まで含めた Promise を保持する: 素の `#pump()` だと、`stop()` が待つより前に投げた分が unhandled rejection になるため
    this.#sdkSession.beginPumpLoop(
      this.#pump().catch((error: unknown) => {
        noteBackgroundFailure('クローンの受信箱のループ', '', error);
        throw error;
      }),
    );
  }

  // セッションには触らず印だけ立てる: いま走っているターンは最後まで走らせるため。セッションがまだ無ければ印を立てない: 次に作られる新しい鍵のセッションがいきなり畳まれるため
  // 返り値を捨てない: `'deferred'` の回に「再開の合図」を先に入れると、古い鍵のターンに消費されて沈黙する（`onTokenSessionRecycled` が鳴ってから入れる）
  recycleSessionForToken(): 'now' | 'deferred' {
    // 鍵が回った契機で、枠で落ちた蒸留の墓標を拾い直す（#4884）。セッションの有無・走行中のターンとは無関係（蒸留は別の短命セッションで、鍵は呼ぶたびに読み直す）
    this.#graves.retryFor('鍵が回った', { onlyIfKeyChanged: true });
    if (this.#sdkSession.query === null) return 'now';
    this.#sdkSession.requestTokenRecycle();
    this.#sdkSession.wakeInput();
    return 'deferred';
  }

  /**
   * **人間の操作で、クローンのセッションを resume せずに新しく開き直す**。
   *
   * クローンは長寿命の SDK セッション1本で動く。そこへ安全分類器（safeguards）に弾かれる
   * 内容が入ると、以後のターンが全部弾かれ、デーモンを再起動しても resume で同じ生ログが
   * 戻るので抜けられない。この口はそこから抜けるためのもので、**人間だけが打つ**。
   *
   * - **呼んだ時点で `setCloneSessionId(null)` を打つ。** 以後の起動は resume しない
   * - **生ログは消さない。** セッションが終わるとき、`#read` の `finally` が archive へ退避する
   *   （`CloneGraves#salvageTranscript`）。会話の記録（`conversation_read`）も消えない
   * - **走っているターンは最後まで走らせる**（`'deferred'`）。途中で畳むと、通るはずの仕事を
   *   殺し、依頼者には「セッションが終了した」という失敗として届く（`#inputStream` の doc）。
   *   セッションが無ければ `'now'` で、次に開くセッションから resume しない
   * - **マネージャーは止めない。** その報告は新しいセッションへ届く
   * - **蒸留は `distill: true` のときだけ。** 弾かれているセッションの末尾を蒸留へ送ると、送った
   *   先でまた弾かれて墓標が立ち、起動のたびに同じ末尾を送り直す。通れば汚れを記憶へ書く
   *   （`CloneGraves#salvageTranscript` の Why not）
   * - **印は文脈窓の畳みと分けてある**（`CloneSdkSession#armReopen`）。文脈窓の畳みの挙動・文言は
   *   変わらない
   *
   * 新しいセッションの最初のターンの入力へ、1度だけ断りを添える（`describeReopenNotice`）。
   * 「どうすべきか」は書かない。
   */
  async reopenSession(options: ReopenSessionOptions): Promise<ReopenSessionResult> {
    // 人間が開き直したら、安全分類器の連続数も自動の止めも解く（止めは「人間が手動で開き直したら解ける」）
    this.#autoReopenHalted = false;
    this.#autoReopenedAtOrdinal = null;
    return this.#reopenSession(options, { automatic: false });
  }

  /**
   * `reopenSession`（人間の操作）と、安全分類器に続けて弾かれたときの自動の開き直し
   * （`#noteRefusal`）の**共通の経路**。系統を2本にしない。`automatic` は日誌と断りの主語だけを変える。
   * どちらの経路でも、安全分類器の連続数は 0 へ戻す。
   */
  async #reopenSession(
    options: ReopenSessionOptions,
    { automatic }: { automatic: boolean },
  ): Promise<ReopenSessionResult> {
    this.#resetRefusalStreak();
    const storedBefore = await this.#stores.sessions.getCloneSessionId().catch(() => null);
    const previousSessionId = this.#sdkSession.sdkSessionId ?? storedBefore;
    const hasSession = this.#sdkSession.query !== null;

    // **印と断りを先に立てる。** 以降の `await` の間に境界へ達しても取りこぼさない。
    this.#distillMemory.armReopen({
      actor: options.actor,
      reason: options.reason,
      distill: options.distill,
      ...(automatic ? { automatic: true } : {}),
      previousSessionId,
      armedAtOrdinal: this.#sessionOrdinal,
    });
    if (automatic) this.#autoReopenedAtOrdinal = this.#sessionOrdinal;
    if (hasSession) this.#sdkSession.armReopen({ distill: options.distill });
    else this.#distillMemory.recordReopenArchive({ kind: 'none' });
    try {
      await this.#stores.sessions.setCloneSessionId(null);
    } catch (error) {
      noteDroppedRecord('resume 素材の破棄', 'clone', error);
    }

    const outcome = hasSession ? 'deferred' : 'now';
    await this.#journalSelf(
      'outbound',
      `${EXCHANGE_KIND_DECISION_PREFIX}${automatic ? 'クローンの自動判定でセッションを開き直すと決めた' : '人間の操作でセッションの開き直しを受けた'}` +
        `（操作: ${options.actor}、理由: ${options.reason}、古い session id: ` +
        `${previousSessionId ?? '不明'}、蒸留: ${options.distill ? 'する' : 'しない'}、` +
        `${outcome === 'deferred' ? 'いまのターンの境界で開き直す（deferred）' : '次に開くセッションから resume しない（now）'}）`,
    );

    // 印を立てた後に起こす: 入力待ちで止まっているなら（ターンの境界に居る）そこから抜けさせる。
    if (hasSession) this.#sdkSession.wakeInput();

    let runningManagers: number | undefined;
    try {
      runningManagers = (await this.#managers.list()).filter(
        (manager) => manager.status === 'running',
      ).length;
    } catch (error) {
      // 取れなかったときに 0 を作らない（「いない」と読めてしまう）。欄ごと落とす。
      noteDroppedRecord('開き直しの走行中マネージャー数', 'clone', error);
    }
    return {
      outcome,
      previousSessionId,
      ...(runningManagers === undefined ? {} : { runningManagers }),
    };
  }

  pluginLoad(): ClonePluginLoadObservation | undefined {
    return this.#pluginLoadInfo ?? undefined;
  }

  claudeCodeVersion(): string | null {
    return this.#claudeCodeVersion;
  }

  /**
   * いま開いている（最後に開いた）クローンのセッションのモデル。鍵の系列の見分けと試しが使う。
   * 設定を置いた直後は、次にセッションを開くまで変わらない（開いている途中のセッションを差し替えないため）。
   */
  get currentModel(): string {
    return this.#model;
  }

  /** デーモンの HTTP 層から一覧・生ログへ降りるための口。 */
  get managers(): ManagerPool {
    return this.#managers;
  }

  // 別の判定を書かない: `#deliver` の `heldForUsage` も同じ `#usageBlocked !== null` を読んでおり、ずれると「保持しているのに呼び出し側は保持していないと思っている」がありうるため
  get usageBlocked(): boolean {
    return this.#usageBlocked !== null;
  }

  activeTurn(): { conversationId?: string; kind: 'normal' | 'distill' } | null {
    const turn = this.#sdkSession.turn;
    if (turn === null) return null;
    return {
      ...(turn.conversationId === null ? {} : { conversationId: turn.conversationId }),
      kind: turn.kind,
    };
  }

  get usageReleasePending(): boolean {
    return this.#releaseRequested;
  }

  get usageBlockedResetsAt(): number | undefined {
    return this.#usageBlocked?.resetsAt;
  }

  // `#usageBlocked` を経由しない: 枠に当たっても回すまでは同じセッションのまま走り続けるので、セッションの身元をそのまま返せば足りるため
  get usageBlockedTokenId(): string | undefined {
    return this.#sdkSession.sessionTokenIdentity?.tokenId;
  }

  post(event: InboxEvent): void {
    this.#admit(event, false);
  }

  // 書けなかった合図は配達しない: メモリに積んで配達すると、503 で断られた相手が送り直した回に同じ出来事が2回届き、外部イベントの id はデーモンが採番するので id で弾けないため
  postPersisted(event: InboxEvent): Promise<PostPersistOutcome> {
    return Promise.resolve(this.#admit(event, true) ?? 'persisted');
  }

  #admit(event: InboxEvent, durable: boolean): Promise<PostPersistOutcome> | undefined {
    // 受信箱へは積まない: 閉じた受信箱へ `Inbox#push` すると投げるため
    // 「次の起動へ回した」と言い切らない: この窓の後半ではストアが既に閉じており書き込みは落ちうるため
    // `#inbox.closed` も見る: `stop()` は受信箱を閉じてから `#stopped` を立てるので、`#stopped` だけで判定するとその間に届いたものが閉じた受信箱へ `push` して投げるため
    if (this.#sdkSession.stopped || this.#delivery.inbox.closed) {
      // ここでも畳む: 畳まなければ片付け中に届いた同文の連投が行の増殖としてディスクに残るため
      // `canQueue: false` で呼ぶ: この窓の合図は待ち行列へ入らず、`external` でも「行だけ畳んでターンは束ね読みへ任せる」が成り立たないため
      if (this.#foldIntoPendingCollapse(event, { canQueue: false }) !== 'pass') return;
      if (durable) return this.#persistThenSettleClosed(event);
      // 同じ `canQueue: false` を `#remember` へも流す: この窓は `#inbox.push` を通らないので、拾い直しが尽きたときの跡に「メモリの待ち行列に残る」を使うと嘘になるため
      this.#remember(event, { canQueue: false });
      this.#commit(event);
      noteDroppedInboxEvent(event);
      return;
    }

    // `isTick` の畳み込みより前に置く: 畳まれる tick でも「新しい合図が届いた」事実は本物で、解除自体はモデルを呼ばないため
    // ここでは印を立てるだけにする: `#pump` の後始末の最中にも割り込むので、ここで状態を動かすとその隙間の合図が1件取り残されるため
    // 回復予定時刻より前なら、新しい情報を運ばない合図では再武装しない: 保持 N 件×再武装 M 回で N×M 件の「内部ターンが失敗した」を日誌へ書くため
    // 構造化 payload を持たない token-pool 通知は無条件に再武装する: 判定できないときは能力を削らない側へ倒すため
    if (this.#usageBlocked !== null) {
      const resetsAt = this.#usageBlocked.resetsAt;
      const stillCoolingDown = resetsAt !== undefined && Date.now() < resetsAt;
      const sessionTokenId = this.#sdkSession.sessionTokenIdentity?.tokenId;
      const staleSameKeyRecovery = staleObservedRecoveryNoticeEvent(
        event,
        resetsAt,
        sessionTokenId,
      );
      // 回復予定時刻より前で、鍵が枠に当たったときのまま（どちらも分かっていて一致）なら、合図の種類に関わらず再武装しない（#5032）:
      // 試しても確実に同じ枠で 429 になり、保持した N 件を配り直して1ターン回すだけになるため。人間の発言は失わない: 短絡の経路（`#pump` の `#reportFailure`）が「枠が閉じている」と人間へ返す
      // token-pool の知らせはここから外して従来の判定へ残す: 別の鍵で開いた知らせは鍵が変わる前触れで、同じ鍵の知らせは `staleSameKeyRecovery` が裁くため
      // 鍵が分からない・回復予定時刻が分からない・過ぎた、のどれかなら従来どおり（判定できないときは能力を削らない側へ倒す）
      const sameKeyAsBlocked =
        sessionTokenId !== undefined &&
        this.#usageBlockedAtTokenId !== undefined &&
        sessionTokenId === this.#usageBlockedAtTokenId;
      const holdUntilKeyOrTimeChanges =
        stillCoolingDown && sameKeyAsBlocked && tokenPoolReopenedSourceOf(event) === false;
      if (
        holdUntilKeyOrTimeChanges ||
        ((!usageBlockAlwaysRearms(event) || staleSameKeyRecovery) && stillCoolingDown)
      ) {
        this.#usageBlockSuppressedRearms += 1;
      } else {
        this.#releaseRequested = true;
      }
    }

    // 新しい発言への返事は畳まない: 「自分の発言だけがあって返信が無い」へ戻るため。ターンの中ではなく受理の時点に置く: 枠が閉じている間の発言はターンが短絡され、仕切り直しが1度も走らないため
    // 落とすのはその会話のぶんだけ: 会話をまたいで消すと、別の会話で返してある1行の記憶が消え、試し直しでまた1行増えるため
    if (event.type === 'human_message') this.#notices.forgetConversation(event.conversationId);

    // 人間の発言・マネージャーからの一件・外部イベントは畳まない: 中身が違うため
    // `CloneBatchMerge.mergedHumanBatch` の側をこの `return` に足さない: あちらは捨てず、全文が届いた順に渡り、合図は件数ぶん器に残るため
    if (isTick(event) && this.#delivery.inbox.hasPending((queued) => isSameTick(queued, event)))
      return;

    // `isTick` の畳み込みより後に置く: tick は中身が無いから畳め、こちらは中身が同じだから畳むという別の判定のため
    // `external` は行だけ畳んで待ち行列へは入れる（`row-folded`）: 抜くと `CloneBatchMerge.mergedExternalBatch` の束ね読みが消えるため
    // token-pool の「戻った」だけ先に1件へ絞る: `#foldIntoPendingCollapse` は本文が一字一句同じ場合しか畳めず、429↔成功の往復で本文が変わるたびにすり抜けるため
    if (event.type === 'external' && event.source === DAEMON_TOKEN_POOL_REOPENED_SOURCE) {
      this.#foldPendingTokenPoolNotice(event);
    }
    const collapse = this.#foldIntoPendingCollapse(event, { canQueue: true });
    if (collapse === 'folded') return;

    // 境界を「queue に入った時点」に置かない: 暇なときに届いた合図は `Inbox#push` の waiter 経路で queue を素通りするため
    // `row-folded` のときだけこの3つを飛ばす: 同じ本文の未読が既に器に在り、行を増やしても仕事は1件のままで、増えるのは拾い直される行数だけのため
    if (collapse === 'pass') {
      // `canQueue: true` を `#remember` へも流す: この経路は下で必ず `#inbox.push` するので、拾い直しが尽きても合図はメモリの待ち行列に残るため
      if (!this.#restorePassFinished) this.#postedBeforeRestored.add(event.id);
      if (durable) return this.#persistThenEnqueue(event);
      this.#remember(event, { canQueue: true });
      this.#record(event);
      // 未了として開くのをターンの中に置かない: ターンが例外で落ちた合図は `#forget` されて二度と来ないので、「処理に失敗した依頼」だけが待ち行列に載らなくなるため
      this.#commit(event);
    }
    this.#enqueue(event);
    return undefined;
  }

  #enqueue(event: InboxEvent): void {
    // 走行中のターンは止めない: 止めると掛かった分が捨てられるため（できるのは次に読むものを人間にするまで）
    this.#delivery.inbox.push(
      event,
      this.#humanPriority && isHumanOriginated(event) ? isHumanOriginated : undefined,
    );
  }

  // 書けなかったら書きかけを消す: 「失敗」を返しつつ実は通っていた場合に、次の起動の配り直しで二重に届くため
  async #persistThenEnqueue(event: InboxEvent): Promise<PostPersistOutcome> {
    const failure = await this.#tryPersistUnread(event);
    if (failure !== null) {
      await this.#rollbackUnread(event);
      noteInboxEventRefused(inboxEventShape(event), failure.error);
      return 'unavailable';
    }
    this.#delivery.setUnread(event.id, Promise.resolve());
    if (this.#sdkSession.stopped || this.#delivery.inbox.closed) {
      this.#commit(event);
      noteDroppedInboxEvent(event);
      return 'persisted';
    }
    this.#record(event);
    this.#commit(event);
    this.#enqueue(event);
    return 'persisted';
  }

  async #persistThenSettleClosed(event: InboxEvent): Promise<PostPersistOutcome> {
    const failure = await this.#tryPersistUnread(event);
    if (failure !== null) {
      await this.#rollbackUnread(event);
      noteInboxEventRefused(inboxEventShape(event), failure.error);
      return 'unavailable';
    }
    this.#delivery.setUnread(event.id, Promise.resolve());
    this.#commit(event);
    noteDroppedInboxEvent(event);
    return 'persisted';
  }

  async #rollbackUnread(event: InboxEvent): Promise<void> {
    try {
      await this.#stores.inbox.remove(event.id);
    } catch {
      // 投げない: 書けない器に消しも通らないのは想定内で、跡は `noteInboxEventRefused` が残す
    }
  }

  // ストア側から `Clone` を呼ばせない: ストアは `Clone` を知らず、繋ぎ目は消す側の呼び手に置くため
  // `#forget` は呼ばない: 呼び手が既に器から消しており、呼ぶと `stores.inbox.remove` が空振りして `settled` を二重に数えるため
  // 処理中の1件は取り消さない: 走っているターンを止めると掛かった分が捨てられるため
  async dropQueuedInboxEvents(ids: readonly string[]): Promise<number> {
    if (ids.length === 0) return 0;
    const targets = new Set(ids);

    // 待ち行列を外すより前に墓標を残す: 後に置くと、`await` を挟んだ隙にループが1件積む窓ができるため
    if (this.#restoringUnread) for (const id of targets) this.#droppedWhileRestoring.add(id);

    const fromQueue = this.#delivery.inbox.removeWhere((event) => targets.has(event.id));

    // 枠（利用上限）で保持している分（`#deferred`）も落とす: 忘れると、枠の解除で待ち行列の先頭へ戻されてそのまま配られるため
    // 後ろから外す: 前から splice すると1件外すごとに次を読み飛ばすため
    const fromHeld = this.#delivery.removeDeferredWhere((held) => targets.has(held.id));

    for (const event of [...fromQueue, ...fromHeld]) {
      this.#delivery.deleteUnread(event.id);
      this.#delivery.redeliveryState.drop(event.id);
      this.#dropPendingCollapse(event);
      // token-pool の代表と枠の保持の印も落とす（#4782）: 残すと、消えた代表を指したまま同じ鍵の次の通知が「畳まれた」として捨てられ、保持の印も残るため（`#forget` と同じ後始末）
      this.#delivery.clearPendingTokenPoolNoticeIfMatches(event.id);
      this.#heldForUsage.delete(event.id);
      // 走っているターンがその会話のものなら触らない: そのターンの終端が捨てるため
      if (
        event.type === 'human_message' &&
        this.#sdkSession.turn?.conversationId !== event.conversationId
      ) {
        this.#progress.clear(event.conversationId);
      }
    }

    const dropped = fromQueue.length + fromHeld.length;
    if (dropped === 0) return 0;

    // id をここに並べない: 呼び手が既に自分の記録へ書いており、並べると 3,000 件規模の消し込みでこの1行が日誌を埋めるため
    await this.#journalSelf(
      'outbound',
      `${EXCHANGE_KIND_THINNING_PREFIX}器から消された合図 ${ids.length} 件のうち、${dropped} 件を配達の待ち行列からも外した` +
        `（待ち行列 ${fromQueue.length} 件、枠で保持していた分 ${fromHeld.length} 件）。` +
        '既に取り出して処理中のものは取り消していない。',
    );
    return dropped;
  }

  subscribe(conversationId: string, listener: Listener): () => void {
    const set = this.#delivery.subscribeListener(conversationId, listener);
    return () => {
      this.#delivery.unsubscribeListener(conversationId, listener, set);
    };
  }

  /**
   * いままでの分（進行中のターンの写し `inProgress` と、答えを待っている発言 `pending`）を受け取り、続きを購読する。
   * 写しを取ることと購読を張ることは、await を挟まない同じ同期区間で行う: `#emit` も同期なので、取りこぼしも二重渡しも無い。
   * `inProgress` は `listener` へ渡し直さない。解除は {@link subscribe} と同じ。
   */
  attach(
    conversationId: string,
    listener: Listener,
  ): {
    inProgress: ChatStreamEvent[] | null;
    pending: PendingMessage[];
    unsubscribe: () => void;
  } {
    const inProgress = this.#progress.snapshot(conversationId);
    const pending = this.#pendingMessages(conversationId);
    const unsubscribe = this.subscribe(conversationId, listener);
    return { inProgress, pending, unsubscribe };
  }

  /**
   * その会話で答えを待っている発言を、取り出し済み → 枠で保持 → 受信箱の順番待ち（古い順）で返す。
   * 分類は `#interruptInFlight` と同じ見方（`await` を挟まない）。`clientMessageId` を持たない発言は、
   * 呼び手が指す手がかりが無いので載せない。
   */
  #pendingMessages(conversationId: string): PendingMessage[] {
    return this.#pendingWithAhead(conversationId).map(({ clientMessageId, state }) => ({
      clientMessageId,
      state,
    }));
  }

  /** `#pendingMessages` と同じ集合・同じ並びに、`queued` の分だけ待ち行列の位置（`ahead`）を足す。 */
  #pendingWithAhead(conversationId: string): ChatQueuePending[] {
    const result: ChatQueuePending[] = [];
    const add = (events: readonly InboxEvent[], state: PendingMessageState): void => {
      for (const event of events) {
        if (event.type !== 'human_message' || event.conversationId !== conversationId) continue;
        if (event.clientMessageId === undefined) continue;
        result.push({ clientMessageId: event.clientMessageId, state });
      }
    };
    const flight = this.#inFlight;
    if (flight !== null) {
      if (this.#sdkSession.turn !== null) add(flight.events, 'running');
      else if (!flight.started) add(flight.events, 'starting');
    }
    const any = (): boolean => true;
    add(this.#delivery.findDeferred(any), 'held');
    for (const { event, index } of this.#delivery.inbox.findPendingIndexed(any)) {
      if (event.type !== 'human_message' || event.conversationId !== conversationId) continue;
      if (event.clientMessageId === undefined) continue;
      result.push({ clientMessageId: event.clientMessageId, state: 'queued', ahead: index });
    }
    return result;
  }

  /**
   * その会話の待ち状況。`attach` / `#pendingMessages` と同じ見方で、メモリだけを読み `await` を挟まない。
   * 他の会話の発言・task については、`current.kinds`（種類）と `ahead`（件数）にしか現れない。
   */
  queueStatus(conversationId: string): ChatQueueStatus {
    const pending = this.#pendingWithAhead(conversationId);
    const flight = this.#inFlight;
    if (flight === null) return { pending, current: null };
    const kinds: InboxEventType[] = [];
    for (const event of flight.events) {
      if (!kinds.includes(event.type)) kinds.push(event.type);
    }
    const ownConversation = flight.events.some(
      (event) => this.#conversationOf(event) === conversationId,
    );
    return { pending, current: { kinds, ownConversation, startedAt: flight.since } };
  }

  /**
   * 人間の求めで、いま走っているクローンのターンを止める。セッションは畳まず、受信箱の待ち行列にも触らない。
   *
   * - 止めたことは `[判断]` の1行として**先に**日誌へ書く: 後に書くと、止めたことで起きた失敗の記録より後ろに並んで順序が逆に読める
   * - 書いた後にもう一度同じターンかを確かめ、入れ替わっていたら止めず打ち消しの行を足して `'idle'`（`q.interrupt()` が投げたときも打ち消してから投げ直す）
   * - `target` を渡すと、その発言のためのターンしか止めない。順番待ちなら器の行ごと取り下げる（`'withdrawn'`）
   * - 分類は await を挟まない区間で行う。取り下げの後に待ち行列から外せていなければ処理中として分類し直す: 「取り下げた」と言いながら配られる窓を作らないため
   */
  async interruptTurn(target?: InterruptTarget): Promise<InterruptOutcome> {
    if (target === undefined) return this.#stopRunningTurn();
    const isTarget = (event: InboxEvent): boolean =>
      event.type === 'human_message' &&
      event.conversationId === target.conversationId &&
      event.clientMessageId === target.clientMessageId;
    const queued = [
      ...this.#delivery.inbox.findPending(isTarget),
      ...this.#delivery.findDeferred(isTarget),
    ];
    if (queued.length === 0) return this.#interruptInFlight(isTarget);
    return this.#withdrawQueued(
      queued.map((event) => event.id),
      isTarget,
      target,
    );
  }

  /** `await` を挟まずに呼ぶこと（`interruptTurn` の「対象を渡したとき」）。 */
  #interruptInFlight(isTarget: (event: InboxEvent) => boolean): Promise<InterruptOutcome> {
    const flight = this.#inFlight;
    if (flight !== null && flight.events.some(isTarget)) {
      if (this.#sdkSession.turn !== null) return this.#stopRunningTurn();
      return Promise.resolve(flight.started ? 'idle' : 'starting');
    }
    return Promise.resolve(this.#sdkSession.turn === null ? 'idle' : 'not_target');
  }

  async #withdrawQueued(
    ids: readonly string[],
    isTarget: (event: InboxEvent) => boolean,
    target: InterruptTarget,
  ): Promise<InterruptOutcome> {
    // 器への書き込みが終わる前に消すと、消した後に行が積まれて次の起動で配り直される（`#forget` と同じ）。
    for (const id of ids) await this.#delivery.getUnread(id);
    const { droppedFromDelivery } = await removeInboxEventsAndStopDelivery(
      this.#stores.inbox,
      { dropQueuedInboxEvents: (removedIds) => this.dropQueuedInboxEvents(removedIds) },
      ids,
    );
    // 器に行が無かった分は、上の関数が配達側へ触れずに戻る。待ち行列に残っていれば、ここで外す。
    const dropped =
      droppedFromDelivery > 0 ? droppedFromDelivery : await this.dropQueuedInboxEvents(ids);
    if (dropped === 0) return this.#interruptInFlight(isTarget);
    for (const id of ids) this.#heldForUsage.delete(id);
    const closedTasks = await this.#closeWithdrawnTasks(ids);
    await this.#journal({
      type: 'exchange',
      with: 'self',
      role: 'outbound',
      text:
        `${EXCHANGE_KIND_DECISION_PREFIX}人間の求めで、順番待ちだった発言（clientMessageId ` +
        `${target.clientMessageId}）を取り下げた。ターンを起こさず配らない。発言の行は日誌に残してある` +
        (closedTasks > 0 ? '。同じ id の Task も取り下げ（cancelled）で閉じた' : ''),
      conversationId: target.conversationId,
      // 会話の読み直しが「この発言は取り下げた」と言う根拠（文面から id を読まない）
      withdrawnClientMessageId: target.clientMessageId,
    });
    return 'withdrawn';
  }

  // 取り下げた発言の Task（受理のとき `CloneTaskIntake.openHumanTask` が同じ id で開いたもの）を取り下げで閉じる。
  // 追加が進行中なら済むのを待つ。閉じ済み・無いものは何もしない。失敗しても取り下げは落とさず、stderr に残す
  async #closeWithdrawnTasks(ids: readonly string[]): Promise<number> {
    await Promise.all(this.#tasks.pendingOpens());
    let closed = 0;
    for (const id of ids) {
      try {
        const result = await this.#stores.tasks.setStatus(id, 'cancelled', {
          reason: '人間が発言を取り下げたため（配られる前に取り下げた）',
          by: 'human',
          at: new Date().toISOString(),
        });
        if (result.kind === 'changed') {
          closed += 1;
          // 取り下げの `exchange` は task の一覧を取り直す手がかりにならない。宛先付きの decision を1行足す
          await this.#journal({
            type: 'decision',
            target: { kind: 'task', id },
            decision: `task を取り下げで閉じた（${id}: ${result.before.title}）: 配られる前に人間が発言を取り下げた`,
            grounds: '人間が順番待ちの発言を取り下げたため、同じ id の task を cancelled にした',
          });
        }
      } catch (error) {
        noteDroppedRecord('取り下げた発言の Task の閉じ', id, error);
      }
    }
    return closed;
  }

  async #stopRunningTurn(): Promise<'interrupted' | 'idle'> {
    const turn = this.#sdkSession.turn;
    const q = this.#sdkSession.query;
    if (turn === null || q === null) return 'idle';
    await this.#journal({
      type: 'exchange',
      with: 'self',
      role: 'outbound',
      text:
        `${EXCHANGE_KIND_DECISION_PREFIX}人間の求めで、走っているターンを止めた（` +
        `${turn.kind === 'distill' ? '蒸留' : '通常'}のターン）。セッションと受信箱はそのまま残る`,
      ...(turn.conversationId === null ? {} : { conversationId: turn.conversationId }),
    });

    // 書いた後にもう一度、同じターン・同じ query かを確かめる: `await` の間に次のターンが始まると、人間が止めようとしていないターンを止めるため
    if (this.#sdkSession.turn !== turn || this.#sdkSession.query !== q) {
      await this.#journal({
        type: 'exchange',
        with: 'self',
        role: 'outbound',
        text:
          `${EXCHANGE_KIND_DECISION_PREFIX}止めようとしたターンは既に終わっていたので、止めなかった` +
          '（直前の「止めた」の行は取り消す。次のターンには触れていない）',
        ...(turn.conversationId === null ? {} : { conversationId: turn.conversationId }),
      });
      return 'idle';
    }

    try {
      // 期限を付ける（#4664）: CLI が生きたまま答えないと、人間の要求が返らず、日誌には「止めた」だけが残るため
      await controlRequestWithin(q.interrupt(), this.#interruptTimeoutMs, 'interrupt');
    } catch (error) {
      if (error instanceof ControlRequestTimeoutError) {
        // 「止められなかった」と書かない: 答えが無かっただけで、合図が届いて止まった可能性も残るため
        await this.#journal({
          type: 'exchange',
          with: 'self',
          role: 'outbound',
          text:
            `${EXCHANGE_KIND_FAILURE_PREFIX}止める合図（interrupt）に CLI が ${String(error.timeoutMs)}ms 以内に答えなかった。` +
            '止まったかは分からない（直前の「止めた」の行は確かではない。このターンの終わりの行で確かめる）',
          ...(turn.conversationId === null ? {} : { conversationId: turn.conversationId }),
        });
        throw error;
      }
      // 伏せる手がかりの env は `process.env` でなく注入された `this.#env` を渡す: `process.env` だと器の環境変数の値に一致する字面まで伏せ、結果が器ごとに変わるため
      await this.#journal({
        type: 'exchange',
        with: 'self',
        role: 'outbound',
        text:
          `${EXCHANGE_KIND_FAILURE_PREFIX}ターンを止められなかった（${describeProbeError(error, this.#env)}）。` +
          '直前の「止めた」の行は取り消す。ターンは走ったまま',
        ...(turn.conversationId === null ? {} : { conversationId: turn.conversationId }),
      });
      throw error;
    }
    return 'interrupted';
  }

  async endConversation(conversationId: string): Promise<void> {
    // `interrupt: true` を渡す: 人間が画面の前で待っており、末尾へ積むだけだと先に積まれた非人間の合図を全部読み終えるまで待たされるため。`stop()` の `shutdown` は同じ待ちが無いので渡さない
    await this.#postAndWait(
      {
        type: 'distill',
        id: randomUUID(),
        at: new Date().toISOString(),
        reason: 'conversation_end',
      },
      true,
    );
    this.#delivery.dropListenersIfEmpty(conversationId);
    // 畳み込みの記憶も一緒に落とす: 会話は無限に増えうるので、失敗した会話のぶんが増え続ける形にしないため
    this.#notices.forgetConversation(conversationId);
  }

  /**
   * 削除した会話を、このプロセスのメモリから落とす（`CloneHost.forgetConversation`）。
   * 開いている購読には `error` を1通流して閉じさせ、途中経過と畳み込みの記憶を捨てる。
   * **走っているターンは止めない**——その返答は日誌に積まれても、墓標があるので読む口からは外れる。
   */
  forgetConversation(conversationId: string): void {
    for (const listener of this.#delivery.takeListeners(conversationId)) {
      try {
        listener({ type: 'error', message: 'この会話は削除された', kind: 'other' });
      } catch {
        // 閉じかけの購読が投げても、残りの購読と後片付けは続ける
      }
    }
    this.#progress.clear(conversationId);
    this.#notices.forgetConversation(conversationId);
  }

  // `async` を付けない: 本体は協力者の `answer` で、Promise をそのまま返す（`await` の段を増やさない）
  answerApproval(
    approvalId: string,
    suppliedAnswer: string,
    via?: AnswerApprovalVia,
    selections?: readonly ApprovalSelection[],
  ): Promise<void> {
    return this.#approvals.answer(approvalId, suppliedAnswer, via, selections);
  }

  async stop(options?: { farewellDeadlineAt?: number }): Promise<void> {
    this.#daily.dispose();
    this.#unsubscribeMcpServersPushed?.();
    // `#inbox.closed` も見る: 読み切りのあいだ `#stopped` はまだ立っておらず、`#stopped` だけで守ると2度目の呼びが本体をもう一度走らせるため
    if (this.#sdkSession.stopped || this.#delivery.inbox.closed) return;

    // 蒸留は無条件に投げる: 「前回の蒸留以降に新しいことがあったか」の判定は `#handle` の `'distill'` 分岐に1本化してあり、ここで判定すると2か所に散るため
    // `interrupt` を渡す: shutdown は `FORCED_EXIT_MS` で打ち切られるので、待ち行列が詰まっていると蒸留が切られ、会話1区間まるごと失われるため（shutdown の蒸留はプロセスにつき高々1回で、有界性は崩れない）
    if (this.#sdkSession.query) {
      await this.#postAndWait(
        {
          type: 'distill',
          id: randomUUID(),
          at: new Date().toISOString(),
          reason: 'shutdown',
        },
        true,
      ).catch(() => undefined);
    }

    this.#delivery.inbox.close();

    // 割り込ませたら、読み切ってから畳む: 割り込みだけ足すと待ち行列に残った非人間が1件もモデルへ届かず、器に未読が残るため（`clone-turn-queue.test.ts` が押さえる）
    // `#stopped` は読み切りの後で立てる: 先に立てると `#inputStream` が入力の generator を畳んで蒸留の次のターンが永久に完了せず、`#read` の `finally` が丸ごと飛んで宙吊りのターンを誰も解放しないため（`#stopped` は新しい仕事を受けない印ではなく、それは `#inbox.closed` が持つ）
    await this.#sdkSession.pumpLoop;
    // 閉じる前に、走っている文脈占有の観測の完了を待つ（取り消さない）: 閉じた後だと `getContextUsage` が失敗に化け、`context_usage` の行が偽の失敗になるか欠けるため。待ちは観測の期限（`CONTEXT_USAGE_READ_TIMEOUT_MS`）が上限
    // 待ちを抜けたら以後の `turn_ended` は観測を積まない（`#closeContextUsage`）
    await this.#closeContextUsage();

    this.#sdkSession.markStopped();
    this.#progress.clearAll();
    this.#sdkSession.wakeInput();
    // 閉じる前に累積を1回読む: デーモンの停止でここを通ったぶんは `result` を出さず、読まなければ台帳に1行も残らないため
    await this.#usage.flushSessionUsage();
    this.#sdkSession.closeQuery();
    await this.#sdkSession.reader?.catch(() => undefined);
    await this.#managers.stop(options).catch(() => undefined);
  }

  // `isHumanOriginated` を広げない: `distill` を人間起点の型にすると、蒸留という型そのものが常に割り込む側になり、有界性の根拠を型で支えられなくなるため（割り込ませるかは引数で呼び出し側が決める）
  #postAndWait(event: InboxEvent, interrupt = false): Promise<void> {
    if (this.#sdkSession.stopped || this.#delivery.inbox.closed) return Promise.resolve();
    return new Promise<void>((resolve) => {
      this.#delivery.registerCompletion(event.id, resolve);
      this.#delivery.inbox.push(
        event,
        interrupt && this.#humanPriority
          ? (queued) =>
              isHumanOriginated(queued) ||
              (queued.type === 'distill' && queued.reason === 'conversation_end')
          : undefined,
      );
    });
  }

  // `#pump` の枠の解除ブロックの、最初の `await` より前の同期の部分（`#pump` から切り出した。動きは変えていない）。戻り値は日誌の本文で、書く `await #journalSelf` と `continue` は `#pump` に残す
  // `async` にしない・中で `await` しない: 呼び出し側の周回数（`clone-pump-quota-pin.test.ts` が数える）が変わるため
  #releaseUsageBlock(event: InboxEvent): string {
    this.#usageBlocked = null;
    // 枠が解けた契機でも墓標を拾い直す（#4884）: 枠で落ちた蒸留は、枠が開いたときにしか通らない
    this.#graves.retryFor('枠の保持を解いた');
    const held = this.#delivery.drainDeferred();
    // `held` → `event` の順で先頭へ戻す: `event` は `held` より後に届いており、末尾へ push すると到着順が崩れるため
    // `#remember` / `#record` / `#commit` はやり直さない: 器には `held` が未読で残っており、やり直すと記帳・日誌追記が二重になるため
    // 「`held` が空なら戻さない」を足さない: 分岐が増えるだけで、通る条件が構造上ほぼ起きずテストの当たらない道になるため
    this.#delivery.inbox.unshift([...held, event]);
    this.#inFlight = null;
    // 抑止した再武装と畳んだ内部の失敗記録は、1回ごとに書かずこの1行へ畳む: 書けば二乗の書き込みをこちらへ移すだけになるため。0件のときは文言を足さない。
    const suppressedRearms = this.#usageBlockSuppressedRearms;
    const foldedInternalFailures = this.#usageBlockFoldedInternalFailures;
    this.#usageBlockSuppressedRearms = 0;
    this.#usageBlockFoldedInternalFailures = 0;
    const counts =
      (suppressedRearms > 0
        ? ` 回復予定時刻より前だったので再武装を抑止: ${String(suppressedRearms)} 回。`
        : '') +
      (foldedInternalFailures > 0
        ? ` 人間が待っていない内部の失敗記録を畳んだ: ${String(foldedInternalFailures)} 件。`
        : '');
    // 件数の射程を行そのものに名乗らせる: カウンタはメモリ上にしか無く、件数は下限のため。件数が0の行には付けない
    const suffix =
      counts === ''
        ? ''
        : `${counts}（件数・回数は、この枠の区間でこのプロセスが数えた分だけ。器の入れ替えを跨いだ分と、ターンの成功で枠が降りた回の分は数えずに0へ戻るので、実際より少ない＝下限。）`;
    return `枠の解除を試す。新しい合図が届いたので、保持していた ${held.length} 件を配り直す。${suffix}`;
  }

  async #pump(): Promise<void> {
    // 拾い直しは待たない: 器が詰まっていると `claimPending` が返らず受信箱のループが始まらず、`for await` の最初の `next()` が遅れて起動直後の合図の畳み込み方が変わるため。待たない以上、失敗は自分で受ける（漏らすと unhandled rejection でデーモンごと落ちる）
    void this.#restoreUnread().catch((error: unknown) => {
      noteDroppedRecord('未読の読み直し', '', error);
    });
    // 外れた合図の要旨の組み直しも待たない（待つのは最初の通常ターンの入力を組む所）。`#restoreUnread` の後に起こす: あちらの `claimPending` の時機を遅らせないため
    this.#droppedRestore = this.#restoreDroppedSignals();

    // 墓標の拾い直しも待たない: こちらはモデルを呼び、枠が閉じていると人間の発言がその間ずっと処理されないため。
    // 2本（`CloneGraves` の `#pickUpTranscriptGrave` / `#pickUpLostSession`）に分けたまま `sweep` が直列に回す: 畳むとどちらの材料が無かったのかが日誌から消え、同時に走らせると同じ蒸留の枠を取り合うため
    void this.#graves.sweep();

    // 名前を付ける: 戻っていた担当の知らせの畳み（下の `for … of RECOVERED_FOLD_KINDS`）が、畳んだら次の合図へ進む（`continue pump`）ため
    pump: for await (const event of this.#delivery.inbox) {
      this.#inFlight = { events: [event], started: false, since: new Date().toISOString() };
      // 印は必ず消費する（判定の結果にかかわらず）: 残すと、後で配り直された同じ合図が暇なときの新着に見えるため
      const arrivedWhileIdle = this.#delivery.inbox.consumeBypass(event);
      // 枠の解除は `post()` からでなくここでだけ行う: ここだけが直前の合図の後始末（`#settleInboxEvent`）の終わりを言える地点で、
      // `post()` で降ろすと、下の `finally` が `defer: false` を決めて保持したはずの合図が `#forget` され再起動でも戻らない、
      // または `#deferred` へ積まれる前に読まれて、この合図がこのプロセスで二度と処理されなくなるため（`clone-quota-hold.test.ts`）。
      // `#inbox.closed` なら解除しない: `Inbox#unshift` は閉じた受信箱で投げ、ここは下の `try` の外なので受信箱のループごと死ぬ。
      // 解除しなくても保持した分は未読のまま残り、次の起動で `#restoreUnread` が拾う。
      if (this.#releaseRequested && !this.#delivery.inbox.closed) {
        this.#releaseRequested = false;
        if (this.#usageBlocked !== null) {
          const line = this.#releaseUsageBlock(event);
          await this.#journalSelf('outbound', `${EXCHANGE_KIND_THINNING_PREFIX}${line}`);
          continue;
        }
      }

      // 枠（利用上限）が閉じている間はターンを回さない（金を払わない）。`#usageBlocked` は既に立っている場合はここで短絡し、今回の `#handle` で立つ場合は下の `finally` で拾う
      if (this.#usageBlocked !== null) {
        const notice = this.#usageBlocked;
        // `error` は終端なので、枠が閉じていること自体（消えない情報）を必ず先に届ける
        this.#emit(this.#conversationOf(event), {
          type: 'usage_limited',
          message: describeUsageNotice(notice),
        });
        // 内部の合図（人間が待っていない）では `#reportFailure` を呼ばない: 呼ぶたびに日誌へ1行書き、保持 N 件×再武装 M 回で N×M 行になるため（他の副作用は no-op で、残る効果は日誌の1行だけ。件数は `#usageBlockFoldedInternalFailures` へ積み、「枠の解除を試す」の1行へまとめる）
        if (this.#conversationOf(event) === null) {
          this.#usageBlockFoldedInternalFailures += 1;
        } else {
          await this.#reportFailure(
            this.#conversationOf(event),
            '枠が閉じているので、いまは投げていない。合図は保持してある。次に別の合図が' +
              `届いたとき、保持した分から順に試し直す（${describeUsageNotice(notice)}）`,
          );
        }
        await this.#settleInboxEvent(event, true);
        this.#inFlight = null;
        continue;
      }

      // 戻っていた担当の知らせは、担当が戻っていればターンを起こさずに畳む。枠の知らせ（`quota`。#4499）を先に、枠以外の知らせ（`recovered`。#5048。作業者の落ち・起こし直し・セッションの落ち）を後に見る:
      // 両方の印を持つ知らせは枠の側の判定と文言で畳み、枠の側で畳めなかったときだけ枠以外の側を見るため
      // まとめ読みより前に1件ずつ見る: 束にしてから見ると、戻っていない担当の知らせ1件のために、戻った担当の知らせまで一緒に届くため（#4499）
      // 枠の短絡より後ろに置く: クローン自身が枠で止まっている間は保持し、解除されて配る時点の状態で判定するため
      for (const kind of RECOVERED_FOLD_KINDS) {
        const folded = await this.#turnNotices.recoveredFoldFor(event, kind);
        if (folded !== null) {
          await this.#foldRecoveredNotice(event, folded, kind);
          await this.#settleInboxEvent(event, false);
          this.#inFlight = null;
          continue pump;
        }
      }

      // 暇なときに最初に届いた報告・外部の合図だけ、短く待ってから束ねる: 待ち行列を素通りして単独で即ターンになると、直後に続く合図が「1件目だけ単独 + 残りの束」で余計に1ターン走るため
      // 待ちの間、`#inFlight` は立てたまま・順番待ちの時計は束が決まった後で作る（`arrivedAt` は合図の `at`）ので、この待ちは turn_timing の `queue` 段に乗る
      // 待ちを打ち切る合図は窓で違う（`settleWaitFor` の `interruptWhen`、`Inbox#settle`）: 報告の窓は「合成していない報告（`isPlainReport`）以外」が届くと切れ（合成の報告を含む）、外部の窓は人間起点（`isHumanOriginated`）だけで切れる。待ちに入る前に待ち行列に積まれていた割り込みも見る（`Inbox#settle` の冒頭）。枠が閉じている回は上で短絡済みで、ここへは来ない
      // 報告の窓は固定窓で `#reportSettleMs`、外部の合図の窓は `#inboxSettleMs`（`settleWaitFor`）。閉じれば `Inbox#close` が待ちを即座に畳む
      if (arrivedWhileIdle && !this.#delivery.inbox.closed && isSettleCandidate(event)) {
        const wait = settleWaitFor(event, this.#reportSettleMs, this.#inboxSettleMs);
        if (wait.ms > 0) await this.#delivery.inbox.settle(wait.ms, wait.interruptWhen);
      }

      const { batch, run } = this.#chooseBatch(event);
      this.#inFlight = {
        events: batch,
        started: false,
        since: this.#inFlight?.since ?? new Date().toISOString(),
      };
      // 取り出してターンに渡す束の畳み込みの索引は、ここで落とす: 残すと、読まれている最中の代表に同じ本文の後続が畳まれ、二度目の発生がクローンへ届かないため。
      // まだ受信箱にある代表への畳み込み（#954）は変えない（落とすのは取り出された束だけ）。この下の `await` より前に置く: 間に届いた同文を新しい代表として積むため
      for (const taken of batch) this.#dropPendingCollapse(taken);
      const timer = await this.#prepareTurn(event, batch);
      this.#pumpTurnFailed = false;
      this.#droppedSignalsShown = new Set();
      try {
        await run();
      } catch (error) {
        await this.#reportFailure(this.#conversationOf(event), { error });
        this.#finishTurn();
      } finally {
        await this.#settleTurn(batch, timer);
      }
    }
    this.#delivery.settleAllCompletions();
  }

  /**
   * まとめ読みの選択と配り分け（`#pump` から出した）。起点の合図から、まとめて読む束（人間の束・同じ担当の報告の束・external の束・混合の束・単独）を選び、
   * その束を実行する関数 `run` と一緒に返す。選ぶ梯子と実行する梯子が同じ4択を指すため、1か所に置く。
   * 同期にする・`run` を `async` にしない（中で `await` しない。Promise をそのまま返す）: `#pump` の `await` の位置と microtask の周回数を変えないため
   * （`async` にすると周回数が1増える）。断り書きのリセットは判定の呼び出しより前に置いたまま動かさない
   */
  #chooseBatch(event: InboxEvent): ChosenBatch {
    // まとめ読みの判定を呼ぶ前に必ずリセットする: `CloneBatchMerge.drainMergeableWithinLimit` は対象外の起点では呼ばれず、戻さないと前の反復で切ったときの断り書きが持ち越されるため。判定の呼び出しより下に置かない: 立った印を拭き取り、`external` の束でだけ断り書きが黙って消えるため
    this.#notices.set('mergedBatchTruncation', '');
    const mergedHuman = this.#batchMerge.mergedHumanBatch(event);
    const sameManagerReports = this.#batchMerge.mergedManagerReportBatch(event);
    const mergedExternal = this.#batchMerge.mergedExternalBatch(event);
    // 起点の違う合図の束は、前からの束（同じ担当の報告の連続・同じ中身の external の連続）に当たらなかったときに試す。
    // 例外は同じ担当の報告の束の続きに混合の束に入る合図が連続しているとき: 1つの混合の束へ広げる（同じ担当の束の本文が予算に収まるときだけ。
    // 同じ担当の塊の見出しと注意は混合の本文の中でも保つ）。広げられない束の振る舞い（本文の組み方・予算で省く形・配り直しの束）は1字も変えない
    const extendedSignals =
      sameManagerReports === null
        ? null
        : this.#batchMerge.extendReportBatchToMixed(sameManagerReports);
    const mergedReports = extendedSignals === null ? sameManagerReports : null;
    const mergedSignals =
      extendedSignals ??
      (mergedHuman === null && sameManagerReports === null && mergedExternal === null
        ? this.#batchMerge.mixedSignalBatch(event)
        : null);
    const batch: InboxEvent[] = mergedHuman ??
      mergedReports ??
      mergedExternal ??
      mergedSignals ?? [event];
    const run = (): Promise<void> => {
      if (mergedHuman !== null) return this.#runHumanTurn(mergedHuman);
      if (mergedReports !== null) return this.#runManagerReportBatch(mergedReports);
      if (mergedExternal !== null) return this.#runExternalBatch(mergedExternal);
      if (mergedSignals !== null) return this.#runMixedSignalBatch(mergedSignals);
      return this.#handle(event);
    };
    return { batch, run };
  }

  /**
   * 束が決まった後、ターンを回す前の組み立て（`#pump` から出した）。時計を作って `#turnTimer` に置き、断り書き（待ち行列・いまの全体・前提の確かさ）を組む。
   * 作った時計を返す: `#pump` の後始末（`#settleTurn`）が同じ時計を書くため
   */
  async #prepareTurn(event: InboxEvent, batch: InboxEvent[]): Promise<TurnTimer> {
    // 時計は束が決まった時点で作る（#5086）: 順番待ちは束の中でいちばん古い合図の `at` から数える。読めない `at` は取り出した時刻とみなす
    const timer = new TurnTimer({
      now: Date.now,
      arrivedAt: Math.min(
        ...batch.map((queued) => {
          const at = Date.parse(queued.at);
          return Number.isNaN(at) ? Date.now() : at;
        }),
      ),
      triggers: batch.map((queued) => queued.type),
      batchSize: batch.length,
    });
    this.#turnTimer = timer;
    const prepareStartedAt = Date.now();

    this.#notices.set(
      'redelivery',
      redeliveryNoticeFor(batch, {
        restoredCohort: this.#restoredCohort,
        recordOf: (id) => this.#delivery.redeliveryState.get(id),
      }),
    );
    // `try` の外: 投げれば `for await` ごと抜けて受信箱のループが死ぬので、握り漏らしに備えて外側にも受けを置く（断り書きが付かないことよりループが止まることの方がずっと高い）
    this.#notices.set(
      'commitment',
      await timer
        .time('prepare.taskQueue', () => this.#tasks.taskQueueNoticeFor(batch))
        .catch((error: unknown) => {
          noteDroppedRecord('待ち行列の断り書きの組み立て', inboxEventShape(event), error);
          return '';
        }),
    );
    // 担当の一覧はこの準備の間 1 回だけ引いて、3 本の断り書きで共有する（ターンごとに作り直す。`Clone` の状態に覚えない）
    const listManagers = this.#turnNotices.listOnce();
    // 読めなければ消さずに「数えられなかった」と名乗る行を出す: 0 で埋めると「全部片付いている」と読め、いちばん見落としたい向きへ倒れるため
    // 内訳は組めた回だけ受ける（`turn_input` の `situationParts`）。組めなかった回は前の回の値を残さない
    this.#turnSituationParts = undefined;
    this.#notices.set(
      'situation',
      await timer
        .time('prepare.situation', () =>
          this.#turnNotices.situationFor(batch, listManagers, (partChars) => {
            this.#turnSituationParts = partChars;
          }),
        )
        .catch((error: unknown) => {
          noteDroppedRecord('いまの全体の組み立て', inboxEventShape(event), error);
          return describeSituationUnavailable(error);
        }),
    );
    const validityNotice = await timer.time('prepare.validity', () =>
      this.#turnNotices.validityFor(batch, listManagers),
    );
    // 欄を増やさず `validity` に並べる: どちらも「積まれた時点の前提がいまも当てはまるか」の断りで、読む位置も同じでよいため。
    // 述語 B の計器は `validityNotice` だけで判定する: 回復の1節で鳴らすと、状態の食い違いを数える計器が別の事実で嵩増しされるため
    this.#notices.set(
      'validity',
      (await timer.time('prepare.quotaRecovery', () =>
        this.#turnNotices.quotaRecoveryFor(batch, listManagers),
      )) + validityNotice,
    );
    if (validityNotice !== '' && event.type === 'manager_message') {
      await this.#noteRedeliveryPredicateHitB(event.managerId);
    }
    timer.add('prepare', Date.now() - prepareStartedAt);
    return timer;
  }

  /**
   * ターンの後始末（`#pump` の `finally` の中身を出した）。ターンが投げても投げなくても、`finally` から1回だけ呼ぶ。
   * ここで投げたものは、元の `finally` の中で投げたときと同じく `#pump` の外へ出る（`finally` の中の `await` が投げるため）
   */
  async #settleTurn(batch: InboxEvent[], timer: TurnTimer): Promise<void> {
    this.#notices.clearTurn();
    this.#turnSituationParts = undefined;
    // まとめて読んだ分は1件も飛ばさずここを通す: 通し忘れた合図は器に未読のまま残り、起動のたびに永久に配り直されるため。`#usageBlocked` の判定は先に1度だけ取る: 件ごとに読み直すと同じ1ターンの分が半分は消えて半分は保持される形が残るため
    const defer = this.#usageBlocked !== null;
    const failedOutsideUsage = !defer && this.#pumpTurnFailed;
    await this.#noteDroppedSignals(batch, { failedOutsideUsage, defer });
    for (const held of batch) {
      // 保持した `human_answer` は「処理済み」の印を外す: 枠で失敗した回答はまだ処理されておらず、残すと解除後の再配達が「二重配達」と畳まれて回答が黙って失われるため
      if (defer && held.type === 'human_answer') this.#handledHumanAnswerIds.delete(held.id);
      // 枠以外の失敗で終わった回答は、配達の印を `pending` へ戻して起動時の拾い直しに載せる（#4633）
      if (failedOutsideUsage && held.type === 'human_answer') {
        this.#handledHumanAnswerIds.delete(held.id);
        await this.#approvals.reopenDeliveryAfterFailure(held);
      }
      await this.#settleInboxEvent(held, defer);
    }
    this.#turnTimer = null;
    await this.#writeTurnTiming(timer, this.#pumpTurnFailed);
    this.#inFlight = null;
  }

  /**
   * 受信箱の1回分の時間を1行だけ日誌へ書く（#5086）。ターンが回らなかった回（畳んだ・保持した）は書かない: 段が無く、0 秒の行が増えるだけのため。
   * 投げない: 書けなかった分は `#journal` が跡に残す（計器のために応答を止めない）
   */
  async #writeTurnTiming(timer: TurnTimer, failed: boolean): Promise<void> {
    if (!timer.turnStartedAny) return;
    if (failed) timer.failed();
    await this.#journal({ type: 'turn_timing', ...timer.finish() });
  }

  /**
   * ターン1本に実際に渡した入力の組み立ての内訳を1行だけ日誌へ書く（`turn_input`）。ターンごとに1行（`turn_timing` は受信箱の1回分で1行）。
   * 投げない: 書けなかった分は `#journal` が跡に残し、内訳を組むところで投げても握る（観測のために応答を止めない）
   */
  async #noteTurnInput(observation: TurnInputObservation): Promise<void> {
    try {
      await this.#journal(buildTurnInputEntry(observation));
    } catch (error) {
      noteDroppedRecord('ターンの入力の内訳', `kind=${observation.kind}`, error);
    }
  }

  // 1件でも複数件でも同じ道を通す: 分けて書くと、片方にだけ `#recorded` の待ちが入る・会話 id の取り方が違うといった食い違いが静かに入るため
  async #runHumanTurn(events: HumanMessage[]): Promise<void> {
    // ここでは書かない: 発言は受理した瞬間に `#record` が書いており、両方で書くと同じ発言が日誌に二度載るため
    // まとめた分は全部待つ: 1件でも飛ばすと、その発言だけが日誌で自分への応答より後ろに回りうるため。書けたかどうかを条件にしない: 記録できないことより応答が返らないことの方が高くつくため
    for (const event of events) await this.#delivery.getRecorded(event.id);

    const head = events[0];
    if (head === undefined) return;
    const priorTexts = await this.#resolvePriorTexts(events);
    // 添付の中身は受信箱・日誌・記憶へ写さない。画像の予算は新しい発言から使う
    const images: AgentInputImage[] = [];
    const notices = new Map<string, string>();
    const withAttachments = events.filter(
      (event) => event.attachments !== undefined && event.attachments.length > 0,
    );
    const resolvedGroups = await resolveTurnAttachmentGroups(
      this.#stores,
      withAttachments.map((event) => event.attachments ?? []),
      this.#attachmentLimits,
      this.#layeredChildEnv(),
    );
    withAttachments.forEach((event, index) => {
      const resolved = resolvedGroups[index];
      if (resolved === undefined) return;
      images.push(...resolved.images);
      notices.set(event.id, resolved.noticeLines.join('\n'));
    });
    // 日誌が読めなくてもターンは止めない: 読めなかったことは `humanTurnFlowLines` が名乗る
    const restarted = this.#lastHumanConversationId === null;
    const context = await readHumanTurnContext(this.#stores.journal, {
      conversationId: head.conversationId,
      before: head.at,
      findPreviousHuman: restarted,
    });
    const previous =
      this.#lastHumanConversationId ??
      (context.status === 'read' ? context.previousHumanConversationId : null);
    const header = [
      humanConversationHeader(head.conversationId, previous),
      ...humanTurnFlowLines({
        conversationId: head.conversationId,
        previousHumanConversationId: previous,
        headAt: head.at,
        intervened: this.#otherTurnSinceHumanTurn,
        restarted,
        context,
      }),
    ].join('\n');
    this.#lastHumanConversationId = head.conversationId;
    this.#otherTurnSinceHumanTurn = false;
    await this.#runTurn(
      head.conversationId,
      `${header}\n\n${humanTurnText(events, priorTexts, notices)}`,
      'normal',
      null,
      images,
      null,
      events.map((event) => event.id),
    );
  }

  // 本文を読むだけにする: 編集前のターンが開いた承認待ち・起こしたマネージャー・書いた記憶・起票した Task には触れず、「編集されたから取り消す」ロジックは作らないため。引けなくても落ちない
  async #resolvePriorTexts(events: HumanMessage[]): Promise<Map<string, string>> {
    const priorTexts = new Map<string, string>();
    for (const event of events) {
      if (event.supersedes === undefined) continue;
      try {
        const entry = await this.#stores.journal.get(event.supersedes);
        if (entry !== null && entry.type === 'exchange' && entry.with === 'human') {
          priorTexts.set(event.id, entry.text);
        }
      } catch {
        // ターンを止めない: 引けなかったことは `humanTurnText` が「引けなかった」として扱う
      }
    }
    return priorTexts;
  }

  // `#handle` の `manager_message`/`report` 分岐がしていることを件数ぶん繰り返す: 落とすと、まとめた側だけ日誌への追記が抜けて能力の削除になるため
  async #runManagerReportBatch(events: ManagerReportMessage[]): Promise<void> {
    for (const event of events) {
      // 日誌への追記は件数ぶん個別に書く: 1回にまとめると、合図は件数ぶん器に残るという前提が日誌の側で破れるため
      await this.#journalIncomingBody(event);
    }

    // **`now` はここで1度だけ取る**（`#handle` の単発経路が `managerPrompt` へ
    // 渡すのと同じ形）。`managerReportBatchPrompt` を純関数のまま保つ。
    const attached = events.some(hasReportFiles)
      ? await this.#resolveManagerReportAttachments(events)
      : undefined;
    // 束の先頭だけで引く: 束ねるのは同じ `managerId` の報告だけ（`CloneBatchMerge.mergedManagerReportBatch`）なので、起点も1つに決まるため
    const origin = await this.#managerOrigin(events[0]?.managerId);
    const { prompt, unrenderedIds } = managerReportBatchRender(
      events,
      origin,
      new Date(),
      attached?.linesOf,
      this.#reportBodyLimit(),
    );
    this.#noteUnrenderedSignals(unrenderedIds);
    await this.#runInternal(prompt, 'normal', attached?.images, origin.conversationId);
  }

  // 観測（`turn_input`）へ渡す: 本文に出なかった件は、束の本文を組む関数が決める。観測の側で同一判定を再計算するとずれるため
  #noteUnrenderedSignals(ids: readonly string[]): void {
    if (this.#inFlight === null || ids.length === 0) return;
    this.#inFlight.unrenderedIds = new Set(ids);
  }

  // `#handle` の `'external'` 分岐がしていることを件数ぶん繰り返す: 落とすと、まとめた側だけ日誌への追記が抜けて能力の削除になるため
  async #runExternalBatch(events: ExternalEvent[]): Promise<void> {
    for (const event of events) {
      // 日誌への追記は件数ぶん個別に書く: 1回にまとめると、合図は件数ぶん器に残るという前提が日誌の側で破れるため
      await this.#journalIncomingBody(event);
    }

    const attached = await this.#resolveExternalAttachments(events);
    this.#noteUnrenderedSignals(externalBatchUnrenderedIds(events));
    await this.#runInternal(
      externalBatchPrompt(events, attached.noticeLines),
      'normal',
      attached.images,
    );
  }

  // `#handle` の `manager_message` / `external` 分岐が1件ごとにしていることを件数ぶん繰り返す: 落とすと、まとめた側だけ日誌への追記・確認の生死の判定が抜けて能力の削除になるため
  // 添付を持つ合図は束に入っていない（`CloneBatchMerge.mixable`）ので、ここでは添付を解かない
  async #runMixedSignalBatch(events: MixableSignal[]): Promise<void> {
    const now = new Date();
    const items: string[] = [];
    const origins = new Set<string | null>();
    for (const event of events) {
      await this.#journalIncomingBody(event);
      if (event.type === 'external') {
        items.push(
          buildExternalEventPrompt({
            source: event.source,
            body: renderPayload(event.payload, event.at, event.attachments, event.source),
            ...(event.via === undefined ? {} : { viaKeyNames: [event.via.name] }),
          }),
        );
        continue;
      }
      const liveness = await this.#confirmationLivenessOf(event);
      const origin = await this.#managerOrigin(event.managerId);
      origins.add(origin.conversationId);
      items.push(managerPrompt(event, origin, liveness, now, [], this.#reportBodyLimit()));
    }
    // 同じ担当の報告が隣り合って2件以上続く所は塊にする（見出しと「補足・訂正がある可能性」の注意を保つ）。質問・確認・external・別の担当を挟んだ報告は塊にしない: 順序を入れ替えないため
    const grouped: MixedBatchItem[] = [];
    for (let index = 0; index < events.length;) {
      const event = events[index];
      const text = items[index];
      if (event === undefined || text === undefined) break;
      let end = index + 1;
      if (isManagerReport(event)) {
        while (end < events.length) {
          const next = events[end];
          if (next === undefined || !isManagerReport(next) || next.managerId !== event.managerId) {
            break;
          }
          end += 1;
        }
      }
      grouped.push(
        end - index >= 2 && isManagerReport(event)
          ? { managerId: event.managerId, parts: items.slice(index, end) }
          : text,
      );
      index = end;
    }
    // 起点の会話が1つに決まるときだけ結びつける: 別々の会話で頼まれた委譲を1つの会話へ結びつけると、知らせる先を取り違えるため（各件の本文が自分の起点を名乗る）
    const [onlyOrigin] = origins;
    const prompt = mixedSignalBatchPrompt(grouped);
    await this.#runInternal(prompt, 'normal', [], origins.size === 1 ? (onlyOrigin ?? null) : null);
  }

  // 2箇所の呼び出しを1本にまとめる: 別々に書くと、器の控えを外し忘れる・待っている相手を起こし忘れるといった漏れが片方にだけ起きるため
  // `defer` が真なら `#forget` を呼ばず器にも未読のまま残す: 枠は時間で解決する失敗で、消すと開いたときに合図が無く仕事が失われるため
  async #settleInboxEvent(event: InboxEvent, defer: boolean): Promise<void> {
    // 追記の控えはここで捨てる: `#handle` の中で消すと、例外で終わった経路のぶんが残り続けるため
    this.#delivery.deleteRecorded(event.id);

    if (defer && this.#foldsIntoHeldTick(event)) {
      // 中身を持たない合図で在庫を作らない: `post` は待ち行列しか見ず、枠で保持した分（`#deferred`）は見ないので、合図が溜まる枠が閉じている間だけ畳み込みの規則が効かなくなるため
      // `post` 側では畳まない: `post` で return すると受信箱へ何も積まれず `#pump` が印を見に来ないので、枠が開いたかを試す唯一の定期的な契機である tick の再試行が静かに止まるため
      // 畳むのはいま届いた新しい方だけ: 先に保持している同じ tick は動かさない
      await this.#noteFoldedTick(event);
      // 器の未読からも外す: 残すとこの1件だけが起動のたびに配り直されてクローンのターンを焼くため
      this.#heldForUsage.delete(event.id);
      await this.#forget(event);
    } else if (defer && this.#isSupersededTokenPoolNotice(event)) {
      // 代表でなくなった token-pool 通知は延期の列へ積まずに畳む: 積むと新旧2件が並び、解除で古い方が先に配られるため
      const current = this.#delivery.pendingTokenPoolNotice;
      if (current !== null) {
        const folded = current.folded + 1;
        this.#delivery.setPendingTokenPoolNotice({ ...current, folded });
        await this.#journalSupersededTokenPoolNotice(event, null, folded);
      }
      this.#heldForUsage.delete(event.id);
      await this.#forget(event);
    } else if (defer) {
      this.#delivery.pushDeferred(event);
      // 取り出し時に落とした畳み込みの索引を戻す: 保持した合図は読まれておらず未読のままなので、枠が閉じている間の同文の連投は従来どおり畳むため（既に新しい代表が居れば触らない）
      this.#restorePendingCollapse(event);
      // 保持したことを覚えておく: 保持している間に印を消すと、解除で戻ってきた合図が「初めて届いたもの」に見えてまとめ読みの対象へ戻るため
      this.#heldForUsage.add(event.id);
    } else {
      // 取り出した時点でなく終えた時点で消す: 取り出した時点だと、処理の途中でプロセスが死んだものが失われるため
      // 例外で終わったものも消す: 失敗は `#reportFailure` に記録済みで、残すと決定的に失敗する合図が起動のたびに配り直されてターンを1本ずつ焼くため（残るのはプロセスが死んだときと枠で保持したときだけ）
      this.#heldForUsage.delete(event.id);
      await this.#forget(event);
    }
    this.#delivery.takeCompletion(event.id)?.();
  }

  // 文言では判定しない: `isSameTick`（型と構造化フィールドだけ）に委ね、本文の一致は見ない
  #foldsIntoHeldTick(event: InboxEvent): boolean {
    return isTick(event) && this.#delivery.someDeferred((held) => isSameTick(held, event));
  }

  // 代表が `null` のときは偽: 比較する相手が居ないので延期の列へ積み、何も失わない側へ倒すため
  #isSupersededTokenPoolNotice(event: InboxEvent): boolean {
    if (event.type !== 'external' || event.source !== DAEMON_TOKEN_POOL_REOPENED_SOURCE) {
      return false;
    }
    const current = this.#delivery.pendingTokenPoolNotice;
    return current !== null && current.id !== event.id;
  }

  // 畳んだ跡を日誌に残す: 畳み込みは器にも待ち行列にも何も残さず、書かないと「静かに消えた」と区別が付かず、判定が間違っていても永久に見えないため
  async #noteFoldedTick(event: InboxEvent): Promise<void> {
    await this.#journalSelf(
      'outbound',
      `${EXCHANGE_KIND_THINNING_PREFIX}枠で保持している同じ合図（${event.type}）が既にあるので、新しく届いた分を畳んだ。` +
        `中身は処理の瞬間に組み立て直すので、読まれる前の重複には情報が無い（保持中の同種: ` +
        `${this.#delivery.matchingDeferredCount((held) => isSameTick(held, event))} 件）。`,
    );
  }

  // 消えてよいのはクローンを起こすことだけで、記録は消さない: 型ごとの本文追記と「畳んだ」の1行を書く（配り直した行と対で残り、「畳んだ」と「そもそも配られなかった」を区別できる）。断り書きは全文で写す: どこにも保存されず、写さないと畳んだ根拠が永久に取れないため
  // 本文は畳む前に日誌へ書く: 知らせとしての記録は残し、消すのはクローンのターンだけにするため
  // 枠以外の知らせ（`recovered`。#5048）も同じく、本文と根拠を日誌へ残して、消すのはクローンのターンだけにする。文言の違いは「枠の知らせ」か「知らせ」かだけ
  async #foldRecoveredNotice(
    event: InboxEvent,
    notice: string,
    kind: RecoveredFoldKind,
  ): Promise<void> {
    await this.#journalIncomingBody(event);
    await this.#journalSelf(
      'outbound',
      `${EXCHANGE_KIND_THINNING_PREFIX}名指す担当がもう戻っていた${kind === 'quota' ? '枠の' : ''}知らせなので、ターンを起こさずに畳んだ（モデルへは1文字も渡して` +
        `いない）: ${inboxEventShape(event)}\n\n${notice}`,
    );
  }

  async #noteRedeliveryPredicateHitB(managerId: string): Promise<void> {
    await this.#journalSelf(
      'outbound',
      `${EXCHANGE_KIND_GAUGE_PREFIX}${REDELIVERY_COUNT_PREFIX_B}名乗った前提が動いている報告のままターンを起こした` +
        `（managerId=${managerId}）。`,
    );
  }

  // 消し込みは呼び手が行い、ここは跡を書くだけにする: 跡が書けなかったときに消し込みまで道連れにしないため。型ごとの本文追記を飛ばさない: 消した合図の中身が日誌のどこにも残らなくなるため
  async #dropStaleRedelivery(
    record: PendingInboxEvent,
    context: { readonly alone: boolean; readonly completedRound?: boolean },
  ): Promise<void> {
    await this.#journalIncomingBody(record.event);
    await this.#journalSelf(
      'outbound',
      `${EXCHANGE_KIND_THINNING_PREFIX}${describeStaleRedeliveryDropped(record, context, this.#restoredCohort)}`,
    );
  }

  // `inbox.removeMany` を直に呼ばず `removeInboxEventsAndStopDelivery` を通す: 将来この経路の手前へ配達される変更が入っても、消した合図がメモリ側に残る穴が空かないようにするため
  // 失敗した塊は丸ごと次の起動へ回す: 「消えるより配り直す」を崩さないため
  // `#forget` の `await written` をここに置かない: この経路の record は `Promise.resolve()` を積んだものだけ（`this.#delivery.setUnread(record.event.id, Promise.resolve())`）で、待つべき書き込みが無いため。本物の Promise を積むよう変えるなら `await` が要る
  // メモリ上の後始末は1件ずつ行い、`settled` も1件ずつ数える: まとめるのはストアへの書き込みだけで、数える場所を増やさないため
  async #removeStaleRedeliveryChunk(chunk: readonly PendingInboxEvent[]): Promise<void> {
    if (chunk.length === 0) return;
    const ids = chunk.map((record) => record.event.id);

    let last: unknown;
    for (let attempt = 0; attempt < FORGET_RETRY_ATTEMPTS; attempt += 1) {
      if (attempt > 0) {
        await new Promise((resolve) => setTimeout(resolve, FORGET_RETRY_MS * attempt));
      }
      try {
        await removeInboxEventsAndStopDelivery(
          this.#stores.inbox,
          { dropQueuedInboxEvents: (removedIds) => this.dropQueuedInboxEvents(removedIds) },
          ids,
        );
        for (const record of chunk) {
          this.#delivery.deleteUnread(record.event.id);
          this.#delivery.redeliveryState.drop(record.event.id);
          this.#dropPendingCollapse(record.event);
          // token-pool の代表もここで落とす: この経路は `#forget` を通らず、落とし忘れると消えた stale な id を代表として指したまま残り、次の通知の合流判定が偽の前提で走るため
          this.#delivery.clearPendingTokenPoolNoticeIfMatches(record.event.id);
        }
        return;
      } catch (error) {
        last = error;
      }
    }
    // 印も残したまま跡だけ残して進む: 印を消すと「もう消せている」と嘘をつくことになるため
    noteDroppedRecord('未読の消し込み（一括）', `${chunk.length} 件: ${ids.join(', ')}`, last);
  }

  // 配達のたびに書く: 初めての配達でも配り直しの回でも同じものを書く。1本にまとめる: 別々に書くと、`retrievalHintFor` が案内する「処理されるたびに全文が日誌へ書かれる」約束がどれか1つの経路でだけ静かに破れ、気づく手掛かりが残らないため
  // 書くのは `manager_message` と `external` だけ: 人間の発言は `#record` が書き（両方で書くと二度載る）、`human_answer` の全文は承認待ちの器が持つため
  async #journalIncomingBody(event: InboxEvent): Promise<void> {
    if (event.type === 'manager_message') {
      await this.#journal({
        type: 'exchange',
        with: 'manager',
        role: 'inbound',
        managerId: event.managerId,
        text: `${EXCHANGE_KIND_REPLY_PREFIX}[${event.managerId}/${event.kind}] ${event.text}`,
        // 担い手が報告に添えたファイルは、控えだけを写す（中身は `stores.attachments`。日誌へは書かない）。
        ...(event.attachments === undefined || event.attachments.length === 0
          ? {}
          : { attachments: event.attachments.map((ref) => ({ ...ref })) }),
        ...(event.rejectedAttachments === undefined || event.rejectedAttachments.length === 0
          ? {}
          : { rejectedAttachments: event.rejectedAttachments.map((item) => ({ ...item })) }),
      });
      return;
    }
    if (event.type === 'external') {
      await this.#journal({
        type: 'external_event',
        source: event.source,
        summary: journalPayload(event.payload, event.attachments),
        ...(event.via === undefined ? {} : { via: event.via }),
        ...(event.attachments === undefined || event.attachments.length === 0
          ? {}
          : { attachments: event.attachments.map((ref) => ({ ...ref })) }),
      });
    }
  }

  // 束ねた合図すべての添付を集める: 添付の違う合図は通常は束ならないが、ここでも黙って落とさないため
  async #resolveExternalAttachments(
    events: readonly ExternalEvent[],
  ): Promise<{ images: AgentInputImage[]; noticeLines: string[] }> {
    const seen = new Set<string>();
    const groups: AttachmentRef[][] = [];
    for (const event of events) {
      const refs: AttachmentRef[] = [];
      for (const ref of event.attachments ?? []) {
        if (seen.has(ref.id)) continue;
        seen.add(ref.id);
        refs.push(ref);
      }
      if (refs.length > 0) groups.push(refs);
    }
    if (groups.length === 0) return { images: [], noticeLines: [] };
    const resolved = await resolveTurnAttachmentGroups(
      this.#stores,
      groups,
      this.#attachmentLimits,
      this.#layeredChildEnv(),
    );
    return {
      images: resolved.flatMap((group) => group.images),
      noticeLines: resolved.flatMap((group) => group.noticeLines),
    };
  }

  /**
   * マネージャーの報告に添えられたファイルを、ターンへ渡す形にする。**束ねた報告すべての添付を集める**。
   * 通知行は人間の添付と同じ（`resolveTurnAttachmentGroups`）で、画像はターンの画像の予算の範囲で画像としても渡る。
   * 受け取れなかったものは `[添付を受け取れなかった] name=… 理由=…` の行で出す。見つからない添付でもターンは続ける。
   * 返す行は報告（event.id）ごとで、本文の前に置く。
   */
  async #resolveManagerReportAttachments(
    events: readonly Extract<InboxEvent, { type: 'manager_message' }>[],
  ): Promise<{ images: AgentInputImage[]; linesOf: ReadonlyMap<string, string[]> }> {
    const linesOf = new Map<string, string[]>();
    const withRefs = events.filter((event) => (event.attachments?.length ?? 0) > 0);
    const resolved =
      withRefs.length === 0
        ? []
        : await resolveTurnAttachmentGroups(
            this.#stores,
            withRefs.map((event) => event.attachments ?? []),
            this.#attachmentLimits,
            // 人間の発言・external と同じく、SDK の子プロセスと同じ env で経路の上限を決める（#4709）: 素の `process.env` では、プロファイルや鍵のプールで置いた Bedrock / Vertex が見えないため
            this.#layeredChildEnv(),
          );
    const images: AgentInputImage[] = [];
    withRefs.forEach((event, index) => {
      const group = resolved[index];
      if (group === undefined) return;
      images.push(...group.images);
      linesOf.set(event.id, [...group.noticeLines]);
    });
    for (const event of events) {
      const rejected = (event.rejectedAttachments ?? []).map(
        (item) => `[添付を受け取れなかった] name=${item.name} 理由=${item.reason}`,
      );
      if (rejected.length > 0)
        linesOf.set(event.id, [...(linesOf.get(event.id) ?? []), ...rejected]);
    }
    return { images, linesOf };
  }

  #conversationOf(event: InboxEvent): string | null {
    if (event.type === 'human_message') return event.conversationId;
    if (event.type === 'human_answer') return event.conversationId ?? null;
    return null;
  }

  /**
   * マネージャーの確認（質問・許可確認）が、いま待たれているか。1件ずつのターンと混合の束で同じ判定を使う。
   * `report` と requestId の無い確認は判定の対象外で `'unknown'`: `managerPrompt` は報告ではこの値を読まない
   */
  async #confirmationLivenessOf(
    event: Extract<InboxEvent, { type: 'manager_message' }>,
  ): Promise<ConfirmationLiveness> {
    return (event.kind === 'question' || event.kind === 'permission') &&
      event.requestId !== undefined
      ? confirmationLiveness(this.#managers, event.managerId, event.requestId)
      : 'unknown';
  }

  /** マネージャーの委譲がどの会話で頼まれたか（台帳の `Job.conversationId`）。 */
  async #managerOrigin(managerId: string | undefined): Promise<ManagerOrigin> {
    if (managerId === undefined) return { kind: 'missing', conversationId: null };
    try {
      const job = (await this.#stores.jobs.listJobs()).find((entry) => entry.id === managerId);
      if (job === undefined) return { kind: 'missing', conversationId: null };
      return {
        kind: 'job',
        conversationId: job.conversationId ?? null,
        ...(job.taskId === undefined ? {} : { taskId: job.taskId }),
      };
    } catch (error) {
      return { kind: 'unreadable', conversationId: null, reason: reasonOf(error) };
    }
  }

  // -------------------------------------------------------------------------
  // 未読の永続化（プロセスが死んでも判断の材料を失わない）
  // -------------------------------------------------------------------------

  /**
   * `post()` が受理した合図を、`#pendingCollapse` に照らして畳んでよいか判定し、畳めたならその場で片付ける
   * （返り値は {@link PendingCollapseVerdict}）。`folded` ならこの関数が `#journalIncomingBody` と畳んだ旨の1行を日誌へ残すので、
   * 呼び出し側は `#remember` / `#record` / `#commit` / `#inbox.push` を呼ばない。
   *
   * - `external` は行だけ畳む（`row-folded`）: 待ち行列からも抜くと、同じ中身の `external` を1ターンへ束ねて
   *   件数と届いた時刻を載せる動き（`CloneBatchMerge.mergedExternalBatch`）が起きない。2つの機構は守る軸が違い、片方へ寄せるともう片方が黙って落ちる
   * - `#record` では日誌の代わりにならない: `human_message` にしか効かない。
   *   受信箱は「未了の仕事」、日誌は追記専用の「何が起きたか」で、畳んだ回の生の 429 文言も失わないよう分けてある
   * - 索引の照会と書き込みは `post()`（同期）の中で並ぶので、間に割り込まれない
   */
  #foldIntoPendingCollapse(
    event: InboxEvent,
    options: { readonly canQueue: boolean },
  ): PendingCollapseVerdict {
    const key = inboxCollapseKey(event);
    if (key === undefined) return 'pass';

    const existing = this.#delivery.getCollapseEntry(key);
    if (existing === undefined) {
      this.#delivery.registerCollapseRepresentative(key, event.id, event.at);
      return 'pass';
    }

    existing.collapsed += 1;

    // 待ち行列へ入れる `external` では `#journalIncomingBody` を呼ばない: 束ね読みが本文を書くので、呼ぶと同じ本文が日誌に二重に載るため（跡は「行を畳んだ」の1行だけ）
    if (options.canQueue && event.type === 'external') {
      void this.#journalSelf(
        'outbound',
        `${EXCHANGE_KIND_THINNING_PREFIX}alteroid 自身が合成した同一本文の未読が既に受信箱にあるので、受信箱の行は増やさずに` +
          `畳んだ（本文と届いた時刻はこのあと束ね読み（#841）が1ターンの中で渡す）: ` +
          `${inboxEventShape(event)}`,
      );
      return 'row-folded';
    }

    // 待たない: `post` を待たせないため
    void this.#journalIncomingBody(event);
    void this.#journalSelf(
      'outbound',
      `${EXCHANGE_KIND_THINNING_PREFIX}alteroid 自身が合成した同一本文の未読が既に受信箱にあるので、受信箱にも待ち行列にも` +
        `積まずに畳んだ（モデルへは1文字も渡していない。本文は直前の行に残してある）: ` +
        `${inboxEventShape(event)}`,
    );
    return 'folded';
  }

  #restorePendingCollapse(event: InboxEvent): void {
    const key = inboxCollapseKey(event);
    if (key === undefined || this.#delivery.getCollapseEntry(key) !== undefined) return;
    this.#delivery.registerCollapseRepresentative(key, event.id, event.at);
  }

  // 鍵を落とすのは、代表がターンへ取り出された時点（`#pump`）か、片付いて `#stores.inbox.remove` が確定したとき（`#forget`）。まだ受信箱にある代表の鍵は落とさない: 早く落とすと次の同文が新しい代表として積まれて畳み込みが二重になり、遅いと片付いた合図の影が残って次の同じ内容の合図が二度と積まれなくなるため
  // `existing.id === event.id` で確かめる: 他の代表の索引を誤って落とさないための防御
  // 要約は件数だけを1行書く: 生の本文は畳んだ回ごとに `#foldIntoPendingCollapse` が残しているため
  #dropPendingCollapse(event: InboxEvent): void {
    const key = inboxCollapseKey(event);
    if (key === undefined) return;

    const existing = this.#delivery.dropCollapseEntryIfMatches(key, event.id);
    if (existing === undefined) return;

    if (existing.collapsed > 0) {
      void this.#journalSelf(
        'outbound',
        `${EXCHANGE_KIND_THINNING_PREFIX}alteroid 自身が合成した同一本文の未読を ${existing.collapsed} 件、受信箱にも待ち行列にも` +
          `積まずに畳んだ（本文はそれぞれ畳んだ時点で直前の行に残してある。この合図が` +
          `片付いたので数え終える）: ${inboxEventShape(event)}`,
      );
    }
  }

  // 中身の同一判定は `externalMergeKey` を再利用して独自の比較を書かない: 同じ判定を2箇所に書かないため
  // 鍵が作れない event は合流の対象外にして素通しする: `event.id` を鍵の代わりにすると、鍵が作れない event が届くたびに既存の代表を巻き添えで外して畳んでしまうため
  #foldPendingTokenPoolNotice(event: InboxEvent): void {
    const key = externalMergeKey(event);
    if (key === null) return;

    const current = this.#delivery.pendingTokenPoolNotice;

    if (current === null) {
      this.#delivery.setPendingTokenPoolNotice({ id: event.id, at: event.at, key, folded: 0 });
      return;
    }

    if (current.key === key) {
      return;
    }

    const evicted = this.#evictPendingTokenPoolRepresentative(current.id);
    const folded = current.folded + (evicted !== null ? 1 : 0);
    if (evicted !== null) {
      void this.#journalSupersededTokenPoolNotice(evicted, event, folded);
    }
    // 見つからなかった場合も代表はこの event へ差し替える: 既に処理中か片付いたかで、この event が自分自身の新しい代表として振る舞うため
    this.#delivery.setPendingTokenPoolNotice({ id: event.id, at: event.at, key, folded });
  }

  // 新しい消し方を作らず `#forget` に委ねる: 器の未読・`#pendingCollapse` を正しく後始末するので、二重に書かないため（`#heldForUsage` だけは `#deferred` 側固有なのでここで落とす）。待たない: `post()` は同期のため
  #evictPendingTokenPoolRepresentative(id: string): InboxEvent | null {
    const fromQueue = this.#delivery.inbox.removeWhere((queued) => queued.id === id);
    const victim = fromQueue[0];
    if (victim !== undefined) {
      void this.#forget(victim);
      return victim;
    }

    const held = this.#delivery.removeDeferredById(id);
    if (held === undefined) return null;
    this.#heldForUsage.delete(id);
    void this.#forget(held);
    return held;
  }

  // 本文は先に書く: `#forget` が消すのは器の未読だけで、本文はどこにも保存されておらず、書かないと「何が畳まれたか」が永久に読めなくなるため
  async #journalSupersededTokenPoolNotice(
    old: InboxEvent,
    next: InboxEvent | null,
    folded: number,
  ): Promise<void> {
    await this.#journalIncomingBody(old);
    await this.#journalSelf(
      'outbound',
      (next === null
        ? `${EXCHANGE_KIND_THINNING_PREFIX}token-pool の「戻った」通知（本文は直前の行）は、処理中に内容の違う同種の通知が届いて` +
          `代表が差し替わった後に枠で失敗して戻ってきたので、延期の列へは積まずに畳んだ（モデルへ渡るのは新しい代表だけ。`
        : `${EXCHANGE_KIND_THINNING_PREFIX}token-pool の「戻った」通知（本文は直前の行）がまだ未処理のまま残っていたところへ、` +
          `内容の違う同種の通知が届いたので、古い方は配らずに畳み、新しい方（` +
          `${inboxEventShape(next)}）を代表にした（モデルへ渡るのは新しい方だけ。`) +
        `合流はここまでで累計 ${folded} 件——時間の窓ではなく「未処理のまま残っているか」だけで判定している）。`,
    );
  }

  // 失敗しても post を落とさない: 未読を書けないことでその合図の処理まで止めると、直そうとしているものより広い穴になるため
  // 跡に本文を出さない: 合図には人間の発言・webhook の本文が入り、テスト出力に `GH_TOKEN` が全文で出た前例があるため
  #remember(event: InboxEvent, options: { readonly canQueue: boolean }): void {
    this.#delivery.setUnread(event.id, this.#persistUnread(event, options));
  }

  // 尽きても reject しない。`#forget` が `await written` で待つので、reject すると書けなかった合図の消し込みまで例外で止まるため
  async #persistUnread(event: InboxEvent, options: { readonly canQueue: boolean }): Promise<void> {
    const failure = await this.#tryPersistUnread(event);
    if (failure === null) return;
    if (options.canQueue) {
      noteInboxEventKeptInMemoryOnly(inboxEventShape(event), failure.error);
    } else {
      noteInboxEventLost(inboxEventShape(event), failure.error);
    }
  }

  async #tryPersistUnread(event: InboxEvent): Promise<{ readonly error: unknown } | null> {
    let last: unknown;
    for (let attempt = 0; attempt < REMEMBER_RETRY_ATTEMPTS; attempt += 1) {
      if (attempt > 0) {
        await new Promise((resolve) => setTimeout(resolve, REMEMBER_RETRY_MS * attempt));
      }
      try {
        await this.#stores.inbox.put(event, event.at);
        return null;
      } catch (error) {
        last = error;
      }
    }
    return { error: last };
  }

  // 記録をターンの直列の後ろに置かない: 先客が走っているあいだ日誌にその発言が存在せず、`GET /conversations` にも出ないので、器を替えた人からは発言そのものが消えて見えるため
  // 記録が先、通知は後: 日誌へ載れば `GET /journal/stream` にもそのまま流れ、この1か所で送った本人以外の観測者が同時に埋まるため。人間の発言だけを見る: 他の6種は起点ごとに違う型で「何をしたか」を残しており、寄せると意味の違う2つを1つの型に潰すため
  #record(event: InboxEvent): void {
    if (event.type !== 'human_message') return;

    // `supersedes` はそのまま日誌へ通すだけにする: 畳み込みの解釈は `computeSupersededIds` の射影が持ち、記録の時点で何かを取り消さないため
    // 同じ会話のターンが走っていたら、ここまでに流れた返答を先に書く:返答はターンの終わりに書かれるので、ターン中に届いた発言のほうが日誌で先になり、会話で返答より上に出るため。
    // 鎖を待たずに書き始める: `#journalReply` は最初の await までに本文を切り取って追記を始めるので、切り取りが下の `queued` と同じ同期区間に入り（Web はその `queued` で返信の行を分ける）、
    // 鎖が詰まっているあいだにターンが終わっても残りの本文がこの割り目より先に載らない
    const turn = this.#sdkSession.turn;
    const shownReplyWritten =
      turn !== null && turn.conversationId === event.conversationId
        ? this.#journalReply(turn, false)
        : undefined;

    // 列は失敗で切らない: 1本書けなかったことで以後の発言の記録まで止めないため
    this.#delivery.chainRecord(event.id, async () => {
      // 割らない回は待たない: 1拍でも遅らせると、発言の追記が `#commit` の記録などに追い越される
      if (shownReplyWritten !== undefined) await shownReplyWritten;
      await this.#journal({
        type: 'exchange',
        with: 'human',
        role: 'inbound',
        text: event.text,
        conversationId: event.conversationId,
        ...(event.supersedes === undefined ? {} : { supersedes: event.supersedes }),
        ...(event.clientMessageId === undefined ? {} : { clientMessageId: event.clientMessageId }),
        ...(event.attachments === undefined || event.attachments.length === 0
          ? {}
          : {
              attachments: event.attachments.map((ref) => ({
                id: ref.id,
                name: stripNul(ref.name),
                mediaType: ref.mediaType,
                size: ref.size,
                sha256: ref.sha256,
              })),
            }),
      });
    });

    this.#emit(event.conversationId, { type: 'queued' });
  }

  // 人間の発言だけ、合図の id と同じ id の Task を開く（#5469 P5・#5923）
  // 回答（human_answer）・マネージャーの報告・外部の出来事・timer・self_initiative は、受信箱と日誌には届くが何も開かない
  // 開く側の失敗は post を落とさない。日誌へは「開いた」行を書かない（`CloneTaskIntake.openHumanTask`）
  #commit(event: InboxEvent): void {
    if (opensHumanTask(event)) this.#tasks.openHumanTask(event);
  }

  // 1本のメソッドにする: 式 `this.#delivery.inbox.size + this.#delivery.deferredCount` を毎ターンの状況の節と `manager_list` の2箇所に書き写すと、どちらかだけ直して2つの数字が食い違いうるため
  #queuedInMemoryCount(): number {
    return this.#delivery.inbox.size + this.#delivery.deferredCount;
  }

  // 系統3のスイッチが無効なら報告の本文を切らない（#5466 の前の形）
  #reportBodyLimit(): number {
    return this.#tokenSavingExcerpt ? MANAGER_REPORT_BODY_LIMIT : Number.POSITIVE_INFINITY;
  }

  // 書き込みの完了を待ってから消す: 待たないと短いターンでは消し込みが書き込みを追い越し、消したはずの合図が後から書かれて起動のたびに永久に配り直されるため
  // `inbox.remove` が確定するまでメモリ上の印は消さない: 先に消すと「ストアにはまだ残っているのに `#unread` には無い」矛盾を自分で作るため
  // 受信箱の消し込みを task の状態変更と1本の DB トランザクションで束ねない: ターンの残りのあいだトランザクションを開いたままにし、長時間ロック・接続の占有を作るため
  async #forget(event: InboxEvent): Promise<void> {
    const written = this.#delivery.getUnread(event.id);
    if (written === undefined) return;

    await written;

    let last: unknown;
    for (let attempt = 0; attempt < FORGET_RETRY_ATTEMPTS; attempt += 1) {
      if (attempt > 0) {
        await new Promise((resolve) => setTimeout(resolve, FORGET_RETRY_MS * attempt));
      }
      try {
        await this.#stores.inbox.remove(event.id);
        this.#delivery.deleteUnread(event.id);
        this.#delivery.redeliveryState.drop(event.id);
        // 畳み込みの索引は `remove` が確定した後でしか落とさない: 消せずに抜ける回は次の起動で配り直される側なので、索引に残す方が正しいため
        this.#dropPendingCollapse(event);
        // token-pool の代表も同じ理由で確定後に落とし、id が一致するときだけ落とす: 合流で差し替えられた後に古い event が来ても代表を巻き添えで消さないため
        this.#delivery.clearPendingTokenPoolNoticeIfMatches(event.id);
        return;
      } catch (error) {
        last = error;
      }
    }
    // 印も残したまま跡だけ残して進む: 消せなかったものは次の起動で配り直される（消えるより配り直す）側で、印を消すと「もう消せている」と嘘をつくため
    noteDroppedRecord('未読の消し込み', inboxEventShape(event), last);
  }

  async #restoreUnread(): Promise<void> {
    // 本体を別の関数へ分けたまま畳まない: 本体は途中の `return` で何箇所からも抜けるので、`return` の手前で印を降ろす形だと1箇所足し忘れた回だけ印が立ったまま残り、その後の消し込みが永久に墓標へ溜まる（赤くならない）ため
    this.#restoringUnread = true;
    try {
      // `#restoreUnreadPass()` の前に `await` を足さない: `claimPending()` が動く時機が遅れると、`post()` の永続化との競合で、たった今 `post()` された合図を「前の器の未読」として拾い、同じ合図を2回配達へ乗せるため
      const claimedIds = await this.#restoreUnreadPass();

      // 回答済みで未配達の承認の拾い直しはその後に置く: `claimedIds` で、既に拾われたものとまだ受信箱に乗っていないものを区別するため。失敗しても投げない: 通常の配り直しは完走済みで、次の起動でまた拾い直せるため
      try {
        await this.#approvals.reconcileUndelivered(claimedIds);
      } catch (error) {
        noteDroppedRecord('回答済み未配達の承認の拾い直し（全体）', '', error);
      }
    } finally {
      this.#restoringUnread = false;
      this.#droppedWhileRestoring.clear();
      this.#restorePassFinished = true;
      this.#postedBeforeRestored.clear();
    }
  }

  /**
   * 1ターンを回した後の、外れた合図の要旨の出し入れ（#4633 の案C。クローン teto の判断、2026-10-14）。
   * - 枠以外の理由で失敗したら、渡した合図（回答と蒸留を除く）の要旨を覚え、日誌にも1行残す
   * - 失敗せずに終わったら、そのターンの入力に添えた要旨を消す
   * - 枠で保持した回（`defer`）は何もしない: 合図は消えておらず、解除後に配り直されるため
   */
  async #noteDroppedSignals(
    batch: readonly InboxEvent[],
    outcome: { failedOutsideUsage: boolean; defer: boolean },
  ): Promise<void> {
    if (outcome.defer) return;
    if (!outcome.failedOutsideUsage) {
      const shown = this.#droppedSignalsShown;
      if (shown.size === 0) return;
      this.#droppedSignals = this.#droppedSignals.filter((digest) => !shown.has(digest.id));
      if (this.#droppedSignals.length === 0) this.#droppedSignalsOverflowed = 0;
      // 届け終えた印を日誌へ（再起動後に同じ要旨をもう一度届けないため）。成功の後に書く: 書く前に落ちたときだけ1回余計に届く（消えるより二度届く）
      await this.#journal({
        type: 'exchange',
        with: 'self',
        role: 'outbound',
        text: `${EXCHANGE_KIND_DECISION_PREFIX}${describeSettledDroppedSignalsForJournal([...shown])}`,
        droppedSignalsSettled: [...shown],
      });
      return;
    }
    const digests = batch.flatMap((event) => {
      const digest = digestOfDroppedSignal(event);
      return digest === null ? [] : [digest];
    });
    if (digests.length === 0) return;
    this.#droppedSignals.push(...digests);
    const over = this.#droppedSignals.length - DROPPED_SIGNAL_NOTICE_MAX;
    if (over > 0) {
      this.#droppedSignals.splice(0, over);
      this.#droppedSignalsOverflowed += over;
    }
    await this.#journal({
      type: 'exchange',
      with: 'self',
      role: 'outbound',
      text: `${EXCHANGE_KIND_DECISION_PREFIX}${describeDroppedSignalsForJournal(digests, this.#pumpTurnFailureReason)}`,
      droppedSignals: digests,
    });
  }

  /**
   * 起動時に、日誌の「外れた」行から「届け終えた」行を引いて、前の器で外れたままの要旨を `#droppedSignals` へ組み直す。
   * 投げない: 読めなければ記録して空で進む（組み直しが無かった頃と同じ挙動）。
   */
  async #restoreDroppedSignals(): Promise<void> {
    try {
      const restored = await readDroppedSignalsFromJournal(this.#stores.journal, Date.now());
      // この器が先に外した分（蒸留のターンの失敗）と重なる id は1件に畳む。組み直した分を前に置く（古い側）
      const merged = mergeDroppedSignals(restored, this.#droppedSignals);
      this.#droppedSignals = merged.digests;
      this.#droppedSignalsOverflowed += merged.overflowed;
    } catch (error) {
      noteUnreadableRecord('外れた合図の要旨（日誌）', '', error);
    }
  }

  // 蒸留のターンには載せない: 内部のターンで、拾い直すかを判断する場ではないため
  #droppedSignalsNotice(kind: 'normal' | 'distill'): string {
    if (kind === 'distill') return '';
    this.#droppedSignalsShown = new Set(this.#droppedSignals.map((digest) => digest.id));
    return describeDroppedSignals(this.#droppedSignals, this.#droppedSignalsOverflowed);
  }

  // 読めなければ空を返す: 判定できないなら畳まず配る（「消えるより配り直す」）ため
  async #lastScheduledRunAtByKind(
    pending: readonly PendingInboxEvent[],
  ): Promise<Map<string, string>> {
    const byKind = new Map<string, string>();
    if (!pending.some((record) => record.event.type === 'timer')) return byKind;
    try {
      const list = await this.#stores.schedules.list();
      for (const plan of list.entries) {
        if (plan.lastScheduledRunAt !== undefined) byKind.set(plan.kind, plan.lastScheduledRunAt);
      }
    } catch (error) {
      noteDroppedRecord('定期の依頼の完了済みの回の確認', '', error);
    }
    return byKind;
  }

  // 拾えるまでやり直す: 起動の直後は DB の繋ぎ直しと重なりやすく、1回の失敗で諦めると、前の器の未読は DB に残ったまま次の再起動まで配られないため
  // `#restoreUnread()` の印（`#restoringUnread` / `#postedBeforeRestored`）を立てたまま待つ: 待っている間に `post()` された合図を「前の器の未読」として二度配らないため（#1984）
  // 止めたら `undefined`: 片付け中に拾うと、配れない合図の配達回数だけが進むため
  async #claimPendingUntilStopped(): Promise<PendingInboxEvent[] | undefined> {
    return this.#untilStopped('未読の読み直し', () => this.#stores.inbox.claimPending());
  }

  // 起動時の読み直しを、読めるか止められるまでやり直す。止めたら `undefined`
  async #untilStopped<T>(label: string, read: () => Promise<T>): Promise<T | undefined> {
    const delays = this.#restoreUnreadRetryDelays;
    for (let attempt = 0; ; attempt += 1) {
      if (this.#sdkSession.stopped || this.#delivery.inbox.closed) return undefined;
      try {
        return await read();
      } catch (error) {
        noteDroppedRecord(label, `attempt=${String(attempt + 1)}`, error);
      }
      const delayMs = delays[Math.min(attempt, delays.length - 1)] ?? 0;
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
  }

  async #restoreUnreadPass(): Promise<ReadonlySet<string>> {
    const pending = await this.#claimPendingUntilStopped();
    if (pending === undefined) return new Set();

    const claimedIds: ReadonlySet<string> = new Set(pending.map((record) => record.event.id));

    // 一緒に拾い直した件数はここで数える: `#redelivered` は1件ずつ積まれるので、後から見ても「同時だったか」が分からないため
    this.#restoredCohort = pending.length;

    // どんな早期 return を通っても、終わりには必ず対の1行（`#journalRestoreUnreadPassEnd`）を書く: 始まりと終わりの対応を崩さないため
    await this.#journalRestoreUnreadPassStart(pending.length);

    this.#registerRestoredRepresentatives(pending);

    // 日誌の側も同じ材料で名乗り分ける: モデルへ渡す側だけ直すと、渡す側で塞いだ嘘が `journal_read` で読み返す側から入ってくるため。`#restoredCohort` は以降動かないのでループの外で1度だけ判定する
    const alone = this.#restoredCohort <= 1;

    // live/stale の判定はループの外で全件ぶん先に済ませ、ループの中で呼び直さない（`decided` から読むだけ）: 二重に呼ぶ理由が無いことをコードの形でも示すため
    // 完了済みの回の timer 行も畳む: 完了まで済んだのに消し込みだけ失敗した行を配ると、完了済みの回が二度走るため
    const completedRounds = await this.#lastScheduledRunAtByKind(pending);
    const completedRoundIds = new Set<string>();
    const decided = pending.map((record) => {
      const base = restoredInboxEventVerdict(record.event);
      if (base === 'stale' || record.event.type !== 'timer') return { record, verdict: base };
      const completed =
        completedTimerRoundVerdict(record.event, completedRounds.get(record.event.kind)) ===
        'stale';
      if (completed) completedRoundIds.add(record.event.id);
      return { record, verdict: completed ? ('stale' as const) : base };
    });

    await this.#journalRedeliveredLive(decided, alone);

    // 溜めるのはストアへの書き込みだけ: journal・`#record` / `#commit`・メモリ上の索引は record ごとに即座に済ませる
    // `#stopped` / `#inbox.closed` による早期 return の手前では必ず先に空にする（`flushStaleRemovalBuffer`）: 「消した」と日誌へ書いた record が器から消えないまま抜け、日誌の言明とストアの実体が食い違う窓を作らないため
    const staleBuffer: PendingInboxEvent[] = [];

    const flushStaleRemovalBuffer = async (): Promise<void> => {
      if (staleBuffer.length === 0) return;
      const batch = staleBuffer.splice(0, staleBuffer.length);
      // `RESTORE_STALE_REMOVE_CHUNK_MAX_IDS` を超えないよう件数で塊に割る: 1本の `removeMany` へ全件を渡すと `storage-pg` の `IN (...)` がバインドパラメータ上限で壊れるため
      for (let i = 0; i < batch.length; i += RESTORE_STALE_REMOVE_CHUNK_MAX_IDS) {
        await this.#removeStaleRedeliveryChunk(
          batch.slice(i, i + RESTORE_STALE_REMOVE_CHUNK_MAX_IDS),
        );
      }
    };

    for (const [restoreUnreadPassIndex, { record, verdict }] of decided.entries()) {
      if (this.#sdkSession.stopped || this.#delivery.inbox.closed) {
        await flushStaleRemovalBuffer();
        await this.#journalRestoreUnreadPassEnd(decided, restoreUnreadPassIndex, {
          interrupted: true,
        });
        return claimedIds;
      }

      // この起動で既に生で投函した合図は配り直さず、未読の控えにも触らない: `post` の書き込みの後に `claimPending()` が返ると同じ合図が乗るが、前の器の未読ではなく生の配達の側が持っているため
      if (this.#postedBeforeRestored.has(record.event.id)) continue;

      if (verdict === 'stale') {
        // 跡は残す: 落ちた分が読めないと、「無い」の種類（届かなかった／畳まれた／そもそも起きなかった）が区別できなくなるため
        await this.#dropStaleRedelivery(record, {
          alone,
          completedRound: completedRoundIds.has(record.event.id),
        });
        // `staleBuffer` へ積むのは journal 書き込みの直後・他のどんな早期 return よりも前: 後ろに置くと、「消した」と書いた直後に `#stopped` が立った回だけ record が積まれないまま return し、日誌とバッファが食い違うため
        staleBuffer.push(record);
      }

      // 積む直前にもう一度見る: 日誌を書いているあいだに片付けが始まっていることがあり、`Inbox#push` は閉じた後だと投げるため
      if (this.#sdkSession.stopped || this.#delivery.inbox.closed) {
        await flushStaleRemovalBuffer();
        // stale の record は直上の `flushStaleRemovalBuffer` でストアから消えているので「処理した」に入れ、live の record はまだストアに残るので入れない
        await this.#journalRestoreUnreadPassEnd(
          decided,
          restoreUnreadPassIndex + (verdict === 'stale' ? 1 : 0),
          { interrupted: true },
        );
        return claimedIds;
      }

      this.#delivery.redeliveryState.markRedelivered(record.event.id, record);
      // 既に器に在るので書き直さないが、消し込みの対象には入れる: 入れ忘れると、拾い直したものが処理後も残って毎回配られるため
      this.#delivery.setUnread(record.event.id, Promise.resolve());
      // 本文は配達のたびに書く: 受理の瞬間の追記は器へ届く前に落ちたかがここから分からず、書かないと、その窓に落ちた発言が日誌にも `GET /conversations` にも永久に無くなるため（「消えるより配り直す」の向きを記録でも揃える）
      this.#record(record.event);
      // Task の起票もやり直す: `add` は冪等（同じ id は `existed`）で、やり直さないと `post` の受理後に起票が届く前に落ちた合図が未読として残るのに待ち行列から永久に漏れるため
      this.#commit(record.event);

      // 配るかどうかは合図の性質だけで決める（`restoredInboxEventVerdict` は `usageBlocked` を受け取らない）: 消し込みを揺れる値に預けないため。`usageBlocked` で行を残して見送る門は置かない
      if (verdict === 'stale') {
        continue;
      }

      // `post` を通さない: tick の畳み込みで落ちた行が器に残り続けるため。ただし人間優先（`insertAfterLast`）まで落とさない: 避けたいのは畳み込みだけで、割り込みの規則ではないため
      // 拾い直しているあいだに消された合図は積まない: `dropQueuedInboxEvents` は「その瞬間に待ち行列に居るもの」しか外せず、このループは日誌・Task の `await` を挟みながらこれから積むので、消された後に積む順序が起きるため
      // `#forget` は呼ばない: 器の行は消し込んだ側が既に消しており、空振りの `remove` で `settled` を二重に数えるため
      if (this.#droppedWhileRestoring.has(record.event.id)) {
        this.#delivery.deleteUnread(record.event.id);
        this.#delivery.redeliveryState.drop(record.event.id);
        this.#dropPendingCollapse(record.event);
        await this.#journalSelf(
          'outbound',
          `${EXCHANGE_KIND_THINNING_PREFIX}拾い直している最中に器から消された合図なので、配らずに畳んだ` +
            `（配り直しの対象だったが、消し込みが先に届いた）: ${inboxEventShape(record.event)}`,
        );
        continue;
      }

      this.#delivery.inbox.push(
        record.event,
        this.#humanPriority && isHumanOriginated(record.event) ? isHumanOriginated : undefined,
      );
    }

    await flushStaleRemovalBuffer();
    await this.#journalRestoreUnreadPassEnd(decided, decided.length, { interrupted: false });
    return claimedIds;
  }

  /** `#restoreUnreadPass` の、拾い直した未読から畳み込みの代表を作り直す段（`#restoreUnreadPass` から出した）。 */
  #registerRestoredRepresentatives(pending: readonly PendingInboxEvent[]): void {
    // 索引を拾い直した未読から作り直す: `#pendingCollapse` はメモリ上にしか無く、再起動を跨ぐと空になり、これから届く同文がまた新しい代表として積まれるため
    // 先に見つかった行を代表にし、既存のバックログは遡って畳まない: `#forget` を伴う別の後始末になり、下の1件ごとの配るか消すかの判定を横取りするため
    for (const record of pending) {
      const key = inboxCollapseKey(record.event);
      if (key === undefined) continue;
      if (this.#delivery.hasCollapseKey(key)) continue;
      this.#delivery.registerCollapseRepresentative(key, record.event.id, record.event.at);
    }

    // token-pool の代表は最後に見つかったものにする: 複数残っていた場合、いちばん後ろに並んでいたものを「いま分かっている中でいちばん新しい」とみなす近似（ここでも遡って畳まない）
    for (const record of pending) {
      if (record.event.type !== 'external') continue;
      if (record.event.source !== DAEMON_TOKEN_POOL_REOPENED_SOURCE) continue;
      // 鍵が作れない record は代表にしない: `event.id` を鍵の代わりにすると、次に鍵の作れる通知が届いたとき「中身が違う」と誤判定して代表を無条件で外しに行くため
      const key = externalMergeKey(record.event);
      if (key === null) continue;
      this.#delivery.setPendingTokenPoolNotice({
        id: record.event.id,
        at: record.event.at,
        key,
        folded: 0,
      });
    }
  }

  /** `#restoreUnreadPass` の、live と判定した合図の見出しを1行だけ書く段（`#restoreUnreadPass` から出した）。 */
  async #journalRedeliveredLive(
    decided: ReadonlyArray<{
      readonly record: PendingInboxEvent;
      readonly verdict: RestoredInboxEventVerdict;
    }>,
    alone: boolean,
  ): Promise<void> {
    // live と判定した record は先にまとめて1回だけ「配り直した」を書く: 1件ずつだと N 件の未読を拾い直した起動でこの見出しだけで N 行が1秒未満に並ぶため
    const liveRecordsThisPass = decided
      .filter((entry) => entry.verdict !== 'stale')
      .map((entry) => entry.record);
    if (liveRecordsThisPass.length > 0) {
      // この行に本文は載せない: 載せると、本文を持つ側（`#record` / `#handle`）と二重になるため。本文より必ず前に書く
      // record の本文より前に、ループの外で書き切る: N 件を1本へまとめるには先に N 件ぶんの中身を知る必要があり、`deliveries` は `claimPending()` がループより前に確定させた値で、ループが途中で打ち切られても「配り直された」事実は真のため（「二度届く（雑音）より消える（判断材料の喪失）方が高い」）
      await this.#journalSelf(
        'outbound',
        `${EXCHANGE_KIND_RECOVERY_PREFIX}${redeliveredLiveHeadline(liveRecordsThisPass, alone, this.#restoredCohort)}`,
      );
    }
  }

  // 件数が0のときは書かない: 未読が0件の起動が大半で、0件のたびに書くと、起動回数ぶん積み重なる中身の無い雑音になるため
  async #journalRestoreUnreadPassStart(total: number): Promise<void> {
    if (total <= 0) return;
    await this.#journalSelf(
      'outbound',
      `${EXCHANGE_KIND_GAUGE_PREFIX}${describeRestoreUnreadPassStart(total)}`,
    );
  }

  // `processed` は「ストアから消えた件数」で統一する: 行が「残り N 件は次の起動で拾い直す」と名乗る以上、N はストアの実際の残りと一致させるため（stale は含め、live は含めない）
  // 内訳は専用のカウンタを持たず都度数え直す: 中断のタイミングと更新の順序が噛み合わず2本のカウンタが食い違うバグを作る余地を避けるため
  async #journalRestoreUnreadPassEnd(
    decided: ReadonlyArray<{ readonly verdict: RestoredInboxEventVerdict }>,
    processed: number,
    context: { readonly interrupted: boolean },
  ): Promise<void> {
    const total = decided.length;
    if (total <= 0) return;
    // 接頭辞の参照は `#journal` 呼び出しの `text:` に直接書く: `exchange-kind-coverage.test.ts` がソースを走査して `EXCHANGE_KIND_*_PREFIX` の定数名を文字として探すため、変数経由だとこの歯を素通りする
    await this.#journalSelf(
      'outbound',
      `${EXCHANGE_KIND_GAUGE_PREFIX}${describeRestoreUnreadPassEnd(decided, processed, context)}`,
    );
  }

  // 流せたことを記録の代わりにしない: `#emit` は購読者が居なければ何もせず、内部ターンには聞き手が居ないので、握り潰すと「クローンが黙り、マネージャーが永久に返事を待つ」が無記録で起きるため。どちらも日誌で受ける（`#forget` が例外で終わった合図も消す根拠は「失敗が記録されている」こと）
  // 日誌へ書く（`Clone#post` のように stderr にしない）: ここは `async` で呼び出し側が全経路で `await` しており、`#forget` はその後に走るので、跡を残す窓と競合しないため
  // 本文（`message`）を stderr へ出さない・素の `String(error)` を足さない: `message` は SDK・API・ストアのドライバが決める文字列で、stderr は器の外へ出ていくため
  // 失敗の記録は `with: 'self'` へ置く: `with: 'human'` / `role: 'outbound'` だと、`GET /conversations/:id` で失敗の記録が「クローンの返信」として会話に並ぶため（`conversationId` は落とさず、テキストの前置きも変えない）
  // 人間には生の文言を含まない1行を `with: 'human'` で返す: `self` へ移しただけだと、後から開いた人間には自分の発言だけがあって返信が無く、「まだ考えている」と見分けられないため
  // 同じ1行を二度書かない: 枠が閉じている間は毎回同じ理由で落ちて会話がこの1行で埋まり、人間が何もしていないのに増え続けるため（会話ごとに最後の1行を覚えて畳む。新しい発言が来れば `post()` が記憶を落とす）
  async #reportFailure(
    conversationId: string | null,
    cause: string | { readonly error: unknown },
    sdkFailure?: SdkFailure,
  ): Promise<void> {
    // 例外で来た失敗の枠判定はここ1か所に置く: 呼び出し側（`#pump`・`#runTurn`・`#read`）ごとに書くと、経路が増えたとき例外だけの 429 が枠にならず合図を食う形が戻るため（#4879）。`usage_limited` は終端の `error` より先に届く必要があるので、下の emit より前に済ませる
    if (typeof cause !== 'string') await this.#noteThrownUsageFailure(cause.error, conversationId);
    // 分類は生の文字列で先に行い、外へ出す文だけを `reasonOf` にする: `prompt is too long` 等が2行目以降に在る形もあり入口で1行目へ畳むと判定が壊れる一方、`emit`・日誌・`failure` に載る文は drizzle の `params:` のように値を運びうるため
    const rawMessage = typeof cause === 'string' ? cause : String(cause.error);
    const message = typeof cause === 'string' ? cause : reasonOf(cause.error);
    // `#pump` が1ターンの後に読む: ターンの印（`running.failure`）は `#finishTurn()` で消え、`#pump` の `finally` からは見えないため（#4633）
    this.#pumpTurnFailed = true;
    this.#pumpTurnFailureReason = message;
    // 失敗の印はここで立てる: 呼び出し側ごとに立てると、経路が増えたとき印の無い失敗が混ざり「成功して空文字を返した」と区別できないため。`#finishTurn()` より必ず先に呼ぶ: 逆だと `this.#turn` が既に `null` で印が残らないため
    const running = this.#sdkSession.turn;
    if (running !== null) running.failure = message;

    // 繋がっている人間には即座に見せる。日誌より先なのは、書き込みを待たせて
    // 「反応が無い」時間を伸ばさないため。届かなくても下の記録が残る。
    // 種別は構造から決める（`turnFailureKindOf`。本文は見ない）。枠で保持している間は、保持という
    // 既存の構造（`#usageBlocked`）が「利用上限」を言っているので `quota` にそろえる（`turnFailure: 'held'` と同じ根拠）。
    // 例外で来た失敗は構造を持たないので `other`。
    const kind: TurnFailureKind =
      this.#usageBlocked === null ? turnFailureKindOf(sdkFailure) : 'quota';
    this.#emit(conversationId, { type: 'error', message, kind });

    // 文脈窓を超えた失敗の目印は末尾に足し、先頭（`内部ターンが失敗した:` / `人間との対話ターンが失敗した:`）は変えない: `clone-turn-failure-trace.test.ts` の `text.startsWith(...)` を壊すため
    const contextWindowFailure = classifyContextWindowFailure(rawMessage);
    // 判定はここでしかしない: `#apply` 側でもう一度分類すると判定が2本に割れるため
    const foldingForContextWindow = await this.#noteContextWindowFold(contextWindowFailure);
    // 枠に当たり続けたことによる畳みは判定済みなので、ここでは立っている印を読むだけにする: 二重に畳まないため
    const foldingForUnproductiveUsage: 'no' | 'folding' =
      foldingForContextWindow === 'no' &&
      this.#usageBlocked !== null &&
      this.#sdkSession.wantsContextWindowRecycle
        ? 'folding'
        : 'no';
    // **安全分類器（safeguards）による拒否か**（判定は `refusalOfFailure`）。(a) このターンに構造の合図（`refusal` イベント）が
    // 届いていた、または (b) 失敗文に `safeguards flagged` が含まれる（弱い補助の判定）。
    // **失敗で終わったターンの失敗文だけを見る**——答えが返ったターンの本文は見ない。
    const refused = refusalOfFailure({ structuralRefusal: running?.refusal, rawMessage });
    await this.#journal({
      type: 'exchange',
      with: 'self',
      role: 'outbound',
      // 印は末尾に足す: 先頭の文言を変えると `startsWith` で見ている既存の歯が壊れる
      text: `${EXCHANGE_KIND_FAILURE_PREFIX}${describeFailureJournalLine({
        internal: conversationId === null,
        message,
        contextWindowFailure,
        refused,
      })}`,
      ...(conversationId === null ? {} : { conversationId }),
    });

    // 数える・知らせる・開き直す。**投げない**（失敗の報告の途中である）。人間へ返す1行より前に置く
    if (refused !== undefined) await this.#noteRefusal(refused.category, conversationId);

    if (conversationId === null) return;

    // 文言の分岐は `#usageBlocked` を見て `describeHumanFailureLine`（`clone-failure-text.ts`）の1か所に置く: 呼び出し側ごとに書き分けると、経路が増えたとき「枠なのに枠と言わない」失敗が静かに混ざるため。`#usageBlocked` はここで元の評価位置のまま読んで渡す
    // 枠と長さは同時に真になりうる（CLI が合成した `Prompt is too long · automatic compaction failed: You've hit your …`）: 保持は正しい（やめると閉じた枠を叩き続ける）ので、保持だけを言うと長さでも落ちる回に守れない約束になり、どちらへも倒さず両方言う
    // ここへ ASCII の目印（`context_window_failure`）と生の文言を持ち込まない: 日誌側の道具で、`clone-turn-failure-trace.test.ts` が「人間へ返す1行」でその線を測るため
    const turnFailure = this.#usageBlocked === null ? ('failed' as const) : ('held' as const);
    const humanText = describeHumanFailureLine({
      usageBlocked: this.#usageBlocked !== null,
      contextWindowFailed: contextWindowFailure !== undefined,
      foldingForContextWindow,
      foldingForUnproductiveUsage,
    });

    const folded = this.#notices.foldHumanFailure(conversationId, humanText);
    if (folded !== null) {
      // 畳んだ回は1件ずつ残す: 「畳んだ」だけでは何件ぶんが人間へ返らなかったかを後から数えられないため
      await this.#journal({
        type: 'exchange',
        with: 'self',
        role: 'outbound',
        text: `${EXCHANGE_KIND_THINNING_PREFIX}${describeThinnedHumanFailure(folded, humanText)}`,
        conversationId,
      });
      return;
    }

    await this.#journal({
      type: 'exchange',
      with: 'human',
      role: 'outbound',
      text: humanText,
      conversationId,
      turnFailure,
      turnFailureKind: kind,
    });
  }

  // 形が読めなければ控えを触らない: `null` に戻すと、既に控えてあった正しい在り処を捨てるため
  #noteTranscriptPath(path: string | undefined): void {
    if (typeof path === 'string' && path.length > 0) this.#distillMemory.setTranscriptPath(path);
  }

  // 畳んでも直らない枝（`held`）を置く: 会話を引き継がずに開いたセッションが1度も答えを返せず長さで落ちたなら、開き直しても材料は同じで、落ちる→畳む→開く→落ちるを枠が閉じているときほど激しく繰り返すため（抑止しても悪くなるものは無く、止まるのは畳み直しだけでターンは回る）
  // `held` は1回きり: 拒まれた入力がセッションに残るなら、次の入力で履歴ごと送り直して同じ長さで落ち、自力では抜けられないため。同じセッションで別の入力でもう一度長さの失敗が起きたらそこで畳む（`#heldInSession`）。黙って回さず、畳み直すたびに日誌へ1行残す（`#noteHeldEscalation`。人間の発言のターンでは `#reportFailure` の1行が人間へ届く）
  // 人間の発言には上限を掛けない: 人間の言葉を機械が黙って切ると、人間にできることがこの層でできない形になるため
  // `setCloneSessionId(null)` は畳んだ後でなく印と同時に打つ: 畳む前にプロセスが死ぬと、長すぎるセッション id が残って次の起動が resume し同じところで落ちるため
  // 投げない: 失敗の報告そのものが失敗するため（id を捨てられなかったことは記録に残し、報告は続ける）
  async #noteContextWindowFold(
    failure: ContextWindowFailure | undefined,
  ): Promise<'no' | 'folding' | 'held'> {
    if (failure === undefined) return 'no';
    if (this.#sdkSession.query === null) return 'no';
    const escalatedFromHeld = this.#sdkSession.resumedFrom === null && !this.#sessionAnswered;
    if (escalatedFromHeld && !this.#heldInSession) {
      this.#heldInSession = true;
      return 'held';
    }

    this.#sdkSession.armContextWindowRecycle();
    this.#distillMemory.armContextWindowFoldNotice();
    try {
      await this.#stores.sessions.setCloneSessionId(null);
    } catch (error) {
      noteDroppedRecord('resume 素材の破棄', 'clone', error);
    }
    if (escalatedFromHeld) await this.#noteHeldEscalation();
    return 'folding';
  }

  // 日誌だけに書く: 人間の発言のターンでは `#reportFailure` の1行に `clone-failure-text.ts` の `CONTEXT_WINDOW_FOLD_NOTICE` が既に載る。内部のターンで落ちた回は、直近の人間の会話へ書かない（今の仕事と関係のない会話へ書き込むことになるため）。投げない
  async #noteHeldEscalation(): Promise<void> {
    this.#heldEscalationStreak += 1;
    const streak = this.#heldEscalationStreak;
    await this.#journalSelf(
      'outbound',
      `${EXCHANGE_KIND_DECISION_PREFIX}${describeHeldEscalationJournal(streak)}`,
    );
  }

  /** 連続数と控えを 0 へ戻す（答えが返った・開き直した）。止め（`#autoReopenHalted`）は別の条件で解くので触らない。 */
  #resetRefusalStreak(): void {
    this.#refusalStreak = 0;
    this.#refusalCategory = null;
    this.#refusalSince = null;
    this.#refusalSessionId = null;
  }

  /** `CloneHost.sessionRefusal` の実装。doc は `host.ts` 側に在る。判定を持たず、控えを読むだけの薄い窓。 */
  sessionRefusal(): SessionRefusalWindow | null {
    if (this.#refusalStreak === 0 && !this.#autoReopenHalted) return null;
    return {
      streak: this.#refusalStreak,
      category: this.#refusalCategory,
      since: this.#refusalSince === null ? null : new Date(this.#refusalSince).toISOString(),
      sessionId: this.#refusalSessionId,
      autoReopen: this.#autoReopenHalted
        ? 'halted'
        : resolveRefusalAutoReopen(this.#env).enabled
          ? 'enabled'
          : 'disabled',
    };
  }

  /**
   * 安全分類器の拒否を数え、閾値を越えたら知らせる／自動で開き直す。**投げない**。
   *
   * - **止めはターン数上限ではない**（`#noteContextWindowFold` の「暴走の止め」の doc と同じ考え方）。
   *   止めるのは自動の開き直しだけで、ターンは回り続ける。止めなければ、同じ材料でまた弾かれて開き直しが回り続ける
   * - **弾かれているセッションの中のクローンへは知らせない**（知らせごと弾かれる）。開き直した後の最初のターンの断りで渡す
   */
  async #noteRefusal(category: string | null, conversationId: string | null): Promise<void> {
    try {
      const sessionId = this.#sdkSession.sdkSessionId;
      if (this.#refusalStreak === 0) this.#refusalSince = Date.now();
      this.#refusalStreak += 1;
      this.#refusalCategory = category ?? this.#refusalCategory;
      this.#refusalSessionId = sessionId;
      const streak = this.#refusalStreak;
      const label = this.#refusalCategory ?? '不明';

      // 自動で開き直したセッションが、1度も答えないうちに弾かれた
      const inAutoReopenedSession =
        this.#autoReopenedAtOrdinal !== null &&
        this.#sessionOrdinal > this.#autoReopenedAtOrdinal &&
        !this.#sessionAnswered;
      if (inAutoReopenedSession && !this.#autoReopenHalted) {
        this.#autoReopenHalted = true;
        await this.#journalSelf(
          'outbound',
          `${EXCHANGE_KIND_DECISION_PREFIX}${describeRefusalHaltedJournal({ label, sessionId })}`,
        );
        await this.#noteRefusalToHuman(
          conversationId,
          describeRefusalHalted(this.#refusalCategory),
        );
        return;
      }

      if (streak !== REFUSAL_STREAK_THRESHOLD || this.#autoReopenHalted) return;
      // 開き直しの印が既に立っている（同じ境界を待っている）なら、もう一度動かさない
      if (this.#sdkSession.wantsReopen) return;

      const setting = resolveRefusalAutoReopen(this.#env);
      await this.#journalSelf(
        'outbound',
        `${EXCHANGE_KIND_DECISION_PREFIX}${describeRefusalStreakJournal({ streak, label, sessionId, setting })}`,
      );
      if (!setting.enabled) {
        await this.#noteRefusalToHuman(
          conversationId,
          describeRefusalNotReopened(streak, this.#refusalCategory),
        );
        return;
      }
      // 開き直すと連続数が 0 へ戻るので、人間へ言う分は先に控える
      const told = describeRefusalReopened(streak, this.#refusalCategory);
      await this.#reopenSession(
        {
          actor: REFUSAL_AUTO_REOPEN_ACTOR,
          reason: `安全分類器（safeguards）に ${String(streak)} 回続けて弾かれた（${label}）`,
          distill: false,
        },
        { automatic: true },
      );
      await this.#noteRefusalToHuman(conversationId, told);
    } catch (error) {
      noteDroppedRecord('安全分類器の拒否の判定', 'clone', error);
    }
  }

  /**
   * 人間へ1行を書く。失敗したのが人間の会話ならその会話へだけ書く。内部のターン（会話なし）は日誌だけに残し、
   * 直近の人間の会話へは書かない（今の仕事と関係のない会話へ書き込むことになるため）。**投げない。**
   */
  async #noteRefusalToHuman(conversationId: string | null, text: string): Promise<void> {
    if (conversationId === null) return;
    try {
      await this.#journal({
        type: 'exchange',
        with: 'human',
        role: 'outbound',
        text,
        conversationId,
      });
    } catch (error) {
      noteDroppedRecord('安全分類器の拒否を人間へ知らせる1行', 'clone', error);
    }
  }

  /**
   * 枠に当たり続けて1度も成功しないまま積んだ入力が閾値に達していれば、文脈窓のときと同じ手当てで畳む
   * （`#usageBlockedAccumulatedChars` の doc）。
   *
   * - 文脈窓の実測（`#noteContextWindowFold`）を待たない: 枠が閉じている間は compaction 自体が429で落ち、実測が来ないまま積み上がるため
   * - `#noteUsageNotice` の `reached` 枝からだけ呼ぶ: 枠が閉じている間の短絡はモデルを呼んでおらず、持ち越しが増えていないため
   * - 畳んだ後の印は `#noteContextWindowFold` と同じ実体を使い回す: 理由が違っても結末が同じなので、系統を2つに増やさない
   */
  async #noteUnproductiveUsageBlockFold(): Promise<'no' | 'folding'> {
    if (this.#sdkSession.query === null) return 'no';
    if (this.#usageBlockedAccumulatedChars < UNPRODUCTIVE_USAGE_BLOCK_FOLD_CHAR_THRESHOLD) {
      return 'no';
    }

    this.#sdkSession.armContextWindowRecycle();
    this.#distillMemory.armContextWindowFoldNotice();
    try {
      await this.#stores.sessions.setCloneSessionId(null);
    } catch (error) {
      noteDroppedRecord('resume 素材の破棄', 'clone', error);
    }
    await this.#journalSelf(
      'outbound',
      `${EXCHANGE_KIND_DECISION_PREFIX}${describeUnproductiveUsageBlockFoldJournal({
        accumulatedChars: this.#usageBlockedAccumulatedChars,
        thresholdChars: UNPRODUCTIVE_USAGE_BLOCK_FOLD_CHAR_THRESHOLD,
      })}`,
    );
    return 'folding';
  }

  #currentTokenKey(): string | undefined {
    const identity = this.#tokenIdentity?.();
    return identity === undefined
      ? undefined
      : `${identity.tokenId}#${String(identity.generation)}`;
  }

  // `reached` を呼び出し側が直後に `error`（終端）で閉じるなら、`usage_limited` の `await` を先に済ませる
  // `org_policy` は保持しないが日誌には書く: 早期 return すると「ただ失敗した」と区別できないため
  // 畳むのは日誌だけ: 同じ `kind`・同じ文言でも `#usageBlocked` を立てる処理と `usage_limited` の emit は毎回行う（2件目以降は別の会話から来ているかもしれず、emit まで畳むと送り主に何も見えなくなるため）。`transition` / `warning` は毎ターン届き、畳まないと同じ知らせで日誌が埋まる
  async #noteUsageNotice(
    notice: UsageLimitNotice | undefined,
    conversationId: string | null,
    source: 'text' | 'rate_limit',
  ): Promise<void> {
    if (notice === undefined) return;

    // 言い換えない: `describeUsageNotice` が人間の検索できる文言をそのまま返すため
    if (this.#notices.noteUsage(notice.kind, notice.text)) {
      await this.#journalSelf(
        'outbound',
        `${EXCHANGE_KIND_GAUGE_PREFIX}${describeUsageNotice(notice)}`,
      );
    }

    // 回し手へ渡すのは文言から分類した通知（`source === 'text'`）だけ: `rate_limit_event` 由来の `reached` は「その枠が尽きた」を仕立て直したもので「仕事が止まった」ではなく、渡すと `overage_exhausted` の設定でも課金枠を使わずに回ってしまうため
    if (source === 'text') await this.#observeForTokenRotation({ notice });

    if (notice.kind !== 'reached') return;

    this.#usageBlocked = withNoticeTextResetsAt(notice, Date.now());
    this.#usageBlockedAtTokenId = this.#sdkSession.sessionTokenIdentity?.tokenId;
    this.#emit(conversationId, { type: 'usage_limited', message: describeUsageNotice(notice) });

    // `source === 'text'` に限って数える: `rate_limit_event` 由来はターンの頭ごとに届く「1つぶんの状態」で後続の `result` が成功することがあり、数えると成功するターンの途中でも畳みにかかるため
    if (source === 'text') await this.#noteUnproductiveUsageBlockFold();
  }

  // 枠の分類は生の文（`String(error)`）に掛け、通知に載せる文だけ `reasonOf` を通す: 日誌・`usage_limited` に載る文が値を運びうるため
  // `result` 経由で既に立てている間は何もしない: 同じ枠を二重に日誌・回し手へ渡さないため
  async #noteThrownUsageFailure(error: unknown, conversationId: string | null): Promise<void> {
    if (this.#usageBlocked !== null) return;
    const notice = quotaNoticeOfError(error);
    await this.#noteUsageNotice(notice, conversationId, 'text');
  }

  async #handle(event: InboxEvent): Promise<void> {
    switch (event.type) {
      case 'human_message': {
        await this.#runHumanTurn([event]);
        return;
      }

      case 'distill': {
        return this.#handleDistill(event);
      }

      case 'human_answer': {
        return this.#handleHumanAnswer(event);
      }

      case 'manager_message': {
        return this.#handleManagerMessage(event);
      }

      case 'timer': {
        return this.#handleTimer(event);
      }

      case 'external': {
        return this.#handleExternal(event);
      }

      case 'self_initiative': {
        return this.#handleSelfInitiative(event);
      }

      default: {
        const exhaustive: never = event;
        throw new Error(`未知の受信箱イベント: ${JSON.stringify(exhaustive)}`);
      }
    }
  }

  /** 受信箱の `distill` の1件を処理する（`#handle` が振り分ける）。 */
  async #handleDistill(event: Extract<InboxEvent, { type: 'distill' }>): Promise<void> {
    // セッションが無くても活動が在れば見送ったことを日誌へ残し、印は倒さない: 倒すと「移した」ことになり、何も移っていない記憶が落ちるため。活動が一度も無いなら黙って return する: 起動直後の停止などで毎回日誌を増やさないため
    // 「一度も活動していない」は `hasUndistilledActivity` でなく `stores.sessions` の `cloneSessionId`（プロセスを跨いで残る）で見る: `hasUndistilledActivity` の初期値は `true` で、確認された活動と仮定を区別できないため。読めなかったら「活動が在った」側へ倒す: 読めないことを理由に記録を失わないため
    if (!this.#sdkSession.query) {
      if (this.#distillMemory.hasUndistilledActivity && (await this.#everHadSession())) {
        await this.#journalSelf(
          'outbound',
          `${EXCHANGE_KIND_THINNING_PREFIX}蒸留（${event.reason}）は見送った。セッションが無い` +
            '（終わっていた）ので蒸留できない。未蒸留の活動の印は残したので、次にセッションが戻った' +
            'とき（別の入口が新しいセッションを起こしたとき）に蒸留される。',
        );
      }
      return;
    }
    // 前回の蒸留以降に新しいことが無ければ、同一内容の蒸留を重ねて払わない: 会話終了の直後の `stop()` は同じ文面になり、間にターンが無ければ文字どおりの重複のため。印が立っていれば必ず投げる
    if (!this.#distillMemory.hasUndistilledActivity) {
      await this.#journalSelf(
        'outbound',
        `${EXCHANGE_KIND_THINNING_PREFIX}蒸留（${event.reason}）は見送った。前回の蒸留以降にターンが1本も` +
          '走っていない（＝内容が変わっていない）ので、同一内容を重ねて払わない。',
      );
      return;
    }
    // 的の一覧は定期の棚卸しの刻みにだけ添える: 会話終了・shutdown の蒸留は会話を記憶へ移すのが本題のため。測れなかったら添えてもターンは止めない: 記憶が読めない回に棚卸しを落とすと、いちばん畳みたい状態で仕事が消えるため
    // 食い違い・重複の候補も同じ刻みにだけ添える: 撤回・訂正を消すのは記憶全体を見渡す棚卸しの仕事で、会話終了の蒸留はその会話で直された分を直すのが本題のため
    let tidyOption: { tidyTargets?: string; duplicateHeadings?: string } = {};
    if (event.reason === 'scheduled') {
      try {
        const documents = await this.#stores.persona.documents();
        tidyOption = {
          tidyTargets: describeMemoryTidyTargets(documents),
          duplicateHeadings: describeMemoryDuplicateHeadings(documents),
        };
      } catch (error) {
        tidyOption = {
          tidyTargets: `棚卸しの的: 測れなかった（理由: ${reasonOf(error)}）。memory_list から自分で探すこと。`,
          duplicateHeadings: `食い違い・重複の候補: 測れなかった（理由: ${reasonOf(error)}）。memory_outline で自分で探すこと。`,
        };
      }
    }
    const distillReason = event.reason === 'shutdown' ? 'conversation_end' : event.reason;
    const distillPrompt = buildDistillPrompt(distillReason, tidyOption);
    await this.#journal(
      turnInputEntry({
        type: 'distill',
        reason: event.reason,
        prompt: distillPrompt,
      }),
    );
    const outcome = await this.#runInternal(distillPrompt, 'distill');
    // 成功で終わった蒸留だけが印を下ろす: 失敗した蒸留（枠で保持された場合を含む）で下ろすと、移せなかった記憶を「移した」ことにして落とすため
    if (outcome.status === 'answered') {
      this.#distillMemory.markDistilled();
      // 「成功で終わった」を日誌へ残す: 印は器の中にしか無く、プロセスが消えると「前回どこまで移せたか」が引けないため。`#hasUndistilledActivity` を下ろすのと同じ条件・同じ場所に置く: 条件を別の行へ写すと、片方だけ直して古い基準が残るため
      await this.#journal(distillSucceededEntry(event.reason));
    }
    return;
  }

  /** 受信箱の `human_answer` の1件を処理する（`#handle` が振り分ける）。 */
  async #handleHumanAnswer(event: Extract<InboxEvent, { type: 'human_answer' }>): Promise<void> {
    if (this.#handledHumanAnswerIds.has(event.id)) {
      noteDuplicateHumanAnswer(event);
      return;
    }
    this.#handledHumanAnswerIds.add(event.id);

    // 行が読めなくなっていても回答は失わない: 回答の本文は `event` が持ち、取れないのは質問だけなので、そう言って続きへ進む
    let approval: PendingApproval | null = null;
    let approvalUnreadable = false;
    try {
      approval = await this.#stores.jobs.getApproval(event.approvalId);
    } catch (error) {
      if (!(error instanceof UnreadableApprovalError)) throw error;
      approvalUnreadable = true;
      noteDroppedRecord('回答済みの承認待ちの読み出し', inboxEventShape(event), error);
    }
    await this.#approvals.markDeliveredOnHandle(approval, event);
    // 宛先は managerId と requestId の対で戻す: requestId を落とすと、複数を待っているマネージャーの宛先が決まらず、人間が答えたのに仕事が再開しないため
    // 決着済みの確認へ requestId 付きで返すと `gone` で弾かれ、答えの中身が担当へ届かない: `manager_message` の枝と同じく、待たれていないと分かるときだけ案内を変える（分からないときは変えない）
    const answerLiveness: ConfirmationLiveness =
      approval?.jobId !== undefined && approval.requestId !== undefined
        ? await confirmationLiveness(this.#managers, approval.jobId, approval.requestId)
        : 'unknown';
    const answerPrompt = buildHumanAnswerPrompt(
      approval,
      approvalUnreadable,
      event,
      answerLiveness,
    );
    // 入口の行にも印を立てる: `traceApproval` の錨で、本文の `approvalId=<id>` は64字で切られうるため、錨は構造化した欄に持たせる
    const turnStart = turnInputEntry({
      type: 'human_answer',
      approvalId: event.approvalId,
      text: answerPrompt,
    });
    await this.#journal(
      turnStart.type === 'exchange'
        ? { ...turnStart, answeredApprovalId: event.approvalId }
        : turnStart,
    );
    // `#runInternal`（常に `null`）ではなく `#runTurn` を直接呼ぶ: 会話 id を持つ承認への回答だけ人間の会話へ載せるため
    // `event.approvalId` も運ぶ: 返答が「どの承認への返答か」を、会話 id や時刻の近さでなく id で持てるようにするため
    // 答えた承認の `taskIds` も運ぶ: 回答の返答が閉じてよい task を、その問いを出したターンが答えていた task に絞るため（読めない行・古い行は空で、何も閉じない）
    await this.#runTurn(
      this.#conversationOf(event),
      answerPrompt,
      'normal',
      event.approvalId,
      [],
      null,
      [],
      approval?.taskIds ?? [],
    );
    return;
  }

  /** 受信箱の `manager_message` の1件を処理する（`#handle` が振り分ける）。 */
  async #handleManagerMessage(
    event: Extract<InboxEvent, { type: 'manager_message' }>,
  ): Promise<void> {
    await this.#journalIncomingBody(event);

    const liveness = await this.#confirmationLivenessOf(event);
    // `now` は `managerPrompt` の中で取らない: 純関数でないと、経過を測る試験が時刻に依存して揺れるため
    const origin = await this.#managerOrigin(event.managerId);
    // 添付は報告にしか付かない。付いていない回は解決しない（`null`）: 添付の行は既定の `[]`、画像も無しになる
    const attached =
      event.kind === 'report' && hasReportFiles(event)
        ? await this.#resolveManagerReportAttachments([event])
        : null;
    const prompt = managerPrompt(
      event,
      origin,
      liveness,
      new Date(),
      attached?.linesOf.get(event.id),
      this.#reportBodyLimit(),
    );
    await this.#runInternal(prompt, 'normal', attached?.images ?? [], origin.conversationId);
    return;
  }

  /** 受信箱の `timer` の1件を処理する（`#handle` が振り分ける）。 */
  async #handleTimer(event: Extract<InboxEvent, { type: 'timer' }>): Promise<void> {
    if (event.kind === DAILY_REPORT_KIND) {
      // 省略時は `schedule`: この分岐は下の journalCause の計算より前で return するので、同じ既定をここで別に持つ
      await this.#daily.run(
        event.target ?? localDate(new Date(event.at)),
        event.cause ?? 'schedule',
      );
      return;
    }
    // 継続依頼の claim / complete の経路に入れない: この回は「その時点の状態」への仕事で、取りこぼしを後から拾わない（`clone-task-tidy.ts`）
    if (event.kind === TASK_TIDY_KIND) {
      await this.#taskTidy.run(event);
      return;
    }
    // 依頼の本文はいま読む: イベントに載せて運ぶと、人間が依頼を書き換えても発火時点の写しで走るため
    const claimed = await this.#claimScheduledRun(
      event.kind,
      event.at,
      event.cause === 'manual' ? 'manual' : 'schedule',
      event,
    );

    // 動かさない方を選ぶ: 1周期遅らせるだけで済むが、走らせてしまうと取り返せないため
    if (claimed.status !== 'ok' && claimed.status !== 'missing') {
      await this.#journalSelf(
        'outbound',
        `${EXCHANGE_KIND_DECISION_PREFIX}定期の依頼 ${event.kind} は、この発火では動かない: ${claimed.reason}`,
      );
      // 人間が消した（`withdrawn`）ものと、完了まで済んだ回（`completed`）は再試行しない
      if (
        event.cause !== 'manual' &&
        claimed.status !== 'withdrawn' &&
        claimed.status !== 'completed'
      ) {
        this.#onScheduledRunNotStarted?.(event.kind);
      }
      return;
    }

    // 日誌の側は2値に畳まず `event.cause` の3値をそのまま書く: 「なぜこの時刻に起きたか」（定刻どおりか、取りこぼしを拾ったか）を追えるようにするため
    const cause = event.cause === 'manual' ? 'manual' : 'schedule';
    const journalCause = event.cause ?? 'schedule';
    const plan = claimed.status === 'ok' ? claimed.plan : null;
    // #4938 の案2: 要約の全体ではなく、担当の節・継続中の依頼の節と、他の節の件数の行だけを付ける。
    const timerDigest = await this.#digest.recentCounts();
    // digest の全文は書かない: 材料は日誌の中に在り、形と長さがあれば組み直せるため
    await this.#journal(
      turnInputEntry({
        type: 'timer',
        kind: event.kind,
        cause: journalCause,
        ...(event.target === undefined ? {} : { target: event.target }),
        request: plan !== null,
        digest: timerDigest,
      }),
    );
    const timerPrompt = buildTimerPrompt({
      kind: event.kind,
      ...(event.target === undefined ? {} : { target: event.target }),
      ...(plan === null ? {} : { request: plan.request }),
      ...(plan?.lastRunAt === undefined ? {} : { lastRunAt: plan.lastRunAt }),
      // 走りかけていた可能性があることを隠さない: 二重に手を出さないため
      ...(plan?.pendingRun === undefined ? {} : { unfinishedAt: plan.pendingRun.at }),
      digest: timerDigest,
    });
    const outcome = await this.#runInternal(timerPrompt);

    await this.#settleTimerRun(event, plan, outcome, cause);
    return;
  }

  /**
   * `#handleTimer` の、ターンの後の完了の記録（失敗の再試行・枠保持の印・完了）の段（`#handleTimer` から出した）。
   * 中の `return` は、元の `#handleTimer` でもこの段の直後が `return` だったので、出しても同じ所で終わる
   */
  async #settleTimerRun(
    event: Extract<InboxEvent, { type: 'timer' }>,
    plan: ScheduledRequest | null,
    outcome: TurnOutcome,
    cause: 'manual' | 'schedule',
  ): Promise<void> {
    // 完了の記録は claim とは別に、ここで行う: ここまで来ないうちに器が落ちたら印が残って配り直される
    // 失敗で終わったターンでは `completeRun` を呼ばない: 印が消えて基準が進み、週次なら次の週まで誰も気づかないため（印を残せば、成功するまで最後の間隔で元の発火として配り直され、再起動でも `#firstDue` が配り直す）
    // 枠保持の回では印を残さない: 残すと `#firstDue` と未読の両方から同じ回が届き、走っていない回に `unfinishedAt` が付くため（`clone-schedule-held-for-usage.test.ts`）
    if (plan !== null) {
      if (outcome.status === 'failed' && !outcome.heldForUsage) {
        // 手で起こした1回は再試行しない
        const prior = this.#timerTurnRetries.get(event.kind);
        const attempts = prior?.at === event.at ? prior.attempts : 0;
        const retryDelayMs =
          cause === 'manual'
            ? undefined
            : FAILED_TURN_RETRY_DELAYS_MS[
                Math.min(attempts, FAILED_TURN_RETRY_DELAYS_MS.length - 1)
              ];
        // 次にいつ配り直すかを書く（#6139）: 再試行は回数で打ち切らないので、読み手が「止まった」のか「待っている」のかを取り違えないため
        const retryClause = describeFailedTimerRetryClause(
          retryDelayMs,
          FAILED_TURN_RETRY_DELAYS_MS.at(-1)!,
        );
        await this.#journalSelf(
          'outbound',
          `${EXCHANGE_KIND_FAILURE_PREFIX}定期の依頼 ${event.kind}（${event.at}）のターンが失敗で終わった` +
            `ので「終わった」とは記録しない（引き受けた印は残る。${retryClause}）: ` +
            outcome.reason,
        );
        if (retryDelayMs !== undefined) {
          this.#timerTurnRetries.set(event.kind, { at: event.at, attempts: attempts + 1 });
          this.#onScheduledRunNotStarted?.(event.kind, retryDelayMs);
        }
      } else {
        this.#timerTurnRetries.delete(event.kind);
        // 枠保持で終わった回は完了を記録する前に受信箱の行へ印を付ける: 完了を記録すると「完了して消し込みだけ失敗した回」と同じ見た目になり、再起動の配り直しが畳むため（`#heldForUsage` はメモリで再起動を越えない）。印を書けなかったら `completeRun` を呼ばない: 二重の側へ倒れ、回は失われないため
        if (outcome.status === 'failed' && outcome.heldForUsage) {
          try {
            await this.#stores.inbox.put({ ...event, heldForUsage: true }, event.at);
          } catch (error) {
            noteDroppedRecord('枠保持の印の書き込み', inboxEventShape(event), error);
            return;
          }
        }
        await this.#completeScheduledRun(event.kind, event.at, cause);
      }
    }
  }

  /** 受信箱の `external` の1件を処理する（`#handle` が振り分ける）。 */
  async #handleExternal(event: Extract<InboxEvent, { type: 'external' }>): Promise<void> {
    const body = renderPayload(event.payload, event.at, event.attachments, event.source);
    const attached = await this.#resolveExternalAttachments([event]);
    await this.#journalIncomingBody(event);
    await this.#runInternal(
      buildExternalEventPrompt({
        source: event.source,
        body,
        ...(event.via === undefined ? {} : { viaKeyNames: [event.via.name] }),
        ...(attached.noticeLines.length === 0
          ? {}
          : { attachmentNoticeLines: attached.noticeLines }),
      }),
      'normal',
      attached.images,
    );
    return;
  }

  /** 受信箱の `self_initiative` の1件を処理する（`#handle` が振り分ける）。 */
  async #handleSelfInitiative(
    event: Extract<InboxEvent, { type: 'self_initiative' }>,
  ): Promise<void> {
    // 待ち行列の状態で間引かない: 動ける仕事が無い（waiting ばかりの）ときこそ、次の打ち手を考える機会であるため（オーナーの依頼 2026-12-01。#5469 P6a の門を外した）
    const digest = await this.#digest.recent();
    await this.#journal(
      turnInputEntry({
        type: 'self_initiative',
        reason: event.reason,
        cause: event.cause ?? 'schedule',
        digest,
      }),
    );
    const initiativePrompt = buildSelfInitiativePrompt({
      reason: event.reason,
      digest,
    });
    await this.#runInternal(initiativePrompt);
    return;
  }

  // 本文だけを返さない: 失敗しても `turn.text` を返すと、呼び出し側が「クローンが答えた」と「SDK がエラーを返した」を区別できないため
  // `kind` が `'distill'` のときだけ `#hasUndistilledActivity` を立て直さない: 立て直すと印が永久に下りず、`stop()` の重複防止が何もしないのと同じになるため
  async #runTurn(
    conversationId: string | null,
    text: string,
    kind: 'normal' | 'distill' = 'normal',
    approvalId: string | null = null,
    images: readonly AgentInputImage[] = [],
    /** 内部ターンの仕事が属する会話（{@link Turn.originConversationId}）。 */
    originConversationId: string | null = null,
    /** このターンの入力として読む人間の発言の id（自動 done が、読んだ発言の task だけを閉じるため）。 */
    readSignalIds: readonly string[] = [],
    /** 回答のターンが答えた承認の `taskIds`（自動 done が、回答の返答で閉じる task を絞るため）。 */
    answeredTaskIds: readonly string[] = [],
    /** 真なら入力を `synthetic` で積む（{@link AgentUserInput.synthetic}）。人間の発言・承認への人間の回答のターンだけが偽。 */
    synthetic = false,
  ): Promise<TurnOutcome> {
    if (kind !== 'distill') this.#distillMemory.markActivity();
    // 人間の発言を読まないターンは、どれもこの会話の流れを文脈の奥へ押しやる（蒸留も同じセッションに積もる）。人間の発言のターンは `#runHumanTurn` が下ろす
    if (readSignalIds.length === 0) this.#otherTurnSinceHumanTurn = true;

    // 受信箱の1回分の時計を持たせる（#5086）。受信箱のループの外で回したターンは測らない
    const timer = this.#turnTimer;
    timer?.turnStarted(kind, conversationId);

    this.#turnReplies = {
      startedAt: new Date().toISOString(),
      replied: new Map(),
      delegated: new Set(),
      readSignalIds: new Set(readSignalIds),
      answeredTaskIds: new Set(answeredTaskIds),
      said: new Set(),
      asked: new Set(),
    };

    // ターンはセッションを起こす前に登録する: セッションの生成が失敗したり読み取りが即死したりしても、待っているターンを必ず誰かが解放できるようにするため
    let turn!: Turn;
    const done = new Promise<void>((resolve) => {
      turn = {
        conversationId,
        originConversationId,
        approvalId,
        text: '',
        reply: '',
        replyWritten: 0,
        replyAttachments: [],
        replyAttachmentsWritten: 0,
        replyMessageStart: 0,
        replySeparatorPending: false,
        streamed: false,
        rejected: null,
        failure: null,
        compactions: [],
        resolve,
        kind,
        timer,
      };
      this.#sdkSession.beginTurn(turn);
      if (this.#inFlight !== null) this.#inFlight.started = true;
    });

    try {
      const notices = this.#notices.forTurn();
      const sessionStartedAt = Date.now();
      await this.#ensureQuery();
      timer?.add('sessionStart', Date.now() - sessionStartedAt);
      // 並び順は `composeTurnInputText` が持ち、ここは作り方だけを持つ: 規則が違うものを同じ場所に置かないため
      // `distillGap` と `contextWindowFold` の呼び出しはここから動かさない: 呼ぶこと自体が遷移（pending を倒す）で、並びが元の `+` の連結と同じ順序を保つため。`...this.#notices.forTurn()` はこの2行より後ろに置く: 前に置くと「まだ消費していない時点の6本」を読むように見え、読む者を誤らせるため
      // 入力は投げる前に変数へ受ける（#5086）: 組み立ての時間と、投げてからの時間を分けて測るため。評価の順は引数の中で組んでいたときと同じ
      const composeStartedAt = Date.now();
      // 起動時の組み直しが終わるまで待つ（最初の通常ターンだけ。受け取って空にするので以後のターンは待たない）。蒸留のターンは要旨を載せないので待たない
      const droppedRestore = kind === 'distill' ? null : this.#droppedRestore;
      if (droppedRestore !== null) {
        this.#droppedRestore = null;
        await droppedRestore;
      }
      // 内訳の観測（`turn_input`）のために、各段の出力を変数へ受けるだけ: 呼び出しの順・引数の評価の順・`await` の段は、入れ子のまま組んでいたときと同じ
      const composed: TurnInputText = {
        distillGap: await this.#turnInput.distillGapNotice(kind),
        contextWindowFold: this.#turnInput.contextWindowFoldNotice(kind),
        droppedSignals: this.#droppedSignalsNotice(kind),
        ...notices,
        body: text,
      };
      const composedText = composeTurnInputText(composed);
      const withHumanActions = await this.#turnInput.withHumanActions(composedText);
      const input = await this.#turnInput.withFreshMemory(withHumanActions);
      timer?.add('composeInput', Date.now() - composeStartedAt);
      timer?.modelStarted();
      this.#pushInput(input, images, synthetic);
      // `#ensureQuery` より後で送る: セッションの起動そのものはまだ考え始めておらず、先に送ると手が動いていないのに考えていると言うことになるため
      this.#emit(conversationId, { type: 'thinking' });
      // 送った後に書く: 入力を投げるまでの時間と順序を観測で動かさないため。書けなくてもターンは止めない
      await this.#noteTurnInput({
        kind,
        conversationId,
        batch: this.#inFlight?.events ?? [],
        ...(this.#inFlight?.unrenderedIds === undefined
          ? {}
          : { unrenderedEventIds: this.#inFlight.unrenderedIds }),
        composed,
        lengths: {
          composed: composedText.length,
          withHumanActions: withHumanActions.length,
          final: input.length,
        },
        situationParts: this.#turnSituationParts,
      });
    } catch (error) {
      await this.#reportFailure(conversationId, { error });
      this.#finishTurn();
    }

    await done;

    // 失敗の印を先に見る: 本文が部分的に出ていても、失敗したターンの本文は応答ではないため
    if (turn.failure !== null) {
      return {
        status: 'failed',
        reason: turn.failure,
        // `#pump` の `finally` と同じ `#usageBlocked` を読む: 別の判定を書くと、「保持したのに呼び出し側は保持していないと思っている」がありうるため
        heldForUsage: this.#usageBlocked !== null,
      };
    }
    return { status: 'answered', text: turn.text };
  }

  // 承認回答の反映（`human_answer`）はここを通さない: 内部ターン扱いだと、元の承認の会話にチャットの生配信も履歴も出ないため
  async #runInternal(
    text: string,
    kind: 'normal' | 'distill' = 'normal',
    images: readonly AgentInputImage[] = [],
    /** 仕事が属する会話（{@link Turn.originConversationId}）。マネージャーからの一件のターンだけが渡す。 */
    originConversationId: string | null = null,
  ): Promise<TurnOutcome> {
    // 合図は alteroid が組んだものなので synthetic。人間の言葉を運ぶ `#runHumanTurn` と `human_answer` は `#runTurn` を直接呼んで偽のままにする
    return this.#runTurn(null, text, kind, null, images, originConversationId, [], [], true);
  }

  // 「消された」と「読めなかった」を区別する: 前者は本文なしのターンが正しく、後者は器の瞬断で本文なしで動かす理由にならないため
  async #scheduledRequestFor(
    kind: string,
  ): Promise<
    { status: 'ok'; plan: ScheduledRequest | null } | { status: 'unreadable'; error: string }
  > {
    let last = '';
    for (let attempt = 0; attempt < SCHEDULE_STORE_ATTEMPTS; attempt += 1) {
      if (attempt > 0) {
        await new Promise((resolve) => setTimeout(resolve, SCHEDULE_STORE_RETRY_MS * attempt));
      }
      try {
        return { status: 'ok', plan: await this.#stores.schedules.get(kind) };
      } catch (error) {
        last = reasonOf(error);
      }
    }
    return { status: 'unreadable', error: last };
  }

  // 書けなければ動かない: 動いた事実が外の世界にだけ残ると、次の起動で同じ仕事をもう一度起こし、二重実行は1周期遅れるよりずっと高いため
  async #claimRun(
    kind: string,
    expectedUpdatedAt: string,
    at: string,
    cause: 'schedule' | 'manual',
  ): Promise<
    { status: 'ok'; plan: ScheduledRequest | null } | { status: 'failed'; error: string }
  > {
    let last = '';
    for (let attempt = 0; attempt < SCHEDULE_STORE_ATTEMPTS; attempt += 1) {
      if (attempt > 0) {
        await new Promise((resolve) => setTimeout(resolve, SCHEDULE_STORE_RETRY_MS * attempt));
      }
      try {
        return {
          status: 'ok',
          plan: await this.#stores.schedules.claimRun(kind, expectedUpdatedAt, at, cause),
        };
      } catch (error) {
        last = reasonOf(error);
      }
    }
    return { status: 'failed', error: last };
  }

  async #completeScheduledRun(
    kind: string,
    at: string,
    cause: 'schedule' | 'manual',
  ): Promise<void> {
    let last = '';
    for (let attempt = 0; attempt < SCHEDULE_STORE_ATTEMPTS; attempt += 1) {
      if (attempt > 0) {
        await new Promise((resolve) => setTimeout(resolve, SCHEDULE_STORE_RETRY_MS * attempt));
      }
      try {
        await this.#stores.schedules.completeRun(kind, at, cause);
        return;
      } catch (error) {
        last = reasonOf(error);
      }
    }
    await this.#journalSelf(
      'outbound',
      `${EXCHANGE_KIND_FAILURE_PREFIX}定期の依頼 ${kind} の「終わった」を記録できなかった` +
        `（引き受けた印が残るので、次の起動で配り直される）: ${last}`,
    );
  }

  // 読みと記録を別操作にしない: 隙間に人間が消した・直した依頼が古い本文で走るため（確定はストア側の `claimRun` に閉じる）。版が入れ替わっていたら読み直す: 古い方で走らないことが最優先のため
  async #claimScheduledRun(
    kind: string,
    at: string,
    cause: 'schedule' | 'manual',
    event: InboxEvent,
  ): Promise<
    | { status: 'ok'; plan: ScheduledRequest }
    | { status: 'missing' }
    | {
        status: 'unreadable' | 'unrecordable' | 'withdrawn' | 'churning' | 'completed';
        reason: string;
      }
  > {
    // 最初から無いのと後から消えたのは分ける: 片方は判断させ、片方は動かさないため
    let sawPlan = false;

    for (let round = 0; round < SCHEDULE_CLAIM_ROUNDS; round += 1) {
      const found = await this.#scheduledRequestFor(kind);
      if (found.status === 'unreadable') {
        return {
          status: 'unreadable',
          reason:
            `依頼を読めなかった（本文なしで曖昧に動かすより、次の発火で読み直す）: ` + found.error,
        };
      }
      if (found.plan === null) {
        return sawPlan
          ? {
              status: 'withdrawn',
              reason: '確定する前に人間がこの依頼を消した（取り消された仕事は動かさない）',
            }
          : { status: 'missing' };
      }
      sawPlan = true;

      // 完了まで済んだ回はもう一度引き受けない: 再起動の後の配り直し（`#dropStaleRedelivery`）と同じ判定を、
      // 同じプロセスの中で届いた timer にも掛ける。完了を記録するのはこのクローンで、受信箱は直列なので、読んでから引き受けるまでに完了は割り込まない
      // 同じプロセスの中で枠の保持から戻った合図は、印を受信箱の行にだけ書き、メモリでは `#heldForUsage`（id）で覚えている:
      // 保持した回は完了を記録してあるので、印を見落とすと「完了した回」と取り違えて走らせないまま消す
      const held = event.type === 'timer' && this.#heldForUsage.has(event.id);
      if (
        completedTimerRoundVerdict(
          held ? { ...event, heldForUsage: true } : event,
          found.plan.lastScheduledRunAt,
        ) === 'stale'
      ) {
        return {
          status: 'completed',
          reason:
            `その回は既に完了していた（定期の依頼の \`lastScheduledRunAt\` 以前）ので、` +
            'もう一度は走らせない（完了した回を二度走らせないため）',
        };
      }

      const claimed = await this.#claimRun(kind, found.plan.updatedAt, at, cause);
      if (claimed.status === 'failed') {
        return {
          status: 'unrecordable',
          reason:
            `「起きた」を記録できなかった（動いてから記録できないと、次の起動で同じ仕事を` +
            `もう一度起こす）: ${claimed.error}`,
        };
      }
      if (claimed.plan !== null) {
        // 引き受けたと知らせる: 長引いても、次の刻みで落ちた回と見て配り直させないため（`Scheduler.noteClaimed`）
        try {
          this.#onScheduledRunClaimed?.(kind, at);
        } catch {
          // 知らせられなくても仕事は止めない（配り直しが1回余分に来うるだけで、完了した回は上の判定で畳まれる）
        }
        return { status: 'ok', plan: claimed.plan };
      }
    }
    return {
      status: 'churning',
      reason: '読むたびに依頼が書き換わっている（人間が直している最中なので次の発火に譲る）',
    };
  }

  #pushInput(text: string, images: readonly AgentInputImage[] = [], synthetic = false): void {
    // `#usageBlockedAccumulatedChars` を積む場所はここ1か所だけ: `#runTurn` 側で数え直すと、並び順（`composeTurnInputText`）が変わったときに二重管理になるため。
    this.#usageBlockedAccumulatedChars += text.length;
    this.#sdkSession.enqueueInput({
      text,
      ...(images.length === 0 ? {} : { images }),
      ...(synthetic ? { synthetic: true } : {}),
    });
    this.#sdkSession.wakeInput();
  }

  async *#inputStream(): AsyncGenerator<AgentUserInput> {
    for (;;) {
      const next = this.#sdkSession.dequeueInput();
      if (next !== undefined) {
        yield next;
        continue;
      }
      if (this.#sdkSession.stopped) return;
      // 畳むのはターンの境界（積まれた入力が無く `#turn === null`）だけにする: 途中で畳むと、`rejected` で回した課金枠で通るはずの仕事を殺し、`#read` の `finally` が未完のターンを「セッションが終了した」という失敗として依頼者へ届けるため。
      // `#stopped` に相乗りしない: クローン全体の停止と混ぜると「トークンを回したらクローンが止まる」になるため。
      // 文脈窓で畳む印も同じ境界で見るが、作り直すとき resume しない（`#recycleForContextWindow` の doc）。印を2つに分けているのは、トークンを回すだけで会話が切れないようにするためである。
      // `turn === null` だけで判じない（#6917）: 背景処理がクローンのターンの外で終わると、CLI は完了の知らせで自分からターンを起こし、
      // そのターンには `turn` が無い。途中で閉じると、以後の道具の呼び出しは PreToolUse のフックを問い合わせられず、ターンを止めないまま
      // 1件ずつ "The user doesn't want to take this action right now…" で取り消される。起こす直前に閉じると知らせが失われる。
      // だから CLI のターンの開きと借りの猶予を `RunnerOwedWake#blocksInputClose` から読む（runner の `#atInputCloseBoundary` と同じ判定）。
      // 背景処理が生きている間も閉じない（#6924。runner の `liveBackgroundTasks.length === 0` と同じ）: 閉じるとその完了の知らせは
      // 閉じたプロセスに残ったまま、開き直したセッションへは届かない（借りもまだ生じていないので一言も入らない）。
      // ただし鍵の付け替えは背景処理を上限なしには待たない（#6929。担当の `StaleTokenFold` の鍵の回転と同じ形）: 鍵が枠に当たった回は、
      // 閉じるまで新しい鍵での起こし（`onTokenSessionRecycled`）が届かず、クローンは枠で止まったまま何も書けないため。
      // `#tokenRecycleBackgroundWaitOver` が真なら、生きている背景処理を打ち切って閉じ、開き直した先へ名指す（`#postReopenedNudge`）。
      const wantsClose =
        this.#sdkSession.wantsTokenRecycle ||
        this.#sdkSession.wantsContextWindowRecycle ||
        this.#sdkSession.wantsReopen;
      const heldByBackground =
        this.#owedWake.liveCount > 0 && !this.#tokenRecycleBackgroundWaitOver();
      const owedHold = this.#owedWake.inputCloseHold(this.#inputCloseOwedWakeGraceMs);
      if (wantsClose && this.#sdkSession.turn === null && !owedHold.blocks && !heldByBackground) {
        // 入力を閉じる（SDK のプロセスが終わる）前に、走っている文脈占有の観測の完了を待つ（取り消さない）。待つ間に状態が変わりうるので、待ったら境界の判定からやり直す
        if (this.#contextUsagePending > 0) {
          await this.#whenContextUsageIdle();
          continue;
        }
        // 一言の材料は閉じる前に読む: 閉じた後は次のセッションの出来事が借りの帳面と一覧を動かすため（runner の `#reopenForTokenRotation` と同じ順）
        const why = this.#sdkSession.wantsTokenRecycle
          ? '鍵の付け替えのため'
          : this.#sdkSession.wantsReopen
            ? '開き直しの依頼のため'
            : '文脈窓を詰め直すため';
        const cut = this.#owedWake.liveTasks();
        const owed = this.#owedWake.takeOwed();
        // 文脈窓のほう（`#recycleForContextWindow`）では知らせない: 鍵と無関係で、鳴らすと「トークンが戻った」という嘘の合図が入るため。知らせの失敗は握る: セッションの作り直しを巻き添えにしないため。
        const recycledForToken = this.#sdkSession.takeTokenRecycle();
        // 閉じたことを残す: 鍵の印はここで下ろすので、残さないと古いセッションが終わりきるまでの間、次のターンが閉じたセッションへ積まれる
        this.#sdkSession.markInputEndedForRecycle();
        if (recycledForToken && this.#onTokenSessionRecycled !== undefined) {
          try {
            this.#onTokenSessionRecycled();
          } catch (error) {
            noteDroppedRecord('認証トークンのセッション作り直しの知らせ', 'clone', error);
          }
        }
        this.#postReopenedNudge(why, owed, cut);
        this.#taskOutputFiles.clear();
        return;
      }
      // 閉じるのを借りの猶予だけが止めているなら、猶予が過ぎた所で判定し直す: 過ぎたこと自体は出来事にならず、誰も起こさないため
      if (wantsClose) this.#wakeAfterOwedGrace(owedHold.owedGraceLeftMs);
      // 鍵の付け替えを背景処理が止めているなら、待ちの上限で判定し直し、控えていることを日誌へ1行残す（#6929）
      if (heldByBackground && this.#sdkSession.wantsTokenRecycle) {
        this.#wakeAtTokenRecycleBackgroundDeadline();
        this.#noteTokenRecycleHeldByBackground();
      }
      await this.#sdkSession.waitForInput();
    }
  }

  /**
   * 鍵の付け替えで、生きている背景処理をもう待たないか（#6929）。担当の側（`StaleTokenFold` の鍵の回転。#5044・#5109）と同じ2つ:
   * - 最初に頼まれてから待ちの上限（`HELD_FORCE_FOLD_AFTER_MS`）を過ぎた。終わらない背景処理（見張り・長い Bash）とみなす。
   * - クローンが枠で止まっていて、生きている背景処理が全部作業者（`local_agent`）。作業者は同じ使えない鍵で走るので、待っても進まない。
   *   鍵を使わない子プロセス（テスト・ビルド）が混ざっていれば待つ。セッションの鍵と枠に当たった鍵が両方分かって食い違うなら待つ。
   * 人間の開き直しと文脈窓の詰め直しには掛けない（偽）: 急がないので、背景処理を失わない側に倒す。
   */
  #tokenRecycleBackgroundWaitOver(): boolean {
    const requestedAt = this.#sdkSession.tokenRecycleRequestedAt;
    if (!this.#sdkSession.wantsTokenRecycle || requestedAt === undefined) return false;
    if (Date.now() - requestedAt >= this.#tokenRecycleBackgroundWaitMs) return true;
    if (this.#usageBlocked === null) return false;
    const sessionTokenId = this.#sdkSession.sessionTokenIdentity?.tokenId;
    if (
      sessionTokenId !== undefined &&
      this.#usageBlockedAtTokenId !== undefined &&
      sessionTokenId !== this.#usageBlockedAtTokenId
    ) {
      return false;
    }
    const live = this.#owedWake.liveTasks();
    return (
      live.length > 0 && live.every((task) => task.taskType === CLONE_BACKGROUND_AGENT_TASK_TYPE)
    );
  }

  #wakeAtTokenRecycleBackgroundDeadline(): void {
    if (this.#tokenRecycleBackgroundWaitTimer !== undefined) return;
    const requestedAt = this.#sdkSession.tokenRecycleRequestedAt;
    if (requestedAt === undefined) return;
    const left = requestedAt + this.#tokenRecycleBackgroundWaitMs - Date.now();
    const timer = setTimeout(
      () => {
        this.#tokenRecycleBackgroundWaitTimer = undefined;
        this.#sdkSession.wakeInput();
      },
      Math.max(0, left),
    );
    timer.unref?.();
    this.#tokenRecycleBackgroundWaitTimer = timer;
  }

  // 依頼ごとに1行だけ: 読み手は一覧が変わるたびに起きるので、起きるたびに書くと同じ行が積まれるため
  #noteTokenRecycleHeldByBackground(): void {
    const requestedAt = this.#sdkSession.tokenRecycleRequestedAt;
    if (requestedAt === undefined || this.#tokenRecycleHoldNotedFor === requestedAt) return;
    this.#tokenRecycleHoldNotedFor = requestedAt;
    const live = this.#owedWake
      .liveTasks()
      .map((task) => `${task.id}（${task.taskType}）`)
      .join('、');
    const dueAt = new Date(requestedAt + this.#tokenRecycleBackgroundWaitMs).toISOString();
    void this.#journalSelf(
      'outbound',
      `${EXCHANGE_KIND_DECISION_PREFIX}鍵の付け替えのセッションの畳み直しを、生きている背景処理（${live}）が終わるまで控える。` +
        `待ちの上限（${String(Math.round(this.#tokenRecycleBackgroundWaitMs / 60_000))} 分、${dueAt}）を過ぎたら打ち切って畳む（#6929）。` +
        '控えている間、新しい鍵での起こしは届かない。',
    ).catch((error: unknown) => {
      noteDroppedRecord('鍵の付け替えを控えた日誌', 'clone', error);
    });
  }

  /**
   * 畳んで開き直した先の最初のターンへ一言入れる（#6928・#6929）。借り（猶予の間に CLI が起こさなかった完了）と、打ち切った背景処理を名指す。
   * 受信箱へ合図として積む: クローンの開き直しは次の入力まで遅れるので、入力に積むだけでは誰もターンを起こさないため。
   * 枠で止まっている間は合図ごと保持され、新しい鍵での起こしと一緒に配られる。
   */
  #postReopenedNudge(
    why: string,
    owed: readonly { id: string; taskType: string }[],
    cut: readonly { id: string; taskType: string }[],
  ): void {
    if (owed.length === 0 && cut.length === 0) return;
    const withOutput = (task: { id: string; taskType: string }): NudgeTask => ({
      ...task,
      outputFile: this.#taskOutputFiles.get(task.id) ?? null,
    });
    const text = cloneSessionReopenedNudge({
      why,
      owed: owed.map(withOutput),
      cut: cut.map(withOutput),
    });
    if (cut.length > 0) {
      void this.#journalSelf(
        'outbound',
        `${EXCHANGE_KIND_DECISION_PREFIX}${why}、生きていた背景処理を打ち切ってセッションを畳んだ（` +
          `${cut.map((task) => `${task.id}（${task.taskType}）`).join('、')}。#6929）。開き直した先へ名指す。`,
      ).catch((error: unknown) => {
        noteDroppedRecord('背景処理を打ち切った日誌', 'clone', error);
      });
    }
    try {
      this.post({
        type: 'external',
        id: randomUUID(),
        at: new Date().toISOString(),
        source: DAEMON_CLONE_SESSION_SOURCE,
        payload: { text },
      });
    } catch (error) {
      noteDroppedRecord('畳み直しの後の一言', 'clone', error);
    }
  }

  // `left` は閉じるかを判じたのと同じ時刻読み（`RunnerOwedWake#inputCloseHold`）から受け取る。ここで読み直さない:
  // 猶予の境目で判定の後に 1ms 進むと、控えたのにタイマーを張らず、読み手が眠ったままになるため（#6985）
  #wakeAfterOwedGrace(left: number): void {
    if (this.#owedGraceWakeTimer !== undefined) return;
    if (left <= 0) return;
    const timer = setTimeout(() => {
      this.#owedGraceWakeTimer = undefined;
      this.#sdkSession.wakeInput();
    }, left);
    timer.unref?.();
    this.#owedGraceWakeTimer = timer;
  }

  // -------------------------------------------------------------------------
  // SDK セッション
  // -------------------------------------------------------------------------

  // 生ログの大きさを1回測る（resume の可否 `#resumeCandidateWithinBudget` の材料）。
  // 値はフィールドへ置かない: 置くと、生ログが育った後の古い値で次の判定をするため。
  // `getProjectKey` の失敗は握らず呼び出し側へ返す（resume の可否の判定は、これまでもそこで落ちていた）
  async #measureRawLog(sessionId: string): Promise<RawLogMeasure> {
    const tail = this.#stores.sessionTranscriptTail;
    if (tail === undefined) return { state: 'no_store' };

    const projectKey = this.#graves.projectKey ?? (await this.#stores.sessions.getProjectKey());
    if (projectKey === null) return { state: 'no_project_key' };

    try {
      return { state: 'measured', bytes: await tail.measureSize({ projectKey, sessionId }) };
    } catch (error) {
      noteDroppedRecord('resume 前のセッションの大きさの計測', sessionId, error);
      return { state: 'failed' };
    }
  }

  // `load()` には触れない: 大きすぎる鍵は `load()` を呼ばないことで SDK の契約（返す内容は削れない）を守るため。
  // 測れないとき（預け先が無い・`projectKey` が不明・計測の失敗）は黙って resume する側へ倒す: 能力を削らないためと、通常の起動のたびに同じ1行が日誌に積もるのを避けるため（`CloneGraves#noteLostSession` と同じ）。予算を超えたときだけ日誌へ1行残す。
  // 古い resume 素材を捨てない: 次のセッションの `init` が `session_started` を新しい id で上書きするため。
  async #resumeCandidateWithinBudget(sessionId: string): Promise<string | null> {
    const measure = await this.#measureRawLog(sessionId);
    if (measure.state !== 'measured') return sessionId;
    const bytes = measure.bytes;
    if (bytes === null) return sessionId;
    if (bytes <= RESUME_SIZE_BUDGET_BYTES) return sessionId;

    await this.#journalSelf(
      'outbound',
      `${EXCHANGE_KIND_DECISION_PREFIX}resume 素材が大きすぎるので resume せず新しいセッションで始める: ${sessionId}` +
        `（${bytes} バイト ＞ 予算 ${RESUME_SIZE_BUDGET_BYTES} バイト）`,
    );
    return null;
  }

  // `#distillMemory.hasUndistilledActivity` で代用しない: あれはプロセスを起こすたびに `true` へ戻り、確認された活動と仮定を区別できないため。プロセスをまたいで残る `cloneSessionId` を見る。読めなければ「活動が在った」側へ倒す: 見送りの記録を落とすと記録の欠落をこの層自身が作るため。
  async #everHadSession(): Promise<boolean> {
    try {
      return (await this.#stores.sessions.getCloneSessionId()) !== null;
    } catch (error) {
      noteDroppedRecord('一度でも活動したかの確認', '', error);
      return true;
    }
  }

  async #ensureQuery(): Promise<void> {
    if (this.#sdkSession.query) {
      if (!this.#sdkSession.inputEndedForRecycle) return;
      // 入力を閉じた古いセッションへは積まない: 誰も読まず、そのセッションが終わったときに、このターンが「セッションが終了した」で落ちるため
      await this.#sdkSession.whenQueryCleared();
      if (this.#sdkSession.query) return;
    }

    const storedResume = await this.#stores.sessions.getCloneSessionId();
    // `load()` を呼ぶ前に大きさを測る: 超えた resume を読むと OOM になるため（`#resumeCandidateWithinBudget`）
    const resume =
      storedResume === null ? null : await this.#resumeCandidateWithinBudget(storedResume);
    this.#sdkSession.beginSession(resume);
    this.#sessionOrdinal += 1;
    // 以下はセッションごとに戻す: 持ち越すと、別セッションの生ログを今の名前で退避する／暴走の止めが前のセッションの成功で解ける／畳みの敷居へ近い状態から始まる
    this.#distillMemory.clearTranscriptPath();
    this.#sessionAnswered = false;
    this.#heldInSession = false;
    this.#usageBlockedAccumulatedChars = 0;
    // 前のセッションで観測した値を持ち越さない: init が届く前の `self_status` が古いモデル id や effort を「いまの値」として返すため
    this.#forgetObservedFacts();
    // 背景処理の一覧は新しいプロセスで空から数え直す（`SDKBackgroundTasksChangedMessage` の doc）。借りは消さない（runner の `#applySessionStarted` と同じ）
    this.#owedWake.resetLiveSet();

    const q = this.#driver.open(await this.#buildSessionSpec(resume));
    this.#sdkSession.open(q, this.#read(q));
  }

  /**
   * 読めなくてもセッションは起こさない形にしない: 壊れた1ファイルでクローンが丸ごと起きなくなるため。
   * 外部連携なしで起こし、日誌に残す（黙って空で起きると「登録したのに0本」の原因が出ない）。
   */
  async #externalMcpServers(): Promise<McpServers> {
    try {
      return (await this.#stores.mcpServers.read())?.mcpServers ?? {};
    } catch (error) {
      await this.#journalSelf(
        'outbound',
        `${EXCHANGE_KIND_FAILURE_PREFIX}MCP サーバの登録が読めなかったので、人間の MCP 連携なしで` +
          `このセッションを起こした（理由: ${reasonOf(error)}）。` +
          '登録を直すには人間に PUT /mcp-servers で置き直してもらう。',
      );
      return {};
    }
  }

  /**
   * `cwd` が無ければ展開しない: 展開先の根を勝手に決めると、`prune` が見る根とずれて掃除されない版が残る。
   * 失敗の理由の文言は日誌へ書かない: 取り元の URL や内容が混ざりうるため。
   */
  async #plugins(): Promise<AgentClonePlugin[]> {
    if (this.#cwd === undefined) return [];
    const result = await extractPluginsForScopes({
      root: this.#cwd,
      store: this.#stores.plugins,
      scopes: PLUGIN_SCOPES_FOR_CLONE,
    });
    for (const failure of result.failures) {
      await this.#journalSelf(
        'outbound',
        `${EXCHANGE_KIND_FAILURE_PREFIX}plugin を展開できなかったので、` +
          `${failure.name === null ? 'plugin の一覧が読めず、plugin' : `plugin「${failure.name}」`}なしで` +
          `このセッションを起こした（段: ${failure.stage}）。`,
      );
    }
    // 展開先の中身が入れたときと違っていたので展開し直した（Issue #4798）。書き換えられた形跡として残す。
    for (const rebuilt of result.rebuilt) {
      const detail =
        rebuilt.reason === 'manifest-missing'
          ? '展開先に中身の一覧が無い・読めなかった（この確認より前に展開されたもの、または一覧が壊されたもの）ので展開し直した。'
          : `展開先の中身が、入れたときと違っていたので展開し直した（違ったファイル: ${rebuilt.files
              .slice(0, 5)
              .map((path) => JSON.stringify(path.slice(0, 120)))
              .join(
                ', ',
              )}${rebuilt.files.length > 5 ? ` ほか${rebuilt.files.length - 5}件` : ''}）。`;
      await this.#journalSelf(
        'outbound',
        `${EXCHANGE_KIND_DECISION_PREFIX}plugin ${rebuilt.name} の${detail} #4798`,
      );
    }
    const loaded = result.plugins.map((plugin) => basename(plugin.path)).sort();
    const removedSummary = summarizeRemovedForJournal(result.removed);
    const digest = JSON.stringify([loaded, removedSummary]);
    if (digest !== this.#lastPluginsDigest) {
      const hadAny = this.#lastPluginsDigest !== '';
      this.#lastPluginsDigest = loaded.length === 0 && removedSummary === null ? '' : digest;
      if (loaded.length > 0 || removedSummary !== null || hadAny) {
        await this.#journalSelf(
          'outbound',
          `${EXCHANGE_KIND_DECISION_PREFIX}展開した plugin: ` +
            `${loaded.length === 0 ? 'なし' : loaded.join(', ')}` +
            `${removedSummary === null ? '' : `。展開しなかったもの: ${removedSummary}`}`,
        );
      }
    }
    return result.plugins.map((plugin) => ({
      path: plugin.path,
      skipMcpDiscovery: plugin.skipMcpDiscovery,
    }));
  }

  /**
   * このセッションが使うモデルを、設定（`stores.modelSettings`）→ `ALTEROID_CLONE_MODEL` → 既定の順で決め直す。
   * 読み直すのはセッションを開くときだけ（新規・resume・鍵の回転の開き直しはどれも `#buildSessionSpec` を通る）。
   * 設定が読めないときは環境変数の既定で開き、変わったときだけ日誌へ残す（毎回書かない）。
   */
  async #openSessionModel(): Promise<void> {
    let read: ModelSettingsRead;
    try {
      read = await this.#stores.modelSettings.read();
    } catch (error) {
      read = { state: 'unreadable', reason: reasonOf(error) };
    }
    const decided = decideCloneModel(read, this.#envSource);
    const unreadableBefore = this.#modelSettingsUnreadable;
    this.#model = decided.model;
    this.#modelSource = decided.source;
    this.#modelSettingsUnreadable = decided.settingsUnreadable;
    if (decided.settingsUnreadable !== undefined && unreadableBefore === undefined) {
      await this.#journalSelf(
        'outbound',
        `${EXCHANGE_KIND_DECISION_PREFIX}モデルの設定が読めなかったので、環境変数の既定（${decided.model}）でクローンのセッションを開いた（理由: ${decided.settingsUnreadable}）`,
      );
    }
  }

  /** 開いているセッションのモデルを、システムプロンプトの「層の対応」の行へ載せる（起動時に焼いた値を使うと、設定を変えた後に古い名前を名乗る）。 */
  #selfWithModel(): SelfFacts | undefined {
    return this.#self === undefined
      ? undefined
      : { ...this.#self, models: { ...this.#self.models, clone: this.#model } };
  }

  /** `self_status` に出す、マネージャー・作業者のモデルの設定の行。読むだけ（書く口は足さない）。 */
  async #modelSettingLines(): Promise<string[]> {
    const read = await this.#stores.modelSettings.read();
    if (read.state === 'unreadable') {
      return [
        `設定を読めなかった（理由: ${read.reason}）。いま新しく起こすと runner の環境変数のモデルになる`,
      ];
    }
    const describe = (layer: 'manager' | 'worker', label: string): string => {
      const setting = read.settings[layer];
      return setting === undefined
        ? `${label}: 設定なし（runner の環境変数、無ければ組み込みの既定）`
        : `${label}: ${setting.model}（設定。${setting.updatedAt} に ${setting.updatedBy}）`;
    };
    return [
      describe('manager', 'マネージャー'),
      describe('worker', '作業者'),
      MODEL_SETTINGS_APPLIES_FROM,
    ];
  }

  async #buildSessionSpec(resume: string | null): Promise<AgentCloneSessionSpec> {
    await this.#openSessionModel();
    const readAt = new Date().toISOString();
    const documents = await this.#stores.persona.documents();
    const { text: memory, bake: memoryBake } = renderMemoryDocumentsWithBake(documents);

    // 読み直さず、載せた値そのものを控える: 読み直すと、この間に人間が直した差分を見失う
    this.#distillMemory.commitMemory(documents);
    this.#turnInput.resetCarriedAt(readAt);
    this.#distillMemory.setResumedHistoryHasMemory(resume !== null);
    // 前のセッションの印を持ち越さない: 載せる必要が無い索引をもう一度会話へ積むため（`#memoryIndexRefreshPending` の doc「下ろすのは …と `#buildSessionSpec`」）
    this.#distillMemory.takeMemoryIndexRefreshPending();

    const self = this.#selfWithModel();
    const systemPrompt = buildCloneSystemPrompt({
      memory,
      ...(self === undefined ? {} : { self }),
    });
    this.#distillMemory.recordBuiltSizes(systemPrompt.length, memory.length);

    const tools = this.#cloneToolsFor(this.#toolContext());
    const externalMcpServers = await this.#externalMcpServers();
    const plugins = await this.#plugins();
    // 焼いた値そのものを置く（`documents` / `systemPrompt` / `externalMcpServers` は上で組んだもの。読み直さない）。道具の定義は `createMcpServer` と同じ `createCloneTools` から取る
    this.#promptSnapshot.recordSession({
      builtAt: readAt,
      resumedFrom: resume,
      model: this.#model,
      systemPrompt,
      documents,
      memoryBake,
      tools: () => createCloneTools(this.#toolContext()),
      externalMcpServers,
      pluginPaths: plugins.map((plugin) => plugin.path),
    });

    return {
      model: this.#model,
      modelPlaced: this.#modelSource !== 'default',
      permissionMode: this.#permissionMode,
      input: this.#inputStream(),
      tools,
      externalMcpServers,
      plugins,
      systemPrompt,
      env: this.#childEnv(),
      ...(this.#cwd === undefined ? {} : { cwd: this.#cwd }),
      onNote: (text) => {
        void this.#journalSelf('outbound', `${EXCHANGE_KIND_DECISION_PREFIX}${text}`);
      },
      resume,
      ...(this.#sessionStore === undefined ? {} : { sessionLog: this.#sessionStore }),
      onPreToolUse: (record) => this.#onPreToolUse(record),
      onPreCompact: (record) => this.#onPreCompact(record),
      // `PreCompact` へ足さず別の枠にする: そのフックはセッション生涯に1本で effort が載らない
      onPostToolUse: (input) => this.#onPostToolUse(input),
      // `PostToolUse` と排他なので両方に登録しても二重記録にならない。片方だけだと失敗・中断した道具呼び出しが日誌に残らない
      onPostToolUseFailure: (input) => this.#onPostToolUseFailure(input),
      // 配線の理由は `claude-provider.ts` の `CloneSessionOptionsRequest.onSubagentStop` の doc
      onSubagentStop: (record) => this.#denials.onSubagentStop(record),
    };
  }

  /**
   * 本セッションと蒸留のサイドクエリは必ずここを通す: 片方だけ別の組み立てだと、蒸留だけ ToolContext の構築点が別になる（`#toolContext()` の doc の「片方へ渡し忘れる」穴）。
   */
  #cloneToolsFor(context: ToolContext): AgentCloneTools {
    return { kind: 'inproc', server: this.#mcpServerFactory(context) };
  }

  #attachmentCopiesDirEntry(): { attachmentCopiesDir?: string } {
    return this.#cwd === undefined ? {} : { attachmentCopiesDir: attachmentCopiesDir(this.#cwd) };
  }

  #attachmentLimitsEntry(): { attachmentLimits?: TurnAttachmentLimits } {
    return this.#attachmentLimits === undefined ? {} : { attachmentLimits: this.#attachmentLimits };
  }

  /**
   * 蒸留のサイドクエリ（`#distillFromTranscript`）はここを経由せず、同じ形の context を別に組む。2つを1本の関数へ寄せない: `emit`（サイドクエリは捨てる。本セッションと並行して走りうるので実物だと人間の chat へ漏れる）と `managers`（蒸留では渡さない）が意図して違う。
   * `ToolContext` に口を足すときは、ここと `#distillFromTranscript` のリテラルの2か所へ手で足す（片方へ渡し忘れる穴。`runtime` が足し忘れると `self_status` が「取れない」を返す）。
   * `memoryCause` / `conversationId` / `runtime` は関数ごと省略しない: 省略すると `createCloneTools` の歯が throw する。
   */
  #toolContext(): ToolContext {
    return {
      // 日誌だけを包む。蒸留のサイドクエリの context には包まない: 答えのターンと並行して走りうるため（理由は `approval-trace.ts` の `stampingJournal` の doc）
      stores: {
        ...this.#stores,
        journal: stampingJournal(
          this.#stores.journal,
          () => this.#sdkSession.turn?.approvalId ?? null,
        ),
      },
      emit: (event) => this.#emit(this.#sdkSession.turn?.conversationId ?? null, event),
      flushReply: () => this.#flushReply(),
      managers: this.#managers,
      ...(this.#profileService === undefined ? {} : { profile: this.#profileService }),
      ...(this.#accountUsage === undefined ? {} : { accountUsage: this.#accountUsage }),
      ...(this.#tokenLoads === undefined ? {} : { tokenLoads: this.#tokenLoads }),
      ...(this.#delegationModelVerifier === undefined
        ? {}
        : { verifyDelegationModel: this.#delegationModelVerifier }),
      ...(this.#scheduler === undefined ? {} : { scheduler: this.#scheduler }),
      runtime: () => this.#runtimeFacts(),
      runnerModels: () => collectRunnerModelLines(this.#managers),
      modelSettingLines: () => this.#modelSettingLines(),
      runnerAnthropicRoutes: () => collectRunnerRouteLines(this.#managers),
      memoryCause: () => (this.#sdkSession.turn?.kind === 'distill' ? 'distill' : 'clone'),
      // 渡さないと `inbox_remove_many` は1件も消さずに断る
      dropQueuedInboxEvents: (ids) => this.dropQueuedInboxEvents(ids),
      // `CloneTurnNotices.situationFor` と同じ `#queuedInMemoryCount()` を経由する: 式を2箇所に書き写さない
      queuedInMemory: () => this.#queuedInMemoryCount(),
      // 写しの置き場はクローンの cwd の中にする: `Read` が追加の許可なしで開ける
      ...this.#attachmentCopiesDirEntry(),
      ...this.#attachmentLimitsEntry(),
      conversationId: () => this.#sdkSession.turn?.conversationId ?? undefined,
      // 人間のターンでは返信の宛先と同じ会話、内部ターンでは報告の委譲の起点（`Turn.originConversationId`。起点が複数にまたがる束では null で、無い）
      workConversationId: () => {
        const turn = this.#sdkSession.turn;
        return turn?.conversationId ?? turn?.originConversationId ?? undefined;
      },
      recentDenials: () => this.#denials.recentDenials(),
      // task に結び付けていない委譲は控えない（どの task にも一致しない）
      noteDelegationStarted: (taskId) => {
        if (taskId !== undefined) this.#turnReplies.delegated.add(taskId);
      },
      defaultDelegationTaskId: () => this.#defaultDelegationTaskId(),
      noteQuestionAsked: (conversationId) => {
        if (conversationId !== undefined) this.#turnReplies.asked.add(conversationId);
      },
      // 読んだ発言に加えて、回答のターンが答えた承認の task も運ぶ: 回答のターンの中で続けて問うても、元の task が答えを受けるまで閉じずに残るため
      currentTaskIds: () => [
        ...this.#turnReplies.readSignalIds,
        ...this.#turnReplies.answeredTaskIds,
      ],
      noteTaskSaid: (taskId) => {
        this.#turnReplies.said.add(taskId);
      },
      postToConversation: (conversationId, text, attachments) => {
        // 日誌へ書けた `task_say` だけがここへ来る（書けなければ呼ばれない）。自動 done の「返答」に数える
        if (!this.#turnReplies.replied.has(conversationId)) {
          this.#turnReplies.replied.set(conversationId, 'task_say');
        }
        if (text.length > 0) this.#emit(conversationId, { type: 'text', text });
        if (attachments !== undefined && attachments.length > 0) {
          this.#emit(conversationId, { type: 'attachments', attachments: [...attachments] });
        }
        this.#emit(conversationId, { type: 'done' });
      },
      replyAttachments: {
        current: () => this.#sdkSession.turn?.replyAttachments ?? [],
        add: (refs) => {
          const turn = this.#sdkSession.turn;
          if (turn === null || turn.conversationId === null) return;
          turn.replyAttachments.push(...refs);
          this.#emit(turn.conversationId, {
            type: 'attachments',
            attachments: refs.map((ref) => ({ ...ref })),
          });
        },
      },
    };
  }

  /** {@link CloneRuntimeFacts} を、いまの private フィールドから組み立てる。 */
  #runtimeFacts(): CloneRuntimeFacts {
    return {
      // 構築時に凍らせず呼ぶたびに解決する: `resolveBuildRevision` は実行時の環境変数まで見る（`revision.ts`）。buildTime も形を揃える
      revision: resolveBuildRevision(),
      buildTime: resolveBuildTime(),
      declaredModel: this.#model,
      modelOverridden: this.#modelSource !== 'default',
      modelEnvKey: CLONE_MODEL_ENV_KEY,
      modelSource: this.#modelSource,
      ...(this.#modelSettingsUnreadable === undefined
        ? {}
        : { modelSettingsUnreadable: this.#modelSettingsUnreadable }),
      sdkModel: this.#sdkModel,
      effort: this.#effort,
      requestedEffort: null,
      claudeCodeVersion: this.#claudeCodeVersion,
      apiKeySource: this.#apiKeySource,
      permissionMode: this.#observedPermissionMode,
      requestedPermissionMode: this.#permissionMode,
      mcpServers: this.#mcpServersInfo,
      sessionId: this.#sdkSession.sdkSessionId,
      resumedFrom: this.#sdkSession.resumedFrom,
      injectedMemoryChars: heuristicChars(this.#distillMemory.promptMemoryChars),
      systemPromptChars: heuristicChars(this.#distillMemory.systemPromptChars),
      lastContextUsage: this.#lastContextUsage,
      anthropicRoute: this.anthropicRoute(),
    };
  }

  /**
   * `#sdkModel` / `#effort` / `#lastContextUsage` を残さない: 開き直すと SDK の解決結果も窓の中身も変わるので、観測し直すまでは「まだ分からない」が正しい。
   */
  #forgetObservedFacts(): void {
    this.#sdkModel = null;
    this.#effort = null;
    this.#claudeCodeVersion = null;
    this.#apiKeySource = null;
    this.#observedPermissionMode = null;
    // `[]` ではなく `null` に戻す: 「まだ観測していない」であって「0本と観測した」ではなく、`[]` だと次の init まで「0本」と嘘をつく
    this.#mcpServersInfo = null;
    this.#pluginLoadInfo = null;
    this.#sdkSession.setSdkSessionId(null);
    this.#lastContextUsage = null;
  }

  // `typeof` で検査し、読めない形は `null` のままにする: 読み違えて投げると本セッションの起動そのものが壊れる。読めた配列だけが「0本」を名乗れる。
  #captureInitFacts(facts: AgentRuntimeFacts): void {
    this.#sdkSession.setSdkSessionId(facts.sessionId);
    this.#promptSnapshot.fillSessionId(facts.sessionId);
    this.#sdkModel = facts.model;
    this.#claudeCodeVersion = facts.agentVersion;
    this.#apiKeySource = facts.apiKeySource;
    this.#observedPermissionMode = facts.permissionMode;
    this.#mcpServersInfo = facts.mcpServers;
    // 読めなかった init では控えない（`null` に戻す）: 前の結果を、今回の結果として見せないため
    this.#pluginLoadInfo =
      facts.pluginLoad === null
        ? null
        : { at: new Date().toISOString(), pluginLoad: facts.pluginLoad };
  }

  /**
   * 人間が承認した Bash 許可に一致したコマンドだけ `allow` を返す。一致しなければ `deny` せず `continue` で、既存の確認フローへ委ねる。
   * - `Bash` 以外は素通りにする: 何でも通しうる門にしない。このフックは本セッションにしか配線しない（蒸留・マネージャー・作業者はこの許可を見ない）。
   * - 許可はキャッシュせず呼び出しのたびに引き直す: 「取り消しは次の呼び出しから効く」が崩れるため。
   * - `lastUsedAt` が書けなくても allow を止めない: 観測用の副作用で、一致した事実を覆さない。
   * - 一致しなかった呼び出しは `#rememberGrantMiss` で照合の結果（近い規則と外れた理由）を控え、拒否が来たらその行へ添える（#5431）。
   * - `allow` を返した呼び出しは `#denials.rememberAllowedByGrant` で控える: SDK が allow を分類器へ回して拒否することがあり、その拒否を `CloneDenialJournal#noteDenial` で見分けるため。`agentId` が読めれば同じ控えへ足す（`CloneDenialJournal#onSubagentStop` は欄が無い控えを拾わない）。
   */
  async #onPreToolUse(record: AgentPreToolRecord): Promise<AgentPreToolDecision> {
    if (record.toolName !== 'Bash') return { kind: 'continue' };

    const toolInput = record.toolInput as { command?: unknown } | null | undefined;
    const command = toolInput?.command;
    if (typeof command !== 'string') return { kind: 'continue' };

    const envDump = this.#inspectBashEnvDump(command);
    if (envDump !== undefined) return envDump;

    const grants = await this.#stores.permissionGrants.list();
    const now = new Date().toISOString();
    for (const grant of grants) {
      if (grant.revokedAt !== undefined) continue;
      if (!matchPermissionRule(grant.rule, command)) continue;
      // `put({ ...grant, lastUsedAt })` にしない: lost update になる。`markUsed` は排他区間で現在値を読み直すので、人間の `revoke` 割り込みでも取り消しが消えない
      // 判断は `list()` の写しでなく `markUsed` の結果に寄せる: 読んだ後に取り消されていたら `false` が返り、通さない
      // 店が例外を投げたときは閉じる側へ倒さず通す: 許可の層は境界でなく監査の層（`docs/architecture.md`「承認への回答と許可の記録 —— 境界ではなく監査の層」）。落ちたこと自体は `noteDroppedRecord` で跡に残す。例外と取り消しが同時の回に取り消し済みの許可が1回通りうる窓は受け入れている
      const usable = await this.#stores.permissionGrants.markUsed(grant.id, now).catch((error) => {
        noteDroppedRecord('許可を使った時刻（lastUsedAt）', `grant=${grant.id}`, error);
        return true;
      });
      if (!usable) continue;
      if (typeof record.toolUseId === 'string') {
        this.#denials.rememberAllowedByGrant(record.toolUseId, {
          grantId: grant.id,
          rule: grant.rule,
          ...(typeof record.agentId === 'string' ? { agentId: record.agentId } : {}),
        });
      }
      return {
        kind: 'allow',
        reason: `人間が承認した許可に一致した（${grant.rule}）`,
      };
    }
    this.#rememberGrantMiss(record.toolUseId, command, grants);
    return { kind: 'continue' };
  }

  /**
   * 許可に一致しなかった Bash の呼び出しの照合の結果を、拒否が来たときに添えるために控える（#5431）。
   * 拒否の合図（live）には入力が付かないので、外れた理由はここ（コマンドが見える唯一の時点）で決めるしかない。
   * - 生きている許可が無ければ控えない: 添える話が無く、許可を持たない器の拒否の行を変えないため
   * - 控えるのは規則・外れた理由の種類・先頭の語・文字数だけで、コマンド本文は持たない
   */
  #rememberGrantMiss(
    toolUseId: string | undefined,
    command: string,
    grants: readonly PermissionGrant[],
  ): void {
    if (typeof toolUseId !== 'string') return;
    const live = grants.filter((grant) => grant.revokedAt === undefined);
    if (live.length === 0) return;
    const headWord = commandHeadWord(command);
    const shape = { ...(headWord === undefined ? {} : { headWord }), chars: command.length };
    for (const grant of live) {
      const cause = explainPermissionRuleMiss(grant.rule, command);
      if (cause === undefined) continue;
      this.#denials.rememberGrantMiss(toolUseId, {
        kind: 'near',
        grantId: grant.id,
        rule: grant.rule,
        cause: describePermissionRuleMissCause(cause),
        ...shape,
      });
      return;
    }
    this.#denials.rememberGrantMiss(toolUseId, { kind: 'none', grants: live.length, ...shape });
  }

  /**
   * 環境変数の値を出す Bash（`bash-env-guard.ts`）を断る（#6866）。マネージャー・作業者の門（`runner-bash-guard.ts`）と同じ判定・同じ設定（`ALTEROID_BASH_ENV_GUARD`。プロファイルが優先）。
   * - 人間が承認した許可より先に見る: 許可は「この形のコマンドを確認なしで通してよい」という判断で、出力が会話の記録に平文で残ることまでは許していないため。開けたいなら歯を off にする
   * - 判定が投げたら（綴り違い）止めずに既存の流れへ委ねる: クローンの門には確認に上げる口が無く、deny に倒すと誰も開けられない形になるため。綴り違いは日誌へ1行残す
   * - クローンの system prompt には節を足さない: 毎ターン載るので、断られたときの理由の文で代わりの書き方を渡すだけにする
   */
  #inspectBashEnvDump(command: string): AgentPreToolDecision | undefined {
    let on: boolean;
    try {
      on = resolveEffectiveBashEnvGuard(this.#env, this.#profile?.env() ?? {}) === 'on';
    } catch (error) {
      noteDroppedRecord('環境変数の歯の設定', 'clone', error);
      return undefined;
    }
    if (!on) return undefined;
    const verdict = inspectBashEnvDump(command);
    if (!verdict.blocked) return undefined;
    void this.#journalSelf(
      'outbound',
      `${EXCHANGE_KIND_DECISION_PREFIX}Bash の呼び出しを弾いた（clone・形=${verdict.form}）。${verdict.reason}`,
    ).catch(() => undefined);
    return { kind: 'deny', reason: verdict.reason };
  }

  /**
   * 自前で日誌へ書く道具（`SELF_JOURNALING_CLONE_TOOLS`）だけを除く: 重ねて書くと日誌が自分の記録で埋まる。自作ツール全部を除かない（読む道具は何も書かず、「どちらで見たかは日誌に残す」から落ちる）。名簿の誤りは「誤って除く」ほうが監査の穴になるので、迷ったら除かない側（`TRACELESS_CLONE_TOOLS`）へ倒す。
   * 除外の前提が崩れる回: MCP の入力検証が落ちるとハンドラが一度も呼ばれず、SDK は成功扱いの `isError` 応答にするので、除外だけが効いて何も残らない。除外する前に検証落ちかを見て（`detectMcpInputValidationFailure`）、`CloneToolUseJournal`（`clone-tool-use-journal.ts`）の `#journalSelfJournalingToolValidationFailure` が `tool_use` として残す。
   * 例外を投げない: ツール実行の後続に影響しうる。
   */
  async #onPostToolUse(record: AgentToolAuditRecord): Promise<AgentContextOutcome> {
    const level = record.effortLevel;
    if (typeof level === 'string') this.#effort = level;
    this.#noteTranscriptPath(record.transcriptPath);
    // 決着したので控えから忘れる: `PreToolUse` は実行前にしか発火せず、成功した呼び出しに後から拒否は届かない
    if (typeof record.toolUseId === 'string') {
      this.#denials.settleAllowedByGrant(record.toolUseId);
    }

    await this.#toolUseJournal.journalToolUse(record, CLONE_ACTOR_ID);

    const workerLimit = await this.#workerLimitNotice(record.agentId);
    return workerLimit === null ? { kind: 'continue' } : { kind: 'addContext', text: workerLimit };
  }

  /**
   * 作業者だけが利用上限で落ちた事実を覚え、日誌へ1行残す（#4911。担当の層は `runner.ts` の `#recordWorkerLimit`、#4903）。
   * クローン自身の枠の印（`#usageBlocked`）・`usage_limited`・鍵の回転の契機にはしない: クローン本体は動けるため。原文は伏せ字を通す。
   */
  async #recordWorkerLimit(
    identities: readonly string[],
    label: string,
    raw: string,
  ): Promise<void> {
    const shown = redactErrorText(raw, this.#env);
    if (!this.#workerLimitNotices.record(identities, label, shown, Date.now())) return;
    await this.#journalSelf(
      'outbound',
      `${EXCHANGE_KIND_DECISION_PREFIX}作業者（${label}）だけが利用上限で落ちた。クローンは動けるので、枠の印も鍵の回転も起こしていない。` +
        `次の道具の結果に知らせを添える（原文: ${shown.trim().slice(0, 300)}）`,
    );
  }

  /** 作業者が上限で落ちていれば知らせの段落を返す。相手（クローン本人・作業者ごと）に10分に1回まで。クローン本人に添えた回は日誌にも1行残す。投げたときは何も添えない。 */
  async #workerLimitNotice(agentId: string | undefined): Promise<string | null> {
    try {
      const notice = this.#workerLimitNotices.next(
        agentId ?? 'clone',
        agentId === undefined,
        Date.now(),
      );
      if (notice !== null && agentId === undefined) {
        await this.#journalSelf(
          'outbound',
          `${EXCHANGE_KIND_DECISION_PREFIX}作業者が利用上限で落ちている（${String(notice.count)} 体）ので、` +
            'この道具の結果に「戻るまで作業者を立て直しても同じく落ちうる」という知らせを添えた（止める指示ではない）。',
        );
      }
      return notice?.text ?? null;
    } catch {
      return null;
    }
  }

  /** 本セッションと同じ関数を通す: 片方だけ記録が無いと、蒸留のターンで何をしたかがどこにも残らない。effort はここで拾わない: 別セッションの値を本セッションの観測として持つと嘘になる。 */
  async #onDistillToolUse(record: AgentToolAuditRecord): Promise<void> {
    await this.#toolUseJournal.journalToolUse(record, CLONE_DISTILL_ACTOR_ID);
  }

  /** `effort` と `transcript_path` もここで拾う: `#onPostToolUse` と排他なので、拾わないと失敗した回の後、次に成功するまで古いまま取り残される。 */
  async #onPostToolUseFailure(record: AgentToolAuditFailureRecord): Promise<void> {
    const level = record.effortLevel;
    if (typeof level === 'string') this.#effort = level;
    this.#noteTranscriptPath(record.transcriptPath);
    if (typeof record.toolUseId === 'string') {
      this.#denials.settleAllowedByGrant(record.toolUseId);
    }

    await this.#toolUseJournal.journalToolUseFailure(record, CLONE_ACTOR_ID);
  }

  // 成功側（`#onDistillToolUse`）と揃えて失敗も残す: 片方だけ記録が無いと、蒸留が `memory_write` に失敗したことが静かに落ちる。
  async #onDistillToolUseFailure(record: AgentToolAuditFailureRecord): Promise<void> {
    await this.#toolUseJournal.journalToolUseFailure(record, CLONE_DISTILL_ACTOR_ID);
  }

  /**
   * クローンの SDK 子プロセスへ渡す env。
   * 記憶ストアの鍵は落とさない: 記憶の持ち主であるクローンから取り上げるとデグレードになるため（マネージャーとは逆）。
   * 落とすのは `#withheldEnvKeys`（ログイン基盤の鍵）だけ。
   */
  #childEnv(): NodeJS.ProcessEnv {
    // 鍵は呼ばれるたびに読み直す: `#childEnvBase` は構築時のスナップショットで、後から差し替えた鍵が届かなくなるため。
    // 重ね順は runner.ts と揃える（env → 正本 → 鍵 → プロファイル）: 層ごとに違うと片方にだけ回る鍵が生まれるため。
    // 身元の捕捉は本セッションを組むここ以外でしない: 世代の照合が素通しになる。
    this.#sdkSession.captureSessionTokenIdentity(this.#tokenIdentity?.());
    return this.#childEnvWithoutIdentityCapture();
  }

  /**
   * 生ログを写す口と蒸留の入力で使う伏せ字（`secret-value-redaction.ts`）。呼ぶたびに作る: 鍵の回転・プロファイルの書き換えの後は、子が今持っている値で伏せるため。
   * `#childEnv()` を呼ばない: 世代の照合に使う身元を捕まえてしまうため。子の env が組めなかったら器の env で伏せる（投げて生ログの写しごと落とさない）
   */
  #secretValueRedactor(): SecretValueRedactor {
    let env: NodeJS.ProcessEnv;
    try {
      env = this.#childEnvWithoutIdentityCapture();
    } catch {
      env = this.#env;
    }
    let vault: Record<string, string>;
    try {
      vault = { ...this.#vaultCredentialOverlay(), ...(this.#credentials?.() ?? {}) };
    } catch {
      vault = {};
    }
    return createSecretValueRedactor({ env, alwaysSecret: vault });
  }

  /** 蒸留のセッションは `#childEnv()` ではなくこちらを使う: 走行中の本セッションの鍵の身元を、回した後の鍵で上書きしてしまうため（#4880）。 */
  #childEnvWithoutIdentityCapture(): NodeJS.ProcessEnv {
    const env = this.#layeredChildEnv();
    // 伏せるのは最後（正本やプロファイルが同じ名前を重ねても生き残らせない）。`this.#env` 自体は動かさない: daemon は OAuth の交換にこの鍵を使い続ける。
    for (const key of this.#withheldEnvKeys) delete env[key];
    return env;
  }

  /** セッションを起こさない読みでは `#childEnv()` を呼ばない: 世代の照合に使う身元を捕まえてしまうため。 */
  #layeredChildEnv(): NodeJS.ProcessEnv {
    let env: NodeJS.ProcessEnv = {};
    for (const layer of this.#childEnvLayers()) env = { ...env, ...layer.env };
    return env;
  }

  // 重ね順をここ1か所に置く: 接続先の検査（`anthropicRoute()`）と実際の env が別々に書かれると、表示が実際とずれるため
  #childEnvLayers(): AnthropicRouteLayer[] {
    return [
      { source: '器', env: this.#childEnvBase },
      { source: '正本', env: this.#vaultCredentialOverlay() },
      { source: '鍵のプール', env: this.#credentials?.() ?? {} },
      { source: 'プロファイル', env: this.#profile?.env() ?? {} },
    ];
  }

  /** `#childEnv()` ではなくこちらの重ねを読む: セッションを起こさない読みで身元を捕まえないため。 */
  anthropicRoute(): string[] {
    return describeAnthropicRoute(inspectAnthropicRoute(this.#childEnvLayers()));
  }

  toolSearchRoute(): string {
    return describeToolSearch(inspectToolSearch(this.#childEnvLayers()));
  }

  /**
   * 正本を、マネージャー側と同じ1本の解決（`resolveCredentialRows`）へ通してから重ねる。
   * `#childEnv()` は同期なので、非同期の読み出しではなく同期の写し（`vaultSnapshot()`）を覗く。
   * `this.#env` の `GH_TOKEN` 等は土台にしない: 起動時に正本から書き写された値だったため。
   */
  #vaultCredentialOverlay(): Record<string, string> {
    const rows = this.#credentialService?.vaultSnapshot() ?? [];
    const resolved = resolveCredentialRows(rows, 'clone');
    return Object.fromEntries(resolved.map((row) => [row.name, row.value]));
  }

  /** 投げ直さない: 回し手が落ちたことで「上限に当たった」の報告を置き換えないため。 */
  async #observeForTokenRotation(
    observation: Omit<TokenRotatorObservation, 'observedBy'>,
  ): Promise<void> {
    if (this.#onUsageObservation === undefined) return;
    try {
      await this.#onUsageObservation({
        ...observation,
        // クローンのモデルを載せる: 系列だけの上限（Fable だけ・Opus だけ）の見分けと、成功で消す系列の特定に要るため
        model: this.#model,
        ...(this.#sdkSession.sessionTokenIdentity === undefined
          ? {}
          : { observedBy: this.#sdkSession.sessionTokenIdentity }),
      });
    } catch (error) {
      // 黙って握り潰さない: 跡は残すが、ターンは続ける。
      noteDroppedRecord('認証トークンの切替', 'clone', error);
    }
  }

  /** 蒸留は生存条件であり、後回しにしない: ここで記憶へ移し損ねたものは compaction のたびに人格の一部として失われる。 */
  async #onPreCompact(record: AgentPreCompactRecord): Promise<void> {
    const { sessionId, transcriptPath, signal } = record;

    // 退避や蒸留の try より前に印を立てる: あちらが落ちても索引の載せ直しは行われなければならないため。
    this.#distillMemory.armMemoryIndexRefresh();

    if (typeof transcriptPath !== 'string' || transcriptPath.length === 0) {
      return;
    }

    // 退避と蒸留を別の `try` に割る: 生ログが伸びて `readFile` が落ちたとき、蒸留まで道連れに止めないため。
    let archiveId: string | null = null;
    try {
      // 画像の中身と子が持つ秘密の値は archive へ渡さない: 保持期限後も消えない生ログになるため
      // キーの順は伏せた後に揃える（`transcript-canonical-lines.ts`）: resume で書き出し直された生ログでも前の退避と先頭が合い、畳み込みの鎖が切れないため
      const transcript = await canonicalizeTranscriptLinesYielding(
        this.#secretValueRedactor().redactText(
          await redactImagesInTranscriptYielding(await readFile(transcriptPath, 'utf8')),
        ),
      );
      const write = await this.#stores.archive.archive(sessionId ?? 'clone', transcript);
      archiveId = write.id;
      // diverged / unknown のときだけ日誌へ書く。`#journal` は自分で失敗を握るので、退避の成功を道連れにしない。
      const continuityText = describeArchiveContinuityForJournal({
        caller: 'PreCompact の退避',
        sessionId: sessionId ?? 'clone',
        continuity: write.continuity,
        comparedTo: write.comparedTo,
        bodyChars: transcript.length,
      });
      if (continuityText !== null) {
        await this.#journalSelf('outbound', `${EXCHANGE_KIND_RECOVERY_PREFIX}${continuityText}`);
      }
    } catch (error) {
      // これはクローンの判断ではなくシステムの失敗なので、判断として記録しない
      await this.#journalSelf(
        'outbound',
        `${EXCHANGE_KIND_FAILURE_PREFIX}PreCompact の退避に失敗した: ${reasonOf(error)}`,
      );
    }

    // 中断の合図は蒸留にだけ掛ける: 退避は中断で飛ばさない。
    if (signal?.aborted === true) return;

    try {
      await this.#distillFromTranscript(tailOf(await readTranscriptTail(transcriptPath)));
    } catch (error) {
      await this.#journalSelf(
        'outbound',
        `${EXCHANGE_KIND_FAILURE_PREFIX}PreCompact の蒸留に失敗した: ${reasonOf(error)}` +
          (archiveId !== null
            ? '（compaction の前の生ログの退避を墓標に残した。鍵が回った・枠が解けた・起動の契機で拾い直す）'
            : '（⚠️ 退避も失敗しているので墓標を指せず、この区間は記憶へ移せていない）'),
      );
      // 墓標は退避の id で指す（#4884）: 退避は compaction の前の生ログの全体の写しで、拾い直しは既存の `CloneGraves#pickUpTranscriptGrave` が末尾から蒸留する。
      // 区間を別に持たない: 墓標は `archiveId` 1つで1区間を指し、`archiveId` が「どの時点の生ログか」をそのまま表すため。成功した回は立てない（この `catch` の中だけ）
      const id = archiveId;
      if (id !== null) {
        if (await this.#graves.addTranscriptGrave(id)) {
          await this.#journal({
            type: 'decision',
            decision: `PreCompact の蒸留を墓標へ回した: ${id}`,
            grounds:
              'compaction で会話が要約に潰れるため、その前の区間は生ログの退避でしか残らない。' +
              '蒸留が枠で落ちたので、記憶へ移すのを拾い直しへ委ねる（#4884）',
          });
        }
      }
    }
  }

  /** 走行中のセッションは compaction 中なので、蒸留は別の短命セッションで行う。 */
  async #distillFromTranscript(
    transcriptTail: string,
    // 入力の行を書かないのは、同じ墓標の失敗が上限を超えた拾い直しだけ（#4752）。他の呼び出し元は書く
    // `onQuotaFailure` は枠で落ちたときに、観測（`#observeDistillQuota`）の `await` より前に、この蒸留を組んだ時点の鍵を渡して呼ぶ（#4898）:
    // 観測の中から鍵の契機（`CloneGraves#retryFor`）が来ても、拾い直し側が「同じ鍵では撃ち直さない」を判れるようにするため
    options: {
      journalInput?: boolean;
      onQuotaFailure?: (tokenKey: string | undefined) => void;
    } = {},
  ): Promise<void> {
    // 子が持つ秘密の値を伏せてから蒸留へ渡す: 生ログの末尾は蒸留のセッションへの入力になり、入力の行（`journalInput`）と記憶へ写りうるため。
    // 呼び手は PreCompact と墓標の拾い直しの2つで、どちらもここを通るのでここで1回掛ける
    transcriptTail = this.#secretValueRedactor().redactText(transcriptTail);
    // 持たない駆動役では投げる: 黙って返すと、蒸留していないのに成功として扱われるため。
    const driver = this.#driver;
    const distill = driver.distill?.bind(driver);
    if (distill === undefined) {
      throw new Error(`この駆動役（${driver.providerId}）は蒸留のサイドクエリを持たない`);
    }
    // 載せ直しの控え（`#memoryOnRecord`）は触らない: 別の短命セッションなので、触ると本セッションの差分が消える。
    const memory = renderMemoryDocuments(await this.#stores.persona.documents());

    if (options.journalInput !== false) {
      await this.#journal(turnInputEntry({ type: 'pre_compact_distill', transcriptTail }));
    }

    const prompt = [
      buildDistillPrompt('pre_compact'),
      '',
      '以下は、要約に潰される直前の会話の末尾である（生ログの JSONL を「発言者: テキスト」の行に整形してある。' +
        'tool_use・tool_result は先頭だけ。整形できなかった行は生のまま。全文は退避に残っている）。',
      '',
      transcriptTail,
    ].join('\n');

    // 本セッションと同じ連携を渡す: 片方だけに見えると人格の書き手だけが別の手を持つ。
    const externalMcpServers = await this.#externalMcpServers();
    const plugins = await this.#plugins();
    // 蒸留のターンにも本セッションと同じ道具と観測値を、`#cloneToolsFor` 経由で渡す: 欠けるとここだけ自分のことが分からないクローンになる。
    // `await` はここまでで済ませる（ここから下の `distill({...})` までは同期）: 身元を `distill` の env（下の `#childEnvWithoutIdentityCapture()`）と同じ瞬間に読むため
    const tools = this.#cloneToolsFor({
      stores: this.#stores,
      emit: () => undefined,
      ...(this.#profileService === undefined ? {} : { profile: this.#profileService }),
      ...(this.#accountUsage === undefined ? {} : { accountUsage: this.#accountUsage }),
      ...(this.#tokenLoads === undefined ? {} : { tokenLoads: this.#tokenLoads }),
      ...(this.#scheduler === undefined ? {} : { scheduler: this.#scheduler }),
      runtime: () => this.#runtimeFacts(),
      // 削らない: 既定の `'clone'` に落ち、蒸留が書いた記憶なのに `cause: 'clone'` と名乗る。
      memoryCause: () => 'distill',
      // 蒸留にも渡す: 渡さないと「蒸留のターンだけ消せない」という層ごとの能力差になる。
      dropQueuedInboxEvents: (ids) => this.dropQueuedInboxEvents(ids),
      queuedInMemory: () => this.#queuedInMemoryCount(),
      ...this.#attachmentCopiesDirEntry(),
      ...this.#attachmentLimitsEntry(),
      // 省略しない: `ToolContext.conversationId` が必須で、省くと `createCloneTools` が throw する。
      conversationId: () => undefined,
      recentDenials: () => this.#denials.recentDenials(),
    });
    // 蒸留が使う鍵の身元（観測用。env には触れない）。鍵が回ったとき env と身元がずれないよう、`distill` の組み立てと同じ同期区間で読む
    const identity = this.#tokenIdentity?.();
    // 蒸留ごとの値として持つ（`#graveFailedTokenKey` へは枠で落ちたときに `onQuotaFailure` で渡す）: 共有の欄へ先に書くと、別の蒸留や、書く前に投げた失敗が古い鍵を拾う（#4898）
    const tokenKey = this.#currentTokenKey();
    const observeQuota = async (notice: UsageLimitNotice): Promise<void> => {
      options.onQuotaFailure?.(tokenKey);
      await this.#observeDistillQuota(notice, identity);
    };
    const side = distill({
      prompt,
      model: this.#model,
      permissionMode: this.#permissionMode,
      tools,
      externalMcpServers,
      plugins,
      systemPrompt: buildCloneSystemPrompt({
        memory,
        ...(this.#selfWithModel() === undefined ? {} : { self: this.#selfWithModel() }),
      }),
      // 身元を捕まえない組み立て（#4880。この行は変えていない）: 本セッションが走っている間に鍵が回っても、本セッションの身元を新しい鍵で上書きしないため。
      env: this.#childEnvWithoutIdentityCapture(),
      ...(this.#cwd === undefined ? {} : { cwd: this.#cwd }),
      onPostToolUse: (input) => this.#onDistillToolUse(input),
      // 足す: 蒸留は `memory_write` を叩く経路で、失敗を記録しないと「記憶が書かれなかった」が静かに落ちる。
      onPostToolUseFailure: (input) => this.#onDistillToolUseFailure(input),
    });

    try {
      for await (const ended of side) {
        // `#apply` は通さない: `site`（`distill`）も累積の数え方（`oneshot`）も本セッションと違い、同じ反応をさせてはいけない。
        if (ended.type !== 'turn_ended') continue;
        // `result` を読み捨てない: 要約のたびに払う蒸留の費用の唯一の観測点。別の `query()` 呼び出しなので累積は1回で閉じており
        // （SDK: 「during this query() call」）[sdk-verbatim SDKResultSuccess.modelUsage]、基準は持たせない。要約そのものの費用は本セッションの `modelUsage` に混ざって分離できない。
        await this.#usage.recordUsage(ended.usage, 'distill', 'oneshot');
        // 成功の判定は `succeeded`: `#runTurn` を通らないので `TurnOutcome` が無く、成否はターンの終わりからしか取れない。
        // 失敗は投げる（#4705）: 枠切れ・実行中の失敗は例外ではなく `succeeded: false` で届く。呼び手は「投げなければ成功」と読み、墓標を立てない・下ろすため
        if (!ended.succeeded) {
          const notice = quotaNoticeOfEnded(ended);
          if (notice !== undefined) await observeQuota(notice);
          throw new Error('蒸留のターンが成功で終わらなかった（枠切れ・実行中の失敗など）');
        }
        await this.#journal(distillSucceededEntry('pre_compact'));
        return;
      }
    } catch (error) {
      // 例外で来た枠切れ（429）もここで観測へ上げる。`succeeded: false` で来た分は上で上げて、同じ Error を投げているのでここでは数えない
      const notice = quotaNoticeOfError(error);
      if (notice !== undefined) await observeQuota(notice);
      throw error;
    }
    throw new Error('蒸留のターンが終わりを告げないまま閉じた');
  }

  /**
   * 蒸留のサイドセッションが枠で落ちたことを、回し手へ観測として上げる（#4884）。
   * `observedBy` は蒸留が走った鍵の身元（組み立てた時点で控えたもの）で、本セッションの身元（`#sessionTokenIdentity`）ではない:
   * 本セッションは別の鍵のことがあり、蒸留の失敗で本セッションの鍵を回すことになる（#4880）。身元が取れないなら上げない:
   * 誰の鍵か分からない観測は、無関係な鍵を回しうるため。`#usageBlocked` は立てない（本セッションは枠に当たっていない）。
   */
  async #observeDistillQuota(
    notice: UsageLimitNotice,
    identity: { tokenId: string; generation: number; fingerprint?: string } | undefined,
  ): Promise<void> {
    if (this.#onUsageObservation === undefined || identity === undefined) return;
    try {
      await this.#onUsageObservation({ notice, observedBy: identity, model: this.#model });
    } catch (error) {
      noteDroppedRecord('認証トークンの切替（蒸留）', 'clone', error);
    }
  }

  /**
   * ターンの境界の文脈占有を、SDK の control channel から1回だけ聞く。
   * 投げない: 失敗は `error` 付きの値で返し、呼び出し元はここで例外を待ち受けない。
   * 理由は `describeProbeError` 経由でしか運ばない: 秘密を漏らさないため。
   */
  async #observeContextUsage(): Promise<ContextUsageObservation | undefined> {
    const q = this.#sdkSession.query;
    if (q === null) return undefined;
    const startedAt = Date.now();
    try {
      const usage = await contextUsageWithin(q.contextUsage(), this.#contextUsageTimeoutMs);
      // 追加の SDK 呼び出しはしない: 既に聞いた答えの生の値を控えるだけ。差し替わった後のセッションの欄を、前のセッションの値で上書きしない
      if (this.#sdkSession.query === q) {
        this.#promptSnapshot.recordContextUsage(usage, new Date().toISOString());
      }
      // 写し方は `contextUsageObservationOf` に1つだけ置く: 担当の層（`runner.ts`）と同じ形で残すため
      return contextUsageObservationOf(usage, startedAt);
    } catch (error) {
      const failed = failedContextUsageObservation(error, startedAt);
      // 理由は日誌に載せるのと同じ（`describeProbeError` を通した）文字列。古い成功値は置き換わる
      if (this.#sdkSession.query === q) {
        this.#promptSnapshot.recordContextUsageFailure(
          failed.error ?? '理由不明',
          new Date().toISOString(),
        );
      }
      return failed;
    }
  }

  /**
   * 本セッションが実際に焼いたプロンプトと、直近のターン境界の文脈占有の生の値（読み取り専用・凍結済み）。口（HTTP・CLI）はまだ無い。
   * 日誌・ファイルには書かない: メモリ上だけで、再起動後は次のセッションが始まるまで空。
   */
  promptSnapshot(): ClonePromptSnapshot {
    return this.#promptSnapshot.snapshot();
  }

  /**
   * ターンの終わりの文脈占有の観測を、`done` を待たせずに後ろで走らせる（鎖の末尾へ積む）。観測の回数も `context_usage` の行も変えない。
   * 直列にする: 前のターンの観測が10sの期限に当たっている間に次のターンの観測を重ねると、control channel へ要求が溜まるため。
   * 投げない: 失敗は握って跡を残し、末尾の Promise は拒否されない（unhandled rejection を出さない）。
   * `q` はターンの終わりの時点のセッション: 鎖が回ってきたときに差し替わっていたら聞かない（死んだ・別のセッションへ聞いて、偽の失敗の行を書かないため）。
   */
  #scheduleContextUsageObservation(job: {
    q: AgentCloneSession | null;
    sessionId: string | null;
    succeeded: boolean;
    usage: AgentTurnUsage | undefined;
    firstTurnEligible: boolean;
  }): void {
    // 閉じかけなら積まない: 誰にも待たれない観測が `closeQuery()` の後に走り、偽の失敗の行を書くため
    if (this.#contextUsageClosed) return;
    this.#contextUsagePending += 1;
    this.#contextUsageChain = this.#contextUsageChain
      .then(async () => {
        if (job.q === null || this.#sdkSession.query !== job.q) return;
        const contextUsage = await this.#observeContextUsage();
        // 差し替わった後のセッションの欄を、前のセッションの値で上書きしない（`#forgetObservedFacts` が戻した `null` を守る）
        if (this.#sdkSession.query === job.q) this.#lastContextUsage = contextUsage ?? null;

        // `turn_usage` に相乗りさせない: `#usage.recordUsage` は失敗したターン（`usage === undefined`）で早期 return し、文脈占有が残らなくなるため。
        if (contextUsage !== undefined) {
          await this.#journal({
            type: 'context_usage',
            layer: 'clone',
            site: 'session',
            managerId: CLONE_ACTOR_ID,
            ...(job.sessionId === null ? {} : { sessionId: job.sessionId }),
            turnSucceeded: job.succeeded,
            contextUsage,
          });
        }
        await this.#noteFirstTurnToolSearch(contextUsage, job.usage, job.firstTurnEligible);
      })
      .catch((error: unknown) => {
        noteDroppedRecord('ターンの終わりの文脈占有の観測', 'clone', error);
      })
      .finally(() => {
        this.#contextUsagePending -= 1;
      });
  }

  /** 積んだ観測がすべて終わるまで待つ。待つ間に積まれた分も待つ。投げない（鎖の末尾は拒否されない）。 */
  async #whenContextUsageIdle(): Promise<void> {
    for (let tail = this.#contextUsageChain; ; tail = this.#contextUsageChain) {
      await tail;
      if (tail === this.#contextUsageChain) return;
    }
  }

  /**
   * `stop()` が閉じる前の最後の待ち。`#whenContextUsageIdle` と同じ待ちに、待ちを抜ける同じ同期の区間で「閉じかけ」の印を立てる。
   * 待ちの後に別に立てない: 抜けてから立てるまでの間に `turn_ended` が届くと、積んだ観測を誰も待たない。
   */
  async #closeContextUsage(): Promise<void> {
    for (let tail = this.#contextUsageChain; ; tail = this.#contextUsageChain) {
      await tail;
      if (tail === this.#contextUsageChain) {
        this.#contextUsageClosed = true;
        return;
      }
    }
  }

  /**
   * 起動後の最初の本セッションのターンの終わりで、ToolSearch が実際に効いたかを1回だけ渡す（#4921。起動時の見込みは #4269）。
   * 蒸留のターンは数えない（本セッションの最初のターンではなく、文脈も別）。投げない: 観測であって仕事ではなく、ターンの終わりを止めないため。
   */
  async #noteFirstTurnToolSearch(
    contextUsage: ContextUsageObservation | undefined,
    usage: AgentTurnUsage | undefined,
    eligible: boolean,
  ): Promise<void> {
    if (this.#firstTurnToolSearchSettled) return;
    // #4926: 蒸留のターン・失敗したターン（枠・拒否・result の失敗）と文脈が取れなかった回では印を立てず、次の成功したターンへ回す
    // `eligible` はターンの終わりの時点で決めた値（観測は `done` の後ろで走り、そのとき `#sdkSession.turn` はもう次のターンかもしれない）
    if (!eligible) return;
    if (contextUsage === undefined || contextUsage.error !== undefined) return;
    this.#firstTurnToolSearchSettled = true;
    if (this.#onFirstTurnToolSearch === undefined) return;
    try {
      await this.#onFirstTurnToolSearch(describeFirstTurnToolSearch(contextUsage, usage));
    } catch (error) {
      noteDroppedRecord('ToolSearch の最初のターンの観測', 'clone', error);
    }
  }

  async #read(q: AgentCloneSession): Promise<void> {
    let failure: { readonly error: unknown } | null = null;

    try {
      await q.readEvents((event) => this.#apply(event));
    } catch (error) {
      failure = { error };

      // init すら来ずに落ちたなら resume 素材が腐っている。捨てて作り直す。
      // 同一性はセッションではなく記憶に宿るので、捨てて困るものは無い。
      if (
        !this.#sdkSession.stopped &&
        !this.#sdkSession.sawInit &&
        this.#sdkSession.resumedFrom !== null
      ) {
        // 捨てる前に墓標を立てる: 捨てた後だと、立てる前にプロセスが死んだ回で id がどこにも残らない。
        await this.#graves.noteLostSession(this.#sdkSession.resumedFrom);
        // 投げない: 失敗の報告そのものが失敗するため。跡は残す。
        await this.#stores.sessions.setCloneSessionId(null).catch((error: unknown) => {
          noteDroppedRecord('resume 素材の破棄', 'clone', error);
        });
      }
    } finally {
      // CLI のプロセスが終わった: そのターンも終わっている（#6919 の案A。runner の `#read` と同じ判定）。`clearQuery` より前に外す: 次のプロセスはその後にしか開かないため
      this.#owedWake.noteProcessEnded();
      if (!this.#sdkSession.stopped) {
        // 作り直しのために入力を閉じたセッションなら、立っているターンは次のセッションを待っている次のターンなので、失敗にも解決にもしない（`#ensureQuery` が `clearQuery()` を待っている）
        const endedForRecycle = this.#sdkSession.inputEndedForRecycle;
        // result を伴わずに終わってもターンを取り残さない（取り残すと受信箱ごと止まる）
        const turn = this.#sdkSession.turn;
        if (turn && !endedForRecycle) {
          await this.#reportFailure(
            turn.conversationId,
            failure ?? 'クローンのセッションが終了した',
          );
        }
        if (!endedForRecycle) this.#finishTurn();
        // `#query` を捨てる前に累積を読む（`#usage.flushSessionUsage`）: 捨ててから読んでも何も取れない。
        await this.#usage.flushSessionUsage();
        this.#sdkSession.clearQuery();
        // 空にしておかない: 前のセッションで見せた分を「もう見せた」と数えたまま新しいシステムプロンプトを組むことになる。
        this.#distillMemory.forgetMemory();
        await this.#salvageAfterSessionEnd();
      }
    }
  }

  /**
   * セッションが終わった後の退避（`#read` の `finally` の最後の塊を出した）。`clearQuery`・`forgetMemory` の後に、印を 2 つ読んで下ろし、文脈窓の畳み・開き直しの退避をする。
   * 呼び出し側は `#read` の最後の文で `await` する。切り出す前に比べて、`#read` の完了だけが 1 周遅れる（途中の各点の周回数は変わらない）。
   * `#read` の完了を待つのは `Clone#stop`（`reader?.catch`）だけで、`#ensureQuery` は待たず `whenQueryCleared()` を待つ（`clone-read-salvage-pin.test.ts`）。
   */
  async #salvageAfterSessionEnd(): Promise<void> {
    // `clearQuery` より後に退避する: `#read` は `#ensureQuery` から待たれずに走っており、先に待つと次のターンが畳んだはずのセッションへ入る。
    // 印を先に下ろす: 下ろさずに `await` すると、その間に届いた失敗がもう一度畳もうとする。
    // 両方の印が立っていれば文脈窓の挙動（蒸留する・文言も文脈窓）を優先する。
    const foldedForContextWindow = this.#sdkSession.takeContextWindowRecycle();
    const reopenRequest = this.#sdkSession.takeReopen();
    if (foldedForContextWindow) {
      await this.#graves.salvageTranscript();
    } else if (reopenRequest !== null) {
      // 退避の間に次のセッションが init しうるので、古い id は退避の前に控える。
      const previousSessionId = this.#sdkSession.sdkSessionId;
      const archived = await this.#graves.salvageTranscript({
        why: 'reopen',
        distill: reopenRequest.distill,
      });
      this.#distillMemory.recordReopenArchive(archived);
      // ここでも日誌へ残す: 退避中に次のセッションが init すると、init の行は「まだ終わっていない」としか書けず archive id が残らない。
      await this.#journalSelf(
        'outbound',
        `${EXCHANGE_KIND_DECISION_PREFIX}開き直す前の生ログ（古い session id: ` +
          `${previousSessionId ?? '不明'}）: ${describeReopenArchive(archived)}`,
      );
    }
    if (foldedForContextWindow && reopenRequest !== null) {
      // 文脈窓の畳みが先に退避した。開き直しの断りには退避先を載せられないので「無い」と言う。
      this.#distillMemory.recordReopenArchive({ kind: 'none' });
    }
  }

  /** 中立イベント1件へ反応する。反応は層ごとに違うので、マネージャー層の `#apply` と共通化しない。 */
  async #apply(event: AgentEvent): Promise<void> {
    switch (event.type) {
      case 'session_started': {
        return this.#applySessionStarted(event);
      }

      case 'permission_denied': {
        // 捨てない: 止められたことが日誌に出ないと「静かになった」と「起きていない」が区別できない。
        await this.#denials.noteDenial(event.denial, 'live');
        return;
      }

      case 'usage_notice': {
        // 上限の文言は API エラーとしては来ないので、通知・情報メッセージの本文を見る。
        await this.#noteUsageNotice(
          event.notice,
          this.#sdkSession.turn?.conversationId ?? null,
          'text',
        );
        return;
      }

      case 'rate_limit': {
        return this.#applyRateLimit(event);
      }

      // クローン層では見ない: 再試行の合図は担当（runner）の落ちた理由の手がかりとして足したもので、クローンのターンの失敗は `turn_ended` の構造化した欄で読むため
      case 'request_retry':
        return;

      case 'text_delta': {
        const turn = this.#sdkSession.turn;
        if (turn) {
          turn.streamed = true;
          appendReply(turn, event.text);
          if (event.text !== '') turn.timer?.responded('text');
        }
        this.#emit(turn?.conversationId ?? null, { type: 'text', text: event.text });
        return;
      }

      case 'assistant_message': {
        return this.#applyAssistantMessage(event);
      }

      // `tool_result` を含むときだけ `thinking` にする: 人間の発言のエコーや replay を「考え始めた」と読み違えないため。
      case 'tool_result': {
        this.#sdkSession.turn?.timer?.toolEnded(event.toolUseIds ?? []);
        this.#emit(this.#sdkSession.turn?.conversationId ?? null, { type: 'thinking' });
        return;
      }

      // 要約の始まり（#5086）。終わりは下の `compaction`
      case 'compaction_started': {
        this.#sdkSession.turn?.timer?.compactionStarted();
        return;
      }

      // 照合の鍵（`AgentUserInput.id`）を付けるのは runner の担当だけで、クローンは入力に id を付けない
      case 'input_taken':
        return;

      case 'compaction': {
        return this.#applyCompaction(event);
      }

      case 'refusal': {
        return this.#applyRefusal(event);
      }

      case 'turn_ended': {
        return this.#applyTurnEnded(event);
      }

      // 報告・会話への反応を足さない: 背景処理（`background_tasks`）で報告を出す・握り潰す・起こすのはマネージャー層（`runner.ts`）で、
      // この層ではしないと決めてある。クローンのターンは人間が読む面で、報告を握り潰す判断が別に要る。
      // 例外は2つ: `delegation_notified` の失敗通知で作業者が上限で落ちた事実を覚え、次の道具の結果へ添える（#4911）。
      // そして入力を閉じる時機（`#inputStream`）のために、背景処理の完了で CLI が起こすはずのターンを数える（`#owedWake`。#6917）。
      case 'delegation_notified': {
        return this.#applyDelegationNotified(event);
      }

      case 'delegation_started':
        return;

      case 'background_tasks': {
        this.#owedWake.noteLiveSet(event.tasks);
        // 閉じるのを背景処理が止めているなら、一覧が変わった所で読み手に判定し直させる: 一覧の変化は入力を伴わず、誰も起こさないため（#6924）
        if (
          this.#sdkSession.wantsTokenRecycle ||
          this.#sdkSession.wantsContextWindowRecycle ||
          this.#sdkSession.wantsReopen
        ) {
          this.#sdkSession.wakeInput();
        }
        return;
      }

      // 既定で無視へ倒さない: provider が名乗り始めた事実が黙って網の外へ出る。枝が増えたらここが型で落ちる。
      default: {
        const unread: never = event;
        void unread;
        return;
      }
    }
  }

  /** SDK `compaction` の1件を処理する（`#apply` が振り分ける）。 */
  async #applyCompaction(event: Extract<AgentEvent, { type: 'compaction' }>): Promise<void> {
    this.#sdkSession.turn?.timer?.compactionEnded();
    // ターンの外で届いた分は捨てる: 対応する `turn_usage` の行が無く、持ち帰る先が無いため。
    this.#sdkSession.turn?.compactions.push({
      trigger: event.trigger,
      preTokens: event.preTokens,
      ...(event.postTokens === undefined ? {} : { postTokens: event.postTokens }),
    });
    return;
  }

  /** SDK `refusal` の1件を処理する（`#apply` が振り分ける）。 */
  async #applyRefusal(event: Extract<AgentEvent, { type: 'refusal' }>): Promise<void> {
    const turn = this.#sdkSession.turn;
    if (turn !== null) {
      turn.refusal = { category: event.category ?? turn.refusal?.category ?? null };
    }
    if (event.fellBack) {
      await this.#journal({
        type: 'exchange',
        with: 'self',
        role: 'outbound',
        text:
          `${EXCHANGE_KIND_DECISION_PREFIX}拒否されて降格した（category: ${event.category ?? '不明'}、` +
          `元のモデル: ${event.originalModel ?? '不明'}）。`,
        ...(turn?.conversationId == null ? {} : { conversationId: turn.conversationId }),
      });
    }
    return;
  }

  /** SDK `delegation_notified` の1件を処理する（`#apply` が振り分ける）。 */
  async #applyDelegationNotified(
    event: Extract<AgentEvent, { type: 'delegation_notified' }>,
  ): Promise<void> {
    if (event.taskId !== undefined) this.#owedWake.noteTaskFinished(event.taskId);
    if (event.taskId !== undefined && event.outputFile !== undefined) {
      this.#taskOutputFiles.set(event.taskId, event.outputFile);
    }
    // 失敗の通知で、文言が「上限に当たった」と読めるものに限る。completed の報告の引用では立てない（#4903 と同じ）
    if (
      event.status === 'failed' &&
      event.summary !== undefined &&
      classifyUsageNotice(event.summary)?.kind === 'reached'
    ) {
      // 身元は別名の集合（#4996。担当の層 `runner.ts` と同じ。再開で tool_use の id が変わっても task の id でそろう）
      await this.#recordWorkerLimit(
        workerLimitIdentities([event.toolUseId], event.taskId),
        workerLimitLabel(event.toolUseId, event.taskId),
        event.summary,
      );
    }
    return;
  }

  /** SDK `session_started` の1件を処理する（`#apply` が振り分ける）。 */
  async #applySessionStarted(
    event: Extract<AgentEvent, { type: 'session_started' }>,
  ): Promise<void> {
    this.#owedWake.noteTurnActivity();
    this.#sdkSession.markSawInit();
    // 投げない: 控えの失敗でセッションを殺さない。跡は残す: 諦め方が「素材が無かった」正常な経路と区別できなくなるため。
    await this.#stores.sessions.setCloneSessionId(event.sessionId).catch((error: unknown) => {
      noteCloneSessionIdNotRecorded(error);
    });
    this.#captureInitFacts(event.runtime);
    // 届いたかの確認（#3815）: init の plugins / plugin_errors を、前回と変わったときだけ日誌へ残す（`#plugins` と同じ形）。init に欄が無いときは書かない（観測していない）
    if (event.runtime.pluginLoad !== null) {
      const described = describePluginLoadForJournal(event.runtime.pluginLoad);
      if (described.digest !== this.#lastPluginLoadDigest) {
        this.#lastPluginLoadDigest = described.digest;
        await this.#journalSelf('outbound', `${EXCHANGE_KIND_DECISION_PREFIX}${described.text}`);
      }
    }
    // 人間の操作で開き直した後の最初の init なら、古い id → 新しい id を日誌に残す。
    const reopened = this.#distillMemory.takeReopenInit();
    if (reopened !== null) {
      await this.#journalSelf(
        'outbound',
        `${EXCHANGE_KIND_DECISION_PREFIX}開き直した: ${reopened.previousSessionId ?? '（古い id は不明）'}` +
          ` → ${event.sessionId}（${describeReopenArchive(reopened.archive)}）`,
      );
    }
    return;
  }

  /** SDK `rate_limit` の1件を処理する（`#apply` が振り分ける）。 */
  async #applyRateLimit(event: Extract<AgentEvent, { type: 'rate_limit' }>): Promise<void> {
    const facts = event.facts;
    // 覚えるのは重ねた形（`mergeRateLimitFacts`）: 届いた1件で置き換えると、`status` を運ばない観測が「もう知らせた」記憶を消す。
    // 欄は「トークンの身元 × 枠の種類」で分け、身元は `#sessionTokenIdentity` を使う（`#tokenIdentity?.()` を読み直さない）: 回った直後に届いた前の鍵の観測が新しい鍵の欄へ入るため。
    const kind = facts.kind ?? '';
    const memoryKey = rateLimitMemoryKey(this.#sdkSession.sessionTokenIdentity?.tokenId, kind);
    const previous = this.#rateLimits.get(memoryKey);
    const transition = usageTransitionOf(previous, facts);
    const merged = mergeRateLimitFacts(previous, facts);
    this.#rateLimits.set(memoryKey, merged);

    // 畳むたびには書かず、次に `transition` が定まった回にまとめて日誌へ吐く（`#rateLimitCrossFold`）: 日誌を肥大させないため。
    const conversationId = this.#sdkSession.turn?.conversationId ?? null;
    if (transition === undefined) {
      const crossFold = this.#rateLimitCrossFold.get(memoryKey);
      if (crossFold !== undefined && crossFold.lastConversationId !== conversationId) {
        crossFold.folded.add(conversationId);
      }
    } else {
      const crossFold = this.#rateLimitCrossFold.get(memoryKey);
      if (crossFold !== undefined && crossFold.folded.size > 0) {
        await this.#journalSelf(
          'outbound',
          `${EXCHANGE_KIND_GAUGE_PREFIX}同じ壁を跨いで畳んだ回に、` +
            `${crossFold.folded.size} 本の異なる会話が当たっている` +
            '（前回この壁の遷移を記録してから、いまの遷移までのあいだ）。',
        );
      }
      this.#rateLimitCrossFold.set(memoryKey, {
        lastConversationId: conversationId,
        folded: new Set(),
      });
    }

    // 遷移が取れなかった回も渡す: 同じ鍵で `rejected` が続くあいだは遷移が立たず、門の後ろでは回し手の契機を拾えない。
    // `statusNow` は重ねる前の生の1件から取る（`merged` ではなく）: 重ねた `status` はアカウントを跨いで残り、回した直後の健全な鍵でもう一度回る。
    if (transition !== undefined || facts.status === 'rejected') {
      await this.#observeForTokenRotation({
        facts: merged,
        ...(transition === undefined ? {} : { transition }),
        ...(facts.status === undefined ? {} : { statusNow: facts.status }),
      });
    }
    if (facts.status === 'rejected') {
      await this.#noteUsageNotice(
        rejectedRateLimitNotice(facts),
        this.#sdkSession.turn?.conversationId ?? null,
        'rate_limit',
      );
    }
    return;
  }

  /** SDK `assistant_message` の1件を処理する（`#apply` が振り分ける）。 */
  async #applyAssistantMessage(
    event: Extract<AgentEvent, { type: 'assistant_message' }>,
  ): Promise<void> {
    // 作業者の発言では開かない: Task の中の別の層の発言で、本体のターンの頭ではないため
    if (event.parentToolUseId === null) this.#owedWake.noteTurnActivity();
    const turn = this.#sdkSession.turn;
    const said = assistantTextOf(event.blocks);

    // 作業者（`parentToolUseId` 付き = Task の中の別の層）の発言の拒否は、クローン自身のターンの失敗にしない・返答も切り捨てない（#4911）。
    // クローン本体は動けるのに、作業者だけが上限に当たった回でターンが失敗に化けるため。構造化された印（errorCode）だけで判定し、本文の引用では立てない。
    if (event.parentToolUseId !== null) {
      const workerRejected = assistantFailureOf(event.errorCode, '');
      if (
        workerRejected !== undefined &&
        turnFailureKindOf(assistantFailureOf(event.errorCode, said)) === 'quota'
      ) {
        await this.#recordWorkerLimit(
          workerLimitIdentities([event.parentToolUseId], event.agentId),
          workerLimitLabel(event.parentToolUseId, event.agentId),
          said.length > 0 ? said : workerRejected.code,
        );
      }
      if (workerRejected !== undefined) return;
    }

    // 人間へ `text` として流さない: 「返答が来た」と見えるため。終端は `result` の分岐に任せる。
    const rejected = assistantFailureOf(event.errorCode, said);
    if (rejected !== undefined) {
      if (turn) {
        turn.rejected = rejected;
        // このメッセージの分として流れた片は返答にしない（日誌へ書かない）。書き済みの分は戻せない。
        turn.reply = turn.reply.slice(0, Math.max(turn.replyMessageStart, turn.replyWritten));
        turn.replyMessageStart = turn.reply.length;
      }
      return;
    }

    const unstreamedInStreamedTurn =
      turn !== null && turn.streamed && turn.reply.length === turn.replyMessageStart;
    // 時計（#5086）はクローン本体の発言だけで動かす: 作業者（Task の中の別の層）の発言・道具は、Task という1本の道具の時間に入っている
    const timer = event.parentToolUseId === null ? (turn?.timer ?? null) : null;
    for (const block of event.blocks) {
      if (block.type === 'text') {
        if (block.text !== '') timer?.responded('text');
        if (turn) turn.text += block.text;
        if (!turn?.streamed) {
          if (turn) appendReply(turn, block.text);
          this.#emit(turn?.conversationId ?? null, { type: 'text', text: block.text });
        } else if (turn !== null && unstreamedInStreamedTurn) {
          appendReply(turn, block.text);
        }
      } else if (block.type === 'tool_use') {
        if (block.id === undefined) timer?.responded('tool');
        else timer?.toolStarted(block.id, block.name);
        // 区切りの印は Web が返信の行を分ける点（`tool`）にそろえる: 分けない所に入れると、行の連結が日誌の本文と合わず写しが居座る
        if (turn) turn.replySeparatorPending = true;
        this.#emit(turn?.conversationId ?? null, { type: 'tool', tool: block.name });
        if (block.unparsedInputLen !== undefined) {
          await this.#toolUseJournal.journalUnparsedToolInput(
            block.name,
            block.id,
            block.unparsedInputLen,
            event.parentToolUseId,
          );
        }
      }
    }
    if (turn) turn.replyMessageStart = turn.reply.length;
    return;
  }

  /** SDK `turn_ended` の1件を処理する（`#apply` が振り分ける）。 */
  async #applyTurnEnded(event: Extract<AgentEvent, { type: 'turn_ended' }>): Promise<void> {
    // 成否で絞らず、後始末（`#finishTurn` が入力の読み手を起こす）より先に閉じる: 起こされた読み手が、まだ開いているターンを見て閉じずに眠るため
    this.#owedWake.noteTurnEnded();
    // ここでモデルの段を閉じ、後始末（finalize）を数え始める（#5086）
    const timer = this.#sdkSession.turn?.timer ?? null;
    this.#closeModelPhase(timer, event);
    const finalizeStep = <T>(name: string, fn: () => Promise<T>): Promise<T> =>
      timer === null ? fn() : timer.time(`finalize.${name}`, fn);
    // 文脈占有の観測（SDK への1往復。最大 `CONTEXT_USAGE_READ_TIMEOUT_MS`）は待たず、`done` の後ろで直列に走らせる（積むだけで、ここでは `await` しない）。
    // 失敗したターンでも積む（成否で絞らない）。ターンの終わりの時点の値（セッション・id・成否・最初のターンの資格）をここで控える
    const endingTurn = this.#sdkSession.turn;
    this.#scheduleContextUsageObservation({
      q: this.#sdkSession.query,
      sessionId: this.#sdkSession.sdkSessionId,
      succeeded: event.succeeded,
      usage: event.usage,
      firstTurnEligible:
        endingTurn?.kind === 'normal' && event.succeeded && endingTurn.rejected == null,
    });

    const compactions = this.#sdkSession.turn?.compactions ?? [];

    await finalizeStep('usage', () =>
      this.#usage.recordUsage(event.usage, 'session', 'cumulative', { compactions }),
    );

    // 成否で絞らない: 拒否は成功したターンにも失敗したターンにも載る。生の合図と `result` の両方を読む（SDK は前者を best-effort としている）。
    for (const denial of event.denials) {
      await this.#denials.noteDenial(denial, 'result');
    }

    const turn = this.#sdkSession.turn;
    const failure = event.failure ?? turn?.rejected ?? undefined;

    // 内部ターン（蒸留・自律）も必ず残す: 見えない層を作らない。
    if (turn) await finalizeStep('reply', () => this.#journalReply(turn, failure !== undefined));

    // 判定は `isAnsweredResult`（`isSuccessResult` ではない）: `subtype: 'success'` かつ `is_error: true` を成功として通してしまうため。
    // `turn.rejected` も見る: `assistant.error` が付いたターンは、`result` が成功でも応答として扱わない。
    if (failure !== undefined) {
      await this.#settleFailedTurn(event, turn, failure);
      return;
    }

    await this.#settleAnsweredTurn(event, turn);
    return;
  }

  /** `#applyTurnEnded` の、時計のモデルの段を閉じる1文（`#applyTurnEnded` から出した）。 */
  #closeModelPhase(
    timer: TurnTimer | null,
    event: Extract<AgentEvent, { type: 'turn_ended' }>,
  ): void {
    const mainLoop = event.usage?.mainLoopUsage;
    timer?.turnEnded({
      succeeded: event.succeeded,
      ...(mainLoop === undefined
        ? {}
        : {
            tokens: {
              input: mainLoop.inputTokens,
              cacheRead: mainLoop.cacheReadInputTokens,
              cacheCreation: mainLoop.cacheCreationInputTokens,
              output: mainLoop.outputTokens,
            },
          }),
      ...(event.timing === undefined && event.usage?.numTurns === undefined
        ? {}
        : {
            sdk: {
              ...event.timing,
              ...(event.usage?.numTurns === undefined ? {} : { numTurns: event.usage.numTurns }),
            },
          }),
    });
  }

  /** `#applyTurnEnded` の、失敗したターンの後始末（`#applyTurnEnded` から出した）。直後の `return;` は元のメソッドに残す。 */
  async #settleFailedTurn(
    event: Extract<AgentEvent, { type: 'turn_ended' }>,
    turn: Turn | null,
    failure: SdkFailure,
  ): Promise<void> {
    // 分類にかけるのは SDK が失敗として出した文言だけ（`turn.text` を通さない）: 部分一致なので、
    // 「上限に当たった」と日報に書いた瞬間に上限と誤判定する自家中毒になる。
    // この `await` は `#reportFailure` より先に終える: `usage_limited` は終端ではなく、終端の `error` より先に届く必要がある。
    // 候補と順序（応答の本文を入れない理由を含む）は `classifyFailedTurnUsageNotice` に1つだけ置く: 担当の層（`runner.ts`）と同じ判定を使うため
    const notice = classifyFailedTurnUsageNotice(failure.text, event.errorLines);
    if (notice !== undefined) {
      await this.#noteUsageNotice(notice, turn?.conversationId ?? null, 'text');
    }
    // 失敗した result では `done` を出さない: `#reportFailure` の `error` を終端にする。
    await this.#reportFailure(
      turn?.conversationId ?? null,
      failureReason(failure, event),
      // 種別は言い切れるほうの印を採る: `assistant.error` だけが `rate_limit` と言う回を `other` に落とさないため。
      [event.failure, turn?.rejected].find(
        (candidate) => turnFailureKindOf(candidate ?? undefined) !== 'other',
      ) ?? failure,
    );
    // 失敗側でも必ず畳む: 呼ばないと `#runTurn` が返らず、`#pump` が次の合図へ進めず受信箱ごと止まる。
    this.#finishTurn();
  }

  /** `#applyTurnEnded` の、答えが返ったターンの後始末（`#applyTurnEnded` から出した）。直後の `return;` は元のメソッドに残す。 */
  async #settleAnsweredTurn(
    event: Extract<AgentEvent, { type: 'turn_ended' }>,
    turn: Turn | null,
  ): Promise<void> {
    // 成功した result は「枠が開いている」証拠なので保持を降ろす: 降ろさないと `#pump` の `finally` が
    // 答えの返った合図を `defer` し、次の合図で同じ発言が二重実行される。
    // `rate_limit_event` の `rejected` でも課金枠（overage）に落ちてターンは成功しうる（通常の遷移）。
    // `#notices` は降ろさない: 同じ文言を二度書かないための別の関心。
    this.#usageBlocked = null;
    // 抑止した再武装・畳んだ内部の失敗の件数も0へ戻す: この解除は `#pump` 先頭の解除ブロックを経由せず、古い件数が次の枠当たりへ残るため。
    this.#usageBlockSuppressedRearms = 0;
    this.#usageBlockFoldedInternalFailures = 0;
    // `observedBy` は付けない: `#observeForTokenRotation` が `#sessionTokenIdentity` から付ける。
    // モデルへ届いたターンだけを鍵の成功として渡す（#6951。担当の層の `answered` と同じ判定）: `num_turns: 0`・tokens 0 のターンを渡すと、
    // 回し手が枠で止まった鍵を `recovered` にするため。上の保持の解除はこの判定で絞らない: 答えは返っており、絞ると同じ発言が二重実行されるため
    if (turnReachedModel(event.usage)) await this.#observeForTokenRotation({ succeeded: true });
    // `#usageBlocked` では代用できない: 初期値も `null` で「まだ成功していない」と区別できない。
    this.#sessionAnswered = true;
    this.#heldEscalationStreak = 0;
    // 降格して再試行し通ったターン（`turn.refusal` 付き）も、答えが返った以上は数えない。
    this.#resetRefusalStreak();
    this.#autoReopenHalted = false;
    // 降ろさないと、次の `reached` で前回までの積算から数え直して早く畳む。
    this.#usageBlockedAccumulatedChars = 0;
    // `done` を出す前に済ませる: 人間が返答を読み終えた時点で、閉じた task が `task_list` に出ているため
    if (turn) await this.#autoCloseRepliedTasks(turn);
    this.#emit(turn?.conversationId ?? null, { type: 'done' });
    this.#finishTurn();
  }

  /**
   * 返答のうち未記録の分を、人間との outbound の `exchange` として1件書く。
   * `type: 'exchange'` の書き込みはここ1か所だけにする: `exchange-kind-coverage.test.ts` の分類表（`KINDS_BY_ENCLOSING`）の1行で済ませ、2つの経路（`turn_ended` と `flushReply`）で欄を食い違わせないため。
   * 割れた各行に同じ欄を付ける（`approval-trace` が `answeredApprovalId` で対にする）。失敗の前置きは `failed` の行にだけ付く。
   */
  async #journalReply(turn: Turn, failed: boolean): Promise<void> {
    const pending = turn.reply.slice(turn.replyWritten);
    const pendingAttachments = turn.replyAttachments.slice(turn.replyAttachmentsWritten);
    if (pending.trim().length === 0 && pendingAttachments.length === 0) return;
    // await の前に印を進める: 割る口が並行して呼ばれても同じ本文を2度書かないため。
    turn.replyWritten = turn.reply.length;
    turn.replyAttachmentsWritten = turn.replyAttachments.length;
    await this.#journal({
      type: 'exchange',
      with: turn.conversationId === null ? 'self' : 'human',
      role: 'outbound',
      // kind の接頭辞は self 側にだけ付ける: human 側の本文は人間が画面で見たものと1文字も変えない。
      // 失敗したターンの本文は無印で残さない: 日誌は digest を通って日報の材料になり、「クローンがそう言った」として効いてしまう。捨てもしない（人間が画面で見ている）。
      text:
        (turn.conversationId === null ? EXCHANGE_KIND_REPLY_PREFIX : '') +
        (failed
          ? `（このターンは失敗して終わった。以下は失敗する前に出ていた本文である）\n${pending}`
          : pending),
      ...(pendingAttachments.length === 0
        ? {}
        : { attachments: pendingAttachments.map((ref) => ({ ...ref })) }),
      ...(turn.conversationId === null ? {} : { conversationId: turn.conversationId }),
      // `with: 'self'` の行には `approvalId` を立てない: 人間の会話の一部に読めてしまう。
      ...(turn.conversationId === null || turn.approvalId === null
        ? {}
        : { approvalId: turn.approvalId }),
      ...(turn.approvalId === null ? {} : { answeredApprovalId: turn.approvalId }),
    });
  }

  /**
   * `manager_start` を `taskId` なしで呼んだときの既定の結び先。**このターンが読んだ人間の発言が1件だけで、その task が人間起点・開いているとき**だけ、その task の id。
   * 読んだ発言の id は task の id と同じ（`taskFromHumanIntake`）。0件（報告・timer・tick・回答のターン）・2件以上（どの task の委譲か決められない）・読めない・無い・閉じている task は `undefined`（結ばない）。
   * 走っている委譲が既にある task を断る判定は道具の側（`describeManagerStartTaskViolation`）に在り、既定の結び先ではそれに当たったとき断らず結ばずに起こす。
   */
  async #defaultDelegationTaskId(): Promise<string | undefined> {
    const ids = [...this.#turnReplies.readSignalIds];
    const [id] = ids;
    if (ids.length !== 1 || id === undefined) return undefined;
    try {
      const task = await this.#stores.tasks.get(id);
      return task !== null && task.origin === 'human' && !isTaskClosed(task.status)
        ? id
        : undefined;
    } catch {
      return undefined;
    }
  }

  /**
   * 返答したターンの終わりに、起点の会話がその返答の宛先である queued の人間の task を `done` にする（#5469 P5）。成功したターンの終わりだけで呼ぶ（失敗したターンの本文は返答ではない）。
   * 「返答」に数えるもの: (1) 会話のあるターン自身が、その会話へ本文か添付を返した (2) `task_say` が日誌へ書けた宛先。
   * 数えないもの: `ask_human`（問いであって返答でない。そのターンで問いを出した会話の task は閉じない）、機構が `#journal` へ直接書く「直近の人間の会話」への一行（安全分類器の拒否・畳み直しの通知）。
   * 閉じるのは、返答が宛てた発言の task だけ（そのターンが読んだ発言の id。`task_say` と回答のターンは「受信箱にまだ残っていない」もの）。走っている委譲がある会話の task も閉じない。
   * 閉じるかどうかの判定は `task-auto-done.ts` の `selectTasksToAutoClose` が持つ。投げない（閉じ損ねても返答は届いている。次の返答の終わりで拾う）。
   */
  async #autoCloseRepliedTasks(turn: Turn): Promise<void> {
    if (turn.kind !== 'normal') return;
    const replied = new Map(this.#turnReplies.replied);
    // 経路が重なったら、そのターン自身の返答を名乗る（日誌の「どの返答か」）。`task_say` は自分の会話へは書けないので、重なるのは異常系だけ
    if (
      turn.conversationId !== null &&
      (turn.reply.trim().length > 0 || turn.replyAttachments.length > 0)
    ) {
      replied.set(turn.conversationId, 'turn_reply');
    }
    if (replied.size === 0) return;
    try {
      // 追加の最中の起票を待つ: 待たないと、届いた直後に終わった返答が、まだ無い task を取り逃がす
      await Promise.all(this.#tasks.pendingOpens());
      // 閉じる直前に測る。測れなければ閉じない（誤って閉じるより、閉じ損ねて次の返答の終わりで拾うほうが安全）
      const unreadSignalIds = new Set<string>(this.#delivery.unreadIds());
      for (const held of this.#delivery.findDeferred(() => true)) unreadSignalIds.add(held.id);
      const pendingInbox = await this.#stores.inbox.peekPending();
      for (const pending of pendingInbox.entries) unreadSignalIds.add(pending.event.id);
      for (const row of pendingInbox.unreadable) {
        if (row.id !== undefined) unreadSignalIds.add(row.id);
      }
      // 答え待ちの問い（ask_human・request_permission で出して、まだ答えが無いもの）の会話。前のターンで出した問いを含む。
      // 読めない行があれば、どの会話の問いか分からないので何も閉じない（throw → 外の catch で記録して閉じない）
      const askedConversationIds = new Set<string>(this.#turnReplies.asked);
      const approvals = await this.#stores.jobs.listApprovals({ pendingOnly: true });
      if (approvals.unreadable.length > 0) {
        throw new Error('読めない承認待ちがあり、答え待ちの会話を確定できない');
      }
      for (const approval of approvals.entries) {
        if (approval.conversationId !== undefined)
          askedConversationIds.add(approval.conversationId);
      }
      // task に結び付いた委譲（`Job.taskId`、P3）で、いま走っている（running / waiting_human）もの。前のターンで起こしたものを含む
      const activeJobTaskIds = new Set<string>();
      for (const job of await this.#stores.jobs.listJobs()) {
        if (isManagerInFlight(job.status) && job.taskId !== undefined) {
          activeJobTaskIds.add(job.taskId);
        }
      }
      const outcome = await autoCloseRepliedTasks(
        this.#stores,
        {
          startedAt: this.#turnReplies.startedAt,
          replied,
          readSignalIds: this.#turnReplies.readSignalIds,
          unreadSignalIds,
          answeredTaskIds: this.#turnReplies.answeredTaskIds,
          saidTaskIds: this.#turnReplies.said,
          askedConversationIds,
          delegatedTaskIds: this.#turnReplies.delegated,
          activeJobTaskIds,
        },
        new Date().toISOString(),
      );
      for (const failure of outcome.failed) {
        noteDroppedRecord(
          failure.step === 'close' ? 'task の自動 done' : 'task の自動 done の日誌',
          // id は出さない: id は受信箱の合図の id で、器の外から来た文字列が混じりうる（stderr へは本文に当たるものを出さない方針）
          failure.step === 'close' ? '閉じられなかった' : '閉じたが日誌を書けなかった',
          new Error('書き込みに失敗した'),
        );
      }
    } catch (error) {
      noteDroppedRecord('task の自動 done', '', error);
    }
  }

  /**
   * `ToolContext.flushReply` の実体。会話のあるターンだけ割る: 内部ターンの承認は履歴に出ず、割っても行が増えるだけ。
   */
  async #flushReply(): Promise<void> {
    const turn = this.#sdkSession.turn;
    if (turn === null || turn.conversationId === null) return;
    await this.#journalReply(turn, false);
  }

  // `with: 'self'` の exchange（クローン自身の跡の1行）を書く。`manager.ts` の `#journalExchange` と同じ形。
  // async にせず `#journal` の Promise をそのまま返す: `await` / `void` の呼び出し側のタイミングを変えない。
  // 接頭辞（EXCHANGE_KIND_*_PREFIX）は呼び出し箇所の text に字面で置く（exchange-kind-coverage.test.ts が第2引数を走査する）。
  // 欄が4つ（type・with・role・text）を超える行は、ここへ寄せずに `#journal` を直接呼ぶ
  #journalSelf(role: 'inbound' | 'outbound', text: string): Promise<void> {
    return this.#journal({ type: 'exchange', with: 'self', role, text });
  }

  /** 日誌の書き込み失敗でクローンのセッションを殺さない。 */
  async #journal(entry: JournalEntryInput): Promise<void> {
    try {
      await this.#stores.journal.append(entry);
    } catch (error) {
      // 黙って消さない: 跡が無いと「日誌に無い」が「起きなかった」と読める。
      // ここから `#journal` を呼び直さない: 書き込み失敗の直後に日誌へ書き直すのは循環で、stderr で止める。
      noteDroppedRecord('日誌', journalEntryShape(entry), error);
    }
  }

  #finishTurn(): void {
    // 途中経過をここでも捨てる: `error` / `done` を出さない経路が増えても、開き直した人間に終わったターンが「進行中」と流れ続けないための二重の網。
    const conversationId = this.#sdkSession.turn?.conversationId ?? null;
    this.#sdkSession.finishTurn();
    if (conversationId !== null) this.#progress.clear(conversationId);
    if (this.#mcpServersPending) void this.#applyMcpServersAtBoundary();
  }

  /**
   * 走っているセッションがなければ何もしない: 次に開くセッションが `#externalMcpServers()` で最新を読むため。
   * 失敗しても投げない（push の購読者とターンの終わりから呼ばれる）。次のセッションから効く。
   */
  async #applyMcpServersAtBoundary(): Promise<void> {
    if (this.#mcpServersApplying) return;
    this.#mcpServersApplying = true;
    try {
      while (this.#mcpServersPending && this.#sdkSession.turn === null) {
        this.#mcpServersPending = false;
        const session = this.#sdkSession.query;
        if (session === null || this.#sdkSession.inputEndedForRecycle) return;
        await this.#reflectMcpServers(session);
      }
    } catch (error) {
      noteDroppedRecord('MCP 登録の反映', 'clone', error);
    } finally {
      this.#mcpServersApplying = false;
    }
  }

  async #reflectMcpServers(session: AgentCloneSession): Promise<void> {
    if (session.setExternalMcpServers === undefined) {
      await this.#journalSelf(
        'outbound',
        `${EXCHANGE_KIND_FAILURE_PREFIX}MCP サーバの登録が変わったが、この provider は走行中のセッションへ置き直せない。次のセッションから効く。`,
      );
      return;
    }
    try {
      const servers = await this.#externalMcpServers();
      const applied = await session.setExternalMcpServers(servers);
      // 置き直せたときだけ、モデルに見える登録に合わせる（差し替わった後のセッションの欄は触らない）
      if (this.#sdkSession.query === session) {
        this.#promptSnapshot.updateExternalMcpServers(servers, applied, new Date().toISOString());
      }
      const list = (names: readonly string[]): string =>
        names.length === 0 ? 'なし' : names.join('、');
      await this.#journalSelf(
        'outbound',
        `${EXCHANGE_KIND_DECISION_PREFIX}MCP サーバの登録の変更を走行中のセッションへ反映した（開き直していない。追加: ${list(applied.added)}／除去: ${list(applied.removed)}／接続失敗: ${list(applied.failed)}）` +
          (applied.retained.length === 0
            ? ''
            : `。登録から外れたが、このセッションには残る: ${list(applied.retained)}（外れるのは次のセッションから）`),
      );
    } catch (error) {
      await this.#journalSelf(
        'outbound',
        `${EXCHANGE_KIND_FAILURE_PREFIX}MCP サーバの登録の変更を走行中のセッションへ反映できなかった（例外の種類: ${error instanceof Error ? error.name : typeof error}。文面は載せない: 登録の URL やヘッダの資格が混ざりうる）。次のセッションから効く。`,
      );
    }
  }

  #emit(conversationId: string | null, event: ChatStreamEvent): void {
    if (conversationId === null) return;
    // 記録は配送より先に同じ同期区間で行う: `attach` の継ぎ目の保証。
    this.#progress.record(conversationId, event);
    for (const listener of this.#delivery.listenersFor(conversationId)) {
      try {
        listener(event);
      } catch {
        // 購読側の失敗でクローンを止めない
      }
    }
  }

  /** 試験専用: 受信箱の内側の保持分の件数（日誌を経由しない）。{@link retainedSizesForTesting} だけが呼ぶ。 */
  static retainedSizes(clone: CloneHost): RetainedSizes {
    if (!(clone instanceof Clone)) throw new Error('createClone が返した clone ではない');
    return {
      unread: clone.#delivery.unreadIds().length,
      redelivered: clone.#delivery.redeliveryState.redeliveredSize,
      pendingCollapse: clone.#delivery.collapseSize,
    };
  }

  /** 試験専用: 入力を閉じるのを控えているか（runner の `RunnerManagerState.cliTurnOpen` と同じ判定）。{@link cliTurnOpenForTesting} だけが呼ぶ。 */
  static cliTurnOpen(clone: CloneHost): boolean {
    if (!(clone instanceof Clone)) throw new Error('createClone が返した clone ではない');
    return clone.#owedWake.blocksInputClose(clone.#inputCloseOwedWakeGraceMs);
  }
}

/**
 * 試験専用の観測口: クローンの CLI のターンが開いているか（借りの猶予の内を含む）を、runner の `cliTurnOpen` と同じ判定で返す（#6919）。
 * 本番の経路は呼ばない（index.ts にも出さない）。
 */
export function cliTurnOpenForTesting(clone: CloneHost): boolean {
  return Clone.cliTurnOpen(clone);
}

/** 受信箱の内側の保持分（`#unread`・`#redelivered`・`#pendingCollapse`）の件数。後始末漏れを試験で見るための形。 */
export type RetainedSizes = { unread: number; redelivered: number; pendingCollapse: number };

/**
 * 試験専用の観測口: 受信箱の内側の保持分の件数をその場で返す。本番の経路は呼ばない（index.ts にも出さない）。
 * 呼ばれたときだけ数える。
 */
export function retainedSizesForTesting(clone: CloneHost): RetainedSizes {
  return Clone.retainedSizes(clone);
}

/**
 * 述語が当たった配り直しの件数を日誌の跡として数える印。(B) `describeValidity`（合図がまだ有効か）。
 * 日誌の行の先頭にだけ現れ、モデルへ渡る文字列には混ぜない。
 * 名前の `B` は、かつてあった (A)（台帳で片付け済みの報告）が外れても変えない: 日誌に残った行の印（【数える:B】）を読み続けるため。
 */
export const REDELIVERY_COUNT_PREFIX_B = '【数える:B】';

/**
 * `event`（質問・許可確認）が、いまも `managers.list()` の `waiting` に載っているかを確かめる。
 *
 * 配り直し（`#redelivered`）に限定しない: 実測された再送は初回配達と同じ経路（毎回新しい `event.id`）で届き、限定すると取りこぼす。
 * ⚠️ 答えたのに `waiting` に載っている窓がある: `send()` は `waiting` を同期では書き換えず、消すのは後から届く `'settled'` だけ。
 * その窓では `'live'` を返す（安全側）が、解決済みなら必ず正しい文言が出る保証ではない。
 * `list()` に該当が無いときも `'unknown'`: 「待たれていない」と決め打たない。
 */
async function confirmationLiveness(
  managers: ManagerPool,
  managerId: string,
  requestId: string,
): Promise<ConfirmationLiveness> {
  let summaries: ManagerSummary[];
  try {
    summaries = await managers.list();
  } catch {
    return 'unknown';
  }
  const summary = summaries.find((entry) => entry.managerId === managerId);
  if (summary === undefined) return 'unknown';
  return summary.waiting.some((item) => item.requestId === requestId) ? 'live' : 'settled';
}

/** 中身を持たない「見に行け」の合図か（読まれる前の重複には情報が無い）。 */
function isTick(event: InboxEvent): boolean {
  return event.type === 'self_initiative' || event.type === 'timer';
}

function isSameTick(a: InboxEvent, b: InboxEvent): boolean {
  if (a.type !== b.type) return false;
  if (a.type === 'self_initiative') return true;
  if (a.type === 'timer' && b.type === 'timer') {
    // 対象日が違う分・手で起こした分と定期の発火は別の仕事なので畳まない。
    return a.kind === b.kind && a.target === b.target && a.cause === b.cause;
  }
  return false;
}

/** 日誌へ書く中身（{@link EXTERNAL_JOURNAL_LIMIT} の doc）。 */
function journalPayload(payload: unknown, attachments?: readonly { name: string }[]): string {
  return excerpt(payloadText(payload, attachments), EXTERNAL_JOURNAL_LIMIT);
}

/** `runner.ts` の同名の写しと繋ぎ方を揃えない: 繋ぎ方は報告と表示の作法で、層の側の判断のため。 */
function assistantTextOf(blocks: readonly AgentContentBlock[]): string {
  let text = '';
  for (const block of blocks) {
    if (block.type === 'text') text += block.text;
  }
  return text;
}

/**
 * 失敗を1行の理由にする。
 * `runner.ts` の `resultText()` と共有化しない: あちらは本文か `subtype` の片方だけを返すが、ここは両方載せる
 * （片方だけだと「上限で止まった」と「ただ失敗した」が区別できない）。印の出どころ（`via`）も載せる。
 */
function failureReason(failure: SdkFailure, event: AgentTurnEnded): string {
  const body =
    failure.text.length > 0
      ? failure.text
      : event.body.length > 0
        ? event.body
        : (event.errorLines[0] ?? '（本文なし）');
  return `結果なしで終了: ${failure.code}（${failure.via}） / ${body}`;
}

/**
 * `rate_limit_event` の `status: 'rejected'` を上限の合図に仕立てる。
 * 文言を捏造しない: 構造化事実（`kind`）をそのまま添える。`resetsAt` は分からなければ載せない
 * （AGENTS.md 地雷表「取れない軸に 0 の行を作る」）。
 */
function rejectedRateLimitNotice(facts: RateLimitFacts): UsageLimitNotice {
  return {
    kind: 'reached',
    text: `rate_limit_event: status=rejected${facts.kind === undefined ? '' : `（kind: ${facts.kind}）`}`,
    ...(facts.resetsAt === undefined ? {} : { resetsAt: facts.resetsAt }),
  };
}

/**
 * 生ログの預け先を包んで、`append` が渡してくる `projectKey` を拾う。
 * `{ ...store }` で包まない: クラスなので展開してもプロトタイプのメソッドが写らず、実行時に `append is not a function` で落ちる。
 * 任意のメソッドは在るときだけ写す: `undefined` で持たせると SDK 側の「実装しているか」の判定が変わりうる。
 */
function withProjectKeyProbe(
  store: SessionStore,
  note: (projectKey: string) => void,
  secretRedactor: () => SecretValueRedactor,
): SessionStore {
  const listSessions = store.listSessions?.bind(store);
  const listSessionSummaries = store.listSessionSummaries?.bind(store);
  const remove = store.delete?.bind(store);
  const listSubkeys = store.listSubkeys?.bind(store);
  return {
    append: async (key: SessionKey, entries) => {
      note(key.projectKey);
      // 画像の中身は pg へ書かない: 保持期限後も消えない生ログになるため
      // 子が持つ秘密の値も書かない: Bash の出力（`env` など）に載った資格が、pg の生ログに平文で残るため（runner の mirror と同じ。`secret-value-redaction.ts`）
      await store.append(
        key,
        secretRedactor().redactEntries(redactImagesInEntries(entries)) as typeof entries,
      );
    },
    load: store.load.bind(store),
    ...(listSessions === undefined ? {} : { listSessions }),
    ...(listSessionSummaries === undefined ? {} : { listSessionSummaries }),
    ...(remove === undefined ? {} : { delete: remove }),
    ...(listSubkeys === undefined ? {} : { listSubkeys }),
  };
}
