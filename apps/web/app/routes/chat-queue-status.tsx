import { useEffect, useState } from 'react';

import { ChatQueueStatus } from '@alteroid/ui';
import { useChatQueue } from '@alteroid/swr';
import { formatQueueStatusLine } from '@alteroid/logic';

/**
 * 「順番を待っている…」の行の下に付く待ち状況。データは5秒おきに引き直し、経過だけを画面の側で1秒ごとに数える。
 * 引けない・失敗のときは何も出さない（行そのものが「順番を待っている…」だけに戻る）。
 * この部品は待ちの行を描くときだけ置かれる: 行が差し替わって消えれば、引き直しも秒数の更新も止まる。
 */
export function ChatQueueStatusLine({ conversationId }: { conversationId: string | undefined }) {
  const { data, error } = useChatQueue(conversationId ?? null);
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);
  const line = data === undefined || error !== undefined ? null : formatQueueStatusLine(data, now);
  return <ChatQueueStatus line={line} />;
}
