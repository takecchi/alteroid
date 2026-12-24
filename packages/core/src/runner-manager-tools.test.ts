import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { Options, Query, query as sdkQuery } from '@anthropic-ai/claude-agent-sdk';
import { mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';

import { makeTempDirSync } from '../../../vitest.tmpdir.js';
import { createCredentialStore } from './credentials.js';
import { withEffectiveMcpServers } from './mcp-config-file.test-support.js';
import {
  MANAGER_TOOLS_MCP_SERVER_NAME,
  OUTPUT_RECORD_TOOL_NAME,
  REPORT_ATTACH_TOOL_NAME,
  RESCUE_RESTORE_TOOL_NAME,
  type ManagerToolsSocketHost,
} from './manager-tools.js';
import { buildManagerSystemPrompt, MANAGER_OUTBOX_ONLY_LINE } from './prompt.js';
import type { RunnerEvent } from './runner-protocol.js';
import { RUNNER_CAPABILITIES, runnerEventSchema } from './runner-protocol.js';
import { createRunnerHost, type RunnerManagerToolsOptions } from './runner.js';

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

function capturingToolsHost(): ManagerToolsSocketHost & {
  factory: () => (() => McpServer) | undefined;
  tokens: string[];
  closed: () => number;
} {
  let captured: (() => McpServer) | undefined;
  const tokens: string[] = [];
  let closed = 0;
  return {
    socketPath: '/run/alteroid/manager/manager.sock',
    register: (factory) => {
      captured = factory;
      const token = `tok-${String(tokens.length + 1)}`;
      tokens.push(token);
      return token;
    },
    close: () => {
      closed += 1;
    },
    factory: () => captured,
    tokens,
    closed: () => closed,
  };
}

function hostWith(
  managerTools?: RunnerManagerToolsOptions,
  extra: Partial<Parameters<typeof createRunnerHost>[0]> = {},
): {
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
    env: {},
    credentials: createCredentialStore({
      dir: makeTempDirSync('alteroid-runner-manager-tools-cred-'),
      seed: {},
    }),
    codexHome: makeTempDirSync('alteroid-runner-manager-tools-codex-'),
    ...(managerTools === undefined ? {} : { managerTools }),
    // 既定の `/tmp/alteroid-*` は本物の runner が使うので、取り込み・預かりの経路を通っても書かせない
    outboxStagedRoot: makeTempDirSync('alteroid-runner-manager-tools-outbox-staged-'),
    rescueStagedRoot: makeTempDirSync('alteroid-runner-manager-tools-rescue-staged-'),
    ...extra,
  });
  return { host, sdk, events };
}

async function connect(server: McpServer): Promise<Client> {
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await server.connect(serverSide);
  const client = new Client({ name: 't', version: '0' });
  await client.connect(clientSide);
  return client;
}

const externalOutputs = (
  events: RunnerEvent[],
): Extract<RunnerEvent, { type: 'external_output' }>[] =>
  events.filter(
    (e): e is Extract<RunnerEvent, { type: 'external_output' }> => e.type === 'external_output',
  );

describe('runner: MCP alteroid-manager の output_record（#2987）', () => {
  // 元の名前は「…道具とプロンプトの案内を出す」（`JSON.stringify(sdk.options())` に道具名が入ることで、append の案内を見ていた）。
  // 反転（#7034）: append の案内は外した。道具が出ること（と案内が append に載らないこと）を縛る
  it('ソケットを渡せば、資格が無くても道具を出す（append に案内は載せない）', async () => {
    const tools = capturingToolsHost();
    const { host, sdk } = hostWith({ host: tools, childEntry: '/app/relay.js' });
    await host.start({ managerId: 'mgr-1', request: 'やって', cwd: '/work' });

    const servers = sdk.options().mcpServers as Record<string, unknown>;
    expect(servers[MANAGER_TOOLS_MCP_SERVER_NAME]).toEqual({
      type: 'stdio',
      command: process.execPath,
      args: ['/app/relay.js'],
      env: {
        ALTEROID_CLONE_TOOL_RELAY_SOCKET: '/run/alteroid/manager/manager.sock',
        ALTEROID_CLONE_TOOL_RELAY_TOKEN: 'tok-1',
      },
    });
    const client = await connect(tools.factory()!());
    expect((await client.listTools()).tools.map((t) => t.name)).toContain(OUTPUT_RECORD_TOOL_NAME);
    expect(String((sdk.options().systemPrompt as { append?: unknown }).append)).not.toContain(
      OUTPUT_RECORD_TOOL_NAME,
    );
    await client.close();
    await host.shutdown();
    expect(tools.closed()).toBe(1);
  });

  it('ソケットが無ければ道具もプロンプトの案内も出さない', async () => {
    const { host, sdk } = hostWith();
    await host.start({ managerId: 'mgr-1', request: 'やって', cwd: '/work' });
    expect(sdk.options().mcpServers).toBeUndefined();
    expect(JSON.stringify(sdk.options())).not.toContain(OUTPUT_RECORD_TOOL_NAME);
    await host.shutdown();
  });

  it('呼ぶと external_output を1件送り、外へは何も出さない（前後の空白は落とす）', async () => {
    const tools = capturingToolsHost();
    const { host, events } = hostWith({ host: tools, childEntry: '/app/relay.js' });
    await host.start({ managerId: 'mgr-1', request: 'やって', cwd: '/work' });
    const client = await connect(tools.factory()!());

    const result = (await client.callTool({
      name: OUTPUT_RECORD_TOOL_NAME,
      arguments: { kind: ' mail ', where: 'to: someone@example.com', summary: '見積もりを送った' },
    })) as { content: { text: string }[]; isError?: boolean };

    expect(result.isError).not.toBe(true);
    const sent = externalOutputs(events);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({
      type: 'external_output',
      managerId: 'mgr-1',
      output: { kind: 'mail', where: 'to: someone@example.com', summary: '見積もりを送った' },
    });
    // デーモンが受ける形のまま送る（旧い形だとデーモンが落とす）
    expect(runnerEventSchema.safeParse(sent[0]).success).toBe(true);
    expect(Number.isNaN(Date.parse(sent[0]!.output.at))).toBe(false);
    await client.close();
    await host.shutdown();
  });

  it('空の種別・長すぎる場所は断り、何も送らない', async () => {
    const tools = capturingToolsHost();
    const { host, events } = hostWith({ host: tools, childEntry: '/app/relay.js' });
    await host.start({ managerId: 'mgr-1', request: 'やって', cwd: '/work' });
    const client = await connect(tools.factory()!());

    for (const args of [
      { kind: '  ', where: 'https://example.com/x' },
      { kind: 'post', where: 'x'.repeat(501) },
    ]) {
      const result = (await client.callTool({
        name: OUTPUT_RECORD_TOOL_NAME,
        arguments: args,
      })) as { isError?: boolean };
      expect(result.isError).toBe(true);
    }
    expect(externalOutputs(events)).toEqual([]);
    await client.close();
    await host.shutdown();
  });

  it('rescue_restore: 呼ぶと rescue_restore_request を1件送り、結果に届く先を案内する。能力を名乗る', async () => {
    expect(RUNNER_CAPABILITIES).toContain('rescue-restore');
    const tools = capturingToolsHost();
    const { host, events } = hostWith({ host: tools, childEntry: '/app/relay.js' });
    await host.start({ managerId: 'mgr-1', request: 'やって', cwd: '/work' });
    const client = await connect(tools.factory()!());

    const result = (await client.callTool({
      name: RESCUE_RESTORE_TOOL_NAME,
      arguments: { paths: ['repo/a.txt'], from: 'mgr-old' },
    })) as { content: { text: string }[]; isError?: boolean };
    expect(result.isError).not.toBe(true);
    expect(result.content[0]!.text).toContain('/tmp/alteroid-attachments/mgr-1/');

    await client.callTool({ name: RESCUE_RESTORE_TOOL_NAME, arguments: {} });
    const sent = events.filter((e) => e.type === 'rescue_restore_request');
    expect(sent).toHaveLength(2);
    expect(sent[0]).toEqual({
      type: 'rescue_restore_request',
      managerId: 'mgr-1',
      paths: ['repo/a.txt'],
      from: 'mgr-old',
    });
    expect(sent[1]).toEqual({ type: 'rescue_restore_request', managerId: 'mgr-1' });
    expect(runnerEventSchema.safeParse(sent[0]).success).toBe(true);
    await client.close();
    await host.shutdown();
  });

  describe('report_attach（#5018）', () => {
    const appendOf = (options: Record<string, unknown>): string =>
      String((options.systemPrompt as { append?: unknown }).append);
    const toolNames = async (client: Client): Promise<string[]> =>
      (await client.listTools()).tools.map((t) => t.name);

    // 元の名前は「…道具とプロンプトの案内を出し…」（append に `report_attach` の名前と「`cp` で出し箱へ写さないこと」が載ることを縛っていた）。
    // 反転（#7034）: append の案内は外し、同じ中身は道具の説明へ寄せた。append に載らないことと、道具の説明に在ることを縛る
    it('出し箱があれば道具を出し（案内は append ではなく道具の説明）、名指しした作業場のファイルを出し箱へ写す', async () => {
      const outboxRoot = makeTempDirSync('alteroid-attach-outbox-');
      const scratchRoot = makeTempDirSync('alteroid-attach-tmp-');
      const tools = capturingToolsHost();
      const { host, sdk, events } = hostWith(
        { host: tools, childEntry: '/app/relay.js' },
        { outboxRoot, managerScratchRoot: scratchRoot },
      );
      await host.start({ managerId: 'mgr-abcd1234-xyz', request: 'やって', cwd: '/work' });
      const prompt = appendOf(sdk.options());
      expect(prompt).not.toContain(REPORT_ATTACH_TOOL_NAME);
      expect(prompt).not.toContain('成果物のファイルを報告に添える');

      const scratch = join(scratchRoot, 'mgr-abcd1234');
      mkdirSync(scratch);
      writeFileSync(join(scratch, 'out.txt'), 'hello');
      const client = await connect(tools.factory()!());
      expect(await toolNames(client)).toContain(REPORT_ATTACH_TOOL_NAME);
      const description =
        (await client.listTools()).tools.find((t) => t.name === REPORT_ATTACH_TOOL_NAME)
          ?.description ?? '';
      for (const part of [
        '絶対パスで名指し',
        '`cp` で出し箱へ写さない',
        '作業場',
        '`..` や symlink を含むパス・ハードリンク・空のファイルは断られる',
        '出し箱からは消える',
        '個数と合計には上限があり',
      ]) {
        expect(description).toContain(part);
      }

      const result = (await client.callTool({
        name: REPORT_ATTACH_TOOL_NAME,
        arguments: { paths: [join(scratch, 'out.txt'), '/etc/hosts'] },
      })) as { content: { text: string }[]; isError?: boolean };
      expect(result.isError).not.toBe(true);
      expect(result.content[0]!.text).toContain(
        `写した: ${join(scratch, 'out.txt')} → out.txt（5 バイト）`,
      );
      expect(result.content[0]!.text).toContain('断った: /etc/hosts: 作業場の外は写せない');
      expect(readdirSync(join(outboxRoot, 'mgr-abcd1234-xyz'))).toEqual(['out.txt']);
      expect(events.filter((e) => e.type === 'note')).toEqual([]);

      const refused = (await client.callTool({
        name: REPORT_ATTACH_TOOL_NAME,
        arguments: { paths: ['/etc/hosts'] },
      })) as { isError?: boolean };
      expect(refused.isError).toBe(true);
      await client.close();
      await host.shutdown();
    });

    // 元の名前は「…従来の `cp` の文のまま」（append の出し箱の文 `$ALTEROID_OUTBOX` の直下へ写すこと、を縛っていた）。#7034 で出し箱の文は外した
    it('出し箱を用意できない構成では、道具も出さず、append にも出し箱の文は載らない', async () => {
      const blocker = join(makeTempDirSync('alteroid-attach-blocker-'), 'file');
      writeFileSync(blocker, 'x');
      const tools = capturingToolsHost();
      const { host, sdk } = hostWith(
        { host: tools, childEntry: '/app/relay.js' },
        { outboxRoot: join(blocker, 'outbox') },
      );
      await host.start({ managerId: 'mgr-1', request: 'やって', cwd: '/work' });
      const prompt = appendOf(sdk.options());
      expect(prompt).not.toContain(REPORT_ATTACH_TOOL_NAME);
      expect(prompt).not.toContain('ALTEROID_OUTBOX');
      const client = await connect(tools.factory()!());
      expect(await toolNames(client)).not.toContain(REPORT_ATTACH_TOOL_NAME);
      await client.close();
      await host.shutdown();
    });

    // 出し箱は在るが道具（manager-tools）が無い構成: 報告の配達の口なので、寄せ先の道具の説明が無いこのときだけ 1 文を載せる（#7034）
    it('出し箱は在るが report_attach の道具が無い構成では、append に出し箱の 1 文だけが載る', async () => {
      const outboxRoot = makeTempDirSync('alteroid-attach-outbox-only-');
      const { host, sdk } = hostWith(undefined, { outboxRoot });
      await host.start({ managerId: 'mgr-1', request: 'やって', cwd: '/work' });
      const prompt = appendOf(sdk.options());
      expect(prompt).toContain(MANAGER_OUTBOX_ONLY_LINE);
      expect(prompt).not.toContain(REPORT_ATTACH_TOOL_NAME);
      await host.shutdown();
    });

    // 元は「プロンプトの文は reportAttach の有無で切り替わり、立てなければ従来と1文字も変わらない」。切り替える入力は #7034 で出し箱だけの構成の `outboxOnly` になった
    it('outboxOnly を立てなければ、append は出し箱・report_attach の文を持たない', () => {
      const prompt = buildManagerSystemPrompt({ managerId: 'mgr-1' });
      expect(prompt).not.toContain('ALTEROID_OUTBOX');
      expect(prompt).not.toContain(REPORT_ATTACH_TOOL_NAME);
      expect(buildManagerSystemPrompt({ managerId: 'mgr-1', outboxOnly: true })).toContain(
        MANAGER_OUTBOX_ONLY_LINE,
      );
    });
  });

  // 元の名前は「プロンプトの案内は manager-tools.ts の名前と一致し、立てなければ1文字も増えない」。案内は #7034 で append から道具の説明・MCP の instructions へ寄せた
  it('寄せ先: MCP の instructions と output_record の説明が、記録の要点（出すたびに1件・器が消えたあと辿れない・push は不要）を持つ', async () => {
    const tools = capturingToolsHost();
    const { host } = hostWith({ host: tools, childEntry: '/app/relay.js' });
    await host.start({ managerId: 'mgr-1', request: 'やって', cwd: '/work' });
    const client = await connect(tools.factory()!());
    const instructions = client.getInstructions() ?? '';
    expect(instructions).toContain(OUTPUT_RECORD_TOOL_NAME);
    expect(instructions).toContain('出すたびに');
    expect(instructions).toContain('1件ずつ');
    const description =
      (await client.listTools()).tools.find((t) => t.name === OUTPUT_RECORD_TOOL_NAME)
        ?.description ?? '';
    expect(description).toContain('出すたびに1回呼ぶ');
    expect(description).toContain('器が消えたあとにユーザーが成果の在りかを辿れない');
    expect(description).toContain('git に push したものは記録しなくてよい');
    const prompt = buildManagerSystemPrompt({ managerId: 'mgr-1' });
    expect(prompt).not.toContain(OUTPUT_RECORD_TOOL_NAME);
    expect(prompt).not.toContain(MANAGER_TOOLS_MCP_SERVER_NAME);
    await client.close();
    await host.shutdown();
  });
});
