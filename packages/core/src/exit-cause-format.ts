// import を1つも持たない: ブラウザのバンドルへ入る軽い口のため（`system-error-format.ts` と同じ）。型は手で複製し、schema.ts の `_AssertExitCauseMatchesLikeType` が一致を保証する

/**
 * CLI が落ちた（読み手が例外で終わった）とき、落ちる直前のストリームに残っていたものから runner が付けた判定。
 * `kind` は判定の名前、`basis` は判定に使った材料（伏せ字を通した短い文）。判定できなかった回も `basis` は付く。
 * `kind` を列挙で縛らない: runner とデーモンの版がずれたとき、知らない名前の1件で `closed` ごと読めなくしないため。
 */
export interface ExitCauseLike {
  readonly kind: string;
  readonly basis: string;
}

/** 同じ担当が同じ判定で続けて落ちた数え。`firstAt` はその続きの最初の回、`lastAt` は直近の回。 */
export interface ExitCauseStreakLike {
  readonly kind: string;
  readonly count: number;
  readonly firstAt: string;
  readonly lastAt: string;
}

// 「〜で落ちた」と言い切らない: 材料は落ちる直前に読めていた印であって、CLI が終わった理由そのものは CLI の外からは取れないため
const EXIT_CAUSE_LABELS: Readonly<Record<string, string>> = {
  quota: '枠（利用上限・429）の印が最後に残っていた',
  auth: '認証（401・認証切れ）の印が最後に残っていた',
  forbidden: '権限（403）の印が最後に残っていた',
  api_error: 'API の一時的な失敗（5xx・過負荷・接続の失敗）の印が最後に残っていた',
  turn_error: 'ターンが失敗で終わった印（result が成功以外）が最後に残っていた',
  resume:
    'resume で開いたが、会話が始まった合図（init）が来ないまま終わった（resume の材料が読めなかったおそれ）',
  before_init: '会話が始まった合図（init）が来ないまま終わった（起動の段で終わった）',
};

export const EXIT_CAUSE_UNKNOWN_LABEL =
  '落ちた理由は、落ちる直前のストリームからは判定できなかった';

export function describeExitCauseKind(kind: string): string {
  return Object.prototype.hasOwnProperty.call(EXIT_CAUSE_LABELS, kind)
    ? EXIT_CAUSE_LABELS[kind]!
    : EXIT_CAUSE_UNKNOWN_LABEL;
}

// 判定と材料を同じ行に並べる: 材料を落とすと、読む側が判定を確かめ直す手段が無くなるため
export function formatExitCauseNote(cause: ExitCauseLike): string {
  return `落ちた理由の判定（確認ではない）: ${describeExitCauseKind(cause.kind)} —— 判定に使った材料: ${cause.basis}`;
}

export function formatExitCauseStreakNote(streak: ExitCauseStreakLike): string {
  return (
    `同じ担当が同じ判定（${streak.kind}）で落ちたのは、続けて ${String(streak.count)} 回目` +
    `（最初は ${streak.firstAt}、直近は ${streak.lastAt}）`
  );
}
