import type { ConversationArchiveStore } from './store.js';

/**
 * 会話のアーカイブ（一覧から隠すだけの操作）。中身は何も消さない。削除（`deleteConversation`）とは別物。
 *
 * 記録は「アーカイブした時点の、その会話の最新の人間との往復の行 `{ id, at }`」と記録時刻。
 * 会話が「アーカイブ済み」なのは、**いまのその会話の最新の行の id が、記録の id と一致するときだけ**（{@link isConversationArchived}）。
 * 新しい発言が来れば（人間でも、クローン側の `task_say` でも、失敗の知らせでも）最新の行の id が変わるので、
 * 書き込みの側にフックを入れなくても自動で解除される。
 *
 * 時刻の比較にしない（Why not）: 同じミリ秒に積まれた発言は時刻では新旧が決まらず、アーカイブの直後に来た発言を
 * 「アーカイブより前」と誤って隠したままにする。日誌の行 id なら追記専用の記録の順序そのもので決まる。
 */
export interface ConversationArchiveThrough {
  /** 日誌の `exchange`（`with: 'human'`）の id。判定に使うのはこれだけ。 */
  id: string;
  /** その行の時刻（人間が読むための控え。判定には使わない）。 */
  at: string;
}

export interface ConversationArchiveRecord {
  through: ConversationArchiveThrough;
  /** 記録した時刻。 */
  archivedAt: string;
}

// 「無い」と「読めない」を分ける: unreadable を空へ潰すと、記録が壊れたことを誰も説明できないため
export type ConversationArchiveRead =
  | { state: 'ok'; records: Record<string, ConversationArchiveRecord> }
  | { state: 'unreadable'; reason: string };

/** 一覧・詳細の判定が使う読み。`unreadable` のときは記録が空として扱われ、理由だけが付く。 */
export interface ConversationArchiveView {
  records: Readonly<Record<string, ConversationArchiveRecord>>;
  unreadable?: string;
}

export const EMPTY_ARCHIVE_VIEW: ConversationArchiveView = { records: {} };

/** `GET /conversations` の `archived` クエリ。既定は `exclude`（アーカイブ済みを隠す）。 */
export type ConversationArchiveFilter = 'exclude' | 'only' | 'include';

// 読めないときは「どれもアーカイブ済みでない」へ倒す: 隠しすぎると会話が消えたように見える。出しすぎは再度アーカイブすれば済む
export async function loadConversationArchiveView(
  store: ConversationArchiveStore,
): Promise<ConversationArchiveView> {
  const read = await store.read();
  if (read.state === 'unreadable') return { records: {}, unreadable: read.reason };
  return { records: read.records };
}

/**
 * アーカイブ済みかの判定は、一覧と詳細のどちらもここを通る（口ごとに書き写すと、片方だけ規則を直し忘れる）。
 * `latestRowId` はその会話の、いまの最新の人間との往復の行 id。会話に行が無い（`undefined`）なら偽。
 */
export function isConversationArchived(
  view: ConversationArchiveView,
  conversationId: string,
  latestRowId: string | undefined,
): boolean {
  if (latestRowId === undefined) return false;
  // 自前のキーだけを見る: 会話 id が `constructor` のような名前でも、継承された値を記録と取り違えない
  if (!Object.hasOwn(view.records, conversationId)) return false;
  return view.records[conversationId]?.through.id === latestRowId;
}

export function matchesArchiveFilter(
  archived: boolean,
  filter: ConversationArchiveFilter,
): boolean {
  if (filter === 'include') return true;
  return filter === 'only' ? archived : !archived;
}
