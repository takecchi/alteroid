import type { Options, Query, SDKMessage, query as sdkQuery } from '@anthropic-ai/claude-agent-sdk';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { createRunnerHost, type RunnerHost } from './runner.js';
import type { RunnerEvent } from './runner-protocol.js';

// 経緯（#7035）: 元の題は「打ち切った作業者の背景処理が終わったとき、止まっているマネージャーを起こす（#1554）」。作業者の畳みを背景処理の完了まで
// 最大30分待たせて、上限で打ち切る作り（#3008・#570・#901）を外したので、打ち切りは生まれない。残るのは「作業者が背景処理を残して畳んだら、
// マネージャーへ入力の流れで1回知らせ、その背景処理が終わったらまた1回知らせる」こと。走っている最中でも入力の流れで届く（かつては道具の結果への追記だった）。

interface FakeSession {
  options: Options;
  inputs: string[];
  holdClose(): void;
  releaseClose(): void;
  finish(text: string): Promise<void>;
  notify(taskId: string, extra?: Record<string, unknown>): Promise<void>;
}

function fakeSdk(): { fn: typeof sdkQuery; sessions: FakeSession[] } {
  const sessions: FakeSession[] = [];
  const fn = ((params: { prompt: unknown; options?: Options }) => {
    const options = params.options ?? {};
    let emit: ((message: SDKMessage | null) => void) | null = null;
    const buffered: SDKMessage[] = [];
    const inputs: string[] = [];
    const push = (message: SDKMessage) => {
      if (emit) emit(message);
      else buffered.push(message);
    };
    const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
    let closed = false;
    let holdClose = false;

    sessions.push({
      options,
      inputs,
      holdClose() {
        holdClose = true;
      },
      releaseClose() {
        holdClose = false;
        if (closed) emit?.(null);
      },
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
      async notify(taskId, extra = {}) {
        push({
          type: 'system',
          subtype: 'task_notification',
          task_id: taskId,
          status: 'completed',
          output_file: '/tmp/out-1554.txt',
          summary: '完了',
          uuid: `uuid-task-notification-${taskId}`,
          session_id: 'sess-mgr',
          ...extra,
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
        for await (const message of params.prompt as AsyncIterable<{
          message: { content: unknown };
        }>) {
          inputs.push(String(message.message.content));
        }
      })();
      for (;;) {
        const next = buffered.shift();
        if (next !== undefined) {
          yield next;
          continue;
        }
        if (closed && !holdClose) return;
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
        if (!holdClose) emit?.(null);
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

function setup(): { host: RunnerHost; events: RunnerEvent[]; sessions: FakeSession[] } {
  const events: RunnerEvent[] = [];
  const { fn, sessions } = fakeSdk();
  const host = createRunnerHost({
    runnerId: 'runner-test',
    workspacePath: '/work/project',
    emit: (event) => events.push(event),
    queryFn: fn,
    env: { PATH: '/usr/bin' },
  });
  hosts.push(host);
  return { host, events, sessions };
}

type NoteEvent = Extract<RunnerEvent, { type: 'note' }>;
const notes = (events: readonly RunnerEvent[]): NoteEvent[] =>
  events.filter((event): event is NoteEvent => event.type === 'note');
const finishedNotes = (events: readonly RunnerEvent[]): NoteEvent[] =>
  notes(events).filter((note) => note.text.includes('背景処理の完了を、マネージャーへ知らせた'));

function fire(
  options: Options,
  name: 'PostToolUse' | 'SubagentStop',
  input: Record<string, unknown>,
) {
  const hook = options.hooks?.[name]?.[0]?.hooks?.[0];
  if (hook === undefined) throw new Error(`${name} フックが登録されていない`);
  return hook(input as never, undefined, { signal: new AbortController().signal });
}

const bashByWorker = (taskId: string, agentId: string) => ({
  hook_event_name: 'PostToolUse',
  tool_name: 'Bash',
  tool_input: { command: 'pnpm test', run_in_background: true },
  tool_response: { stdout: '', stderr: '', backgroundTaskId: taskId },
  agent_id: agentId,
  agent_type: 'worker',
});

const managerTool = {
  hook_event_name: 'PostToolUse',
  tool_name: 'Read',
  tool_input: { file_path: '/tmp/x' },
  tool_response: { content: 'ok' },
};

/** 作業者が背景の Bash を起こしたまま畳む。待たされず、すぐ continue が返る。 */
async function stopWithBackgroundBash(
  options: Options,
  agentId: string,
  taskId: string,
): Promise<void> {
  await fire(options, 'PostToolUse', {
    ...bashByWorker(`bg-${agentId}`, agentId),
    tool_input: { command: 'sleep 90', run_in_background: true },
  });
  const stopped = await fire(options, 'SubagentStop', {
    hook_event_name: 'SubagentStop',
    stop_hook_active: false,
    agent_transcript_path: '/tmp/does-not-exist.jsonl',
    agent_type: 'worker',
    session_crons: [],
    agent_id: agentId,
    background_tasks: [
      { id: agentId, type: 'subagent', status: 'running', description: '当人' },
      { id: `bg-${agentId}`, type: 'monitor', status: 'running', command: 'sleep 90' },
    ],
  });
  expect(stopped).toEqual({ continue: true });
  await fire(options, 'PostToolUse', bashByWorker(taskId, agentId));
}

async function startIdle(s: ReturnType<typeof setup>): Promise<FakeSession> {
  await s.host.start({ managerId: 'mgr-1', request: '走る', cwd: '/work/project' });
  const session = await vi.waitFor(() => {
    const found = s.sessions[0];
    if (!found) throw new Error('セッションがまだ開いていない');
    return found;
  });
  await session.finish('了解した。待つ。');
  return session;
}

const contextOf = (result: unknown): string | undefined =>
  (result as { hookSpecificOutput?: { additionalContext?: string } }).hookSpecificOutput
    ?.additionalContext;

describe('背景処理を残して畳んだ作業者を、マネージャーへ入力の流れで知らせる（#7035。かつては #1554）', () => {
  it('(i) 止まっているマネージャーへ、畳んだ時点で1件、背景処理が終わった時点でもう1件が積まれ、output_file と再開の案内が載る', async () => {
    const s = setup();
    const session = await startIdle(s);
    await vi.waitFor(() => expect(session.inputs).toHaveLength(1));

    await stopWithBackgroundBash(session.options, 'agent-1', 'bg-test-1');
    await vi.waitFor(() => expect(session.inputs).toHaveLength(2));
    const stopNotice = session.inputs[1] ?? '';
    expect(stopNotice).toContain('agent_id=agent-1');
    expect(stopNotice).toContain('背景処理は走り続けている');

    await session.notify('bg-test-1');
    await vi.waitFor(() => expect(session.inputs).toHaveLength(3));
    const pushed = session.inputs[2] ?? '';
    expect(pushed).toContain('alteroid が自動で送った知らせである');
    expect(pushed).toContain('agent_id=agent-1');
    expect(pushed).toContain('command=pnpm test');
    expect(pushed).toContain('/tmp/out-1554.txt');
    expect(pushed).toContain('select:SendMessage');
    expect(pushed).toContain('agentId=agent-1');
    expect(finishedNotes(s.events)).toHaveLength(1);
  });

  it('(ii) 完了の知らせは道具の結果へ追記されない（PostToolUse は何も足さない）', async () => {
    const s = setup();
    const session = await startIdle(s);
    await stopWithBackgroundBash(session.options, 'agent-1', 'bg-test-1');
    await session.notify('bg-test-1');
    await vi.waitFor(() => expect(session.inputs).toHaveLength(3));

    expect(await fire(session.options, 'PostToolUse', managerTool)).toEqual({ continue: true });
  });

  it('(iii) 走っている最中に来ても、入力の流れで届く（道具の結果への追記を待たない）', async () => {
    const s = setup();
    await s.host.start({ managerId: 'mgr-1', request: '走る', cwd: '/work/project' });
    const session = await vi.waitFor(() => {
      const found = s.sessions[0];
      if (!found) throw new Error('セッションがまだ開いていない');
      return found;
    });
    await vi.waitFor(() => expect(session.inputs).toHaveLength(1));

    await stopWithBackgroundBash(session.options, 'agent-1', 'bg-test-1');
    await session.notify('bg-test-1');

    await vi.waitFor(() => expect(session.inputs).toHaveLength(3));
    expect(session.inputs[2]).toContain('id=bg-test-1');
    expect(finishedNotes(s.events)).toHaveLength(1);
    expect(contextOf(await fire(session.options, 'PostToolUse', managerTool))).toBeUndefined();
  });

  it('(iv) 畳んでいない作業者・所有者不明・マネージャー自身・作業者そのものの通知では、完了の知らせを送らない', async () => {
    const s = setup();
    const session = await startIdle(s);
    await vi.waitFor(() => expect(session.inputs).toHaveLength(1));
    await stopWithBackgroundBash(session.options, 'agent-1', 'bg-cut-1');
    await vi.waitFor(() => expect(session.inputs).toHaveLength(2));

    await fire(session.options, 'PostToolUse', bashByWorker('bg-live', 'agent-2'));
    await session.notify('bg-live');
    await session.notify('bg-unknown');
    await fire(session.options, 'PostToolUse', {
      ...bashByWorker('bg-mine', 'x'),
      agent_id: undefined,
      agent_type: undefined,
    });
    await session.notify('bg-mine');
    await session.notify('agent-1');

    expect(session.inputs).toHaveLength(2);
    expect(finishedNotes(s.events)).toHaveLength(0);
  });

  it('(v) 畳み中（stopped）なら送らない', async () => {
    const s = setup();
    const session = await startIdle(s);
    await vi.waitFor(() => expect(session.inputs).toHaveLength(1));
    await stopWithBackgroundBash(session.options, 'agent-1', 'bg-test-1');
    await vi.waitFor(() => expect(session.inputs).toHaveLength(2));

    session.holdClose();
    const stopping = s.host.stop('mgr-1');
    await new Promise((resolve) => setTimeout(resolve, 0));
    await session.notify('bg-test-1');
    session.releaseClose();
    await stopping;

    expect(session.inputs).toHaveLength(2);
    expect(finishedNotes(s.events)).toHaveLength(0);
  });
});
