import type { Options, Query, SDKMessage, query as sdkQuery } from '@anthropic-ai/claude-agent-sdk';
import { afterEach, describe, expect, it } from 'vitest';

import { createClone } from './clone.js';
import { waitFor, wireEvents } from './clone-test-harness.js';
import type { CloneHost } from './host.js';
import { createLocalRunner } from './runner-local.js';
import { createRunnerRegistry } from './runner-protocol.js';
import type { Stores } from './store.js';
import { createMemoryStores, humanMessage } from './testing.js';

// クローンの鍵の付け替えは、生きている背景処理を上限なしには待たない（#6929）。担当の側（`StaleTokenFold` の鍵の回転。#5044・#5109）と同じ形:
// - 最初に頼まれてから待ちの上限（既定 15 分）を過ぎたら、背景処理を打ち切って畳む。
// - 枠で止まっていて、生きている背景処理が全部作業者なら待たない（作業者は同じ使えない鍵で進まない）。
// - 人間の開き直し・文脈窓の詰め直しには上限を掛けない。
// 畳んだ先へは、打ち切った背景処理と、猶予の間に CLI が起こさなかった完了（借り。#6928）を一言で名指す。
// 上限が無いと、鍵が枠に当たったクローンは新しい鍵での起こし（閉じたときに鳴る）を受け取れず、背景処理が終わるまで何も書けない。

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

interface Call {
  options: Options;
  inputs: string[];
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

const SPEND_LIMIT = "You've hit your individual spend limit for this account.";

/**
 * 1本目のセッションの1ターン目で背景処理 bg-1（種類は `taskType`）を1本残してターンを閉じる偽の SDK。
 * `failFirst` なら、そのターンを枠の文言で失敗させる（クローンは枠で止まる）。
 * `gates.bgDone` で bg-1 が終わる（完了の知らせ → 一覧から消える）。CLI は自分からはターンを起こさない。
 * 入力が閉じられると、背景処理が生きていても終わる（本物の CLI と同じく、プロセスごと打ち切る）。
 */
function backgroundSdk(options: { taskType: string; failFirst?: boolean }) {
  const calls: Call[] = [];
  const gates = { bgDone: gate() };
  let seq = 0;

  const fn = ((params: { prompt: unknown; options?: Options }) => {
    const sessionIndex = calls.filter((call) => call.kind === 'session').length;
    const call: Call = {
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
        tasks: ids.map((id) => ({ task_id: id, task_type: options.taskType, description: '' })),
      });
    function* say(text: string, subtype = 'success'): Generator<SDKMessage> {
      yield message({
        type: 'assistant',
        message: { content: [{ type: 'text', text }] },
        parent_tool_use_id: null,
      });
      yield message({ type: 'result', subtype, result: text });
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
        if (options.failFirst === true) yield* say(SPEND_LIMIT, 'error_during_execution');
        else yield* say('背景で回した。終わったら見る');
        await Promise.race([gates.bgDone.promise, inputEnded.promise]);
        if (call.inputClosed) return;
        // ターンの外で背景処理が終わる。CLI はここでは自分からターンを起こさない（猶予が過ぎる形）
        yield message({
          type: 'system',
          subtype: 'task_notification',
          task_id: 'bg-1',
          status: 'completed',
          summary: '',
          output_file: '/tmp/bg-1.output',
        });
        yield backgroundTasks([]);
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

const sessions = (calls: Call[]): Call[] => calls.filter((call) => call.kind === 'session');

let opened: { sdk: ReturnType<typeof backgroundSdk>; clone: CloneHost }[] = [];

afterEach(async () => {
  for (const { sdk, clone } of opened) {
    sdk.gates.bgDone.open();
    await clone.stop().catch(() => undefined);
  }
  opened = [];
});

async function build(
  options: { taskType?: string; failFirst?: boolean },
  extra: { inputCloseOwedWakeGraceMs?: number; tokenRecycleBackgroundWaitMs?: number } = {},
) {
  const sdk = backgroundSdk({ taskType: options.taskType ?? 'local_bash', ...options });
  const stores = createMemoryStores();
  const clone = createClone({
    stores,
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
  await waitFor(
    () => events.some((event) => event.type === 'done' || event.type === 'error'),
    '1ターン目が終わること',
  );
  return { sdk, clone, stores };
}

const settle = (ms = 80): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

async function exchangeTexts(stores: Stores): Promise<string[]> {
  const entries = await stores.journal.list({ types: ['exchange'] });
  return entries.map((entry) => (entry.type === 'exchange' ? entry.text : ''));
}

describe('クローンの鍵の付け替えは、背景処理を待ちの上限までしか待たない（#6929）', () => {
  it('上限を過ぎたら背景処理を打ち切って畳み、開き直した先へ打ち切った背景処理を名指す', async () => {
    const { sdk, clone, stores } = await build({}, { tokenRecycleBackgroundWaitMs: 300 });

    expect(clone.recycleSessionForToken()).toBe('deferred');
    await settle();
    // 上限の前は今までどおり控える（#6924）
    expect(sessions(sdk.calls)[0]?.inputClosed).toBe(false);
    await waitFor(
      async () => (await exchangeTexts(stores)).some((text) => text.includes('が終わるまで控える')),
      '控えていることを日誌へ1行残すこと',
    );

    await waitFor(
      () => sessions(sdk.calls)[0]?.inputClosed === true,
      '待ちの上限の後に入力を閉じること',
    );
    await waitFor(
      () => sessions(sdk.calls)[1]?.inputs.some((text) => text.includes('id=bg-1')) === true,
      '開き直した先の最初のターンへ一言が入ること',
    );
    const nudge = sessions(sdk.calls)[1]?.inputs.find((text) => text.includes('id=bg-1')) ?? '';
    expect(nudge).toContain('鍵の付け替えのため');
    expect(nudge).toContain('畳みで打ち切った背景処理');
    expect(nudge).toContain('- id=bg-1 種類=local_bash');
    expect(nudge).not.toContain('終わった背景処理:');

    const journal = await exchangeTexts(stores);
    expect(journal.filter((text) => text.includes('が終わるまで控える'))).toHaveLength(1);
    expect(journal.some((text) => text.includes('生きていた背景処理を打ち切って'))).toBe(true);
  });

  it('人間の開き直しには上限を掛けない（背景処理が生きている間は閉じない）', async () => {
    const { sdk, clone } = await build({}, { tokenRecycleBackgroundWaitMs: 50 });

    const result = await clone.reopenSession({
      reason: '試験',
      distill: false,
      actor: 'アカウント alice',
    });
    expect(result.outcome).toBe('deferred');
    await settle(300);
    expect(sessions(sdk.calls)[0]?.inputClosed).toBe(false);
  });

  it('枠で止まっていて、生きている背景処理が全部作業者なら、上限を待たずに畳む（#5109 と同じ）', async () => {
    const { sdk, clone } = await build({ taskType: 'local_agent', failFirst: true });
    expect(clone.usageBlocked).toBe(true);

    clone.recycleSessionForToken();
    await waitFor(
      () => sessions(sdk.calls)[0]?.inputClosed === true,
      '作業者だけなら上限を待たずに入力を閉じること',
    );
  });

  it('枠で止まっていても、鍵を使わない背景処理（Bash）が生きていれば上限まで待つ', async () => {
    const { sdk, clone } = await build({ taskType: 'local_bash', failFirst: true });
    expect(clone.usageBlocked).toBe(true);

    clone.recycleSessionForToken();
    await settle(300);
    expect(sessions(sdk.calls)[0]?.inputClosed).toBe(false);
  });

  it('枠で止まっていなければ、作業者だけでも上限まで待つ', async () => {
    const { sdk, clone } = await build({ taskType: 'local_agent' });

    clone.recycleSessionForToken();
    await settle(300);
    expect(sessions(sdk.calls)[0]?.inputClosed).toBe(false);
  });
});

describe('猶予が過ぎて借りを残したまま畳んだら、開き直した先へ一言入れて起こす（#6928）', () => {
  it('終わった背景処理と出力の置き場所を名指し、新しいセッションのターンを起こす', async () => {
    const { sdk, clone } = await build({}, { inputCloseOwedWakeGraceMs: 100 });
    sdk.gates.bgDone.open();
    await settle(20);

    clone.recycleSessionForToken();
    await waitFor(() => sessions(sdk.calls)[0]?.inputClosed === true, '猶予の後に入力を閉じること');
    await waitFor(
      () => sessions(sdk.calls)[1]?.inputs.some((text) => text.includes('id=bg-1')) === true,
      '開き直した先の最初のターンへ一言が入ること',
    );
    const nudge = sessions(sdk.calls)[1]?.inputs.find((text) => text.includes('id=bg-1')) ?? '';
    expect(nudge).toContain('終わった背景処理:');
    expect(nudge).toContain('- id=bg-1 種類=local_bash 出力: /tmp/bg-1.output');
    expect(nudge).not.toContain('畳みで打ち切った背景処理');
  });

  it('借りも背景処理も無ければ一言を入れない（次の入力までセッションを開かない）', async () => {
    const { sdk, clone } = await build({}, { inputCloseOwedWakeGraceMs: 100 });
    sdk.gates.bgDone.open();
    await settle(20);
    // 借りを返す: 背景処理が終わった後に始まったターンが終わる
    clone.post(humanMessage('続けて'));
    await waitFor(
      () => sessions(sdk.calls)[0]?.inputs.some((text) => text.includes('続けて')) === true,
      '2ターン目が回ること',
    );
    await settle();

    clone.recycleSessionForToken();
    await waitFor(() => sessions(sdk.calls)[0]?.inputClosed === true, '入力を閉じること');
    await settle(200);
    expect(sessions(sdk.calls)).toHaveLength(1);
  });
});
