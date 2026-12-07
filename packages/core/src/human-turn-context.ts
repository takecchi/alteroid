import { humanExchanges, readConversationWindow, type Exchange } from './conversation.js';
import { reasonOf } from './dropped-record.js';
import type { JournalStore } from './store.js';

/**
 * 人間の発言のターンに添える「この会話のこれまで」を日誌から読む（読むだけ。書かない）。
 * 文面は `clone-batch-prompts.ts` の `humanTurnFlowLines` が組む。ここは材料だけを返す。
 */

/**
 * この会話の前回の人間の発言から、これだけ空いたらその会話の流れを添える（30 分）。
 * セッションは全会話で1本なので、間に定期の回・報告・別の会話のターンが積もるほど、この会話の流れは履歴の奥へ押しやられ、要約にも潰れうる。
 * これより短くしない: 人間が考えながら数分おきに打つ普通の一往復でも毎回添わり、毎ターンの入力が膨らむため（添えた分は履歴に残り、要約まで毎ターン読み直される）。
 */
export const CONVERSATION_GAP_MS = 30 * 60 * 1000;

/**
 * 添える直近のやり取りの件数（人間・クローンの発言を合わせて 6 件 ≒ 3 往復）。
 * 指示語（「これ」「その後」）の指す先は、たいてい直前の依頼とそれへの返答に在る。それより古い流れは `conversation_read` で引ける。
 */
export const RECENT_EXCHANGES_SHOWN = 6;

/**
 * 前回の人間の発言を探すために、この会話を遡る件数。添える件数（`RECENT_EXCHANGES_SHOWN`）より多く読む:
 * クローンの側の発言（`task_say` の知らせなど）が続くと、直近 6 件に人間の発言が無いことがあるため。
 */
export const CONVERSATION_SCAN = 20;

/**
 * 再起動の直後に「直前の人間の発言はどの会話だったか」を日誌から探すとき、全会話を遡る件数。
 * 見つからなければ「分からない」として扱い、切り替わったとは言わない（言い過ぎより言わない側へ倒す: 抜粋は時間の空きの条件でも添わるため）。
 */
export const PREVIOUS_HUMAN_SCAN = 20;

/** 人間の発言のターンに添える材料。読めなかった回は理由だけを持つ（0 件とは区別する）。 */
export type HumanTurnContext =
  | {
      readonly status: 'read';
      /** この会話の直近のやり取り（古い順。この発言より前だけ）。最大 `RECENT_EXCHANGES_SHOWN` 件。 */
      readonly recent: readonly Exchange[];
      /**
       * この会話の前回の人間の発言。`null` はこの会話に前の人間の発言が無い。
       * `'beyondScan'` は遡った `CONVERSATION_SCAN` 件の中に人間の発言が無かった（前回は少なくともそれより古い）。
       */
      readonly previousInConversation: Exchange | 'beyondScan' | null;
      /** 再起動の直後に探したときだけ入る、直前の人間の発言の会話。探していない・見つからないときは `null`。 */
      readonly previousHumanConversationId: string | null;
    }
  | { readonly status: 'unreadable'; readonly reason: string };

/**
 * `before` は束の先頭の発言の受理時刻。日誌の行の id は受信箱の合図の id と別なので、いま届いた発言は時刻で外す
 * （発言は受理の後に日誌へ書かれるので、日誌の時刻は必ず `before` 以後になる）。
 */
export async function readHumanTurnContext(
  journal: Pick<JournalStore, 'list'>,
  options: { conversationId: string; before: string; findPreviousHuman: boolean },
): Promise<HumanTurnContext> {
  const { conversationId, before, findPreviousHuman } = options;
  try {
    const window = await readConversationWindow(journal, {
      scan: CONVERSATION_SCAN,
      conversationId,
      until: before,
    });
    const inConversation = olderThan(humanExchanges(window), before);
    const previousHuman = inConversation.find((entry) => entry.role === 'inbound');
    // 窓が満ちていたかは外す前の件数で見る: いま届いた発言が窓を食った分だけ、満ちていないように見えるため
    const previousInConversation =
      previousHuman ?? (window.length >= CONVERSATION_SCAN ? 'beyondScan' : null);
    const previousHumanConversationId = findPreviousHuman
      ? await readPreviousHumanConversationId(journal, before)
      : null;
    return {
      status: 'read',
      recent: inConversation.slice(0, RECENT_EXCHANGES_SHOWN).reverse(),
      previousInConversation,
      previousHumanConversationId,
    };
  } catch (error) {
    return { status: 'unreadable', reason: reasonOf(error) };
  }
}

async function readPreviousHumanConversationId(
  journal: Pick<JournalStore, 'list'>,
  before: string,
): Promise<string | null> {
  const window = await readConversationWindow(journal, {
    scan: PREVIOUS_HUMAN_SCAN,
    until: before,
  });
  const found = olderThan(humanExchanges(window), before).find(
    (entry) => entry.role === 'inbound' && entry.conversationId !== undefined,
  );
  return found?.conversationId ?? null;
}

// `until` は境界を含むので、同じミリ秒の行（いま届いた発言そのもの）を外す。順序は日誌のまま（新しい順）
function olderThan(entries: readonly Exchange[], before: string): Exchange[] {
  const beforeMs = Date.parse(before);
  return entries.filter((entry) => Date.parse(entry.at) < beforeMs);
}
