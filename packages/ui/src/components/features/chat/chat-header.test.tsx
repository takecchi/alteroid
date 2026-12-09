// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { ChatHeader } from './chat-header';

afterEach(cleanup);

describe('ChatHeader: アーカイブ', () => {
  it('archived が偽なら「アーカイブ」を出し、押すと onArchive を呼ぶ', () => {
    const onArchive = vi.fn();
    const onUnarchive = vi.fn();
    render(<ChatHeader conversationId="c1" onArchive={onArchive} onUnarchive={onUnarchive} />);

    expect(screen.queryByRole('button', { name: 'アーカイブを解除' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'アーカイブ' }));
    expect(onArchive).toHaveBeenCalledTimes(1);
    expect(onUnarchive).not.toHaveBeenCalled();
  });

  it('archived が真なら「アーカイブを解除」を出し、押すと onUnarchive を呼ぶ', () => {
    const onArchive = vi.fn();
    const onUnarchive = vi.fn();
    render(
      <ChatHeader conversationId="c1" archived onArchive={onArchive} onUnarchive={onUnarchive} />,
    );

    expect(screen.queryByRole('button', { name: 'アーカイブ' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'アーカイブを解除' }));
    expect(onUnarchive).toHaveBeenCalledTimes(1);
    expect(onArchive).not.toHaveBeenCalled();
  });

  it('対応するコールバックが無ければボタンを出さない', () => {
    const { rerender } = render(<ChatHeader conversationId="c1" onUnarchive={() => {}} />);
    expect(screen.queryByRole('button', { name: 'アーカイブ' })).toBeNull();
    rerender(<ChatHeader conversationId="c1" archived onArchive={() => {}} />);
    expect(screen.queryByRole('button', { name: 'アーカイブを解除' })).toBeNull();
  });

  it('アーカイブだけでもボタン群が出る', () => {
    const { container } = render(<ChatHeader conversationId="c1" onArchive={() => {}} />);
    expect(container.querySelector('[data-chat-archive]')).not.toBeNull();
  });

  it('会話が無いときは出さない', () => {
    render(<ChatHeader conversationId={undefined} onArchive={() => {}} />);
    expect(screen.queryByRole('button', { name: 'アーカイブ' })).toBeNull();
  });

  it('「会話を終える」と「会話を削除」の間に並ぶ', () => {
    const { container } = render(
      <ChatHeader conversationId="c1" onEnd={() => {}} onArchive={() => {}} onDelete={() => {}} />,
    );
    const labels = Array.from(container.querySelectorAll('header button[aria-label]')).map((el) =>
      el.getAttribute('aria-label'),
    );
    expect(labels).toEqual(['会話を終える', 'アーカイブ', '会話を削除']);
  });

  it('archiving の間は押せない', () => {
    const onArchive = vi.fn();
    render(<ChatHeader conversationId="c1" onArchive={onArchive} archiving />);
    const button = screen.getByRole('button', { name: 'アーカイブ' }) as HTMLButtonElement;
    expect(button.disabled).toBe(true);
  });
});
