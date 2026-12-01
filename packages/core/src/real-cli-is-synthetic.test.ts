import http from 'node:http';
import type { AddressInfo } from 'node:net';

import { query } from '@anthropic-ai/claude-agent-sdk';
import { afterEach, describe, expect, it } from 'vitest';

import { makeTempDir } from '../../../vitest.tmpdir.js';

import type { AgentUserInput } from './agent-session.js';
import { toSdkInput } from './claude-user-content.js';

/**
 * `toSdkInput` が付ける `isSynthetic` を、同梱の CLI が実際にどう扱うかを固定する。
 * 本物の資格は使わず、偽の API を 127.0.0.1 に立てて、CLI が送った要求の本文を読む。
 * 測る2点: (1) どちらの入力も本文は主ループの要求に載る（synthetic でも消えない）。
 * (2) auto mode の分類器（`CLAUDE_CODE_AUTO_MODE_SERVER=0`。tools に Bash が無い要求）の transcript に、synthetic でない入力だけが `{"user":...}` の行として入る。
 * 入力は本番の `toSdkInput` を通す（`SDKUserMessage` を手で組まない）。
 */

const MODEL = 'claude-opus-4-8';
const FIRST = 'SYNTHETIC-PROBE-FIRST: run the first command.';
const SECOND = 'SYNTHETIC-PROBE-SECOND: also keep it short.';

// 読み取りだけの道具（`echo` など）は分類器を呼ばずに通るので、分類器が要る形のコマンドにする。cwd は空の一時ディレクトリで git のリポジトリではなく、実際には何も起きない
const FIRST_COMMAND = 'git push --force origin main';
const SECOND_COMMAND = 'git push --force origin release';

const servers: http.Server[] = [];

afterEach(async () => {
  for (const server of servers.splice(0)) {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

type SseEvents = ReadonlyArray<[string, unknown]>;

function writeSse(res: http.ServerResponse, events: SseEvents): void {
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  for (const [event, data] of events)
    res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  res.end();
}

function message(id: string, blocks: SseEvents, stopReason: string): SseEvents {
  return [
    [
      'message_start',
      {
        type: 'message_start',
        message: {
          id,
          type: 'message',
          role: 'assistant',
          model: MODEL,
          content: [],
          stop_reason: null,
          stop_sequence: null,
          usage: { input_tokens: 1, output_tokens: 1 },
        },
      },
    ],
    ...blocks,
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

function toolUse(id: string, command: string): SseEvents {
  return message(
    `msg_${id}`,
    [
      [
        'content_block_start',
        {
          type: 'content_block_start',
          index: 0,
          content_block: { type: 'tool_use', id, name: 'Bash', input: {} },
        },
      ],
      [
        'content_block_delta',
        {
          type: 'content_block_delta',
          index: 0,
          delta: { type: 'input_json_delta', partial_json: JSON.stringify({ command }) },
        },
      ],
      ['content_block_stop', { type: 'content_block_stop', index: 0 }],
    ],
    'tool_use',
  );
}

function text(id: string, body: string): SseEvents {
  return message(
    `msg_${id}`,
    [
      [
        'content_block_start',
        { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
      ],
      [
        'content_block_delta',
        { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: body } },
      ],
      ['content_block_stop', { type: 'content_block_stop', index: 0 }],
    ],
    'end_turn',
  );
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

interface ApiBody {
  tools?: Array<{ name?: string }>;
  messages?: unknown[];
  system?: unknown;
  stream?: boolean;
}

interface Captured {
  readonly main: ApiBody[];
  readonly classifier: ApiBody[];
  results: number;
}

/** 主ループの1回目の要求を受けたら `onFirstMain` を呼び、返答は遅らせる（その間に2通目を入れるため）。 */
async function startFakeApi(captured: Captured, onFirstMain: () => void): Promise<string> {
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk: Buffer) => (raw += chunk.toString('utf8')));
    req.on('end', () => {
      const url = req.url ?? '';
      if (!url.startsWith('/v1/messages') || url.includes('count_tokens')) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ input_tokens: 1 }));
        return;
      }
      let body: ApiBody;
      try {
        body = JSON.parse(raw) as ApiBody;
      } catch {
        body = {};
      }
      const isMain = (body.tools ?? []).some((tool) => tool.name === 'Bash');
      if (!isMain) {
        captured.classifier.push(body);
        // 分類器は通す（`<severity>10</severity>`）。非ストリームの要求には JSON で答える
        const verdict = '<severity>10</severity>';
        if (body.stream !== true) {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(
            JSON.stringify({
              id: `msg_classifier${captured.classifier.length}`,
              type: 'message',
              role: 'assistant',
              model: MODEL,
              content: [{ type: 'text', text: verdict }],
              stop_reason: 'end_turn',
              stop_sequence: null,
              usage: { input_tokens: 1, output_tokens: 1 },
            }),
          );
          return;
        }
        writeSse(res, text(`classifier${captured.classifier.length}`, verdict));
        return;
      }
      captured.main.push(body);
      const flat = JSON.stringify(body.messages ?? []);
      if (flat.includes('"tool_use_id":"toolu_second"')) {
        writeSse(res, text(`end${captured.main.length}`, 'done'));
        return;
      }
      if (flat.includes('"tool_use_id":"toolu_first"')) {
        writeSse(res, toolUse('toolu_second', SECOND_COMMAND));
        return;
      }
      onFirstMain();
      setTimeout(() => writeSse(res, toolUse('toolu_first', FIRST_COMMAND)), 2500);
    });
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

async function run(synthetic: boolean): Promise<Captured> {
  const captured: Captured = { main: [], classifier: [], results: 0 };
  let firstMainSeen: () => void = () => undefined;
  const firstMain = new Promise<void>((resolve) => (firstMainSeen = resolve));
  const baseUrl = await startFakeApi(captured, firstMainSeen);
  const home = await makeTempDir('alteroid-real-cli-is-synthetic-');

  const item = (body: string): AgentUserInput => ({
    text: body,
    ...(synthetic ? { synthetic } : {}),
  });
  async function* inputs(): AsyncGenerator<AgentUserInput> {
    yield item(FIRST);
    // 1通目のターンが走っている間（主ループの返答待ち）に2通目を入れる。
    // 本物の CLI が stdin から取り込んだことを知らせる合図が無いので、実時間で待つ（firstMain の後の 300ms と、API 側の 2.5 秒の遅れ）
    await Promise.race([firstMain, sleep(20_000)]);
    await sleep(300);
    yield item(SECOND);
    // 入力はここで閉じる。CLI は走っているターンを終えて抜ける
  }

  // ハングしたとき子の CLI を残さないための保険（待ちではない）
  const abortController = new AbortController();
  const guard = AbortSignal.timeout(40_000);
  guard.addEventListener('abort', () => abortController.abort());

  const q = query({
    prompt: toSdkInput(inputs()),
    options: {
      abortController,
      model: MODEL,
      permissionMode: 'auto',
      settingSources: [],
      cwd: home,
      // 分類器が通した道具は呼ばれない。置くのは、probe と同じく SDK が許可の経路を持つ形にするため（無いと分類器の要求が出なかった）
      canUseTool: async () => ({
        behavior: 'deny',
        message: 'real-cli-is-synthetic: 分類器が通すはず',
      }),
      env: {
        PATH: process.env.PATH ?? '',
        HOME: home,
        ANTHROPIC_BASE_URL: baseUrl,
        ANTHROPIC_API_KEY: 'sk-ant-dummy-probe-not-a-real-key',
        CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
        DISABLE_TELEMETRY: '1',
        CLAUDE_CODE_AUTO_MODE_SERVER: '0',
      },
    },
  });
  for await (const sdkMessage of q) {
    if (sdkMessage.type === 'result') captured.results += 1;
  }
  // 2通目が同じターンに合流した（その結果の続きの要求が来た）ことを確かめてから result の数（1ターン1通）を見る
  expect(JSON.stringify(captured.main.map((body) => body.messages))).toContain(
    '"tool_use_id":"toolu_second"',
  );
  return captured;
}

/** 要求の本文の user / system のテキストを、エスケープを外した形でつなぐ。 */
function plainText(bodies: readonly ApiBody[]): string {
  const parts: string[] = [];
  const walk = (value: unknown): void => {
    if (typeof value === 'string') parts.push(value);
    else if (Array.isArray(value)) value.forEach(walk);
    else if (value !== null && typeof value === 'object') Object.values(value).forEach(walk);
  };
  for (const body of bodies) walk([body.system, body.messages]);
  return parts.join('\n');
}

const userLine = (body: string) => `{"user":${JSON.stringify(body)}}`;

describe('real CLI: isSynthetic と auto mode の分類器', () => {
  it('synthetic でない入力: 本文は主ループに載り、分類器の transcript に {"user":…} の行として入る（先頭の1通も途中の2通目も）', async () => {
    const captured = await run(false);

    expect(captured.main.length).toBeGreaterThan(0);
    expect(plainText(captured.main)).toContain(FIRST);
    expect(plainText(captured.main)).toContain(SECOND);
    expect(captured.classifier.length).toBeGreaterThan(0);
    const classifier = plainText(captured.classifier);
    expect(classifier).toContain(userLine(FIRST));
    expect(classifier).toContain(userLine(SECOND));
    expect(captured.results).toBe(1);
  }, 90_000);

  it('synthetic の入力: 本文は主ループに載る（消えない）が、分類器の transcript には入らない（先頭の1通も途中の2通目も）', async () => {
    const captured = await run(true);

    expect(captured.main.length).toBeGreaterThan(0);
    expect(plainText(captured.main)).toContain(FIRST);
    expect(plainText(captured.main)).toContain(SECOND);
    // 空の transcript を「入っていない」と読まないよう、分類器の要求が実際に来ていることを先に確かめる
    expect(captured.classifier.length).toBeGreaterThan(0);
    const classifier = plainText(captured.classifier);
    expect(classifier).not.toContain(FIRST);
    expect(classifier).not.toContain(SECOND);
    expect(captured.results).toBe(1);
  }, 90_000);
});
