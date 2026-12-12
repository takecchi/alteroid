import { describe, expect, it } from 'vitest';

import { heuristicChars } from './quantity.js';
import type { CloneRuntimeFacts } from './self.js';
import type { Stores } from './store.js';
import { createMemoryStores } from './testing.js';
import { createCloneTools } from './tools.js';

const RUNTIME: CloneRuntimeFacts = {
  revision: { commit: null, short: null, source: null },
  buildTime: { builtAt: null },
  declaredModel: 'fable',
  modelOverridden: false,
  modelEnvKey: 'ALTEROID_CLONE_MODEL',
  sdkModel: null,
  effort: null,
  requestedEffort: null,
  claudeCodeVersion: null,
  apiKeySource: null,
  permissionMode: null,
  requestedPermissionMode: 'auto',
  mcpServers: [],
  sessionId: null,
  resumedFrom: null,
  injectedMemoryChars: heuristicChars(0),
  systemPromptChars: heuristicChars(0),
  lastContextUsage: null,
};

async function selfStatus(stores: Stores): Promise<string> {
  const tools = createCloneTools({
    stores,
    emit: () => undefined,
    memoryCause: () => 'clone',
    conversationId: () => undefined,
    runtime: () => RUNTIME,
  });
  const found = tools.find((entry) => entry.name === 'self_status');
  if (!found) throw new Error('self_status が無い');
  const result = await found.handler({} as never, {});
  return (result.content ?? []).map((part) => ('text' in part ? part.text : '')).join('');
}

const item = (over: Record<string, unknown>) => ({
  class: 'metrics' as const,
  days: 30,
  before: '2026-01-01T00:00:00.000Z',
  target: { count: 120, capped: true },
  remaining: { count: 120, capped: true },
  oldestAt: null,
  deleted: 0,
  newestDeletedAt: null,
  complete: false,
  ...over,
});

describe('self_status の日誌の保持期間の1行', () => {
  it('走行の記録が無ければ、無いと言って GET の在りかを示す（「消した」とも「消していない」とも言わない）', async () => {
    const reply = await selfStatus(createMemoryStores());
    expect(reply).toContain('日誌の保持期間: 走行の記録がまだ無い');
    expect(reply).toContain('GET /journal/retention');
  });

  it('dry の後は、数えただけで消していないことと、対象件数（以上の印つき）を言う', async () => {
    const stores = createMemoryStores();
    await stores.journal.append({
      type: 'journal_retention',
      mode: 'dry',
      phase: 'done',
      classes: [item({})],
    });
    const reply = await selfStatus(stores);
    expect(reply).toContain('日誌の保持期間: 最後の走行');
    expect(reply).toContain('dry・消していない');
    expect(reply).toContain('対象 120件以上');
  });

  it('on の後は、消した件数を言う', async () => {
    const stores = createMemoryStores();
    await stores.journal.append({
      type: 'journal_retention',
      mode: 'on',
      phase: 'done',
      classes: [
        item({
          deleted: 77,
          newestDeletedAt: '2026-01-01T00:00:00.000Z',
          target: { count: 0, capped: false },
          remaining: { count: 0, capped: false },
          complete: true,
        }),
      ],
    });
    expect(await selfStatus(stores)).toContain('77件を消した');
  });

  it('日誌を読めなければ、読めなかったと言い、ほかの節は出す', async () => {
    const stores = createMemoryStores();
    const broken = {
      ...stores,
      journal: {
        ...stores.journal,
        list: stores.journal.list.bind(stores.journal),
        listPage: () => Promise.reject(new Error('日誌が落ちている')),
      },
    } as unknown as Stores;
    const reply = await selfStatus(broken);
    expect(reply).toContain('日誌の保持期間: 日誌を読めなかった（Error: 日誌が落ちている）');
  });
});
