// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { ConversationList } from './conversation-list';

afterEach(cleanup);

function renderList(unread: number | undefined) {
  render(
    <ConversationList
      items={[
        {
          id: 'c1',
          preview: '来週の資料',
          updatedLabel: '3 分前',
          messages: 4,
          ...(unread === undefined ? {} : { unread }),
        },
      ]}
      activeId={undefined}
      renderLink={(_target, slot) => (
        <a href="#x" className={slot.className}>
          {slot.children}
        </a>
      )}
    />,
  );
}

describe('ConversationList: 未読の印', () => {
  it('未読があれば、項目の名前に「未読 N 件」が1回だけ入り、数字と記号は読み上げから外れる', () => {
    renderList(3);

    const link = screen.getByRole('link', { name: /来週の資料/ });
    expect(link.getAttribute('aria-label')).toBeNull();
    expect(link.textContent).toContain('未読 3 件');
    const visual = link.querySelector('[aria-hidden="true"]:not(svg)');
    expect(visual?.textContent).toBe('3');
    expect(visual?.querySelector('svg')).not.toBeNull();
    expect(screen.getByText('来週の資料').className).toContain('font-semibold');
  });

  it.each([[0], [undefined]])('未読が %s なら印を出さず、行の文字も強くしない', (unread) => {
    renderList(unread);

    expect(screen.queryByText(/未読/)).toBeNull();
    expect(screen.getByText('来週の資料').className).not.toContain('font-semibold');
  });
});

describe('ConversationList: 発言数', () => {
  function subline(messagesAtLeast: boolean | undefined): string {
    render(
      <ConversationList
        items={[
          {
            id: 'c1',
            preview: '来週の資料',
            updatedLabel: '3 分前',
            messages: 4,
            ...(messagesAtLeast === undefined ? {} : { messagesAtLeast }),
          },
        ]}
        activeId={undefined}
        renderLink={(_target, slot) => <a className={slot.className}>{slot.children}</a>}
      />,
    );
    return screen.getByText(/3 分前/).textContent ?? '';
  }

  it('「発言 N 件」と出す（往復とは言わない）', () => {
    expect(subline(undefined)).toBe('3 分前 · 発言 4 件');
  });

  it('messagesAtLeast が偽なら「以上」を付けない', () => {
    expect(subline(false)).toBe('3 分前 · 発言 4 件');
  });

  it('messagesAtLeast が真なら「発言 N 件以上」', () => {
    expect(subline(true)).toBe('3 分前 · 発言 4 件以上');
  });
});

describe('ConversationList: もっと見る（#3404）', () => {
  const renderLink = (_target: unknown, slot: { className: string; children: React.ReactNode }) => (
    <a href="#x" className={slot.className}>
      {slot.children}
    </a>
  );
  const items = [{ id: 'c1', preview: 'a', updatedLabel: '1 分前', messages: 1 }];

  it('more が無ければボタンを出さない', () => {
    render(<ConversationList items={items} activeId={undefined} renderLink={renderLink} />);
    expect(screen.queryByRole('button', { name: 'もっと見る' })).toBeNull();
  });

  it('more があれば押せて、読み込み中は押せない', () => {
    const onClick = vi.fn();
    const { rerender } = render(
      <ConversationList
        items={items}
        activeId={undefined}
        renderLink={renderLink}
        more={{ onClick }}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: 'もっと見る' }));
    expect(onClick).toHaveBeenCalledTimes(1);
    rerender(
      <ConversationList
        items={items}
        activeId={undefined}
        renderLink={renderLink}
        more={{ onClick, loading: true }}
      />,
    );
    expect(
      (screen.getByRole('button', { name: '読み込み中…' }) as HTMLButtonElement).disabled,
    ).toBe(true);
  });

  it('続きの失敗は一覧の下に小さく出て、一覧は残る', () => {
    render(
      <ConversationList
        items={items}
        activeId={undefined}
        renderLink={renderLink}
        more={{ onClick: () => {}, error: new Error('繋がらない') }}
      />,
    );
    expect(screen.getByRole('alert').textContent).toContain('続きを読めなかった（繋がらない）');
    expect(screen.getByRole('link', { name: /a/ })).toBeTruthy();
  });
});

describe('ConversationList: アーカイブ済みの表示', () => {
  const renderLink = (_target: unknown, slot: { className: string; children: React.ReactNode }) => (
    <a href="#x" className={slot.className}>
      {slot.children}
    </a>
  );
  const items = [
    { id: 'c1', preview: '来週の資料', updatedLabel: '1 分前', messages: 1 },
    { id: 'c2', preview: '旅行の相談', updatedLabel: '2 分前', messages: 2 },
  ];

  it('archivedView が無ければトグルを出さない', () => {
    render(<ConversationList items={items} activeId={undefined} renderLink={renderLink} />);
    expect(screen.queryByRole('button', { name: /アーカイブ/ })).toBeNull();
  });

  it('showing が偽なら「アーカイブ済みを表示」(aria-pressed=false) で、押すと onToggle を呼ぶ', () => {
    const onToggle = vi.fn();
    render(
      <ConversationList
        items={items}
        activeId={undefined}
        renderLink={renderLink}
        archivedView={{ showing: false, onToggle }}
        onUnarchiveItem={() => {}}
      />,
    );
    const toggle = screen.getByRole('button', { name: 'アーカイブ済みを表示' });
    expect(toggle.getAttribute('aria-pressed')).toBe('false');
    fireEvent.click(toggle);
    expect(onToggle).toHaveBeenCalledTimes(1);
    expect(screen.getByText('会話')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'アーカイブを解除' })).toBeNull();
  });

  it('showing が真なら見出しが「アーカイブ済み」になり、トグルは「隠す」(aria-pressed=true)', () => {
    render(
      <ConversationList
        items={items}
        activeId={undefined}
        renderLink={renderLink}
        archivedView={{ showing: true, onToggle: () => {} }}
      />,
    );
    const toggle = screen.getByRole('button', { name: 'アーカイブ済みを隠す' });
    expect(toggle.getAttribute('aria-pressed')).toBe('true');
    expect(screen.getByText('アーカイブ済み')).toBeTruthy();
    expect(screen.queryByText('会話')).toBeNull();
  });

  it('空のとき、通常は「まだ会話がない。」、アーカイブ表示中は「アーカイブ済みの会話はない。」', () => {
    const { rerender } = render(
      <ConversationList
        items={[]}
        activeId={undefined}
        renderLink={renderLink}
        archivedView={{ showing: false, onToggle: () => {} }}
      />,
    );
    expect(screen.getByText('まだ会話がない。')).toBeTruthy();
    rerender(
      <ConversationList
        items={[]}
        activeId={undefined}
        renderLink={renderLink}
        archivedView={{ showing: true, onToggle: () => {} }}
      />,
    );
    expect(screen.getByText('アーカイブ済みの会話はない。')).toBeTruthy();
    expect(screen.queryByText('まだ会話がない。')).toBeNull();
  });

  it('各行の「アーカイブを解除」は onUnarchiveItem(id) を呼び、リンクの外にある', () => {
    const onUnarchiveItem = vi.fn();
    render(
      <ConversationList
        items={items}
        activeId={undefined}
        renderLink={renderLink}
        archivedView={{ showing: true, onToggle: () => {} }}
        onUnarchiveItem={onUnarchiveItem}
      />,
    );
    const buttons = screen.getAllByRole('button', { name: 'アーカイブを解除' });
    expect(buttons).toHaveLength(2);
    expect(buttons.every((button) => button.closest('a') === null)).toBe(true);
    fireEvent.click(buttons[1] as HTMLElement);
    expect(onUnarchiveItem).toHaveBeenCalledWith('c2');
    expect(onUnarchiveItem).toHaveBeenCalledTimes(1);
  });

  it('onUnarchiveItem が無ければ解除ボタンを出さない', () => {
    render(
      <ConversationList
        items={items}
        activeId={undefined}
        renderLink={renderLink}
        archivedView={{ showing: true, onToggle: () => {} }}
      />,
    );
    expect(screen.queryByRole('button', { name: 'アーカイブを解除' })).toBeNull();
  });

  it('unarchivingId の行だけ押せない', () => {
    render(
      <ConversationList
        items={items}
        activeId={undefined}
        renderLink={renderLink}
        archivedView={{ showing: true, onToggle: () => {} }}
        onUnarchiveItem={() => {}}
        unarchivingId="c1"
      />,
    );
    const [first, second] = screen.getAllByRole('button', {
      name: 'アーカイブを解除',
    }) as HTMLButtonElement[];
    expect(first?.disabled).toBe(true);
    expect(second?.disabled).toBe(false);
  });
});

describe('ConversationList: 一覧の取得に失敗したとき', () => {
  const link = (_target: unknown, slot: { className: string; children: React.ReactNode }) => (
    <a href="#x" className={slot.className}>
      {slot.children}
    </a>
  );

  it('onRetry があれば「もう一度試す」を出し、押すと呼ぶ', () => {
    const onRetry = vi.fn();
    render(
      <ConversationList
        items={undefined}
        activeId={undefined}
        renderLink={link}
        error={new Error('繋がらない')}
        unavailable
        onRetry={onRetry}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: 'もう一度試す' }));
    expect(onRetry).toHaveBeenCalledTimes(1);
  });

  it('失敗が無いとき・onRetry が無いときは出さない', () => {
    const { rerender } = render(
      <ConversationList items={[]} activeId={undefined} renderLink={link} onRetry={() => {}} />,
    );
    expect(screen.queryByRole('button', { name: 'もう一度試す' })).toBeNull();
    rerender(
      <ConversationList
        items={undefined}
        activeId={undefined}
        renderLink={link}
        error={new Error('x')}
      />,
    );
    expect(screen.queryByRole('button', { name: 'もう一度試す' })).toBeNull();
  });
});
