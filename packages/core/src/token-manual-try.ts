import { redactErrorText } from './denial-input-head.js';
import { reasonOf } from './dropped-record.js';
import type { TokenCandidateVerdict } from './token-candidate.js';
import type { ModelFamily } from './token-model-scope.js';
import {
  credentialOf,
  tokenAvailabilityAt,
  tokenAvailabilityFor,
  type AgentToken,
} from './token-pool.js';
import type { TokenRotationOutcome, TokenRotator } from './token-rotator.js';
import { trialModelsOf, type TokenTrialModel, type TokenTrialPort } from './token-trial.js';

// 自動の試しの 30 分（`TOKEN_TRIAL_INTERVAL_MS`）より短くする: 人間が待っている操作なので。5 分より短くしない: 連打が1回ごとに本物のターンを1本焼くため。
export const MANUAL_TOKEN_TRY_MIN_INTERVAL_MS = 5 * 60 * 1000;

export type ManualTokenTryRefusal = 'disabled' | 'invalidated' | 'no_value';

// 系列ごとの結果。`kind` は全体の結果と同じ3値
export interface ManualTokenTryModelResult {
  family?: ModelFamily;
  model: string;
  kind: 'passed' | 'rejected' | 'undecidable';
  reason?: string;
  cooldownCleared?: boolean;
  cooldownKept?: boolean;
}

// `models` は試したモデルが分かるときだけ載る（試しの口がモデルを持たない構成では無い）
interface ManualTokenTryModels {
  models?: ManualTokenTryModelResult[];
}

export type ManualTokenTryResult =
  | { kind: 'not_found' }
  | { kind: 'not_tryable'; cause: ManualTokenTryRefusal }
  | { kind: 'too_soon'; retryAfterSeconds: number }
  | ({
      kind: 'passed';
      // 通ったことと冷却を解いたことは別: 冷却中でない鍵は通っても何も書かない
      cooldownCleared: boolean;
      outcome?: TokenRotationOutcome;
    } & ManualTokenTryModels)
  | ({ kind: 'rejected'; reason: string; cooldownKept: boolean } & ManualTokenTryModels)
  | ({ kind: 'undecidable'; reason: string } & ManualTokenTryModels);

export interface ManualTokenTry {
  try(tokenId: string): Promise<ManualTokenTryResult>;
}

interface ManualTokenTryOptions {
  listTokens: () => Promise<readonly AgentToken[]>;
  trial: TokenTrialPort;
  recordTrialVerdict: TokenRotator['recordTrialVerdict'];
  recordTrialSuccess: TokenRotator['recordTrialSuccess'];
  onOutcome: (outcome: TokenRotationOutcome) => Promise<void>;
  now?: () => number;
  minIntervalMs?: number;
}

function refusalOf(token: AgentToken, at: number): ManualTokenTryRefusal | undefined {
  const availability = tokenAvailabilityAt(token, at);
  if (availability === 'disabled' || availability === 'invalidated') return availability;
  if (token.value === undefined || token.value.length === 0) return 'no_value';
  return undefined;
}

export function createManualTokenTry(options: ManualTokenTryOptions): ManualTokenTry {
  const now = options.now ?? (() => Date.now());
  const minIntervalMs = options.minIntervalMs ?? MANUAL_TOKEN_TRY_MIN_INTERVAL_MS;

  // 自動の試しの `lastTriedAt`（`startTokenTrialWatch` の中）と共有しない・書き換えない: 手動の試しで自動の試しが後ろへずれると、人間が確かめた鍵ほど自動の再確認が遅れ、既存の見回りを妨げるため。
  // 試しの前に書く: 走っている最中の同じ鍵への2本目も間隔内として断られ、同時に重ならないため。断った回・試せなかった回は書かない: ターンを使っていないため。
  const lastManualTryAt = new Map<string, number>();

  // 冷却中かどうかは系列ごとに、試す前の鍵の行で見る: 先に通った系列が全体の冷却を消した後で、別の系列の拒否を「冷却中でない」と捨てないため。
  // 系列が分からない試し（モデルが無い・系列の語が無い）は、どの冷却でも冷却中と読む（今までの「鍵まるごと」の見方）
  function isCooling(before: AgentToken, entry: TokenTrialModel, at: number): boolean {
    return entry.family === undefined
      ? tokenAvailabilityAt(before, at) === 'cooling'
      : tokenAvailabilityFor(before, [entry.family], at) === 'cooling';
  }

  async function settle(
    before: AgentToken,
    entry: TokenTrialModel,
    verdict: TokenCandidateVerdict,
    at: number,
  ): Promise<{ result: ManualTokenTryModelResult; outcome?: TokenRotationOutcome }> {
    // 冷却中の系列だけ回し手へ渡す: 冷却中でない系列の試しが回し手へ入ると、通っても選び直し（reconsider）が走り、「確認として返すだけ」にならないため
    const cooling = isCooling(before, entry, at);
    const identity = {
      ...(entry.family === undefined ? {} : { family: entry.family }),
      model: entry.model ?? '',
    };
    const modelField = entry.model === undefined ? {} : { model: entry.model };
    if (verdict.verdict === 'usable') {
      if (!cooling) return { result: { ...identity, kind: 'passed', cooldownCleared: false } };
      const outcome = await options.recordTrialSuccess({ tokenId: before.id, ...modelField });
      await options.onOutcome(outcome);
      return { result: { ...identity, kind: 'passed', cooldownCleared: true }, outcome };
    }
    if (verdict.verdict === 'unusable') {
      // 冷却中でない系列の拒否を `recordTrialVerdict` へ渡さない: retryAt 付きだと冷却を書き、確認として返すだけの約束が破れるため
      if (cooling) {
        await options.recordTrialVerdict({ tokenId: before.id, verdict, ...modelField });
      }
      return {
        result: { ...identity, kind: 'rejected', reason: verdict.reason, cooldownKept: cooling },
      };
    }
    return { result: { ...identity, kind: 'undecidable', reason: verdict.reason } };
  }

  return {
    async try(tokenId) {
      const at = now();
      const token = (await options.listTokens()).find((row) => row.id === tokenId);
      if (token === undefined) return { kind: 'not_found' };
      const refusal = refusalOf(token, at);
      if (refusal !== undefined) return { kind: 'not_tryable', cause: refusal };

      const last = lastManualTryAt.get(tokenId);
      if (last !== undefined && at - last < minIntervalMs) {
        return {
          kind: 'too_soon',
          retryAfterSeconds: Math.ceil((minIntervalMs - (at - last)) / 1000),
        };
      }
      lastManualTryAt.set(tokenId, at);

      const credential = credentialOf(token);
      // 理由は必ず値を伏せてから返す: 試しの理由も投げられた文面も、応答・日誌・画面へそのまま出るため
      const scrub = (text: string): string =>
        redactErrorText(text, process.env, [credential.value]);

      const results: ManualTokenTryModelResult[] = [];
      let lastOutcome: TokenRotationOutcome | undefined;
      const entries = await trialModelsOf(options.trial);
      for (const entry of entries) {
        let verdict: TokenCandidateVerdict;
        try {
          const target = { id: token.id, ...credential };
          verdict = await (entry.model === undefined
            ? options.trial.trial(target)
            : options.trial.trial(target, { model: entry.model }));
        } catch (error) {
          verdict = { verdict: 'undecidable', reason: reasonOf(error) };
        }
        if (verdict.verdict !== 'usable') verdict = { ...verdict, reason: scrub(verdict.reason) };
        const settled = await settle(token, entry, verdict, at);
        results.push(settled.result);
        if (settled.outcome !== undefined) lastOutcome = settled.outcome;
      }
      // モデルが分からない試しは `models` を載せない（モデルの欄に空文字を載せて「モデル名」と読ませないため）
      const withModels = entries.every((entry) => entry.model !== undefined);
      return summarize(results, lastOutcome, withModels);
    },
  };
}

function summarize(
  results: readonly ManualTokenTryModelResult[],
  outcome: TokenRotationOutcome | undefined,
  withModels: boolean,
): ManualTokenTryResult {
  const models = withModels ? { models: [...results] } : {};
  const passed = results.filter((one) => one.kind === 'passed');
  if (passed.length > 0) {
    return {
      kind: 'passed',
      cooldownCleared: passed.some((one) => one.cooldownCleared === true),
      ...(outcome === undefined ? {} : { outcome }),
      ...models,
    };
  }
  const rejected = results.find((one) => one.kind === 'rejected');
  if (rejected !== undefined) {
    return {
      kind: 'rejected',
      reason: rejected.reason ?? '',
      cooldownKept: results.some((one) => one.cooldownKept === true),
      ...models,
    };
  }
  return { kind: 'undecidable', reason: results[0]?.reason ?? '', ...models };
}
