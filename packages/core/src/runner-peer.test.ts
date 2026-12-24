import { EventEmitter } from 'node:events';
import { statSync } from 'node:fs';
import { PassThrough } from 'node:stream';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { Options, Query, query as sdkQuery } from '@anthropic-ai/claude-agent-sdk';
import { describe, expect, it, vi } from 'vitest';

import { makeTempDirSync } from '../../../vitest.tmpdir.js';
import type { AgentChildProcess } from './agent-session.js';
import { CODEX_PEER_CLOSED_REASON } from './agent-provider-peers.js';
import { createCredentialStore } from './credentials.js';
import { withEffectiveMcpServers } from './mcp-config-file.test-support.js';
import { PEER_MCP_SERVER_NAME } from './peer-broker.js';
import { REPORT_LANGUAGE_PROMPT_PARAGRAPH } from './report-language.js';
import type { RunnerEvent } from './runner-protocol.js';
import type { PeerSocketHost } from './peer-socket-host.js';
import {
  closeParkedPeers,
  createRunnerHost,
  type ParkedPeers,
  PEER_PARK_TTL_MS,
  type RunnerHostPeerOptions,
  type RunnerHostOptions,
} from './runner.js';

function capturingQuery(): { fn: typeof sdkQuery; options: () => Record<string, unknown> } {
  let captured: Record<string, unknown> = {};
  const fn = vi.fn((args: { options: Record<string, unknown> }) => {
    captured = withEffectiveMcpServers(args.options as Options);
    let close = (): void => undefined;
    const closed = new Promise<void>((resolve) => {
      close = resolve;
    });
    // eslint-disable-next-line require-yield
    async function* generate(): AsyncGenerator<never, void> {
      await closed;
    }
    return Object.assign(generate(), {
      close: () => close(),
      interrupt: async () => undefined,
    }) as unknown as Query;
  });
  return { fn: fn as unknown as typeof sdkQuery, options: () => captured };
}

function readingQuery(usageGate?: Promise<void>): {
  fn: typeof sdkQuery;
  options: () => Record<string, unknown>;
  inputs: string[];
} {
  const inputs: string[] = [];
  let captured: Record<string, unknown> = {};
  const fn = vi.fn((args: { prompt: AsyncIterable<unknown>; options: Record<string, unknown> }) => {
    captured = args.options;
    let close = (): void => undefined;
    const closed = new Promise<void>((resolve) => {
      close = resolve;
    });
    void (async () => {
      for await (const message of args.prompt) inputs.push(JSON.stringify(message));
    })().catch(() => undefined);
    // eslint-disable-next-line require-yield
    async function* generate(): AsyncGenerator<never, void> {
      await closed;
    }
    return Object.assign(generate(), {
      close: () => close(),
      interrupt: async () => undefined,
      // `#flushUsage`（`sessionModelUsage`）が待つ読み出し口。gate を渡したときだけ止める（畳みの途中の窓を作る）
      ...(usageGate === undefined
        ? {}
        : {
            usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET: async () => {
              await usageGate;
              return {};
            },
          }),
    }) as unknown as Query;
  });
  return { fn: fn as unknown as typeof sdkQuery, options: () => captured, inputs };
}

function fakePeerHost(): PeerSocketHost & { tokens: string[] } {
  const tokens: string[] = [];
  return {
    socketPath: '/run/alteroid/peer/peer.sock',
    tokens,
    register: () => {
      const token = `tok-${tokens.length + 1}`;
      tokens.push(token);
      return token;
    },
    close: () => undefined,
  };
}

function capturingPeerHost(): PeerSocketHost & { factory: () => (() => McpServer) | undefined } {
  let captured: (() => McpServer) | undefined;
  return {
    socketPath: '/run/alteroid/peer/peer.sock',
    register: (factory) => {
      captured = factory;
      return 'tok-1';
    },
    close: () => undefined,
    factory: () => captured,
  };
}

function peerOptions(
  socket: PeerSocketHost,
  extra: Partial<RunnerHostPeerOptions> = {},
): RunnerHostPeerOptions & { opened: () => number } {
  let opened = 0;
  return {
    openSocket: async () => {
      opened += 1;
      return socket;
    },
    reportsUsage: () => true,
    childEntry: '/app/relay.js',
    ...extra,
    opened: () => opened,
  };
}

function vessels(): Pick<RunnerHostOptions, 'credentials' | 'codexHome'> {
  return {
    credentials: createCredentialStore({
      dir: makeTempDirSync('alteroid-runner-peer-cred-'),
      seed: {},
    }),
    codexHome: makeTempDirSync('alteroid-runner-peer-codex-'),
  };
}

function hostWith(options: { peer?: RunnerHostPeerOptions; env?: NodeJS.ProcessEnv }): {
  host: ReturnType<typeof createRunnerHost>;
  sdk: ReturnType<typeof capturingQuery>;
  events: RunnerEvent[];
} {
  const sdk = capturingQuery();
  const events: RunnerEvent[] = [];
  const host = createRunnerHost({
    runnerId: 'runner-test',
    workspacePath: '/work',
    emit: (event) => events.push(event),
    queryFn: sdk.fn,
    env: options.env ?? {},
    ...vessels(),
    ...(options.peer === undefined ? {} : { peer: options.peer }),
  });
  return { host, sdk, events };
}

const peersEvents = (events: RunnerEvent[]): Extract<RunnerEvent, { type: 'manager_peers' }>[] =>
  events.filter(
    (e): e is Extract<RunnerEvent, { type: 'manager_peers' }> => e.type === 'manager_peers',
  );

describe('runner: MCP peer の登録（開く条件は Codex の資格。#4118）', () => {
  it('peer の口が無ければ mcpServers に何も足さず、名乗りも無い（ローカル実行と同じ）', async () => {
    const { host, sdk } = hostWith({});
    await host.start({ managerId: 'mgr-1', request: 'やって', cwd: '/work' });
    expect(sdk.options().mcpServers).toBeUndefined();
    expect(host.managerPeers()).toBeUndefined();
    await host.shutdown();
  });

  it('資格が無ければ何も足さず、ソケットも開かず、閉じている理由を名乗る', async () => {
    const socket = fakePeerHost();
    const peer = peerOptions(socket);
    const { host, sdk, events } = hostWith({ peer });
    await host.start({ managerId: 'mgr-1', request: 'やって', cwd: '/work' });
    expect(sdk.options().mcpServers).toBeUndefined();
    expect(socket.tokens).toEqual([]);
    expect(peer.opened()).toBe(0);
    expect(host.managerPeers()).toEqual({
      managerPeers: [],
      managerPeersClosed: [{ provider: 'codex', reason: CODEX_PEER_CLOSED_REASON }],
    });
    expect(peersEvents(events)).toEqual([]);
    await host.shutdown();
  });

  it('CODEX_API_KEY が後から届けば、再起動なしで開いて名乗り直し、使い捨て token つきの stdio MCP を足す', async () => {
    const socket = fakePeerHost();
    const peer = peerOptions(socket, { models: { codex: ['gpt-5.5'] } });
    const { host, sdk, events } = hostWith({ peer });
    await host.setCredentials([{ name: 'CODEX_API_KEY', value: 'sk-test' }]);
    expect(peer.opened()).toBe(1);
    expect(peersEvents(events)).toEqual([
      {
        type: 'manager_peers',
        runnerId: 'runner-test',
        managerPeers: [{ provider: 'codex', models: ['gpt-5.5'] }],
      },
    ]);
    expect(host.managerPeers()).toEqual({
      managerPeers: [{ provider: 'codex', models: ['gpt-5.5'] }],
    });

    await host.start({ managerId: 'mgr-1', request: 'やって', cwd: '/work' });
    const servers = sdk.options().mcpServers as Record<string, Record<string, unknown>>;
    expect(Object.keys(servers)).toEqual([PEER_MCP_SERVER_NAME]);
    const entry = servers[PEER_MCP_SERVER_NAME]!;
    expect(entry.type).toBe('stdio');
    expect(entry.args).toEqual(['/app/relay.js']);
    expect(entry.env).toEqual({
      ALTEROID_CLONE_TOOL_RELAY_SOCKET: '/run/alteroid/peer/peer.sock',
      ALTEROID_CLONE_TOOL_RELAY_TOKEN: 'tok-1',
    });
    expect(socket.tokens).toHaveLength(1);
    await host.shutdown();
  });

  it('ChatGPT ログインが後から届いても開き、ログアウトで閉じて理由を名乗る。ソケットは1回だけ開く', async () => {
    const socket = fakePeerHost();
    const peer = peerOptions(socket);
    const { host, events } = hostWith({ peer });
    await host.setCodexAuth({ value: '{}', revision: 'r1' });
    expect(host.managerPeers()).toEqual({ managerPeers: [{ provider: 'codex' }] });
    await host.setCodexAuth({ value: '{"x":1}', revision: 'r2' });
    await host.setCodexAuth(null);
    expect(host.managerPeers()).toEqual({
      managerPeers: [],
      managerPeersClosed: [{ provider: 'codex', reason: CODEX_PEER_CLOSED_REASON }],
    });
    await host.setCodexAuth({ value: '{}', revision: 'r3' });
    expect(peersEvents(events).map((e) => e.managerPeers.length)).toEqual([1, 0, 1]);
    expect(peer.opened()).toBe(1);
    await host.shutdown();
  });

  it('ソケットを開けなければ閉じている側へ倒し、理由を名乗る（次に資格が降りたときにもう一度試す）', async () => {
    let attempts = 0;
    const socket = fakePeerHost();
    const { host } = hostWith({
      peer: {
        openSocket: async () => {
          attempts += 1;
          if (attempts === 1) throw new Error('EACCES');
          return socket;
        },
        reportsUsage: () => true,
      },
    });
    await host.setCredentials([{ name: 'CODEX_API_KEY', value: 'sk-test' }]);
    expect(host.managerPeers()?.managerPeers).toEqual([]);
    expect(host.managerPeers()?.managerPeersClosed?.[0]?.reason).toMatch(
      /peer 用のソケットを開けなかった: .*EACCES/,
    );
    await host.setCodexAuth({ value: '{}', revision: 'r1' });
    expect(host.managerPeers()).toEqual({ managerPeers: [{ provider: 'codex' }] });
    await host.shutdown();
  });

  // 元の名前は「peer の道具を出したセッションにだけ、プロンプトで Codex に頼めることを示す（token は1つだけ。#4125）」。
  // 反転（#7034）: append の peer の節（`# Codex（peer）`・名指しできるモデル）は外し、案内は MCP の instructions と道具の説明へ寄せた（`peer-broker.test.ts` が縛る）。
  // 変えていないこと: 道具を出したときだけ MCP のサーバが組まれる・token は1つだけ・append は peer の有無で変わらない。
  it('peer の道具を出したセッションでも append に Codex の節は載らない（MCP のサーバは出る。token は1つだけ）', async () => {
    const appendOf = (options: Record<string, unknown>): string =>
      (options.systemPrompt as { append?: string } | undefined)?.append ?? '';
    const socket = fakePeerHost();
    const opened = hostWith({ peer: peerOptions(socket, { models: { codex: ['gpt-5.5'] } }) });
    await opened.host.setCredentials([{ name: 'CODEX_API_KEY', value: 'sk-test' }]);
    await opened.host.start({ managerId: 'mgr-1', request: 'やって', cwd: '/work' });
    expect(appendOf(opened.sdk.options())).not.toContain('# Codex（peer）');
    expect(appendOf(opened.sdk.options())).not.toContain('Codex');
    expect(Object.keys(opened.sdk.options().mcpServers as Record<string, unknown>)).toContain(
      'alteroid-peer',
    );
    expect(socket.tokens).toHaveLength(1);
    await opened.host.shutdown();

    for (const closed of [hostWith({ peer: peerOptions(fakePeerHost()) }), hostWith({})]) {
      await closed.host.start({ managerId: 'mgr-1', request: 'やって', cwd: '/work' });
      expect(appendOf(closed.sdk.options())).not.toContain('Codex');
      await closed.host.shutdown();
    }
  });
});

describe('runner: peer の承認をクローンへ上げる', () => {
  type Json = Record<string, unknown>;

  function approvingAppServer(
    decisions: unknown[],
    toolItems: Json[] = [],
    starts: Json[] = [],
    gate?: Promise<void>,
    command = 'rm -rf build',
  ): AgentChildProcess {
    const emitter = new EventEmitter();
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    let buffer = '';
    const send = (message: Json): void => void stdout.write(`${JSON.stringify(message)}\n`);
    let approvalId: number | undefined;
    stdin.setEncoding('utf8');
    stdin.on('data', (chunk: string) => {
      buffer += chunk;
      for (let i = buffer.indexOf('\n'); i !== -1; i = buffer.indexOf('\n')) {
        const message = JSON.parse(buffer.slice(0, i)) as Json;
        buffer = buffer.slice(i + 1);
        const id = message['id'] as number | undefined;
        const method = message['method'];
        if (typeof method !== 'string') {
          if (id !== undefined && id === approvalId) {
            decisions.push((message['result'] as Json | undefined)?.['decision']);
            for (const item of toolItems) {
              send({
                method: 'item/completed',
                params: { threadId: 'thr-peer', turnId: 'turn-1', item },
              });
            }
            send({
              method: 'item/completed',
              params: {
                threadId: 'thr-peer',
                turnId: 'turn-1',
                item: { type: 'agentMessage', id: 'm1', text: '終わった' },
              },
            });
            send({
              method: 'turn/completed',
              params: {
                threadId: 'thr-peer',
                turn: { id: 'turn-1', status: 'completed', items: [] },
              },
            });
          }
          continue;
        }
        if (id === undefined) continue;
        if (method === 'account/read') {
          send({
            id,
            result: {
              requiresOpenaiAuth: false,
              account: { type: 'chatgpt', email: null, planType: 'plus' },
            },
          });
        } else if (method === 'thread/start') {
          starts.push(message['params'] as Json);
          send({
            id,
            result: {
              thread: { id: 'thr-peer', cwd: '/work' },
              model: 'gpt-5',
              approvalPolicy: 'untrusted',
            },
          });
        } else if (method === 'turn/start') {
          send({ id, result: { turn: { id: 'turn-1', status: 'inProgress', items: [] } } });
          void (gate ?? new Promise<void>((resolve) => setImmediate(resolve))).then(() => {
            approvalId = 900;
            send({
              id: 900,
              method: 'item/commandExecution/requestApproval',
              params: {
                threadId: 'thr-peer',
                turnId: 'turn-1',
                itemId: 'cmd-1',
                command,
              },
            });
          });
        } else {
          send({
            id,
            result: { userAgent: 'codex/0.160.0', platformFamily: 'unix', platformOs: 'linux' },
          });
        }
      }
    });
    return Object.assign(emitter, {
      stdin,
      stdout,
      killed: false,
      exitCode: null,
      pid: 7001,
      kill: () => true,
    }) as unknown as AgentChildProcess;
  }

  async function setupPeerCall(
    toolItems: Json[] = [],
    options: {
      env?: NodeJS.ProcessEnv;
      models?: RunnerHostPeerOptions['models'];
      args?: Json;
      sdk?: ReturnType<typeof readingQuery>;
      gate?: Promise<void>;
      command?: string;
      vault?: { name: string; value: string }[];
      childUser?: RunnerHostOptions['childUser'];
      // この種類の出来事を emit するときに投げる（預かり peer の閉じを拒否させる。#5972）
      emitThrowsOn?: RunnerEvent['type'];
    } = {},
  ) {
    const sdk = options.sdk ?? capturingQuery();
    const events: RunnerEvent[] = [];
    const decisions: unknown[] = [];
    const starts: Json[] = [];
    const peerHost = capturingPeerHost();
    const workdirRoot = makeTempDirSync('alteroid-peer-workdir-');
    const host = createRunnerHost({
      runnerId: 'runner-test',
      workspacePath: '/work',
      emit: (event) => {
        events.push(event);
        if (event.type === options.emitThrowsOn)
          throw new Error(`emit が投げた（試験）: ${event.type}`);
      },
      queryFn: sdk.fn,
      env: options.env ?? {},
      childUser: options.childUser ?? { uid: 1000, gid: 1000 },
      // 担当の作業場（#7036: 子を降ろす構成では cwd になる）を本物の /tmp に作らない。peer の作業場（`workdirRoot`）とは別の根にする: 同じ名前になると、先に作られた側が子の uid へ渡せたかの試験の前提が崩れる
      managerScratchRoot: makeTempDirSync('alteroid-manager-scratch-'),
      spawnAgentProcessFn: () =>
        approvingAppServer(decisions, toolItems, starts, options.gate, options.command),
      ...vessels(),
      peer: {
        openSocket: async () => peerHost,
        reportsUsage: () => true,
        childEntry: '/app/relay.js',
        workdirRoot,
        ...(options.models === undefined ? {} : { models: options.models }),
      },
    });
    await host.setCredentials([
      { name: 'CODEX_API_KEY', value: 'sk-test' },
      ...(options.vault ?? []),
    ]);
    await host.start({ managerId: 'mgr-1', request: 'やって', cwd: '/work' });
    const server = peerHost.factory()!();
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    await server.connect(serverSide);
    const client = new Client({ name: 't', version: '0' });
    await client.connect(clientSide);
    const first = (await client.callTool({
      name: 'peer_run',
      arguments: { provider: 'codex', prompt: '掃除して', ...options.args },
    })) as { content: { text: string }[]; isError?: boolean };
    const asks = (): Extract<RunnerEvent, { type: 'ask' }>[] =>
      events.filter((e): e is Extract<RunnerEvent, { type: 'ask' }> => e.type === 'ask');
    const firstText = first.content[0]?.text ?? '';
    const approvalId = /approval_id=(appr-[0-9a-f]+)/.exec(firstText)?.[1];
    let returned = false;
    const approve = (decision: 'allow' | 'deny' | 'escalate') =>
      client
        .callTool({ name: 'peer_approve', arguments: { approval_id: approvalId, decision } })
        .then((result) => {
          returned = true;
          return result as { content: { text: string }[] };
        });
    return {
      host,
      client,
      first,
      firstText,
      approvalId,
      approve,
      asks,
      decisions,
      events,
      starts,
      workdirRoot,
      returned: () => returned,
    };
  }

  async function waitFor(condition: () => boolean): Promise<void> {
    for (let i = 0; i < 20_000 && !condition(); i += 1) {
      await new Promise((resolve) => setImmediate(resolve));
    }
  }

  // 鍵の付け替えのための畳み（keepPeers）では peer を閉じず、起こし直した担当へ引き継ぐ（#4734）
  async function idlePeerThenStop(keepPeers: boolean) {
    const s = await setupPeerCall();
    const peerId = /session_id: (peer-[0-9a-f]+)/.exec(s.firstText)?.[1];
    expect(peerId).toBeDefined();
    await s.approve('allow');
    await waitFor(() => s.decisions.length === 1);
    await s.host.stop('mgr-1', keepPeers ? { keepPeers: true } : {});
    await s.host.resume({
      managerId: 'mgr-1',
      sessionId: 'sess-resumed',
      cwd: '/work',
      request: 'やって',
    });
    const reply = (await s.client.callTool({
      name: 'peer_reply',
      arguments: { session_id: peerId, message: '続けて' },
    })) as { content: { text: string }[] };
    return { s, peerId, replyText: reply.content[0]?.text ?? '' };
  }

  it('⭐ 鍵の付け替えのための畳み（keepPeers）から起こし直すと、前の peer のセッションへそのまま peer_reply できる（#4734）', async () => {
    const { s, replyText } = await idlePeerThenStop(true);
    expect(replyText).not.toContain('peer セッションは無い');
    const notes = s.events.flatMap((e) => (e.type === 'note' ? [e.text] : []));
    expect(notes.some((text) => text.includes('peer のセッションは閉じずに預けた'))).toBe(true);
    await s.client.close();
    await s.host.shutdown();
  });

  it('⭐ 預けている間に背景の peer が止まりどころに来たら、その知らせを起こし直した担当へ届ける（黙って捨てない。#4734）', async () => {
    let release = (): void => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const sdk = readingQuery();
    const s = await setupPeerCall([], { args: { run_in_background: true }, sdk, gate });
    expect(s.firstText).toContain('背景で流し始めた');
    await s.host.stop('mgr-1', { keepPeers: true });
    // 預けている間に、背景の peer が確認待ちで止まる
    release();
    await waitFor(() => false);
    const before = sdk.inputs.filter((input) =>
      input.includes('alteroid が自動で送った知らせ'),
    ).length;
    await s.host.resume({
      managerId: 'mgr-1',
      sessionId: 'sess-resumed',
      cwd: '/work',
      request: 'やって',
    });
    await waitFor(
      () =>
        sdk.inputs.filter((input) => input.includes('alteroid が自動で送った知らせ')).length >
        before,
    );
    expect(sdk.inputs.at(-1)).toContain('approval_id=');
    await s.client.close();
    await s.host.shutdown();
  });

  it('⭐ 背景の peer の知らせ（alteroid が自動で送ったもの）は isSynthetic: true で SDK へ渡る', async () => {
    let release = (): void => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const sdk = readingQuery();
    const s = await setupPeerCall([], { args: { run_in_background: true }, sdk, gate });
    await s.host.stop('mgr-1', { keepPeers: true });
    release();
    await waitFor(() => false);
    await s.host.resume({
      managerId: 'mgr-1',
      sessionId: 'sess-resumed',
      cwd: '/work',
      request: 'やって',
    });
    await waitFor(() =>
      sdk.inputs.some((input) => input.includes('alteroid が自動で送った知らせ')),
    );
    const notice = sdk.inputs.find((input) => input.includes('alteroid が自動で送った知らせ'));
    expect(notice).toContain('"isSynthetic":true');
    await s.client.close();
    await s.host.shutdown();
  });

  it('⭐ 畳み（keepPeers）の最中（使用量の読み出しの待ち）に背景の peer が止まっても、その知らせを起こし直した担当へ届ける（黙って捨てない）', async () => {
    let release = (): void => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let releaseUsage = (): void => undefined;
    const usageGate = new Promise<void>((resolve) => {
      releaseUsage = resolve;
    });
    const sdk = readingQuery(usageGate);
    const s = await setupPeerCall([], { args: { run_in_background: true }, sdk, gate });
    expect(s.firstText).toContain('背景で流し始めた');
    const stopping = s.host.stop('mgr-1', { keepPeers: true });
    // 畳みは使用量の読み出しで止まっている。その間に背景の peer が確認待ちで止まる
    await waitFor(() => false);
    release();
    await waitFor(() => false);
    releaseUsage();
    await stopping;
    await s.host.resume({
      managerId: 'mgr-1',
      sessionId: 'sess-resumed',
      cwd: '/work',
      request: 'やって',
    });
    await waitFor(() =>
      sdk.inputs.some((input) => input.includes('alteroid が自動で送った知らせ')),
    );
    expect(sdk.inputs.at(-1)).toContain('approval_id=');
    await s.client.close();
    await s.host.shutdown();
  });

  it('預けた後に人が止めたら（印なしの停止）、預かっていた peer を閉じて知らせを残す（#4734）', async () => {
    const s = await setupPeerCall();
    await s.approve('allow');
    await waitFor(() => s.decisions.length === 1);
    await s.host.stop('mgr-1', { keepPeers: true });
    await s.host.stop('mgr-1');
    const notes = s.events.flatMap((e) => (e.type === 'note' ? [e.text] : []));
    expect(
      notes.some((text) =>
        text.includes('預かっていた peer のセッションを閉じた（人間・クローンが止めた）'),
      ),
    ).toBe(true);
    await s.client.close();
    await s.host.shutdown();
  });

  it('⭐ 鍵の付け替えの停止（keepPeers）の最中に人が止めたら、後から預けられた peer も期限を待たず stopped で閉じる（#5508）', async () => {
    const s = await setupPeerCall();
    await s.approve('allow');
    await waitFor(() => s.decisions.length === 1);
    // 1本目は畳みの途中で peer を預ける。2本目（印なし）はその時点では預かりが無く、進行中の畳みを待つ
    const keeping = s.host.stop('mgr-1', { keepPeers: true });
    const stopping = s.host.stop('mgr-1');
    await Promise.all([keeping, stopping]);
    const closed = s.events.flatMap((e) => (e.type === 'parked_peers_closed' ? [e] : []));
    expect(closed.map((e) => e.reason)).toEqual(['stopped']);
    expect(closed[0]?.peers).toHaveLength(1);
    await s.client.close();
    await s.host.shutdown();
  });

  it('⭐ 預かり peer の閉じが拒否しても、受けられない拒否にならず、畳みは最後まで走って失敗を返す（#5972）', async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);
    try {
      const s = await setupPeerCall([], { emitThrowsOn: 'parked_peers_closed' });
      await s.approve('allow');
      await waitFor(() => s.decisions.length === 1);
      await s.host.stop('mgr-1', { keepPeers: true });
      // 預かりが残ったまま畳む: 畳みの中の閉じは待たない呼び方（`void`）で、拒否する
      await expect(s.host.shutdown()).rejects.toThrow('emit が投げた（試験）');
      // 受けられない拒否は、次のターンの終わりに `unhandledRejection` として届く
      await new Promise((resolve) => setImmediate(resolve));
      await new Promise((resolve) => setImmediate(resolve));
      expect(unhandled).toEqual([]);
      await s.client.close();
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('⭐ 預けた peer を期限で閉じたら、閉じた peer と、途中で終わった背景ターンの止まりどころを parked_peers_closed で運ぶ（#4885）', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      // 開かないゲート: 背景ターンは走ったまま預けられ、閉じるまで止まりどころに来ない
      const gate = new Promise<void>(() => undefined);
      const s = await setupPeerCall([], {
        args: { run_in_background: true },
        sdk: readingQuery(),
        gate,
      });
      expect(s.firstText).toContain('背景で流し始めた');
      await s.host.stop('mgr-1', { keepPeers: true });
      await vi.advanceTimersByTimeAsync(PEER_PARK_TTL_MS);
      await vi.waitFor(() => {
        expect(s.events.some((e) => e.type === 'parked_peers_closed')).toBe(true);
      });
      const closed = s.events.find((e) => e.type === 'parked_peers_closed');
      expect(closed).toMatchObject({ managerId: 'mgr-1', reason: 'expired' });
      const peers = closed?.type === 'parked_peers_closed' ? closed.peers : [];
      expect(peers).toHaveLength(1);
      expect(peers[0]?.provider).toBe('codex');
      expect(peers[0]?.interrupted).toContain('途中で終わった');
      await s.client.close();
      await s.host.shutdown();
    } finally {
      vi.useRealTimers();
    }
  });

  it('⭐ 預けた peer を閉じるときの止まりどころの抜粋と note は、env と vault の値・固有の形の鍵を伏せる（#4923）', async () => {
    const envValue = 'plainenvvalue4923';
    const vaultValue = 'plainvaultvalue4923';
    const shaped = 'sk-ant-' + 'api03-' + 'Zq9'.repeat(14);
    vi.stubEnv('ALTEROID_TEST_PEER_TOKEN', envValue);
    try {
      let release = (): void => undefined;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const s = await setupPeerCall([], {
        args: { run_in_background: true },
        sdk: readingQuery(),
        gate,
        command: `deploy ${envValue} ${vaultValue} ${shaped}`,
        vault: [{ name: 'DB_PASS', value: vaultValue }],
      });
      await s.host.stop('mgr-1', { keepPeers: true });
      // 預けている間に、背景の peer が確認待ちで止まる（止まりどころは預かりに積まれる）
      release();
      await waitFor(() => false);
      await s.host.stop('mgr-1');
      const closed = s.events.find((e) => e.type === 'parked_peers_closed');
      const peers = closed?.type === 'parked_peers_closed' ? closed.peers : [];
      expect(peers[0]?.interrupted).toContain('確認待ちで止まっていた');
      const notes = s.events.flatMap((e) => (e.type === 'note' ? [e.text] : []));
      const stopNote = notes.find((text) => text.includes('止まりどころを届けられないまま閉じた'));
      expect(stopNote).toBeDefined();
      const shown = JSON.stringify([peers, notes]);
      for (const secret of [envValue, vaultValue, shaped]) expect(shown).not.toContain(secret);
      await s.client.close();
      await s.host.shutdown();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('閉じ終えた後に届いた止まりどころの note も、渡した伏せ字を通す（#4923）', async () => {
    const binding = { heldAsks: [], heldStops: [] } as unknown as ParkedPeers['binding'];
    const broker = {
      sessionList: () => [],
      backgroundTasks: () => [],
      pendingApprovals: () => [],
      closeAll: () => undefined,
    } as unknown as ParkedPeers['broker'];
    const notes: string[] = [];
    await closeParkedPeers(
      { broker, binding },
      '理由',
      (text) => notes.push(text),
      (text) => text.replaceAll('late-secret', '[伏せ字]'),
    );
    binding.collectStop?.({
      sessionId: 'peer-late',
      provider: 'codex',
      ok: true,
      text: '値は late-secret だ',
      denied: [],
      approved: [],
    });
    expect(notes.at(-1)).toContain('閉じ終えた後に届いた');
    expect(notes.at(-1)).not.toContain('late-secret');
    expect(notes.at(-1)).toContain('[伏せ字]');
  });

  it('預けた peer に背景ターンが無くても、期限で閉じたことは運ぶ（#4885）', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const s = await setupPeerCall();
      await s.approve('allow');
      await vi.waitFor(() => {
        expect(s.decisions).toHaveLength(1);
      });
      await s.host.stop('mgr-1', { keepPeers: true });
      await vi.advanceTimersByTimeAsync(PEER_PARK_TTL_MS);
      await vi.waitFor(() => {
        expect(s.events.some((e) => e.type === 'parked_peers_closed')).toBe(true);
      });
      const closed = s.events.find((e) => e.type === 'parked_peers_closed');
      const peers = closed?.type === 'parked_peers_closed' ? closed.peers : [];
      expect(peers).toHaveLength(1);
      expect(peers[0]?.interrupted).toBeUndefined();
      await s.client.close();
      await s.host.shutdown();
    } finally {
      vi.useRealTimers();
    }
  });

  it('対照: 人間・クローンの停止（印なし）では今どおり peer を閉じ、起こし直しても前の peer は無い（#4734）', async () => {
    const { s, replyText } = await idlePeerThenStop(false);
    expect(replyText).toContain('peer セッションは無い');
    await s.client.close();
    await s.host.shutdown();
  });

  it('⭐ 背景の peer が走っている担当を畳んで（keepPeers 無し・器の畳み）peer を閉じたら、途中で終わった背景ターンを誰かに見える形（note か出来事）で残す', async () => {
    // 開かないゲート: 背景ターンは走ったまま、止まりどころに来ない
    const gate = new Promise<void>(() => undefined);
    const s = await setupPeerCall([], {
      args: { run_in_background: true },
      sdk: readingQuery(),
      gate,
    });
    expect(s.firstText).toContain('背景で流し始めた');
    const peerId = /session_id: (peer-[0-9a-f]+)/.exec(s.firstText)?.[1];
    expect(peerId).toBeDefined();
    // 器の畳み（runner shutdown）は keepPeers 無しの停止で、背景の peer を閉じる
    await s.host.shutdown();
    const closed = s.events.flatMap((e) => (e.type === 'parked_peers_closed' ? [e] : []));
    expect(closed).toHaveLength(1);
    expect(closed[0]).toMatchObject({ managerId: 'mgr-1', reason: 'shutdown' });
    expect(closed[0]?.peers).toHaveLength(1);
    expect(closed[0]?.peers[0]?.id).toBe(peerId);
    expect(closed[0]?.peers[0]?.interrupted).toContain('途中で終わった');
    await s.client.close();
  });

  it('⭐ 人間・クローンの停止（keepPeers 無し）で背景の peer を閉じたら、reason=stopped で途中で終わった背景ターンを運ぶ（#6123）', async () => {
    const gate = new Promise<void>(() => undefined);
    const s = await setupPeerCall([], {
      args: { run_in_background: true },
      sdk: readingQuery(),
      gate,
    });
    await s.host.stop('mgr-1');
    const closed = s.events.flatMap((e) => (e.type === 'parked_peers_closed' ? [e] : []));
    expect(closed.map((e) => e.reason)).toEqual(['stopped']);
    expect(closed[0]?.peers[0]?.interrupted).toContain('途中で終わった');
    await s.client.close();
    await s.host.shutdown();
  });

  it('⭐ 担当のセッションが落ちて（#finish）背景の peer を閉じたら、reason=failed で途中で終わった背景ターンを運ぶ（#6123）', async () => {
    let crash = (): void => undefined;
    const crashed = new Promise<void>((resolve) => {
      crash = resolve;
    });
    const fn = vi.fn(() => {
      // eslint-disable-next-line require-yield
      async function* generate(): AsyncGenerator<never, void> {
        await crashed;
        throw new Error('SDK が落ちた（試験）');
      }
      return Object.assign(generate(), {
        close: () => undefined,
        interrupt: async () => undefined,
      }) as unknown as Query;
    });
    const sdk = { fn: fn as unknown as typeof sdkQuery, options: () => ({}), inputs: [] };
    const gate = new Promise<void>(() => undefined);
    const s = await setupPeerCall([], {
      args: { run_in_background: true },
      sdk: sdk as unknown as ReturnType<typeof readingQuery>,
      gate,
    });
    expect(s.firstText).toContain('背景で流し始めた');
    crash();
    await waitFor(() => s.events.some((e) => e.type === 'parked_peers_closed'));
    const closed = s.events.flatMap((e) => (e.type === 'parked_peers_closed' ? [e] : []));
    expect(closed.map((e) => e.reason)).toEqual(['failed']);
    expect(closed[0]?.peers[0]?.interrupted).toContain('途中で終わった');
    await s.client.close();
    await s.host.shutdown();
  });

  it('背景ターンも確認待ちも無い peer だけを閉じるときは、parked_peers_closed を出さない（畳むたびに知らせが出ないように。#6123）', async () => {
    const s = await setupPeerCall();
    await s.approve('allow');
    await waitFor(() => s.decisions.length === 1);
    await s.host.stop('mgr-1');
    expect(s.events.some((e) => e.type === 'parked_peers_closed')).toBe(false);
    await s.client.close();
    await s.host.shutdown();
  });

  it('背景の peer_run はすぐ返り、確認待ち・ターンの終わりを知らせとしてマネージャーへ入れて起こす（#4123）', async () => {
    const sdk = readingQuery();
    const s = await setupPeerCall([], { args: { run_in_background: true }, sdk });
    expect(s.first.isError).toBeUndefined();
    expect(s.firstText).toContain('背景で流し始めた');
    const notes = (): string[] => s.events.flatMap((e) => (e.type === 'note' ? [e.text] : []));
    await waitFor(() =>
      sdk.inputs.some((input) => input.includes('alteroid が自動で送った知らせ')),
    );
    expect(notes().some((text) => text.includes('確認待ちで止まった'))).toBe(true);
    const notice =
      sdk.inputs.find((input) => input.includes('alteroid が自動で送った知らせ')) ?? '';
    const approvalId = /approval_id=(appr-[0-9a-f]+)/.exec(notice)?.[1];
    expect(approvalId).toBeDefined();
    const answered = (await s.client.callTool({
      name: 'peer_approve',
      arguments: { approval_id: approvalId, decision: 'allow', run_in_background: true },
    })) as { content: { text: string }[] };
    expect(answered.content[0]?.text).toContain('背景で流し始めた');
    await waitFor(() => notes().some((text) => text.includes('ターンが終わった')));
    await waitFor(
      () =>
        sdk.inputs.filter((input) => input.includes('alteroid が自動で送った知らせ')).length === 2,
    );
    expect(sdk.inputs.at(-1)).toContain('終わった');
    expect(s.decisions).toEqual(['accept']);
    expect(s.host.list()[0]?.liveBackgroundTasks).toBe(0);
    await s.client.close();
    await s.host.shutdown();
  });

  it('背景で流れている peer は、作業者の背景処理と同じ一覧（状態の liveBackgroundTasks）に数えられる（#4123）', async () => {
    let release = (): void => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const sdk = readingQuery();
    const s = await setupPeerCall([], { args: { run_in_background: true }, sdk, gate });
    expect(s.firstText).toContain('背景で流し始めた');
    expect(s.host.list()[0]?.liveBackgroundTasks).toBe(1);
    expect(s.host.list()[0]?.liveBackgroundPeers).toBe(1);
    release();
    await waitFor(() =>
      sdk.inputs.some((input) => input.includes('alteroid が自動で送った知らせ')),
    );
    expect(s.host.list()[0]?.liveBackgroundTasks).toBe(0);
    await s.client.close();
    await s.host.shutdown();
  });

  it('マネージャーが確認待ちの間は背景の知らせを溜め、答えが出たら届ける（#4123。#1554 と同じ規則）', async () => {
    const sdk = readingQuery();
    const s = await setupPeerCall([], { sdk });
    const noticeCount = (): number =>
      sdk.inputs.filter((input) => input.includes('alteroid が自動で送った知らせ')).length;
    const escalated = (await s.client.callTool({
      name: 'peer_approve',
      arguments: { approval_id: s.approvalId, decision: 'escalate', run_in_background: true },
    })) as { content: { text: string }[] };
    expect(escalated.content[0]?.text).toContain('背景で流し始めた');
    await waitFor(() => s.asks().length > 0);
    expect(s.host.list()[0]?.status).toBe('waiting_human');
    await s.client.callTool({
      name: 'peer_run',
      arguments: { provider: 'codex', prompt: 'B', run_in_background: true },
    });
    await waitFor(() =>
      s.events.some((e) => e.type === 'note' && e.text.includes('確認待ちで止まった')),
    );
    expect(noticeCount()).toBe(0);
    expect(s.decisions).toEqual([]);
    await s.host.answer('mgr-1', {
      requestId: s.asks()[0]!.requestId,
      message: 'いいよ',
      decision: 'allow',
    });
    await waitFor(() => noticeCount() >= 2);
    expect(sdk.inputs.join('\n')).toMatch(/approval_id=appr-[0-9a-f]+/);
    expect(s.decisions).toEqual(['accept']);
    await s.client.close();
    await s.host.shutdown();
  });

  it('⭐ 確認待ちの間に溜めた背景の知らせは、keepPeers の畳みの `#settleAll` で捨てず、起こし直した担当へ届ける', async () => {
    const sdk = readingQuery();
    const s = await setupPeerCall([], { sdk });
    const noticeCount = (): number =>
      sdk.inputs.filter((input) => input.includes('alteroid が自動で送った知らせ')).length;
    await s.client.callTool({
      name: 'peer_approve',
      arguments: { approval_id: s.approvalId, decision: 'escalate', run_in_background: true },
    });
    await waitFor(() => s.asks().length > 0);
    expect(s.host.list()[0]?.status).toBe('waiting_human');
    await s.client.callTool({
      name: 'peer_run',
      arguments: { provider: 'codex', prompt: 'B', run_in_background: true },
    });
    await waitFor(() =>
      s.events.some((e) => e.type === 'note' && e.text.includes('確認待ちで止まった')),
    );
    expect(noticeCount()).toBe(0);
    // 確認が残ったまま、peer を預ける畳みで止める
    await s.host.stop('mgr-1', { keepPeers: true });
    await s.host.resume({
      managerId: 'mgr-1',
      sessionId: 'sess-resumed',
      cwd: '/work',
      request: 'やって',
    });
    await waitFor(() => noticeCount() > 0);
    expect(sdk.inputs.join('\n')).toMatch(/approval_id=appr-[0-9a-f]+/);
    await s.client.close();
    await s.host.shutdown();
  });

  it('確認はまず peer_run の応答としてマネージャーへ返り、ask は上がらない', async () => {
    const s = await setupPeerCall();
    expect(s.first.isError).toBeUndefined();
    expect(s.firstText).toContain('確認待ち');
    expect(s.firstText).toContain('commandExecution');
    expect(s.firstText).toContain('rm -rf build');
    expect(s.approvalId).toBeDefined();
    expect(s.asks()).toEqual([]);
    expect(s.decisions).toEqual([]);
    const result = await s.approve('allow');
    expect(s.decisions).toEqual(['accept']);
    expect(s.asks()).toEqual([]);
    expect(result.content[0]?.text).toContain('終わった');
    expect(result.content[0]?.text).toContain('commandExecution(manager)');
    await s.client.close();
    await s.host.shutdown();
  });

  it('escalate で出所の印つきの ask に上がり、答えが出るまで peer_approve は返らない。allow で codex へ accept が返る', async () => {
    const s = await setupPeerCall();
    const pending = s.approve('escalate');
    await waitFor(() => s.asks().length > 0);
    const ask = s.asks()[0]!;
    expect(ask.source).toEqual({ type: 'peer', provider: 'codex' });
    expect(ask.summary.startsWith('【peer: codex】')).toBe(true);
    expect(ask.summary).toContain('commandExecution');
    expect(ask.requestId.startsWith('peer:codex:')).toBe(true);
    expect(s.returned()).toBe(false);
    await s.host.answer('mgr-1', {
      requestId: ask.requestId,
      message: 'いいよ',
      decision: 'allow',
    });
    const result = await pending;
    expect(s.decisions).toEqual(['accept']);
    expect(result.content[0]?.text).toContain('終わった');
    expect(result.content[0]?.text).toContain('承認した操作が 1 件');
    expect(result.content[0]?.text).toContain('commandExecution(clone)');
    await s.client.close();
    await s.host.shutdown();
  });

  describe('確認待ちの peer が長く残ったら見える化する（#4886）', () => {
    const bash = {
      hook_event_name: 'PostToolUse',
      tool_name: 'Bash',
      tool_input: { command: 'ls' },
      tool_response: { stdout: '', stderr: '' },
    };
    async function setup() {
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(new Date('2026-10-15T00:00:00.000Z'));
      const sdk = readingQuery();
      const s = await setupPeerCall([], { sdk });
      const hook = (
        sdk.options() as {
          hooks?: {
            PostToolUse?: {
              hooks: ((i: never, id: undefined, o: { signal: AbortSignal }) => Promise<unknown>)[];
            }[];
          };
        }
      ).hooks?.PostToolUse?.[0]?.hooks[0];
      if (hook === undefined) throw new Error('PostToolUse フックが登録されていない');
      // 経緯（#7035）: かつては道具の結果（additionalContext）へ添えた。いまは runner が入力の流れでマネージャーへ 1 回知らせる
      // （synthetic の push）。担当の道具が終わった折に流れへ入った文を返す（無ければ undefined）。道具の結果には何も添わない
      const post = async (extra: Record<string, unknown> = {}): Promise<string | undefined> => {
        const before = sdk.inputs.length;
        const result = await hook({ ...bash, ...extra } as never, undefined, {
          signal: new AbortController().signal,
        });
        expect(result).toEqual({ continue: true });
        // 実時間で待たない（#2146）: 入力の流れが push を読み終えるまで、タスクの順番を数回譲るだけ
        for (let i = 0; i < 5; i += 1) await new Promise((resolve) => setTimeout(resolve, 0));
        const added = sdk.inputs.slice(before).join('\n');
        return added === '' ? undefined : added;
      };
      return { s, post };
    }

    it('10 分未満は添えず、state() には本数と待ち始めが出る', async () => {
      const { s, post } = await setup();
      try {
        expect(s.approvalId).toBeDefined();
        vi.setSystemTime(new Date('2026-10-15T00:09:59.000Z'));
        expect(await post()).toBeUndefined();
        const state = (await s.host.list()).find((x) => x.managerId === 'mgr-1');
        expect(state?.pendingPeerApprovals).toEqual({
          count: 1,
          oldestSince: '2026-10-15T00:00:00.000Z',
        });
      } finally {
        vi.useRealTimers();
        await s.client.close();
        await s.host.shutdown();
      }
    });

    it('10 分以上残ると担当へ 1 回知らせ（作業者の道具では知らせない）、間隔内は知らせず、答えたら覚えが消える', async () => {
      const { s, post } = await setup();
      try {
        vi.setSystemTime(new Date('2026-10-15T00:10:00.000Z'));
        // 作業者の道具の終わりは担当の知らせを起こさない
        expect(await post({ agent_id: 'agent-1', agent_type: 'worker' })).toBeUndefined();
        const own = await post();
        expect(own).toContain(`peer ${/session_id: (peer-[0-9a-f]+)/.exec(s.firstText)?.[1]}`);
        expect(own).toContain(`approval_id ${s.approvalId}`);
        expect(own).toContain('10 分待っている');
        expect(own).toContain('peer_approve');
        expect(own).toContain('止める指示ではない');
        expect(
          s.events.filter((e) => e.type === 'note' && e.text.includes('確認待ちの peer')),
        ).toHaveLength(1);

        vi.setSystemTime(new Date('2026-10-15T00:19:59.000Z'));
        expect(await post()).toBeUndefined();
        vi.setSystemTime(new Date('2026-10-15T00:20:00.000Z'));
        expect(await post()).toContain('20 分待っている');

        await s.approve('allow');
        expect(await post()).toBeUndefined();
        const state = (await s.host.list()).find((x) => x.managerId === 'mgr-1');
        expect(state).not.toHaveProperty('pendingPeerApprovals');
      } finally {
        vi.useRealTimers();
        await s.client.close();
        await s.host.shutdown();
      }
    });
  });

  it('マネージャーの deny なら ask を上げずに codex へ decline が返り、結果に拒否の件数が出る', async () => {
    const s = await setupPeerCall();
    const result = await s.approve('deny');
    expect(s.decisions).toEqual(['decline']);
    expect(s.asks()).toEqual([]);
    expect(result.content[0]?.text).toContain('拒否した');
    expect(result.content[0]?.text).toContain('commandExecution(manager)');
    await s.client.close();
    await s.host.shutdown();
  });

  it('peer の構えは呼び出し元のマネージャーと同じ（既定は on-request、bypassPermissions なら never。sandbox はマネージャーの Codex と同じ）', async () => {
    const byDefault = await setupPeerCall();
    expect(byDefault.starts[0]?.['approvalPolicy']).toBe('on-request');
    expect(byDefault.starts[0]?.['sandbox']).toBe('danger-full-access');
    await byDefault.approve('allow');
    await byDefault.client.close();
    await byDefault.host.shutdown();
    const bypass = await setupPeerCall([], {
      env: { ALTEROID_MANAGER_PERMISSION_MODE: 'bypassPermissions' },
    });
    expect(bypass.starts[0]?.['approvalPolicy']).toBe('never');
    await bypass.approve('allow');
    await bypass.client.close();
    await bypass.host.shutdown();
  });

  it('peer の cwd はマネージャーの作業場（<根>/mgr-<先頭8桁>）で、無ければ作り、プロンプトで場所を伝える（#4143）', async () => {
    const own = { uid: process.getuid?.() ?? 0, gid: process.getgid?.() ?? 0 };
    const s = await setupPeerCall([], { childUser: own });
    const dir = `${s.workdirRoot}/mgr-1`;
    expect(s.starts[0]?.['cwd']).toBe(dir);
    expect(statSync(dir).isDirectory()).toBe(true);
    expect(String(s.starts[0]?.['developerInstructions'])).toContain(`作業場は ${dir} である`);
    expect(String(s.starts[0]?.['developerInstructions'])).toContain(
      '共有の場所にファイルを作らないこと',
    );
    await s.approve('allow');
    await s.client.close();
    await s.host.shutdown();
  });

  it('ALTEROID_REPORT_LANGUAGE=ja なら peer（Codex）の developerInstructions の末尾にも言語の段落が入り、既定では入らない（#4977）', async () => {
    const own = { uid: process.getuid?.() ?? 0, gid: process.getgid?.() ?? 0 };
    const ja = await setupPeerCall([], { childUser: own, env: { ALTEROID_REPORT_LANGUAGE: 'ja' } });
    expect(
      String(ja.starts[0]?.['developerInstructions']).endsWith(
        `\n\n${REPORT_LANGUAGE_PROMPT_PARAGRAPH}`,
      ),
    ).toBe(true);
    await ja.approve('allow');
    await ja.client.close();
    await ja.host.shutdown();
    const byDefault = await setupPeerCall([], { childUser: own });
    expect(String(byDefault.starts[0]?.['developerInstructions'])).not.toContain(
      REPORT_LANGUAGE_PROMPT_PARAGRAPH,
    );
    await byDefault.approve('allow');
    await byDefault.client.close();
    await byDefault.host.shutdown();
  });

  it('作業場を子の uid へ渡せなければ、マネージャーの cwd のままにして note を残す（#4143）', async () => {
    if (process.getuid?.() === 0) return;
    const s = await setupPeerCall([], { childUser: { uid: 1000, gid: 1000 } });
    expect(s.starts[0]?.['cwd']).toBe('/work');
    expect(s.events.some((e) => e.type === 'note' && e.text.includes('peer の作業場'))).toBe(true);
    expect(String(s.starts[0]?.['developerInstructions'])).not.toContain('作業場は');
    await s.approve('allow');
    await s.client.close();
    await s.host.shutdown();
  });

  it('名指しのモデルは thread/start の model に届き、省けば model を渡さない（Codex の既定）', async () => {
    const named = await setupPeerCall([], {
      models: { codex: ['gpt-5.5'] },
      args: { model: 'gpt-5.5' },
    });
    expect(named.starts[0]?.['model']).toBe('gpt-5.5');
    expect(named.firstText).toContain('model: gpt-5');
    await named.approve('allow');
    await named.client.close();
    await named.host.shutdown();
    const plain = await setupPeerCall([], { models: { codex: ['gpt-5.5'] } });
    expect(plain.starts[0]).not.toHaveProperty('model');
    await plain.approve('allow');
    await plain.client.close();
    await plain.host.shutdown();
  });

  it('peer が実行したツールは、actor=peer:<managerId>:<provider> の tool_use として降りる。失敗は note（#2753・#4122）', async () => {
    const s = await setupPeerCall([
      {
        type: 'commandExecution',
        id: 'c1',
        command: 'ls -la',
        cwd: '/work',
        commandActions: [],
        status: 'completed',
        exitCode: 0,
      },
      {
        type: 'commandExecution',
        id: 'c2',
        command: 'false',
        cwd: '/work',
        commandActions: [],
        status: 'failed',
        exitCode: 1,
      },
    ]);
    await s.approve('allow');
    const toolUses = s.events.filter((e) => e.type === 'tool_use');
    expect(toolUses).toHaveLength(1);
    expect(toolUses[0]).toMatchObject({ actor: 'peer:mgr-1:codex' });
    expect(JSON.stringify(toolUses[0])).toContain('ls -la');
    const failures = s.events.filter(
      (e) => e.type === 'note' && e.text.includes('actor=peer:mgr-1:codex'),
    );
    expect(failures).toHaveLength(1);
    await s.client.close();
    await s.host.shutdown();
  });

  it('peer の 127 の失敗の note は、コマンドの先頭・cwd・出力の先頭を持ち、鍵らしい値と保管庫の値は伏せる', async () => {
    const token = 'ghp_' + 'a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8';
    const vaultValue = 'hunter2secretpassphrase';
    const s = await setupPeerCall(
      [
        {
          type: 'commandExecution',
          id: 'c127',
          command: `gh-helper --token ${token} sync`,
          cwd: '/tmp/mgr-1',
          commandActions: [],
          status: 'failed',
          exitCode: 127,
          aggregatedOutput: `/bin/bash: line 1: gh-helper: command not found (${vaultValue})\n`,
        },
      ],
      { vault: [{ name: 'SOME_VALUE', value: vaultValue }] },
    );
    await s.approve('allow');
    const notes = s.events.flatMap((e) =>
      e.type === 'note' && e.text.startsWith('tool_use_failure:') ? [e.text] : [],
    );
    expect(notes).toHaveLength(1);
    const note = notes[0]!;
    expect(note).toContain('actor=peer:mgr-1:codex');
    expect(note).toContain('error=コマンドが失敗した（終了コード 127）');
    expect(note).toContain('コマンド=gh-helper --token [REDACTED] sync');
    expect(note).toContain('cwd=/tmp/mgr-1');
    expect(note).toContain('出力=/bin/bash: line 1: gh-helper: command not found');
    expect(note).not.toContain(token);
    expect(note).not.toContain(vaultValue);
    await s.client.close();
    await s.host.shutdown();
  });

  it('peer のターンは、作業者と同じ tool_running / tool_end として降りる（ターンの開始ですぐ。#4122）', async () => {
    const s = await setupPeerCall([], {
      models: { codex: ['gpt-5.5'] },
      args: { model: 'gpt-5.5' },
    });
    const running = s.events.filter((e) => e.type === 'tool_running');
    expect(running).toHaveLength(1);
    expect(running[0]).toMatchObject({
      type: 'tool_running',
      managerId: 'mgr-1',
      actor: 'peer:mgr-1:codex',
      tool: 'peer_run',
      model: 'gpt-5.5',
    });
    expect(s.events.filter((e) => e.type === 'tool_end')).toHaveLength(0);
    await s.approve('allow');
    const ended = s.events.filter((e) => e.type === 'tool_end');
    expect(ended).toHaveLength(1);
    expect(ended[0]).toMatchObject({
      managerId: 'mgr-1',
      toolUseId: (running[0] as { toolUseId: string }).toolUseId,
    });
    await s.client.close();
    await s.host.shutdown();
  });
});
