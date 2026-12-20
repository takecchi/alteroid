import type { AccountUsageState, AgentToken } from '@alteroid/core';
import { describe, expect, it } from 'vitest';

import { CLONE_ASSIGNMENT_UNIT, createTokenAssignmentBook } from './token-assignment.js';

const AT = Date.parse('2026-12-15T10:00:00Z');
const LATER = AT + 60_000;

const CLONE_HINT = { models: { tiers: [['fable' as const]] } };
const MANAGER_HINT = {
  models: { tiers: [['opus' as const, 'sonnet' as const], ['opus' as const]] },
};

function token(id: string, order: number, extra: Partial<AgentToken> = {}): AgentToken {
  return { id, label: `label-${id}`, value: `tok-fake-${id}`, order, ...extra };
}

const cooled = (family: 'fable' | 'opus' | 'sonnet'): Pick<AgentToken, 'modelCooldowns'> => ({
  modelCooldowns: { [family]: { until: LATER, rejectedAt: '2026-12-15T10:00:00Z', reason: 'x' } },
});

function usage(windows: { kind: string; utilization: number }[]): AccountUsageState {
  return {
    state: 'ok',
    usage: { at: '2026-12-15T10:00:00Z', limitsAvailable: true, windows },
  } as AccountUsageState;
}

function book(tokens: AgentToken[], loads: Record<string, AccountUsageState> = {}) {
  const state = { tokens, loads };
  const b = createTokenAssignmentBook({
    readTokens: async () => state.tokens,
    balanced: async () => true,
    loads: () => Object.entries(state.loads).map(([tokenId, s]) => ({ tokenId, state: s })),
    now: () => AT,
  });
  return { b, state };
}

describe('借りる側のモデルを見た割り当て（#6973 の2）', () => {
  it('Fable だけ冷えた鍵は、manager（opus+sonnet）には配られ、clone（fable）には配られない', async () => {
    const { b } = book([token('a', 0, cooled('fable'))]);
    expect(await b.assign(CLONE_ASSIGNMENT_UNIT, CLONE_HINT)).toBeUndefined();
    expect((await b.assign('mgr-1', MANAGER_HINT))?.tokenId).toBe('a');
  });

  it('全体の冷却の鍵は、manager にも clone にも配られない', async () => {
    const { b } = book([token('a', 0, { cooldownUntil: LATER })]);
    expect(await b.assign(CLONE_ASSIGNMENT_UNIT, CLONE_HINT)).toBeUndefined();
    expect(await b.assign('mgr-1', MANAGER_HINT)).toBeUndefined();
  });

  it('manager は opus でも sonnet でも使える鍵を先に選ぶ。sonnet だけ冷えた鍵しか無ければそれを配る（止めない）', async () => {
    const both = book([token('a', 0, cooled('sonnet')), token('b', 1)]);
    expect((await both.b.assign('mgr-1', MANAGER_HINT))?.tokenId).toBe('b');
    const only = book([token('a', 0, cooled('sonnet'))]);
    expect((await only.b.assign('mgr-1', MANAGER_HINT))?.tokenId).toBe('a');
  });

  it('models を渡さない作業単位は今と同じ（系列の冷却が生きている鍵を使わない）', async () => {
    const { b } = book([token('a', 0, cooled('fable'))]);
    expect(await b.assign('mgr-1')).toBeUndefined();
    expect(await b.assign(CLONE_ASSIGNMENT_UNIT)).toBeUndefined();
  });

  it('Fable の冷却で evacuate しても manager は移らず、clone だけが移る', async () => {
    const { b, state } = book([token('a', 0)]);
    await b.assign(CLONE_ASSIGNMENT_UNIT, CLONE_HINT);
    await b.assign('mgr-1', MANAGER_HINT);
    const managerBefore = b.target('mgr-1');
    expect(managerBefore?.tokenId).toBe('a');
    state.tokens = [token('a', 0, cooled('fable')), token('b', 1)];

    const result = await b.evacuate('a');

    expect(result.moved.map((move) => move.unitId)).toEqual([CLONE_ASSIGNMENT_UNIT]);
    expect(b.target('mgr-1')).toEqual(managerBefore);
    expect(b.target(CLONE_ASSIGNMENT_UNIT)?.tokenId).toBe('b');
  });

  it('使える鍵が無ければ clone は割り当て待ちになり、Fable で使える鍵ができた reconcile で from の無い moved として割り当てられる', async () => {
    const { b, state } = book([token('a', 0)]);
    await b.assign(CLONE_ASSIGNMENT_UNIT, CLONE_HINT);
    await b.assign('mgr-1', MANAGER_HINT);
    state.tokens = [token('a', 0, cooled('fable'))];
    const evacuated = await b.evacuate('a');
    expect(evacuated.stranded).toEqual([CLONE_ASSIGNMENT_UNIT]);
    expect(b.target('mgr-1')?.tokenId).toBe('a');

    expect((await b.reconcile()).moved).toEqual([]);
    state.tokens = [token('a', 0, cooled('fable')), token('b', 1)];
    const result = await b.reconcile();

    expect(result.moved).toHaveLength(1);
    expect(result.moved[0]?.unitId).toBe(CLONE_ASSIGNMENT_UNIT);
    expect(result.moved[0]?.from).toBeUndefined();
    expect(result.moved[0]?.to.tokenId).toBe('b');
    expect(b.target(CLONE_ASSIGNMENT_UNIT)?.tokenId).toBe('b');
    // 取れた後は待たない
    expect((await b.reconcile()).moved).toEqual([]);
  });

  it('reconcile を何度呼んでも、段が下がっただけの manager は移らない', async () => {
    const { b, state } = book([token('a', 0), token('b', 1)], {
      a: usage([{ kind: 'five_hour', utilization: 10 }]),
      b: usage([{ kind: 'five_hour', utilization: 50 }]),
    });
    const first = await b.assign('mgr-1', MANAGER_HINT);
    expect(first?.tokenId).toBe('a');
    state.tokens = [token('a', 0, cooled('sonnet')), token('b', 1)];
    for (let i = 0; i < 3; i += 1) {
      expect((await b.reconcile()).moved).toEqual([]);
    }
    expect(b.target('mgr-1')?.generation).toBe(first?.generation);
    expect(b.target('mgr-1')?.tokenId).toBe('a');
    // 続きの鍵も、より上の段の鍵が他に在れば替わる（新しい作業を移す側）が、評価は assign のときだけ
    expect((await b.assign('mgr-1', { ...MANAGER_HINT, prior: 'a' }))?.tokenId).toBe('b');
  });

  it('同じ runner（コンテナ）の新しい委譲は、同じ鍵へ寄る（今と同じ）', async () => {
    const { b } = book([token('a', 0), token('b', 1)], {
      a: usage([{ kind: 'five_hour', utilization: 10 }]),
      b: usage([{ kind: 'five_hour', utilization: 20 }]),
    });
    const first = await b.assign('mgr-1', { ...MANAGER_HINT, container: 'runner-1' });
    const second = await b.assign('mgr-2', { ...MANAGER_HINT, container: 'runner-1' });
    expect(second?.tokenId).toBe(first?.tokenId);
  });

  it('Fable の窓が 100%・全体の窓が 10% の鍵は、opus の作業単位から見て 90% 規則で追い出されない', async () => {
    const { b } = book([token('a', 0), token('b', 1)], {
      a: usage([
        { kind: 'five_hour', utilization: 10 },
        { kind: 'seven_day_overage_included', utilization: 100 },
      ]),
      b: usage([{ kind: 'five_hour', utilization: 50 }]),
    });
    const first = await b.assign('mgr-1', { models: { tiers: [['opus']] }, container: 'r' });
    expect(first?.tokenId).toBe('a');
    const next = await b.assign('mgr-2', { models: { tiers: [['opus']] }, container: 'r' });
    expect(next?.tokenId).toBe('a');
    // clone（fable）から見れば同じ鍵は混んでいる
    const clone = await b.assign(CLONE_ASSIGNMENT_UNIT, CLONE_HINT);
    expect(clone?.tokenId).toBe('b');
  });
});

// どの系列でも使える鍵は fable の clone のために残し、Fable だけ止まっている鍵を opus の manager へ先に配る
describe('借りる側が使わない系列だけ止まっている鍵を先に配る', () => {
  it('新しく選ぶとき、manager は混み具合・order で負けていても Fable だけ止まっている鍵を先に取り、clone は全部使える鍵を取る', async () => {
    const { b } = book([token('a', 0), token('b', 1, cooled('fable'))], {
      a: usage([{ kind: 'five_hour', utilization: 10 }]),
      b: usage([{ kind: 'five_hour', utilization: 50 }]),
    });
    expect((await b.assign('mgr-1', MANAGER_HINT))?.tokenId).toBe('b');
    expect((await b.assign(CLONE_ASSIGNMENT_UNIT, CLONE_HINT))?.tokenId).toBe('a');
  });

  it('今のプールの実例（全部使える 2 本・Fable だけ止まっている 3 本）で、別々のコンテナの manager は全部使える鍵を1本も取らない', async () => {
    const { b } = book(
      [
        token('f1', 0),
        token('f2', 1),
        token('p1', 2, cooled('fable')),
        token('p2', 3, cooled('fable')),
        token('p3', 4, cooled('fable')),
      ],
      {
        f1: usage([{ kind: 'five_hour', utilization: 5 }]),
        f2: usage([{ kind: 'five_hour', utilization: 6 }]),
        p1: usage([{ kind: 'five_hour', utilization: 40 }]),
        p2: usage([{ kind: 'five_hour', utilization: 41 }]),
        p3: usage([{ kind: 'five_hour', utilization: 42 }]),
      },
    );
    expect((await b.assign(CLONE_ASSIGNMENT_UNIT, CLONE_HINT))?.tokenId).toBe('f1');
    const held = [];
    for (const runner of ['r1', 'r2', 'r3']) {
      held.push((await b.assign(`mgr-${runner}`, { ...MANAGER_HINT, container: runner }))?.tokenId);
    }
    expect(held.every((id) => id?.startsWith('p'))).toBe(true);
  });

  it('混み具合が 90% 以上の Fable だけ止まっている鍵は優先しない（keepsContainerToken と同じ閾値）', async () => {
    const { b } = book([token('a', 0), token('b', 1, cooled('fable'))], {
      a: usage([{ kind: 'five_hour', utilization: 5 }]),
      b: usage([{ kind: 'five_hour', utilization: 95 }]),
    });
    expect((await b.assign('mgr-1', MANAGER_HINT))?.tokenId).toBe('a');
  });

  it('既に全部使える鍵を使っているコンテナの新しい作業は、Fable だけ止まっている鍵が増えてもその鍵のまま（キャッシュのため移さない）', async () => {
    const { b, state } = book([token('a', 0), token('c', 2)], {
      a: usage([{ kind: 'five_hour', utilization: 10 }]),
      c: usage([{ kind: 'five_hour', utilization: 20 }]),
    });
    expect((await b.assign('mgr-1', { ...MANAGER_HINT, container: 'r1' }))?.tokenId).toBe('a');
    state.tokens = [token('a', 0), token('b', 1, cooled('fable')), token('c', 2)];
    state.loads = { ...state.loads, b: usage([{ kind: 'five_hour', utilization: 1 }]) };
    expect((await b.assign('mgr-2', { ...MANAGER_HINT, container: 'r1' }))?.tokenId).toBe('a');
  });

  it('枠に当たって移すときの移り先も、Fable だけ止まっている鍵が先', async () => {
    const { b, state } = book([token('a', 0)]);
    await b.assign('mgr-1', { ...MANAGER_HINT, container: 'r1' });
    state.tokens = [
      token('a', 0, { cooldownUntil: LATER }),
      token('b', 1),
      token('c', 2, cooled('fable')),
    ];
    state.loads = {
      b: usage([{ kind: 'five_hour', utilization: 5 }]),
      c: usage([{ kind: 'five_hour', utilization: 30 }]),
    };
    const result = await b.evacuate('a');
    expect(result.moved.map((move) => [move.unitId, move.to.tokenId])).toEqual([['mgr-1', 'c']]);
  });

  it('測れない鍵でコンテナを空いている鍵へ移すとき（#6649）も、移り先は Fable だけ止まっている鍵が先', async () => {
    const { b, state } = book([token('a', 0)]);
    await b.assign('mgr-1', { ...MANAGER_HINT, container: 'r1' });
    await b.assign('mgr-2', { ...MANAGER_HINT, container: 'r2' });
    state.tokens = [token('a', 0), token('b', 1), token('c', 2, cooled('fable'))];
    expect((await b.assign('mgr-3', { ...MANAGER_HINT, container: 'r1' }))?.tokenId).toBe('c');
  });

  it('clone から見ても同じ: opus だけ止まっている鍵を、全部使える鍵より先に取る', async () => {
    const { b } = book([token('a', 0), token('b', 1, cooled('opus'))]);
    expect((await b.assign(CLONE_ASSIGNMENT_UNIT, CLONE_HINT))?.tokenId).toBe('b');
  });
});

// 案 A: clone の使える鍵が残り 1 本以下で、manager のコンテナがその鍵を使っているときだけ、そのコンテナの新しい作業を切り替える
describe('clone の使える鍵が残り 1 本以下のとき（#6999 の案 A）', () => {
  // manager のコンテナ r1 が f1 を使っている状態を作る（Fable だけ止まっている鍵が出る前に割り当てた）
  // 既定は全部測れている（測れない鍵では #6649 の「寄っているコンテナの数」で移りうるので、案 A だけを見るため）
  const MEASURED = {
    f1: usage([{ kind: 'five_hour', utilization: 10 }]),
    f2: usage([{ kind: 'five_hour', utilization: 10 }]),
    p1: usage([{ kind: 'five_hour', utilization: 20 }]),
  };
  async function managerOnFull(
    rest: AgentToken[],
    loads: Record<string, AccountUsageState> = MEASURED,
  ) {
    const fixture = book([token('f1', 0)]);
    const first = await fixture.b.assign('mgr-1', { ...MANAGER_HINT, container: 'r1' });
    expect(first?.tokenId).toBe('f1');
    expect((await fixture.b.assign(CLONE_ASSIGNMENT_UNIT, CLONE_HINT))?.tokenId).toBe('f1');
    fixture.state.tokens = [token('f1', 0), ...rest];
    fixture.state.loads = loads;
    return { ...fixture, first };
  }

  it('当たるとき: そのコンテナの新しい作業は、clone の使えない鍵へ切り替わる', async () => {
    const { b } = await managerOnFull([token('p1', 1, cooled('fable'))]);
    expect((await b.assign('mgr-2', { ...MANAGER_HINT, container: 'r1' }))?.tokenId).toBe('p1');
    // 切り替えた先がそのコンテナの鍵になる（以後の新しい作業もそちらへ寄る）
    expect((await b.assign('mgr-3', { ...MANAGER_HINT, container: 'r1' }))?.tokenId).toBe('p1');
  });

  it('当たるときも、走っている会話（続きの鍵）は移らない。reconcile でも移らない', async () => {
    const { b, first } = await managerOnFull([token('p1', 1, cooled('fable'))]);
    await b.assign('mgr-2', { ...MANAGER_HINT, container: 'r1' });
    expect((await b.reconcile()).moved).toEqual([]);
    expect(b.target('mgr-1')).toEqual({
      tokenId: 'f1',
      generation: first?.generation,
      fingerprint: first?.fingerprint,
    });
    expect(
      (await b.assign('mgr-1', { ...MANAGER_HINT, prior: 'f1', container: 'r1' }))?.tokenId,
    ).toBe('f1');
    expect(b.target('mgr-1')?.generation).toBe(first?.generation);
  });

  it('当たらないとき（clone の使える鍵が 2 本ある）: 新しい作業も今の鍵のまま', async () => {
    const { b } = await managerOnFull([token('f2', 1), token('p1', 2, cooled('fable'))]);
    expect((await b.assign('mgr-2', { ...MANAGER_HINT, container: 'r1' }))?.tokenId).toBe('f1');
  });

  it('当たらないとき（切り替え先が 90% 以上）: 新しい作業も今の鍵のまま', async () => {
    const { b } = await managerOnFull([token('p1', 1, cooled('fable'))], {
      f1: usage([{ kind: 'five_hour', utilization: 10 }]),
      p1: usage([{ kind: 'five_hour', utilization: 95 }]),
    });
    expect((await b.assign('mgr-2', { ...MANAGER_HINT, container: 'r1' }))?.tokenId).toBe('f1');
  });

  it('当たらないとき（clone が系列を名乗っていない）: 新しい作業も今の鍵のまま', async () => {
    const { b, state } = book([token('f1', 0)]);
    await b.assign('mgr-1', { ...MANAGER_HINT, container: 'r1' });
    await b.assign(CLONE_ASSIGNMENT_UNIT);
    state.tokens = [token('f1', 0), token('p1', 1, cooled('fable'))];
    state.loads = MEASURED;
    expect((await b.assign('mgr-2', { ...MANAGER_HINT, container: 'r1' }))?.tokenId).toBe('f1');
  });
});
