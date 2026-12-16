import { describe, expect, it } from 'vitest';

import { describeTokenSituation, type TokenSituationRow } from './situation.js';
import { createMemoryStores } from './testing.js';
import { createCloneTools } from './tools.js';

const AT = Date.parse('2026-12-15T00:00:00.000Z');
const DAY = 24 * 60 * 60 * 1000;

function modelCooldown(until: number) {
  return { until, source: 'notice_text' as const };
}

const POOL: TokenSituationRow[] = [
  { id: 'k1', label: 'ok' },
  { id: 'k2', label: 'fable-1', modelCooldowns: { fable: modelCooldown(AT + 3 * DAY) } },
  { id: 'k3', label: 'fable-2', modelCooldowns: { fable: modelCooldown(AT + 3 * DAY) } },
  { id: 'k4', label: 'whole', cooldownUntil: AT + DAY },
];

describe('毎ターンの認証トークンの行: 系列だけの冷却を鍵まるごとと分けて数える', () => {
  it('系列だけ止まっている鍵を別に数え、冷却中は鍵まるごとだけにして、借りる系列ごとの使える本数を出す', () => {
    const text = describeTokenSituation({
      tokens: POOL,
      active: { tokenId: 'k1' },
      at: AT,
      uses: { clone: 'fable', manager: ['opus', 'sonnet'] },
    });

    expect(text).toContain(
      'プール 4 本: 使える 1 / 系列だけ止まっている 2（fable 2） / 冷却中（鍵まるごと） 1',
    );
    expect(text).toContain(
      '借りる系列ごと: clone（fable）に使える 1 本・manager（opus+sonnet）に使える 3 本',
    );
  });

  it('系列だけ止まっている鍵が無ければ、行は今までと同じ（系列ごとの本数は足さない）', () => {
    const text = describeTokenSituation({
      tokens: [POOL[0]!, POOL[3]!],
      active: { tokenId: 'k1' },
      at: AT,
      uses: { clone: 'fable', manager: ['opus'] },
    });

    expect(text).toContain('プール 2 本: 使える 1 / 冷却中 1 /');
    expect(text).not.toContain('借りる系列ごと');
    expect(text).not.toContain('系列だけ止まっている');
  });

  it('使われている系列が分からなければ、系列ごとの本数は言わない', () => {
    const text = describeTokenSituation({ tokens: POOL, active: { tokenId: 'k1' }, at: AT });

    expect(text).toContain('系列だけ止まっている 2（fable 2）');
    expect(text).not.toContain('借りる系列ごと');
  });
});

describe('token_list: 系列だけの冷却を鍵ごとに出す', () => {
  it('系列の冷却は鍵まるごとの冷却と別の行に、系列名と明けを付けて出す', async () => {
    const stores = createMemoryStores();
    const until = Date.now() + 3 * DAY;
    await stores.tokens.replace([
      {
        id: 'tok-a',
        label: 'scoped',
        order: 0,
        value: 'fake-token-value-a',
        modelCooldowns: {
          fable: {
            until,
            source: 'notice_text',
            rejectedAt: new Date().toISOString(),
            reason: "You've hit your Fable limit · resets Dec 18, 6am (Asia/Tokyo)",
          },
        },
      },
    ]);
    const tools = createCloneTools({
      stores,
      emit: () => undefined,
      memoryCause: () => 'clone',
      conversationId: () => 'conv-1',
    });
    const found = tools.find((entry) => entry.name === 'token_list');
    if (!found) throw new Error('token_list が無い');
    const result = await found.handler({} as never, {});
    const output = (result.content ?? [])
      .map((block) => (block.type === 'text' ? block.text : ''))
      .join('');

    expect(output).toContain('cooling（系列だけ: fable）');
    expect(output).toContain(`系列 fable: 明け ${new Date(until).toISOString()}`);
    expect(output).toContain("You've hit your Fable limit");
    expect(output).not.toContain('冷却明け');
    expect(output).not.toContain('fake-token-value');
  });
});
