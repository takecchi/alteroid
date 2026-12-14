// 値を変えるには `check-web-bundle-size.test.ts` の固定テストも直す: 片方だけ直すとテストが赤くなり、黙って上げられないようにするため。
export const SINGLE_CHUNK_MAX_BYTES = 262_144;

// 1.25 MiB。2026-10-07 オーナー決定。main が予算の 99% に来ていて、画面を足す PR が全部落ちる状態だったため。
// 2026-10-29 オーナー決定で一時的に 4 KiB 上げていた（1_310_720 → 1_314_816）のを、台帳の画面（commitments のチャンク）を消した #5469 P7 の段3で戻した。
// 2026-11-07 React Router 7 → 8（#6563）で +16 KiB（1_310_720 → 1_327_104）。依頼元が手当てを任せ、ALT-DEV-V が上げると決めた。
// 実測: v7 の main は 1,290,673 B（98%）、v8 は 1,305,678 B（100%。残り約 5 KB）。増えた約 15 KB のほとんどは v8 の本体で
// （最大のチャンクだけで +8.3 KB）、v8 で既定になった splitRouteModules の分は 559 B だけ（切っても手当てにならない）。
// 上げ幅は、上げる前に main が持っていた余白（約 20 KB）を保つ幅にした。
// 2026-11-16、アクセストークンの発行画面（オーナーの依頼）で +約13 KB。画面は削らず +8 KiB（1_327_104 → 1_335_296）。
// 2026-12-05、react-router 8.5.1 → 8.5.3（Renovate #6936 の一部）で +1,428 B（jsx-runtime-esm +986 B、lib +481 B）。
// 原因を特定した上で上げるとオーナーが決めた。+2 KiB（1_335_296 → 1_337_344）。実測 1,336,051 B、残り 1,293 B。
// 2026-12-09、発言の添付の画像・動画を1つの窓で送り、動画をその場で再生する（依頼者の決定）で +約4.4 KB（添付のチャンク 1,933 B → 約 5.3 KB）。
// 機能は削らず +4 KiB（1_337_344 → 1_341_440）。+3 KiB では 153 B 足りない。実測 1,340,569 B、残り 871 B。
// 2026-12-10、radix-ui 1.8.1 → 1.8.4（Renovate #6936 の一部）で +2,785 B。#6936 から radix-ui だけを 1.8.1 に戻した
// ビルドとの比較で、他の更新の合計は -450 B（#6936 全体で +2,335 B）。増えたのは Dialog（id の受け付け・説明の複数対応）と
// DismissableLayer（IME 変換中の Esc で閉じない・iOS Safari のタップ）のチャンク。総量は遅延読み込みのチャンクも数えるので
// 遅延化では減らず、IME の修正を捨てる固定もしない。+2 KiB（1_341_440 → 1_343_488）。+1 KiB では 440 B 足りない。
// 実測 1,342,904 B、残り 584 B。
// 2026-12-14、上の +2 KiB の余白は #6936 が入る前に main の Web の増加（#6967 の日誌の保持の帯など）で使われ、
// main 単体が 1,340,569 → 1,342,699 B になっていた。そこへ #6936 が radix-ui 1.8.1 → 1.8.4 で +2,785 B
// （Dialog・DismissableLayer の IME／iOS Safari の対応）、react-router 8.5.3 → 8.5.4 で +821 B、他の更新の合計 -455 B を載せ、
// 1,345,850 B で 2,362 B 超えた（PR 枝で1つずつ main の版に戻したビルドの差。dedupe では 1 B も減らず、重複の同梱ではない）。
// radix-ui を据え置くと IME の修正を捨てるので据え置かない。+3 KiB（1_343_488 → 1_346_560）。+2 KiB では 314 B 足りない。
// #6936 込みの実測 1,345,850 B、残り 710 B。
export const TOTAL_MAX_BYTES = 1_346_560;

export function judgeBundleSize(files) {
  const sorted = [...files].sort((a, b) => b.bytes - a.bytes);
  const totalBytes = sorted.reduce((sum, f) => sum + f.bytes, 0);
  const oversized = sorted
    .filter((f) => f.bytes > SINGLE_CHUNK_MAX_BYTES)
    .map((f) => ({
      path: f.path,
      bytes: f.bytes,
      overBytes: f.bytes - SINGLE_CHUNK_MAX_BYTES,
      overPercent: ((f.bytes - SINGLE_CHUNK_MAX_BYTES) / SINGLE_CHUNK_MAX_BYTES) * 100,
    }));
  const totalOver = totalBytes > TOTAL_MAX_BYTES;
  const maxChunk = sorted[0];

  return {
    ok: oversized.length === 0 && !totalOver,
    sorted,
    totalBytes,
    totalBudgetUsedPercent: (totalBytes / TOTAL_MAX_BYTES) * 100,
    maxChunk,
    singleBudgetUsedPercent:
      maxChunk === undefined ? 0 : (maxChunk.bytes / SINGLE_CHUNK_MAX_BYTES) * 100,
    oversized,
    totalOver,
  };
}
