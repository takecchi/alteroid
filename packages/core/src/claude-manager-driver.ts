import { query } from '@anthropic-ai/claude-agent-sdk';
import type {
  Options,
  PermissionResult,
  Query,
  SessionKey,
  SessionStore,
  SessionStoreEntry,
  SpawnedProcess,
} from '@anthropic-ai/claude-agent-sdk';

import type {
  AgentManagerDriver,
  AgentManagerSession,
  AgentManagerSessionSpec,
  AgentPermissionDecision,
  AgentSessionLog,
} from './agent-session.js';
import { buildManagerSessionOptions, foldClaudeMessage } from './claude-provider.js';
import { toSdkInput } from './claude-user-content.js';
import { stageCloneMcpServers, type CloneMcpConfigFile } from './clone-mcp-config-file.js';
import { isDaemonAnsweredTool } from './daemon-answered-tool.js';
import { readSessionUsage } from './usage.js';

export type ClaudeQueryFn = typeof query;

export function toClaudePermissionResult(decision: AgentPermissionDecision): PermissionResult {
  if (decision.behavior === 'deny') return { behavior: 'deny', message: decision.message };
  return decision.updatedInput === undefined
    ? { behavior: 'allow' }
    : { behavior: 'allow', updatedInput: decision.updatedInput };
}

/**
 * flag 層の `permissions` を、alteroid が足した一時規則（#4905）だけで丸ごと置き直す。
 * 差分で足し引きしない: 2回目の呼び出しは `permissions` を丸ごと置き換えるので、毎回一覧の全部を渡すほかないため。
 * マネージャーの `Options.settings`（`buildManagerSessionOptions`）は `permissions` を持たないので、置き直しで消える規則は無い。
 * user/project/local の設定ファイルの規則は別の層なので、ここでは触らない。
 */
// [sdk-verbatim Query.applyFlagSettings]
// > Successive calls shallow-merge top-level keys — a second call with
// [sdk-verbatim Query.applyFlagSettings]
// > `{permissions: {...}}` replaces the entire `permissions` object from a
function setFlagAllowRules(q: Query, rules: readonly string[]): Promise<void> {
  return q.applyFlagSettings({ permissions: { allow: [...rules] } });
}

export function toSessionStore(log: AgentSessionLog): SessionStore {
  const keyOf = (key: SessionKey) => ({
    projectKey: key.projectKey,
    sessionId: key.sessionId,
    ...(key.subpath === undefined ? {} : { subpath: key.subpath }),
  });
  const listSubkeys = log.listSubkeys?.bind(log);
  return {
    append: async (key: SessionKey, entries: SessionStoreEntry[]) => {
      await log.append(keyOf(key), entries);
    },
    load: async (key: SessionKey) => {
      const loaded = await log.load(keyOf(key));
      return (loaded ?? null) as SessionStoreEntry[] | null;
    },
    // 在るときだけ渡す: SDK は「実装しているか」で、resume が作業者の分も戻すかを決める
    ...(listSubkeys === undefined ? {} : { listSubkeys }),
  };
}

export class ClaudeManagerDriver implements AgentManagerDriver {
  readonly providerId = 'claude';
  readonly #queryFn: ClaudeQueryFn;

  constructor(options: { queryFn?: ClaudeQueryFn } = {}) {
    this.#queryFn = options.queryFn ?? query;
  }

  open(spec: AgentManagerSessionSpec): AgentManagerSession {
    const spawnProcess = spec.spawnProcess;
    // `spawnProcess` が在る（childUser の経路）ときはファイルへ逃がさない: そちらは runner の `#stageMcpConfig` が argv の JSON を差し替えていて、二重にしないため
    // 書けなければ投げる: JSON を argv へ戻して始めると、資格が同じ器の他のプロセスから読める
    const file =
      spawnProcess === undefined && spec.mcpServers !== undefined
        ? stageCloneMcpServers(spec.mcpServers).file
        : undefined;
    const removeMcpConfig = (): void => file?.remove();
    let q: Query;
    try {
      q = this.#queryFn({ prompt: toSdkInput(spec.input), options: this.#options(spec, file) });
    } catch (error) {
      removeMcpConfig();
      throw error;
    }
    return {
      readEvents: async (onEvent) => {
        try {
          for await (const message of q) {
            for (const event of foldClaudeMessage(message)) await onEvent(event);
          }
        } finally {
          removeMcpConfig();
        }
      },
      close: () => {
        // 先に消す: close が投げても資格のファイルを残さないため
        removeMcpConfig();
        q.close();
      },
      contextUsage: () => q.getContextUsage(),
      sessionModelUsage: () => readSessionUsage(q),
      // `applyFlagSettings` を持たない Query（テストの fake）では口ごと省く: 出すと呼ぶたびに失敗の note が出て、口が無い provider と同じ「今までどおり」に倒れないため
      ...(typeof (q as Partial<Query>).applyFlagSettings === 'function'
        ? { setSessionAllowRules: (rules: readonly string[]) => setFlagAllowRules(q, rules) }
        : {}),
      // `setModel` を持たない Query（テストの fake）では口ごと省く: 呼び手が「切り替えられない」と断るため（黙って成功にしない）
      ...(typeof (q as Partial<Query>).setModel === 'function'
        ? { setModel: (model: string) => q.setModel(model) }
        : {}),
      // `initializationResult` を持たない Query（テストの fake）では口ごと省く: 待たずに今までどおり進むため
      ...(typeof (q as Partial<Query>).initializationResult === 'function'
        ? { initialized: async () => void (await q.initializationResult()) }
        : {}),
    };
  }

  #options(spec: AgentManagerSessionSpec, file: CloneMcpConfigFile | undefined): Options {
    const spawnProcess = spec.spawnProcess;
    return buildManagerSessionOptions({
      model: spec.model,
      permissionMode: spec.strictApprovals === true ? 'default' : spec.permissionMode,
      systemPromptAppend: spec.systemPromptAppend,
      workerAgentName: spec.workerAgentName,
      workerPrompt: spec.workerPrompt,
      workerModel: spec.workerModel,
      cwd: spec.cwd,
      env: spec.env,
      managerAutoMemoryEnabled: spec.managerAutoMemoryEnabled,
      ...(spec.reportLanguage === undefined ? {} : { reportLanguage: spec.reportLanguage }),
      ...(spec.mcpServers === undefined ? {} : { mcpServers: spec.mcpServers }),
      ...(file === undefined ? {} : { mcpConfigPath: file.path }),
      ...(spec.plugins === undefined ? {} : { plugins: spec.plugins }),
      sessionStore: toSessionStore(spec.sessionLog),
      ...(spec.resume === undefined ? {} : { resume: spec.resume }),
      ...(spawnProcess === undefined
        ? {}
        : {
            spawnClaudeCodeProcess: (spawnOptions) =>
              spawnProcess(spawnOptions) as unknown as SpawnedProcess,
          }),
      canUseTool: async (toolName, input, extra) =>
        toClaudePermissionResult(
          await spec.onPermission({
            requestId: extra.requestId ?? extra.toolUseID,
            kind: isDaemonAnsweredTool(toolName) ? 'question' : 'permission',
            toolName,
            input,
            ...(typeof extra.decisionReason === 'string' && extra.decisionReason.length > 0
              ? { reason: extra.decisionReason }
              : {}),
            ...(typeof extra.agentID === 'string' ? { agentId: extra.agentID } : {}),
            ...(typeof extra.toolUseID === 'string' && extra.toolUseID !== ''
              ? { toolUseId: extra.toolUseID }
              : {}),
            signal: extra.signal,
          }),
        ),
      onPreToolUse: spec.onPreToolUse,
      onPermissionDenied: spec.onPermissionDenied,
      onPostToolUse: spec.onPostToolUse,
      onPostToolUseFailure: spec.onPostToolUseFailure,
      onPreCompact: spec.onPreCompact,
      ...(spec.onSessionStart === undefined ? {} : { onSessionStart: spec.onSessionStart }),
      onSubagentStop: spec.onSubagentStop,
      onStop: spec.onStop,
    });
  }
}
