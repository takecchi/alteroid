import {
  fingerprintOf,
  keepsContainerToken,
  selectBalancedToken,
  sparesOtherFamilies,
  tokenAvailabilityAt,
  tokenAvailabilityFor,
  tokenLoadScoreOf,
  type AgentToken,
  type AccountUsageState,
  type ModelFamily,
} from '@alteroid/core';

/** 借りる側が使うモデルの系列。tiers は希望の段で、先頭ほど優先する（例: manager は `[[opus, sonnet], [opus]]`）。 */
export interface ModelTiers {
  tiers: readonly (readonly ModelFamily[])[];
}

/** 作業単位（委譲の managerId、またはクローン）に割り当てた鍵の身元と値。値はこの帳面とセッションの env の外へ出さない。 */
export interface AssignedToken {
  tokenId: string;
  label: string;
  generation: number;
  fingerprint: string;
  value: string;
}

export type AssignmentIdentity = Pick<AssignedToken, 'tokenId' | 'generation' | 'fingerprint'>;

/** 枠に当たった鍵の持ち主を移した結果。 */
export interface TokenEvacuation {
  /** `from` が無い行は、割り当て待ちだったクローンが新しく割り当てられた回。 */
  moved: { unitId: string; from?: AssignmentIdentity; to: AssignmentIdentity; label: string }[];
  /** 通る鍵が1本も無く、移せなかった持ち主（割り当ては外す。戻るまで現役＝器の鍵で走る）。 */
  stranded: string[];
}

export interface TokenAssignmentBookOptions {
  readTokens: () => Promise<AgentToken[]>;
  /** いまの配り方。`failover` の間は何も割り当てない。 */
  balanced: () => Promise<boolean>;
  loads: () => readonly { tokenId: string; state: AccountUsageState }[];
  now?: () => number;
}

/** クローンの作業単位の id。委譲の managerId と重ならない形にする。 */
export const CLONE_ASSIGNMENT_UNIT = 'clone';

/**
 * 測れない鍵で、コンテナを空いている鍵へ移す差（#6649）。コンテナの鍵に寄っている数が、いちばん少ない通る鍵よりこれ以上多いときだけ移す。
 */
export const CONTAINER_REBALANCE_GAP = 2;

/**
 * clone の使える鍵がこの本数以下になったら、それを使っているほかのコンテナの新しい作業を、clone の使えない鍵へ切り替える（#6999 の案 A）。
 */
export const CLONE_RESERVE_MAX = 1;

/**
 * 配り方 `balanced` の割り当ての帳面（#6633）。デーモンのメモリにだけ持つ（委譲の割り当ては job に id だけ残し、引き取りで `adopt` し直す）。
 *
 * **同じ担当（コンテナ）には、できるかぎり同じ鍵を割り当て続ける**（#6642。キャッシュはアカウントをまたがないため）。
 * 散らし方を変える前に `.claude/skills/token-pool/SKILL.md` の「配り方」の節を読むこと。
 *
 * 世代は割り当てのたびに単調に増やす（`max(前+1, now)`）: 同じ鍵を冷却明けにもう一度割り当てた後に、
 * 前の在任期間の遅れた枠の知らせが届いても、いまの割り当ての知らせと取り違えないため（現役の世代と同じ考え方）。
 */
export interface TokenAssignmentBook {
  /**
   * 作業単位に鍵を割り当てる。`failover` のとき・通る鍵が1本も無いときは `undefined`（器の現役で走る＝従来どおり）。
   * `prior` の鍵が通るなら替えない（作業の途中で鍵を替えない）。いま持っている割り当てがその鍵なら世代も替えない。
   * 新しく選ぶときは `container`（省けば作業単位そのもの）がいま使っている鍵を、混み具合が閾値未満なら使い続ける（#6642）。
   */
  assign(
    unitId: string,
    hint?: { prior?: string; container?: string; models?: ModelTiers },
  ): Promise<AssignedToken | undefined>;
  target(unitId: string): AssignmentIdentity | undefined;
  /** クローンの env へ重ねる値（同期で読む口。値はここからセッションの env へだけ渡る）。 */
  valueOf(unitId: string): string | undefined;
  release(unitId: string): void;
  /** `tokenId` を持つ作業単位を、次に空いている鍵へ移す。通る鍵が無ければ割り当てを外す。 */
  evacuate(tokenId: string): Promise<TokenEvacuation>;
  /** 割り当てた鍵が通らなくなっている作業単位を、通る鍵へ移し直す（見張りの目盛りから呼ぶ）。 */
  reconcile(): Promise<TokenEvacuation>;
  /**
   * 枠の知らせの身元がいまの割り当てか。この帳面が出した世代でなければ `unknown`（現役の回し手の側で判断する）。
   */
  freshnessOf(observedBy: { tokenId: string; generation: number }): 'current' | 'stale' | 'unknown';
}

export function createTokenAssignmentBook(
  options: TokenAssignmentBookOptions,
): TokenAssignmentBook {
  const now = options.now ?? Date.now;
  const assignments = new Map<string, AssignedToken>();
  const issued = new Set<string>();
  let lastGeneration = 0;

  const keyOf = (identity: { tokenId: string; generation: number }) =>
    `${identity.tokenId}\u0000${String(identity.generation)}`;

  const nextGeneration = () => {
    lastGeneration = Math.max(lastGeneration + 1, now());
    return lastGeneration;
  };

  const issue = (token: AgentToken & { value: string }): AssignedToken => {
    const assigned = {
      tokenId: token.id,
      label: token.label,
      generation: nextGeneration(),
      fingerprint: fingerprintOf(token.value),
      value: token.value,
    };
    issued.add(keyOf(assigned));
    return assigned;
  };

  const countsExcluding = (unitId: string) => {
    const counts = new Map<string, number>();
    for (const [unit, assigned] of assignments) {
      if (unit === unitId) continue;
      counts.set(assigned.tokenId, (counts.get(assigned.tokenId) ?? 0) + 1);
    }
    return counts;
  };

  // 作業単位ごとの希望の段（借りる側のモデル）。無い作業単位は保守側（系列の冷却が1つでも生きていれば使えない）
  const tiersOf = new Map<string, ModelTiers['tiers']>();
  // 割り当て待ちのクローン（使える鍵が無かった・持ち主が移れず外れた）。reconcile が毎回選び直しを試す
  const awaiting = new Set<string>();

  // 混み具合は段 0 の系列の窓だけで測る: Fable の窓が 100% の鍵から、Fable を使わない manager を 90% 規則で追い出さないため
  const loadScores = (unitId?: string) => {
    const families = unitId === undefined ? undefined : tiersOf.get(unitId)?.[0];
    return new Map(
      options.loads().map((load) => [load.tokenId, tokenLoadScoreOf(load.state, families)]),
    );
  };

  const readyFor =
    (families: readonly ModelFamily[] | undefined) =>
    (token: AgentToken, at: number): boolean =>
      families === undefined
        ? tokenAvailabilityAt(token, at) === 'ready'
        : tokenAvailabilityFor(token, families, at) === 'ready';

  const usableWith = (
    token: AgentToken | undefined,
    at: number,
    isReady: (token: AgentToken, at: number) => boolean,
  ): token is AgentToken & { value: string } => token?.value !== undefined && isReady(token, at);

  // 使える最初の段の番号。どの段でも駄目・値の無い行は Infinity。models の無い作業単位は 0 か Infinity
  const rankOf = (token: AgentToken | undefined, unitId: string, at: number): number => {
    if (token?.value === undefined) return Number.POSITIVE_INFINITY;
    const tiers = tiersOf.get(unitId);
    if (tiers === undefined) return readyFor(undefined)(token, at) ? 0 : Number.POSITIVE_INFINITY;
    const index = tiers.findIndex((families) => readyFor(families)(token, at));
    return index < 0 ? Number.POSITIVE_INFINITY : index;
  };

  const tierPredicates = (unitId: string) =>
    (tiersOf.get(unitId) ?? [undefined]).map((families) => readyFor(families));

  // コンテナ（runner・クローン）ごとの「いま使っている鍵」（#6642）。作業単位が畳まれても消さない: 次の作業が同じ鍵へ寄れるため
  const containerOf = new Map<string, string>();
  const containerToken = new Map<string, string>();

  const containerKey = (unitId: string) => containerOf.get(unitId) ?? unitId;

  // 記録が無い（再起動の後）ときは、そのコンテナの作業単位がいちばん多く持っている鍵を採る: 引き取った委譲が前の鍵のまま走っているため
  const containerTokenOf = (container: string, unitId: string): string | undefined => {
    const recorded = containerToken.get(container);
    if (recorded !== undefined) return recorded;
    const counts = new Map<string, number>();
    for (const [unit, assigned] of assignments) {
      if (unit === unitId || containerKey(unit) !== container) continue;
      counts.set(assigned.tokenId, (counts.get(assigned.tokenId) ?? 0) + 1);
    }
    let best: string | undefined;
    for (const [tokenId, count] of counts) {
      if (best === undefined || count > (counts.get(best) ?? 0)) best = tokenId;
    }
    return best;
  };

  // 段 0, 1, … の順に、最初に選べた段で決める（段ごとに今の選び方を「その段で使える鍵」だけに絞って走らせる）
  const pick = (
    tokens: readonly AgentToken[],
    unitId: string,
    at: number,
    exclude?: readonly string[],
  ): (AgentToken & { value: string }) | undefined => {
    for (const isReady of tierPredicates(unitId)) {
      const picked = pickIn(tokens, unitId, at, isReady, exclude);
      if (picked !== undefined) return picked;
    }
    return undefined;
  };

  const pickIn = (
    tokens: readonly AgentToken[],
    unitId: string,
    at: number,
    isReady: (token: AgentToken, at: number) => boolean,
    exclude?: readonly string[],
  ): (AgentToken & { value: string }) | undefined => {
    const container = containerKey(unitId);
    const preferredId = containerTokenOf(container, unitId);
    const preferred = tokens.find((token) => token.id === preferredId);
    if (usableWith(preferred, at, isReady) && !(exclude ?? []).includes(preferred.id)) {
      const reserve = cloneReserveRelief(tokens, unitId, preferred.id, at, isReady, exclude);
      if (reserve !== undefined) {
        containerToken.set(container, reserve.id);
        return reserve;
      }
      const score = loadScores(unitId).get(preferred.id);
      if (score !== undefined) {
        if (keepsContainerToken(score)) {
          containerToken.set(container, preferred.id);
          return preferred;
        }
      } else {
        // 測れない鍵では使用率の閾値が成り立たない（profile スコープの無い鍵ではふつう）ので、寄っているコンテナの数で偏りを見る（#6649）。
        // これが無いと、一度の停止で全コンテナが残った鍵へ寄り、止まった鍵が戻っても failover と同じ偏りのまま戻らない
        const relief = lessCrowdedToken(
          tokens,
          unitId,
          container,
          preferred.id,
          at,
          isReady,
          exclude,
        );
        if (relief === undefined) {
          containerToken.set(container, preferred.id);
          return preferred;
        }
        containerToken.set(container, relief.id);
        return relief;
      }
    }
    const picked = pickBalanced(tokens, unitId, at, isReady, exclude);
    if (picked !== undefined) containerToken.set(container, picked.id);
    return picked;
  };

  /**
   * clone の使える鍵が残り {@link CLONE_RESERVE_MAX} 本以下で、clone 以外のコンテナの鍵がその鍵なら、
   * そのコンテナの**新しい作業**を clone の使えない鍵へ切り替える（#6999 の案 A）。
   * 走っている会話（`assign` の続きの鍵）は移さない。キャッシュを失うのは、このコンテナの新しい会話の1回分だけ。
   *
   * 数え方: clone が `assign` で名乗った段 0 の系列（ふつう `[fable]`）で、既存の `readyFor`（= `tokenAvailabilityFor`）が
   * ready と言い、値の在る鍵の本数。clone がまだ系列を名乗っていない（models 無し・release 後）ときは働かない。
   * 切り替え先は、この担当の段で使えて clone の使えない鍵から、`pickBalanced` と同じ選び方で選ぶ。混み具合が
   * `CONTAINER_AFFINITY_MAX_LOAD`（90%）以上の鍵へは切り替えない（`keepsContainerToken`）。
   */
  const cloneReserveRelief = (
    tokens: readonly AgentToken[],
    unitId: string,
    currentId: string,
    at: number,
    isReady: (token: AgentToken, at: number) => boolean,
    exclude?: readonly string[],
  ): (AgentToken & { value: string }) | undefined => {
    if (unitId === CLONE_ASSIGNMENT_UNIT) return undefined;
    const cloneFamilies = tiersOf.get(CLONE_ASSIGNMENT_UNIT)?.[0];
    if (cloneFamilies === undefined) return undefined;
    const cloneReady = readyFor(cloneFamilies);
    const cloneUsable = tokens.filter((token) => usableWith(token, at, cloneReady));
    if (
      cloneUsable.length > CLONE_RESERVE_MAX ||
      !cloneUsable.some((token) => token.id === currentId)
    ) {
      return undefined;
    }
    const picked = pickBalanced(tokens, unitId, at, isReady, [
      ...(exclude ?? []),
      ...cloneUsable.map((token) => token.id),
    ]);
    return picked !== undefined && keepsContainerToken(loadScores(unitId).get(picked.id))
      ? picked
      : undefined;
  };

  const containersOn = (tokenId: string, exceptContainer: string): number => {
    let count = 0;
    for (const [other, held] of containerToken) {
      if (other !== exceptContainer && held === tokenId) count += 1;
    }
    return count;
  };

  /**
   * コンテナの鍵より空いている通る鍵（#6649）。寄っているコンテナの数の差が {@link CONTAINER_REBALANCE_GAP} 以上のときだけ返す。
   * 差 1 で移さない: 移した先が今度は 1 多くなり、行ったり来たりしてキャッシュを毎回失うため。
   * 移すと決まった候補の中では、借りる側が使わない系列だけ止まっている鍵（`sparesOtherFamilies`）を先にする。移すかどうかの判定は変えない。
   */
  const lessCrowdedToken = (
    tokens: readonly AgentToken[],
    unitId: string,
    container: string,
    currentId: string,
    at: number,
    isReady: (token: AgentToken, at: number) => boolean,
    exclude?: readonly string[],
  ): (AgentToken & { value: string }) | undefined => {
    const here = containersOn(currentId, container) + 1;
    const scores = loadScores(unitId);
    const candidates = tokens.flatMap((token) => {
      if (
        token.id === currentId ||
        (exclude ?? []).includes(token.id) ||
        !usableWith(token, at, isReady)
      ) {
        return [];
      }
      const count = containersOn(token.id, container);
      if (here - count < CONTAINER_REBALANCE_GAP) return [];
      const spare = sparesOtherFamilies(token, at, scores.get(token.id)) ? 0 : 1;
      return [{ token, count, spare }];
    });
    const [best] = candidates.sort(
      (a, b) => a.spare - b.spare || a.count - b.count || a.token.order - b.token.order,
    );
    return best?.token;
  };

  const pickBalanced = (
    tokens: readonly AgentToken[],
    unitId: string,
    at: number,
    isReady: (token: AgentToken, at: number) => boolean,
    exclude?: readonly string[],
  ): (AgentToken & { value: string }) | undefined => {
    const selection = selectBalancedToken({
      // 値の無い行は配れない
      tokens: tokens.filter((token) => token.value !== undefined),
      at,
      isReady,
      loadScores: loadScores(unitId),
      assignedCounts: countsExcluding(unitId),
      ...(exclude === undefined ? {} : { exclude }),
    });
    return selection.kind === 'candidate' && selection.token.value !== undefined
      ? (selection.token as AgentToken & { value: string })
      : undefined;
  };

  const moveHolders = async (
    shouldMove: (
      assigned: AssignedToken,
      row: AgentToken | undefined,
      at: number,
      unitId: string,
    ) => boolean,
    retryAwaiting = false,
  ): Promise<TokenEvacuation> => {
    const result: TokenEvacuation = { moved: [], stranded: [] };
    // 持ち主がいなければ動かすものが無い: 成功ターンごとの見直しで、設定と鍵の一覧の読みを払わない
    if (assignments.size === 0 && !(retryAwaiting && awaiting.size > 0)) return result;
    if (!(await options.balanced())) return result;
    const tokens = await options.readTokens();
    const at = now();
    for (const [unitId, assigned] of [...assignments]) {
      const row = tokens.find((token) => token.id === assigned.tokenId);
      if (!shouldMove(assigned, row, at, unitId)) continue;
      const next = pick(tokens, unitId, at, [assigned.tokenId]);
      if (next === undefined) {
        assignments.delete(unitId);
        if (unitId === CLONE_ASSIGNMENT_UNIT) awaiting.add(unitId);
        result.stranded.push(unitId);
        continue;
      }
      const to = issue(next);
      assignments.set(unitId, to);
      result.moved.push({
        unitId,
        from: identityOf(assigned),
        to: identityOf(to),
        label: to.label,
      });
    }
    if (retryAwaiting) {
      for (const unitId of [...awaiting]) {
        if (assignments.has(unitId)) {
          awaiting.delete(unitId);
          continue;
        }
        const next = pick(tokens, unitId, at);
        if (next === undefined) continue;
        const to = issue(next);
        assignments.set(unitId, to);
        awaiting.delete(unitId);
        result.moved.push({ unitId, to: identityOf(to), label: to.label });
      }
    }
    return result;
  };

  return {
    async assign(unitId, hint = {}) {
      if (!(await options.balanced())) {
        assignments.delete(unitId);
        return undefined;
      }
      if (hint.container !== undefined) containerOf.set(unitId, hint.container);
      // 渡されなければ覚えない（保守側）。作業単位のモデルは、借りる側が起動・再開のたびに名乗り直す
      if (hint.models !== undefined && hint.models.tiers.length > 0) {
        tiersOf.set(unitId, hint.models.tiers);
      } else {
        tiersOf.delete(unitId);
      }
      const tokens = await options.readTokens();
      const at = now();
      const current = assignments.get(unitId);
      const priorId = hint.prior ?? current?.tokenId;
      const prior = tokens.find((token) => token.id === priorId);
      const priorRank = rankOf(prior, unitId, at);
      // 続きの鍵は、段 0 で使えるなら替えない。段が下がっていても、もっと上の段で使える鍵が他に無ければ替えない（会話の途中で替えるとキャッシュを失う）
      const keepsPrior =
        priorRank === 0 ||
        (Number.isFinite(priorRank) &&
          !tokens.some((token) => token.id !== prior?.id && rankOf(token, unitId, at) < priorRank));
      if (prior?.value !== undefined && keepsPrior) {
        // 同じ鍵・同じ値を持ち続けているなら身元も替えない: 替えると走っているセッションが「古い鍵」と読まれ、畳み直されるため
        if (current?.tokenId === prior.id && current.fingerprint === fingerprintOf(prior.value)) {
          return current;
        }
        const assigned = issue(prior as AgentToken & { value: string });
        assignments.set(unitId, assigned);
        return assigned;
      }
      const next = pick(tokens, unitId, at);
      if (next === undefined) {
        assignments.delete(unitId);
        if (unitId === CLONE_ASSIGNMENT_UNIT) awaiting.add(unitId);
        return undefined;
      }
      awaiting.delete(unitId);
      const assigned = issue(next);
      assignments.set(unitId, assigned);
      return assigned;
    },
    target(unitId) {
      const assigned = assignments.get(unitId);
      return assigned === undefined ? undefined : identityOf(assigned);
    },
    valueOf(unitId) {
      return assignments.get(unitId)?.value;
    },
    release(unitId) {
      assignments.delete(unitId);
      containerOf.delete(unitId);
      tiersOf.delete(unitId);
      awaiting.delete(unitId);
    },
    // 持ち主の rank が Infinity になったときだけ移す。段が下がっただけ（opus+sonnet → opus だけ）では移さない:
    // 会話の途中で鍵を替えるとキャッシュを失う。manager はまだ走れるので「止まらない」は満たせている
    evacuate(tokenId) {
      return moveHolders(
        (assigned, row, at, unitId) =>
          assigned.tokenId === tokenId && !Number.isFinite(rankOf(row, unitId, at)),
      );
    },
    reconcile() {
      return moveHolders(
        (assigned, row, at, unitId) =>
          !Number.isFinite(rankOf(row, unitId, at)) ||
          fingerprintOf(row?.value ?? '') !== assigned.fingerprint,
        true,
      );
    },
    freshnessOf(observedBy) {
      if (!issued.has(keyOf(observedBy))) return 'unknown';
      for (const assigned of assignments.values()) {
        if (
          assigned.tokenId === observedBy.tokenId &&
          assigned.generation === observedBy.generation
        ) {
          return 'current';
        }
      }
      return 'stale';
    },
  };
}

function identityOf(assigned: AssignedToken): AssignmentIdentity {
  return {
    tokenId: assigned.tokenId,
    generation: assigned.generation,
    fingerprint: assigned.fingerprint,
  };
}
