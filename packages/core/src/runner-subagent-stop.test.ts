import type {
  HookJSONOutput,
  Options,
  Query,
  SDKMessage,
  SDKTaskUpdatedMessage,
  query as sdkQuery,
} from '@anthropic-ai/claude-agent-sdk';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { makeTempDirSync } from '../../../vitest.tmpdir.js';

import { createRunnerHost, type RunnerHost } from './runner.js';
import { runnerEventSchema, type RunnerEvent } from './runner-protocol.js';

interface Started {
  options: Options;
  finish: () => void;
}

function fakeRunnerSdk(): { fn: typeof sdkQuery; started: Started[] } {
  const started: Started[] = [];
  const fn = ((input: { options: Options }) => {
    let emit: ((message: SDKMessage | null) => void) | null = null;
    const record: Started = {
      options: input.options,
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
    }) as unknown as Query;
  }) as unknown as typeof sdkQuery;

  return { fn, started };
}

async function fireSubagentStop(
  options: Options,
  input: Record<string, unknown>,
): Promise<HookJSONOutput> {
  const hook = options.hooks?.SubagentStop?.[0]?.hooks?.[0];
  if (hook === undefined) throw new Error('SubagentStop フックが登録されていない');
  return hook(input as never, undefined, { signal: new AbortController().signal });
}

async function firePostToolUse(
  options: Options,
  input: Record<string, unknown>,
): Promise<HookJSONOutput> {
  const hook = options.hooks?.PostToolUse?.[0]?.hooks?.[0];
  if (hook === undefined) throw new Error('PostToolUse フックが登録されていない');
  return hook(input as never, undefined, { signal: new AbortController().signal });
}

async function registerBackgroundTask(
  options: Options,
  taskId: string,
  agentId?: string,
): Promise<void> {
  await firePostToolUse(options, {
    hook_event_name: 'PostToolUse',
    tool_name: 'Bash',
    tool_input: { command: 'sleep 90', run_in_background: true },
    tool_response: { stdout: '', stderr: '', backgroundTaskId: taskId },
    ...(agentId === undefined ? {} : { agent_id: agentId, agent_type: 'worker' }),
  });
}

async function settledWithin(promise: Promise<unknown>): Promise<boolean> {
  let settled = false;
  void promise.then(
    () => {
      settled = true;
    },
    () => {
      settled = true;
    },
  );
  await new Promise((resolve) => setTimeout(resolve, 0));
  return settled;
}

function selfEntry(agentId: string) {
  return {
    id: agentId,
    type: 'subagent',
    status: 'running',
    description: '当人',
    agent_type: 'worker',
  };
}

const STOP_BASE = {
  hook_event_name: 'SubagentStop',
  stop_hook_active: false,
  agent_transcript_path: '/tmp/does-not-exist.jsonl',
  agent_type: 'worker',
  session_crons: [],
};

type NoteEvent = Extract<RunnerEvent, { type: 'note' }>;

function noteEvents(events: readonly RunnerEvent[]): NoteEvent[] {
  return events.filter((event): event is NoteEvent => event.type === 'note');
}

let dir: string;
let host: RunnerHost | undefined;

beforeEach(() => {
  dir = makeTempDirSync('alteroid-runner-subagent-stop-');
});

afterEach(async () => {
  await host?.shutdown().catch(() => undefined);
});

function setup(): { host: RunnerHost; events: RunnerEvent[]; started: Started[] } {
  const events: RunnerEvent[] = [];
  const { fn, started } = fakeRunnerSdk();
  host = createRunnerHost({
    runnerId: 'runner-test',
    workspacePath: dir,
    emit: (event) => events.push(event),
    queryFn: fn,
    env: {},
    // 既定の根（os.tmpdir() 配下の共有の名前）に触らない: runner の器では root 所有で作れず、余計な note が出るため
    outboxRoot: join(dir, 'outbox'),
    outboxStagedRoot: join(dir, 'outbox-staged'),
  });
  return { host, events, started };
}


// 経緯（#7035）: かつてここは、作業者が背景処理を残して畳もうとしたとき、完了まで最大30分待たせて起こし直す（#3008・#3012・#570）／待ちの上限で打ち切る（#901・#1554）／
// 打ち切りの注記・完了の配達／上限後の note の間引き（#1385）を縛っていた。待たせるのをやめたので、その試験は消した。
// 作業者の見張り（背景処理の所有者・上限・台帳）は今までどおり効くので、所有者を引く・診断・上限（500件）・status の分け方・入力の読み取りの失敗の試験は残した。
// 待たせずに知らせる側（マネージャーへの入力の流れ）は `runner-cut-off-wake.test.ts` と `runner-subagent-stop-observer*.test.ts` が縛る。
describe('SubagentStop の観測（#357 / #570。#7035 で待たせるのをやめた）', () => {
  it('当人だけが載った配列では note を出さない（当人は必ず入るので、それは署名ではない）', async () => {
    const s = setup();
    await s.host.start({ managerId: 'mgr-1', request: '走る', cwd: dir });
    const started = s.started[0];
    if (started === undefined) throw new Error('セッションが開いていない');

    const result = await fireSubagentStop(started.options, {
      ...STOP_BASE,
      agent_id: 'agent-1',
      background_tasks: [selfEntry('agent-1')],
    });

    expect(result).toEqual({ continue: true });
    expect(noteEvents(s.events)).toHaveLength(0);
  });

  it('兄弟の作業者が走っているだけでは note を出さない（誤爆しないこと）', async () => {
    const s = setup();
    await s.host.start({ managerId: 'mgr-1', request: '走る', cwd: dir });
    const started = s.started[0];
    if (started === undefined) throw new Error('セッションが開いていない');

    const result = await fireSubagentStop(started.options, {
      ...STOP_BASE,
      agent_id: 'agent-1',
      background_tasks: [
        selfEntry('agent-1'),
        {
          id: 'agent-2',
          type: 'subagent',
          status: 'running',
          description: '兄弟',
          agent_type: 'worker',
        },
      ],
    });

    expect(result).toEqual({ continue: true });
    expect(noteEvents(s.events)).toHaveLength(0);
  });

  it('当人が自分で起こした背景処理が残っていても、フックはすぐ返り（待たない）、addContext は付かない。note に type と status と command が載る', async () => {
    const s = setup();
    await s.host.start({ managerId: 'mgr-1', request: '走る', cwd: dir });
    const started = s.started[0];
    if (started === undefined) throw new Error('セッションが開いていない');

    await registerBackgroundTask(started.options, 'bg-1', 'agent-1');

    const pending = fireSubagentStop(started.options, {
      ...STOP_BASE,
      agent_id: 'agent-1',
      background_tasks: [
        selfEntry('agent-1'),
        {
          id: 'bg-1',
          type: 'shell',
          status: 'running',
          description: 'pnpm verify を実行中',
          command: 'pnpm verify',
        },
      ],
    });

    expect(await settledWithin(pending)).toBe(true);
    expect(await pending).toEqual({ continue: true });

    const notes = noteEvents(s.events);
    expect(notes).toHaveLength(1);
    const text = notes[0]?.text ?? '';
    expect(text).toContain('id=bg-1');
    expect(text).toContain('type=shell');
    expect(text).toContain('status=running');
    expect(text).toContain('command=pnpm verify');
    expect(text).toContain('1件 残ったまま畳んだ');
    expect(text).toContain('在庫=2件');
    expect(text).toContain('待たせず、マネージャーへ知らせた');
    expect(text).toContain('空転が無かった');
    expect(notes[0]?.escalate).toBeUndefined();
    // 待たせないので、待った・起こし直した・打ち切ったという語も、stall（outcome: woken / limit_reached）も出さない
    expect(text).not.toContain('起こし直');
    expect(text).not.toContain('打ち切');
    expect(notes[0]?.stall).toBeUndefined();
  });

  it('別の作業者が起こした背景処理では note を出さない（所有者が違う）', async () => {
    const s = setup();
    await s.host.start({ managerId: 'mgr-1', request: '走る', cwd: dir });
    const started = s.started[0];
    if (started === undefined) throw new Error('セッションが開いていない');

    await registerBackgroundTask(started.options, 'bg-2', 'agent-2');

    const result = await fireSubagentStop(started.options, {
      ...STOP_BASE,
      agent_id: 'agent-1',
      background_tasks: [
        selfEntry('agent-1'),
        { id: 'bg-2', type: 'shell', status: 'running', description: '別の作業者の分' },
      ],
    });

    expect(result).toEqual({ continue: true });
    expect(noteEvents(s.events)).toHaveLength(0);
  });

  it('マネージャー自身が起こした背景処理では note を出さない（agent_id が付かない実行）', async () => {
    const s = setup();
    await s.host.start({ managerId: 'mgr-1', request: '走る', cwd: dir });
    const started = s.started[0];
    if (started === undefined) throw new Error('セッションが開いていない');

    await registerBackgroundTask(started.options, 'bg-mgr');

    const result = await fireSubagentStop(started.options, {
      ...STOP_BASE,
      agent_id: 'agent-1',
      background_tasks: [
        selfEntry('agent-1'),
        { id: 'bg-mgr', type: 'shell', status: 'running', description: '担当の分' },
      ],
    });

    expect(result).toEqual({ continue: true });
    expect(noteEvents(s.events)).toHaveLength(0);
  });

  it('所有者を引けない背景処理が在ると診断が出る。ただしセッションに1回だけ', async () => {
    const s = setup();
    await s.host.start({ managerId: 'mgr-1', request: '走る', cwd: dir });
    const started = s.started[0];
    if (started === undefined) throw new Error('セッションが開いていない');

    const input = {
      ...STOP_BASE,
      agent_id: 'agent-1',
      background_tasks: [
        selfEntry('agent-1'),
        { id: 'bg-unknown', type: 'shell', status: 'running' },
      ],
    };

    const first = await fireSubagentStop(started.options, input);
    expect(first).toEqual({ continue: true });
    const notes = noteEvents(s.events);
    expect(notes).toHaveLength(1);
    const text = notes[0]?.text ?? '';
    expect(text).toContain('所有者を引けなかった');
    expect(text).toContain('bg-unknown');
    expect(text).toContain('#570');

    const second = await fireSubagentStop(started.options, input);
    expect(second).toEqual({ continue: true });
    expect(noteEvents(s.events)).toHaveLength(1);
  });

  // 1種類だけにしない: 実例を測る条件が通ってしまう。
  it.each(['monitor', 'workflow', 'local_workflow', 'remote_agent'])(
    'type=%s が表に無くても診断は出さない（控えられないのが正常）',
    async (type) => {
      const s = setup();
      await s.host.start({ managerId: 'mgr-1', request: '走る', cwd: dir });
      const started = s.started[0];
      if (started === undefined) throw new Error('セッションが開いていない');

      const result = await fireSubagentStop(started.options, {
        ...STOP_BASE,
        agent_id: 'agent-1',
        background_tasks: [selfEntry('agent-1'), { id: `bg-${type}`, type, status: 'running' }],
      });

      expect(result).toEqual({ continue: true });
      expect(noteEvents(s.events)).toHaveLength(0);
    },
  );

  it('（対照）同じ形でも type=shell なら診断が出る', async () => {
    const s = setup();
    await s.host.start({ managerId: 'mgr-1', request: '走る', cwd: dir });
    const started = s.started[0];
    if (started === undefined) throw new Error('セッションが開いていない');

    const result = await fireSubagentStop(started.options, {
      ...STOP_BASE,
      agent_id: 'agent-1',
      background_tasks: [
        selfEntry('agent-1'),
        { id: 'bg-shell', type: 'shell', status: 'running' },
      ],
    });

    expect(result).toEqual({ continue: true });
    const notes = noteEvents(s.events);
    expect(notes).toHaveLength(1);
    expect(notes[0]?.text).toContain('所有者を引けなかった');
    expect(notes[0]?.text).toContain('bg-shell');
  });

  it('当人・兄弟しか無いときは、診断も出さない（引けないのではなく、引く対象が無い）', async () => {
    const s = setup();
    await s.host.start({ managerId: 'mgr-1', request: '走る', cwd: dir });
    const started = s.started[0];
    if (started === undefined) throw new Error('セッションが開いていない');

    await fireSubagentStop(started.options, {
      ...STOP_BASE,
      agent_id: 'agent-1',
      background_tasks: [
        selfEntry('agent-1'),
        { id: 'agent-2', type: 'subagent', status: 'running', description: '兄弟' },
      ],
    });

    expect(noteEvents(s.events)).toHaveLength(0);
  });

  it('note が長すぎる入力では上限で切られ、切ったことが末尾に書かれる', async () => {
    const s = setup();
    await s.host.start({ managerId: 'mgr-1', request: '走る', cwd: dir });
    const started = s.started[0];
    if (started === undefined) throw new Error('セッションが開いていない');

    await registerBackgroundTask(started.options, 'bg-1', 'agent-1');
    const result = await fireSubagentStop(started.options, {
      ...STOP_BASE,
      agent_id: 'agent-1',
      background_tasks: [
        selfEntry('agent-1'),
        {
          id: 'bg-1',
          type: 'shell',
          status: 'running',
          description: 'x'.repeat(5_000),
          command: 'pnpm verify',
        },
      ],
    });

    expect(result).toEqual({ continue: true });
    const text = noteEvents(s.events)[0]?.text ?? '';
    expect(text.length).toBeLessThan(2_000);
    expect(text).toContain('文字で切った');
    // id と command は description より前に置いてあるので、切られても残る
    expect(text).toContain('id=bg-1 command=pnpm verify');
  });

  it('#backgroundTaskOwners は上限（500件）を超えたら、いちばん古い所有者から捨てる（引けなくなる）', async () => {
    const s = setup();
    await s.host.start({ managerId: 'mgr-1', request: '走る', cwd: dir });
    const started = s.started[0];
    if (started === undefined) throw new Error('セッションが開いていない');

    const ownerLimit = 500;

    for (let n = 1; n <= ownerLimit + 1; n += 1) {
      await registerBackgroundTask(started.options, `bg-owner-${n}`, `agent-owner-${n}`);
    }

    const result = await fireSubagentStop(started.options, {
      ...STOP_BASE,
      agent_id: 'agent-owner-1',
      background_tasks: [
        selfEntry('agent-owner-1'),
        { id: 'bg-owner-1', type: 'shell', status: 'running' },
      ],
    });

    expect(result).toEqual({ continue: true });
    const notes = noteEvents(s.events);
    expect(notes).toHaveLength(1);
    expect(notes[0]?.text).toContain('所有者を引けなかった');
    expect(notes[0]?.text).toContain('bg-owner-1');
  });

  // 対照が無いと、直上の歯は LRU の `while` ループを丸ごと壊す変異にしか効かない。
  it('（対照）501件積まなければ、同じ所有者は引けて、診断ではなく畳んだ知らせの note になる', async () => {
    const s = setup();
    await s.host.start({ managerId: 'mgr-1', request: '走る', cwd: dir });
    const started = s.started[0];
    if (started === undefined) throw new Error('セッションが開いていない');

    await registerBackgroundTask(started.options, 'bg-owner-1', 'agent-owner-1');

    const result = await fireSubagentStop(started.options, {
      ...STOP_BASE,
      agent_id: 'agent-owner-1',
      background_tasks: [
        selfEntry('agent-owner-1'),
        { id: 'bg-owner-1', type: 'shell', status: 'running' },
      ],
    });

    expect(result).toEqual({ continue: true });
    const notes = noteEvents(s.events);
    expect(notes).toHaveLength(1);
    expect(notes[0]?.text).not.toContain('所有者を引けなかった');
    expect(notes[0]?.text).toContain('残ったまま畳んだ');
  });

  it('stop_hook_active が取れないときは note にその行を作らない（既定値を作らない）', async () => {
    const s = setup();
    await s.host.start({ managerId: 'mgr-1', request: '走る', cwd: dir });
    const started = s.started[0];
    if (started === undefined) throw new Error('セッションが開いていない');

    await registerBackgroundTask(started.options, 'bg-1', 'agent-1');

    const withoutStopHookActive: Record<string, unknown> = { ...STOP_BASE };
    delete withoutStopHookActive.stop_hook_active;
    await fireSubagentStop(started.options, {
      ...withoutStopHookActive,
      agent_id: 'agent-1',
      background_tasks: [selfEntry('agent-1'), { id: 'bg-1', type: 'shell', status: 'running' }],
    });

    const notes = noteEvents(s.events);
    expect(notes).toHaveLength(1);
    expect(notes[0]?.text).not.toContain('stop_hook_active');
  });

  it('stop_hook_active が取れているときは note にその値を載せる', async () => {
    const s = setup();
    await s.host.start({ managerId: 'mgr-1', request: '走る', cwd: dir });
    const started = s.started[0];
    if (started === undefined) throw new Error('セッションが開いていない');

    await registerBackgroundTask(started.options, 'bg-1', 'agent-1');

    await fireSubagentStop(started.options, {
      ...STOP_BASE,
      stop_hook_active: true,
      agent_id: 'agent-1',
      background_tasks: [selfEntry('agent-1'), { id: 'bg-1', type: 'shell', status: 'running' }],
    });

    const notes = noteEvents(s.events);
    expect(notes).toHaveLength(1);
    expect(notes[0]?.text).toContain('stop_hook_active=true');
  });

  it('入力の読み取りで例外が出ても、{ continue: true } へ倒れ、失敗が note に残る', async () => {
    const s = setup();
    await s.host.start({ managerId: 'mgr-1', request: '走る', cwd: dir });
    const started = s.started[0];
    if (started === undefined) throw new Error('セッションが開いていない');

    const throwing: Record<string, unknown> = { ...STOP_BASE, agent_id: 'agent-1' };
    Object.defineProperty(throwing, 'background_tasks', {
      enumerable: true,
      get(): never {
        throw new Error('boom-test-570');
      },
    });

    const result = await fireSubagentStop(started.options, throwing);

    expect(result).toEqual({ continue: true });
    const notes = noteEvents(s.events);
    expect(notes).toHaveLength(1);
    expect(notes[0]?.text).toContain('SubagentStop の観測に失敗した');
    expect(notes[0]?.text).toContain('boom-test-570');
    expect(notes[0]?.escalate).toBeUndefined();
    expect(notes[0]?.stall).toBeUndefined();
  });

  it('status が終わった側の1件だけなら、マネージャーへ知らせず診断を1回だけ出す（黙って「きれいに畳んだ」に化けない）', async () => {
    const s = setup();
    await s.host.start({ managerId: 'mgr-1', request: '走る', cwd: dir });
    const started = s.started[0];
    if (started === undefined) throw new Error('セッションが開いていない');

    await registerBackgroundTask(started.options, 'bg-1', 'agent-1');
    const input = {
      ...STOP_BASE,
      agent_id: 'agent-1',
      background_tasks: [
        selfEntry('agent-1'),
        { id: 'bg-1', type: 'shell', status: 'completed' },
      ],
    };
    expect(await fireSubagentStop(started.options, input)).toEqual({ continue: true });
    expect(await fireSubagentStop(started.options, input)).toEqual({ continue: true });

    const notes = noteEvents(s.events);
    expect(notes).toHaveLength(1);
    expect(notes[0]?.text).toContain('status は全部「終わった」側だった');
    expect(notes[0]?.stall).toBeUndefined();
  });

  it('未知の status・欄が無い status は「走っている」へ倒して知らせ、分からなかったことを書く', async () => {
    const s = setup();
    await s.host.start({ managerId: 'mgr-1', request: '走る', cwd: dir });
    const started = s.started[0];
    if (started === undefined) throw new Error('セッションが開いていない');

    await registerBackgroundTask(started.options, 'bg-1', 'agent-1');
    await fireSubagentStop(started.options, {
      ...STOP_BASE,
      agent_id: 'agent-1',
      background_tasks: [
        selfEntry('agent-1'),
        { id: 'bg-1', type: 'shell', status: 'paused-by-aliens' },
      ],
    });

    const notes = noteEvents(s.events);
    expect(notes).toHaveLength(1);
    expect(notes[0]?.text).toContain('status が既知の語彙のどちらでもない');
    expect(notes[0]?.text).toContain('残ったまま畳んだ');
  });
});

// `JSON.parse(JSON.stringify(...))` を通す: 同一プロセスのテストは、境界で `undefined` の欄がキーごと落ちる壊れ方を再現しない。
describe('note.stall のスキーマ（境界を越える形。Issue #357）', () => {
  it('stall 無しの note は今までどおり境界を通る（後方互換）', () => {
    const parsed = runnerEventSchema.safeParse(
      JSON.parse(
        JSON.stringify({
          type: 'note',
          managerId: 'mgr-1',
          text: '旧 runner からの note',
        }),
      ),
    );
    expect(parsed.success).toBe(true);
  });

  it('stall 付きの note（agentType 有り）が境界を通り、値がそのまま保たれる', () => {
    const parsed = runnerEventSchema.safeParse(
      JSON.parse(
        JSON.stringify({
          type: 'note',
          managerId: 'mgr-1',
          text: '起こし直した（1回目 / 上限 2）。',
          stall: {
            agentId: 'agent-1',
            agentType: 'worker',
            ownedTaskCount: 1,
            sessionTaskCount: 2,
            wakeupCount: 1,
            outcome: 'woken',
          },
        }),
      ),
    );
    expect(parsed.success).toBe(true);
    if (parsed.success && parsed.data.type === 'note') {
      expect(parsed.data.stall).toEqual({
        agentId: 'agent-1',
        agentType: 'worker',
        ownedTaskCount: 1,
        sessionTaskCount: 2,
        wakeupCount: 1,
        outcome: 'woken',
      });
    }
  });

  it('stall.agentType が無くても境界を通る（取れなかった回の実機の形）', () => {
    const parsed = runnerEventSchema.safeParse(
      JSON.parse(
        JSON.stringify({
          type: 'note',
          managerId: 'mgr-1',
          text: '起こし直さなかった。',
          stall: {
            agentId: 'agent-1',
            ownedTaskCount: 1,
            sessionTaskCount: 1,
            wakeupCount: 2,
            outcome: 'limit_reached',
          },
        }),
      ),
    );
    expect(parsed.success).toBe(true);
    if (parsed.success && parsed.data.type === 'note') {
      expect(parsed.data.stall).not.toHaveProperty('agentType');
    }
  });

  it('stall の必須欄（ownedTaskCount）が欠けると境界のスキーマで落ちる', () => {
    const parsed = runnerEventSchema.safeParse(
      JSON.parse(
        JSON.stringify({
          type: 'note',
          managerId: 'mgr-1',
          text: '不完全な stall。',
          stall: {
            agentId: 'agent-1',
            sessionTaskCount: 1,
            wakeupCount: 1,
            outcome: 'woken',
          },
        }),
      ),
    );
    expect(parsed.success).toBe(false);
  });

  it('stall.outcome が未知の値だと境界のスキーマで落ちる', () => {
    const parsed = runnerEventSchema.safeParse(
      JSON.parse(
        JSON.stringify({
          type: 'note',
          managerId: 'mgr-1',
          text: 'おかしな outcome。',
          stall: {
            agentId: 'agent-1',
            ownedTaskCount: 1,
            sessionTaskCount: 1,
            wakeupCount: 1,
            outcome: 'unknown_outcome',
          },
        }),
      ),
    );
    expect(parsed.success).toBe(false);
  });
});


describe('SDK の status の語彙の前提（腐ったら typecheck が落ちる）', () => {
  type TaskStatus = NonNullable<SDKTaskUpdatedMessage['patch']['status']>;
  type Assumed = 'pending' | 'running' | 'paused' | 'completed' | 'failed' | 'killed';
  type Extra = Exclude<TaskStatus, Assumed>;
  type Missing = Exclude<Assumed, TaskStatus>;

  it('想定した6語で全部である', () => {
    const noExtra: Extra extends never ? true : false = true;
    const noMissing: Missing extends never ? true : false = true;
    expect(noExtra).toBe(true);
    expect(noMissing).toBe(true);
  });
});
