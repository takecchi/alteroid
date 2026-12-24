import { join } from 'node:path';

import type { Options, Query, SDKMessage, query as sdkQuery } from '@anthropic-ai/claude-agent-sdk';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { makeTempDirSync } from '../../../vitest.tmpdir.js';

import { createCredentialStore } from './credentials.js';
import { createRunnerHost, type RunnerHost } from './runner.js';
import type { RunnerEvent } from './runner-protocol.js';
import {
  WORKER_LIMIT_DEDUPE_MS,
  WORKER_LIMIT_NOTICE_INTERVAL_MS,
  WORKER_LIMIT_RAW_MAX_CHARS,
  WorkerLimitNotices,
  describeWorkerLimit,
} from './runner-worker-limit-notice.js';

// 2026-10-15〜16、作業者（Sonnet）だけが週の利用上限に当たり、担当（Opus）は動けたまま。担当のターンが成功すると、その事実が捨てられていた（#4903）。

const LIMIT_TEXT = "You've hit your weekly limit · resets Oct 20, 3am (UTC)";

describe('describeWorkerLimit', () => {
  it('作業者の名前・原文・「止める指示ではない」を添える', () => {
    const text = describeWorkerLimit([{ label: 'task t-1', raw: LIMIT_TEXT }]);
    expect(text).toContain('⚠ alteroid からの知らせ: 作業者（task t-1）が利用上限で落ちた');
    expect(text).toContain(`原文: ${LIMIT_TEXT}`);
    expect(text).toContain('止める指示ではない');
  });

  it('回転前の鍵のセッションでは、「戻るまで〜同じく落ちうる」を言わず、開き直した後に立て直すよう添える（#5021）', () => {
    const text = describeWorkerLimit([{ label: 'a', raw: LIMIT_TEXT }], true);
    expect(text).toContain('鍵は回っているので、このターンを終えれば新しい鍵で開き直る');
    expect(text).toContain('ターンを終えて開き直った後にする（止める指示ではない）');
    expect(text).toContain('開き直すと、続きを促す一言が届く');
    expect(text).not.toContain('戻るまで');
  });

  it('原文は 300 字までに抜粋する', () => {
    const text = describeWorkerLimit([{ label: 'a', raw: 'x'.repeat(1000) }]);
    expect(text).toContain('x'.repeat(WORKER_LIMIT_RAW_MAX_CHARS) + '…');
    expect(text).not.toContain('x'.repeat(WORKER_LIMIT_RAW_MAX_CHARS + 1));
  });
});

describe('WorkerLimitNotices', () => {
  it('同じ相手へは間隔を置く。相手が違えば別に数える。担当本人に配ったものは消える', () => {
    const notices = new WorkerLimitNotices();
    expect(notices.record(['a'], 'a', LIMIT_TEXT, 0)).toBe(true);
    expect(notices.record(['a'], 'a', LIMIT_TEXT, 1)).toBe(false);
    expect(notices.next('agent-1', false, 10)).not.toBeNull();
    expect(notices.next('manager', true, 20)).not.toBeNull();
    // 配ったものは消えている
    expect(notices.next('manager', true, WORKER_LIMIT_NOTICE_INTERVAL_MS + 100)).toBeNull();
  });

  it('間隔内に新しい落ちが来ても、間隔が明けるまで添えない', () => {
    const notices = new WorkerLimitNotices();
    notices.record(['a'], 'a', LIMIT_TEXT, 0);
    expect(notices.next('manager', true, 0)).not.toBeNull();
    notices.record(['b'], 'b', LIMIT_TEXT, 1);
    expect(notices.next('manager', true, WORKER_LIMIT_NOTICE_INTERVAL_MS - 1)).toBeNull();
    expect(notices.next('manager', true, WORKER_LIMIT_NOTICE_INTERVAL_MS)).not.toBeNull();
  });

  it('同じ身元は、名札と原文が違っても期間内は新しい記録にしない。違う身元・期間を過ぎたあとは記録する（#4996）', () => {
    const notices = new WorkerLimitNotices();
    expect(notices.record(['tool_use:X'], 'tool_use X', LIMIT_TEXT, 0)).toBe(true);
    expect(notices.record(['tool_use:X'], 'tool_use X ・task T', '別の原文', 1)).toBe(false);
    expect(notices.record(['tool_use:Y'], 'tool_use Y', LIMIT_TEXT, 2)).toBe(true);
    expect(notices.record(['tool_use:X'], 'tool_use X', LIMIT_TEXT, WORKER_LIMIT_DEDUPE_MS)).toBe(
      true,
    );
  });

  it('別名のどれか1つでも最近見ていれば重複。新規の回は全部の別名を控える', () => {
    const notices = new WorkerLimitNotices();
    expect(notices.record(['task:T', 'tool_use:A'], 'a', LIMIT_TEXT, 0)).toBe(true);
    // task だけが共通（再開で tool_use の id が変わった）
    expect(notices.record(['task:T', 'tool_use:B'], 'b', LIMIT_TEXT, 1)).toBe(false);
    // 別名が1つも重ならなければ別の作業者
    expect(notices.record(['task:U', 'tool_use:C'], 'c', LIMIT_TEXT, 3)).toBe(true);
  });
});

// --- runner を通す ---

interface FakeSession {
  options: Options;
  /** CLI へ届いた入力（JSON の文字列）。 */
  inputs: string[];
  finish(result?: string): Promise<void>;
  say(
    text: string,
    options?: { error?: string; parentToolUseId?: string; agentId?: string },
  ): Promise<void>;
  notify(
    taskId: string,
    options: { status: string; summary: string; toolUseId?: string },
  ): Promise<void>;
  startTask(taskId: string, toolUseId: string): Promise<void>;
}

function fakeSdk(): { fn: typeof sdkQuery; sessions: FakeSession[] } {
  const sessions: FakeSession[] = [];
  let serial = 0;
  const fn = ((params: { prompt: unknown; options?: Options }) => {
    const queue: (SDKMessage | null)[] = [];
    let wake: (() => void) | null = null;
    const push = (message: SDKMessage | null) => {
      queue.push(message);
      wake?.();
    };
    const inputs: string[] = [];
    sessions.push({
      options: params.options ?? {},
      inputs,
      async finish(result = '済んだ') {
        push({
          type: 'result',
          subtype: 'success',
          result,
          session_id: 'sess-mgr',
          uuid: `uuid-result-${String((serial += 1))}`,
        } as unknown as SDKMessage);
        await new Promise((resolve) => setTimeout(resolve, 0));
      },
      async say(text, sayOptions = {}) {
        push({
          type: 'assistant',
          message: { role: 'assistant', content: [{ type: 'text', text }] },
          parent_tool_use_id: sayOptions.parentToolUseId ?? null,
          ...(sayOptions.agentId === undefined ? {} : { agent_id: sayOptions.agentId }),
          session_id: 'sess-mgr',
          uuid: `uuid-say-${String((serial += 1))}`,
          ...(sayOptions.error === undefined ? {} : { error: sayOptions.error }),
        } as unknown as SDKMessage);
        await new Promise((resolve) => setTimeout(resolve, 0));
      },
      async notify(taskId, notifyOptions) {
        push({
          type: 'system',
          subtype: 'task_notification',
          task_id: taskId,
          status: notifyOptions.status,
          summary: notifyOptions.summary,
          output_file: '/tmp/fake-output',
          ...(notifyOptions.toolUseId === undefined
            ? {}
            : { tool_use_id: notifyOptions.toolUseId }),
          uuid: `uuid-task-notification-${String((serial += 1))}`,
          session_id: 'sess-mgr',
        } as unknown as SDKMessage);
        await new Promise((resolve) => setTimeout(resolve, 0));
      },
      async startTask(taskId, toolUseId) {
        push({
          type: 'system',
          subtype: 'task_started',
          task_id: taskId,
          tool_use_id: toolUseId,
          task_type: 'local_agent',
          uuid: `uuid-task-started-${String((serial += 1))}`,
          session_id: 'sess-mgr',
        } as unknown as SDKMessage);
        await new Promise((resolve) => setTimeout(resolve, 0));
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
        const iterator = (params.prompt as AsyncIterable<unknown>)[Symbol.asyncIterator]();
        for (;;) {
          const next = await iterator.next();
          if (next.done === true) break;
          inputs.push(JSON.stringify(next.value));
        }
        // 入力が閉じたら CLI も終わる（本物と同じ。境界での開き直しはこれを合図にする）
        push(null);
      })();
      for (;;) {
        const next = queue.shift();
        if (next === null) return;
        if (next !== undefined) {
          yield next;
          continue;
        }
        await new Promise<void>((resolve) => {
          wake = resolve;
        });
        wake = null;
      }
    }
    return Object.assign(generate(), {
      close: () => push(null),
      interrupt: async () => undefined,
    }) as unknown as Query;
  }) as unknown as typeof sdkQuery;
  return { fn, sessions };
}

let hosts: RunnerHost[] = [];

afterEach(async () => {
  vi.useRealTimers();
  await Promise.all(hosts.map((host) => host.shutdown().catch(() => undefined)));
  hosts = [];
});

async function start(): Promise<{ session: FakeSession; events: RunnerEvent[] }> {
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
  await host.start({ managerId: 'mgr-1', request: '走る', cwd: '/work/project' });
  await vi.waitFor(() => {
    if (sessions.length < 1) throw new Error('セッションがまだ開いていない');
  });
  return { session: sessions[0]!, events };
}

function postToolUse(options: Options, extra: Record<string, unknown> = {}) {
  const hook = options.hooks?.PostToolUse?.[0]?.hooks?.[0];
  if (hook === undefined) throw new Error('PostToolUse フックが登録されていない');
  return hook(
    {
      hook_event_name: 'PostToolUse',
      tool_name: 'Bash',
      tool_input: { command: 'ls' },
      tool_response: { stdout: '', stderr: '' },
      ...extra,
    } as never,
    undefined,
    { signal: new AbortController().signal },
  );
}

// 経緯（#7035）: かつては担当の道具の結果へ知らせを添えていた（PostToolUse の additionalContext）。
// いまは runner が入力の流れでマネージャーへ 1 回知らせる（synthetic の push）。担当の道具が終わった折に
// 流れへ入った知らせの文を返す（無ければ undefined）。道具の結果には何も添わない。
async function noticeOf(session: FakeSession): Promise<string | undefined> {
  const before = session.inputs.length;
  const result = await postToolUse(session.options);
  expect(result).toEqual({ continue: true });
  // 実時間で待たない（#2146）: 入力の流れが push を読み終えるまで、タスクの順番を数回譲るだけ
  for (let i = 0; i < 5; i += 1) await new Promise((resolve) => setTimeout(resolve, 0));
  const added = session.inputs.slice(before).join('\n');
  return added === '' ? undefined : added;
}

const notesOf = (events: RunnerEvent[], needle: string) =>
  events.filter((event) => event.type === 'note' && event.text.includes(needle));

describe('作業者だけが利用上限で落ちたとき、担当の道具の結果に知らせを添える（#4903）', () => {
  it('failed の通知が上限の文言なら、次の道具の結果に添え、日誌に note を1行。間隔内は二度添えない', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const { session, events } = await start();
    await session.notify('t-1', { status: 'failed', summary: LIMIT_TEXT });

    const first = await noticeOf(session);
    expect(first).toContain('作業者（task t-1）が利用上限で落ちた');
    expect(first).toContain(`原文: ${LIMIT_TEXT}`);
    expect(first).toContain('止める指示ではない');
    expect(notesOf(events, 'マネージャーへ「戻るまで')).toHaveLength(1);

    expect(await noticeOf(session)).toBeUndefined();
    vi.setSystemTime(Date.now() + WORKER_LIMIT_NOTICE_INTERVAL_MS + 1);
    expect(await noticeOf(session)).toBeUndefined();
    expect(notesOf(events, 'マネージャーへ「戻るまで')).toHaveLength(1);
  });

  it('作業者の assistant の errorCode（rate_limit）でも立つ。担当のターンが成功しても note がクローンへ運ばれる', async () => {
    const { session, events } = await start();
    await session.say(LIMIT_TEXT, { error: 'rate_limit', parentToolUseId: 'toolu-9' });
    await session.finish();

    const carried = events.filter(
      (event) =>
        event.type === 'note' &&
        event.notifyClone === true &&
        event.text.includes('利用上限で落ちた'),
    );
    expect(carried).toHaveLength(1);
    expect(events.some((event) => event.type === 'usage_notice')).toBe(false);
    expect(await noticeOf(session)).toContain('作業者（tool_use toolu-9）');
  });

  it('作業者の報告の本文が上限の話を引用しただけ（completed・errorCode なし）では立たない', async () => {
    const { session, events } = await start();
    await session.notify('t-2', { status: 'completed', summary: LIMIT_TEXT });
    await session.say(LIMIT_TEXT, { parentToolUseId: 'toolu-3' });
    await session.finish();

    expect(await postToolUse(session.options)).toEqual({ continue: true });
    expect(notesOf(events, '利用上限で落ちた')).toHaveLength(0);
  });
});

describe('同じ作業者の2つの合図を1つの知らせにそろえる（#4996）', () => {
  const lines = (events: RunnerEvent[]) => notesOf(events, 'だけが利用上限で落ちた');

  it('発言の拒否の印（parentToolUseId=X）と失敗通知（taskId=T・toolUseId=X）が両方来ても note は1つ', async () => {
    const { session, events } = await start();
    await session.say(LIMIT_TEXT, { error: 'rate_limit', parentToolUseId: 'toolu-X' });
    await session.notify('task-T', {
      status: 'failed',
      summary: `作業者が落ちた: ${LIMIT_TEXT}`,
      toolUseId: 'toolu-X',
    });
    expect(lines(events)).toHaveLength(1);
  });

  it('失敗通知に toolUseId が無くても、先の task_started（taskId=T・toolUseId=X）から同じ作業者と分かれば note は1つ', async () => {
    const { session, events } = await start();
    await session.startTask('task-T', 'toolu-X');
    await session.say(LIMIT_TEXT, { error: 'rate_limit', parentToolUseId: 'toolu-X' });
    await session.notify('task-T', {
      status: 'failed',
      summary: `作業者が落ちた: ${LIMIT_TEXT}`,
    });
    expect(lines(events)).toHaveLength(1);
  });

  it('違う作業者なら note は2つ', async () => {
    const { session, events } = await start();
    await session.say(LIMIT_TEXT, { error: 'rate_limit', parentToolUseId: 'toolu-X' });
    await session.notify('task-U', {
      status: 'failed',
      summary: LIMIT_TEXT,
      toolUseId: 'toolu-Y',
    });
    expect(lines(events)).toHaveLength(2);
  });

  // 再開された作業者: 同じ task_id のまま、通知の tool_use_id は再開した呼び出しの id、発言の parent_tool_use_id は最初の呼び出しの id
  const named = (context: string | undefined) =>
    (context?.match(/利用上限で落ちた（原文/g) ?? []).length;

  it('⭐ 再開された作業者: 発言の拒否（parentToolUseId=元の id・agentId=T）と失敗通知（toolUseId=別の id・taskId=T）で note は1つ、担当への知らせも1体ぶん', async () => {
    const { session, events } = await start();
    await session.say(LIMIT_TEXT, {
      error: 'rate_limit',
      parentToolUseId: 'toolu-first',
      agentId: 'task-T',
    });
    await session.notify('task-T', {
      status: 'failed',
      summary: `作業者が落ちた: ${LIMIT_TEXT}`,
      toolUseId: 'toolu-resumed',
    });
    expect(lines(events)).toHaveLength(1);
    const context = await noticeOf(session);
    expect(named(context)).toBe(1);
    expect(context).toContain('task task-T');
  });

  it('再開された作業者: 通知が先、発言が後でも note は1つ', async () => {
    const { session, events } = await start();
    await session.notify('task-T', {
      status: 'failed',
      summary: `作業者が落ちた: ${LIMIT_TEXT}`,
      toolUseId: 'toolu-resumed',
    });
    await session.say(LIMIT_TEXT, {
      error: 'rate_limit',
      parentToolUseId: 'toolu-first',
      agentId: 'task-T',
    });
    expect(lines(events)).toHaveLength(1);
    expect(named(await noticeOf(session))).toBe(1);
  });

  it('agent_id を出さない古い CLI でも、tool_use の id が一致していれば note は1つ', async () => {
    const { session, events } = await start();
    await session.say(LIMIT_TEXT, { error: 'rate_limit', parentToolUseId: 'toolu-X' });
    await session.notify('task-T', {
      status: 'failed',
      summary: `作業者が落ちた: ${LIMIT_TEXT}`,
      toolUseId: 'toolu-X',
    });
    expect(lines(events)).toHaveLength(1);
    expect(named(await noticeOf(session))).toBe(1);
  });

  it('task の id も tool_use の id も違う別の作業者2体なら、agentId があっても note は2つ・知らせも2体ぶん', async () => {
    const { session, events } = await start();
    await session.say(LIMIT_TEXT, {
      error: 'rate_limit',
      parentToolUseId: 'toolu-first',
      agentId: 'task-T',
    });
    await session.notify('task-U', {
      status: 'failed',
      summary: LIMIT_TEXT,
      toolUseId: 'toolu-other',
    });
    expect(lines(events)).toHaveLength(2);
    expect(named(await noticeOf(session))).toBe(2);
  });
});

describe('回転前の鍵で走っているセッションの作業者が落ちたとき（#5021）', () => {
  // 鍵の差し替えを受け取って境界を待っているセッション（`recycleForToken` の印が立つ）を作る。ターンは走らせたまま終えない
  async function startWaitingForBoundary(rotate: boolean | 'gh-only') {
    const dir = makeTempDirSync('alteroid-runner-worker-limit-');
    const events: RunnerEvent[] = [];
    const { fn, sessions } = fakeSdk();
    const credentials = createCredentialStore({
      dir: join(dir, 'creds'),
      seed: { CLAUDE_CODE_OAUTH_TOKEN: 'token-fake-old-000', GH_TOKEN: 'gh-fake-old-000' },
      names: ['CLAUDE_CODE_OAUTH_TOKEN', 'GH_TOKEN'],
    });
    const host = createRunnerHost({
      runnerId: 'runner-test',
      workspacePath: '/work/project',
      emit: (event) => events.push(event),
      queryFn: fn,
      env: { PATH: '/usr/bin' },
      credentials,
      outboxRoot: join(dir, 'outbox'),
      outboxStagedRoot: join(dir, 'outbox-staged'),
    });
    hosts.push(host);
    await host.start({ managerId: 'mgr-1', request: '走る', cwd: '/work/project' });
    await vi.waitFor(() => {
      if (sessions.length < 1) throw new Error('セッションがまだ開いていない');
    });
    if (rotate === 'gh-only') {
      await host.setCredentials([{ name: 'GH_TOKEN', value: 'gh-fake-new-111' }]);
    } else if (rotate) {
      await host.setCredentials([{ name: 'CLAUDE_CODE_OAUTH_TOKEN', value: 'token-fake-new-111' }]);
    }
    return { session: sessions[0]!, sessions, events, host };
  }

  // 開き直した後のセッションへ目印を送り、届くまで待ってから入力を返す。入力は届いた順なので、一言が入っていれば目印より前に並ぶ
  async function inputsAfterReopen(host: RunnerHost, sessions: FakeSession[]): Promise<string> {
    await vi.waitFor(() => {
      expect(sessions).toHaveLength(2);
    });
    await host.send('mgr-1', '目印-5046');
    await vi.waitFor(() => {
      expect(sessions[1]?.inputs.join('\n')).toContain('目印-5046');
    });
    return sessions[1]?.inputs.join('\n') ?? '';
  }

  const WEEKLY = "You've hit your weekly limit · resets Oct 22, 4pm (Asia/Tokyo)";
  const ONE_SENTENCE =
    'このセッションは、鍵の回転の後もまだ回転前の鍵で走っている（ターンの境界で新しい鍵へ移る）。作業者は古い鍵で落ちた見込みが高い。';

  const limitNotes = (events: RunnerEvent[]) =>
    events.filter(
      (event): event is Extract<RunnerEvent, { type: 'note' }> =>
        event.type === 'note' && event.notifyClone === true,
    );

  it('⭐ 印が立ったセッションで作業者が落ちると、note に1文と構造化した欄が載る。担当への添え書きは新しい文になる', async () => {
    const { session, events } = await startWaitingForBoundary(true);
    await session.say(WEEKLY, { error: 'rate_limit', parentToolUseId: 'toolu-1' });

    const [note] = limitNotes(events);
    expect(limitNotes(events)).toHaveLength(1);
    expect(note?.text).toContain(ONE_SENTENCE);
    expect(note?.workerLimit).toEqual({ raw: WEEKLY, preRotationKey: true });

    const context = await noticeOf(session);
    expect(context).toContain(
      '鍵は回っているので、このターンを終えれば新しい鍵で開き直る。' +
        '開き直すと、続きを促す一言が届く。' +
        '作業者を立て直すなら、ターンを終えて開き直った後にする（止める指示ではない）',
    );
    expect(context).not.toContain('戻るまで、作業者を立て直しても同じく落ちうる');
    expect(notesOf(events, '鍵は回っているので、このターンを終えれば')).toHaveLength(1);
  });

  it('⭐ 回転前の鍵で作業者が落ちたセッションは、ターンを終えて境界で開き直すと、続きを促す一言が入る（#5046）', async () => {
    const { session, sessions } = await startWaitingForBoundary(true);
    await session.say(WEEKLY, { error: 'rate_limit', parentToolUseId: 'toolu-1' });
    await session.finish();

    await vi.waitFor(() => {
      expect(sessions).toHaveLength(2);
      expect(sessions[1]?.inputs.join('\n')).toContain(
        '回転前の鍵のまま作業者が利用上限で落ちていた',
      );
    });
    expect(sessions[1]?.inputs.join('\n')).toContain('未コミットの変更が残っていないか');
    // 一言は新しい鍵のセッションにだけ入る（古い鍵のセッションへは入れない）
    expect(sessions[0]?.inputs.join('\n')).not.toContain('回転前の鍵のまま作業者');
  });

  it('⭐ 開き直した後の続きを促す一言（alteroid が組んだもの）は isSynthetic: true で SDK へ渡る', async () => {
    const { session, sessions } = await startWaitingForBoundary(true);
    await session.say(WEEKLY, { error: 'rate_limit', parentToolUseId: 'toolu-1' });
    await session.finish();

    await vi.waitFor(() => {
      expect(sessions).toHaveLength(2);
      expect(sessions[1]?.inputs.join('\n')).toContain('回転前の鍵のまま作業者');
    });
    const nudge = sessions[1]?.inputs.find((input) => input.includes('回転前の鍵のまま作業者'));
    expect(nudge).toContain('"isSynthetic":true');
  });

  it('（対照）作業者が落ちていなければ、境界で開き直しても一言は入らない', async () => {
    const { session, sessions, host } = await startWaitingForBoundary(true);
    await session.finish();

    expect(await inputsAfterReopen(host, sessions)).not.toContain('回転前の鍵のまま作業者');
  });

  it('（対照）Claude の鍵以外（GH_TOKEN）だけの差し替えで開き直した回は、作業者が落ちていても一言は入れない', async () => {
    const { session, sessions, host } = await startWaitingForBoundary('gh-only');
    await session.say(WEEKLY, { error: 'rate_limit', parentToolUseId: 'toolu-1' });
    await session.finish();

    expect(await inputsAfterReopen(host, sessions)).not.toContain('回転前の鍵のまま作業者');
  });

  it('印が無ければ、今までと同じ文のまま（1文も欄の真も載らない）', async () => {
    const { session, events } = await start();
    await session.say(WEEKLY, { error: 'rate_limit', parentToolUseId: 'toolu-1' });

    const [note] = limitNotes(events);
    expect(note?.text).not.toContain(ONE_SENTENCE);
    expect(note?.workerLimit).toEqual({ raw: WEEKLY, preRotationKey: false });

    const context = await noticeOf(session);
    expect(context).toContain('戻るまで、作業者を立て直しても同じく落ちうる');
    expect(context).not.toContain('鍵は回っているので');
  });

  it('Claude の鍵以外（GH_TOKEN）だけが差し替わった回は、境界を待っていても「回転前の鍵」とは言わない', async () => {
    const { session, events } = await startWaitingForBoundary('gh-only');
    await session.say(WEEKLY, { error: 'rate_limit', parentToolUseId: 'toolu-1' });

    const [note] = limitNotes(events);
    expect(note?.text).not.toContain(ONE_SENTENCE);
    expect(note?.workerLimit).toEqual({ raw: WEEKLY, preRotationKey: false });

    const context = await noticeOf(session);
    expect(context).toContain('戻るまで、作業者を立て直しても同じく落ちうる');
    expect(context).not.toContain('鍵は回っているので');
  });

  it('同じ作業者の2つの合図が来ても note は1つのまま（#4996 の寄せを壊さない）', async () => {
    const { session, events } = await startWaitingForBoundary(true);
    await session.say(WEEKLY, { error: 'rate_limit', parentToolUseId: 'toolu-X' });
    await session.notify('task-T', { status: 'failed', summary: WEEKLY, toolUseId: 'toolu-X' });
    expect(limitNotes(events)).toHaveLength(1);
  });
});

describe('担当の枠の判定に応答の本文を使わない（#4934）', () => {
  // assistant.error だけが失敗の印で、result は成功（本文は作業者の上限の原文の引用）の形
  it('作業者の上限の原文を引用した応答が別の理由で失敗しても、担当の usage_notice は出ない', async () => {
    const { session, events } = await start();
    await session.say('過負荷', { error: 'overloaded' });
    await session.finish(`作業者が落ちた: ${LIMIT_TEXT}`);

    await vi.waitFor(() => {
      if (!events.some((event) => event.type === 'report')) throw new Error('報告がまだ無い');
    });
    expect(events.some((event) => event.type === 'usage_notice')).toBe(false);
  });

  it('SDK の失敗の文言（assistant.error の本文）が上限の形なら、今どおり usage_notice が出る', async () => {
    const { session, events } = await start();
    await session.say(LIMIT_TEXT, { error: 'overloaded' });
    await session.finish('本文');

    await vi.waitFor(() => {
      if (!events.some((event) => event.type === 'usage_notice')) throw new Error('まだ出ていない');
    });
  });
});
