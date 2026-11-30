import { createHash } from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdir, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { query } from '@anthropic-ai/claude-agent-sdk';
import { afterEach, describe, expect, it } from 'vitest';

import { makeTempDir } from '../../../vitest.tmpdir.js';

import { SKIP_PRECOMPACT_THRESHOLD_BYTES, selectResumeSeed } from './resume-seed.js';

/**
 * 同梱の CLI が、生ログの jsonl が閾値（`SKIP_PRECOMPACT_THRESHOLD_BYTES`）を超えると、読み込みのときに要約の境目より前の会話の行を捨てることを固定する。
 * デーモンはこの捨てる分を runner へ送らずに済ませている（`selectResumeSeed`）。送らない分が CLI の読み込みで捨てられる分と食い違えば、
 * 減らした resume は会話が変わってしまうので、「全体を置いた resume」と「選んだ行だけを置いた resume」で API へ送られる `messages` が一致することで縛る。
 * SDK の更新は毎日の自動 PR で入る。CLI の読み込みの挙動は型に出ないので、版が上がって挙動が変わったときはここが赤になって知らせる。
 * 本物の資格は使わず、偽の API を 127.0.0.1 に立てて要求の本文を捕まえる（`query()` の `env` を明示し、親の env を継がせない）。
 * 設定ディレクトリのパスは system に出るので、比べるのは `messages` だけ。
 */

const CLI_CHANGED_SUSPICION =
  'CLI の版が上がって、境目より前を読む・捨てる挙動が変わった疑い（`selectResumeSeed` と `SKIP_PRECOMPACT_THRESHOLD_BYTES` を見直すこと）';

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

function okReply(res: http.ServerResponse): void {
  writeSse(res, [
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
          usage: { input_tokens: 10, output_tokens: 1 },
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
  ]);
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

const SESSION_ID = '11111111-2222-4333-8444-555555555551';
const NEXT_TURN_MARKER = 'NEXT_TURN_MARKER';

function uuidOf(seed: string): string {
  const h = createHash('sha256').update(seed).digest('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

/**
 * 境目の前に印（PRE_MARKER）を付けた会話を閾値を超えるまで置き、会話の途中に鎖に乗らない行（custom-title・file-history-snapshot）を挟み、
 * full の `compact_boundary`・要約（`isCompactSummary: true`）・境目の後の会話（POST_MARKER）を続ける。
 */
function buildTranscript(cwd: string): Record<string, unknown>[] {
  let clock = Date.parse('2026-11-01T00:00:00.000Z');
  const ts = () => new Date((clock += 1000)).toISOString();
  const base = {
    isSidechain: false,
    userType: 'external',
    entrypoint: 'sdk-ts',
    cwd,
    sessionId: SESSION_ID,
    version: '2.1.318',
    gitBranch: 'HEAD',
  };
  const assistant = (id: string, parentUuid: string, text: string) => ({
    parentUuid,
    ...base,
    type: 'assistant',
    message: {
      id: `msg_${id}`,
      type: 'message',
      role: 'assistant',
      model: 'claude-haiku-4-5-20251001',
      content: [{ type: 'text', text }],
      stop_reason: 'end_turn',
      stop_sequence: null,
      usage: { input_tokens: 1, output_tokens: 1 },
    },
    requestId: `req_${id}`,
    uuid: uuidOf(`a-${id}`),
    timestamp: ts(),
  });
  const user = (id: string, parentUuid: string | null, text: string) => ({
    parentUuid,
    ...base,
    type: 'user',
    message: { role: 'user', content: text },
    uuid: uuidOf(`u-${id}`),
    timestamp: ts(),
  });

  const pad = 'x'.repeat(20_000);
  const entries: Record<string, unknown>[] = [];
  let parent: string | null = null;
  let size = 0;
  for (let i = 0; size < SKIP_PRECOMPACT_THRESHOLD_BYTES + 200_000; i += 1) {
    const u = user(`pre-${String(i)}`, parent, `PRE_MARKER_U_${String(i)} ${pad}`);
    const a = assistant(`pre-${String(i)}`, u.uuid, `PRE_MARKER_A_${String(i)}`);
    entries.push(u, a);
    if (i === 0) {
      // 鎖に乗らない行は、会話の途中に挟まる
      entries.push({
        type: 'file-history-snapshot',
        messageId: u.uuid,
        snapshot: { messageId: u.uuid, trackedFileBackups: {}, timestamp: ts() },
        isSnapshotUpdate: false,
      });
      entries.push({
        type: 'custom-title',
        customTitle: 'PRE_TITLE_MARKER',
        sessionId: SESSION_ID,
      });
    }
    size += JSON.stringify(u).length + JSON.stringify(a).length + 2;
    parent = a.uuid;
  }
  const boundary = {
    parentUuid: null,
    logicalParentUuid: parent,
    ...base,
    type: 'system',
    subtype: 'compact_boundary',
    content: 'Conversation compacted',
    isMeta: false,
    timestamp: ts(),
    uuid: uuidOf('boundary'),
    level: 'info',
    compactMetadata: { trigger: 'auto', preTokens: 100_000 },
  };
  const summary = {
    parentUuid: boundary.uuid,
    ...base,
    type: 'user',
    message: {
      role: 'user',
      content: 'This session is being continued from a previous conversation. SUMMARY_MARKER',
    },
    isVisibleInTranscriptOnly: true,
    isCompactSummary: true,
    uuid: uuidOf('summary'),
    timestamp: ts(),
  };
  const postA = assistant('post-0', summary.uuid, 'POST_MARKER_A_0');
  const postU = user('post-1', postA.uuid, 'POST_MARKER_U_1');
  const postA1 = assistant('post-1', postU.uuid, 'POST_MARKER_A_1');
  entries.push(boundary, summary, postA, postU, postA1);
  return entries;
}

interface ResumeRun {
  fileBytes: number;
  raw: string;
  messages: unknown;
}

/** 材料を設定ディレクトリに置いて resume し、次の入力を載せた要求（本文と `messages`）を返す。 */
async function resumeWith(
  entries: readonly Record<string, unknown>[],
  cwd: string,
): Promise<ResumeRun> {
  const bodies: string[] = [];
  const baseUrl = await startFakeApi(bodies);
  const home = await makeTempDir('alteroid-real-cli-resume-seed-');
  const configDir = join(home, 'config');
  // CLI の projectKey は cwd の英数字以外を `-` にしたもの
  const projectDir = join(configDir, 'projects', cwd.replace(/[^a-zA-Z0-9]/g, '-'));
  await mkdir(projectDir, { recursive: true });
  const file = join(projectDir, `${SESSION_ID}.jsonl`);
  await writeFile(file, entries.map((entry) => `${JSON.stringify(entry)}\n`).join(''));
  const fileBytes = (await stat(file)).size;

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

  // 次の入力を載せた要求のうち、会話が最も長いもの（題名づけなどの脇の要求を除く）
  const candidates = bodies
    .filter((body) => body.includes(NEXT_TURN_MARKER))
    .map((raw) => ({ raw, messages: (JSON.parse(raw) as { messages: unknown[] }).messages }))
    .sort((a, b) => b.messages.length - a.messages.length);
  const main = candidates[0];
  if (main === undefined) throw new Error('次の入力を載せた要求が、偽の API に届かなかった');
  return { fileBytes, raw: main.raw, messages: main.messages };
}

describe('real CLI: 閾値を超えた生ログは、読み込みのときに要約の境目より前が捨てられる（resume の材料を減らす前提）', () => {
  it('全体を置いた resume と、選び出した行だけを置いた resume で、API へ送られる messages が一致する', async () => {
    const cwd = await makeTempDir('alteroid-real-cli-resume-seed-cwd-');
    const entries = buildTranscript(cwd);
    const selected = selectResumeSeed(entries);
    // 選び出しが何も減らさないなら、比べる意味が無い
    expect(selected.length, '選び出しが行を減らしていない').toBeLessThan(entries.length);
    // 境目より前の会話の行は無く、鎖に乗らない行だけが残る
    expect(selected.some((entry) => JSON.stringify(entry).includes('PRE_MARKER'))).toBe(false);
    expect(selected.some((entry) => entry.type === 'custom-title')).toBe(true);

    const full = await resumeWith(entries, cwd);
    const trimmed = await resumeWith(selected, cwd);

    expect(
      full.fileBytes,
      `全体のファイルが閾値を超えていない（試験の前提が崩れている）`,
    ).toBeGreaterThan(SKIP_PRECOMPACT_THRESHOLD_BYTES);
    expect(trimmed.fileBytes).toBeLessThan(full.fileBytes);

    for (const run of [full, trimmed]) {
      expect(
        run.raw.includes('PRE_MARKER'),
        `境目の前の印が要求に載っている: ${CLI_CHANGED_SUSPICION}`,
      ).toBe(false);
      expect(
        run.raw.includes('PRE_TITLE_MARKER'),
        `鎖に乗らない行の題名が要求に載っている: ${CLI_CHANGED_SUSPICION}`,
      ).toBe(false);
      expect(
        run.raw.includes('POST_MARKER_A_1'),
        `境目の後の印が要求に無い: ${CLI_CHANGED_SUSPICION}`,
      ).toBe(true);
      expect(run.raw.includes('SUMMARY_MARKER')).toBe(true);
    }

    expect(
      JSON.stringify(trimmed.messages) === JSON.stringify(full.messages),
      `全体を置いた resume と、境目から後だけを置いた resume で、送られた messages が食い違う: ${CLI_CHANGED_SUSPICION}`,
    ).toBe(true);
  }, 180_000);
});
