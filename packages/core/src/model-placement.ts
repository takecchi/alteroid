import { z } from 'zod';

import { reportedModelMismatch } from './model-match.js';
import { MODEL_SETTINGS_APPLIES_FROM, type ModelSettingsRead } from './model-settings.js';

/**
 * 委譲を起こした時点でデーモンが決めたモデルの指定と、SDK が報告した実際のモデル。委譲（job）の記録に残す。
 * `manager` / `worker` は「設定が置いていた値」だけを持つ（無い層は runner の環境変数に任せた）。resume はこの値を送る:
 * 途中で設定を変えても、走行中・再開の委譲は起こした時点の値のまま。
 */
export const modelPlacementSchema = z.object({
  manager: z.string().min(1).optional(),
  worker: z.string().min(1).optional(),
  placedAt: z.string().datetime({ offset: true }).optional(),
  // マネージャーの SDK が init で報告した id。作業者の分は init に載らないので持たない（`WORKER_REPORTED_NOTE`）
  reportedManager: z.string().min(1).optional(),
  reportedAt: z.string().datetime({ offset: true }).optional(),
});
export type ModelPlacement = z.infer<typeof modelPlacementSchema>;

/** runner への起動命令・再開命令に載せる欄（`runnerStartCommandSchema`）。 */
export const placedModelsSchema = z.object({
  manager: z.string().min(1).optional(),
  worker: z.string().min(1).optional(),
});
export type PlacedModels = z.infer<typeof placedModelsSchema>;

/** 台帳の記録から、再開命令へ送る値を取り出す。設定が置いた層が1つも無ければ `undefined`（欄ごと省く）。 */
export function placedModelsOf(placement: ModelPlacement | undefined): PlacedModels | undefined {
  if (placement === undefined) return undefined;
  if (placement.manager === undefined && placement.worker === undefined) return undefined;
  return {
    ...(placement.manager === undefined ? {} : { manager: placement.manager }),
    ...(placement.worker === undefined ? {} : { worker: placement.worker }),
  };
}

export const WORKER_REPORTED_NOTE =
  '作業者の実際のモデル id は SDK の init に載らない（使用量の modelUsage のキーは層を区別しないので推定しない）';

export type LayerModelOrigin = 'setting' | 'runner';

export interface LayerModelStatus {
  /** 指定した値。設定が置いていればその値、無ければ runner が名乗った値、どちらも無ければ欄ごと無い。 */
  requested?: string;
  /** `setting`: デーモンの設定を runner へ渡した。`runner`: runner の環境変数（無ければ組み込みの既定）に任せた。 */
  origin: LayerModelOrigin;
  reported?: string;
  /** `reported` が無い理由（取れない軸を空欄や 0 にしない）。 */
  reportedNote?: string;
  mismatch: boolean;
}

export interface ManagerModelStatus {
  manager: LayerModelStatus;
  worker: LayerModelStatus;
}

export const REPORTED_NOT_YET_NOTE = 'まだ観測していない（セッションの init を受けていない）';

function layerStatus(input: {
  placed: string | undefined;
  runnerModel: string | undefined;
  reported: string | undefined;
  reportedNote: string;
}): LayerModelStatus {
  const requested = input.placed ?? input.runnerModel;
  return {
    ...(requested === undefined ? {} : { requested }),
    origin: input.placed === undefined ? 'runner' : 'setting',
    ...(input.reported === undefined
      ? { reportedNote: input.reportedNote }
      : { reported: input.reported }),
    mismatch:
      requested !== undefined &&
      input.reported !== undefined &&
      reportedModelMismatch(requested, input.reported),
  };
}

/** 委譲ごとの「指定・実際・食い違い」。材料は job の記録と、runner が hello で名乗った値だけ（既定の帯では埋めない）。 */
export function managerModelStatusOf(input: {
  placement?: ModelPlacement | undefined;
  runnerModels?: { manager?: string | undefined; worker?: string | undefined } | undefined;
}): ManagerModelStatus {
  const { placement, runnerModels } = input;
  return {
    manager: layerStatus({
      placed: placement?.manager,
      runnerModel: runnerModels?.manager,
      reported: placement?.reportedManager,
      reportedNote: REPORTED_NOT_YET_NOTE,
    }),
    worker: layerStatus({
      placed: placement?.worker,
      runnerModel: runnerModels?.worker,
      reported: undefined,
      reportedNote: WORKER_REPORTED_NOTE,
    }),
  };
}

export function describeLayerModelStatus(label: string, status: LayerModelStatus): string {
  const origin =
    status.origin === 'setting' ? '設定' : 'runner の環境変数（無ければ組み込みの既定）';
  const requested = status.requested ?? '不明（名乗りを受けていない）';
  const actual =
    status.reported === undefined
      ? `実際: ${status.reportedNote ?? '不明'}`
      : `実際: ${status.reported}`;
  return `${label} 指定 ${requested}（${origin}）/ ${actual}${status.mismatch ? ' ⚠ 指定と食い違う' : ''}`;
}

/** 1行。何も置かれていない委譲の出力を変えないため、呼び手は `placement` が無い・何も報告が無いときは呼ばない。 */
export function describeManagerModelStatus(status: ManagerModelStatus): string {
  return [
    describeLayerModelStatus('マネージャー', status.manager),
    describeLayerModelStatus('作業者', status.worker),
  ].join(' ／ ');
}

export type SettingsPlacement =
  | { kind: 'none' }
  | { kind: 'placed'; placed: PlacedModels }
  | { kind: 'unreadable'; reason: string };

/** 設定の読み取りから、マネージャー・作業者の層だけを取り出す。読めないときは `unreadable`（黙って「無し」に倒さない）。 */
export function placementFromSettings(read: ModelSettingsRead): SettingsPlacement {
  if (read.state === 'unreadable') return { kind: 'unreadable', reason: read.reason };
  const manager = read.settings.manager?.model;
  const worker = read.settings.worker?.model;
  if (manager === undefined && worker === undefined) return { kind: 'none' };
  return {
    kind: 'placed',
    placed: {
      ...(manager === undefined ? {} : { manager }),
      ...(worker === undefined ? {} : { worker }),
    },
  };
}

/** 設定が置かれているのに runner が能力を名乗っていないときの断り。runner の環境変数へ黙って落とさない。 */
export function placementRefusedMessage(runnerLabel: string, placed: PlacedModels): string {
  const layers = [
    ...(placed.manager === undefined ? [] : [`manager=${placed.manager}`]),
    ...(placed.worker === undefined ? [] : [`worker=${placed.worker}`]),
  ].join(', ');
  return (
    `モデルの設定（${layers}）が置かれているが、runner ${runnerLabel} はモデルの受け取りを名乗っていない（版が古い）。` +
    'runner の環境変数のモデルへ黙って落とさず、起こすのを止めた。runner を新しい版へ上げるか、設定を外す' +
    `（${MODEL_SETTINGS_APPLIES_FROM}）`
  );
}
