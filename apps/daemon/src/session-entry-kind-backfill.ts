import { reasonOf, writeStderrLine } from '@alteroid/core';

import type { SessionEntryKindBackfillResult } from './storage.js';

interface SessionEntryKindBackfill {
  /** 走っている回が終わるまで待つ（試験用）。 */
  done(): Promise<void>;
  stop(): void;
}

/**
 * 預かった生ログの既存の行へ、分類とバイトを埋める背景の処理を起こす（起動を待たせない。待たずに戻る）。
 * 1回だけ走らせる: 終われば新しい行は `append` が最初から値を持って入るので、2周目は要らない。
 * 終わったら一度だけ跡を残す（stderr。失敗・打ち切りも1行）。止まったデーモンでは打ち切る（`signal`）。
 * 失敗しても resume は壊れない: 未判定の行が残るあいだは、今までどおり全件を送る（`PgSessionStore#loadForResume`）。
 * 次の起動でやり直す（`kind is null` の行から再開する）。
 */
export function startSessionEntryKindBackfill(options: {
  run: ((signal: AbortSignal) => Promise<SessionEntryKindBackfillResult>) | undefined;
  signal?: AbortSignal;
}): SessionEntryKindBackfill {
  const controller = new AbortController();
  options.signal?.addEventListener('abort', () => controller.abort(), { once: true });
  if (options.run === undefined) return { done: async () => undefined, stop: () => {} };
  const finished = options
    .run(controller.signal)
    .then((result) => {
      writeStderrLine(
        result.aborted
          ? `alteroidd: 預かった生ログの行の分類の埋め直しを打ち切った（${String(result.updated)} 行まで埋めた。次の起動で続きから）\n`
          : `alteroidd: 預かった生ログの行の分類の埋め直しが終わった（${String(result.updated)} 行・${String(result.batches)} 束）\n`,
      );
    })
    .catch((error: unknown) => {
      writeStderrLine(
        `alteroidd: 預かった生ログの行の分類の埋め直しに失敗した（埋め終わるまで resume の材料は減らさない。次の起動でやり直す）: ${reasonOf(error)}\n`,
      );
    });
  return { done: () => finished, stop: () => controller.abort() };
}
