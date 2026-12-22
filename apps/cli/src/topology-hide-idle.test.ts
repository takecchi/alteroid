import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { captureStdout } from './test-support.js';

vi.mock('./target.js', () => ({
  resolveTarget: vi.fn(() =>
    Promise.resolve({ baseUrl: 'http://127.0.0.1:4517', headers: {}, note: null, remote: false }),
  ),
  describeAuthFailure: () => null,
}));

const { renderTopology, topologyCommand } = await import('./topology.js');

const NOW = Date.parse('2026-10-04T10:00:10.000Z');

function view(overrides: Record<string, unknown> = {}) {
  return {
    observedAt: new Date(NOW - 1000).toISOString(),
    clone: { state: 'idle' },
    storage: { state: 'ok' },
    runners: [],
    managers: [],
    links: [],
    ...overrides,
  };
}

describe('alteroid topology --hide-idle', () => {
  let originalFetch: typeof fetch;
  let urls: string[];
  let reply: { body: unknown } | { stream: string[] };

  beforeEach(() => {
    originalFetch = globalThis.fetch;
    urls = [];
    reply = { body: view() };
    globalThis.fetch = ((input: unknown) => {
      const request = input as { url?: string };
      urls.push(typeof input === 'string' ? input : (request.url ?? String(input)));
      if ('stream' in reply) {
        const encoder = new TextEncoder();
        const frames = reply.stream;
        return Promise.resolve(
          new Response(
            new ReadableStream<Uint8Array>({
              start(controller) {
                for (const frame of frames) controller.enqueue(encoder.encode(frame));
                controller.close();
              },
            }),
            { status: 200, headers: { 'content-type': 'text/event-stream' } },
          ),
        );
      }
      return Promise.resolve(
        new Response(JSON.stringify(reply.body), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
      );
    }) as typeof fetch;
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  it('既定ではクエリを付けない（GET も --watch も）', async () => {
    captureStdout();
    await topologyCommand();
    reply = { stream: [] };
    await expect(topologyCommand({ watch: true })).rejects.toThrow();
    expect(urls).toHaveLength(2);
    for (const url of urls) expect(url).not.toContain('?');
  });

  it('--hide-idle で hideIdleAfterMs（1 時間）を付けて GET /topology を叩く', async () => {
    captureStdout();
    await topologyCommand({ hideIdle: true });
    expect(urls).toHaveLength(1);
    expect(urls[0]).toMatch(/\/topology\?hideIdleAfterMs=3600000$/);
  });

  it('--hide-idle --watch は /topology/stream にも付ける（--json でも）', async () => {
    reply = { stream: [] };
    captureStdout();
    await expect(topologyCommand({ hideIdle: true, watch: true })).rejects.toThrow();
    await expect(topologyCommand({ hideIdle: true, watch: true, json: true })).rejects.toThrow();
    expect(urls).toHaveLength(2);
    for (const url of urls) {
      expect(url).toMatch(/\/topology\/stream\?hideIdleAfterMs=3600000$/);
    }
  });

  it('--json はデーモンの JSON をそのまま出す（managersHidden が載るだけ）', async () => {
    const body = view({ managersHidden: 7 });
    reply = { body };
    const read = captureStdout();
    await topologyCommand({ hideIdle: true, json: true });
    expect(JSON.parse(read())).toEqual(body);
  });

  it('隠した本数を1行で言う。無ければ言わない', () => {
    expect(renderTopology(view({ managersHidden: 7 }) as never, NOW)).toContain(
      '…ほか 7 本を隠している（仕事なしになって 1 時間たったマネージャー。--hide-idle を外せば出る）',
    );
    expect(renderTopology(view() as never, NOW)).not.toContain('隠している');
  });
});
