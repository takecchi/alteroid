// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { ConversationSummary } from '@alteroid/logic';
import { json, Providers, stubFetch, storeTestBaseUrl, type FetchStub } from '../test-support';
import { useArchiveConversation, useRecordOwnMessage, useUnarchiveConversation } from './mutations';
import { KEY, useConversation, useConversations } from './queries';

const summary = (conversationId: string, archived: boolean): ConversationSummary => ({
  conversationId,
  startedAt: '2026-10-01T00:00:00.000Z',
  updatedAt: '2026-10-01T00:00:00.000Z',
  messages: 2,
  preview: `${conversationId} の会話`,
  unreadCount: 0,
  readThrough: null,
  archived,
});

let originalFetch: typeof fetch;

beforeEach(() => {
  originalFetch = globalThis.fetch;
  localStorage.clear();
  storeTestBaseUrl();
});

afterEach(() => {
  cleanup();
  globalThis.fetch = originalFetch;
});

describe('useConversations の archived とキー', () => {
  it('既定（指さない・exclude）のキーは今までと同じ形で、only のときだけ archived が載る', () => {
    expect(KEY.conversations(30, 1)).toEqual({ type: 'conversations', limit: 30, pages: 1 });
    expect(KEY.conversations(30, 1, 'exclude')).toEqual({
      type: 'conversations',
      limit: 30,
      pages: 1,
    });
    expect(KEY.conversations(30, 1, 'only')).toEqual({
      type: 'conversations',
      limit: 30,
      pages: 1,
      archived: 'only',
    });
  });

  it('既定の取得は archived をクエリに載せず、only はクエリへ渡す', async () => {
    const stub = stubFetch((url) => {
      if (url.includes('/conversations')) {
        return json({ conversations: [], scanned: 0, reachedStart: true, hiddenByLimit: 0 });
      }
      return undefined;
    });
    function Probe() {
      useConversations(30);
      useConversations(30, { archived: 'only' });
      return null;
    }
    render(
      <Providers>
        <Probe />
      </Providers>,
    );
    await waitFor(() => expect(stub.calls).toHaveLength(2));
    const queries = stub.calls.map((url) => new URL(url).searchParams.get('archived'));
    expect(queries.sort()).toEqual([null, 'only']);
  });

  it('アーカイブ済みの記録が読めない知らせ（archiveStateUnreadable）を先頭の頁から運ぶ', async () => {
    stubFetch((url) =>
      url.includes('/conversations')
        ? json({
            conversations: [summary('a', false)],
            scanned: 1,
            reachedStart: true,
            hiddenByLimit: 0,
            archiveStateUnreadable: '壊れている',
          })
        : undefined,
    );
    function Probe() {
      const { data } = useConversations(30);
      return <p data-testid="reason">{data?.archiveStateUnreadable ?? ''}</p>;
    }
    render(
      <Providers>
        <Probe />
      </Providers>,
    );
    await waitFor(() => expect(screen.getByTestId('reason').textContent).toBe('壊れている'));
  });
});

// 一覧（既定・アーカイブ済みだけ）と、会話の詳細を同時に開いた画面
function installServer() {
  const state = { archived: new Set<string>() };
  const stub: FetchStub = stubFetch((url, init) => {
    const method = init?.method ?? 'GET';
    const request = stub.entries.at(-1)?.request;
    const verb = request?.method ?? method;
    const target = new URL(url);
    if (target.pathname === '/conversations/conv-1/archive') {
      if (verb === 'POST') {
        state.archived.add('conv-1');
        return json({
          conversationId: 'conv-1',
          archived: true,
          archivedThrough: { id: 'm2', at: '2026-10-01T00:00:00.000Z' },
          archivedAt: '2026-10-01T00:00:01.000Z',
        });
      }
      state.archived.delete('conv-1');
      return json({ conversationId: 'conv-1', archived: false });
    }
    if (target.pathname === '/conversations/conv-404/archive') {
      return json({ error: '会話が無い', code: 'conversation_not_found' }, 404);
    }
    if (target.pathname === '/conversations/conv-1') {
      return json({
        conversationId: 'conv-1',
        messages: [],
        scanned: 0,
        reachedStart: true,
        supersededCount: 0,
        readThrough: null,
        unreadCount: 0,
        archived: state.archived.has('conv-1'),
      });
    }
    if (target.pathname === '/conversations') {
      const only = target.searchParams.get('archived') === 'only';
      const all = ['conv-1', 'conv-2'].map((id) => summary(id, state.archived.has(id)));
      return json({
        conversations: all.filter((c) => c.archived === only),
        scanned: 4,
        reachedStart: true,
        hiddenByLimit: 0,
      });
    }
    return undefined;
  });
  return { state, stub };
}

function ArchiveProbe({ target = 'conv-1' }: { target?: string }) {
  const visible = useConversations(30);
  const archivedOnly = useConversations(30, { archived: 'only' });
  const detail = useConversation('conv-1');
  const archive = useArchiveConversation();
  const unarchive = useUnarchiveConversation();
  const [shown, setShown] = useState('');
  return (
    <div>
      <button
        onClick={() =>
          archive(target).then(
            (result) => setShown(`archived:${String(result.archived)}`),
            (caught: unknown) => setShown(`ng:${(caught as Error).message}`),
          )
        }
      >
        アーカイブする
      </button>
      <button
        onClick={() =>
          unarchive(target).then(
            (result) => setShown(`archived:${String(result.archived)}`),
            (caught: unknown) => setShown(`ng:${(caught as Error).message}`),
          )
        }
      >
        解除する
      </button>
      <p data-testid="shown">{shown}</p>
      <p data-testid="visible">
        {(visible.data?.conversations ?? []).map((c) => c.conversationId).join(',')}
      </p>
      <p data-testid="only">
        {(archivedOnly.data?.conversations ?? []).map((c) => c.conversationId).join(',')}
      </p>
      <p data-testid="detail">{detail.data === undefined ? '' : String(detail.data.archived)}</p>
    </div>
  );
}

describe('会話をアーカイブする・解除する', () => {
  it('アーカイブすると結果を返し、既定の一覧・アーカイブ済みの一覧・その会話の詳細を取り直す', async () => {
    const { stub } = installServer();
    render(
      <Providers>
        <ArchiveProbe />
      </Providers>,
    );
    await waitFor(() => expect(screen.getByTestId('visible').textContent).toBe('conv-1,conv-2'));
    expect(screen.getByTestId('only').textContent).toBe('');
    await waitFor(() => expect(screen.getByTestId('detail').textContent).toBe('false'));

    fireEvent.click(screen.getByRole('button', { name: 'アーカイブする' }));

    await waitFor(() => expect(screen.getByTestId('shown').textContent).toBe('archived:true'));
    await waitFor(() => expect(screen.getByTestId('visible').textContent).toBe('conv-2'));
    await waitFor(() => expect(screen.getByTestId('only').textContent).toBe('conv-1'));
    await waitFor(() => expect(screen.getByTestId('detail').textContent).toBe('true'));
    const posts = stub.entries.filter(
      (entry) =>
        entry.request?.method === 'POST' && entry.url.endsWith('/conversations/conv-1/archive'),
    );
    expect(posts).toHaveLength(1);
  });

  it('解除すると既定の一覧へ戻り、詳細も戻る', async () => {
    const { state } = installServer();
    state.archived.add('conv-1');
    render(
      <Providers>
        <ArchiveProbe />
      </Providers>,
    );
    await waitFor(() => expect(screen.getByTestId('only').textContent).toBe('conv-1'));

    fireEvent.click(screen.getByRole('button', { name: '解除する' }));

    await waitFor(() => expect(screen.getByTestId('shown').textContent).toBe('archived:false'));
    await waitFor(() => expect(screen.getByTestId('visible').textContent).toBe('conv-1,conv-2'));
    await waitFor(() => expect(screen.getByTestId('only').textContent).toBe(''));
    await waitFor(() => expect(screen.getByTestId('detail').textContent).toBe('false'));
  });

  it('404 は error の文言のまま投げ、一覧を取り直さない（楽観更新もしない）', async () => {
    const { stub } = installServer();
    render(
      <Providers>
        <ArchiveProbe target="conv-404" />
      </Providers>,
    );
    await waitFor(() => expect(screen.getByTestId('visible').textContent).toBe('conv-1,conv-2'));
    const before = stub.calls.length;

    fireEvent.click(screen.getByRole('button', { name: 'アーカイブする' }));

    await waitFor(() => expect(screen.getByTestId('shown').textContent).toBe('ng:会話が無い'));
    expect(screen.getByTestId('visible').textContent).toBe('conv-1,conv-2');
    // 失敗した POST の1回だけが増える
    expect(stub.calls.length).toBe(before + 1);
  });
});

describe('アーカイブ済みの会話へ自分が送ったとき', () => {
  it('アーカイブ済みだけの一覧からは外れ（新しい発言でアーカイブが外れるため）、そちらへは足さない', async () => {
    stubFetch((url) => {
      if (!url.includes('/conversations')) return undefined;
      const only = new URL(url).searchParams.get('archived') === 'only';
      return json({
        conversations: only ? [summary('conv-1', true)] : [summary('conv-2', false)],
        scanned: 2,
        reachedStart: true,
        hiddenByLimit: 0,
      });
    });
    function Probe() {
      const visible = useConversations(30);
      const archivedOnly = useConversations(30, { archived: 'only' });
      const record = useRecordOwnMessage();
      return (
        <div>
          <button onClick={() => record('conv-1', 'また話したい')}>送る</button>
          <p data-testid="visible">
            {(visible.data?.conversations ?? []).map((c) => c.conversationId).join(',')}
          </p>
          <p data-testid="only">
            {(archivedOnly.data?.conversations ?? []).map((c) => c.conversationId).join(',')}
          </p>
        </div>
      );
    }
    render(
      <Providers>
        <Probe />
      </Providers>,
    );
    await waitFor(() => expect(screen.getByTestId('only').textContent).toBe('conv-1'));
    await waitFor(() => expect(screen.getByTestId('visible').textContent).toBe('conv-2'));

    fireEvent.click(screen.getByRole('button', { name: '送る' }));

    await waitFor(() => expect(screen.getByTestId('visible').textContent).toBe('conv-1,conv-2'));
    expect(screen.getByTestId('only').textContent).toBe('');
  });
});
