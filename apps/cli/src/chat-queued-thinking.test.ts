import { afterEach, describe, expect, it, vi } from 'vitest';

import { sendMessage } from './chat.js';
import type { Target } from './target.js';
import { captureStdout } from './test-support.js';

const target: Target = {
  baseUrl: 'http://127.0.0.1:4517',
  headers: { authorization: 'Bearer t' },
  remote: false,
  note: null,
};

const CLEAR = '\r\x1b[2K';

const hadTTY = Object.getOwnPropertyDescriptor(process.stdout, 'isTTY');
function setTTY(value: boolean): void {
  Object.defineProperty(process.stdout, 'isTTY', { value, configurable: true });
}

afterEach(() => {
  if (hadTTY) Object.defineProperty(process.stdout, 'isTTY', hadTTY);
  else Reflect.deleteProperty(process.stdout, 'isTTY');
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const frame = (name: string, data: unknown) => `event: ${name}\ndata: ${JSON.stringify(data)}\n\n`;

function stubChat(frames: string[]): void {
  vi.stubGlobal('fetch', (input: unknown, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input);
    if (init?.method === 'POST' && url.endsWith('/chat')) {
      return Promise.resolve(
        new Response(frames.join(''), {
          status: 200,
          headers: { 'content-type': 'text/event-stream' },
        }),
      );
    }
    if (url.endsWith('/read')) {
      return Promise.resolve(Response.json({ readThrough: 't', unreadCount: 0 }));
    }
    return Promise.resolve(
      Response.json({
        messages: [
          { id: 'm1', at: 't1', role: 'inbound', text: '質問' },
          { id: 'm2', at: 't2', role: 'outbound', text: '答え' },
        ],
        scanned: 2,
        reachedStart: true,
        supersededCount: 0,
      }),
    );
  });
}

const reply = [
  frame('open', { conversationId: 'c1' }),
  frame('queued', {}),
  frame('thinking', {}),
  frame('text', { text: '答え\n' }),
  frame('done', {}),
];

describe('chat の queued / thinking', () => {
  it('端末では、順番待ちと考え始めを上書きされる1行で出し、本文の前に消す', async () => {
    setTTY(true);
    stubChat(reply);
    const read = captureStdout();
    await sendMessage(target, '質問', null);
    const text = read();
    expect(text).toContain('順番を待っている');
    expect(text).toContain('考えている');
    // 状態の行は本文より前に消えている（本文と同じ行に残らない）。
    expect(text.lastIndexOf(CLEAR)).toBeLessThan(text.indexOf('答え'));
    expect(text.slice(text.lastIndexOf(CLEAR) + CLEAR.length)).toBe('答え\n\n');
  });

  it('端末でも、本文が出たあとの thinking は行の途中へ書かない', async () => {
    setTTY(true);
    stubChat([
      frame('open', { conversationId: 'c1' }),
      frame('text', { text: '途中' }),
      frame('thinking', {}),
      frame('text', { text: '続き\n' }),
      frame('done', {}),
    ]);
    const read = captureStdout();
    await sendMessage(target, '質問', null);
    expect(read()).toBe('途中続き\n\n');
  });

  it('パイプ（非 TTY）では何も足さない', async () => {
    setTTY(false);
    stubChat(reply);
    const read = captureStdout();
    await sendMessage(target, '質問', null);
    expect(read()).toBe('答え\n\n');
  });

  describe('順番待ちの待ち状況（GET /chat/:id/queue）', () => {
    const encoder = new TextEncoder();

    /** 続きを手で流せる POST /chat。`/queue` は `queueBody`（`null` なら 500）を返す。 */
    function stubWaiting(queueBody: unknown) {
      let controller!: ReadableStreamDefaultController<Uint8Array>;
      const queueUrls: string[] = [];
      vi.stubGlobal('fetch', (input: unknown, init?: RequestInit) => {
        const url = input instanceof Request ? input.url : String(input);
        if (init?.method === 'POST' && url.endsWith('/chat')) {
          return Promise.resolve(
            new Response(
              new ReadableStream<Uint8Array>({
                start(c) {
                  controller = c;
                  c.enqueue(encoder.encode(frame('open', { conversationId: 'c1' })));
                  c.enqueue(encoder.encode(frame('queued', {})));
                },
              }),
              { status: 200, headers: { 'content-type': 'text/event-stream' } },
            ),
          );
        }
        if (url.includes('/chat/c1/queue')) {
          queueUrls.push(url);
          return Promise.resolve(
            queueBody === null ? new Response('{}', { status: 500 }) : Response.json(queueBody),
          );
        }
        if (url.endsWith('/read')) {
          return Promise.resolve(Response.json({ readThrough: 't', unreadCount: 0 }));
        }
        return Promise.resolve(
          Response.json({ messages: [], scanned: 0, reachedStart: true, supersededCount: 0 }),
        );
      });
      return {
        queueUrls,
        push: (...frames: string[]) => frames.forEach((f) => controller.enqueue(encoder.encode(f))),
        close: () => controller.close(),
      };
    }

    it('順番を待つあいだ待ち状況を引き、状態の行へ前の件数・処理中の種類・経過を出す', async () => {
      setTTY(true);
      const stub = stubWaiting({
        conversationId: 'c1',
        pending: [{ clientMessageId: 'cm', state: 'queued', ahead: 2 }],
        current: {
          kinds: ['timer'],
          ownConversation: false,
          startedAt: new Date(Date.now() - 192_000).toISOString(),
        },
      });
      const read = captureStdout();
      const done = sendMessage(target, '質問', null);
      await vi.waitFor(() =>
        expect(read()).toMatch(/順番を待っている（前に 2 件 · いま処理中: 定期の仕事、3分1\d秒）/),
      );
      stub.push(frame('text', { text: '答え\n' }), frame('done', {}));
      stub.close();
      await done;
      const text = read();
      expect(stub.queueUrls.length).toBeGreaterThan(0);
      expect(text.slice(text.lastIndexOf(CLEAR) + CLEAR.length)).toBe('答え\n\n');
    });

    it('引けなければ従来の「順番を待っている」のまま', async () => {
      setTTY(true);
      const stub = stubWaiting(null);
      const read = captureStdout();
      const done = sendMessage(target, '質問', null);
      await vi.waitFor(() => expect(stub.queueUrls.length).toBeGreaterThan(0));
      // 失敗の応答が処理されるまで流す
      for (let i = 0; i < 5; i += 1) await new Promise((resolve) => setImmediate(resolve));
      expect(read()).not.toContain('いま処理中');
      expect(read()).toContain('順番を待っている');
      stub.push(frame('done', {}));
      stub.close();
      await done;
    });

    it('他の出来事が来たら・流れが終わったら、引き直しのタイマーを残さない', async () => {
      setTTY(true);
      const made = new Set<unknown>();
      const cleared = new Set<unknown>();
      const realSet = globalThis.setInterval;
      const realClear = globalThis.clearInterval;
      vi.spyOn(globalThis, 'setInterval').mockImplementation(((fn: () => void, ms?: number) => {
        const id = realSet(fn, ms);
        if (ms === 5000) made.add(id);
        return id;
      }) as typeof setInterval);
      vi.spyOn(globalThis, 'clearInterval').mockImplementation(((id: never) => {
        cleared.add(id);
        realClear(id);
      }) as typeof clearInterval);
      captureStdout();
      const stub = stubWaiting({ conversationId: 'c1', pending: [], current: null });
      const done = sendMessage(target, '質問', null);
      await vi.waitFor(() => expect(made.size).toBe(1));
      stub.push(frame('thinking', {}), frame('done', {}));
      stub.close();
      await done;
      expect([...made].every((id) => cleared.has(id))).toBe(true);

      // 順番待ちのまま接続が切れた回も残さない
      made.clear();
      cleared.clear();
      const second = stubWaiting({ conversationId: 'c1', pending: [], current: null });
      const doneSecond = sendMessage(target, '質問', null);
      await vi.waitFor(() => expect(made.size).toBe(1));
      second.close();
      await doneSecond;
      expect([...made].every((id) => cleared.has(id))).toBe(true);
    });

    it('端末でなければ引かない', async () => {
      setTTY(false);
      const stub = stubWaiting({ conversationId: 'c1', pending: [], current: null });
      captureStdout();
      const done = sendMessage(target, '質問', null);
      for (let i = 0; i < 5; i += 1) await new Promise((resolve) => setImmediate(resolve));
      stub.push(frame('done', {}));
      stub.close();
      await done;
      expect(stub.queueUrls).toEqual([]);
    });
  });

  it('順番待ちのまま接続が切れても、状態の行を残さない', async () => {
    setTTY(true);
    stubChat([frame('open', { conversationId: 'c1' }), frame('queued', {})]);
    const read = captureStdout();
    await sendMessage(target, '質問', null);
    const text = read();
    expect(text.lastIndexOf(CLEAR)).toBeGreaterThan(text.indexOf('順番を待っている'));
    expect(text).toContain('応答が途中で切れました');
  });
});
