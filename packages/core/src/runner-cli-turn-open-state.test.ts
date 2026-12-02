import type { Options, Query, SDKMessage, query as sdkQuery } from '@anthropic-ai/claude-agent-sdk';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { createRunnerHost, type RunnerHost, type RunnerHostOptions } from './runner.js';
import type { RunnerEvent, UnpushedWorkResult } from './runner-protocol.js';

// `GET /managers` の `cliTurnOpen`（#6918）: CLI が背景処理の完了で自分から起こしたターンの間も `status` は `done` のままなので、
// デーモンが畳む前に見る欄を runner が出す。判定は runner が自分から入力を閉じる境界と同じ（`RunnerOwedWake#blocksInputClose`）。
// CLI のプロセスが終われば外れる（#6919 の案A）: 外さないと、死んだプロセスのターンが走っているとデーモンに言い続ける。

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

/**
 * 1ターン目は背景処理を1本残して閉じる。`bgDone` で背景処理がターンの外で終わり、`cliTurnStart` で CLI が知らせでターンを起こし、
 * `cliTurnEnd` でそのターンが終わるか、`crash` でそのターンの途中でプロセスが落ちる（`result` を出さない）。
 * 本物の CLI と同じく、`init` は入力を読んでから出す（2.1.318・2.1.334 で確かめた順。#6919 のコメント）。
 */
function cliWakeSdk() {
  const gates = { bgDone: gate(), cliTurnStart: gate(), cliTurnEnd: gate(), crash: gate() };
  let seq = 0;

  const fn = ((params: { prompt: unknown; options?: Options }) => {
    const label = params.options?.resume ?? 'sess-1';
    const message = (body: Record<string, unknown>): SDKMessage =>
      ({ session_id: label, uuid: `uuid-${String(++seq)}`, ...body }) as unknown as SDKMessage;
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
        message: { role: 'assistant', content: [{ type: 'text', text }] },
        parent_tool_use_id: null,
      });
      yield message({ type: 'result', subtype: 'success', result: text });
    }

    const iterator = (params.prompt as AsyncIterable<unknown>)[Symbol.asyncIterator]();
    async function* generate(): AsyncGenerator<SDKMessage, void> {
      if ((await iterator.next()).done === true) return;
      yield init();
      yield backgroundTasks(['bg-1']);
      yield* say('門を背景で回した。終わったら見る');
      await gates.bgDone.promise;
      // ターンの外で背景処理が終わる。続きのターンは CLI が自分で起こす
      yield backgroundTasks([]);
      await gates.cliTurnStart.promise;
      yield init();
      const ended = await Promise.race([
        gates.cliTurnEnd.promise.then(() => 'end' as const),
        gates.crash.promise.then(() => 'crash' as const),
      ]);
      if (ended === 'crash') throw new Error('CLI のプロセスがターンの途中で落ちた（試験）');
      yield* say('門の出力を読んだ。通っていた');
      for (;;) {
        if ((await iterator.next()).done === true) return;
        yield init();
        yield* say('済んだ');
      }
    }

    return Object.assign(generate(), {
      close: () => undefined,
      interrupt: async () => undefined,
    }) as unknown as Query;
  }) as unknown as typeof sdkQuery;

  return { fn, gates };
}

let hosts: RunnerHost[] = [];
let sdks: ReturnType<typeof cliWakeSdk>[] = [];
let releaseFinish: (() => void)[] = [];

afterEach(async () => {
  for (const release of releaseFinish) release();
  for (const sdk of sdks) {
    sdk.gates.bgDone.open();
    sdk.gates.cliTurnStart.open();
    sdk.gates.cliTurnEnd.open();
  }
  await Promise.all(hosts.map((host) => host.shutdown().catch(() => undefined)));
  hosts = [];
  sdks = [];
  releaseFinish = [];
});

function setup(extra: Pick<RunnerHostOptions, 'inputCloseOwedWakeGraceMs'> = {}) {
  const sdk = cliWakeSdk();
  sdks.push(sdk);
  const events: RunnerEvent[] = [];
  // 畳み（`#finish`）の最後の観測を止めておく: 落ちた後も名簿に残っている間の `state()` を読むため
  const finishGate = gate();
  releaseFinish.push(finishGate.open);
  const host = createRunnerHost({
    runnerId: 'runner-test',
    workspacePath: '/work/project',
    emit: (event) => events.push(event),
    queryFn: sdk.fn,
    env: { PATH: '/usr/bin' },
    readCgroupEventCountersFn: async () => ({}),
    finishUnpushedWorkFn: async (): Promise<UnpushedWorkResult> => {
      await finishGate.promise;
      return { cwd: '/work/project', worktrees: [] };
    },
    ...extra,
  });
  hosts.push(host);
  return { host, events, gates: sdk.gates };
}

async function firstReport(events: readonly RunnerEvent[]): Promise<void> {
  await vi.waitFor(() => {
    if (!events.some((event) => event.type === 'report')) throw new Error('1ターン目の報告待ち');
  });
}

const settle = (ms = 80): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

describe('GET /managers の cliTurnOpen（#6918）', () => {
  it('⭐ 背景処理の完了で CLI が起こすはずのターン（猶予の内）と、起こしたターンの間は、done のままでも true', async () => {
    const { host, events, gates } = setup();
    await host.start({ managerId: 'mgr-1', request: '門を回して', cwd: '/work/project' });
    await firstReport(events);
    await settle();
    expect(host.list()[0]?.status).toBe('done');
    expect(host.list()[0]?.cliTurnOpen).toBe(false);

    gates.bgDone.open();
    await settle();
    expect(host.list()[0]?.status).toBe('done');
    expect(host.list()[0]?.cliTurnOpen).toBe(true);

    gates.cliTurnStart.open();
    await settle();
    expect(host.list()[0]?.status).toBe('done');
    expect(host.list()[0]?.cliTurnOpen).toBe(true);

    gates.cliTurnEnd.open();
    await vi.waitFor(() => {
      if (host.list()[0]?.cliTurnOpen !== false) throw new Error('ターンの終わりで外れていない');
    });
  });

  it('⭐ CLI が自分で起こしたターンの途中でプロセスが落ちたら、外れる（#6919 の案A）', async () => {
    const { host, events, gates } = setup({ inputCloseOwedWakeGraceMs: 30 });
    await host.start({ managerId: 'mgr-1', request: '門を回して', cwd: '/work/project' });
    await firstReport(events);

    gates.bgDone.open();
    gates.cliTurnStart.open();
    await settle();
    // 猶予（30ms）は過ぎている: ここで true なのは、CLI が自分で起こしたターンが走っているから
    expect(host.list()[0]?.cliTurnOpen).toBe(true);

    gates.crash.open();
    // 落ちた委譲は畳みの途中（未 push の観測を止めてある）で、まだ名簿に居る
    await vi.waitFor(() => {
      if (host.list()[0]?.status !== 'failed') throw new Error('落ちたことの畳み待ち');
    });
    expect(host.list()[0]?.cliTurnOpen).toBe(false);
  });
});
