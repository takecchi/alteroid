import type { UsageProbeHandle } from '@alteroid/core';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { listModelCandidates, readModelsApi } from './list-model-candidates.js';

const TOKEN = 'sk-ant-oat01-dummy-for-test';

function api(status: number, body: unknown) {
  const seen: { url: string; headers: Headers }[] = [];
  const fetch = ((input: string | URL | Request, init?: RequestInit) => {
    seen.push({
      url: input instanceof Request ? input.url : String(input),
      headers: new Headers(init?.headers),
    });
    return Promise.resolve(
      new Response(JSON.stringify(body), {
        status,
        headers: { 'content-type': 'application/json' },
      }),
    );
  }) as typeof globalThis.fetch;
  return { fetch, seen };
}

const PAGE = {
  data: [
    { type: 'model', id: 'claude-opus-5-6', display_name: 'Claude Opus 5.6' },
    { type: 'model', id: 'claude-opus-5-5', display_name: 'Claude Opus 5.5' },
    { type: 'model', id: 'claude-sonnet-5-5', display_name: 'Claude Sonnet 5.5' },
  ],
  has_more: false,
  first_id: 'claude-opus-5-6',
  last_id: 'claude-sonnet-5-5',
};
const FORBIDDEN = {
  type: 'error',
  error: { type: 'permission_error', message: 'scope requirement not met' },
};

const query = () =>
  ({
    supportedModels: () =>
      Promise.resolve([{ value: 'opus', resolvedModel: 'claude-opus-5-6', displayName: 'Opus' }]),
  }) as unknown as UsageProbeHandle;

function list(fetch: typeof globalThis.fetch) {
  const asked: unknown[] = [];
  const usage = {
    aggregate: (input: unknown) => {
      asked.push(input);
      return Promise.resolve({ rows: [{ model: 'claude-sonnet-5-5', date: '2026-12-01' }] });
    },
  } as unknown as Parameters<typeof listModelCandidates>[0]['usage'];
  const read = listModelCandidates({
    query,
    token: TOKEN,
    cwd: '/tmp',
    usage,
    fetch,
    now: new Date('2026-12-23T12:00:00'),
  });
  return { read, asked };
}

afterEach(() => vi.unstubAllEnvs());

describe('readModelsApi', () => {
  it('現役の鍵だけを Bearer で送り、器の接続先用の鍵は送らない', async () => {
    vi.stubEnv('ANTHROPIC_API_KEY', 'dummy-other-key');
    vi.stubEnv('ANTHROPIC_AUTH_TOKEN', 'dummy-other-token');
    vi.stubEnv('ANTHROPIC_BASE_URL', '');
    const { fetch, seen } = api(200, PAGE);

    expect(await readModelsApi({ token: TOKEN, fetch })).toEqual({
      state: 'ok',
      models: PAGE.data.map((row) => ({
        id: row.id,
        sources: ['models_api'],
        displayName: row.display_name,
      })),
    });
    expect(seen).toHaveLength(1);
    expect(seen[0]?.url).toBe('https://api.anthropic.com/v1/models?limit=1000');
    expect(seen[0]?.headers.get('authorization')).toBe(`Bearer ${TOKEN}`);
    expect(seen[0]?.headers.get('x-api-key')).toBeNull();
  });

  it('断られたら状態コードと理由を残し、鍵の値は出さない', async () => {
    const { fetch } = api(403, {
      ...FORBIDDEN,
      error: { ...FORBIDDEN.error, message: `scope requirement not met ${TOKEN}` },
    });
    const read = await readModelsApi({ token: TOKEN, fetch });
    expect(read).toMatchObject({
      state: 'unavailable',
      reason: expect.stringMatching(/403.*scope requirement not met/),
    });
    expect(JSON.stringify(read)).not.toContain(TOKEN);
  });

  it.each([[{ data: [] }], [{}]])('空・読めない形（%j）は取れなかったと言う', async (body) => {
    const { fetch } = api(200, body);
    expect((await readModelsApi({ token: TOKEN, fetch })).state).toBe('unavailable');
  });
});

describe('listModelCandidates', () => {
  it('Models API から取れたら前の版も並び、台帳は読まない', async () => {
    const { read, asked } = list(api(200, PAGE).fetch);
    const result = await read;
    expect(result).toMatchObject({ state: 'ok', unavailableSources: [] });
    expect(result.state === 'ok' && result.models.map((one) => one.id)).toEqual([
      'opus',
      'claude-opus-5-6',
      'claude-opus-5-5',
      'claude-sonnet-5-5',
      // 組み込みで、報告に無かった分が最後に足される
      'claude-fable-5-2',
      'claude-sonnet-5-6',
      'claude-haiku-5-5',
    ]);
    expect(asked).toEqual([]);
  });

  it('Models API に断られたら、直近90日の台帳の id を足し、断られた理由を残す', async () => {
    const { read, asked } = list(api(403, FORBIDDEN).fetch);
    const result = await read;
    expect(result).toMatchObject({
      state: 'ok',
      models: [
        { id: 'opus', sources: ['sdk'] },
        { id: 'claude-opus-5-6', sources: ['sdk', 'builtin'] },
        { id: 'claude-sonnet-5-5', sources: ['usage_ledger', 'builtin'] },
        // 組み込みの残りが最後に続く
        { id: 'claude-opus-5-5', sources: ['builtin'] },
        { id: 'claude-fable-5-2', sources: ['builtin'] },
        { id: 'claude-sonnet-5-6', sources: ['builtin'] },
        { id: 'claude-haiku-5-5', sources: ['builtin'] },
      ],
      unavailableSources: [{ source: 'models_api', reason: expect.stringContaining('403') }],
    });
    expect(asked).toEqual([{ from: '2026-09-24' }]);
  });
});
