import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  isConversationArchived,
  loadConversationArchiveView,
  matchesArchiveFilter,
  type ConversationArchiveView,
} from './conversation-archive.js';
import { verifyConversationArchiveStoreContract } from './conversation-archive-contract.js';
import { readConversationPage, type ConversationCursor } from './conversation.js';
import { createMemoryStores } from './testing.js';

const viewOf = (records: Record<string, string>): ConversationArchiveView => ({
  records: Object.fromEntries(
    Object.entries(records).map(([conversationId, id]) => [
      conversationId,
      { through: { id, at: '2026-10-01T00:00:00.000Z' }, archivedAt: '2026-10-01T00:00:00.000Z' },
    ]),
  ),
});

describe('isConversationArchived', () => {
  it('最新の行の id が記録の id と一致するときだけ真', () => {
    const view = viewOf({ c1: 'row-1' });
    expect(isConversationArchived(view, 'c1', 'row-1')).toBe(true);
    expect(isConversationArchived(view, 'c1', 'row-2')).toBe(false);
  });

  it('記録が無い会話・行が無い会話は偽', () => {
    const view = viewOf({ c1: 'row-1' });
    expect(isConversationArchived(view, 'c2', 'row-1')).toBe(false);
    expect(isConversationArchived(view, 'c1', undefined)).toBe(false);
    expect(isConversationArchived({ records: {} }, 'c1', 'row-1')).toBe(false);
  });

  it('会話 id が Object の継承プロパティ名でも、記録と取り違えない', () => {
    expect(isConversationArchived({ records: {} }, 'constructor', 'row-1')).toBe(false);
    expect(isConversationArchived({ records: {} }, '__proto__', 'row-1')).toBe(false);
  });
});

describe('matchesArchiveFilter', () => {
  it.each([
    ['exclude', true, false],
    ['exclude', false, true],
    ['only', true, true],
    ['only', false, false],
    ['include', true, true],
    ['include', false, true],
  ] as const)('%s: archived=%s なら %s', (filter, archived, expected) => {
    expect(matchesArchiveFilter(archived, filter)).toBe(expected);
  });
});

describe('loadConversationArchiveView', () => {
  it('記録を読んで返す', async () => {
    const { conversationArchives } = createMemoryStores();
    await conversationArchives.archive('c1', { id: 'row-1', at: '2026-10-01T00:00:00.000Z' });
    const view = await loadConversationArchiveView(conversationArchives);
    expect(view.unreadable).toBeUndefined();
    expect(view.records['c1']?.through.id).toBe('row-1');
  });

  it('読めない器は、記録を空として返し unreadable に理由を載せる（どれもアーカイブ済みにしない）', async () => {
    const { conversationArchives } = createMemoryStores();
    const broken = {
      ...conversationArchives,
      read: async () => ({ state: 'unreadable' as const, reason: '壊れている' }),
    };
    expect(await loadConversationArchiveView(broken)).toEqual({
      records: {},
      unreadable: '壊れている',
    });
  });
});

describe('ConversationArchiveStore（インメモリ）', () => {
  it('器の契約（3実装で同じことを測る）', async () => {
    await verifyConversationArchiveStoreContract(createMemoryStores().conversationArchives);
  });
});

describe('readConversationPage のアーカイブ', () => {
  // 同じミリ秒に積む: 時刻の比較で判定していると、アーカイブの直後の発言を見落とす
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Date.parse('2026-10-01T00:00:00.000Z'));
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  async function setup(conversationIds: string[]) {
    const stores = createMemoryStores();
    const heads = new Map<string, { id: string; at: string }>();
    for (const conversationId of conversationIds) {
      await stores.journal.append({
        type: 'exchange',
        with: 'human',
        role: 'inbound',
        text: `${conversationId} の質問`,
        conversationId,
      });
      const reply = await stores.journal.append({
        type: 'exchange',
        with: 'human',
        role: 'outbound',
        text: `${conversationId} の返答`,
        conversationId,
      });
      heads.set(conversationId, { id: reply.id, at: reply.at });
    }
    const archive = async (conversationId: string) => {
      const through = heads.get(conversationId);
      if (through === undefined) throw new Error(`会話 ${conversationId} が無い`);
      await stores.conversationArchives.archive(conversationId, through);
    };
    const page = async (
      options: {
        archived?: 'exclude' | 'only' | 'include';
        limit?: number;
        cursor?: ConversationCursor;
        withView?: boolean;
      } = {},
    ) =>
      readConversationPage(stores.journal, {
        limit: options.limit ?? 20,
        scan: 2000,
        ...(options.cursor === undefined ? {} : { cursor: options.cursor }),
        ...(options.withView === false
          ? {}
          : { archiveView: await loadConversationArchiveView(stores.conversationArchives) }),
        ...(options.archived === undefined ? {} : { archived: options.archived }),
      });
    return { stores, archive, page };
  }

  const idsOf = (page: { conversations: { conversationId: string }[] }) =>
    page.conversations.map((conversation) => conversation.conversationId);

  it('フィルタを渡さなければ、アーカイブ済みも含めて今までどおり全部出る（クローンの道具と同じ呼び方）', async () => {
    const { archive, page } = await setup(['a', 'b', 'c']);
    await archive('b');
    const withoutView = await page({ withView: false });
    expect(idsOf(withoutView)).toEqual(['c', 'b', 'a']);
    expect(withoutView.conversations.every((conversation) => !conversation.archived)).toBe(true);
    const withView = await page();
    expect(idsOf(withView)).toEqual(['c', 'b', 'a']);
    expect(withView.conversations.map((conversation) => conversation.archived)).toEqual([
      false,
      true,
      false,
    ]);
  });

  it('exclude はアーカイブ済みを隠し、only はアーカイブ済みだけを出し、include は全部出す', async () => {
    const { archive, page } = await setup(['a', 'b', 'c']);
    await archive('b');
    expect(idsOf(await page({ archived: 'exclude' }))).toEqual(['c', 'a']);
    const only = await page({ archived: 'only' });
    expect(idsOf(only)).toEqual(['b']);
    expect(only.conversations[0]?.archived).toBe(true);
    expect(idsOf(await page({ archived: 'include' }))).toEqual(['c', 'b', 'a']);
  });

  it('アーカイブ後に人間の発言が積まれると、exclude の一覧へ戻り archived は偽になる（同じミリ秒でも）', async () => {
    const { stores, archive, page } = await setup(['a', 'b']);
    await archive('a');
    expect(idsOf(await page({ archived: 'exclude' }))).toEqual(['b']);
    await stores.journal.append({
      type: 'exchange',
      with: 'human',
      role: 'inbound',
      text: 'また話したい',
      conversationId: 'a',
    });
    const after = await page({ archived: 'exclude' });
    expect(idsOf(after)).toEqual(['a', 'b']);
    expect(after.conversations[0]?.archived).toBe(false);
    expect(idsOf(await page({ archived: 'only' }))).toEqual([]);
  });

  it('アーカイブ後にクローン側の発言（task_say など）が積まれると、exclude の一覧へ戻り archived は偽になる', async () => {
    const { stores, archive, page } = await setup(['a', 'b']);
    await archive('a');
    await stores.journal.append({
      type: 'exchange',
      with: 'human',
      role: 'outbound',
      text: 'クローンから話しかける',
      conversationId: 'a',
    });
    const after = await page({ archived: 'exclude' });
    expect(idsOf(after)).toEqual(['a', 'b']);
    expect(after.conversations[0]?.archived).toBe(false);
  });

  it('アーカイブ後に失敗の知らせが積まれても、一覧へ戻る', async () => {
    const { stores, archive, page } = await setup(['a']);
    await archive('a');
    await stores.journal.append({
      type: 'exchange',
      with: 'human',
      role: 'outbound',
      text: '失敗した',
      conversationId: 'a',
      turnFailure: 'failed',
    });
    expect(idsOf(await page({ archived: 'exclude' }))).toEqual(['a']);
  });

  it('戻った会話をもう1度アーカイブすると、また隠れる', async () => {
    const { stores, archive, page } = await setup(['a']);
    await archive('a');
    const reply = await stores.journal.append({
      type: 'exchange',
      with: 'human',
      role: 'outbound',
      text: '続き',
      conversationId: 'a',
    });
    await stores.conversationArchives.archive('a', { id: reply.id, at: reply.at });
    expect(idsOf(await page({ archived: 'exclude' }))).toEqual([]);
  });

  it('limit は絞り込みの後の会話に効く（新しい側がアーカイブ済みでも頁がやせない）', async () => {
    const { archive, page } = await setup(['a', 'b', 'c', 'd', 'e']);
    await archive('e');
    await archive('d');
    const first = await page({ archived: 'exclude', limit: 2 });
    expect(idsOf(first)).toEqual(['c', 'b']);
    expect(first.hiddenByLimit).toBe(1);
    expect(first.next).not.toBeNull();
    const second = await page({ archived: 'exclude', limit: 2, ...cursorOf(first.next) });
    expect(idsOf(second)).toEqual(['a']);
    expect(second.hiddenByLimit).toBe(0);

    const only = await page({ archived: 'only', limit: 1 });
    expect(idsOf(only)).toEqual(['e']);
    expect(only.hiddenByLimit).toBe(1);
  });

  it('継続点から読む頁でも、頁に載る会話の archived は会話全体の最新の行で決まる', async () => {
    const { archive, page } = await setup(['a', 'b', 'c', 'd', 'e']);
    await archive('a');
    await archive('c');
    const first = await page({ archived: 'include', limit: 2 });
    expect(idsOf(first)).toEqual(['e', 'd']);
    const second = await page({ archived: 'include', limit: 2, ...cursorOf(first.next) });
    expect(second.conversations.map((c) => [c.conversationId, c.archived])).toEqual([
      ['c', true],
      ['b', false],
    ]);
    const third = await page({ archived: 'include', limit: 2, ...cursorOf(second.next) });
    expect(third.conversations.map((c) => [c.conversationId, c.archived])).toEqual([['a', true]]);
  });

  function cursorOf(next: ConversationCursor | null): { cursor?: ConversationCursor } {
    return next === null ? {} : { cursor: next };
  }
});
