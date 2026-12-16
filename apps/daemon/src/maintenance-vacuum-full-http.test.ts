import {
  createMemoryStores,
  type CloneHost,
  type Stores,
  type VacuumFullControl,
  type VacuumFullMark,
  type VacuumFullResult,
  type VacuumFullState,
} from '@alteroid/core';
import { beforeEach, describe, expect, it } from 'vitest';

import { createApp } from './app.js';
import { judgeIntegrationRoute } from './integration-gate.js';
import { judgeReadTokenRoute } from './read-token-gate.js';

const OPERATOR = { authorization: 'Bearer test-token' };
const JSON_POST = { ...OPERATOR, 'content-type': 'application/json' };
const NOW = new Date('2026-12-17T01:00:00.000Z');
const PATH = '/maintenance/vacuum-full';

// 次の起動で打つ印の器の代わり（PostgreSQL の器そのものは storage-pg の試験が持つ）
function fakeControl(lastResult: VacuumFullResult | null = null): VacuumFullControl & {
  state: VacuumFullState;
} {
  const state: VacuumFullState = { mark: null, lastResult };
  return {
    state,
    read: () => Promise.resolve({ ...state }),
    request: (mark: VacuumFullMark) => {
      state.mark = mark;
      return Promise.resolve();
    },
    cancel: () => {
      const had = state.mark !== null;
      state.mark = null;
      return Promise.resolve(had);
    },
  };
}

let stores: Stores;

beforeEach(() => {
  stores = createMemoryStores();
});

function buildApp(vacuumFull?: VacuumFullControl) {
  return createApp({
    clone: {
      post: () => 'conversation-1',
      postPersisted: () => Promise.resolve('persisted'),
      subscribe: () => () => undefined,
      stop: () => Promise.resolve(),
    } as unknown as CloneHost,
    stores,
    token: 'test-token',
    shutdown: () => undefined,
    now: () => NOW,
    ...(vacuumFull === undefined ? {} : { vacuumFull }),
  });
}

const post = (app: ReturnType<typeof buildApp>, body: unknown) =>
  app.request(PATH, { method: 'POST', headers: JSON_POST, body: JSON.stringify(body) });

async function decisions(): Promise<string[]> {
  const entries = await stores.journal.list();
  return entries.flatMap((entry) => (entry.type === 'decision' ? [entry.decision] : []));
}

describe('POST/GET/DELETE /maintenance/vacuum-full', () => {
  it('⭐ 空き容量の無い印は 400 で断り、印を立てず、日誌にも書かない', async () => {
    const control = fakeControl();
    const app = buildApp(control);
    const response = await post(app, {});
    expect(response.status).toBe(400);
    expect(((await response.json()) as { error: string }).error).toContain('availableBytes');
    expect(control.state.mark).toBeNull();
    expect(await decisions()).toEqual([]);
  });

  it.each([
    ['0', { availableBytes: 0 }],
    ['負', { availableBytes: -1 }],
    ['小数', { availableBytes: 1.5 }],
    ['文字列', { availableBytes: '100' }],
    ['綴り違いの欄（空き容量が無いのと同じ）', { availableByte: 1000 }],
    ['空の表の一覧', { availableBytes: 1000, tables: [] }],
  ])('空き容量・欄の形が不正（%s）は 400', async (_name, body) => {
    const control = fakeControl();
    const response = await post(buildApp(control), body);
    expect(response.status).toBe(400);
    expect(control.state.mark).toBeNull();
  });

  it('⭐ 許可していない表名は 400 で断る（任意の識別子は受けない）', async () => {
    const control = fakeControl();
    const app = buildApp(control);
    for (const tables of [
      ['memory'],
      ['journal', 'memory'],
      ['journal; drop table memory'],
      ['"journal"'],
    ]) {
      const response = await post(app, { availableBytes: 1e9, tables });
      expect(response.status, JSON.stringify(tables)).toBe(400);
    }
    expect(control.state.mark).toBeNull();
  });

  it('表を省けば許可した3つ全部。立てた人・時刻・空き容量を印に載せ、日誌に残し、GET で読める', async () => {
    const control = fakeControl();
    const app = buildApp(control);
    const response = await post(app, { availableBytes: 12_000_000_000 });
    expect(response.status).toBe(200);
    const expected = {
      tables: ['journal', 'archive', 'session_entries'],
      availableBytes: 12_000_000_000,
      requestedBy: '実行環境の持ち主による操作',
      requestedAt: NOW.toISOString(),
    };
    expect(await response.json()).toEqual({ ok: true, mark: expected });
    expect(control.state.mark).toEqual(expected);
    expect(await decisions()).toEqual([
      '次の起動で VACUUM FULL を打つ印を立てた（journal, archive, session_entries）',
    ]);

    const read = await app.request(PATH, { headers: OPERATOR });
    expect(read.status).toBe(200);
    expect(await read.json()).toEqual({ mark: expected, lastResult: null });
  });

  it('表を選べる。重複と順序は許可一覧の並びに揃う', async () => {
    const control = fakeControl();
    const response = await post(buildApp(control), {
      availableBytes: 1e9,
      tables: ['session_entries', 'journal', 'journal'],
    });
    expect(response.status).toBe(200);
    expect(control.state.mark?.tables).toEqual(['journal', 'session_entries']);
  });

  it('GET は最後に打った結果（表ごとの前後の大きさ・飛ばした理由）も返す', async () => {
    const lastResult: VacuumFullResult = {
      at: '2026-12-16T20:00:00.000Z',
      mark: {
        tables: ['journal', 'archive'],
        availableBytes: 8e9,
        requestedBy: 'x',
        requestedAt: '2026-12-16T00:00:00.000Z',
      },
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
    };
    const response = await buildApp(fakeControl(lastResult)).request(PATH, { headers: OPERATOR });
    expect(await response.json()).toEqual({ mark: null, lastResult });
  });

  it('DELETE は印を下ろす。立っていなければ cancelled: false で、日誌は書かない', async () => {
    const control = fakeControl();
    const app = buildApp(control);
    await post(app, { availableBytes: 1e9 });
    const first = await app.request(PATH, { method: 'DELETE', headers: OPERATOR });
    expect(await first.json()).toEqual({ ok: true, cancelled: true });
    expect(control.state.mark).toBeNull();
    const second = await app.request(PATH, { method: 'DELETE', headers: OPERATOR });
    expect(await second.json()).toEqual({ ok: true, cancelled: false });
    // 下ろす日誌は1度だけ（2度目の下ろしは何も下ろしていない）
    expect((await decisions()).toSorted()).toEqual(
      [
        '次の起動で VACUUM FULL を打つ印を立てた（journal, archive, session_entries）',
        '次の起動で VACUUM FULL を打つ印を下ろした',
      ].toSorted(),
    );
  });

  it('⭐ PostgreSQL でない構成（器が無い）では、3つの口とも「この構成では使えない」と 501 を返す', async () => {
    const app = buildApp();
    for (const [method, init] of [
      ['GET', { headers: OPERATOR }],
      ['POST', { headers: JSON_POST, body: JSON.stringify({ availableBytes: 1e9 }) }],
      ['DELETE', { headers: OPERATOR }],
    ] as const) {
      const response = await app.request(PATH, { method, ...init });
      expect(response.status, method).toBe(501);
      expect(((await response.json()) as { error: string }).error).toContain('PostgreSQL ではない');
    }
    expect(await decisions()).toEqual([]);
  });

  it('POST は content-type: application/json が要る（ブラウザの単純リクエストでは立てられない）', async () => {
    const control = fakeControl();
    const response = await buildApp(control).request(PATH, {
      method: 'POST',
      headers: { ...OPERATOR, 'content-type': 'text/plain' },
      body: JSON.stringify({ availableBytes: 1e9 }),
    });
    expect(response.status).toBe(400);
    expect(control.state.mark).toBeNull();
  });

  it('読み取り用のトークン（read）と連携の鍵は、どの口も通れない（許可表に載せない）', () => {
    for (const method of ['GET', 'POST', 'DELETE']) {
      expect(judgeReadTokenRoute(method, PATH).allowed, method).toBe(false);
      expect(judgeIntegrationRoute(method, PATH, 'some-source').allowed, method).toBe(false);
    }
  });
});
