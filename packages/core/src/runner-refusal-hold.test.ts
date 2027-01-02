import type { Options, Query, SDKMessage, query as sdkQuery } from '@anthropic-ai/claude-agent-sdk';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { CLAUDE_CANCELLED_TOOL_RESULT_TEXT } from './claude-provider.js';
import { createRunnerHost, type RunnerHost } from './runner.js';
import { RunnerRefusalHold } from './runner-refusal-hold.js';
import type { RunnerEvent } from './runner-protocol.js';

// 安全分類器（safeguards）に止められたターンの後、alteroid が自分で組む知らせ（synthetic）で同じセッションに次のターンを起こさない（#7064）。
// - 止められたターンの後は、作業者が残した背景処理の知らせ・完了の知らせを担当へ入れずに持ち、持ったことを note に種類と数で残す
// - クローン・人間の入力（synthetic でない send）は今までどおり届く
// - 後のターンが止められずに終わったら、持っていた分を1通にまとめて届ける
// - 畳んだら、届けずに終わった分を note に種類と数で残す（黙って消さない）
// - 入力を入れていないのにターンが回った（CLI が自分で起こした）ら、note に残し、そのターンがまた止められたかも書く
// 外から見えるもの（SDK へ渡った入力と、runner の出来事の note）だけで縛る。

const FLAGGED =
  "API Error: Claude Opus 5.5's safeguards flagged this message. It looked like a request for Claude's internal reasoning. " +
  'Start a new session to continue. Details: [reasoning_extraction]';

interface FakeSession {
  options: Options;
  messages: Record<string, unknown>[];
  result(text: string, fields?: { isError?: boolean; status?: number }): Promise<void>;
  notify(taskId: string): Promise<void>;
  send(message: Record<string, unknown>): Promise<void>;
}

function fakeSdk(): { fn: typeof sdkQuery; sessions: FakeSession[] } {
  const sessions: FakeSession[] = [];
  let results = 0;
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
      async result(text, fields = {}) {
        results += 1;
        push({
          type: 'result',
          subtype: 'success',
          result: text,
          session_id: 'sess-mgr',
          uuid: `uuid-result-${String(results)}`,
          ...(fields.isError === undefined ? {} : { is_error: fields.isError }),
          ...(fields.status === undefined ? {} : { api_error_status: fields.status }),
        } as unknown as SDKMessage);
        await tick();
        await tick();
      },
      async send(message) {
        push({ session_id: 'sess-mgr', ...message } as unknown as SDKMessage);
        await tick();
        await tick();
      },
      async notify(taskId) {
        push({
          type: 'system',
          subtype: 'task_notification',
          task_id: taskId,
          status: 'completed',
          output_file: `/tmp/${taskId}.txt`,
          summary: '完了',
          uuid: `uuid-task-notification-${taskId}`,
          session_id: 'sess-mgr',
        } as unknown as SDKMessage);
        await tick();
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

async function open(): Promise<{
  host: RunnerHost;
  session: FakeSession;
  notes: () => string[];
  fire: (name: 'PostToolUse' | 'SubagentStop', input: Record<string, unknown>) => Promise<unknown>;
}> {
  const events: RunnerEvent[] = [];
  const { fn, sessions } = fakeSdk();
  const host = createRunnerHost({
    runnerId: 'runner-test',
    workspacePath: '/work/project',
    emit: (event) => {
      events.push(event);
    },
    queryFn: fn,
    env: { PATH: '/usr/bin' },
  });
  hosts.push(host);
  await host.start({ managerId: 'mgr-1', request: '走る', cwd: '/work/project' });
  const session = await vi.waitFor(() => {
    const found = sessions[0];
    if (!found) throw new Error('セッションがまだ開いていない');
    return found;
  });
  await vi.waitFor(() => expect(session.messages).toHaveLength(1));
  const fire = (name: 'PostToolUse' | 'SubagentStop', input: Record<string, unknown>) => {
    const hook = session.options.hooks?.[name]?.[0]?.hooks?.[0];
    if (hook === undefined) throw new Error(`${name} フックが無い`);
    return hook(input as never, undefined, { signal: new AbortController().signal });
  };
  return {
    host,
    session,
    fire,
    notes: () =>
      events
        .filter((event): event is Extract<RunnerEvent, { type: 'note' }> => event.type === 'note')
        .map((event) => event.text),
  };
}

// 作業者が背景の Bash を残して畳み（SubagentStop の知らせ）、その後その背景処理が終わる（完了の知らせ）。
// どちらも alteroid が synthetic で担当へ入れる経路（`runner-synthetic-input.test.ts` と同じ組み立て）
async function workerLeavesBackgroundThatFinishes(rig: Awaited<ReturnType<typeof open>>) {
  await rig.fire('PostToolUse', {
    hook_event_name: 'PostToolUse',
    tool_name: 'Bash',
    tool_input: { command: 'sleep 90', run_in_background: true },
    tool_response: { stdout: '', stderr: '', backgroundTaskId: 'bg-agent-1' },
    agent_id: 'agent-1',
    agent_type: 'worker',
  });
  await rig.fire('SubagentStop', {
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
  await rig.fire('PostToolUse', {
    hook_event_name: 'PostToolUse',
    tool_name: 'Bash',
    tool_input: { command: 'pnpm test', run_in_background: true },
    tool_response: { stdout: '', stderr: '', backgroundTaskId: 'bg-test-1' },
    agent_id: 'agent-1',
    agent_type: 'worker',
  });
  await rig.session.notify('bg-test-1');
}

// 実時間では待たない（`scripts/wallclock-waits-ratchet.test.ts`）: マイクロタスクと `setTimeout(0)` の周回だけを回す
async function settle(): Promise<void> {
  for (let i = 0; i < 10; i += 1) await new Promise((resolve) => setTimeout(resolve, 0));
}

describe('止められたターンの後、alteroid が自分で組む知らせで担当を起こさない（#7064）', () => {
  it('再現: 止められたターンの後に作業者の背景処理が残って終わっても、その知らせを担当へ入れない。持ったことは note に種類と数で残る', async () => {
    const rig = await open();
    await rig.session.result(FLAGGED, { isError: true });

    await workerLeavesBackgroundThatFinishes(rig);
    await settle();

    // 入力は start の依頼文の1通だけ（知らせは1通も入っていない）
    expect(rig.session.messages).toHaveLength(1);
    const notes = rig.notes();
    expect(notes.some((text) => text.includes('安全分類器に止められた'))).toBe(true);
    const lastHeld = notes.filter((text) => text.includes('入れずに持った')).at(-1) ?? '';
    expect(lastHeld).toContain('作業者が背景処理を残して畳んだ知らせ 1通');
    expect(lastHeld).toContain('作業者が残した背景処理の完了 1通');
  });

  it('陰性対照: 止められたのではない失敗（429）の後は、今までどおり知らせを入れる', async () => {
    const rig = await open();
    await rig.session.result('API Error: 429 rate limited', { isError: true, status: 429 });

    await workerLeavesBackgroundThatFinishes(rig);
    await settle();

    expect(rig.session.messages).toHaveLength(3);
    expect(rig.session.messages[1]).toMatchObject({ isSynthetic: true });
    expect(rig.session.messages[2]).toMatchObject({ isSynthetic: true });
    expect(rig.notes().some((text) => text.includes('入れずに持った'))).toBe(false);
  });

  it('持っている間も、クローン・人間の入力（synthetic でない send）は今までどおり届く', async () => {
    const rig = await open();
    await rig.session.result(FLAGGED, { isError: true });
    await workerLeavesBackgroundThatFinishes(rig);

    expect(await rig.host.send('mgr-1', 'クローンの伝言')).toBe(true);
    await vi.waitFor(() => expect(rig.session.messages).toHaveLength(2));
    expect(rig.session.messages[1]).not.toHaveProperty('isSynthetic');
    expect(JSON.stringify(rig.session.messages[1])).toContain('クローンの伝言');
  });

  it('後のターンが止められずに終わったら、持っていた分を1通にまとめて synthetic で届け、その旨を note に残す', async () => {
    const rig = await open();
    await rig.session.result(FLAGGED, { isError: true });
    await workerLeavesBackgroundThatFinishes(rig);
    expect(await rig.host.send('mgr-1', 'クローンの伝言')).toBe(true);
    await vi.waitFor(() => expect(rig.session.messages).toHaveLength(2));

    await rig.session.result('続けた');
    await settle();

    expect(rig.session.messages).toHaveLength(3);
    const released = rig.session.messages[2];
    expect(released).toMatchObject({ isSynthetic: true });
    const body = JSON.stringify(released);
    expect(body).toContain('自分で起こした背景処理を 1件 残したまま畳んだ');
    expect(body).toContain('完了の知らせを受け取る者が居ない');
    expect(
      rig.notes().some((text) => text.includes('持っていた知らせを届けた') && text.includes('2通')),
    ).toBe(true);

    // 下ろした後は、今までどおりその場で入れる
    await rig.fire('PostToolUse', {
      hook_event_name: 'PostToolUse',
      tool_name: 'Bash',
      tool_input: { command: 'pnpm lint', run_in_background: true },
      tool_response: { stdout: '', stderr: '', backgroundTaskId: 'bg-lint-1' },
      agent_id: 'agent-1',
      agent_type: 'worker',
    });
    await rig.session.notify('bg-lint-1');
    await settle();
    expect(rig.session.messages).toHaveLength(4);
  });

  it('畳んだら、届けずに終わった知らせを note に種類と数で残す', async () => {
    const rig = await open();
    await rig.session.result(FLAGGED, { isError: true });
    await workerLeavesBackgroundThatFinishes(rig);

    await rig.host.stop('mgr-1');

    const dropped = rig.notes().find((text) => text.includes('届けずに捨てた')) ?? '';
    expect(dropped).toContain('作業者が背景処理を残して畳んだ知らせ 1通');
    expect(dropped).toContain('作業者が残した背景処理の完了 1通');
    expect(rig.session.messages).toHaveLength(1);
  });

  it('入力を入れていないのにターンが回ったら（CLI が自分で起こした）、note に残し、そのターンがまた止められたかを書く', async () => {
    const rig = await open();
    await rig.session.result(FLAGGED, { isError: true });

    // alteroid もクローンも入力していない。CLI が自分で回したターンがまた止められた
    await rig.session.result(FLAGGED, { isError: true });
    const again = rig.notes().filter((text) => text.includes('CLI が自分でターンを回した'));
    expect(again).toHaveLength(1);
    expect(again[0]).toContain('また安全分類器に止められた');

    // 次は止められずに終わった
    await rig.session.result('終わった');
    const woke = rig.notes().filter((text) => text.includes('CLI が自分でターンを回した'));
    expect(woke).toHaveLength(2);
    expect(woke[1]).toContain('止められずに終わった');
  });

  it('クローンの入力で回ったターンは「CLI が自分で回した」と数えない', async () => {
    const rig = await open();
    await rig.session.result(FLAGGED, { isError: true });
    expect(await rig.host.send('mgr-1', 'クローンの伝言')).toBe(true);
    await vi.waitFor(() => expect(rig.session.messages).toHaveLength(2));
    await rig.session.result(FLAGGED, { isError: true });
    expect(rig.notes().some((text) => text.includes('CLI が自分でターンを回した'))).toBe(false);
  });

  it('止められたターンの中で道具の呼び出しが取り消されても、ターンの終わりの言い直し（synthetic）を入れずに持つ', async () => {
    const rig = await open();
    await rig.session.send({
      type: 'assistant',
      parent_tool_use_id: null,
      uuid: 'uuid-assistant-toolu_1',
      message: {
        content: [{ type: 'tool_use', id: 'toolu_1', name: 'Bash', input: { command: 'ls' } }],
      },
    });
    await rig.session.send({
      type: 'user',
      parent_tool_use_id: null,
      message: {
        content: [
          {
            type: 'tool_result',
            tool_use_id: 'toolu_1',
            is_error: true,
            content: CLAUDE_CANCELLED_TOOL_RESULT_TEXT,
          },
        ],
      },
    });
    await rig.session.send({
      type: 'result',
      subtype: 'success',
      result: FLAGGED,
      is_error: true,
      terminal_reason: 'aborted_tools',
      uuid: 'uuid-result-cancelled',
    });
    await settle();

    expect(rig.session.messages).toHaveLength(1);
    expect(
      rig
        .notes()
        .some(
          (text) =>
            text.includes('入れずに持った') && text.includes('取り消された呼び出しの後の一言 1通'),
        ),
    ).toBe(true);
  });
});

describe('RunnerRefusalHold（持つ・下ろす・畳むの文面）', () => {
  it('印が無い間は持たない（呼び手がそのまま入れる）', () => {
    const hold = new RunnerRefusalHold();
    expect(hold.hold('manager_notice', '知らせ')).toBeNull();
    expect(hold.noteTurnEnded(false)).toEqual({ notes: [], releasing: false });
  });

  it('下ろすときは持った順に本文を返し、note に通数と種類を書く。peer の知らせは件数で添える', () => {
    const hold = new RunnerRefusalHold();
    hold.noteInput();
    expect(hold.noteTurnEnded(true).releasing).toBe(false);
    expect(hold.hold('reopened_nudge', '一言')).toContain('鍵の差し替えで開き直した後の一言 1通');
    expect(hold.hold('manager_notice', '上限')).toContain(
      '鍵の差し替えで開き直した後の一言 1通・確認待ちの peer・作業者の上限の知らせ 1通',
    );
    hold.noteInput();
    expect(hold.noteTurnEnded(false).releasing).toBe(true);
    const released = hold.release(2);
    expect(released.texts).toEqual(['一言', '上限']);
    expect(released.note).toContain('2通を1通にまとめて入れた');
    expect(released.note).toContain('背景の peer の知らせ 2 件');
    expect(hold.holding).toBe(false);
  });

  it('畳むときは、持っていた分が無くても止められたまま畳まれたことを残し、peer の知らせは既存の経路へ移すと書く', () => {
    const hold = new RunnerRefusalHold();
    hold.noteTurnEnded(true);
    const note = hold.drop(1) ?? '';
    expect(note).toContain('安全分類器に止められたまま畳まれた');
    expect(note).toContain('持っていた知らせは無かった');
    expect(note).toContain('背景の peer の知らせ 1 件は、今までどおり預かり・閉じの集めへ移す');
    // 印の無いセッションの畳みでは何も出さない
    expect(new RunnerRefusalHold().drop(0)).toBeNull();
  });
});
