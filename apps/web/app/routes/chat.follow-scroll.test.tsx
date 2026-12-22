// @vitest-environment jsdom
// await act(async () => {}) を挟んでから呼び出し回数を比べる: 追従の判定は commit の後に走る受動効果で、本文が見えた一瞬にはまだ走っていないことがあるため
// 追従は「virtua へ最後の行まで送るよう頼んだか」で測る（`~/virtua-test-double`）: やりとりの一覧は virtua で仮想化してあり、最下部へ送る手段は virtua の scrollToIndex だけのため。
// jsdom はレイアウトを持たないので、頼んだ結果として本当に最下部へ着くか・位置が飛ばないかはここでは測れない（実寸の確認は PR の本文にある実ブラウザでの計測）
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { createMemoryRouter, RouterProvider, useParams } from 'react-router';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  holdRequests,
  json,
  Providers,
  sse,
  storeTestBaseUrl,
  stubFetch,
  untilOpenSettled,
} from '~/test-support';
import { fireVirtuaResize, virtuaRenders, virtuaRequests } from '~/virtua-test-double';

import Chat from './chat';

const CONVERSATION_ID = 'conv-follow-scroll';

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

function gate() {
  let open: () => void = () => {};
  const promise = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { promise, open: () => open() };
}

async function send(text: string) {
  const box = await screen.findByPlaceholderText(/クローンに話しかける/);
  fireEvent.change(box, { target: { value: text } });
  fireEvent.click(screen.getByRole('button', { name: 'メッセージを送信' }));
}

// 一覧は会話ごとに作り直されるので、使うたびに引き直す
const transcript = () => screen.getByRole('list', { name: 'やりとり' });

function scrollContainer(): HTMLElement {
  const el = transcript().parentElement;
  if (el === null) throw new Error('scroll container not found');
  return el;
}

// scrollTop だけ writable にする: 本物のブラウザでも scrollHeight / clientHeight は読み取り専用で、同じ形にしないと偽物だけが書き込みを許して見逃すため
function setScrollMetrics(
  el: HTMLElement,
  metrics: { scrollTop: number; scrollHeight: number; clientHeight: number },
) {
  Object.defineProperty(el, 'scrollTop', {
    configurable: true,
    writable: true,
    value: metrics.scrollTop,
  });
  Object.defineProperty(el, 'scrollHeight', {
    configurable: true,
    value: metrics.scrollHeight,
  });
  Object.defineProperty(el, 'clientHeight', {
    configurable: true,
    value: metrics.clientHeight,
  });
}

function readBackward() {
  setScrollMetrics(scrollContainer(), { scrollTop: 0, scrollHeight: 1000, clientHeight: 200 });
  fireEvent.scroll(scrollContainer());
}

function stayAtBottom() {
  setScrollMetrics(scrollContainer(), { scrollTop: 468, scrollHeight: 500, clientHeight: 32 });
  fireEvent.scroll(scrollContainer());
}

const scrollRequests = () => virtuaRequests().filter((request) => request.kind === 'scrollToIndex');
const rowCount = () => transcript().querySelectorAll(':scope > li').length;

function background(url: string): Response | undefined {
  if (url.includes(`/conversations/${CONVERSATION_ID}`)) {
    return json({ conversationId: CONVERSATION_ID, messages: [] });
  }
  if (url.includes('/approvals')) return json({ approvals: [] });
  if (url.includes('/conversations')) return json({ conversations: [], scanned: 0 });
  return undefined;
}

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

describe('会話画面のスクロール追従（#247 の 1）', () => {
  it('最下部にいるとき、新しい行が来たら最後の行の下端まで送る', async () => {
    const chunk1 = gate();
    const chunk2 = gate();
    stubFetch((url, init) => {
      if (url.endsWith('/chat')) {
        return sse(
          [
            { event: 'open', data: { conversationId: CONVERSATION_ID } },
            { event: 'text', data: { type: 'text', text: '最初の一文' }, after: chunk1.promise },
            { event: 'text', data: { type: 'text', text: '、続きの一文' }, after: chunk2.promise },
            { event: 'done', data: { type: 'done' } },
          ],
          { signal: init?.signal },
        );
      }
      return background(url);
    });

    const { router } = renderChat('/chat');
    await send('質問');
    await untilOpenSettled(router, CONVERSATION_ID);
    chunk1.open();
    expect(await screen.findByText('最初の一文')).toBeTruthy();

    stayAtBottom();

    const callsBeforeChunk2 = scrollRequests().length;
    chunk2.open();
    await waitFor(() => {
      expect(within(transcript()).getByText(/続きの一文/)).toBeTruthy();
    });

    await act(async () => {});

    expect(scrollRequests().length).toBeGreaterThan(callsBeforeChunk2);
    // 最後の行の下端へ: 途中の行や先頭へ送ると、ストリーミングで伸びる行の続きが画面の外に出るため
    expect(scrollRequests().at(-1)).toEqual({
      kind: 'scrollToIndex',
      index: rowCount() - 1,
      opts: { align: 'end' },
    });
  });

  it('最下部にいないとき、新しい行が来ても追従しない', async () => {
    const chunk1 = gate();
    const chunk2 = gate();
    stubFetch((url, init) => {
      if (url.endsWith('/chat')) {
        return sse(
          [
            { event: 'open', data: { conversationId: CONVERSATION_ID } },
            { event: 'text', data: { type: 'text', text: '最初の一文' }, after: chunk1.promise },
            { event: 'text', data: { type: 'text', text: '、続きの一文' }, after: chunk2.promise },
            { event: 'done', data: { type: 'done' } },
          ],
          { signal: init?.signal },
        );
      }
      return background(url);
    });

    const { router } = renderChat('/chat');
    await send('質問');
    await untilOpenSettled(router, CONVERSATION_ID);
    chunk1.open();
    expect(await screen.findByText('最初の一文')).toBeTruthy();

    readBackward();

    const callsBeforeChunk2 = virtuaRequests().length;
    chunk2.open();
    await waitFor(() => {
      expect(within(transcript()).getByText(/続きの一文/)).toBeTruthy();
    });

    await act(async () => {});

    // scrollToIndex に限らず何も頼まない: 読み返している位置を動かす頼みはどれも「勝手に飛ばす」になるため
    expect(virtuaRequests().length).toBe(callsBeforeChunk2);
  });

  it('遡って読んでいても、自分が送った直後は追従する', async () => {
    const reply = gate();
    const stub = stubFetch((url, init) => {
      if (url.endsWith('/chat')) {
        return sse(
          [
            { event: 'open', data: { conversationId: CONVERSATION_ID } },
            { event: 'text', data: { type: 'text', text: '最初の応答' }, after: reply.promise },
            { event: 'done', data: { type: 'done' } },
          ],
          { signal: init?.signal },
        );
      }
      return background(url);
    });

    const { router } = renderChat('/chat');
    await send('一つ目');
    await waitFor(() => {
      expect(stub.calls.some((url) => url.includes('/chat'))).toBe(true);
    });
    await untilOpenSettled(router, CONVERSATION_ID);
    reply.open();
    await screen.findByText('最初の応答');

    readBackward();

    const callsBeforeSend = scrollRequests().length;
    await send('二つ目');
    await waitFor(() => {
      expect(within(transcript()).getByText('二つ目')).toBeTruthy();
    });

    await act(async () => {});

    expect(scrollRequests().length).toBeGreaterThan(callsBeforeSend);
  });
});

describe('行や表示域の高さが後から変わったとき（画像の読み込み・開閉・入力欄の伸び縮み）', () => {
  const MESSAGES = [
    { id: 'm1', at: '2026-08-20T00:00:00.000Z', role: 'inbound', text: '一つ目' },
    { id: 'm2', at: '2026-08-20T00:00:01.000Z', role: 'outbound', text: '二つ目' },
  ];

  function stubHistory() {
    stubFetch((url) => {
      if (url.includes(`/conversations/${CONVERSATION_ID}`)) {
        return json({
          conversationId: CONVERSATION_ID,
          messages: MESSAGES,
          scanned: 2,
          reachedStart: true,
        });
      }
      return background(url);
    });
  }

  it('最下部にいたなら、最後の行の下端へ付け直す', async () => {
    stubHistory();
    renderChat(`/chat/${CONVERSATION_ID}`);
    await screen.findByText('二つ目');
    await act(async () => {});
    stayAtBottom();

    const before = scrollRequests().length;
    act(() => fireVirtuaResize());

    expect(scrollRequests().length).toBe(before + 1);
    expect(scrollRequests().at(-1)).toEqual({
      kind: 'scrollToIndex',
      index: 1,
      opts: { align: 'end' },
    });
  });

  it('読み返している途中なら何も頼まない（上の行の伸び縮みの補正は virtua に任せる）', async () => {
    stubHistory();
    renderChat(`/chat/${CONVERSATION_ID}`);
    await screen.findByText('二つ目');
    await act(async () => {});
    readBackward();

    const before = virtuaRequests().length;
    act(() => fireVirtuaResize());

    expect(virtuaRequests().length).toBe(before);
  });
});

describe('先頭側に行が足されたとき（読み足し）', () => {
  // 確認の質問は履歴とは別の読みで届き、時刻の順に混ぜて並べる。履歴より古い質問が後から届くと、一覧の先頭側に行が足される
  const OLDER_QUESTION = '前に聞いた確認';

  it('足された描画で shift を立て、読んでいる位置を末尾から保つ。末尾に足すときは立てない', async () => {
    stubFetch((url, init) => {
      if (url.endsWith('/chat')) {
        return sse(
          [
            { event: 'open', data: { conversationId: CONVERSATION_ID } },
            { event: 'text', data: { type: 'text', text: '新しい応答' } },
            { event: 'done', data: { type: 'done' } },
          ],
          { signal: init?.signal },
        );
      }
      if (url.includes('/approvals')) {
        return json({
          approvals: [
            {
              id: 'ap-old',
              createdAt: '2026-08-19T00:00:00.000Z',
              updatedAt: '2026-08-19T00:00:00.000Z',
              question: OLDER_QUESTION,
              context: '',
            },
          ],
        });
      }
      if (url.includes(`/conversations/${CONVERSATION_ID}`)) {
        return json({
          conversationId: CONVERSATION_ID,
          messages: [
            { id: 'm3', at: '2026-08-20T00:00:00.000Z', role: 'inbound', text: '三つ目' },
            { id: 'm4', at: '2026-08-20T00:00:01.000Z', role: 'outbound', text: '四つ目' },
          ],
          scanned: 2,
          reachedStart: true,
        });
      }
      return background(url);
    });
    const approvals = holdRequests(({ url }) => url.includes('/approvals'));

    renderChat(`/chat/${CONVERSATION_ID}`);
    await screen.findByText('四つ目');
    await act(async () => {});
    readBackward();
    const requestsBeforePrepend = virtuaRequests().length;

    approvals.open();
    await screen.findByText(OLDER_QUESTION);
    await act(async () => {});

    const grownToThree = virtuaRenders().find((render) => render.count === 3);
    expect(grownToThree).toEqual(expect.objectContaining({ shift: true, firstKey: 'a-ap-old' }));
    // 読み返し中に先頭へ足されても、位置を動かす頼みは出さない: 位置を保つのは shift の役目で、ここで送ると読んでいる所から飛ばすことになるため
    expect(virtuaRequests().length).toBe(requestsBeforePrepend);

    await send('五つ目');
    await screen.findByText('新しい応答');
    await act(async () => {});

    const grownAtEnd = virtuaRenders().filter((render) => render.count > 3);
    expect(grownAtEnd.length).toBeGreaterThan(0);
    for (const render of grownAtEnd) {
      expect(render).toEqual(expect.objectContaining({ shift: false, firstKey: 'a-ap-old' }));
    }
  });
});

describe('編集中の行', () => {
  it('編集を開いている行は、画面の外へ出しても外さない（keepMounted）', async () => {
    stubFetch((url) => {
      if (url.includes(`/conversations/${CONVERSATION_ID}`)) {
        return json({
          conversationId: CONVERSATION_ID,
          messages: [
            { id: 'm1', at: '2026-08-20T00:00:00.000Z', role: 'inbound', text: '直す発言' },
            { id: 'm2', at: '2026-08-20T00:00:01.000Z', role: 'outbound', text: '応答' },
          ],
          scanned: 2,
          reachedStart: true,
        });
      }
      return background(url);
    });
    renderChat(`/chat/${CONVERSATION_ID}`);
    await screen.findByText('応答');
    expect(virtuaRenders().at(-1)?.keepMounted).toBeUndefined();

    fireEvent.click(screen.getByRole('button', { name: '発言を編集' }));
    await waitFor(() => expect(virtuaRenders().at(-1)?.keepMounted).toEqual([0]));
  });
});

describe('会話の切り替え（#247 の 1 の追加分）', () => {
  const CONV_A = 'conv-switch-a';
  const CONV_B = 'conv-switch-b';

  function backgroundForSwitch(url: string): Response | undefined {
    if (url.includes(`/conversations/${CONV_A}`)) {
      return json({
        conversationId: CONV_A,
        messages: [{ id: 'a1', at: '2026-08-20T00:00:00Z', role: 'inbound', text: '会話Aの発言' }],
      });
    }
    if (url.includes(`/conversations/${CONV_B}`)) {
      return json({
        conversationId: CONV_B,
        messages: [{ id: 'b1', at: '2026-08-20T00:00:00Z', role: 'inbound', text: '会話Bの発言' }],
      });
    }
    if (url.includes('/approvals')) return json({ approvals: [] });
    if (url.includes('/conversations')) return json({ conversations: [], scanned: 0 });
    return undefined;
  }

  it('会話 A で上へ遡った状態から会話 B へ移ると、B は最下部へ送られる', async () => {
    stubFetch((url) => backgroundForSwitch(url));

    const { router } = renderChat(`/chat/${CONV_A}`);
    await screen.findByText('会話Aの発言');

    readBackward();

    const callsBeforeSwitch = scrollRequests().length;
    await router.navigate(`/chat/${CONV_B}`);
    await screen.findByText('会話Bの発言');

    await act(async () => {});

    expect(scrollRequests().length).toBeGreaterThan(callsBeforeSwitch);
  });

  it('会話 B へ移った後も、B の中で上へ遡ったら追従しない', async () => {
    const chunk2 = gate();
    stubFetch((url, init) => {
      if (url.endsWith('/chat')) {
        return sse(
          [
            { event: 'open', data: { conversationId: CONV_B } },
            { event: 'text', data: { type: 'text', text: '最初の一文' } },
            { event: 'text', data: { type: 'text', text: '、続きの一文' }, after: chunk2.promise },
            { event: 'done', data: { type: 'done' } },
          ],
          { signal: init?.signal },
        );
      }
      return backgroundForSwitch(url);
    });

    const { router } = renderChat(`/chat/${CONV_A}`);
    await screen.findByText('会話Aの発言');
    await router.navigate(`/chat/${CONV_B}`);
    await screen.findByText('会話Bの発言');

    await send('質問');
    await screen.findByText('最初の一文');

    readBackward();

    const callsBeforeChunk2 = virtuaRequests().length;
    chunk2.open();
    await waitFor(() => {
      expect(within(transcript()).getByText(/続きの一文/)).toBeTruthy();
    });

    await act(async () => {});

    expect(virtuaRequests().length).toBe(callsBeforeChunk2);
  });
});
