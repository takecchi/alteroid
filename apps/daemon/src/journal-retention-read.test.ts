import type { CloneHost, Stores } from '@alteroid/core';
import { createAuthProviderRegistry, createAuthService, createMemoryStores } from '@alteroid/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createApp } from './app.js';
import type { AuthPlan } from './auth.js';

const OPERATOR = { authorization: 'Bearer test-token' };
const T0 = Date.parse('2026-06-01T00:00:00.000Z');

let stores: Stores;

const plan: AuthPlan = {
  enabled: true,
  providers: [],
  publicBaseUrl: 'http://127.0.0.1:4517',
  tokenTtlDays: 30,
  description: 'テスト',
};

function buildApp() {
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
    now: () => new Date(T0),
    journalEvents: { subscribe: () => () => undefined },
    auth: {
      plan,
      service: createAuthService({ store: stores.auth, providers: createAuthProviderRegistry([]) }),
    },
  });
}

const doneRow = (newestDeletedAt: string | null) => ({
  type: 'journal_retention' as const,
  mode: 'on' as const,
  phase: 'done' as const,
  classes: [
    {
      class: 'tool_use' as const,
      days: 90,
      before: '2026-03-01T00:00:00.000Z',
      target: { count: 0, capped: false },
      remaining: { count: 0, capped: false },
      oldestAt: null,
      deleted: newestDeletedAt === null ? 0 : 4,
      newestDeletedAt,
      complete: true,
    },
  ],
});

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  stores = createMemoryStores();
});
afterEach(() => {
  vi.useRealTimers();
});

async function getJournal(query: string): Promise<Record<string, unknown>> {
  const response = await buildApp().request(`/journal${query}`, { headers: OPERATOR });
  expect(response.status).toBe(200);
  return (await response.json()) as Record<string, unknown>;
}

describe('GET /journal の retention（保持期間で消した範囲）', () => {
  it('消した範囲にかかる窓には retention が付き、地平（oldestAt / crossesHorizon）とは別の欄', async () => {
    vi.setSystemTime(new Date('2026-02-20T00:00:00.000Z'));
    await stores.journal.append({ type: 'decision', decision: '古い判断', grounds: 'g' });
    vi.setSystemTime(new Date('2026-03-02T05:00:00.000Z'));
    await stores.journal.append(doneRow('2025-12-01T00:00:00.000Z'));

    const body = await getJournal('?type=tool_use&since=2025-11-01T00:00:00.000Z');
    expect(body['retention']).toEqual([
      {
        class: 'tool_use',
        types: ['tool_use'],
        days: 90,
        deletedThroughAt: '2025-12-01T00:00:00.000Z',
      },
    ]);
    expect(body['oldestAt']).toBe('2026-02-20T00:00:00.000Z');
    expect(body['crossesHorizon']).toBe(true);
  });

  it('消した範囲にかからない窓・種別が重ならない窓・何も消していない器では、retention の鍵ごと無い', async () => {
    vi.setSystemTime(new Date('2026-03-02T05:00:00.000Z'));
    await stores.journal.append(doneRow('2025-12-01T00:00:00.000Z'));

    expect(await getJournal('?type=tool_use&since=2026-01-01T00:00:00.000Z')).not.toHaveProperty(
      'retention',
    );
    expect(await getJournal('?type=exchange&since=2025-11-01T00:00:00.000Z')).not.toHaveProperty(
      'retention',
    );

    stores = createMemoryStores();
    await stores.journal.append(doneRow(null));
    const none = await getJournal('?since=2025-11-01T00:00:00.000Z');
    expect(none).not.toHaveProperty('retention');
  });

  describe('実際に読んだ範囲が消した範囲にかかるときだけ付く（journal_read と同じ判定）', () => {
    async function seedTwoRows() {
      vi.setSystemTime(new Date('2025-11-15T00:00:00.000Z'));
      await stores.journal.append({ type: 'decision', decision: '消した範囲の中', grounds: 'g' });
      vi.setSystemTime(new Date('2026-02-20T00:00:00.000Z'));
      await stores.journal.append({ type: 'decision', decision: '新しい判断', grounds: 'g' });
      vi.setSystemTime(new Date('2026-03-02T05:00:00.000Z'));
      await stores.journal.append(doneRow('2025-12-01T00:00:00.000Z'));
    }

    it('since なしで新しい側の1ページだけ（next あり・返した行が新しい）には付かない', async () => {
      await seedTwoRows();
      expect(await getJournal('?limit=1')).not.toHaveProperty('retention');
    });

    it('0件で読み切った呼び（消した区分の種別）には付く', async () => {
      await seedTwoRows();
      expect(await getJournal('?type=tool_use')).toHaveProperty('retention');
    });

    it('asc の先頭ページ（返した行が消した範囲の中）には付き、続きのページには付かない', async () => {
      await seedTwoRows();
      // 区分（tool_use）の種別と重ならない types では付かないので、tool_use を並べる（0件でも types は重なる）
      const first = await getJournal('?type=decision,tool_use&order=asc&limit=1');
      expect(first).toHaveProperty('retention');
      const next = first['next'] as { id: string; at: string };
      const second = await getJournal(
        `?type=decision,tool_use&order=asc&limit=1&afterId=${next.id}&afterAt=${next.at}`,
      );
      expect(second).not.toHaveProperty('retention');
    });

    it('desc で next があっても、返した行のいちばん古い時刻が消した範囲の中なら付く', async () => {
      await seedTwoRows();
      // 全種別を新しい順に2件: journal_retention の行と「新しい判断」（どちらも消した範囲より新しい）
      expect(await getJournal('?limit=2')).not.toHaveProperty('retention');
      // 3件目（古い判断）まで読むと、返した行が消した範囲の中に入る（ここで読み切りでもある）
      expect(await getJournal('?limit=3')).toHaveProperty('retention');
    });
  });
});
