import { describe, expect, it } from 'vitest';

import { createClone } from './clone.js';
import { fakeSdk, waitFor } from './clone-test-harness.js';
import { createMemoryStores } from './testing.js';

// クローンの層の依頼者は人間: 人間の発言・承認への人間の回答は利用者の発言として渡し、alteroid が組んだ合図は `isSynthetic` で渡す。
// 見るのは SDK へ渡った user メッセージそのもの（`FakeCall.userMessages`）。

function setup() {
  const stores = createMemoryStores();
  const { fn, calls } = fakeSdk();
  const clone = createClone({ stores, queryFn: fn, env: {} });
  const sessionMessages = () =>
    calls.filter((call) => call.kind === 'session').flatMap((call) => call.userMessages ?? []);
  return { stores, clone, sessionMessages };
}

describe('クローンが SDK へ渡す入力の isSynthetic', () => {
  it('人間の発言のターンは isSynthetic の欄を持たない', async () => {
    const { clone, sessionMessages } = setup();
    clone.post({
      type: 'human_message',
      id: 'evt-human',
      at: new Date().toISOString(),
      text: 'こんにちは',
      conversationId: 'conv-1',
    });
    await waitFor(() => sessionMessages().length > 0, '人間の発言のターンの入力');
    await clone.stop();

    const [message] = sessionMessages();
    expect(message).toBeDefined();
    expect(message).not.toHaveProperty('isSynthetic');
  });

  it('承認への人間の回答のターンは isSynthetic の欄を持たない', async () => {
    const { stores, clone, sessionMessages } = setup();
    await stores.jobs.putApproval({
      id: 'ap-1',
      createdAt: '2026-10-08T00:00:00.000Z',
      question: '本番へ出してよいか',
    });
    clone.post({
      type: 'human_answer',
      id: 'evt-answer',
      at: '2026-10-08T00:00:01.000Z',
      approvalId: 'ap-1',
      answer: 'はい',
    });
    await waitFor(() => sessionMessages().length > 0, '人間の回答のターンの入力');
    await clone.stop();

    const [message] = sessionMessages();
    expect(message).toBeDefined();
    expect(message).not.toHaveProperty('isSynthetic');
  });

  it('内部のターン（外部の合図）は isSynthetic: true を持つ', async () => {
    const { clone, sessionMessages } = setup();
    clone.post({
      type: 'external',
      id: 'evt-external',
      at: new Date().toISOString(),
      source: 'test-source',
      payload: { note: 'hello' },
    });
    await waitFor(() => sessionMessages().length > 0, '内部のターンの入力');
    await clone.stop();

    const [message] = sessionMessages();
    expect(message).toMatchObject({ isSynthetic: true });
  });
});
