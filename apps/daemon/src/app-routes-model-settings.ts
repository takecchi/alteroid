import {
  CLONE_MODEL_ENV_KEY,
  MANAGER_MODEL_ENV_KEY,
  MODEL_SETTING_LAYERS,
  MODEL_SETTINGS_APPLIES_FROM,
  WORKER_MODEL_ENV_KEY,
  WORKER_MODEL_UNSET_LABEL,
  builtinOnlyModelCandidates,
  decideCloneModel,
  isModelSettingLayer,
  noteDroppedRecord,
  parseModelSettingValue,
  placedCloneModel,
  resolveCloneModel,
  type ModelCandidatesRead,
  type ModelSetting,
  type ModelSettingLayer,
  type ModelSettingsRead,
  type ModelTrialResult,
} from '@alteroid/core';
import { describeRoute } from 'hono-openapi';
import { Hono } from 'hono';
import { z } from 'zod';
import type { AppDeps } from './app.js';
import type { AuthVariables } from './auth.js';
import {
  LOGGED_IN_WITHOUT_GRANT_DESCRIPTION,
  appendJournalOrDrop,
  describeActor,
  errorResponse,
  invalidWith,
  journalWriteFailedBody,
  journalWriteFailedResponse,
  jsonBody,
  kindOfError,
  jsonResponse,
} from './app-shared.js';
import {
  modelCandidatesResponseSchema,
  modelSettingsRefusedResponseSchema,
  modelSettingsResponseSchema,
  modelSettingsUpdateRequestSchema,
  modelSettingsUpdateResponseSchema,
} from './openapi.js';

type View = z.infer<typeof modelSettingsResponseSchema>;
type Verification = z.infer<typeof modelSettingsUpdateResponseSchema>['verification'];

const ENV_KEY_OF: Record<ModelSettingLayer, string> = {
  clone: CLONE_MODEL_ENV_KEY,
  manager: MANAGER_MODEL_ENV_KEY,
  worker: WORKER_MODEL_ENV_KEY,
};

const PEERS_NOTE =
  'peer の Codex は読み取り専用（名指しできるモデルの許可一覧は runner の環境変数 ALTEROID_MANAGER_PEER_CODEX_MODELS が決め、この API では変えない）';

const LAYER_NAMES = MODEL_SETTING_LAYERS.join('・');

function unreportedNote(layer: ModelSettingLayer): string {
  return (
    `runner が使っている値の名乗りを受けていないので、値は出さない（既定は runner の環境変数 ${ENV_KEY_OF[layer]} か、` +
    '無ければ組み込みの既定）'
  );
}

function envDefaultOf(
  deps: AppDeps,
  layer: ModelSettingLayer,
): View['layers'][number]['envDefault'] {
  const envKey = ENV_KEY_OF[layer];
  if (layer === 'clone') {
    const env = deps.env ?? process.env;
    return {
      envKey,
      model: resolveCloneModel(env),
      source: placedCloneModel(env) === null ? 'builtin' : 'env',
    };
  }
  const reported: { runnerId: string; label: string; model: string }[] = [];
  let managerNamed = false;
  for (const entry of deps.runners?.entries() ?? []) {
    if (entry.runnerId === undefined) continue;
    const models = deps.clone.managers.runnerReportedModels(entry.runnerId);
    if (models?.manager !== undefined) managerNamed = true;
    const model = layer === 'manager' ? models?.manager : models?.worker;
    if (model !== undefined) reported.push({ runnerId: entry.runnerId, label: entry.label, model });
  }
  if (reported.length > 0) return { envKey, reported };
  // 作業者の層は既定を持たない: マネージャーを名乗る runner が作業者を名乗らないのは、人間がどこにも置いていないから（偽の値も 0 も作らない）
  if (layer === 'worker' && managerNamed) {
    return { envKey, note: WORKER_MODEL_UNSET_LABEL, inheritsManager: true };
  }
  return { envKey, note: unreportedNote(layer) };
}

function describeEnvDefault(envDefault: View['layers'][number]['envDefault']): string {
  if (envDefault.model !== undefined) return `環境変数の既定（${envDefault.model}）`;
  if (envDefault.reported !== undefined) {
    return `環境変数の既定（${envDefault.reported.map((r) => `${r.label || r.runnerId}: ${r.model}`).join('、')}）`;
  }
  if (envDefault.inheritsManager === true) return WORKER_MODEL_UNSET_LABEL;
  return '環境変数の既定（値は不明）';
}

function effectiveOf(
  deps: AppDeps,
  layer: ModelSettingLayer,
  read: ModelSettingsRead,
): View['layers'][number]['effective'] {
  if (layer === 'clone') {
    const decided = decideCloneModel(read, deps.env ?? process.env);
    const open = deps.clone.currentModel ?? decided.model;
    return {
      model: decided.model,
      source: decided.source === 'default' ? 'builtin' : decided.source,
      ...(open === decided.model ? {} : { openSessionModel: open }),
      ...(decided.settingsUnreadable === undefined
        ? open === decided.model
          ? {}
          : {
              note: `いま開いているセッションは ${open} のまま（次に開くセッションから ${decided.model}）`,
            }
        : { note: `指定が読めないので環境変数の既定で開く（${decided.settingsUnreadable}）` }),
    };
  }
  const setting = read.state === 'ok' ? read.settings[layer] : undefined;
  if (setting !== undefined) return { model: setting.model, source: 'setting' };
  return {
    source: 'runner_env',
    note:
      read.state === 'ok'
        ? layer === 'worker'
          ? `指定が無いので runner の環境変数 ${ENV_KEY_OF[layer]} で起きる。それも無ければ ${WORKER_MODEL_UNSET_LABEL}（Claude Code 標準）。値は runner が名乗ったもの（envDefault）`
          : `指定が無いので runner の環境変数 ${ENV_KEY_OF[layer]}（無ければ組み込みの既定）で起きる。値は runner が名乗ったもの（envDefault）`
        : `指定が読めない（${read.reason}）ので runner の環境変数で起こす`,
  };
}

async function viewOf(deps: AppDeps): Promise<View> {
  const read = await deps.stores.modelSettings.read();
  const settings: Record<string, ModelSetting> = read.state === 'ok' ? read.settings : {};
  const runners = (deps.runners?.entries() ?? []).flatMap((entry) =>
    entry.runnerId === undefined
      ? []
      : [
          {
            runnerId: entry.runnerId,
            label: entry.label,
            managerPeers: deps.clone.managers.managerPeersOf(entry.runnerId),
          },
        ],
  );
  return {
    layers: MODEL_SETTING_LAYERS.map((layer) => ({
      layer,
      effective: effectiveOf(deps, layer, read),
      // 読めないときは欄ごと載せない: null（指定なし）と読ませて、黙って既定へ倒さない
      ...(read.state === 'ok' ? { setting: settings[layer] ?? null } : {}),
      envDefault: envDefaultOf(deps, layer),
    })),
    appliesFrom: MODEL_SETTINGS_APPLIES_FROM,
    ...(read.state === 'ok' ? {} : { settingsUnreadable: { reason: read.reason } }),
    peers: { readOnly: true, runners, note: PEERS_NOTE },
  };
}

function verificationOf(result: ModelTrialResult): Verification {
  switch (result.kind) {
    case 'ok':
      return {
        result: 'ok',
        message: '指定のモデルで本物の1ターンが答えた',
        ...(result.reportedModel === undefined ? {} : { reportedModel: result.reportedModel }),
      };
    case 'not_found':
      return {
        result: 'not_found',
        message: 'そのモデルは存在しない、または使えない（保存しない）',
        reason: result.reason,
      };
    case 'limited':
      return {
        result: 'limited',
        message: 'そのモデルの枠が無い（上限に当たっている）',
        reason: result.reason,
      };
    case 'unverified':
      return {
        result: 'unverified',
        message: '試せなかった。通ったとは言えない',
        reason: result.reason,
      };
  }
}

async function trialOf(deps: AppDeps, model: string): Promise<ModelTrialResult> {
  if (deps.modelTrial === undefined) {
    return { kind: 'unverified', reason: 'モデルを試す口がこの構成には配線されていない' };
  }
  try {
    return await deps.modelTrial(model);
  } catch (error) {
    return { kind: 'unverified', reason: `試しが失敗した（${kindOfError(error)}）` };
  }
}

const CANDIDATES_NOTE =
  '3層で共通（どの層も現役の同じ鍵で起き、一覧も保存前の確認も、その鍵でデーモンが聞く）。runner の版がデーモンと違う間は、runner の側で使えるモデルが違いうる';

async function candidatesOf(deps: AppDeps): Promise<ModelCandidatesRead> {
  // どの経路でも `unavailable` にせず、組み込みの候補を出す（取れなかった理由は `unavailableSources` に残す）
  if (deps.modelCandidates === undefined) {
    return builtinOnlyModelCandidates('モデルの一覧を聞く口がこの構成には配線されていない');
  }
  try {
    return await deps.modelCandidates();
  } catch (error) {
    return builtinOnlyModelCandidates(`一覧の取得が失敗した（${kindOfError(error)}）`);
  }
}

const layerParam = (raw: string): ModelSettingLayer | undefined =>
  isModelSettingLayer(raw) ? raw : undefined;

const invalidLayer = (raw: string): { error: string } => ({
  error: `層「${raw.slice(0, 40)}」は指定できない。指定できるのは ${LAYER_NAMES} の ${String(MODEL_SETTING_LAYERS.length)} つ`,
});

// 資格は他の書き込みと同じ `authenticate` だけ。連携の鍵・read のアクセストークンが通れないのは、それぞれの許可表が既定で拒否する門による（ここへ足さない限り 403）。
// クローンの道具（MCP）には足さない: クローンが自分のモデルを書き換える口を作らない。
export function modelSettingsRoutes(deps: AppDeps) {
  return new Hono<{ Variables: AuthVariables }>()
    .get(
      '/model-settings',
      describeRoute({
        tags: ['model-settings'],
        summary: 'レイヤーごとのモデルの指定を読む',
        description:
          '層（clone / manager / worker）ごとに、指定（`setting`。無ければ `null`）と環境変数の既定（`envDefault`）を返す。' +
          '指定が読めないときは `setting` を省き `settingsUnreadable` を返す（指定なしと見せて既定へ倒さない）。' +
          'clone の既定はデーモンが読む値と出所（環境変数か組み込み）、manager / worker は runner が名乗った値（runner ごと）で、' +
          '名乗りが無ければ値を作らず `note` に理由を書く。`peers` は peer の Codex の名乗りを読み取り専用で並べる。' +
          `いつから効くかは \`appliesFrom\`（${MODEL_SETTINGS_APPLIES_FROM}）。`,
        responses: {
          200: jsonResponse('層ごとの指定と既定。', modelSettingsResponseSchema),
          403: errorResponse(LOGGED_IN_WITHOUT_GRANT_DESCRIPTION),
        },
      }),
      async (c) => c.json(modelSettingsResponseSchema.parse(await viewOf(deps))),
    )

    .get(
      '/model-settings/models',
      describeRoute({
        tags: ['model-settings'],
        summary: '選べるモデルの一覧を読む',
        description:
          '現役の認証トークンで、デーモンの SDK（`sdk`。帯の名前と、その解決先）と Models API（`models_api`。前の版も含む）に聞いて合流させる（推論は走らせない。同じ id は1件）。' +
          'Models API から取れなかったときだけ、利用の台帳に直近で載ったモデル id（`usage_ledger`。いま使えるとは限らない）を足す。' +
          'alteroid が組み込みで持つ候補（`builtin`。使えるかは報告されたものではない）は常に最後に足す。' +
          '各候補の `sources` が出所、`unavailableSources` が取れなかった出所と理由。どの候補も、指定するときは `PUT` が同じ鍵で確かめる。' +
          '鍵が無い・口が配線されていない・取得が失敗したときも、`state: "ok"` で組み込みの候補を返し、取れなかった理由は `unavailableSources` の `sdk` と `models_api` に残す' +
          '（`state: "unavailable"` は古いデーモンが返す形として応答の型に残してある）。' +
          '指定できる値をこの一覧へ絞るものではない（`PUT` は一覧に無い id も受け、保存の前に確かめる）。',
        responses: {
          200: jsonResponse(
            '選べるモデル、または取れなかった理由。',
            modelCandidatesResponseSchema,
          ),
          403: errorResponse(LOGGED_IN_WITHOUT_GRANT_DESCRIPTION),
        },
      }),
      async (c) => {
        const read = await candidatesOf(deps);
        return c.json(
          modelCandidatesResponseSchema.parse(
            read.state === 'ok'
              ? { ...read, layers: MODEL_SETTING_LAYERS, note: CANDIDATES_NOTE }
              : read,
          ),
        );
      },
    )

    .put(
      '/model-settings/:layer',
      describeRoute({
        tags: ['model-settings'],
        summary: '層のモデルを指定する',
        description:
          '帯の名前（`opus`）でも、版まで含む完全なモデル id（`[1m]` 付きも可）でも指定できる。' +
          '既知の名前の一覧では絞らない。保存の前に、そのモデルで本物の1ターンを試す: ' +
          '`ok` なら保存、`not_found`（存在しない・使えない）は 422 で保存しない（`force` でも保存しない）、' +
          '`limited`（枠が無い）と `unverified`（試せなかった）は `force: true` が無ければ 422 で保存せず、' +
          '`force: true` なら保存して `warning` を返す。黙って別のモデルへ倒さない。' +
          '層が3つ以外・値が不正なら 400。同じ値なら何もしない（日誌も書かない）。' +
          '変更は日誌に残る（誰が・どの層を・何から何へ・確認の結果・force の有無）。**日誌を先に書き、書けなければ保存せず 500**。' +
          `応答は保存後の \`GET /model-settings\` と同じ形に \`verification\` を添える。効き始め: ${MODEL_SETTINGS_APPLIES_FROM}。`,
        responses: {
          200: jsonResponse(
            '保存後の指定（または同じ値で何もしなかった）。',
            modelSettingsUpdateResponseSchema,
          ),
          400: errorResponse('層が3つ以外、または値が不正（保存していない）。'),
          422: jsonResponse(
            '確認が通らなかった（保存していない）。`forceable` が true なら `force: true` で保存できる。',
            modelSettingsRefusedResponseSchema,
          ),
          500: journalWriteFailedResponse(
            '日誌が書けなかった（**保存していない**）、または保存に失敗した。',
          ),
          403: errorResponse(LOGGED_IN_WITHOUT_GRANT_DESCRIPTION),
        },
      }),
      jsonBody(modelSettingsUpdateRequestSchema, invalidWith('モデルの指定の入力の形が不正')),
      async (c) => {
        const layer = layerParam(c.req.param('layer'));
        if (layer === undefined) return c.json(invalidLayer(c.req.param('layer')), 400);
        const body = c.req.valid('json');
        const parsed = parseModelSettingValue(body.model);
        if (!parsed.ok) return c.json({ error: parsed.reason }, 400);
        const model = parsed.model;
        const force = body.force === true;
        const actor = describeActor(c.get('principal'));

        const before = await deps.stores.modelSettings.read();
        const previous = before.state === 'ok' ? before.settings[layer] : undefined;
        if (previous?.model === model) {
          return c.json(
            modelSettingsUpdateResponseSchema.parse({
              ...(await viewOf(deps)),
              verification: {
                result: 'unchanged',
                message: '指定は既にこの値（何もしていない）',
              },
            }),
          );
        }

        const trial = await trialOf(deps, model);
        const verification = verificationOf(trial);
        if (trial.kind === 'not_found' || (trial.kind !== 'ok' && !force)) {
          return c.json(
            modelSettingsRefusedResponseSchema.parse({
              error:
                trial.kind === 'not_found'
                  ? `${layer} のモデルに ${model} は指定できない（${verification.message}）。保存していない`
                  : `${layer} のモデルに ${model} を指定する確認が通らなかった（${verification.message}）。保存していない。それでも指定するなら force: true`,
              verification,
              forceable: trial.kind !== 'not_found',
            }),
            422,
          );
        }

        const from =
          previous !== undefined
            ? previous.model
            : before.state === 'ok'
              ? describeEnvDefault(envDefaultOf(deps, layer))
              : '読めなかった';
        const summary = `${layer} のモデル: ${from} → ${model}`;
        try {
          await deps.stores.journal.append({
            type: 'decision',
            decision: `層のモデルの指定を変えようとしている（${summary}）`,
            grounds:
              `${actor}（PUT /model-settings/${layer}）。確認の結果: ${trial.kind}` +
              `${verification.reason === undefined ? '' : `（${verification.reason}）`}。` +
              `force: ${force ? 'あり（確認が通らないまま指定した）' : 'なし'}。` +
              `${MODEL_SETTINGS_APPLIES_FROM}。`,
          });
        } catch (error) {
          noteDroppedRecord('モデルの指定の変更の日誌（保存していない）', layer, error);
          return c.json(journalWriteFailedBody(), 500);
        }
        try {
          await deps.stores.modelSettings.set(layer, { model, updatedBy: actor });
        } catch (error) {
          await appendJournalOrDrop(
            deps.stores,
            {
              type: 'decision',
              decision: '層のモデルの指定を変えられなかった',
              grounds: `${actor}（PUT /model-settings/${layer}、保存が失敗）。先に書いた行の変更（${summary}）は保存されていない。`,
            },
            'モデルの指定の打ち消しの日誌',
            layer,
          );
          noteDroppedRecord('モデルの指定', layer, error);
          return c.json({ error: 'モデルの指定を保存できなかった' as const }, 500);
        }
        return c.json(
          modelSettingsUpdateResponseSchema.parse({
            ...(await viewOf(deps)),
            verification,
            ...(trial.kind === 'ok'
              ? {}
              : {
                  warning: `確認が通らないまま指定した（${verification.message}）。次に起こすセッションが失敗することがある`,
                }),
          }),
        );
      },
    )

    .delete(
      '/model-settings/:layer',
      describeRoute({
        tags: ['model-settings'],
        summary: '層のモデルの指定を外し、環境変数の既定へ戻す',
        description:
          '指定が無ければ何もしない（日誌も書かない）。外すときは日誌を先に書き、書けなければ外さず 500。' +
          `応答は \`GET /model-settings\` と同じ形。効き始め: ${MODEL_SETTINGS_APPLIES_FROM}。`,
        responses: {
          200: jsonResponse('外した後の指定と既定。', modelSettingsResponseSchema),
          400: errorResponse('層が3つ以外（何もしていない）。'),
          500: journalWriteFailedResponse(
            '日誌が書けなかった（**外していない**）、または失敗した。',
          ),
          403: errorResponse(LOGGED_IN_WITHOUT_GRANT_DESCRIPTION),
        },
      }),
      async (c) => {
        const layer = layerParam(c.req.param('layer'));
        if (layer === undefined) return c.json(invalidLayer(c.req.param('layer')), 400);
        const actor = describeActor(c.get('principal'));
        const before = await deps.stores.modelSettings.read();
        const previous = before.state === 'ok' ? before.settings[layer] : undefined;
        if (previous === undefined) {
          return c.json(modelSettingsResponseSchema.parse(await viewOf(deps)));
        }
        const summary = `${layer} のモデル: ${previous.model} → ${describeEnvDefault(envDefaultOf(deps, layer))}`;
        try {
          await deps.stores.journal.append({
            type: 'decision',
            decision: `層のモデルの指定を外そうとしている（${summary}）`,
            grounds: `${actor}（DELETE /model-settings/${layer}）。${MODEL_SETTINGS_APPLIES_FROM}。`,
          });
        } catch (error) {
          noteDroppedRecord('モデルの指定を外す日誌（外していない）', layer, error);
          return c.json(journalWriteFailedBody(), 500);
        }
        try {
          await deps.stores.modelSettings.remove(layer);
        } catch (error) {
          await appendJournalOrDrop(
            deps.stores,
            {
              type: 'decision',
              decision: '層のモデルの指定を外せなかった',
              grounds: `${actor}（DELETE /model-settings/${layer}、失敗）。先に書いた行の変更（${summary}）は効いていない。`,
            },
            'モデルの指定を外す打ち消しの日誌',
            layer,
          );
          noteDroppedRecord('モデルの指定を外す', layer, error);
          return c.json({ error: 'モデルの指定を外せなかった' as const }, 500);
        }
        return c.json(modelSettingsResponseSchema.parse(await viewOf(deps)));
      },
    );
}
