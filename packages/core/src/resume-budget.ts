/**
 * resume で戻す記録（作業者の分・peer の分）を、合計の上限に収まるぶんだけ選ぶ。
 * 呼び手ごとに違うのは、落としたものを名指す鍵の欄（`subpath` / `peerId`）と上限の値だけである。
 *
 * 測ること（{@link measureEntries}）と選ぶこと（{@link selectNewestWithinBudget}）を分けてある。
 * 全候補の本文を抱えたまま全件の JSON を同期で数えると、ヒープが数 GB になり、数秒ループを塞いだ
 * （本番 2026-12-07 の loop-stall 8.2 秒・ヒープ 3.2GB）。選ぶ関数は鍵・新しさ・文字数だけを受ける純関数で、
 * 本文は測ったら捨てる。
 */

import { LOOP_YIELD_CHARS, runSteps, runStepsYielding, type YieldingSteps } from './loop-yield.js';

/** 選ぶのに要る、本文を持たない記述。 */
export interface BudgetCandidate {
  readonly key: string;
  readonly recency: number;
  readonly chars: number;
}

export interface EntriesMeasure {
  readonly recency: number;
  readonly chars: number;
}

// 最後の entry の `timestamp` を新しさとする。読めなければ最も古い扱い（落とす側へ倒す）
function recencyOf(entries: readonly unknown[]): number {
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index];
    if (typeof entry !== 'object' || entry === null) continue;
    const stamp = (entry as { timestamp?: unknown }).timestamp;
    if (typeof stamp === 'string') {
      const parsed = Date.parse(stamp);
      if (!Number.isNaN(parsed)) return parsed;
    }
  }
  return Number.NEGATIVE_INFINITY;
}

/** 文字数は各 entry の JSON の長さの和。約 `yieldChars` 字ごとに区切る（`yield`）。 */
export function* measureEntriesSteps(
  entries: readonly unknown[],
  yieldChars: number = LOOP_YIELD_CHARS,
): YieldingSteps<EntriesMeasure> {
  let chars = 0;
  let sinceYield = 0;
  for (const entry of entries) {
    const size = (JSON.stringify(entry) ?? '').length;
    chars += size;
    sinceYield += size;
    if (sinceYield >= yieldChars) {
      sinceYield = 0;
      yield;
    }
  }
  return { recency: recencyOf(entries), chars };
}

/** 測りながら、約 `yieldChars` 字ごとにループへ順番を返す。 */
export function measureEntries(
  entries: readonly unknown[],
  yieldChars: number = LOOP_YIELD_CHARS,
): Promise<EntriesMeasure> {
  return runStepsYielding(measureEntriesSteps(entries, yieldChars));
}

/** 同期で測る（小さい入力と、テストの記述づくり用。大きな本文には使わない）。 */
export function measureEntriesSync(entries: readonly unknown[]): EntriesMeasure {
  return runSteps(measureEntriesSteps(entries));
}

/**
 * 新しい順に、合計（各 entry の JSON の文字数の和）が上限に収まるぶんだけ選ぶ。新しさが同じなら鍵の大きいほうを先にする。
 * 1本が入らなくても、次の（より小さい）ものが入るなら入れる。
 * 落としたものの鍵は `omitted` に返す（呼び出し側が日誌へ残す。黙って落とさない）。
 */
export function selectNewestWithinBudget(
  candidates: readonly BudgetCandidate[],
  budgetChars: number,
): { included: string[]; omitted: string[] } {
  const ranked = [...candidates].sort(
    (a, b) => b.recency - a.recency || (a.key < b.key ? 1 : a.key > b.key ? -1 : 0),
  );
  const included: string[] = [];
  const omitted: string[] = [];
  let used = 0;
  for (const { key, chars } of ranked) {
    if (used + chars > budgetChars) {
      omitted.push(key);
      continue;
    }
    used += chars;
    included.push(key);
  }
  return { included, omitted };
}

export type LoadedForBudget<T> =
  | { kind: 'loaded'; entries: readonly unknown[]; value: T }
  | { kind: 'absent' }
  | { kind: 'unplaceable' };

/**
 * 2段で選ぶ: (1) 1本ずつ読んで測り、本文は捨てて記述だけ残す (2) 記述で選ぶ (3) 選んだものだけ読み直して返す。
 * 読み直しを「二度読みは無駄」と1段に戻さないこと: 1段にすると全候補の本文を選ぶまで抱え、ヒープが数 GB になり、
 * 全件の直列化が同期で数秒ループを塞いだ（本番 2026-12-07 の loop-stall 8.2 秒・ヒープ 3.2GB）。
 * 読み直しで読めなかったものは `failed`、読み直したら大きくなっていて合計が上限を超えるものは `omitted` に数える。
 * `load` は読めなければ投げる。
 */
export async function selectAndReloadWithinBudget<T>(args: {
  keys: readonly string[];
  load: (key: string) => Promise<LoadedForBudget<T>>;
  onUnreadable: (key: string, error: unknown) => void;
  budgetChars: number;
}): Promise<{ included: T[]; omitted: string[]; failed: string[]; unplaceable: string[] }> {
  const { keys, load, onUnreadable, budgetChars } = args;
  const failed: string[] = [];
  const unplaceable: string[] = [];
  const candidates: BudgetCandidate[] = [];
  for (const key of keys) {
    try {
      const loaded = await load(key);
      if (loaded.kind === 'unplaceable') unplaceable.push(key);
      else if (loaded.kind === 'loaded') {
        candidates.push({ key, ...(await measureEntries(loaded.entries)) });
      }
    } catch (error) {
      failed.push(key);
      onUnreadable(key, error);
    }
  }
  const selected = selectNewestWithinBudget(candidates, budgetChars);
  const omitted = [...selected.omitted];
  const included: T[] = [];
  let used = 0;
  for (const key of selected.included) {
    try {
      const loaded = await load(key);
      if (loaded.kind === 'unplaceable') {
        unplaceable.push(key);
        continue;
      }
      if (loaded.kind === 'absent') {
        failed.push(key);
        continue;
      }
      const { chars } = await measureEntries(loaded.entries);
      if (used + chars > budgetChars) {
        omitted.push(key);
        continue;
      }
      used += chars;
      included.push(loaded.value);
    } catch (error) {
      failed.push(key);
      onUnreadable(key, error);
    }
  }
  return { included, omitted, failed, unplaceable };
}
