import type {
  CanUseTool,
  HookCallback,
  McpServerConfig,
  Options,
  SDKMessage,
  SessionStore,
} from '@anthropic-ai/claude-agent-sdk';
import { describe, expect, it } from 'vitest';

import type { AgentEvent, AgentPluginLoad } from './agent-events.js';
import type {
  AgentContextHook,
  AgentContextOutcome,
  AgentPreCompactRecord,
  AgentPreToolDecision,
  AgentPreToolRecord,
  AgentStopRecord,
  AgentSubagentStopRecord,
  AgentToolAuditFailureRecord,
  AgentToolAuditRecord,
  AgentSessionStartHook,
  AgentSessionStartRecord,
} from './agent-hooks.js';
import {
  buildCloneDistillOptions,
  buildCloneSessionOptions,
  buildManagerSessionOptions,
  CLAUDE_PROVIDER,
  CLAUDE_CANCELLED_TOOL_RESULT_TEXT,
  foldClaudeMessage,
  SUBAGENT_STOP_HOOK_TIMEOUT_SECONDS,
  withCliSessionEnv,
  withCloneAutoCompactWindow,
  withManagerAutoCompactWindow,
  withManagerWorkerCacheTtl,
} from './claude-provider.js';
import { CLONE_COMPACTION_INSTRUCTIONS } from './clone-compaction-instructions.js';
import { MANAGER_COMPACTION_INSTRUCTIONS } from './manager-compaction-instructions.js';
import { DEFAULT_PERMISSION_MODE } from './permission-mode.js';
import { SUBAGENT_BACKGROUND_WAIT_MS } from './runner-subagent-stop-state.js';
import { captureStderr } from './testing.js';

function sdk(fields: Record<string, unknown>): SDKMessage {
  return fields as unknown as SDKMessage;
}

function only(message: SDKMessage): AgentEvent {
  const events = foldClaudeMessage(message);
  expect(events).toHaveLength(1);
  return events[0]!;
}

describe('CLAUDE_PROVIDER（能力の申告）', () => {
  it('読まれる旗（使用量の報告）だけを持ち、使用量を報告できると申告する', () => {
    expect(CLAUDE_PROVIDER.capabilities).toEqual({ usage: true });
  });
});

describe('foldClaudeMessage — system', () => {
  it('init はセッションの開始と実行時の事実になる', () => {
    const event = only(
      sdk({
        type: 'system',
        subtype: 'init',
        session_id: 'sess-1',
        model: 'claude-opus-4-1',
        claude_code_version: '2.1.239',
        apiKeySource: 'ANTHROPIC_API_KEY',
        permissionMode: 'acceptEdits',
        mcp_servers: [{ name: 'alteroid', status: 'connected' }],
      }),
    );

    expect(event).toEqual({
      type: 'session_started',
      sessionId: 'sess-1',
      runtime: {
        sessionId: 'sess-1',
        model: 'claude-opus-4-1',
        agentVersion: '2.1.239',
        apiKeySource: 'ANTHROPIC_API_KEY',
        permissionMode: 'acceptEdits',
        mcpServers: [{ name: 'alteroid', status: 'connected' }],
        pluginLoad: null,
      },
    });
  });

  describe('plugins / plugin_errors（pluginLoad）', () => {
    const init = (fields: Record<string, unknown>) =>
      only(sdk({ type: 'system', subtype: 'init', session_id: 'sess-p', ...fields }));
    const loadOf = (event: AgentEvent): AgentPluginLoad | null =>
      (event as { runtime: { pluginLoad: AgentPluginLoad | null } }).runtime.pluginLoad;

    it('plugins が読めれば name と version だけを運ぶ。plugin_errors の省略は errors: null（無事の断定にしない）', () => {
      const load = loadOf(
        init({
          plugins: [
            { name: 'a', path: '/p/a', version: '1.0.0' },
            { name: 'b', path: '/p/b' },
          ],
        }),
      );

      expect(load).toEqual({
        plugins: [{ name: 'a', version: '1.0.0' }, { name: 'b' }],
        errors: null,
      });
    });

    it('plugin_errors があれば plugin / type / message / path を運ぶ', () => {
      const load = loadOf(
        init({
          plugins: [],
          plugin_errors: [
            { plugin: 'x', type: 'manifest', message: 'bad', path: '/p/x' },
            { plugin: 'y', type: 'load', message: 'boom' },
          ],
        }),
      );

      expect(load).toEqual({
        plugins: [],
        errors: [
          { plugin: 'x', type: 'manifest', message: 'bad', path: '/p/x' },
          { plugin: 'y', type: 'load', message: 'boom' },
        ],
      });
    });

    it('plugins が配列でなければ null（0件とは言わない）', () => {
      expect(loadOf(init({ plugins: 'x', plugin_errors: [] }))).toBeNull();
    });

    it('形の壊れた要素だけを捨てる', () => {
      const load = loadOf(
        init({
          plugins: [{ name: 'ok', version: 3 }, { name: 42 }, null, 'str'],
          plugin_errors: [
            { plugin: 'x', type: 't', message: 'm', path: 7 },
            { plugin: 'x', type: 't' },
            null,
          ],
        }),
      );

      expect(load).toEqual({
        plugins: [{ name: 'ok' }],
        errors: [{ plugin: 'x', type: 't', message: 'm' }],
      });
    });

    it('長い文字列は切る（切ったと分かる形で）', () => {
      const load = loadOf(
        init({
          plugins: [{ name: 'n'.repeat(300), version: 'v'.repeat(300) }],
          plugin_errors: [
            {
              plugin: 'p'.repeat(300),
              type: 't'.repeat(300),
              message: 'm'.repeat(900),
              path: '/'.repeat(300),
            },
          ],
        }),
      )!;
      const cut = '…（100 文字省略。全 300 文字）';

      expect(load.plugins[0]).toEqual({
        name: `${'n'.repeat(200)}${cut}`,
        version: `${'v'.repeat(200)}${cut}`,
      });
      expect(load.errors![0]).toEqual({
        plugin: `${'p'.repeat(200)}${cut}`,
        type: `${'t'.repeat(200)}${cut}`,
        message: `${'m'.repeat(500)}…（400 文字省略。全 900 文字）`,
        path: `${'/'.repeat(200)}${cut}`,
      });
    });

    it('errors は20件まで。超えた分は errorsOmitted に数える', () => {
      const plugin_errors = Array.from({ length: 23 }, (_, i) => ({
        plugin: `p${i}`,
        type: 't',
        message: 'm',
      }));
      const load = loadOf(init({ plugins: [], plugin_errors }))!;

      expect(load.errors).toHaveLength(20);
      expect(load.errors![19]!.plugin).toBe('p19');
      expect(load.errorsOmitted).toBe(3);
    });
  });

  it('読めない欄は null にする。**`mcp_servers` は `[]` ではなく `null`**（#324）', () => {
    const event = only(sdk({ type: 'system', subtype: 'init', session_id: 'sess-2' }));

    expect(event.type).toBe('session_started');
    expect(event).toMatchObject({
      runtime: {
        model: null,
        agentVersion: null,
        apiKeySource: null,
        permissionMode: null,
        mcpServers: null,
        pluginLoad: null,
      },
    });
  });

  it('知らない apiKeySource は unrecognized に畳まれ、元の文字は1文字も残らない', () => {
    const secret = 'zz';
    const event = only(
      sdk({ type: 'system', subtype: 'init', session_id: 'sess-4', apiKeySource: secret }),
    );

    expect(event).toMatchObject({ runtime: { apiKeySource: 'unrecognized' } });
    expect(JSON.stringify(event)).not.toContain(secret);
  });

  it('知っている9値はそのまま通す（既存の許可リストと同じ集合）', () => {
    const event = only(
      sdk({ type: 'system', subtype: 'init', session_id: 'sess-5', apiKeySource: 'oauth' }),
    );

    expect(event).toMatchObject({ runtime: { apiKeySource: 'oauth' } });
  });

  it('欄が無い（null）と知らない値（unrecognized）は別の表示になる', () => {
    const withoutField = only(sdk({ type: 'system', subtype: 'init', session_id: 'sess-6' }));
    const withUnknown = only(
      sdk({
        type: 'system',
        subtype: 'init',
        session_id: 'sess-7',
        apiKeySource: 'zz',
      }),
    );

    expect(withoutField).toMatchObject({ runtime: { apiKeySource: null } });
    expect(withUnknown).toMatchObject({ runtime: { apiKeySource: 'unrecognized' } });
  });

  it('mcp_servers の中の読めない要素だけを落とす（配列が読めれば 0本 を名乗れる）', () => {
    const event = only(
      sdk({
        type: 'system',
        subtype: 'init',
        session_id: 'sess-3',
        mcp_servers: [{ name: 'alteroid', status: 'connected' }, { name: 42 }, null],
      }),
    );

    expect(event).toMatchObject({
      runtime: { mcpServers: [{ name: 'alteroid', status: 'connected' }] },
    });
  });

  it('permission_denied は走行中の拒否になり、欄はそのまま写される', () => {
    const event = only(
      sdk({
        type: 'system',
        subtype: 'permission_denied',
        tool_name: 'Bash',
        tool_use_id: 'tu-1',
        tool_input: { command: 'rm -rf /' },
        decision_reason: 'deny 規則',
        decision_reason_type: 'rule',
        message: 'それは実行できない',
        agent_id: 'agent-1',
      }),
    );

    expect(event).toEqual({
      type: 'permission_denied',
      via: 'live',
      denial: {
        tool: 'Bash',
        toolUseId: 'tu-1',
        input: { command: 'rm -rf /' },
        reason: 'deny 規則',
        reasonType: 'rule',
        message: 'それは実行できない',
        agentId: 'agent-1',
      },
    });
  });

  it('無い欄は作り物で埋めずキーごと省く（代用値は層が作る）', () => {
    const event = only(sdk({ type: 'system', subtype: 'permission_denied', tool_use_id: '' }));

    expect(event).toEqual({ type: 'permission_denied', via: 'live', denial: {} });
  });

  it('notification / informational の本文は、上限の文言と分類できたときだけ合図になる', () => {
    const reached = only(
      sdk({
        type: 'system',
        subtype: 'notification',
        text: "You've hit your usage limit · resets at 5pm",
      }),
    );
    expect(reached).toMatchObject({ type: 'usage_notice', notice: { kind: 'reached' } });

    expect(
      foldClaudeMessage(sdk({ type: 'system', subtype: 'notification', text: 'こんにちは' })),
    ).toEqual([]);
    expect(
      foldClaudeMessage(sdk({ type: 'system', subtype: 'informational', content: 42 })),
    ).toEqual([]);
  });

  it('委譲の開閉は数え、id が無ければキーごと省く', () => {
    expect(only(sdk({ type: 'system', subtype: 'task_started', task_id: 't-1' }))).toEqual({
      type: 'delegation_started',
      taskId: 't-1',
    });
    expect(only(sdk({ type: 'system', subtype: 'task_notification', task_id: 't-1' }))).toEqual({
      type: 'delegation_notified',
      taskId: 't-1',
    });
    expect(only(sdk({ type: 'system', subtype: 'task_started' }))).toEqual({
      type: 'delegation_started',
    });
  });

  it('task_started の task_type / spawn_depth を taskType / spawnDepth として運ぶ。無ければ省く', () => {
    expect(
      only(
        sdk({
          type: 'system',
          subtype: 'task_started',
          task_id: 't-1',
          task_type: 'local_bash',
        }),
      ),
    ).toEqual({ type: 'delegation_started', taskId: 't-1', taskType: 'local_bash' });

    expect(
      only(
        sdk({
          type: 'system',
          subtype: 'task_started',
          task_id: 't-2',
          task_type: 'local_agent',
          spawn_depth: 1,
        }),
      ),
    ).toEqual({
      type: 'delegation_started',
      taskId: 't-2',
      taskType: 'local_agent',
      spawnDepth: 1,
    });

    expect(
      only(
        sdk({
          type: 'system',
          subtype: 'task_started',
          task_id: 't-3',
          task_type: 42,
          spawn_depth: '1',
        }),
      ),
    ).toEqual({ type: 'delegation_started', taskId: 't-3' });

    expect(only(sdk({ type: 'system', subtype: 'task_started', task_id: 't-4' }))).toEqual({
      type: 'delegation_started',
      taskId: 't-4',
    });
  });

  it('task_notification の status / summary を捨てずに運ぶ（Issue #1373 続き）', () => {
    expect(
      only(
        sdk({
          type: 'system',
          subtype: 'task_notification',
          task_id: 't-1',
          status: 'failed',
          summary: '枠(429)で打ち切られた',
        }),
      ),
    ).toEqual({
      type: 'delegation_notified',
      taskId: 't-1',
      status: 'failed',
      summary: '枠(429)で打ち切られた',
    });

    expect(
      only(
        sdk({
          type: 'system',
          subtype: 'task_notification',
          task_id: 't-2',
          status: 'some_future_status',
        }),
      ),
    ).toEqual({ type: 'delegation_notified', taskId: 't-2', status: 'some_future_status' });

    const longSummary = 'あ'.repeat(1000);
    const cut = only(
      sdk({
        type: 'system',
        subtype: 'task_notification',
        task_id: 't-3',
        status: 'failed',
        summary: longSummary,
      }),
    ) as { summary?: string };
    expect(cut.summary).toBeDefined();
    expect(cut.summary!.length).toBeLessThan(longSummary.length);
    expect(cut.summary).toContain('省略');

    expect(only(sdk({ type: 'system', subtype: 'task_notification', task_id: 't-4' }))).toEqual({
      type: 'delegation_notified',
      taskId: 't-4',
    });
  });

  it('task_notification の output_file を outputFile として写す（task_started には無い欄）', () => {
    expect(
      only(
        sdk({
          type: 'system',
          subtype: 'task_notification',
          task_id: 't-1',
          output_file: '/tmp/out.txt',
        }),
      ),
    ).toEqual({
      type: 'delegation_notified',
      taskId: 't-1',
      outputFile: '/tmp/out.txt',
    });

    expect(
      only(sdk({ type: 'system', subtype: 'task_notification', task_id: 't-2', output_file: 42 })),
    ).toEqual({ type: 'delegation_notified', taskId: 't-2' });

    expect(
      only(
        sdk({
          type: 'system',
          subtype: 'task_started',
          task_id: 't-3',
          output_file: '/tmp/should-not-appear.txt',
        }),
      ),
    ).toEqual({ type: 'delegation_started', taskId: 't-3' });
  });

  it('**見ないと決めてある種類は0個になる**（間引きではなく判断である）', () => {
    for (const subtype of ['task_progress', 'task_updated']) {
      expect(foldClaudeMessage(sdk({ type: 'system', subtype }))).toEqual([]);
    }
    expect(foldClaudeMessage(sdk({ type: 'system', subtype: 'まだ知らない合図' }))).toEqual([]);
  });
});

describe('foldClaudeMessage — background_tasks_changed', () => {
  it('非 ambient のタスクだけを畳む（ambient は除く）', () => {
    const event = only(
      sdk({
        type: 'system',
        subtype: 'background_tasks_changed',
        tasks: [
          { task_id: 'bg-1', task_type: 'shell', description: 'pnpm test' },
          { task_id: 'bg-2', task_type: 'skip_transcript', description: '', ambient: true },
        ],
      }),
    );

    expect(event).toEqual({
      type: 'background_tasks',
      tasks: [{ id: 'bg-1', taskType: 'shell' }],
    });
  });

  it('parent_task_id は空でない文字列のときだけ parentTaskId として運ぶ', () => {
    const event = only(
      sdk({
        type: 'system',
        subtype: 'background_tasks_changed',
        tasks: [
          { task_id: 'agent-1', task_type: 'local_agent', description: '' },
          {
            task_id: 'bash-1',
            task_type: 'local_bash',
            description: '',
            parent_task_id: 'agent-1',
          },
          { task_id: 'bash-2', task_type: 'local_bash', description: '', parent_task_id: '' },
          { task_id: 'bash-3', task_type: 'local_bash', description: '', parent_task_id: 7 },
        ],
      }),
    );

    expect(event).toEqual({
      type: 'background_tasks',
      tasks: [
        { id: 'agent-1', taskType: 'local_agent' },
        { id: 'bash-1', taskType: 'local_bash', parentTaskId: 'agent-1' },
        { id: 'bash-2', taskType: 'local_bash' },
        { id: 'bash-3', taskType: 'local_bash' },
      ],
    });
  });

  it('`tasks` が配列でなければ0個を返す（「0本」と名乗らない）', () => {
    expect(foldClaudeMessage(sdk({ type: 'system', subtype: 'background_tasks_changed' }))).toEqual(
      [],
    );
    expect(
      foldClaudeMessage(
        sdk({ type: 'system', subtype: 'background_tasks_changed', tasks: 'not-an-array' }),
      ),
    ).toEqual([]);
  });

  it('`tasks: []`（本当に0本）は、0個ではなく空配列を持つ1件のイベントになる', () => {
    const event = only(sdk({ type: 'system', subtype: 'background_tasks_changed', tasks: [] }));
    expect(event).toEqual({ type: 'background_tasks', tasks: [] });
  });

  it('`task_id` が文字列でない要素は落とし、`task_type` が文字列でなければ (不明) を当てる', () => {
    const event = only(
      sdk({
        type: 'system',
        subtype: 'background_tasks_changed',
        tasks: [
          // task_type 無し・task_id が文字列でない・要素が object でない
          { task_id: 'bg-1' },
          { task_id: 42, task_type: 'shell' },
          null,
        ],
      }),
    );

    expect(event).toEqual({
      type: 'background_tasks',
      tasks: [{ id: 'bg-1', taskType: '(不明)' }],
    });
  });
});

describe('foldClaudeMessage — rate_limit_event / stream_event / user', () => {
  it('枠の事実は読めたときだけ載る', () => {
    const event = only(
      sdk({
        type: 'rate_limit_event',
        rate_limit_info: { status: 'allowed', rateLimitType: 'five_hour' },
      }),
    );
    expect(event).toMatchObject({ type: 'rate_limit', facts: { status: 'allowed' } });

    expect(foldClaudeMessage(sdk({ type: 'rate_limit_event', rate_limit_info: null }))).toEqual([]);
  });

  it('逐次配信は text の delta だけを写す', () => {
    expect(
      only(
        sdk({
          type: 'stream_event',
          event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'あ' } },
        }),
      ),
    ).toEqual({ type: 'text_delta', text: 'あ' });

    expect(
      foldClaudeMessage(
        sdk({
          type: 'stream_event',
          event: { type: 'content_block_delta', delta: { type: 'thinking_delta', thinking: 'む' } },
        }),
      ),
    ).toEqual([]);
  });

  it('道具の結果が返った user メッセージだけを写す（人間の発言のエコーは写さない）', () => {
    expect(
      only(sdk({ type: 'user', message: { content: [{ type: 'tool_result', content: 'ok' }] } })),
    ).toEqual({ type: 'tool_result', parentToolUseId: null });

    expect(
      foldClaudeMessage(
        sdk({ type: 'user', message: { content: [{ type: 'text', text: 'やって' }] } }),
      ),
    ).toEqual([]);
  });

  it('replay の echo（isReplay と uuid）は、会話に載った合図 input_taken になる', () => {
    expect(
      only(
        sdk({
          type: 'user',
          isReplay: true,
          uuid: 'u-1',
          message: { content: [{ type: 'text', text: 'やって' }] },
        }),
      ),
    ).toEqual({ type: 'input_taken', id: 'u-1' });
  });

  it('isReplay の無い user の echo や、uuid の読めない replay は input_taken にしない', () => {
    const body = { content: [{ type: 'text', text: 'やって' }] };
    expect(foldClaudeMessage(sdk({ type: 'user', uuid: 'u-1', message: body }))).toEqual([]);
    expect(foldClaudeMessage(sdk({ type: 'user', isReplay: true, message: body }))).toEqual([]);
    expect(
      foldClaudeMessage(sdk({ type: 'user', isReplay: true, uuid: '', message: body })),
    ).toEqual([]);
  });

  it('isReplay の無い tool_result は今までどおり tool_result になる', () => {
    expect(
      only(
        sdk({
          type: 'user',
          uuid: 'u-2',
          message: { content: [{ type: 'tool_result', tool_use_id: 't-1', content: 'ok' }] },
        }),
      ),
    ).toEqual({ type: 'tool_result', toolUseIds: ['t-1'], parentToolUseId: null });
  });

  it('許可の判断ではない理由で取り消された結果（誰も拒否していない。ターンの中断と、入力を閉じた後のフックの不通）の id を、拒否とは別に運ぶ', () => {
    expect(
      only(
        sdk({
          type: 'user',
          parent_tool_use_id: 'toolu_task',
          message: {
            content: [
              {
                type: 'tool_result',
                tool_use_id: 'toolu_a',
                is_error: true,
                content: CLAUDE_CANCELLED_TOOL_RESULT_TEXT,
              },
              {
                type: 'tool_result',
                tool_use_id: 'toolu_b',
                is_error: true,
                content: [{ type: 'text', text: CLAUDE_CANCELLED_TOOL_RESULT_TEXT }],
              },
              { type: 'tool_result', tool_use_id: 'toolu_c', content: 'ok' },
            ],
          },
        }),
      ),
    ).toEqual({
      type: 'tool_result',
      toolUseIds: ['toolu_a', 'toolu_b', 'toolu_c'],
      providerCancelledToolUseIds: ['toolu_a', 'toolu_b'],
      parentToolUseId: 'toolu_task',
    });
  });

  it('記憶の機能が足す付け足し（Note: …）が後ろに付いた取り消しも、取り消しとして運ぶ', () => {
    const withMemoryNote =
      `${CLAUDE_CANCELLED_TOOL_RESULT_TEXT}\n\nNote: The user's next message may contain a correction or preference. ` +
      "Pay close attention — if they explain what went wrong or how they'd prefer you to work, consider saving that to memory for future sessions.";
    expect(
      only(
        sdk({
          type: 'user',
          message: {
            content: [
              {
                type: 'tool_result',
                tool_use_id: 'toolu_a',
                is_error: true,
                content: withMemoryNote,
              },
              {
                type: 'tool_result',
                tool_use_id: 'toolu_b',
                is_error: true,
                content: [{ type: 'text', text: withMemoryNote }],
              },
            ],
          },
        }),
      ),
    ).toEqual({
      type: 'tool_result',
      toolUseIds: ['toolu_a', 'toolu_b'],
      providerCancelledToolUseIds: ['toolu_a', 'toolu_b'],
      parentToolUseId: null,
    });
  });

  it('許可の拒否（別の文）・is_error の無い同じ文・途中に同じ文を含む失敗は、取り消しとして運ばない', () => {
    expect(
      only(
        sdk({
          type: 'user',
          message: {
            content: [
              {
                type: 'tool_result',
                tool_use_id: 'toolu_denied',
                is_error: true,
                content:
                  'Permission for this action was denied by the Claude Code auto mode classifier.',
              },
              {
                type: 'tool_result',
                tool_use_id: 'toolu_quoted',
                content: CLAUDE_CANCELLED_TOOL_RESULT_TEXT,
              },
              {
                type: 'tool_result',
                tool_use_id: 'toolu_rejected',
                is_error: true,
                content:
                  "The user doesn't want to proceed with this tool use. The tool use was rejected (eg. if it was a file edit, the new_string was NOT written to the file). STOP what you are doing and wait for the user to tell you how to proceed.",
              },
              {
                type: 'tool_result',
                tool_use_id: 'toolu_quoted_inside',
                is_error: true,
                content: `Exit code 1\n${CLAUDE_CANCELLED_TOOL_RESULT_TEXT}`,
              },
            ],
          },
        }),
      ),
    ).toEqual({
      type: 'tool_result',
      toolUseIds: ['toolu_denied', 'toolu_quoted', 'toolu_rejected', 'toolu_quoted_inside'],
      parentToolUseId: null,
    });
  });
});

describe('replay-user-messages は担当の CLI にだけ渡る', () => {
  it('担当の options は replay-user-messages を載せ、クローンの options は載せない', () => {
    const manager = buildManagerSessionOptions({
      model: 'opus',
      permissionMode: DEFAULT_PERMISSION_MODE,
      systemPromptAppend: '追記',
      cwd: '/work',
      env: {},
      sessionStore: undefined as never,
      canUseTool: undefined as never,
      onPostToolUse: () => ({ kind: 'continue' as const }),
      onPostToolUseFailure: () => {},
      onPreCompact: () => {},
      onSubagentStop: () => ({ kind: 'continue' as const }),
      onStop: () => {},
      onPreToolUse: () => ({ kind: 'continue' as const }),
      onPermissionDenied: async () => ({ kind: 'no-retry' as const }),
      managerAutoMemoryEnabled: false,
    });
    expect(manager.extraArgs).toEqual({ 'replay-user-messages': null });

    const clone = buildCloneSessionOptions({
      model: 'fable',
      permissionMode: DEFAULT_PERMISSION_MODE,
      mcpServer,
      systemPrompt: 'システムプロンプト',
      env: {},
      resume: null,
      onPreCompact: () => {},
      onPostToolUse: () => {},
      onPostToolUseFailure: () => {},
      onPreToolUse: () => ({ kind: 'continue' }),
      onSubagentStop: () => {},
    });
    expect(clone.extraArgs).toBeUndefined();
  });
});

describe('foldClaudeMessage — assistant', () => {
  it('中身は text / tool_use / other の3種へ畳み、順序と数を保つ', () => {
    const event = only(
      sdk({
        type: 'assistant',
        parent_tool_use_id: null,
        uuid: 'uuid-1',
        message: {
          content: [
            { type: 'text', text: 'まず' },
            { type: 'tool_use', name: 'Bash', input: {} },
            { type: 'thinking', thinking: '…' },
            { type: 'text', text: 'つぎ' },
          ],
        },
      }),
    );

    expect(event).toEqual({
      type: 'assistant_message',
      parentToolUseId: null,
      id: 'uuid-1',
      blocks: [
        { type: 'text', text: 'まず' },
        { type: 'tool_use', name: 'Bash' },
        { type: 'other' },
        { type: 'text', text: 'つぎ' },
      ],
    });
  });

  it('input が `__unparsedToolInput` だけを持つ tool_use は長さだけを載せ、raw は載せない（#5313）', () => {
    const event = only(
      sdk({
        type: 'assistant',
        parent_tool_use_id: null,
        message: {
          content: [
            {
              type: 'tool_use',
              id: 'tu-1',
              name: 'Write',
              input: { __unparsedToolInput: { raw: 'SECRET-RAW', len: 10 } },
            },
            // 形が近いだけのものは普通の入力として扱う
            {
              type: 'tool_use',
              id: 'tu-2',
              name: 'Write',
              input: { __unparsedToolInput: { raw: 'x', len: 1 }, extra: true },
            },
            { type: 'tool_use', id: 'tu-3', name: 'Write', input: { __unparsedToolInput: 'x' } },
            {
              type: 'tool_use',
              id: 'tu-4',
              name: 'Write',
              input: { __unparsedToolInput: { raw: 1, len: 1 } },
            },
          ],
        },
      }),
    );

    expect(event).toMatchObject({
      blocks: [
        { type: 'tool_use', name: 'Write', id: 'tu-1', unparsedInputLen: 10 },
        { type: 'tool_use', name: 'Write', id: 'tu-2' },
        { type: 'tool_use', name: 'Write', id: 'tu-3' },
        { type: 'tool_use', name: 'Write', id: 'tu-4' },
      ],
    });
    expect(JSON.stringify(event)).not.toContain('SECRET-RAW');
    const blocks = (event as unknown as { blocks: object[] }).blocks;
    for (const block of blocks.slice(1)) expect('unparsedInputLen' in block).toBe(false);
  });

  it('作業者（委譲の中）の発言は親の道具 id を保って写す（切るのは層の仕事）', () => {
    expect(
      only(
        sdk({
          type: 'assistant',
          parent_tool_use_id: 'tu-parent',
          message: { content: [{ type: 'text', text: '作業者です' }] },
        }),
      ),
    ).toMatchObject({ parentToolUseId: 'tu-parent' });
  });

  it('SDK の `agent_id`（作業者の task id。再開されても変わらない）は文字列のときだけ `agentId` へ写す', () => {
    expect(
      only(
        sdk({
          type: 'assistant',
          parent_tool_use_id: 'tu-parent',
          agent_id: 'task-T',
          message: { content: [{ type: 'text', text: '作業者です' }] },
        }),
      ),
    ).toMatchObject({ parentToolUseId: 'tu-parent', agentId: 'task-T' });

    for (const agent_id of ['', 1, {}, null, undefined]) {
      const event = only(
        sdk({
          type: 'assistant',
          parent_tool_use_id: 'tu-parent',
          agent_id,
          message: { content: [] },
        }),
      );
      expect(event).not.toHaveProperty('agentId');
    }
  });

  it('**「応答ではない」の印は、空でない文字列のときだけ載る**', () => {
    expect(
      only(sdk({ type: 'assistant', message: { content: [] }, error: 'billing_error' })),
    ).toMatchObject({ errorCode: 'billing_error' });

    for (const error of ['', '   ', 1, {}, null, undefined]) {
      const event = only(sdk({ type: 'assistant', message: { content: [] }, error }));
      expect(event).not.toHaveProperty('errorCode');
    }
  });
});

describe('foldClaudeMessage — result', () => {
  it('成功した result は消費・id・本文を運ぶ', () => {
    const event = only(
      sdk({
        type: 'result',
        subtype: 'success',
        result: 'できた',
        session_id: 'sess-9',
        uuid: 'uuid-9',
        modelUsage: {
          'claude-opus-4-1': {
            inputTokens: 10,
            outputTokens: 20,
            costUSD: 0.5,
            webSearchRequests: 0,
          },
        },
      }),
    );

    expect(event).toMatchObject({
      type: 'turn_ended',
      succeeded: true,
      body: 'できた',
      errorLines: [],
      id: 'uuid-9',
      denials: [],
      usage: { sessionId: 'sess-9' },
    });
    expect(event).not.toHaveProperty('failure');
    expect(event).not.toHaveProperty('outcome');
  });

  it('**失敗した result の消費は載せない**（ゼロ埋めが台帳の基準を下げる）', () => {
    const event = only(
      sdk({
        type: 'result',
        subtype: 'error_during_execution',
        session_id: 'sess-9',
        modelUsage: {
          'claude-opus-4-1': { inputTokens: 0, outputTokens: 0, costUSD: 0, webSearchRequests: 0 },
        },
      }),
    );

    expect(event).toMatchObject({ succeeded: false, outcome: 'error_during_execution' });
    expect(event).not.toHaveProperty('usage');
  });

  it('`subtype: success` でも `is_error` が立っていれば失敗の印が載る（台帳側は成功のまま）', () => {
    const event = only(sdk({ type: 'result', subtype: 'success', is_error: true, result: 'あれ' }));

    expect(event).toMatchObject({
      succeeded: true,
      failure: { via: 'result_is_error' },
      body: 'あれ',
    });
    expect(event).not.toHaveProperty('outcome');
  });

  it('authoritative な拒否の記録を、走行中の合図と同じ形へ写す', () => {
    const event = only(
      sdk({
        type: 'result',
        subtype: 'success',
        result: '',
        permission_denials: [
          { tool_name: 'Write', tool_use_id: 'tu-9', tool_input: { a: 1 } },
          null,
        ],
      }),
    );

    expect(event).toMatchObject({
      denials: [{ tool: 'Write', toolUseId: 'tu-9', input: { a: 1 } }],
      body: '',
    });
  });

  it('知らない種類のメッセージは0個になる', () => {
    expect(foldClaudeMessage(sdk({ type: 'まだ知らない種類' }))).toEqual([]);
  });

  it('`result.usage`（メインループだけの生の消費）は `mainLoopUsage` として運ぶ。**`modelUsage` とは別物**', () => {
    const event = only(
      sdk({
        type: 'result',
        subtype: 'success',
        result: 'できた',
        session_id: 'sess-9',
        modelUsage: {
          'claude-opus-4-1': {
            inputTokens: 10,
            outputTokens: 20,
            costUSD: 0.5,
            webSearchRequests: 0,
          },
        },
        usage: {
          input_tokens: 7,
          output_tokens: 3,
          cache_read_input_tokens: 100,
          cache_creation_input_tokens: 40,
        },
      }),
    );

    expect(event).toMatchObject({
      usage: {
        mainLoopUsage: {
          inputTokens: 7,
          outputTokens: 3,
          cacheReadInputTokens: 100,
          cacheCreationInputTokens: 40,
        },
      },
    });
  });

  it('**失敗した result の `result.usage` も載せない**（`modelUsage` と同じ絞り）', () => {
    const event = only(
      sdk({
        type: 'result',
        subtype: 'error_during_execution',
        modelUsage: {
          'claude-opus-4-1': { inputTokens: 0, outputTokens: 0, costUSD: 0, webSearchRequests: 0 },
        },
        usage: {
          input_tokens: 1,
          output_tokens: 1,
          cache_read_input_tokens: 0,
          cache_creation_input_tokens: 0,
        },
      }),
    );

    expect(event).not.toHaveProperty('usage');
  });

  it('`result.usage` の欄が読めない形なら `mainLoopUsage` を作り物で埋めない', () => {
    const event = only(
      sdk({
        type: 'result',
        subtype: 'success',
        result: 'できた',
        modelUsage: {
          'claude-opus-4-1': {
            inputTokens: 10,
            outputTokens: 20,
            costUSD: 0.5,
            webSearchRequests: 0,
          },
        },
        usage: { input_tokens: 7 },
      }),
    );

    expect(event.type === 'turn_ended' && event.usage?.mainLoopUsage).toBeUndefined();
  });
});

describe('foldClaudeMessage — compact_boundary', () => {
  it('compaction は trigger / preTokens / postTokens を運ぶ', () => {
    const event = only(
      sdk({
        type: 'system',
        subtype: 'compact_boundary',
        compact_metadata: { trigger: 'auto', pre_tokens: 180_000, post_tokens: 42_000 },
      }),
    );

    expect(event).toEqual({
      type: 'compaction',
      trigger: 'auto',
      preTokens: 180_000,
      postTokens: 42_000,
    });
  });

  it('`post_tokens` が省かれた回は欄ごと省く（optional なため）', () => {
    const event = only(
      sdk({
        type: 'system',
        subtype: 'compact_boundary',
        compact_metadata: { trigger: 'manual', pre_tokens: 100 },
      }),
    );

    expect(event).toEqual({ type: 'compaction', trigger: 'manual', preTokens: 100 });
    expect(event).not.toHaveProperty('postTokens');
  });

  it('読めない形（`trigger` が2値のどちらでもない・`pre_tokens` が数値でない）は0個になる。作り物を返さない', () => {
    expect(
      foldClaudeMessage(
        sdk({
          type: 'system',
          subtype: 'compact_boundary',
          compact_metadata: { trigger: 'それ以外', pre_tokens: 100 },
        }),
      ),
    ).toEqual([]);
    expect(
      foldClaudeMessage(
        sdk({
          type: 'system',
          subtype: 'compact_boundary',
          compact_metadata: { trigger: 'auto', pre_tokens: '100' },
        }),
      ),
    ).toEqual([]);
    expect(foldClaudeMessage(sdk({ type: 'system', subtype: 'compact_boundary' }))).toEqual([]);
  });
});

describe('foldClaudeMessage — 拒否（model_refusal_no_fallback / model_refusal_fallback）', () => {
  it('再試行せずに終わった拒否は fellBack: false の refusal になる。category・explanation・元のモデルを運ぶ', () => {
    expect(
      only(
        sdk({
          type: 'system',
          subtype: 'model_refusal_no_fallback',
          original_model: 'claude-opus-5-5',
          api_refusal_category: 'cyber',
          api_refusal_explanation: 'flagged',
        }),
      ),
    ).toEqual({
      type: 'refusal',
      category: 'cyber',
      explanation: 'flagged',
      originalModel: 'claude-opus-5-5',
      fellBack: false,
    });
  });

  it('降格して再試行した回は fellBack: true', () => {
    expect(
      only(
        sdk({
          type: 'system',
          subtype: 'model_refusal_fallback',
          original_model: 'claude-opus-5-5',
          fallback_model: 'claude-opus-4-8',
          api_refusal_category: 'bio',
        }),
      ),
    ).toEqual({
      type: 'refusal',
      category: 'bio',
      originalModel: 'claude-opus-5-5',
      fellBack: true,
    });
  });

  it('category が null・欠けていれば null のまま運ぶ（作り物の分類を付けない）', () => {
    expect(
      only(
        sdk({ type: 'system', subtype: 'model_refusal_no_fallback', api_refusal_category: null }),
      ),
    ).toEqual({ type: 'refusal', category: null, fellBack: false });
    expect(only(sdk({ type: 'system', subtype: 'model_refusal_fallback' }))).toEqual({
      type: 'refusal',
      category: null,
      fellBack: true,
    });
  });

  it('形が壊れた欄（文字列でない category・explanation・original_model）は省く。値を作らない', () => {
    expect(
      only(
        sdk({
          type: 'system',
          subtype: 'model_refusal_no_fallback',
          original_model: 5,
          api_refusal_category: 7,
          api_refusal_explanation: { text: 'x' },
        }),
      ),
    ).toEqual({ type: 'refusal', category: null, fellBack: false });
  });

  it('長い explanation は切って運ぶ（切ったと分かる形で）', () => {
    const event = only(
      sdk({
        type: 'system',
        subtype: 'model_refusal_no_fallback',
        api_refusal_explanation: 'x'.repeat(5000),
      }),
    );

    expect(event.type === 'refusal' && (event.explanation ?? '').length).toBeLessThan(1000);
    expect(event.type === 'refusal' && event.explanation).toContain('5,000');
  });
});

const mcpServer = { type: 'sdk', name: 'test', instance: {} } as unknown as McpServerConfig;
const sessionStore = {} as unknown as SessionStore;
const canUseTool = (async () => ({ behavior: 'allow', updatedInput: {} })) as unknown as CanUseTool;

async function invokeHook(
  hook: HookCallback | undefined,
  input: unknown,
  signal: AbortSignal = new AbortController().signal,
): Promise<unknown> {
  if (hook === undefined) throw new Error('hook が登録されていない');
  return hook(input as never, 'tool-use-id', { signal });
}

describe('ツール監査フックの包み直し（#486）', () => {
  it('buildCloneSessionOptions: PostToolUse の生入力を同じ値のまま中立の記録として渡し、{ continue: true } を返す', async () => {
    let captured: AgentToolAuditRecord | undefined;
    const options = buildCloneSessionOptions({
      model: 'fable',
      permissionMode: DEFAULT_PERMISSION_MODE,
      mcpServer,
      systemPrompt: 'システムプロンプト',
      env: {},
      resume: null,
      onPreCompact: () => {},
      onPostToolUse: (record) => {
        captured = record;
      },
      onPostToolUseFailure: () => {},
      onPreToolUse: () => ({ kind: 'continue' }),
      onSubagentStop: () => {},
    });

    const result = await invokeHook(options.hooks?.PostToolUse?.[0]?.hooks[0], {
      hook_event_name: 'PostToolUse',
      session_id: 's',
      cwd: '/work',
      transcript_path: '/tmp/t.jsonl',
      tool_name: 'Bash',
      tool_input: { command: 'echo hi' },
      tool_response: { output: 'hi' },
      tool_use_id: 'tu-1',
      agent_id: 'agent-1',
      agent_type: 'general-purpose',
      effort: { level: 'high' },
    });

    expect(result).toEqual({ continue: true });
    expect(captured).toEqual({
      toolName: 'Bash',
      toolInput: { command: 'echo hi' },
      toolResponse: { output: 'hi' },
      transcriptPath: '/tmp/t.jsonl',
      cwd: '/work',
      effortLevel: 'high',
      agentId: 'agent-1',
      agentType: 'general-purpose',
      toolUseId: 'tu-1',
    } satisfies AgentToolAuditRecord);
  });

  it('buildCloneSessionOptions: 読めない・無い欄は作り物を出さずに省く', async () => {
    let captured: AgentToolAuditRecord | undefined;
    const options = buildCloneSessionOptions({
      model: 'fable',
      permissionMode: DEFAULT_PERMISSION_MODE,
      mcpServer,
      systemPrompt: 'システムプロンプト',
      env: {},
      resume: null,
      onPreCompact: () => {},
      onPostToolUse: (record) => {
        captured = record;
      },
      onPostToolUseFailure: () => {},
      onPreToolUse: () => ({ kind: 'continue' }),
      onSubagentStop: () => {},
    });

    const result = await invokeHook(options.hooks?.PostToolUse?.[0]?.hooks[0], {
      hook_event_name: 'PostToolUse',
      session_id: 's',
      cwd: '/work',
      transcript_path: '/tmp/t.jsonl',
      tool_name: 'Bash',
      tool_use_id: 'tu-1',
    });

    expect(result).toEqual({ continue: true });
    expect(captured).toEqual({
      toolName: 'Bash',
      transcriptPath: '/tmp/t.jsonl',
      cwd: '/work',
      toolUseId: 'tu-1',
    });
    expect(captured).not.toHaveProperty('agentId');
    expect(captured).not.toHaveProperty('effortLevel');
  });

  it('buildCloneSessionOptions: PostToolUseFailure の生入力を同じ値のまま中立の記録として渡し、{ continue: true } を返す', async () => {
    let captured: AgentToolAuditFailureRecord | undefined;
    const options = buildCloneSessionOptions({
      model: 'fable',
      permissionMode: DEFAULT_PERMISSION_MODE,
      mcpServer,
      systemPrompt: 'システムプロンプト',
      env: {},
      resume: null,
      onPreCompact: () => {},
      onPostToolUse: () => {},
      onPostToolUseFailure: (record) => {
        captured = record;
      },
      onPreToolUse: () => ({ kind: 'continue' }),
      onSubagentStop: () => {},
    });

    const result = await invokeHook(options.hooks?.PostToolUseFailure?.[0]?.hooks[0], {
      hook_event_name: 'PostToolUseFailure',
      session_id: 's',
      cwd: '/work',
      transcript_path: '/tmp/t.jsonl',
      tool_name: 'Bash',
      tool_input: { command: 'sleep 999' },
      tool_use_id: 'tu-2',
      agent_id: 'agent-1',
      agent_type: 'general-purpose',
      effort: { level: 'low' },
      error: '中断された',
      is_interrupt: true,
    });

    expect(result).toEqual({ continue: true });
    expect(captured).toEqual({
      toolName: 'Bash',
      toolInput: { command: 'sleep 999' },
      transcriptPath: '/tmp/t.jsonl',
      effortLevel: 'low',
      agentId: 'agent-1',
      agentType: 'general-purpose',
      error: '中断された',
      isInterrupt: true,
      toolUseId: 'tu-2',
    } satisfies AgentToolAuditFailureRecord);
  });

  it('buildCloneDistillOptions: PostToolUse / PostToolUseFailure も同じ中立の記録として渡り、{ continue: true } を返す', async () => {
    let capturedUse: AgentToolAuditRecord | undefined;
    let capturedFailure: AgentToolAuditFailureRecord | undefined;
    const options = buildCloneDistillOptions({
      model: 'fable',
      permissionMode: DEFAULT_PERMISSION_MODE,
      mcpServer,
      systemPrompt: 'システムプロンプト',
      env: {},
      onPostToolUse: (record) => {
        capturedUse = record;
      },
      onPostToolUseFailure: (record) => {
        capturedFailure = record;
      },
    });

    const useResult = await invokeHook(options.hooks?.PostToolUse?.[0]?.hooks[0], {
      hook_event_name: 'PostToolUse',
      session_id: 's',
      cwd: '/work',
      tool_name: 'memory_write',
      tool_input: { text: 'メモ' },
      tool_use_id: 'tu-3',
    });
    const failureResult = await invokeHook(options.hooks?.PostToolUseFailure?.[0]?.hooks[0], {
      hook_event_name: 'PostToolUseFailure',
      session_id: 's',
      cwd: '/work',
      tool_name: 'memory_write',
      tool_use_id: 'tu-4',
      error: '失敗した',
    });

    expect(useResult).toEqual({ continue: true });
    expect(failureResult).toEqual({ continue: true });
    expect(capturedUse).toEqual({
      toolName: 'memory_write',
      toolInput: { text: 'メモ' },
      cwd: '/work',
      toolUseId: 'tu-3',
    });
    expect(capturedFailure).toEqual({
      toolName: 'memory_write',
      error: '失敗した',
      toolUseId: 'tu-4',
    });
  });

  it('buildManagerSessionOptions: PostToolUseFailure は中立の記録として渡り、{ continue: true } を返す', async () => {
    let captured: AgentToolAuditFailureRecord | undefined;
    const options = buildManagerSessionOptions({
      model: 'opus',
      permissionMode: DEFAULT_PERMISSION_MODE,
      systemPromptAppend: '追記',
      cwd: '/work',
      env: {},
      sessionStore,
      canUseTool,
      onPostToolUse: () => ({ kind: 'continue' }),
      onPostToolUseFailure: (record) => {
        captured = record;
      },
      onPreCompact: () => {},
      onSubagentStop: () => ({ kind: 'continue' }),
      onStop: () => {},
      onPreToolUse: () => ({ kind: 'continue' }),
      onPermissionDenied: async () => ({ kind: 'no-retry' }),
      managerAutoMemoryEnabled: false,
    });

    const result = await invokeHook(options.hooks?.PostToolUseFailure?.[0]?.hooks[0], {
      hook_event_name: 'PostToolUseFailure',
      session_id: 's',
      cwd: '/work',
      tool_name: 'Bash',
      tool_use_id: 'tu-5',
      agent_id: 'agent-2',
      agent_type: 'general-purpose',
      error: '失敗した',
    });

    expect(result).toEqual({ continue: true });
    expect(captured).toEqual({
      toolName: 'Bash',
      agentId: 'agent-2',
      agentType: 'general-purpose',
      error: '失敗した',
      toolUseId: 'tu-5',
    });
  });
});

describe('観測専用フックの包み直し（#486 中立の口2本目）', () => {
  it('buildCloneSessionOptions: PreCompact の生入力を同じ値のまま中立の記録として渡し、{ continue: true } を返す', async () => {
    let captured: AgentPreCompactRecord | undefined;
    const options = buildCloneSessionOptions({
      model: 'fable',
      permissionMode: DEFAULT_PERMISSION_MODE,
      mcpServer,
      systemPrompt: 'システムプロンプト',
      env: {},
      resume: null,
      onPreCompact: (record) => {
        captured = record;
      },
      onPostToolUse: () => {},
      onPostToolUseFailure: () => {},
      onPreToolUse: () => ({ kind: 'continue' }),
      onSubagentStop: () => {},
    });

    const signal = new AbortController().signal;
    const result = await invokeHook(
      options.hooks?.PreCompact?.[0]?.hooks[0],
      {
        hook_event_name: 'PreCompact',
        session_id: 'session-1',
        cwd: '/work',
        transcript_path: '/tmp/t.jsonl',
        trigger: 'auto',
        custom_instructions: null,
      },
      signal,
    );

    expect(result).toEqual({ continue: true, systemMessage: CLONE_COMPACTION_INSTRUCTIONS });
    expect(captured).toEqual({
      transcriptPath: '/tmp/t.jsonl',
      sessionId: 'session-1',
      signal,
    } satisfies AgentPreCompactRecord);
  });

  it('buildCloneSessionOptions: PreCompact の読めない・無い欄は作り物を出さずに省く（`signal` は常に渡る）', async () => {
    let captured: AgentPreCompactRecord | undefined;
    const options = buildCloneSessionOptions({
      model: 'fable',
      permissionMode: DEFAULT_PERMISSION_MODE,
      mcpServer,
      systemPrompt: 'システムプロンプト',
      env: {},
      resume: null,
      onPreCompact: (record) => {
        captured = record;
      },
      onPostToolUse: () => {},
      onPostToolUseFailure: () => {},
      onPreToolUse: () => ({ kind: 'continue' }),
      onSubagentStop: () => {},
    });

    const signal = new AbortController().signal;
    const result = await invokeHook(
      options.hooks?.PreCompact?.[0]?.hooks[0],
      { hook_event_name: 'PreCompact', cwd: '/work', trigger: 'manual', custom_instructions: null },
      signal,
    );

    expect(result).toEqual({ continue: true, systemMessage: CLONE_COMPACTION_INSTRUCTIONS });
    expect(captured).toEqual({ signal });
    expect(captured).not.toHaveProperty('transcriptPath');
    expect(captured).not.toHaveProperty('sessionId');
  });

  it('buildManagerSessionOptions: SubagentStop の matcher の timeout は、待ちの上限より長い', () => {
    const options = buildManagerSessionOptions({
      model: 'opus',
      permissionMode: DEFAULT_PERMISSION_MODE,
      systemPromptAppend: '追記',
      cwd: '/work',
      env: {},
      sessionStore,
      canUseTool,
      onPostToolUse: () => ({ kind: 'continue' }),
      onPostToolUseFailure: () => {},
      onPreCompact: () => {},
      onSubagentStop: () => ({ kind: 'continue' }),
      onStop: () => {},
      onPreToolUse: () => ({ kind: 'continue' }),
      onPermissionDenied: async () => ({ kind: 'no-retry' }),
      managerAutoMemoryEnabled: false,
    });

    const timeoutSeconds = options.hooks?.SubagentStop?.[0]?.timeout;
    expect(timeoutSeconds).toBe(SUBAGENT_STOP_HOOK_TIMEOUT_SECONDS);
    if (timeoutSeconds === undefined) throw new Error('SubagentStop の timeout が渡っていない');
    expect(SUBAGENT_BACKGROUND_WAIT_MS).toBeLessThan(timeoutSeconds * 1000);
    expect(timeoutSeconds * 1000 - SUBAGENT_BACKGROUND_WAIT_MS).toBeGreaterThanOrEqual(60_000);
  });

  describe('buildManagerSessionOptions: plugins', () => {
    const request = () => ({
      model: 'opus',
      permissionMode: DEFAULT_PERMISSION_MODE,
      systemPromptAppend: '追記',
      cwd: '/work',
      env: {},
      sessionStore,
      canUseTool,
      onPostToolUse: () => ({ kind: 'continue' as const }),
      onPostToolUseFailure: () => {},
      onPreCompact: () => {},
      onSubagentStop: () => ({ kind: 'continue' as const }),
      onStop: () => {},
      onPreToolUse: () => ({ kind: 'continue' as const }),
      onPermissionDenied: async () => ({ kind: 'no-retry' as const }),
      managerAutoMemoryEnabled: false,
    });

    it('省略・空なら欄ごと無い', () => {
      expect('plugins' in buildManagerSessionOptions(request())).toBe(false);
      expect('plugins' in buildManagerSessionOptions({ ...request(), plugins: [] })).toBe(false);
    });

    // 経緯: 「agents（作業者の定義）の skills に plugin が混ざらない」を縛っていた。定義自体を渡さなくなったので、agents が無いことを縛る
    it('載るときは type: local と path と skipMcpDiscovery に写り、agents（作業者の定義）は渡さない', () => {
      const options = buildManagerSessionOptions({
        ...request(),
        plugins: [
          { path: '/p/one@aaaa', skipMcpDiscovery: true },
          { path: '/p/two@bbbb', skipMcpDiscovery: false },
        ],
      });
      expect(options.plugins).toEqual([
        { type: 'local', path: '/p/one@aaaa', skipMcpDiscovery: true },
        { type: 'local', path: '/p/two@bbbb', skipMcpDiscovery: false },
      ]);
      expect(Object.hasOwn(options, 'agents')).toBe(false);
    });
  });

  // 元の名前は「PreCompact も同じ中立の記録として渡り、{ continue: true } を返す」。マネージャーにも窓（350k）を入れて要約が起きるようになったので、
  // 依頼の決まりを逐語で残させる指示を返すように期待を反転した（2026-11-24）。中立の記録として渡ることは変えていない。
  it('buildManagerSessionOptions: PreCompact も同じ中立の記録として渡り、マネージャー用の要約の指示を返す', async () => {
    let captured: AgentPreCompactRecord | undefined;
    const options = buildManagerSessionOptions({
      model: 'opus',
      permissionMode: DEFAULT_PERMISSION_MODE,
      systemPromptAppend: '追記',
      cwd: '/work',
      env: {},
      sessionStore,
      canUseTool,
      onPostToolUse: () => ({ kind: 'continue' }),
      onPostToolUseFailure: () => {},
      onPreCompact: (record) => {
        captured = record;
      },
      onSubagentStop: () => ({ kind: 'continue' }),
      onStop: () => {},
      onPreToolUse: () => ({ kind: 'continue' }),
      onPermissionDenied: async () => ({ kind: 'no-retry' }),
      managerAutoMemoryEnabled: false,
    });

    const result = await invokeHook(options.hooks?.PreCompact?.[0]?.hooks[0], {
      hook_event_name: 'PreCompact',
      session_id: 'session-2',
      cwd: '/work',
      transcript_path: '/tmp/manager.jsonl',
      trigger: 'auto',
      custom_instructions: null,
    });

    expect(result).toEqual({ continue: true, systemMessage: MANAGER_COMPACTION_INSTRUCTIONS });
    expect(captured?.transcriptPath).toBe('/tmp/manager.jsonl');
  });

  it('要約の指示を層で取り違えない: クローン本体にはクローンの指示、マネージャーにはマネージャーの指示、蒸留には PreCompact が無い', async () => {
    const preCompactInput = {
      hook_event_name: 'PreCompact',
      session_id: 's',
      cwd: '/work',
      transcript_path: '/tmp/t.jsonl',
      trigger: 'auto',
      custom_instructions: null,
    };
    const clone = buildCloneSessionOptions({
      model: 'fable',
      permissionMode: DEFAULT_PERMISSION_MODE,
      mcpServer,
      systemPrompt: 'システムプロンプト',
      env: {},
      resume: null,
      onPreCompact: () => {},
      onPostToolUse: () => {},
      onPostToolUseFailure: () => {},
      onPreToolUse: () => ({ kind: 'continue' }),
      onSubagentStop: () => {},
    });
    const manager = buildManagerSessionOptions({
      model: 'opus',
      permissionMode: DEFAULT_PERMISSION_MODE,
      systemPromptAppend: '追記',
      cwd: '/work',
      env: {},
      sessionStore,
      canUseTool,
      onPostToolUse: () => ({ kind: 'continue' }),
      onPostToolUseFailure: () => {},
      onPreCompact: () => {},
      onSubagentStop: () => ({ kind: 'continue' }),
      onStop: () => {},
      onPreToolUse: () => ({ kind: 'continue' }),
      onPermissionDenied: async () => ({ kind: 'no-retry' }),
      managerAutoMemoryEnabled: false,
    });
    const distill = buildCloneDistillOptions({
      model: 'fable',
      permissionMode: DEFAULT_PERMISSION_MODE,
      mcpServer,
      systemPrompt: 'システムプロンプト',
      env: {},
      onPostToolUse: () => {},
      onPostToolUseFailure: () => {},
    });

    const cloneResult = await invokeHook(clone.hooks?.PreCompact?.[0]?.hooks[0], preCompactInput);
    const managerResult = await invokeHook(
      manager.hooks?.PreCompact?.[0]?.hooks[0],
      preCompactInput,
    );

    expect(cloneResult).toEqual({ continue: true, systemMessage: CLONE_COMPACTION_INSTRUCTIONS });
    expect(managerResult).toEqual({
      continue: true,
      systemMessage: MANAGER_COMPACTION_INSTRUCTIONS,
    });
    expect(distill.hooks?.PreCompact).toBeUndefined();
    expect(JSON.stringify(distill)).not.toContain(MANAGER_COMPACTION_INSTRUCTIONS.split('\n')[0]);
  });

  describe('SessionStart フックの包み直し（#4995）', () => {
    const optionsWith = (onSessionStart?: AgentSessionStartHook) =>
      buildManagerSessionOptions({
        model: 'opus',
        permissionMode: DEFAULT_PERMISSION_MODE,
        systemPromptAppend: '追記',
        cwd: '/work',
        env: {},
        sessionStore,
        canUseTool,
        onPostToolUse: () => ({ kind: 'continue' }),
        onPostToolUseFailure: () => {},
        onPreCompact: () => {},
        ...(onSessionStart === undefined ? {} : { onSessionStart }),
        onSubagentStop: () => ({ kind: 'continue' }),
        onStop: () => {},
        onPreToolUse: () => ({ kind: 'continue' }),
        onPermissionDenied: async () => ({ kind: 'no-retry' }),
        managerAutoMemoryEnabled: false,
      });
    const input = { hook_event_name: 'SessionStart', session_id: 's', source: 'resume' };

    it('文が返れば additionalContext に載せ、source を中立の記録で渡す', async () => {
      let captured: AgentSessionStartRecord | undefined;
      const options = optionsWith(async (record) => {
        captured = record;
        return '足す文';
      });
      const result = await invokeHook(options.hooks?.SessionStart?.[0]?.hooks[0], input);
      expect(result).toEqual({
        continue: true,
        hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: '足す文' },
      });
      expect(captured).toEqual({ source: 'resume' });
    });

    it('null なら hookSpecificOutput を付けない', async () => {
      const options = optionsWith(async () => null);
      const result = await invokeHook(options.hooks?.SessionStart?.[0]?.hooks[0], input);
      expect(result).toEqual({ continue: true });
      expect(result).not.toHaveProperty('hookSpecificOutput');
    });

    it('フックが投げても握って { continue: true } を返す', async () => {
      const options = optionsWith(async () => {
        throw new Error('壊れた');
      });
      const result = await invokeHook(options.hooks?.SessionStart?.[0]?.hooks[0], input);
      expect(result).toEqual({ continue: true });
    });

    it('渡さなければ SessionStart を登録しない', () => {
      expect(optionsWith().hooks).not.toHaveProperty('SessionStart');
    });
  });

  it('buildManagerSessionOptions: Stop の生入力を同じ値のまま中立の記録として渡し、{ continue: true } を返す', async () => {
    let captured: AgentStopRecord | undefined;
    const backgroundTasks = [{ id: 'task-1', type: 'shell', status: 'running', description: 'd' }];
    const sessionCrons = [{ id: 'cron-1', schedule: '0 9 * * 1-5', recurring: true, prompt: 'p' }];
    const options = buildManagerSessionOptions({
      model: 'opus',
      permissionMode: DEFAULT_PERMISSION_MODE,
      systemPromptAppend: '追記',
      cwd: '/work',
      env: {},
      sessionStore,
      canUseTool,
      onPostToolUse: () => ({ kind: 'continue' }),
      onPostToolUseFailure: () => {},
      onPreCompact: () => {},
      onSubagentStop: () => ({ kind: 'continue' }),
      onStop: (record) => {
        captured = record;
      },
      onPreToolUse: () => ({ kind: 'continue' }),
      onPermissionDenied: async () => ({ kind: 'no-retry' }),
      managerAutoMemoryEnabled: false,
    });

    const result = await invokeHook(options.hooks?.Stop?.[0]?.hooks[0], {
      hook_event_name: 'Stop',
      session_id: 's',
      cwd: '/work',
      stop_hook_active: true,
      background_tasks: backgroundTasks,
      session_crons: sessionCrons,
    });

    expect(result).toEqual({ continue: true });
    expect(captured).toEqual({
      backgroundTasks,
      sessionCrons,
      stopHookActive: true,
    } satisfies AgentStopRecord);
  });

  it('buildManagerSessionOptions: Stop の読めない・無い欄は作り物を出さずに省く', async () => {
    let captured: AgentStopRecord | undefined;
    const options = buildManagerSessionOptions({
      model: 'opus',
      permissionMode: DEFAULT_PERMISSION_MODE,
      systemPromptAppend: '追記',
      cwd: '/work',
      env: {},
      sessionStore,
      canUseTool,
      onPostToolUse: () => ({ kind: 'continue' }),
      onPostToolUseFailure: () => {},
      onPreCompact: () => {},
      onSubagentStop: () => ({ kind: 'continue' }),
      onStop: (record) => {
        captured = record;
      },
      onPreToolUse: () => ({ kind: 'continue' }),
      onPermissionDenied: async () => ({ kind: 'no-retry' }),
      managerAutoMemoryEnabled: false,
    });

    const result = await invokeHook(options.hooks?.Stop?.[0]?.hooks[0], {
      hook_event_name: 'Stop',
      session_id: 's',
      cwd: '/work',
      stop_hook_active: 'yes',
    });

    expect(result).toEqual({ continue: true });
    expect(captured).toEqual({});
    expect(captured).not.toHaveProperty('backgroundTasks');
    expect(captured).not.toHaveProperty('sessionCrons');
    expect(captured).not.toHaveProperty('stopHookActive');
  });
});

describe('PreToolUse の中立の判断の包み直し（#486 中立の口の3本目）', () => {
  it('buildCloneSessionOptions: PreToolUse の生入力を同じ値のまま中立の記録として渡す', async () => {
    let captured: AgentPreToolRecord | undefined;
    const options = buildCloneSessionOptions({
      model: 'fable',
      permissionMode: DEFAULT_PERMISSION_MODE,
      mcpServer,
      systemPrompt: 'システムプロンプト',
      env: {},
      resume: null,
      onPreCompact: () => {},
      onPostToolUse: () => {},
      onPostToolUseFailure: () => {},
      onPreToolUse: (record) => {
        captured = record;
        return { kind: 'continue' };
      },
      onSubagentStop: () => {},
    });

    const result = await invokeHook(options.hooks?.PreToolUse?.[0]?.hooks[0], {
      hook_event_name: 'PreToolUse',
      session_id: 's',
      cwd: '/work',
      transcript_path: '/tmp/t.jsonl',
      tool_name: 'Bash',
      tool_input: { command: 'echo hi' },
      tool_use_id: 'tu-1',
      agent_id: 'agent-1',
      agent_type: 'general-purpose',
    });

    expect(result).toEqual({ continue: true });
    expect(captured).toEqual({
      toolName: 'Bash',
      toolInput: { command: 'echo hi' },
      agentId: 'agent-1',
      agentType: 'general-purpose',
      toolUseId: 'tu-1',
    } satisfies AgentPreToolRecord);
  });

  it('buildCloneSessionOptions: 読めない・無い欄は作り物を出さずに省く', async () => {
    let captured: AgentPreToolRecord | undefined;
    const options = buildCloneSessionOptions({
      model: 'fable',
      permissionMode: DEFAULT_PERMISSION_MODE,
      mcpServer,
      systemPrompt: 'システムプロンプト',
      env: {},
      resume: null,
      onPreCompact: () => {},
      onPostToolUse: () => {},
      onPostToolUseFailure: () => {},
      onPreToolUse: (record) => {
        captured = record;
        return { kind: 'continue' };
      },
      onSubagentStop: () => {},
    });

    await invokeHook(options.hooks?.PreToolUse?.[0]?.hooks[0], {
      hook_event_name: 'PreToolUse',
      session_id: 's',
      cwd: '/work',
      tool_name: 'Bash',
      tool_use_id: 'tu-1',
    });

    expect(captured).toEqual({ toolName: 'Bash', toolUseId: 'tu-1' });
    expect(captured).not.toHaveProperty('agentId');
    expect(captured).not.toHaveProperty('agentType');
  });

  it('buildCloneSessionOptions: allow を返すと、clone.ts の実装と同じ形の hookSpecificOutput になる', async () => {
    const options = buildCloneSessionOptions({
      model: 'fable',
      permissionMode: DEFAULT_PERMISSION_MODE,
      mcpServer,
      systemPrompt: 'システムプロンプト',
      env: {},
      resume: null,
      onPreCompact: () => {},
      onPostToolUse: () => {},
      onPostToolUseFailure: () => {},
      onPreToolUse: () => ({
        kind: 'allow',
        reason: '人間が承認した許可に一致した（Bash(gh release edit:*)）',
      }),
      onSubagentStop: () => {},
    });

    const result = await invokeHook(options.hooks?.PreToolUse?.[0]?.hooks[0], {
      hook_event_name: 'PreToolUse',
      session_id: 's',
      cwd: '/work',
      tool_name: 'Bash',
      tool_input: { command: 'gh release edit' },
      tool_use_id: 'tu-2',
    });

    expect(result).toEqual({
      continue: true,
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'allow',
        permissionDecisionReason: '人間が承認した許可に一致した（Bash(gh release edit:*)）',
      },
    });
  });

  it('buildManagerSessionOptions: PreToolUse の生入力を同じ値のまま中立の記録として渡す', async () => {
    let captured: AgentPreToolRecord | undefined;
    const options = buildManagerSessionOptions({
      model: 'opus',
      permissionMode: DEFAULT_PERMISSION_MODE,
      systemPromptAppend: '追記',
      cwd: '/work',
      env: {},
      sessionStore,
      canUseTool,
      onPostToolUse: () => ({ kind: 'continue' }),
      onPostToolUseFailure: () => {},
      onPreCompact: () => {},
      onSubagentStop: () => ({ kind: 'continue' }),
      onStop: () => {},
      onPreToolUse: (record) => {
        captured = record;
        return { kind: 'continue' };
      },
      onPermissionDenied: async () => ({ kind: 'no-retry' }),
      managerAutoMemoryEnabled: false,
    });

    const result = await invokeHook(options.hooks?.PreToolUse?.[0]?.hooks[0], {
      hook_event_name: 'PreToolUse',
      session_id: 's',
      cwd: '/work',
      tool_name: 'Bash',
      tool_input: { command: 'while true; do sleep 1; done', run_in_background: true },
      tool_use_id: 'tu-3',
      agent_id: 'agent-9',
      agent_type: 'worker',
    });

    expect(result).toEqual({ continue: true });
    expect(captured).toEqual({
      toolName: 'Bash',
      toolInput: { command: 'while true; do sleep 1; done', run_in_background: true },
      agentId: 'agent-9',
      agentType: 'worker',
      toolUseId: 'tu-3',
    } satisfies AgentPreToolRecord);
  });

  it('buildManagerSessionOptions: deny を返すと、runner.ts の実装と同じ形の hookSpecificOutput になる', async () => {
    const options = buildManagerSessionOptions({
      model: 'opus',
      permissionMode: DEFAULT_PERMISSION_MODE,
      systemPromptAppend: '追記',
      cwd: '/work',
      env: {},
      sessionStore,
      canUseTool,
      onPostToolUse: () => ({ kind: 'continue' }),
      onPostToolUseFailure: () => {},
      onPreCompact: () => {},
      onSubagentStop: () => ({ kind: 'continue' }),
      onStop: () => {},
      onPreToolUse: () => ({
        kind: 'deny',
        reason: '無限に待つだけの形（代替: timeout でラップする）',
      }),
      onPermissionDenied: async () => ({ kind: 'no-retry' }),
      managerAutoMemoryEnabled: false,
    });

    const result = await invokeHook(options.hooks?.PreToolUse?.[0]?.hooks[0], {
      hook_event_name: 'PreToolUse',
      session_id: 's',
      cwd: '/work',
      tool_name: 'Bash',
      tool_input: { command: 'until true; do sleep 1; done' },
      tool_use_id: 'tu-4',
    });

    expect(result).toEqual({
      continue: true,
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'deny',
        permissionDecisionReason: '無限に待つだけの形（代替: timeout でラップする）',
      },
    });
  });

  it('buildManagerSessionOptions: ask を返すと、permissionDecision: ask と理由を運ぶ（確認に上がる。#2884）', async () => {
    const options = buildManagerSessionOptions({
      model: 'opus',
      permissionMode: DEFAULT_PERMISSION_MODE,
      systemPromptAppend: '追記',
      cwd: '/work',
      env: {},
      sessionStore,
      canUseTool,
      onPostToolUse: () => ({ kind: 'continue' }),
      onPostToolUseFailure: () => {},
      onPreCompact: () => {},
      onSubagentStop: () => ({ kind: 'continue' }),
      onStop: () => {},
      onPreToolUse: () => ({
        kind: 'ask',
        reason: '無限に待つだけの形（代替: timeout でラップする）',
      }),
      onPermissionDenied: async () => ({ kind: 'no-retry' }),
      managerAutoMemoryEnabled: false,
    });

    const result = await invokeHook(options.hooks?.PreToolUse?.[0]?.hooks[0], {
      hook_event_name: 'PreToolUse',
      session_id: 's',
      cwd: '/work',
      tool_name: 'Bash',
      tool_input: { command: 'until true; do sleep 1; done' },
      tool_use_id: 'tu-4a',
    });

    expect(result).toEqual({
      continue: true,
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'ask',
        permissionDecisionReason: '無限に待つだけの形（代替: timeout でラップする）',
      },
    });
  });

  // 経緯（#7035）: ここには「allow / ask に書き換え（`rewrite`）が付くと updatedInput・additionalContext を運ぶ」の2本があった。
  // Bash の入力の書き換え（timeout の引き上げ・`gh run watch --compact`）を外し、書き換えの口ごと無くしたので消した。
  // 代わりに、書き換えが付いても入力は運ばれない（口が無い）ことと、release-prod の確認が settings の `permissions.ask` に載ることを縛る。
  it('buildManagerSessionOptions: ask の PreToolUse は permissionDecision だけを運び、入力は書き換えない', async () => {
    const options = buildManagerSessionOptions({
      model: 'opus',
      permissionMode: DEFAULT_PERMISSION_MODE,
      systemPromptAppend: '追記',
      cwd: '/work',
      env: {},
      sessionStore,
      canUseTool,
      onPostToolUse: () => ({ kind: 'continue' }),
      onPostToolUseFailure: () => {},
      onPreCompact: () => {},
      onSubagentStop: () => ({ kind: 'continue' }),
      onStop: () => {},
      onPreToolUse: () => ({ kind: 'ask', reason: '理由' }),
      onPermissionDenied: async () => ({ kind: 'no-retry' }),
      managerAutoMemoryEnabled: false,
    });

    const result = await invokeHook(options.hooks?.PreToolUse?.[0]?.hooks[0], {
      hook_event_name: 'PreToolUse',
      session_id: 's',
      cwd: '/work',
      tool_name: 'Bash',
      tool_input: { command: 'true' },
      tool_use_id: 'tu-rw',
    });

    expect(result).toEqual({
      continue: true,
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'ask',
        permissionDecisionReason: '理由',
      },
    });
  });

  it('buildManagerSessionOptions: release-prod の起動は settings の permissions.ask で確認に上げる（#7035）', () => {
    const options = buildManagerSessionOptions({
      model: 'opus',
      permissionMode: DEFAULT_PERMISSION_MODE,
      systemPromptAppend: '追記',
      cwd: '/work',
      env: {},
      sessionStore,
      canUseTool,
      onPostToolUse: () => ({ kind: 'continue' }),
      onPostToolUseFailure: () => {},
      onPreCompact: () => {},
      onSubagentStop: () => ({ kind: 'continue' }),
      onStop: () => {},
      onPreToolUse: () => ({ kind: 'continue' }),
      onPermissionDenied: async () => ({ kind: 'no-retry' }),
      managerAutoMemoryEnabled: false,
    });

    expect(options.settings).toMatchObject({
      permissions: {
        ask: ['Bash(*gh *release-prod*)', 'Bash(*gh *RELEASE-PROD*)', 'Bash(*gh *release/prod*)'],
      },
    });
  });

  it('PermissionDenied で未知の kind が渡ったら安全側（{ continue: true }）へ倒し、跡を1本残す', async () => {
    const options = buildManagerSessionOptions({
      model: 'opus',
      permissionMode: DEFAULT_PERMISSION_MODE,
      systemPromptAppend: '追記',
      cwd: '/work',
      env: {},
      sessionStore,
      canUseTool,
      onPostToolUse: () => ({ kind: 'continue' }),
      onPostToolUseFailure: () => {},
      onPreCompact: () => {},
      onSubagentStop: () => ({ kind: 'continue' }),
      onStop: () => {},
      onPreToolUse: () => ({ kind: 'continue' }),
      onPermissionDenied: async () => ({ kind: 'bogus' }) as never,
      managerAutoMemoryEnabled: false,
    });

    let result: unknown;
    const lines = await captureStderr(async () => {
      result = await invokeHook(options.hooks?.PermissionDenied?.[0]?.hooks[0], {
        hook_event_name: 'PermissionDenied',
        session_id: 's',
        cwd: '/work',
        tool_name: 'Bash',
        tool_input: {},
        tool_use_id: 'tu-pd',
      });
    });

    expect(result).toEqual({ continue: true });
    expect(
      lines.some(
        (line) =>
          line.includes('PermissionDenied の中立な判断の包み直し') &&
          line.includes('未知の AgentPermissionDeniedDecision.kind が渡った: {"kind":"bogus"}'),
      ),
    ).toBe(true);
  });

  it('未知の kind が渡ったら安全側（{ continue: true }）へ倒し、跡を1本残す（実行時の倒れ先。型では弾かれるはずの値が渡ったときの防御）', async () => {
    const options = buildManagerSessionOptions({
      model: 'opus',
      permissionMode: DEFAULT_PERMISSION_MODE,
      systemPromptAppend: '追記',
      cwd: '/work',
      env: {},
      sessionStore,
      canUseTool,
      onPostToolUse: () => ({ kind: 'continue' }),
      onPostToolUseFailure: () => {},
      onPreCompact: () => {},
      onSubagentStop: () => ({ kind: 'continue' }),
      onStop: () => {},
      onPreToolUse: () => ({ kind: 'bogus' }) as unknown as AgentPreToolDecision,
      onPermissionDenied: async () => ({ kind: 'no-retry' }),
      managerAutoMemoryEnabled: false,
    });

    let result: unknown;
    const lines = await captureStderr(async () => {
      result = await invokeHook(options.hooks?.PreToolUse?.[0]?.hooks[0], {
        hook_event_name: 'PreToolUse',
        session_id: 's',
        cwd: '/work',
        tool_name: 'Bash',
        tool_input: { command: 'echo hi' },
        tool_use_id: 'tu-5',
      });
    });

    expect(result).toEqual({ continue: true });
    expect(lines.some((line) => line.includes('未知の AgentPreToolDecision.kind'))).toBe(true);
  });
});

describe('文脈を返すフックの中立の包み直し（#486 中立の口の4本目）', () => {
  function managerOptions(hooks: {
    onPostToolUse?: AgentContextHook<AgentToolAuditRecord>;
    onSubagentStop?: AgentContextHook<AgentSubagentStopRecord>;
  }) {
    return buildManagerSessionOptions({
      model: 'opus',
      permissionMode: DEFAULT_PERMISSION_MODE,
      systemPromptAppend: '追記',
      cwd: '/work',
      env: {},
      sessionStore,
      canUseTool,
      onPostToolUse: hooks.onPostToolUse ?? (() => ({ kind: 'continue' })),
      onPostToolUseFailure: () => {},
      onPreCompact: () => {},
      onSubagentStop: hooks.onSubagentStop ?? (() => ({ kind: 'continue' })),
      onStop: () => {},
      onPreToolUse: () => ({ kind: 'continue' }),
      onPermissionDenied: async () => ({ kind: 'no-retry' }),
      managerAutoMemoryEnabled: false,
    });
  }

  it('PostToolUse: 生入力を同じ値のまま中立の記録として渡し、continue は { continue: true } に写る', async () => {
    let captured: AgentToolAuditRecord | undefined;
    const options = managerOptions({
      onPostToolUse: (record) => {
        captured = record;
        return { kind: 'continue' };
      },
    });

    const result = await invokeHook(options.hooks?.PostToolUse?.[0]?.hooks[0], {
      hook_event_name: 'PostToolUse',
      session_id: 's',
      cwd: '/work',
      transcript_path: '/t.jsonl',
      tool_name: 'Agent',
      tool_input: { prompt: 'p' },
      tool_response: { status: 'completed', agentId: 'agent-1' },
      tool_use_id: 'tu-1',
      agent_id: 'agent-2',
      agent_type: 'general-purpose',
    });

    expect(result).toEqual({ continue: true });
    expect(captured).toEqual({
      toolName: 'Agent',
      toolInput: { prompt: 'p' },
      toolResponse: { status: 'completed', agentId: 'agent-1' },
      transcriptPath: '/t.jsonl',
      cwd: '/work',
      agentId: 'agent-2',
      agentType: 'general-purpose',
      toolUseId: 'tu-1',
    } satisfies AgentToolAuditRecord);
  });

  it('PostToolUse: addContext は hookEventName PostToolUse の additionalContext に写る（中立化する前と同じ形）', async () => {
    const options = managerOptions({
      onPostToolUse: () => ({ kind: 'addContext', text: '打ち切りの注記' }),
    });

    const result = await invokeHook(options.hooks?.PostToolUse?.[0]?.hooks[0], {
      hook_event_name: 'PostToolUse',
      session_id: 's',
      cwd: '/work',
      tool_name: 'Agent',
      tool_input: {},
      tool_response: {},
      tool_use_id: 'tu-2',
    });

    expect(result).toEqual({
      continue: true,
      hookSpecificOutput: { hookEventName: 'PostToolUse', additionalContext: '打ち切りの注記' },
    });
  });

  it('SubagentStop: 生入力を同じ値のまま中立の記録として渡す', async () => {
    let captured: AgentSubagentStopRecord | undefined;
    const backgroundTasks = [{ id: 'b1', type: 'local_bash', status: 'running' }];
    const sessionCrons = [{ id: 'c1' }];
    const options = managerOptions({
      onSubagentStop: (record) => {
        captured = record;
        return { kind: 'continue' };
      },
    });

    const result = await invokeHook(options.hooks?.SubagentStop?.[0]?.hooks[0], {
      hook_event_name: 'SubagentStop',
      session_id: 's',
      cwd: '/work',
      transcript_path: '/t.jsonl',
      agent_id: 'agent-3',
      agent_type: 'general-purpose',
      agent_transcript_path: '/a.jsonl',
      stop_hook_active: false,
      background_tasks: backgroundTasks,
      session_crons: sessionCrons,
    });

    expect(result).toEqual({ continue: true });
    expect(captured).toEqual({
      backgroundTasks,
      sessionCrons,
      agentId: 'agent-3',
      agentType: 'general-purpose',
      stopHookActive: false,
    } satisfies AgentSubagentStopRecord);
  });

  it('SubagentStop: 配列でない背景処理・真偽値でない stop_hook_active は、作り物で埋めずに省く（中立化する前の読み方と同じ）', async () => {
    let captured: AgentSubagentStopRecord | undefined;
    const options = managerOptions({
      onSubagentStop: (record) => {
        captured = record;
        return { kind: 'continue' };
      },
    });

    await invokeHook(options.hooks?.SubagentStop?.[0]?.hooks[0], {
      hook_event_name: 'SubagentStop',
      session_id: 's',
      cwd: '/work',
      background_tasks: 'not-an-array',
      session_crons: { not: 'an array' },
      stop_hook_active: 'yes',
    });

    expect(captured).toEqual({});
  });

  it('SubagentStop: addContext は hookEventName SubagentStop の additionalContext に写る（中立化する前と同じ形）', async () => {
    const options = managerOptions({
      onSubagentStop: () => ({ kind: 'addContext', text: '起こし直し' }),
    });

    const result = await invokeHook(options.hooks?.SubagentStop?.[0]?.hooks[0], {
      hook_event_name: 'SubagentStop',
      session_id: 's',
      cwd: '/work',
      agent_id: 'agent-4',
    });

    expect(result).toEqual({
      continue: true,
      hookSpecificOutput: { hookEventName: 'SubagentStop', additionalContext: '起こし直し' },
    });
  });

  it('未知の kind が渡ったら安全側（{ continue: true }）へ倒し、跡を1本残す（型では弾かれるはずの値が渡ったときの防御）', async () => {
    const options = managerOptions({
      onSubagentStop: () => ({ kind: 'block' }) as unknown as AgentContextOutcome,
    });

    let result: unknown;
    const lines = await captureStderr(async () => {
      result = await invokeHook(options.hooks?.SubagentStop?.[0]?.hooks[0], {
        hook_event_name: 'SubagentStop',
        session_id: 's',
        cwd: '/work',
        agent_id: 'agent-5',
      });
    });

    expect(result).toEqual({ continue: true });
    expect(lines.some((line) => line.includes('未知の AgentContextOutcome.kind'))).toBe(true);
  });
});

describe('plugins を Options.plugins へ写す', () => {
  const sessionBase = {
    model: 'fable',
    permissionMode: DEFAULT_PERMISSION_MODE,
    mcpServer,
    systemPrompt: 'システムプロンプト',
    env: {},
    resume: null,
    onPreCompact: () => {},
    onPostToolUse: () => {},
    onPostToolUseFailure: () => {},
    onPreToolUse: () => ({ kind: 'continue' as const }),
    onSubagentStop: () => {},
  };
  const distillBase = {
    model: 'fable',
    permissionMode: DEFAULT_PERMISSION_MODE,
    mcpServer,
    systemPrompt: 'システムプロンプト',
    env: {},
    onPostToolUse: () => {},
    onPostToolUseFailure: () => {},
  };
  const plugins = [
    { path: '/data/plugins/one@' + 'a'.repeat(40), skipMcpDiscovery: true },
    { path: '/data/plugins/two@' + 'b'.repeat(40), skipMcpDiscovery: false },
  ];
  const expected = [
    { type: 'local', path: plugins[0]?.path, skipMcpDiscovery: true },
    { type: 'local', path: plugins[1]?.path, skipMcpDiscovery: false },
  ];

  it('両 builder が type: local と skipMcpDiscovery を付けて通す', () => {
    expect(buildCloneSessionOptions({ ...sessionBase, plugins }).plugins).toEqual(expected);
    expect(buildCloneDistillOptions({ ...distillBase, plugins }).plugins).toEqual(expected);
  });

  it('省略・空なら欄ごと無い', () => {
    for (const options of [
      buildCloneSessionOptions(sessionBase),
      buildCloneSessionOptions({ ...sessionBase, plugins: [] }),
      buildCloneDistillOptions(distillBase),
      buildCloneDistillOptions({ ...distillBase, plugins: [] }),
    ]) {
      expect('plugins' in options).toBe(false);
    }
  });
});

describe('モデルを黙って古い版へ降ろさせない env（withNoModelFallbackEnv）', () => {
  const cloneOptions = (env: NodeJS.ProcessEnv) =>
    buildCloneSessionOptions({
      model: 'opus',
      permissionMode: DEFAULT_PERMISSION_MODE,
      mcpServer,
      systemPrompt: 'システムプロンプト',
      env,
      resume: null,
      onPreCompact: () => {},
      onPostToolUse: () => {},
      onPostToolUseFailure: () => {},
      onPreToolUse: () => ({ kind: 'continue' }),
      onSubagentStop: () => {},
    });
  const distillOptions = (env: NodeJS.ProcessEnv) =>
    buildCloneDistillOptions({
      model: 'opus',
      permissionMode: DEFAULT_PERMISSION_MODE,
      mcpServer,
      systemPrompt: 'システムプロンプト',
      env,
      onPostToolUse: () => {},
      onPostToolUseFailure: () => {},
    });
  const managerOptions = (env: NodeJS.ProcessEnv) =>
    buildManagerSessionOptions({
      model: 'opus',
      permissionMode: DEFAULT_PERMISSION_MODE,
      systemPromptAppend: '追記',
      cwd: '/work',
      env,
      sessionStore,
      canUseTool,
      onPostToolUse: () => ({ kind: 'continue' as const }),
      onPostToolUseFailure: () => {},
      onPreCompact: () => {},
      onSubagentStop: () => ({ kind: 'continue' as const }),
      onStop: () => {},
      onPreToolUse: () => ({ kind: 'continue' as const }),
      onPermissionDenied: async () => ({ kind: 'no-retry' as const }),
      managerAutoMemoryEnabled: false,
    });
  const builders = [
    ['クローン本体', cloneOptions],
    ['蒸留', distillOptions],
    ['マネージャー（作業者は同じプロセスの env を継ぐ）', managerOptions],
  ] as const;

  it.each(builders)('%s: はしごを降りる降格と題名づけを止め、渡した env は保つ', (_, build) => {
    const env = build({ CLAUDE_CODE_OAUTH_TOKEN: 'dummy', PATH: '/bin' }).env;
    expect(env).toEqual({
      CLAUDE_CODE_OAUTH_TOKEN: 'dummy',
      PATH: '/bin',
      CLAUDE_CODE_NO_MODEL_FALLBACK: '1',
      CLAUDE_CODE_DISABLE_TERMINAL_TITLE: '1',
      CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG: '1',
      // 自動要約の窓の既定はクローン本体とマネージャーに入る（下の「自動の要約の窓」）
      ...(build === cloneOptions || build === managerOptions
        ? { CLAUDE_CODE_AUTO_COMPACT_WINDOW: '350k' }
        : {}),
      // 作業者のキャッシュの寿命はマネージャーだけに入る（下の「作業者のキャッシュの寿命」）
      ...(build === managerOptions ? { CLAUDE_CODE_SUBAGENT_PROMPT_CACHE_TTL: '1h' } : {}),
    });
  });

  describe('作業者のキャッシュの寿命（subagentPromptCacheTtl）', () => {
    it('マネージャー: env に寿命が無ければ 1h を渡す（settings には載せない）', () => {
      const options = managerOptions({ PATH: '/bin' });
      expect(options.env).toMatchObject({ CLAUDE_CODE_SUBAGENT_PROMPT_CACHE_TTL: '1h' });
      expect(options.settings).not.toHaveProperty('subagentPromptCacheTtl');
    });

    it('マネージャー: 人間が 5m と置いていれば、既定で上書きせずそのまま渡す', () => {
      const options = managerOptions({ CLAUDE_CODE_SUBAGENT_PROMPT_CACHE_TTL: '5m' });
      expect(options.env).toMatchObject({ CLAUDE_CODE_SUBAGENT_PROMPT_CACHE_TTL: '5m' });
    });

    it.each([[''], ['  ']])('マネージャー: 空（%j）なら置いていないと読み、1h を渡す', (value) => {
      const options = managerOptions({ CLAUDE_CODE_SUBAGENT_PROMPT_CACHE_TTL: value });
      expect(options.env).toMatchObject({ CLAUDE_CODE_SUBAGENT_PROMPT_CACHE_TTL: '1h' });
    });

    it('主の会話の寿命（CLAUDE_CODE_PROMPT_CACHE_TTL / ENABLE_PROMPT_CACHING_1H）は足さない', () => {
      const env = managerOptions({ PATH: '/bin' }).env;
      expect(env).not.toHaveProperty('CLAUDE_CODE_PROMPT_CACHE_TTL');
      expect(env).not.toHaveProperty('ENABLE_PROMPT_CACHING_1H');
    });

    it('クローン本体と蒸留には入れない（作業者を持たない層のため）', () => {
      expect(cloneOptions({ PATH: '/bin' }).env).not.toHaveProperty(
        'CLAUDE_CODE_SUBAGENT_PROMPT_CACHE_TTL',
      );
      expect(distillOptions({ PATH: '/bin' }).env).not.toHaveProperty(
        'CLAUDE_CODE_SUBAGENT_PROMPT_CACHE_TTL',
      );
    });

    it('withManagerWorkerCacheTtl は渡された env を書き換えない', () => {
      const env: NodeJS.ProcessEnv = { PATH: '/bin' };
      withManagerWorkerCacheTtl(env);
      expect(env).toEqual({ PATH: '/bin' });
    });
  });

  it.each(builders)(
    '%s: inline の settings を今の経路（argv）で渡すと明示する（未指定の非推奨の警告を出さない）',
    (_, build) => {
      expect(build({ PATH: '/bin' }).settingsDelivery).toBe('argv');
    },
  );

  it.each(builders)('%s: 人間が題名づけの値を置いていれば、その値のまま渡す', (_, build) => {
    expect(build({ CLAUDE_CODE_DISABLE_TERMINAL_TITLE: '0' }).env).toMatchObject({
      CLAUDE_CODE_DISABLE_TERMINAL_TITLE: '0',
    });
  });

  it('題名づけ: 空文字・空白だけは「置いていない」と読み、渡された env オブジェクトは書き換えない', () => {
    const env: NodeJS.ProcessEnv = { CLAUDE_CODE_DISABLE_TERMINAL_TITLE: ' ' };
    expect(withCliSessionEnv(env)).toEqual({
      CLAUDE_CODE_DISABLE_TERMINAL_TITLE: '1',
      CLAUDE_CODE_NO_MODEL_FALLBACK: '1',
      CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG: '1',
    });
    expect(env).toEqual({ CLAUDE_CODE_DISABLE_TERMINAL_TITLE: ' ' });
  });

  it('アカウントのモデルカタログは止めない（新しい版を先に配る経路でもあるため）', () => {
    expect(Object.hasOwn(withCliSessionEnv({}), 'CLAUDE_CODE_MODEL_CATALOG')).toBe(false);
  });

  it('人間が値を置いていれば上書きしない', () => {
    expect(withCliSessionEnv({ CLAUDE_CODE_NO_MODEL_FALLBACK: '0' })).toEqual({
      CLAUDE_CODE_NO_MODEL_FALLBACK: '0',
      CLAUDE_CODE_DISABLE_TERMINAL_TITLE: '1',
      CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG: '1',
    });
  });

  it.each(builders)(
    '%s: 別アカウントの resume の止めを外す。人間が値を置いていればその値のまま渡す',
    (_, build) => {
      expect(build({ PATH: '/bin' }).env).toMatchObject({
        CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG: '1',
      });
      expect(build({ CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG: '0' }).env).toMatchObject({
        CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG: '0',
      });
      expect(build({ CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG: ' ' }).env).toMatchObject({
        CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG: '1',
      });
    },
  );

  it('空文字・空白だけは「置いていない」と読む（器が `${VAR:-}` で空を渡しても止まる）', () => {
    expect(withCliSessionEnv({ CLAUDE_CODE_NO_MODEL_FALLBACK: '  ' })).toEqual({
      CLAUDE_CODE_NO_MODEL_FALLBACK: '1',
      CLAUDE_CODE_DISABLE_TERMINAL_TITLE: '1',
      CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG: '1',
    });
  });

  it('渡された env オブジェクトそのものは書き換えない', () => {
    const env: NodeJS.ProcessEnv = { PATH: '/bin' };
    withCliSessionEnv(env);
    expect(env).toEqual({ PATH: '/bin' });
  });

  // 同じ describe に置く: 3つの builder の組み立て（`cloneOptions` / `distillOptions` / `managerOptions`）をそのまま使うため
  describe('自動の要約の窓（autoCompactWindow）', () => {
    const sessions = [
      ['クローン本体', cloneOptions],
      ['マネージャー', managerOptions],
    ] as const;

    it.each(sessions)('%s: 窓を載せない（SDK の既定のまま）', (_, build) => {
      expect(build({ PATH: '/bin' }).settings).not.toHaveProperty('autoCompactWindow');
    });

    it.each(sessions)(
      '%s: 人間が env に窓を置いていれば settings に載せず、env はそのまま渡す（settings は env より優先されうるため）',
      (_, build) => {
        const options = build({ CLAUDE_CODE_AUTO_COMPACT_WINDOW: '500k' });
        expect(options.settings).not.toHaveProperty('autoCompactWindow');
        expect(options.env).toMatchObject({ CLAUDE_CODE_AUTO_COMPACT_WINDOW: '500k' });
      },
    );

    it('クローン本体: env に窓が無ければ既定の 350k を渡す（settings には載せない）', () => {
      const options = cloneOptions({ PATH: '/bin' });
      expect(options.env).toMatchObject({ CLAUDE_CODE_AUTO_COMPACT_WINDOW: '350k' });
      expect(options.settings).not.toHaveProperty('autoCompactWindow');
    });

    it.each([['500k'], ['auto'], ['1000000']])(
      'クローン本体: env に窓が %s と置かれていれば、既定で上書きせずそのまま渡す',
      (value) => {
        const options = cloneOptions({ CLAUDE_CODE_AUTO_COMPACT_WINDOW: value });
        expect(options.env).toMatchObject({ CLAUDE_CODE_AUTO_COMPACT_WINDOW: value });
      },
    );

    it.each([[''], ['  ']])(
      'クローン本体: 窓が空（%j）なら置いていないと読み、既定を渡す',
      (value) => {
        const options = cloneOptions({ CLAUDE_CODE_AUTO_COMPACT_WINDOW: value });
        expect(options.env).toMatchObject({ CLAUDE_CODE_AUTO_COMPACT_WINDOW: '350k' });
      },
    );

    it('withCloneAutoCompactWindow は渡された env を書き換えない', () => {
      const env: NodeJS.ProcessEnv = { PATH: '/bin' };
      withCloneAutoCompactWindow(env);
      expect(env).toEqual({ PATH: '/bin' });
    });

    it('マネージャー: env に窓が無ければ既定の 350k を渡す（settings には載せない）', () => {
      const options = managerOptions({ PATH: '/bin' });
      expect(options.env).toMatchObject({ CLAUDE_CODE_AUTO_COMPACT_WINDOW: '350k' });
      expect(options.settings).not.toHaveProperty('autoCompactWindow');
    });

    it.each([['500k'], ['auto'], ['1000000']])(
      'マネージャー: env に窓が %s と置かれていれば、既定で上書きせずそのまま渡す',
      (value) => {
        const options = managerOptions({ CLAUDE_CODE_AUTO_COMPACT_WINDOW: value });
        expect(options.env).toMatchObject({ CLAUDE_CODE_AUTO_COMPACT_WINDOW: value });
      },
    );

    it.each([[''], ['  ']])(
      'マネージャー: 窓が空（%j）なら置いていないと読み、既定を渡す',
      (value) => {
        const options = managerOptions({ CLAUDE_CODE_AUTO_COMPACT_WINDOW: value });
        expect(options.env).toMatchObject({ CLAUDE_CODE_AUTO_COMPACT_WINDOW: '350k' });
      },
    );

    it('withManagerAutoCompactWindow は渡された env を書き換えない', () => {
      const env: NodeJS.ProcessEnv = { PATH: '/bin' };
      withManagerAutoCompactWindow(env);
      expect(env).toEqual({ PATH: '/bin' });
    });

    it('マネージャーでも作業者のキャッシュの寿命の既定は引き続き入る', () => {
      expect(managerOptions({ PATH: '/bin' }).env).toMatchObject({
        CLAUDE_CODE_SUBAGENT_PROMPT_CACHE_TTL: '1h',
        CLAUDE_CODE_AUTO_COMPACT_WINDOW: '350k',
      });
    });

    // 元の名前は「マネージャーと蒸留には既定を入れない（効果と代償を見てから決める）」。
    // 2026-11-24 JST の実測（teto・mgr-7d563c49）で効果と代償を見たので、マネージャーの期待だけ反転した。蒸留は入れないまま。
    it('マネージャーには既定を入れ、蒸留には入れない（実測で効果と代償を見て、マネージャーだけ反転）', () => {
      expect(managerOptions({ PATH: '/bin' }).env).toHaveProperty(
        'CLAUDE_CODE_AUTO_COMPACT_WINDOW',
        '350k',
      );
      expect(distillOptions({ PATH: '/bin' }).env).not.toHaveProperty(
        'CLAUDE_CODE_AUTO_COMPACT_WINDOW',
      );
    });

    it('帰属を消す settings は残る', () => {
      for (const build of [cloneOptions, managerOptions]) {
        expect(build({}).settings).toMatchObject({ attribution: { commit: '', pr: '' } });
      }
    });

    it('蒸留は窓を載せない（1回きりで会話を持ち越さず、要約が走る場面が無いため）', () => {
      expect(distillOptions({}).settings).not.toHaveProperty('autoCompactWindow');
    });
  });
});

describe('観測フックは呼ばれ、投げた例外は握らずに投げ返す', () => {
  const boom = () => {
    throw new Error('boom');
  };
  const sessionWith = (hooks: {
    onPreCompact?: () => void;
    onSubagentStop?: () => void;
  }): Options =>
    buildCloneSessionOptions({
      model: 'fable',
      permissionMode: DEFAULT_PERMISSION_MODE,
      mcpServer,
      systemPrompt: 'システムプロンプト',
      env: {},
      resume: null,
      onPreCompact: hooks.onPreCompact ?? (() => {}),
      onPostToolUse: () => {},
      onPostToolUseFailure: () => {},
      onPreToolUse: () => ({ kind: 'continue' }),
      onSubagentStop: hooks.onSubagentStop ?? (() => {}),
    });
  const managerWith = (hooks: { onStop?: () => void }): Options =>
    buildManagerSessionOptions({
      model: 'opus',
      permissionMode: DEFAULT_PERMISSION_MODE,
      systemPromptAppend: '追記',
      cwd: '/work',
      env: {},
      sessionStore,
      canUseTool,
      onPostToolUse: () => ({ kind: 'continue' }),
      onPostToolUseFailure: () => {},
      onPreCompact: () => {},
      onSubagentStop: () => ({ kind: 'continue' }),
      onStop: hooks.onStop ?? (() => {}),
      onPreToolUse: () => ({ kind: 'continue' }),
      onPermissionDenied: async () => ({ kind: 'no-retry' }),
      managerAutoMemoryEnabled: false,
    });
  const distillWith = (hooks: {
    onPostToolUse?: () => void;
    onPostToolUseFailure?: () => void;
  }): Options =>
    buildCloneDistillOptions({
      model: 'fable',
      permissionMode: DEFAULT_PERMISSION_MODE,
      mcpServer,
      systemPrompt: 'システムプロンプト',
      env: {},
      onPostToolUse: hooks.onPostToolUse ?? (() => {}),
      onPostToolUseFailure: hooks.onPostToolUseFailure ?? (() => {}),
    });

  const cases = [
    ['PreCompact', () => sessionWith({ onPreCompact: boom }).hooks?.PreCompact?.[0]?.hooks[0]],
    [
      'SubagentStop（クローン）',
      () => sessionWith({ onSubagentStop: boom }).hooks?.SubagentStop?.[0]?.hooks[0],
    ],
    ['Stop', () => managerWith({ onStop: boom }).hooks?.Stop?.[0]?.hooks[0]],
    [
      'PostToolUse（蒸留）',
      () => distillWith({ onPostToolUse: boom }).hooks?.PostToolUse?.[0]?.hooks[0],
    ],
    [
      'PostToolUseFailure（蒸留）',
      () => distillWith({ onPostToolUseFailure: boom }).hooks?.PostToolUseFailure?.[0]?.hooks[0],
    ],
  ] as const;

  it.each(cases)('%s: フックが投げたら、そのまま投げ返す', async (_, hookOf) => {
    await expect(invokeHook(hookOf(), { hook_event_name: 'X', tool_name: 'Bash' })).rejects.toThrow(
      'boom',
    );
  });

  it('PostToolUse（蒸留）・PostToolUseFailure（蒸留）: 例外が無ければ呼ばれて { continue: true } を返す', async () => {
    let calls = 0;
    const count = () => {
      calls += 1;
    };
    const options = distillWith({ onPostToolUse: count, onPostToolUseFailure: count });
    const input = { hook_event_name: 'X', tool_name: 'Bash' };
    expect(await invokeHook(options.hooks?.PostToolUse?.[0]?.hooks[0], input)).toEqual({
      continue: true,
    });
    expect(await invokeHook(options.hooks?.PostToolUseFailure?.[0]?.hooks[0], input)).toEqual({
      continue: true,
    });
    expect(calls).toBe(2);
  });

  it('SubagentStop（クローン）: 例外が無ければ呼ばれて { continue: true } を返す', async () => {
    let calls = 0;
    const count = () => {
      calls += 1;
    };
    const session = sessionWith({ onSubagentStop: count });
    expect(await invokeHook(session.hooks?.SubagentStop?.[0]?.hooks[0], {})).toEqual({
      continue: true,
    });
    expect(calls).toBe(1);
  });
});

describe('返す options の全体（キーと値・キーの順）を固定する', () => {
  // 関数は `[fn]` に置き換える（中身は個別の試験が見ている）。JSON.stringify はキーの順を保つので、順も一緒に固定される
  const shape = (value: unknown): string =>
    JSON.stringify(value, (_key, v) => (typeof v === 'function' ? '[fn]' : v), 2);

  it('buildCloneSessionOptions', () => {
    const options = buildCloneSessionOptions({
      model: 'opus',
      permissionMode: DEFAULT_PERMISSION_MODE,
      mcpServer,
      systemPrompt: 'システムプロンプト',
      env: {},
      cwd: '/work',
      resume: 'sess-1',
      sessionStore,
      onPreCompact: () => {},
      onPostToolUse: () => {},
      onPostToolUseFailure: () => {},
      onPreToolUse: () => ({ kind: 'continue' }),
      onSubagentStop: () => {},
    });
    expect(shape(options)).toMatchInlineSnapshot(`
      "{
        "model": "opus",
        "allowedTools": [
          "mcp__alteroid__memory_list",
          "mcp__alteroid__memory_read",
          "mcp__alteroid__memory_write",
          "mcp__alteroid__memory_append",
          "mcp__alteroid__memory_delete",
          "mcp__alteroid__memory_frontmatter_set",
          "mcp__alteroid__memory_outline",
          "mcp__alteroid__memory_section_read",
          "mcp__alteroid__memory_section_move",
          "mcp__alteroid__memory_section_delete",
          "mcp__alteroid__journal_write",
          "mcp__alteroid__journal_read",
          "mcp__alteroid__conversation_read",
          "mcp__alteroid__conversation_archive",
          "mcp__alteroid__conversation_unarchive",
          "mcp__alteroid__attachment_fetch",
          "mcp__alteroid__file_put",
          "mcp__alteroid__file_list",
          "mcp__alteroid__file_keep",
          "mcp__alteroid__file_delete",
          "mcp__alteroid__reply_attach",
          "mcp__alteroid__ask_human",
          "mcp__alteroid__request_permission",
          "mcp__alteroid__approvals_list",
          "mcp__alteroid__approval_trace",
          "mcp__alteroid__approval_withdraw",
          "mcp__alteroid__daily_report_write",
          "mcp__alteroid__usage_read",
          "mcp__alteroid__schedule_list",
          "mcp__alteroid__schedule_create",
          "mcp__alteroid__schedule_remove",
          "mcp__alteroid__task_list",
          "mcp__alteroid__task_add",
          "mcp__alteroid__task_move",
          "mcp__alteroid__task_set_status",
          "mcp__alteroid__task_set_status_many",
          "mcp__alteroid__task_keep",
          "mcp__alteroid__task_say",
          "mcp__alteroid__progress_read",
          "mcp__alteroid__github_observation_record",
          "mcp__alteroid__inbox_remove_many",
          "mcp__alteroid__profile_read",
          "mcp__alteroid__profile_write",
          "mcp__alteroid__profile_remove",
          "mcp__alteroid__practice_list",
          "mcp__alteroid__practice_read",
          "mcp__alteroid__practice_history",
          "mcp__alteroid__practice_write",
          "mcp__alteroid__practice_remove",
          "mcp__alteroid__token_list",
          "mcp__alteroid__permission_grant_list",
          "mcp__alteroid__account_list",
          "mcp__alteroid__self_read",
          "mcp__alteroid__self_status",
          "mcp__alteroid__self_dropped",
          "mcp__alteroid__manager_start",
          "mcp__alteroid__manager_send",
          "mcp__alteroid__manager_stop",
          "mcp__alteroid__manager_list",
          "mcp__alteroid__manager_report",
          "mcp__alteroid__manager_transcript",
          "mcp__alteroid__archive_remove",
          "mcp__alteroid__archive_remove_many",
          "mcp__alteroid__runner_list",
          "Grep(./**)",
          "Glob(./**)"
        ],
        "permissionMode": "auto",
        "mcpServers": {
          "alteroid": {
            "type": "sdk",
            "name": "test",
            "instance": {}
          }
        },
        "systemPrompt": "システムプロンプト",
        "settingSources": [
          "user",
          "project",
          "local"
        ],
        "settings": {
          "attribution": {
            "commit": "",
            "pr": ""
          }
        },
        "settingsDelivery": "argv",
        "skills": "all",
        "env": {
          "CLAUDE_CODE_NO_MODEL_FALLBACK": "1",
          "CLAUDE_CODE_DISABLE_TERMINAL_TITLE": "1",
          "CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG": "1",
          "CLAUDE_CODE_AUTO_COMPACT_WINDOW": "350k"
        },
        "includePartialMessages": true,
        "cwd": "/work",
        "resume": "sess-1",
        "sessionStore": {},
        "hooks": {
          "PreToolUse": [
            {
              "hooks": [
                "[fn]"
              ]
            }
          ],
          "PreCompact": [
            {
              "timeout": 120,
              "hooks": [
                "[fn]"
              ]
            }
          ],
          "PostToolUse": [
            {
              "hooks": [
                "[fn]"
              ]
            }
          ],
          "PostToolUseFailure": [
            {
              "hooks": [
                "[fn]"
              ]
            }
          ],
          "SubagentStop": [
            {
              "hooks": [
                "[fn]"
              ]
            }
          ]
        }
      }"
    `);
  });

  it('buildCloneDistillOptions', () => {
    const options = buildCloneDistillOptions({
      model: 'opus',
      permissionMode: DEFAULT_PERMISSION_MODE,
      mcpServer,
      systemPrompt: 'システムプロンプト',
      env: {},
      cwd: '/work',
      onPostToolUse: () => {},
      onPostToolUseFailure: () => {},
    });
    expect(shape(options)).toMatchInlineSnapshot(`
      "{
        "model": "opus",
        "allowedTools": [
          "mcp__alteroid__memory_list",
          "mcp__alteroid__memory_read",
          "mcp__alteroid__memory_write",
          "mcp__alteroid__memory_append",
          "mcp__alteroid__memory_delete",
          "mcp__alteroid__memory_frontmatter_set",
          "mcp__alteroid__memory_outline",
          "mcp__alteroid__memory_section_read",
          "mcp__alteroid__memory_section_move",
          "mcp__alteroid__memory_section_delete",
          "mcp__alteroid__journal_write",
          "mcp__alteroid__journal_read",
          "mcp__alteroid__conversation_read",
          "mcp__alteroid__conversation_archive",
          "mcp__alteroid__conversation_unarchive",
          "mcp__alteroid__attachment_fetch",
          "mcp__alteroid__file_put",
          "mcp__alteroid__file_list",
          "mcp__alteroid__file_keep",
          "mcp__alteroid__file_delete",
          "mcp__alteroid__reply_attach",
          "mcp__alteroid__ask_human",
          "mcp__alteroid__request_permission",
          "mcp__alteroid__approvals_list",
          "mcp__alteroid__approval_trace",
          "mcp__alteroid__approval_withdraw",
          "mcp__alteroid__daily_report_write",
          "mcp__alteroid__usage_read",
          "mcp__alteroid__schedule_list",
          "mcp__alteroid__schedule_create",
          "mcp__alteroid__schedule_remove",
          "mcp__alteroid__task_list",
          "mcp__alteroid__task_add",
          "mcp__alteroid__task_move",
          "mcp__alteroid__task_set_status",
          "mcp__alteroid__task_set_status_many",
          "mcp__alteroid__task_keep",
          "mcp__alteroid__task_say",
          "mcp__alteroid__progress_read",
          "mcp__alteroid__github_observation_record",
          "mcp__alteroid__inbox_remove_many",
          "mcp__alteroid__profile_read",
          "mcp__alteroid__profile_write",
          "mcp__alteroid__profile_remove",
          "mcp__alteroid__practice_list",
          "mcp__alteroid__practice_read",
          "mcp__alteroid__practice_history",
          "mcp__alteroid__practice_write",
          "mcp__alteroid__practice_remove",
          "mcp__alteroid__token_list",
          "mcp__alteroid__permission_grant_list",
          "mcp__alteroid__account_list",
          "mcp__alteroid__self_read",
          "mcp__alteroid__self_status",
          "mcp__alteroid__self_dropped",
          "mcp__alteroid__manager_start",
          "mcp__alteroid__manager_send",
          "mcp__alteroid__manager_stop",
          "mcp__alteroid__manager_list",
          "mcp__alteroid__manager_report",
          "mcp__alteroid__manager_transcript",
          "mcp__alteroid__archive_remove",
          "mcp__alteroid__archive_remove_many",
          "mcp__alteroid__runner_list",
          "Grep(./**)",
          "Glob(./**)"
        ],
        "permissionMode": "auto",
        "mcpServers": {
          "alteroid": {
            "type": "sdk",
            "name": "test",
            "instance": {}
          }
        },
        "systemPrompt": "システムプロンプト",
        "settingSources": [
          "user",
          "project",
          "local"
        ],
        "settings": {
          "attribution": {
            "commit": "",
            "pr": ""
          }
        },
        "settingsDelivery": "argv",
        "skills": "all",
        "env": {
          "CLAUDE_CODE_NO_MODEL_FALLBACK": "1",
          "CLAUDE_CODE_DISABLE_TERMINAL_TITLE": "1",
          "CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG": "1"
        },
        "persistSession": false,
        "cwd": "/work",
        "hooks": {
          "PostToolUse": [
            {
              "hooks": [
                "[fn]"
              ]
            }
          ],
          "PostToolUseFailure": [
            {
              "hooks": [
                "[fn]"
              ]
            }
          ]
        }
      }"
    `);
  });

  it('buildManagerSessionOptions', () => {
    const options = buildManagerSessionOptions({
      model: 'opus',
      permissionMode: DEFAULT_PERMISSION_MODE,
      systemPromptAppend: '追記',
      cwd: '/work',
      env: {},
      sessionStore,
      resume: 'sess-1',
      canUseTool,
      onPostToolUse: () => ({ kind: 'continue' }),
      onPostToolUseFailure: () => {},
      onPreCompact: () => {},
      onSessionStart: async () => null,
      onSubagentStop: () => ({ kind: 'continue' }),
      onStop: () => {},
      onPreToolUse: () => ({ kind: 'continue' }),
      onPermissionDenied: async () => ({ kind: 'no-retry' }),
      managerAutoMemoryEnabled: false,
      reportLanguage: 'ja',
    });
    expect(shape(options)).toMatchInlineSnapshot(`
      "{
        "model": "opus",
        "permissionMode": "auto",
        "allowedTools": [
          "Grep(./**)",
          "Glob(./**)"
        ],
        "systemPrompt": {
          "type": "preset",
          "preset": "claude_code",
          "append": "追記"
        },
        "cwd": "/work",
        "settingSources": [
          "user",
          "project",
          "local"
        ],
        "extraArgs": {
          "replay-user-messages": null
        },
        "skills": "all",
        "env": {
          "CLAUDE_CODE_NO_MODEL_FALLBACK": "1",
          "CLAUDE_CODE_DISABLE_TERMINAL_TITLE": "1",
          "CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG": "1",
          "CLAUDE_CODE_SUBAGENT_PROMPT_CACHE_TTL": "1h",
          "CLAUDE_CODE_AUTO_COMPACT_WINDOW": "350k"
        },
        "sessionStore": {},
        "settings": {
          "attribution": {
            "commit": "",
            "pr": ""
          },
          "permissions": {
            "ask": [
              "Bash(*gh *release-prod*)",
              "Bash(*gh *RELEASE-PROD*)",
              "Bash(*gh *release/prod*)"
            ]
          },
          "autoMemoryEnabled": false,
          "language": "japanese"
        },
        "settingsDelivery": "argv",
        "resume": "sess-1",
        "canUseTool": "[fn]",
        "hooks": {
          "PreToolUse": [
            {
              "hooks": [
                "[fn]"
              ]
            }
          ],
          "PermissionDenied": [
            {
              "hooks": [
                "[fn]"
              ]
            }
          ],
          "PostToolUse": [
            {
              "hooks": [
                "[fn]"
              ]
            }
          ],
          "PostToolUseFailure": [
            {
              "hooks": [
                "[fn]"
              ]
            }
          ],
          "PreCompact": [
            {
              "hooks": [
                "[fn]"
              ]
            }
          ],
          "SessionStart": [
            {
              "hooks": [
                "[fn]"
              ]
            }
          ],
          "SubagentStop": [
            {
              "timeout": 1920,
              "hooks": [
                "[fn]"
              ]
            }
          ],
          "Stop": [
            {
              "hooks": [
                "[fn]"
              ]
            }
          ]
        }
      }"
    `);
  });
});

// 作業者は Claude Code 標準のサブエージェントが生まれる物で、モデルは人間が worker 層を置いたときだけ env で渡す（2026-12-24）
describe('サブエージェント（作業者）のモデルの env（withManagerSubagentModel）', () => {
  const base = {
    model: 'opus',
    permissionMode: DEFAULT_PERMISSION_MODE,
    systemPromptAppend: '追記',
    cwd: '/work',
    env: {},
    sessionStore: { append: async () => undefined, load: async () => null } as never,
    canUseTool: (async () => ({ behavior: 'deny', message: 'x' })) as never,
    onPostToolUse: () => ({ kind: 'continue' as const }),
    onPostToolUseFailure: () => {},
    onPreCompact: () => {},
    onSubagentStop: () => ({ kind: 'continue' as const }),
    onStop: () => {},
    onPreToolUse: () => ({ kind: 'continue' as const }),
    onPermissionDenied: async () => ({ kind: 'no-retry' as const }),
    managerAutoMemoryEnabled: false,
  };

  it('worker 層が無ければ env に置かず、agents も渡さない（Claude Code 標準＝マネージャーを継ぐ）', () => {
    const options = buildManagerSessionOptions(base);
    expect(Object.hasOwn(options.env ?? {}, 'CLAUDE_CODE_SUBAGENT_MODEL')).toBe(false);
    expect(Object.hasOwn(options, 'agents')).toBe(false);
  });

  it('worker 層が置かれていれば CLAUDE_CODE_SUBAGENT_MODEL として渡す', () => {
    const options = buildManagerSessionOptions({ ...base, workerModel: 'sonnet' });
    expect(options.env?.CLAUDE_CODE_SUBAGENT_MODEL).toBe('sonnet');
  });

  it('worker 層が無いとき、人間が env に置いた値を消さない', () => {
    const options = buildManagerSessionOptions({
      ...base,
      env: { CLAUDE_CODE_SUBAGENT_MODEL: 'haiku' },
    });
    expect(options.env?.CLAUDE_CODE_SUBAGENT_MODEL).toBe('haiku');
  });

  it('worker 層が置かれていれば、人間が env に置いた値より worker 層が勝つ。渡された env は書き換えない', () => {
    const env = { CLAUDE_CODE_SUBAGENT_MODEL: 'haiku' };
    const options = buildManagerSessionOptions({ ...base, env, workerModel: 'opus' });
    expect(options.env?.CLAUDE_CODE_SUBAGENT_MODEL).toBe('opus');
    expect(env.CLAUDE_CODE_SUBAGENT_MODEL).toBe('haiku');
  });
});
