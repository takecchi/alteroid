import type { InboxEvent } from './schema.js';

// daemon 側に置かない: core は apps/daemon に依存できないため
export const DAEMON_TOKEN_POOL_REOPENED_SOURCE = 'token-pool';

export const DAEMON_RUNNER_REGISTRY_SOURCE = 'runner-registry';

/** 連携の鍵の添付の預かりが閾値を越えた知らせ（#4005）。外の鍵がこの名を騙れないよう予約する。 */
export const DAEMON_ATTACHMENT_USAGE_SOURCE = 'attachment-usage';

/**
 * クローンがセッションを畳んで開き直した後に、自分の受信箱へ積む一言（#6928・#6929）。完了の知らせが届かなくなった背景処理を名指す。
 * 外の鍵がこの名を騙れないよう予約する。
 */
export const DAEMON_CLONE_SESSION_SOURCE = 'clone-session';

/**
 * V8 のヒープが上限の高い割合に達した知らせ（日誌の `external_event`）。外の鍵がこの名を騙れないよう予約する。
 * 日誌の行であって受信箱の行ではないが、`POST /events` から同じ名で偽の行を作らせないために一覧へ入れる。
 */
export const DAEMON_HEAP_HIGH_SOURCE = 'heap-high';

export const DAEMON_RESERVED_EVENT_SOURCES = [
  DAEMON_TOKEN_POOL_REOPENED_SOURCE,
  DAEMON_RUNNER_REGISTRY_SOURCE,
  DAEMON_ATTACHMENT_USAGE_SOURCE,
  DAEMON_CLONE_SESSION_SOURCE,
  DAEMON_HEAP_HIGH_SOURCE,
] as const;

// 生の完全一致で比べない: `Token-Pool` や全角の綴りがすり抜けるため
export function normalizeEventSource(source: string): string {
  return source.normalize('NFKC').trim().toLowerCase();
}

export function isReservedEventSource(source: string): boolean {
  const normalized = normalizeEventSource(source);
  return DAEMON_RESERVED_EVENT_SOURCES.some((reserved) => reserved === normalized);
}

export function isDaemonSelfNotice(event: InboxEvent): boolean {
  return (
    event.type === 'external' &&
    DAEMON_RESERVED_EVENT_SOURCES.some((reserved) => reserved === event.source)
  );
}

export interface TokenPoolReopenedPayload {
  readonly text: string;
  readonly tokenId: string;
  readonly observedRecovery: boolean;
}

export function tokenPoolReopenedPayload(event: InboxEvent): TokenPoolReopenedPayload | undefined {
  if (event.type !== 'external' || event.source !== DAEMON_TOKEN_POOL_REOPENED_SOURCE) {
    return undefined;
  }
  const payload = event.payload;
  if (typeof payload !== 'object' || payload === null) return undefined;
  const { text, tokenId, observedRecovery } = payload as Record<string, unknown>;
  if (
    typeof text !== 'string' ||
    typeof tokenId !== 'string' ||
    typeof observedRecovery !== 'boolean'
  ) {
    return undefined;
  }
  return { text, tokenId, observedRecovery };
}

export function staleObservedRecoveryForBlockedKey(args: {
  observedRecovery: boolean;
  reopenedTokenId: string;
  blockedResetsAt: number | undefined;
  blockedTokenId: string | undefined;
  now?: number;
}): boolean {
  if (!args.observedRecovery) return false;
  if (args.blockedResetsAt === undefined || args.blockedTokenId === undefined) return false;
  const now = args.now ?? Date.now();
  if (now >= args.blockedResetsAt) return false;
  return args.reopenedTokenId === args.blockedTokenId;
}

export function staleObservedRecoveryNoticeEvent(
  event: InboxEvent,
  blockedResetsAt: number | undefined,
  blockedTokenId: string | undefined,
  now?: number,
): boolean {
  const payload = tokenPoolReopenedPayload(event);
  if (payload === undefined) return false;
  return staleObservedRecoveryForBlockedKey({
    observedRecovery: payload.observedRecovery,
    reopenedTokenId: payload.tokenId,
    blockedResetsAt,
    blockedTokenId,
    ...(now === undefined ? {} : { now }),
  });
}
