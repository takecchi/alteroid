import type { SDKMessage } from '@anthropic-ai/claude-agent-sdk';

import {
  assistantFailureOf,
  isQuotaFailure,
  resultFailureOf,
  type SdkFailure,
} from './sdk-failure.js';
import { reportedModelMismatch } from './model-match.js';
import type { TokenCandidateVerdict } from './token-candidate.js';
import { runTokenTrial, type RunTokenTrialOptions, type TokenTrialQuery } from './token-trial.js';

/**
 * モデルの指定を保存する前の確認の結果。
 * - `ok`: 指定のモデルで本物の1ターンが答えた
 * - `not_found`: SDK が「そのモデルは無い・使えない」（`model_not_found`）と報告した
 * - `limited`: そのモデルの枠が無い（利用上限）
 * - `unverified`: 試せなかった・判定できなかった。**通ったとは言わない**（保存するには人間の `force` が要る）
 */
export type ModelTrialResult =
  | { kind: 'ok'; reportedModel?: string }
  | { kind: 'not_found'; reason: string }
  | { kind: 'limited'; reason: string }
  | { kind: 'unverified'; reason: string };

interface ObservedTurn {
  failures: SdkFailure[];
  reportedModel?: string;
}

// 文言で判定しない（`sdk-failure.ts` と同じ）。構造化された `code` / `status` と、init が運ぶ実際のモデル id だけを見る
function observe(message: SDKMessage, into: ObservedTurn): void {
  const candidate = message as {
    type?: unknown;
    subtype?: unknown;
    model?: unknown;
    error?: unknown;
  };
  if (candidate.type === 'system' && candidate.subtype === 'init') {
    if (typeof candidate.model === 'string' && candidate.model.length > 0) {
      into.reportedModel = candidate.model;
    }
    return;
  }
  if (candidate.type === 'assistant') {
    const failure = assistantFailureOf(candidate.error, '');
    if (failure !== undefined) into.failures.push(failure);
    return;
  }
  if (candidate.type === 'result') {
    const failure = resultFailureOf(message);
    if (failure !== undefined) into.failures.push(failure);
  }
}

async function* observed(
  source: AsyncIterable<SDKMessage>,
  into: ObservedTurn,
): AsyncGenerator<SDKMessage> {
  for await (const message of source) {
    observe(message, into);
    yield message;
  }
}

// 比べ方は表示側と共有する（`model-match.ts`）。ここへ書き直さない
export { reportedModelMismatch };

export function classifyModelTrial(input: {
  requested: string;
  verdict: TokenCandidateVerdict;
  failures: readonly SdkFailure[];
  reportedModel?: string;
}): ModelTrialResult {
  const { requested, verdict, failures, reportedModel } = input;
  if (verdict.verdict === 'usable') {
    if (reportedModel !== undefined && reportedModelMismatch(requested, reportedModel)) {
      return {
        kind: 'unverified',
        reason: `答えたが、指定（${requested}）と SDK が報告した実際のモデル（${reportedModel}）が食い違う`,
      };
    }
    return reportedModel === undefined ? { kind: 'ok' } : { kind: 'ok', reportedModel };
  }
  // 404 だけでは not_found にしない: 接続先の経路の誤りも 404 になりうる。not_found は強制でも保存できないので、SDK が名指しした `model_not_found` だけを根拠にする
  if (failures.some((failure) => failure.code === 'model_not_found')) {
    return {
      kind: 'not_found',
      reason: `SDK が「${requested} は存在しない、または使えない」（model_not_found）と報告した`,
    };
  }
  if (verdict.verdict === 'unusable') return { kind: 'limited', reason: verdict.reason };
  if (failures.some((failure) => isQuotaFailure(failure))) {
    return {
      kind: 'limited',
      reason: `枠が無い（${failures.map((failure) => failure.code).join(', ')}）`,
    };
  }
  return { kind: 'unverified', reason: verdict.reason };
}

/**
 * 指定のモデルで、本物の1ターン（`runTokenTrial`）を1回走らせて結果を分ける。黙って別のモデルへ倒さない:
 * 結果は4つのどれかで返り、`ok` 以外は呼び出し側が保存を止める。
 */
export async function runModelTrial(
  queryFn: TokenTrialQuery,
  options: RunTokenTrialOptions,
): Promise<ModelTrialResult> {
  const into: ObservedTurn = { failures: [] };
  const verdict = await runTokenTrial((params) => observed(queryFn(params), into), options);
  return classifyModelTrial({
    requested: options.model,
    verdict,
    failures: into.failures,
    ...(into.reportedModel === undefined ? {} : { reportedModel: into.reportedModel }),
  });
}
