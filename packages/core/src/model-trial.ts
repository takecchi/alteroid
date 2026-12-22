import type { SDKMessage } from '@anthropic-ai/claude-agent-sdk';

import {
  assistantFailureOf,
  isQuotaFailure,
  resultFailureOf,
  type SdkFailure,
} from './sdk-failure.js';
import { modelFamilySchema } from './token-model-scope.js';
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

// `[1m]` のような接尾辞は別名にも完全な id にも付く。比べるのは接尾辞を除いた部分
function withoutSuffix(model: string): string {
  return model.replace(/\[[^\]]*\]$/, '').trim();
}

// 別名（`opus` など）は SDK が版へ解決するので、返ってきた id と文字列では比べない。完全な id だけを比べる
function isFullModelId(model: string): boolean {
  const base = withoutSuffix(model).toLowerCase();
  return !(modelFamilySchema.options as readonly string[]).includes(base);
}

// 前方一致にしない: `claude-opus-5-5` を頼んで `claude-opus-5` が答えても一致に見え、版の取り違えを見逃すため
const DATE_SUFFIX = /^-\d{8}$/;

function sameOrDated(longer: string, base: string): boolean {
  return (
    longer === base || (longer.startsWith(base) && DATE_SUFFIX.test(longer.slice(base.length)))
  );
}

/**
 * 指定した id が、SDK の報告した実際のモデルと食い違っていないか。日付の接尾辞（`claude-opus-5-5-20260101`）と `[1m]` だけは食い違いに数えない。
 * 食い違うのは、指定が黙って別のモデルに置き換わった疑い。
 */
export function reportedModelMismatch(requested: string, reported: string): boolean {
  if (!isFullModelId(requested)) return false;
  const want = withoutSuffix(requested).toLowerCase();
  const got = withoutSuffix(reported).toLowerCase();
  return !(sameOrDated(got, want) || sameOrDated(want, got));
}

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
