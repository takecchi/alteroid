import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';

import type { Options, Query, SDKMessage, query as sdkQuery } from '@anthropic-ai/claude-agent-sdk';
import { createRunnerHost, type RunnerHost, type RunnerResumeCommand } from '@alteroid/core';
import { createRunnerApp, createRunnerHttpServer, Outbox } from '@alteroid/runner';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { makeTempDir } from '../../../vitest.tmpdir.js';
import { runnerAppDefaults } from './runner-app-defaults.test-support.js';
import { createHttpRunner } from './runner-client.js';

// 長く続いた委譲の resume は主の生ログ（予算が無い）を全件本文に載せる。本文が文字列の上限（5 億字余り）を超えると、runner は
// `Malformed JSON in request body` の 400 で断り、その委譲は二度と resume できなかった（2026-11-30。5.45 億字で再現）。
// 受け口を通っても、子の uid で生ログを置く経路が全件を1本に join していたので、同じ上限で落ちた。

const TOKEN = 'test-runner-token';
const TOKEN_SHA256 = createHash('sha256').update(TOKEN, 'utf8').digest('hex');
const PROJECT_KEY = '-workspace';
const SESSION_ID = 'sess-huge';

// 本物の SDK と同じく、resume のときは CLI を起こす前に材料を1回だけ引く（子の uid の構成では、その間に runner が生ログを置く）
function fakeSdk(loaded: unknown[]): typeof sdkQuery {
  return ((params: { prompt: unknown; options?: Options }) => {
    const options = params.options ?? {};
    let finish: (() => void) | null = null;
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
}

const closers: (() => Promise<void>)[] = [];
afterEach(async () => {
  while (closers.length > 0) await closers.pop()?.();
});

/** デーモンの `HttpRunner` → 本物の runner の HTTP サーバ（node:http）。子は自分の uid に見立てる（chown が自分の uid へなら通るため）。 */
async function rig(resumeBodyMaxStringChars?: number) {
  const workspace = await makeTempDir('resume-huge-ws-');
  const home = await makeTempDir('resume-huge-home-');
  await mkdir(home, { recursive: true });
  const uid = process.getuid?.();
  const gid = process.getgid?.();
  if (uid === undefined || gid === undefined) throw new Error('uid の取れない環境');
  const loaded: unknown[] = [];
  const host: RunnerHost = createRunnerHost({
    runnerId: 'runner-huge',
    workspacePath: workspace,
    emit: () => undefined,
    queryFn: fakeSdk(loaded),
    env: { PATH: '/usr/bin' },
    attachmentsRoot: await makeTempDir('resume-huge-att-'),
    scratchSweep: false,
    childUser: { uid, gid, home },
  });
  closers.push(() => host.shutdown());
  const app = createRunnerApp({
    host,
    outbox: new Outbox(),
    tokenSha256: TOKEN_SHA256,
    ...runnerAppDefaults(),
    ...(resumeBodyMaxStringChars === undefined ? {} : { resumeBodyMaxStringChars }),
  });
  const server = createRunnerHttpServer(app.fetch);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  closers.push(
    () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  );
  const { port } = server.address() as AddressInfo;
  const client = await createHttpRunner({ baseUrl: `http://127.0.0.1:${port}`, token: TOKEN });
  closers.push(async () => client.close?.());
  const seedFile = join(home, '.claude', 'projects', PROJECT_KEY, `${SESSION_ID}.jsonl`);
  return { client, workspace, loaded, seedFile };
}

function command(workspace: string, entries: unknown[]): RunnerResumeCommand {
  return {
    managerId: 'mgr-huge',
    sessionId: SESSION_ID,
    cwd: workspace,
    request: '元の依頼',
    message: '短い1文',
    entries,
  };
}

/** SDK と同じ形（1件ずつ JSON・改行区切り）の jsonl の sha256 と字数。1本の文字列にしない（上限を超える大きさでも測れるように）。 */
function expectedJsonl(entries: readonly unknown[]): { sha256: string; chars: number } {
  const hash = createHash('sha256');
  let chars = 0;
  for (const entry of entries) {
    const line = `${JSON.stringify(entry)}\n`;
    hash.update(line, 'utf8');
    chars += line.length;
  }
  return { sha256: hash.digest('hex'), chars };
}

async function sha256OfFile(path: string): Promise<string> {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk as Buffer);
  return hash.digest('hex');
}

/** 多バイト文字・逃がす字・入れ子を混ぜた生ログ。`text` を共有して、件数と大きさを安く作る。 */
function entriesOf(count: number, text: string): unknown[] {
  return Array.from({ length: count }, (_, index) => ({
    type: index % 2 === 0 ? 'user' : 'assistant',
    uuid: `u-${String(index)}`,
    parentUuid: index === 0 ? null : `u-${String(index - 1)}`,
    message: { role: 'user', content: [{ type: 'text', text }] },
    note: '続き🙂 "引用" \\ } ] ,',
  }));
}

async function resumeAndCheck(maxStringChars: number | undefined, entries: unknown[]) {
  const { client, workspace, loaded, seedFile } = await rig(maxStringChars);
  const expected = expectedJsonl(entries);
  const limit = maxStringChars ?? (await import('node:buffer')).constants.MAX_STRING_LENGTH;
  // 前提: 本文は1本の文字列の上限を超えている（超えていなければ、この試験は今までの道しか通らない）
  expect(expected.chars).toBeGreaterThan(limit);

  const resumed = await client.resume(command(workspace, entries));

  expect(resumed.cwd).toBe(workspace);
  await vi.waitFor(
    () => {
      if (loaded.length === 0) throw new Error('材料がまだ引かれていない');
    },
    { timeout: 120_000 },
  );
  // 子の uid の構成では、runner が置いて SDK には材料を返さない（置けなかった回は SDK の一時ディレクトリへ落ちて材料が返る）。
  // 材料そのものを比べない: 落ちた回に数億字の差分が出力へ流れるため
  expect(loaded[0] === null ? '置いた' : 'runner が置けず、SDK へ材料を返した').toBe('置いた');
  expect(await sha256OfFile(seedFile)).toBe(expected.sha256);
}

describe('文字列の上限を超える resume の本文を、runner が読んで、子の uid の経路で生ログを元のまま置く', () => {
  it('上限を小さく差し替えた runner へ、上限を超える本文（多バイト文字を含む生ログ）を送ると resume が通り、置いた jsonl は元と同じ', async () => {
    await resumeAndCheck(64 * 1024, entriesOf(200, `本文${'あ🙂x'.repeat(300)}`));
  });

  it('対照: 同じ本文は、上限を差し替えない runner でも通る（1本で読む今までの道）', async () => {
    const entries = entriesOf(200, `本文${'あ🙂x'.repeat(300)}`);
    const { client, workspace, loaded, seedFile } = await rig();
    await client.resume(command(workspace, entries));
    await vi.waitFor(() => {
      if (loaded.length === 0) throw new Error('材料がまだ引かれていない');
    });
    expect(await sha256OfFile(seedFile)).toBe(expectedJsonl(entries).sha256);
  });

  it('上限を超える1件の値は、原因（大きさと上限）を言って 400 で断る（`Malformed JSON` にしない）', async () => {
    const { client, workspace } = await rig(64 * 1024);
    const entries = [{ type: 'user', text: 'x'.repeat(128 * 1024) }];
    await expect(client.resume(command(workspace, entries))).rejects.toThrow(
      /\(400\).*JSON として読めなかった.*文字列1本の上限（65536 字）を超えている/,
    );
    await expect(client.resume(command(workspace, entries))).rejects.not.toThrow(/Malformed JSON/);
  });

  // 本物の上限（V8 の 536,870,888 字）を超える本文。報告と同じ 5.45 億字を送る。メモリを数 GB 使うので、CI では流さない
  // （上の試験が、差し替えた上限で同じ道を縛っている）。手元で流すときは `ALTEROID_TEST_RESUME_OVER_V8_LIMIT=1` を置く
  it.runIf(process.env.ALTEROID_TEST_RESUME_OVER_V8_LIMIT === '1')(
    '本物の上限を超える本文（5.45 億字）でも resume が通り、置いた jsonl は元と同じ',
    async () => {
      await resumeAndCheck(undefined, entriesOf(520, 'x'.repeat(1024 * 1024)));
    },
    600_000,
  );
});
