import { createHash } from 'node:crypto';

import { createRunnerHost, type RunnerHost, type RunnerResumeCommand } from '@alteroid/core';
import { afterEach, describe, expect, it } from 'vitest';

import { createRunnerApp, Outbox } from './app.js';
import { appDefaults } from './app-defaults.test-support.js';

const TOKEN = 'daemon-only-token';
const TOKEN_SHA256 = createHash('sha256').update(TOKEN, 'utf8').digest('hex');

const BASE = {
  managerId: 'mgr-1',
  sessionId: 'sess-1',
  cwd: '/workspace',
  request: '元の依頼',
  message: '短い1文',
};

let host: RunnerHost | undefined;
afterEach(async () => {
  await host?.shutdown();
  host = undefined;
});

function setup(resumeBodyMaxStringChars?: number) {
  host = createRunnerHost({
    runnerId: 'runner-resume-body',
    workspacePath: '/workspace',
    emit: () => undefined,
  });
  const received: RunnerResumeCommand[] = [];
  host.resume = async (command) => {
    received.push(command);
    return { cwd: '/workspace', reusedLiveSession: false, sessionGeneration: 'gen-1' };
  };
  const app = createRunnerApp({
    host,
    outbox: new Outbox(),
    tokenSha256: TOKEN_SHA256,
    ...appDefaults(),
    ...(resumeBodyMaxStringChars === undefined ? {} : { resumeBodyMaxStringChars }),
  });
  const post = (body: string, contentType = 'application/json') =>
    app.request('/managers/mgr-1/resume', {
      method: 'POST',
      headers: { authorization: `Bearer ${TOKEN}`, 'content-type': contentType },
      body,
    });
  return { post, received };
}

describe('POST /managers/:id/resume の本文の読み方', () => {
  it('1本の文字列の上限を超える本文（上限を小さく差し替えて作る）は、切って読み、host へ元の命令のまま渡す', async () => {
    const { post, received } = setup(4 * 1024);
    const command = {
      ...BASE,
      entries: Array.from({ length: 40 }, (_, index) => ({
        uuid: `u-${String(index)}`,
        text: '続き🙂'.repeat(100),
      })),
    };
    const body = JSON.stringify(command);
    expect(Buffer.byteLength(body)).toBeGreaterThan(4 * 1024);

    const res = await post(body);

    expect(res.status).toBe(200);
    expect(received).toEqual([command]);
  });

  it('JSON として読めない本文は、大きさと原因を言う 400 で断る（hono の `Malformed JSON in request body` にしない）', async () => {
    const { post, received } = setup();
    const res = await post('{"managerId":"mgr-1",');
    expect(res.status).toBe(400);
    const body = (await res.json()) as { ok: boolean; error: string };
    expect(body.ok).toBe(false);
    expect(body.error).toMatch(
      /^再開命令の本文（21 バイト）を JSON として読めなかった（置いていない）: /,
    );
    expect(received).toEqual([]);
  });

  it('JSON と名乗らない本文・形の違う命令は、今までどおり形の誤りの 400 で断る', async () => {
    const { post, received } = setup();
    for (const res of [
      await post(JSON.stringify(BASE), 'text/plain'),
      await post(JSON.stringify({ managerId: 'mgr-1' })),
    ]) {
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({
        ok: false,
        error: '再開命令の入力の形が不正（置いていない）',
      });
    }
    expect(received).toEqual([]);
  });
});
