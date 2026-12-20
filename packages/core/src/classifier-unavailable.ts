/**
 * SDK 同梱の CLI が、auto mode の分類器が応答しなかった（判定が無かった）回の拒否に載せる `reason`（#7002）。
 * `PermissionDenied` フックが受け取るのは `reason: string` だけで、「使えなかった」を表す構造化された欄は無い。
 * だから文言の厳密な一致でしか見分けられない。部分一致・大文字小文字の無視・句点の許容はしない:
 * 緩めると、分類器が判定して止めた回（`Classifier unavailable - blocking for safety` のような別の文言を含む）まで
 * 確認なしで撃ち直させてしまうため。文言が同梱の CLI に残っていることは `classifier-unavailable-bundled-cli.test.ts` が見張る。
 */
export const CLASSIFIER_UNAVAILABLE_REASON = 'Classifier unavailable';

/** `reason` が使えなかった回の文言に厳密に一致するか（前後の空白だけ許す）。 */
export function isClassifierUnavailableReason(reason: string | undefined): boolean {
  return reason !== undefined && reason.trim() === CLASSIFIER_UNAVAILABLE_REASON;
}
