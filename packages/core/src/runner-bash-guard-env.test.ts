import type {
  HookJSONOutput,
  Options,
  Query,
  SDKMessage,
  query as sdkQuery,
} from '@anthropic-ai/claude-agent-sdk';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { makeTempDirSync } from '../../../vitest.tmpdir.js';

import { BASH_ENV_GUARD_ENV } from './bash-env-guard.js';
import { createRunnerHost, type RunnerHost } from './runner.js';
import type { RunnerEvent } from './runner-protocol.js';

function fakeRunnerSdk(): { fn: typeof sdkQuery; started: { options: Options }[] } {
  const started: { options: Options }[] = [];
  const fn = ((input: { options: Options }) => {
    started.push({ options: input.options });
    let finish: (() => void) | undefined;
    async function* generate(): AsyncGenerator<SDKMessage, void> {
      yield {
        type: 'system',
        subtype: 'init',
        session_id: `sess-${started.length}`,
        uuid: `uuid-${started.length}`,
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

async function firePreToolUse(
  options: Options,
  input: Record<string, unknown>,
): Promise<HookJSONOutput> {
  const hook = options.hooks?.PreToolUse?.[0]?.hooks?.[0];
  if (hook === undefined) throw new Error('PreToolUse フックが登録されていない');
  return hook(input as never, undefined, { signal: new AbortController().signal });
}

function bash(command: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    hook_event_name: 'PreToolUse',
    tool_use_id: 'tu-1',
    tool_name: 'Bash',
    tool_input: { command },
    ...extra,
  };
}

let dir: string;
let host: RunnerHost | undefined;

beforeEach(() => {
  dir = makeTempDirSync('alteroid-runner-bash-guard-env-');
});

afterEach(async () => {
  await host?.shutdown().catch(() => undefined);
});

async function startSession(
  env: NodeJS.ProcessEnv,
): Promise<{ options: Options; events: RunnerEvent[] }> {
  const events: RunnerEvent[] = [];
  const { fn, started } = fakeRunnerSdk();
  host = createRunnerHost({
    runnerId: 'runner-test',
    workspacePath: dir,
    emit: (event) => events.push(event),
    queryFn: fn,
    env,
  });
  await host.start({ managerId: 'mgr-1', request: '走る', cwd: dir });
  const options = started[0]?.options;
  if (options === undefined) throw new Error('セッションが開いていない');
  return { options, events };
}

function decisionOf(result: HookJSONOutput): unknown {
  return (result as { hookSpecificOutput?: Record<string, unknown> }).hookSpecificOutput
    ?.permissionDecision;
}

function notes(events: readonly RunnerEvent[]): string[] {
  return events.flatMap((event) => (event.type === 'note' ? [event.text] : []));
}

describe('runner の PreToolUse: 環境変数の値を出す Bash を断る（#6864）', () => {
  it('既定で、作業者の `env` を deny にし、note に形と actor を残す', async () => {
    const { options, events } = await startSession({});
    const result = await firePreToolUse(
      options,
      bash('env', { agent_id: 'agent-1', agent_type: 'worker' }),
    );
    expect(decisionOf(result)).toBe('deny');
    expect(
      String(
        (result as { hookSpecificOutput?: Record<string, unknown> }).hookSpecificOutput
          ?.permissionDecisionReason,
      ),
    ).toContain('compgen -e');
    const note = notes(events).find((t) => t.includes('形=env'));
    expect(note).toContain('Bash の呼び出しを弾いた');
    expect(note).toContain('worker:mgr-1:worker');
  });

  it('マネージャー自身の `printenv` も deny', async () => {
    const { options } = await startSession({});
    expect(decisionOf(await firePreToolUse(options, bash('printenv')))).toBe('deny');
  });

  // 経緯（#7035）: ここに「`ALTEROID_BASH_GUARD=off` でも deny（待ちの歯とは切り離してある）」があった。待ちの歯と
  // `ALTEROID_BASH_GUARD` を外したので、切り離しを縛る必要が無くなり、`/proc/<pid>/environ` を読む形の deny だけを残した。
  it('`/proc/<pid>/environ` を読む形も deny', async () => {
    const { options } = await startSession({});
    expect(decisionOf(await firePreToolUse(options, bash('cat /proc/1/environ')))).toBe('deny');
  });

  it('`ALTEROID_BASH_ENV_GUARD=off` で開く', async () => {
    const { options } = await startSession({ [BASH_ENV_GUARD_ENV]: 'off' });
    expect(await firePreToolUse(options, bash('env'))).toEqual({ continue: true });
  });

  it('値を出さない形は何も決めない', async () => {
    const { options } = await startSession({});
    expect(await firePreToolUse(options, bash('compgen -e'))).toEqual({ continue: true });
  });

  it('綴り違いは素通しにせず確認に倒す', async () => {
    const { options } = await startSession({ [BASH_ENV_GUARD_ENV]: 'deny' });
    expect(decisionOf(await firePreToolUse(options, bash('echo hi')))).toBe('ask');
  });

  // 反転（PR W）: 以前は独自の worker 定義の prompt にも同じ節を載せて縛っていた。定義を渡さなくなった
  // ので（agents が無い）、作業者側の検査は「定義が無い」ことに替え、マネージャーの append に節が載ることは残す。
  it('マネージャーのプロンプトに、断られる形と通る書き方が載る（作業者の定義は渡さない）', async () => {
    const { options } = await startSession({});
    expect(options.agents).toBeUndefined();
    const system = JSON.stringify(options.systemPrompt);
    expect(system).toContain('環境変数の値を出す Bash の形');
    expect(system).toContain('compgen -e');
  });

  it('歯が off ならプロンプトに節を載せない', async () => {
    const { options } = await startSession({ [BASH_ENV_GUARD_ENV]: 'off' });
    const system = JSON.stringify(options.systemPrompt);
    expect(system).not.toContain('環境変数の値を出す Bash の形');
  });
});
