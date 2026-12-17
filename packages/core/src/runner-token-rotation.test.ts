import { join } from 'node:path';

import type { Options, Query, SDKMessage, query as sdkQuery } from '@anthropic-ai/claude-agent-sdk';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';

import { makeTempDirSync } from '../../../vitest.tmpdir.js';

import { createCredentialStore, fingerprintOf } from './credentials.js';
import { withEffectiveMcpServers } from './mcp-config-file.test-support.js';
import { PEER_MCP_SERVER_NAME } from './peer-broker.js';
import { createRunnerHost, type RunnerHost, type RunnerHostOptions } from './runner.js';
import { runnerManagerStateSchema, type RunnerEvent } from './runner-protocol.js';
import { steppedClock } from './stepped-clock.test-support.js';

interface FakeManagerSession {
  inputs: readonly string[];
  say(text: string): void;
  ask(toolName: string, input: Record<string, unknown>): void;
  backgroundTasksChanged(tasks: readonly { id: string; taskType: string }[]): void;
  restartInit(sessionId: string): void;
  finish(text: string, options?: { subtype?: string; isError?: boolean }): void;
  crash(): void;
}

function fakeSdk(opts: { abortOnInputClose?: boolean; skipInit?: boolean } = {}): {
  fn: typeof sdkQuery;
  sessions: FakeManagerSession[];
  startedOptions: Options[];
} {
  const abortOnInputClose = opts.abortOnInputClose ?? false;
  const sessions: FakeManagerSession[] = [];
  const startedOptions: Options[] = [];
  let seq = 0;

  const fn = ((params: { prompt: unknown; options?: Options }) => {
    const isFirstSession = sessions.length === 0;
    startedOptions.push(withEffectiveMcpServers(params.options as Options));
    const label =
      (params.options as Options | undefined)?.resume ?? `sess-${String(sessions.length + 1)}`;
    const iterator = (params.prompt as AsyncIterable<{ message: { content: unknown } }>)[
      Symbol.asyncIterator
    ]();
    const inputs: string[] = [];
    const queued: SDKMessage[] = [];
    let wake: (() => void) | null = null;
    let crashed = false;
    const notify = () => {
      const w = wake;
      wake = null;
      w?.();
    };
    const push = (message: SDKMessage) => {
      queued.push(message);
      notify();
    };

    const session: FakeManagerSession = {
      inputs,
      say(text) {
        push({
          type: 'assistant',
          message: { role: 'assistant', content: [{ type: 'text', text }] },
          parent_tool_use_id: null,
          session_id: label,
          uuid: `uuid-say-${String(++seq)}`,
        } as unknown as SDKMessage);
      },
      backgroundTasksChanged(tasks) {
        push({
          type: 'system',
          subtype: 'background_tasks_changed',
          tasks: tasks.map((task) => ({
            task_id: task.id,
            task_type: task.taskType,
            description: '',
          })),
          session_id: label,
          uuid: `uuid-bg-${String(++seq)}`,
        } as unknown as SDKMessage);
      },
      ask(toolName, input) {
        const canUseTool = params.options?.canUseTool;
        if (canUseTool === undefined) throw new Error('canUseTool が配線されていない');
        // await しない: 確認を開いたまま答えない状態を作るため。
        void canUseTool(toolName, input, {
          signal: new AbortController().signal,
          toolUseID: `tool-${String(++seq)}`,
          requestId: `req-${String(++seq)}`,
        } as never);
      },
      restartInit(sessionId) {
        push({
          type: 'system',
          subtype: 'init',
          session_id: sessionId,
          uuid: `uuid-init-restart-${String(++seq)}`,
        } as unknown as SDKMessage);
      },
      finish(text, options = {}) {
        push({
          type: 'result',
          subtype: options.subtype ?? 'success',
          result: text,
          session_id: label,
          uuid: `uuid-result-${String(++seq)}`,
          ...(options.isError === undefined ? {} : { is_error: options.isError }),
        } as unknown as SDKMessage);
      },
      crash() {
        crashed = true;
        notify();
      },
    };
    sessions.push(session);

    async function* generate(): AsyncGenerator<SDKMessage, void> {
      if (!(opts.skipInit === true && isFirstSession)) {
        yield {
          type: 'system',
          subtype: 'init',
          session_id: label,
          uuid: `uuid-init-${String(sessions.length)}`,
        } as unknown as SDKMessage;
      }

      let pendingInput = iterator.next();
      for (;;) {
        const current = await pendingInput;
        if (current.done === true) return;
        inputs.push(String(current.value.message.content));

        // 読み先行: `#inputStream` の境界判定が「ターンが走っている」状態で発火するのは、この形のときだけ。
        const lookahead = iterator.next();

        let sawResult = false;
        while (!sawResult) {
          if (crashed) return;
          const queuedNext = queued.shift();
          if (queuedNext !== undefined) {
            if (queuedNext.type === 'result') sawResult = true;
            yield queuedNext;
            continue;
          }
          if (abortOnInputClose) {
            const raced = await Promise.race([
              lookahead.then(() => 'closed' as const),
              new Promise<'wake'>((resolve) => {
                wake = () => resolve('wake');
              }),
            ]);
            if (raced === 'closed') return;
          } else {
            await new Promise<void>((resolve) => {
              wake = resolve;
            });
          }
        }

        pendingInput = lookahead;
      }
    }

    const generator = generate();
    return Object.assign(generator, {
      close: () => undefined,
      interrupt: async () => undefined,
    }) as unknown as Query;
  }) as unknown as typeof sdkQuery;

  return { fn, sessions, startedOptions };
}

interface OutOfBandSession {
  /** このセッションの入力（prompt のストリーム）に届いた本文。 */
  inputs: readonly string[];
  say(text: string): void;
  backgroundTasksChanged(tasks: readonly { id: string; taskType: string }[]): void;
  /** 背景処理の完了の知らせ（`task_notification`）。 */
  taskNotification(taskId: string, outputFile: string): void;
  /** CLI が自分で始めたターンの頭の `init`。 */
  turnInit(): void;
  finish(text: string, options?: { subtype?: string; isError?: boolean }): void;
}

function fakeSdkOutOfBand(): {
  fn: typeof sdkQuery;
  sessions: OutOfBandSession[];
  startedOptions: Options[];
} {
  const sessions: OutOfBandSession[] = [];
  const startedOptions: Options[] = [];
  let seq = 0;

  const fn = ((params: { prompt: unknown; options?: Options }) => {
    startedOptions.push(withEffectiveMcpServers(params.options as Options));
    const label =
      (params.options as Options | undefined)?.resume ?? `sess-${String(sessions.length + 1)}`;

    let emit: ((message: SDKMessage | null) => void) | null = null;
    let outputEnded = false;
    const buffered: SDKMessage[] = [];
    const push = (message: SDKMessage) => {
      if (emit) {
        const resolve = emit;
        emit = null;
        resolve(message);
      } else {
        buffered.push(message);
      }
    };
    // `emit` は必ずこの関数越しに解決する: 場所ごとに書くと、閉包を跨いだ `emit` の型の絞り込みが崩れる。
    const endOutput = () => {
      if (emit) {
        const resolve = emit;
        emit = null;
        resolve(null);
      }
    };

    const inputs: string[] = [];
    const session: OutOfBandSession = {
      inputs,
      taskNotification(taskId, outputFile) {
        push({
          type: 'system',
          subtype: 'task_notification',
          task_id: taskId,
          status: 'completed',
          output_file: outputFile,
          summary: '完了',
          session_id: label,
          uuid: `uuid-task-notification-${String(++seq)}`,
        } as unknown as SDKMessage);
      },
      turnInit() {
        push({
          type: 'system',
          subtype: 'init',
          session_id: label,
          uuid: `uuid-init-turn-${String(++seq)}`,
        } as unknown as SDKMessage);
      },
      say(text) {
        push({
          type: 'assistant',
          message: { role: 'assistant', content: [{ type: 'text', text }] },
          parent_tool_use_id: null,
          session_id: label,
          uuid: `uuid-say-${String(++seq)}`,
        } as unknown as SDKMessage);
      },
      backgroundTasksChanged(tasks) {
        push({
          type: 'system',
          subtype: 'background_tasks_changed',
          tasks: tasks.map((task) => ({
            task_id: task.id,
            task_type: task.taskType,
            description: '',
          })),
          session_id: label,
          uuid: `uuid-bg-${String(++seq)}`,
        } as unknown as SDKMessage);
      },
      finish(text, options = {}) {
        push({
          type: 'result',
          subtype: options.subtype ?? 'success',
          result: text,
          session_id: label,
          uuid: `uuid-result-${String(++seq)}`,
          ...(options.isError === undefined ? {} : { is_error: options.isError }),
        } as unknown as SDKMessage);
      },
    };
    sessions.push(session);

    async function* generate(): AsyncGenerator<SDKMessage, void> {
      yield {
        type: 'system',
        subtype: 'init',
        session_id: label,
        uuid: `uuid-init-${String(sessions.length)}`,
      } as unknown as SDKMessage;

      for (;;) {
        const next = buffered.shift();
        if (next !== undefined) {
          yield next;
          continue;
        }
        if (outputEnded) return;
        const message = await new Promise<SDKMessage | null>((resolve) => {
          if (outputEnded) {
            resolve(null);
            return;
          }
          emit = resolve;
        });
        if (message === null) return;
        yield message;
      }
    }

    // 入力側を読み続けるのは必須: 読まないと本物の `#inputStream` が駆動されず、境界判定が走らない。
    void (async () => {
      const iterator = (params.prompt as AsyncIterable<{ message: { content: unknown } }>)[
        Symbol.asyncIterator
      ]();
      for (;;) {
        const next = await iterator.next();
        if (next.done === true) {
          outputEnded = true;
          endOutput();
          return;
        }
        inputs.push(String(next.value.message.content));
      }
    })();

    const generator = generate();
    return Object.assign(generator, {
      close: endOutput,
      interrupt: async () => undefined,
    }) as unknown as Query;
  }) as unknown as typeof sdkQuery;

  return { fn, sessions, startedOptions };
}

let dir: string;
let hosts: RunnerHost[] = [];

beforeEach(() => {
  dir = makeTempDirSync('alteroid-runner-token-rotation-');
});

afterEach(async () => {
  await Promise.all(hosts.map((host) => host.shutdown().catch(() => undefined)));
  hosts = [];
});

const OLD_TOKEN = 'token-fake-old-000';

// 既定の根（os.tmpdir() 配下の共有の名前）に触らない: runner の器では root 所有で作れず、余計な note が出るため
function outboxRoots(): { outboxRoot: string; outboxStagedRoot: string } {
  return { outboxRoot: join(dir, 'outbox'), outboxStagedRoot: join(dir, 'outbox-staged') };
}

function setup(
  fakeOpts?: Parameters<typeof fakeSdk>[0],
  extra: Pick<RunnerHostOptions, 'peer' | 'codexHome'> = {},
) {
  const events: RunnerEvent[] = [];
  const { fn, sessions, startedOptions } = fakeSdk(fakeOpts);
  const credentials = createCredentialStore({
    dir: join(dir, 'creds'),
    seed: { CLAUDE_CODE_OAUTH_TOKEN: OLD_TOKEN },
    names: ['CLAUDE_CODE_OAUTH_TOKEN'],
  });
  const host = createRunnerHost({
    runnerId: 'runner-test',
    workspacePath: '/work/project',
    emit: (event) => events.push(event),
    queryFn: fn,
    env: { PATH: '/usr/bin' },
    credentials,
    ...outboxRoots(),
    ...extra,
  });
  hosts.push(host);
  return { host, events, sessions, startedOptions };
}

async function nthSession(
  sessions: readonly FakeManagerSession[],
  index: number,
): Promise<FakeManagerSession> {
  return vi.waitFor(() => {
    const found = sessions[index];
    if (!found) {
      throw new Error(`${String(index + 1)}本目のセッションがまだ開いていない`);
    }
    return found;
  });
}

/**
 * 背景処理がターンの外で終わった直後は、CLI が完了の知らせで自分からターンを起こす（借り）ので、畳み直しは猶予
 * （`inputCloseOwedWakeGraceMs`）の間だけ控える（`runner-idle-cli-release.test.ts` の「鍵の付け替えの畳み直しも…」）。
 * この偽の CLI は自分からターンを起こさないので、猶予が過ぎてから畳み直す形を見る試験は短い猶予を渡す。
 */
const SHORT_OWED_WAKE_GRACE = { inputCloseOwedWakeGraceMs: 30 } as const;

function setupOutOfBand(extra: Pick<RunnerHostOptions, 'inputCloseOwedWakeGraceMs'> = {}) {
  const events: RunnerEvent[] = [];
  const { fn, sessions, startedOptions } = fakeSdkOutOfBand();
  const credentials = createCredentialStore({
    dir: join(dir, 'creds-oob'),
    seed: { CLAUDE_CODE_OAUTH_TOKEN: OLD_TOKEN },
    names: ['CLAUDE_CODE_OAUTH_TOKEN'],
  });
  const host = createRunnerHost({
    runnerId: 'runner-test',
    workspacePath: '/work/project',
    emit: (event) => events.push(event),
    queryFn: fn,
    env: { PATH: '/usr/bin' },
    credentials,
    ...outboxRoots(),
    ...extra,
  });
  hosts.push(host);
  return { host, events, sessions, startedOptions };
}

async function nthOutOfBandSession(
  sessions: readonly OutOfBandSession[],
  index: number,
): Promise<OutOfBandSession> {
  return vi.waitFor(() => {
    const found = sessions[index];
    if (!found) {
      throw new Error(`${String(index + 1)}本目のセッションがまだ開いていない`);
    }
    return found;
  });
}

type ReportEvent = Extract<RunnerEvent, { type: 'report' }>;
type NoteEvent = Extract<RunnerEvent, { type: 'note' }>;

async function reportEvents(
  events: readonly RunnerEvent[],
  expected: number,
): Promise<ReportEvent[]> {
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

async function tick(ms = 20): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

describe('認証トークンを回した後、走行中のマネージャーのセッションを畳んで開き直す', () => {
  it('⚠️ ターンの途中では畳まない。走っているターンは最後まで走る', async () => {
    const s = setup({ abortOnInputClose: true });
    await s.host.start({ managerId: 'mgr-1', request: '調べて', cwd: '/work/project' });
    const first = await nthSession(s.sessions, 0);
    await tick(10);

    await s.host.setCredentials([{ name: 'CLAUDE_CODE_OAUTH_TOKEN', value: 'token-fake-new-111' }]);
    await tick();

    expect(s.sessions).toHaveLength(1);

    first.say('わかった');
    first.finish('わかった');

    const [report] = await reportEvents(s.events, 1);
    expect(report?.text).toContain('わかった');
  });

  it('ターンの境界で、指紋が変わったときだけ畳んで開き直す（同じ指紋では開き直さない）', async () => {
    const s = setup({ abortOnInputClose: true });
    await s.host.start({ managerId: 'mgr-1', request: '調べて', cwd: '/work/project' });
    const first = await nthSession(s.sessions, 0);
    await tick(10);

    await s.host.setCredentials([{ name: 'CLAUDE_CODE_OAUTH_TOKEN', value: OLD_TOKEN }]);
    await tick();
    expect(s.sessions).toHaveLength(1);

    await s.host.setCredentials([{ name: 'CLAUDE_CODE_OAUTH_TOKEN', value: 'token-fake-new-222' }]);
    await tick();
    expect(s.sessions).toHaveLength(1);

    first.say('わかった');
    first.finish('わかった');
    await reportEvents(s.events, 1);

    await nthSession(s.sessions, 1);
    expect(s.sessions).toHaveLength(2);
    expect(s.startedOptions[1]?.env?.CLAUDE_CODE_OAUTH_TOKEN).toBe('token-fake-new-222');
    expect(s.startedOptions[1]?.resume).toBe('sess-1');
    expect(s.startedOptions[0]?.resume).toBeUndefined();
  });

  it('同じ指紋を何度渡しても開き直さない（再接続の追いつかせが繰り返し呼んでも壊れない）', async () => {
    const s = setup();
    await s.host.start({ managerId: 'mgr-1', request: '調べて', cwd: '/work/project' });
    const first = await nthSession(s.sessions, 0);
    first.say('わかった');
    first.finish('わかった');
    await reportEvents(s.events, 1);

    await s.host.setCredentials([{ name: 'CLAUDE_CODE_OAUTH_TOKEN', value: OLD_TOKEN }]);
    await s.host.setCredentials([{ name: 'CLAUDE_CODE_OAUTH_TOKEN', value: OLD_TOKEN }]);
    await s.host.setCredentials([{ name: 'CLAUDE_CODE_OAUTH_TOKEN', value: OLD_TOKEN }]);
    await tick(40);

    expect(s.sessions).toHaveLength(1);
  });

  it('認証トークン以外の名前（任意の名前・GH_TOKEN）が増えても、ターンの境界で畳んで新しい env で開き直す', async () => {
    const s = setup();
    await s.host.start({ managerId: 'mgr-1', request: '調べて', cwd: '/work/project' });
    const first = await nthSession(s.sessions, 0);
    first.say('わかった');
    first.finish('わかった');
    await reportEvents(s.events, 1);
    expect(s.sessions).toHaveLength(1);

    await s.host.setCredentials([
      { name: 'GH_TOKEN', value: 'ghp-fake-new-1' },
      { name: 'MY_CUSTOM_VAR', value: 'custom-1' },
    ]);

    await nthSession(s.sessions, 1);
    expect(s.startedOptions[1]?.env?.GH_TOKEN).toBe('ghp-fake-new-1');
    expect(s.startedOptions[1]?.env?.MY_CUSTOM_VAR).toBe('custom-1');
    expect(s.startedOptions[1]?.resume).toBe('sess-1');
  });

  it('認証トークン以外の名前の値が変わっても畳む。同じ値の書き直しでは畳まない', async () => {
    const s = setup();
    await s.host.setCredentials([{ name: 'GH_TOKEN', value: 'ghp-fake-v1' }]);
    await s.host.start({ managerId: 'mgr-1', request: '調べて', cwd: '/work/project' });
    const first = await nthSession(s.sessions, 0);
    first.say('わかった');
    first.finish('わかった');
    await reportEvents(s.events, 1);

    await s.host.setCredentials([{ name: 'GH_TOKEN', value: 'ghp-fake-v1' }]);
    await tick(40);
    expect(s.sessions).toHaveLength(1);

    await s.host.setCredentials([{ name: 'GH_TOKEN', value: 'ghp-fake-v2' }]);
    await nthSession(s.sessions, 1);
    expect(s.startedOptions[1]?.env?.GH_TOKEN).toBe('ghp-fake-v2');
  });

  it('削除（空値）も変更として畳む。開き直した env からその名前は消えている', async () => {
    const s = setup();
    await s.host.setCredentials([{ name: 'GH_TOKEN', value: 'ghp-fake-v1' }]);
    await s.host.start({ managerId: 'mgr-1', request: '調べて', cwd: '/work/project' });
    const first = await nthSession(s.sessions, 0);
    first.say('わかった');
    first.finish('わかった');
    await reportEvents(s.events, 1);
    expect(s.startedOptions[0]?.env?.GH_TOKEN).toBe('ghp-fake-v1');

    await s.host.setCredentials([{ name: 'GH_TOKEN', value: '' }]);

    await nthSession(s.sessions, 1);
    expect(s.startedOptions[1]?.env).not.toHaveProperty('GH_TOKEN');
  });

  it('ターンの途中では、認証トークン以外の更新でも畳まない（走っているターンは最後まで走る）', async () => {
    const s = setup({ abortOnInputClose: true });
    await s.host.start({ managerId: 'mgr-1', request: '調べて', cwd: '/work/project' });
    const first = await nthSession(s.sessions, 0);
    await tick(10);

    await s.host.setCredentials([{ name: 'MY_CUSTOM_VAR', value: 'custom-1' }]);
    await tick();
    expect(s.sessions).toHaveLength(1);

    first.say('わかった');
    first.finish('わかった');
    const [report] = await reportEvents(s.events, 1);
    expect(report?.text).toContain('わかった');
    await nthSession(s.sessions, 1);
    expect(s.startedOptions[1]?.env?.MY_CUSTOM_VAR).toBe('custom-1');
  });

  it('確認待ちが在るあいだは畳まない。答えて片付いた境界で畳む', async () => {
    const s = setup();
    await s.host.start({ managerId: 'mgr-1', request: '調べて', cwd: '/work/project' });
    const first = await nthSession(s.sessions, 0);

    first.ask('Bash', { command: 'echo hi' });
    first.finish('確認をお願いします');
    const [firstReport] = await reportEvents(s.events, 1);
    expect(firstReport?.status).toBe('waiting_human');

    await s.host.setCredentials([{ name: 'CLAUDE_CODE_OAUTH_TOKEN', value: 'token-fake-new-333' }]);
    await tick(30);
    expect(s.sessions).toHaveLength(1);

    const requestId = s.host.list()[0]?.waiting[0]?.requestId;
    if (requestId === undefined) throw new Error('waiting が見つからない');
    await s.host.answer('mgr-1', { requestId, decision: 'allow', message: 'どうぞ' });
    await tick();
    expect(s.sessions).toHaveLength(1);

    // 偽 SDK は「1つの入力 ⟹ 1ターン」しか表せないので、答えた後の続きは新しい入力にする。
    await s.host.send('mgr-1', '続けて');
    await tick(10);
    first.say('実行した');
    first.finish('実行した');
    await reportEvents(s.events, 2);

    await nthSession(s.sessions, 1);
    expect(s.startedOptions[1]?.env?.CLAUDE_CODE_OAUTH_TOKEN).toBe('token-fake-new-333');
  });

  it('背景処理が生きているあいだは畳まない。片付いた境界で畳む', async () => {
    const s = setup();
    await s.host.start({ managerId: 'mgr-1', request: '調べて', cwd: '/work/project' });
    const first = await nthSession(s.sessions, 0);

    first.backgroundTasksChanged([{ id: 'bg-1', taskType: 'shell' }]);
    first.say('完了を待つ');
    first.finish('完了を待つ');
    const [firstReport] = await reportEvents(s.events, 1);
    expect(firstReport?.awaitingBackground).toBeDefined();

    await s.host.setCredentials([{ name: 'CLAUDE_CODE_OAUTH_TOKEN', value: 'token-fake-new-444' }]);
    await tick(30);
    expect(s.sessions).toHaveLength(1);

    await s.host.send('mgr-1', '続けて');
    await tick(10);
    first.backgroundTasksChanged([]);
    first.say('続けました');
    first.finish('続けました');
    await reportEvents(s.events, 2);

    await nthSession(s.sessions, 1);
    expect(s.startedOptions[1]?.env?.CLAUDE_CODE_OAUTH_TOKEN).toBe('token-fake-new-444');
  });

  it('#sessionId がまだ無ければ畳まない。session_started の後は畳む', async () => {
    const s = setup({ skipInit: true });
    await s.host.start({ managerId: 'mgr-1', request: '調べて', cwd: '/work/project' });
    const first = await nthSession(s.sessions, 0);

    first.say('init を一度も見ていない状態で終える');
    first.finish('init を一度も見ていない状態で終える');
    const [firstReport] = await reportEvents(s.events, 1);
    expect(firstReport?.status).toBe('done');
    expect(s.host.list()[0]?.sessionId).toBeUndefined();

    await s.host.setCredentials([{ name: 'CLAUDE_CODE_OAUTH_TOKEN', value: 'token-fake-new-555' }]);
    await tick(30);
    expect(s.sessions).toHaveLength(1);

    first.restartInit('sess-late');
    await s.host.send('mgr-1', 'つづき');
    await tick(10);
    first.say('つづきの結果');
    first.finish('つづきの結果');
    await reportEvents(s.events, 2);

    await nthSession(s.sessions, 1);
    expect(s.startedOptions[1]?.env?.CLAUDE_CODE_OAUTH_TOKEN).toBe('token-fake-new-555');
    expect(s.startedOptions[1]?.resume).toBe('sess-late');
  });

  it('跡（note）を1本出す。値も指紋の照合結果も書かない', async () => {
    const s = setup();
    await s.host.start({ managerId: 'mgr-1', request: '調べて', cwd: '/work/project' });
    const first = await nthSession(s.sessions, 0);
    first.say('わかった');
    first.finish('わかった');
    await reportEvents(s.events, 1);

    await s.host.setCredentials([{ name: 'CLAUDE_CODE_OAUTH_TOKEN', value: 'token-fake-new-666' }]);
    await tick(30);
    await nthSession(s.sessions, 1);

    const notes = s.events.filter((event): event is NoteEvent => event.type === 'note');
    expect(notes).toHaveLength(1);
    expect(notes[0]?.text).toContain('認証トークン');
    expect(notes[0]?.text).not.toContain('token-fake-new-666');
    expect(notes[0]?.text).not.toContain(OLD_TOKEN);
    expect(notes[0]?.tokenRotation).toBe(true);
  });

  /**
   * 印を `#recycleForToken` 1本にしない: 意図が立ったまま境界が来る前に SDK
   * が自分の理由で閉じると、畳み直しと誤認して嘘の `note` を出し、答えていない
   * 確認を道連れに開き直す。`#endedInputForTokenRotation` との2本で見分ける。
   */
  it('⚠️ 印が立っている最中に SDK が自分の理由で閉じても、畳み直しとして開き直さない（note も出ない）', async () => {
    const s = setup();
    await s.host.start({ managerId: 'mgr-1', request: '調べて', cwd: '/work/project' });
    const first = await nthSession(s.sessions, 0);

    first.ask('Bash', { command: 'echo hi' });
    await tick();
    expect(s.host.list()[0]?.status).toBe('waiting_human');

    await s.host.setCredentials([{ name: 'CLAUDE_CODE_OAUTH_TOKEN', value: 'token-fake-new-777' }]);
    await tick();
    expect(s.sessions).toHaveLength(1);

    first.crash();

    await vi.waitFor(() => {
      const found = s.events.filter((event) => event.type === 'closed');
      if (found.length === 0) throw new Error('closed がまだ届いていない');
      return found;
    });

    expect(s.sessions).toHaveLength(1);
    const notes = s.events.filter((event): event is NoteEvent => event.type === 'note');
    expect(notes).toHaveLength(0);
  });

  it('畳み直しの後もマネージャーは使える（closed が出ない・新しいセッションに入力が届く）', async () => {
    const s = setup();
    await s.host.start({ managerId: 'mgr-1', request: '調べて', cwd: '/work/project' });
    const first = await nthSession(s.sessions, 0);
    first.say('わかった');
    first.finish('わかった');
    await reportEvents(s.events, 1);

    await s.host.setCredentials([{ name: 'CLAUDE_CODE_OAUTH_TOKEN', value: 'token-fake-new-888' }]);
    const second = await nthSession(s.sessions, 1);

    expect(s.events.some((event) => event.type === 'closed')).toBe(false);

    await s.host.send('mgr-1', 'つづけて');
    await vi.waitFor(() => {
      if (!second.inputs.includes('つづけて')) {
        throw new Error('新しいセッションに入力が届いていない');
      }
    });

    second.say('つづけました');
    second.finish('つづけました');
    const reports = await reportEvents(s.events, 2);
    expect(reports[1]?.text).toContain('つづけました');
    expect(s.events.some((event) => event.type === 'closed')).toBe(false);
  });

  it('⚠️ 新しい入力を伴わない、背景処理の完了だけでも起こす（#apply の background_tasks 枝）', async () => {
    const s = setupOutOfBand(SHORT_OWED_WAKE_GRACE);
    await s.host.start({ managerId: 'mgr-1', request: '調べて', cwd: '/work/project' });
    const first = await nthOutOfBandSession(s.sessions, 0);

    first.backgroundTasksChanged([{ id: 'bg-1', taskType: 'shell' }]);
    first.say('完了を待つ');
    first.finish('完了を待つ');
    const [firstReport] = await reportEvents(s.events, 1);
    expect(firstReport?.awaitingBackground).toBeDefined();

    await s.host.setCredentials([{ name: 'CLAUDE_CODE_OAUTH_TOKEN', value: 'token-fake-new-999' }]);
    await tick(30);
    expect(s.sessions).toHaveLength(1);

    first.backgroundTasksChanged([]);

    const second = await nthOutOfBandSession(s.sessions, 1);
    expect(s.sessions).toHaveLength(2);
    expect(s.startedOptions[1]?.env?.CLAUDE_CODE_OAUTH_TOKEN).toBe('token-fake-new-999');
    expect(s.startedOptions[1]?.resume).toBe('sess-1');
    // 起こしたのは CLI のプロセスまでではなく担当まで: 前のプロセスで回るはずだった完了のターンの代わりが、新しいセッションに1通届く
    await vi.waitFor(() => {
      expect(second.inputs).toHaveLength(1);
    });
    expect(second.inputs[0]).toContain('id=bg-1');
  });

  // 閉じるかの判定（`#atInputCloseBoundary`）と、起こし直すタイマーを張る判定（`#wakeAfterOwedGrace`）が別々に時刻を読んでいた（#6985）。
  // 猶予の境目でその間に 1ms 進むと、前者は「まだ 1ms 残るので控える」、後者は「残り 0 なのでタイマーは要らない」となり、
  // 読み手は二度と起きない（別の入力が来るまで畳み直さない）。本物の setTimeout は Date.now で測って 1ms 早く発火することがある。
  it('⚠️ 猶予の境目で時刻が 1ms 進んでも、起こし直して畳み直す（タイマーで起きた判定が「残り 1ms」を読んだ回）', async () => {
    const grace = SHORT_OWED_WAKE_GRACE.inputCloseOwedWakeGraceMs;
    const clock = steppedClock();
    try {
      const s = setupOutOfBand(SHORT_OWED_WAKE_GRACE);
      await s.host.start({ managerId: 'mgr-1', request: '調べて', cwd: '/work/project' });
      const first = await nthOutOfBandSession(s.sessions, 0);

      first.backgroundTasksChanged([{ id: 'bg-1', taskType: 'shell' }]);
      first.say('完了を待つ');
      first.finish('完了を待つ');
      await reportEvents(s.events, 1);

      await s.host.setCredentials([
        { name: 'CLAUDE_CODE_OAUTH_TOKEN', value: 'token-fake-new-998' },
      ]);
      await tick(30);
      expect(s.sessions).toHaveLength(1);

      // 借りを止めた時刻に生じさせる。読み手は「残り grace ms」でタイマーを張る
      clock.freeze();
      first.backgroundTasksChanged([]);
      await tick(5);
      expect(s.sessions).toHaveLength(1);

      // タイマーで起きた判定の1回目の読みは猶予の 1ms 手前、以後は猶予ちょうど
      clock.readsNext(grace - 1, grace);
      await nthOutOfBandSession(s.sessions, 1);
      expect(s.startedOptions[1]?.env?.CLAUDE_CODE_OAUTH_TOKEN).toBe('token-fake-new-998');
    } finally {
      clock.restore();
    }
  });

  /**
   * 開き直しが、背景処理の完了で CLI が起こすはずだったターンを潰す形（mgr-229d2118 で疑った止まり方）。
   * 作業者を待ってターンを閉じた担当の印が立っている間に作業者が終わると、背景処理が0本になった瞬間が境界になり、
   * 完了の知らせは畳んだ前のプロセスに残る。新しいセッションに何も入れないと、担当は `manager_send` が来るまで黙る。
   */
  it('⚠️ 作業者の完了の知らせを読む前に畳み直したら、新しいセッションへ代わりの一言を1通入れる（出力の置き場所つき）', async () => {
    const s = setupOutOfBand(SHORT_OWED_WAKE_GRACE);
    await s.host.start({ managerId: 'mgr-1', request: '作業者に任せて', cwd: '/work/project' });
    const first = await nthOutOfBandSession(s.sessions, 0);

    first.backgroundTasksChanged([{ id: 'agent-1', taskType: 'local_agent' }]);
    first.say('作業者の完了の通知を待つ');
    first.finish('作業者の完了の通知を待つ');
    const [firstReport] = await reportEvents(s.events, 1);
    expect(firstReport?.awaitingBackground).toBeDefined();

    await s.host.setCredentials([{ name: 'CLAUDE_CODE_OAUTH_TOKEN', value: 'token-fake-new-321' }]);
    await tick(30);
    expect(s.sessions).toHaveLength(1);

    first.taskNotification('agent-1', '/tmp/agent-1.output');
    first.backgroundTasksChanged([]);

    const second = await nthOutOfBandSession(s.sessions, 1);
    await vi.waitFor(() => {
      expect(second.inputs).toHaveLength(1);
    });
    expect(second.inputs[0]).toContain('id=agent-1');
    expect(second.inputs[0]).toContain('/tmp/agent-1.output');
    expect(second.inputs[0]).toContain('待っていても来ない');
    await tick(30);
    expect(second.inputs).toHaveLength(1);
  });

  it('前のプロセスが完了の知らせでターンを回し終えてから閉じたなら、新しいセッションには何も入れない（二重に起こさない）', async () => {
    const s = setupOutOfBand();
    await s.host.start({ managerId: 'mgr-1', request: '作業者に任せて', cwd: '/work/project' });
    const first = await nthOutOfBandSession(s.sessions, 0);

    first.backgroundTasksChanged([{ id: 'agent-1', taskType: 'local_agent' }]);
    first.say('作業者の完了の通知を待つ');
    first.finish('作業者の完了の通知を待つ');
    await reportEvents(s.events, 1);

    await s.host.setCredentials([{ name: 'CLAUDE_CODE_OAUTH_TOKEN', value: 'token-fake-new-654' }]);
    await tick(30);

    // CLI が知らせで自分のターンを始め、その途中で一覧が空になる（境界が真になり入力が閉じる）。ターンは最後まで走って結果を出す
    first.taskNotification('agent-1', '/tmp/agent-1.output');
    first.turnInit();
    first.say('作業者の結果を読んだ');
    first.backgroundTasksChanged([]);
    first.finish('作業者の結果を読んだ');

    const reports = await reportEvents(s.events, 2);
    expect(reports[1]?.text).toContain('作業者の結果を読んだ');
    const second = await nthOutOfBandSession(s.sessions, 1);
    await tick(30);
    expect(second.inputs).toHaveLength(0);
  });

  it('背景処理を抱えていない担当の畳み直しでは、新しいセッションに何も入れない（手の空いた担当を起こさない）', async () => {
    const s = setupOutOfBand();
    await s.host.start({ managerId: 'mgr-1', request: '調べて', cwd: '/work/project' });
    const first = await nthOutOfBandSession(s.sessions, 0);
    first.say('終わった');
    first.finish('終わった');
    await reportEvents(s.events, 1);

    await s.host.setCredentials([{ name: 'CLAUDE_CODE_OAUTH_TOKEN', value: 'token-fake-new-987' }]);
    const second = await nthOutOfBandSession(s.sessions, 1);
    await tick(30);
    expect(second.inputs).toHaveLength(0);
  });
});

describe('resume が生きた旧プロセスへ短絡したかを応答で名乗る（#2877）', () => {
  it('⚠️ 境界に達していない旧セッションへ resume すると、旧プロセスへ流れ、reusedLiveSession: true が返る', async () => {
    const s = setup();
    await s.host.start({ managerId: 'mgr-1', request: '調べて', cwd: '/work/project' });
    const first = await nthSession(s.sessions, 0);
    first.backgroundTasksChanged([{ id: 'bg-1', taskType: 'shell' }]);
    first.say('完了を待つ');
    first.finish('完了を待つ');
    await reportEvents(s.events, 1);
    await s.host.setCredentials([
      { name: 'CLAUDE_CODE_OAUTH_TOKEN', value: 'token-fake-new-2877' },
    ]);

    const resumed = await s.host.resume({
      managerId: 'mgr-1',
      sessionId: 'sess-1',
      cwd: '/work/project',
      request: '調べて',
      message: '続けて',
    });

    expect(resumed.reusedLiveSession).toBe(true);
    await vi.waitFor(() => {
      if (!first.inputs.includes('続けて')) throw new Error('旧プロセスに届いていない');
    });
    expect(s.startedOptions).toHaveLength(1);
    first.backgroundTasksChanged([]);
    first.finish('終わり');
  });

  it('生きたセッションが居なければ新しい SDK が起き、reusedLiveSession: false が返る', async () => {
    const s = setup();

    const resumed = await s.host.resume({
      managerId: 'mgr-9',
      sessionId: 'sess-9',
      cwd: '/work/project',
      request: '調べて',
      message: '続けて',
    });

    expect(resumed.reusedLiveSession).toBe(false);
    const opened = await nthSession(s.sessions, 0);
    opened.finish('終わり');
    expect(s.startedOptions[0]?.resume).toBe('sess-9');
    expect(s.startedOptions[0]?.env?.CLAUDE_CODE_OAUTH_TOKEN).toBe(OLD_TOKEN);
  });
});

describe('list() が、セッションが起動時に掴んだ鍵の指紋を運ぶ（#2877 PR2）', () => {
  it('起動時の鍵の指紋を返す。値そのものは載せない', async () => {
    const s = setup();
    await s.host.start({ managerId: 'mgr-1', request: '調べて', cwd: '/work/project' });
    const first = await nthSession(s.sessions, 0);

    const [state] = s.host.list();

    expect(state?.tokenFingerprint).toBe(fingerprintOf(OLD_TOKEN));
    expect(JSON.stringify(s.host.list())).not.toContain(OLD_TOKEN);
    first.finish('終わり');
  });

  it('⚠️ 鍵が回っても、境界に達していない旧セッションは古い指紋のまま。畳み直した後は新しい指紋', async () => {
    const s = setupOutOfBand(SHORT_OWED_WAKE_GRACE);
    await s.host.start({ managerId: 'mgr-1', request: '調べて', cwd: '/work/project' });
    const first = await nthOutOfBandSession(s.sessions, 0);
    first.backgroundTasksChanged([{ id: 'bg-1', taskType: 'shell' }]);
    first.say('完了を待つ');
    first.finish('完了を待つ');
    await reportEvents(s.events, 1);
    const NEW_TOKEN = 'token-fake-new-2877-fp';
    await s.host.setCredentials([{ name: 'CLAUDE_CODE_OAUTH_TOKEN', value: NEW_TOKEN }]);

    expect(s.host.list()[0]?.tokenFingerprint).toBe(fingerprintOf(OLD_TOKEN));

    first.backgroundTasksChanged([]);
    await nthOutOfBandSession(s.sessions, 1);
    expect(s.host.list()[0]?.tokenFingerprint).toBe(fingerprintOf(NEW_TOKEN));
    expect(JSON.stringify(s.host.list())).not.toContain(NEW_TOKEN);
  });
});

describe('古い daemon の schema が、tokenFingerprint 付きの応答を落とさず読める（#2877 PR2）', () => {
  // 本物の schema を `omit` しない: 本物が strict でないことに頼らず、古い形を手で再現する。
  const legacyRunnerManagerStateSchema = z.object({
    managerId: z.string(),
    status: z.string(),
    cwd: z.string(),
    request: z.string(),
    waiting: z.array(
      z.object({
        requestId: z.string(),
        summary: z.string(),
        kind: z.string(),
        askedAt: z.string(),
      }),
    ),
    sessionId: z.string().optional(),
    liveBackgroundTasks: z.number().int().nonnegative().optional(),
  });

  it('本物の新しい runner の state()（tokenFingerprint 付き）を、古い schema がそのまま読める', async () => {
    const s = setup();
    await s.host.start({ managerId: 'mgr-1', request: '調べて', cwd: '/work/project' });
    const first = await nthSession(s.sessions, 0);
    const listed = s.host.list();
    expect(listed[0]?.tokenFingerprint).toBe(fingerprintOf(OLD_TOKEN));

    const parsed = z.array(legacyRunnerManagerStateSchema).safeParse(listed);

    expect(parsed.success).toBe(true);
    expect(parsed.data?.[0]).toMatchObject({
      managerId: 'mgr-1',
      status: listed[0]?.status,
      cwd: '/work/project',
      request: '調べて',
      waiting: [],
    });
    first.finish('終わり');
  });

  it('将来だれかが本物の schema を .strict() にしたら落ちる（未知の欄を捨てて読めること自体を固定する）', () => {
    const withFutureField = {
      managerId: 'mgr-1',
      status: 'running',
      cwd: '/work/project',
      request: '調べて',
      waiting: [],
      liveBackgroundTasks: 0,
      tokenFingerprint: 'aaaaaaaaaaaa',
      someFutureField: 'まだ誰も知らない欄',
    };

    const parsed = runnerManagerStateSchema.safeParse(withFutureField);

    expect(parsed.success).toBe(true);
    expect(parsed.data).toMatchObject({ managerId: 'mgr-1', cwd: '/work/project' });
  });
});

describe('Codex の資格が届いた・外れたら、走行中のマネージャーをターンの境界で組み直して peer の道具を出し入れする（#4118）', () => {
  const peerNames = (options: Options | undefined): string[] =>
    Object.keys((options?.mcpServers as Record<string, unknown> | undefined) ?? {});

  function setupWithPeer() {
    return setup(
      { abortOnInputClose: true },
      {
        codexHome: join(dir, 'codex-home'),
        peer: {
          openSocket: async () => ({
            socketPath: '/run/alteroid/peer/peer.sock',
            register: () => 'tok',
            close: () => undefined,
          }),
          reportsUsage: () => true,
          childEntry: '/app/relay.js',
        },
      },
    );
  }

  it('ログインが届いても走っているターンは畳まず、境界で開き直したセッションに peer が載る', async () => {
    const s = setupWithPeer();
    await s.host.start({ managerId: 'mgr-1', request: '調べて', cwd: '/work/project' });
    const first = await nthSession(s.sessions, 0);
    await tick(10);
    expect(peerNames(s.startedOptions[0])).toEqual([]);

    await s.host.setCodexAuth({ value: '{}', revision: 'r1' });
    await tick();
    expect(s.sessions).toHaveLength(1);

    first.say('わかった');
    first.finish('わかった');
    await reportEvents(s.events, 1);
    await nthSession(s.sessions, 1);
    expect(peerNames(s.startedOptions[1])).toEqual([PEER_MCP_SERVER_NAME]);
    expect(s.startedOptions[1]?.resume).toBe('sess-1');
  });

  it('ログアウトでも走っているターンは畳まず、境界で開き直したセッションから peer が消える', async () => {
    const s = setupWithPeer();
    await s.host.setCodexAuth({ value: '{}', revision: 'r1' });
    await s.host.start({ managerId: 'mgr-1', request: '調べて', cwd: '/work/project' });
    const first = await nthSession(s.sessions, 0);
    await tick(10);
    expect(peerNames(s.startedOptions[0])).toEqual([PEER_MCP_SERVER_NAME]);

    await s.host.setCodexAuth(null);
    await tick();
    expect(s.sessions).toHaveLength(1);

    first.say('わかった');
    first.finish('わかった');
    await reportEvents(s.events, 1);
    await nthSession(s.sessions, 1);
    expect(peerNames(s.startedOptions[1])).toEqual([]);
  });

  it('トークンの更新（ログインのまま版だけ変わる）では開き直さない', async () => {
    const s = setupWithPeer();
    await s.host.setCodexAuth({ value: '{}', revision: 'r1' });
    await s.host.start({ managerId: 'mgr-1', request: '調べて', cwd: '/work/project' });
    const first = await nthSession(s.sessions, 0);
    await tick(10);
    expect(peerNames(s.startedOptions[0])).toEqual([PEER_MCP_SERVER_NAME]);

    await s.host.setCodexAuth({ value: '{"refreshed":true}', revision: 'r2' });
    first.say('わかった');
    first.finish('わかった');
    await reportEvents(s.events, 1);
    await tick();
    expect(s.sessions).toHaveLength(1);
  });
});

describe('セッション単位の鍵（#6633）: 作業単位に割り当てた鍵は host の現役より上に重なり、host の回転で畳まれない', () => {
  const ASSIGNED = 'token-fake-assigned-777';

  function setupWithGh() {
    const events: RunnerEvent[] = [];
    const { fn, sessions, startedOptions } = fakeSdk({ abortOnInputClose: true });
    const credentials = createCredentialStore({
      dir: join(dir, 'creds-6633'),
      seed: { CLAUDE_CODE_OAUTH_TOKEN: OLD_TOKEN, GH_TOKEN: 'gh-fake-old' },
      names: ['CLAUDE_CODE_OAUTH_TOKEN', 'GH_TOKEN'],
    });
    const host = createRunnerHost({
      runnerId: 'runner-test',
      workspacePath: '/work/project',
      emit: (event) => events.push(event),
      queryFn: fn,
      env: { PATH: '/usr/bin' },
      credentials,
      ...outboxRoots(),
    });
    hosts.push(host);
    return { host, events, sessions, startedOptions };
  }

  async function finishFirstTurn(s: ReturnType<typeof setupWithGh>): Promise<void> {
    const first = await nthSession(s.sessions, 0);
    first.say('わかった');
    first.finish('わかった');
    await reportEvents(s.events, 1);
  }

  it('start に鍵が在れば、そのセッションはその鍵で起き、指紋もその鍵を名乗る', async () => {
    const s = setupWithGh();
    await s.host.start({
      managerId: 'mgr-1',
      request: '調べて',
      cwd: '/work/project',
      agentToken: { value: ASSIGNED },
    });
    await nthSession(s.sessions, 0);

    expect(s.startedOptions[0]?.env?.CLAUDE_CODE_OAUTH_TOKEN).toBe(ASSIGNED);
    expect(s.startedOptions[0]?.env?.GH_TOKEN).toBe('gh-fake-old');
    const state = s.host.list().find((entry) => entry.managerId === 'mgr-1');
    expect(state?.tokenFingerprint).toBe(fingerprintOf(ASSIGNED));
  });

  it('鍵が無い start は従来どおり host の鍵で起きる（failover の挙動を変えない）', async () => {
    const s = setupWithGh();
    await s.host.start({ managerId: 'mgr-1', request: '調べて', cwd: '/work/project' });
    await nthSession(s.sessions, 0);

    expect(s.startedOptions[0]?.env?.CLAUDE_CODE_OAUTH_TOKEN).toBe(OLD_TOKEN);
  });

  it('host の Claude の鍵が回っても、自分の鍵を持つセッションは畳まれず、回転の note も出ない', async () => {
    const s = setupWithGh();
    await s.host.start({
      managerId: 'mgr-1',
      request: '調べて',
      cwd: '/work/project',
      agentToken: { value: ASSIGNED },
    });
    await finishFirstTurn(s);

    await s.host.setCredentials([{ name: 'CLAUDE_CODE_OAUTH_TOKEN', value: 'token-fake-new-888' }]);
    await tick(40);

    expect(s.sessions).toHaveLength(1);
    expect(
      s.events.filter((event) => event.type === 'note' && event.tokenRotation === true),
    ).toEqual([]);
  });

  it('Claude 以外の鍵が変われば畳み直すが、開き直したセッションも自分の鍵のまま走る', async () => {
    const s = setupWithGh();
    await s.host.start({
      managerId: 'mgr-1',
      request: '調べて',
      cwd: '/work/project',
      agentToken: { value: ASSIGNED },
    });
    await finishFirstTurn(s);

    await s.host.setCredentials([
      { name: 'CLAUDE_CODE_OAUTH_TOKEN', value: 'token-fake-new-999' },
      { name: 'GH_TOKEN', value: 'gh-fake-new' },
    ]);
    await nthSession(s.sessions, 1);

    expect(s.startedOptions[1]?.env?.CLAUDE_CODE_OAUTH_TOKEN).toBe(ASSIGNED);
    expect(s.startedOptions[1]?.env?.GH_TOKEN).toBe('gh-fake-new');
    expect(s.startedOptions[1]?.resume).toBe('sess-1');
  });

  it('同じ host に鍵を持つセッションと持たないセッションが並べば、回転で畳まれるのは持たないほうだけ', async () => {
    const s = setupWithGh();
    await s.host.start({
      managerId: 'mgr-own',
      request: '調べて',
      cwd: '/work/project',
      agentToken: { value: ASSIGNED },
    });
    const own = await nthSession(s.sessions, 0);
    own.say('わかった');
    own.finish('わかった');
    await s.host.start({ managerId: 'mgr-host', request: '調べて', cwd: '/work/project' });
    const hostKeyed = await nthSession(s.sessions, 1);
    hostKeyed.say('わかった');
    hostKeyed.finish('わかった');
    await reportEvents(s.events, 2);

    await s.host.setCredentials([{ name: 'CLAUDE_CODE_OAUTH_TOKEN', value: 'token-fake-new-aaa' }]);
    await nthSession(s.sessions, 2);
    await tick(40);

    expect(s.sessions).toHaveLength(3);
    expect(s.startedOptions[2]?.env?.CLAUDE_CODE_OAUTH_TOKEN).toBe('token-fake-new-aaa');
    expect(s.startedOptions[2]?.resume).toBe('sess-2');
  });

  it('作り直しの resume に鍵が在れば、新しいセッションはその鍵で起きる', async () => {
    const s = setupWithGh();
    await s.host.resume({
      managerId: 'mgr-1',
      sessionId: 'sess-prev',
      request: '調べて',
      cwd: '/work/project',
      message: '続けて',
      agentToken: { value: ASSIGNED },
    });
    await nthSession(s.sessions, 0);

    expect(s.startedOptions[0]?.env?.CLAUDE_CODE_OAUTH_TOKEN).toBe(ASSIGNED);
    expect(s.startedOptions[0]?.resume).toBe('sess-prev');
  });
});
