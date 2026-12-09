import { useEffect, useRef, useState } from 'react';

/**
 * 要素が一度でも画面に入ったら `true` を返し続ける（`enabled` が偽のあいだは見張らない）。
 * IntersectionObserver が無い環境では最初から見えている扱いにする。
 * 一覧のサムネを、見えている行だけ取るために使う（「ファイル」画面とチャットの添付で共有する）。
 */
export function useFirstVisible<T extends Element>(enabled: boolean) {
  const ref = useRef<T>(null);
  const [visible, setVisible] = useState(typeof IntersectionObserver === 'undefined');

  useEffect(() => {
    if (!enabled || visible) return;
    const element = ref.current;
    if (element === null) return;
    const observer = new IntersectionObserver((entries) => {
      if (entries.some((entry) => entry.isIntersecting)) {
        setVisible(true);
        observer.disconnect();
      }
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, [enabled, visible]);

  return [ref, visible] as const;
}
