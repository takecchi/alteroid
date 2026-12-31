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
// 2026-12-15、#6973 の3（系列ごとの冷却を /tokens 画面に出す）で 1,345,000 B になり 1,512 B 超えた。増えたのは
// tokens-describe.ts の系列ごとの冷却の数え方・文言と tokens.tsx の表示で、画面に出す機能そのもの。Web は core を
// import しない（tree-shake の都合）ので数え方の写しは減らせない。+2 KiB（1_343_488 → 1_345_536）。+1 KiB では 512 B 足りない。
// 実測 1,345,000 B、残り 536 B。
// 2026-12-16、radix-ui・react-router の更新（Renovate #6936）の実測 +3,151 B で 1,348,151 B になり 2,615 B 超えた。
// #6957 で先に上げた余白は #6967・#6977 が使った。+3 KiB では残り 457 B で次の小さな変更で赤になるので
// +4 KiB（1_345_536 → 1_349_632）。#6936 込みの実測 1,348,151 B、残り 1,481 B。
// 2026-12-17、退避・委譲の生ログの保持（#1311 の2本目）で +1,888 B（1,350,039 B）になり 407 B 超えた。増えたのは
// journal-summary のチャンクだけで、日誌の1行表示（summarizeJournalRetention）に足した「何件消したか・除外の理由ごとの件数」
// の文と理由の呼び名の表（依頼者が日誌から読めることを求めた分）。+2 KiB（1_349_632 → 1_351_680）。実測 1,350,039 B、残り 1,641 B。
// 2026-12-17、フォーク（The-Phage-Inc/alteroid）の会話のアーカイブ（フォークの #7。Web UI の Archive / ArchiveRestore のアイコン・
// ヘッダーのボタン・一覧の切り替えと解除・新しい発言での取り直し）を戻して 1,354,682 B になり 3,002 B 超えた。直前の実測からの増分 +4,643 B は、
// フォークで #7 を入れたときの増分（約 4.6 KB）と同じ大きさ。機能は削らず +4 KiB（1_351_680 → 1_355_776）。+3 KiB では残り 70 B。
// 実測 1,354,682 B、残り 1,094 B。
// 2026-12-22、#7010（順番待ちの状況を会話の画面と CLI に出す）で 1,356,659 B になり 883 B 超えた。増えたのは chat-main のチャンクの
// 待ち状況の行（ChatQueueStatusLine）と、@alteroid/logic の整形（種類の呼び名の表・経過時間の書き方）、useChatQueue。画面に出す機能そのもの。
// 機能は削らず +2 KiB（1_355_776 → 1_357_824）。+1 KiB では 141 B 足りない。実測 1,356,659 B、残り 1,165 B。
// 2026-12-22、層ごとのモデル設定の Web 画面（#7008 の3本目）で 1,367,549 B になり 9,725 B 超えた。main（#7012 の後）との
// チャンクごとの比較で増分は +10,890 B、新しい依存・新しいチャンクは無い。内訳は settings +8,163 B（設定画面の「モデル」の節:
// 層ごとの指定・確認の結果・確かめずに保存・読めないときの注記・peer の一覧）、managers +1,739 B と manager-detail-main +308 B
// （マネージャーの指定と実際のモデル・食い違いの札）、mutations +541 B と queries +137 B（読み書きの hook）。画面に出す機能そのもの。
// 機能は削らず +11 KiB（1_357_824 → 1_369_088）。+10 KiB では残り 515 B で次の小さな変更で赤になる。実測 1,367,549 B、残り 1,539 B。
// 2026-12-23、会話の画面の発言の一覧を virtua で仮想化（依頼者の決定。発言が数百〜千件で開く・入力が重い）で +1,080 B（gzip -9 で +625 B）、
// main（a5de98bb）の 1,368,661 B から 1,369,741 B になり 653 B 超えた。virtua の本体は日誌の画面で既に入っていて、journal のチャンク
// から共有の lib チャンクへ移っただけ（lib +7,995 B / journal -7,922 B）。増えたのは chat-main +941 B（Virtualizer の組み込み・追従・
// 先頭への追加の判定）と manifest +52 B・markdown +14 B（memo）。必要な分だけ +1 KiB（1_369_088 → 1_370_112）。実測 1,369,741 B、残り 371 B。
// 2026-12-23、設定画面のモデルの指定を、SDK が報告した候補から選ぶ形にして（#7008 の続き）main（75768bb2）の 1,369,874 B から +2,123 B、
// 1,371,997 B になり 1,885 B 超えた。main の残りは 238 B だった。新しい依存・新しいチャンクは無く、増えたのは settings（候補の選択・
// 一覧に無い指定の表示・取れなかったときの手入力）と queries（読む hook）。必要な分だけ +2 KiB（1_370_112 → 1_372_160）。残り 163 B。
// 2026-12-23、モデルの候補に出所を載せて（SDK・Models API・利用の台帳。#7008 の続き）、直前の行の実測 1,371,997 B から +507 B、1,372,504 B に
// なり 344 B 超えた。新しい依存・新しいチャンクは無く、増えたのは settings（出所の表示・一部を取れなかったときの注記）。
// 必要な分だけ +1 KiB（1_372_160 → 1_373_184）。残り 680 B。
// 2026-12-31、安全分類器に止められたマネージャーの注記（#7062。詳細・一覧で「話しかければ続く」の代わりに「停止してから後継を立てる」を出す）で、
// main（aa078159）の 1,373,144 B（残り 40 B）から +1,054 B、1,374,198 B になり 1,014 B 超えた。新しい依存・新しいチャンクは無く、増えたのは
// managers +1,001 B（共通の refusalFailureNote の文と、core の軽い口 manager-refusal-format の判定）と manager-detail-main +53 B。
// 画面に出す案内そのもの。必要な分だけ +2 KiB（1_373_184 → 1_375_232）。+1 KiB では 30 B 足りない。残り 1,034 B。
export const TOTAL_MAX_BYTES = 1_375_232;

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
