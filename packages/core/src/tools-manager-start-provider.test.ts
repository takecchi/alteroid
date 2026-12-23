import { createHash } from 'node:crypto';

import { describe, expect, it } from 'vitest';
import { z } from 'zod';

import { createCloneTools } from './tools.js';
import type { ManagerStartInput, ManagerSummary } from './manager.js';
import { createMemoryStores } from './testing.js';

function build() {
  const stores = createMemoryStores();
  const started: ManagerStartInput[] = [];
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
  } as never;
  const tools = createCloneTools({
    stores,
    emit: () => undefined,
    memoryCause: () => 'clone',
    conversationId: () => undefined,
    managers,
  });
  const tool = tools.find((entry) => entry.name === 'manager_start');
  if (tool === undefined) throw new Error('manager_start が無い');
  return { stores, started, tool };
}

// `.shape` を読む: 道具の入力は知らない引数を断る strict な object に包んで渡しているため。指紋は従来どおり z.object から取る
function shapeOf(tool: { inputSchema: unknown }): z.ZodRawShape {
  return (tool.inputSchema as z.ZodObject<z.ZodRawShape>).shape;
}

function fingerprint(tool: { description: string; inputSchema: unknown }): string {
  const schema = z.toJSONSchema(z.object(shapeOf(tool)));
  return createHash('sha256')
    .update(JSON.stringify({ description: tool.description, schema }))
    .digest('hex');
}

// supersedes を足した版（#4861）: provider 引数を持たないことは変えていない
// request の説明に「1文字以上。空白だけは断る」を足した版（#5076）: 引数の並びと provider 引数を持たないことは変えていない。
// taskId を足した版（#5469 P3）: 引数の並びの末尾に足しただけで、provider 引数を持たないことは変えていない。
// taskId の説明に「渡さないと返答で自動 done になる」を足した版（#5469 P5）: 説明文だけの変更で、provider 引数を持たないことは変えていない。
// taskId の説明の「渡さないと…自動 done」を、「省略すると、読んだ人間の依頼が1件だけのときはその task に結ぶ」に直した版: 説明文だけの変更。
// model を足した版（委譲ごとのマネージャーのモデル指定）: 引数の並びの末尾に足し、説明文に1文足しただけで、provider 引数を持たないことは変えていない。
// 前の値は 972aaa33e9db6c1ab62f5c7253a8902f19cc9db949edd180899251530b571ed6（その前は c3c72f675a5704f301510d99570121026756216aaa02f1c80da18ff1253d30e9、その前は 45404ad261f30d4974ae8cba692fbee201603704d624f79eacad359543865427）
const BASELINE = '704ae39afa0b26ed2fb917c57b35d522e2205ade68a5d4d1b2049eef540bea2f';

describe('manager_start の provider 引数（撤去済み）', () => {
  it('provider 引数を持たず、スキーマと説明文は PEERS が閉じていたときと同一', () => {
    const { tool } = build();
    expect(Object.keys(shapeOf(tool))).toEqual([
      'request',
      'cwd',
      'attachments',
      'runnerId',
      'supersedes',
      'taskId',
      'model',
    ]);
    expect(fingerprint(tool as never)).toBe(BASELINE);
  });

  it('型の抜け道で provider を渡されても、ManagerPool.start へは届けない（Claude で起こす）', async () => {
    const { tool, started, stores } = build();
    await tool.handler({ request: 'レビューして', provider: 'codex' } as never, {});
    expect(started).toEqual([{ request: 'レビューして' }]);
    expect(started[0]).not.toHaveProperty('provider');
    const journal = (await stores.journal.list({ types: ['decision'] })).map((e) =>
      e.type === 'decision' ? e.decision : '',
    );
    expect(journal.some((line) => line.includes('codex'))).toBe(false);
  });
});
