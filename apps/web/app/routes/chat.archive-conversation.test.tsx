// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { createMemoryRouter, RouterProvider, useParams } from 'react-router';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { json, Providers, sse, storeTestBaseUrl } from '~/test-support';

import Chat from './chat';

const OPEN = 'conv-arch-open';
const OTHER = 'conv-arch-other';

const ChatRoute = Chat as unknown as (props: {
  loaderData: { conversationId: string | undefined };
}) => React.ReactElement;

function Harness() {
  const params = useParams();
  return <ChatRoute loaderData={{ conversationId: params.conversationId }} />;
}

function renderChat(initial: string) {
  const router = createMemoryRouter(
    [
      { path: '/chat', Component: Harness },
      { path: '/chat/:conversationId', Component: Harness },
    ],
    { initialEntries: [initial] },
  );
  return {
    router,
    ...render(
      <Providers>
        <RouterProvider router={router} />
      </Providers>,
    ),
  };
}

const summary = (conversationId: string, archived: boolean) => ({
  conversationId,
  startedAt: '2026-10-01T00:00:00.000Z',
  updatedAt: '2026-10-01T00:00:00.000Z',
  messages: 2,
  preview: `${conversationId} の会話`,
  unreadCount: 0,
  readThrough: null,
  archived,
});

interface Daemon {
  archived: Set<string>;
  requests: { method: string; url: string }[];
  failUnarchive: boolean;
  failArchive: boolean;
}

// アーカイブの正本は daemon 側（偽 API）が持つ: POST /chat（新しい発言）が積まれるとアーカイブが外れる、という実際のサーバの振る舞いを写す。
// DELETE・POST が同じ URL を使うので `stubFetch`（URL だけで振り分ける）では書けない。openapi-fetch は `Request` を渡してくる
function fakeDaemon(initialArchived: string[]): Daemon {
  const daemon: Daemon = {
    archived: new Set(initialArchived),
    requests: [],
    failUnarchive: false,
    failArchive: false,
  };
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = input instanceof Request ? input : null;
    const raw = request?.url ?? (typeof input === 'string' ? input : String(input));
    const method = request?.method ?? init?.method ?? 'GET';
    const target = new URL(raw);
    daemon.requests.push({ method, url: raw });
    const archiveRoute = /^\/conversations\/([^/]+)\/archive$/.exec(target.pathname);
    if (archiveRoute !== null) {
      const id = archiveRoute[1] as string;
      if (method === 'POST') {
        if (daemon.failArchive) return json({ error: 'アーカイブできない', code: 'internal' }, 500);
        daemon.archived.add(id);
        return json({ conversationId: id, archived: true });
      }
      if (daemon.failUnarchive) return json({ error: '解除できない', code: 'internal' }, 500);
      daemon.archived.delete(id);
      return json({ conversationId: id, archived: false });
    }
    if (method === 'POST' && target.pathname === '/chat') {
      daemon.archived.delete(OPEN);
      return sse(
        [
          { event: 'open', data: { conversationId: OPEN } },
          { event: 'done', data: { type: 'done' } },
        ],
        { signal: init?.signal ?? request?.signal },
      );
    }
    if (target.pathname.endsWith('/stream')) {
      return sse([{ event: 'open', data: { inProgress: false, conversationId: OPEN } }], {
        signal: init?.signal ?? request?.signal,
      });
    }
    if (target.pathname === '/approvals') return json({ approvals: [] });
    const detail = /^\/conversations\/([^/]+)$/.exec(target.pathname);
    if (detail !== null) {
      const id = detail[1] as string;
      return json({
        conversationId: id,
        messages: [],
        scanned: 0,
        reachedStart: true,
        supersededCount: 0,
        archived: daemon.archived.has(id),
      });
    }
    if (target.pathname === '/conversations') {
      const only = target.searchParams.get('archived') === 'only';
      const all = [OPEN, OTHER].map((id) => summary(id, daemon.archived.has(id)));
      return json({
        conversations: all.filter((conversation) => conversation.archived === only),
        scanned: 4,
        reachedStart: true,
        hiddenByLimit: 0,
      });
    }
    throw new TypeError(`Failed to fetch: ${raw}`);
  }) as typeof fetch;
  return daemon;
}

let originalFetch: typeof fetch;

beforeEach(() => {
  originalFetch = globalThis.fetch;
  localStorage.clear();
  sessionStorage.clear();
  storeTestBaseUrl();
});

afterEach(async () => {
  // 投函は `open` のあとで recordOwnMessage（SWR の mutate）を呼ぶので、その続きを流してから外す
  await act(async () => undefined);
  cleanup();
  globalThis.fetch = originalFetch;
});

const posts = (daemon: Daemon, suffix: string) =>
  daemon.requests.filter((r) => r.method === 'POST' && new URL(r.url).pathname.endsWith(suffix));
const deletes = (daemon: Daemon) => daemon.requests.filter((r) => r.method === 'DELETE');
const listQueries = (daemon: Daemon) =>
  daemon.requests
    .filter((r) => r.method === 'GET' && new URL(r.url).pathname === '/conversations')
    .map((r) => new URL(r.url).searchParams.get('archived'));

describe('ヘッダーの「アーカイブ」', () => {
  it('押すと POST /conversations/:id/archive が飛び、ボタンが「アーカイブを解除」に変わり、notice が出て、その会話に留まる', async () => {
    const daemon = fakeDaemon([]);
    const { router } = renderChat(`/chat/${OPEN}`);

    fireEvent.click(await screen.findByRole('button', { name: 'アーカイブ' }));

    expect(await screen.findByRole('button', { name: 'アーカイブを解除' })).toBeTruthy();
    expect(posts(daemon, '/archive').map((r) => new URL(r.url).pathname)).toEqual([
      `/conversations/${OPEN}/archive`,
    ]);
    const notice = await screen.findByText(/アーカイブした。会話一覧から隠した（中身はそのまま）/);
    expect(notice.textContent).toContain('新しい発言が来ると一覧に戻る');
    expect(router.state.location.pathname).toBe(`/chat/${OPEN}`);
    // 一覧（既定）からは隠れる
    await waitFor(() => {
      const names = within(screen.getByRole('list', { name: '会話' }))
        .getAllByRole('listitem')
        .map((row) => row.textContent ?? '');
      expect(names.some((text) => text.includes(OPEN))).toBe(false);
      expect(names.some((text) => text.includes(OTHER))).toBe(true);
    });
  });

  it('アーカイブ済みの会話では「アーカイブを解除」が出て、押すと DELETE が飛び、解除の notice が出る', async () => {
    const daemon = fakeDaemon([OPEN]);
    const { router } = renderChat(`/chat/${OPEN}`);

    fireEvent.click(await screen.findByRole('button', { name: 'アーカイブを解除' }));

    expect(await screen.findByRole('button', { name: 'アーカイブ' })).toBeTruthy();
    expect(deletes(daemon).map((r) => new URL(r.url).pathname)).toEqual([
      `/conversations/${OPEN}/archive`,
    ]);
    expect(await screen.findByText('アーカイブを解除した。会話一覧に戻した。')).toBeTruthy();
    expect(router.state.location.pathname).toBe(`/chat/${OPEN}`);
  });

  it('別の会話へ移ったら notice は出さない', async () => {
    fakeDaemon([]);
    const { router } = renderChat(`/chat/${OPEN}`);
    fireEvent.click(await screen.findByRole('button', { name: 'アーカイブ' }));
    await screen.findByText(/アーカイブした。会話一覧から隠した/);

    await act(async () => {
      await router.navigate(`/chat/${OTHER}`);
    });

    await waitFor(() =>
      expect(screen.queryByText(/アーカイブした。会話一覧から隠した/)).toBeNull(),
    );
  });

  it('失敗したら失敗の表示を出し、ボタンは「アーカイブ」のまま、notice は出さない', async () => {
    const daemon = fakeDaemon([]);
    daemon.failArchive = true;
    renderChat(`/chat/${OPEN}`);

    fireEvent.click(await screen.findByRole('button', { name: 'アーカイブ' }));

    expect((await screen.findByRole('alert')).textContent).toContain('アーカイブできない');
    expect(screen.getByRole('button', { name: 'アーカイブ' })).toBeTruthy();
    expect(screen.queryByText(/アーカイブした。会話一覧から隠した/)).toBeNull();
  });
});

describe('アーカイブ済みの会話へ新しい発言が来たとき', () => {
  it('自分が送ると、詳細が取り直され、ヘッダーが「アーカイブ」に戻り、一覧にも戻る', async () => {
    const daemon = fakeDaemon([OPEN]);
    renderChat(`/chat/${OPEN}`);
    await screen.findByRole('button', { name: 'アーカイブを解除' });
    const detailFetchesBefore = daemon.requests.filter(
      (r) => r.method === 'GET' && new URL(r.url).pathname === `/conversations/${OPEN}`,
    ).length;

    const textbox = await screen.findByPlaceholderText(/クローンに話しかける/);
    fireEvent.change(textbox, { target: { value: '続きを話す' } });
    fireEvent.click(await screen.findByRole('button', { name: 'メッセージを送信' }));

    expect(await screen.findByRole('button', { name: 'アーカイブ' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'アーカイブを解除' })).toBeNull();
    const detailFetchesAfter = daemon.requests.filter(
      (r) => r.method === 'GET' && new URL(r.url).pathname === `/conversations/${OPEN}`,
    ).length;
    expect(detailFetchesAfter).toBeGreaterThan(detailFetchesBefore);
    await waitFor(() => {
      const hrefs = within(screen.getByRole('list', { name: '会話' }))
        .getAllByRole('link')
        .map((link) => link.getAttribute('href'));
      expect(hrefs).toContain(`/chat/${OPEN}`);
    });
  });

  it('「アーカイブした」の notice は、新しい発言で外れたあとは残らない', async () => {
    fakeDaemon([]);
    renderChat(`/chat/${OPEN}`);
    fireEvent.click(await screen.findByRole('button', { name: 'アーカイブ' }));
    await screen.findByText(/アーカイブした。会話一覧から隠した/);

    const textbox = await screen.findByPlaceholderText(/クローンに話しかける/);
    fireEvent.change(textbox, { target: { value: '続きを話す' } });
    fireEvent.click(await screen.findByRole('button', { name: 'メッセージを送信' }));

    expect(await screen.findByRole('button', { name: 'アーカイブ' })).toBeTruthy();
    await waitFor(() =>
      expect(screen.queryByText(/アーカイブした。会話一覧から隠した/)).toBeNull(),
    );
  });
});

describe('会話の一覧のアーカイブ済み', () => {
  it('既定は archived を付けない一覧を取り、アーカイブ済みは出さない。「アーカイブ済みを表示」で archived=only に切り替わる', async () => {
    const daemon = fakeDaemon([OTHER]);
    renderChat('/chat');

    const list = await screen.findByRole('list', { name: '会話' });
    expect(within(list).getAllByRole('listitem')).toHaveLength(1);
    expect(list.textContent).toContain(OPEN);
    expect(list.textContent).not.toContain(OTHER);
    expect(new Set(listQueries(daemon))).toEqual(new Set([null]));

    fireEvent.click(screen.getByRole('button', { name: 'アーカイブ済みを表示' }));

    const archivedList = await screen.findByRole('list', { name: 'アーカイブ済み' });
    expect(archivedList.textContent).toContain(OTHER);
    expect(archivedList.textContent).not.toContain(OPEN);
    expect(listQueries(daemon)).toContain('only');
    expect(screen.getByRole('button', { name: 'アーカイブ済みを隠す' })).toBeTruthy();
  });

  it('行の解除ボタンで DELETE が飛び、その行は一覧から消える。行はリンクとして開ける', async () => {
    const daemon = fakeDaemon([OTHER]);
    const { router } = renderChat('/chat');
    await screen.findByRole('list', { name: '会話' });
    fireEvent.click(screen.getByRole('button', { name: 'アーカイブ済みを表示' }));
    const archivedList = await screen.findByRole('list', { name: 'アーカイブ済み' });

    const link = within(archivedList).getByRole('link');
    expect(link.getAttribute('href')).toBe(`/chat/${OTHER}`);

    fireEvent.click(within(archivedList).getByRole('button', { name: 'アーカイブを解除' }));

    await waitFor(() => expect(deletes(daemon)).toHaveLength(1));
    expect(new URL(deletes(daemon)[0]?.url ?? 'http://x/').pathname).toBe(
      `/conversations/${OTHER}/archive`,
    );
    expect(await screen.findByText('アーカイブ済みの会話はない。')).toBeTruthy();
    expect(router.state.location.pathname).toBe('/chat');
  });

  it('解除に失敗したら、一覧の下に失敗を言い、行は残る', async () => {
    const daemon = fakeDaemon([OTHER]);
    daemon.failUnarchive = true;
    renderChat('/chat');
    await screen.findByRole('list', { name: '会話' });
    fireEvent.click(screen.getByRole('button', { name: 'アーカイブ済みを表示' }));
    const archivedList = await screen.findByRole('list', { name: 'アーカイブ済み' });

    fireEvent.click(within(archivedList).getByRole('button', { name: 'アーカイブを解除' }));

    expect(await screen.findByText(/アーカイブを解除できなかった（解除できない）/)).toBeTruthy();
    expect(
      within(screen.getByRole('list', { name: 'アーカイブ済み' })).getAllByRole('listitem'),
    ).toHaveLength(1);
  });
});
