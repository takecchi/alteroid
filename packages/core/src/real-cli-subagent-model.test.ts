import http from 'node:http';
import type { AddressInfo } from 'node:net';

import { query } from '@anthropic-ai/claude-agent-sdk';
import { afterEach, describe, expect, it } from 'vitest';

import { makeTempDir } from '../../../vitest.tmpdir.js';

import { SUBAGENT_MODEL_ENV_KEY, withManagerSubagentModel } from './claude-provider.js';

/**
 * 標準のサブエージェント（alteroid 独自の worker 定義なし）が、どのモデルで走るかを同梱の CLI で確かめる。
 * 本物の資格は使わず、偽の API を 127.0.0.1 に立て、モデルに Agent 道具を呼ばせ、
 * サブエージェントの要求の `model` を読む（親の要求の `model` と並べる）。
 *
 * 公式の文書（https://code.claude.com/docs/en/sub-agents）の決まり方:
 *   呼び出しごとの model > 定義の model > CLAUDE_CODE_SUBAGENT_MODEL > 親
 * ここでは定義を持たない（agents を渡さない）ので、呼び出しごと > env > 親 を見る。
 * 観測した値は console.info に生で出す（報告に使う）。
 */

const SUB_MARK = 'ALTEROID_SUBAGENT_MODEL_PROBE_PROMPT';
const PARENT_MODEL = 'claude-haiku-4-5-20251001';
const ENV_MODEL = 'claude-sonnet-4-5-20250929';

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

function reply(
  res: http.ServerResponse,
  block: Record<string, unknown>,
  delta: Record<string, unknown>,
  stopReason: string,
): void {
  writeSse(res, [
    [
      'message_start',
      {
        type: 'message_start',
        message: {
          id: 'msg_probe',
          type: 'message',
          role: 'assistant',
          model: PARENT_MODEL,
          content: [],
          stop_reason: null,
          stop_sequence: null,
          usage: { input_tokens: 1, output_tokens: 1 },
        },
      },
    ],
    ['content_block_start', { type: 'content_block_start', index: 0, content_block: block }],
    ['content_block_delta', { type: 'content_block_delta', index: 0, delta }],
    ['content_block_stop', { type: 'content_block_stop', index: 0 }],
    [
      'message_delta',
      {
        type: 'message_delta',
        delta: { stop_reason: stopReason, stop_sequence: null },
        usage: { output_tokens: 1 },
      },
    ],
    ['message_stop', { type: 'message_stop' }],
  ]);
}

interface Captured {
  readonly parent: Array<{ model?: unknown }>;
  readonly sub: Array<{ model?: unknown }>;
}

async function startFakeApi(
  captured: Captured,
  agentInput: Record<string, unknown>,
): Promise<string> {
  let sentAgentCall = false;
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
      let parsed: { model?: unknown; messages?: unknown; tools?: unknown } = {};
      try {
        parsed = JSON.parse(body) as typeof parsed;
      } catch {
        parsed = {};
      }
      // サブエージェントの要求: 会話に探り用の文字列があり、親が出した tool_use（toolu_probe）がまだ無い
      const messages = JSON.stringify(parsed.messages ?? '');
      const isSub = messages.includes(SUB_MARK) && !messages.includes('toolu_probe');
      (isSub ? captured.sub : captured.parent).push(parsed);
      const offersAgent =
        Array.isArray(parsed.tools) &&
        (parsed.tools as Array<{ name?: string }>).some((tool) => tool.name === 'Agent');
      if (!isSub && offersAgent && !sentAgentCall) {
        sentAgentCall = true;
        reply(
          res,
          { type: 'tool_use', id: 'toolu_probe', name: 'Agent', input: {} },
          {
            type: 'input_json_delta',
            partial_json: JSON.stringify({
              description: 'probe',
              prompt: SUB_MARK,
              run_in_background: false,
              ...agentInput,
            }),
          },
          'tool_use',
        );
        return;
      }
      reply(res, { type: 'text', text: '' }, { type: 'text_delta', text: 'done' }, 'end_turn');
    });
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

async function runProbe(
  agentInput: Record<string, unknown>,
  extraEnv: NodeJS.ProcessEnv,
): Promise<{ parentModels: unknown[]; subModels: unknown[] }> {
  const captured: Captured = { parent: [], sub: [] };
  const baseUrl = await startFakeApi(captured, agentInput);
  const home = await makeTempDir('alteroid-real-cli-subagent-model-');

  const q = query({
    prompt: 'probe',
    options: {
      model: PARENT_MODEL,
      maxTurns: 4,
      permissionMode: 'bypassPermissions',
      allowDangerouslySkipPermissions: true,
      systemPrompt: { type: 'preset', preset: 'claude_code', append: 'probe' },
      settingSources: [],
      cwd: home,
      env: {
        PATH: process.env.PATH ?? '',
        HOME: home,
        ANTHROPIC_BASE_URL: baseUrl,
        // 偽 API 用の作り物の値。本物の鍵の形（接頭辞を含む）に見えない値にしてある: 退避や伏せ字の仕組みが鍵と読んで止めないため
        ANTHROPIC_API_KEY: 'fake-api-key-for-local-fake-server',
        CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
        DISABLE_TELEMETRY: '1',
        ...extraEnv,
      },
    },
  });
  for await (const message of q) void message;
  return {
    parentModels: captured.parent.map((r) => r.model),
    subModels: captured.sub.map((r) => r.model),
  };
}

describe('real CLI: 標準のサブエージェントのモデル（定義なし）', () => {
  it('1. 何も指定しない → 親（マネージャー）のモデルを継ぐ', async () => {
    const got = await runProbe({}, {});
    console.info('[subagent-model] 1 none', JSON.stringify(got));
    expect(got.subModels.length).toBeGreaterThan(0);
    expect(new Set(got.subModels)).toEqual(new Set([PARENT_MODEL]));
  }, 60_000);

  it('1b. worker 層（withManagerSubagentModel）で env を置くと、呼び出しの指定が無ければ env のモデル', async () => {
    const got = await runProbe({}, withManagerSubagentModel({}, ENV_MODEL));
    console.info('[subagent-model] 1b env only', JSON.stringify(got));
    expect(got.subModels.length).toBeGreaterThan(0);
    expect(new Set(got.subModels)).toEqual(new Set([ENV_MODEL]));
    // 親は動かさない
    expect(new Set(got.parentModels)).toEqual(new Set([PARENT_MODEL]));
  }, 60_000);

  it('2. 呼び出しで model を明示（sonnet）→ そのモデル（帯の名前が解決された id を生で記録）', async () => {
    const got = await runProbe({ model: 'sonnet' }, {});
    console.info('[subagent-model] 2 call=sonnet', JSON.stringify(got));
    expect(got.subModels.length).toBeGreaterThan(0);
    for (const model of got.subModels) {
      expect(String(model)).toContain('sonnet');
      expect(model).not.toBe(PARENT_MODEL);
    }
  }, 60_000);

  it(`3. ${SUBAGENT_MODEL_ENV_KEY} が在る状態で呼び出しが別の model（opus）を明示 → 公式の順（呼び出しが勝つ）か`, async () => {
    const got = await runProbe({ model: 'opus' }, withManagerSubagentModel({}, ENV_MODEL));
    console.info('[subagent-model] 3 env=sonnet-id call=opus', JSON.stringify(got));
    expect(got.subModels.length).toBeGreaterThan(0);
    for (const model of got.subModels) {
      expect(String(model)).toContain('opus');
      expect(model).not.toBe(ENV_MODEL);
    }
  }, 60_000);
});
