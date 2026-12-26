// 退避（archive）と委譲の生ログ（session_entries）の保持期間の掃除で、core と daemon が共有する語彙。
// 掃除の本体は `apps/daemon/src/record-retention.ts`、台帳へ印を立てる口は `ManagerPool#markSessionPurged`。

/** 退避の本文を空にするまでの既定の日数（2026-12-17 のオーナーの決定）。 */
export const DEFAULT_ARCHIVE_RETENTION_DAYS = 7;
/** 委譲の生ログ（session_entries）を消すまでの既定の日数（2026-12-17 のオーナーの決定）。 */
export const DEFAULT_SESSION_RETENTION_DAYS = 14;

/**
 * 消さなかった理由。日誌の `records.*.excluded` の鍵になる（範囲を後で見直す材料）。
 * 理由の書き足しは安全だが、名前を変えると過去の行と数え合わせられなくなる。
 */
export const RECORD_RETENTION_EXCLUSION_LABELS = {
  running: '走行中',
  waiting_human: '人の返事待ち',
  lost: 'lost（今回は消さない）',
  awaiting_background: '背景処理の完了待ち',
  held_messages: '預かった伝言あり',
  usage_stopped: '枠で止まり自動で起こし直す予定',
  sending: '送信中',
  resuming: 'resume 中',
  clone_session: '今のクローンのセッション',
  grave: '墓標（拾い直しの材料）',
  guard_denied: '走行中の委譲が持つ行（guard が拒否）',
  not_old_enough: 'まだ日数に達していない',
  recent_activity: '24時間以内に動きがある',
  no_session_key: 'セッションの鍵（sessionId / projectKey）が無い',
  unreadable_job: '読めない台帳の行',
  no_rows: '消す行が無い',
  unmeasured: '行数と大きさを数えられなかった（次の回にやり直す）',
  already_purged: '消し済み',
  shared_session: '同じセッションを持つ別の委譲が対象外',
  changed_since_plan: '計画の後で状態が変わった',
  raced: '選んだ後に他の経路が消した',
} as const;

export type RecordRetentionExclusion = keyof typeof RECORD_RETENTION_EXCLUSION_LABELS;

/** 委譲の台帳の像に対する、保持の掃除の判定。 */
export type RetentionCheck =
  | { readonly kind: 'ok' }
  | { readonly kind: 'excluded'; readonly reason: RecordRetentionExclusion }
  | { readonly kind: 'missing' };

export type SessionPurgeMark =
  | { readonly kind: 'marked'; readonly at: string }
  | { readonly kind: 'already_marked'; readonly at: string }
  | { readonly kind: 'excluded'; readonly reason: RecordRetentionExclusion }
  | { readonly kind: 'missing' };

/** 印のある委譲への `manager_send` を断る文（resume を投げる前）。 */
export function sessionPurgedSendDetail(managerId: string, purgedAt: string): string {
  return (
    `${managerId} は保持の期限（既定 ${DEFAULT_SESSION_RETENTION_DAYS} 日。` +
    `ALTEROID_SESSION_RETENTION_DAYS）で続きの材料（セッションの記録）を ${purgedAt} に消したので、続きは送れない。` +
    '何も送っていない。新しく委譲すること。'
  );
}

/** 除外の件数を「理由 N / 理由 N」の1行にする。0件なら空文字。 */
export function describeRecordExclusions(excluded: Readonly<Record<string, number>>): string {
  return Object.entries(excluded)
    .filter(([, count]) => count > 0)
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(
      ([reason, count]) =>
        `${(RECORD_RETENTION_EXCLUSION_LABELS as Record<string, string>)[reason] ?? reason} ${count}`,
    )
    .join(' / ');
}
