import { writeFileSync } from 'node:fs';
import { join } from 'node:path';

import type {
  query as sdkQuery,
  HookCallback,
  Options,
  Query,
  SDKMessage,
} from '@anthropic-ai/claude-agent-sdk';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { makeTempDirSync } from '../../../vitest.tmpdir.js';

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

async function boot(managerId: string, sdk?: { fn: typeof sdkQuery }) {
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
