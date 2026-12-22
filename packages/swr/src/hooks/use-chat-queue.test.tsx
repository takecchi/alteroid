// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { useChatQueue } from './queries';
import { json, Providers, stubFetch, storeTestBaseUrl } from '../test-support';

function Probe({ id }: { id: string | null }) {
  const { data } = useChatQueue(id);
  return <div data-testid="state">{data === undefined ? 'none' : data.conversationId}</div>;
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

describe('useChatQueue', () => {
  it('会話 id を渡すと GET /chat/{id}/queue を引く', async () => {
    const stub = stubFetch((url) => {
      if (url.includes('/chat/conv-a/queue')) {
        return json({ conversationId: 'conv-a', pending: [], current: null });
      }
      return undefined;
    });
    render(
      <Providers>
        <Probe id="conv-a" />
      </Providers>,
    );
    await screen.findByText('conv-a');
    expect(stub.calls.some((url) => url.includes('/chat/conv-a/queue'))).toBe(true);
  });

  it('会話 id が null の間は引かない', async () => {
    const stub = stubFetch(() => undefined);
    render(
      <Providers>
        <Probe id={null} />
      </Providers>,
    );
    // 描画と effect を流し切る（引くなら、ここまでに fetch が呼ばれる）
    for (let i = 0; i < 5; i += 1) await new Promise((resolve) => setImmediate(resolve));
    expect(stub.calls.filter((url) => url.includes('/queue'))).toEqual([]);
  });
});
