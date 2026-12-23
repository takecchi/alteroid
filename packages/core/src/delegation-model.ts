import type { ModelCandidatesRead } from './model-candidates.js';
import { parseModelSettingValue } from './model-settings.js';
import type { ModelTrialResult } from './model-trial.js';

/**
 * 委譲ごとのマネージャーのモデル（`manager_start` / `manager_send` の `model`）を、起こす・送る前に確かめた結果。
 * `ok` 以外は、起こさない・送らない（黙って既定へ落とさない）。結果の区別は、クローンが次の手を変えるために残す:
 * - `invalid`: 値の形が不正（空・空白・長すぎる）
 * - `not_in_candidates`: 候補の一覧に無い（一覧が取れなかったときも、取れたと言わずこれで断る）
 * - `not_found`: 一覧には在るが、本物の1ターンで SDK が「存在しない・使えない」と報告した（使えない id）
 * - `limited`: 枠（利用上限）で試せなかった。id が悪いとは限らないので、`not_found` とは別に言う
 * - `unverified`: 試せなかった・判定できなかった。通ったとは言わない
 */
export type DelegationModelVerdict =
  | { kind: 'ok'; model: string }
  | { kind: 'invalid'; reason: string }
  | { kind: 'not_in_candidates'; reason: string }
  | { kind: 'not_found'; reason: string }
  | { kind: 'limited'; reason: string }
  | { kind: 'unverified'; reason: string };

export type DelegationModelVerifier = (model: string) => Promise<DelegationModelVerdict>;

/**
 * 覚える時間。`ok` と `not_found` を (鍵, id) ごと、候補の一覧を鍵ごとに、この間だけ覚える。
 * 長くしすぎない: 使えない id が後から使えるようになる（提供の開始・枠の戻り）のを、いつまでも断らないため。
 * 短くしすぎない: 委譲を続けて起こすたびに、本物の1ターン（枠を食う）と一覧の問い合わせを払わないため。
 */
export const DELEGATION_MODEL_MEMO_MS = 10 * 60 * 1000;

interface Memo<T> {
  value: T;
  expiresAt: number;
}

export interface DelegationModelVerifierOptions {
  /** `GET /model-settings/models` と同じ一覧（同じ関数を呼ぶ。ここで合流し直さない）。 */
  candidates: () => Promise<ModelCandidatesRead>;
  /** 保存前の確認と同じ本物の1ターン（`runModelTrial`）。 */
  trial: (model: string) => Promise<ModelTrialResult>;
  /**
   * いま使っている鍵の識別。変われば（鍵が回った）覚えを全部捨てる。秘密の値そのものを返さない（プールが持つ id と世代など）。
   * 取れなければ `undefined`（覚えを捨てて、毎回確かめる側へ倒す）。
   */
  keyIdentity: () => Promise<string | undefined>;
  /** 時計。試験が差し替える。 */
  now?: () => number;
  memoMs?: number;
}

export function createDelegationModelVerifier(
  options: DelegationModelVerifierOptions,
): DelegationModelVerifier {
  const now = options.now ?? (() => Date.now());
  const memoMs = options.memoMs ?? DELEGATION_MODEL_MEMO_MS;
  let memoKey: string | undefined;
  let candidatesMemo: Memo<Extract<ModelCandidatesRead, { state: 'ok' }>> | undefined;
  const trialMemo = new Map<
    string,
    Memo<Extract<DelegationModelVerdict, { kind: 'ok' | 'not_found' }>>
  >();

  const forgetAll = (): void => {
    candidatesMemo = undefined;
    trialMemo.clear();
  };

  return async (raw) => {
    const parsed = parseModelSettingValue(raw);
    if (!parsed.ok) return { kind: 'invalid', reason: parsed.reason };
    const model = parsed.model;

    // 鍵が回ったら覚えを捨てる: 鍵ごとに使えるモデルも一覧も違いうる（鍵の識別が取れないときも捨てて、毎回確かめる）
    let key: string | undefined;
    try {
      key = await options.keyIdentity();
    } catch {
      key = undefined;
    }
    if (key === undefined || key !== memoKey) forgetAll();
    memoKey = key;

    const memoedList =
      candidatesMemo !== undefined && candidatesMemo.expiresAt > now()
        ? candidatesMemo.value
        : undefined;
    let read: ModelCandidatesRead;
    if (memoedList !== undefined) {
      read = memoedList;
    } else {
      try {
        read = await options.candidates();
      } catch (error) {
        read = {
          state: 'unavailable',
          reason: `一覧の取得が失敗した（${error instanceof Error ? error.name : 'unknown'}）`,
        };
      }
      // 取れなかった答えは覚えない: 一時の失敗を10分固定しない
      if (read.state === 'ok' && key !== undefined) {
        candidatesMemo = { value: read, expiresAt: now() + memoMs };
      }
    }
    if (read.state !== 'ok') {
      return {
        kind: 'not_in_candidates',
        reason: `候補の一覧を取れなかったので、${model} が候補に在るか確かめられない（${read.reason}）`,
      };
    }
    if (!read.models.some((candidate) => candidate.id === model)) {
      return {
        kind: 'not_in_candidates',
        reason: `${model} は候補の一覧に無い（候補の一覧は Web のプルダウン・alteroid model models と同じ）`,
      };
    }

    const memoed = trialMemo.get(model);
    if (memoed !== undefined && memoed.expiresAt > now()) return memoed.value;

    let trial: ModelTrialResult;
    try {
      trial = await options.trial(model);
    } catch (error) {
      return {
        kind: 'unverified',
        reason: `試しが失敗した（${error instanceof Error ? error.name : 'unknown'}）`,
      };
    }
    switch (trial.kind) {
      case 'ok': {
        const verdict = { kind: 'ok' as const, model };
        if (key !== undefined) trialMemo.set(model, { value: verdict, expiresAt: now() + memoMs });
        return verdict;
      }
      case 'not_found': {
        const verdict = { kind: 'not_found' as const, reason: trial.reason };
        if (key !== undefined) trialMemo.set(model, { value: verdict, expiresAt: now() + memoMs });
        return verdict;
      }
      // `limited` と `unverified` は覚えない: 枠は戻るし、試せなかったことは「使えない」の証拠ではない
      case 'limited':
        return { kind: 'limited', reason: trial.reason };
      case 'unverified':
        return { kind: 'unverified', reason: trial.reason };
    }
  };
}

/** クローンへ返す断りの文。`ok` では呼ばない。どれも「起こしていない／送っていない」を言い、`limited` は `not_found` と別の文にする。 */
export function describeDelegationModelRefusal(
  verdict: Exclude<DelegationModelVerdict, { kind: 'ok' }>,
  model: string,
  doneNothing: string,
): string {
  switch (verdict.kind) {
    case 'invalid':
      return `model の値が使えない（${verdict.reason}）。${doneNothing}`;
    case 'not_in_candidates':
      return `${verdict.reason}。候補の一覧にある id だけを指定できる。${doneNothing}`;
    case 'not_found':
      return (
        `${model} は使えない id だった（${verdict.reason}）。黙って既定のモデルへ落とさず、${doneNothing}` +
        '別の id を指定するか、model を省いて既定（Web/CLI の設定、無ければ runner の環境変数）を使うこと。'
      );
    case 'limited':
      return (
        `${model} が使えるかを試せなかった: そのモデルの枠（利用上限）に当たっている（${verdict.reason}）。` +
        '使えない id と決まったのではない（id は誤りとは限らない）。' +
        `${doneNothing}枠が戻ってから同じ指定で送り直すか、別のモデルを指定するか、model を省くこと。`
      );
    case 'unverified':
      return (
        `${model} が使えるかを確かめられなかった（${verdict.reason}）。通ったとは言えないので、${doneNothing}` +
        '少し置いて送り直すか、model を省くこと。'
      );
  }
}

/** 口が配線されていない構成（試験・蒸留など）では、通さずに断る（確認を飛ばして素通しにしない）。 */
export function describeDelegationModelUnwired(doneNothing: string): string {
  return `モデルを確かめる口がこの構成には配線されていないので、model の指定を受けられない。${doneNothing}`;
}
