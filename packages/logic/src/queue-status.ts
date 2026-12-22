// 待ち状況（`GET /chat/:conversationId/queue`）の文言。Web と CLI が同じ関数を使う（書き写すとずれるため）。
import type { ChatQueueStatus } from './types.js';

/** 受け取る形を緩くする: `kinds` の型は API の enum だが、デーモンと画面は別デプロイで、知らない種類が来うる。 */
export interface QueueStatusInput {
  readonly pending: readonly { readonly state: string; readonly ahead?: number }[];
  readonly current: {
    readonly kinds: readonly string[];
    readonly ownConversation: boolean;
    readonly startedAt: string;
  } | null;
}

// 知らない種類の倒れ先は「別の仕事」: 型は建て時にしか守らないので、実行時に黙って空文字や生の値を出さない
const UNKNOWN_KIND_LABEL = '別の仕事';

const KIND_LABELS: Readonly<Record<string, string>> = {
  human_answer: '確認への回答',
  timer: '定期の仕事',
  external: '外部からの知らせ',
  self_initiative: '発意',
  manager_message: '担当からの報告',
  distill: '記憶の整理',
};

export function labelOfQueueKind(kind: string, ownConversation: boolean): string {
  if (kind === 'human_message') return ownConversation ? 'この会話の前の発言' : '別の会話の発言';
  return KIND_LABELS[kind] ?? UNKNOWN_KIND_LABEL;
}

/** 「3分12秒」「1時間4分」「12秒」。負（時計のずれ）は 0 秒。 */
export function formatQueueElapsed(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = total % 60;
  if (hours > 0) return `${String(hours)}時間${String(minutes)}分`;
  if (minutes > 0) return `${String(minutes)}分${String(seconds)}秒`;
  return `${String(seconds)}秒`;
}

export interface QueueStatusParts {
  /** 「次の番」「前に N 件」。待ちの発言が無ければ `null`。 */
  readonly ahead: string | null;
  /** 「定期の仕事」など。処理中が無ければ `null`。複数は「・」で繋ぐ。 */
  readonly current: string | null;
  /** 「3分12秒」。処理中が無い・時刻が読めないときは `null`。 */
  readonly elapsed: string | null;
}

export function queueStatusParts(
  status: QueueStatusInput | ChatQueueStatus,
  nowMs: number,
): QueueStatusParts {
  const aheads = status.pending
    .filter((item) => item.state === 'queued' && typeof item.ahead === 'number')
    .map((item) => item.ahead as number);
  const ahead =
    aheads.length === 0
      ? null
      : Math.min(...aheads) === 0
        ? '次の番'
        : `前に ${String(Math.min(...aheads))} 件`;
  const current = status.current;
  if (current === null) return { ahead, current: null, elapsed: null };
  const labels = current.kinds.map((kind) => labelOfQueueKind(kind, current.ownConversation));
  const startedAt = Date.parse(current.startedAt);
  return {
    ahead,
    current: labels.length === 0 ? null : labels.join('・'),
    elapsed: Number.isNaN(startedAt) ? null : formatQueueElapsed(nowMs - startedAt),
  };
}

/** Web の1行: 「前に 2 件 · いま処理中: 定期の仕事（1分23秒）」。出すものが無ければ `null`。 */
export function formatQueueStatusLine(
  status: QueueStatusInput | ChatQueueStatus,
  nowMs: number,
): string | null {
  const parts = queueStatusParts(status, nowMs);
  const items: string[] = [];
  if (parts.ahead !== null) items.push(parts.ahead);
  if (parts.current !== null) {
    items.push(
      `いま処理中: ${parts.current}${parts.elapsed === null ? '' : `（${parts.elapsed}）`}`,
    );
  }
  return items.length === 0 ? null : items.join(' · ');
}

/** CLI の1行: 「順番を待っている（前に 2 件 · いま処理中: 定期の仕事、3分12秒）」。出すものが無ければ従来の文言。 */
export function formatQueueStatusForCli(
  status: QueueStatusInput | ChatQueueStatus,
  nowMs: number,
): string {
  const parts = queueStatusParts(status, nowMs);
  const items: string[] = [];
  if (parts.ahead !== null) items.push(parts.ahead);
  if (parts.current !== null) {
    items.push(`いま処理中: ${parts.current}${parts.elapsed === null ? '' : `、${parts.elapsed}`}`);
  }
  return items.length === 0 ? '順番を待っている' : `順番を待っている（${items.join(' · ')}）`;
}
