import { describe, expect, it } from 'vitest';

import { waitForExpect, setup } from './clone-test-harness.js';
import { EXCHANGE_KIND_THINNING_PREFIX } from './exchange-kind.js';
import type { Task } from './schema.js';
import type { Stores } from './store.js';
import { createMemoryStores } from './testing.js';
import { turnInputEntry } from './turn-input.js';
import { READING, readingRef } from './turn-readings.js';

const SELF_INITIATIVE_REF = readingRef(READING.selfInitiative);

// 2026-12-01（オーナーの依頼）: 発意 tick は待ち行列の状態で間引かず、間隔ごとに毎回モデルのターンとして回す。
// 以前は動ける仕事が無く直近24時間に回していれば畳んでいた（#5469 P6a の門。外した）

let counter = 0;
function makeTask(over: Partial<Task> = {}): Task {
  counter += 1;
  const at = new Date().toISOString();
  return {
    id: `task-${counter}`,
    createdAt: at,
    updatedAt: at,
    status: 'queued',
    origin: 'self',
    title: `title-${counter}`,
    body: 'body',
    ...over,
  };
}

async function recordTickTurn(stores: Stores): Promise<void> {
  await stores.journal.append(
    turnInputEntry({ type: 'self_initiative', reason: '定期 tick', cause: 'schedule', digest: '' }),
  );
}

const tickEvent = (id: string, cause?: 'manual') =>
  ({
    type: 'self_initiative' as const,
    id,
    at: new Date().toISOString(),
    reason: '定期 tick',
    ...(cause === undefined ? {} : { cause }),
  }) as const;

async function thinningLines(stores: Stores): Promise<string[]> {
  return ((await stores.journal.list({ types: ['exchange'] })) as { with: string; text: string }[])
    .filter((e) => e.with === 'self' && e.text.startsWith(EXCHANGE_KIND_THINNING_PREFIX))
    .map((e) => e.text);
}

describe('クローン — 発意 tick は毎回回す', () => {
  it('待ち行列が返事待ちだけで、直近に回していても、定期 tick はモデルのターンとして回り、畳んだ跡を残さない', async () => {
    const stores = createMemoryStores();
    await recordTickTurn(stores);
    await stores.tasks.add(makeTask({ status: 'waiting' }));
    await stores.tasks.add(makeTask({ status: 'waiting' }));
    const s = setup(() => '動く', stores);

    s.clone.post(tickEvent('evt-waiting-only'));

    await waitForExpect(
      () =>
        expect(s.calls.flatMap((call) => call.inputs).join('\n')).toContain(SELF_INITIATIVE_REF),
      'tick の入力がモデルへ届く',
    );
    await waitForExpect(
      async () => expect((await stores.inbox.pending()).count).toBe(0),
      '合図が処理済みになる',
    );
    expect(await thinningLines(stores)).toEqual([]);

    await s.clone.stop();
  });

  it('待ち行列が空でも、定期 tick は回る', async () => {
    const stores = createMemoryStores();
    await recordTickTurn(stores);
    const s = setup(() => '動く', stores);

    s.clone.post(tickEvent('evt-empty'));

    await waitForExpect(
      () =>
        expect(s.calls.flatMap((call) => call.inputs).join('\n')).toContain(SELF_INITIATIVE_REF),
      'tick の入力がモデルへ届く',
    );

    await s.clone.stop();
  });

  it('起点の会話が無い自分のメモだけが queued で残っていても、定期 tick は回る', async () => {
    const stores = createMemoryStores();
    await recordTickTurn(stores);
    await stores.tasks.add(makeTask({ status: 'queued', origin: 'self' }));
    const s = setup(() => '動く', stores);

    s.clone.post(tickEvent('evt-unanchored'));

    await waitForExpect(
      () =>
        expect(s.calls.flatMap((call) => call.inputs).join('\n')).toContain(SELF_INITIATIVE_REF),
      'tick の入力がモデルへ届く',
    );

    await s.clone.stop();
  });

  it('続けて届いた定期 tick は、2回とも回る', async () => {
    const stores = createMemoryStores();
    await stores.tasks.add(makeTask({ status: 'waiting' }));
    const s = setup(() => '動く', stores);

    const tickInputs = () =>
      s.calls.flatMap((call) => call.inputs).filter((input) => input.includes(SELF_INITIATIVE_REF));

    s.clone.post(tickEvent('evt-first'));
    await waitForExpect(() => expect(tickInputs()).toHaveLength(1), '1回目の tick が回る');
    // 1回目が処理済みになってから送る: 読まれる前に積み重なった同じ tick は畳む（別の規則）ため
    await waitForExpect(
      async () => expect((await stores.inbox.pending()).count).toBe(0),
      '1回目の合図が処理済みになる',
    );
    s.clone.post(tickEvent('evt-second'));
    await waitForExpect(() => expect(tickInputs()).toHaveLength(2), '2回目の tick も回る');
    expect(await thinningLines(stores)).toEqual([]);

    await s.clone.stop();
  });

  it('手で起こした tick も回る', async () => {
    const stores = createMemoryStores();
    await recordTickTurn(stores);
    const s = setup(() => '動く', stores);

    s.clone.post(tickEvent('evt-manual', 'manual'));

    await waitForExpect(
      () =>
        expect(s.calls.flatMap((call) => call.inputs).join('\n')).toContain(SELF_INITIATIVE_REF),
      'tick の入力がモデルへ届く',
    );

    await s.clone.stop();
  });
});
