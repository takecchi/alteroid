import { describeManagerPeers } from '@alteroid/core/cli-light';
import type { InferResponseType } from 'hono/client';

import type { DaemonClient } from './client.js';
import { redactError } from './redact.js';
import {
  describeAuthFailure,
  fetchDaemon,
  forbiddenError,
  resolveTarget,
  type Target,
} from './target.js';
import { stdout } from './terminal-out.js';

// デーモンの応答の型から導く（型付きクライアントの `InferResponseType`）: 手で写さない。欄が増えたら tsc が教える
// 型だけ: 実行時は `fetchDaemon` で撃つ（層の名前を検証せずそのまま path へ渡すため、`hc` の型付き path は使わない）
type ModelSettingsView = InferResponseType<DaemonClient['model-settings']['$get'], 200>;
type ModelCandidatesView = InferResponseType<DaemonClient['model-settings']['models']['$get'], 200>;
type LayerView = ModelSettingsView['layers'][number];
type UpdateView = InferResponseType<DaemonClient['model-settings'][':layer']['$put'], 200>;
type Verification = UpdateView['verification'];

const LAYER_LABEL: Readonly<Record<string, string>> = {
  clone: 'クローン（蒸留などクローン側のサイドクエリも、このモデルに従う）',
  manager: 'マネージャー',
  worker: '作業者',
};

const EFFECTIVE_SOURCE_LABEL: Readonly<Record<string, string>> = {
  setting: '設定',
  env: '環境変数',
  builtin: '組み込みの既定',
  runner_env: 'runner の環境変数',
};

export interface ModelJsonOptions {
  // 整形せず、デーモンの応答をそのまま JSON で標準出力へ出す（機械が読む口）
  json?: boolean;
}

export interface ModelSetOptions extends ModelJsonOptions {
  force?: boolean;
}

// 層の名前を CLI で絞らない: 受け付ける層はデーモンが決める（断られたらデーモンの文言をそのまま出す）。後から層が増えても CLI が古くならない
const layerPath = (layer: string): string => `/model-settings/${encodeURIComponent(layer)}`;

function describeEnvDefault(envDefault: LayerView['envDefault']): string {
  if (envDefault.model !== undefined) {
    const source = envDefault.source === 'env' ? '環境変数' : '組み込みの既定';
    return `${envDefault.model}（${envDefault.envKey}: ${source}）`;
  }
  if (envDefault.reported !== undefined) {
    return `${envDefault.reported
      .map((entry) => `${entry.label === '' ? entry.runnerId : entry.label}: ${entry.model}`)
      .join('、')}（runner が名乗った値。${envDefault.envKey}）`;
  }
  return `不明（${envDefault.note ?? `${envDefault.envKey} の値は名乗りを受けていない`}）`;
}

// 読めないときは「未設定」と書かない: 指定が無いと読ませて、既定へ倒れたと誤読させないため
function describeSetting(view: ModelSettingsView, layer: LayerView): string {
  if (layer.setting === undefined) {
    return `読めない（${view.settingsUnreadable?.reason ?? '理由不明'}）`;
  }
  if (layer.setting === null) return '未設定';
  return `${layer.setting.model}（${layer.setting.updatedBy} が ${layer.setting.updatedAt} に変更）`;
}

function describeEffective(layer: LayerView): string[] {
  const { effective } = layer;
  const source = EFFECTIVE_SOURCE_LABEL[effective.source] ?? effective.source;
  const head =
    effective.model === undefined
      ? `値はデーモンに無い（${source}）`
      : `${effective.model}（${source}）`;
  const lines = [head];
  if (effective.openSessionModel !== undefined) {
    lines.push(`いま開いているセッションは ${effective.openSessionModel} のまま`);
  }
  if (effective.note !== undefined) lines.push(effective.note);
  return lines;
}

export function renderModelSettings(view: ModelSettingsView): string {
  const lines: string[] = [];
  if (view.settingsUnreadable !== undefined) {
    lines.push(
      `⚠ 指定が読めない（${view.settingsUnreadable.reason}）。「未設定」とは言えない。` +
        '読めない間は環境変数の既定で起こす',
      '',
    );
  }
  for (const layer of view.layers) {
    lines.push(`${layer.layer}  ${LAYER_LABEL[layer.layer] ?? ''}`.trimEnd());
    lines.push(`  設定: ${describeSetting(view, layer)}`);
    lines.push(`  環境変数の既定: ${describeEnvDefault(layer.envDefault)}`);
    const [first, ...rest] = describeEffective(layer);
    lines.push(`  いま起こすと（effective）: ${first ?? ''}`);
    for (const extra of rest) lines.push(`    ${extra}`);
    lines.push('');
  }
  lines.push('peer の Codex（読み取り専用）');
  const rows = view.peers.runners.flatMap((runner) => {
    const peers = describeManagerPeers(runner.managerPeers);
    return peers === undefined
      ? []
      : [`  runner ${runner.label === '' ? runner.runnerId : runner.label}: ${peers}`];
  });
  if (rows.length === 0) lines.push('  名乗っている peer は無い');
  lines.push(...rows, `  ${view.peers.note}`, '');
  lines.push(`効き始め: ${view.appliesFrom}`);
  return lines.join('\n');
}

async function describeFailure(
  response: Response,
  target: Target,
  fallback: string,
): Promise<Error> {
  if (response.status === 403) {
    // `not_operator` の文言を消さない: 持ち主以外の403と未 grant の403は直し方が違うため。
    // read のアクセストークンの 403 など、どちらでもないときは API の文言をそのまま出す（変えられるのは read より上の資格だけ）
    const apiBody = (await response
      .clone()
      .json()
      .catch(() => ({}))) as { error?: unknown };
    const apiMessage =
      typeof apiBody.error === 'string' ? `\nデーモンの応答: ${redactError(apiBody.error)}` : '';
    return forbiddenError(response, target, {
      notOperator:
        'モデルの指定を触れるのは、その実行環境の持ち主だけです。\n' +
        'デーモンが動いているのと同じ環境で実行してください:\n' +
        '  docker compose exec app alteroid model show\n',
      unknown:
        'モデルの指定へのアクセスが拒否されました（403）。理由を判別できなかったため、次にすべきことは案内しません。' +
        apiMessage,
    });
  }
  const described = describeAuthFailure(response.status, target);
  if (described !== null) return new Error(described);
  const body = (await response.json().catch(() => ({}))) as { error?: unknown; code?: unknown };
  if (response.status === 500 && body.code === 'journal_write_failed') {
    return new Error(
      '記録（日誌）が書けなかったので、変更していません。\n' +
        'デーモンの記憶ディレクトリ（日誌の置き場所）に書けるか確かめてから、もう一度実行してください。',
    );
  }
  if (typeof body.error === 'string') return new Error(redactError(body.error));
  return new Error(`${fallback}（HTTP ${String(response.status)}）`);
}

async function readView(target: Target): Promise<ModelSettingsView> {
  const response = await fetchDaemon(target, '/model-settings');
  if (!response.ok) {
    throw await describeFailure(response, target, 'モデルの指定を読めませんでした');
  }
  return (await response.json()) as ModelSettingsView;
}

export async function modelShowCommand(options: ModelJsonOptions = {}): Promise<void> {
  const target = await resolveTarget();
  if (target.note !== null) {
    stdout.write(`${target.note}\n`);
    return;
  }
  const view = await readView(target);
  stdout.write(
    options.json === true ? `${JSON.stringify(view, null, 2)}\n` : `${renderModelSettings(view)}\n`,
  );
}

const CANDIDATE_SOURCE_LABEL: Readonly<Record<string, string>> = {
  sdk: 'SDK',
  models_api: 'Models API',
  usage_ledger: '利用の台帳（いま使えるとは限らない）',
  builtin: '組み込みの一覧（alteroid が持つ。使えるかは保存時に確かめる）',
};

const candidateSourceLabel = (source: string): string => CANDIDATE_SOURCE_LABEL[source] ?? source;

export function renderModelCandidates(
  read: Extract<ModelCandidatesView, { state: 'ok' }>,
  settings: ModelSettingsView,
): string {
  const lines = [`選べるモデル（${read.layers.join(' / ')} で共通）`];
  for (const model of read.models) {
    const resolved = model.resolvedModel === undefined ? '' : `（いまは ${model.resolvedModel}）`;
    const about = [model.displayName, model.description].filter((text) => text !== undefined);
    lines.push(
      `  ${model.id}${resolved}${about.length === 0 ? '' : `  ${about.join(' — ')}`}  [${model.sources.map(candidateSourceLabel).join('・')}]`,
    );
  }
  for (const { source, reason } of read.unavailableSources) {
    lines.push(`⚠ ${candidateSourceLabel(source)} からは取れなかった: ${redactError(reason)}`);
  }
  lines.push('', 'いまの指定');
  for (const layer of settings.layers) {
    const unlisted =
      layer.setting !== undefined &&
      layer.setting !== null &&
      !read.models.some((model) => model.id === layer.setting?.model);
    lines.push(
      `  ${layer.layer}: ${layer.setting?.model ?? describeSetting(settings, layer)}${unlisted ? '（一覧に無い）' : ''}`,
    );
  }
  lines.push(
    '',
    read.note,
    '一覧に無い id も alteroid model set で指定できる（保存の前に確かめる）',
  );
  return lines.join('\n');
}

export async function modelModelsCommand(options: ModelJsonOptions = {}): Promise<void> {
  const target = await resolveTarget();
  if (target.note !== null) {
    stdout.write(`${target.note}\n`);
    return;
  }
  const response = await fetchDaemon(target, '/model-settings/models');
  if (!response.ok) {
    throw await describeFailure(response, target, '選べるモデルの一覧を読めませんでした');
  }
  const read = (await response.json()) as ModelCandidatesView;
  if (options.json === true) stdout.write(`${JSON.stringify(read, null, 2)}\n`);
  if (read.state !== 'ok') {
    // 非0にする: スクリプトが「候補なし」と読まないため
    throw new Error(
      `選べるモデルの一覧を取れなかった（候補が無いのではない）: ${redactError(read.reason)}\n` +
        'モデル id が分かっていれば、alteroid model set <layer> <model> でそのまま指定できる',
    );
  }
  if (options.json === true) return;
  stdout.write(`${renderModelCandidates(read, await readView(target))}\n`);
}

// 前の値: 指定が読めなかったことを、環境変数の既定とは言わない
function describeBefore(view: ModelSettingsView, layerName: string): string {
  const layer = view.layers.find((entry) => entry.layer === layerName);
  if (layer === undefined) return '不明';
  if (layer.setting === undefined) return '読めなかった';
  if (layer.setting === null) return `環境変数の既定（${describeEnvDefault(layer.envDefault)}）`;
  return layer.setting.model;
}

function describeVerification(verification: Verification): string {
  return (
    `${verification.result}（${verification.message}）` +
    (verification.reason === undefined ? '' : `: ${redactError(verification.reason)}`) +
    (verification.reportedModel === undefined
      ? ''
      : ` ／ SDK が報告した実際のモデル id: ${verification.reportedModel}`)
  );
}

export async function modelSetCommand(
  layer: string,
  model: string,
  options: ModelSetOptions = {},
): Promise<void> {
  const target = await resolveTarget();
  // 設定を変える側は例外にする: 何もせず 0 で返すと、スクリプトが「済んだ」と誤読するため
  if (target.note !== null) throw new Error(target.note);
  // 前の値を先に読む: 保存後の応答は「後」しか持たない。層が断られるなら、ここで読んだ値は使わず PUT がデーモンの文言で断る
  const before = await readView(target);
  const response = await fetchDaemon(target, layerPath(layer), {
    method: 'PUT',
    body: JSON.stringify({ model, ...(options.force === true ? { force: true } : {}) }),
  });

  if (response.status === 422) {
    const refused = (await response.json().catch(() => null)) as {
      error?: string;
      verification?: Verification;
      forceable?: boolean;
    } | null;
    if (options.json === true) stdout.write(`${JSON.stringify(refused, null, 2)}\n`);
    const verification = refused?.verification;
    const lines = [
      refused?.error === undefined ? 'モデルの確認が通らなかった' : redactError(refused.error),
      ...(verification === undefined ? [] : [`確認: ${describeVerification(verification)}`]),
      refused?.forceable === true
        ? `--force を付けると、確かめずに保存できる（次に起こすセッションが失敗することがある）: alteroid model set ${layer} ${model} --force`
        : '保存していない（not_found は --force でも保存しない。モデル id を確かめて指定し直す）',
    ];
    // 出力のあとで非0にする: スクリプトの `&&` が保存できたと読まないため
    throw new Error(lines.join('\n'));
  }
  if (!response.ok) {
    throw await describeFailure(response, target, `${layer} のモデルを指定できませんでした`);
  }

  const result = (await response.json()) as UpdateView;
  if (options.json === true) {
    stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    return;
  }
  const lines =
    result.verification.result === 'unchanged'
      ? [`${layer} のモデルは既に ${model} で、何も変えていない。`]
      : [`${layer} のモデルを指定した: ${describeBefore(before, layer)} → ${model}`];
  lines.push(`確認: ${describeVerification(result.verification)}`);
  if (result.warning !== undefined) lines.push(`⚠ ${result.warning}`);
  lines.push(`効き始め: ${result.appliesFrom}`);
  stdout.write(`${lines.join('\n')}\n`);
}

export async function modelUnsetCommand(
  layer: string,
  options: ModelJsonOptions = {},
): Promise<void> {
  const target = await resolveTarget();
  if (target.note !== null) throw new Error(target.note);
  const before = await readView(target);
  const response = await fetchDaemon(target, layerPath(layer), { method: 'DELETE' });
  if (!response.ok) {
    throw await describeFailure(response, target, `${layer} のモデルの指定を外せませんでした`);
  }
  const result = (await response.json()) as ModelSettingsView;
  if (options.json === true) {
    stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    return;
  }
  const previous = before.layers.find((entry) => entry.layer === layer)?.setting;
  const now = result.layers.find((entry) => entry.layer === layer);
  const lines = [
    previous === null || previous === undefined
      ? `${layer} のモデルに指定は無かった（何も変えていない）。`
      : `${layer} のモデルの指定を外した: ${previous.model} → 環境変数の既定`,
    now === undefined
      ? '戻った先: 不明'
      : `戻った先（環境変数の既定）: ${describeEnvDefault(now.envDefault)}`,
    `効き始め: ${result.appliesFrom}`,
  ];
  stdout.write(`${lines.join('\n')}\n`);
}
