import { createHash } from 'node:crypto';

import {
  createRunnerHost,
  RUNNER_CAPABILITIES,
  RUNNER_CAPABILITY_MANAGER_SET_MODEL,
  type RunnerHost,
} from '@alteroid/core';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { createRunnerApp, Outbox } from './app.js';
import { appDefaults } from './app-defaults.test-support.js';

// 走行中のマネージャーのモデルの切り替えの口（POST /managers/:id/model）と、それを名乗る能力。
const TOKEN = 'daemon-only-token';
const TOKEN_SHA256 = createHash('sha256').update(TOKEN, 'utf8').digest('hex');

let host: RunnerHost | undefined;
afterEach(async () => {
  await host?.shutdown();
  host = undefined;
  vi.restoreAllMocks();
});

function setup() {
  host = createRunnerHost({
    runnerId: 'runner-set-model-route',
    workspacePath: '/workspace',
    emit: () => undefined,
    scratchSweep: false,
  });
  const app = createRunnerApp({
    host,
    outbox: new Outbox(),
    tokenSha256: TOKEN_SHA256,
    ...appDefaults(),
  });
  const post = (path: string, body: unknown, token: string | null = TOKEN) =>
    app.request(path, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(token === null ? {} : { authorization: `Bearer ${token}` }),
      },
      body: JSON.stringify(body),
    });
  return { host, post };
}

describe('POST /managers/:id/model', () => {
  it('manager-set-model を名乗る', () => {
    expect(RUNNER_CAPABILITIES).toContain(RUNNER_CAPABILITY_MANAGER_SET_MODEL);
  });

  it('200: host.setModel へ id と model を渡す', async () => {
    const { host, post } = setup();
    const spy = vi.spyOn(host, 'setModel').mockResolvedValue(true);
    const res = await post('/managers/mgr-1/model', { model: 'claude-sonnet-5-5' });
    expect(res.status).toBe(200);
    expect(spy).toHaveBeenCalledExactlyOnceWith('mgr-1', 'claude-sonnet-5-5');
  });

  it('404: セッションが無ければ 404', async () => {
    const { post } = setup();
    const res = await post('/managers/mgr-none/model', { model: 'claude-sonnet-5-5' });
    expect(res.status).toBe(404);
  });

  it('SDK が拒否して投げたら、成功にしない（200 を返さない）', async () => {
    const { host, post } = setup();
    vi.spyOn(host, 'setModel').mockRejectedValue(new Error('拒否'));
    const res = await post('/managers/mgr-1/model', { model: 'claude-sonnet-5-5' });
    expect(res.status).toBeGreaterThanOrEqual(400);
  });

  it('400: model が無い・空なら host を呼ばない', async () => {
    const { host, post } = setup();
    const spy = vi.spyOn(host, 'setModel').mockResolvedValue(true);
    expect((await post('/managers/mgr-1/model', {})).status).toBe(400);
    expect((await post('/managers/mgr-1/model', { model: '' })).status).toBe(400);
    expect(spy).not.toHaveBeenCalled();
  });

  it('401: 認証が無ければ host を呼ばない', async () => {
    const { host, post } = setup();
    const spy = vi.spyOn(host, 'setModel').mockResolvedValue(true);
    const res = await post('/managers/mgr-1/model', { model: 'x' }, null);
    expect(res.status).toBe(401);
    expect(spy).not.toHaveBeenCalled();
  });
});
