import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import type {
  HookCallback,
  Options,
  Query,
  SDKMessage,
  query as sdkQuery,
} from '@anthropic-ai/claude-agent-sdk';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { makeTempDirSync } from '../../../vitest.tmpdir.js';

import { createRunnerHost, type RunnerHost, type RunnerHostOptions } from './runner.js';
import type { RunnerEvent } from './runner-protocol.js';

// 置き直した jsonl から始まる退避は、前の器の退避とバイト単位で一致しない（jsonb がキーの順を保たず、画像と秘密を伏せて積むため）。
// デーモンが `diverged`（誤報）にしないよう、器が置いた本文の指紋（chars・md5）を `archive` の出来事に添える。

const PROJECT_KEY = '-workspace';
const MANAGER_ID = 'mgr-abcd1234-0000';
const ENTRIES = [
  { type: 'user', message: { role: 'user', content: '検査して' } },
  { type: 'assistant', message: { role: 'assistant', content: '半分まで済んだ（絵文字😀）' } },
];

function fakeSdk() {
  const loaded: unknown[] = [];
  const sessions: Options[] = [];
  const fn = ((params: { prompt: unknown; options?: Options }) => {
    const options = params.options ?? {};
    sessions.push(options);
    async function* generate(): AsyncGenerator<SDKMessage, void> {
      if (options.resume !== undefined && options.sessionStore !== undefined) {
        loaded.push(
          await options.sessionStore.load({ projectKey: PROJECT_KEY, sessionId: options.resume }),
        );
      }
      yield {
        type: 'system',
        subtype: 'init',
        session_id: options.resume ?? 'sess-new',
        uuid: 'uuid-init',
      } as unknown as SDKMessage;
      const iterator = (params.prompt as AsyncIterable<unknown>)[Symbol.asyncIterator]();
      await iterator.next();
      await iterator.next();
    }
    return Object.assign(generate(), {
      close: () => undefined,
      interrupt: async () => undefined,
    }) as unknown as Query;
  }) as unknown as typeof sdkQuery;
  return { fn, loaded, sessions };
}

let dir: string;
let hosts: RunnerHost[] = [];
let lastRun: { host: RunnerHost; events: RunnerEvent[] } | undefined;

beforeEach(() => {
  dir = makeTempDirSync('alteroid-runner-reseed-fp-');
});

afterEach(async () => {
  await Promise.all(hosts.map((host) => host.shutdown().catch(() => undefined)));
  hosts = [];
});

function selfAsChild(home: string): Partial<RunnerHostOptions> {
  const uid = process.getuid?.();
  const gid = process.getgid?.();
  if (uid === undefined || gid === undefined) throw new Error('uid の取れない環境');
  return { childUser: { uid, gid, home } };
}

/** 材料を引かせたあと、退避を出させて、出た `archive` の出来事を返す。 */
async function resumeAndArchive(extra: Partial<RunnerHostOptions>) {
  const events: RunnerEvent[] = [];
  const { fn, loaded, sessions } = fakeSdk();
  const host = createRunnerHost({
    runnerId: 'runner-test',
    workspacePath: '/workspace',
    emit: (event) => events.push(event),
    queryFn: fn,
    env: { PATH: '/usr/bin' },
    outboxRoot: join(dir, 'outbox'),
    outboxStagedRoot: join(dir, 'outbox-staged'),
    managerScratchRoot: join(dir, 'scratch-root'),
    ...extra,
  });
  hosts.push(host);
  lastRun = { host, events };
  await host.resume({
    managerId: MANAGER_ID,
    sessionId: 'sess-old',
    cwd: '/workspace',
    request: '検査して',
    message: '続けて',
    entries: ENTRIES,
  });
  await vi.waitFor(() => {
    if (loaded.length === 0) throw new Error('材料がまだ引かれていない');
  });
  const options = sessions[0];
  const hook = options?.hooks?.PostToolUse?.[0]?.hooks?.[0] as HookCallback | undefined;
  if (hook === undefined) throw new Error('PostToolUse フックが登録されていない');
  const transcriptPath = join(dir, 'transcript.jsonl');
  writeFileSync(transcriptPath, '退避する本文\n', 'utf8');
  await hook(
    { tool_name: 'Bash', tool_input: {}, transcript_path: transcriptPath } as never,
    undefined,
    { signal: new AbortController().signal } as never,
  );
  await host.stop(MANAGER_ID);
  const archived = events.find(
    (event): event is Extract<RunnerEvent, { type: 'archive' }> => event.type === 'archive',
  );
  if (archived === undefined) throw new Error('archive の出来事が出ていない');
  return archived;
}

describe('置いた resume の材料の指紋を、退避の出来事に添える', () => {
  it('材料を置いた回（placed）は reseed に、置いたファイルの中身の chars・md5 が載る', async () => {
    const home = join(dir, 'home');
    mkdirSync(home);

    const archived = await resumeAndArchive(selfAsChild(home));

    const file = join(home, '.claude', 'projects', PROJECT_KEY, 'sess-old.jsonl');
    const content = readFileSync(file, 'utf8');
    expect(archived.reseed).toEqual({
      chars: content.length,
      md5: createHash('md5').update(content, 'utf8').digest('hex'),
    });
  });

  it('既に在った回（present）は reseed を載せない', async () => {
    const home = join(dir, 'home');
    const projectDir = join(home, '.claude', 'projects', PROJECT_KEY);
    mkdirSync(projectDir, { recursive: true });
    writeFileSync(join(projectDir, 'sess-old.jsonl'), '{"newer":true}\n');

    const archived = await resumeAndArchive(selfAsChild(home));

    expect(archived.reseed).toBeUndefined();
  });

  it('取られなかった退避の送り直し（body＋id）にも、預けた時点の reseed が載る', async () => {
    const home = join(dir, 'home');
    mkdirSync(home);
    const archived = await resumeAndArchive(selfAsChild(home));
    const { host, events } = lastRun!;
    await host.shutdown();
    expect(host.inlineUnpickedArchives()).toBe(1);
    const inlined = events.find(
      (event): event is Extract<RunnerEvent, { type: 'archive' }> =>
        event.type === 'archive' && event.body !== undefined,
    );
    expect(inlined?.id).toBe(archived.ref?.id);
    expect(archived.reseed).toBeDefined();
    expect(inlined?.reseed).toEqual(archived.reseed);
  });

  it('SDK の一時ディレクトリへ落ちる回（材料を SDK に返す）も、同じ形の指紋を載せる', async () => {
    const archived = await resumeAndArchive({});

    const body = ENTRIES.map((entry) => `${JSON.stringify(entry)}\n`).join('');
    expect(archived.reseed).toEqual({
      chars: body.length,
      md5: createHash('md5').update(body, 'utf8').digest('hex'),
    });
  });
});
