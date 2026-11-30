import type { Options, Query, SDKMessage, query as sdkQuery } from '@anthropic-ai/claude-agent-sdk';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { createRunnerHost, type RunnerHost } from './runner.js';
import type { RunnerEvent } from './runner-protocol.js';

interface FakeSession {
  say(text: string, options?: { error?: string }): Promise<void>;
  backgroundTasksChanged(
    tasks: readonly { id: string; taskType: string; ambient?: boolean; parentTaskId?: string }[],
  ): Promise<void>;
  finish(text: string, options?: { subtype?: string; isError?: boolean }): Promise<void>;
  /**
   * `sessionId` を明示させる: 同じ値は次のターンの `init`、違う値はセッションの差し替えを表し、
   * `init` の再送という見た目だけでは区別できない。前者は [sdk-verbatim SDKSystemMessage]
   * emits at the start of each turn
   *
   * 後者は [sdk-verbatim SDKBackgroundTasksChangedMessage]
   * (re)starts
   */
  restart(sessionId: string): Promise<void>;
  close(): void;
  ask(toolName: string, input: Record<string, unknown>): void;
  /** 担当へ届いた入力（最初の依頼 + alteroid が `push` したもの）。 */
  inputs: string[];
  /** 背景処理の完了の知らせ（`task_notification`）を流す。 */
  notify(taskId: string, options?: { outputFile?: string }): Promise<void>;
}

function fakeSdk(): { fn: typeof sdkQuery; sessions: FakeSession[] } {
  const sessions: FakeSession[] = [];

  const fn = ((params: { prompt: unknown; options?: Options }) => {
    let emit: ((message: SDKMessage | null) => void) | null = null;
    const buffered: SDKMessage[] = [];
    const push = (message: SDKMessage) => {
      if (emit) emit(message);
      else buffered.push(message);
    };

    const inputs: string[] = [];

    sessions.push({
      inputs,
      async notify(taskId, notifyOptions = {}) {
        push({
          type: 'system',
          subtype: 'task_notification',
          task_id: taskId,
          status: 'completed',
          summary: '完了',
          ...(notifyOptions.outputFile === undefined
            ? {}
            : { output_file: notifyOptions.outputFile }),
          uuid: `uuid-task-notification-${taskId}`,
          session_id: 'sess-mgr',
        } as unknown as SDKMessage);
        await new Promise((resolve) => setTimeout(resolve, 0));
      },
      async say(text, sayOptions = {}) {
        push({
          type: 'assistant',
          message: { role: 'assistant', content: [{ type: 'text', text }] },
          parent_tool_use_id: null,
          session_id: 'sess-mgr',
          uuid: `uuid-say-${text.length}-${String(Math.random())}`,
          ...(sayOptions.error === undefined ? {} : { error: sayOptions.error }),
        } as unknown as SDKMessage);
        await new Promise((resolve) => setTimeout(resolve, 0));
      },
      async backgroundTasksChanged(tasks) {
        push({
          type: 'system',
          subtype: 'background_tasks_changed',
          tasks: tasks.map((task) => ({
            task_id: task.id,
            task_type: task.taskType,
            description: '',
            ...(task.ambient === undefined ? {} : { ambient: task.ambient }),
            ...(task.parentTaskId === undefined ? {} : { parent_task_id: task.parentTaskId }),
          })),
          session_id: 'sess-mgr',
          uuid: `uuid-bg-${String(Math.random())}`,
        } as unknown as SDKMessage);
        await new Promise((resolve) => setTimeout(resolve, 0));
      },
      async finish(text, finishOptions = {}) {
        push({
          type: 'result',
          subtype: finishOptions.subtype ?? 'success',
          result: text,
          session_id: 'sess-mgr',
          uuid: `uuid-result-${String(Math.random())}`,
          ...(finishOptions.isError === undefined ? {} : { is_error: finishOptions.isError }),
        } as unknown as SDKMessage);
        await new Promise((resolve) => setTimeout(resolve, 0));
      },
      async restart(sessionId) {
        push({
          type: 'system',
          subtype: 'init',
          session_id: sessionId,
          uuid: `uuid-init-${String(Math.random())}`,
        } as unknown as SDKMessage);
        await new Promise((resolve) => setTimeout(resolve, 0));
      },
      close() {
        if (emit) emit(null);
      },
      ask(toolName, input) {
        const canUseTool = (params.options ?? {}).canUseTool;
        if (canUseTool === undefined) throw new Error('canUseTool が配線されていない');
        // await しない: 誰も答えないので、待つと `waiting_human` のまま `finish()` を呼べなくなる。
        void canUseTool(toolName, input, {
          signal: new AbortController().signal,
          toolUseID: `tool-${String(Math.random())}`,
          requestId: `req-${String(Math.random())}`,
        } as never);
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
          message?: { content?: unknown };
        }>) {
          inputs.push(String(message.message?.content));
        }
      })();

      for (;;) {
        const next = buffered.shift();
        if (next !== undefined) {
          yield next;
          continue;
        }
        const message = await new Promise<SDKMessage | null>((resolve) => {
          emit = resolve;
        });
        emit = null;
        if (message === null) return;
        yield message;
      }
    }

    const generator = generate();
    return Object.assign(generator, {
      close: () => {
        if (emit) emit(null);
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

async function firstSession(sessions: readonly FakeSession[]): Promise<FakeSession> {
  return vi.waitFor(() => {
    const found = sessions[0];
    if (!found) throw new Error('セッションがまだ開いていない');
    return found;
  });
}

async function secondSession(sessions: readonly FakeSession[]): Promise<FakeSession> {
  return vi.waitFor(() => {
    const found = sessions[1];
    if (!found) throw new Error('作り直し後のセッションがまだ開いていない');
    return found;
  });
}

type ReportEvent = Extract<RunnerEvent, { type: 'report' }>;

async function reportEvents(events: readonly RunnerEvent[], expected: number) {
  return vi.waitFor(() => {
    const found = events.filter((event): event is ReportEvent => event.type === 'report');
    if (found.length < expected) {
      throw new Error(
        `report が ${String(expected)} 本届いていない（いま ${String(found.length)} 本）`,
      );
    }
    return found;
  });
}

describe('report イベントの awaitingBackground（3条件すべてを満たすときだけ載る）', () => {
  it('背景タスクが在り、成功して done で終わった回に載る', async () => {
    const s = setup();
    await s.host.start({ managerId: 'mgr-1', request: '調べて', cwd: '/work/project' });
    const session = await firstSession(s.sessions);

    await session.backgroundTasksChanged([{ id: 'bg-1', taskType: 'shell' }]);
    await session.say('完了を待つ');
    await session.finish('完了を待つ');

    const [report] = await reportEvents(s.events, 1);
    expect(report?.status).toBe('done');
    expect(report?.awaitingBackground).toEqual({ count: 1, breakdown: 'shell×1' });
  });

  it('背景タスクが無ければ載らない', async () => {
    const s = setup();
    await s.host.start({ managerId: 'mgr-1', request: '調べて', cwd: '/work/project' });
    const session = await firstSession(s.sessions);

    await session.say('中身のある報告');
    await session.finish('中身のある報告');

    const [report] = await reportEvents(s.events, 1);
    expect(report?.awaitingBackground).toBeUndefined();
  });

  it('失敗（assistant.error）で終わった回は、背景タスクが在っても載らない（必ず配る）', async () => {
    const s = setup();
    await s.host.start({ managerId: 'mgr-1', request: '調べて', cwd: '/work/project' });
    const session = await firstSession(s.sessions);

    await session.backgroundTasksChanged([{ id: 'bg-1', taskType: 'shell' }]);
    await session.say('', { error: 'billing_error' });
    await session.finish('', { isError: true });

    const [report] = await reportEvents(s.events, 1);
    expect(report?.failure).toBeDefined();
    expect(report?.awaitingBackground).toBeUndefined();
  });

  it('待ちが在って waiting_human になった回は、背景タスクが在っても載らない（必ず配る）', async () => {
    const s = setup();
    await s.host.start({ managerId: 'mgr-1', request: '調べて', cwd: '/work/project' });
    const session = await firstSession(s.sessions);

    await session.backgroundTasksChanged([{ id: 'bg-1', taskType: 'shell' }]);
    session.ask('Bash', { command: 'echo hi' });
    await session.finish('確認をお願いします');

    const [report] = await reportEvents(s.events, 1);
    expect(report?.status).toBe('waiting_human');
    expect(report?.awaitingBackground).toBeUndefined();
  });

  // [sdk-verbatim SDKBackgroundTasksChangedMessage.parent_task_id]
  // > task_id of the subagent (local_agent) task whose agent launched this subagent, shell, monitor or workflow task.
  it('⚠️ 終わった作業者が残した背景処理（parent_task_id の親が一覧に居ない）は、担当の待ちに数えない（配る側へ倒す）', async () => {
    const s = setup();
    await s.host.start({ managerId: 'mgr-1', request: '調べて', cwd: '/work/project' });
    const session = await firstSession(s.sessions);

    // 担当が背景の作業者を起こして閉じた回（これは本当の待ち）
    await session.backgroundTasksChanged([{ id: 'agent-1', taskType: 'local_agent' }]);
    await session.say('作業者を待つ');
    await session.finish('作業者を待つ');
    const [first] = await reportEvents(s.events, 1);
    expect(first?.awaitingBackground).toEqual({ count: 1, breakdown: 'local_agent×1' });

    // 作業者が背景の Bash を起こし、それを残して作業者だけ終わった
    await session.backgroundTasksChanged([
      { id: 'agent-1', taskType: 'local_agent' },
      { id: 'bash-1', taskType: 'local_bash', parentTaskId: 'agent-1' },
    ]);
    await session.backgroundTasksChanged([
      { id: 'bash-1', taskType: 'local_bash', parentTaskId: 'agent-1' },
    ]);
    // 作業者の完了で CLI が起こしたターンで、担当は報告を読んで仕事を終えた
    await session.restart('sess-mgr');
    await session.say('作業者の報告を確かめた。完了');
    await session.finish('作業者の報告を確かめた。完了');

    const [, second] = await reportEvents(s.events, 2);
    expect(second?.status).toBe('done');
    expect(second?.awaitingBackground).toBeUndefined();
  });

  it('親の作業者がまだ一覧に居る間は、その子の背景処理も待ちに数える（親子とも担当の待ち）', async () => {
    const s = setup();
    await s.host.start({ managerId: 'mgr-1', request: '調べて', cwd: '/work/project' });
    const session = await firstSession(s.sessions);

    await session.backgroundTasksChanged([
      { id: 'agent-1', taskType: 'local_agent' },
      { id: 'bash-1', taskType: 'local_bash', parentTaskId: 'agent-1' },
    ]);
    await session.say('作業者を待つ');
    await session.finish('作業者を待つ');

    const [report] = await reportEvents(s.events, 1);
    expect(report?.awaitingBackground).toEqual({
      count: 2,
      breakdown: 'local_agent×1, local_bash×1',
    });
  });

  it('親の id が付いていない背景処理（担当自身が起こしたもの）は、これまでどおり待ちに数える', async () => {
    const s = setup();
    await s.host.start({ managerId: 'mgr-1', request: '調べて', cwd: '/work/project' });
    const session = await firstSession(s.sessions);

    await session.backgroundTasksChanged([{ id: 'bash-1', taskType: 'local_bash' }]);
    await session.say('完了を待つ');
    await session.finish('完了を待つ');

    const [report] = await reportEvents(s.events, 1);
    expect(report?.awaitingBackground).toEqual({ count: 1, breakdown: 'local_bash×1' });
  });
});

// 作業者が残した背景処理は担当の待ちから外れる（上の describe）ので、その完了は alteroid が担当を起こさない限り誰も起こさない。
// 外した分だけを起こす対応は `awaitedBackgroundTasks` と `RunnerSession#onTaskNotification` の両側から指している。
describe('終わった作業者が残した背景処理の完了で、止まっている担当を起こす', () => {
  const OUT = '/tmp/out-bash-1.txt';

  // 「push しない」を測る前に、偽の SDK と runner の非同期の連鎖を流し切る。実時間で待たない（待ちは 0 ms の tick だけ。#2146）:
  // 偽の時計にしない: 偽の SDK 自身が `setTimeout(0)` で進むので、時計を止めると詰まるため。
  async function settle(): Promise<void> {
    for (let i = 0; i < 20; i += 1) await new Promise((resolve) => setTimeout(resolve, 0));
  }

  /** 担当が背景の作業者を待って閉じ → 作業者が bash-1 を残して消える → 担当が「試験を流している」と報告して done。 */
  async function workerLeavesBash(s: ReturnType<typeof setup>): Promise<FakeSession> {
    await s.host.start({ managerId: 'mgr-1', request: '調べて', cwd: '/work/project' });
    const session = await firstSession(s.sessions);
    await session.backgroundTasksChanged([{ id: 'agent-1', taskType: 'local_agent' }]);
    await session.say('作業者を待つ');
    await session.finish('作業者を待つ');
    await reportEvents(s.events, 1);
    await session.backgroundTasksChanged([
      { id: 'agent-1', taskType: 'local_agent' },
      { id: 'bash-1', taskType: 'local_bash', parentTaskId: 'agent-1' },
    ]);
    await session.backgroundTasksChanged([
      { id: 'bash-1', taskType: 'local_bash', parentTaskId: 'agent-1' },
    ]);
    return session;
  }

  async function managerReportsDone(session: FakeSession, s: ReturnType<typeof setup>) {
    await session.restart('sess-mgr');
    await session.say('作業者が試験を流している');
    await session.finish('作業者が試験を流している');
    const [, second] = await reportEvents(s.events, 2);
    expect(second?.status).toBe('done');
  }

  it('(a) 担当が done になった後に子の完了が届くと、出力のパスと id を載せて担当へ push する', async () => {
    const s = setup();
    const session = await workerLeavesBash(s);
    await managerReportsDone(session, s);
    expect(session.inputs).toHaveLength(1);

    await session.notify('bash-1', { outputFile: OUT });

    await vi.waitFor(() => expect(session.inputs).toHaveLength(2));
    const pushed = session.inputs[1] ?? '';
    expect(pushed).toContain(OUT);
    expect(pushed).toContain('id=bash-1');
    expect(pushed).toContain('agentId=agent-1');
    expect(pushed).toContain('既に終わっていて');
    expect(pushed).toContain('待たずに出力を読み');
    expect(pushed).not.toContain('#1554');
  });

  it('(b) 親の作業者がまだ一覧に居る間に子の完了が届いても、担当へ push しない', async () => {
    const s = setup();
    await s.host.start({ managerId: 'mgr-1', request: '調べて', cwd: '/work/project' });
    const session = await firstSession(s.sessions);
    await session.backgroundTasksChanged([
      { id: 'agent-1', taskType: 'local_agent' },
      { id: 'bash-1', taskType: 'local_bash', parentTaskId: 'agent-1' },
    ]);
    await session.say('作業者を待つ');
    await session.finish('作業者を待つ');
    await reportEvents(s.events, 1);

    await session.notify('bash-1', { outputFile: OUT });
    await settle();

    expect(session.inputs).toHaveLength(1);
  });

  // 前景の（同期の）作業者は一覧に載らない。その子の Bash にも parent_task_id は付きうるが、作業者は生きているので「終わった」とは言えない
  // （同期の作業者の残りは SubagentStop と #1554 が面倒を見る）
  it('(e) 親が一度も一覧に載らなかった（前景の作業者の）子の完了では、ターン中でも done の後でも push しない', async () => {
    const s = setup();
    await s.host.start({ managerId: 'mgr-1', request: '調べて', cwd: '/work/project' });
    const session = await firstSession(s.sessions);

    // ターン中に子が載って消え、完了が届く（担当は running）。報告の区切りで配られてはならない
    await session.backgroundTasksChanged([
      { id: 'bash-fg', taskType: 'local_bash', parentTaskId: 'agent-fg' },
    ]);
    await session.backgroundTasksChanged([]);
    await session.notify('bash-fg', { outputFile: OUT });
    await session.say('作業者の結果を確かめた');
    await session.finish('作業者の結果を確かめた');
    await reportEvents(s.events, 1);
    await settle();
    expect(session.inputs).toHaveLength(1);

    // done になった後に別の子の完了が届く
    await session.backgroundTasksChanged([
      { id: 'bash-fg2', taskType: 'local_bash', parentTaskId: 'agent-fg' },
    ]);
    await session.backgroundTasksChanged([]);
    await session.notify('bash-fg2', { outputFile: OUT });
    await settle();
    expect(session.inputs).toHaveLength(1);
  });

  it('(c) parent_task_id の無い背景処理（担当自身の Bash）の完了では、この経路で push しない', async () => {
    const s = setup();
    await s.host.start({ managerId: 'mgr-1', request: '調べて', cwd: '/work/project' });
    const session = await firstSession(s.sessions);
    await session.backgroundTasksChanged([{ id: 'bash-own', taskType: 'local_bash' }]);
    await session.say('完了を待つ');
    await session.finish('完了を待つ');
    await reportEvents(s.events, 1);
    await session.backgroundTasksChanged([]);

    await session.notify('bash-own', { outputFile: OUT });
    await settle();

    expect(session.inputs).toHaveLength(1);
  });

  it('(d) 担当が waiting_human の間に届いたら積んでおき、報告の区切りで配る', async () => {
    const s = setup();
    const session = await workerLeavesBash(s);
    await session.restart('sess-mgr');
    session.ask('Bash', { command: 'echo hi' });
    await session.finish('確認をお願いします');
    const [, waiting] = await reportEvents(s.events, 2);
    expect(waiting?.status).toBe('waiting_human');

    await session.notify('bash-1', { outputFile: OUT });
    await settle();
    expect(session.inputs).toHaveLength(1);

    const requestId = s.host.list()[0]?.waiting[0]?.requestId;
    if (requestId === undefined) throw new Error('waiting が見つからない');
    await s.host.answer('mgr-1', { requestId, decision: 'allow', message: 'どうぞ' });
    await session.say('実行した');
    await session.finish('実行した');

    await vi.waitFor(() => expect(session.inputs).toHaveLength(2));
    expect(session.inputs[1]).toContain(OUT);
    expect(session.inputs[1]).toContain('id=bash-1');
  });
});

describe('在り高のリセット — 器（CLI プロセス）が本当に入れ替わったときだけ', () => {
  // `init` は器が入れ替わっていなくてもターンの頭ごとに来る。[sdk-verbatim SDKSystemMessage]
  // 「Session metadata the CLI emits at the start of each turn, normally ahead of every other message of that turn」
  it('同じ session_id のままターン境界の init が来ても在り高を保つ', async () => {
    const s = setup();
    await s.host.start({ managerId: 'mgr-1', request: '調べて', cwd: '/work/project' });
    const session = await firstSession(s.sessions);

    await session.backgroundTasksChanged([
      { id: 'bg-1', taskType: 'local_agent' },
      { id: 'bg-2', taskType: 'local_agent' },
      { id: 'bg-3', taskType: 'local_agent' },
    ]);
    await session.say('1本目、完了を待つ');
    await session.finish('1本目、完了を待つ');

    const [firstReport] = await reportEvents(s.events, 1);
    expect(firstReport?.awaitingBackground).toEqual({ count: 3, breakdown: 'local_agent×3' });

    await session.backgroundTasksChanged([
      { id: 'bg-2', taskType: 'local_agent' },
      { id: 'bg-3', taskType: 'local_agent' },
    ]);
    await session.restart('sess-mgr');
    await session.say('2本目、まだ待つ');
    await session.finish('2本目、まだ待つ');

    const [, secondReport] = await reportEvents(s.events, 2);
    expect(secondReport?.awaitingBackground).toEqual({ count: 2, breakdown: 'local_agent×2' });
  });

  it('event.sessionId が直前と違う init が来たらリセットする（配る側への保険）', async () => {
    const s = setup();
    await s.host.start({ managerId: 'mgr-1', request: '調べて', cwd: '/work/project' });
    const session = await firstSession(s.sessions);

    await session.backgroundTasksChanged([{ id: 'bg-1', taskType: 'shell' }]);
    await session.restart('sess-mgr-2');
    await session.say('完了を待つ');
    await session.finish('完了を待つ');

    const [report] = await reportEvents(s.events, 1);
    expect(report?.awaitingBackground).toBeUndefined();
  });

  it('#open() が同じインスタンスで開き直すと在り高をリセットする（resume 失敗からの回復経路）', async () => {
    const s = setup();
    await s.host.resume({
      managerId: 'mgr-1',
      sessionId: 'sess-mgr',
      cwd: '/work/project',
      request: '調べて',
      // renderSessionLog が null を返すと `unresumable`（作り直さない）へ倒れるので、読める材料を1件渡す。
      entries: [{ type: 'user', message: { role: 'user', content: 'つづき' } }],
    });
    const first = await firstSession(s.sessions);

    await first.backgroundTasksChanged([{ id: 'bg-1', taskType: 'shell' }]);
    first.close();

    const second = await secondSession(s.sessions);
    await second.say('作り直し後の1本目');
    await second.finish('作り直し後の1本目');

    const [report] = await reportEvents(s.events, 1);
    expect(report?.awaitingBackground).toBeUndefined();
  });
});

describe('REPLACE 意味論（差分ではなく、2回目のペイロードが1回目を置き換える）', () => {
  it('2回目のペイロードで件数が変わる', async () => {
    const s = setup();
    await s.host.start({ managerId: 'mgr-1', request: '調べて', cwd: '/work/project' });
    const session = await firstSession(s.sessions);

    await session.backgroundTasksChanged([
      { id: 'bg-1', taskType: 'shell' },
      { id: 'bg-2', taskType: 'shell' },
    ]);
    await session.backgroundTasksChanged([{ id: 'bg-3', taskType: 'shell' }]);
    await session.say('完了を待つ');
    await session.finish('完了を待つ');

    const [report] = await reportEvents(s.events, 1);
    expect(report?.awaitingBackground).toEqual({ count: 1, breakdown: 'shell×1' });
  });

  it('⭐ 状態の liveBackgroundAgents は、背景処理のうち作業者（local_agent）だけを数える（知らない種類は数えない。#5109）', async () => {
    const s = setup();
    await s.host.start({ managerId: 'mgr-1', request: '調べて', cwd: '/work/project' });
    const session = await firstSession(s.sessions);

    await session.backgroundTasksChanged([
      { id: 'bg-1', taskType: 'local_agent' },
      { id: 'bg-2', taskType: 'shell' },
      { id: 'bg-3', taskType: 'local_workflow' },
    ]);
    await vi.waitFor(() => {
      expect(s.host.list()[0]?.liveBackgroundTasks).toBe(3);
    });
    expect(s.host.list()[0]?.liveBackgroundAgents).toBe(1);

    await session.backgroundTasksChanged([
      { id: 'bg-1', taskType: 'local_agent' },
      { id: 'bg-4', taskType: 'local_agent' },
    ]);
    await vi.waitFor(() => {
      expect(s.host.list()[0]?.liveBackgroundAgents).toBe(2);
    });
    expect(s.host.list()[0]?.liveBackgroundTasks).toBe(2);
  });

  it('ambient なタスクは在り高に数えない', async () => {
    const s = setup();
    await s.host.start({ managerId: 'mgr-1', request: '調べて', cwd: '/work/project' });
    const session = await firstSession(s.sessions);

    await session.backgroundTasksChanged([
      { id: 'bg-1', taskType: 'skip_transcript', ambient: true },
    ]);
    await session.say('完了を待つ');
    await session.finish('完了を待つ');

    const [report] = await reportEvents(s.events, 1);
    expect(report?.awaitingBackground).toBeUndefined();
  });
});
