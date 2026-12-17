import http from 'node:http';
import type { AddressInfo } from 'node:net';

import { query, type SDKMessage, type SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';
import { afterEach, describe, expect, it } from 'vitest';

import { makeTempDir } from '../../../vitest.tmpdir.js';

/**
 * CLI 2.1.349 から、ツールの timeout に届いた Bash は打ち切られず背景へ回る（#6989 の 2）。runner はその背景処理を
 * `run_in_background` の入力でも結果の文でもなく、CLI が流す `background_tasks_changed` の一覧と `task_notification` だけで数え
 * （`claude-provider.ts` の `liveBackgroundTasksOf`、`runner.ts` の `case 'background_tasks'`）、担当自身の背景処理の完了では
 * runner は担当を起こさず CLI が次のターンを起こす前提に立っている（`runner.ts` の `#onTaskNotification`）。
 * その3つの前提を、時間切れで背景へ回った Bash について本物の本体で固定する。SDK の更新は毎日入るので、変わればここが赤になる。
 * 本物の資格は使わず、偽の API を 127.0.0.1 に立てる（`query()` の `env` を明示し、親の env を継がせない）。
 */

const servers: http.Server[] = [];

afterEach(async () => {
  for (const server of servers.splice(0)) {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

function writeSse(
  res: http.ServerResponse,
  block: Record<string, unknown>,
  stopReason: string,
): void {
  const start = block.type === 'tool_use' ? { ...block, input: {} } : { type: 'text', text: '' };
  const delta =
    block.type === 'tool_use'
      ? { type: 'input_json_delta', partial_json: JSON.stringify(block.input) }
      : { type: 'text_delta', text: block.text };
  const events: Array<[string, unknown]> = [
    [
      'message_start',
      {
        type: 'message_start',
        message: {
          id: `msg_${String(Math.random()).slice(2)}`,
          type: 'message',
          role: 'assistant',
          model: 'claude-haiku-4-5-20251001',
          content: [],
          stop_reason: null,
          stop_sequence: null,
          usage: { input_tokens: 1, output_tokens: 1 },
        },
      },
    ],
    ['content_block_start', { type: 'content_block_start', index: 0, content_block: start }],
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
  ];
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  for (const [event, data] of events)
    res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  res.end();
}

async function startFakeApi(): Promise<string> {
  let sentToolUse = false;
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
      const parsed = JSON.parse(body) as { tools?: Array<{ name?: string }> };
      const offersBash = (parsed.tools ?? []).some((tool) => tool.name === 'Bash');
      if (offersBash && !sentToolUse) {
        sentToolUse = true;
        writeSse(
          res,
          {
            type: 'tool_use',
            id: 'toolu_probe',
            name: 'Bash',
            input: { command: 'sleep 4; echo slept', timeout: 1000, description: 'probe' },
          },
          'tool_use',
        );
        return;
      }
      writeSse(res, { type: 'text', text: 'ack' }, 'end_turn');
    });
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

describe('本物の本体: 時間切れで背景へ回った Bash も、runner の背景処理の数えに載り、完了で CLI が自分でターンを起こす（#6989）', () => {
  it('result の前に background_tasks_changed に載り、完了の task_notification の後に入力なしで2つ目の result が来る', async () => {
    const baseUrl = await startFakeApi();
    const home = await makeTempDir('alteroid-real-cli-timeout-background-');

    // runner と同じく入力を開けたままにする（文字列の prompt だと、背景処理を待たずに閉じうる）
    let closeInput: () => void = () => undefined;
    const inputClosed = new Promise<void>((resolve) => (closeInput = resolve));
    async function* input(): AsyncGenerator<SDKUserMessage> {
      yield {
        type: 'user',
        message: { role: 'user', content: 'probe' },
        parent_tool_use_id: null,
        session_id: '',
      } as SDKUserMessage;
      await inputClosed;
    }

    const toolResponses: unknown[] = [];
    const q = query({
      prompt: input(),
      options: {
        model: 'claude-haiku-4-5-20251001',
        permissionMode: 'auto',
        settingSources: [],
        cwd: home,
        hooks: {
          PostToolUse: [
            {
              hooks: [
                async (hookInput) => {
                  toolResponses.push((hookInput as { tool_response?: unknown }).tool_response);
                  return {};
                },
              ],
            },
          ],
        },
        env: {
          PATH: process.env.PATH ?? '',
          HOME: home,
          ANTHROPIC_BASE_URL: baseUrl,
          ANTHROPIC_API_KEY: 'sk-ant-dummy-probe-not-a-real-key',
          CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
          DISABLE_TELEMETRY: '1',
        },
      },
    });

    const seen: SDKMessage[] = [];
    // 2つ目の result が来なければ、入力を閉じて抜ける（来ないこと自体を下の expect で落とす）
    const giveUp = setTimeout(closeInput, 30_000);
    let results = 0;
    try {
      for await (const message of q) {
        seen.push(message);
        if (message.type === 'result') {
          results += 1;
          if (results >= 2) closeInput();
        }
      }
    } finally {
      clearTimeout(giveUp);
      closeInput();
    }

    const subtypeOf = (message: SDKMessage) =>
      `${message.type}/${(message as { subtype?: string }).subtype ?? ''}`;
    const indexOf = (predicate: (message: SDKMessage) => boolean) => seen.findIndex(predicate);
    const tasksOf = (message: SDKMessage) =>
      (message as { tasks?: Array<{ task_id?: string; task_type?: string }> }).tasks ?? [];

    const response = toolResponses[0] as { backgroundTaskId?: unknown } | undefined;
    const taskId = response?.backgroundTaskId;
    expect(
      typeof taskId,
      `PostToolUse の tool_response に backgroundTaskId が無い: ${JSON.stringify(toolResponses)}`,
    ).toBe('string');

    const firstResult = indexOf((m) => m.type === 'result');
    const listed = indexOf(
      (m) =>
        subtypeOf(m) === 'system/background_tasks_changed' &&
        tasksOf(m).some((t) => t.task_id === taskId),
    );
    expect(
      listed,
      `背景へ回った Bash が background_tasks_changed に載らない: ${seen.map(subtypeOf).join(' ')}`,
    ).toBeGreaterThanOrEqual(0);
    // 1つ目のターンの終わりに一覧に在ること（runner の「背景処理待ち」はターンの終わりの一覧で数える）
    expect(listed).toBeLessThan(firstResult);

    const notified = indexOf(
      (m) =>
        subtypeOf(m) === 'system/task_notification' &&
        (m as { task_id?: string }).task_id === taskId,
    );
    expect(
      notified,
      `完了の task_notification が来ない: ${seen.map(subtypeOf).join(' ')}`,
    ).toBeGreaterThan(firstResult);
    const emptied = indexOf(
      (m) => subtypeOf(m) === 'system/background_tasks_changed' && tasksOf(m).length === 0,
    );
    expect(emptied, '完了の後に一覧が空にならない').toBeGreaterThan(firstResult);

    // 入力を足していないのに2つ目のターンが走った ＝ CLI が自分で担当を起こした
    const secondResult = seen.findIndex((m, i) => i > firstResult && m.type === 'result');
    expect(
      secondResult,
      `完了の後に CLI が次のターンを起こさない: ${seen.map(subtypeOf).join(' ')}`,
    ).toBeGreaterThan(notified);
  }, 60_000);
});
