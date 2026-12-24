import { describe, expect, it } from 'vitest';

import {
  DELEGATION_MODEL_MEMO_MS,
  createDelegationModelVerifier,
  describeDelegationModelRefusal,
} from './delegation-model.js';
import type { ModelCandidatesRead } from './model-candidates.js';
import type { ModelTrialResult } from './model-trial.js';

// 委譲ごとのモデルの確認: 形 → 候補の一覧 → 本物の1ターン。覚え（10分・鍵が回れば捨てる・limited/unverified は覚えない）を、時計を差し替えて縛る。

const LISTED: ModelCandidatesRead = {
  state: 'ok',
  models: [
    { id: 'claude-opus-5-5', sources: ['sdk'] },
    { id: 'claude-sonnet-5-5', sources: ['sdk'] },
  ],
  unavailableSources: [],
};

function build(
  options: {
    trial?: (model: string) => ModelTrialResult;
    candidates?: () => ModelCandidatesRead;
    key?: () => string | undefined;
  } = {},
) {
  let clock = 1_000_000;
  const trials: string[] = [];
  let listCalls = 0;
  const verify = createDelegationModelVerifier({
    candidates: async () => {
      listCalls += 1;
      return options.candidates?.() ?? LISTED;
    },
    trial: async (model) => {
      trials.push(model);
      return options.trial?.(model) ?? { kind: 'ok' };
    },
    keyIdentity: async () => (options.key === undefined ? 'tok-1:1' : options.key()),
    now: () => clock,
  });
  return {
    verify,
    trials,
    listCalls: () => listCalls,
    advance: (ms: number) => {
      clock += ms;
    },
  };
}

describe('委譲ごとのモデルの確認（結果の区別）', () => {
  it('形が不正なら invalid（一覧も試しも使わない）', async () => {
    const s = build();
    expect((await s.verify('   ')).kind).toBe('invalid');
    expect(s.trials).toEqual([]);
    expect(s.listCalls()).toBe(0);
  });

  it('候補の一覧に無い id は not_in_candidates（試しを使わない）', async () => {
    const s = build();
    expect((await s.verify('claude-opus-9-9')).kind).toBe('not_in_candidates');
    expect(s.trials).toEqual([]);
  });

  it('一覧が取れなかったときも、通さず not_in_candidates で断る', async () => {
    const s = build({ candidates: () => ({ state: 'unavailable', reason: '鍵が無い' }) });
    const verdict = await s.verify('claude-opus-5-5');
    expect(verdict.kind).toBe('not_in_candidates');
    expect(s.trials).toEqual([]);
  });

  it('一覧に在り、試しが通れば ok', async () => {
    const s = build();
    expect(await s.verify('claude-sonnet-5-5')).toEqual({ kind: 'ok', model: 'claude-sonnet-5-5' });
  });

  it('試しが not_found / limited / unverified を返せば、それぞれ別の種類で返る', async () => {
    const kinds: ModelTrialResult[] = [
      { kind: 'not_found', reason: '存在しない' },
      { kind: 'limited', reason: '枠' },
      { kind: 'unverified', reason: '不明' },
    ];
    const seen: string[] = [];
    for (const trial of kinds) {
      const s = build({ trial: () => trial });
      seen.push((await s.verify('claude-opus-5-5')).kind);
    }
    expect(seen).toEqual(['not_found', 'limited', 'unverified']);
  });

  it('試しが投げても unverified（通ったとは言わない）', async () => {
    const verify = createDelegationModelVerifier({
      candidates: async () => LISTED,
      trial: async () => {
        throw new Error('boom');
      },
      keyIdentity: async () => 'k',
    });
    expect((await verify('claude-opus-5-5')).kind).toBe('unverified');
  });

  it('断りの文言は区別され、limited は「使えない id と決まったのではない」と言う', () => {
    const notFound = describeDelegationModelRefusal(
      { kind: 'not_found', reason: 'r' },
      'm',
      '起こしていない。',
    );
    const limited = describeDelegationModelRefusal(
      { kind: 'limited', reason: 'r' },
      'm',
      '起こしていない。',
    );
    const unverified = describeDelegationModelRefusal(
      { kind: 'unverified', reason: 'r' },
      'm',
      '起こしていない。',
    );
    expect(notFound).toContain('使えない id だった');
    expect(limited).not.toContain('使えない id だった');
    expect(limited).toContain('使えない id と決まったのではない');
    expect(unverified).toContain('確かめられなかった');
    for (const text of [notFound, limited, unverified]) expect(text).toContain('起こしていない');
  });
});

describe('委譲ごとのモデルの確認（覚え）', () => {
  it('ok は10分のあいだ試し直さない。期限後は試し直す', async () => {
    const s = build();
    await s.verify('claude-opus-5-5');
    s.advance(DELEGATION_MODEL_MEMO_MS - 1);
    await s.verify('claude-opus-5-5');
    expect(s.trials).toHaveLength(1);
    s.advance(2);
    await s.verify('claude-opus-5-5');
    expect(s.trials).toHaveLength(2);
  });

  it('not_found も10分覚える', async () => {
    const s = build({ trial: () => ({ kind: 'not_found', reason: 'x' }) });
    await s.verify('claude-opus-5-5');
    await s.verify('claude-opus-5-5');
    expect(s.trials).toHaveLength(1);
  });

  it('limited と unverified は覚えない（毎回試し直す）', async () => {
    for (const trial of [
      { kind: 'limited', reason: 'q' },
      { kind: 'unverified', reason: 'u' },
    ] as const) {
      const s = build({ trial: () => trial });
      await s.verify('claude-opus-5-5');
      await s.verify('claude-opus-5-5');
      expect(s.trials).toHaveLength(2);
    }
  });

  it('id ごとに覚える（別の id は試す）', async () => {
    const s = build();
    await s.verify('claude-opus-5-5');
    await s.verify('claude-sonnet-5-5');
    expect(s.trials).toEqual(['claude-opus-5-5', 'claude-sonnet-5-5']);
  });

  it('鍵が変わったら、それまでの覚え（試しも一覧も）を捨てて試し直す', async () => {
    let key: string | undefined = 'tok-1:1';
    const s = build({ key: () => key });
    await s.verify('claude-opus-5-5');
    await s.verify('claude-opus-5-5');
    expect(s.trials).toHaveLength(1);
    expect(s.listCalls()).toBe(1);
    key = 'tok-1:2';
    await s.verify('claude-opus-5-5');
    expect(s.trials).toHaveLength(2);
    expect(s.listCalls()).toBe(2);
  });

  it('鍵の識別が取れないときは覚えない（毎回確かめる）', async () => {
    const s = build({ key: () => undefined });
    await s.verify('claude-opus-5-5');
    await s.verify('claude-opus-5-5');
    expect(s.trials).toHaveLength(2);
  });

  it('一覧が取れなかった答えは覚えない（次は取り直す）', async () => {
    let ok = false;
    const s = build({
      candidates: () => (ok ? LISTED : { state: 'unavailable', reason: '一時の失敗' }),
    });
    expect((await s.verify('claude-opus-5-5')).kind).toBe('not_in_candidates');
    ok = true;
    expect((await s.verify('claude-opus-5-5')).kind).toBe('ok');
  });

  it('断りの文言にも応答にも、鍵の識別（鍵の値）を出さない', async () => {
    const s = build({ key: () => 'secret-key-identity' });
    const verdict = await s.verify('claude-opus-9-9');
    expect(JSON.stringify(verdict)).not.toContain('secret-key-identity');
  });
});
