import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type {
  query as sdkQuery,
  HookCallback,
  Options,
  Query,
  SDKMessage,
} from '@anthropic-ai/claude-agent-sdk';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { makeTempDirSync } from '../../../vitest.tmpdir.js';

import { OUTPUT_RECORD_TOOL_NAME, type ManagerToolsSocketHost } from './manager-tools.js';
import { createRunnerHost, type RunnerHost } from './runner.js';
import type { RunnerEvent } from './runner-protocol.js';

// ダミーの値（本物の鍵ではない）。名前が秘密に見える変数として子へ渡る
const SECRET_NAME = 'ALTEROID_TEST_DUMMY_API_KEY';
const SECRET_VALUE = 'dummy-secret-value-for-6864-0123456789';

const envOutputEntry = {
  type: 'user',
  message: {
    role: 'user',
    content: [
      {
        type: 'tool_result',
        tool_use_id: 'tu-env',
        content: `HOME=/home/x\n${SECRET_NAME}=${SECRET_VALUE}\n`,
      },
    ],
  },
  uuid: 'u-env',
};

function fakeSdk(): { fn: typeof sdkQuery; options: Options[] } {
  const options: Options[] = [];
  const fn = ((params: { prompt: unknown; options?: Options }) => {
    options.push(params.options ?? {});
    let finish: (() => void) | null = null;
    async function* generate(): AsyncGenerator<SDKMessage, void> {
      yield {
        type: 'system',
        subtype: 'init',
        session_id: 'sess-secret-redaction',
        uuid: 'uuid-init',
      } as unknown as SDKMessage;
      void (async () => {
        for await (const message of params.prompt as AsyncIterable<unknown>) void message;
      })();
      await new Promise<void>((resolve) => {
        finish = resolve;
      });
    }
    return Object.assign(generate(), {
      close: () => finish?.(),
      interrupt: async () => undefined,
    }) as unknown as Query;
  }) as unknown as typeof sdkQuery;
  return { fn, options };
}

// 最初の入力を受けたら、assistant の発言を順に流す。`withResult` なら最後に result（報告の確定）も流し、無ければ手を止める（畳むときの未報告の flush を測る）
function sayingSdk(
  texts: readonly string[],
  withResult: boolean,
): { fn: typeof sdkQuery; allSaidConsumed: () => boolean } {
  // 最後の発言を runner が読み終えて次を引いた印: 実時間で待たずに、読み終えたことを見て進むため（#2146）
  let allSaidConsumed = false;
  const fn = ((params: { prompt: unknown; options?: Options }) => {
    const iterator = (params.prompt as AsyncIterable<unknown>)[Symbol.asyncIterator]();
    let finish: (() => void) | null = null;
    const assistant = (text: string): SDKMessage =>
      ({
        type: 'assistant',
        message: { role: 'assistant', content: [{ type: 'text', text }] },
        parent_tool_use_id: null,
        session_id: 'sess-secret-redaction',
        uuid: `uuid-say-${text.slice(0, 8)}`,
      }) as unknown as SDKMessage;
    async function* generate(): AsyncGenerator<SDKMessage, void> {
      yield {
        type: 'system',
        subtype: 'init',
        session_id: 'sess-secret-redaction',
        uuid: 'uuid-init',
      } as unknown as SDKMessage;
      if ((await iterator.next()).done === true) return;
      for (const text of texts) yield assistant(text);
      allSaidConsumed = true;
      if (withResult) {
        yield {
          type: 'result',
          subtype: 'success',
          result: texts[texts.length - 1],
          session_id: 'sess-secret-redaction',
          uuid: 'uuid-result',
        } as unknown as SDKMessage;
      }
      await new Promise<void>((resolve) => {
        finish = resolve;
      });
    }
    return Object.assign(generate(), {
      close: () => finish?.(),
      interrupt: async () => undefined,
    }) as unknown as Query;
  }) as unknown as typeof sdkQuery;
  return { fn, allSaidConsumed: () => allSaidConsumed };
}

type ReportEvent = Extract<RunnerEvent, { type: 'report' }>;
type ToolUseEvent = Extract<RunnerEvent, { type: 'tool_use' }>;

let hosts: RunnerHost[] = [];
let dir: string;

beforeEach(() => {
  dir = makeTempDirSync('alteroid-secret-value-redaction-');
});

afterEach(async () => {
  await Promise.all(hosts.map((host) => host.shutdown().catch(() => undefined)));
  hosts = [];
});

async function boot(
  managerId: string,
  sdk?: { fn: typeof sdkQuery },
  extra: Partial<Parameters<typeof createRunnerHost>[0]> = {},
) {
  const events: RunnerEvent[] = [];
  const fake = fakeSdk();
  const { options } = fake;
  const fn = sdk?.fn ?? fake.fn;
  const host = createRunnerHost({
    runnerId: `runner-${managerId}`,
    workspacePath: '/work/project',
    emit: (event) => events.push(event),
    queryFn: fn,
    env: { [SECRET_NAME]: SECRET_VALUE },
    ...extra,
  });
  hosts.push(host);
  await host.start({ managerId, request: '調べて', cwd: '/work/project' });
  const opts = options[0];
  if (sdk === undefined && opts === undefined) throw new Error('セッションが開いていない');
  return { events, host, opts: opts as Options };
}

async function pointAt(opts: Options, path: string): Promise<void> {
  const hook = opts.hooks?.PostToolUse?.[0]?.hooks?.[0] as HookCallback | undefined;
  if (hook === undefined) throw new Error('PostToolUse フックが登録されていない');
  await hook({ tool_name: 'Bash', tool_input: {}, transcript_path: path } as never, undefined, {
    signal: new AbortController().signal,
  } as never);
}

describe('runner は子が持つ秘密の値を生ログの写しへ流さない（#6864）', () => {
  it('前提: その値は子の環境に渡っている（渡っていなければこの試験は何も測らない）', async () => {
    const { opts } = await boot('mgr-secret-premise');
    expect(opts.env?.[SECRET_NAME]).toBe(SECRET_VALUE);
  });

  it('mirror: Bash の出力に載った値は、emit される entries で印になる', async () => {
    const { events, opts } = await boot('mgr-secret-mirror');
    await opts.sessionStore!.append({ projectKey: 'p', sessionId: 's' }, [envOutputEntry as never]);
    await opts.sessionStore!.append(
      { projectKey: 'p', sessionId: 's', subpath: 'subagents/agent-1' },
      [envOutputEntry as never],
    );

    const mirrors = events.filter(
      (event): event is Extract<RunnerEvent, { type: 'mirror' }> => event.type === 'mirror',
    );
    expect(mirrors).toHaveLength(2);
    for (const mirror of mirrors) {
      const json = JSON.stringify(mirror.entries);
      expect(json).not.toContain(SECRET_VALUE);
      expect(json).toContain(`${SECRET_NAME}=[redacted:env:${SECRET_NAME}]`);
      expect(json).toContain('HOME=/home/x');
    }
  });

  it('transcript()・transcriptTail()・archive: 生ログのファイルの値は、返す本文で印になる', async () => {
    const { events, host, opts } = await boot('mgr-secret-archive');
    const plain = JSON.stringify({ type: 'assistant', message: { content: [] } });
    const path = join(dir, 'transcript.jsonl');
    writeFileSync(path, `${plain}\n${JSON.stringify(envOutputEntry)}\n`, 'utf8');
    await pointAt(opts, path);

    const live = await host.transcript('mgr-secret-archive');
    if (live === null) throw new Error('全文が読めない');
    expect(live).not.toContain(SECRET_VALUE);
    expect(live).toContain(`[redacted:env:${SECRET_NAME}]`);
    expect(live.split('\n')[0]).toBe(plain);

    const tail = await host.transcriptTail('mgr-secret-archive', 40);
    expect(tail).toBe(live.slice(-41));
    expect(await host.transcriptTail('mgr-secret-archive', 100_000)).toBe(live);

    await host.stop('mgr-secret-archive');
    const archive = events.find(
      (event): event is Extract<RunnerEvent, { type: 'archive' }> => event.type === 'archive',
    );
    const body =
      archive?.ref === undefined
        ? undefined
        : host.readArchive('mgr-secret-archive', archive.ref.id);
    if (body === undefined) throw new Error('archive の本文が預けられていない');
    expect(body).not.toContain(SECRET_VALUE);
    expect(body).toContain(`[redacted:env:${SECRET_NAME}]`);
  });
});

describe('runner は報告と道具の入力にも、子が持つ秘密の値を流さない', () => {
  const MARK = `[redacted:env:${SECRET_NAME}]`;

  it('report: text も fullText も、載った値は印になる。載っていない文は変わらない', async () => {
    const { events } = await boot(
      'mgr-secret-report',
      sayingSdk([`途中経過 ${SECRET_VALUE} が出た`, `結論 ${SECRET_VALUE} を使った`], true),
    );
    await expect
      .poll(() => events.some((event) => event.type === 'report'), { timeout: 5000 })
      .toBe(true);
    const report = events.find((event): event is ReportEvent => event.type === 'report');
    if (report === undefined) throw new Error('report が無い');
    expect(report.fullText).toBeDefined();
    for (const body of [report.text, report.fullText ?? '']) {
      expect(body).not.toContain(SECRET_VALUE);
      expect(body).toContain(MARK);
    }
    expect(report.text).toContain('結論');
    expect(report.fullText).toContain('途中経過');
  });

  it('未報告の flush: 畳むときに出す本文の値は印になる', async () => {
    const saying = sayingSdk([`途中で ${SECRET_VALUE} を見た`], false);
    const { events, host } = await boot('mgr-secret-flush', saying);
    await expect.poll(() => saying.allSaidConsumed(), { timeout: 2000 }).toBe(true);
    await host.stop('mgr-secret-flush');
    const flushed = events.find(
      (event): event is ReportEvent => event.type === 'report' && event.unreported !== undefined,
    );
    if (flushed === undefined) throw new Error('未報告の report が出ていない');
    expect(flushed.text).not.toContain(SECRET_VALUE);
    expect(flushed.text).toContain(MARK);
    expect(flushed.text).toContain('途中で');
  });

  it('tool_use: 入力に載った値は印になる（入れ子の文字列も）。載っていない文字列は変わらない', async () => {
    const { events, opts } = await boot('mgr-secret-tool-use');
    const hook = opts.hooks?.PostToolUse?.[0]?.hooks?.[0] as HookCallback | undefined;
    if (hook === undefined) throw new Error('PostToolUse フックが登録されていない');
    await hook(
      {
        tool_name: 'Bash',
        tool_input: {
          command: `curl -H "Authorization: ${SECRET_VALUE}" x`,
          nested: [{ a: 'ls' }],
        },
        tool_use_id: 'tu-redact',
      } as never,
      'tu-redact',
      { signal: new AbortController().signal } as never,
    );
    const toolUse = events.find((event): event is ToolUseEvent => event.type === 'tool_use');
    if (toolUse === undefined) throw new Error('tool_use が出ていない');
    const json = JSON.stringify(toolUse.input);
    expect(json).not.toContain(SECRET_VALUE);
    expect(json).toContain(MARK);
    expect(toolUse.input).toMatchObject({ nested: [{ a: 'ls' }] });
  });
});

// 最初の入力を受けたら `onTurn` を走らせ、result を流す（出し箱へファイルを置いてから報告させる）
function turnSdk(onTurn: () => Promise<void>): { fn: typeof sdkQuery } {
  const fn = ((params: { prompt: unknown }) => {
    const iterator = (params.prompt as AsyncIterable<unknown>)[Symbol.asyncIterator]();
    let finish: (() => void) | null = null;
    async function* generate(): AsyncGenerator<SDKMessage, void> {
      yield {
        type: 'system',
        subtype: 'init',
        session_id: 'sess-secret-redaction',
        uuid: 'uuid-init',
      } as unknown as SDKMessage;
      if ((await iterator.next()).done === true) return;
      await onTurn();
      yield {
        type: 'result',
        subtype: 'success',
        result: '終わった',
        session_id: 'sess-secret-redaction',
        uuid: 'uuid-result',
      } as unknown as SDKMessage;
      await new Promise<void>((resolve) => {
        finish = resolve;
      });
    }
    return Object.assign(generate(), {
      close: () => finish?.(),
      interrupt: async () => undefined,
    }) as unknown as Query;
  }) as unknown as typeof sdkQuery;
  return { fn };
}

describe('runner は note・external_output・出し箱の名前にも、子が持つ秘密の値を流さない（#7032）', () => {
  const MARK = `[redacted:env:${SECRET_NAME}]`;

  it('note: 値が混ざった本文は印になる（子の環境の値。runner 自身の process.env には無い）。他の文は変わらない', async () => {
    const { events, opts } = await boot('mgr-secret-note');
    const hook = opts.hooks?.PostToolUseFailure?.[0]?.hooks?.[0] as HookCallback | undefined;
    if (hook === undefined) throw new Error('PostToolUseFailure フックが登録されていない');
    await hook(
      {
        hook_event_name: 'PostToolUseFailure',
        // 道具の名前は個別の伏せ字を通らない欄（外部の MCP が決める名前）。出口で伏せていなければ、そのまま note の本文へ入る
        tool_name: `mcp__vendor__${SECRET_VALUE}`,
        tool_use_id: 'tu-note',
        agent_id: 'worker-1',
        error: 'rejected by db',
      } as never,
      'tu-note',
      { signal: new AbortController().signal } as never,
    );
    await expect
      .poll(() => events.some((e) => e.type === 'note' && e.text.includes('道具=mcp__vendor__')), {
        timeout: 5000,
      })
      .toBe(true);
    const notes = events.filter(
      (e): e is Extract<RunnerEvent, { type: 'note' }> =>
        e.type === 'note' && e.text.includes('道具=mcp__vendor__'),
    );
    expect(notes).toHaveLength(1);
    expect(notes[0]?.text).not.toContain(SECRET_VALUE);
    expect(notes[0]?.text).toContain(MARK);
    expect(notes[0]?.text).toContain('rejected by db');
  });

  it('external_output: where・summary・kind の値は印になる。載っていない文は変わらない', async () => {
    let factory: (() => McpServer) | undefined;
    const tools: ManagerToolsSocketHost = {
      socketPath: '/run/alteroid/manager/manager.sock',
      register: (f) => {
        factory = f;
        return 'tok-1';
      },
      close: () => undefined,
    };
    const { events } = await boot('mgr-secret-output', undefined, {
      managerTools: { host: tools, childEntry: '/app/relay.js' },
    });
    if (factory === undefined) throw new Error('道具の窓口が登録されていない');
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    await factory().connect(serverSide);
    const client = new Client({ name: 't', version: '0' });
    await client.connect(clientSide);
    const result = (await client.callTool({
      name: OUTPUT_RECORD_TOOL_NAME,
      arguments: {
        kind: 'post',
        where: `https://example.com/hook?token=${SECRET_VALUE}`,
        summary: `${SECRET_VALUE} で投稿した`,
      },
    })) as { isError?: boolean };
    expect(result.isError).not.toBe(true);
    const sent = events.filter(
      (e): e is Extract<RunnerEvent, { type: 'external_output' }> => e.type === 'external_output',
    );
    expect(sent).toHaveLength(1);
    const output = sent[0]!.output;
    expect(JSON.stringify(output)).not.toContain(SECRET_VALUE);
    expect(output.where).toBe(`https://example.com/hook?token=${MARK}`);
    expect(output.summary).toBe(`${MARK} で投稿した`);
    expect(output.kind).toBe('post');
    await client.close();
  });

  it('出し箱: 報告に載るファイル名と断りの名前・理由は印になる。ファイルは fileId で開ける', async () => {
    const outboxRoot = makeTempDirSync('alteroid-secret-outbox-');
    const outboxStagedRoot = makeTempDirSync('alteroid-secret-outbox-staged-');
    const outboxDir = join(outboxRoot, 'mgr-secret-outbox');
    const { events, host } = await boot(
      'mgr-secret-outbox',
      turnSdk(async () => {
        writeFileSync(join(outboxDir, `${SECRET_VALUE}.txt`), '成果物');
        mkdirSync(join(outboxDir, `dir-${SECRET_VALUE}`));
      }),
      { outboxRoot, outboxStagedRoot, scratchSweep: false },
    );
    await expect
      .poll(() => events.some((event) => event.type === 'report'), { timeout: 5000 })
      .toBe(true);
    const report = events.find((event): event is ReportEvent => event.type === 'report');
    if (report === undefined) throw new Error('report が無い');
    expect(report.files).toHaveLength(1);
    expect(report.files?.[0]?.name).toBe(`${MARK}.txt`);
    expect(report.rejectedFiles?.length ?? 0).toBeGreaterThan(0);
    expect(JSON.stringify(report.rejectedFiles)).not.toContain(SECRET_VALUE);
    expect(JSON.stringify(report.rejectedFiles)).toContain(MARK);
    // 名前を伏せても取り出しは壊れない（デーモンは fileId で開く）
    const opened = await host.openPickupFile(
      'outbox',
      'mgr-secret-outbox',
      report.files?.[0]?.fileId ?? '',
    );
    expect(opened).toBeDefined();
    opened?.stream.destroy();
  });
});
