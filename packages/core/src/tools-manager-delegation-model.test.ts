import { describe, expect, it } from 'vitest';

import type { DelegationModelVerdict } from './delegation-model.js';
import type { ManagerSendOptions, ManagerStartInput, ManagerSummary } from './manager.js';
import { createMemoryStores } from './testing.js';
import { createCloneTools } from './tools.js';

// manager_start / manager_send の model: 確認が ok のときだけ pool へ渡る。ok 以外・口が未配線なら、pool を呼ばず（起こさない・送らない）理由を返す。

function build(verify?: (model: string) => Promise<DelegationModelVerdict>) {
  const stores = createMemoryStores();
  const started: ManagerStartInput[] = [];
  const sent: { managerId: string; options: ManagerSendOptions | undefined }[] = [];
  const managers = {
    async start(input: ManagerStartInput): Promise<ManagerSummary> {
      started.push(input);
      return {
        managerId: 'mgr-1',
        status: 'running',
        live: true,
        cwd: '/work',
        request: input.request,
        startedAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
        waiting: [],
        runnerId: 'runner-a',
      };
    },
    async get() {
      return undefined;
    },
    async send(managerId: string, _message: string, options?: ManagerSendOptions) {
      sent.push({ managerId, options });
      return { outcome: 'delivered', detail: '届けた' };
    },
  } as never;
  const tools = createCloneTools({
    stores,
    emit: () => undefined,
    memoryCause: () => 'clone',
    conversationId: () => undefined,
    managers,
    ...(verify === undefined ? {} : { verifyDelegationModel: verify }),
  });
  const find = (name: string) => {
    const tool = tools.find((entry) => entry.name === name);
    if (tool === undefined) throw new Error(`${name} が無い`);
    return tool;
  };
  return { started, sent, start: find('manager_start'), send: find('manager_send') };
}

function textOf(result: unknown): string {
  return JSON.stringify(result);
}

describe('manager_start の model', () => {
  it('確認が ok なら pool.start に model が渡る', async () => {
    const s = build(async (model) => ({ kind: 'ok', model }));
    await s.start.handler({ request: '調べて', model: 'claude-sonnet-5-5' } as never, {});
    expect(s.started[0]?.model).toBe('claude-sonnet-5-5');
  });

  it('省略すれば確認も呼ばず、model を渡さない', async () => {
    let called = 0;
    const s = build(async (model) => {
      called += 1;
      return { kind: 'ok', model };
    });
    await s.start.handler({ request: '調べて' } as never, {});
    expect(called).toBe(0);
    expect(s.started[0]).not.toHaveProperty('model');
  });

  it('口が未配線なら、素通しせず断る（起こさない）', async () => {
    const s = build();
    const result = await s.start.handler({ request: '調べて', model: 'x' } as never, {});
    expect(s.started).toEqual([]);
    expect(textOf(result)).toContain('配線されていない');
  });

  it.each([
    ['invalid', '値が使えない'],
    ['not_in_candidates', '候補の一覧にある id だけ'],
    ['not_found', '使えない id だった'],
    ['limited', '使えない id と決まったのではない'],
    ['unverified', '確かめられなかった'],
  ] as const)('%s は起こさず、区別された理由を返す', async (kind, phrase) => {
    const s = build(async () => ({ kind, reason: 'r' }) as DelegationModelVerdict);
    const result = await s.start.handler(
      { request: '調べて', model: 'claude-opus-5-5' } as never,
      {},
    );
    expect(s.started).toEqual([]);
    expect(textOf(result)).toContain(phrase);
    expect(textOf(result)).toContain('起こしていない');
  });

  it('確認が投げても起こさない', async () => {
    const s = build(async () => {
      throw new Error('boom');
    });
    await s.start.handler({ request: '調べて', model: 'claude-opus-5-5' } as never, {});
    expect(s.started).toEqual([]);
  });
});

describe('manager_send の model', () => {
  it('確認が ok なら pool.send に model が渡る', async () => {
    const s = build(async (model) => ({ kind: 'ok', model }));
    await s.send.handler(
      { managerId: 'mgr-1', message: '続けて', model: 'claude-sonnet-5-5' } as never,
      {},
    );
    expect(s.sent[0]?.options?.model).toBe('claude-sonnet-5-5');
  });

  it('省略すれば model を渡さない', async () => {
    const s = build(async (model) => ({ kind: 'ok', model }));
    await s.send.handler({ managerId: 'mgr-1', message: '続けて' } as never, {});
    expect(s.sent[0]?.options).not.toHaveProperty('model');
  });

  it('口が未配線なら、送らずに断る', async () => {
    const s = build();
    const result = await s.send.handler(
      { managerId: 'mgr-1', message: '続けて', model: 'x' } as never,
      {},
    );
    expect(s.sent).toEqual([]);
    expect(textOf(result)).toContain('配線されていない');
  });

  it.each(['invalid', 'not_in_candidates', 'not_found', 'limited', 'unverified'] as const)(
    '%s は送らず（pool.send を呼ばず）、送っていないと返す',
    async (kind) => {
      const s = build(async () => ({ kind, reason: 'r' }) as DelegationModelVerdict);
      const result = await s.send.handler(
        { managerId: 'mgr-1', message: '続けて', model: 'claude-opus-5-5' } as never,
        {},
      );
      expect(s.sent).toEqual([]);
      expect(textOf(result)).toContain('送っていない');
    },
  );
});
