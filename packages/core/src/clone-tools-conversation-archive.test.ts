import { describe, expect, it } from 'vitest';

import { loadConversationArchiveView } from './conversation-archive.js';
import { readConversationPage } from './conversation.js';
import type { Stores } from './store.js';
import { createMemoryStores } from './testing.js';
import { createCloneTools } from './tools.js';

function tools(stores: Stores) {
  const list = createCloneTools({
    stores,
    emit: () => undefined,
    memoryCause: () => 'clone',
    conversationId: () => undefined,
  });
  return async (name: string, args: Record<string, unknown>): Promise<string> => {
    const found = list.find((entry) => entry.name === name);
    if (!found) throw new Error(`道具 ${name} が無い`);
    const result = (await found.handler(args as never, {} as never)) as {
      content: { text: string }[];
    };
    return result.content.map((part) => part.text).join('');
  };
}

async function say(
  stores: Stores,
  conversationId: string,
  role: 'inbound' | 'outbound' = 'inbound',
) {
  await stores.journal.append({
    type: 'exchange',
    with: 'human',
    role,
    text: `${conversationId} の発言`,
    conversationId,
  });
}

// 古い順に1会話ずつ積む（最後に積んだものが一覧の先頭）
async function seed(stores: Stores, ids: readonly string[]) {
  for (const id of ids) await say(stores, id);
}

async function listIds(
  stores: Stores,
  archived: 'exclude' | 'only' | 'include',
): Promise<string[]> {
  const page = await readConversationPage(stores.journal, {
    limit: 200,
    scan: 2000,
    archiveView: await loadConversationArchiveView(stores.conversationArchives),
    archived,
  });
  return page.conversations.map((conversation) => conversation.conversationId);
}

async function decisions(stores: Stores) {
  return (await stores.journal.list({ types: ['decision'], order: 'asc' })).filter(
    (entry) => entry.type === 'decision',
  );
}

async function recordedIds(stores: Stores): Promise<string[]> {
  const read = await stores.conversationArchives.read();
  return read.state === 'ok' ? Object.keys(read.records).sort() : [];
}

// 会話は在る（前方一致の候補には出る）が、最新の行を引けない状態にする
function breakLatestRow(stores: Stores, conversationId: string) {
  const original = stores.journal.listPage.bind(stores.journal);
  stores.journal.listPage = async (query) =>
    query?.conversationId === conversationId ? { entries: [], next: null } : original(query);
  const originalPrefix = stores.journal.conversationIdsWithPrefix.bind(stores.journal);
  stores.journal.conversationIdsWithPrefix = async (query) => [
    ...new Set([
      ...(await originalPrefix(query)),
      ...(query.prefix === conversationId ? [conversationId] : []),
    ]),
  ];
}

describe('conversation_archive — conversationIds', () => {
  it('アーカイブした会話は一覧（exclude）から消え、日誌に decision が1行・id が全部載る', async () => {
    const stores = createMemoryStores();
    await seed(stores, ['a', 'b', 'c']);
    const call = tools(stores);

    const out = await call('conversation_archive', {
      conversationIds: ['a', 'b'],
      reason: '済んだ会話',
    });

    expect(out.split('\n')[0]).toContain('**2 件をアーカイブした**（理由: 済んだ会話）');
    expect(out.split('\n')[0]).toContain('戻すには conversation_unarchive に id を渡す');
    expect(await listIds(stores, 'exclude')).toEqual(['c']);
    expect((await listIds(stores, 'only')).sort()).toEqual(['a', 'b']);
    const rows = await decisions(stores);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      type: 'decision',
      decision: '会話をアーカイブする（2 件）: 済んだ会話\n選び方: conversationIds 指定\nid: a b',
    });
    expect(rows[0]).toMatchObject({
      grounds: expect.stringContaining('自分で conversation_archive して会話を一覧から隠した'),
    });
  });

  it('すでにアーカイブ済み・存在しない id・最新の行が読めない会話は件ごとに分かれ、日誌には「アーカイブする」分だけ載る', async () => {
    const stores = createMemoryStores();
    await seed(stores, ['done', 'fresh', 'broken']);
    const call = tools(stores);
    await call('conversation_archive', { conversationIds: ['done'], reason: '先に' });
    breakLatestRow(stores, 'broken');

    const out = await call('conversation_archive', {
      conversationIds: ['done', 'nope', 'broken', 'fresh'],
      reason: '仕分け',
    });

    expect(out).toContain('**1 件をアーカイブした**');
    expect(out).toContain('アーカイブした（1 件）: fresh');
    expect(out).toContain('すでにアーカイブ済み（1 件。記録は書き直していない）: done');
    expect(out).toContain('会話が無い（1 件。何もしていない）:');
    expect(out).toContain('nope: 会話 nope は無い');
    expect(out).toContain(
      '最新の発言が読めない（1 件。形が合わない壊れた行。記録は動かしていない）: broken',
    );
    expect(await recordedIds(stores)).toEqual(['done', 'fresh']);
    const rows = await decisions(stores);
    expect(rows.map((row) => (row as { decision: string }).decision)).toEqual([
      '会話をアーカイブする（1 件）: 先に\n選び方: conversationIds 指定\nid: done',
      '会話をアーカイブする（1 件）: 仕分け\n選び方: conversationIds 指定\nid: fresh',
    ]);
  });

  it('1件もアーカイブしなければ日誌は書かず、1行目が「1 件もアーカイブしていない」になる', async () => {
    const stores = createMemoryStores();
    await seed(stores, ['a']);
    const call = tools(stores);

    const out = await call('conversation_archive', { conversationIds: ['nope'], reason: 'r' });

    expect(out.split('\n')[0]).toBe('**1 件もアーカイブしていない**（理由: r）。');
    expect(await decisions(stores)).toEqual([]);
    expect(await recordedIds(stores)).toEqual([]);
  });

  it('重複した id は1つに畳み、畳んだことを応答に書く（日誌にも1回だけ）', async () => {
    const stores = createMemoryStores();
    await seed(stores, ['a']);
    const call = tools(stores);

    const out = await call('conversation_archive', {
      conversationIds: ['a', 'a', 'a'],
      reason: 'r',
    });

    expect(out).toContain('重複した id を畳んだ（渡された 3 件 → 1 件）');
    expect(((await decisions(stores))[0] as { decision: string }).decision).toContain('（1 件）');
  });

  it('アーカイブ後に新しい発言が来ると一覧へ戻り、もう一度アーカイブできる（すでに済み扱いにならない）', async () => {
    const stores = createMemoryStores();
    await seed(stores, ['a', 'b']);
    const call = tools(stores);
    await call('conversation_archive', { conversationIds: ['a'], reason: 'r' });
    expect(await listIds(stores, 'exclude')).toEqual(['b']);

    await say(stores, 'a', 'outbound');

    expect(await listIds(stores, 'exclude')).toEqual(['a', 'b']);
    const again = await call('conversation_archive', { conversationIds: ['a'], reason: 'r2' });
    expect(again).toContain('**1 件をアーカイブした**');
    expect(again).not.toContain('すでにアーカイブ済み');
  });

  it('limit を conversationIds と一緒に渡しても断らず、効かないと注記する', async () => {
    const stores = createMemoryStores();
    await seed(stores, ['a', 'b']);
    const out = await tools(stores)('conversation_archive', {
      conversationIds: ['a', 'b'],
      limit: 1,
      reason: 'r',
    });
    expect(out).toContain('**2 件をアーカイブした**');
    expect(out).toContain('limit=1 は conversationIds のときは効かない');
  });
});

describe('conversation_archive — keepNewest', () => {
  it('新しい 2 本を残し、古い 3 本だけアーカイブする（日誌に選び方が載る）', async () => {
    const stores = createMemoryStores();
    await seed(stores, ['c1', 'c2', 'c3', 'c4', 'c5']);
    const call = tools(stores);

    const out = await call('conversation_archive', { keepNewest: 2, reason: '古い会話を片付ける' });

    expect(out).toContain('**3 件をアーカイブした**');
    expect(out).toContain(
      'アーカイブ済みでない会話を新しい順に 2 件残し、その先の 3 件を対象にした（keepNewest=2）',
    );
    expect(await listIds(stores, 'exclude')).toEqual(['c5', 'c4']);
    expect((await listIds(stores, 'only')).sort()).toEqual(['c1', 'c2', 'c3']);
    const [row] = await decisions(stores);
    expect((row as { decision: string }).decision).toBe(
      '会話をアーカイブする（3 件）: 古い会話を片付ける\n選び方: keepNewest=2（limit=100）\nid: c3 c2 c1',
    );
  });

  it('limit で切れたら新しい側から対象にし、残りがあると言い、同じ呼びのもう一度で続きが処理される', async () => {
    const stores = createMemoryStores();
    await seed(stores, ['c1', 'c2', 'c3', 'c4', 'c5']);
    const call = tools(stores);

    const first = await call('conversation_archive', { keepNewest: 1, limit: 2, reason: 'r' });

    expect(first).toContain('**2 件をアーカイブした**');
    expect(first).toContain('アーカイブした（2 件）: c4 c3');
    expect(first).toContain('少なくとも 1 件が残っている');
    expect(first).toContain('同じ keepNewest=1 でもう一度呼べば続きを処理できる');
    expect(await listIds(stores, 'exclude')).toEqual(['c5', 'c2', 'c1']);

    const second = await call('conversation_archive', { keepNewest: 1, limit: 2, reason: 'r' });

    expect(second).toContain('**2 件をアーカイブした**');
    expect(second).not.toContain('少なくとも 1 件が残っている');
    expect(await listIds(stores, 'exclude')).toEqual(['c5']);
  });

  it('アーカイブ済みでない会話が keepNewest 以下なら、1件もアーカイブしない', async () => {
    const stores = createMemoryStores();
    await seed(stores, ['a', 'b']);
    const out = await tools(stores)('conversation_archive', { keepNewest: 5, reason: 'r' });
    expect(out.split('\n')[0]).toBe('**1 件もアーカイブしていない**（理由: r）。');
    expect(await decisions(stores)).toEqual([]);
  });

  it('keepNewest=0 は全部が対象（アーカイブ済みは数えない）', async () => {
    const stores = createMemoryStores();
    await seed(stores, ['a', 'b', 'c']);
    const call = tools(stores);
    await call('conversation_archive', { conversationIds: ['c'], reason: 'r' });

    const out = await call('conversation_archive', { keepNewest: 0, reason: 'r' });

    expect(out).toContain('**2 件をアーカイブした**');
    expect(await listIds(stores, 'exclude')).toEqual([]);
  });
});

describe('conversation_archive — 引数の断り（何も書かない）', () => {
  it.each([
    ['両方', { conversationIds: ['a'], keepNewest: 1, reason: 'r' }, 'が両方渡されている'],
    ['どちらも無し', { reason: 'r' }, 'どちらも渡されていない'],
    ['keepNewest が負', { keepNewest: -1, reason: 'r' }, 'keepNewest -1 は使えない'],
    ['keepNewest が小数', { keepNewest: 1.5, reason: 'r' }, 'keepNewest 1.5 は使えない'],
    ['limit が 0', { keepNewest: 1, limit: 0, reason: 'r' }, 'limit 0 は使えない'],
    ['limit が 101', { keepNewest: 1, limit: 101, reason: 'r' }, 'limit 101 は使えない'],
    [
      'conversationIds が空配列',
      { conversationIds: [], reason: 'r' },
      'conversationIds は使えない',
    ],
    [
      'conversationIds が 101 件',
      { conversationIds: Array.from({ length: 101 }, (_, i) => `c${i}`), reason: 'r' },
      'conversationIds は使えない',
    ],
    ['空文字の要素', { conversationIds: [''], reason: 'r' }, 'conversationIds は使えない'],
    ['NUL だけの要素', { conversationIds: ['\0'], reason: 'r' }, 'conversationIds は使えない'],
    ['reason が空', { conversationIds: ['a'], reason: '' }, 'reason は使えない'],
    ['reason が空白だけ', { conversationIds: ['a'], reason: '  ' }, 'reason は使えない'],
    ['reason が NUL だけ', { conversationIds: ['a'], reason: '\0' }, 'reason は使えない'],
  ] as const)('%s', async (_label, args, expected) => {
    const stores = createMemoryStores();
    await seed(stores, ['a', 'b']);

    const out = await tools(stores)('conversation_archive', args as Record<string, unknown>);

    expect(out).toContain(expected);
    expect(await decisions(stores)).toEqual([]);
    expect(await recordedIds(stores)).toEqual([]);
  });

  it('NUL を含む id は会話が無い扱いで、記録の鍵には使わない', async () => {
    const stores = createMemoryStores();
    await seed(stores, ['a']);
    const out = await tools(stores)('conversation_archive', {
      conversationIds: ['a\0b'],
      reason: 'r',
    });
    expect(out).toContain('**1 件もアーカイブしていない**');
    expect(out).toContain('NUL を含む値は使えない');
    expect(await recordedIds(stores)).toEqual([]);
  });
});

describe('conversation_archive — 日誌が先（journal-first）', () => {
  it('日誌の書き込みが落ちたら、記録は1件も書かれない', async () => {
    const stores = createMemoryStores();
    await seed(stores, ['a', 'b']);
    stores.journal.append = () => Promise.reject(new Error('日誌が落ちた（テスト用）'));
    const call = tools(stores);

    await expect(
      call('conversation_archive', { conversationIds: ['a', 'b'], reason: 'r' }),
    ).rejects.toThrow('未記録・行為は起きていない・やり直してよい');

    expect(await recordedIds(stores)).toEqual([]);
    expect(await listIds(stores, 'exclude')).toEqual(['b', 'a']);
  });

  it('日誌の後で記録が途中で落ちたら、書けた id と書けていない id を ⚠ で先頭に出す', async () => {
    const stores = createMemoryStores();
    await seed(stores, ['a', 'b', 'c']);
    const original = stores.conversationArchives.archive.bind(stores.conversationArchives);
    let calls = 0;
    stores.conversationArchives.archive = async (id, through) => {
      calls += 1;
      if (calls === 2) throw new Error('記録が落ちた（テスト用）');
      return original(id, through);
    };

    const out = await tools(stores)('conversation_archive', {
      conversationIds: ['a', 'b', 'c'],
      reason: 'r',
    });

    expect(out.split('\n')[0]).toContain('⚠⚠ アーカイブは途中で止まった（1/3 件）');
    expect(out).toContain('書けた id: a');
    expect(out).toContain('書けていない id: b c');
    expect(out).toContain('日誌には全件が「アーカイブする」として載っている');
    expect(await recordedIds(stores)).toEqual(['a']);
    expect(((await decisions(stores))[0] as { decision: string }).decision).toContain('id: a b c');
  });
});

describe('conversation_archive — アーカイブの記録が読めないとき', () => {
  it('理由と「どれもアーカイブ済みでないとして扱った」を ⚠ で書く', async () => {
    const stores = createMemoryStores();
    await seed(stores, ['a']);
    stores.conversationArchives.read = async () => ({ state: 'unreadable', reason: '壊れている' });

    const out = await tools(stores)('conversation_archive', {
      conversationIds: ['a'],
      reason: 'r',
    });

    expect(out).toContain(
      '⚠ アーカイブの記録が読めない（壊れている）。どれもアーカイブ済みでないとして扱った',
    );
  });
});

describe('conversation_unarchive', () => {
  it('解除した・もともとアーカイブ済みでなかった・存在しない id を件ごとに返し、日誌は解除した分だけ', async () => {
    const stores = createMemoryStores();
    await seed(stores, ['a', 'b']);
    const call = tools(stores);
    await call('conversation_archive', { conversationIds: ['a'], reason: 'r' });

    const out = await call('conversation_unarchive', {
      conversationIds: ['a', 'b', 'nope'],
      reason: '戻す',
    });

    expect(out.split('\n')[0]).toContain('**1 件のアーカイブを解除した**（理由: 戻す）');
    expect(out).toContain('解除した（1 件）: a');
    expect(out).toContain('もともとアーカイブ済みでなかった（2 件）:');
    expect(out).toContain('  b');
    expect(out).toContain('nope: 会話 nope は無い');
    expect(await listIds(stores, 'exclude')).toEqual(['b', 'a']);
    const rows = await decisions(stores);
    expect(rows).toHaveLength(2);
    expect((rows[1] as { decision: string }).decision).toBe(
      '会話のアーカイブを解除する（1 件）: 戻す\nid: a',
    );
  });

  it('解除する対象が無ければ日誌は書かず、断らず成功として返す', async () => {
    const stores = createMemoryStores();
    await seed(stores, ['a']);

    const out = await tools(stores)('conversation_unarchive', {
      conversationIds: ['a', 'nope'],
      reason: 'r',
    });

    expect(out.split('\n')[0]).toContain('**1 件も解除していない**');
    expect(await decisions(stores)).toEqual([]);
  });

  it('日誌の書き込みが落ちたら、記録は消えない', async () => {
    const stores = createMemoryStores();
    await seed(stores, ['a']);
    const call = tools(stores);
    await call('conversation_archive', { conversationIds: ['a'], reason: 'r' });
    stores.journal.append = () => Promise.reject(new Error('日誌が落ちた（テスト用）'));

    await expect(
      call('conversation_unarchive', { conversationIds: ['a'], reason: 'r' }),
    ).rejects.toThrow('未記録・行為は起きていない');

    expect(await recordedIds(stores)).toEqual(['a']);
  });

  it.each([
    ['空配列', { conversationIds: [], reason: 'r' }, 'conversationIds は使えない'],
    [
      '101 件',
      { conversationIds: Array.from({ length: 101 }, (_, i) => `c${i}`), reason: 'r' },
      'conversationIds は使えない',
    ],
    ['reason が空', { conversationIds: ['a'], reason: '' }, 'reason は使えない'],
  ] as const)('引数の断り（%s）: 何も書かない', async (_label, args, expected) => {
    const stores = createMemoryStores();
    await seed(stores, ['a']);
    const call = tools(stores);
    await call('conversation_archive', { conversationIds: ['a'], reason: 'r' });
    const journalBefore = (await decisions(stores)).length;

    const out = await call('conversation_unarchive', args as Record<string, unknown>);

    expect(out).toContain(expected);
    expect(await recordedIds(stores)).toEqual(['a']);
    expect((await decisions(stores)).length).toBe(journalBefore);
  });
});

describe('conversation_read — 一覧のアーカイブの印と archived', () => {
  async function archived(stores: Stores, ...ids: string[]) {
    await tools(stores)('conversation_archive', { conversationIds: ids, reason: 'r' });
  }

  it('既定は全部出し、アーカイブ済みの行に [アーカイブ済み] の印が付く', async () => {
    const stores = createMemoryStores();
    await seed(stores, ['a', 'b', 'c']);
    await archived(stores, 'b');

    const out = await tools(stores)('conversation_read', {});

    expect(out).toMatch(/^c 2/m);
    expect(out).toMatch(/^b \[アーカイブ済み\] 2/m);
    expect(out).toMatch(/^a 2/m);
    expect(out.match(/\[アーカイブ済み\]/g)).toHaveLength(1);
  });

  it('archived=only はアーカイブ済みだけ、exclude は隠す', async () => {
    const stores = createMemoryStores();
    await seed(stores, ['a', 'b', 'c']);
    await archived(stores, 'b');
    const call = tools(stores);

    const only = await call('conversation_read', { archived: 'only' });
    const exclude = await call('conversation_read', { archived: 'exclude' });

    expect(only).toMatch(/^b \[アーカイブ済み\]/m);
    expect(only).not.toMatch(/^[ac] /m);
    expect(exclude).toMatch(/^c /m);
    expect(exclude).toMatch(/^a /m);
    expect(exclude).not.toContain('[アーカイブ済み]');
  });

  it('archived で絞って空になったら「会話はまだ無い」と言い切らず、条件を名指す', async () => {
    const stores = createMemoryStores();
    await seed(stores, ['a']);

    const out = await tools(stores)('conversation_read', { archived: 'only' });

    expect(out).toContain('この条件（archived=only）に当たる会話は');
    expect(out).not.toContain('会話はまだ無い');
  });

  it('続きの案内に archived を付け直す', async () => {
    const stores = createMemoryStores();
    await seed(stores, ['a', 'b', 'c']);

    const out = await tools(stores)('conversation_read', { archived: 'exclude', limit: 1 });

    expect(out).toMatch(/続きを読むには: conversation_read cursor=\S+ archived=exclude/);
  });

  it('until を渡して include 以外を指定したら断り、会話は読まない', async () => {
    const stores = createMemoryStores();
    await seed(stores, ['a']);
    const call = tools(stores);

    const only = await call('conversation_read', {
      until: '2099-01-01T00:00:00Z',
      archived: 'only',
    });
    const exclude = await call('conversation_read', {
      until: '2099-01-01T00:00:00Z',
      archived: 'exclude',
    });

    for (const out of [only, exclude]) {
      expect(out).toContain('until と併用できない');
      expect(out).toContain('会話は読んでいない');
      expect(out).not.toMatch(/^a /m);
    }
  });

  it('until を渡して include を明示したら印を付けずに読み、判定していないと注記する', async () => {
    const stores = createMemoryStores();
    await seed(stores, ['a']);
    await archived(stores, 'a');
    const call = tools(stores);

    const out = await call('conversation_read', {
      until: '2099-01-01T00:00:00Z',
      archived: 'include',
    });
    expect(out).toMatch(/^a /m);
    expect(out).not.toMatch(/^a \[アーカイブ済み\]/m);
    expect(out).toContain('until を渡した読みではアーカイブ済みかを判定していない');
  });

  it('until を渡して archived を省いたら、印も注記も出さずに読む', async () => {
    const stores = createMemoryStores();
    await seed(stores, ['a']);
    await archived(stores, 'a');
    const call = tools(stores);

    const out = await call('conversation_read', { until: '2099-01-01T00:00:00Z' });
    expect(out).toMatch(/^a /m);
    expect(out).not.toMatch(/^a \[アーカイブ済み\]/m);
    expect(out).not.toContain('until を渡した読みではアーカイブ済みかを判定していない');
  });

  it('アーカイブの記録が読めないときは、注記に理由を出す', async () => {
    const stores = createMemoryStores();
    await seed(stores, ['a']);
    stores.conversationArchives.read = async () => ({ state: 'unreadable', reason: '壊れている' });

    const out = await tools(stores)('conversation_read', {});

    expect(out).toMatch(/^a /m);
    expect(out).toContain('アーカイブの記録が読めない（壊れている）');
  });

  it('conversationId / q のときは archived は効かず、効かないと注記する', async () => {
    const stores = createMemoryStores();
    await seed(stores, ['a']);
    await archived(stores, 'a');
    const call = tools(stores);

    const byId = await call('conversation_read', { conversationId: 'a', archived: 'exclude' });
    const byQuery = await call('conversation_read', { q: '発言', archived: 'only' });

    expect(byId).toContain('a の発言');
    expect(byId).toContain('archived=exclude は会話の一覧のときだけ効く');
    expect(byQuery).toContain('a の発言');
    expect(byQuery).toContain('archived=only は会話の一覧のときだけ効く');
  });
});
