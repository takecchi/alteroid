import { useState } from 'react';

// 前の先頭が、新しい一覧の2番目以降に残っている＝その前に行が足された。
// 先頭が消えただけ・入れ替わっただけ（会話の切り替え）は「前に足した」と数えない: virtua の shift は先頭側の増減にだけ立てる約束で、他で立てると位置が飛ぶため
export function isPrepended(
  previous: readonly { key: string }[],
  next: readonly { key: string }[],
): boolean {
  const previousHead = previous[0];
  if (previousHead === undefined || next.length <= previous.length) return false;
  const index = next.findIndex((item) => item.key === previousHead.key);
  return index > 0;
}

// 一覧が変わった描画でだけ true を返す: virtua は件数が変わった描画で shift を読むので、true が残ったまま末尾に行が足されると、末尾側の追加を先頭側として扱い位置が飛ぶため。
// 前回の一覧は state に持つ（ref を描画中に読まない）。差し替えの setState は描画中に行い、React がこの描画を捨てて新しい state で描き直すので、確定する描画は新しい判定を見る
export function usePrependShift(items: readonly { key: string }[]): boolean {
  const [seen, setSeen] = useState({ items, shift: false });
  if (seen.items !== items) {
    const shift = isPrepended(seen.items, items);
    setSeen({ items, shift });
    return shift;
  }
  return seen.shift;
}
