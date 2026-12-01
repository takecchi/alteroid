import { randomUUID } from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';

import { query } from '@anthropic-ai/claude-agent-sdk';
import type { SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';
import { afterEach, describe, expect, it } from 'vitest';

import { makeTempDir } from '../../../vitest.tmpdir.js';

/**
 * 担当へ渡した入力が会話に載ったかの見張り（`RunnerInputReceipts`）は、同梱の CLI が `--replay-user-messages` のもとで
 * 送り手の付けた uuid のまま `isReplay: true` の user を返すことに乗っている。CLI の挙動は型に出ないので、ここで固定する。
 * あわせて、背景処理（背景の Bash / 背景の subagent）を残してターンが閉じた後に流した入力も、echo され、新しいターンを始めることを固定する
 * （2026-12-01 の teto で取りこぼしが疑われた形。ここでは再現しなかった）。
 * SDK の更新は毎日の自動 PR で入るので、版が上がって echo が出なくなったときはここが赤になって知らせる（そのとき見張りは黙って無効になる）。
 * 本物の資格は使わず、偽の API を 127.0.0.1 に立てる（`query()` の `env` を明示し、親の env を継がせない）。
 */

const CLI_CHANGED_SUSPICION =
  'CLI の版が上がって、入力の echo（`--replay-user-messages`）か入力の取り込みが変わった疑い（`RunnerInputReceipts` と `foldClaudeMessage` の `input_taken` を見直すこと）';

const FIRST = 'FIRST_MARKER_PROMPT';
const SECOND = 'SECOND_MARKER_PROMPT';
const SUBAGENT_TASK = 'SUBAGENT_TASK_PROMPT';
/** 2通目を流してから観測を打ち切るまで。 */
const OBSERVE_MS = 20_000;
/** 背景の subagent の応答を遅らせる長さ: 2通目を流す時点でまだ走っているため。 */
const SUBAGENT_DELAY_MS = 30_000;

const servers: http.Server[] = [];
const queries: { close(): void }[] = [];

afterEach(async () => {
  for (const q of queries.splice(0)) q.close();
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

type Reply =
  { kind: 'text'; text: string; delayMs?: number } | { kind: 'tool'; name: string; input: unknown };

function writeSse(res: http.ServerResponse, events: ReadonlyArray<[string, unknown]>): void {
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  for (const [event, data] of events)
    res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  res.end();
}

function writeReply(res: http.ServerResponse, reply: Reply): void {
  const start: [string, unknown] = [
    'message_start',
    {
      type: 'message_start',
      message: {
        id: `msg_${randomUUID().slice(0, 8)}`,
        type: 'message',
        role: 'assistant',
        model: 'claude-haiku-4-5-20251001',
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: { input_tokens: 10, output_tokens: 1 },
      },
    },
  ];
  const stop = (reason: string): Array<[string, unknown]> => [
    [
      'message_delta',
      {
        type: 'message_delta',
        delta: { stop_reason: reason, stop_sequence: null },
        usage: { output_tokens: 1 },
      },
    ],
    ['message_stop', { type: 'message_stop' }],
  ];
  const block =
    reply.kind === 'text'
      ? { type: 'text', text: '' }
      : {
          type: 'tool_use',
          id: `toolu_${randomUUID().replace(/-/g, '').slice(0, 20)}`,
          name: reply.name,
          input: {},
        };
  const delta =
    reply.kind === 'text'
      ? { type: 'text_delta', text: reply.text }
      : { type: 'input_json_delta', partial_json: JSON.stringify(reply.input) };
  writeSse(res, [
    start,
    ['content_block_start', { type: 'content_block_start', index: 0, content_block: block }],
    ['content_block_delta', { type: 'content_block_delta', index: 0, delta }],
    ['content_block_stop', { type: 'content_block_stop', index: 0 }],
    ...stop(reply.kind === 'text' ? 'end_turn' : 'tool_use'),
  ]);
}

function textOf(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((block: { type?: string; text?: string; content?: unknown }) =>
      block.type === 'text'
        ? (block.text ?? '')
        : block.type === 'tool_result'
          ? `[tool_result ${textOf(block.content)}]`
          : '',
    )
    .join('\n');
}

interface RequestInfo {
  first: string;
  last: string;
  hasToolResult: boolean;
  toolNames: string[];
}

/** 偽の API。要求の中身で応答を決める（`decide` が undefined を返した脇の要求には ok を返す）。2通目を含む要求が来たかを数える。 */
async function startFakeApi(
  decide: (info: RequestInfo) => Reply | undefined,
): Promise<{ baseUrl: string; sawSecond: () => boolean }> {
  let sawSecond = false;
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
      if (body.includes(SECOND)) sawSecond = true;
      const parsed = JSON.parse(body) as {
        messages: Array<{ role: string; content: unknown }>;
        tools?: Array<{ name: string }>;
      };
      const users = parsed.messages.filter((m) => m.role === 'user');
      const reply = decide({
        first: textOf(users[0]?.content),
        last: textOf(users[users.length - 1]?.content),
        hasToolResult: body.includes('"type":"tool_result"'),
        toolNames: (parsed.tools ?? []).map((tool) => tool.name),
      }) ?? { kind: 'text', text: 'ok' };
      if (reply.kind === 'text' && reply.delayMs !== undefined)
        setTimeout(() => writeReply(res, reply), reply.delayMs);
      else writeReply(res, reply);
    });
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  return {
    baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    sawSecond: () => sawSecond,
  };
}

/** runner の `#inputStream` と同じく、待ち行列から流す AsyncIterable。 */
class InputQueue implements AsyncIterable<SDKUserMessage> {
  private items: SDKUserMessage[] = [];
  private waiter: (() => void) | undefined;
  private closed = false;

  push(item: SDKUserMessage): void {
    this.items.push(item);
    this.waiter?.();
  }

  end(): void {
    this.closed = true;
    this.waiter?.();
  }

  async *[Symbol.asyncIterator](): AsyncGenerator<SDKUserMessage> {
    for (;;) {
      const next = this.items.shift();
      if (next !== undefined) {
        yield next;
        continue;
      }
      if (this.closed) return;
      await new Promise<void>((resolve) => (this.waiter = resolve));
      this.waiter = undefined;
    }
  }
}

function userMessage(text: string, uuid: string): SDKUserMessage {
  return {
    type: 'user',
    uuid: uuid as SDKUserMessage['uuid'],
    session_id: '',
    parent_tool_use_id: null,
    message: { role: 'user', content: text },
  };
}

interface Run {
  replayUuids: string[];
  firstResult: boolean;
  firstUuid: string;
  secondUuid: string;
  sawSecond: boolean;
}

/** 1通目を流し、そのターンの result の後（`sendSecond` のとき）2秒おいて2通目を流す。2通目のターンが閉じるか観測の上限で閉じる。 */
async function runScenario(
  decide: (info: RequestInfo) => Reply | undefined,
  sendSecond: boolean,
): Promise<Run> {
  const fake = await startFakeApi(decide);
  const home = await makeTempDir('alteroid-real-cli-input-replay-');
  const configDir = join(home, 'config');
  await mkdir(configDir, { recursive: true });
  const cwd = await makeTempDir('alteroid-real-cli-input-replay-cwd-');

  const input = new InputQueue();
  const firstUuid = randomUUID();
  const secondUuid = randomUUID();
  input.push(userMessage(FIRST, firstUuid));

  const q = query({
    prompt: input,
    options: {
      model: 'claude-haiku-4-5-20251001',
      permissionMode: 'bypassPermissions',
      allowDangerouslySkipPermissions: true,
      settingSources: [],
      cwd,
      extraArgs: { 'replay-user-messages': null },
      env: {
        PATH: process.env.PATH ?? '',
        HOME: home,
        CLAUDE_CONFIG_DIR: configDir,
        ANTHROPIC_BASE_URL: fake.baseUrl,
        ANTHROPIC_API_KEY: 'sk-ant-dummy-probe-not-a-real-key',
        CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
        DISABLE_TELEMETRY: '1',
      },
    },
  });
  queries.push(q);

  const run: Run = { replayUuids: [], firstResult: false, firstUuid, secondUuid, sawSecond: false };
  const finish = () => {
    input.end();
    q.close();
  };
  const timers: NodeJS.Timeout[] = [setTimeout(finish, OBSERVE_MS + 60_000)];
  let results = 0;
  try {
    for await (const raw of q) {
      const message = raw as unknown as Record<string, unknown>;
      if (message.type === 'user' && message.isReplay === true && typeof message.uuid === 'string')
        run.replayUuids.push(message.uuid);
      if (message.type !== 'result') continue;
      results += 1;
      if (results === 1) {
        run.firstResult = true;
        if (!sendSecond) {
          finish();
          continue;
        }
        timers.push(setTimeout(() => input.push(userMessage(SECOND, secondUuid)), 2000));
        timers.push(setTimeout(finish, 2000 + OBSERVE_MS));
      } else if (run.replayUuids.includes(secondUuid)) {
        finish();
      }
    }
  } finally {
    for (const timer of timers) clearTimeout(timer);
    finish();
  }
  run.sawSecond = fake.sawSecond();
  return run;
}

describe('real CLI: --replay-user-messages と、背景処理を残したターンの後に流した入力', () => {
  it('1通目を送ると、送り手の付けた uuid のまま isReplay: true が返る', async () => {
    const run = await runScenario(() => ({ kind: 'text', text: 'hello' }), false);
    expect(run.replayUuids, CLI_CHANGED_SUSPICION).toContain(run.firstUuid);
  }, 90_000);

  it('背景の Bash を残してターンが閉じた後に流した2通目は、echo され、新しいターンを始める', async () => {
    const run = await runScenario(({ first, hasToolResult, last }) => {
      if (!first.includes(FIRST)) return undefined;
      if (last.includes(SECOND)) return { kind: 'text', text: 'second-turn-reply' };
      if (hasToolResult) return { kind: 'text', text: 'first-turn-done' };
      return {
        kind: 'tool',
        name: 'Bash',
        input: { command: 'sleep 60', run_in_background: true, description: 'bg sleep' },
      };
    }, true);
    expect(run.firstResult, '1通目の result が出ていない').toBe(true);
    expect(run.replayUuids, CLI_CHANGED_SUSPICION).toContain(run.secondUuid);
    expect(run.sawSecond, CLI_CHANGED_SUSPICION).toBe(true);
  }, 180_000);

  it('背景の subagent を残してターンが閉じた後に流した2通目は、echo され、新しいターンを始める', async () => {
    const run = await runScenario(({ first, hasToolResult, last, toolNames }) => {
      if (first.includes(SUBAGENT_TASK))
        return { kind: 'text', text: 'subagent-done', delayMs: SUBAGENT_DELAY_MS };
      if (!first.includes(FIRST)) return undefined;
      if (last.includes(SECOND)) return { kind: 'text', text: 'second-turn-reply' };
      if (hasToolResult) return { kind: 'text', text: 'first-turn-done' };
      return {
        kind: 'tool',
        name: toolNames.includes('Agent') ? 'Agent' : 'Task',
        input: {
          description: 'bg agent',
          prompt: SUBAGENT_TASK,
          subagent_type: 'general-purpose',
          run_in_background: true,
        },
      };
    }, true);
    expect(run.firstResult, '1通目の result が出ていない').toBe(true);
    expect(run.replayUuids, CLI_CHANGED_SUSPICION).toContain(run.secondUuid);
    expect(run.sawSecond, CLI_CHANGED_SUSPICION).toBe(true);
  }, 180_000);
});
