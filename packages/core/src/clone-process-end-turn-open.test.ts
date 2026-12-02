import type { Options, Query, SDKMessage, query as sdkQuery } from '@anthropic-ai/claude-agent-sdk';
import { afterEach, describe, expect, it } from 'vitest';

import { cliTurnOpenForTesting, createClone } from './clone.js';
import { waitFor, wireEvents } from './clone-test-harness.js';
import type { CloneHost } from './host.js';
import { createLocalRunner } from './runner-local.js';
import { createRunnerRegistry } from './runner-protocol.js';
import { createMemoryStores, humanMessage } from './testing.js';

// CLI のプロセスが、CLI が背景処理の完了で自分から起こしたターンの途中で落ちる（`turn_ended` を出さない）。
// ターンはプロセスの中にしか無いので、プロセスが終われば開きは外れる（#6919 の案A。runner の `cliTurnOpen` と同じ判定）。
// 外さないと、死んだプロセスのターンが「開いている」と言い続ける（#6918 で開きを外へ出すと、デーモンが畳めなくなる）。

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
 * 1本目のセッションの1ターン目は背景処理を1本残して閉じる。`bgDone` で背景処理がターンの外で終わり、
 * `cliTurnStart` で CLI が知らせでターンを起こし、`crash` でそのターンの途中でプロセスが落ちる（`result` を出さない）。
 */
function crashingSdk() {
  const gates = { bgDone: gate(), cliTurnStart: gate(), crash: gate() };
  let seq = 0;
  let sessions = 0;

  const fn = ((params: { prompt: unknown; options?: Options }) => {
    const message = (body: Record<string, unknown>): SDKMessage =>
      ({
        session_id: 'sess-fake',
        uuid: `uuid-${String(++seq)}`,
        ...body,
      }) as unknown as SDKMessage;
    const init = (): SDKMessage => message({ type: 'system', subtype: 'init' });
    function* say(text: string): Generator<SDKMessage> {
      yield message({
        type: 'assistant',
        message: { content: [{ type: 'text', text }] },
        parent_tool_use_id: null,
      });
      yield message({ type: 'result', subtype: 'success', result: text });
    }

    if (typeof params.prompt === 'string') {
      return Object.assign(
        (async function* () {
          yield init();
          yield* say('');
        })(),
        { close: () => undefined, interrupt: async () => undefined },
      ) as unknown as Query;
    }

    const index = sessions++;
    const iterator = (params.prompt as AsyncIterable<unknown>)[Symbol.asyncIterator]();
    async function* generate(): AsyncGenerator<SDKMessage, void> {
      if ((await iterator.next()).done === true) return;
      yield init();
      if (index === 0) {
        yield message({
          type: 'system',
          subtype: 'background_tasks_changed',
          tasks: [{ task_id: 'bg-1', task_type: 'local_bash', description: '' }],
        });
        yield* say('検証を背景で回した。終わったら見る');
        await gates.bgDone.promise;
        yield message({ type: 'system', subtype: 'background_tasks_changed', tasks: [] });
        await gates.cliTurnStart.promise;
        // CLI が完了の知らせで自分から起こしたターン（クローンの `turn` は無い）
        yield init();
        await gates.crash.promise;
        throw new Error('CLI のプロセスがターンの途中で落ちた（試験）');
      }
      yield* say('済んだ');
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

let opened: { sdk: ReturnType<typeof crashingSdk>; clone: CloneHost }[] = [];

afterEach(async () => {
  for (const { sdk, clone } of opened) {
    sdk.gates.bgDone.open();
    sdk.gates.cliTurnStart.open();
    sdk.gates.crash.open();
    await clone.stop().catch(() => undefined);
  }
  opened = [];
});

const settle = (ms = 80): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

describe('クローンも、CLI のプロセスが終わればターンの開きを外す（#6919 の案A）', () => {
  it('CLI が自分で起こしたターンの途中でプロセスが落ちたら、開きは外れる', async () => {
    const sdk = crashingSdk();
    const clone = createClone({
      stores: createMemoryStores(),
      queryFn: sdk.fn,
      env: {},
      runners: createRunnerRegistry([
        createLocalRunner({ workspacePath: '/work', queryFn: sdk.fn, env: {} }),
      ]),
      // 借りの猶予を短くする: 猶予の内は借りで開いて見えるので、ターンの開きだけを見るため
      inputCloseOwedWakeGraceMs: 30,
    });
    opened.push({ sdk, clone });
    const { events } = wireEvents(clone, 'conv-1');
    clone.post(humanMessage('検証を回して'));
    await waitFor(() => events.some((event) => event.type === 'done'), '1ターン目が終わること');
    expect(cliTurnOpenForTesting(clone)).toBe(false);

    sdk.gates.bgDone.open();
    sdk.gates.cliTurnStart.open();
    await settle();
    // 猶予（30ms）は過ぎている: ここで開いているのは、CLI が自分で起こしたターンが走っているから
    expect(cliTurnOpenForTesting(clone)).toBe(true);

    sdk.gates.crash.open();
    await waitFor(() => !cliTurnOpenForTesting(clone), 'プロセスが落ちた後に開きが外れること');
  });
});
