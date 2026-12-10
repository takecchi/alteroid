import { z } from 'zod';

import { formatExitCauseNote, formatExitCauseStreakNote } from './exit-cause-format.js';

/**
 * runner が CLI の落ち方に付けた判定（`exit-evidence.ts` の `ExitEvidence#classify`）。`kind` を列挙で縛らない理由は
 * `exit-cause-format.ts` の `ExitCauseLike` の doc。長さの上限も置かない（切るのは作る側の `ExitEvidence`）: 上限を超えた1件で `closed` ごと読めなくしないため。
 */
export const exitCauseSchema = z.object({
  kind: z.string(),
  basis: z.string(),
});

export type ExitCauseFacts = z.infer<typeof exitCauseSchema>;

export const exitCauseStreakSchema = z.object({
  kind: z.string(),
  count: z.number().int().positive(),
  firstAt: z.string().datetime({ offset: true }),
  lastAt: z.string().datetime({ offset: true }),
});

export type ExitCauseStreak = z.infer<typeof exitCauseStreakSchema>;

/**
 * 同じ担当が同じ判定で続けて落ちたと数える間隔。直前の落ちからこれより長く空いたら、数え直す。
 * 6 時間にする: 枠（5時間の窓）で落ち続けた担当を1本の続きとして見せ、翌日の別の落ち方とは混ぜないため。
 */
export const EXIT_CAUSE_STREAK_GAP_MS = 6 * 60 * 60 * 1000;

/**
 * 前の数えと今回の判定から、次の数えを作る（純関数）。判定の名前が違う・間が空いた・前が無いときは 1 から数え直す。
 * 前の `lastAt` が読めない形でも数え直す側へ倒す（続きだと言い張らない）。
 */
export function nextExitCauseStreak(
  previous: ExitCauseStreak | undefined,
  kind: string,
  at: string,
): ExitCauseStreak {
  if (previous !== undefined && previous.kind === kind) {
    const gap = Date.parse(at) - Date.parse(previous.lastAt);
    if (Number.isFinite(gap) && gap >= 0 && gap <= EXIT_CAUSE_STREAK_GAP_MS) {
      return { kind, count: previous.count + 1, firstAt: previous.firstAt, lastAt: at };
    }
  }
  return { kind, count: 1, firstAt: at, lastAt: at };
}

// 判定が無い回（この欄を送らない古い runner）は何も足さない: 「判定できなかった」と言うと、判定を試みたように読めるため
// 続きは 2 回目から足す: 1 回目に「1 回目」と書くと、毎回の行が長くなるだけで何も足さないため
export function withExitCauseNote(
  base: string,
  exitCause: ExitCauseFacts | undefined,
  streak?: ExitCauseStreak,
): string {
  if (exitCause === undefined) return base;
  const lines = [`${base}\n（${formatExitCauseNote(exitCause)}）`];
  if (streak !== undefined && streak.count >= 2 && streak.kind === exitCause.kind) {
    lines.push(`（⚠ ${formatExitCauseStreakNote(streak)}）`);
  }
  return lines.join('\n');
}

export { formatExitCauseNote, formatExitCauseStreakNote };
