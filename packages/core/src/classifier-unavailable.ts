/**
 * SDK 同梱の CLI が、auto mode の分類器が応答しなかった（判定が無かった）回の拒否に載せる `reason`（#7002）。
 * `PermissionDenied` フックが受け取るのは `reason: string` だけで、「使えなかった」を表す構造化された欄は無い。
 * だから文言の厳密な一致でしか見分けられない。部分一致・前方一致・大文字小文字の無視・句点の許容はしない:
 * `Classifier unavailable - blocking for safety` も分類器が使えなかった回の文言だが、CLI が安全側で止めると決めた回なので、
 * 自動の撃ち直しの対象には入れない。緩めるとその回や、似た文言の別の拒否まで確認なしで撃ち直させてしまうため。
 * 文言が同梱の CLI に残っていることは `classifier-unavailable-bundled-cli.test.ts` が見張る。
 */
export const CLASSIFIER_UNAVAILABLE_REASON = 'Classifier unavailable';

/** `reason` が使えなかった回の文言に厳密に一致するか（前後の空白だけ許す）。 */
export function isClassifierUnavailableReason(reason: string | undefined): boolean {
  return reason !== undefined && reason.trim() === CLASSIFIER_UNAVAILABLE_REASON;
}
