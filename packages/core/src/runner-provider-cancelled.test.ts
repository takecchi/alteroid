import { join } from 'node:path';

import type { Options, Query, SDKMessage, query as sdkQuery } from '@anthropic-ai/claude-agent-sdk';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { makeTempDirSync } from '../../../vitest.tmpdir.js';

import { CLAUDE_CANCELLED_TOOL_RESULT_TEXT } from './claude-provider.js';
import { createCredentialStore } from './credentials.js';
import { createRunnerHost, type RunnerHost, type RunnerHostOptions } from './runner.js';

// 担当の道具の呼び出しが、誰も拒否していないのに Claude Code に取り消されたとき、
// runner は時刻と材料を日誌（note）へ残し、担当へ「拒否ではない」と言い直す1通を入れる。

interface FakeSession {
  options: Options;
  inputs: Record<string, unknown>[];
  /** runner が入力を閉じた。閉じた後も、試験が `send` した出来事は流れる（本物の CLI も走りかけのターンを最後まで回す） */
  inputClosed: boolean;
  send(message: Record<string, unknown>): Promise<void>;
  /** CLI が終わる（出来事の流れを閉じる） */
  end(): void;
}

function fakeSdk(): { fn: typeof sdkQuery; sessions: FakeSession[] } {
  const sessions: FakeSession[] = [];
  const fn = ((params: { prompt: unknown; options?: Options }) => {
    let emit: ((message: SDKMessage | null) => void) | null = null;
    let closed = false;
    const buffered: SDKMessage[] = [];
    const inputs: Record<string, unknown>[] = [];
    const session: FakeSession = {
      options: params.options ?? {},
      inputs,
      inputClosed: false,
      async send(message) {
        const sdkMessage = { session_id: 'sess-mgr', ...message } as unknown as SDKMessage;
        if (emit) emit(sdkMessage);
        else buffered.push(sdkMessage);
        await new Promise((resolve) => setTimeout(resolve, 0));
      },
      end() {
        closed = true;
        emit?.(null);
      },
    };
    sessions.push(session);
    async function* generate(): AsyncGenerator<SDKMessage, void> {
      yield {
        type: 'system',
        subtype: 'init',
        session_id: 'sess-mgr',
        uuid: 'uuid-init',
      } as unknown as SDKMessage;
      void (async () => {
        for await (const input of params.prompt as AsyncIterable<Record<string, unknown>>) {
          inputs.push(input);
        }
        session.inputClosed = true;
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

async function started(
  extra: Pick<RunnerHostOptions, 'idleCliReleaseAfterMs' | 'idleCliReleaseCheckIntervalMs'> = {},
) {
  const { fn, sessions } = fakeSdk();
  const events: Array<{ type: string; text?: string }> = [];
  const host = createRunnerHost({
    runnerId: 'runner-test',
    workspacePath: '/work/project',
    emit: (event) => {
      events.push(event as { type: string; text?: string });
    },
    queryFn: fn,
    env: { PATH: '/usr/bin' },
    credentials: createCredentialStore({
      dir: join(makeTempDirSync('alteroid-runner-provider-cancelled-'), 'creds'),
      seed: { CLAUDE_CODE_OAUTH_TOKEN: 'token-fake-000' },
      names: ['CLAUDE_CODE_OAUTH_TOKEN'],
    }),
    ...extra,
  });
  hosts.push(host);
  await host.start({ managerId: 'mgr-1', request: '走る', cwd: '/work/project' });
  const session = await vi.waitFor(() => {
    const found = sessions[0];
    if (!found) throw new Error('セッションがまだ開いていない');
    return found;
  });
  await vi.waitFor(() => expect(session.inputs).toHaveLength(1));
  const notes = () =>
    events.filter((event) => event.type === 'note').map((event) => event.text ?? '');
  return { host, sessions, session, notes };
}

const toolUse = (id: string) => ({
  type: 'assistant',
  parent_tool_use_id: null,
  uuid: `uuid-assistant-${id}`,
  message: {
    content: [{ type: 'tool_use', id, name: 'Bash', input: { command: 'gh pr diff 1' } }],
  },
});

const cancelledResult = (id: string) => ({
  type: 'user',
  parent_tool_use_id: null,
  message: {
    content: [
      {
        type: 'tool_result',
        tool_use_id: id,
        is_error: true,
        content: CLAUDE_CANCELLED_TOOL_RESULT_TEXT,
      },
    ],
  },
});

const result = (terminalReason: string) => ({
  type: 'result',
  subtype: 'success',
  result: '差分を読み始めます。',
  terminal_reason: terminalReason,
  uuid: `uuid-result-${terminalReason}`,
});

describe('誰も拒否していない取り消し', () => {
  it('取り消しを時刻と id つきで日誌へ残し、ターンが終わったら拒否ではないと言い直す1通（synthetic）を入れる', async () => {
    const { session, notes } = await started();

    await session.send(toolUse('toolu_018bd3e1'));
    await session.send(cancelledResult('toolu_018bd3e1'));
    await session.send(result('aborted_tools'));

    await vi.waitFor(() => expect(session.inputs).toHaveLength(2));
    expect(session.inputs[1]).toMatchObject({ isSynthetic: true });
    expect(JSON.stringify(session.inputs[1])).toContain('拒否していない');
    expect(JSON.stringify(session.inputs[1])).toContain('toolu_018bd3e1');

    const cancelledNote = notes().find((text) => text.includes('Claude Code に取り消された'));
    expect(cancelledNote).toContain('toolu_018bd3e1');
    expect(cancelledNote).toMatch(/時刻 \d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z/);
    expect(notes().some((text) => text.includes('ターンの終わり方: aborted_tools'))).toBe(true);
  });

  it('取り消しの後に担当が道具を回し続けたターンでは、言い直さない', async () => {
    const { session, notes } = await started();

    await session.send(toolUse('toolu_a'));
    await session.send(cancelledResult('toolu_a'));
    await session.send(toolUse('toolu_b'));
    await session.send({
      type: 'user',
      parent_tool_use_id: null,
      message: { content: [{ type: 'tool_result', tool_use_id: 'toolu_b', content: 'ok' }] },
    });
    await session.send(result('completed'));

    await vi.waitFor(() =>
      expect(notes().some((text) => text.includes('ターンの終わり方: completed'))).toBe(true),
    );
    expect(session.inputs).toHaveLength(1);
  });
});

/**
 * runner が入力を閉じた後も、CLI は走りかけのターンを最後まで回す。その間の道具の呼び出しは、PreToolUse のフックを
 * runner へ問い合わせられず、ターンを止めないまま1件ずつ同じ文で取り消される（2026-12-02 10:00〜12:30Z の事象）。
 * ターンの中断ではないので、記録も言い直しも「入力を閉じた後」の経路として名指す。
 */
describe('入力を閉じた後の呼び出しの取り消し', () => {
  async function cancelAfterInputClosed(session: FakeSession): Promise<void> {
    await vi.waitFor(() => expect(session.inputClosed).toBe(true));
    await session.send(toolUse('toolu_after_close'));
    await session.send(cancelledResult('toolu_after_close'));
    await session.send(result('completed'));
    session.end();
  }

  it('鍵の付け替えで入力を閉じた後の取り消しは、その経路として記録し、開き直した先へ言い直しを入れる', async () => {
    const { host, sessions, session, notes } = await started();
    await session.send(result('completed'));

    await host.setCredentials([{ name: 'CLAUDE_CODE_OAUTH_TOKEN', value: 'token-fake-new-111' }]);
    await cancelAfterInputClosed(session);

    await vi.waitFor(() => {
      const cancelledNote = notes().find((text) => text.includes('toolu_after_close'));
      expect(cancelledNote).toContain('runner の畳み=鍵の付け替えで入力を閉じた後');
      expect(cancelledNote).toContain('PreToolUse');
      expect(cancelledNote).not.toContain('ターンの中断で取り消された');
    });
    const reopened = await vi.waitFor(() => {
      const found = sessions[1];
      if (!found) throw new Error('開き直し待ち');
      return found;
    });
    await vi.waitFor(() => expect(reopened.inputs).toHaveLength(1));
    expect(JSON.stringify(reopened.inputs[0])).toContain('toolu_after_close');
    expect(JSON.stringify(reopened.inputs[0])).toContain('入力を閉じた後');
  });

  it('手が空いた CLI を畳むため入力を閉じた後の取り消しも、その経路として記録する', async () => {
    const { session, notes } = await started({
      idleCliReleaseAfterMs: 0,
      idleCliReleaseCheckIntervalMs: 10,
    });
    await session.send(result('completed'));

    await cancelAfterInputClosed(session);

    await vi.waitFor(() => {
      const cancelledNote = notes().find((text) => text.includes('toolu_after_close'));
      expect(cancelledNote).toContain('runner の畳み=手が空いた CLI を畳むため入力を閉じた後');
      expect(cancelledNote).toContain('PreToolUse');
    });
  });
});
