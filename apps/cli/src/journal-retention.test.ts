import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { captureStdout } from './test-support.js';

vi.mock('./target.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./target.js')>()),
  resolveTarget: vi.fn(() =>
    Promise.resolve({ baseUrl: 'http://127.0.0.1:4517', headers: {}, note: null, remote: false }),
  ),
}));

const { journalRetentionCommand } = await import('./journal-retention.js');

let originalFetch: typeof fetch;
let sentUrls: string[] = [];
let reply: { status: number; body: unknown } = { status: 200, body: {} };

beforeEach(() => {
  originalFetch = globalThis.fetch;
  sentUrls = [];
  globalThis.fetch = ((input: unknown) => {
    const request = input as { url?: string };
    sentUrls.push(typeof input === 'string' ? input : (request.url ?? String(input)));
    return Promise.resolve(
      new Response(JSON.stringify(reply.body), {
        status: reply.status,
        headers: { 'content-type': 'application/json' },
      }),
    );
  }) as typeof fetch;
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  vi.restoreAllMocks();
});

const run = (over: Record<string, unknown> = {}) => ({
  mode: 'dry',
  at: '2026-12-12T20:00:00.000Z',
  skipped: false,
  target: { count: 120, capped: true },
  remaining: { count: 120, capped: true },
  oldestAt: '2026-01-02T00:00:00.000Z',
  deleted: 0,
  complete: false,
  stoppedBy: null,
  error: null,
  ...over,
});

const READOUT = {
  config: {
    mode: 'dry',
    days: { metrics: 30, system_events: 0, tool_use: 90 },
    at: '05:00',
    maxRows: 500000,
  },
  classes: [
    { class: 'metrics', lastRun: run(), deletedThroughAt: null },
    { class: 'system_events', lastRun: run({ skipped: true }), deletedThroughAt: null },
    {
      class: 'tool_use',
      lastRun: run({ mode: 'on', deleted: 5000, stoppedBy: 'max_rows', error: 'x が落ちた' }),
      deletedThroughAt: '2026-09-01T00:00:00.000Z',
    },
  ],
  lastRunAt: '2026-12-12T20:00:00.000Z',
  nextRunAt: '2026-12-13T20:00:00.000Z',
  truncated: false,
};

describe('alteroid journal retention', () => {
  it('GET /journal/retention を読み、dry は「数えただけで消していない」と「以上」の印を言う', async () => {
    reply = { status: 200, body: READOUT };
    const out = captureStdout();
    await journalRetentionCommand({});
    const text = out();
    expect(sentUrls).toEqual(['http://127.0.0.1:4517/journal/retention']);
    expect(text).toContain('日誌の保持期間: dry（数えるだけ。何も消していない）');
    expect(text).toContain(
      '計測（30日）: 対象 120件以上・残り 120件以上（数えただけで消していない）',
    );
    expect(text).toContain('器の自己診断（消さない）: 消さない設定（0日）');
    expect(text).toContain('次の走行: 2026-12-13T20:00:00.000Z');
  });

  it('on の区分は消した件数・止めた理由・失敗・ここまで消した時刻を言う', async () => {
    reply = { status: 200, body: READOUT };
    const out = captureStdout();
    await journalRetentionCommand({});
    const text = out();
    expect(text).toContain('道具の使用（90日）: 5000件を消した');
    expect(text).toContain('1回の上限の行数に達して止めた');
    expect(text).toContain('失敗: x が落ちた');
    expect(text).toContain('2026-09-01T00:00:00.000Z 以前の対象は消した');
  });

  it('off は次の走行が「なし」', async () => {
    reply = {
      status: 200,
      body: { ...READOUT, config: { ...READOUT.config, mode: 'off', at: null }, nextRunAt: null },
    };
    const out = captureStdout();
    await journalRetentionCommand({});
    const text = out();
    expect(text).toContain('次の走行: なし（off）');
  });

  it('--json は応答をそのまま JSON で出す', async () => {
    reply = { status: 200, body: READOUT };
    const out = captureStdout();
    await journalRetentionCommand({ json: true });
    const text = out();
    expect(JSON.parse(text)).toEqual(READOUT);
  });

  it('失敗した応答は、読めなかったと言って落とす（空の出力で成功にしない）', async () => {
    reply = { status: 500, body: { error: 'internal' } };
    await expect(journalRetentionCommand({})).rejects.toThrow(/日誌の保持期間を読めませんでした/);
  });
});
