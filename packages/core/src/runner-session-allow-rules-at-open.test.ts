import type {
  HookJSONOutput,
  Options,
  Query,
  SDKMessage,
  query as sdkQuery,
} from '@anthropic-ai/claude-agent-sdk';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { makeTempDirSync } from '../../../vitest.tmpdir.js';

import { createRunnerHost, type RunnerHost } from './runner.js';
import type { RunnerEvent } from './runner-protocol.js';

// 開くときの許可規則（委譲先の許可規則 #4952・一時規則 #4905）は、CLI が initialize に答えてから `applyFlagSettings` で置く。
// 置き直しが済むか失敗が決まるまで、最初の入力は CLI へ流さない（関門）。`Options.settings.permissions.allow` には載せない:
// 実 CLI で、そちらの規則は後の `applyFlagSettings` でも消えず、取り消した許可も1回だけのはずの一時規則も残ると実測したため。
// 置き直しが失敗したら入力を止め続けず、「置けていない」印を持って、次のターンの頭（`send`）か次の道具呼び出し（PreToolUse）で置き直す。
// 開いた直後に投げていた置き直しは、CLI の起動・resume の読み戻しも含めて 10 秒を数え、ControlRequestTimeoutError で負けていた。

// 経緯（#7035）: `ALTEROID_BASH_GUARD=deny`（待ちの歯を deny にする設定）を渡していた。待ちの歯を外したので、何も渡さない
const DENY_ENV: NodeJS.ProcessEnv = {};

interface Started {
  options: Options;
  finish: () => void;
  /** `applyFlagSettings` に渡った `permissions.allow` の並び（成功した回だけ、呼ばれた順）。 */
  flagAllows: string[][];
  /** `applyFlagSettings` が呼ばれた回数（失敗・答えない回も数える）。 */
  applyCalls: () => number;
  /** 'apply'（置き直しが呼ばれた）と 'input'（入力が CLI へ流れた）を、起きた順に並べる。 */
  log: string[];
  /** CLI へ流れた入力。 */
  inputs: string[];
  /** 入力の流れ（spec.input）が終わった。 */
  inputEnded: () => boolean;
  /** `manualInit` のとき、initialize を解く・拒否する。 */
  resolveInit: () => void;
  rejectInit: (error: Error) => void;
}

interface FakeOptions {
  /** 渡すと、その回の `applyFlagSettings` を失敗させる（0 始まりの回数）。 */
  failApplyAt?: ReadonlySet<number>;
  /** 渡すと、その回の `applyFlagSettings` を答えないままにする（0 始まりの回数）。 */
  hangApplyAt?: ReadonlySet<number>;
  /** 置き直しを待つ期限（ms）。省けば既定。 */
  sessionAllowRulesTimeoutMs?: number;
  /** true なら `initializationResult` は試験が解くまで解けない。省けば最初から解けている。 */
  manualInit?: boolean;
}

function fakeRunnerSdk(fake: FakeOptions = {}): { fn: typeof sdkQuery; started: Started[] } {
  const started: Started[] = [];
  const fn = ((input: { prompt: unknown; options: Options }) => {
    let finish: (() => void) | undefined;
    let applyCount = 0;
    let ended = false;
    let resolveInit: () => void = () => undefined;
    let rejectInit: (error: Error) => void = () => undefined;
    const initPromise =
      fake.manualInit === true
        ? new Promise<void>((resolve, reject) => {
            resolveInit = resolve;
            rejectInit = reject;
          })
        : Promise.resolve();
    // 拒否を誰も待たない回で未処理の拒否にならないよう、副の枝を付けておく
    initPromise.catch(() => undefined);
    const record: Started = {
      options: input.options,
      finish: () => finish?.(),
      flagAllows: [],
      applyCalls: () => applyCount,
      log: [],
      inputs: [],
      inputEnded: () => ended,
      resolveInit: () => resolveInit(),
      rejectInit: (error) => rejectInit(error),
    };
    started.push(record);
    // 入力の流れを読み続ける（本物の SDK は initialize を書いた後に読む）。読まないと関門が見えない
    void (async () => {
      try {
        for await (const message of input.prompt as AsyncIterable<{
          message: { content: unknown };
        }>) {
          record.log.push('input');
          record.inputs.push(String(message.message.content));
        }
      } catch {
        // 読み手が落ちても、この fake では何もしない
      } finally {
        ended = true;
      }
    })();
    async function* generate(): AsyncGenerator<SDKMessage, void> {
      yield {
        type: 'system',
        subtype: 'init',
        session_id: `sess-${started.length}`,
        uuid: `uuid-${started.length}`,
      } as unknown as SDKMessage;
      await new Promise<void>((resolve) => {
        finish = resolve;
      });
    }
    const applyFlagSettings = async (settings: { permissions?: { allow?: string[] } }) => {
      const at = applyCount;
      applyCount += 1;
      record.log.push('apply');
      if (fake.failApplyAt?.has(at) === true)
        throw new Error('control channel が閉じている（テスト）');
      if (fake.hangApplyAt?.has(at) === true) await new Promise<never>(() => undefined);
      record.flagAllows.push([...(settings.permissions?.allow ?? [])]);
    };
    return Object.assign(generate(), {
      close: () => record.finish(),
      interrupt: async () => undefined,
      applyFlagSettings,
      initializationResult: async () => {
        await initPromise;
        return {} as never;
      },
    }) as unknown as Query;
  }) as unknown as typeof sdkQuery;
  return { fn, started };
}

async function fire(
  options: Options,
  hookName: 'PermissionDenied' | 'PreToolUse' | 'PostToolUse',
  input: Record<string, unknown>,
): Promise<HookJSONOutput> {
  const hook = options.hooks?.[hookName]?.[0]?.hooks?.[0];
  if (hook === undefined) throw new Error(`${hookName} フックが登録されていない`);
  return hook({ hook_event_name: hookName, ...input } as never, undefined, {
    signal: new AbortController().signal,
  });
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

type NoteEvent = Extract<RunnerEvent, { type: 'note' }>;
const notesOf = (events: readonly RunnerEvent[]) =>
  events.filter((event): event is NoteEvent => event.type === 'note').map((n) => n.text);

function settingsOf(options: Options | undefined): Record<string, unknown> {
  const settings = options?.settings;
  if (settings === undefined || typeof settings === 'string') return {};
  return settings as Record<string, unknown>;
}

// settings に `permissions.allow` が載っていないこと（載ると後から消せない）。
// 経緯（#7035）: release-prod の確認の規則（`permissions.ask`）を置いたので、`permissions` 全体ではなく `allow` だけを見る
function allowOf(settings: Record<string, unknown>): unknown {
  const permissions = settings['permissions'] as Record<string, unknown> | undefined;
  return permissions?.['allow'];
}

const UNPLACED = '置けていない印を立てた';
const RECOVERED = 'セッションの許可規則が揃った';
const CLOSED_UNPLACED = 'セッションが閉じたとき、許可規則の置き直しが済んでいなかった';
const OPEN_FAILED = '置けないまま最初の入力を流した';

let dir: string;
let host: RunnerHost | undefined;

beforeEach(() => {
  dir = makeTempDirSync('alteroid-runner-session-allow-rules-at-open-');
});

afterEach(async () => {
  await host?.shutdown().catch(() => undefined);
  host = undefined;
});

function makeHost(fake: FakeOptions = {}) {
  const events: RunnerEvent[] = [];
  const { fn, started } = fakeRunnerSdk(fake);
  host = createRunnerHost({
    runnerId: 'runner-test',
    workspacePath: dir,
    emit: (event) => events.push(event),
    queryFn: fn,
    env: DENY_ENV,
    ...(fake.sessionAllowRulesTimeoutMs === undefined
      ? {}
      : { sessionAllowRulesTimeoutMs: fake.sessionAllowRulesTimeoutMs }),
  });
  return { host, events, started };
}

// 開くときの置き直しが決着し、最初の入力が流れるまで待つ
async function untilFirstInput(s: Started) {
  await vi.waitFor(() => {
    if (!s.log.includes('input')) throw new Error('最初の入力待ち');
  });
}

async function denyThenAllow(started: Started, h: RunnerHost, command: string, id: string) {
  const denial = fire(started.options, 'PermissionDenied', {
    tool_name: 'Bash',
    tool_input: { command },
    tool_use_id: id,
    reason: '分類器が拒否した（テスト）',
  });
  await tick();
  await h.answer('mgr-1', { requestId: id, decision: 'allow', message: 'どうぞ' });
  await denial;
}

const preToolUse = (started: Started, id: string, command = 'echo other') =>
  fire(started.options, 'PreToolUse', {
    tool_name: 'Bash',
    tool_input: { command },
    tool_use_id: id,
  });

describe('開くときの規則は、initialize が答えてから applyFlagSettings で置き、その後で最初の入力を流す', () => {
  it('initialize が解ける前は置かず、入力も流さない。解けた後に置き、その後で入力が流れる', async () => {
    const { host: h, started, events } = makeHost({ manualInit: true });
    h.setPermissionRules(['Bash(gh pr view 1)', 'Bash(make test)']);
    await h.start({ managerId: 'mgr-1', request: '走る', cwd: dir });
    await tick();
    await tick();
    const s = started[0] as Started;
    expect(s.log).toEqual([]);
    expect(s.applyCalls()).toBe(0);

    s.resolveInit();
    await untilFirstInput(s);
    expect(s.log).toEqual(['apply', 'input']);
    expect(s.flagAllows).toEqual([['Bash(gh pr view 1)', 'Bash(make test)']]);
    // settings には載せない（載せると後から消せない）
    expect(allowOf(settingsOf(s.options))).toBeUndefined();
    // 規則の本文を note に出さない
    expect(notesOf(events).some((n) => n.includes('gh pr view'))).toBe(false);
    // 置けたので印は立たない
    expect(notesOf(events).some((n) => n.includes(UNPLACED))).toBe(false);
  });

  it('resume（開き直し）でも、同じ関門を通る', async () => {
    const { host: h, started } = makeHost({ manualInit: true });
    h.setPermissionRules(['Bash(gh pr view 1)']);
    await h.start({ managerId: 'mgr-1', request: '走る', cwd: dir });
    (started[0] as Started).resolveInit();
    await untilFirstInput(started[0] as Started);
    await h.stop('mgr-1');
    await h.resume({
      managerId: 'mgr-1',
      sessionId: 'sess-1',
      cwd: dir,
      request: '元の依頼',
      message: '続きです',
    });
    await tick();
    await tick();
    const s = started[1] as Started;
    expect(s.options.resume).toBe('sess-1');
    expect(s.log).toEqual([]);
    expect(allowOf(settingsOf(s.options))).toBeUndefined();

    s.resolveInit();
    await untilFirstInput(s);
    expect(s.log).toEqual(['apply', 'input']);
    expect(s.flagAllows).toEqual([['Bash(gh pr view 1)']]);
  });

  it('規則が0件なら関門を置かず、applyFlagSettings も呼ばず、settings に permissions も載せない', async () => {
    // initialize が解けないままでも、入力は流れる
    const { host: h, started } = makeHost({ manualInit: true });
    await h.start({ managerId: 'mgr-1', request: '走る', cwd: dir });
    const s = started[0] as Started;
    await untilFirstInput(s);
    expect(s.log).toEqual(['input']);
    expect(s.applyCalls()).toBe(0);
    expect(allowOf(settingsOf(s.options))).toBeUndefined();
  });

  it('規則を空にした後の開き直しでも、関門を置かず permissions も載せない', async () => {
    const { host: h, started } = makeHost({ manualInit: true });
    h.setPermissionRules(['Bash(gh pr view 1)']);
    h.setPermissionRules([]);
    await h.start({ managerId: 'mgr-1', request: '走る', cwd: dir });
    const s = started[0] as Started;
    await untilFirstInput(s);
    expect(s.applyCalls()).toBe(0);
    expect(allowOf(settingsOf(s.options))).toBeUndefined();
  });
});

describe('開くときの置き直しが失敗しても、入力を止め続けない', () => {
  it('置き直しが答えなければ期限で諦め、印を立てて入力を流し、次の PreToolUse で置けて回復する', async () => {
    const {
      host: h,
      started,
      events,
    } = makeHost({
      hangApplyAt: new Set([0]),
      sessionAllowRulesTimeoutMs: 1,
    });
    h.setPermissionRules(['Bash(gh pr view 1)']);
    await h.start({ managerId: 'mgr-1', request: '走る', cwd: dir });
    const s = started[0] as Started;
    await untilFirstInput(s);
    // 置き直しを投げた後で、入力が流れる
    expect(s.log).toEqual(['apply', 'input']);
    await vi.waitFor(() => {
      if (!notesOf(events).some((n) => n.includes(OPEN_FAILED))) throw new Error('note 待ち');
    });
    const note = notesOf(events).find((n) => n.includes(OPEN_FAILED));
    expect(note).toContain('以内に返らなかった');
    expect(note).toContain('印が下りるまで、人間が承認した許可は効かない');
    expect(note).toContain(UNPLACED);
    expect(note).toContain('担当 mgr-1');
    expect(note).not.toContain('gh pr view');
    expect(s.flagAllows).toEqual([]);

    await preToolUse(s, 'tu-1');
    await tick();
    expect(s.flagAllows).toEqual([['Bash(gh pr view 1)']]);
    const recovered = notesOf(events).filter((n) => n.includes(RECOVERED));
    expect(recovered).toHaveLength(1);
    expect(recovered[0]).toContain('道具呼び出しが 1 回走った');
  });

  it('置き直しが例外で失敗しても、印を立てて入力を流し、次の入力（send）で置けて回復する', async () => {
    const { host: h, started, events } = makeHost({ failApplyAt: new Set([0]) });
    h.setPermissionRules(['Bash(gh pr view 1)']);
    await h.start({ managerId: 'mgr-1', request: '走る', cwd: dir });
    const s = started[0] as Started;
    await untilFirstInput(s);
    await vi.waitFor(() => {
      if (!notesOf(events).some((n) => n.includes(OPEN_FAILED))) throw new Error('note 待ち');
    });

    expect(await h.send('mgr-1', '次の入力です')).toBe(true);
    await vi.waitFor(() => {
      if (s.flagAllows.length !== 1) throw new Error('置き直し待ち');
    });
    expect(s.flagAllows).toEqual([['Bash(gh pr view 1)']]);
    await vi.waitFor(() => {
      if (!notesOf(events).some((n) => n.includes(RECOVERED))) throw new Error('回復の note 待ち');
    });
    const recovered = notesOf(events).filter((n) => n.includes(RECOVERED));
    expect(recovered).toHaveLength(1);
    expect(recovered[0]).toContain('道具呼び出しが 0 回走った');
  });

  it('initialize が拒否されたら、置かずに関門を開け、入力は止まり続けない', async () => {
    const { host: h, started } = makeHost({ manualInit: true });
    h.setPermissionRules(['Bash(gh pr view 1)']);
    await h.start({ managerId: 'mgr-1', request: '走る', cwd: dir });
    const s = started[0] as Started;
    await tick();
    expect(s.log).toEqual([]);

    s.rejectInit(new Error('initialize が拒否された（テスト）'));
    await untilFirstInput(s);
    expect(s.log).toEqual(['input']);
    expect(s.applyCalls()).toBe(0);
  });

  it('initialize が解けないまま読み手が終わっても、入力の流れは止まり続けない', async () => {
    const { host: h, started } = makeHost({ manualInit: true });
    h.setPermissionRules(['Bash(gh pr view 1)']);
    await h.start({ managerId: 'mgr-1', request: '走る', cwd: dir });
    const s = started[0] as Started;
    await tick();
    expect(s.inputEnded()).toBe(false);

    s.finish();
    await vi.waitFor(() => {
      if (!s.inputEnded()) throw new Error('入力の流れが終わるのを待つ');
    });
    expect(s.applyCalls()).toBe(0);
  });

  it('initialize が解けないまま stop しても、stop は戻り、入力の流れは止まり続けない', async () => {
    const { host: h, started } = makeHost({ manualInit: true });
    h.setPermissionRules(['Bash(gh pr view 1)']);
    await h.start({ managerId: 'mgr-1', request: '走る', cwd: dir });
    const s = started[0] as Started;
    await tick();
    expect(s.log).toEqual([]);

    await h.stop('mgr-1');
    await vi.waitFor(() => {
      if (!s.inputEnded()) throw new Error('入力の流れが終わるのを待つ');
    });
    expect(s.applyCalls()).toBe(0);
  });
});

describe('途中の置き直しが失敗したら、印を持って次の機会に置き直す', () => {
  it('置き直しが答えなければ期限で諦め、印を立てた旨の note が出る', async () => {
    const {
      host: h,
      started,
      events,
    } = makeHost({
      hangApplyAt: new Set([0]),
      sessionAllowRulesTimeoutMs: 1,
    });
    await h.start({ managerId: 'mgr-1', request: '走る', cwd: dir });
    await denyThenAllow(started[0] as Started, h, 'echo apply-hangs', 'tu-1');
    const refused = notesOf(events).find((n) => n.includes('足せなかった'));
    expect(refused).toContain('以内に返らなかった');
    expect(refused).toContain(UNPLACED);
    expect(refused).toContain('次のターンの頭か次の道具呼び出しで置き直す');
    expect(started[0]?.flagAllows).toEqual([]);
  });

  it('次の PreToolUse で置き直しが投げられて置けて、回復の note が道具呼び出しの回数つきで1本出る', async () => {
    const {
      host: h,
      started,
      events,
    } = makeHost({
      // 0: 開くときの置き直し、1: 一時規則を足す回（答えない）
      hangApplyAt: new Set([1]),
      sessionAllowRulesTimeoutMs: 1,
    });
    h.setPermissionRules(['Bash(gh pr view 1)']);
    await h.start({ managerId: 'mgr-1', request: '走る', cwd: dir });
    const s = started[0] as Started;
    await untilFirstInput(s);
    await vi.waitFor(() => {
      if (s.flagAllows.length !== 1) throw new Error('開くときの置き直し待ち');
    });
    await denyThenAllow(s, h, 'echo apply-hangs', 'tu-1');
    expect(s.flagAllows).toEqual([['Bash(gh pr view 1)']]);

    await preToolUse(s, 'tu-2');
    await tick();
    // 外れた一時規則を含まない、いまの一覧が丸ごと置かれる
    expect(s.flagAllows).toEqual([['Bash(gh pr view 1)'], ['Bash(gh pr view 1)']]);
    const recovered = notesOf(events).filter((n) => n.includes(RECOVERED));
    expect(recovered).toHaveLength(1);
    expect(recovered[0]).toContain('置き直せた');
    expect(recovered[0]).toContain('道具呼び出しが 1 回走った');
    expect(recovered[0]).toContain('人間が承認した許可が効いていなかったおそれ');
    expect(recovered[0]).toContain('担当 mgr-1');
    expect(recovered[0]).not.toContain('gh pr view');

    // 置けたので印は下りている: 以後の道具呼び出しでは置き直さず、回復の note も増えない
    await preToolUse(s, 'tu-3');
    await tick();
    expect(s.applyCalls()).toBe(3);
    expect(notesOf(events).filter((n) => n.includes(RECOVERED))).toHaveLength(1);
  });

  it('次の入力（send）でも置き直しが投げられて置ける。道具呼び出しは 0 回と数える', async () => {
    const {
      host: h,
      started,
      events,
    } = makeHost({
      hangApplyAt: new Set([1]),
      sessionAllowRulesTimeoutMs: 1,
    });
    h.setPermissionRules(['Bash(gh pr view 1)']);
    await h.start({ managerId: 'mgr-1', request: '走る', cwd: dir });
    const s = started[0] as Started;
    await vi.waitFor(() => {
      if (s.flagAllows.length !== 1) throw new Error('開くときの置き直し待ち');
    });
    await denyThenAllow(s, h, 'echo apply-hangs', 'tu-1');

    expect(await h.send('mgr-1', '次の入力です')).toBe(true);
    await tick();
    expect(s.flagAllows).toEqual([['Bash(gh pr view 1)'], ['Bash(gh pr view 1)']]);
    const recovered = notesOf(events).filter((n) => n.includes(RECOVERED));
    expect(recovered).toHaveLength(1);
    expect(recovered[0]).toContain('道具呼び出しが 0 回走った');
  });

  it('置き直しが続けて失敗する間の道具呼び出しを数え、置けた回に合計を言う', async () => {
    const {
      host: h,
      started,
      events,
    } = makeHost({
      // 0: 開くときの置き直し（成功）、1: 一時規則を足す回（失敗）、2: 1回目の PreToolUse の置き直し（失敗）、3: 2回目（成功）
      failApplyAt: new Set([1, 2]),
    });
    h.setPermissionRules(['Bash(gh pr view 1)']);
    await h.start({ managerId: 'mgr-1', request: '走る', cwd: dir });
    const s = started[0] as Started;
    await vi.waitFor(() => {
      if (s.flagAllows.length !== 1) throw new Error('開くときの置き直し待ち');
    });
    await denyThenAllow(s, h, 'echo apply-fails', 'tu-1');

    await preToolUse(s, 'tu-2');
    await tick();
    expect(s.flagAllows).toEqual([['Bash(gh pr view 1)']]);
    expect(notesOf(events).some((n) => n.includes(RECOVERED))).toBe(false);

    await preToolUse(s, 'tu-3');
    await tick();
    expect(s.flagAllows).toEqual([['Bash(gh pr view 1)'], ['Bash(gh pr view 1)']]);
    const recovered = notesOf(events).filter((n) => n.includes(RECOVERED));
    expect(recovered).toHaveLength(1);
    expect(recovered[0]).toContain('道具呼び出しが 2 回走った');
  });

  it(
    'PreToolUse の中で置き直しを待たず、飛んでいる置き直しに重ねない',
    // 置き直しは答えず、期限は 3 秒: フックが置き直しを await していれば、この試験の持ち時間（1.5 秒）で落ちる
    { timeout: 1500 },
    async () => {
      const {
        host: h,
        started,
        events,
      } = makeHost({
        // 0: 開くときの置き直し（成功）、1: 一覧の変更の置き直し（失敗して印が立つ）、2: PreToolUse の置き直し（答えない）
        failApplyAt: new Set([1]),
        hangApplyAt: new Set([2]),
        sessionAllowRulesTimeoutMs: 3000,
      });
      h.setPermissionRules(['Bash(gh pr view 1)']);
      await h.start({ managerId: 'mgr-1', request: '走る', cwd: dir });
      const s = started[0] as Started;
      await vi.waitFor(() => {
        if (s.flagAllows.length !== 1) throw new Error('開くときの置き直し待ち');
      });
      h.setPermissionRules(['Bash(make test)']);
      await tick();
      expect(s.applyCalls()).toBe(2);
      expect(notesOf(events).some((n) => n.includes(UNPLACED))).toBe(true);

      await preToolUse(s, 'tu-1');
      await tick();
      expect(s.applyCalls()).toBe(3);
      // 飛んでいる間の道具呼び出し・入力は重ねない
      await preToolUse(s, 'tu-2');
      await h.send('mgr-1', '入力');
      await tick();
      expect(s.applyCalls()).toBe(3);
    },
  );

  it('一覧の変更の置き直し（reapplyPermissionRules）の失敗でも印を立て、次の入力で置き直す', async () => {
    // 0: 開くときの置き直し（成功）、1: 一覧の変更の置き直し（失敗）
    const { host: h, started, events } = makeHost({ failApplyAt: new Set([1]) });
    h.setPermissionRules(['Bash(gh pr view 1)']);
    await h.start({ managerId: 'mgr-1', request: '走る', cwd: dir });
    const s = started[0] as Started;
    await vi.waitFor(() => {
      if (s.flagAllows.length !== 1) throw new Error('開くときの置き直し待ち');
    });
    h.setPermissionRules(['Bash(make test)']);
    await tick();
    const note = notesOf(events).find((n) => n.includes('委譲先の許可規則'));
    expect(note).toContain(UNPLACED);
    expect(note).not.toContain('gh pr view');

    await h.send('mgr-1', '次の入力です');
    await tick();
    expect(s.flagAllows).toEqual([['Bash(gh pr view 1)'], ['Bash(make test)']]);
    expect(notesOf(events).filter((n) => n.includes(RECOVERED))).toHaveLength(1);
  });

  it('一時規則を外した後の置き直しの失敗でも印を立てる', async () => {
    const { host: h, started, events } = makeHost({ failApplyAt: new Set([1]) });
    await h.start({ managerId: 'mgr-1', request: '走る', cwd: dir });
    const s = started[0] as Started;
    await denyThenAllow(s, h, 'echo rule-use', 'tu-1');
    expect(s.flagAllows).toEqual([['Bash(echo rule-use)']]);
    await preToolUse(s, 'tu-2', 'echo rule-use');
    await fire(s.options, 'PostToolUse', {
      tool_name: 'Bash',
      tool_input: { command: 'echo rule-use' },
      tool_use_id: 'tu-2',
      tool_response: {},
    });
    await tick();
    const note = notesOf(events).find((n) => n.includes('一時規則を外したあと'));
    expect(note).toContain(UNPLACED);
    // 次の道具呼び出しで一覧（空）が置き直されて揃う
    await preToolUse(s, 'tu-3');
    await tick();
    expect(s.flagAllows).toEqual([['Bash(echo rule-use)'], []]);
    expect(notesOf(events).filter((n) => n.includes(RECOVERED))).toHaveLength(1);
  });

  it('印が立っていないとき、PreToolUse と入力で余計な置き直しをしない', async () => {
    const { host: h, started, events } = makeHost();
    h.setPermissionRules(['Bash(gh pr view 1)']);
    await h.start({ managerId: 'mgr-1', request: '走る', cwd: dir });
    const s = started[0] as Started;
    await vi.waitFor(() => {
      if (s.flagAllows.length !== 1) throw new Error('開くときの置き直し待ち');
    });
    await preToolUse(s, 'tu-1');
    await h.send('mgr-1', '入力');
    await preToolUse(s, 'tu-2');
    await tick();
    // 開くときの1回だけ
    expect(s.applyCalls()).toBe(1);
    expect(notesOf(events).some((n) => n.includes(RECOVERED))).toBe(false);
  });

  it('印が立ったままセッションが閉じたら、そのことを note に残す', async () => {
    const {
      host: h,
      started,
      events,
    } = makeHost({
      // 0: 一時規則を足す回、1: PreToolUse の置き直し、2: 一覧の変更の置き直し。どれも答えず、期限で諦める
      hangApplyAt: new Set([0, 1, 2]),
      sessionAllowRulesTimeoutMs: 1,
    });
    await h.start({ managerId: 'mgr-1', request: '走る', cwd: dir });
    const s = started[0] as Started;
    await denyThenAllow(s, h, 'echo apply-hangs', 'tu-1');
    await preToolUse(s, 'tu-2');
    // 置き直しは1本ずつ流れる: 一覧の変更の置き直し（2 回目。これも答えない）の失敗の note が出た時点で、
    // その前の PreToolUse の置き直しも失敗として決着している（実時間では待たない）
    h.setPermissionRules(['Bash(make test)']);
    await vi.waitFor(() => {
      if (!notesOf(events).some((n) => n.includes('委譲先の許可規則'))) throw new Error('待ち');
    });
    expect(s.applyCalls()).toBe(3);
    expect(notesOf(events).some((n) => n.includes(CLOSED_UNPLACED))).toBe(false);

    await h.stop('mgr-1');
    const closed = notesOf(events).filter((n) => n.includes(CLOSED_UNPLACED));
    expect(closed).toHaveLength(1);
    expect(closed[0]).toContain('担当 mgr-1');
    expect(closed[0]).toContain('道具呼び出しが 1 回走った');
  });

  it('印が立っていないまま閉じても、閉じの note は出ない', async () => {
    const { host: h, events } = makeHost();
    h.setPermissionRules(['Bash(gh pr view 1)']);
    await h.start({ managerId: 'mgr-1', request: '走る', cwd: dir });
    await h.stop('mgr-1');
    expect(notesOf(events).some((n) => n.includes(CLOSED_UNPLACED))).toBe(false);
  });
});
