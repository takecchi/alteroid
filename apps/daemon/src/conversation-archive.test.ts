import { createMemoryStores, type CloneHost, type Stores } from '@alteroid/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createApp } from './app.js';

// 同じミリ秒に発言を積む: アーカイブの判定が時刻の比較なら、アーカイブの直後の発言を見落とす
const T0 = Date.parse('2026-10-01T00:00:00.000Z');

let stores: Stores;
let app: ReturnType<typeof createApp>;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(T0);
  stores = createMemoryStores();
  app = createApp({
    clone: {} as unknown as CloneHost,
    stores,
    token: 'test-token',
    shutdown: () => undefined,
  });
});

afterEach(() => {
  vi.useRealTimers();
});

function say(
  conversationId: string,
  role: 'inbound' | 'outbound',
  text: string,
  extra: { turnFailure?: 'failed' | 'held' } = {},
) {
  return stores.journal.append({
    type: 'exchange',
    with: 'human',
    role,
    text,
    conversationId,
    ...extra,
  });
}

const archive = (id: string) => app.request(`/conversations/${id}/archive`, { method: 'POST' });
const unarchive = (id: string) => app.request(`/conversations/${id}/archive`, { method: 'DELETE' });

interface ListBody {
  conversations: { conversationId: string; archived: boolean }[];
  hiddenByLimit: number;
  nextCursor?: string;
  archiveStateUnreadable?: string;
}
async function list(query = ''): Promise<ListBody> {
  return (await (await app.request(`/conversations${query}`)).json()) as ListBody;
}
const idsOf = (body: ListBody) => body.conversations.map((c) => c.conversationId);

async function seed() {
  await say('a', 'inbound', 'a の質問');
  await say('a', 'outbound', 'a の返答');
  await say('b', 'inbound', 'b の質問');
  await say('b', 'outbound', 'b の返答');
}

describe('POST /conversations/:id/archive', () => {
  it('その会話の最新の人間との往復の行を記録し、その行を応答に返す', async () => {
    await seed();
    const latest = await say('b', 'outbound', 'b の最新');
    const response = await archive('b');
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      conversationId: 'b',
      archived: true,
      archivedThrough: { id: latest.id, at: latest.at },
      archivedAt: new Date(T0).toISOString(),
    });
    const stored = await stores.conversationArchives.read();
    expect(stored.state === 'ok' ? stored.records['b']?.through : undefined).toEqual({
      id: latest.id,
      at: latest.at,
    });
  });

  it('冪等: 2度呼んでも同じ記録で、アーカイブ済みのまま', async () => {
    await seed();
    const first = (await (await archive('b')).json()) as { archivedThrough: unknown };
    const secondResponse = await archive('b');
    expect(secondResponse.status).toBe(200);
    expect(((await secondResponse.json()) as { archivedThrough: unknown }).archivedThrough).toEqual(
      first.archivedThrough,
    );
    expect(idsOf(await list())).toEqual(['a']);
  });

  it('会話が無ければ 404（conversation_not_found）。記録は作らない', async () => {
    await seed();
    const response = await archive('nope');
    expect(response.status).toBe(404);
    expect(await response.json()).toMatchObject({ code: 'conversation_not_found' });
    expect(await stores.conversationArchives.read()).toEqual({ state: 'ok', records: {} });
  });

  it('マネージャーとの往復だけの会話は、人間との会話ではないので 404', async () => {
    await stores.journal.append({
      type: 'exchange',
      with: 'manager',
      role: 'outbound',
      text: '内部',
      conversationId: 'm',
    });
    expect((await archive('m')).status).toBe(404);
  });

  it('前方一致では引かない（略記の id は 404）', async () => {
    await seed();
    await say('bf63fd3d-93d2-4f22-b2dc-9fd99662d4f3', 'inbound', '長い id');
    expect((await archive('bf63fd3d')).status).toBe(404);
  });
});

describe('DELETE /conversations/:id/archive', () => {
  it('解除すると一覧へ戻る', async () => {
    await seed();
    await archive('b');
    expect(idsOf(await list())).toEqual(['a']);
    const response = await unarchive('b');
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ conversationId: 'b', archived: false });
    expect(idsOf(await list())).toEqual(['b', 'a']);
  });

  it('記録が無くても 200（アーカイブしていない会話・存在しない会話でも）', async () => {
    await seed();
    for (const id of ['a', 'nope']) {
      const response = await unarchive(id);
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ conversationId: id, archived: false });
    }
  });
});

describe('GET /conversations の archived クエリ', () => {
  it('既定はアーカイブ済みを隠す（exclude と同じ）。各会話に archived が載る', async () => {
    await seed();
    await archive('b');
    const body = await list();
    expect(idsOf(body)).toEqual(['a']);
    expect(body.conversations[0]?.archived).toBe(false);
    expect(idsOf(await list('?archived=exclude'))).toEqual(['a']);
  });

  it('only はアーカイブ済みだけ、include は全部（archived 付き）', async () => {
    await seed();
    await archive('b');
    const only = await list('?archived=only');
    expect(only.conversations.map((c) => [c.conversationId, c.archived])).toEqual([['b', true]]);
    const all = await list('?archived=include');
    expect(all.conversations.map((c) => [c.conversationId, c.archived])).toEqual([
      ['b', true],
      ['a', false],
    ]);
  });

  it('値が不正なら 400（真偽へ丸めない）', async () => {
    expect((await app.request('/conversations?archived=false')).status).toBe(400);
    expect((await app.request('/conversations?archived=1')).status).toBe(400);
  });

  it('アーカイブ後に人間の発言が来ると、既定の一覧へ戻る（同じミリ秒でも）', async () => {
    await seed();
    await archive('b');
    expect(idsOf(await list())).toEqual(['a']);
    await say('b', 'inbound', 'また話したい');
    const body = await list();
    expect(body.conversations.map((c) => [c.conversationId, c.archived])).toEqual([
      ['b', false],
      ['a', false],
    ]);
    expect(idsOf(await list('?archived=only'))).toEqual([]);
  });

  it('アーカイブ後にクローン側の発言・失敗の知らせが来ても、既定の一覧へ戻る', async () => {
    await seed();
    await archive('a');
    await archive('b');
    expect(idsOf(await list())).toEqual([]);
    await say('a', 'outbound', 'クローンから話しかける');
    await say('b', 'outbound', '失敗した', { turnFailure: 'failed' });
    expect(idsOf(await list()).sort()).toEqual(['a', 'b']);
  });

  it('limit は絞り込みの後に効く: 新しい会話がアーカイブ済みでも、頁は limit まで埋まる', async () => {
    for (const id of ['c1', 'c2', 'c3', 'c4']) {
      await say(id, 'inbound', `${id} の質問`);
    }
    await archive('c4');
    await archive('c3');
    const first = await list('?limit=1');
    expect(idsOf(first)).toEqual(['c2']);
    expect(first.hiddenByLimit).toBe(1);
    expect(first.nextCursor).toBeDefined();
    const second = await list(`?limit=1&cursor=${first.nextCursor}`);
    expect(idsOf(second)).toEqual(['c1']);
    expect(second.hiddenByLimit).toBe(0);
  });
});

describe('GET /conversations/:id の archived', () => {
  const detailOf = async (id: string) =>
    (await (await app.request(`/conversations/${id}`)).json()) as { archived: boolean };

  it('アーカイブしていれば真。アーカイブしていても中身は読める', async () => {
    await seed();
    expect((await detailOf('b')).archived).toBe(false);
    await archive('b');
    const response = await app.request('/conversations/b');
    expect(response.status).toBe(200);
    const body = (await response.json()) as { archived: boolean; messages: unknown[] };
    expect(body.archived).toBe(true);
    expect(body.messages).toHaveLength(2);
  });

  it('新しい発言が来ると偽に戻る。解除しても偽', async () => {
    await seed();
    await archive('b');
    await say('b', 'outbound', 'クローンの新しい発言');
    expect((await detailOf('b')).archived).toBe(false);
    await archive('b');
    expect((await detailOf('b')).archived).toBe(true);
    await unarchive('b');
    expect((await detailOf('b')).archived).toBe(false);
  });
});

describe('アーカイブの記録が読めないとき', () => {
  it('どれもアーカイブ済みでないとして全部出し、archiveStateUnreadable に理由を載せる', async () => {
    await seed();
    await archive('b');
    stores.conversationArchives.read = async () => ({
      state: 'unreadable',
      reason: '壊れている',
    });
    const body = await list();
    expect(idsOf(body)).toEqual(['b', 'a']);
    expect(body.conversations.every((c) => !c.archived)).toBe(true);
    expect(body.archiveStateUnreadable).toBe('壊れている');
    const detail = (await (await app.request('/conversations/b')).json()) as {
      archived: boolean;
      archiveStateUnreadable?: string;
    };
    expect(detail).toMatchObject({ archived: false, archiveStateUnreadable: '壊れている' });
  });
});
