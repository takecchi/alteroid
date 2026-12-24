import type { Options, Query, SDKMessage, query as sdkQuery } from '@anthropic-ai/claude-agent-sdk';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { makeTempDirSync } from '../../../vitest.tmpdir.js';

import { BASH_ENV_GUARD_ENV } from './bash-env-guard.js';
import { buildManagerSystemPrompt } from './prompt.js';
import { createRunnerHost, type RunnerHost } from './runner.js';

// 歯の状態を、セッションを起こす時点の実効の値で担当のプロンプトへ渡す（#5017）。
// 経緯（#7035）: 形の歯・待ちの歯の節と、プロファイルで形の歯を on にする経路は、歯をコードごと外したので縛りも消した。

function fakeSdk(): { fn: typeof sdkQuery; started: Options[] } {
  const started: Options[] = [];
  const fn = ((params: { prompt: unknown; options?: Options }) => {
    started.push(params.options ?? {});
    let finish: (() => void) | null = null;
    async function* generate(): AsyncGenerator<SDKMessage, void> {
      yield {
        type: 'system',
        subtype: 'init',
        session_id: `sess-${String(started.length)}`,
        uuid: `uuid-init-${String(started.length)}`,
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
  return { fn, started };
}

let hosts: RunnerHost[] = [];

afterEach(async () => {
  await Promise.all(hosts.map((host) => host.shutdown().catch(() => undefined)));
  hosts = [];
});

async function open(env: NodeJS.ProcessEnv): Promise<Options> {
  const { fn, started } = fakeSdk();
  const dir = makeTempDirSync('alteroid-runner-bash-guards-prompt-');
  const host = createRunnerHost({
    runnerId: 'runner-test',
    workspacePath: dir,
    emit: () => undefined,
    queryFn: fn,
    env: { PATH: '/usr/bin', ...env },
  });
  hosts.push(host);
  await host.start({ managerId: 'mgr-1', request: '走る', cwd: dir });
  await vi.waitFor(() => {
    if (started.length < 1) throw new Error('セッションがまだ開いていない');
  });
  return started[0]!;
}

const appendOf = (options: Options): string =>
  String((options.systemPrompt as { append?: unknown }).append);

// 環境変数の値を出す形の歯（#6864）は既定で on なので、既定の期待値には `env: true` が入る（閉じたケースだけ env も省く）
const managerPrompt = (bashGuards: { env?: boolean }): string =>
  buildManagerSystemPrompt({
    managerId: 'mgr-1',
    // manager-tools を渡さない器で、出し箱だけが在る構成なので、出し箱の 1 文が載る（#7034）
    outboxOnly: true,
    bashGuards,
  });

describe('歯が断る形を担当のプロンプトへ渡す（#5017・#7035）', () => {
  it('既定では、環境変数の歯の節だけが載る（形の歯・待ちの歯・分類器の節は無い）', async () => {
    const options = await open({});
    expect(appendOf(options)).toBe(managerPrompt({ env: true }));
    expect(appendOf(options)).not.toContain('# この器で断られる Bash の形');
    expect(appendOf(options)).not.toContain('# この器で断られる Bash の待ちの形');
    expect(appendOf(options)).not.toContain('# 分類器に止められやすい Bash の形');
  });

  it('環境変数の歯を閉じると、歯の節は 1 つも載らない', async () => {
    const options = await open({ [BASH_ENV_GUARD_ENV]: 'off' });
    expect(appendOf(options)).toBe(managerPrompt({}));
    expect(appendOf(options)).not.toContain('この器で断られる');
  });

  it('外した歯の環境変数（ALTEROID_BASH_GUARD・ALTEROID_BASH_SHAPE_GUARD）は無視され、節も増えない', async () => {
    const options = await open({ ALTEROID_BASH_GUARD: 'deny', ALTEROID_BASH_SHAPE_GUARD: 'on' });
    expect(appendOf(options)).toBe(managerPrompt({ env: true }));
  });
});
