import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { captureStdout } from './test-support.js';

vi.mock('./target.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./target.js')>()),
  resolveTarget: vi.fn(() =>
    Promise.resolve({ baseUrl: 'http://127.0.0.1:4517', headers: {}, note: null, remote: false }),
  ),
}));

const { dbVacuumFullCommand, parseAvailableGb, parseVacuumFullTables } = await import('./db.js');

let originalFetch: typeof fetch;
let sent: { method: string; url: string; body: unknown }[] = [];
let reply: { status: number; body: unknown } = { status: 200, body: {} };

beforeEach(() => {
  originalFetch = globalThis.fetch;
  sent = [];
  globalThis.fetch = (async (input: Request | string, init?: RequestInit) => {
    const request = typeof input === 'string' ? undefined : input;
    const rawBody = request === undefined ? init?.body : await request.clone().text();
    sent.push({
      method: request?.method ?? init?.method ?? 'GET',
      url: request?.url ?? String(input),
      body: typeof rawBody === 'string' && rawBody !== '' ? JSON.parse(rawBody) : undefined,
    });
    return new Response(JSON.stringify(reply.body), {
      status: reply.status,
      headers: { 'content-type': 'application/json' },
    });
  }) as typeof fetch;
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  vi.restoreAllMocks();
});

const MARK = {
  tables: ['journal', 'archive', 'session_entries'],
  availableBytes: 20e9,
  requestedBy: '実行環境の持ち主による操作',
  requestedAt: '2026-12-17T01:00:00.000Z',
};

describe('alteroid db vacuum-full', () => {
  it('⭐ --available-gb を GB（10^9 バイト）でバイトへ直して POST し、打たれる時機と止まることを言う', async () => {
    reply = { status: 200, body: { ok: true, mark: MARK } };
    const out = captureStdout();
    await dbVacuumFullCommand({ availableGb: '20' });
    expect(sent).toEqual([
      {
        method: 'POST',
        url: 'http://127.0.0.1:4517/maintenance/vacuum-full',
        body: { availableBytes: 20_000_000_000 },
      },
    ]);
    const text = out();
    expect(text).toContain('journal, archive, session_entries');
    expect(text).toContain('20.00 GB');
    expect(text).toContain('再起動（デプロイ）すると');
    expect(text).toContain('読み書きとも止まります');
  });

  it('--tables は許可した一覧の順に揃えて送る', async () => {
    reply = { status: 200, body: { ok: true, mark: { ...MARK, tables: ['journal', 'archive'] } } };
    captureStdout();
    await dbVacuumFullCommand({ availableGb: '1.5', tables: 'archive, journal' });
    expect(sent[0]?.body).toEqual({
      availableBytes: 1_500_000_000,
      tables: ['journal', 'archive'],
    });
  });

  it('⭐ 空き容量が無い（--available-gb も --status も --cancel も無い）は、デーモンを叩かずに断る', async () => {
    await expect(dbVacuumFullCommand({})).rejects.toThrow(/ちょうど1つ/);
    await expect(dbVacuumFullCommand({ tables: 'journal' })).rejects.toThrow(/ちょうど1つ/);
    expect(sent).toEqual([]);
  });

  it('モードが2つ重なる・--tables だけ・不正な空き容量・許可していない表は、デーモンを叩かずに断る', async () => {
    await expect(dbVacuumFullCommand({ availableGb: '5', cancel: true })).rejects.toThrow(
      /ちょうど1つ/,
    );
    await expect(dbVacuumFullCommand({ status: true, tables: 'journal' })).rejects.toThrow(
      /--available-gb と一緒/,
    );
    for (const bad of ['0', '-3', 'abc', '', 'Infinity']) {
      await expect(dbVacuumFullCommand({ availableGb: bad })).rejects.toThrow(/--available-gb/);
    }
    await expect(
      dbVacuumFullCommand({ availableGb: '5', tables: 'journal,memory' }),
    ).rejects.toThrow(/許可していない表: memory/);
    expect(sent).toEqual([]);
  });

  it('GB の変換と表の解釈（純関数）', () => {
    expect(parseAvailableGb('12.5')).toBe(12_500_000_000);
    expect(parseVacuumFullTables('session_entries,journal,journal')).toEqual([
      'journal',
      'session_entries',
    ]);
  });

  it('--status は印（無ければ「立っていません」）と、最後に打った結果の表ごとの前後・飛ばした理由を出す', async () => {
    reply = {
      status: 200,
      body: {
        mark: null,
        lastResult: {
          at: '2026-12-17T20:10:00.000Z',
          mark: MARK,
          outcomes: [
            { table: 'archive', beforeBytes: 1e9, afterBytes: 2e8, ms: 5000, state: 'vacuumed' },
            {
              table: 'journal',
              beforeBytes: 6.4e9,
              afterBytes: null,
              ms: 0,
              state: 'skipped',
              reason: 'insufficient_space',
            },
          ],
        },
      },
    };
    const out = captureStdout();
    await dbVacuumFullCommand({ status: true });
    expect(sent.map((request) => `${request.method} ${request.url}`)).toEqual([
      'GET http://127.0.0.1:4517/maintenance/vacuum-full',
    ]);
    const text = out();
    expect(text).toContain('次の起動で打つ印: 立っていません');
    expect(text).toContain('archive=1.00 GB → 0.20 GB（5.0 秒）');
    expect(text).toContain('journal=飛ばした（空き不足。大きさ 6.40 GB）');
  });

  it('--status は印が立っていれば表・空き・立てた人を出し、結果がまだ無ければそう言う', async () => {
    reply = { status: 200, body: { mark: MARK, lastResult: null } };
    const out = captureStdout();
    await dbVacuumFullCommand({ status: true });
    const text = out();
    expect(text).toContain(
      '立っています（表: journal, archive, session_entries、入れた空き 20.00 GB',
    );
    expect(text).toContain('最後に打った結果: まだ打っていません');
  });

  it('--cancel は DELETE で印を下ろす。無ければそう言う', async () => {
    reply = { status: 200, body: { ok: true, cancelled: true } };
    let out = captureStdout();
    await dbVacuumFullCommand({ cancel: true });
    expect(sent[0]?.method).toBe('DELETE');
    expect(out()).toContain('印を下ろしました');
    reply = { status: 200, body: { ok: true, cancelled: false } };
    out = captureStdout();
    await dbVacuumFullCommand({ cancel: true });
    expect(out()).toContain('下ろす印は立っていませんでした');
  });

  it('PostgreSQL でない構成（501）は、立てていないと分かる形で落とす（成功にしない）', async () => {
    reply = {
      status: 501,
      body: { error: 'この構成（PostgreSQL ではない）では使えない（VACUUM FULL は …）' },
    };
    await expect(dbVacuumFullCommand({ availableGb: '5' })).rejects.toThrow(
      /印を立てられませんでした（HTTP 501）: この構成（PostgreSQL ではない）では使えない/,
    );
  });
});
