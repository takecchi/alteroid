import { describe, expect, it } from 'vitest';

import { createMemoryStores } from './testing.js';
import { DEFAULT_TOKEN_ROTATION_SETTINGS, type AgentToken } from './token-pool.js';
import type { ModelFamily } from './token-model-scope.js';
import { createTokenRotator, tokenRotationEntry } from './token-rotator.js';

// 借りる側のモデルを見る回し手（#6973 の2）。現役が系列だけ冷えたとき、他の系列で走っている manager・作業者を巻き添えにしない
const START = Date.parse('2026-12-15T03:00:00.000Z');
const HOUR = 3_600_000;

function fableCooled(until: number): Pick<AgentToken, 'modelCooldowns'> {
  return {
    modelCooldowns: {
      fable: { until, rejectedAt: '2026-12-15T03:00:00.000Z', reason: 'fable limit' },
    },
  };
}

function opusCooled(until: number): Pick<AgentToken, 'modelCooldowns'> {
  return {
    modelCooldowns: {
      opus: { until, rejectedAt: '2026-12-15T03:00:00.000Z', reason: 'opus limit' },
    },
  };
}

async function useFailover(h: ReturnType<typeof setup>): Promise<void> {
  await h.stores.tokens.writeSettings({
    ...DEFAULT_TOKEN_ROTATION_SETTINGS,
    distribution: 'failover',
  });
}

function setup(familiesInUse?: () => readonly ModelFamily[]) {
  const stores = createMemoryStores();
  const clock = { now: START };
  const spreads: string[] = [];
  const rotator = createTokenRotator({
    stores,
    probe: { probe: async () => ({ verdict: 'usable' }) },
    spread: {
      spread: async (token) => {
        spreads.push(token.id);
        return [{ target: 'runner', ok: true }];
      },
    },
    now: () => new Date(clock.now),
    ...(familiesInUse === undefined ? {} : { familiesInUse }),
  });
  return { stores, clock, spreads, rotator };
}

const row = (id: string, order: number, extra: Partial<AgentToken> = {}): AgentToken => ({
  id,
  label: `label-${id}`,
  value: `value-${id}`,
  order,
  ...extra,
});

const fableRejected = {
  facts: {
    kind: 'seven_day_overage_included',
    status: 'rejected',
    resetsAt: START + HOUR,
  } as never,
  transition: 'rejected' as const,
  model: 'fable',
  observedBy: { tokenId: 'a', generation: 1 },
};

async function seed(
  h: ReturnType<typeof setup>,
  tokens: AgentToken[],
  activeId = 'a',
): Promise<void> {
  await h.stores.tokens.replace(tokens);
  await h.stores.tokens.writeActive({
    tokenId: activeId,
    generation: 1,
    rotatedAt: '2026-12-15T00:00:00.000Z',
  });
}

describe('回し手: 現役が Fable だけ冷えたとき', () => {
  it('Fable で使える候補が無ければ回さない（ignored・世代も変わらず、系列を日誌へ残す）', async () => {
    const h = setup();
    await seed(h, [row('a', 0), row('b', 1, fableCooled(START + HOUR))]);

    const outcome = await h.rotator.observe(fableRejected);

    expect(outcome.kind).toBe('ignored');
    if (outcome.kind !== 'ignored') return;
    expect(outcome.why).toContain('系列 fable だけ止まった');
    expect(outcome.why).toContain('他の系列は、この鍵のまま走れる');
    expect(outcome.modelFamily).toBe('fable');
    expect(await h.stores.tokens.readActive()).toMatchObject({ tokenId: 'a', generation: 1 });
    expect(h.spreads).toEqual([]);
    const a = (await h.stores.tokens.list()).find((token) => token.id === 'a');
    expect(a?.modelCooldowns?.fable?.until).toBe(START + HOUR);
    expect(a?.cooldownUntil).toBeUndefined();
    expect(tokenRotationEntry(outcome)).toMatchObject({
      event: 'not_rotated',
      modelFamily: 'fable',
    });
  });

  it('balanced では、Fable で使える候補が在っても現役を回さない（世代が変わらない。担当の巻き添えを避け、clone は配り手が選び直す）', async () => {
    const h = setup();
    await seed(h, [row('a', 0), row('b', 1)]);

    const outcome = await h.rotator.observe(fableRejected);

    expect(outcome.kind).toBe('ignored');
    if (outcome.kind !== 'ignored') return;
    expect(outcome.modelFamily).toBe('fable');
    expect(outcome.why).toContain('balanced');
    expect(await h.stores.tokens.readActive()).toMatchObject({ tokenId: 'a', generation: 1 });
    expect(h.spreads).toEqual([]);
    const a = (await h.stores.tokens.list()).find((token) => token.id === 'a');
    expect(a?.modelCooldowns?.fable?.until).toBe(START + HOUR);
  });

  it('failover では、Fable で使える候補が在れば回す', async () => {
    const h = setup();
    await seed(h, [row('a', 0), row('b', 1)]);
    await useFailover(h);

    const outcome = await h.rotator.observe(fableRejected);

    expect(outcome.kind).toBe('rotated');
    expect(h.spreads).toEqual(['b']);
  });

  it('failover で回す先は、使われている系列すべてで使える鍵が先（opus だけ冷えた鍵へ回して manager を巻き添えにしない）', async () => {
    const h = setup(() => ['fable', 'opus', 'sonnet']);
    await seed(h, [row('a', 0), row('b', 1, opusCooled(START + HOUR)), row('c', 2)]);
    await useFailover(h);

    const outcome = await h.rotator.observe(fableRejected);

    expect(outcome.kind).toBe('rotated');
    expect(h.spreads).toEqual(['c']);
  });

  it('failover で、使われている系列すべてで使える鍵が無ければ、止まった系列で使える鍵へ回す', async () => {
    const h = setup(() => ['fable', 'opus', 'sonnet']);
    await seed(h, [row('a', 0), row('b', 1, opusCooled(START + HOUR))]);
    await useFailover(h);

    const outcome = await h.rotator.observe(fableRejected);

    expect(outcome.kind).toBe('rotated');
    expect(h.spreads).toEqual(['b']);
  });

  it('reconsider(tick) は Fable だけ冷えた現役を回さない・exhausted にしない', async () => {
    const h = setup();
    await seed(h, [row('a', 0, fableCooled(START + HOUR)), row('b', 1)]);

    const outcome = await h.rotator.reconsider({ reason: 'tick' });

    expect(outcome.kind).toBe('ignored');
    expect(await h.stores.tokens.readActive()).toMatchObject({ tokenId: 'a', generation: 1 });
    expect(h.spreads).toEqual([]);
  });

  it('現役の Fable の冷却が明けると reopened を一度だけ出す（明ける前は出さない）', async () => {
    const h = setup();
    await seed(h, [row('a', 0, fableCooled(START + HOUR))]);

    const before = await h.rotator.reconsider({ reason: 'tick' });
    expect(before.kind === 'ignored' && before.reopened).toBeFalsy();

    h.clock.now = START + HOUR + 1_000;
    const opened = await h.rotator.reconsider({ reason: 'tick' });
    expect(opened.kind).toBe('ignored');
    if (opened.kind !== 'ignored') return;
    expect(opened.reopened?.tokenId).toBe('a');

    const again = await h.rotator.reconsider({ reason: 'tick' });
    expect(again.kind === 'ignored' && again.reopened).toBeFalsy();
  });
});

describe('回し手: 全体の冷却で回すとき、使われている系列で使える鍵を先に選ぶ', () => {
  const wholeLimit = {
    facts: { kind: 'five_hour', status: 'rejected', resetsAt: START + HOUR } as never,
    transition: 'rejected' as const,
    observedBy: { tokenId: 'a', generation: 1 },
  };

  it('Fable だけ冷えた鍵より、冷えていない鍵を先に選ぶ', async () => {
    const h = setup(() => ['fable', 'opus']);
    await seed(h, [row('a', 0), row('b', 1, fableCooled(START + HOUR)), row('c', 2)]);

    const outcome = await h.rotator.observe(wholeLimit);

    expect(outcome.kind).toBe('rotated');
    expect(h.spreads).toEqual(['c']);
  });

  it('冷えていない鍵が無ければ、全体の冷却が無い鍵（Fable だけ冷えた鍵）へ回す', async () => {
    const h = setup(() => ['fable', 'opus']);
    await seed(h, [row('a', 0), row('b', 1, fableCooled(START + HOUR))]);

    const outcome = await h.rotator.observe(wholeLimit);

    expect(outcome.kind).toBe('rotated');
    expect(h.spreads).toEqual(['b']);
  });

  it('使われている系列を渡さなければ、系列だけ冷えた鍵も冷却中と読む（今と同じ）', async () => {
    const h = setup();
    await seed(h, [row('a', 0), row('b', 1, fableCooled(START + HOUR))]);

    const outcome = await h.rotator.observe(wholeLimit);

    expect(outcome.kind).not.toBe('rotated');
    expect(h.spreads).toEqual(['b'].filter(() => outcome.kind === 'parked'));
  });
});
