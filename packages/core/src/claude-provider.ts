import type {
  CanUseTool,
  HookCallback,
  McpServerConfig,
  Options,
  PermissionDeniedHookInput,
  PostToolUseFailureHookInput,
  PostToolUseHookInput,
  PreCompactHookInput,
  PreToolUseHookInput,
  SDKMessage,
  SessionStartHookInput,
  SessionStore,
  SpawnedProcess,
  SpawnOptions,
  StopHookInput,
  SubagentStopHookInput,
} from '@anthropic-ai/claude-agent-sdk';

import type {
  AgentContentBlock,
  AgentEvent,
  AgentLiveBackgroundTask,
  AgentPermissionDenial,
  AgentPluginLoad,
  AgentRuntimeFacts,
  AgentTurnUsage,
} from './agent-events.js';
import type { AgentProvider } from './agent-ports.js';
import type {
  AgentContextHook,
  AgentContextOutcome,
  AgentObservationHook,
  AgentOptionalContextHook,
  AgentPermissionDeniedHook,
  AgentPermissionDeniedRecord,
  AgentPreCompactRecord,
  AgentPreToolHook,
  AgentPreToolRecord,
  AgentSessionStartHook,
  AgentSessionStartRecord,
  AgentStopRecord,
  AgentSubagentStopRecord,
  AgentToolAuditFailureRecord,
  AgentToolAuditRecord,
} from './agent-hooks.js';
import { CLONE_COMPACTION_INSTRUCTIONS } from './clone-compaction-instructions.js';
import { MANAGER_COMPACTION_INSTRUCTIONS } from './manager-compaction-instructions.js';
import { splitInProcessMcpServers } from './clone-mcp-config-file.js';
import { noteBackgroundFailure } from './dropped-record.js';
import { excerpt } from './excerpt.js';
import type { PermissionModeName } from './permission-mode.js';
import type { ReportLanguageMode } from './report-language.js';
import { SUBAGENT_BACKGROUND_WAIT_MS } from './runner-subagent-stop-state.js';
import { resultErrorLines, resultFailureOf } from './sdk-failure.js';
import { CLONE_ALLOWED_TOOLS, MCP_SERVER_NAME } from './tools.js';
import { classifyUsageNotice, toRateLimitFacts } from './usage-limits.js';
import { toAccountApiKeySource } from './usage-snapshot.js';
import { isSuccessResult, modelUsageOf } from './usage.js';

// 呼び出し側が持つインスタンスの状態・副作用のある前処理をここへ移さない: ここは「渡された値をどこへ置くか」と「届いた値が何を意味するか」だけを知る純関数の集まりに保つため

// 待ちの上限 < この timeout を守る: 超えると SDK は答え無しのまま作業者を畳み、`limit_reached` の経路（`recordCutOff`）を通らず、完了の配達が働かないため
// SDK の既定値に頼らず matcher に明示する: 既定値は未確認のため
export const SUBAGENT_STOP_HOOK_TIMEOUT_SECONDS =
  Math.ceil(SUBAGENT_BACKGROUND_WAIT_MS / 1000) + 120;
const PRE_COMPACT_HOOK_TIMEOUT_SECONDS = 120;

export const CLAUDE_PROVIDER: AgentProvider = {
  id: 'claude',
  displayName: 'Claude',
  capabilities: { usage: true },
};

function toAgentToolAuditRecord(input: unknown): AgentToolAuditRecord {
  const raw = input as Partial<PostToolUseHookInput> | null | undefined;
  return {
    ...(typeof raw?.tool_name === 'string' ? { toolName: raw.tool_name } : {}),
    toolInput: raw?.tool_input,
    toolResponse: raw?.tool_response,
    ...(typeof raw?.transcript_path === 'string' ? { transcriptPath: raw.transcript_path } : {}),
    ...(typeof raw?.cwd === 'string' ? { cwd: raw.cwd } : {}),
    ...(typeof raw?.effort?.level === 'string' ? { effortLevel: raw.effort.level } : {}),
    ...(typeof raw?.agent_id === 'string' ? { agentId: raw.agent_id } : {}),
    ...(typeof raw?.agent_type === 'string' ? { agentType: raw.agent_type } : {}),
    ...(typeof raw?.tool_use_id === 'string' ? { toolUseId: raw.tool_use_id } : {}),
  };
}

function toAgentToolAuditFailureRecord(input: unknown): AgentToolAuditFailureRecord {
  const raw = input as Partial<PostToolUseFailureHookInput> | null | undefined;
  return {
    ...(typeof raw?.tool_name === 'string' ? { toolName: raw.tool_name } : {}),
    toolInput: raw?.tool_input,
    ...(typeof raw?.transcript_path === 'string' ? { transcriptPath: raw.transcript_path } : {}),
    ...(typeof raw?.effort?.level === 'string' ? { effortLevel: raw.effort.level } : {}),
    ...(typeof raw?.agent_id === 'string' ? { agentId: raw.agent_id } : {}),
    ...(typeof raw?.agent_type === 'string' ? { agentType: raw.agent_type } : {}),
    ...(typeof raw?.error === 'string' ? { error: raw.error } : {}),
    ...(raw?.is_interrupt === undefined ? {} : { isInterrupt: raw.is_interrupt }),
    ...(typeof raw?.tool_use_id === 'string' ? { toolUseId: raw.tool_use_id } : {}),
  };
}

// 未知の kind が渡ったときの倒れ先: 投げずに `noteBackgroundFailure` で跡だけ残し、安全側（`{ continue: true }`）を返す
function continueOnUnknownKind(
  what: string,
  kindName: string,
  unreachable: never,
): { continue: true } {
  noteBackgroundFailure(
    what,
    '',
    new Error(`未知の ${kindName}.kind が渡った: ${JSON.stringify(unreachable)}`),
  );
  return { continue: true };
}

// 観測フックの共通の形: 中立の記録へ写して渡し、常に `{ continue: true }` を返す。投げた例外は握らない。
// `await` を保つ: PreCompact は compaction がこのフックの返り値を待つので、退避・蒸留の完了を待ってから返す意味を変えないため
// `signal` は PreCompact の記録だけが使う
function wrapObservationHook<T>(
  hook: AgentObservationHook<T>,
  toRecord: (input: unknown, signal: AbortSignal | undefined) => T,
): HookCallback {
  return async (input, _toolUseId, options) => {
    await hook(toRecord(input, options?.signal));
    return { continue: true };
  };
}

// クローン本体とマネージャーの PreCompact: 観測の記録を渡したうえで、要約への指示を `systemMessage` で返す（指示の中身は層ごとに別）。
// 指示を足す口はこの返り値だけである（`hookSpecificOutput` に PreCompact の型は無い。同梱 CLI は返り値の `systemMessage` を要約の追加の指示に使う）。
// 観測のフックは投げた例外を握らず投げ返す（`wrapObservationHook` と同じ）: 指示を足すためだけに、退避・蒸留の失敗の扱いを変えないため
function wrapPreCompactHookWithInstructions(
  hook: AgentObservationHook<AgentPreCompactRecord>,
  instructions: string,
): HookCallback {
  return async (input, _toolUseId, options) => {
    await hook(toAgentPreCompactRecord(input, options?.signal));
    return { continue: true, systemMessage: instructions };
  };
}

function toAgentPreCompactRecord(
  input: unknown,
  signal: AbortSignal | undefined,
): AgentPreCompactRecord {
  const raw = input as Partial<PreCompactHookInput> | null | undefined;
  return {
    ...(typeof raw?.transcript_path === 'string' ? { transcriptPath: raw.transcript_path } : {}),
    ...(typeof raw?.session_id === 'string' ? { sessionId: raw.session_id } : {}),
    ...(signal === undefined ? {} : { signal }),
  };
}

function toAgentStopRecord(input: unknown): AgentStopRecord {
  try {
    const raw = input as Partial<StopHookInput> | null | undefined;
    return {
      ...(Array.isArray(raw?.background_tasks) ? { backgroundTasks: raw.background_tasks } : {}),
      ...(Array.isArray(raw?.session_crons) ? { sessionCrons: raw.session_crons } : {}),
      ...(typeof raw?.stop_hook_active === 'boolean'
        ? { stopHookActive: raw.stop_hook_active }
        : {}),
    };
  } catch (error: unknown) {
    return { readError: error };
  }
}

function toAgentSessionStartRecord(input: unknown): AgentSessionStartRecord {
  const raw = input as Partial<SessionStartHookInput> | null | undefined;
  return typeof raw?.source === 'string' ? { source: raw.source } : {};
}

// 投げても握って `{ continue: true }` を返す: 言語の知らせのためにセッションを開けなくしないため
function wrapSessionStartHook(hook: AgentSessionStartHook): HookCallback {
  return async (input) => {
    try {
      const additionalContext = await hook(toAgentSessionStartRecord(input));
      if (additionalContext === null) return { continue: true };
      return {
        continue: true,
        hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext },
      };
    } catch (error: unknown) {
      noteBackgroundFailure('SessionStart の文脈の追加', '', error);
      return { continue: true };
    }
  };
}

function toAgentPreToolRecord(input: unknown): AgentPreToolRecord {
  const raw = input as Partial<PreToolUseHookInput> | null | undefined;
  return {
    ...(typeof raw?.tool_name === 'string' ? { toolName: raw.tool_name } : {}),
    toolInput: raw?.tool_input,
    ...(typeof raw?.agent_id === 'string' ? { agentId: raw.agent_id } : {}),
    ...(typeof raw?.agent_type === 'string' ? { agentType: raw.agent_type } : {}),
    ...(typeof raw?.tool_use_id === 'string' ? { toolUseId: raw.tool_use_id } : {}),
  };
}

// `default` 節で投げない: このフックは SDK のツール実行の経路に載っており、例外を投げるとそのターン全体が壊れるため。安全側（`{ continue: true }`）へ倒し、`noteBackgroundFailure` で跡だけ残す
function wrapPreToolHook(hook: AgentPreToolHook): HookCallback {
  return async (input) => {
    const decision = await hook(toAgentPreToolRecord(input));
    switch (decision.kind) {
      case 'continue':
        return { continue: true };
      case 'allow':
      case 'ask':
        return {
          continue: true,
          hookSpecificOutput: {
            hookEventName: 'PreToolUse',
            permissionDecision: decision.kind,
            permissionDecisionReason: decision.reason,
          },
        };
      case 'deny':
        return {
          continue: true,
          hookSpecificOutput: {
            hookEventName: 'PreToolUse',
            permissionDecision: 'deny',
            permissionDecisionReason: decision.reason,
          },
        };
      default:
        return continueOnUnknownKind(
          'PreToolUse の中立な判断の包み直し',
          'AgentPreToolDecision',
          decision,
        );
    }
  };
}

function toAgentPermissionDeniedRecord(
  input: unknown,
  signal: AbortSignal,
): AgentPermissionDeniedRecord {
  const raw = input as Partial<PermissionDeniedHookInput> | null | undefined;
  return {
    ...(typeof raw?.tool_name === 'string' ? { toolName: raw.tool_name } : {}),
    toolInput: raw?.tool_input,
    ...(typeof raw?.tool_use_id === 'string' ? { toolUseId: raw.tool_use_id } : {}),
    ...(typeof raw?.reason === 'string' ? { reason: raw.reason } : {}),
    ...(typeof raw?.agent_id === 'string' ? { agentId: raw.agent_id } : {}),
    ...(typeof raw?.agent_type === 'string' ? { agentType: raw.agent_type } : {}),
    signal,
  };
}

// `retry: false` を明示せず省く: 「不在」と「明示的な false」を型のうえで区別する必要が今のところ無いため
// `default` 節で投げない: フックの中で例外を投げるとそのターンが壊れるため。安全側（`{ continue: true }`）へ倒し、`noteBackgroundFailure` で跡だけ残す
function wrapPermissionDeniedHook(hook: AgentPermissionDeniedHook): HookCallback {
  return async (input, _toolUseID, options) => {
    const decision = await hook(toAgentPermissionDeniedRecord(input, options.signal));
    switch (decision.kind) {
      case 'retry':
        return {
          continue: true,
          hookSpecificOutput: { hookEventName: 'PermissionDenied', retry: true },
        };
      case 'no-retry':
        return { continue: true };
      default:
        return continueOnUnknownKind(
          'PermissionDenied の中立な判断の包み直し',
          'AgentPermissionDeniedDecision',
          decision,
        );
    }
  };
}

function toAgentSubagentStopRecord(input: unknown): AgentSubagentStopRecord {
  try {
    const raw = input as Partial<SubagentStopHookInput> | null | undefined;
    return {
      ...(Array.isArray(raw?.background_tasks) ? { backgroundTasks: raw.background_tasks } : {}),
      ...(Array.isArray(raw?.session_crons) ? { sessionCrons: raw.session_crons } : {}),
      ...(typeof raw?.agent_id === 'string' ? { agentId: raw.agent_id } : {}),
      ...(typeof raw?.agent_type === 'string' ? { agentType: raw.agent_type } : {}),
      ...(typeof raw?.stop_hook_active === 'boolean'
        ? { stopHookActive: raw.stop_hook_active }
        : {}),
    };
  } catch (error: unknown) {
    return { readError: error };
  }
}

// `default` 節で投げない: このフックはツール実行・作業者継続の経路に載っており、例外を投げるとそのターン・作業者のターンが壊れるため。安全側（`{ continue: true }`）へ倒し、`noteBackgroundFailure` で跡だけ残す
function wrapContextHook<T>(
  hookEventName: 'PostToolUse' | 'SubagentStop',
  hook: AgentContextHook<T>,
  toRecord: (input: unknown) => T,
): HookCallback {
  return async (input) => {
    const outcome = await hook(toRecord(input));
    switch (outcome.kind) {
      case 'continue':
        return { continue: true };
      case 'addContext':
        return {
          continue: true,
          hookSpecificOutput: { hookEventName, additionalContext: outcome.text },
        };
      default:
        return continueOnUnknownKind(
          `${hookEventName} の中立な文脈の包み直し`,
          'AgentContextOutcome',
          outcome,
        );
    }
  };
}

// 自作のインプロセス MCP を最後に置いて必ず勝たせる: 入口でも同じ名前を拒むが守りを1枚に寄せず、同じ名前が来ても自分の道具が人間の登録に差し替わらないようにするため
// 本セッションと蒸留で同じ関数を通す: 片方だけ人間の連携が見えると、人格の書き手（蒸留）だけが別の手を持つため
export function cloneMcpServers(
  own: McpServerConfig,
  external: Readonly<Record<string, McpServerConfig>> | undefined,
): Record<string, McpServerConfig> {
  return { ...(external ?? {}), [MCP_SERVER_NAME]: own };
}

// ファイルを書かず、書かれたパスだけを受ける（純粋に保つ）: 在れば SDK が argv へ載せるのはインプロセスの分だけになる
// `mcpServers` に人間の登録を残したまま `extraArgs` を足さない: SDK が `--mcp-config <JSON>` も載せ、旗が2回現れて資格が argv に残るため
function cloneMcpOptions(
  mcpServer: McpServerConfig,
  externalMcpServers: Readonly<Record<string, McpServerConfig>> | undefined,
  mcpConfigPath: string | undefined,
): Pick<Options, 'mcpServers' | 'extraArgs'> {
  const all = cloneMcpServers(mcpServer, externalMcpServers);
  if (mcpConfigPath === undefined) return { mcpServers: all };
  return {
    mcpServers: splitInProcessMcpServers(all).inProcess,
    extraArgs: { 'mcp-config': mcpConfigPath },
  };
}

interface ClonePluginRequest {
  path: string;
  skipMcpDiscovery: boolean;
}

/** 空なら欄ごと省く（空配列を渡すと SDK へ「plugin 0本」と明示することになり、既定との差が出る）。 */
function clonePluginOptions(
  plugins: readonly ClonePluginRequest[] | undefined,
): Pick<Options, 'plugins'> {
  if (plugins === undefined || plugins.length === 0) return {};
  return {
    plugins: plugins.map((plugin) => ({
      type: 'local' as const,
      path: plugin.path,
      skipMcpDiscovery: plugin.skipMcpDiscovery,
    })),
  };
}

/**
 * CLI がモデルを黙って古い版へ降ろすのを止める。
 *
 * CLI は最新版を断られると、帯の中のはしご（opus なら 5.5 → 5 → 4.8 …）を下へ降りてターンを続ける
 * （同梱の CLI 2.1.292 で確認。`CLAUDE_CODE_NO_MODEL_FALLBACK` が真なら止まる）。これは層とモデル帯の対応を
 * 実装が人間の承認なしに動かす形である（AGENTS.md 地雷5）。降りる代わりに断られたターンは失敗として表へ出し、
 * 枠の扱いは既存の経路（`rate_limit_event` → 鍵の回し手）とクローンの判断へ回す。
 *
 * **アカウントごとに配られるモデルカタログ（`CLAUDE_CODE_MODEL_CATALOG`）は止めない**: 別名の行き先を同梱の
 * CLI より先に新しい版へ動かす経路でもあり、止めると「最新」が SDK の更新とデプロイの分だけ遅れるため。
 *
 * **既に値が置かれていれば上書きしない**: 人間が器やプロファイルで明示した選択を、ここが黙って覆さないため。
 */
const NO_MODEL_FALLBACK_ENV_KEY = 'CLAUDE_CODE_NO_MODEL_FALLBACK';

/**
 * クローン（本セッション・蒸留）とマネージャーの層で、CLI のセッションの題名づけを止める。
 *
 * CLI はセッションの最初の発言を受けると、題名を付けるためだけに主モデルへ要求をもう1本出す
 * （同梱の CLI 2.1.293 で確認。`querySource: "generate_session_title"`。`CLAUDE_CODE_DISABLE_TERMINAL_TITLE`
 * が真なら出ない）。alteroid はこの題名をどこでも読まないので、出しても枠を焼くだけである（#4269）。
 * 作業者は親と同じプロセスで走るサブエージェントで、題名づけの対象ではない。
 *
 * **既に値が置かれていれば上書きしない**: モデルの降格を止める分と同じ理由。
 */
const NO_SESSION_TITLE_ENV_KEY = 'CLAUDE_CODE_DISABLE_TERMINAL_TITLE';

/**
 * 別のアカウント・鍵で始まったセッションの resume を CLI が止める判定を外す。
 *
 * 同梱の CLI 2.1.341 は、別のアカウントや API キーで始まったセッションを続ける前に止まるようになった（段階的に配布中）。
 * alteroid はトークンのプールで鍵を回し、回った先の別アカウントの鍵で同じセッションを resume するのが日常なので、
 * これが効くと鍵が回るたびにクローン・担当・作業者が止まる。SDK の起動（stream-json）にこの判定が効くかは
 * バンドルが AOT で読めず、偽の API でも配布の旗を立てられないので確かめられていない。効くものとして先に外す。
 * 作業者は担当と同じプロセスで走るので、担当の env で足りる。
 *
 * **既に値が置かれていれば上書きしない**: モデルの降格を止める分と同じ理由。
 */
// [changelog 2.1.341]
// Changed `claude -p` to stop before continuing another account's or API key's session (rolling out). `--allow-account-switch` or `CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG=1` lets it continue
const NO_ACCOUNT_SWITCH_STOP_ENV_KEY = 'CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG';

/** 空文字・空白だけは「置いていない」と読む（器が `${VAR:-}` で空を渡しても効かせる）。 */
function isEnvSet(env: NodeJS.ProcessEnv, key: string): boolean {
  return (env[key] ?? '').trim() !== '';
}

/**
 * クローン本体のセッションの自動要約の窓（トークン）の既定値。
 *
 * 窓を置かないと SDK の既定（1M の窓のモデルで約 967k）まで文脈が伸び、毎ターンの読み直しの量がそこへ向かって増え続ける。
 * 350k は、窓を絞って要約を早めに起こす値（オーナー決定。要約の指示は `CLONE_COMPACTION_INSTRUCTIONS`）。
 * CLI が受け付ける範囲は 100k〜1M（`500k` の形で書ける）。
 */
export const CLONE_AUTO_COMPACT_WINDOW_DEFAULT = '350k';

const AUTO_COMPACT_WINDOW_ENV_KEY = 'CLAUDE_CODE_AUTO_COMPACT_WINDOW';

/**
 * クローン本体の env に自動要約の窓の既定値を足した新しい env（渡された env は書き換えない）。
 *
 * **既に値が置かれていれば上書きしない**: 環境変数でも実行環境プロファイル（`profile_write`）でも、人間やクローンが
 * 環境ごとに窓を決められるようにするため（`auto` や別の値もそのまま通る）。空文字・空白だけは「置いていない」と読む。
 * `settings` では渡さない: CLI は env が置かれていれば env を優先するので、`settings` に載せると env での上書きと食い違う。
 */
export function withCloneAutoCompactWindow(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return withDefaultAutoCompactWindow(env, CLONE_AUTO_COMPACT_WINDOW_DEFAULT);
}

function withDefaultAutoCompactWindow(env: NodeJS.ProcessEnv, window: string): NodeJS.ProcessEnv {
  if (isEnvSet(env, AUTO_COMPACT_WINDOW_ENV_KEY)) return { ...env };
  return { ...env, [AUTO_COMPACT_WINDOW_ENV_KEY]: window };
}

/**
 * マネージャーのセッションの自動要約の窓（トークン）の既定値。
 *
 * Why: 窓を置かないとマネージャーの文脈は 1M の窓で約 967k まで伸びる。器の入れ替え後の resume や 1 時間を超える
 * 待ちのあと、文脈まるごとのキャッシュの作り直しが毎回起きる。実測（teto・2026-11-24 JST・mgr-7d563c49）:
 * 文脈は 727k〜862k、Opus の作り直し 7 回で $46.7（その日の Opus の費用 $59.6 のうち）。
 * 作業者は同じプロセスで走るので、作業者の要約にもこの窓が効く見込み（本物の CLI では確かめていない）。
 * 上書きの規則は `withCloneAutoCompactWindow` と同じ（env に置かれていれば尊重・空は未設定と読む・`settings` には載せない）。
 */
export const MANAGER_AUTO_COMPACT_WINDOW_DEFAULT = '350k';

/** マネージャーの env に自動要約の窓の既定値を足した新しい env（置かれていれば上書きしない。渡された env は書き換えない）。 */
export function withManagerAutoCompactWindow(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return withDefaultAutoCompactWindow(env, MANAGER_AUTO_COMPACT_WINDOW_DEFAULT);
}

/**
 * マネージャーの作業者（サブエージェント）のキャッシュの寿命の既定値。
 *
 * CLI は主の会話にはサブスクで 1 時間の寿命を自動で付けるが、サブエージェントには付けない（下の `Settings` の逐語）。
 * 同梱の CLI を偽の API に向けて、作業者の要求の `cache_control` に `ttl` が無い（5 分）ことを確かめた（`real-cli-worker-cache-ttl.test.ts`）。
 * 作業者はテスト・ビルド・CI の待ちで1回の道具に5分を超えて止まり、背景の作業者はマネージャーの
 * 報告とマージの往復のあいだ止まってから SendMessage で起こし直される。どちらも次の要求で作業者の文脈を丸ごと書き直す。
 * 台帳の実測（2026-11-20 JST）では、作り直しの大半はマネージャー本体（Opus）ではなく作業者（Sonnet）の側にあった。
 *
 * `ENABLE_PROMPT_CACHING_1H` を使わない: 主の会話の寿命まで 1 時間に固定し、API キーの器で CLI の自動判定（5 分）を覆すため。
 * `settings` ではなく env で渡す: env は settings より優先されるので、人間が env やプロファイルで `5m` と置けば降りられるため。
 */
// [sdk-verbatim Settings.subagentPromptCacheTtl]
// Unset = automatic (5 minutes unless ENABLE_PROMPT_CACHING_1H=1). The CLAUDE_CODE_SUBAGENT_PROMPT_CACHE_TTL environment variable takes precedence.
export const MANAGER_WORKER_CACHE_TTL_DEFAULT = '1h';

const SUBAGENT_PROMPT_CACHE_TTL_ENV_KEY = 'CLAUDE_CODE_SUBAGENT_PROMPT_CACHE_TTL';

/** マネージャーの env に作業者のキャッシュの寿命の既定値を足した新しい env（置かれていれば上書きしない。渡された env は書き換えない）。 */
export function withManagerWorkerCacheTtl(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  if (isEnvSet(env, SUBAGENT_PROMPT_CACHE_TTL_ENV_KEY)) return { ...env };
  return { ...env, [SUBAGENT_PROMPT_CACHE_TTL_ENV_KEY]: MANAGER_WORKER_CACHE_TTL_DEFAULT };
}

/**
 * サブエージェント（作業者）のモデルの env。人間が worker 層（設定画面・CLI・`ALTEROID_WORKER_MODEL`）を置いたときだけ渡す。
 *
 * 置かれていなければ何も足さない: Claude Code の標準（マネージャーのモデルを継ぐ）に任せるため。
 * 渡された env に人間が `CLAUDE_CODE_SUBAGENT_MODEL` を置いていても、alteroid の worker 層が未設定ならそれを消さない。
 * worker 層が置かれていればそちらを優先する（設定画面の値が env の値に負けると、置いたはずのモデルが走らないため）。
 * 値は検証しない（`model-tier.ts` と同じ。読めない値は CLI が弾く）。渡された env は書き換えない。
 */
export const SUBAGENT_MODEL_ENV_KEY = 'CLAUDE_CODE_SUBAGENT_MODEL';

export function withManagerSubagentModel(
  env: NodeJS.ProcessEnv,
  workerModel: string | undefined,
): NodeJS.ProcessEnv {
  if (workerModel === undefined) return { ...env };
  return { ...env, [SUBAGENT_MODEL_ENV_KEY]: workerModel };
}

/** モデルの降格止め → 題名づけ止め → 別アカウントの resume 止めを外す、の順に、置かれていない鍵だけ '1' を足した新しい env（渡された env は書き換えない）。 */
export function withCliSessionEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const out = { ...env };
  for (const key of [
    NO_MODEL_FALLBACK_ENV_KEY,
    NO_SESSION_TITLE_ENV_KEY,
    NO_ACCOUNT_SWITCH_STOP_ENV_KEY,
  ]) {
    if (!isEnvSet(env, key)) out[key] = '1';
  }
  return out;
}

/**
 * クローン（本セッション・蒸留）とマネージャーの層で、CLI がコミットと PR 本文の末尾に付けさせる帰属の行を消す（#4480）。
 *
 * 既定のままだと、CLI は最初の発言に「コミットの末尾に `Co-Authored-By: Claude …`、PR 本文の末尾に
 * `🤖 Generated with [Claude Code](…)` を付けよ」という知らせを差し込み、`agents` の作業者の要求にも同じものが載る
 * （同梱の CLI を偽の API に向けて確かめた。`real-cli-attribution.test.ts`）。依頼文で止めても、この知らせと食い違って付いてしまう。
 * オーナーの決定は「付けない」（AGENTS.md のトレーラ・フッタの節）。
 *
 * `Options.settings` は利用者の設定の中で最も優先されるので、人間の settings.json の帰属の文面より空が勝つ。
 */
// [sdk-verbatim Settings.attribution]
// Older Claude Code versions reject true or false here, so use the object form in settings files shared across versions.
export const NO_ATTRIBUTION_SETTINGS = { attribution: { commit: '', pr: '' } } as const;

/**
 * 本番デプロイ（release-prod）の起動を確認に上げる規則。かつては PreToolUse の hook（`bash-release-prod-guard.ts`、#2884・#2952）が
 * 立てていた門を、マネージャーのセッションの settings の `permissions.ask` へ移した（#7035。人間が自分で Claude Code を使うときにも在る道具で表す）。
 * 規則で表す代わりに、`gh run view … release-prod.yml` のような読みも確認に上がる（偽陽性は受け入れ済み）。
 * 大文字の綴りは規則が大小文字を区別するので別に置く。マネージャー本体と標準のサブエージェントの両方で効くことは
 * `real-cli-release-prod-ask.test.ts` が同梱の CLI で確かめる。
 */
export const RELEASE_PROD_ASK_RULES = [
  'Bash(*gh *release-prod*)',
  'Bash(*gh *RELEASE-PROD*)',
  'Bash(*gh *release/prod*)',
] as const;

/**
 * inline の `settings` を CLI へ渡す経路。今の挙動（`--settings` の1本の旗）を明示して固定する。
 *
 * SDK 0.3.346 では、未指定は `'argv'` と同じに動く。違いは非推奨の警告（`CLAUDE_SDK_SETTINGS_ARGV_DEPRECATED`）が
 * 出ることだけである（同梱の `sdk.mjs` を読んで確認）。警告が出るのは、`spawnClaudeCodeProcess` を渡すマネージャーだけ。
 * クローン本体と蒸留にも置く: SDK は将来の版で既定を `'initialize'` に変えると予告しており、置かないと版を上げた日に
 * 起動の形が黙って変わるため。
 * `'initialize'` にしない: 同梱の CLI 2.1.346 を偽の API に向けた試しでは、settings はどちらでも親と作業者に効き、
 * 最初の要求までの時間にも差は見えなかった。ただし `'initialize'` は「CLI が settings を確かめるまで、最初の prompt と
 * Query の要求（`applyFlagSettings` など）を待たせ、確かめられなければセッションを終える」形である。
 * alteroid の settings には資格が載らない（帰属・auto-memory・言語だけ）ので、command line に残っても困らない。
 * 切り替えるなら、起動の失敗の扱いと合わせて別に決める。
 */
// [sdk-verbatim Options.settingsDelivery]
// A future release defaults to `'initialize'`. Until then, an app that sets
export const SETTINGS_DELIVERY = 'argv' as const;

/**
 * 同梱の CLI は、`tools` を preset のままにすると Grep / Glob を外し、検索を Bash の `find` / `grep` へ寄せる
 * （CLI 2.1.318 で確認。`Grep` を呼ぶと `No such tool available: Grep` が返る）。Grep / Glob を `allowedTools` に
 * 名指しすると戻る。クローン・担当・作業者の全員に渡す（作業者は親の道具を継ぐ）。`real-cli-search-tools.test.ts` が本物の CLI で固定する。
 *
 * 素の `'Grep'` / `'Glob'` にしない: 素の名前は道具全体を確認なしで通すので、作業ディレクトリの外の検索まで
 * `canUseTool` を経ずに通り、Read より広く読めるようになるため。範囲は作業ディレクトリの中（既定でも確認なしに読める所）に限り、
 * 外は Read と同じく確認へ回す。`tools` に書かない: 明示リストは preset 一式を置き換え、能力の削除になるため。
 */
// [sdk-verbatim Options.tools]
// dedicated Grep/Glob tools. List Grep/Glob here or in `allowedTools` to get them.
export const SEARCH_TOOLS_OPT_IN: readonly string[] = ['Grep(./**)', 'Glob(./**)'];

// 本セッション（`buildCloneSessionOptions`）と蒸留（`buildCloneDistillOptions`）が共に取る欄
interface CloneOptionsRequestBase {
  model: string;
  permissionMode: PermissionModeName;
  mcpServer: McpServerConfig;
  externalMcpServers?: Readonly<Record<string, McpServerConfig>>;
  /** インプロセス以外の MCP 登録を書いたファイル（`clone-mcp-config-file.ts`）。在れば `--mcp-config` はそのパスだけを指す。 */
  mcpConfigPath?: string;
  /** 展開済みの plugin（`Options.plugins` の `type: 'local'` へ写す）。省略・空なら欄ごと省く。 */
  plugins?: readonly ClonePluginRequest[];
  systemPrompt: string;
  env: NodeJS.ProcessEnv;
  cwd?: string;
  onPostToolUseFailure: AgentObservationHook<AgentToolAuditFailureRecord>;
}

// 本セッションと蒸留で同じ配置にする: 片方だけ道具や設定が違うと、人格の書き手（蒸留）だけが別の頭になるため
// 違うのは `settings` だけで、引数で受ける。`cwd` 以降は各 builder が足す
function cloneBaseOptions(
  request: CloneOptionsRequestBase,
  settings: Options['settings'],
): Options {
  return {
    model: request.model,
    // `tools` を渡さない: 明示リストで絞ると能力の削除になるため
    // [sdk-verbatim Options.allowedTools]
    // To restrict which tools are available, use the `tools` option instead.
    allowedTools: [...CLONE_ALLOWED_TOOLS, ...SEARCH_TOOLS_OPT_IN],
    // `default` のまま道具を渡さない: このセッションには `canUseTool` が無く、SDK は確認相手が居ないとき `ask` をそのまま拒否で終わらせるため
    // `canUseTool` を繋がない: クローンは長寿命セッション1本で全ターンが直列に通るので、人間の回答を待って止めると止まるのが全部になるため
    permissionMode: request.permissionMode,
    ...cloneMcpOptions(request.mcpServer, request.externalMcpServers, request.mcpConfigPath),
    ...clonePluginOptions(request.plugins),
    systemPrompt: request.systemPrompt,
    // `settingSources` を `[]` にしない: 人間が Claude Code で使っている MCP 連携がクローンから1つも見えなくなる（能力の削除）ため
    settingSources: ['user', 'project', 'local'],
    settings,
    settingsDelivery: SETTINGS_DELIVERY,
    // `skills: 'all'` を明示し、名前を列挙しない: 省くと CLI の既定に委ねて器によって引けるものが変わり、列挙するとスキルが増えたときに追いつかないため
    skills: 'all',
    env: withCliSessionEnv(request.env),
  };
}

// `PostToolUse` と `PostToolUseFailure` の片方だけを登録しない: 排他に発火するので両方登録しても二重記録にならず、片方だけだと失敗・中断した道具呼び出しが日誌に1件も残らないため
function postToolUseFailureMatchers(hook: AgentObservationHook<AgentToolAuditFailureRecord>) {
  return [
    {
      hooks: [wrapObservationHook(hook, toAgentToolAuditFailureRecord)],
    },
  ];
}

export interface CloneSessionOptionsRequest extends CloneOptionsRequestBase {
  resume: string | null;
  sessionStore?: SessionStore;
  onPreCompact: AgentObservationHook<AgentPreCompactRecord>;
  onPostToolUse: AgentOptionalContextHook<AgentToolAuditRecord>;
  onPreToolUse: AgentPreToolHook;
  // `buildCloneDistillOptions`（蒸留）には配線しない: 蒸留は `Task` を呼ばない設計で、`SubagentStop` が発火する前提が無いため
  onSubagentStop: AgentObservationHook<AgentSubagentStopRecord>;
}

export function buildCloneSessionOptions(request: CloneSessionOptionsRequest): Options {
  const {
    cwd,
    resume,
    sessionStore,
    onPreCompact,
    onPostToolUse,
    onPostToolUseFailure,
    onPreToolUse,
    onSubagentStop,
  } = request;

  return {
    ...cloneBaseOptions(request, { ...NO_ATTRIBUTION_SETTINGS }),
    // 本セッションだけに足す: 蒸留は1回きりで会話を持ち越さず、要約が走る場面が無い。マネージャーには別の既定を `buildManagerSessionOptions` で入れる（`withManagerAutoCompactWindow`）
    env: withCloneAutoCompactWindow(withCliSessionEnv(request.env)),
    includePartialMessages: true,
    ...(cwd === undefined ? {} : { cwd }),
    ...(resume === null ? {} : { resume }),
    ...(sessionStore === undefined ? {} : { sessionStore }),
    hooks: {
      PreToolUse: [
        {
          hooks: [wrapPreToolHook(onPreToolUse)],
        },
      ],
      PreCompact: [
        {
          timeout: PRE_COMPACT_HOOK_TIMEOUT_SECONDS,
          hooks: [wrapPreCompactHookWithInstructions(onPreCompact, CLONE_COMPACTION_INSTRUCTIONS)],
        },
      ],
      // effort を `PreCompact` で拾わない: `PreCompact` はセッション生涯に対して1本のフックで、`BaseHookInput.effort` はツール実行の文脈で発火するフックにしか付かないため
      PostToolUse: [
        {
          hooks: [
            wrapContextHook(
              'PostToolUse',
              async (record: AgentToolAuditRecord): Promise<AgentContextOutcome> =>
                (await onPostToolUse(record)) ?? { kind: 'continue' },
              toAgentToolAuditRecord,
            ),
          ],
        },
      ],
      PostToolUseFailure: postToolUseFailureMatchers(onPostToolUseFailure),
      SubagentStop: [
        {
          hooks: [wrapObservationHook(onSubagentStop, toAgentSubagentStopRecord)],
        },
      ],
    },
  };
}

interface CloneDistillOptionsRequest extends CloneOptionsRequestBase {
  onPostToolUse: AgentObservationHook<AgentToolAuditRecord>;
}

export function buildCloneDistillOptions(request: CloneDistillOptionsRequest): Options {
  const { cwd, onPostToolUse, onPostToolUseFailure } = request;

  return {
    ...cloneBaseOptions(request, { ...NO_ATTRIBUTION_SETTINGS }),
    persistSession: false,
    ...(cwd === undefined ? {} : { cwd }),
    // 監査も蒸留側に登録する: 記録が片方に無いと「蒸留のターンで何をしたか」がどこにも残らないため
    hooks: {
      PostToolUse: [{ hooks: [wrapObservationHook(onPostToolUse, toAgentToolAuditRecord)] }],
      // 蒸留の失敗も記録する: 蒸留は `memory_write` を叩く経路で、失敗を記録しないと「記憶が書かれなかった」が静かに落ちるため
      PostToolUseFailure: postToolUseFailureMatchers(onPostToolUseFailure),
    },
  };
}

interface ManagerSessionOptionsRequest {
  model: string;
  permissionMode: PermissionModeName;
  systemPromptAppend: string;
  /** サブエージェント（作業者）の層に人間が置いたモデル。省けば何も渡さず、Claude Code の標準（マネージャーのモデルを継ぐ）に任せる。 */
  workerModel?: string;
  cwd: string;
  env: NodeJS.ProcessEnv;
  sessionStore: SessionStore;
  resume?: string;
  spawnClaudeCodeProcess?: (options: SpawnOptions) => SpawnedProcess;
  canUseTool: CanUseTool;
  // `AgentObservationHook` ではなく `AgentContextHook` に載せる: `runner.ts` の `#onPostToolUse` は打ち切り注記を追加の文脈として返す経路を持ち、`void` しか返せない `AgentObservationHook` には載らないため
  onPostToolUse: AgentContextHook<AgentToolAuditRecord>;
  // 観測フックを optional にしない: 省略できる形にすると、provider を足す側が「渡さない」ことで観測を静かに落とせるため
  onPostToolUseFailure: AgentObservationHook<AgentToolAuditFailureRecord>;
  onPreCompact: AgentObservationHook<AgentPreCompactRecord>;
  /** 省けば `SessionStart` を登録しない。担当の組み立てだけが渡す（#4995）。 */
  onSessionStart?: AgentSessionStartHook;
  // `AgentContextHook` に載せる: `runner.ts` の `#onSubagentStop` は作業者を起こし直す文脈を返す判断を含み、`AgentObservationHook` には載らないため
  onSubagentStop: AgentContextHook<AgentSubagentStopRecord>;
  onStop: AgentObservationHook<AgentStopRecord>;
  // [sdk-verbatim PreModelSwitchHookSpecificOutput]
  // > Same contract as PreToolUse: allow proceeds (skipping the interactive cache-miss confirm), deny cancels the switch, ask asks the user to confirm (a headless session refuses instead)
  onPreToolUse: AgentPreToolHook;
  onPermissionDenied: AgentPermissionDeniedHook;
  // クローン側に同じ引数を持たせない: auto-memory が「書いた本人の次のセッション」に届く前提は、使い捨てのマネージャーと違い、長寿命1本のクローンでは崩れていないため
  managerAutoMemoryEnabled: boolean;
  /** 省けば `settings.language` を載せない（今と同じ settings）。#4977 */
  reportLanguage?: ReportLanguageMode;
  mcpServers?: Readonly<Record<string, McpServerConfig>>;
  /** インプロセス以外の MCP 登録を書いたファイル（`clone-mcp-config-file.ts`）。在れば `--mcp-config` はそのパスだけを指す。 */
  mcpConfigPath?: string;
  /**
   * runner が展開した plugin（`Options.plugins` の `type: 'local'` へ写す）。省略・空なら欄ごと省く。
   * **`agents`（作業者の定義）は渡さない** — 作業者は Claude Code 標準のサブエージェントが生まれる物で、alteroid は定義を持たない。
   */
  plugins?: readonly ClonePluginRequest[];
}

// 空なら載せない: 登録を置いていない構成の挙動を動かさないため
// `mcpServers` に人間の登録を残したまま `extraArgs` を足さない: SDK が `--mcp-config <JSON>` も載せ、旗が2回現れて資格が argv に残るため
function managerMcpOptions(
  mcpServers: Readonly<Record<string, McpServerConfig>> | undefined,
  mcpConfigPath: string | undefined,
): Pick<Options, 'mcpServers' | 'extraArgs'> {
  if (mcpConfigPath === undefined) {
    return mcpServers === undefined || Object.keys(mcpServers).length === 0
      ? {}
      : { mcpServers: { ...mcpServers } };
  }
  const inProcess = splitInProcessMcpServers(mcpServers ?? {}).inProcess;
  return {
    ...(Object.keys(inProcess).length === 0 ? {} : { mcpServers: inProcess }),
    extraArgs: { 'mcp-config': mcpConfigPath },
  };
}

// `managerMcpOptions` の extraArgs と合わせて載せる: 後ろの spread が `extraArgs` を丸ごと上書きして、どちらかの旗を消さないため
function withReplayUserMessages(mcp: Pick<Options, 'mcpServers' | 'extraArgs'>): Options {
  return { ...mcp, extraArgs: { ...mcp.extraArgs, 'replay-user-messages': null } };
}

// 段落（`REPORT_LANGUAGE_PROMPT_PARAGRAPH`）を主にし、こちらは添え: 作業者にどこまで効くかは CLI の作り次第で確かめられないため（#4977）
const SDK_LANGUAGE_OF: Readonly<Record<ReportLanguageMode, string | undefined>> = {
  ja: 'japanese',
  off: undefined,
};

export function buildManagerSessionOptions(request: ManagerSessionOptionsRequest): Options {
  const {
    model,
    permissionMode,
    systemPromptAppend,
    workerModel,
    cwd,
    env,
    sessionStore,
    resume,
    spawnClaudeCodeProcess,
    canUseTool,
    onPostToolUse,
    onPostToolUseFailure,
    onPreCompact,
    onSessionStart,
    onSubagentStop,
    onStop,
    onPreToolUse,
    onPermissionDenied,
    managerAutoMemoryEnabled,
    reportLanguage,
    mcpServers,
    mcpConfigPath,
    plugins,
  } = request;
  const sdkLanguage = reportLanguage === undefined ? undefined : SDK_LANGUAGE_OF[reportLanguage];

  return {
    model,
    // `tools` と `maxTurns` を渡さない: 明示リストで絞らず、ターン数でも止めないため
    permissionMode,
    allowedTools: [...SEARCH_TOOLS_OPT_IN],
    systemPrompt: {
      type: 'preset',
      preset: 'claude_code',
      append: systemPromptAppend,
    },
    // `agents` を渡さない: 作業者は Claude Code 標準のサブエージェントが生まれる物で、alteroid 独自の定義（`worker`）は持たない。
    // かつては description・prompt・model（Sonnet 固定）を持つ定義を渡していたが、マネージャーを人間が使う Claude Code に寄せる決定（2026-12-24）で外した。
    // サブエージェントのモデルは `withManagerSubagentModel`（人間が worker 層を置いたときだけ `CLAUDE_CODE_SUBAGENT_MODEL`）で決める。
    cwd,
    // 記憶ストアの MCP 登録は `.mcp.json` とは別に `mcpServers` で渡す: Railway では `.mcp.json` の置き場が再デプロイで消え、設定だけだとこの層の連携が0本になるため
    settingSources: ['user', 'project', 'local'],
    ...withReplayUserMessages(managerMcpOptions(mcpServers, mcpConfigPath)),
    ...clonePluginOptions(plugins),
    // `skills: 'all'` を明示し、名前を列挙しない: 省くと CLI の既定に委ねて器によって引けるものが変わり、列挙するとスキルが増えたときに追いつかないため
    skills: 'all',
    env: withManagerSubagentModel(
      withManagerAutoCompactWindow(withManagerWorkerCacheTtl(withCliSessionEnv(env))),
      workerModel,
    ),
    // 生ログはデーモンへ預ける: runner は永続化の器を持たず、記憶ストアの鍵を runner に置かないため
    sessionStore,
    // [sdk-verbatim Options.settings]
    // which has the highest priority among user-controlled settings.
    // [sdk-verbatim Settings.autoMemoryEnabled]
    // Enable auto-memory for this project. When false, Claude will not read from or write to the auto-memory directory.
    // `autoMemoryEnabled` の doc に「Ignored if set in projectSettings」が付いていないことは、SDK を上げるときに目で確かめる: 不在の主張で `check:sdk-quotes` の印では確かめられないため
    // [sdk-verbatim Settings.language]
    // Preferred language for Claude responses and voice dictation (e.g., "japanese", "spanish")
    settings: {
      ...NO_ATTRIBUTION_SETTINGS,
      // マネージャー本体と標準のサブエージェントの両方の Bash に効く（`real-cli-release-prod-ask.test.ts`）。人間の settings の規則とは足し合わさる
      permissions: { ask: [...RELEASE_PROD_ASK_RULES] },
      ...(managerAutoMemoryEnabled ? {} : { autoMemoryEnabled: false }),
      ...(sdkLanguage === undefined ? {} : { language: sdkLanguage }),
    },
    settingsDelivery: SETTINGS_DELIVERY,
    ...(resume === undefined ? {} : { resume }),
    ...(spawnClaudeCodeProcess === undefined ? {} : { spawnClaudeCodeProcess }),
    canUseTool,
    hooks: {
      PreToolUse: [{ hooks: [wrapPreToolHook(onPreToolUse)] }],
      PermissionDenied: [{ hooks: [wrapPermissionDeniedHook(onPermissionDenied)] }],
      PostToolUse: [
        { hooks: [wrapContextHook('PostToolUse', onPostToolUse, toAgentToolAuditRecord)] },
      ],
      // `PostToolUse` と `PostToolUseFailure` の片方だけを登録しない: 失敗・中断した道具呼び出しが日誌に1件も残らなくなるため
      PostToolUseFailure: postToolUseFailureMatchers(onPostToolUseFailure),
      // クローンと同じ口（返り値の `systemMessage`）で、マネージャー用の指示を渡す: 窓を絞ると要約が起きるので、依頼の決まりを逐語で残させるため
      PreCompact: [
        {
          hooks: [
            wrapPreCompactHookWithInstructions(onPreCompact, MANAGER_COMPACTION_INSTRUCTIONS),
          ],
        },
      ],
      ...(onSessionStart === undefined
        ? {}
        : { SessionStart: [{ hooks: [wrapSessionStartHook(onSessionStart)] }] }),
      SubagentStop: [
        {
          timeout: SUBAGENT_STOP_HOOK_TIMEOUT_SECONDS,
          hooks: [wrapContextHook('SubagentStop', onSubagentStop, toAgentSubagentStopRecord)],
        },
      ],
      Stop: [{ hooks: [wrapObservationHook(onStop, toAgentStopRecord)] }],
    },
  };
}

// `summary` を無上限で運ばない: 日誌・報告本文・台帳のどれかが無制限の英語文言を抱えることになるため
const TASK_NOTIFICATION_SUMMARY_EXCERPT_LIMIT = 500;
// 拒否の説明も無上限で運ばない: provider の生の英文で、日誌へ載る前に長さが読めないため
const REFUSAL_EXPLANATION_EXCERPT_LIMIT = 300;

export function foldClaudeMessage(message: SDKMessage): AgentEvent[] {
  switch (message.type) {
    case 'system':
      return foldSystemMessage(message);

    case 'rate_limit_event': {
      const facts = toRateLimitFacts((message as { rate_limit_info?: unknown }).rate_limit_info);
      return facts === undefined ? [] : [{ type: 'rate_limit', facts }];
    }

    case 'stream_event': {
      const text = textDeltaOf((message as { event?: unknown }).event);
      return text === null ? [] : [{ type: 'text_delta', text }];
    }

    case 'assistant': {
      // 本文を載せず印だけを載せる: 本文の取り出し方は層によって違い、表示と報告の作法の側のため
      const errorCode = (message as { error?: unknown }).error;
      const messageId = (message as { uuid?: unknown }).uuid;
      const agentId = (message as { agent_id?: unknown }).agent_id;
      return [
        {
          type: 'assistant_message',
          parentToolUseId: parentToolUseIdOf(message),
          ...(typeof agentId === 'string' && agentId.length > 0 ? { agentId } : {}),
          blocks: contentBlocksOf((message as { message?: unknown }).message),
          ...(typeof messageId === 'string' && messageId.length > 0 ? { id: messageId } : {}),
          ...(typeof errorCode === 'string' && errorCode.trim().length > 0 ? { errorCode } : {}),
        },
      ];
    }

    // `tool_result` を含むときだけにする: 人間の発言のエコーや replay（`SDKUserMessageReplay`）を「考え始めた」と読み違えないため
    case 'user': {
      // `--replay-user-messages` の echo（担当だけが付ける）。会話へ載った時点で出るので、tool_result の判定より先に見る
      const uuid = (message as { uuid?: unknown }).uuid;
      if (
        (message as { isReplay?: unknown }).isReplay === true &&
        typeof uuid === 'string' &&
        uuid !== ''
      ) {
        return [{ type: 'input_taken', id: uuid }];
      }
      const results = contentBlocksRaw((message as { message?: unknown }).message).filter(
        (block) => (block as { type?: unknown }).type === 'tool_result',
      );
      if (results.length === 0) return [];
      // 結果が答えた tool_use の id を運ぶ（#5086。道具ごとの時間を測る鍵）。読めない id は省く
      const toolUseIds = results
        .map((block) => (block as { tool_use_id?: unknown }).tool_use_id)
        .filter((id): id is string => typeof id === 'string' && id !== '');
      const providerCancelledToolUseIds = results
        .filter(isProviderCancelledResult)
        .map((block) => (block as { tool_use_id?: unknown }).tool_use_id)
        .filter((id): id is string => typeof id === 'string' && id !== '');
      return [
        {
          type: 'tool_result',
          ...(toolUseIds.length === 0 ? {} : { toolUseIds }),
          ...(providerCancelledToolUseIds.length === 0 ? {} : { providerCancelledToolUseIds }),
          parentToolUseId: parentToolUseIdOf(message),
        },
      ];
    }

    case 'result': {
      const sessionId = (message as { session_id?: unknown }).session_id;
      // [sdk-verbatim SDKResultSuccess.modelUsage]
      // crash/startup-error results may carry zeroed usage
      // ゼロを「累積が 0 になった」として通さない: 受け取った側の基準が下がり、次に届いた本物の累積が丸ごと増分になるため
      const models = isSuccessResult(message) ? modelUsageOf(message) : undefined;
      // `result.usage` の写しも成功した result だけで絞る: 失敗した result の zero 埋めを運ぶと存在しない消費を観測したことになるため
      const mainLoopUsage = isSuccessResult(message)
        ? mainLoopUsageOf((message as { usage?: unknown }).usage)
        : undefined;
      const numTurns = isSuccessResult(message)
        ? (message as { num_turns?: unknown }).num_turns
        : undefined;
      const body = (message as { result?: unknown }).result;
      const subtype = (message as { subtype?: unknown }).subtype;
      const id = (message as { uuid?: unknown }).uuid;
      const failure = resultFailureOf(message);
      // 成否で絞らない（#5086）: 時間は失敗したターンでも測った値で、遅さの調べに要る。数値でない欄は省く
      const durationMs = (message as { duration_ms?: unknown }).duration_ms;
      const durationApiMs = (message as { duration_api_ms?: unknown }).duration_api_ms;
      const terminalReason = (message as { terminal_reason?: unknown }).terminal_reason;
      const timing = {
        ...(typeof durationMs === 'number' && Number.isFinite(durationMs) ? { durationMs } : {}),
        ...(typeof durationApiMs === 'number' && Number.isFinite(durationApiMs)
          ? { durationApiMs }
          : {}),
      };
      return [
        {
          type: 'turn_ended',
          succeeded: isSuccessResult(message),
          ...(failure === undefined ? {} : { failure }),
          body: typeof body === 'string' ? body : '',
          ...(typeof subtype === 'string' && subtype !== 'success' ? { outcome: subtype } : {}),
          errorLines: resultErrorLines(message),
          ...(models === undefined
            ? {}
            : {
                usage: {
                  models,
                  ...(typeof sessionId === 'string' ? { sessionId } : {}),
                  ...(typeof numTurns === 'number' ? { numTurns } : {}),
                  ...(mainLoopUsage === undefined ? {} : { mainLoopUsage }),
                },
              }),
          ...(Object.keys(timing).length === 0 ? {} : { timing }),
          ...(typeof terminalReason === 'string' && terminalReason !== ''
            ? { terminalReason }
            : {}),
          ...(typeof id === 'string' && id.length > 0 ? { id } : {}),
          denials: permissionDenialsOf(message).map(toAgentPermissionDenial),
        },
      ];
    }

    default:
      return [];
  }
}

// `usageTotalsSchema` に形を揃えない: `NonNullableUsage` はコストを持たず、台帳の形に寄せると存在しない値を作ることになるため
// 必須欄のどれかが数値でなければ `undefined`: SDK が版で形を変えたと見て作り物を返さないため
function mainLoopUsageOf(raw: unknown): AgentTurnUsage['mainLoopUsage'] {
  if (typeof raw !== 'object' || raw === null) return undefined;
  const usage = raw as Record<string, unknown>;
  const inputTokens = usage.input_tokens;
  const outputTokens = usage.output_tokens;
  const cacheReadInputTokens = usage.cache_read_input_tokens;
  const cacheCreationInputTokens = usage.cache_creation_input_tokens;
  if (
    typeof inputTokens !== 'number' ||
    typeof outputTokens !== 'number' ||
    typeof cacheReadInputTokens !== 'number' ||
    typeof cacheCreationInputTokens !== 'number'
  ) {
    return undefined;
  }
  return { inputTokens, outputTokens, cacheReadInputTokens, cacheCreationInputTokens };
}

function foldSystemMessage(message: SDKMessage & { type: 'system' }): AgentEvent[] {
  const subtype = (message as { subtype?: unknown }).subtype;

  if (subtype === 'init') {
    return [
      {
        type: 'session_started',
        sessionId: message.session_id,
        runtime: runtimeFactsOf(message),
      },
    ];
  }

  // 生の合図と `result.permission_denials` の両方を読む: `permissionMode: 'auto'` では `canUseTool` が呼ばれず、この合図を捨てると手が止められたことが誰にも見えないが、合図は best-effort で取りこぼしうるため
  if (subtype === 'permission_denied') {
    return [{ type: 'permission_denied', via: 'live', denial: toAgentPermissionDenial(message) }];
  }

  // 要約の始まりの合図（#5086）。`status: 'compacting'` だけを拾い、`requesting` や null（終わり）は運ばない: 終わりは `compact_boundary` が言う
  if (subtype === 'status') {
    const status = (message as { status?: unknown }).status;
    return status === 'compacting' ? [{ type: 'compaction_started' }] : [];
  }

  // 読めない形（`trigger` が2値のどちらでもない・`pre_tokens` が数値でない）は0個にする: SDK が版で形を変えたと見て作り物を返さないため
  if (subtype === 'compact_boundary') {
    const metadata = (message as { compact_metadata?: unknown }).compact_metadata;
    if (typeof metadata !== 'object' || metadata === null) return [];
    const trigger = (metadata as { trigger?: unknown }).trigger;
    const preTokens = (metadata as { pre_tokens?: unknown }).pre_tokens;
    const postTokens = (metadata as { post_tokens?: unknown }).post_tokens;
    if ((trigger !== 'manual' && trigger !== 'auto') || typeof preTokens !== 'number') return [];
    return [
      {
        type: 'compaction',
        trigger,
        preTokens,
        ...(typeof postTokens === 'number' ? { postTokens } : {}),
      },
    ];
  }

  // 拒否（safeguards 等）の構造の合図を中立の `refusal` へ畳む: 末尾の `said` の分岐で黙って捨てると、降格して再試行した拒否が日誌に跡を残さないため
  // 付帯の欄（category・explanation・original_model）が読めない形でも `refusal` 自体は返す: 合図は在り、読めないのは欄だけで、欄は省く（作り物を載せない）
  if (subtype === 'model_refusal_no_fallback' || subtype === 'model_refusal_fallback') {
    const raw = message as {
      api_refusal_category?: unknown;
      api_refusal_explanation?: unknown;
      original_model?: unknown;
    };
    return [
      {
        type: 'refusal',
        category: typeof raw.api_refusal_category === 'string' ? raw.api_refusal_category : null,
        ...(typeof raw.api_refusal_explanation === 'string' && raw.api_refusal_explanation !== ''
          ? { explanation: excerpt(raw.api_refusal_explanation, REFUSAL_EXPLANATION_EXCERPT_LIMIT) }
          : {}),
        ...(typeof raw.original_model === 'string' ? { originalModel: raw.original_model } : {}),
        fellBack: subtype === 'model_refusal_fallback',
      },
    ];
  }

  // 委譲の区間は「上限の文言」の総取りより手前で見る: 後ろに置くと `task_started` / `task_notification` がそこで無条件に捨てられて二度と読まれないため
  if (subtype === 'task_started' || subtype === 'task_notification') {
    const taskId = (message as { task_id?: unknown }).task_id;
    // 作業者を呼んだ tool_use の id: 作業者の発言の拒否の印と失敗通知を同じ作業者と束ねる鍵になる（#4996）。古い CLI は載せない
    const toolUseId = (message as { tool_use_id?: unknown }).tool_use_id;
    if (subtype === 'task_started') {
      // 作業者かどうかの判定をここでしない: 判定は `runner.ts` 側が持ち、この層は SDK の綴りを読むだけのため
      const taskType = (message as { task_type?: unknown }).task_type;
      const spawnDepth = (message as { spawn_depth?: unknown }).spawn_depth;
      return [
        {
          type: 'delegation_started',
          ...(typeof taskId === 'string' ? { taskId } : {}),
          ...(typeof toolUseId === 'string' ? { toolUseId } : {}),
          ...(typeof taskType === 'string' ? { taskType } : {}),
          ...(typeof spawnDepth === 'number' ? { spawnDepth } : {}),
        },
      ];
    }
    // `summary` は `excerpt()` で切ってから運ぶ: 作業者の打ち切り文言は英語の生文言で長さが読めないため
    const status = (message as { status?: unknown }).status;
    const summary = (message as { summary?: unknown }).summary;
    // 読めなかった `output_file` は省く: 作り物のパスを主張しないため
    const outputFile = (message as { output_file?: unknown }).output_file;
    return [
      {
        type: 'delegation_notified',
        ...(typeof taskId === 'string' ? { taskId } : {}),
        ...(typeof toolUseId === 'string' ? { toolUseId } : {}),
        ...(typeof status === 'string' ? { status } : {}),
        ...(typeof summary === 'string'
          ? { summary: excerpt(summary, TASK_NOTIFICATION_SUMMARY_EXCERPT_LIMIT) }
          : {}),
        ...(typeof outputFile === 'string' ? { outputFile } : {}),
      },
    ];
  }

  // `task_progress` / `task_updated` は見ない: 高頻度の進捗 ping と状態遷移の詳細で、ターンの契機にも区間の開閉にも要らないため
  if (subtype === 'task_progress' || subtype === 'task_updated') {
    return [];
  }

  // `background_tasks_changed` を委譲の区間の開閉に使わない: level 信号で edge と相関させられず、フォアグラウンドのまま終わる委譲は載らないため
  // `tasks` が配列でなければ0個返す: SDK が版で形を変えたと見て、作り物の「0本」を主張しないため
  if (subtype === 'background_tasks_changed') {
    const tasks = liveBackgroundTasksOf(message);
    return tasks === null ? [] : [{ type: 'background_tasks', tasks }];
  }

  // [sdk-verbatim SDKAPIRetryMessage]
  // > error_status is null for connection errors (e.g. timeouts) that had no HTTP response.
  // 捨てない: CLI が stderr に何も書かずに落ちた回、直前の再試行の状態番号（401・429 など）が落ちた理由の唯一の手がかりになるため
  if (subtype === 'api_retry') {
    const raw = message as {
      error_status?: unknown;
      error?: unknown;
      attempt?: unknown;
      max_retries?: unknown;
    };
    const status =
      typeof raw.error_status === 'number' && Number.isFinite(raw.error_status)
        ? raw.error_status
        : null;
    return [
      {
        type: 'request_retry',
        status,
        ...(typeof raw.error === 'string' && raw.error !== '' ? { error: raw.error } : {}),
        ...(typeof raw.attempt === 'number' ? { attempt: raw.attempt } : {}),
        ...(typeof raw.max_retries === 'number' ? { maxRetries: raw.max_retries } : {}),
      },
    ];
  }

  const said =
    subtype === 'notification'
      ? (message as { text?: unknown }).text
      : subtype === 'informational'
        ? (message as { content?: unknown }).content
        : undefined;
  if (typeof said !== 'string') return [];
  const notice = classifyUsageNotice(said);
  return notice === undefined ? [] : [{ type: 'usage_notice', notice }];
}

// `typeof` で検査し、読めない形は `null` のままにする: ここで読み違えて例外を投げるとセッションの起動そのものが壊れ、`mcp_servers` も形が読めなかったときに「0本」と主張する根拠が無いため
// `apiKeySource` を素通しにしない: 許可リスト（`toAccountApiKeySource`）を通さないと `self_status` が生の文字列をそのまま出すため
function runtimeFactsOf(message: SDKMessage): AgentRuntimeFacts {
  const raw = message as unknown as {
    session_id?: unknown;
    model?: unknown;
    claude_code_version?: unknown;
    apiKeySource?: unknown;
    permissionMode?: unknown;
    mcp_servers?: unknown;
    plugins?: unknown;
    plugin_errors?: unknown;
  };
  return {
    sessionId: typeof raw.session_id === 'string' ? raw.session_id : null,
    model: typeof raw.model === 'string' ? raw.model : null,
    agentVersion: typeof raw.claude_code_version === 'string' ? raw.claude_code_version : null,
    apiKeySource: toAccountApiKeySource(raw.apiKeySource) ?? null,
    permissionMode: typeof raw.permissionMode === 'string' ? raw.permissionMode : null,
    mcpServers: Array.isArray(raw.mcp_servers)
      ? raw.mcp_servers.filter(
          (entry): entry is { name: string; status: string } =>
            typeof entry === 'object' &&
            entry !== null &&
            typeof (entry as { name?: unknown }).name === 'string' &&
            typeof (entry as { status?: unknown }).status === 'string',
        )
      : null,
    pluginLoad: pluginLoadOf(raw.plugins, raw.plugin_errors),
  };
}

// plugin 作者の文字列（`name` / `version` / `message` 等）を無制限に運ばない: 日誌・画面・daemon の応答のどれかが無制限の文言を抱えることになるため
const PLUGIN_LOAD_FIELD_EXCERPT_LIMIT = 200;
const PLUGIN_LOAD_MESSAGE_EXCERPT_LIMIT = 500;
const PLUGIN_LOAD_ERRORS_MAX = 20;

// [sdk-verbatim SDKSystemMessage.plugin_errors]
// > The key is omitted when there are no errors
// > A session whose frames are persisted server-side (a Remote Control worker) always omits this key — ... an omitted key does not assert a clean load
// `plugins` が配列でなければ `null` にする: 読めない形で「plugin は0件」と主張する根拠が無いため。`plugin_errors` の省略は `errors: null` で残す（無事の断定にしない）
function pluginLoadOf(rawPlugins: unknown, rawErrors: unknown): AgentPluginLoad | null {
  if (!Array.isArray(rawPlugins)) return null;
  const plugins: AgentPluginLoad['plugins'] = [];
  for (const entry of rawPlugins) {
    if (typeof entry !== 'object' || entry === null) continue;
    const { name, version } = entry as { name?: unknown; version?: unknown };
    if (typeof name !== 'string') continue;
    plugins.push({
      name: excerpt(name, PLUGIN_LOAD_FIELD_EXCERPT_LIMIT),
      ...(typeof version === 'string'
        ? { version: excerpt(version, PLUGIN_LOAD_FIELD_EXCERPT_LIMIT) }
        : {}),
    });
  }
  if (!Array.isArray(rawErrors)) return { plugins, errors: null };
  const errors: NonNullable<AgentPluginLoad['errors']> = [];
  let errorsOmitted = 0;
  for (const entry of rawErrors) {
    if (typeof entry !== 'object' || entry === null) continue;
    const { plugin, type, message, path } = entry as {
      plugin?: unknown;
      type?: unknown;
      message?: unknown;
      path?: unknown;
    };
    if (typeof plugin !== 'string' || typeof type !== 'string' || typeof message !== 'string') {
      continue;
    }
    if (errors.length >= PLUGIN_LOAD_ERRORS_MAX) {
      errorsOmitted += 1;
      continue;
    }
    errors.push({
      plugin: excerpt(plugin, PLUGIN_LOAD_FIELD_EXCERPT_LIMIT),
      type: excerpt(type, PLUGIN_LOAD_FIELD_EXCERPT_LIMIT),
      message: excerpt(message, PLUGIN_LOAD_MESSAGE_EXCERPT_LIMIT),
      ...(typeof path === 'string' ? { path: excerpt(path, PLUGIN_LOAD_FIELD_EXCERPT_LIMIT) } : {}),
    });
  }
  return { plugins, errors, ...(errorsOmitted > 0 ? { errorsOmitted } : {}) };
}

// [sdk-verbatim SDKBackgroundTasksChangedMessage.ambient]
// > True for tasks that are not activity (every skip_transcript task, plus every live-update watcher, requested or auto-started); hosts should exclude them from activity indicators.
// `task_type` が文字列でなければ `'(不明)'` を当てる: 欄自体が壊れていても、要素の存在（背景処理が1件在ること）までは捨てないため
// [sdk-verbatim SDKBackgroundTasksChangedMessage.parent_task_id]
// > task_id of the subagent (local_agent) task whose agent launched this subagent, shell, monitor or workflow task.
// `parent_task_id` は空でない文字列のときだけ運ぶ: 担当の待ちから「終わった作業者が残したもの」を外す材料で、読めない形を親と見なすと担当自身の背景処理まで外すため
function liveBackgroundTasksOf(raw: unknown): readonly AgentLiveBackgroundTask[] | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const tasks = (raw as { tasks?: unknown }).tasks;
  if (!Array.isArray(tasks)) return null;
  const result: AgentLiveBackgroundTask[] = [];
  for (const entry of tasks) {
    if (typeof entry !== 'object' || entry === null) continue;
    const taskId = (entry as { task_id?: unknown }).task_id;
    if (typeof taskId !== 'string') continue;
    if ((entry as { ambient?: unknown }).ambient === true) continue;
    const taskType = (entry as { task_type?: unknown }).task_type;
    const parentTaskId = (entry as { parent_task_id?: unknown }).parent_task_id;
    result.push({
      id: taskId,
      taskType: typeof taskType === 'string' ? taskType : '(不明)',
      ...(typeof parentTaskId === 'string' && parentTaskId !== '' ? { parentTaskId } : {}),
    });
  }
  return result;
}

function toAgentPermissionDenial(source: unknown): AgentPermissionDenial {
  const denial = source as {
    tool_name?: unknown;
    tool_use_id?: unknown;
    tool_input?: unknown;
    decision_reason?: unknown;
    decision_reason_type?: unknown;
    message?: unknown;
    agent_id?: unknown;
    agent_type?: unknown;
  } | null;
  return {
    ...(typeof denial?.tool_name === 'string' ? { tool: denial.tool_name } : {}),
    ...(typeof denial?.tool_use_id === 'string' && denial.tool_use_id.length > 0
      ? { toolUseId: denial.tool_use_id }
      : {}),
    ...(denial?.tool_input === undefined ? {} : { input: denial.tool_input }),
    ...(typeof denial?.decision_reason === 'string' ? { reason: denial.decision_reason } : {}),
    ...(typeof denial?.decision_reason_type === 'string'
      ? { reasonType: denial.decision_reason_type }
      : {}),
    ...(typeof denial?.message === 'string' ? { message: denial.message } : {}),
    ...(typeof denial?.agent_id === 'string' ? { agentId: denial.agent_id } : {}),
    ...(typeof denial?.agent_type === 'string' ? { agentType: denial.agent_type } : {}),
  };
}

function permissionDenialsOf(message: SDKMessage): unknown[] {
  const denials = (message as { permission_denials?: unknown }).permission_denials;
  return Array.isArray(denials) ? denials.filter((entry) => entry !== null) : [];
}

function parentToolUseIdOf(message: SDKMessage): string | null {
  const value = (message as { parent_tool_use_id?: unknown }).parent_tool_use_id;
  return typeof value === 'string' ? value : null;
}

function textDeltaOf(event: unknown): string | null {
  const candidate = event as { type?: string; delta?: { type?: string; text?: unknown } };
  if (candidate.type !== 'content_block_delta') return null;
  if (candidate.delta?.type !== 'text_delta') return null;
  return typeof candidate.delta.text === 'string' ? candidate.delta.text : null;
}

/**
 * Claude Code が道具の呼び出しを、許可の判断ではない理由で取り消したときに結果へ入れる文（2.1.318 の逐語）。
 * 許可の拒否（`canUseTool` の deny・分類器・規則）ではこの文は出ない。2.1.318 でこの文になる経路は2つある:
 * - ターンの中断信号（turn の AbortController）での取り消し。中断の理由が `permission-stop`・`interrupt` 以外なら同じ文になる。
 * - 中断ではない取り消し: ホストが入力を閉じた後の呼び出しは、PreToolUse のフック（SDK のコールバック）をホストへ問い合わせられず
 *   （"Tool permission stream closed before response received"）、本体はフックの `stop` として呼び出しを取り消す。
 *   止める理由が無いのでこの文で埋まり、ターンは止まらないまま、以後の呼び出しが1件ずつ同じ文で返る（`b6e` に中断していない信号が渡る）。
 * SDK の型には載っていない文字列なので、版が上がって文言が変わったら一致しなくなる（そのときは記録と言い直しが出なくなるだけで、何も壊れない）。
 * 後ろに付け足しが続くことがあるので、照らすのは頭だけ（`isProviderCancelledResult`）。
 */
export const CLAUDE_CANCELLED_TOOL_RESULT_TEXT =
  "The user doesn't want to take this action right now. STOP what you are doing and wait for the user to tell you how to proceed.";

function isProviderCancelledResult(block: unknown): boolean {
  if ((block as { is_error?: unknown }).is_error !== true) return false;
  const content = (block as { content?: unknown }).content;
  const text =
    typeof content === 'string'
      ? content
      : Array.isArray(content)
        ? content
            .map((part) =>
              typeof (part as { text?: unknown }).text === 'string'
                ? (part as { text: string }).text
                : '',
            )
            .join('')
        : '';
  // 完全一致にしない: 本体は記憶の機能が開いていると、この文の後ろに「Note: The user's next message may contain a correction…」を
  // 足して返す（2.1.318 の結果を作る所は `content` をその付け足しの関数に通す）。本体自身もこの文を前方一致で見分けている
  return text.trimStart().startsWith(CLAUDE_CANCELLED_TOOL_RESULT_TEXT);
}

function contentBlocksRaw(message: unknown): unknown[] {
  const content = (message as { content?: unknown }).content;
  if (typeof content === 'string') return [{ type: 'text', text: content }];
  return Array.isArray(content) ? content : [];
}

// `text` でも `tool_use` でもないものを捨てずに `other` として残す: 数と順序が保たれ、層の側が「読み飛ばした塊が在った」ことを見られるため
function contentBlocksOf(message: unknown): AgentContentBlock[] {
  return contentBlocksRaw(message).map((block): AgentContentBlock => {
    const type = (block as { type?: unknown }).type;
    const text = (block as { text?: unknown }).text;
    if (type === 'text' && typeof text === 'string') return { type: 'text', text };
    const name = (block as { name?: unknown }).name;
    if (type === 'tool_use' && typeof name === 'string') {
      const id = (block as { id?: unknown }).id;
      const unparsedInputLen = unparsedInputLenOf((block as { input?: unknown }).input);
      return {
        type: 'tool_use',
        name,
        ...(typeof id === 'string' && id !== '' ? { id } : {}),
        ...(unparsedInputLen !== undefined ? { unparsedInputLen } : {}),
      };
    }
    return { type: 'other' };
  });
}

// 本体が JSON として読めない入力を断るとき、input は `{__unparsedToolInput:{raw,len}}` になる（#5313）。
// raw は記憶の本文・資格を運びうるので取り出さない。形が少しでも違えば何も返さない（普通の入力として扱う）
function unparsedInputLenOf(input: unknown): number | undefined {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) return undefined;
  const keys = Object.keys(input);
  if (keys.length !== 1 || keys[0] !== '__unparsedToolInput') return undefined;
  const inner = (input as { __unparsedToolInput?: unknown }).__unparsedToolInput;
  if (typeof inner !== 'object' || inner === null) return undefined;
  const { raw, len } = inner as { raw?: unknown; len?: unknown };
  if (typeof raw !== 'string' || typeof len !== 'number' || !Number.isFinite(len)) return undefined;
  return len;
}
