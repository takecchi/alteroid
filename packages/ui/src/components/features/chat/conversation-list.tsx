import { Archive, ArchiveRestore, BellDot, Plus } from 'lucide-react';
import type { ReactNode } from 'react';

import { useDisplayText } from '@/lib/display-text';
import { cn } from '@/lib/utils';

import { Button, Empty, ErrorNote, Spinner } from '../../common';

export interface ConversationListItem {
  id: string;
  preview: string;
  updatedLabel: string;
  messages: number;
  messagesAtLeast?: boolean;
  unread?: number;
}

// リンクを描く口を受ける: この層はルーターを知らないため
export type ConversationRenderLink = (
  target: { id: string | undefined; label?: string },
  slot: { className: string; children: ReactNode },
) => ReactNode;

interface ConversationListMore {
  onClick: () => void;
  loading?: boolean;
  error?: unknown;
}

// `unavailable` のとき「まだ会話がない。」を出さない: 読めていないのに会話が無いように読めるため
// 「新しい会話」のボタンを既定で Tab の順路から外す: リンクの中のボタンなので、Tab が同じ行き先に2回止まるため
export function ConversationList({
  items,
  activeId,
  renderLink,
  loading = false,
  error,
  unavailable = false,
  notes,
  inDrawer = false,
  newConversationTabStop = false,
  more,
  onRetry,
  archivedView,
  onUnarchiveItem,
  unarchivingId,
}: {
  items: readonly ConversationListItem[] | undefined;
  activeId: string | undefined;
  renderLink: ConversationRenderLink;
  loading?: boolean;
  error?: unknown;
  unavailable?: boolean;
  notes?: readonly ReactNode[];
  inDrawer?: boolean;
  newConversationTabStop?: boolean;
  more?: ConversationListMore;
  onRetry?: () => void;
  archivedView?: { showing: boolean; onToggle: () => void };
  onUnarchiveItem?: (id: string) => void;
  unarchivingId?: string;
}) {
  const display = useDisplayText();
  const showingArchived = archivedView?.showing === true;
  const heading = showingArchived ? 'アーカイブ済み' : '会話';
  const withRestore = showingArchived && onUnarchiveItem !== undefined;
  return (
    <aside
      className={cn(
        'flex flex-col bg-card',
        inDrawer ? 'min-h-0 flex-1' : 'w-64 shrink-0 border-r border-border',
      )}
    >
      <div
        className={cn(
          'flex items-center justify-between border-b border-border px-3 py-3',
          // Drawer の閉じるボタンが右上に居る: 「新しい会話」を左へ寄せて重ねない
          inDrawer && 'pr-14',
        )}
      >
        <span className="text-sm font-semibold">{heading}</span>
        {renderLink(
          { id: undefined, label: '新しい会話' },
          {
            className: '',
            children: (
              <Button
                size="sm"
                variant="ghost"
                aria-label="新しい会話"
                tabIndex={newConversationTabStop ? undefined : -1}
              >
                <Plus className="size-4" aria-hidden />
              </Button>
            ),
          },
        )}
      </div>

      {/* relative を外さない: 未読の sr-only（absolute）が画面全体を基準にして流れの外へ抜け、一覧の下の方に未読があるとページ全体が縦に伸びるため */}
      <div className="relative min-h-0 flex-1 overflow-y-auto">
        <ErrorNote error={error} className="m-3" />
        {onRetry !== undefined && error !== undefined && error !== null && (
          <div className="px-3 pb-2">
            <Button size="sm" onClick={onRetry}>
              もう一度試す
            </Button>
          </div>
        )}
        {loading ? (
          <Spinner />
        ) : unavailable ? null : items === undefined || items.length === 0 ? (
          <Empty>{showingArchived ? 'アーカイブ済みの会話はない。' : 'まだ会話がない。'}</Empty>
        ) : (
          <ul aria-label={heading}>
            {items.map((item) => (
              <li
                key={item.id}
                className={cn(withRestore && 'flex items-stretch border-b border-border')}
              >
                {renderLink(
                  { id: item.id },
                  {
                    className: cn(
                      'block px-3 py-2 transition-colors hover:bg-muted',
                      withRestore ? 'min-w-0 flex-1' : 'border-b border-border',
                      item.id === activeId && 'lumen-edge bg-accent text-accent-foreground',
                    ),
                    children: (
                      <>
                        <div className="flex items-center gap-2">
                          <p
                            className={cn(
                              'min-w-0 flex-1 truncate text-xs',
                              unreadOf(item) > 0 && 'font-semibold',
                            )}
                          >
                            {/* 伏せる: 見出しは発言の抜粋で、本文と同じく秘密が入りうるため */}
                            {display.body(item.preview)}
                          </p>
                          {unreadOf(item) > 0 && <UnreadMark count={unreadOf(item)} />}
                        </div>
                        <p className="mt-0.5 text-[11px] text-muted-foreground">
                          {item.updatedLabel} · 発言 <span data-numeric>{item.messages}</span> 件
                          {item.messagesAtLeast === true ? '以上' : ''}
                        </p>
                      </>
                    ),
                  },
                )}
                {/* リンクの外に置く: 操作要素をリンクの中へ入れ子にしないため */}
                {withRestore && (
                  <div className="flex shrink-0 items-center px-1">
                    <Button
                      size="sm"
                      variant="ghost"
                      aria-label="アーカイブを解除"
                      title="一覧に戻す"
                      loading={unarchivingId === item.id}
                      onClick={() => onUnarchiveItem(item.id)}
                    >
                      <ArchiveRestore className="size-3.5" aria-hidden />
                    </Button>
                  </div>
                )}
              </li>
            ))}
          </ul>
        )}
        {more !== undefined && (
          <div className="px-3 py-2">
            {more.error !== undefined && more.error !== null && (
              <p role="alert" className="mb-1 text-[11px] break-words text-destructive">
                続きを読めなかった（
                {display.error(
                  more.error instanceof Error ? more.error.message : String(more.error),
                )}
                ）。もう一度押せば取り直す。
              </p>
            )}
            <Button
              size="sm"
              variant="ghost"
              className="w-full"
              disabled={more.loading === true}
              onClick={more.onClick}
            >
              {more.loading === true ? '読み込み中…' : 'もっと見る'}
            </Button>
          </div>
        )}
        {archivedView !== undefined && (
          <div className="px-3 py-2">
            <Button
              size="sm"
              variant="ghost"
              className="w-full"
              aria-pressed={archivedView.showing}
              onClick={archivedView.onToggle}
            >
              <Archive className="size-3.5" aria-hidden />
              {archivedView.showing ? 'アーカイブ済みを隠す' : 'アーカイブ済みを表示'}
            </Button>
          </div>
        )}
      </div>

      {notes?.map((note, index) => (
        <p
          key={index}
          className="border-t border-border px-3 py-2 text-[11px] text-muted-foreground"
        >
          {note}
        </p>
      ))}
    </aside>
  );
}

function unreadOf(item: ConversationListItem): number {
  return item.unread ?? 0;
}

function UnreadMark({ count }: { count: number }) {
  return (
    <>
      <span
        aria-hidden
        className="inline-flex shrink-0 items-center gap-1 rounded-full bg-primary px-1.5 py-0.5 text-[10px] font-semibold text-primary-foreground"
      >
        <BellDot className="size-3" aria-hidden />
        <span data-numeric>{count}</span>
      </span>
      <span className="sr-only">未読 {count} 件</span>
    </>
  );
}
