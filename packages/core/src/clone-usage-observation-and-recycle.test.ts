import { describe, it, expect } from 'vitest';
import type { query as sdkQuery, Options, Query, SDKMessage } from '@anthropic-ai/claude-agent-sdk';
import { createClone, resolveCloneModel } from './clone.js';
import type { TokenRotatorObservation } from './token-rotator.js';
import { createLocalRunner } from './runner-local.js';
import { createRunnerRegistry } from './runner-protocol.js';
import type { ChatStreamEvent } from './schema.js';
import { captureStderr, createMemoryStores, humanMessage } from './testing.js';
import { fakeSdk, setup, wireEvents, waitFor, waitForTerminal } from './clone-test-harness.js';

describe('onUsageObservation（回し手へ渡す観測）', () => {
  let seq = 0;

  function cloneObserving(input: {
    sdkOptions?: Parameters<typeof fakeSdk>[1];
    identity?: { tokenId: string; generation: number };
    onObserve?: (o: TokenRotatorObservation) => Promise<void>;
  }) {
    const seen: TokenRotatorObservation[] = [];
    const { fn, calls } = fakeSdk(undefined, input.sdkOptions ?? {});
    const clone = createClone({
      stores: createMemoryStores(),
      queryFn: fn,
      env: {},
      ...(input.identity === undefined ? {} : { tokenIdentity: () => input.identity }),
      onUsageObservation:
        input.onObserve ??
        (async (o) => {
          seen.push(o);
        }),
      runners: createRunnerRegistry([
        createLocalRunner({ workspacePath: '/work', queryFn: fakeSdk().fn, env: {} }),
      ]),
    });
    const { events } = wireEvents(clone, 'conv-1');
    return { clone, calls, seen, events };
  }

  function limitsOf(seen: readonly TokenRotatorObservation[]): TokenRotatorObservation[] {
    return seen.filter((o) => o.succeeded !== true);
  }

  function say(clone: ReturnType<typeof createClone>): void {
    clone.post({
      type: 'human_message',
      id: `evt-obs-${String(++seq)}`,
      at: new Date().toISOString(),
      text: 'こんにちは',
      conversationId: 'conv-1',
    });
  }

  it('文言から分類した通知は、そのまま notice として渡る', async () => {
    const { clone, seen } = cloneObserving({
      sdkOptions: {
        resultSubtype: 'error_during_execution',
        resultText: "You've hit your org's monthly spend limit",
      },
    });
    say(clone);
    await waitFor(() => seen.length > 0, '観測が渡ること');
    clone.stop();

    expect(seen[0]?.notice?.kind).toBe('reached');
    expect(seen[0]?.notice?.text).toContain("You've hit your");
  });

  it('⚠️ rate_limit_event は notice ではなく、事実と遷移で渡る', async () => {
    const { clone, seen } = cloneObserving({
      sdkOptions: {
        rateLimitEventAt: () => ({ status: 'rejected', rateLimitType: 'five_hour' }),
      },
    });
    say(clone);
    await waitFor(() => seen.length > 0, '観測が渡ること');
    clone.stop();

    const observation = seen[0];
    expect(observation).not.toHaveProperty('notice');
    expect(observation?.transition).toBe('rejected');
    expect(observation?.facts?.status).toBe('rejected');
  });

  it('観測には、クローンが走らせているモデルの名前が載る（#6973。系列だけの冷却を見分けるため）', async () => {
    const { clone, seen } = cloneObserving({
      sdkOptions: {
        rateLimitEventAt: () => ({
          status: 'rejected',
          rateLimitType: 'seven_day_overage_included',
        }),
      },
    });
    say(clone);
    await waitFor(() => seen.length > 0, '観測が渡ること');
    clone.stop();

    expect(seen[0]?.model).toBe(resolveCloneModel({}));
  });

  it('同じ rejected が毎ターン来ても、遷移として渡るのは1回だけ', async () => {
    const { clone, seen } = cloneObserving({
      sdkOptions: {
        rateLimitEventAt: () => ({ status: 'rejected', rateLimitType: 'five_hour' }),
      },
    });
    say(clone);
    await waitFor(() => seen.length > 0, '1回目の観測');
    say(clone);
    say(clone);
    await waitFor(() => seen.length > 0, '追加のターン');
    clone.stop();

    expect(seen.filter((o) => o.transition === 'rejected')).toHaveLength(1);
  });

  it('#668: 2回目以降の rejected も、状態だけを運んで渡る', async () => {
    const { clone, seen } = cloneObserving({
      sdkOptions: {
        rateLimitEventAt: () => ({ status: 'rejected', rateLimitType: 'five_hour' }),
      },
    });
    say(clone);
    await waitFor(() => seen.length > 0, '1回目の観測');
    say(clone);
    await waitFor(() => limitsOf(seen).length > 1, '2回目の観測');
    clone.stop();

    const limits = limitsOf(seen);
    expect(limits[1]?.statusNow).toBe('rejected');
    expect(limits[1]?.transition).toBeUndefined();
  });

  it('セッションが起きたときの身元を、その観測すべてに添える', async () => {
    const { clone, seen } = cloneObserving({
      identity: { tokenId: 'tok-a', generation: 3 },
      sdkOptions: {
        rateLimitEventAt: () => ({ status: 'rejected', rateLimitType: 'five_hour' }),
      },
    });
    say(clone);
    await waitFor(() => seen.length > 0, '観測が渡ること');
    clone.stop();

    expect(seen[0]?.observedBy).toEqual({ tokenId: 'tok-a', generation: 3 });
  });

  it('身元が無ければ添えない（unknown へ倒すのは回し手の側）', async () => {
    const { clone, seen } = cloneObserving({
      sdkOptions: {
        rateLimitEventAt: () => ({ status: 'rejected', rateLimitType: 'five_hour' }),
      },
    });
    say(clone);
    await waitFor(() => seen.length > 0, '観測が渡ること');
    clone.stop();

    expect(seen[0]).not.toHaveProperty('observedBy');
  });

  it('回し手が投げてもターンを壊さない（別の失敗で上限の報告を置き換えない）', async () => {
    const limitText = "You've hit your org's monthly spend limit";
    const { clone, calls, events } = cloneObserving({
      onObserve: () => Promise.reject(new Error('回し手が落ちた')),
      sdkOptions: { resultSubtype: 'error_during_execution', resultText: limitText },
    });

    const lines = await captureStderr(async () => {
      say(clone);
      await waitForTerminal(events);
    });
    await clone.stop();

    const limited = events.filter((event) => event.type === 'usage_limited');
    expect(limited).toHaveLength(1);
    const message = (limited[0] as Extract<ChatStreamEvent, { type: 'usage_limited' }>).message;
    expect(message).toContain(limitText);
    expect(message).not.toContain('回し手が落ちた');

    expect(calls.filter((call) => call.kind === 'session')).not.toHaveLength(0);

    const dropped = lines.filter((line) => line.includes('認証トークンの切替')).join('\n');
    expect(dropped).toContain('回し手が落ちた');
  });

  it('⚠️ ターンが成功したら、成功の観測（succeeded: true）も回し手へ渡る', async () => {
    const { clone, seen } = cloneObserving({ identity: { tokenId: 'tok-a', generation: 3 } });
    say(clone);
    await waitFor(() => seen.length > 0, '観測が渡ること');
    clone.stop();

    expect(seen[0]).toEqual({
      succeeded: true,
      model: resolveCloneModel({}),
      observedBy: { tokenId: 'tok-a', generation: 3 },
    });
  });

  // #6951: 担当の層と同じ型。`num_turns: 0`・tokens 0 の成功の result は、モデルへ届いておらず鍵が通るかについて何も言っていない
  const ZERO_MAIN_LOOP = {
    input_tokens: 0,
    output_tokens: 0,
    cache_read_input_tokens: 0,
    cache_creation_input_tokens: 0,
  };
  const MODEL_USAGE = {
    'claude-opus-4-8': {
      inputTokens: 0,
      outputTokens: 0,
      cacheReadInputTokens: 0,
      cacheCreationInputTokens: 0,
      webSearchRequests: 0,
      costUSD: 0,
      contextWindow: 200_000,
      maxOutputTokens: 64_000,
    },
  };

  it('🔴 モデルへ届かなかったターン（num_turns 0・tokens 0）は、答えが返っても成功の観測を回し手へ渡さない', async () => {
    const { clone, seen, events } = cloneObserving({
      identity: { tokenId: 'tok-a', generation: 3 },
      sdkOptions: {
        modelUsage: () => MODEL_USAGE,
        resultUsage: () => ZERO_MAIN_LOOP,
        numTurns: () => 0,
      },
    });
    say(clone);
    await waitForTerminal(events);
    await clone.stop();

    // 答えそのものは返っている（`done` が出る）。渡さないのは鍵の成功の観測だけ
    expect(events.some((event) => event.type === 'done')).toBe(true);
    expect(seen.filter((o) => o.succeeded === true)).toEqual([]);
  });

  it('モデルへ届いたターン（mainLoop の tokens が 0 でない）は、成功の観測を回し手へ渡す', async () => {
    const { clone, seen } = cloneObserving({
      identity: { tokenId: 'tok-a', generation: 3 },
      sdkOptions: {
        modelUsage: () => MODEL_USAGE,
        resultUsage: () => ({ ...ZERO_MAIN_LOOP, input_tokens: 4, output_tokens: 120 }),
        numTurns: () => 1,
      },
    });
    say(clone);
    await waitFor(() => seen.length > 0, '観測が渡ること');
    clone.stop();

    expect(seen[0]).toEqual({
      succeeded: true,
      model: resolveCloneModel({}),
      observedBy: { tokenId: 'tok-a', generation: 3 },
    });
  });
});

describe('rate_limit を跨いで畳んだ本数を日誌へ残す（Issue #1425、クローン側）', () => {
  function crossFoldLines(entries: unknown[]): string[] {
    return entries
      .map((entry) => (entry as { text?: string }).text ?? '')
      .filter((text) => text.includes('同じ壁を跨いで畳んだ回'));
  }

  function doneCountOf(events: readonly ChatStreamEvent[]): number {
    return events.filter((event) => event.type === 'done').length;
  }

  it('陽性: 別の会話が跨いで畳まれると、次の遷移で本数が1行に残る', async () => {
    const facts: Array<Record<string, unknown>> = [
      { status: 'rejected', rateLimitType: 'five_hour' },
      { status: 'rejected', rateLimitType: 'five_hour' },
      { status: 'rejected', rateLimitType: 'five_hour' },
      { status: 'allowed', rateLimitType: 'five_hour' },
      { status: 'rejected', rateLimitType: 'five_hour' },
    ];
    const s = setup(() => 'ok', createMemoryStores(), {
      rateLimitEventAt: (turnIndex) => facts[turnIndex],
    });
    const convB = wireEvents(s.clone, 'conv-b');
    const convC = wireEvents(s.clone, 'conv-c');

    s.clone.post(humanMessage('t0', 'conv-1'));
    await s.waitForEvents((events) => doneCountOf(events) === 1);

    s.clone.post(humanMessage('t1', 'conv-b'));
    await convB.waitForEvents((events) => doneCountOf(events) === 1);

    s.clone.post(humanMessage('t2', 'conv-c'));
    await convC.waitForEvents((events) => doneCountOf(events) === 1);

    s.clone.post(humanMessage('t3', 'conv-1'));
    await s.waitForEvents((events) => doneCountOf(events) === 2);

    s.clone.post(humanMessage('t4', 'conv-b'));
    await convB.waitForEvents((events) => doneCountOf(events) === 2);

    const entries = await s.stores.journal.list({});
    const lines = crossFoldLines(entries);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('2 本の異なる会話が当たっている');

    await s.clone.stop();
  });

  it('やりすぎの対照: 同じ会話だけが繰り返しても、本数の行は出ない', async () => {
    const facts: Array<Record<string, unknown>> = [
      { status: 'rejected', rateLimitType: 'five_hour' },
      { status: 'allowed', rateLimitType: 'five_hour' },
      { status: 'rejected', rateLimitType: 'five_hour' },
    ];
    const s = setup(() => 'ok', createMemoryStores(), {
      rateLimitEventAt: (turnIndex) => facts[turnIndex],
    });

    s.clone.post(humanMessage('t0', 'conv-1'));
    await s.waitForEvents((events) => doneCountOf(events) === 1);
    s.clone.post(humanMessage('t1', 'conv-1'));
    await s.waitForEvents((events) => doneCountOf(events) === 2);
    s.clone.post(humanMessage('t2', 'conv-1'));
    await s.waitForEvents((events) => doneCountOf(events) === 3);

    const entries = await s.stores.journal.list({});
    expect(crossFoldLines(entries)).toHaveLength(0);

    await s.clone.stop();
  });

  it('やりすぎの対照: 初回の遷移だけでは本数の行は出ない', async () => {
    const s = setup(() => 'ok', createMemoryStores(), {
      rateLimitEventAt: () => ({ status: 'rejected', rateLimitType: 'five_hour' }),
    });

    s.clone.post(humanMessage('t0', 'conv-1'));
    await s.waitForEvents((events) => doneCountOf(events) === 1);

    const entries = await s.stores.journal.list({});
    expect(crossFoldLines(entries)).toHaveLength(0);

    await s.clone.stop();
  });
});

describe('recycleSessionForToken（回した後のセッション作り直し）', () => {
  let seq = 0;

  function lookaheadSdk(turnDelayMs = 20) {
    const sessions: { inputs: string[]; resume: string | undefined }[] = [];
    const fn = ((params: { prompt: unknown; options?: Options }) => {
      const session = {
        inputs: [] as string[],
        resume: params.options?.resume,
      };
      sessions.push(session);
      async function* generate(): AsyncGenerator<SDKMessage, void> {
        yield {
          type: 'system',
          subtype: 'init',
          session_id: `sess-lookahead-${String(sessions.length)}`,
          uuid: `uuid-init-${String(sessions.length)}`,
          model: 'claude-fake',
          claude_code_version: '9.9.9-fake',
          apiKeySource: 'user',
          permissionMode: 'default',
          mcp_servers: [{ name: 'alteroid', status: 'connected' }],
        } as unknown as SDKMessage;

        const iterator = (params.prompt as AsyncIterable<{ message: { content: unknown } }>)[
          Symbol.asyncIterator
        ]();

        for (;;) {
          const current = await iterator.next();
          if (current.done === true) return;
          session.inputs.push(String(current.value.message.content));

          const lookahead = iterator.next();

          await new Promise((resolve) => setTimeout(resolve, turnDelayMs));
          yield {
            type: 'result',
            subtype: 'success',
            result: 'わかった',
            session_id: `sess-lookahead-${String(sessions.length)}`,
            uuid: `uuid-result-${String(session.inputs.length)}`,
          } as unknown as SDKMessage;

          const next = await lookahead;
          if (next.done === true) return;
          session.inputs.push(String(next.value.message.content));
          await new Promise((resolve) => setTimeout(resolve, turnDelayMs));
          yield {
            type: 'result',
            subtype: 'success',
            result: 'わかった',
            session_id: `sess-lookahead-${String(sessions.length)}`,
            uuid: `uuid-result-b-${String(session.inputs.length)}`,
          } as unknown as SDKMessage;
        }
      }
      const generator = generate();
      return Object.assign(generator, {
        close: () => undefined,
        interrupt: async () => undefined,
      }) as unknown as Query;
    }) as unknown as typeof sdkQuery;
    return { fn, sessions };
  }

  function say(clone: ReturnType<typeof createClone>): void {
    clone.post({
      type: 'human_message',
      id: `evt-recycle-${String(++seq)}`,
      at: new Date().toISOString(),
      text: 'こんにちは',
      conversationId: 'conv-1',
    });
  }

  function setupRecycle(sdkOptions: Parameters<typeof fakeSdk>[1] = {}) {
    const { fn, calls } = fakeSdk(undefined, sdkOptions);
    const clone = createClone({
      stores: createMemoryStores(),
      queryFn: fn,
      env: {},
      runners: createRunnerRegistry([
        createLocalRunner({ workspacePath: '/work', queryFn: fakeSdk().fn, env: {} }),
      ]),
    });
    return { clone, calls };
  }

  function abortOnStreamEndSdk(turnDelayMs = 40) {
    const sessions: { inputs: string[] }[] = [];
    const fn = ((params: { prompt: unknown; options?: Options }) => {
      const session = { inputs: [] as string[] };
      sessions.push(session);
      const label = `sess-abort-${String(sessions.length)}`;
      async function* generate(): AsyncGenerator<SDKMessage, void> {
        yield {
          type: 'system',
          subtype: 'init',
          session_id: label,
          uuid: `uuid-init-${label}`,
          model: 'claude-fake',
          claude_code_version: '9.9.9-fake',
          apiKeySource: 'user',
          permissionMode: 'default',
          mcp_servers: [{ name: 'alteroid', status: 'connected' }],
        } as unknown as SDKMessage;

        const iterator = (params.prompt as AsyncIterable<{ message: { content: unknown } }>)[
          Symbol.asyncIterator
        ]();

        for (;;) {
          const current = await iterator.next();
          if (current.done === true) return;
          session.inputs.push(String(current.value.message.content));

          const lookahead = iterator.next();
          const finished = await Promise.race([
            lookahead.then((next) =>
              next.done === true ? ('closed' as const) : ('next' as const),
            ),
            new Promise<'turn'>((resolve) => setTimeout(() => resolve('turn'), turnDelayMs)),
          ]);
          if (finished === 'closed') return;

          yield {
            type: 'result',
            subtype: 'success',
            result: 'わかった',
            session_id: label,
            uuid: `uuid-result-${String(session.inputs.length)}`,
          } as unknown as SDKMessage;

          const next = await lookahead;
          if (next.done === true) return;
          session.inputs.push(String(next.value.message.content));
          await new Promise((resolve) => setTimeout(resolve, turnDelayMs));
          yield {
            type: 'result',
            subtype: 'success',
            result: 'わかった',
            session_id: label,
            uuid: `uuid-result-b-${String(session.inputs.length)}`,
          } as unknown as SDKMessage;
        }
      }
      const generator = generate();
      return Object.assign(generator, {
        close: () => undefined,
        interrupt: async () => undefined,
      }) as unknown as Query;
    }) as unknown as typeof sdkQuery;
    return { fn, sessions };
  }

  function cloneWith(fn: typeof sdkQuery, onTokenSessionRecycled?: () => void) {
    return createClone({
      stores: createMemoryStores(),
      queryFn: fn,
      env: {},
      ...(onTokenSessionRecycled === undefined ? {} : { onTokenSessionRecycled }),
      runners: createRunnerRegistry([
        createLocalRunner({ workspacePath: '/work', queryFn: fakeSdk().fn, env: {} }),
      ]),
    });
  }

  it('⚠️ ターンの途中では畳まない。走っているターンは最後まで走る', async () => {
    const { fn, sessions } = abortOnStreamEndSdk(40);
    const clone = cloneWith(fn);
    const events: string[] = [];
    clone.subscribe('conv-1', (event) => events.push(event.type));

    say(clone);
    await waitFor(() => sessions.length > 0, 'セッションが開くこと');
    await new Promise((resolve) => setTimeout(resolve, 10));
    clone.recycleSessionForToken();

    await waitFor(() => events.includes('done'), 'ターンが最後まで走ること');
    await clone.stop();

    expect(events).toContain('done');
    expect(events).not.toContain('error');
  });

  it('ターンが終わった境界で畳まれ、次は新しいセッションになる', async () => {
    const { fn, sessions } = lookaheadSdk(20);
    const clone = cloneWith(fn);

    say(clone);
    await waitFor(() => sessions.length > 0, '1本目が開くこと');
    clone.recycleSessionForToken();
    await new Promise((resolve) => setTimeout(resolve, 80));
    say(clone);

    await waitFor(() => sessions.length > 1, '2本目が開くこと');
    await clone.stop();
    expect(sessions.length).toBeGreaterThan(1);
  });

  it('⭐ 畳んだ後は同じ会話へ resume で戻る（会話を捨てない）', async () => {
    const { fn, sessions } = lookaheadSdk(20);
    const clone = cloneWith(fn);

    say(clone);
    await waitFor(() => sessions.length > 0, '1本目が開くこと');
    expect(sessions[0]?.resume).toBeUndefined();

    clone.recycleSessionForToken();
    await new Promise((resolve) => setTimeout(resolve, 80));
    say(clone);

    await waitFor(() => sessions.length > 1, '2本目が開くこと');
    await clone.stop();
    expect(sessions[1]?.resume).toBe('sess-lookahead-1');
  });

  it('セッションがまだ無ければ印を立てない', async () => {
    const { fn, sessions } = lookaheadSdk(5);
    const clone = cloneWith(fn);

    clone.recycleSessionForToken();

    say(clone);
    await waitFor(() => sessions.length > 0, '1本目が開くこと');
    await new Promise((resolve) => setTimeout(resolve, 60));
    say(clone);
    await new Promise((resolve) => setTimeout(resolve, 120));
    await clone.stop();

    expect(sessions).toHaveLength(1);
  });

  it('⚠️ 失敗した直後に畳んでも、余計な失敗が増えない（次は新しいセッションで走る）', async () => {
    let failNext = true;
    const { clone, calls } = setupRecycle({
      resultFor: () =>
        failNext ? { subtype: 'success', isError: true, text: 'Prompt is too long' } : undefined,
    });
    const events: string[] = [];
    clone.subscribe('conv-1', (event) => events.push(event.type));

    say(clone);
    await waitFor(() => events.includes('error'), '1本目が失敗すること');
    failNext = false;

    clone.recycleSessionForToken();
    await new Promise((resolve) => setTimeout(resolve, 80));
    say(clone);

    await waitFor(() => calls.length > 1, '2本目のセッションが開くこと');
    await waitFor(() => events.includes('done'), '2本目が最後まで走ること');
    await clone.stop();

    expect(events.filter((type) => type === 'error')).toHaveLength(1);
    expect(calls.length).toBeGreaterThan(1);
  });

  it('クローン全体の停止（stop）とは別物である', async () => {
    const { clone, calls } = setupRecycle();
    say(clone);
    await waitFor(() => calls.length > 0, 'セッションが開くこと');

    clone.recycleSessionForToken();
    say(clone);

    await waitFor(() => calls.length > 1, '止まらずに次が走ること');
    clone.stop();
  });

  it("セッションが無ければ 'now'、走っていれば 'deferred' を返す", async () => {
    const { fn, sessions } = lookaheadSdk(20);
    const clone = cloneWith(fn);

    expect(clone.recycleSessionForToken()).toBe('now');

    say(clone);
    await waitFor(() => sessions.length > 0, '1本目が開くこと');
    expect(clone.recycleSessionForToken()).toBe('deferred');
    await clone.stop();
  });

  it('畳んだ後に onTokenSessionRecycled が1度だけ鳴る', async () => {
    const { fn, sessions } = lookaheadSdk(20);
    const recycled: number[] = [];
    const clone = cloneWith(fn, () => recycled.push(sessions.length));

    say(clone);
    await waitFor(() => sessions.length > 0, '1本目が開くこと');
    clone.recycleSessionForToken();

    await waitFor(() => recycled.length > 0, '畳んだ知らせが鳴ること');
    expect(recycled).toEqual([1]);

    say(clone);
    await waitFor(() => sessions.length > 1, '2本目が開くこと');
    await clone.stop();
    expect(recycled).toEqual([1]);
  });

  it('ターンの最中に回しても、鳴るのは境界を越えてからである', async () => {
    const { fn, sessions } = lookaheadSdk(60);
    const recycled: string[] = [];
    const events: string[] = [];
    const clone = cloneWith(fn, () => recycled.push('rung'));
    clone.subscribe('conv-1', (event) => events.push(event.type));

    say(clone);
    await waitFor(() => sessions.length > 0, '1本目が開くこと');
    await new Promise((resolve) => setTimeout(resolve, 10));
    clone.recycleSessionForToken();

    expect(recycled).toEqual([]);

    await waitFor(() => events.includes('done'), 'ターンが最後まで走ること');
    await waitFor(() => recycled.length > 0, '境界を越えてから鳴ること');
    await clone.stop();
    expect(recycled).toEqual(['rung']);
  });

  it('文脈窓で畳んだ回には鳴らない', async () => {
    let failNext = false;
    const { fn } = fakeSdk(undefined, {
      resultFor: () =>
        failNext ? { subtype: 'success', isError: true, text: 'Prompt is too long' } : undefined,
    });
    const recycled: string[] = [];
    const stores = createMemoryStores();
    const clone = createClone({
      stores,
      queryFn: fn,
      env: {},
      onTokenSessionRecycled: () => recycled.push('rung'),
      runners: createRunnerRegistry([
        createLocalRunner({ workspacePath: '/work', queryFn: fakeSdk().fn, env: {} }),
      ]),
    });
    const { events } = wireEvents(clone, 'conv-1');

    say(clone);
    await waitFor(() => events.some((e) => e.type === 'done'), '1本目が通ること');
    failNext = true;
    say(clone);
    await waitFor(() => events.some((e) => e.type === 'error'), '2本目が長さで落ちること');
    await waitFor(
      async () => (await stores.sessions.getCloneSessionId()) === null,
      'resume 素材が捨てられること',
    );
    await clone.stop();

    expect(recycled).toEqual([]);
  });

  it('知らせが投げても畳むことは続く', async () => {
    const { fn, sessions } = lookaheadSdk(20);
    const clone = cloneWith(fn, () => {
      throw new Error('聞き手が落ちた');
    });

    say(clone);
    await waitFor(() => sessions.length > 0, '1本目が開くこと');
    clone.recycleSessionForToken();
    await new Promise((resolve) => setTimeout(resolve, 80));
    say(clone);

    await waitFor(() => sessions.length > 1, '畳まれて2本目が開くこと');
    await clone.stop();
    expect(sessions.length).toBeGreaterThan(1);
  });
});

describe('作り直しで入力を閉じた古いセッションが終わりきる前に、次の合図のターンが来ても落とさない', () => {
  // 入力が閉じてから CLI が終わるまでに時間がかかる SDK: 本物では子プロセスの終了を待つ間に当たる
  // `tooLongTurns` に入れた通し番号のターン（全セッション通しで1から）は「Prompt is too long」で返す: 文脈窓で畳む経路を通すため
  function slowCloseSdk(
    turnDelayMs: number,
    closeDelayMs: number,
    tooLongTurns: ReadonlySet<number> = new Set(),
  ) {
    const sessions: { inputs: string[] }[] = [];
    let turnCount = 0;
    const fn = ((params: { prompt: unknown; options?: Options }) => {
      const session = { inputs: [] as string[] };
      sessions.push(session);
      const label = `sess-slow-close-${String(sessions.length)}`;
      async function* generate(): AsyncGenerator<SDKMessage, void> {
        yield {
          type: 'system',
          subtype: 'init',
          session_id: label,
          uuid: `uuid-init-${label}`,
          model: 'claude-fake',
          claude_code_version: '9.9.9-fake',
          apiKeySource: 'user',
          permissionMode: 'default',
          mcp_servers: [{ name: 'alteroid', status: 'connected' }],
        } as unknown as SDKMessage;
        const iterator = (params.prompt as AsyncIterable<{ message: { content: unknown } }>)[
          Symbol.asyncIterator
        ]();
        for (let n = 1; ; n += 1) {
          const current = await iterator.next();
          if (current.done === true) {
            await new Promise((resolve) => setTimeout(resolve, closeDelayMs));
            return;
          }
          session.inputs.push(String(current.value.message.content));
          await new Promise((resolve) => setTimeout(resolve, turnDelayMs));
          turnCount += 1;
          const tooLong = tooLongTurns.has(turnCount);
          yield {
            type: 'result',
            subtype: 'success',
            result: tooLong ? 'Prompt is too long' : 'わかった',
            ...(tooLong ? { is_error: true } : {}),
            session_id: label,
            uuid: `uuid-result-${label}-${String(n)}`,
          } as unknown as SDKMessage;
        }
      }
      return Object.assign(generate(), {
        close: () => undefined,
        interrupt: async () => undefined,
      }) as unknown as Query;
    }) as unknown as typeof sdkQuery;
    return { fn, sessions };
  }

  it('鍵の回転: 次の会話のターンは失敗せず、新しいセッションで走る', async () => {
    const { fn, sessions } = slowCloseSdk(30, 150);
    const clone = createClone({
      stores: createMemoryStores(),
      queryFn: fn,
      env: {},
      runners: createRunnerRegistry([
        createLocalRunner({ workspacePath: '/work', queryFn: fakeSdk().fn, env: {} }),
      ]),
    });
    const second: string[] = [];
    clone.subscribe('conv-second', (event) => second.push(event.type));

    clone.post({
      type: 'human_message',
      id: 'evt-slow-close-1',
      at: new Date().toISOString(),
      text: '1つ目の発言',
      conversationId: 'conv-first',
    });
    await waitFor(() => sessions.length > 0, '1本目が開くこと');
    clone.recycleSessionForToken();
    // 1つ目のターンが走っている間に積む: ターンの境界で古いセッションが閉じ始めたとき、次の合図が既に待っている形にする
    clone.post({
      type: 'human_message',
      id: 'evt-slow-close-2',
      at: new Date().toISOString(),
      text: '2つ目の発言',
      conversationId: 'conv-second',
    });

    await waitFor(
      () => second.includes('done') || second.includes('error'),
      '2つ目の会話のターンが終わること',
    );
    await clone.stop();

    expect(second).not.toContain('error');
    expect(second).toContain('done');
    expect(sessions).toHaveLength(2);
    expect(sessions[1]?.inputs.some((text) => text.includes('2つ目の発言'))).toBe(true);
  });

  function slowCloseClone(fn: typeof sdkQuery) {
    return createClone({
      stores: createMemoryStores(),
      queryFn: fn,
      env: {},
      runners: createRunnerRegistry([
        createLocalRunner({ workspacePath: '/work', queryFn: fakeSdk().fn, env: {} }),
      ]),
    });
  }

  function speak(clone: ReturnType<typeof createClone>, id: string, text: string, conv: string) {
    clone.post({
      type: 'human_message',
      id,
      at: new Date().toISOString(),
      text,
      conversationId: conv,
    });
  }

  it('文脈窓の畳み: 長さで落ちたターンの後に待っていた次の会話のターンは失敗せず、新しいセッションで走る', async () => {
    // 2つ目のターン（答えを返したことのあるセッションで長さに落ちる）で文脈窓の畳みの印が立つ
    const { fn, sessions } = slowCloseSdk(30, 150, new Set([2]));
    const clone = slowCloseClone(fn);
    const first: string[] = [];
    const second: string[] = [];
    clone.subscribe('conv-first', (event) => first.push(event.type));
    clone.subscribe('conv-second', (event) => second.push(event.type));

    speak(clone, 'evt-cw-1', '1つ目の発言', 'conv-first');
    await waitFor(() => first.includes('done'), '1つ目のターンが答えを返すこと');
    speak(clone, 'evt-cw-2', '長さで落ちる発言', 'conv-first');
    // 長さで落ちるターンが走っている間に積む: 畳みで古いセッションが閉じ始めたとき、次の合図が既に待っている形にする
    speak(clone, 'evt-cw-3', '畳みの後の発言', 'conv-second');

    await waitFor(
      () => second.includes('done') || second.includes('error'),
      '次の会話のターンが終わること',
    );
    await clone.stop();

    expect(second).not.toContain('error');
    expect(second).toContain('done');
    expect(sessions.length).toBeGreaterThanOrEqual(2);
    expect(
      sessions
        .slice(1)
        .some((session) => session.inputs.some((text) => text.includes('畳みの後の発言'))),
    ).toBe(true);
  });

  it('開き直し（reopenSession）: 開き直しを頼んだ後に待っていた次の会話のターンは失敗せず、新しいセッションで走る', async () => {
    const { fn, sessions } = slowCloseSdk(30, 150);
    const clone = slowCloseClone(fn);
    const second: string[] = [];
    clone.subscribe('conv-second', (event) => second.push(event.type));

    speak(clone, 'evt-reopen-1', '1つ目の発言', 'conv-first');
    await waitFor(() => sessions.length > 0, '1本目が開くこと');
    // 省略可能な口を `?.` で呼ばない: 口が無い回に黙って開き直しを飛ばし、測っていないのに緑になるため
    if (clone.reopenSession === undefined) throw new Error('reopenSession の口が無い');
    await clone.reopenSession({ reason: '試験', distill: false, actor: 'テスト' });
    speak(clone, 'evt-reopen-2', '開き直しの後の発言', 'conv-second');

    await waitFor(
      () => second.includes('done') || second.includes('error'),
      '次の会話のターンが終わること',
    );
    await clone.stop();

    expect(second).not.toContain('error');
    expect(second).toContain('done');
    expect(sessions).toHaveLength(2);
    expect(sessions[1]?.inputs.some((text) => text.includes('開き直しの後の発言'))).toBe(true);
  });
});
