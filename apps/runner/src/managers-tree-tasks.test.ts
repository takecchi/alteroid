import { createHash } from 'node:crypto';

import { createRunnerHost, type RunnerEvent, type RunnerHost } from '@alteroid/core';
import type { Query, query as sdkQuery } from '@anthropic-ai/claude-agent-sdk';
import { describe, expect, it } from 'vitest';

import { createRunnerApp, Outbox } from './app.js';
import { appDefaults } from './app-defaults.test-support.js';
import type { DetachedProcessCounts, TaskBreakdownReader } from './tasks.js';

const TOKEN = 'daemon-only-token';
const TOKEN_SHA256 = createHash('sha256').update(TOKEN, 'utf8').digest('hex');

// 待ち続ける偽 SDK を抱えたまま `shutdown()` を呼ぶと返らないので、畳む前に `fail` で落とす（`health-managers-on-failure.test.ts` と同じ形）。
function heldSdk(): { fn: typeof sdkQuery; fail: (error: unknown) => void } {
  const rejects: ((error: unknown) => void)[] = [];
  const fn = ((): Query => {
    let reject!: (error: unknown) => void;
    const held = new Promise<IteratorResult<never>>((_resolve, rejectHeld) => {
      reject = rejectHeld;
    });
    rejects.push(reject);
    const stream = {
      [Symbol.asyncIterator]() {
        return this;
      },
      next: (): Promise<IteratorResult<never>> => held,
      return: (): Promise<IteratorResult<never>> =>
        Promise.resolve({ done: true, value: undefined }),
    };
    return Object.assign(stream, {
      close: () => undefined,
      interrupt: async () => undefined,
    }) as unknown as Query;
  }) as unknown as typeof sdkQuery;
  return {
    fn,
    fail: (error) => {
      for (const reject of rejects) reject(error);
    },
  };
}

function hostOf(sdk: typeof sdkQuery): RunnerHost {
  return createRunnerHost({
    runnerId: 'runner-6905',
    workspacePath: '/workspace',
    emit: (_event: RunnerEvent) => undefined,
    queryFn: sdk,
    env: { PATH: '/usr/bin' },
  });
}

async function listManagers(
  counts: DetachedProcessCounts | undefined,
): Promise<Array<Record<string, unknown>>> {
  const sdk = heldSdk();
  const host = hostOf(sdk.fn);
  const reader = {
    detachedProcessCounts: () => counts,
    read: async () => undefined,
  } as unknown as TaskBreakdownReader;
  const app = createRunnerApp({
    host,
    outbox: new Outbox(),
    tokenSha256: TOKEN_SHA256,
    ...appDefaults(),
    taskBreakdownReader: reader,
  });
  await host.start({ managerId: 'mgr-counted', request: '依頼', cwd: '/workspace' });
  await host.start({ managerId: 'mgr-folded', request: '依頼', cwd: '/workspace' });
  await host.start({ managerId: 'mgr-new', request: '依頼', cwd: '/workspace' });
  const response = await app.request('/managers', {
    headers: { authorization: `Bearer ${TOKEN}` },
  });
  expect(response.status).toBe(200);
  const body = (await response.json()) as { managers: Array<Record<string, unknown>> };
  sdk.fail(new Error('後片付け'));
  await host.shutdown();
  return body.managers;
}

describe('GET /managers の treeTasks（#6905）', () => {
  it('⭐ 数えた委譲には treeTasks を付ける。木が無い（CLI を畳んだ）委譲は 0/0、走査の後に名簿へ入った委譲には付けない', async () => {
    const managers = await listManagers({
      at: Date.now(),
      scanned: new Set(['mgr-counted', 'mgr-folded']),
      byManager: new Map([['mgr-counted', 2]]),
      tree: {
        byManager: new Map([['mgr-counted', { threads: 312, processes: 41 }]]),
        unattributed: { threads: 0, processes: 0 },
      },
    });

    const byId = new Map(managers.map((manager) => [manager.managerId, manager]));
    expect(byId.get('mgr-counted')?.treeTasks).toEqual({ threads: 312, processes: 41 });
    expect(byId.get('mgr-folded')?.treeTasks).toEqual({ threads: 0, processes: 0 });
    expect(byId.get('mgr-new')).not.toHaveProperty('treeTasks');
  });

  it('数えが無い（観測しない構成・走査が読めなかった・古い）ときは、どの委譲にも欄を付けない', async () => {
    const managers = await listManagers(undefined);

    expect(managers).toHaveLength(3);
    for (const manager of managers) expect(manager).not.toHaveProperty('treeTasks');
  });
});
