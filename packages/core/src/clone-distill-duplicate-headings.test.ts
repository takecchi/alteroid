import { describe, expect, it } from 'vitest';

import { setup, waitFor } from './clone-test-harness.js';
import type { FakeCall } from './clone-test-harness.js';
import type { InboxEvent } from './schema.js';
import { createMemoryStores, humanMessage } from './testing.js';

// 定期の棚卸しには「食い違い・重複の候補」が添えられ、会話終了の蒸留には添えられない

const CANDIDATES_HEADER = '食い違い・重複の候補（同じ見出しが2箇所以上に在る節。';

function scheduledEvent(): InboxEvent {
  return {
    type: 'distill',
    id: 'evt-duplicate-headings',
    at: new Date().toISOString(),
    reason: 'scheduled',
  };
}

describe('蒸留への食い違い・重複の候補', () => {
  it('⭐ 定期の棚卸しの入力にだけ、記憶から測った候補（文書と見出し）が載り、本文は載らない', async () => {
    const stores = createMemoryStores();
    await stores.persona.write(
      'reply-policy',
      '# 返信\n\n## 締め切り\n\nOLD-BODY-24H\n\n## 締め切り\n\nNEW-BODY-48H\n',
    );
    const s = setup(undefined, stores, {}, {});
    const inputs = (): string[] => (s.calls[0] as FakeCall | undefined)?.inputs ?? [];

    s.clone.post(humanMessage('1回目'));
    await waitFor(() => inputs().length >= 1, '人間の入力');
    await s.clone.endConversation('conv-1');
    await waitFor(() => inputs().length >= 2, '会話終了の蒸留');
    s.clone.post(humanMessage('2回目'));
    await waitFor(() => inputs().length >= 3, '人間の入力2');
    s.clone.post(scheduledEvent());
    await waitFor(() => inputs().length >= 4, '棚卸し');

    const conversationEnd = inputs()[1] ?? '';
    const scheduled = inputs()[3] ?? '';
    expect(conversationEnd).not.toContain(CANDIDATES_HEADER);
    expect(scheduled).toContain(CANDIDATES_HEADER);
    expect(scheduled).toContain('「締め切り」— 同じ文書の中に在る: reply-policy [');
    expect(scheduled).not.toContain('OLD-BODY-24H');
    expect(scheduled).not.toContain('NEW-BODY-48H');
    await s.clone.stop();
  });
});
