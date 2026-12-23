import { describe, expect, it } from 'vitest';

import { createHttpRunner } from './runner-client.js';

// 走行中のマネージャーのモデルの切り替え（POST /managers/:id/model）: 成功は true、セッション無し（404）は false、他の失敗は投げる（黙って成功にしない）
describe('HttpRunner.setModel', () => {
  async function runnerAnswering(status: number, calls: { url: string; body: string }[]) {
    const fetchFn = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.endsWith('/health')) {
        return new Response(JSON.stringify({ runnerId: 'runner-a' }), {
          headers: { 'content-type': 'application/json' },
        });
      }
      calls.push({
        url: `${init?.method ?? 'GET'} ${new URL(url).pathname}`,
        body: String(init?.body ?? ''),
      });
      return new Response(JSON.stringify(status === 200 ? { ok: true } : { error: 'x' }), {
        status,
        headers: { 'content-type': 'application/json' },
      });
    }) as typeof fetch;
    return createHttpRunner({ baseUrl: 'http://runner.test', token: 'token', fetchFn });
  }

  it('POST /managers/:id/model に model を載せ、成功なら true', async () => {
    const calls: { url: string; body: string }[] = [];
    const runner = await runnerAnswering(200, calls);
    expect(await runner.setModel?.('mgr-1', 'claude-sonnet-5-5')).toBe(true);
    expect(calls).toEqual([
      { url: 'POST /managers/mgr-1/model', body: JSON.stringify({ model: 'claude-sonnet-5-5' }) },
    ]);
  });

  it('404 は「セッションが無い」で false', async () => {
    const runner = await runnerAnswering(404, []);
    expect(await runner.setModel?.('mgr-1', 'claude-sonnet-5-5')).toBe(false);
  });

  it('500 などは投げる（成功にしない）', async () => {
    const runner = await runnerAnswering(500, []);
    await expect(runner.setModel?.('mgr-1', 'claude-sonnet-5-5')).rejects.toThrow();
  });
});
