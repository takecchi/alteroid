import type { SDKRateLimitInfo } from '@anthropic-ai/claude-agent-sdk';
import { z } from 'zod';

import type { RateLimitFacts } from './usage-limits.js';

export const modelFamilySchema = z.enum(['fable', 'opus', 'sonnet', 'haiku']);
export type ModelFamily = z.infer<typeof modelFamilySchema>;

// 4つの語を順に見る: 別名（`opus`）も完全な id（`claude-sonnet-5-5[1m]`）も、系列の語を1つだけ含むため
export function modelFamilyOf(model: string | undefined): ModelFamily | undefined {
  if (model === undefined) return undefined;
  const lower = model.toLowerCase();
  return modelFamilySchema.options.find((family) => lower.includes(family));
}

// 系列の重なりは先に出た1つに畳む。系列が分からないモデル文字列は落とさず、文字列そのもので1件に畳む（落とすと、使われているモデルが試されない）
export function foldModelsByFamily(models: readonly string[]): string[] {
  const seen = new Set<string>();
  const kept: string[] = [];
  for (const model of models) {
    const key = modelFamilyOf(model) ?? `model:${model}`;
    if (seen.has(key)) continue;
    seen.add(key);
    kept.push(model);
  }
  return kept;
}

export type LimitScope =
  | { kind: 'global' }
  | {
      kind: 'model';
      family: ModelFamily;
      basis: 'rate_limit_type' | 'notice_text' | 'session_model';
    };

const GLOBAL_SCOPE: LimitScope = { kind: 'global' };

const NOTICE_FAMILY_PATTERNS = [
  /(?:hit|reached) your (Fable|Opus|Sonnet|Haiku) limit/i,
  /used your included (Fable|Opus|Sonnet|Haiku) usage/i,
];

// `weekly limit` / `5-hour limit` / `session limit` は系列の語を持たないので、ここでは系列なしになる
function familyFromNoticeText(text: string | undefined): ModelFamily | undefined {
  if (text === undefined) return undefined;
  for (const pattern of NOTICE_FAMILY_PATTERNS) {
    const word = pattern.exec(text)?.[1];
    if (word !== undefined) return modelFamilyOf(word);
  }
  return undefined;
}

// SDK が rateLimitType を足したら typecheck で落とす（`usage-limits.ts` の LIMIT_RECOVERY_BY_ASSISTANT_ERROR と同じ作り）。実行時に知らない語が来たら規則4→5へ落ちる。
// seven_day_overage_included を系列に決め打たない（Why not）: CLI 本体の文字列（`You've used your included Fable usage for this week`・`overage-included models allowlist`）と
// `rate_limits.model_scoped` の doc（`e.g. 'Fable'`）からの推論で、仕様では確かめていない。だから観測したセッションのモデルに寄せる
const SCOPE_BY_RATE_LIMIT_TYPE: Record<
  NonNullable<SDKRateLimitInfo['rateLimitType']>,
  'global' | ModelFamily | 'session_model'
> = {
  five_hour: 'global',
  seven_day: 'global',
  overage: 'global',
  seven_day_opus: 'opus',
  seven_day_sonnet: 'sonnet',
  seven_day_overage_included: 'session_model',
};

function scopeTableEntry(kind: string): 'global' | ModelFamily | 'session_model' | undefined {
  return Object.prototype.hasOwnProperty.call(SCOPE_BY_RATE_LIMIT_TYPE, kind)
    ? SCOPE_BY_RATE_LIMIT_TYPE[kind as keyof typeof SCOPE_BY_RATE_LIMIT_TYPE]
    : undefined;
}

/**
 * 上限が鍵まるごとか、モデルの系列だけかを見分ける。見分けられないときは鍵まるごと（安全側）。
 * 構造化された種別（`facts.kind`）を文言より先に見る: 文言に系列の名前があっても、全体の枠の種別なら全体が勝つ。
 */
export function limitScopeOf(input: {
  facts?: RateLimitFacts;
  noticeText?: string;
  model?: string;
}): LimitScope {
  const kind = input.facts?.kind;
  const entry = kind === undefined ? undefined : scopeTableEntry(kind);
  if (entry === 'global') return GLOBAL_SCOPE;
  if (entry !== undefined && entry !== 'session_model') {
    return { kind: 'model', family: entry, basis: 'rate_limit_type' };
  }
  const fromText = familyFromNoticeText(input.noticeText);
  if (fromText !== undefined) return { kind: 'model', family: fromText, basis: 'notice_text' };
  if (entry === 'session_model') {
    const fromSession = modelFamilyOf(input.model);
    return fromSession === undefined
      ? GLOBAL_SCOPE
      : { kind: 'model', family: fromSession, basis: 'session_model' };
  }
  return GLOBAL_SCOPE;
}
