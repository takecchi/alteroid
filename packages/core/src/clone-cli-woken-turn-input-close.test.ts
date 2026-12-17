import type { Options, Query, SDKMessage, query as sdkQuery } from '@anthropic-ai/claude-agent-sdk';
import { afterEach, describe, expect, it } from 'vitest';

import { createClone } from './clone.js';
import { waitFor, wireEvents } from './clone-test-harness.js';
import type { CloneHost } from './host.js';
import { createLocalRunner } from './runner-local.js';
import { createRunnerRegistry } from './runner-protocol.js';
import { steppedClock } from './stepped-clock.test-support.js';
import { createMemoryStores, humanMessage } from './testing.js';

// クローンも、鍵の付け替え・文脈窓の詰め直し・開き直しで CLI の入力を閉じる（`#inputStream`）。
// 背景処理がクローンのターンの外で終わると、CLI は完了の知らせで自分からターンを起こす。そのターンには `turn` が無いので、
// `turn === null` だけを境界にすると、そのターンの途中で入力を閉じる。閉じた後の道具の呼び出しは PreToolUse のフックを
// 問い合わせられず、ターンを止めないまま1件ずつ "The user doesn't want to take this action right now…" で取り消される
// （runner の担当で 2026-12-02 10:00〜12:30Z に観測し、#6916 で直した形。クローンの側は #6917）。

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

interface WakeCall {
  options: Options;
  inputs: string[];
  /** クローンが入力を閉じた（作り直しの境界）。CLI のターンの途中でも立つ */
  inputClosed: boolean;
  kind: 'session' | 'sideQuery';
}

function contentText(content: unknown): string {
  if (!Array.isArray(content)) return String(content);
  return content
    .filter((b): b is { type: 'text'; text: string } => (b as { type?: unknown }).type === 'text')
    .map((b) => b.text)
    .join('');
}

/**
 * 背景処理の完了で、CLI がクローンの入力なしに自分でターンを起こす形の偽の SDK。
 * 本物の CLI と同じく、ターンの途中でも入力の終わりを見る（読む口を出力と別に回す）。
 * 1本目のセッションの1ターン目は背景処理を1本残して閉じ、以後は試験が門を開けるたびに次へ進む:
 * `bgDone` で背景処理が終わり（ターンの外）、`cliTurnStart` で CLI が知らせでターンを起こし、`cliTurnEnd` でそのターンが終わる。
 * ターンを起こす前に入力が閉じられたら、知らせを読まずに終わる。
 */
function cliWakeSdk() {
  const calls: WakeCall[] = [];
  const gates = { bgDone: gate(), cliTurnStart: gate(), cliTurnEnd: gate() };
  let seq = 0;

  const fn = ((params: { prompt: unknown; options?: Options }) => {
    const sessionIndex = calls.filter((call) => call.kind === 'session').length;
    const call: WakeCall = {
      options: params.options ?? {},
      inputs: [],
      inputClosed: false,
      kind: typeof params.prompt === 'string' ? 'sideQuery' : 'session',
    };
    calls.push(call);

    const message = (body: Record<string, unknown>): SDKMessage =>
      ({
        session_id: 'sess-fake',
        uuid: `uuid-${String(++seq)}`,
        ...body,
      }) as unknown as SDKMessage;
    const init = (): SDKMessage => message({ type: 'system', subtype: 'init' });
    const backgroundTasks = (ids: string[]): SDKMessage =>
      message({
        type: 'system',
        subtype: 'background_tasks_changed',
        tasks: ids.map((id) => ({ task_id: id, task_type: 'local_bash', description: '' })),
      });
    function* say(text: string): Generator<SDKMessage> {
      yield message({
        type: 'assistant',
        message: { content: [{ type: 'text', text }] },
        parent_tool_use_id: null,
      });
      yield message({ type: 'result', subtype: 'success', result: text });
    }

    if (typeof params.prompt === 'string') {
      call.inputs.push(params.prompt);
      return Object.assign(
        (async function* () {
          yield init();
          yield* say('');
        })(),
        { close: () => undefined, interrupt: async () => undefined },
      ) as unknown as Query;
    }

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
          call.inputClosed = true;
          inputEnded.open();
          wake?.();
          return;
        }
        const text = contentText(next.value.message.content);
        call.inputs.push(text);
        queue.push(text);
        wake?.();
      }
    })();
    async function nextInput(): Promise<string | undefined> {
      while (queue.length === 0) {
        if (call.inputClosed) return undefined;
        await new Promise<void>((resolve) => {
          wake = resolve;
        });
      }
      return queue.shift();
    }

    async function* generate(): AsyncGenerator<SDKMessage, void> {
      if ((await nextInput()) === undefined) return;
      yield init();
      if (sessionIndex === 0) {
        yield backgroundTasks(['bg-1']);
        yield* say('検証を背景で回した。終わったら見る');
        await gates.bgDone.promise;
        // ターンの外で背景処理が終わる。続きのターンは CLI が自分で起こす
        yield backgroundTasks([]);
        await Promise.race([gates.cliTurnStart.promise, inputEnded.promise]);
        if (call.inputClosed) return;
        yield init();
        await gates.cliTurnEnd.promise;
        yield* say('検証の出力を読んだ。通っていた');
      } else {
        yield* say('済んだ');
      }
      for (;;) {
        if ((await nextInput()) === undefined) return;
        yield init();
        yield* say('済んだ');
      }
    }

    return Object.assign(generate(), {
      close: () => undefined,
      interrupt: async () => undefined,
    }) as unknown as Query;
  }) as unknown as typeof sdkQuery;

  return { fn, calls, gates };
}

const sessions = (calls: WakeCall[]): WakeCall[] => calls.filter((call) => call.kind === 'session');

let opened: { sdk: ReturnType<typeof cliWakeSdk>; clone: CloneHost }[] = [];

afterEach(async () => {
  // 門を開けて偽の CLI を終わらせる: 開けないと、止めるときに読み手が終わらないため
  for (const { sdk, clone } of opened) {
    sdk.gates.bgDone.open();
    sdk.gates.cliTurnStart.open();
    sdk.gates.cliTurnEnd.open();
    await clone.stop().catch(() => undefined);
  }
  opened = [];
});

async function build(extra: { inputCloseOwedWakeGraceMs?: number } = {}) {
  const sdk = cliWakeSdk();
  const clone = createClone({
    stores: createMemoryStores(),
    queryFn: sdk.fn,
    env: {},
    runners: createRunnerRegistry([
      createLocalRunner({ workspacePath: '/work', queryFn: sdk.fn, env: {} }),
    ]),
    ...extra,
  });
  opened.push({ sdk, clone });
  const { events } = wireEvents(clone, 'conv-1');
  clone.post(humanMessage('検証を回して'));
  await waitFor(() => events.some((event) => event.type === 'done'), '1ターン目が終わること');
  return { sdk, clone, events };
}

const settle = (ms = 80): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

describe('クローンも、CLI が背景処理の完了で自分から起こすターンの前後では入力を閉じない（#6917）', () => {
  it('鍵の付け替え: CLI が自分で起こしたターンの途中は入力を閉じず、そのターンが終わってから閉じる', async () => {
    const { sdk, clone } = await build();
    sdk.gates.bgDone.open();
    sdk.gates.cliTurnStart.open();
    await settle();

    expect(clone.recycleSessionForToken()).toBe('deferred');
    await settle();
    expect(sessions(sdk.calls)[0]?.inputClosed).toBe(false);

    sdk.gates.cliTurnEnd.open();
    await waitFor(
      () => sessions(sdk.calls)[0]?.inputClosed === true,
      'CLI のターンが終わってから入力を閉じること',
    );
  });

  it('鍵の付け替え: 背景処理が終わってから CLI がターンを起こすまで（猶予の内）は入力を閉じない', async () => {
    const { sdk, clone } = await build();
    sdk.gates.bgDone.open();
    await settle();

    clone.recycleSessionForToken();
    await settle();
    // ここで閉じると、CLI がこれから起こすターンの呼び出しが全部取り消されるか、知らせが失われる
    expect(sessions(sdk.calls)[0]?.inputClosed).toBe(false);

    sdk.gates.cliTurnStart.open();
    await settle();
    expect(sessions(sdk.calls)[0]?.inputClosed).toBe(false);

    sdk.gates.cliTurnEnd.open();
    await waitFor(
      () => sessions(sdk.calls)[0]?.inputClosed === true,
      'CLI のターンが終わってから入力を閉じること',
    );
  });

  it('鍵の付け替え: CLI がターンを起こさないまま猶予が過ぎれば閉じる（控え続けて鍵を古いままにしない）', async () => {
    const { sdk, clone } = await build({ inputCloseOwedWakeGraceMs: 100 });
    sdk.gates.bgDone.open();
    await settle(20);

    clone.recycleSessionForToken();
    await waitFor(() => sessions(sdk.calls)[0]?.inputClosed === true, '猶予の後に入力を閉じること');
  });

  it('開き直し: CLI が自分で起こしたターンの途中は入力を閉じず、そのターンが終わってから閉じる', async () => {
    const { sdk, clone } = await build();
    sdk.gates.bgDone.open();
    sdk.gates.cliTurnStart.open();
    await settle();

    const result = await clone.reopenSession({
      reason: '試験',
      distill: false,
      actor: 'アカウント alice',
    });
    expect(result.outcome).toBe('deferred');
    await settle();
    expect(sessions(sdk.calls)[0]?.inputClosed).toBe(false);

    sdk.gates.cliTurnEnd.open();
    await waitFor(
      () => sessions(sdk.calls)[0]?.inputClosed === true,
      'CLI のターンが終わってから入力を閉じること',
    );
  });
});

// 背景処理が生きている間も閉じない（#6924）。runner の `#atInputCloseBoundary` は `liveBackgroundTasks.length === 0` を見るが、
// クローンは見ていなかった: クローンのターンが終わり、背景処理がまだ走っている間に鍵の付け替え・開き直しが来ると、その場で入力を閉じる。
// 閉じたプロセスの背景処理の完了の知らせは、開き直したセッションへは届かない（借りもまだ生じていないので、一言も入らない）。
describe('クローンも、背景処理が生きている間は入力を閉じない（runner の #atInputCloseBoundary と同じ判定。#6924）', () => {
  it('鍵の付け替え: 背景処理が走っている間は閉じず、終わって CLI が起こしたターンが終わってから閉じる', async () => {
    const { sdk, clone } = await build();

    expect(clone.recycleSessionForToken()).toBe('deferred');
    await settle();
    // ここで閉じると、bg-1 の完了の知らせは閉じたプロセスに残ったまま、開き直したセッションには届かない
    expect(sessions(sdk.calls)[0]?.inputClosed).toBe(false);

    sdk.gates.bgDone.open();
    await settle();
    expect(sessions(sdk.calls)[0]?.inputClosed).toBe(false);

    sdk.gates.cliTurnStart.open();
    await settle();
    expect(sessions(sdk.calls)[0]?.inputClosed).toBe(false);

    sdk.gates.cliTurnEnd.open();
    await waitFor(
      () => sessions(sdk.calls)[0]?.inputClosed === true,
      'CLI のターンが終わってから入力を閉じること',
    );
  });

  it('開き直し: 背景処理が走っている間は閉じない', async () => {
    const { sdk, clone } = await build();

    const result = await clone.reopenSession({
      reason: '試験',
      distill: false,
      actor: 'アカウント alice',
    });
    expect(result.outcome).toBe('deferred');
    await settle();
    expect(sessions(sdk.calls)[0]?.inputClosed).toBe(false);
  });

  it('背景処理が終わった後、CLI がターンを起こさないまま猶予が過ぎれば閉じる（一覧が空いたことで読み手を起こし直す）', async () => {
    const { sdk, clone } = await build({ inputCloseOwedWakeGraceMs: 100 });

    clone.recycleSessionForToken();
    await settle();
    expect(sessions(sdk.calls)[0]?.inputClosed).toBe(false);

    sdk.gates.bgDone.open();
    await waitFor(() => sessions(sdk.calls)[0]?.inputClosed === true, '猶予の後に入力を閉じること');
  });
});

// 閉じるかの判定と、起こし直すタイマーを張る判定が、別々に時刻を読んでいた（#6985）。猶予の境目でその間に 1ms 進むと、
// 前者は「まだ 1ms 残るので控える」、後者は「残り 0 なのでタイマーは要らない」となり、読み手は二度と起きない（鍵の付け替えが、
// 別の入力が来るまで止まる）。本物の setTimeout は Date.now で測って 1ms 早く発火することがあり（手元で 300 回中 37 回）、
// main be65f776 の CI（run 49882053217 の1回目）で上の「背景処理が終わった後…猶予が過ぎれば閉じる」が待ちを解けずに落ちた形である。
describe('猶予の境目で時刻が 1ms 進んでも、読み手は眠ったままにならない（#6985）', () => {
  it('鍵の付け替え: タイマーで起きた判定が「残り 1ms」を読み、直後に猶予を越えても、起こし直して閉じる', async () => {
    const clock = steppedClock();
    try {
      const { sdk, clone } = await build({ inputCloseOwedWakeGraceMs: 100 });
      clone.recycleSessionForToken();
      await settle();

      // 借りを止めた時刻に生じさせる。読み手は「残り 100ms」でタイマーを張る
      clock.freeze();
      sdk.gates.bgDone.open();
      await settle(20);
      expect(sessions(sdk.calls)[0]?.inputClosed).toBe(false);

      // タイマーで起きた判定の1回目の読みは猶予の 1ms 手前、以後は猶予ちょうど
      clock.readsNext(99, 100);
      await waitFor(
        () => sessions(sdk.calls)[0]?.inputClosed === true,
        '猶予の境目を越えた後に入力を閉じること',
      );
    } finally {
      clock.restore();
    }
  });
});
