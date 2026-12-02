import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import type {
  HookCallback,
  Options,
  Query,
  SDKMessage,
  query as sdkQuery,
} from '@anthropic-ai/claude-agent-sdk';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { makeTempDirSync } from '../../../vitest.tmpdir.js';

import { createCredentialStore } from './credentials.js';
import { createRunnerHost, type RunnerHost, type RunnerHostOptions } from './runner.js';
import type { RunnerEvent } from './runner-protocol.js';

// done のまま手が空いた担当の CLI は、次の入力を待って生き続ける。その木は回収から生きた委譲として守られ、
// 担当が名簿に居る限り器の pids を占め続けた（2026-12-01T04:05Z ごろ、runner-primary で fork が pids の上限に断られ、担当2本が SIGABRT で落ちた）。

type FirstTurn = 'plain' | 'background' | 'ask';

interface Started {
  options: Options;
  loaded: Promise<unknown>;
  inputs: string[];
  /** 入力が閉じられ、CLI が終わった。 */
  ended: boolean;
}

function fakeSdk(opts: {
  firstTurn?: FirstTurn;
  transcriptPath?: () => string | undefined;
  /** 本物の SDK と同じく、CLI が終わったら resume の一時ディレクトリを消す。 */
  onEnded?: () => void;
}) {
  const started: Started[] = [];
  let seq = 0;

  const fn = ((params: { prompt: unknown; options?: Options }) => {
    const options = params.options ?? {};
    const index = started.length;
    const label = options.resume ?? `sess-${String(index + 1)}`;
    const loaded =
      options.resume !== undefined && options.sessionStore !== undefined
        ? Promise.resolve(options.sessionStore.load({ projectKey: 'p', sessionId: options.resume }))
        : Promise.resolve(undefined);
    const record: Started = { options, loaded, inputs: [], ended: false };
    started.push(record);

    async function* generate(): AsyncGenerator<SDKMessage, void> {
      await loaded;
      yield {
        type: 'system',
        subtype: 'init',
        session_id: label,
        uuid: `uuid-init-${String(++seq)}`,
      } as unknown as SDKMessage;
      const iterator = (params.prompt as AsyncIterable<{ message: { content: unknown } }>)[
        Symbol.asyncIterator
      ]();
      let turn = 0;
      try {
        for (;;) {
          const next = await iterator.next();
          if (next.done === true) return;
          record.inputs.push(String(next.value.message.content));
          const path = opts.transcriptPath?.();
          if (path !== undefined) {
            const hook = options.hooks?.PostToolUse?.[0]?.hooks?.[0] as HookCallback | undefined;
            await hook?.(
              { tool_name: 'Bash', tool_input: {}, transcript_path: path } as never,
              undefined,
              { signal: new AbortController().signal } as never,
            );
          }
          const firstTurnOfFirstCli = index === 0 && turn === 0;
          turn += 1;
          if (firstTurnOfFirstCli && opts.firstTurn === 'background') {
            yield {
              type: 'system',
              subtype: 'background_tasks_changed',
              tasks: [{ task_id: 'bg-1', task_type: 'local_bash', description: '' }],
              session_id: label,
              uuid: `uuid-bg-${String(++seq)}`,
            } as unknown as SDKMessage;
          }
          if (firstTurnOfFirstCli && opts.firstTurn === 'ask') {
            const canUseTool = options.canUseTool;
            if (canUseTool === undefined) throw new Error('canUseTool が配線されていない');
            // await しない: 確認を開いたまま答えない状態を作るため
            void canUseTool('Bash', { command: 'echo hi' }, {
              signal: new AbortController().signal,
              toolUseID: `tool-${String(++seq)}`,
              requestId: `req-${String(++seq)}`,
            } as never);
            await new Promise((resolve) => setTimeout(resolve, 0));
          }
          yield {
            type: 'assistant',
            message: { role: 'assistant', content: [{ type: 'text', text: '済んだ' }] },
            parent_tool_use_id: null,
            session_id: label,
            uuid: `uuid-say-${String(++seq)}`,
          } as unknown as SDKMessage;
          yield {
            type: 'result',
            subtype: 'success',
            result: '済んだ',
            session_id: label,
            uuid: `uuid-result-${String(++seq)}`,
          } as unknown as SDKMessage;
        }
      } finally {
        record.ended = true;
        opts.onEnded?.();
      }
    }

    return Object.assign(generate(), {
      close: () => undefined,
      interrupt: async () => undefined,
    }) as unknown as Query;
  }) as unknown as typeof sdkQuery;

  return { fn, started };
}

const TRANSCRIPT_ENTRIES = [
  { type: 'user', message: { role: 'user', content: 'PR を作って' } },
  { type: 'assistant', message: { role: 'assistant', content: 'PR #77 を作った' } },
];

let dir: string;
let hosts: RunnerHost[] = [];

beforeEach(() => {
  dir = makeTempDirSync('alteroid-runner-idle-cli-release-');
});

afterEach(async () => {
  await Promise.all(hosts.map((host) => host.shutdown().catch(() => undefined)));
  hosts = [];
});

function setup(
  sdk: Pick<ReturnType<typeof fakeSdk>, 'fn'>,
  extra: Pick<
    RunnerHostOptions,
    'idleCliReleaseAfterMs' | 'readPidsFn' | 'inputCloseOwedWakeGraceMs'
  > = {},
) {
  const events: RunnerEvent[] = [];
  const host = createRunnerHost({
    runnerId: 'runner-test',
    workspacePath: '/work/project',
    emit: (event) => events.push(event),
    queryFn: sdk.fn,
    env: { PATH: '/usr/bin' },
    credentials: createCredentialStore({
      dir: join(dir, 'creds'),
      seed: { CLAUDE_CODE_OAUTH_TOKEN: 'token-fake-000' },
      names: ['CLAUDE_CODE_OAUTH_TOKEN'],
    }),
    outboxRoot: join(dir, 'outbox'),
    outboxStagedRoot: join(dir, 'outbox-staged'),
    idleCliReleaseCheckIntervalMs: 10,
    idleCliReleaseAfterMs: 0,
    ...extra,
  });
  hosts.push(host);
  return { host, events };
}

async function firstReport(events: readonly RunnerEvent[]): Promise<void> {
  await vi.waitFor(() => {
    if (!events.some((event) => event.type === 'report')) throw new Error('1ターン目の報告待ち');
  });
}

function releaseNotes(events: readonly RunnerEvent[]): RunnerEvent[] {
  return events.filter(
    (event) => event.type === 'note' && event.text.includes('手が空いた CLI を畳んだ'),
  );
}

async function settle(ms = 80): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

describe('done のまま手が空いた担当の CLI を畳み、次の入力で resume して開き直す', () => {
  it('手が空いた done の担当の CLI を畳む。名簿には done のまま残り、closed は出ない', async () => {
    const sdk = fakeSdk({});
    const { host, events } = setup(sdk);
    await host.start({ managerId: 'mgr-1', request: '調べて', cwd: '/work/project' });
    await firstReport(events);

    await vi.waitFor(() => {
      if (sdk.started[0]?.ended !== true) throw new Error('CLI がまだ畳まれていない');
    });
    expect(releaseNotes(events)).toHaveLength(1);
    expect(host.list()).toMatchObject([{ managerId: 'mgr-1', status: 'done' }]);
    expect(events.some((event) => event.type === 'closed')).toBe(false);
    expect(sdk.started).toHaveLength(1);
  });

  it('畳んだ担当へ送った一言は、同じ会話を resume した新しい CLI へ届く', async () => {
    const sdk = fakeSdk({});
    const { host, events } = setup(sdk);
    await host.start({ managerId: 'mgr-1', request: '調べて', cwd: '/work/project' });
    await firstReport(events);
    await vi.waitFor(() => {
      if (sdk.started[0]?.ended !== true) throw new Error('CLI がまだ畳まれていない');
    });

    expect(await host.send('mgr-1', 'つづけて')).toBe(true);
    await vi.waitFor(() => {
      if (!(sdk.started[1]?.inputs ?? []).includes('つづけて')) {
        throw new Error('開き直した CLI に入力が届いていない');
      }
    });
    expect(sdk.started[1]?.options.resume).toBe('sess-1');
    await vi.waitFor(() => {
      if (events.filter((event) => event.type === 'report').length < 2) {
        throw new Error('2ターン目の報告待ち');
      }
    });
    expect(events.some((event) => event.type === 'closed')).toBe(false);
  });

  it('手が空いてから期限が来るまでは畳まない', async () => {
    const sdk = fakeSdk({});
    const { host, events } = setup(sdk, { idleCliReleaseAfterMs: 60 * 60_000 });
    await host.start({ managerId: 'mgr-1', request: '調べて', cwd: '/work/project' });
    await firstReport(events);
    await settle();

    expect(sdk.started[0]?.ended).toBe(false);
    expect(releaseNotes(events)).toHaveLength(0);
  });

  it('器の pids が逼迫していれば、期限を待たずに畳む', async () => {
    const sdk = fakeSdk({});
    const { host, events } = setup(sdk, {
      idleCliReleaseAfterMs: 60 * 60_000,
      readPidsFn: async () => ({ current: 950, max: 1000 }),
    });
    await host.start({ managerId: 'mgr-1', request: '調べて', cwd: '/work/project' });
    await firstReport(events);

    await vi.waitFor(() => {
      if (sdk.started[0]?.ended !== true) throw new Error('CLI がまだ畳まれていない');
    });
    expect(releaseNotes(events)).toHaveLength(1);
  });

  it('pids に余裕があれば、期限の前に畳まない', async () => {
    const sdk = fakeSdk({});
    const { host, events } = setup(sdk, {
      idleCliReleaseAfterMs: 60 * 60_000,
      readPidsFn: async () => ({ current: 300, max: 1000 }),
    });
    await host.start({ managerId: 'mgr-1', request: '調べて', cwd: '/work/project' });
    await firstReport(events);
    await settle();

    expect(sdk.started[0]?.ended).toBe(false);
  });

  it('背景処理が生きている担当は畳まない（完了の知らせを受け取る CLI が居なくなるため）', async () => {
    const sdk = fakeSdk({ firstTurn: 'background' });
    const { host, events } = setup(sdk);
    await host.start({ managerId: 'mgr-1', request: '調べて', cwd: '/work/project' });
    await firstReport(events);
    await settle();

    expect(host.list()[0]?.liveBackgroundTasks).toBe(1);
    expect(sdk.started[0]?.ended).toBe(false);
    expect(releaseNotes(events)).toHaveLength(0);
  });

  it('確認待ちの担当は畳まない', async () => {
    const sdk = fakeSdk({ firstTurn: 'ask' });
    const { host, events } = setup(sdk);
    await host.start({ managerId: 'mgr-1', request: '調べて', cwd: '/work/project' });
    await firstReport(events);
    await settle();

    expect(host.list()[0]?.status).toBe('waiting_human');
    expect(sdk.started[0]?.ended).toBe(false);
  });

  // `stop()` は `closed` を出さない（デーモンが止めた側で、`runner-stop-finish-order.test.ts` が同じ形を固定している）。畳んだ担当でも同じ
  it('畳んだ担当を止めると名簿から消え、closed は出ず、CLI は開き直さない', async () => {
    const sdk = fakeSdk({});
    const { host, events } = setup(sdk);
    await host.start({ managerId: 'mgr-1', request: '調べて', cwd: '/work/project' });
    await firstReport(events);
    await vi.waitFor(() => {
      if (sdk.started[0]?.ended !== true) throw new Error('CLI がまだ畳まれていない');
    });

    await host.stop('mgr-1');
    expect(events.some((event) => event.type === 'closed')).toBe(false);
    expect(host.list()).toHaveLength(0);
    await settle(30);
    expect(sdk.started).toHaveLength(1);
  });
});

interface Gate {
  promise: Promise<void>;
  open: () => void;
}

function gate(): Gate {
  let open!: () => void;
  const promise = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { promise, open };
}

interface WakeStarted {
  options: Options;
  inputs: string[];
  /** runner が入力を閉じた（畳む・止める）。CLI のターンの途中でも立つ */
  inputClosed: boolean;
}

/**
 * 背景処理の完了で、CLI が alteroid の入力なしに自分でターンを起こす形の偽の SDK。
 * 本物の CLI と同じく、ターンの途中でも入力の終わりを見る（読む口を出力と別に回す）。
 * 1本目の CLI の1ターン目は背景処理を1本残して閉じ、以後は試験が門を開けるたびに次へ進む:
 * `bgDone` で背景処理が終わり（ターンの外）、`cliTurnStart` で CLI が知らせでターンを起こし、`cliTurnEnd` でそのターンが終わる。
 */
function cliWakeSdk() {
  const started: WakeStarted[] = [];
  const gates = { bgDone: gate(), cliTurnStart: gate(), cliTurnEnd: gate() };
  let seq = 0;

  const fn = ((params: { prompt: unknown; options?: Options }) => {
    const options = params.options ?? {};
    const index = started.length;
    const label = options.resume ?? `sess-${String(index + 1)}`;
    const record: WakeStarted = { options, inputs: [], inputClosed: false };
    started.push(record);

    const iterator = (params.prompt as AsyncIterable<{ message: { content: unknown } }>)[
      Symbol.asyncIterator
    ]();
    const queue: string[] = [];
    let wake: (() => void) | undefined;
    const inputEnded = gate();
    void (async () => {
      for (;;) {
        const next = await iterator.next();
        if (next.done === true) {
          record.inputClosed = true;
          inputEnded.open();
          wake?.();
          return;
        }
        const text = String(next.value.message.content);
        record.inputs.push(text);
        queue.push(text);
        wake?.();
      }
    })();
    async function nextInput(): Promise<string | undefined> {
      while (queue.length === 0) {
        if (record.inputClosed) return undefined;
        await new Promise<void>((resolve) => {
          wake = resolve;
        });
      }
      return queue.shift();
    }

    const init = (): SDKMessage =>
      ({
        type: 'system',
        subtype: 'init',
        session_id: label,
        uuid: `uuid-init-${String(++seq)}`,
      }) as unknown as SDKMessage;
    const backgroundTasks = (ids: string[]): SDKMessage =>
      ({
        type: 'system',
        subtype: 'background_tasks_changed',
        tasks: ids.map((id) => ({ task_id: id, task_type: 'local_bash', description: '' })),
        session_id: label,
        uuid: `uuid-bg-${String(++seq)}`,
      }) as unknown as SDKMessage;
    function* say(text: string): Generator<SDKMessage> {
      yield {
        type: 'assistant',
        message: { role: 'assistant', content: [{ type: 'text', text }] },
        parent_tool_use_id: null,
        session_id: label,
        uuid: `uuid-say-${String(++seq)}`,
      } as unknown as SDKMessage;
      yield {
        type: 'result',
        subtype: 'success',
        result: text,
        session_id: label,
        uuid: `uuid-result-${String(++seq)}`,
      } as unknown as SDKMessage;
    }

    async function* generate(): AsyncGenerator<SDKMessage, void> {
      yield init();
      if ((await nextInput()) === undefined) return;
      if (index === 0) {
        yield backgroundTasks(['bg-1']);
        yield* say('門を背景で回した。終わったら見る');
        await gates.bgDone.promise;
        // ターンの外で背景処理が終わる。続きのターンは CLI が自分で起こす
        yield backgroundTasks([]);
        await Promise.race([gates.cliTurnStart.promise, inputEnded.promise]);
        // ターンを起こす前に入力が閉じられたら、知らせを読まずに終わる
        if (record.inputClosed) return;
        yield init();
        await gates.cliTurnEnd.promise;
        yield* say('門の出力を読んだ。通っていた');
      } else {
        yield* say('済んだ');
      }
      for (;;) {
        if ((await nextInput()) === undefined) return;
        yield* say('済んだ');
      }
    }

    return Object.assign(generate(), {
      close: () => undefined,
      interrupt: async () => undefined,
    }) as unknown as Query;
  }) as unknown as typeof sdkQuery;

  return { fn, started, gates };
}

describe('背景処理の完了で CLI が自分から起こすターンの前後では、done のままでも CLI を畳まない', () => {
  let opened: ReturnType<typeof cliWakeSdk>[] = [];

  afterEach(() => {
    // 門を開けて偽の CLI を終わらせる: 開けないと、止めるときに読み手が終わらないため
    for (const sdk of opened) {
      sdk.gates.bgDone.open();
      sdk.gates.cliTurnStart.open();
      sdk.gates.cliTurnEnd.open();
    }
    opened = [];
  });

  function wakeSetup(
    extra: Pick<RunnerHostOptions, 'inputCloseOwedWakeGraceMs'> = {},
  ): ReturnType<typeof cliWakeSdk> & ReturnType<typeof setup> {
    const sdk = cliWakeSdk();
    opened.push(sdk);
    const { host, events } = setup(sdk, extra);
    return { ...sdk, host, events };
  }

  it('背景処理が終わってから、CLI が起こしたターンが終わるまでは入力を閉じず、終わってから畳む', async () => {
    const { host, events, started, gates } = wakeSetup();
    await host.start({ managerId: 'mgr-1', request: '門を回して', cwd: '/work/project' });
    await firstReport(events);
    await settle();
    expect(started[0]?.inputClosed).toBe(false);
    expect(host.list()[0]?.status).toBe('done');

    // 完了の知らせを CLI がまだ読んでいない間: 閉じると知らせが閉じたプロセスに残り、開き直すのは次の入力が来たときだけになる
    gates.bgDone.open();
    await settle();
    expect(host.list()[0]?.liveBackgroundTasks).toBe(0);
    expect(host.list()[0]?.status).toBe('done');
    expect(started[0]?.inputClosed).toBe(false);

    // CLI が自分で起こしたターンの途中: 閉じると、以後の呼び出しがフックを問い合わせられず1件ずつ取り消される（ターンは止まらない）
    gates.cliTurnStart.open();
    await settle();
    expect(host.list()[0]?.status).toBe('done');
    expect(started[0]?.inputClosed).toBe(false);
    expect(releaseNotes(events)).toHaveLength(0);

    gates.cliTurnEnd.open();
    await vi.waitFor(() => {
      if (started[0]?.inputClosed !== true) throw new Error('CLI がまだ畳まれていない');
    });
    await vi.waitFor(() => {
      if (releaseNotes(events).length !== 1) throw new Error('畳んだ note 待ち');
    });
    // 畳んだのは、知らせで起きたターンの報告が出た後
    const wokenReport = events.findIndex(
      (event) => event.type === 'report' && JSON.stringify(event).includes('門の出力を読んだ'),
    );
    expect(wokenReport).toBeGreaterThanOrEqual(0);
    expect(events.indexOf(releaseNotes(events)[0] as RunnerEvent)).toBeGreaterThan(wokenReport);
  });

  it('CLI が起こしたターンは、猶予より長く続いても、終わるまで入力を閉じない', async () => {
    const { host, events, started, gates } = wakeSetup({ inputCloseOwedWakeGraceMs: 30 });
    await host.start({ managerId: 'mgr-1', request: '門を回して', cwd: '/work/project' });
    await firstReport(events);

    gates.bgDone.open();
    gates.cliTurnStart.open();
    await settle(150);
    expect(host.list()[0]?.status).toBe('done');
    expect(started[0]?.inputClosed).toBe(false);

    gates.cliTurnEnd.open();
    await vi.waitFor(() => {
      if (started[0]?.inputClosed !== true) throw new Error('CLI がまだ畳まれていない');
    });
  });

  it('背景処理が終わっても CLI がターンを起こさないまま猶予が過ぎれば、畳む（控え続けて二度と畳めない形にしない）', async () => {
    const { host, events, started, gates } = wakeSetup({ inputCloseOwedWakeGraceMs: 150 });
    await host.start({ managerId: 'mgr-1', request: '門を回して', cwd: '/work/project' });
    await firstReport(events);

    gates.bgDone.open();
    await settle(50);
    expect(started[0]?.inputClosed).toBe(false);

    await vi.waitFor(() => {
      if (started[0]?.inputClosed !== true) throw new Error('猶予の後も畳まれていない');
    });
  });
});

/**
 * 鍵の付け替えの畳み直し（`recycleForToken`）も、手の空いた CLI の畳みと同じ境界で入力を閉じる。
 * `status` だけで境界を判じると、CLI が完了の知らせで自分から起こしたターンの途中（`done` のまま）で入力を閉じる。
 * 閉じた後の道具の呼び出しは、Claude Code が PreToolUse のフックを runner へ問い合わせられず、ターンを止めないまま
 * 1件ずつ "The user doesn't want to take this action right now…" で取り消される（2026-12-02 10:00〜12:30Z、5本以上の担当で観測）。
 */
describe('鍵の付け替えの畳み直しも、CLI が自分から起こすターンの前後では入力を閉じない', () => {
  let opened: ReturnType<typeof cliWakeSdk>[] = [];

  afterEach(() => {
    for (const sdk of opened) {
      sdk.gates.bgDone.open();
      sdk.gates.cliTurnStart.open();
      sdk.gates.cliTurnEnd.open();
    }
    opened = [];
  });

  // 手の空いた CLI の畳みは起こさない（周期の判定に入らない長さにする）: 入力を閉じるのが鍵の付け替えの側だけになるように
  function rotationSetup(
    extra: Pick<RunnerHostOptions, 'inputCloseOwedWakeGraceMs'> = {},
  ): ReturnType<typeof cliWakeSdk> & ReturnType<typeof setup> {
    const sdk = cliWakeSdk();
    opened.push(sdk);
    const { host, events } = setup(sdk, { idleCliReleaseAfterMs: 3_600_000, ...extra });
    return { ...sdk, host, events };
  }

  const rotate = (host: RunnerHost) =>
    host.setCredentials([{ name: 'CLAUDE_CODE_OAUTH_TOKEN', value: 'token-fake-new-111' }]);

  it('CLI が自分で起こしたターンの途中に鍵が差し替わっても、そのターンが終わるまで入力を閉じない', async () => {
    const { host, events, started, gates } = rotationSetup();
    await host.start({ managerId: 'mgr-1', request: '門を回して', cwd: '/work/project' });
    await firstReport(events);
    gates.bgDone.open();
    gates.cliTurnStart.open();
    await settle();
    expect(host.list()[0]?.status).toBe('done');

    await rotate(host);
    await settle();
    expect(started[0]?.inputClosed).toBe(false);
    expect(started).toHaveLength(1);

    gates.cliTurnEnd.open();
    await vi.waitFor(() => {
      if (started.length < 2) throw new Error('畳み直し待ち');
    });
    expect(started[0]?.inputClosed).toBe(true);
    expect(started[1]?.options.env?.CLAUDE_CODE_OAUTH_TOKEN).toBe('token-fake-new-111');
    // 畳み直したのは、知らせで起きたターンの報告が出た後
    const wokenReport = events.findIndex(
      (event) => event.type === 'report' && JSON.stringify(event).includes('門の出力を読んだ'),
    );
    const rotationNote = events.findIndex(
      (event) => event.type === 'note' && event.tokenRotation === true,
    );
    expect(wokenReport).toBeGreaterThanOrEqual(0);
    expect(rotationNote).toBeGreaterThan(wokenReport);
    // 知らせはそのターンで読まれた: 新しいセッションへ代わりの一言は入れない
    await settle(30);
    expect(started[1]?.inputs).toHaveLength(0);
  });

  it('背景処理が終わってから CLI がターンを起こすまでの間（猶予の内）に鍵が差し替わっても、入力を閉じない', async () => {
    const { host, events, started, gates } = rotationSetup();
    await host.start({ managerId: 'mgr-1', request: '門を回して', cwd: '/work/project' });
    await firstReport(events);
    gates.bgDone.open();
    await settle();
    expect(host.list()[0]?.liveBackgroundTasks).toBe(0);

    await rotate(host);
    await settle();
    // ここで閉じると、CLI がこれから起こすターンの呼び出しが全部取り消される
    expect(started[0]?.inputClosed).toBe(false);

    gates.cliTurnStart.open();
    await settle();
    expect(started[0]?.inputClosed).toBe(false);

    gates.cliTurnEnd.open();
    await vi.waitFor(() => {
      if (started.length < 2) throw new Error('畳み直し待ち');
    });
    await settle(30);
    expect(started[1]?.inputs).toHaveLength(0);
  });

  it('背景処理が終わっても CLI がターンを起こさないまま猶予が過ぎれば、畳み直して代わりの一言を入れる（控え続けて鍵を古いままにしない）', async () => {
    const { host, events, started, gates } = rotationSetup({ inputCloseOwedWakeGraceMs: 100 });
    await host.start({ managerId: 'mgr-1', request: '門を回して', cwd: '/work/project' });
    await firstReport(events);
    gates.bgDone.open();
    await settle(20);

    await rotate(host);
    await vi.waitFor(() => {
      if (started.length < 2) throw new Error('猶予の後も畳み直していない');
    });
    await vi.waitFor(() => {
      expect(started[1]?.inputs).toHaveLength(1);
    });
    expect(started[1]?.inputs[0]).toContain('id=bg-1');
    expect(started[1]?.inputs[0]).toContain('待っていても来ない');
  });
});

describe('resume の一時ディレクトリで動いていた担当を畳んでも、会話と生ログを失わない', () => {
  function writeTranscript(configDir: string, sessionId: string): string {
    const projectDir = join(configDir, 'projects', 'p');
    mkdirSync(projectDir, { recursive: true });
    const path = join(projectDir, `${sessionId}.jsonl`);
    writeFileSync(
      path,
      TRANSCRIPT_ENTRIES.map((entry) => JSON.stringify(entry)).join('\n') + '\n',
      'utf8',
    );
    return path;
  }

  it('畳む前に生ログを写し、畳んでいる間の生ログはその写しから読め、開き直しの resume の材料に渡す', async () => {
    const configDir = makeTempDirSync('claude-resume-test-');
    const path = writeTranscript(configDir, 'sess-1');
    let removeOnEnd = true;
    const sdk = fakeSdk({
      transcriptPath: () => path,
      onEnded: () => {
        // 1本目の CLI が終わったときだけ、SDK と同じく一時ディレクトリを消す
        if (removeOnEnd) rmSync(configDir, { recursive: true, force: true });
        removeOnEnd = false;
      },
    });
    const { host, events } = setup(sdk);
    await host.start({ managerId: 'mgr-1', request: 'PR を作って', cwd: '/work/project' });
    await firstReport(events);
    await vi.waitFor(() => {
      if (sdk.started[0]?.ended !== true) throw new Error('CLI がまだ畳まれていない');
    });

    const whileReleased = await host.transcript('mgr-1');
    expect(whileReleased).toContain('PR #77 を作った');

    await host.send('mgr-1', 'つづけて');
    await vi.waitFor(() => {
      if (sdk.started.length < 2) throw new Error('開き直し待ち');
    });
    expect(sdk.started[1]?.options.resume).toBe('sess-1');
    expect(await sdk.started[1]?.loaded).toEqual(TRANSCRIPT_ENTRIES);
  });
});
