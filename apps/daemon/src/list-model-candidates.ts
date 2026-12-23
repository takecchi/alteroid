import Anthropic from '@anthropic-ai/sdk';
import {
  collectModelCandidates,
  describeProbeError,
  modelCandidatesFromUsage,
  readModelCandidates,
  usageDate,
  type ModelCandidatesRead,
  type ModelSourceRead,
  type UsageProbeQuery,
  type UsageStore,
} from '@alteroid/core';

const MODELS_API_TIMEOUT_MS = 15_000;
const MODELS_API_PAGE_SIZE = 1000;
// 同梱の Claude Code が OAuth の鍵で API を叩くときに名乗るのと同じ beta
const OAUTH_BETA = 'oauth-2025-04-20';

// 全期間を読まない: 台帳は日ごと・委譲ごとの行で大きく、古い記録ほど提供が終わったモデルを含むため
const LEDGER_WINDOW_DAYS = 90;
const DAY_MS = 24 * 60 * 60 * 1000;

/** Models API（`GET /v1/models`）の一覧。SDK の一覧に出ない前の版も、使える間はここに載る。推論は走らない。 */
export async function readModelsApi(options: {
  token: string;
  fetch?: typeof globalThis.fetch;
}): Promise<ModelSourceRead> {
  try {
    // 鍵を明示し、`apiKey` は null にする: 省くと器の `ANTHROPIC_API_KEY` も送られ、保存前の確認と違う鍵の一覧になる。
    // 接続先は渡さない（`ANTHROPIC_BASE_URL` に従う）: 保存前の確認（`buildTrialEnv`）と同じ相手に聞くため
    const client = new Anthropic({
      authToken: options.token,
      apiKey: null,
      defaultHeaders: { 'anthropic-beta': OAUTH_BETA },
      timeout: MODELS_API_TIMEOUT_MS,
      maxRetries: 0,
      ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
    });
    const page = await client.models.list({ limit: MODELS_API_PAGE_SIZE });
    // 型は配列だが、中継は違う形を返しうる
    const rows: unknown = page.data;
    if (!Array.isArray(rows)) {
      return { state: 'unavailable', reason: 'Models API が返した一覧の形が読めない' };
    }
    const models = page.data
      .filter((row) => typeof row.id === 'string' && row.id !== '')
      .map((row) => ({
        id: row.id,
        sources: ['models_api' as const],
        ...(typeof row.display_name === 'string' ? { displayName: row.display_name } : {}),
      }));
    return models.length === 0
      ? { state: 'unavailable', reason: 'Models API がモデルを1つも返さなかった' }
      : { state: 'ok', models };
  } catch (error) {
    return {
      state: 'unavailable',
      reason: describeProbeError(error, { CLAUDE_CODE_OAUTH_TOKEN: options.token }),
    };
  }
}

export function listModelCandidates(options: {
  query: UsageProbeQuery;
  token: string;
  cwd: string;
  usage: Pick<UsageStore, 'aggregate'>;
  withheldEnvKeys?: readonly string[];
  fetch?: typeof globalThis.fetch;
  now?: Date;
}): Promise<ModelCandidatesRead> {
  const { query, token, cwd, usage, withheldEnvKeys } = options;
  const since = new Date((options.now ?? new Date()).getTime() - LEDGER_WINDOW_DAYS * DAY_MS);
  return collectModelCandidates({
    sdk: () =>
      readModelCandidates(query, {
        token,
        cwd,
        ...(withheldEnvKeys === undefined ? {} : { withheldEnvKeys }),
      }),
    modelsApi: () =>
      readModelsApi({ token, ...(options.fetch === undefined ? {} : { fetch: options.fetch }) }),
    usageLedger: async () =>
      modelCandidatesFromUsage((await usage.aggregate({ from: usageDate(since) })).rows),
  });
}
