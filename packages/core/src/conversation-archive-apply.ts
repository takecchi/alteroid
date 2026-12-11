import type {
  ConversationArchiveRecord,
  ConversationArchiveThrough,
} from './conversation-archive.js';
import { conversationMessages, readConversationWindowPage } from './conversation.js';
import { lookupConversation, type ConversationLookup } from './conversation-lookup.js';
import type { ConversationArchiveStore, JournalStore } from './store.js';

// `conversation-archive.ts` に置かない: そちらは `conversation.ts` から読まれる葉で、ここは `conversation.ts` を読む。同じファイルに置くと循環する。

type ArchiveJournal = Pick<JournalStore, 'listPage' | 'conversationIdsWithPrefix'>;

/** 会話の最新の行を引いた結果。記録はまだ何も動かしていない。 */
export type ConversationLatestRow =
  | { kind: 'latest'; through: ConversationArchiveThrough }
  | { kind: 'not_found'; lookup: Extract<ConversationLookup, { found: false }> }
  // 会話は在るが、最新の発言が読めない（形が合わない壊れた行）
  | { kind: 'unreadable' };

/**
 * アーカイブの記録に使う「その会話の最新の人間との往復の行」を、日誌から引く（書かない）。
 * サーバ側で引く: 呼び手から渡させると、まだ見ていない発言までアーカイブ済みにできてしまう。
 * 判定だけをしたい呼び手（すでにアーカイブ済みかを書く前に言う道具）はこれを呼び、書くのは {@link writeConversationArchive}。
 */
export async function readConversationLatestRow(
  journal: ArchiveJournal,
  conversationId: string,
): Promise<ConversationLatestRow> {
  // 最新の1件だけ引く: 会話の行をストア側で絞る（全会話の窓では他の会話が窓を食い尽くす）
  const window = await readConversationWindowPage(journal, { scan: 1, conversationId });
  // 畳まれた発言も含めた末尾が最新: 一覧の `headOf`（窓の先頭の行）と同じ「日誌の順序の最新」
  const latest = conversationMessages(window.entries, conversationId, {
    includeSuperseded: true,
  }).at(-1);
  if (latest !== undefined) return { kind: 'latest', through: { id: latest.id, at: latest.at } };
  const lookup = await lookupConversation(journal, conversationId);
  return lookup.found ? { kind: 'unreadable' } : { kind: 'not_found', lookup };
}

export function writeConversationArchive(
  archives: Pick<ConversationArchiveStore, 'archive'>,
  conversationId: string,
  through: ConversationArchiveThrough,
): Promise<ConversationArchiveRecord> {
  return archives.archive(conversationId, through);
}

export type ArchiveConversationResult =
  | { kind: 'archived'; record: ConversationArchiveRecord }
  | { kind: 'not_found'; lookup: Extract<ConversationLookup, { found: false }> }
  | { kind: 'unreadable' };

/** `POST /conversations/:id/archive` の中身。最新の行が引けなければ記録は動かさない。 */
export async function archiveConversationAtLatest(
  journal: ArchiveJournal,
  archives: Pick<ConversationArchiveStore, 'archive'>,
  conversationId: string,
): Promise<ArchiveConversationResult> {
  const latest = await readConversationLatestRow(journal, conversationId);
  if (latest.kind !== 'latest') return latest;
  return {
    kind: 'archived',
    record: await writeConversationArchive(archives, conversationId, latest.through),
  };
}
