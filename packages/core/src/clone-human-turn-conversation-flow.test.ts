import { describe, expect, it } from 'vitest';

import {
  humanTurnFlowLines,
  RECENT_EXCHANGE_CHARS,
  RECENT_EXCHANGES_BUDGET,
  type HumanTurnFlowInput,
} from './clone-batch-prompts.js';
import { lastSessionCall, setup, waitFor, waitForDone, wireEvents } from './clone-test-harness.js';
import type { Exchange } from './conversation.js';
import {
  CONVERSATION_GAP_MS,
  CONVERSATION_SCAN,
  readHumanTurnContext,
  type HumanTurnContext,
} from './human-turn-context.js';
import type { Stores } from './store.js';
import { createMemoryStores, humanMessage } from './testing.js';
import { READING, readingRef } from './turn-readings.js';

const REF = readingRef(READING.conversationFlow);
const HEAD_AT = '2026-12-07T15:36:00.000Z';

function at(msBeforeHead: number): string {
  return new Date(Date.parse(HEAD_AT) - msBeforeHead).toISOString();
}

let seq = 0;
function exchange(role: 'inbound' | 'outbound', text: string, when: string): Exchange {
  seq += 1;
  return {
    id: `j-${String(seq)}`,
    at: when,
    type: 'exchange',
    with: 'human',
    role,
    text,
    conversationId: 'conv-a',
  } as Exchange;
}

function read(
  recent: readonly Exchange[],
  previousInConversation: Exchange | 'beyondScan' | null = [...recent]
    .reverse()
    .find((entry) => entry.role === 'inbound') ?? null,
): HumanTurnContext {
  return { status: 'read', recent, previousInConversation, previousHumanConversationId: null };
}

function input(overrides: Partial<HumanTurnFlowInput>): HumanTurnFlowInput {
  return {
    conversationId: 'conv-a',
    previousHumanConversationId: 'conv-a',
    headAt: HEAD_AT,
    intervened: false,
    restarted: false,
    context: read([]),
    ...overrides,
  };
}

const FIVE_MINUTES = 5 * 60 * 1000;
const asked = exchange(
  'inbound',
  '指揮官のタグにアズールレーンと NIKKE の作品が混ざっている',
  at(FIVE_MINUTES + 60_000),
);
const answered = exchange('outbound', '調べて直します', at(FIVE_MINUTES));
const recentPair = [asked, answered];

describe('人間の発言のターンに添える「この会話の流れ」（humanTurnFlowLines）', () => {
  it('どちらでもない回（同じ会話・間が空いていない・他のターンを挟まない・起動後の最初でもない）は1行も足さない', () => {
    expect(humanTurnFlowLines(input({ context: read(recentPair) }))).toEqual([]);
  });

  it('切り替わった回: 前回の時刻と経過を名乗り、直近のやり取りを古い順に添える', () => {
    const lines = humanTurnFlowLines(
      input({ previousHumanConversationId: 'conv-b', context: read(recentPair) }),
    );
    expect(lines[0]).toBe(`この会話の前回の人間の発言: ${asked.at}（この発言の約6分前）${REF}`);
    const excerpt = lines.slice(1).join('\n');
    expect(excerpt).toContain('この会話の直近のやり取り（古い順。この発言より前の 2 件。');
    expect(excerpt.indexOf(`- ${asked.at} 人間: 指揮官のタグに`)).toBeLessThan(
      excerpt.indexOf(`- ${answered.at} あなた: 調べて直します`),
    );
    expect(excerpt.indexOf(`- ${asked.at} 人間:`)).toBeGreaterThanOrEqual(0);
  });

  it('時間の空き: 同じ会話でも、前回の人間の発言から閾値ちょうど空いたら時刻と抜粋を添える', () => {
    const old = exchange('inbound', '指揮官のタグを直して', at(CONVERSATION_GAP_MS));
    const lines = humanTurnFlowLines(input({ context: read([old]) }));
    expect(lines[0]).toBe(`この会話の前回の人間の発言: ${old.at}（この発言の約30分前）${REF}`);
    expect(lines.join('\n')).toContain(`- ${old.at} 人間: 指揮官のタグを直して`);
  });

  it('時間の空き: 閾値に 1 ミリ秒足りなければ空きとは数えない（他の条件が無ければ1行も足さない）', () => {
    const recentEnough = exchange('inbound', '指揮官のタグを直して', at(CONVERSATION_GAP_MS - 1));
    expect(humanTurnFlowLines(input({ context: read([recentEnough]) }))).toEqual([]);
  });

  it('時間の空き: 遡った窓の中に人間の発言が無ければ（前回はそれより古い）、空いたと数えて添える', () => {
    const lines = humanTurnFlowLines(input({ context: read(recentPair, 'beyondScan') }));
    expect(lines[0]).toBe(
      `この会話の前回の人間の発言: この会話の直近 ${String(CONVERSATION_SCAN)} 件より前（時刻は引いていない）${REF}`,
    );
    expect(lines.join('\n')).toContain('この会話の直近のやり取り');
  });

  it('人間の発言以外のターンを挟んだだけの回: 前回の時刻だけを名乗り、抜粋は添えない', () => {
    const lines = humanTurnFlowLines(input({ intervened: true, context: read(recentPair) }));
    expect(lines).toEqual([`この会話の前回の人間の発言: ${asked.at}（この発言の約6分前）${REF}`]);
  });

  it('再起動の後の最初の回: 前回の時刻だけを名乗り、抜粋は添えない', () => {
    const lines = humanTurnFlowLines(input({ restarted: true, context: read(recentPair) }));
    expect(lines).toEqual([`この会話の前回の人間の発言: ${asked.at}（この発言の約6分前）${REF}`]);
  });

  it('この会話に前の発言が無い（新しい会話）なら、切り替わった回でも何も足さない', () => {
    expect(
      humanTurnFlowLines(
        input({ previousHumanConversationId: 'conv-b', restarted: true, context: read([]) }),
      ),
    ).toEqual([]);
  });

  it('日誌が読めなかった回: 黙って落とさず、読めなかったことと理由だけを名乗る（どの条件でも）', () => {
    const lines = humanTurnFlowLines(
      input({ context: { status: 'unreadable', reason: '日誌が落ちている' } }),
    );
    expect(lines).toEqual([
      `この会話のこれまでを日誌から読めなかった（理由: 日誌が落ちている）。前回の人間の発言の時刻と直近のやり取りは、この回は判定できていない${REF}`,
    ]);
  });

  it('字数の上限: 1件は上限で切り、合計は上限の中で新しい側を残して古い側の件数を名乗る', () => {
    const long = 'あ'.repeat(RECENT_EXCHANGE_CHARS * 2);
    const many = Array.from({ length: 6 }, (_, index) =>
      exchange(
        index % 2 === 0 ? 'inbound' : 'outbound',
        `${String(index)}:${long}`,
        at(CONVERSATION_GAP_MS * 2 - index * 1000),
      ),
    );
    const lines = humanTurnFlowLines(input({ context: read(many) }));
    const listing = lines.slice(2).join('\n');
    // 1件は上限の字数で切る（…が付く）
    for (const line of listing.split('\n').filter((row) => row.startsWith('- '))) {
      const body = line.slice(line.indexOf(': ') + 2);
      expect(body.length).toBeLessThanOrEqual(RECENT_EXCHANGE_CHARS + 1);
      expect(body.endsWith('…')).toBe(true);
    }
    // 合計は予算の中に収まり、収まらなかった古い側の件数を名乗る
    const shown = listing.split('\n').filter((row) => row.startsWith('- '));
    expect(shown.join('\n').length).toBeLessThanOrEqual(RECENT_EXCHANGES_BUDGET + shown.length);
    expect(shown.length).toBeLessThan(many.length);
    expect(listing).toContain(
      `（古い ${String(many.length - shown.length)} 件は合計の字数の上限で省いた）`,
    );
    // 残すのは新しい側（最後の1件は必ず出る）
    expect(shown.at(-1)).toContain('5:');
  });
});

describe('readHumanTurnContext（日誌からこの会話のこれまでを読む）', () => {
  it('この会話の行だけを、この発言より前に限って古い順で返す', async () => {
    const stores = createMemoryStores();
    await stores.journal.append({
      type: 'exchange',
      with: 'human',
      role: 'inbound',
      text: 'A の依頼',
      conversationId: 'conv-a',
    });
    await stores.journal.append({
      type: 'exchange',
      with: 'human',
      role: 'outbound',
      text: 'A の返答',
      conversationId: 'conv-a',
    });
    await stores.journal.append({
      type: 'exchange',
      with: 'human',
      role: 'inbound',
      text: 'B の話',
      conversationId: 'conv-b',
    });
    const before = new Date(Date.now() + 1000).toISOString();
    await new Promise((resolve) => setTimeout(resolve, 5));

    const context = await readHumanTurnContext(stores.journal, {
      conversationId: 'conv-a',
      before,
      findPreviousHuman: true,
    });
    if (context.status !== 'read') throw new Error('読めるはず');
    expect(context.recent.map((entry) => entry.text)).toEqual(['A の依頼', 'A の返答']);
    expect(context.previousInConversation).not.toBeNull();
    expect((context.previousInConversation as Exchange).text).toBe('A の依頼');
    // 再起動の後に探す直前の人間の発言は、会話を問わずいちばん新しいもの
    expect(context.previousHumanConversationId).toBe('conv-b');
  });

  it('この発言そのもの（受理の時刻以後に書かれた行）は含めない', async () => {
    const stores = createMemoryStores();
    const before = new Date(Date.now() - 60_000).toISOString();
    await stores.journal.append({
      type: 'exchange',
      with: 'human',
      role: 'inbound',
      text: 'いま届いた発言',
      conversationId: 'conv-a',
    });
    const context = await readHumanTurnContext(stores.journal, {
      conversationId: 'conv-a',
      before,
      findPreviousHuman: true,
    });
    expect(context).toEqual({
      status: 'read',
      recent: [],
      previousInConversation: null,
      previousHumanConversationId: null,
    });
  });

  it('日誌が読めなければ投げずに理由を返す', async () => {
    const stores = failingConversationJournal(createMemoryStores());
    const context = await readHumanTurnContext(stores.journal, {
      conversationId: 'conv-a',
      before: HEAD_AT,
      findPreviousHuman: false,
    });
    expect(context).toEqual({ status: 'unreadable', reason: 'Error: 日誌が落ちている' });
  });
});

/** 会話で絞る読み出しだけを落とす日誌（他の読み書きは通す）。 */
function failingConversationJournal(stores: Stores): Stores {
  const journal = stores.journal;
  const wrapped = new Proxy(journal, {
    get(target, key) {
      if (key === 'list') {
        return async (query: Parameters<typeof journal.list>[0]) => {
          if (query?.conversationId !== undefined) throw new Error('日誌が落ちている');
          return target.list(query);
        };
      }
      const value = Reflect.get(target, key, target) as unknown;
      return typeof value === 'function'
        ? (value as (...args: unknown[]) => unknown).bind(target)
        : value;
    },
  });
  return { ...stores, journal: wrapped };
}

describe('クローンのターンの入力: 人間の発言の名乗りの次に、この会話の流れが載る', () => {
  const inputOf = (inputs: readonly string[], body: string): string =>
    [...inputs].reverse().find((text) => text.includes(body)) ?? '';

  it('切り替わり: 別の会話を挟んで戻った回に、戻った先の会話の前回の時刻と直近のやり取りが載る', async () => {
    const s = setup(() => '承知しました');
    const a = wireEvents(s.clone, 'conv-a');
    const b = wireEvents(s.clone, 'conv-b');

    s.clone.post(humanMessage('指揮官のタグに別作品が混ざっている', 'conv-a'));
    await waitForDone(a.events);
    s.clone.post(humanMessage('megulia 全体はどう', 'conv-b'));
    await waitForDone(b.events);
    a.events.length = 0;
    s.clone.post(humanMessage('その後どうですか', 'conv-a'));
    await waitForDone(a.events);

    const back = inputOf(lastSessionCall(s.calls).inputs, 'その後どうですか');
    expect(back).toContain('[system] 会話 conv-a（直前の人間の発言は別の会話 conv-b だった');
    expect(back).toContain('この会話の前回の人間の発言: ');
    expect(back).toContain('この会話の直近のやり取り');
    expect(back).toContain('人間: 指揮官のタグに別作品が混ざっている');
    expect(back).toContain('あなた: 承知しました');
    // 別の会話の発言は混ぜない
    expect(back).not.toContain('人間: megulia 全体はどう');
    // 本文は最後に置く（名乗りと流れはその前）
    expect(back.endsWith('\n\nその後どうですか')).toBe(true);
    await s.clone.stop();
  });

  it('時間の空き: 同じ会話の続きでも、前回から閾値以上空いた回は直近のやり取りが載る', async () => {
    const s = setup(() => '承知しました');
    const a = wireEvents(s.clone, 'conv-a');

    s.clone.post(humanMessage('指揮官のタグを直して', 'conv-a'));
    await waitForDone(a.events);
    a.events.length = 0;
    // 受理の時刻だけを先へ進める（壁時計は待たない）
    const later = new Date(Date.now() + CONVERSATION_GAP_MS + 60_000).toISOString();
    s.clone.post({ ...humanMessage('これいまどう', 'conv-a'), at: later });
    await waitForDone(a.events);

    const gapped = inputOf(lastSessionCall(s.calls).inputs, 'これいまどう');
    expect(gapped).toContain('[system] 会話 conv-a\nこの会話の前回の人間の発言: ');
    expect(gapped).not.toContain('直前の人間の発言は別の会話');
    expect(gapped).toContain('人間: 指揮官のタグを直して');
    await s.clone.stop();
  });

  it('どちらでもない: 同じ会話の続けての一往復は、会話 id の1行だけ', async () => {
    const s = setup(() => '承知しました');
    const a = wireEvents(s.clone, 'conv-a');

    s.clone.post(humanMessage('指揮官のタグを直して', 'conv-a'));
    await waitForDone(a.events);
    a.events.length = 0;
    s.clone.post(humanMessage('ついでに一覧も', 'conv-a'));
    await waitForDone(a.events);

    const same = inputOf(lastSessionCall(s.calls).inputs, 'ついでに一覧も');
    expect(same).toContain('[system] 会話 conv-a\n\nついでに一覧も');
    expect(same).not.toContain('この会話の前回の人間の発言');
    await s.clone.stop();
  });

  it('人間の発言以外のターンを挟んだ回: 前回の時刻だけが載り、抜粋は載らない', async () => {
    const s = setup(() => '承知しました');
    const a = wireEvents(s.clone, 'conv-a');

    s.clone.post(humanMessage('指揮官のタグを直して', 'conv-a'));
    await waitForDone(a.events);
    a.events.length = 0;
    const external = {
      type: 'external',
      id: 'evt-ext-flow',
      at: new Date().toISOString(),
      source: 'ci.main',
      payload: { status: 'failure' },
    };
    s.clone.post(external as never);
    await waitFor(
      () => lastSessionCall(s.calls).inputs.some((text) => text.includes('source: ci.main')),
      '外部の出来事のターン',
    );
    s.clone.post(humanMessage('その後どうですか', 'conv-a'));
    await waitForDone(a.events);

    const after = inputOf(lastSessionCall(s.calls).inputs, 'その後どうですか');
    expect(after).toContain('[system] 会話 conv-a\nこの会話の前回の人間の発言: ');
    expect(after).not.toContain('この会話の直近のやり取り');
    await s.clone.stop();
  });

  it('再起動の後: 直前の人間の発言の会話を日誌から探して切り替わりを名乗り、同じ会話なら前回の時刻を名乗る', async () => {
    const stores = createMemoryStores();
    const first = setup(() => '承知しました', stores);
    const a1 = wireEvents(first.clone, 'conv-a');
    first.clone.post(humanMessage('指揮官のタグを直して', 'conv-a'));
    await waitForDone(a1.events);
    await first.clone.stop();

    // 別の会話へ: 起動し直したクローンも、日誌から「直前は conv-a だった」と分かる
    const second = setup(() => '承知しました', stores);
    const b2 = wireEvents(second.clone, 'conv-b');
    second.clone.post(humanMessage('megulia 全体はどう', 'conv-b'));
    await waitForDone(b2.events);
    const switched = inputOf(lastSessionCall(second.calls).inputs, 'megulia 全体はどう');
    expect(switched).toContain('[system] 会話 conv-b（直前の人間の発言は別の会話 conv-a だった');
    await second.clone.stop();

    // 同じ会話へ: 起動し直した後の最初の回は、前回の時刻を名乗る（間が空いていないので抜粋は無い）
    const third = setup(() => '承知しました', stores);
    const b3 = wireEvents(third.clone, 'conv-b');
    third.clone.post(humanMessage('megulia の続き', 'conv-b'));
    await waitForDone(b3.events);
    const resumed = inputOf(lastSessionCall(third.calls).inputs, 'megulia の続き');
    expect(resumed).toContain('[system] 会話 conv-b\nこの会話の前回の人間の発言: ');
    expect(resumed).not.toContain('この会話の直近のやり取り');
    await third.clone.stop();
  });

  it('日誌が読めない: ターンは止めず、読めなかったとだけ名乗る', async () => {
    const s = setup(() => '承知しました', failingConversationJournal(createMemoryStores()));
    const a = wireEvents(s.clone, 'conv-a');
    s.clone.post(humanMessage('指揮官のタグを直して', 'conv-a'));
    await waitForDone(a.events);

    const unreadable = inputOf(lastSessionCall(s.calls).inputs, '指揮官のタグを直して');
    expect(unreadable).toContain(
      '[system] 会話 conv-a\nこの会話のこれまでを日誌から読めなかった（理由: Error: 日誌が落ちている）。',
    );
    expect(unreadable.endsWith('\n\n指揮官のタグを直して')).toBe(true);
    await s.clone.stop();
  });
});
