import type { SdkFailure } from './sdk-failure.js';
import type { RateLimitFacts, UsageLimitNotice } from './usage-limits.js';
import type { UsageTotals } from './usage.js';

export interface AgentRuntimeFacts {
  sessionId: string | null;
  model: string | null;
  agentVersion: string | null;
  apiKeySource: string | null;
  permissionMode: string | null;
  mcpServers: Array<{ name: string; status: string }> | null;
  /** null = init に `plugins` 配列が無い・読めない形（読み込み結果を観測できていない） */
  pluginLoad: AgentPluginLoad | null;
}

// 件数・長さは `runtimeFactsOf` が切ってから載せる: plugin 作者の文字列が無制限に運ばれないため
export interface AgentPluginLoad {
  plugins: Array<{ name: string; version?: string }>;
  /** null = init がこの欄を省いた（SDK は失敗が無いとき省く。ただし省略は無事の断定ではない） */
  errors: Array<{ plugin: string; type: string; message: string; path?: string }> | null;
  /** 件数の上限で落とした errors の数。落としていなければ無い */
  errorsOmitted?: number;
}

// 代用値を埋めない: 道具名や id が無いときの代用は層ごとに違うため
export interface AgentPermissionDenial {
  tool?: string;
  toolUseId?: string;
  input?: unknown;
  reason?: string;
  reasonType?: string;
  message?: string;
  agentId?: string;
  agentType?: string;
}

// `tool_use` の `id` は道具の呼び出しを結果と対にする鍵（#5086。道具ごとの時間を測る）。読めなければ省く
// `unparsedInputLen` は、入力が JSON として読めず本体が断った印（`__unparsedToolInput`。#5313）。長さだけを運び、入力の本文は運ばない
export type AgentContentBlock =
  | { type: 'text'; text: string }
  | { type: 'tool_use'; name: string; id?: string; unparsedInputLen?: number }
  | { type: 'other' };

/**
 * そのターンでモデルを呼んだ回ごとの数から畳んだ、ターンごとの数個の数（配列は残さない）。
 * 読めない値は欄を置かない（0 を埋めない）。provider が回ごとの入力を報告しないなら、`turn_ended` に載せない。
 */
export interface AgentRequestStats {
  /** モデルを呼んだ回数 */
  requests: number;
  /** 1回の呼び出しの入力（キャッシュ込み）の最大値＝文脈の最大 */
  maxInputTokens?: number;
  firstRequestInputTokens?: number;
  /** ターンの最初の呼び出しの入力のうちキャッシュに当たった数 */
  firstRequestCachedInputTokens?: number;
  /** 0〜1。最初の入力が 0 か、どちらかが読めなければ置かない */
  firstRequestCacheHitRatio?: number;
}

export interface AgentTurnUsage {
  models: Record<string, UsageTotals>;
  sessionId?: string;
  // `result.num_turns`: そのターンでモデルへ出した要求の本数（#4921）。数値でなければ置かない（0 を埋めない）
  numTurns?: number;
  mainLoopUsage?: {
    inputTokens: number;
    outputTokens: number;
    cacheReadInputTokens: number;
    cacheCreationInputTokens: number;
  };
}

interface AgentSessionStarted {
  type: 'session_started';
  sessionId: string;
  runtime: AgentRuntimeFacts;
  /**
   * provider が会話の記録を実際に書いた場所（ディスク上のパス）。provider が知らせたときだけ置き、
   * 知らせなければ省く（推測で埋めない）。記録の形は provider ごとに違うので、中身は読まず場所だけ運ぶ。
   */
  transcriptLocation?: string;
}

// 別の枝にしない: 層が消費を積む前に読むか後に読むかを自分で決めており、揃えると日誌へ書く順が変わるため
interface AgentPermissionDeniedEvent {
  type: 'permission_denied';
  via: 'live';
  denial: AgentPermissionDenial;
}

interface AgentUsageNoticeEvent {
  type: 'usage_notice';
  notice: UsageLimitNotice;
}

interface AgentRateLimitEvent {
  type: 'rate_limit';
  facts: RateLimitFacts;
}

/**
 * provider がモデルへの要求に失敗し、間を置いてやり直すと名乗った合図（Claude の `system/api_retry`）。
 * `status` は HTTP の状態番号で、応答が無かった（接続の失敗・時間切れ）回は null。`error` は provider が付けた失敗の種類の語で、言い換えない。
 * 読めない欄は省く（作り物を載せない）。
 */
interface AgentRequestRetryEvent {
  type: 'request_retry';
  status: number | null;
  error?: string;
  attempt?: number;
  maxRetries?: number;
}

interface AgentTextDelta {
  type: 'text_delta';
  text: string;
}

interface AgentAssistantMessage {
  type: 'assistant_message';
  parentToolUseId: string | null;
  // 作業者の task id。再開されても変わらない（parentToolUseId は最初に立てた呼び出しの id のまま）。読めなければ省く
  agentId?: string;
  blocks: readonly AgentContentBlock[];
  id?: string;
  errorCode?: string;
}

interface AgentToolResult {
  type: 'tool_result';
  // 結果が答えた `tool_use` の id（#5086）。読めたものだけを並べ、読めなければ省く
  toolUseIds?: readonly string[];
  /**
   * 誰も拒否していないのに provider が取り消した呼び出しの id（`toolUseIds` の部分集合）。ターンの中断と、ホストが入力を閉じた後で
   * フックに問い合わせられなかった取り消しの両方を含む（`claude-provider.ts` の `CLAUDE_CANCELLED_TOOL_RESULT_TEXT`）。
   * 取り消しの文言が「利用者が拒否した」と読める provider だけが載せる。無ければ欄ごと省く。
   */
  providerCancelledToolUseIds?: readonly string[];
  /** 作業者（Task）の中の結果なら、その Task を呼んだ tool_use の id。担当本人の結果は null。読めない provider は省く */
  parentToolUseId?: string | null;
}

export interface AgentDelegationStarted {
  type: 'delegation_started';
  taskId?: string;
  // 作業者を呼んだ tool_use の id（#4996）
  toolUseId?: string;
  // 絞らず string のまま運ぶ: SDK が値を増やしても、知らない値は読み手の判定で「作業者ではない」側へ倒れるため
  taskType?: string;
  spawnDepth?: number;
}

export interface AgentDelegationNotified {
  type: 'delegation_notified';
  taskId?: string;
  // 作業者を呼んだ tool_use の id。古い CLI は載せない（#4996）
  toolUseId?: string;
  // 絞らず string のまま運ぶ: 握り潰すと「取れなかった」と「'failed' ではない」が区別できなくなるため
  status?: string;
  summary?: string;
  outputFile?: string;
}

/** 載っている背景処理の1件。`parentTaskId` は起こした作業者の task の id（担当自身が起こしたものには無い）。 */
export interface AgentLiveBackgroundTask {
  id: string;
  taskType: string;
  parentTaskId?: string;
}

interface AgentBackgroundTasksEvent {
  type: 'background_tasks';
  tasks: readonly AgentLiveBackgroundTask[];
}

interface AgentCompactionEvent {
  type: 'compaction';
  trigger: 'manual' | 'auto';
  preTokens: number;
  postTokens?: number;
}

// 要約（compaction）が始まった合図（#5086）。終わりは `compaction`。間の時間を要約に掛かった時間として測る
interface AgentCompactionStarted {
  type: 'compaction_started';
}

// 送った入力（`AgentUserInput.id`）が会話に載った合図。provider が会話への取り込みを知らせられるときだけ出す
interface AgentInputTaken {
  type: 'input_taken';
  id: string;
}

// 安全分類器などによる拒否の合図。`category` は provider が付けた分類（'cyber' 等）で、付かなければ null。
// `fellBack` は降格して再試行した回（true）か、再試行せずに終わった回（false）か
interface AgentRefusalEvent {
  type: 'refusal';
  category: string | null;
  explanation?: string;
  originalModel?: string;
  fellBack: boolean;
}

export interface AgentTurnEnded {
  type: 'turn_ended';
  succeeded: boolean;
  failure?: SdkFailure;
  // 失敗の種類。載せるのは認証切れ・残高切れ（どちらも人間が資格を直す案件）だけで、他は付けない
  failureKind?: 'auth' | 'credits';
  body: string;
  outcome?: string;
  errorLines: readonly string[];
  usage?: AgentTurnUsage;
  // 取れる provider だけが載せる（Claude の driver は載せない＝取れない）
  requestStats?: AgentRequestStats;
  // provider が測ったそのターンの所要時間（#5086。SDK の `duration_ms` / `duration_api_ms`）。数値でなければ置かない（0 を埋めない）
  timing?: { durationMs?: number; durationApiMs?: number };
  /** provider が名乗ったターンの終わり方（SDK の `terminal_reason`。'aborted_tools' など）。文字列でなければ置かない */
  terminalReason?: string;
  id?: string;
  denials: readonly AgentPermissionDenial[];
}

export type AgentEvent =
  | AgentSessionStarted
  | AgentPermissionDeniedEvent
  | AgentUsageNoticeEvent
  | AgentRateLimitEvent
  | AgentRequestRetryEvent
  | AgentTextDelta
  | AgentAssistantMessage
  | AgentToolResult
  | AgentDelegationStarted
  | AgentDelegationNotified
  | AgentBackgroundTasksEvent
  | AgentCompactionStarted
  | AgentCompactionEvent
  | AgentInputTaken
  | AgentRefusalEvent
  | AgentTurnEnded;
