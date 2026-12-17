import { createHash } from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { query } from '@anthropic-ai/claude-agent-sdk';
import { afterEach, describe, expect, it } from 'vitest';

import { makeTempDir } from '../../../vitest.tmpdir.js';

/**
 * 返答の途中で kill された生ログを resume しても、CLI は置いた行を1バイトも書き換えず、後ろへ足すだけであることを固定する（#6989 の 3）。
 * 担当の退避は「置いた種のバイト列が本文の頭に残っている」ことで `reseeded` と判定し（`archive-continuity.ts` の `classifyArchiveContinuity`）、
 * session_entries は uuid が同じ行を後から来ても上書きしない（`PgSessionStore.append` の `onConflictDoNothing`）。CLI が置いた行を直す形に
 * 変われば、退避は `diverged` に落ち、session_entries には直る前の行が残る。CLI 2.1.349 の「途中で落ちたセッションの resume で、既に走ったかも
 * しれないと伝える」変更の後も、2.1.351 で足すだけであることを確かめてある。SDK の更新は毎日入るので、変わればここが赤になる。
 * 本物の資格は使わず、偽の API を 127.0.0.1 に立てる（`query()` の `env` を明示し、親の env を継がせない）。
 */

const servers: http.Server[] = [];

afterEach(async () => {
  for (const server of servers.splice(0)) {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

function okReply(res: http.ServerResponse): void {
  const events: Array<[string, unknown]> = [
    [
      'message_start',
      {
        type: 'message_start',
        message: {
          id: 'msg_probe_reply',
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
    [
      'content_block_start',
      { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
    ],
    [
      'content_block_delta',
      { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'ok' } },
    ],
    ['content_block_stop', { type: 'content_block_stop', index: 0 }],
    [
      'message_delta',
      {
        type: 'message_delta',
        delta: { stop_reason: 'end_turn', stop_sequence: null },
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

async function startFakeApi(bodies: string[]): Promise<string> {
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
      bodies.push(body);
      okReply(res);
    });
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

const SESSION_ID = '11111111-2222-4333-8444-555555555561';
const NEXT_TURN_MARKER = 'NEXT_TURN_MARKER';

function uuidOf(seed: string): string {
  const h = createHash('sha256').update(seed).digest('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

type CrashShape = 'tool_use の結果が書かれる前' | '文の途中';

/** 最初の入力と、返答の途中で切れた assistant の行（kill されたときの生ログの末尾の形）。 */
function crashedTranscript(cwd: string, shape: CrashShape): Record<string, unknown>[] {
  const base = {
    isSidechain: false,
    userType: 'external',
    entrypoint: 'sdk-ts',
    cwd,
    sessionId: SESSION_ID,
    version: '2.1.348',
    gitBranch: 'HEAD',
  };
  const user = {
    parentUuid: null,
    ...base,
    type: 'user',
    message: { role: 'user', content: 'FIRST_PROMPT' },
    uuid: uuidOf('u0'),
    timestamp: '2026-11-01T00:00:01.000Z',
  };
  const content =
    shape === 'tool_use の結果が書かれる前'
      ? [
          {
            type: 'tool_use',
            id: 'toolu_crashed',
            name: 'Bash',
            input: { command: 'echo CRASHED_CMD', description: 'probe' },
          },
        ]
      : [{ type: 'text', text: 'PARTIAL_TEXT' }];
  const assistant = {
    parentUuid: user.uuid,
    ...base,
    type: 'assistant',
    message: {
      id: 'msg_crashed',
      type: 'message',
      role: 'assistant',
      model: 'claude-haiku-4-5-20251001',
      content,
      stop_reason: shape === 'tool_use の結果が書かれる前' ? 'tool_use' : null,
      stop_sequence: null,
      usage: { input_tokens: 1, output_tokens: 1 },
    },
    requestId: 'req_crashed',
    uuid: uuidOf('a0'),
    timestamp: '2026-11-01T00:00:02.000Z',
  };
  return [user, assistant];
}

async function resumeCrashed(
  shape: CrashShape,
): Promise<{ seeded: string; after: string; sent: string }> {
  const bodies: string[] = [];
  const baseUrl = await startFakeApi(bodies);
  const home = await makeTempDir('alteroid-real-cli-resume-crash-');
  const cwd = await makeTempDir('alteroid-real-cli-resume-crash-cwd-');
  const configDir = join(home, 'config');
  // CLI の projectKey は cwd の英数字以外を `-` にしたもの
  const projectDir = join(configDir, 'projects', cwd.replace(/[^a-zA-Z0-9]/g, '-'));
  await mkdir(projectDir, { recursive: true });
  const file = join(projectDir, `${SESSION_ID}.jsonl`);
  // 種は runner と同じく1行ずつ `JSON.stringify(entry) + "\n"` で置く（`runner-resume-config-dir.ts` の `placeSeedInConfigDir`）
  const seeded = crashedTranscript(cwd, shape)
    .map((entry) => `${JSON.stringify(entry)}\n`)
    .join('');
  await writeFile(file, seeded);

  const q = query({
    prompt: NEXT_TURN_MARKER,
    options: {
      model: 'claude-haiku-4-5-20251001',
      resume: SESSION_ID,
      permissionMode: 'bypassPermissions',
      allowDangerouslySkipPermissions: true,
      settingSources: [],
      cwd,
      env: {
        PATH: process.env.PATH ?? '',
        HOME: home,
        CLAUDE_CONFIG_DIR: configDir,
        ANTHROPIC_BASE_URL: baseUrl,
        ANTHROPIC_API_KEY: 'sk-ant-dummy-probe-not-a-real-key',
        CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
        DISABLE_TELEMETRY: '1',
      },
    },
  });
  for await (const message of q) void message;

  const sent = bodies.filter((body) => body.includes(NEXT_TURN_MARKER)).join('\n');
  return { seeded, after: await readFile(file, 'utf8'), sent };
}

describe('本物の本体: 返答の途中で落ちた生ログを resume しても、置いた行は書き換わらず後ろへ足されるだけ（#6989）', () => {
  it('tool_use の結果が書かれる前に落ちた形: 置いた行は頭にそのまま残り、「結果は分からない」の tool_result が後ろの行として足される', async () => {
    const run = await resumeCrashed('tool_use の結果が書かれる前');
    expect(run.sent, '次の入力を載せた要求が、偽の API に届かなかった').not.toBe('');
    expect(
      run.after.startsWith(run.seeded),
      '置いた種のバイト列が、resume の後のファイルの頭に残っていない（担当の退避が reseeded にならず diverged に落ちる）',
    ).toBe(true);

    const appended = run.after
      .slice(run.seeded.length)
      .split('\n')
      .filter((line) => line.length > 0)
      .map((line) => JSON.parse(line) as { type?: string; message?: { content?: unknown } });
    const syntheticResult = appended.find(
      (entry) =>
        entry.type === 'user' &&
        JSON.stringify(entry.message?.content ?? '').includes('"tool_use_id":"toolu_crashed"'),
    );
    expect(
      syntheticResult,
      '落ちた呼び出しの tool_result が、後ろの行として足されていない',
    ).toBeDefined();
    // API へも同じ合成の結果が送られる（文言はモデル向けなので、ここでは「結果が要求に載ったこと」だけを見る）
    expect(run.sent).toContain('toolu_crashed');
  }, 120_000);

  it('文の途中で落ちた形: 置いた行は頭にそのまま残る', async () => {
    const run = await resumeCrashed('文の途中');
    expect(run.sent, '次の入力を載せた要求が、偽の API に届かなかった').not.toBe('');
    expect(
      run.after.startsWith(run.seeded),
      '置いた種のバイト列が、resume の後のファイルの頭に残っていない（担当の退避が reseeded にならず diverged に落ちる）',
    ).toBe(true);
    expect(run.after.length).toBeGreaterThan(run.seeded.length);
  }, 120_000);
});
