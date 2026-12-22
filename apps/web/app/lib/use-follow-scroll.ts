import { useCallback, useEffect, useRef } from 'react';
import type { VirtualizerHandle } from 'virtua';

import { useLatest } from '~/lib/use-latest';

// 厳密一致（scrollTop + clientHeight === scrollHeight）は小数の丸めで成立しないことがあるので余裕を持たせる
const BOTTOM_THRESHOLD_PX = 32;

// 呼ぶ位置が効果の実行順を決める: 同じ commit 内の他の効果との前後を変えないよう、呼び出し側は元の効果が在った位置に置く
export function useFollowScroll({
  length,
  lines,
  shownId,
}: {
  length: number;
  lines: unknown;
  shownId: string | undefined;
}) {
  const scrollContainerRef = useRef<HTMLDivElement | null>(null);
  const virtualizerRef = useRef<VirtualizerHandle | null>(null);
  // 測定は onScroll 側で行ってここへ持ち越す: 効果が走る時点では新しい行が既に描かれ scrollHeight が伸びていて、行が来る前の位置は測れない
  const isAtBottomRef = useRef(true);
  const justSentOwnLineRef = useRef(false);
  // 会話の切り替わりを追従の効果自身の中で見分ける: 他の効果の宣言順に依存させないため（ChatPane は切り替えで作り直されず、ref は会話 A の false を持ち越す）
  const lastSeenShownIdRef = useRef(shownId);
  const lengthRef = useLatest(length);

  const handleScroll = useCallback(() => {
    const el = scrollContainerRef.current;
    if (el === null) return;
    isAtBottomRef.current = el.scrollHeight - el.scrollTop - el.clientHeight <= BOTTOM_THRESHOLD_PX;
  }, []);

  // 末尾の要素へ scrollIntoView しない: 仮想化した一覧の高さは測っていない行の見積もりを含み、見積もりの末尾へ飛んだ後に行が測られると最下部からずれるため。
  // virtua の scrollToIndex は、測り終わるまで位置を詰め直す
  const scrollToBottom = useCallback(() => {
    const count = lengthRef.current;
    const handle = virtualizerRef.current;
    if (handle === null || count === 0) return;
    handle.scrollToIndex(count - 1, { align: 'end' });
  }, [lengthRef]);

  // 行の高さが後から変わったとき（画像の読み込み・開閉・入力欄の伸び縮みで表示域が変わったとき）も、最下部に居たなら最下部へ付け直す。
  // 読み返しているときは何もしない: 表示域より上の行の伸び縮みは virtua が位置を補正する
  const handleResize = useCallback(() => {
    if (isAtBottomRef.current) scrollToBottom();
  }, [scrollToBottom]);

  useEffect(() => {
    if (lastSeenShownIdRef.current !== shownId) {
      lastSeenShownIdRef.current = shownId;
      isAtBottomRef.current = true;
    }
    if (isAtBottomRef.current || justSentOwnLineRef.current) {
      scrollToBottom();
      // scroll イベントを待たずに確定させる: チャンクが立て続けに届くと、イベントが次の効果の実行に間に合わない
      isAtBottomRef.current = true;
    }
    justSentOwnLineRef.current = false;
  }, [length, lines, shownId, scrollToBottom]);

  return { scrollContainerRef, virtualizerRef, handleScroll, handleResize, justSentOwnLineRef };
}
