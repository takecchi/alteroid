import { z } from 'zod';

import { ANTHROPIC_ENDPOINT_KEY_ENV_NAMES } from './anthropic-route-env.js';
import { BUILTIN_MODEL_CANDIDATES } from './builtin-model-candidates.js';
import { parseModelSettingValue } from './model-settings.js';
import { modelFamilyOf } from './token-model-scope.js';
import { describeProbeError, runUsageProbe, type UsageProbeQuery } from './usage-probe.js';

// 出所。`usage_ledger` は「いま使える」と報告されたものではなく、この器で実際に使われた記録。
// `builtin` も同じく報告ではなく、alteroid が組み込みで持つ候補（使えるかは保存時に確かめる）
export const modelCandidateSourceSchema = z.enum(['sdk', 'models_api', 'usage_ledger', 'builtin']);
export type ModelCandidateSource = z.infer<typeof modelCandidateSourceSchema>;

export const modelCandidateSchema = z.object({
  id: z.string().min(1),
  sources: z.array(modelCandidateSourceSchema).min(1),
  // 帯の名前（`opus` など）のときだけ: SDK がいまどの id へ解決するか
  resolvedModel: z.string().min(1).optional(),
  displayName: z.string().optional(),
  description: z.string().optional(),
});
export type ModelCandidate = z.infer<typeof modelCandidateSchema>;

export const unavailableModelSourceSchema = z.object({
  source: modelCandidateSourceSchema,
  reason: z.string(),
});
export type UnavailableModelSource = z.infer<typeof unavailableModelSourceSchema>;

/** 1つの出所の答え。取れなかったことを空の一覧で表さない: 「候補なし」と読めるため。 */
export type ModelSourceRead =
  { state: 'ok'; models: ModelCandidate[] } | { state: 'unavailable'; reason: string };

/** 出所を合流させた答え。一部だけ取れなかったときは、一覧を出したうえで `unavailableSources` に理由を残す。 */
export type ModelCandidatesRead =
  | { state: 'ok'; models: ModelCandidate[]; unavailableSources: UnavailableModelSource[] }
  | { state: 'unavailable'; reason: string };

const sdkModelSchema = z.object({
  value: z.string().min(1),
  resolvedModel: z.string().min(1).optional(),
  displayName: z.string().optional(),
  description: z.string().optional(),
});
type SdkModel = z.infer<typeof sdkModelSchema>;

// 候補に載せない: モデルの名前ではなく「SDK の既定に任せる」で、保存前の確認（`reportedModelMismatch`）が必ず食い違いと言う。「未設定」とも紛れる
const SDK_DEFAULT_VALUE = 'default';

const labelsOf = (row: SdkModel): Pick<ModelCandidate, 'displayName' | 'description'> => ({
  ...(row.displayName === undefined ? {} : { displayName: row.displayName }),
  ...(row.description === undefined ? {} : { description: row.description }),
});

/** SDK の行（多くは帯の名前）に、解決先の版まで含む id を候補として足す。id はどれも SDK が報告した文字列そのもの。 */
export function modelCandidatesFrom(reported: unknown): ModelSourceRead {
  const parsed = z.array(sdkModelSchema).safeParse(reported);
  if (!parsed.success) {
    return { state: 'unavailable', reason: 'SDK が返したモデルの一覧の形が読めない' };
  }
  const named = parsed.data.filter((row) => row.value !== SDK_DEFAULT_VALUE);
  const candidates = new Map<string, ModelCandidate>();
  for (const row of named) {
    candidates.set(row.value, {
      id: row.value,
      sources: ['sdk'],
      ...(row.resolvedModel === undefined || row.resolvedModel === row.value
        ? {}
        : { resolvedModel: row.resolvedModel }),
      ...labelsOf(row),
    });
  }
  // 帯の行を先に見る: `default` の行の表示名（「Default」）が版つき id に付かないようにするため
  for (const row of [...named, ...parsed.data]) {
    const id = row.resolvedModel;
    if (id === undefined || candidates.has(id)) continue;
    candidates.set(id, {
      id,
      sources: ['sdk'],
      ...(row.value === SDK_DEFAULT_VALUE ? {} : labelsOf(row)),
    });
  }
  if (candidates.size === 0) {
    return { state: 'unavailable', reason: 'SDK がモデルを1つも報告しなかった' };
  }
  return { state: 'ok', models: [...candidates.values()] };
}

/** SDK へ選べるモデルを聞く。プロンプトは送らない（推論は走らない）。鍵は保存前の確認（`runModelTrial`）と同じものを渡す。 */
export async function readModelCandidates(
  queryFn: UsageProbeQuery,
  options: {
    cwd: string;
    token: string;
    withheldEnvKeys?: readonly string[];
    timeoutMs?: number;
  },
): Promise<ModelSourceRead> {
  const outcome = await runUsageProbe(
    queryFn,
    {
      cwd: options.cwd,
      env: { CLAUDE_CODE_OAUTH_TOKEN: options.token },
      // 接続先用の鍵を外す: `token-trial.ts` の `buildTrialEnv` と同じ。残すと SDK がそちらを優先し、確認と違う鍵の一覧になる
      withheldEnvKeys: [...(options.withheldEnvKeys ?? []), ...ANTHROPIC_ENDPOINT_KEY_ENV_NAMES],
      ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
    },
    async (handle): Promise<ModelSourceRead> =>
      handle.supportedModels === undefined
        ? { state: 'unavailable', reason: 'SDK に選べるモデルを答える口（supportedModels）が無い' }
        : modelCandidatesFrom(await handle.supportedModels()),
  );
  return outcome.ok
    ? outcome.value
    : { state: 'unavailable', reason: `SDK へ聞けなかった（${outcome.failure.reason}）` };
}

/** 利用の台帳に載ったモデル id を、最後に使った日が新しい順に候補にする。Claude 以外（peer など）と、指定に使えない文字列は載せない。 */
export function modelCandidatesFromUsage(
  rows: readonly { model: string; date: string }[],
): ModelSourceRead {
  const lastUsed = new Map<string, string>();
  for (const { model, date } of rows) {
    if (modelFamilyOf(model) === undefined || !parseModelSettingValue(model).ok) continue;
    const seen = lastUsed.get(model);
    if (seen === undefined || seen < date) lastUsed.set(model, date);
  }
  if (lastUsed.size === 0) {
    return { state: 'unavailable', reason: '利用の台帳に Claude のモデル id が載っていない' };
  }
  return {
    state: 'ok',
    models: [...lastUsed]
      .sort(([, a], [, b]) => (a < b ? 1 : a > b ? -1 : 0))
      .map(([id, date]) => ({
        id,
        sources: ['usage_ledger'],
        description: `この器で最後に使った日: ${date}`,
      })),
  };
}

function mergeCandidate(before: ModelCandidate, added: ModelCandidate): ModelCandidate {
  // Models API の表示名を優先する: SDK の版つき id の表示名は帯の名前（「Opus」）で、版が読めないため
  const displayName = added.sources.includes('models_api')
    ? (added.displayName ?? before.displayName)
    : (before.displayName ?? added.displayName);
  return {
    ...added,
    ...before,
    sources: [...before.sources, ...added.sources],
    ...(displayName === undefined ? {} : { displayName }),
  };
}

const builtinModels = (): ModelCandidate[] =>
  BUILTIN_MODEL_CANDIDATES.map(({ id, displayName }) => ({
    id,
    sources: ['builtin'],
    displayName,
  }));

/**
 * 一覧をどこにも聞けなかった（鍵が無い・口が未配線・取得が失敗した）ときの答え。
 * `unavailable` を返さず組み込みの候補を出す: 人間が選ぶ候補が空になるのを避けるため。取れなかった理由は SDK・Models API の両方へ残す。
 */
export function builtinOnlyModelCandidates(reason: string): ModelCandidatesRead {
  return {
    state: 'ok',
    models: builtinModels(),
    unavailableSources: [
      { source: 'sdk', reason },
      { source: 'models_api', reason },
    ],
  };
}

/**
 * SDK と Models API の一覧に組み込みの候補を足し、id の重複を1つにして合流させる。
 * 台帳は Models API から取れなかったときだけ読む: 記録に在る id は提供が終わっていることがあり、いまの一覧が取れているなら足す理由が無いため。
 * 組み込みは常に最後に足す: 表示名は報告された行を優先し、同じ id なら出所だけを足すため。
 */
export async function collectModelCandidates(readers: {
  sdk: () => Promise<ModelSourceRead>;
  modelsApi: () => Promise<ModelSourceRead>;
  usageLedger: () => Promise<ModelSourceRead>;
}): Promise<ModelCandidatesRead> {
  const guarded = (read: () => Promise<ModelSourceRead>): Promise<ModelSourceRead> =>
    read().catch((error: unknown) => ({
      state: 'unavailable',
      reason: describeProbeError(error, process.env),
    }));
  const [sdk, modelsApi] = await Promise.all([guarded(readers.sdk), guarded(readers.modelsApi)]);
  const reads: [ModelCandidateSource, ModelSourceRead][] = [
    ['sdk', sdk],
    ['models_api', modelsApi],
  ];
  if (modelsApi.state !== 'ok') reads.push(['usage_ledger', await guarded(readers.usageLedger)]);
  reads.push(['builtin', { state: 'ok', models: builtinModels() }]);

  const merged = new Map<string, ModelCandidate>();
  const unavailableSources: UnavailableModelSource[] = [];
  for (const [source, read] of reads) {
    if (read.state !== 'ok') {
      unavailableSources.push({ source, reason: read.reason });
      continue;
    }
    for (const model of read.models) {
      const before = merged.get(model.id);
      merged.set(model.id, before === undefined ? model : mergeCandidate(before, model));
    }
  }
  // 組み込みが常に載るので、合流の結果が空になることは無い（取れなかった出所は `unavailableSources` に残る）
  return { state: 'ok', models: [...merged.values()], unavailableSources };
}
