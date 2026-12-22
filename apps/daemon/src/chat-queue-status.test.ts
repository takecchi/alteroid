import type { Options, Query, SDKMessage } from '@anthropic-ai/claude-agent-sdk';
import {
  createAuthProviderRegistry,
  createAuthService,
  createClone,
  createLocalRunner,
  createMemoryStores,
  createRunnerRegistry,
  type InboxEvent,
  type Stores,
} from '@alteroid/core';
import { describe, expect, it, vi } from 'vitest';

import { createApp } from './app.js';
import type { AuthPlan } from './auth.js';

const OPERATOR = { authorization: 'Bearer test-token' };
const JSON_HEADERS = { 'content-type': 'application/json' };

/** 入力ごとに門を張る SDK。`openAll()` まで、届いた入力のターンは終わらない。 */
function gatedSdk() {
  const inputs: string[] = [];
  const gates: (() => void)[] = [];
  let allOpen = false;
  const fn = ((params: { prompt: unknown; options?: Options }) => {
    async function* generate(): AsyncGenerator<SDKMessage, void> {
      yield {
        type: 'system',
        subtype: 'init',
        session_id: 's',
        uuid: 'u-init',
        model: 'claude-fake',
        claude_code_version: '9.9.9',
        apiKeySource: 'user',
        permissionMode: 'default',
        mcp_servers: [],
      } as unknown as SDKMessage;
      if (typeof params.prompt === 'string') return;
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
          message: { content: [{ type: 'text', text: '了解' }] },
          parent_tool_use_id: null,
          session_id: 's',
          uuid: `u-a-${String(inputs.length)}`,
        } as unknown as SDKMessage;
        yield {
          type: 'result',
          subtype: 'success',
          result: '了解',
          session_id: 's',
          uuid: `u-r-${String(inputs.length)}`,
        } as unknown as SDKMessage;
      }
    }
    return Object.assign(generate(), {
      close: () => undefined,
      interrupt: async () => undefined,
    }) as unknown as Query;
  }) as unknown as typeof import('@anthropic-ai/claude-agent-sdk').query;
  return {
    fn,
    inputs,
    openAll: () => {
      allOpen = true;
      gates.forEach((open) => open());
    },
  };
}

function planOf(enabled: boolean): AuthPlan {
  return {
    enabled,
    providers: [],
    publicBaseUrl: 'http://127.0.0.1:4517',
    tokenTtlDays: 30,
    description: 'テスト',
  };
}

function setup(options: { authEnabled?: boolean } = {}) {
  const stores: Stores = createMemoryStores();
  const sdk = gatedSdk();
  const clone = createClone({
    stores,
    queryFn: sdk.fn,
    env: {},
    runners: createRunnerRegistry([
      createLocalRunner({ workspacePath: '/work', queryFn: sdk.fn, env: {} }),
    ]),
  });
  const plan = planOf(options.authEnabled ?? false);
  const app = createApp({
    clone,
    stores,
    token: 'test-token',
    shutdown: () => undefined,
    ...(options.authEnabled === true
      ? {
          auth: {
            plan,
            service: createAuthService({
              store: stores.auth,
              providers: createAuthProviderRegistry([]),
            }),
          },
        }
      : {}),
  });
  return { app, stores, clone, sdk };
}

let seq = 0;
function said(text: string, conversationId: string, clientMessageId: string): InboxEvent {
  seq += 1;
  return {
    type: 'human_message',
    id: `evt-${String(seq)}`,
    at: new Date().toISOString(),
    text,
    conversationId,
    clientMessageId,
  };
}

function timerEvent(): InboxEvent {
  seq += 1;
  return {
    type: 'timer',
    id: `evt-${String(seq)}`,
    at: new Date().toISOString(),
    kind: 'daily-report',
  };
}

interface QueueBody {
  conversationId: string;
  pending: { clientMessageId: string; state: string; ahead?: number }[];
  current: { kinds: string[]; ownConversation: boolean; startedAt: string } | null;
}

describe('GET /chat/:conversationId/queue', () => {
  it('資格なしは 401、連携の鍵（altk_）は既定拒否の 403、持ち主は 200', async () => {
    const { app } = setup({ authEnabled: true });
    expect((await app.request('/chat/conv-a/queue')).status).toBe(401);

    const issued = await app.request('/integration-keys', {
      method: 'POST',
      headers: { ...OPERATOR, ...JSON_HEADERS },
      body: JSON.stringify({ name: 'ci の鍵', source: 'ci.main' }),
    });
    const { value } = (await issued.json()) as { value: string };
    expect(value).toMatch(/^altk_/);
    const byKey = await app.request('/chat/conv-a/queue', {
      headers: { authorization: `Bearer ${value}` },
    });
    expect(byKey.status).toBe(403);

    const byOperator = await app.request('/chat/conv-a/queue', { headers: OPERATOR });
    expect(byOperator.status).toBe(200);
    expect(await byOperator.json()).toEqual({
      conversationId: 'conv-a',
      pending: [],
      current: null,
    });
  });

  it('処理中も待ちも無ければ pending: []・current: null', async () => {
    const { app } = setup();
    const response = await app.request('/chat/conv-idle/queue');
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      conversationId: 'conv-idle',
      pending: [],
      current: null,
    });
  });

  it('他の会話の中身を返さない: B の発言が処理中・B と A が待ち行列にあるとき、A には種類と件数だけ', async () => {
    const { app, clone, sdk } = setup();
    const B_RUNNING = 'B-RUNNING-秘密の本文';
    const B_QUEUED = 'B-QUEUED-秘密の本文';
    clone.post(said(B_RUNNING, 'conv-b-secret', 'cm-b-running'));
    await vi.waitFor(() => expect(sdk.inputs).toHaveLength(1));
    clone.post(said(B_QUEUED, 'conv-b-secret', 'cm-b-queued'));
    clone.post(timerEvent());
    clone.post(said('A の発言', 'conv-a', 'cm-a-1'));

    const response = await app.request('/chat/conv-a/queue');
    expect(response.status).toBe(200);
    const text = await response.text();
    for (const secret of [
      'conv-b-secret',
      B_RUNNING,
      B_QUEUED,
      'cm-b-running',
      'cm-b-queued',
      'B-RUNNING',
      'B-QUEUED',
      'daily-report',
    ]) {
      expect(text, secret).not.toContain(secret);
    }
    const body = JSON.parse(text) as QueueBody;
    expect(body.conversationId).toBe('conv-a');
    // 人間の発言は待ち行列で timer より前へ入る（`Inbox#push` の insertAfterLast）ので、A の前に居るのは B の待ちの1件だけ。timer は A の後ろ
    expect(body.pending).toEqual([{ clientMessageId: 'cm-a-1', state: 'queued', ahead: 1 }]);
    expect(body.current).toMatchObject({ kinds: ['human_message'], ownConversation: false });
    expect(Number.isNaN(Date.parse(body.current?.startedAt ?? ''))).toBe(false);
    expect(Object.keys(body.current ?? {}).sort()).toEqual([
      'kinds',
      'ownConversation',
      'startedAt',
    ]);

    // 持ち主の会話 B からは、自分の発言が running で、処理中は自分の会話
    const own = (await (await app.request('/chat/conv-b-secret/queue')).json()) as QueueBody;
    expect(own.pending).toEqual([
      { clientMessageId: 'cm-b-running', state: 'running' },
      { clientMessageId: 'cm-b-queued', state: 'queued', ahead: 0 },
    ]);
    expect(own.current).toMatchObject({ kinds: ['human_message'], ownConversation: true });

    sdk.openAll();
    await clone.stop();
  });

  it('消された会話は 404（code: conversation_deleted）', async () => {
    const { app, stores } = setup();
    await stores.journal.append({
      type: 'exchange',
      with: 'human',
      role: 'inbound',
      text: '消す会話',
      conversationId: 'conv-gone',
    });
    expect((await app.request('/chat/conv-gone/queue')).status).toBe(200);
    const deleted = await app.request('/conversations/conv-gone', {
      method: 'DELETE',
      headers: OPERATOR,
    });
    expect(deleted.status).toBe(200);

    const response = await app.request('/chat/conv-gone/queue');
    expect(response.status).toBe(404);
    expect(((await response.json()) as { code: string }).code).toBe('conversation_deleted');
  });

  it('OpenAPI に載っている', async () => {
    const { app } = setup();
    const spec = (await (await app.request('/openapi.json')).json()) as {
      paths: Record<string, Record<string, unknown>>;
    };
    expect(spec.paths['/chat/{conversationId}/queue']?.['get']).toBeDefined();
  });
});
