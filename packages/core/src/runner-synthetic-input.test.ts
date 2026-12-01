import type { Options, Query, SDKMessage, query as sdkQuery } from '@anthropic-ai/claude-agent-sdk';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { createRunnerHost, type RunnerHost, SUBAGENT_BACKGROUND_WAIT_MS } from './runner.js';
import { isHandoffSynthetic } from './runner-resume-recovery.js';

// 担当の層の依頼者はクローン: `begin`・`send`・resume の伝言は既定で利用者の発言として渡し、runner 自身が組んだ合図と、デーモンが synthetic と名乗った1通だけ `isSynthetic` を付ける。

interface FakeSession {
  options: Options;
  messages: Record<string, unknown>[];
  finish(text: string): Promise<void>;
  notify(taskId: string): Promise<void>;
}

function fakeSdk(): { fn: typeof sdkQuery; sessions: FakeSession[] } {
  const sessions: FakeSession[] = [];
  const fn = ((params: { prompt: unknown; options?: Options }) => {
    let emit: ((message: SDKMessage | null) => void) | null = null;
    let closed = false;
    const buffered: SDKMessage[] = [];
    const messages: Record<string, unknown>[] = [];
    const push = (message: SDKMessage) => {
      if (emit) emit(message);
      else buffered.push(message);
    };
    const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
    sessions.push({
      options: params.options ?? {},
      messages,
      async finish(text) {
        push({
          type: 'result',
          subtype: 'success',
          result: text,
          session_id: 'sess-mgr',
          uuid: `uuid-result-${text}`,
        } as unknown as SDKMessage);
        await tick();
      },
      async notify(taskId) {
        push({
          type: 'system',
          subtype: 'task_notification',
          task_id: taskId,
          status: 'completed',
          output_file: '/tmp/out.txt',
          summary: '完了',
          uuid: `uuid-task-notification-${taskId}`,
          session_id: 'sess-mgr',
        } as unknown as SDKMessage);
        await tick();
      },
    });
    async function* generate(): AsyncGenerator<SDKMessage, void> {
      yield {
        type: 'system',
        subtype: 'init',
        session_id: 'sess-mgr',
        uuid: 'uuid-init',
      } as unknown as SDKMessage;
      void (async () => {
        for await (const message of params.prompt as AsyncIterable<Record<string, unknown>>) {
          messages.push(message);
        }
      })();
      for (;;) {
        const next = buffered.shift();
        if (next !== undefined) {
          yield next;
          continue;
        }
        if (closed) return;
        const message = await new Promise<SDKMessage | null>((resolve) => {
          emit = resolve;
        });
        emit = null;
        if (message === null) return;
        yield message;
      }
    }
    return Object.assign(generate(), {
      close: () => {
        closed = true;
        emit?.(null);
      },
      interrupt: async () => undefined,
    }) as unknown as Query;
  }) as unknown as typeof sdkQuery;
  return { fn, sessions };
}

let hosts: RunnerHost[] = [];

afterEach(async () => {
  await Promise.all(hosts.map((host) => host.shutdown().catch(() => undefined)));
  hosts = [];
});

function setup() {
  const { fn, sessions } = fakeSdk();
  const host = createRunnerHost({
    runnerId: 'runner-test',
    workspacePath: '/work/project',
    emit: () => undefined,
    queryFn: fn,
    env: { PATH: '/usr/bin' },
  });
  hosts.push(host);
  return { host, sessions };
}

async function firstSession(s: ReturnType<typeof setup>): Promise<FakeSession> {
  return vi.waitFor(() => {
    const found = s.sessions[0];
    if (!found) throw new Error('セッションがまだ開いていない');
    return found;
  });
}

describe('runner が SDK へ渡す入力の isSynthetic', () => {
  it('begin（start の依頼文）は isSynthetic の欄を持たない', async () => {
    const s = setup();
    await s.host.start({ managerId: 'mgr-1', request: '走る', cwd: '/work/project' });
    const session = await firstSession(s);
    await vi.waitFor(() => expect(session.messages).toHaveLength(1));
    expect(session.messages[0]).not.toHaveProperty('isSynthetic');
  });

  it('synthetic を渡さない send は欄を持たず、synthetic: true の send は isSynthetic: true を持つ', async () => {
    const s = setup();
    await s.host.start({ managerId: 'mgr-1', request: '走る', cwd: '/work/project' });
    const session = await firstSession(s);
    await vi.waitFor(() => expect(session.messages).toHaveLength(1));

    expect(await s.host.send('mgr-1', 'クローンの伝言')).toBe(true);
    expect(await s.host.send('mgr-1', 'alteroid の合図', undefined, true)).toBe(true);
    await vi.waitFor(() => expect(session.messages).toHaveLength(3));
    expect(session.messages[1]).not.toHaveProperty('isSynthetic');
    expect(session.messages[2]).toMatchObject({ isSynthetic: true });
  });

  it('resume の message は messageSynthetic が真のときだけ isSynthetic: true を持つ', async () => {
    const plain = setup();
    await plain.host.resume({
      managerId: 'mgr-1',
      sessionId: 'sess-1',
      cwd: '/work/project',
      request: '走る',
      message: 'クローンの伝言',
    });
    const plainSession = await firstSession(plain);
    await vi.waitFor(() => expect(plainSession.messages).toHaveLength(1));
    expect(plainSession.messages[0]).not.toHaveProperty('isSynthetic');

    const synthetic = setup();
    await synthetic.host.resume({
      managerId: 'mgr-2',
      sessionId: 'sess-2',
      cwd: '/work/project',
      request: '走る',
      message: '再起動の知らせ',
      messageSynthetic: true,
    });
    const syntheticSession = await firstSession(synthetic);
    await vi.waitFor(() => expect(syntheticSession.messages).toHaveLength(1));
    expect(syntheticSession.messages[0]).toMatchObject({ isSynthetic: true });
  });

  it('背景処理の完了で起こす知らせは isSynthetic: true を持つ', async () => {
    const s = setup();
    await s.host.start({ managerId: 'mgr-1', request: '走る', cwd: '/work/project' });
    const session = await firstSession(s);
    await session.finish('待つ');
    await vi.waitFor(() => expect(session.messages).toHaveLength(1));

    const fire = (name: 'PostToolUse' | 'SubagentStop', input: Record<string, unknown>) => {
      const hook = session.options.hooks?.[name]?.[0]?.hooks?.[0];
      if (hook === undefined) throw new Error(`${name} フックが無い`);
      return hook(input as never, undefined, { signal: new AbortController().signal });
    };
    await fire('PostToolUse', {
      hook_event_name: 'PostToolUse',
      tool_name: 'Bash',
      tool_input: { command: 'sleep 90', run_in_background: true },
      tool_response: { stdout: '', stderr: '', backgroundTaskId: 'bg-agent-1' },
      agent_id: 'agent-1',
      agent_type: 'worker',
    });
    vi.useFakeTimers();
    try {
      const stopped = fire('SubagentStop', {
        hook_event_name: 'SubagentStop',
        stop_hook_active: false,
        agent_transcript_path: '/tmp/does-not-exist.jsonl',
        agent_type: 'worker',
        session_crons: [],
        agent_id: 'agent-1',
        background_tasks: [
          { id: 'agent-1', type: 'subagent', status: 'running', description: '当人' },
          { id: 'bg-agent-1', type: 'monitor', status: 'running', command: 'sleep 90' },
        ],
      });
      await vi.advanceTimersByTimeAsync(SUBAGENT_BACKGROUND_WAIT_MS);
      await stopped;
    } finally {
      vi.useRealTimers();
    }
    await fire('PostToolUse', {
      hook_event_name: 'PostToolUse',
      tool_name: 'Bash',
      tool_input: { command: 'pnpm test', run_in_background: true },
      tool_response: { stdout: '', stderr: '', backgroundTaskId: 'bg-test-1' },
      agent_id: 'agent-1',
      agent_type: 'worker',
    });
    await session.notify('bg-test-1');

    await vi.waitFor(() => expect(session.messages).toHaveLength(2));
    expect(JSON.stringify(session.messages[1])).toContain('alteroid が自動で送った知らせ');
    expect(session.messages[1]).toMatchObject({ isSynthetic: true });
  });
});

describe('引き継ぎ（handoff）の1通を synthetic にするか', () => {
  it('synthetic でない入力が1件でも在れば偽', () => {
    expect(isHandoffSynthetic([{ synthetic: true }, {}])).toBe(false);
    expect(isHandoffSynthetic([{ synthetic: false }])).toBe(false);
  });

  it('全部 synthetic か0件なら真', () => {
    expect(isHandoffSynthetic([{ synthetic: true }, { synthetic: true }])).toBe(true);
    expect(isHandoffSynthetic([])).toBe(true);
  });
});
