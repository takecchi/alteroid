/**
 * 「順番を待っている…」の下に出す、待ち状況の1行（見た目だけ）。文言は呼び手が組む（`@alteroid/logic` の `formatQueueStatusLine`）。
 * `line` が無いときは何も描かない: 引けない・失敗のときは「順番を待っている…」だけが残る。
 */
export function ChatQueueStatus({ line }: { line: string | null }) {
  if (line === null) return null;
  return (
    <p
      data-testid="chat-queue-status"
      className="border-l-2 border-border pl-3 text-xs text-muted-foreground"
    >
      {line}
    </p>
  );
}
