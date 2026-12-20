import { tokenAvailabilityAt, type AgentToken } from './token-pool.js';
import { selectNextToken, type TokenSelection } from './token-rotation.js';
import type { ModelFamily } from './token-model-scope.js';
import type { AccountUsageState, UsageWindow } from './usage-snapshot.js';

// 全体の窓は常に数える。系列の窓は、その系列を借りる作業単位のときだけ数える。
// seven_day_overage_included を fable に寄せるのは、token-model-scope.ts の (a) と同じ推論（CLI の文言と doc からで、実機では未確認）
const FAMILY_WINDOW: Partial<Record<UsageWindow['kind'], ModelFamily>> = {
  seven_day_opus: 'opus',
  seven_day_sonnet: 'sonnet',
  seven_day_overage_included: 'fable',
};

function windowCountsFor(kind: UsageWindow['kind'], families: readonly ModelFamily[]): boolean {
  const family = FAMILY_WINDOW[kind];
  return family === undefined || families.includes(family);
}

/**
 * 鍵1本の「混み具合」（#6633）。窓ごとの使用率の最大（0〜100）。取れなければ `undefined`。
 *
 * 最大を採る: どれか1つの窓が尽きればその鍵は止まるので、平均すると週の窓が尽きかけの鍵を空いていると読むため。
 * `families` を渡すと、全体の窓と、その系列の窓だけを見る（借りる側が使わない系列の窓が尽きても、その鍵を混んでいると読まないため）。
 */
export function tokenLoadScoreOf(
  state: AccountUsageState | undefined,
  families?: readonly ModelFamily[],
): number | undefined {
  if (state?.state !== 'ok') return undefined;
  const utilizations = state.usage.windows
    .filter((window) => families === undefined || windowCountsFor(window.kind, families))
    .flatMap((window) => (window.utilization === undefined ? [] : [window.utilization]));
  return utilizations.length === 0 ? undefined : Math.max(...utilizations);
}

/**
 * 同じコンテナ（runner・クローン）の鍵を使い続ける上限の混み具合（#6642。オーナーの決定 2026-11-09）。
 *
 * 鍵を替えた直後の1回目はプロンプトキャッシュが効かない（キャッシュはアカウントをまたがない）ので、
 * 新しい作業はコンテナがいま使っている鍵へ寄せ、この値を超えたときだけ空いている鍵へ移す。
 * 止まるのを防ぐのはこの値ではなく「止まった鍵の持ち主を移す」側なので、高めに置いてよい。
 */
export const CONTAINER_AFFINITY_MAX_LOAD = 90;

/**
 * コンテナの鍵を、新しい作業にもそのまま使ってよいか（#6642）。
 * 測っていない鍵（`undefined`）は真を返すが、デーモンの割り当ては測れない鍵をここへ渡さず、寄っているコンテナの数で偏りを見る（#6649。`token-assignment.ts` の `lessCrowdedToken`）。
 */
export function keepsContainerToken(loadScore: number | undefined): boolean {
  return loadScore === undefined || loadScore < CONTAINER_AFFINITY_MAX_LOAD;
}

/**
 * 借りる側の系列で使えると分かっている候補のうち、先に選ぶ鍵か（#6973 の続き）。
 * 借りる側が使わない系列だけが止まっている鍵（鍵まるごとで見ると ready でない）で、混みすぎていない（{@link keepsContainerToken}）もの。
 *
 * どの系列でも使える鍵は、その系列を借りる側（例: fable の clone）のために残したい。Fable の上限だけに当たった鍵を
 * opus の manager が先に使えば、全部使える鍵が 5 時間枠・週の枠に当たって clone の使える鍵が無くなる事態を遅らせられる。
 * 判定は既存の `tokenAvailabilityAt` だけで足りる: 候補は呼び手が借りる側の系列（`tokenAvailabilityFor`）で絞ってあるので、
 * その中で鍵まるごとで ready でないのは「他の系列だけが冷えている」鍵に限られる。
 */
export function sparesOtherFamilies(
  token: AgentToken,
  at: number,
  loadScore: number | undefined,
): boolean {
  return tokenAvailabilityAt(token, at) !== 'ready' && keepsContainerToken(loadScore);
}

export interface BalancedTokenPickInput {
  tokens: readonly AgentToken[];
  at: number;
  /** 鍵ごとの混み具合（`tokenLoadScoreOf`）。測っていない鍵は入れないか `undefined`。 */
  loadScores: ReadonlyMap<string, number | undefined>;
  /** いまその鍵を割り当てているセッションの数。 */
  assignedCounts: ReadonlyMap<string, number>;
  exclude?: readonly string[];
  /** 使えるかの判定。既定は `tokenAvailabilityAt` が ready（系列の冷却が1つでも生きていれば使えない）。借りる側のモデルが分かるときは、その段の系列で判定する関数を渡す。 */
  isReady?: (token: AgentToken, at: number) => boolean;
}

/**
 * 配り方 `balanced` で、新しい作業単位に割り当てる鍵を選ぶ（#6633）。
 *
 * 厳密な均等は狙わない（オーナーの依頼は「なんとなくならせれば良い」）。順は:
 * 0. 借りる側が使わない系列だけ止まっていて、混みすぎていない鍵（{@link sparesOtherFamilies}）。`isReady` を渡したときだけ当たりうる
 *    （既定の判定では、系列の冷却が生きている鍵はそもそも候補に入らない）
 * 1. 混み具合が低い。**測っていない鍵は、プール全体で測れた鍵の平均として扱う** —— 最も空いている扱いにすると、
 *    probe が取れない鍵へ全部が流れ、最も混んでいる扱いにすると、足したばかりの鍵が測れるまで使われないため
 * 2. 割り当て中のセッションが少ない（どれも測れていない構成では、これが実質の振り分けになる）
 * 3. 人間が決めた試す順（`order`）
 *
 * 通る鍵が1本も無ければ `selectNextToken` と同じ `none`（いちばん早く戻る鍵の見込み付き）を返す。
 */
export function selectBalancedToken(input: BalancedTokenPickInput): TokenSelection {
  const excluded = new Set(input.exclude ?? []);
  const isReady =
    input.isReady ??
    ((token: AgentToken, at: number) => tokenAvailabilityAt(token, at) === 'ready');
  const ready = input.tokens.filter((token) => !excluded.has(token.id) && isReady(token, input.at));
  if (ready.length === 0) {
    return selectNextToken(input.tokens, {
      at: input.at,
      ...(input.exclude === undefined ? {} : { exclude: input.exclude }),
      ...(input.isReady === undefined ? {} : { isReady: input.isReady }),
    });
  }

  // 平均はプール全体の観測で取る（通る鍵だけに絞らない）: 絞ると、測れた通る鍵が1本のとき新しい鍵がそれと同点になり、試す順だけで負け続けるため
  const measured = [...input.loadScores.values()].filter(
    (score): score is number => score !== undefined,
  );
  const fallbackScore =
    measured.length === 0 ? 0 : measured.reduce((sum, score) => sum + score, 0) / measured.length;
  const scoreOf = (token: AgentToken) => input.loadScores.get(token.id) ?? fallbackScore;
  const countOf = (token: AgentToken) => input.assignedCounts.get(token.id) ?? 0;
  // 混みすぎの判定は測れた値だけで見る（測っていない鍵を平均で読むのは順位づけのためで、閾値には使わない。keepsContainerToken と同じ）
  const spareOf = (token: AgentToken) =>
    sparesOtherFamilies(token, input.at, input.loadScores.get(token.id)) ? 0 : 1;

  const [best] = [...ready].sort(
    (a, b) =>
      spareOf(a) - spareOf(b) ||
      scoreOf(a) - scoreOf(b) ||
      countOf(a) - countOf(b) ||
      a.order - b.order,
  );
  // `ready` が空でないので必ず在る
  return { kind: 'candidate', token: best as AgentToken };
}
