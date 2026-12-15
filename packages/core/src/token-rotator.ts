import {
  credentialOf,
  distributionOf,
  markTokenUnusable,
  markTokenUsable,
  tokenAvailabilityAt,
  tokenAvailabilityFor,
  tokenCoolingUntil,
  type TokenCredential,
  type ActiveAgentToken,
  type AgentToken,
  type CooldownSource,
  type TokenFailureObservation,
  type TokenRotationSettings,
} from './token-pool.js';
import {
  cooldownDeadlineFrom,
  cooldownUntilFrom,
  decideTokenRotation,
  earliestRememberedCooldown,
  observationFreshness,
  selectNextToken,
  type ObservationFreshness,
  type TokenRotationSignal,
  type TokenSelection,
} from './token-rotation.js';
import {
  limitScopeOf,
  modelFamilyOf,
  type LimitScope,
  type ModelFamily,
} from './token-model-scope.js';
import { parseNoticeResetAt } from './usage-reset-text.js';
import type { JournalEntryInput } from './schema.js';
import type { RateLimitFacts, UsageLimitNotice } from './usage-limits.js';
import type { TokenCandidateVerdict } from './token-candidate.js';
import {
  UnreadableActiveTokenError,
  UnreadableTokenSettingsError,
  type Stores,
  type TokenPoolStore,
} from './store.js';
import { createSerialQueue } from './serial-queue.js';
import { createTokenPoolWriteLock, type TokenPoolWriteLock } from './token-pool-write-lock.js';
import { fingerprintOf } from './credentials.js';
import {
  CANDIDATE_SWEEP_BUDGET_MS,
  exhaustedOutcome,
  parkedOutcome,
  rotatedWhy,
} from './token-rotator-finish-outcome.js';
import {
  emptyPoolOutcome,
  probeUnusableUnrecordedOutcome,
  readyNoTriggerOutcome,
  recoveredOutcome,
  reopenedOutcome,
  respreadOutcome,
  respreadTargetOf,
  staleObservationOutcome,
  strandedDecisionOf,
  strandedWhyOf,
  successNotReflectedOutcome,
  unnominatedDecision,
  usableNoTriggerOutcome,
} from './token-rotator-reconsider-precheck.js';

// runner がセッションの鍵を名乗るのと同じ指紋（`runner.ts` の `tokenFingerprintOf`）で現役を測る。値の無い行・現役の無い回は測らない
function activeFingerprintOf(
  active: ActiveAgentToken | null,
  tokens: readonly AgentToken[],
): string | undefined {
  if (active === null) return undefined;
  const value = tokens.find((token) => token.id === active.tokenId)?.value;
  return value === undefined || value === '' ? undefined : fingerprintOf(value);
}

export interface TokenSpreadResult {
  target: string;
  ok: boolean;
  error?: string;
  selfHealing?: boolean;
}

export interface TokenSpreadPort {
  spread(token: { id: string; generation: number } & TokenCredential): Promise<TokenSpreadResult[]>;
}

export interface TokenProbePort {
  probe(
    token: { id: string } & TokenCredential,
  ): Promise<
    | { verdict: 'usable' }
    | { verdict: 'unusable'; reason: string; retryAt?: number }
    | { verdict: 'undecidable'; reason: string }
  >;
}

export type TokenReconsiderReason =
  | 'pool_changed'
  | 'settings_changed'
  | 'tick'
  | 'runner_connected'
  | 'account_probe'
  | 'startup'
  | 'turn_succeeded'
  | 'trial_succeeded';

export type TokenVerdictOrigin =
  | {
      source: 'account_probe';
      observedBy?: { tokenId: string; generation: number };
    }
  | { source: 'turn_success'; observedBy: { tokenId: string; generation: number } }
  // 世代を名乗る: 直列のキューの外に現役の指名を書く経路（PUT /tokens など）があり、読みと選び直しの間に現役が替わりうるため
  | { source: 'trial'; observedBy: { tokenId: string; generation: number } };

export type TokenRotationOutcome =
  | {
      kind: 'ignored';
      signal: TokenRotationSignal;
      freshness?: ObservationFreshness;
      reason?: TokenReconsiderReason;
      recovered?: { tokenId: string; label: string; source: TokenVerdictOrigin['source'] };
      reopened?: { tokenId: string; label: string; cooldownUntil: string };
      // 系列だけの上限で回さなかった回に入る
      modelFamily?: ModelFamily;
      staleRun?: number;
      why: string;
    }
  | {
      kind: 'rotated';
      fromTokenId?: string;
      toTokenId: string;
      toLabel: string;
      generation: number;
      signal: TokenRotationSignal;
      freshness?: ObservationFreshness;
      reason?: TokenReconsiderReason;
      spread: TokenSpreadResult[];
      why: string;
    }
  | {
      kind: 'parked';
      fromTokenId?: string;
      tokenId: string;
      label: string;
      generation: number;
      cooldownUntil: number;
      cooldownSource?: CooldownSource;
      signal: TokenRotationSignal;
      freshness?: ObservationFreshness;
      reason?: TokenReconsiderReason;
      spread: TokenSpreadResult[];
      why: string;
    }
  | {
      kind: 'exhausted';
      earliest?: {
        tokenId: string;
        label: string;
        cooldownUntil: number;
        cooldownSource?: CooldownSource;
      };
      current?: {
        tokenId: string;
        label: string;
        cooldownUntil: number;
        cooldownSource?: CooldownSource;
      };
      stoppedBy?: 'budget';
      signal: TokenRotationSignal;
      freshness?: ObservationFreshness;
      reason?: TokenReconsiderReason;
      why: string;
    };

export interface TokenRotatorObservation {
  notice?: UsageLimitNotice;
  facts?: RateLimitFacts;
  transition?: 'entered_overage' | 'rejected';
  statusNow?: RateLimitFacts['status'];
  /** `fingerprint` はセッションの env に入っている鍵の指紋（runner が名乗る値）。id も世代も無いときだけ照合に使う（#4643）。 */
  observedBy?: { tokenId?: string; generation?: number; fingerprint?: string };
  succeeded?: true;
  /** その観測を出したセッションのモデル（別名でも完全な id でもよい）。系列だけの冷却の見分け（`limitScopeOf`）と、成功で消す系列の特定に使う。名乗りが無い経路は載せない（→ 系列が決まらず鍵まるごとに倒れる）。 */
  model?: string;
}

interface TokenRotatorOptions {
  stores: Stores;
  probe: TokenProbePort;
  spread: TokenSpreadPort;
  now?: () => Date;
  writeLock?: TokenPoolWriteLock;
  /**
   * いま鍵を借りている系列（クローンの系列と、名乗った runner の manager・作業者の系列）。
   * 全体の冷却で回すとき、これらすべてで使える鍵を先に選び、無ければ全体の冷却が無い鍵を選ぶ。渡さなければ保守側（系列の冷却が生きている鍵は選ばない）。
   */
  familiesInUse?: () => readonly ModelFamily[];
}

export type TokenRestoreOutcome =
  | { kind: 'none'; why: string }
  | {
      kind: 'restored';
      tokenId: string;
      label: string;
      generation: number;
      cooling: boolean;
      spread: TokenSpreadResult[];
      why: string;
    }
  | { kind: 'dangling'; tokenId: string; why: string }
  | { kind: 'withheld'; tokenId: string; label: string; why: string }
  | {
      kind: 'unreadable';
      reason: string;
      why: string;
    };

/** 配り方 balanced で、割り当てた鍵1本だけを冷却へ入れた結果（#6633）。現役の指名も撒きも動かさない。 */
export type TokenCoolOutcome =
  | {
      kind: 'cooled';
      tokenId: string;
      label: string;
      cooldownUntil?: number;
      // 系列だけを冷やしたときだけ入る。無ければ鍵まるごと
      modelFamily?: ModelFamily;
      signal: TokenRotationSignal;
      why: string;
    }
  | { kind: 'already_cooling'; tokenId: string; label: string; signal: TokenRotationSignal }
  | { kind: 'ignored'; signal?: TokenRotationSignal; why: string };

export interface TokenRotator {
  observe(observation: TokenRotatorObservation): Promise<TokenRotationOutcome>;
  /**
   * 配り方 balanced で、割り当てた鍵の枠の知らせを受ける（#6633）。回すかどうかの判定は `observe` と同じ（`decideTokenRotation`）で、
   * 回すなら**その鍵だけ**を冷却へ入れる。現役の指名・撒き・世代は動かさない（持ち主を移すのは呼び手の割り当ての側）。
   * 呼び手は、知らせの身元がいまの割り当てだと確かめてから呼ぶ（古い割り当ての知らせは渡さない）。
   */
  coolAssigned(
    observation: TokenRotatorObservation & { observedBy: { tokenId: string } },
  ): Promise<TokenCoolOutcome>;
  reconsider(input: {
    reason: TokenReconsiderReason;
    current?: { verdict: TokenCandidateVerdict; origin: TokenVerdictOrigin };
    /** 成功したターンのモデル。その系列の冷却だけを消す（他の系列は消さない）。account_probe など、モデルを使わない契機では載せない。 */
    model?: string;
  }): Promise<TokenRotationOutcome>;
  /** `model` は試したモデル。系列だけの上限の文言なら、その系列の冷却として記録する。 */
  recordTrialVerdict(input: {
    tokenId: string;
    verdict: TokenCandidateVerdict;
    model?: string;
  }): Promise<'written' | 'unchanged' | 'missing'>;
  /** 試しで通った鍵の扱い。現役かどうかは直列のキューの中で読み、現役なら止まった記録を消し、そうでなければ usable を記録して選び直す。 */
  recordTrialSuccess(input: { tokenId: string; model?: string }): Promise<TokenRotationOutcome>;
  // dangling / withheld では値を戻さない: 人間の判断を実装が黙って覆すことになるため
  restore(): Promise<TokenRestoreOutcome>;
}

export interface CandidateSweep {
  chosen?: { token: AgentToken; verdict: TokenCandidateVerdict };
  fellBackToUndecided: boolean;
  unusableLabels: string[];
  // 行そのもの（AgentToken）ではなく観測を持つ: 保存時に読み直した最新の行へ適用しないと、probe の間に人間が変えた欄が古い値へ巻き戻るため
  unusablePatches: { id: string; observation: TokenFailureObservation }[];
  tokens: AgentToken[];
  ranOut?: Extract<TokenSelection, { kind: 'none' }>;
  stoppedByBudget: boolean;
}

// 回す先の候補の選び方。primary が先、無ければ fallback。どちらも無ければ保守側（tokenAvailabilityAt。系列だけ冷えた鍵も冷却中）
interface SweepReadiness {
  primary?: (token: AgentToken, at: number) => boolean;
  fallback?: (token: AgentToken, at: number) => boolean;
}

function defaultReadiness(): SweepReadiness {
  return {};
}

const readyIn =
  (families: readonly ModelFamily[]) =>
  (token: AgentToken, at: number): boolean =>
    tokenAvailabilityFor(token, families, at) === 'ready';

// 遅い鍵へ park し直さない: 増えた世代が走行中の観測を全部 stale にするため
function parkImprovesOn(
  candidateCooldownUntil: number,
  activeRow: AgentToken | undefined,
): boolean {
  // 系列だけの冷却も含めて比べる（tokenCoolingUntil）: (a) は保守側で、系列だけ冷えた現役も「通らない鍵」として扱うため
  const current = activeRow === undefined ? undefined : tokenCoolingUntil(activeRow);
  if (current === undefined) return true;
  return candidateCooldownUntil < current;
}

// SDK の文言を作らない: ここが書くのは構造化された事実の写しだけで、当たった文言は言い換えずに残すため
function describeCooldownFacts(facts: RateLimitFacts | undefined): string {
  const head = '枠から追い返された（文言は届いていない）';
  if (facts === undefined) return `${head}。枠の事実も届いていない`;
  const parts: string[] = [];
  // 取れなかった欄は書かない: 「不明」で埋めると、取れなかったことと「そういう値だった」が同じ顔になるため
  if (facts.kind !== undefined) parts.push(`枠: ${facts.kind}`);
  if (facts.status !== undefined) parts.push(`status: ${facts.status}`);
  // 判定を2回書かない: ずれると記録が実際と違う出所を主張するため
  const deadline = cooldownDeadlineFrom(facts);
  if (deadline === undefined) {
    parts.push('冷却の期限は設定の既定から（resetsAt も overageResetsAt も届いていない）');
  } else if (deadline.source === 'quota_reset') {
    parts.push(`冷却の期限は枠の resetsAt から: ${new Date(deadline.at).toISOString()}`);
  } else {
    parts.push(`冷却の期限は課金枠の overageResetsAt から: ${new Date(deadline.at).toISOString()}`);
  }
  return `${head}。${parts.join(' / ')}`;
}

// null（指名なし）へ畳まない: 読めない指名を上書きして直す口が無くなるため。他のエラーは飲み込まない
type ActiveTokenRead =
  { readable: true; active: ActiveAgentToken | null } | { readable: false; reason: string };

async function readActiveOrUnreadable(store: TokenPoolStore): Promise<ActiveTokenRead> {
  try {
    return { readable: true, active: await store.readActive() };
  } catch (error) {
    if (error instanceof UnreadableActiveTokenError) {
      return { readable: false, reason: error.message };
    }
    throw error;
  }
}

// 既定値へ畳まない: rotateOn: 'off' にしてあった回転を実装が黙って戻すことになるため。他のエラーは飲み込まない
type SettingsRead =
  { readable: true; settings: TokenRotationSettings } | { readable: false; reason: string };

async function readSettingsOrUnreadable(store: TokenPoolStore): Promise<SettingsRead> {
  try {
    return { readable: true, settings: await store.readSettings() };
  } catch (error) {
    if (error instanceof UnreadableTokenSettingsError) {
      return { readable: false, reason: error.message };
    }
    throw error;
  }
}

export function createTokenRotator(options: TokenRotatorOptions): TokenRotator {
  const { stores, probe, spread } = options;
  const now = options.now ?? (() => new Date());
  const writeLock = options.writeLock ?? createTokenPoolWriteLock();

  // 鍵は id と世代の両方: 世代だけだと、同じ世代のまま指名が変わったときに数え続けるため
  let staleRun: { key: string; identity: ActiveAgentToken | null; count: number } | null = null;

  // 記憶ストアへは書かない: これはこのプロセスが既に起こしたかの計器であって、鍵の状態ではないため
  const announcedReopen = new Map<string, number>();

  // 回し手の側で覚える・判定へ混ぜない・鍵に世代を入れない:
  // 層の側だと文言とは別の層から事実が届く組で片方の記憶しか使えず、判定へ混ぜると古い記憶が回す/回さないを動かすため
  const rememberedRejections = new Map<string, { tokenId: string; facts: RateLimitFacts }>();

  // いま撒いてある値の指紋を回し手の側で覚える（記憶ストアへは書かない）: 現役の記録（id・世代）は値を持たず、
  // 行の値が同じ id のまま差し替わったことを、記録だけからは言えないため。
  // 撒いた直後（nominateRow・restore）にだけ書く: 撒いていない回に書くと「撒いてある」という嘘になる。
  // 無ければ（再起動後で restore がまだ撒いていない等）撒き直さない: 撒いた値を知らないまま食い違いと決めつけると、健全な現役を毎回撒き直すため
  let spreadMark: { tokenId: string; generation: number; fingerprint: string } | null = null;

  function rememberSpread(token: AgentToken, generation: number): void {
    spreadMark =
      token.value === undefined || token.value === ''
        ? null
        : { tokenId: token.id, generation, fingerprint: fingerprintOf(token.value) };
  }

  // 保存（writeActive）が先、撒くのが後: 保存が落ちたときに誰も成功と言っていない版を1層だけが使わないため
  async function nominateRow(
    token: AgentToken,
    active: ActiveAgentToken | null,
    activeUnreadableReason: string | undefined,
  ): Promise<{ generation: number; spread: TokenSpreadResult[] }> {
    // 読めない指名を上書きするときだけ世代を時刻から作る: 前の世代が読めない以上 +1 は過去の世代と重なりうるため
    const generation =
      activeUnreadableReason === undefined ? (active?.generation ?? 0) + 1 : now().getTime();
    const nextActive: ActiveAgentToken = {
      tokenId: token.id,
      generation,
      rotatedAt: now().toISOString(),
    };
    await stores.tokens.writeActive(nextActive);
    // 撒く前に忘れる: 撒きが落ちたとき、前の値を撒いてあると覚えたままにしないため
    spreadMark = null;
    const results = await spread.spread({
      id: token.id,
      generation,
      ...credentialOf(token),
    });
    rememberSpread(token, generation);
    return { generation, spread: results };
  }

  function identityOf(active: ActiveAgentToken | null): string {
    return active === null ? 'none' : `${active.tokenId}#${String(active.generation)}`;
  }

  function describeStaleRunEnd(ended: {
    count: number;
    identity: ActiveAgentToken | null;
    tokens: readonly AgentToken[];
  }): string {
    const { count, identity, tokens } = ended;
    const who =
      identity === null
        ? '(現役が未指名のあいだ)'
        : (() => {
            const label = tokens.find((token) => token.id === identity.tokenId)?.label;
            const labelPart = label === undefined ? '' : `「${label}」`;
            return `前の現役${labelPart}（id ${identity.tokenId}）`;
          })();
    return (
      `\n${who}に対して、もう回した後の通知を計${String(count)}件捨てて、この連なりは終わった` +
      '（**間引きで出していない件も含めた総数**。' +
      '**プロセスが落ちた（デーモンが入れ替わった）ときは、この連なりの総数は出ない**——' +
      'この計器はプロセスの寿命でしか持たないためである）'
    );
  }

  // statusNow を見る: facts.status は重ねた形で、枠が開いた後の観測まで拒否されたとして覚えるため
  function rememberRejection(
    active: ActiveAgentToken | null,
    observation: TokenRotatorObservation,
  ): void {
    if (active === null) return;
    const facts = observation.facts;
    if (facts === undefined) return;
    const key = `${active.tokenId}#${facts.kind ?? ''}`;
    if (observation.statusNow === 'allowed' || observation.statusNow === 'allowed_warning') {
      rememberedRejections.delete(key);
      return;
    }
    if (observation.statusNow !== 'rejected') return;
    if (cooldownUntilFrom(facts) === undefined) return;
    rememberedRejections.set(key, { tokenId: active.tokenId, facts });
  }

  function forgetRejections(tokenId: string): void {
    for (const [key, entry] of rememberedRejections) {
      if (entry.tokenId === tokenId) rememberedRejections.delete(key);
    }
  }

  function rememberedFactsFor(tokenId: string): RateLimitFacts[] {
    return [...rememberedRejections.values()]
      .filter((entry) => entry.tokenId === tokenId)
      .map((entry) => entry.facts);
  }

  function wholeCooldownReadiness(): SweepReadiness {
    const inUse = options.familiesInUse?.();
    return inUse === undefined ? {} : { primary: readyIn(inUse), fallback: readyIn([]) };
  }

  // 系列だけの上限で（failover の）現役を回すときの候補: 使われている系列すべてで使える鍵を先に、無ければ止まった系列で使える鍵。
  // failover では全員が現役を使うので、止まった系列でだけ使える鍵へ回すと、他の系列の担当を巻き添えにする
  function modelCooldownReadiness(family: ModelFamily): SweepReadiness {
    const inUse = options.familiesInUse?.();
    if (inUse === undefined) return { primary: readyIn([family]) };
    const all = inUse.includes(family) ? inUse : [...inUse, family];
    return { primary: readyIn(all), fallback: readyIn([family]) };
  }

  // 並列に回さない: 同じ文言が2本同時に届くとプールを一気に食うため
  const { run: serial } = createSerialQueue();

  // 見分けられないときは鍵まるごと（limitScopeOf）。facts も文言も無い観測は global になる
  function scopeOfObservation(observation: TokenRotatorObservation): LimitScope {
    return limitScopeOf({
      ...(observation.facts === undefined ? {} : { facts: observation.facts }),
      ...(observation.notice === undefined ? {} : { noticeText: observation.notice.text }),
      ...(observation.model === undefined ? {} : { model: observation.model }),
    });
  }

  // 呼び出し元から一覧を受け取らない: 周の先頭で読んだ一覧を書き戻すと、直前に完了した PUT /tokens を踏み消すため。行が無ければ書かない（`wrote: false`）
  async function patchToken(
    id: string,
    mutate: (token: AgentToken) => AgentToken,
  ): Promise<{ wrote: boolean; tokens: AgentToken[] }> {
    return writeLock.run(async () => {
      const latest = await stores.tokens.list();
      if (!latest.some((token) => token.id === id)) return { wrote: false, tokens: latest };
      const tokens = await stores.tokens.replace(
        latest.map((token) => (token.id === id ? mutate(token) : token)),
      );
      return { wrote: true, tokens };
    });
  }

  async function coolDown(
    outgoingId: string,
    settings: TokenRotationSettings,
    observation: TokenRotatorObservation,
    scope: LimitScope,
  ): Promise<AgentToken[]> {
    const at = now().toISOString();
    const resets =
      cooldownDeadlineFrom(observation.facts) ??
      earliestRememberedCooldown(rememberedFactsFor(outgoingId), Date.parse(at));
    const noticeResetsAt =
      resets !== undefined || observation.notice === undefined
        ? undefined
        : parseNoticeResetAt(observation.notice.text, {
            at: Date.parse(at),
            withinMs: settings.cooldownMs,
          });
    const mutate = (token: AgentToken): AgentToken =>
      markTokenUnusable(
        token,
        {
          at,
          message: observation.notice?.text ?? describeCooldownFacts(observation.facts),
          ...(resets === undefined ? {} : { resets }),
          ...(noticeResetsAt === undefined ? {} : { noticeResetsAt }),
          fallbackCooldownMs: settings.cooldownMs,
          ...(observation.facts?.kind === undefined
            ? {}
            : { rateLimitType: observation.facts.kind }),
        },
        scope,
      );
    return (await patchToken(outgoingId, mutate)).tokens;
  }

  async function sweepCandidates(
    startTokens: readonly AgentToken[],
    exclude: readonly string[],
    settings: TokenRotationSettings,
    readiness: SweepReadiness = defaultReadiness(),
  ): Promise<CandidateSweep> {
    const tried = new Set<string>(exclude);
    const sweepStartedAt = now().getTime();

    let sweptTokens = [...startTokens];
    const unusableLabels: string[] = [];
    const unusablePatches: { id: string; observation: TokenFailureObservation }[] = [];
    let chosen: { token: AgentToken; verdict: TokenCandidateVerdict } | undefined;
    // undecidable は順位を下げるだけで捨てない: usable が1本も無ければここへ倒すため
    let undecided: { token: AgentToken; verdict: TokenCandidateVerdict } | undefined;
    let ranOut: Extract<TokenSelection, { kind: 'none' }> | undefined;
    let stoppedByBudget = false;

    for (;;) {
      const selectAt = now().getTime();
      const primary = selectNextToken(sweptTokens, {
        at: selectAt,
        exclude: [...tried],
        ...(readiness.primary === undefined ? {} : { isReady: readiness.primary }),
      });
      const selection =
        primary.kind === 'none' && readiness.fallback !== undefined
          ? selectNextToken(sweptTokens, {
              at: selectAt,
              exclude: [...tried],
              isReady: readiness.fallback,
            })
          : primary;
      if (selection.kind === 'none') {
        ranOut = selection;
        break;
      }
      // 持ち時間は選んでから probe を始める前に見る: 初回は経過が 0 なので必ず1本は試すため
      if (now().getTime() - sweepStartedAt >= CANDIDATE_SWEEP_BUDGET_MS) {
        stoppedByBudget = true;
        break;
      }
      tried.add(selection.token.id);

      // 候補を本番の仕事で試さない: 推論が走らない probe で確かめるため
      const verdict = await probe.probe({
        id: selection.token.id,
        ...credentialOf(selection.token),
      });
      // undecidable で止めない: usable が後ろに居ても届かなくなるため
      if (verdict.verdict === 'usable') {
        chosen = { token: selection.token, verdict };
        break;
      }
      if (verdict.verdict === 'undecidable') {
        undecided ??= { token: selection.token, verdict };
        continue;
      }

      // ローカルの sweptTokens は次の候補選びのためだけ: 保存には observation を使う（finishSweep が最新の行へ当てる）
      const at = now().toISOString();
      const observation: TokenFailureObservation = {
        at,
        message: verdict.reason,
        // source は default ではなく quota_reset: probe の retryAt は claude.ai が言っている値で、こちらが足した推測ではないため
        ...(verdict.retryAt === undefined
          ? {}
          : { resets: { at: verdict.retryAt, source: 'quota_reset' as const } }),
        fallbackCooldownMs: settings.cooldownMs,
      };
      sweptTokens = sweptTokens.map((token) =>
        token.id === selection.token.id ? markTokenUnusable(token, observation) : token,
      );
      unusableLabels.push(selection.token.label);
      unusablePatches.push({ id: selection.token.id, observation });
    }

    // 打ち切りでも undecided へ倒す: 省くと持ち時間切れで見つけてあった undecidable を捨てることになるため
    const fellBackToUndecided = chosen === undefined && undecided !== undefined;
    if (fellBackToUndecided) chosen = undecided;

    return {
      ...(chosen === undefined ? {} : { chosen }),
      fellBackToUndecided,
      unusableLabels,
      unusablePatches,
      tokens: sweptTokens,
      ...(ranOut === undefined ? {} : { ranOut }),
      stoppedByBudget,
    };
  }

  // observe と reconsider が同じここを通る: 回った後の処理を2本にすると、片方だけが parked や保存の順序を持つ形が静かに生まれるため
  async function finishSweep(input: {
    sweep: CandidateSweep;
    active: ActiveAgentToken | null;
    activeUnreadableReason?: string;
    outgoingId?: string;
    signal: TokenRotationSignal;
    freshness?: ObservationFreshness;
    reason?: TokenReconsiderReason;
    whyHead: string;
  }): Promise<TokenRotationOutcome> {
    const {
      sweep,
      active,
      activeUnreadableReason,
      outgoingId,
      signal,
      freshness,
      reason,
      whyHead,
    } = input;
    const common = {
      signal,
      ...(freshness === undefined ? {} : { freshness }),
      ...(reason === undefined ? {} : { reason }),
    };

    const endedStaleRun =
      staleRun !== null && staleRun.key === identityOf(active)
        ? { count: staleRun.count, identity: active }
        : null;

    // 周ごとに保存しない・sweep.tokens をそのまま書き戻さない:
    // 途中で落ちると一部の候補にだけ冷却が付いた版が残り、probe 前に読んだ一覧は完了済みの PUT /tokens を踏み消すため
    const pool =
      sweep.unusablePatches.length === 0
        ? sweep.tokens
        : await writeLock.run(async () => {
            const latest = await stores.tokens.list();
            const observationById = new Map(
              sweep.unusablePatches.map((patch) => [patch.id, patch.observation] as const),
            );
            return stores.tokens.replace(
              latest.map((token) => {
                const observation = observationById.get(token.id);
                return observation === undefined ? token : markTokenUnusable(token, observation);
              }),
            );
          });

    // pool から引く: sweep.tokens から引くと、いま冷やしたばかりの現役を冷却中ではないと読むため
    const activeRow =
      active === null ? undefined : pool.find((token) => token.id === active.tokenId);

    const skipped =
      sweep.unusableLabels.length === 0
        ? ''
        : `。試した候補「${sweep.unusableLabels.join('」「')}」はどれも使えなかった`;

    // 撒く直前に最新の行から読み直す: probe の間に PUT /tokens が値を差し替えると、probe 前の値を撒いて古い鍵のまま動くため。
    // 行が消えた・外された・失効した場合は撒かず null を返す（呼ぶ側が見送る。次の reconsider が選び直す）
    const nominate = async (
      token: AgentToken,
    ): Promise<{ generation: number; spread: TokenSpreadResult[] } | null> => {
      const latest = (await stores.tokens.list()).find((row) => row.id === token.id);
      if (
        latest === undefined ||
        latest.disabledAt !== undefined ||
        latest.invalidatedAt !== undefined ||
        latest.value === undefined ||
        latest.value === ''
      ) {
        return null;
      }
      return nominateRow(latest, active, activeUnreadableReason);
    };

    // 見送りの顔: exhausted にしない（全層が止まる顔で、ここは選んだ行が撒く直前に消えた・外れただけのため）
    const withheldOutcome = (label: string): TokenRotationOutcome => ({
      kind: 'ignored' as const,
      signal: 'stranded' as const,
      ...(freshness === undefined ? {} : { freshness }),
      ...(reason === undefined ? {} : { reason }),
      why: `${whyHead}。選んだ候補「${label}」は撒く直前に行が消えた・外された・失効した（probe の間に差し替わった）ので撒かない。次の判定で選び直す`,
    });

    if (sweep.chosen !== undefined) {
      const { token, verdict } = sweep.chosen;
      const placed = await nominate(token);
      if (placed === null) return withheldOutcome(token.label);
      if (endedStaleRun !== null) staleRun = null;
      return {
        kind: 'rotated' as const,
        ...(outgoingId === undefined ? {} : { fromTokenId: outgoingId }),
        toTokenId: token.id,
        toLabel: token.label,
        generation: placed.generation,
        ...common,
        spread: placed.spread,
        why: rotatedWhy({
          whyHead,
          token,
          verdict,
          generation: placed.generation,
          sweep,
          endedStaleRun,
          pool,
          activeUnreadableReason,
          describeStaleRunEnd,
        }),
      };
    }

    // 現役自身へは park し直さない: 同じ鍵を撒き直すと世代だけが増え、走行中の観測を stale として捨てさせるため
    const earliest = sweep.stoppedByBudget ? undefined : sweep.ranOut?.earliest;
    if (
      earliest !== undefined &&
      earliest.tokenId !== active?.tokenId &&
      parkImprovesOn(earliest.cooldownUntil, activeRow)
    ) {
      const row = pool.find((token) => token.id === earliest.tokenId);
      if (row !== undefined) {
        const placed = await nominate(row);
        if (placed === null) return withheldOutcome(row.label);
        if (endedStaleRun !== null) staleRun = null;
        return parkedOutcome({
          outgoingId,
          row,
          generation: placed.generation,
          spread: placed.spread,
          earliest,
          common,
          whyHead,
          skipped,
          endedStaleRun,
          pool,
          activeUnreadableReason,
          describeStaleRunEnd,
        });
      }
    }

    return exhaustedOutcome({
      sweep,
      earliest,
      activeTokenId: active?.tokenId,
      activeRow,
      common,
      skipped,
    });
  }

  return {
    // 同じ列を通す: 引き取りと観測が並ぶと、撒き直しの途中に回転が割り込んで古い方を後から撒くため
    restore: () =>
      serial(async () => {
        const [tokens, activeRead] = await Promise.all([
          stores.tokens.list(),
          readActiveOrUnreadable(stores.tokens),
        ]);

        if (!activeRead.readable) {
          return {
            kind: 'unreadable' as const,
            reason: activeRead.reason,
            why: `現役の指名が読めなかった（${activeRead.reason}）。指名なしと同じ扱いで、何も撒かない`,
          };
        }
        const active = activeRead.active;

        if (active === null) {
          return {
            kind: 'none' as const,
            why: 'まだ一度も回していない（プールにまだ何も登録されていない、または一度も候補へ回っていない）',
          };
        }

        const row = tokens.find((token) => token.id === active.tokenId);
        if (row === undefined) {
          // 記憶ストアへ書いて直さない: 次の当たりで回し手が正しい候補へ移り、ここで消すのは見えなくするだけになるため
          return {
            kind: 'dangling' as const,
            tokenId: active.tokenId,
            why: '現役として記録された行がプールに無い（人間が消した）',
          };
        }

        const availability = tokenAvailabilityAt(row, now().getTime());
        if (availability === 'disabled' || availability === 'invalidated') {
          // 人間が外したものを起動時に戻さない: 人間の判断を黙って覆すことになるため
          return {
            kind: 'withheld' as const,
            tokenId: row.id,
            label: row.label,
            why:
              availability === 'disabled'
                ? `現役として記録された「${row.label}」は人間が外している。撒き直さない`
                : `現役として記録された「${row.label}」は失効している。撒き直さない`,
          };
        }

        const cooling = availability === 'cooling';
        const spreadResults = await spread.spread({
          id: row.id,
          // 世代を増やさない: まだ有効な観測が stale として捨てられるため
          generation: active.generation,
          ...credentialOf(row),
        });
        rememberSpread(row, active.generation);
        return {
          kind: 'restored' as const,
          tokenId: row.id,
          label: row.label,
          generation: active.generation,
          cooling,
          spread: spreadResults,
          why: cooling
            ? `現役の「${row.label}」を撒き直した。**ただし冷却中である**（次に枠へ当たれば回し手が次の候補へ移す）`
            : `現役の「${row.label}」を撒き直した`,
        };
      }),

    observe: (observation: TokenRotatorObservation) =>
      serial(async () => {
        const [tokens, settingsRead, activeRead] = await Promise.all([
          stores.tokens.list(),
          readSettingsOrUnreadable(stores.tokens),
          readActiveOrUnreadable(stores.tokens),
        ]);
        const active = activeRead.readable ? activeRead.active : null;
        const activeUnreadableReason = activeRead.readable ? undefined : activeRead.reason;

        const freshness = observationFreshness(
          active,
          observation.observedBy ?? {},
          activeFingerprintOf(active, tokens),
        );

        // 既定値へすり替えない: rotateOn: 'off' の回転を黙って戻すことになるため。signal は none を借りない: 日誌に出ず設定が壊れている事実が消えるため
        if (!settingsRead.readable) {
          if (freshness !== 'stale') rememberRejection(active, observation);
          return {
            kind: 'ignored' as const,
            signal: 'settings_unreadable' as const,
            freshness,
            why: `回転の設定が読めなかった（${settingsRead.reason}）。回すかどうかを判定できないので、この回は回さない`,
          };
        }
        const settings = settingsRead.settings;

        const decision = decideTokenRotation(settings.rotateOn, observation, freshness);

        // stale でも冷却は書かない: 遅れて届いた観測が本物の期限が未来に在る鍵を早く ready に見せ、冷却を縮めるため
        if (freshness === 'stale') {
          const key = identityOf(active);
          const previousRun = staleRun;
          const isNewRun = previousRun === null || previousRun.key !== key;
          staleRun = isNewRun
            ? { key, identity: active, count: 1 }
            : { key, identity: active, count: previousRun.count + 1 };
          const endedSuffix =
            isNewRun && previousRun !== null
              ? describeStaleRunEnd({
                  count: previousRun.count,
                  identity: previousRun.identity,
                  tokens,
                })
              : '';
          return {
            kind: 'ignored' as const,
            signal: decision.signal,
            freshness,
            staleRun: staleRun.count,
            why: `もう回した後の通知（世代が合わない）${endedSuffix}`,
          };
        }

        // stale の後・判定の前に置く: 後ろだと回らなかった回の事実が落ち、前だと前の世代の鍵の期限を今の鍵として覚えるため
        rememberRejection(active, observation);

        if (!decision.rotate) {
          return {
            kind: 'ignored' as const,
            signal: decision.signal,
            freshness,
            why: decision.why,
          };
        }

        if (tokens.length === 0) {
          return {
            kind: 'exhausted' as const,
            signal: decision.signal,
            freshness,
            why: 'プールにトークンが1本も無い（器の環境変数だけの構成。回す先が無い）',
          };
        }

        const outgoingId = active?.tokenId;
        const scope = scopeOfObservation(observation);
        const afterCoolDown =
          outgoingId === undefined
            ? tokens
            : await coolDown(outgoingId, settings, observation, scope);

        // 系列だけの上限では、現役を回すのは failover で、その系列で使える候補が現役以外に在るときだけ
        // （park も exhausted もしない）。他の系列は現役の鍵のまま走れるので、回すと走っている manager・作業者を巻き添えにする。
        // balanced では候補の有無に関わらず回さない: その系列を借りる側（clone）の鍵は配り手（割り当て待ちと reconcile）が拾い、
        // 現役は割り当ての無い担当・受け皿で走る担当が使っている
        if (outgoingId !== undefined && scope.kind === 'model') {
          const family = scope.family;
          const checkedAt = now().getTime();
          const balanced = distributionOf(settings) === 'balanced';
          const hasCandidate = afterCoolDown.some(
            (token) => token.id !== outgoingId && readyIn([family])(token, checkedAt),
          );
          if (balanced || !hasCandidate) {
            return {
              kind: 'ignored' as const,
              signal: decision.signal,
              freshness,
              modelFamily: family,
              why: balanced
                ? `系列 ${family} だけ止まった。配り方が balanced なので現役は回さない（${family} を借りる側は配り手が選び直す。他の系列は、この鍵のまま走れる）`
                : `系列 ${family} だけ止まった。${family} で使える候補が無いので回さない（他の系列は、この鍵のまま走れる）`,
            };
          }
        }

        const sweep = await sweepCandidates(
          afterCoolDown,
          outgoingId === undefined ? [] : [outgoingId],
          settings,
          scope.kind === 'model' && outgoingId !== undefined
            ? modelCooldownReadiness(scope.family)
            : wholeCooldownReadiness(),
        );
        return finishSweep({
          sweep,
          active,
          ...(activeUnreadableReason === undefined ? {} : { activeUnreadableReason }),
          ...(outgoingId === undefined ? {} : { outgoingId }),
          signal: decision.signal,
          freshness,
          whyHead: decision.why,
        });
      }),

    coolAssigned: (observation) =>
      serial(async (): Promise<TokenCoolOutcome> => {
        const [tokens, settingsRead] = await Promise.all([
          stores.tokens.list(),
          readSettingsOrUnreadable(stores.tokens),
        ]);
        if (!settingsRead.readable) {
          return {
            kind: 'ignored',
            signal: 'settings_unreadable',
            why: `回転の設定が読めなかった（${settingsRead.reason}）。冷却へ入れるかを判定できないので、この回は入れない`,
          };
        }
        const settings = settingsRead.settings;
        const decision = decideTokenRotation(settings.rotateOn, observation, 'current');
        if (!decision.rotate)
          return { kind: 'ignored', signal: decision.signal, why: decision.why };
        const tokenId = observation.observedBy.tokenId;
        const row = tokens.find((token) => token.id === tokenId);
        if (row === undefined) {
          return {
            kind: 'ignored',
            signal: decision.signal,
            why: `割り当てた鍵（id ${tokenId}）がプールに無い`,
          };
        }
        const scope = scopeOfObservation(observation);
        // 既に通らない鍵へ書き直さない: 遅れて届いた知らせが本物の期限を縮めうるため（#667 と同じ理由）。
        // 見るのは書く先の欄だけ（tokenAvailabilityFor）: 他の系列だけが冷えている鍵に鍵まるごとの上限が届いても、その事実を落とさないため
        if (
          tokenAvailabilityFor(
            row,
            scope.kind === 'model' ? [scope.family] : [],
            now().getTime(),
          ) !== 'ready'
        ) {
          return { kind: 'already_cooling', tokenId, label: row.label, signal: decision.signal };
        }
        rememberRejection({ tokenId, generation: 0, rotatedAt: now().toISOString() }, observation);
        const cooled = (await coolDown(tokenId, settings, observation, scope)).find(
          (token) => token.id === tokenId,
        );
        const cooledUntil =
          scope.kind === 'model'
            ? cooled?.modelCooldowns?.[scope.family]?.until
            : cooled?.cooldownUntil;
        return {
          kind: 'cooled',
          tokenId,
          label: row.label,
          ...(cooledUntil === undefined ? {} : { cooldownUntil: cooledUntil }),
          ...(scope.kind === 'model' ? { modelFamily: scope.family } : {}),
          signal: decision.signal,
          why: decision.why,
        };
      }),

    recordTrialVerdict: (input: {
      tokenId: string;
      verdict: TokenCandidateVerdict;
      model?: string;
    }) => serial(() => recordTrialVerdictLocked(input)),

    reconsider: (input: {
      reason: TokenReconsiderReason;
      current?: { verdict: TokenCandidateVerdict; origin: TokenVerdictOrigin };
      model?: string;
    }) => serial(() => reconsiderLocked(input)),

    // 現役を読むところから記録・選び直しまでを1回の serial に入れる: 外で読むと、読んだ後に回転が割り込んで古い「現役かどうか」で動くため
    recordTrialSuccess: (input: { tokenId: string; model?: string }) =>
      serial(async () => {
        const activeRead = await readActiveOrUnreadable(stores.tokens);
        // 指名が読めないときは「現役ではない」側へ進む: 既に試し終えた鍵の記録なので、安全に倒せるため
        const active = activeRead.readable ? activeRead.active : null;
        if (active !== null && active.tokenId === input.tokenId) {
          return reconsiderLocked({
            reason: 'trial_succeeded',
            current: {
              verdict: { verdict: 'usable' },
              origin: {
                source: 'trial',
                observedBy: { tokenId: active.tokenId, generation: active.generation },
              },
            },
            ...(input.model === undefined ? {} : { model: input.model }),
          });
        }
        await recordTrialVerdictLocked({
          tokenId: input.tokenId,
          verdict: { verdict: 'usable' },
          ...(input.model === undefined ? {} : { model: input.model }),
        });
        return reconsiderLocked({ reason: 'trial_succeeded' });
      }),
  };

  // 以下の2本は serial の中から呼ぶ本体（serial は入れ子で待てないので、外の口と recordTrialSuccess が同じ本体を通す）
  async function recordTrialVerdictLocked(input: {
    tokenId: string;
    verdict: TokenCandidateVerdict;
    model?: string;
  }): Promise<'written' | 'unchanged' | 'missing'> {
    const tokens = await stores.tokens.list();
    const row = tokens.find((token) => token.id === input.tokenId);
    if (row === undefined) return 'missing' as const;
    const at = now().toISOString();
    const { verdict } = input;
    let mutate: (token: AgentToken) => AgentToken;
    if (verdict.verdict === 'usable') {
      // 試したモデルの系列の冷却だけを消す（markTokenUsable の family）: 他の系列の冷却を試しの成功で消すと、その系列で止まっている鍵が配り直されるため
      const family = modelFamilyOf(input.model);
      if (
        row.cooldownUntil === undefined &&
        row.lastRejectedAt === undefined &&
        (family === undefined || row.modelCooldowns?.[family] === undefined)
      ) {
        return 'unchanged' as const;
      }
      mutate = (token) => markTokenUsable(token, at, family === undefined ? {} : { family });
    } else if (verdict.verdict === 'unusable' && verdict.retryAt !== undefined) {
      const scope = limitScopeOf({
        noticeText: verdict.reason,
        ...(input.model === undefined ? {} : { model: input.model }),
      });
      const recordedUntil =
        scope.kind === 'model' ? row.modelCooldowns?.[scope.family]?.until : row.cooldownUntil;
      if (recordedUntil === verdict.retryAt) return 'unchanged' as const;
      // 設定が読めなくても書く: この分岐は resets を必ず運ぶので、冷却の期限は設定に依存しないため
      const settingsRead = await readSettingsOrUnreadable(stores.tokens);
      const retryAt = verdict.retryAt;
      const reason = verdict.reason;
      mutate = (token) =>
        markTokenUnusable(
          token,
          {
            at,
            message: reason,
            resets: { at: retryAt, source: 'quota_reset' },
            ...(settingsRead.readable
              ? { fallbackCooldownMs: settingsRead.settings.cooldownMs }
              : {}),
          },
          scope,
        );
    } else {
      return 'unchanged' as const;
    }
    const { wrote } = await patchToken(input.tokenId, mutate);
    return wrote ? ('written' as const) : ('unchanged' as const);
  }

  async function reconsiderLocked(input: {
    reason: TokenReconsiderReason;
    current?: { verdict: TokenCandidateVerdict; origin: TokenVerdictOrigin };
    model?: string;
  }): Promise<TokenRotationOutcome> {
    const { reason, current } = input;
    // 成功したモデルの系列。account_probe は model を載せないので、全体の欄だけ消して系列の冷却は残す
    const family = modelFamilyOf(input.model);
    const currentVerdict = current?.verdict;
    const [tokens, settingsRead, activeRead] = await Promise.all([
      stores.tokens.list(),
      readSettingsOrUnreadable(stores.tokens),
      readActiveOrUnreadable(stores.tokens),
    ]);
    const active = activeRead.readable ? activeRead.active : null;
    const activeUnreadableReason = activeRead.readable ? undefined : activeRead.reason;

    if (tokens.length === 0) return emptyPoolOutcome(reason);

    const currentId = active?.tokenId;
    const currentRow =
      currentId === undefined ? undefined : tokens.find((token) => token.id === currentId);

    if (currentId === undefined) {
      const unnominated = unnominatedDecision({ reason, settingsRead });
      if (unnominated.kind === 'ignored') return unnominated.outcome;
      const sweep = await sweepCandidates(
        tokens,
        [],
        unnominated.settings,
        wholeCooldownReadiness(),
      );
      return finishSweep({
        sweep,
        active: null,
        ...(activeUnreadableReason === undefined ? {} : { activeUnreadableReason }),
        signal: 'stranded' as const,
        reason,
        whyHead: 'まだ一度も指名していない',
      });
    }

    // 現役の行の値が同じ id のまま差し替わったら、新しい値を撒き直す: 現役が ready だと下の判定は「回す契機が無い」で終わり、
    // runner とクローンが前の鍵のまま次に枠へ当たるまで動くため。pool_changed でだけ見る（値が変わるのは PUT /tokens だけ）。
    // 撒いた値を覚えていて、その世代が現役の記録と一致するときだけ比べる（spreadMark の注釈）。
    // 世代を上げる: 前の鍵について走っている観測を stale として捨てさせるため
    const respreadTarget = respreadTargetOf({ reason, currentRow, spreadMark, active });
    if (
      respreadTarget !== undefined &&
      tokenAvailabilityFor(respreadTarget.currentRow, [], now().getTime()) === 'ready'
    ) {
      const placed = await nominateRow(
        respreadTarget.currentRow,
        respreadTarget.active,
        activeUnreadableReason,
      );
      return respreadOutcome({
        reason,
        currentRow: respreadTarget.currentRow,
        generation: placed.generation,
        spread: placed.spread,
      });
    }

    const stale = staleObservationOutcome({ reason, current, active });
    if (stale !== undefined) return stale;

    if (current !== undefined && current.verdict.verdict === 'usable' && currentRow !== undefined) {
      // hasRejection とは別に無条件で忘れる: 行に止まった記録が無い回でも記憶のほうは残っているため
      forgetRejections(currentRow.id);
      const availability = tokenAvailabilityAt(currentRow, now().getTime());
      const hasRejection =
        currentRow.lastRejectedAt !== undefined ||
        currentRow.cooldownUntil !== undefined ||
        (family !== undefined && currentRow.modelCooldowns?.[family] !== undefined);
      // disabled / invalidated には触らない: 人間の判断を通ったことを理由に覆すことになるため
      if (hasRejection && availability !== 'disabled' && availability !== 'invalidated') {
        // tokens をそのまま書き戻さない: 周の先頭で読んだ版は完了済みの PUT /tokens を踏み消すため
        const recoveredAt = now().toISOString();
        await patchToken(currentRow.id, (token) =>
          markTokenUsable(token, recoveredAt, family === undefined ? {} : { family }),
        );
        return recoveredOutcome({ reason, currentRow, source: current.origin.source });
      }
      return usableNoTriggerOutcome({ reason, currentRow, source: current.origin.source });
    }

    // current ではなく reason を見る: current を条件にすると、判定を落とした状態で契機だけが届いた場合に素通りするため
    // 試しの成功（origin が trial）も同じ扱い: 現役の鍵が通った記録で、選び直す判定ではないため
    if (reason === 'turn_succeeded' || current?.origin.source === 'trial') {
      return successNotReflectedOutcome({ reason, current });
    }

    let pool = tokens;
    let blockedByProbe = false;
    let probeUnusableUnrecorded: string | undefined;
    if (currentVerdict?.verdict === 'unusable' && currentRow !== undefined) {
      const resets =
        currentVerdict.retryAt === undefined
          ? undefined
          : { at: currentVerdict.retryAt, source: 'quota_reset' as const };
      // 既定値へすり替えない: 設定が読めず resets も無ければ書かない
      if (resets !== undefined || settingsRead.readable) {
        const at = now().toISOString();
        const reason = currentVerdict.reason;
        const fallbackCooldownMs = settingsRead.readable
          ? settingsRead.settings.cooldownMs
          : undefined;
        // tokens をそのまま書き戻さない: 周の先頭で読んだ版は完了済みの PUT /tokens を踏み消すため
        pool = (
          await patchToken(currentRow.id, (token) =>
            markTokenUnusable(token, {
              at,
              message: reason,
              ...(resets === undefined ? {} : { resets }),
              ...(fallbackCooldownMs === undefined ? {} : { fallbackCooldownMs }),
            }),
          )
        ).tokens;
        blockedByProbe = true;
      } else {
        probeUnusableUnrecorded = currentVerdict.reason;
      }
    }

    const row = pool.find((token) => token.id === currentId);
    // 「現役が通らないか」は全体の冷却だけで見る: 系列だけ冷えた現役を、毎目盛り回そうとしない・exhausted にしない
    // （他の系列で走っている manager・作業者を巻き添えにしないため。系列だけの上限で回すかは observe が決める）
    // 時刻は1度だけ読む（以下の reopened の判定も同じ時刻で見る）
    const checkedAt = row === undefined ? undefined : now().getTime();
    const availability =
      row === undefined || checkedAt === undefined
        ? 'dangling'
        : tokenAvailabilityFor(row, [], checkedAt);

    if (availability === 'ready') {
      // reopened の判定より前に置く: 後ろだと明けた合図を出して返り、probe で通らないと観測した事実が消えるため
      if (probeUnusableUnrecorded !== undefined && !settingsRead.readable) {
        return probeUnusableUnrecordedOutcome({
          reason,
          row,
          currentId,
          probeUnusableUnrecorded,
          settingsReason: settingsRead.reason,
        });
      }
      // rotateOn: 'off' でも出す: あれは勝手に鍵を移すなであって、止まったままにしておけではないため
      // 全体と系列の期限のうち最後のものを合図の鍵にする（tokenCoolingUntil。過ぎた期限は掃除していないので最後の期限が残っている）: 系列だけ冷えていた現役も、明けたら層を起こすため
      const lastCooldownUntil = row === undefined ? undefined : tokenCoolingUntil(row);
      // 系列の冷却がまだ生きているあいだは出さない: 明けたのは全体だけで、止まっていたクローンを起こしても通らないため
      if (
        row !== undefined &&
        lastCooldownUntil !== undefined &&
        checkedAt !== undefined &&
        tokenAvailabilityAt(row, checkedAt) === 'ready' &&
        announcedReopen.get(row.id) !== lastCooldownUntil
      ) {
        announcedReopen.set(row.id, lastCooldownUntil);
        return reopenedOutcome({ reason, row, cooldownUntil: lastCooldownUntil });
      }
      return readyNoTriggerOutcome({ reason, row, currentId });
    }

    const stranded = strandedWhyOf({
      availability,
      currentId,
      row,
      blockedByProbe,
      currentVerdict,
    });

    const strandedDecision = strandedDecisionOf({ reason, stranded, settingsRead });
    if (strandedDecision.kind === 'ignored') return strandedDecision.outcome;

    const sweep = await sweepCandidates(
      pool,
      [currentId],
      strandedDecision.settings,
      wholeCooldownReadiness(),
    );
    return finishSweep({
      sweep,
      active,
      // 指名が無いときに fromTokenId を名乗らない: 回したことのない鍵から回ったことになるため
      ...(active === null ? {} : { outgoingId: active.tokenId }),
      signal: 'stranded' as const,
      reason,
      whyHead: stranded,
    });
  }
}

// 成功だけを数えて 2/3 と書かない: どれが落ちたのかが読めなくなるため
function describeSpread(results: readonly TokenSpreadResult[]): string {
  if (results.length === 0) return '撒いた先: 無し';
  const failed = results.filter((result) => !result.ok);
  const ok = results.filter((result) => result.ok).map((result) => result.target);
  const parts: string[] = [];
  if (ok.length > 0) parts.push(`置けた: ${ok.join(', ')}`);
  for (const result of failed) {
    if (result.selfHealing === true) {
      parts.push(
        `**相手が居ないだけ: ${result.target}**（${result.error ?? '理由不明'}。自己修復する）`,
      );
      continue;
    }
    parts.push(`**置けなかった: ${result.target}**（${result.error ?? '理由不明'}）`);
  }
  return parts.join(' / ');
}

// 件数で上限を切らない: 越えた先が丸ごと見えなくなるため
function isThinnedMilestone(count: number): boolean {
  if (count === 1) return true;
  if (count < 10) return false;
  // 浮動小数の対数を使わない: Math.log10(1000) が 2.9999… になる器が在り、桁が上がった回だけ静かに出なくなるため
  for (let milestone = 10; milestone <= count; milestone *= 10) {
    if (milestone === count) return true;
  }
  return false;
}

export function describeCooldownSource(source: CooldownSource | undefined): string {
  switch (source) {
    case 'quota_reset':
      return '。出所は枠の resetsAt（権威ある値）';
    case 'overage_reset':
      return '。出所は課金枠の overageResetsAt（権威ある値。枠そのものではない）';
    case 'notice_text':
      return '。**出所は上限の文言に書かれていた時刻（推測。ただし既定よりは良い）**';
    case 'default':
      return '。**出所は設定の既定（ただの推測である）**';
    // 無いときは default として書かない: 推測だと観測したという嘘になるため。型の網羅性とは別に、実行時の倒れ先が要る
    default:
      return '';
  }
}

export function describeTokenRotation(
  outcome: TokenRotationOutcome,
  observed?: { noticeText?: string },
): string | null {
  const tail = observed?.noticeText === undefined ? '' : `\n当たった文言: ${observed.noticeText}`;

  if (outcome.kind === 'ignored') {
    if (outcome.freshness === 'stale') {
      const run = outcome.staleRun;
      // 数を 1 で埋めない: 初出が捏造されるため
      if (run === undefined || !isThinnedMilestone(run)) return null;
      return (
        `認証トークン: 回さなかった（${outcome.signal}）。${outcome.why}。` +
        `いまの現役に対して${String(run)}件目である（**捨てた側の計器**。` +
        '初出と10の冪だけ出しているので、これは連番ではない)' +
        tail
      );
    }
    // 回復は signal: 'none' でも出す: 出ないと日誌に止まったしか残らず、いつ開いたかを後から言えないため
    if (outcome.recovered !== undefined) {
      return (
        `認証トークン: **止まっていた現役が、また通ることを観測できた**` +
        `（id ${outcome.recovered.tokenId} / 「${outcome.recovered.label}」）。${outcome.why}\n` +
        '**回してはいない** — 鍵は1文字も変わっていない。消したのは止まった記録だけである' +
        tail
      );
    }
    if (outcome.reopened !== undefined) {
      return (
        `認証トークン: **現役の冷却が明けた**` +
        `（id ${outcome.reopened.tokenId} / 「${outcome.reopened.label}」。期限 ${outcome.reopened.cooldownUntil}）。${outcome.why}\n` +
        '**通ることを観測したわけではない** — 記録した期限を過ぎたので、止まっていた層を起こすだけである' +
        tail
      );
    }
    if (outcome.signal === 'none') return null;
    return `認証トークン: 回さなかった（${outcome.signal}）。${outcome.why}${tail}`;
  }

  if (outcome.kind === 'exhausted') {
    // 打ち切ったときに戻る見込みが1本も無いと言わない: まだ試していない候補が在るのに1本も無いと言うことになるため
    const earliest =
      outcome.stoppedBy === 'budget'
        ? '**まだ試していない候補が残っている**（戻る見込みは測っていない）'
        : outcome.earliest === undefined
          ? '**戻る見込みの立っている候補が1本も無い**'
          : outcome.current !== undefined
            ? // 候補を全体の最速として書かない: 現役のほうが早いのに候補が最速に読めるため
              `いちばん早く戻るのは現役の「${outcome.current.label}」（${new Date(outcome.current.cooldownUntil).toISOString()}${describeCooldownSource(outcome.current.cooldownSource)}）`
            : `いちばん早く戻るのは「${outcome.earliest.label}」（${new Date(outcome.earliest.cooldownUntil).toISOString()}${describeCooldownSource(outcome.earliest.cooldownSource)}）`;
    return `認証トークン: **回せなかった**（${outcome.signal}）。${outcome.why}。${earliest}${tail}`;
  }

  const from = outcome.fromTokenId === undefined ? '（指名なし）' : outcome.fromTokenId;

  if (outcome.kind === 'parked') {
    return (
      `認証トークン: **いま通る鍵は無い。いちばん早く戻る鍵を撒いて待つ**` +
      `（${outcome.signal} / 世代 ${String(outcome.generation)}）。` +
      `${from} → 「${outcome.label}」（id ${outcome.tokenId}）。${outcome.why}\n` +
      `${describeSpread(outcome.spread)}\n` +
      // 出所は時刻の直後ではなく文の後ろへ置く: 時刻と「まで通らない」の間に差し込むと読める文でなくなるため
      `**⚠️ この鍵は ${new Date(outcome.cooldownUntil).toISOString()} まで通らない** — ` +
      'それまでのターンは失敗する。撒いてあるのは「開いた瞬間にそのまま通る」ため' +
      `である（回し手をもう一度通らずに復帰する）` +
      `${describeCooldownSource(outcome.cooldownSource)}${tail}`
    );
  }

  return (
    `認証トークン: **回した**（${outcome.signal} / 世代 ${String(outcome.generation)}）。` +
    `${from} → 「${outcome.toLabel}」（id ${outcome.toTokenId}）。${outcome.why}\n` +
    `${describeSpread(outcome.spread)}\n` +
    '**⚠️ 撒いたのであって、回ったのではない** — 走行中のセッションには届かない。' +
    `回ったことの証拠は次のターンが成功することだけである${tail}`
  );
}

// none は出さない: 既定の構成では毎回の起動で出て、意味のある行が埋もれるため
export function describeTokenRestore(outcome: TokenRestoreOutcome): string | null {
  if (outcome.kind === 'none') return null;
  if (outcome.kind === 'restored') {
    return (
      `認証トークン: 起動時に現役を撒き直した（世代 ${String(outcome.generation)}、増やしていない）。` +
      `「${outcome.label}」（id ${outcome.tokenId}）${outcome.cooling ? '。**冷却中である**' : ''}\n` +
      describeSpread(outcome.spread)
    );
  }
  return `認証トークン: 起動時に撒き直せなかった。${outcome.why}`;
}

// JournalEntryInput をそのまま返さない: 全種別の union だと呼ぶ側が entry.text を読めず、文言を自分で組み直して日誌と stderr で言い方が分かれるため
export type TokenRotationEntry = Extract<JournalEntryInput, { type: 'token_rotation' }>;

// 出す・出さないの判定を書き直さない: stderr には出るのに日誌には出ない食い違いが静かに生まれるため
export function tokenRotationEntry(
  outcome: TokenRotationOutcome,
  observed?: { noticeText?: string },
): TokenRotationEntry | null {
  const text = describeTokenRotation(outcome, observed);
  if (text === null) return null;
  const common = {
    type: 'token_rotation' as const,
    signal: outcome.signal,
    // freshness を unknown で埋めない: 身元を運べない観測が届いたという別の事実になるため
    ...(outcome.freshness === undefined ? {} : { freshness: outcome.freshness }),
    ...(outcome.reason === undefined ? {} : { reason: outcome.reason }),
    ...(observed?.noticeText === undefined ? {} : { noticeText: observed.noticeText }),
    text,
  };
  if (outcome.kind === 'rotated') {
    return {
      ...common,
      event: 'rotated',
      tokenId: outcome.toTokenId,
      label: outcome.toLabel,
      ...(outcome.fromTokenId === undefined ? {} : { fromTokenId: outcome.fromTokenId }),
      generation: outcome.generation,
    };
  }
  if (outcome.kind === 'parked') {
    return {
      ...common,
      event: 'parked',
      tokenId: outcome.tokenId,
      label: outcome.label,
      ...(outcome.fromTokenId === undefined ? {} : { fromTokenId: outcome.fromTokenId }),
      generation: outcome.generation,
      earliestAt: new Date(outcome.cooldownUntil).toISOString(),
      ...(outcome.cooldownSource === undefined ? {} : { cooldownSource: outcome.cooldownSource }),
    };
  }
  if (outcome.kind === 'exhausted') {
    return {
      ...common,
      // 打ち切りを exhausted と名乗らせない: 打ち切った回は候補がまだ残っているため
      event: outcome.stoppedBy === 'budget' ? 'sweep_stopped' : 'exhausted',
      ...(outcome.earliest === undefined
        ? {}
        : {
            tokenId: outcome.earliest.tokenId,
            label: outcome.earliest.label,
            earliestAt: new Date(outcome.earliest.cooldownUntil).toISOString(),
            ...(outcome.earliest.cooldownSource === undefined
              ? {}
              : { cooldownSource: outcome.earliest.cooldownSource }),
          }),
    };
  }
  if (outcome.kind === 'ignored' && outcome.recovered !== undefined) {
    // not_rotated へ潰さない: 止まった側と対になる唯一の行なので、絞って引ける形で残すため
    return {
      ...common,
      event: 'recovered',
      tokenId: outcome.recovered.tokenId,
      label: outcome.recovered.label,
      recoveredSource: outcome.recovered.source,
    };
  }
  if (outcome.kind === 'ignored' && outcome.reopened !== undefined) {
    // recovered へも not_rotated へも潰さない・recoveredSource は付けない: 観測していない成功が観測として残り、層を起こした回が何もしなかった中へ消えるため
    return {
      ...common,
      event: 'reopened',
      tokenId: outcome.reopened.tokenId,
      label: outcome.reopened.label,
    };
  }
  return {
    ...common,
    event: 'not_rotated',
    ...(outcome.kind === 'ignored' && outcome.modelFamily !== undefined
      ? { modelFamily: outcome.modelFamily }
      : {}),
  };
}

export function tokenRestoreEntry(outcome: TokenRestoreOutcome): TokenRotationEntry | null {
  const text = describeTokenRestore(outcome);
  if (text === null) return null;
  if (outcome.kind === 'restored') {
    return {
      type: 'token_rotation',
      event: 'restored',
      tokenId: outcome.tokenId,
      label: outcome.label,
      generation: outcome.generation,
      text,
    };
  }
  return {
    type: 'token_rotation',
    event: 'restore_failed',
    ...('tokenId' in outcome ? { tokenId: outcome.tokenId } : {}),
    ...('label' in outcome ? { label: outcome.label } : {}),
    text,
  };
}
