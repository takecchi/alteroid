import { describe, expect, it } from 'vitest';

import { createHttpRunner } from './runner-client.js';

// alteroid が組んだ1通だけに isSynthetic を付ける。偽・未指定のときは欄ごと出さない（古い runner は未知の欄を捨てるので、欄が無いのと同じ）
async function setup() {
  const bodies: Record<string, unknown> = {};
  const fetchFn = (async (input: string | URL | Request, init?: RequestInit) => {
    const path = new URL(typeof input === 'string' ? input : input.toString()).pathname;
    if (path === '/health') return Response.json({ runnerId: 'r', workspacePath: '/workspace' });
    bodies[path] = JSON.parse(await new Response(init?.body).text());
    if (path.endsWith('/resume')) return Response.json({ ok: true, cwd: '/workspace' });
    return Response.json({ ok: true });
  }) as typeof fetch;
  const client = await createHttpRunner({
    baseUrl: 'http://runner.test',
    token: 'test-runner-token',
    fetchFn,
  });
  return { client, bodies };
}

const RESUME = {
  managerId: 'mgr-1',
  sessionId: 's',
  cwd: '/workspace',
  request: '続けて',
} as const;

describe('HttpRunner は synthetic を true のときだけ本文に載せる', () => {
  it('send: synthetic=true なら synthetic: true が載る', async () => {
    const { client, bodies } = await setup();
    await client.send('mgr-1', '知らせ', undefined, true);
    await client.close?.();
    expect(bodies['/managers/mgr-1/messages']).toMatchObject({ text: '知らせ', synthetic: true });
  });

  it('send: 偽・未指定では欄が無い', async () => {
    for (const synthetic of [false, undefined]) {
      const { client, bodies } = await setup();
      await client.send('mgr-1', '伝言', undefined, synthetic);
      await client.close?.();
      expect(bodies['/managers/mgr-1/messages']).not.toHaveProperty('synthetic');
    }
    const { client, bodies } = await setup();
    await client.send('mgr-1', '伝言');
    await client.close?.();
    expect(bodies['/managers/mgr-1/messages']).not.toHaveProperty('synthetic');
  });

  it('resume: messageSynthetic=true なら載り、未指定では欄が無い', async () => {
    const on = await setup();
    await on.client.resume({ ...RESUME, messageSynthetic: true });
    await on.client.close?.();
    expect(on.bodies['/managers/mgr-1/resume']).toMatchObject({ messageSynthetic: true });

    // 偽の欄は manager-resume が組む時点で出さない（命令をそのまま送る口なので、ここでは未指定だけを見る）
    const off = await setup();
    await off.client.resume({ ...RESUME });
    await off.client.close?.();
    expect(off.bodies['/managers/mgr-1/resume']).not.toHaveProperty('messageSynthetic');
  });
});
