import http from 'node:http';
import type { AddressInfo } from 'node:net';

import { query } from '@anthropic-ai/claude-agent-sdk';
import { afterEach, describe, expect, it } from 'vitest';

import { makeTempDir } from '../../../vitest.tmpdir.js';

import { RELEASE_PROD_ASK_RULES } from './claude-provider.js';

/**
 * release-prod の起動を確認に上げる門を、alteroid の PreToolUse から settings の `permissions.ask` へ移した（#7035）。
 * 移す前提は「マネージャー本体の Bash と、標準のサブエージェント（general-purpose）の Bash のどちらでも、
 * その呼び出しが canUseTool（確認）に上がる」ことで、ここで同梱の CLI を偽の API に向けて確かめる。
 * 本物の資格は使わず、偽の API を 127.0.0.1 に立てる。PreToolUse の hook は一切渡さない（規則だけで上がることを見る）。
 */

const WORKER_MARKER = 'RELEASE-PROD-ASK-PROBE-WORKER-PROMPT';

interface AskCall {
  readonly agentID: string | undefined;
  readonly command: string | undefined;
}

interface Probe {
  readonly asks: AskCall[];
  readonly bashResults: string[];
}

const servers: http.Server[] = [];

afterEach(async () => {
  for (const server of servers.splice(0)) {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

function writeSse(res: http.ServerResponse, events: ReadonlyArray<[string, unknown]>): void {
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  for (const [event, data] of events)
    res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  res.end();
}

function messageStart(id: string): [string, unknown] {
  return [
    'message_start',
    {
      type: 'message_start',
      message: {
        id,
        type: 'message',
        role: 'assistant',
        model: 'claude-haiku-4-5-20251001',
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: { input_tokens: 1, output_tokens: 1 },
      },
    },
  ];
}

function messageEnd(stopReason: string): Array<[string, unknown]> {
  return [
    [
      'message_delta',
      {
        type: 'message_delta',
        delta: { stop_reason: stopReason, stop_sequence: null },
        usage: { output_tokens: 1 },
      },
    ],
    ['message_stop', { type: 'message_stop' }],
  ];
}

function toolUse(
  id: string,
  name: string,
  input: Record<string, unknown>,
): Array<[string, unknown]> {
  return [
    messageStart(`msg_${id}`),
    [
      'content_block_start',
      {
        type: 'content_block_start',
        index: 0,
        content_block: { type: 'tool_use', id, name, input: {} },
      },
    ],
    [
      'content_block_delta',
      {
        type: 'content_block_delta',
        index: 0,
        delta: { type: 'input_json_delta', partial_json: JSON.stringify(input) },
      },
    ],
    ['content_block_stop', { type: 'content_block_stop', index: 0 }],
    ...messageEnd('tool_use'),
  ];
}

function text(id: string): Array<[string, unknown]> {
  return [
    messageStart(`msg_${id}`),
    [
      'content_block_start',
      { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
    ],
    [
      'content_block_delta',
      { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'done' } },
    ],
    ['content_block_stop', { type: 'content_block_stop', index: 0 }],
    ...messageEnd('end_turn'),
  ];
}

type Block = { type?: string; tool_use_id?: string; content?: unknown; text?: string };

function blocksOf(messages: unknown): Block[] {
  const out: Block[] = [];
  for (const message of Array.isArray(messages) ? messages : []) {
    const content = (message as { content?: unknown }).content;
    if (typeof content === 'string') out.push({ type: 'text', text: content });
    else if (Array.isArray(content)) out.push(...(content as Block[]));
  }
  return out;
}

async function startFakeApi(
  target: 'main' | 'worker',
  command: string,
  probe: Probe,
): Promise<string> {
  let sentMainTool = false;
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk: Buffer) => (body += chunk.toString('utf8')));
    req.on('end', () => {
      const url = req.url ?? '';
      if (!url.startsWith('/v1/messages') || url.includes('count_tokens')) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ input_tokens: 1 }));
        return;
      }
      let parsed: { messages?: unknown; tools?: unknown } = {};
      try {
        parsed = JSON.parse(body) as typeof parsed;
      } catch {
        parsed = {};
      }
      const blocks = blocksOf(parsed.messages);
      for (const block of blocks) {
        if (block.type === 'tool_result' && block.tool_use_id === 'toolu_bash') {
          const result =
            typeof block.content === 'string' ? block.content : JSON.stringify(block.content);
          if (!probe.bashResults.includes(result)) probe.bashResults.push(result);
        }
      }
      const hasBashResult = blocks.some(
        (b) => b.type === 'tool_result' && b.tool_use_id === 'toolu_bash',
      );
      const hasAgentResult = blocks.some(
        (b) => b.type === 'tool_result' && b.tool_use_id === 'toolu_agent',
      );
      const toolNames = (Array.isArray(parsed.tools) ? parsed.tools : []).map(
        (tool) => (tool as { name?: string }).name,
      );
      const isWorkerRequest = blocks.some(
        (b) => typeof b.text === 'string' && b.text.includes(WORKER_MARKER),
      );
      if (hasBashResult || hasAgentResult) {
        writeSse(res, text('end'));
        return;
      }
      if (target === 'main' && !isWorkerRequest && toolNames.includes('Bash') && !sentMainTool) {
        sentMainTool = true;
        writeSse(res, toolUse('toolu_bash', 'Bash', { command, description: 'probe' }));
        return;
      }
      if (target === 'worker') {
        if (isWorkerRequest && toolNames.includes('Bash')) {
          writeSse(res, toolUse('toolu_bash', 'Bash', { command, description: 'probe' }));
          return;
        }
        if (!isWorkerRequest && !sentMainTool) {
          sentMainTool = true;
          // `subagent_type` は標準の general-purpose（alteroid は作業者の定義を持たない）
          writeSse(
            res,
            toolUse('toolu_agent', 'Agent', {
              description: 'release-prod probe',
              prompt: WORKER_MARKER,
              subagent_type: 'general-purpose',
              run_in_background: false,
            }),
          );
          return;
        }
      }
      writeSse(res, text('other'));
    });
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

async function runProbe(options: {
  target: 'main' | 'worker';
  command: string;
  permissionMode: 'default' | 'auto';
  withRules: boolean;
}): Promise<Probe> {
  const probe: Probe = { asks: [], bashResults: [] };
  const baseUrl = await startFakeApi(options.target, options.command, probe);
  const home = await makeTempDir('alteroid-real-cli-release-prod-ask-');

  const q = query({
    prompt: 'probe',
    options: {
      model: 'claude-haiku-4-5-20251001',
      maxTurns: 6,
      permissionMode: options.permissionMode,
      settingSources: [],
      cwd: home,
      // Bash を丸ごと許可した状態を土台にする: 土台で確認が上がるなら、規則が効いたのか見分けが付かないため
      // `allowedTools` ではなく settings の allow に置く: 前者は SDK が「canUseTool は呼ばれない」と警告を出す（ask 規則は allow より先に効くので呼ばれる）
      settings: {
        permissions: {
          allow: ['Bash'],
          ...(options.withRules ? { ask: [...RELEASE_PROD_ASK_RULES] } : {}),
        },
      },
      canUseTool: async (toolName, input, opts) => {
        if (toolName === 'Bash') {
          probe.asks.push({
            agentID: opts.agentID,
            command: typeof input.command === 'string' ? input.command : undefined,
          });
          // 確認に上がったことを見るのが目的なので、実行はさせない
          return { behavior: 'deny', message: 'release-prod-probe-denied' };
        }
        return { behavior: 'allow', updatedInput: input };
      },
      env: {
        PATH: process.env.PATH ?? '',
        HOME: home,
        ANTHROPIC_BASE_URL: baseUrl,
        // 偽 API 用の作り物の値。本物の鍵の形（接頭辞を含む）に見えない値にしてある
        ANTHROPIC_API_KEY: 'fake-api-key-for-local-fake-server',
        CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
        DISABLE_TELEMETRY: '1',
      },
    },
  });
  for await (const message of q) {
    if (message.type === 'result') break;
  }
  return probe;
}

const DISPATCHES = [
  'gh workflow run release-prod.yml',
  'gh workflow run release-prod.yml --ref main',
  'GH_TOKEN=x gh workflow run release-prod.yml',
  'cd /tmp && gh workflow run release-prod.yml',
  'echo start; gh workflow run release-prod.yml',
  'gh workflow run RELEASE-PROD.yml',
  'gh workflow run -R o/r release-prod.yml',
  'gh api repos/o/r/actions/workflows/release-prod.yml/dispatches -f ref=main',
  'gh workflow run x.yml -f branch=release/prod',
] as const;

describe('本物の本体: permissions.ask の release-prod 規則が canUseTool へ届く（#7035）', () => {
  for (const permissionMode of ['default', 'auto'] as const) {
    for (const target of ['main', 'worker'] as const) {
      const who = target === 'main' ? 'マネージャー本体' : '標準のサブエージェント';
      it(`対照: 規則が無ければ${who}の release-prod の Bash は確認に上がらない（${permissionMode}）`, async () => {
        const probe = await runProbe({
          target,
          command: DISPATCHES[0],
          permissionMode,
          withRules: false,
        });
        expect(probe.asks).toEqual([]);
      }, 60_000);
      for (const command of DISPATCHES) {
        it(`${who}の Bash「${command}」が確認に上がる（${permissionMode}）`, async () => {
          const probe = await runProbe({ target, command, permissionMode, withRules: true });
          expect(probe.asks).toHaveLength(1);
          expect(probe.asks[0]?.command).toBe(command);
          if (target === 'worker') expect(probe.asks[0]?.agentID).toEqual(expect.any(String));
          else expect(probe.asks[0]?.agentID).toBeUndefined();
          expect(probe.bashResults.join('\n')).toContain('release-prod-probe-denied');
        }, 60_000);
      }
    }
  }
});
