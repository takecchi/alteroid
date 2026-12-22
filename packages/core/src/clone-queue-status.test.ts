import { describe, it, expect } from 'vitest';
import type { query as sdkQuery, Options, Query, SDKMessage } from '@anthropic-ai/claude-agent-sdk';
import { createClone } from './clone.js';
import { createLocalRunner } from './runner-local.js';
import { createRunnerRegistry } from './runner-protocol.js';
import type { InboxEvent } from './schema.js';
import { createMemoryStores, humanMessage } from './testing.js';
import { fakeSdk, waitFor } from './clone-test-harness.js';

/** 入力ごとに門を張る SDK。`release()` で、届いている入力の古い順に1つずつ通す。 */
function gatedSdk() {
  const inputs: string[] = [];
  const gates: (() => void)[] = [];
  let released = 0;
  let allOpen = false;
  const fn = ((params: { prompt: unknown; options?: Options }) => {
    async function* generate(): AsyncGenerator<SDKMessage, void> {
      if (typeof params.prompt === 'string') {
        yield {
          type: 'result',
          subtype: 'success',
          result: 'ok',
          session_id: 'sess-side',
          uuid: 'uuid-side',
        } as unknown as SDKMessage;
        return;
      }
      yield {
        type: 'system',
        subtype: 'init',
        session_id: 'sess-fake',
        uuid: 'uuid-init',
      } as unknown as SDKMessage;
      for await (const message of params.prompt as AsyncIterable<{
        message: { content: unknown };
      }>) {
        let open!: () => void;
        const gate = new Promise<void>((resolve) => {
          open = resolve;
        });
        gates.push(open);
        if (allOpen) open();
        inputs.push(String(message.message.content));
        await gate;
        yield {
          type: 'assistant',
          message: { content: [{ type: 'text', text: 'ok' }] },
          parent_tool_use_id: null,
          session_id: 'sess-fake',
          uuid: 'uuid-assistant',
        } as unknown as SDKMessage;
        yield {
          type: 'result',
          subtype: 'success',
          result: 'ok',
          session_id: 'sess-fake',
          uuid: 'uuid-result',
        } as unknown as SDKMessage;
      }
    }
    return Object.assign(generate(), {
      close: () => undefined,
      interrupt: async () => undefined,
    }) as unknown as Query;
  }) as unknown as typeof sdkQuery;
  return {
    fn,
    inputs,
    release: () => {
      gates[released]!();
      released += 1;
    },
    openAll: () => {
      allOpen = true;
      gates.forEach((open) => open());
    },
  };
}

function build() {
  const stores = createMemoryStores();
  const sdk = gatedSdk();
  const clone = createClone({
    stores,
    queryFn: sdk.fn,
    env: {},
    runners: createRunnerRegistry([
      createLocalRunner({ workspacePath: '/work', queryFn: fakeSdk().fn, env: {} }),
    ]),
  });
  return { stores, clone, ...sdk };
}

function said(text: string, conversationId: string, clientMessageId: string): InboxEvent {
  return { ...humanMessage(text, conversationId), clientMessageId } as InboxEvent;
}

function timer(id: string): InboxEvent {
  return { type: 'timer', id, at: new Date().toISOString(), kind: 'daily-report' };
}

describe('クローン — queueStatus（待ち状況）', () => {
  it('処理中の合図が無ければ current は null で、待ちも無い', async () => {
    const t = build();
    expect(t.clone.queueStatus('conv-a')).toEqual({ pending: [], current: null });
    await t.clone.stop();
  });

  it('ahead は待ち行列の位置どおり（他の会話の発言を数え、別の会話の待ちにはその会話の位置が付く）', async () => {
    const t = build();
    t.clone.post(said('先客', 'conv-a', 'cm-run'));
    await waitFor(() => t.inputs.length === 1, 'ターンが始まる');
    t.clone.post(said('別の会話', 'conv-b', 'cm-b'));
    t.clone.post(said('二番目', 'conv-a', 'cm-2'));
    t.clone.post(timer('timer-1'));
    t.clone.post(said('三番目', 'conv-a', 'cm-3'));

    // 人間の発言は timer より前へ入るので、待ち行列は [cm-b, cm-2, cm-3, timer-1]
    expect(t.clone.queueStatus('conv-a').pending).toEqual([
      { clientMessageId: 'cm-run', state: 'running' },
      { clientMessageId: 'cm-2', state: 'queued', ahead: 1 },
      { clientMessageId: 'cm-3', state: 'queued', ahead: 2 },
    ]);
    expect(t.clone.queueStatus('conv-b').pending).toEqual([
      { clientMessageId: 'cm-b', state: 'queued', ahead: 0 },
    ]);

    t.openAll();
    await t.clone.stop();
  });

  it('current は種類だけ（重複なし）・この会話の分か・取り出した時刻を持ち、他の会話の中身は持たない', async () => {
    const t = build();
    const before = Date.now();
    t.clone.post(said('他会話の秘密の本文', 'conv-other', 'cm-secret'));
    await waitFor(() => t.inputs.length === 1, 'ターンが始まる');
    const after = Date.now();

    const status = t.clone.queueStatus('conv-a');
    expect(status.current?.kinds).toEqual(['human_message']);
    expect(status.current?.ownConversation).toBe(false);
    const startedAt = Date.parse(status.current?.startedAt ?? '');
    expect(startedAt).toBeGreaterThanOrEqual(before);
    expect(startedAt).toBeLessThanOrEqual(after);
    const json = JSON.stringify(status);
    expect(json).not.toContain('conv-other');
    expect(json).not.toContain('秘密');
    expect(json).not.toContain('cm-secret');
    expect(t.clone.queueStatus('conv-other').current?.ownConversation).toBe(true);

    t.openAll();
    await t.clone.stop();
  });

  it('まとめ読みで同じ種類の合図が複数あっても kinds は重複しない。startedAt は束の最初の取り出しの時刻', async () => {
    const t = build();
    t.clone.post(said('先客', 'conv-a', 'cm-1'));
    await waitFor(() => t.inputs.length === 1, 'ターンが始まる');
    t.clone.post(said('二番目', 'conv-a', 'cm-2'));
    t.clone.post(said('三番目', 'conv-a', 'cm-3'));
    const firstStartedAt = t.clone.queueStatus('conv-a').current?.startedAt ?? '';

    // 時計が進むのを待たない（壁時計を条件にした待ちは置かない。scripts/clone-test-no-wallclock-deadlines.test.ts）: 放した時刻より前でないことで、先客の束の時刻を引き継いでいないことを見る
    const releasedAt = Date.now();
    t.release();
    await waitFor(() => t.inputs.length === 2, 'まとめたターンが始まる');
    const merged = t.clone.queueStatus('conv-a').current;
    expect(t.inputs[1]).toContain('三番目');
    expect(merged?.kinds).toEqual(['human_message']);
    expect(merged?.ownConversation).toBe(true);
    expect(Date.parse(merged?.startedAt ?? '')).toBeGreaterThanOrEqual(releasedAt);
    expect(Date.parse(merged?.startedAt ?? '')).toBeGreaterThanOrEqual(Date.parse(firstStartedAt));

    t.openAll();
    await waitFor(() => t.clone.queueStatus('conv-a').current === null, '答え終わる');
    await t.clone.stop();
  });
});
