import type {
  CanUseTool,
  McpServerConfig,
  Options,
  SessionStore,
} from '@anthropic-ai/claude-agent-sdk';
import { describe, expect, it } from 'vitest';

import type {
  AgentContextHook,
  AgentPermissionDeniedHook,
  AgentPreCompactRecord,
  AgentPreToolHook,
  AgentStopRecord,
  AgentSubagentStopRecord,
  AgentToolAuditFailureRecord,
  AgentToolAuditRecord,
} from './agent-hooks.js';
import {
  buildCloneDistillOptions,
  buildCloneSessionOptions,
  buildManagerSessionOptions,
} from './claude-provider.js';
import { DEFAULT_PERMISSION_MODE } from './permission-mode.js';

const noopAuditHook: (record: AgentToolAuditRecord) => void = () => undefined;
const noopAuditFailureHook: (record: AgentToolAuditFailureRecord) => void = () => undefined;
const noopPreCompactHook: (record: AgentPreCompactRecord) => void = () => undefined;
const noopStopHook: (record: AgentStopRecord) => void = () => undefined;
const noopSubagentStopObservationHook: (record: AgentSubagentStopRecord) => void = () => undefined;
const noopPreToolHook: AgentPreToolHook = () => ({ kind: 'continue' });
const noopPermissionDeniedHook: AgentPermissionDeniedHook = async () => ({ kind: 'no-retry' });
const noopContextHook: AgentContextHook<unknown> = () => ({ kind: 'continue' });
const mcpServer = { type: 'sdk', name: 'test', instance: {} } as unknown as McpServerConfig;
const sessionStore = {} as unknown as SessionStore;
const canUseTool = (async () => ({ behavior: 'allow', updatedInput: {} })) as unknown as CanUseTool;

function cloneOptions(): Options {
  return buildCloneSessionOptions({
    model: 'fable',
    permissionMode: DEFAULT_PERMISSION_MODE,
    mcpServer,
    systemPrompt: 'システムプロンプト',
    env: {},
    resume: null,
    onPreCompact: noopPreCompactHook,
    onPostToolUse: noopAuditHook,
    onPostToolUseFailure: noopAuditFailureHook,
    onPreToolUse: noopPreToolHook,
    onSubagentStop: noopSubagentStopObservationHook,
  });
}

function managerOptions(): Options {
  return buildManagerSessionOptions({
    model: 'opus',
    permissionMode: DEFAULT_PERMISSION_MODE,
    systemPromptAppend: '追記',
    cwd: '/work',
    env: {},
    sessionStore,
    canUseTool,
    onPostToolUse: noopContextHook,
    onPostToolUseFailure: noopAuditFailureHook,
    onPreCompact: noopPreCompactHook,
    onSubagentStop: noopContextHook,
    onStop: noopStopHook,
    onPreToolUse: noopPreToolHook,
    onPermissionDenied: noopPermissionDeniedHook,
    managerAutoMemoryEnabled: false,
  });
}

describe("skills: 'all' の字義（Options を組み立てる3つの口）", () => {
  it('クローンの本セッションに載る', () => {
    expect(cloneOptions().skills).toBe('all');
  });

  it('蒸留のターンにも載る（本セッションと道具を揃えてある）', () => {
    const options = buildCloneDistillOptions({
      model: 'fable',
      permissionMode: DEFAULT_PERMISSION_MODE,
      mcpServer,
      systemPrompt: 'システムプロンプト',
      env: {},
      onPostToolUse: noopAuditHook,
      onPostToolUseFailure: noopAuditFailureHook,
    });

    expect(options.skills).toBe('all');
  });

  it('マネージャーに載る', () => {
    expect(managerOptions().skills).toBe('all');
  });

  // 元の名前は「作業者（agents）側には skills キーを置かない」（定義が在り、そこへ skills を置かないことを縛っていた）。
  // 反転（2026-12-24）: 作業者の定義自体を渡さない。skills は親から標準のサブエージェントへ届く（alteroid が名前の配列で絞らない）
  it('作業者の定義（agents）を渡さない', () => {
    expect(managerOptions().agents).toBeUndefined();
  });
});
