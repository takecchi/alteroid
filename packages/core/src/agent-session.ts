// `query()` の署名を共通 IF にしない: Claude 固有の制御モデルを全 provider に強いるため

import type { Readable, Writable } from 'node:stream';

import type { AgentClonePlugin } from './agent-clone-session.js';
import type { AgentEvent } from './agent-events.js';
import type {
  AgentContextHook,
  AgentObservationHook,
  AgentPermissionDeniedHook,
  AgentPreToolHook,
  AgentSessionStartHook,
  AgentStopRecord,
  AgentSubagentStopRecord,
  AgentToolAuditFailureRecord,
  AgentToolAuditRecord,
  AgentPreCompactRecord,
} from './agent-hooks.js';
import type { AgentProviderId } from './agent-ports.js';
import type { McpServers } from './mcp-servers.js';
import type { PermissionModeName } from './permission-mode.js';
import type { ReportLanguageMode } from './report-language.js';
import type { UsageTotals } from './usage.js';

export interface AgentUserInput {
  readonly text: string;
  readonly images?: readonly AgentInputImage[];
  /**
   * alteroid だけで組んだ1通なら真。その層の依頼者（クローンなら人間、担当ならクローン）が書いた言葉を含む1通は真にしない。
   * 依頼者の言葉と alteroid の注記が混ざる1通も真にしない（割るとターンの数が変わるため）。
   * Claude は auto mode の分類器が「利用者の発言」と数えないように `isSynthetic` へ写す。Codex の駆動役は対応する口が無いので読まない。
   */
  readonly synthetic?: boolean;
  /** provider が「この入力が会話に載った」と知らせる（`input_taken`）ときの照合の鍵。付けない入力は照合しない。 */
  readonly id?: string;
}

export interface AgentInputImage {
  readonly mediaType: 'image/png' | 'image/jpeg' | 'image/webp' | 'image/gif';
  readonly data: string;
  readonly name?: string;
}

export interface AgentPermissionRequest {
  readonly requestId: string | undefined;
  readonly kind: 'question' | 'permission';
  readonly toolName: string;
  readonly input: Record<string, unknown>;
  readonly reason?: string;
  /** 作業者（Task）の中の確認なら、その agent id。担当本人の確認・取れない provider では無い。 */
  readonly agentId?: string;
  /** 確認の対象の tool_use の id。取れない provider では無い（`requestId` とは別物になりうる） */
  readonly toolUseId?: string;
  readonly signal: AbortSignal;
}

export type AgentPermissionDecision =
  | { readonly behavior: 'allow'; readonly updatedInput?: Record<string, unknown> }
  | { readonly behavior: 'deny'; readonly message: string };

export type AgentPermissionHandler = (
  request: AgentPermissionRequest,
) => Promise<AgentPermissionDecision>;

export interface AgentSessionLogKey {
  readonly projectKey: string;
  readonly sessionId: string;
  readonly subpath?: string;
}

export interface AgentSessionLog {
  append(key: AgentSessionLogKey, entries: unknown[]): Promise<void>;
  load(key: AgentSessionLogKey): Promise<unknown[] | null>;
  /**
   * 主の記録に付く subpath（作業者の分）を列挙する。省略できる: 在れば SDK が resume のとき、`load` で subpath つきの鍵を引いて戻す。
   * 省略すると SDK は主の記録だけを戻す。
   */
  listSubkeys?(key: { readonly projectKey: string; readonly sessionId: string }): Promise<string[]>;
}

export interface AgentSpawnOptions {
  command: string;
  args: string[];
  cwd?: string;
  env: Record<string, string | undefined>;
  signal: AbortSignal;
}

export interface AgentChildProcess {
  stdin: Writable;
  stdout: Readable;
  readonly killed: boolean;
  readonly exitCode: number | null;
  readonly signalCode?: NodeJS.Signals | null;
  readonly pid?: number;
  kill(signal: NodeJS.Signals): boolean;
  on(event: 'exit', listener: (code: number | null, signal: NodeJS.Signals | null) => void): void;
  on(event: 'error', listener: (error: Error) => void): void;
  once(event: 'exit', listener: (code: number | null, signal: NodeJS.Signals | null) => void): void;
  once(event: 'error', listener: (error: Error) => void): void;
  off(event: 'exit', listener: (code: number | null, signal: NodeJS.Signals | null) => void): void;
  off(event: 'error', listener: (error: Error) => void): void;
}

export type AgentSpawnProcess = (options: AgentSpawnOptions) => AgentChildProcess;

export interface AgentContextUsage {
  totalTokens: number;
  rawMaxTokens: number;
  percentage: number;
  autoCompactThreshold?: number;
  isAutoCompactEnabled: boolean;
  categories?: readonly {
    name: string;
    tokens: number;
    kind: 'used' | 'free' | 'buffer' | 'deferred';
  }[];
  // `serverName` は SDK が持つ欄（#5291）。持たない駆動役のために任意にし、無い道具は畳みの側が 'unknown' へ寄せる。
  mcpTools?: readonly { name?: string; serverName?: string; tokens: number; isLoaded?: boolean }[];
  // 下の6欄の `name` / `path` / `type` は、クローンが毎ターン払っているものの中身を読むためだけに持つ（`clone-prompt-snapshot.ts`）。日誌へは畳んだ値しか書かない（`contextUsageObservationOf`）
  memoryFiles?: readonly { path?: string; type?: string; tokens: number }[];
  systemPromptSections?: readonly { name?: string; tokens: number }[];
  // SDK 組み込みの道具は、名前と大きさ（tokens）までしか取れない。説明・入力スキーマの欄は SDK の型のどこにも無い
  systemTools?: readonly { name: string; tokens: number }[];
  deferredBuiltinTools?: readonly { name: string; tokens: number; isLoaded: boolean }[];
  mcpInstructions?: readonly { serverName: string; tokens: number }[];
  // 会話の履歴の内訳。持たない駆動役のために任意にする（無い回は日誌の欄も作らない）。
  messageBreakdown?: {
    toolCallTokens: number;
    toolResultTokens: number;
    attachmentTokens: number;
    assistantMessageTokens: number;
    userMessageTokens: number;
    toolCallsByType: readonly { name: string; callTokens: number; resultTokens: number }[];
  };
}

export interface AgentManagerSession {
  // AsyncIterable にしない: async generator の層が挟まるとマイクロタスクの段数が増え、既存テストの fake が前提にしている競合の窓が動くため
  readEvents(onEvent: (event: AgentEvent) => Promise<void>): Promise<void>;
  close(): void;
  contextUsage(): Promise<AgentContextUsage>;
  sessionModelUsage(): Promise<Record<string, UsageTotals> | undefined>;
  /**
   * 走行中のセッションの許可規則（`Bash(<command>)` の形）を、渡した一覧で丸ごと置き直す（#4905）。空なら全部外す。
   * 持たない provider は口ごと省く（省いた provider では、分類器の拒否への allow は今までどおり1回だけの許可だけになる）。
   */
  setSessionAllowRules?(rules: readonly string[]): Promise<void>;
  /**
   * 走っているセッションの、以後のターンのモデルを切り替える（Claude は SDK の `Query.setModel`。streaming input の担当だけで使える）。
   * 拒否・失敗なら投げる。持たない provider（と口の無い Query）は口ごと省く: 呼び手は「切り替えられない」と断り、黙って成功にしない。
   */
  setModel?(model: string): Promise<void>;
  /**
   * CLI が initialize に答えるまで待つ。拒否・失敗なら投げる。持たない provider は口ごと省く（待たずに今までどおり進む）。
   * 開くときの規則の置き直し（`setSessionAllowRules`）は、これが解けた後に投げる: 制御要求は CLI の起動・resume の読み戻しを待たずに期限を数えるため、
   * 開いた直後に投げると、重い resume では期限に負けて人間が承認した許可が効かなくなる。
   */
  initialized?(): Promise<void>;
}

export interface AgentManagerSessionSpec {
  resume?: string;
  input: AsyncIterable<AgentUserInput>;
  model: string;
  modelPlaced?: boolean;
  permissionMode: PermissionModeName;
  strictApprovals?: boolean;
  systemPromptAppend: string;
  /**
   * サブエージェント（作業者）の層に人間が置いたモデル。省けば何も渡さず、provider の標準（マネージャーのモデルを継ぐ）に任せる。
   * 作業者の定義・プロンプトは持たない: 作業者は provider 標準のサブエージェントが生まれる物である。
   */
  workerModel?: string;
  cwd: string;
  env: NodeJS.ProcessEnv;
  managerAutoMemoryEnabled: boolean;
  /**
   * 応答の言語（#4977）。省けば何も渡さない。段落は `systemPromptAppend` に既に入っており、
   * これは provider 自身の言語の設定へ写すためだけに持つ（Claude は `Settings.language`。Codex は対応する口が無いので写さない）。
   */
  reportLanguage?: ReportLanguageMode;
  mcpServers?: McpServers;
  /**
   * 展開済みの plugin（runner が置き場へ展開したもの）。省略・空なら渡さない。
   * Codex の駆動役は渡さない（渡していないことを note に残す）。作業者（`agents`）には足さない。
   */
  plugins?: readonly AgentClonePlugin[];
  sessionLog: AgentSessionLog;
  spawnProcess?: AgentSpawnProcess;
  onPermission: AgentPermissionHandler;
  // `permission_denied` として数えない: クローンが判断していないものを数えると、拒否の累積・通知に嘘が混ざるため
  onNote?: (text: string) => void;
  onPreToolUse: AgentPreToolHook;
  onPermissionDenied: AgentPermissionDeniedHook;
  onPostToolUse: AgentContextHook<AgentToolAuditRecord>;
  onPostToolUseFailure: AgentObservationHook<AgentToolAuditFailureRecord>;
  onPreCompact: AgentObservationHook<AgentPreCompactRecord>;
  /** 省けば繋がない。担当だけが渡す（#4995）。Codex の駆動役は渡されても使わない。 */
  onSessionStart?: AgentSessionStartHook;
  onSubagentStop: AgentContextHook<AgentSubagentStopRecord>;
  onStop: AgentObservationHook<AgentStopRecord>;
}

export interface AgentManagerDriver {
  readonly providerId: AgentProviderId;
  open(spec: AgentManagerSessionSpec): AgentManagerSession;
}
