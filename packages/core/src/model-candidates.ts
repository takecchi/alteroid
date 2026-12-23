import { z } from 'zod';

import { ANTHROPIC_ENDPOINT_KEY_ENV_NAMES } from './anthropic-route-env.js';
import { runUsageProbe, type UsageProbeQuery } from './usage-probe.js';

export const modelCandidateSchema = z.object({
  id: z.string().min(1),
  // 帯の名前（`opus` など）のときだけ: SDK がいまどの id へ解決するか
  resolvedModel: z.string().min(1).optional(),
  displayName: z.string().optional(),
  description: z.string().optional(),
});
export type ModelCandidate = z.infer<typeof modelCandidateSchema>;

/** 取れなかったことを空の一覧で表さない: 「候補なし」と読めるため。 */
export type ModelCandidatesRead =
  { state: 'ok'; models: ModelCandidate[] } | { state: 'unavailable'; reason: string };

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
export function modelCandidatesFrom(reported: unknown): ModelCandidatesRead {
  const parsed = z.array(sdkModelSchema).safeParse(reported);
  if (!parsed.success) {
    return { state: 'unavailable', reason: 'SDK が返したモデルの一覧の形が読めない' };
  }
  const named = parsed.data.filter((row) => row.value !== SDK_DEFAULT_VALUE);
  const candidates = new Map<string, ModelCandidate>();
  for (const row of named) {
    candidates.set(row.value, {
      id: row.value,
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
    candidates.set(id, { id, ...(row.value === SDK_DEFAULT_VALUE ? {} : labelsOf(row)) });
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
): Promise<ModelCandidatesRead> {
  const outcome = await runUsageProbe(
    queryFn,
    {
      cwd: options.cwd,
      env: { CLAUDE_CODE_OAUTH_TOKEN: options.token },
      // 接続先用の鍵を外す: `token-trial.ts` の `buildTrialEnv` と同じ。残すと SDK がそちらを優先し、確認と違う鍵の一覧になる
      withheldEnvKeys: [...(options.withheldEnvKeys ?? []), ...ANTHROPIC_ENDPOINT_KEY_ENV_NAMES],
      ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
    },
    async (handle): Promise<ModelCandidatesRead> =>
      handle.supportedModels === undefined
        ? { state: 'unavailable', reason: 'SDK に選べるモデルを答える口（supportedModels）が無い' }
        : modelCandidatesFrom(await handle.supportedModels()),
  );
  return outcome.ok
    ? outcome.value
    : { state: 'unavailable', reason: `SDK へ聞けなかった（${outcome.failure.reason}）` };
}
