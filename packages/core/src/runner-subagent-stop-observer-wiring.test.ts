import type {
  HookJSONOutput,
  Options,
  Query,
  SDKMessage,
  query as sdkQuery,
} from '@anthropic-ai/claude-agent-sdk';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { makeTempDirSync } from '../../../vitest.tmpdir.js';

import { createRunnerHost, type RunnerHost } from './runner.js';
import type { RunnerEvent } from './runner-protocol.js';

// `RunnerSession` が `RunnerSubagentStopObserver` へ口を渡す所（コンストラクタの配線）を縛る。
// 経緯（#7035）: かつてここは、完了まで待たせる作り（待ちの周回数・畳みで待ちが解ける・待ちの上限で打ち切って Task の結果へ注記）の配線も縛っていた。
// 待たせるのをやめたので、その試験は消し、残る配線（所有者の表・作業者の見張りの片付け・note の managerId・入力の流れでの知らせ）を縛る。
// フェイクの SDK は pin のものと同じ形（pin は変えないので写した）。入力（`prompt`）の流れは `inputs` に積む。

interface Started {
  options: Options;
  inputs: string[];
  finish: () => void;
}

function fakeRunnerSdk(): { fn: typeof sdkQuery; started: Started[] } {
  const started: Started[] = [];
  const fn = ((input: { prompt: unknown; options: Options }) => {
    let emit: ((message: SDKMessage | null) => void) | null = null;
    const inputs: string[] = [];
    const record: Started = {
      options: input.options,
      inputs,
      finish: () => emit?.(null),
    };
    started.push(record);
    async function* generate(): AsyncGenerator<SDKMessage, void> {
      yield {
        type: 'system',
        subtype: 'init',
        session_id: `sess-${started.length}`,
        uuid: `uuid-${started.length}`,
      } as unknown as SDKMessage;
      void (async () => {
        for await (const message of input.prompt as AsyncIterable<{
          message: { content: unknown };
        }>) {
          inputs.push(String(message.message.content));
        }
      })();
      for (;;) {
        const message = await new Promise<SDKMessage | null>((resolve) => {
          emit = resolve;
        });
        emit = null;
        if (message === null) return;
        yield message;
      }
    }
    return Object.assign(generate(), {
      close: () => record.finish(),
      interrupt: async () => undefined,
      applyFlagSettings: async () => undefined,
    }) as unknown as Query;
  }) as unknown as typeof sdkQuery;
  return { fn, started };
}

let dir: string;
let host: RunnerHost | undefined;

beforeEach(() => {
  dir = makeTempDirSync('alteroid-runner-subagent-stop-wiring-');
});

afterEach(async () => {
  await host?.shutdown().catch(() => undefined);
  host = undefined;
});

interface Rig {
  started: Started;
  events: RunnerEvent[];
}

async function open(): Promise<Rig> {
  const events: RunnerEvent[] = [];
  const { fn, started } = fakeRunnerSdk();
  host = createRunnerHost({
    runnerId: 'runner-test',
    workspacePath: dir,
    emit: (event) => events.push(event),
    queryFn: fn,
    env: {},
  });
  await host.start({ managerId: 'mgr-1', request: '走る', cwd: dir });
  const first = started[0];
  if (first === undefined) throw new Error('セッションが開いていない');
  events.length = 0;
  return { started: first, events };
}

function fire(rig: Rig, name: string, input: Record<string, unknown>): Promise<HookJSONOutput> {
  const hook = rig.started.options.hooks?.[name as 'Stop']?.[0]?.hooks?.[0];
  if (hook === undefined) throw new Error(`${name} フックが登録されていない`);
  return hook(input as never, undefined, { signal: new AbortController().signal });
}

const STOP_BASE = {
  hook_event_name: 'SubagentStop',
  stop_hook_active: false,
  agent_transcript_path: '/tmp/does-not-exist.jsonl',
  agent_type: 'worker',
  session_crons: [],
  agent_id: 'agent-1',
};

async function register(rig: Rig, taskId: string, agentId: string): Promise<void> {
  await fire(rig, 'PostToolUse', {
    hook_event_name: 'PostToolUse',
    tool_name: 'Bash',
    tool_input: { command: 'sleep 90', run_in_background: true },
    tool_response: { stdout: '', stderr: '', backgroundTaskId: taskId },
    agent_id: agentId,
    agent_type: 'worker',
  });
}

const bg = (id: string, status = 'running') => ({
  id,
  type: 'shell',
  status,
  description: 'd',
  command: 'pnpm verify',
});

type NoteEvent = Extract<RunnerEvent, { type: 'note' }>;
const subagentNotes = (events: readonly RunnerEvent[]): NoteEvent[] =>
  events.filter((e): e is NoteEvent => e.type === 'note' && e.text.startsWith('SubagentStop'));

describe('配線', () => {
  it('SubagentStop フックは 1 本だけ。診断の note は担当の note として出る（managerId が載る）', async () => {
    const rig = await open();
    expect(rig.started.options.hooks?.SubagentStop?.[0]?.hooks).toHaveLength(1);
    await fire(rig, 'SubagentStop', { ...STOP_BASE, background_tasks: [bg('x')] });
    expect(subagentNotes(rig.events).map((e) => e.managerId)).toEqual(['mgr-1']);
  });

  it('背景処理を残して畳んだ作業者は待たされず（continue だけ）、マネージャーへ入力の流れで1回知らされる', async () => {
    const rig = await open();
    await register(rig, 'bg-1', 'agent-1');
    const result = await fire(rig, 'SubagentStop', {
      ...STOP_BASE,
      background_tasks: [bg('bg-1')],
    });
    expect(result).toEqual({ continue: true });
    const notes = subagentNotes(rig.events);
    expect(notes).toHaveLength(1);
    expect(notes[0]?.managerId).toBe('mgr-1');
    expect(notes[0]?.stall).toBeUndefined();
    await expect.poll(() => rig.started.inputs.length).toBe(2);
    const pushed = rig.started.inputs[1] ?? '';
    expect(pushed).toContain('alteroid が自動で送った知らせである');
    expect(pushed).toContain('agent_id=agent-1');
    expect(pushed).toContain('id=bg-1');
    expect(pushed).toContain('command=pnpm verify');
    // 再開の案内は `RunnerSession#resumeGuidance` の文面
    expect(pushed).toContain('select:SendMessage');
  });

  it('stopState は PostToolUse（所有者の記録）と同じ器: 記録した作業者の分だけが知らせの対象になり、診断の旗は 1 つの器で共有される', async () => {
    const rig = await open();
    await register(rig, 'bg-mine', 'agent-1');
    const mine = await fire(rig, 'SubagentStop', {
      ...STOP_BASE,
      background_tasks: [bg('bg-mine')],
    });
    const other = await fire(rig, 'SubagentStop', {
      ...STOP_BASE,
      agent_id: 'agent-2',
      background_tasks: [bg('bg-mine'), bg('bg-orphan')],
    });
    const again = await fire(rig, 'SubagentStop', {
      ...STOP_BASE,
      agent_id: 'agent-2',
      background_tasks: [bg('bg-orphan')],
    });
    expect({ mine, other, again }).toEqual({
      mine: { continue: true },
      other: { continue: true },
      again: { continue: true },
    });
    const notes = subagentNotes(rig.events).map((e) => e.text.slice(0, 60));
    expect(notes).toHaveLength(2);
    expect(notes[0]).toContain('agent_id=agent-1');
    expect(notes[1]).toContain('所有者を引けなかった');
  });

  it('作業者の道具の見張りが、SubagentStop の先頭で片付く', async () => {
    const events: RunnerEvent[] = [];
    const { fn, started } = fakeRunnerSdk();
    let nowMs = 0;
    const timers = new Map<number, { at: number; fn: () => void }>();
    let seq = 0;
    host = createRunnerHost({
      runnerId: 'runner-test',
      workspacePath: dir,
      emit: (event) => events.push(event),
      queryFn: fn,
      env: {},
      workerToolWatchClock: {
        now: () => nowMs,
        setTimer: (callback, ms) => {
          seq += 1;
          timers.set(seq, { at: nowMs + ms, fn: callback });
          return seq;
        },
        clearTimer: (handle) => {
          timers.delete(handle as number);
        },
      },
    });
    await host.start({ managerId: 'mgr-1', request: '走る', cwd: dir });
    const first = started[0];
    if (first === undefined) throw new Error('セッションが開いていない');
    const rig: Rig = { started: first, events };
    await register(rig, 'bg-1', 'agent-1');
    await fire(rig, 'PreToolUse', {
      hook_event_name: 'PreToolUse',
      tool_name: 'Bash',
      tool_input: { command: 'sleep 1' },
      tool_use_id: 'tu-1',
      agent_id: 'agent-1',
      agent_type: 'worker',
    });
    nowMs += 20_000;
    for (const [id, timer] of [...timers]) {
      if (timer.at <= nowMs) {
        timers.delete(id);
        timer.fn();
      }
    }
    await fire(rig, 'SubagentStop', { ...STOP_BASE, background_tasks: [bg('bg-1')] });
    expect(events.filter((e) => e.type === 'tool_end').length).toBe(1);
  });
});
