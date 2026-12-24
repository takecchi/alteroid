import { join } from 'node:path';

import type {
  HookJSONOutput,
  Options,
  Query,
  SDKMessage,
  query as sdkQuery,
} from '@anthropic-ai/claude-agent-sdk';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { makeTempDirSync } from '../../../vitest.tmpdir.js';

import { createCredentialStore } from './credentials.js';
import { createRunnerHost, type RunnerHost } from './runner.js';
import type { RunnerEvent } from './runner-protocol.js';

// 手が空いて畳んだ CLI を次の入力で開き直す回は、セッションの規則の帳面（一時規則 #4905）が生きたまま `#open` を通る。
// 開き直しは、期限切れの一時規則を先に掃き（置き直しは投げない）、生きている分と委譲先の許可規則（#4952）を
// `applyFlagSettings` で置く（`Options.settings.permissions.allow` には載せない: そちらの規則は後から消せず、
// 取り消した許可も1回だけのはずの一時規則も残るため）。置けていない印が立っていたら、置けたところで下ろす。

const TTL = 10 * 60 * 1000;
const RELEASE_AFTER_MS = 400;

interface Started {
  options: Options;
  inputs: string[];
  ended: boolean;
  flagAllows: string[][];
  applyCalls: () => number;
}

function fakeSdk(fake: { failApplyAt?: ReadonlySet<number> } = {}) {
  const started: Started[] = [];
  let seq = 0;
  const fn = ((params: { prompt: unknown; options?: Options }) => {
    const options = params.options ?? {};
    const index = started.length;
    const label = options.resume ?? `sess-${String(index + 1)}`;
    let applyCount = 0;
    const record: Started = {
      options,
      inputs: [],
      ended: false,
      flagAllows: [],
      applyCalls: () => applyCount,
    };
    started.push(record);

    async function* generate(): AsyncGenerator<SDKMessage, void> {
      yield {
        type: 'system',
        subtype: 'init',
        session_id: label,
        uuid: `uuid-init-${String(++seq)}`,
      } as unknown as SDKMessage;
      const iterator = (params.prompt as AsyncIterable<{ message: { content: unknown } }>)[
        Symbol.asyncIterator
      ]();
      try {
        for (;;) {
          const next = await iterator.next();
          if (next.done === true) return;
          record.inputs.push(String(next.value.message.content));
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
      }
    }

    const applyFlagSettings = async (settings: { permissions?: { allow?: string[] } }) => {
      const at = applyCount;
      applyCount += 1;
      if (fake.failApplyAt?.has(at) === true)
        throw new Error('control channel が閉じている（テスト）');
      record.flagAllows.push([...(settings.permissions?.allow ?? [])]);
    };

    return Object.assign(generate(), {
      close: () => undefined,
      interrupt: async () => undefined,
      applyFlagSettings,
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

type NoteEvent = Extract<RunnerEvent, { type: 'note' }>;
const notesOf = (events: readonly RunnerEvent[]) =>
  events.filter((event): event is NoteEvent => event.type === 'note').map((n) => n.text);

// 開き直しの settings の `permissions` に `allow` が載っていないこと（載ると後から消せない）
// 経緯（#7035）: かつては `permissions` キー自体が無いことを見ていた。release-prod の確認の規則（`permissions.ask`）を settings に置いたので、`allow` が無いことへ絞った
function hasPermissionsInSettings(options: Options | undefined): boolean {
  const settings = options?.settings;
  if (settings === undefined || typeof settings === 'string') return false;
  const permissions = (settings as { permissions?: Record<string, unknown> }).permissions;
  return permissions !== undefined && 'allow' in permissions;
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

let dir: string;
let host: RunnerHost | undefined;
let nowSpy: ReturnType<typeof vi.spyOn> | undefined;
// 一時規則の期限を超えるために、`Date.now()` を実時間に足す。時間は進み続けるので、手が空いた判定の時計は止まらない
let clockOffsetMs = 0;

beforeEach(() => {
  dir = makeTempDirSync('alteroid-runner-session-allow-rules-idle-reopen-');
  clockOffsetMs = 0;
  const realNow = Date.now.bind(Date);
  nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => realNow() + clockOffsetMs);
});

afterEach(async () => {
  nowSpy?.mockRestore();
  await host?.shutdown().catch(() => undefined);
  host = undefined;
});

function setup(fake: { failApplyAt?: ReadonlySet<number> } = {}) {
  const events: RunnerEvent[] = [];
  const sdk = fakeSdk(fake);
  host = createRunnerHost({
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
    idleCliReleaseAfterMs: RELEASE_AFTER_MS,
  });
  return { host, events, started: sdk.started };
}

async function firstReport(events: readonly RunnerEvent[]): Promise<void> {
  await vi.waitFor(
    () => {
      if (!events.some((event) => event.type === 'report')) throw new Error('1ターン目の報告待ち');
    },
    { timeout: 3000 },
  );
}

async function waitForRelease(started: readonly Started[]): Promise<void> {
  await vi.waitFor(
    () => {
      if (started[0]?.ended !== true) throw new Error('CLI がまだ畳まれていない');
    },
    { timeout: 5000 },
  );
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

// 確認に答えた担当の状態は running のまま戻らない（次の result まで）。手が空いた（done）に戻すため、もう1ターン流す
async function finishAnotherTurn(h: RunnerHost, events: readonly RunnerEvent[]): Promise<void> {
  const reports = events.filter((event) => event.type === 'report').length;
  expect(await h.send('mgr-1', 'もう一言')).toBe(true);
  await vi.waitFor(
    () => {
      if (events.filter((event) => event.type === 'report').length <= reports) {
        throw new Error('もう1ターンの報告待ち');
      }
    },
    { timeout: 3000 },
  );
}

describe('手が空いて畳んだ CLI の開き直しでも、開く時点の規則は applyFlagSettings で置く', () => {
  it('生きている一時規則と委譲先の許可規則は applyFlagSettings で置かれ、settings には載らない', async () => {
    const { host: h, events, started } = setup();
    h.setPermissionRules(['Bash(gh pr view 1)']);
    await h.start({ managerId: 'mgr-1', request: '調べて', cwd: '/work/project' });
    await firstReport(events);
    await denyThenAllow(started[0] as Started, h, 'echo live-rule', 'tu-1');
    // 0 回目: 開くときの置き直し、1 回目: 一時規則を足す回
    expect(started[0]?.flagAllows).toEqual([
      ['Bash(gh pr view 1)'],
      ['Bash(gh pr view 1)', 'Bash(echo live-rule)'],
    ]);
    await finishAnotherTurn(h, events);
    await waitForRelease(started);

    expect(await h.send('mgr-1', 'つづけて')).toBe(true);
    await vi.waitFor(() => {
      if (started[1] === undefined) throw new Error('開き直していない');
    });
    expect(hasPermissionsInSettings(started[1]?.options)).toBe(false);
    await vi.waitFor(() => {
      if (started[1]?.flagAllows.length !== 1) throw new Error('開き直しの置き直し待ち');
    });
    expect(started[1]?.flagAllows).toEqual([['Bash(gh pr view 1)', 'Bash(echo live-rule)']]);
    // 置いた後で最初の入力が流れる
    await vi.waitFor(() => {
      if (started[1]?.inputs.includes('つづけて') !== true) throw new Error('入力待ち');
    });
  });

  it('使った後の置き直しで一時規則が一覧から消え、開き直しでも戻らない', async () => {
    const { host: h, events, started } = setup();
    h.setPermissionRules(['Bash(gh pr view 1)']);
    await h.start({ managerId: 'mgr-1', request: '調べて', cwd: '/work/project' });
    await firstReport(events);
    const s = started[0] as Started;
    await denyThenAllow(s, h, 'echo rule-use', 'tu-1');
    await fire(s.options, 'PreToolUse', {
      tool_name: 'Bash',
      tool_input: { command: 'echo rule-use' },
      tool_use_id: 'tu-2',
    });
    await fire(s.options, 'PostToolUse', {
      tool_name: 'Bash',
      tool_input: { command: 'echo rule-use' },
      tool_use_id: 'tu-2',
      tool_response: {},
    });
    await vi.waitFor(() => {
      if (s.flagAllows.length < 3) throw new Error('使った後の置き直し待ち');
    });
    expect(s.flagAllows.at(-1)).toEqual(['Bash(gh pr view 1)']);
    await finishAnotherTurn(h, events);
    await waitForRelease(started);

    expect(await h.send('mgr-1', 'つづけて')).toBe(true);
    await vi.waitFor(() => {
      if (started[1] === undefined) throw new Error('開き直していない');
    });
    expect(hasPermissionsInSettings(started[1]?.options)).toBe(false);
    await vi.waitFor(() => {
      if (started[1]?.flagAllows.length !== 1) throw new Error('開き直しの置き直し待ち');
    });
    expect(started[1]?.flagAllows).toEqual([['Bash(gh pr view 1)']]);
  });

  it('期限切れの一時規則は置かれない（期限切れの note は出し、掃いたことによる置き直しは投げない）', async () => {
    const { host: h, events, started } = setup();
    h.setPermissionRules(['Bash(gh pr view 1)']);
    await h.start({ managerId: 'mgr-1', request: '調べて', cwd: '/work/project' });
    await firstReport(events);
    await denyThenAllow(started[0] as Started, h, 'echo expired-rule', 'tu-1');
    await finishAnotherTurn(h, events);
    await waitForRelease(started);
    const appliedBefore = started[0]?.applyCalls();

    clockOffsetMs = TTL + 1;
    expect(await h.send('mgr-1', 'つづけて')).toBe(true);
    await vi.waitFor(() => {
      if (started[1] === undefined) throw new Error('開き直していない');
    });
    expect(hasPermissionsInSettings(started[1]?.options)).toBe(false);
    await vi.waitFor(() => {
      if (started[1]?.flagAllows.length !== 1) throw new Error('開き直しの置き直し待ち');
    });
    // 掃いた後の一覧だけを1回置く（期限切れの一時規則は含まない）
    expect(started[1]?.flagAllows).toEqual([['Bash(gh pr view 1)']]);
    expect(started[1]?.applyCalls()).toBe(1);
    expect(started[0]?.applyCalls()).toBe(appliedBefore);
    const expired = notesOf(events).filter((n) => n.includes('分の期限が切れたので外した'));
    expect(expired).toHaveLength(1);
    expect(expired[0]).toContain('担当 mgr-1');
  });

  it('規則が1本も無い開き直しでは、settings に permissions キーが無く、applyFlagSettings も呼ばれない', async () => {
    const { host: h, events, started } = setup();
    await h.start({ managerId: 'mgr-1', request: '調べて', cwd: '/work/project' });
    await firstReport(events);
    await waitForRelease(started);
    expect(await h.send('mgr-1', 'つづけて')).toBe(true);
    await vi.waitFor(() => {
      if (started[1] === undefined) throw new Error('開き直していない');
    });
    expect(hasPermissionsInSettings(started[1]?.options)).toBe(false);
    await vi.waitFor(() => {
      if (started[1]?.inputs.includes('つづけて') !== true) throw new Error('入力待ち');
    });
    expect(started[1]?.applyCalls()).toBe(0);
  });

  it('置けていない印が立っていた担当は、開き直しの置き直しが成功して揃い、回復の note が出る', async () => {
    // 0 回目: 開くときの置き直し（成功）、1 回目: 一覧の変更の置き直し（失敗）
    const { host: h, events, started } = setup({ failApplyAt: new Set([1]) });
    h.setPermissionRules(['Bash(gh pr view 1)']);
    await h.start({ managerId: 'mgr-1', request: '調べて', cwd: '/work/project' });
    await firstReport(events);
    // 一覧の変更の置き直し（0 回目）が失敗して、印が立つ
    h.setPermissionRules(['Bash(make test)']);
    await tick();
    expect(notesOf(events).some((n) => n.includes('置けていない印を立てた'))).toBe(true);
    await waitForRelease(started);

    expect(await h.send('mgr-1', 'つづけて')).toBe(true);
    await vi.waitFor(() => {
      if (started[1] === undefined) throw new Error('開き直していない');
    });
    expect(hasPermissionsInSettings(started[1]?.options)).toBe(false);
    await vi.waitFor(() => {
      if (started[1]?.flagAllows.length !== 1) throw new Error('開き直しの置き直し待ち');
    });
    expect(started[1]?.flagAllows).toEqual([['Bash(make test)']]);
    const recovered = notesOf(events).filter((n) => n.includes('セッションの許可規則が揃った'));
    expect(recovered).toHaveLength(1);
    expect(recovered[0]).toContain('置き直せた');
  });
});
