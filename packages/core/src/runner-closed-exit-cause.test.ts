import type { Query, query as sdkQuery } from '@anthropic-ai/claude-agent-sdk';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { runnerEventSchema } from './runner-protocol.js';
import type { RunnerEvent } from './runner-protocol.js';
import { createRunnerHost, type RunnerHost } from './runner.js';

// CLI が stderr に何も書かずに exit code 1 で終わったときに SDK が投げる例外の形（sdk.mjs の `Claude Code process exited with code ${e}`）
const EXITED = new Error('Claude Code process exited with code 1');

/** 渡した SDK のメッセージを順に流し、流し終えたら例外を投げる（CLI が落ちた形）。 */
function sdkThatYieldsThenThrows(messages: readonly unknown[]): typeof sdkQuery {
  return ((): Query => {
    let index = 0;
    const stream = {
      [Symbol.asyncIterator]() {
        return this;
      },
      next: (): Promise<IteratorResult<unknown>> =>
        index < messages.length
          ? Promise.resolve({ done: false, value: messages[index++] })
          : Promise.reject(EXITED),
      return: (): Promise<IteratorResult<never>> =>
        Promise.resolve({ done: true, value: undefined }),
    };
    return Object.assign(stream, {
      close: () => undefined,
      interrupt: async () => undefined,
    }) as unknown as Query;
  }) as unknown as typeof sdkQuery;
}

const SESSION = 'sess-exit-cause';

const initMessage = {
  type: 'system',
  subtype: 'init',
  session_id: SESSION,
  uuid: 'u-init',
  model: 'claude-opus-5-5',
  tools: [],
  mcp_servers: [],
  apiKeySource: 'none',
  permissionMode: 'default',
  cwd: '/work/project',
};

function apiRetry(status: number | null, error: string) {
  return {
    type: 'system',
    subtype: 'api_retry',
    attempt: 2,
    max_retries: 10,
    retry_delay_ms: 1000,
    error_status: status,
    error,
    session_id: SESSION,
    uuid: `u-retry-${String(status)}`,
  };
}

function errorResult(status: number, text: string) {
  return {
    type: 'result',
    subtype: 'success',
    is_error: true,
    api_error_status: status,
    result: text,
    session_id: SESSION,
    uuid: 'u-result',
    duration_ms: 10,
    duration_api_ms: 5,
    num_turns: 1,
    total_cost_usd: 0,
    usage: {},
    modelUsage: {},
    permission_denials: [],
  };
}

let hosts: RunnerHost[] = [];

afterEach(async () => {
  await Promise.all(hosts.map((host) => host.shutdown().catch(() => undefined)));
  hosts = [];
});

async function closedAfter(
  messages: readonly unknown[],
  how: 'start' | 'resume' = 'start',
): Promise<Extract<RunnerEvent, { type: 'closed' }>> {
  const events: RunnerEvent[] = [];
  const host = createRunnerHost({
    runnerId: 'runner-exit-cause',
    workspacePath: '/work/project',
    emit: (event) => events.push(event),
    queryFn: sdkThatYieldsThenThrows(messages),
    env: { PATH: '/usr/bin' },
  });
  hosts.push(host);
  if (how === 'start') {
    await host.start({ managerId: 'mgr-1', request: '最初の依頼', cwd: '/work/project' });
  } else {
    await host.resume({
      managerId: 'mgr-1',
      sessionId: 'sess-dead',
      cwd: '/work/project',
      request: '最初の依頼',
      message: '続きの一言',
    });
  }
  let closed: Extract<RunnerEvent, { type: 'closed' }> | undefined;
  await vi.waitFor(() => {
    closed = events.find(
      (event): event is Extract<RunnerEvent, { type: 'closed' }> => event.type === 'closed',
    );
    if (closed === undefined) throw new Error('closed がまだ降りてきていない');
  });
  // デーモンとの境界を通す: 新しい欄で closed ごと読めなくなっていないことを測る
  const parsed = runnerEventSchema.safeParse(JSON.parse(JSON.stringify(closed)) as unknown);
  if (!parsed.success) throw new Error(`境界で落ちた: ${parsed.error.message}`);
  if (parsed.data.type !== 'closed') throw new Error('closed ではない');
  return parsed.data;
}

describe('CLI が exit code 1 で落ちた回、落ちる直前のストリームの印から判定して closed に載せる', () => {
  it('落ちる直前の result が 401 なら auth と判定し、reason は今までどおり', async () => {
    const closed = await closedAfter([
      initMessage,
      errorResult(401, 'Failed to authenticate. API Error: 401 Invalid bearer token'),
    ]);
    expect(closed.status).toBe('failed');
    expect(closed.reason).toBe(
      'マネージャーのセッションが落ちた: Error: Claude Code process exited with code 1',
    );
    expect(closed.exitCause?.kind).toBe('auth');
    expect(closed.exitCause?.basis).toContain('code=success/401');
    expect(closed.exitCause?.basis).toContain('Invalid bearer token');
  });

  it('api_retry（system/api_retry）の 429 が最後なら quota と判定する', async () => {
    const closed = await closedAfter([initMessage, apiRetry(429, 'rate_limit')]);
    expect(closed.exitCause?.kind).toBe('quota');
    expect(closed.exitCause?.basis).toContain(
      '最後の api_retry: status=429 error=rate_limit 2/10 回目',
    );
  });

  it('何も届かないまま落ちたら before_init と判定し、材料に「出来事 0 件」を載せる', async () => {
    const closed = await closedAfter([]);
    expect(closed.exitCause?.kind).toBe('before_init');
    expect(closed.exitCause?.basis).toContain('この CLI から届いた出来事 0 件');
  });

  it('init が来て、失敗の印が何も無いまま落ちたら unknown（判定できなかった）とし、材料を添える', async () => {
    const closed = await closedAfter([initMessage]);
    expect(closed.exitCause?.kind).toBe('unknown');
    expect(closed.exitCause?.basis).toContain('init は届いていた');
  });

  it('resume で開いて init が来ないまま落ち、戻れないと確定した回（lost）にも判定が載る', async () => {
    const closed = await closedAfter([], 'resume');
    expect(closed.status).toBe('lost');
    expect(closed.exitCause?.kind).toBe('resume');
  });
});
