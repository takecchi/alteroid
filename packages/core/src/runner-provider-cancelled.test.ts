import type { Options, Query, SDKMessage, query as sdkQuery } from '@anthropic-ai/claude-agent-sdk';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { CLAUDE_TURN_ABORT_TOOL_RESULT_TEXT } from './claude-provider.js';
import { createRunnerHost, type RunnerHost } from './runner.js';

// 担当の道具の呼び出しが、誰も拒否していないのに Claude Code のターンの中断で取り消されたとき、
// runner は時刻と材料を日誌（note）へ残し、担当へ「拒否ではない」と言い直す1通を入れる。

interface FakeSession {
  options: Options;
  inputs: Record<string, unknown>[];
  send(message: Record<string, unknown>): Promise<void>;
}

function fakeSdk(): { fn: typeof sdkQuery; sessions: FakeSession[] } {
  const sessions: FakeSession[] = [];
  const fn = ((params: { prompt: unknown; options?: Options }) => {
    let emit: ((message: SDKMessage | null) => void) | null = null;
    let closed = false;
    const buffered: SDKMessage[] = [];
    const inputs: Record<string, unknown>[] = [];
    sessions.push({
      options: params.options ?? {},
      inputs,
      async send(message) {
        const sdkMessage = { session_id: 'sess-mgr', ...message } as unknown as SDKMessage;
        if (emit) emit(sdkMessage);
        else buffered.push(sdkMessage);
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
        for await (const input of params.prompt as AsyncIterable<Record<string, unknown>>) {
          inputs.push(input);
        }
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

async function started() {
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
  return { session, notes };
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
        content: CLAUDE_TURN_ABORT_TOOL_RESULT_TEXT,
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

    const cancelledNote = notes().find((text) => text.includes('ターンの中断で取り消された'));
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
