import { z } from 'zod';

import { reportedModelMismatch } from './model-match.js';
import { MODEL_SETTINGS_APPLIES_FROM, type ModelSettingsRead } from './model-settings.js';
import {
  describeLayerModelStatus,
  describeManagerModelStatus,
  type LayerModelOrigin,
  type LayerModelStatus,
  type ManagerModelStatus,
} from './model-status-format.js';

/**
 * 委譲を起こした時点でデーモンが決めたモデルの指定と、SDK が報告した実際のモデル。委譲（job）の記録に残す。
 * `manager` / `worker` は「設定が置いていた値」だけを持つ（無い層は runner の環境変数に任せた）。resume はこの値を送る:
 * 途中で設定を変えても、走行中・再開の委譲は起こした時点の値のまま。
 */
export const modelPlacementSchema = z.object({
  manager: z.string().min(1).optional(),
  worker: z.string().min(1).optional(),
  placedAt: z.string().datetime({ offset: true }).optional(),
  /**
   * `manager` の出所。`'delegation'` は、クローンが `manager_start` / `manager_send` でこの委譲だけに指定した値（設定より優先する）。
   * 欄が無い記録（この欄を足す前に起こした委譲）は従来どおり設定が置いた値と読む。
   */
  managerOrigin: z.enum(['delegation']).optional(),
  /** 走っているセッションを `setModel` で切り替えた時刻。`reportedManager` は切り替え前の init の値なので、切り替えた時点で捨てる。 */
  managerSwitchedAt: z.string().datetime({ offset: true }).optional(),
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

export const REPORTED_NOT_YET_NOTE = 'まだ観測していない（セッションの init を受けていない）';

function layerStatus(input: {
  placed: string | undefined;
  placedOrigin?: 'delegation' | undefined;
  runnerModel: string | undefined;
  reported: string | undefined;
  reportedNote: string;
  inheritsManager?: boolean;
}): LayerModelStatus {
  const requested = input.placed ?? input.runnerModel;
  return {
    ...(requested === undefined ? {} : { requested }),
    ...(requested === undefined && input.inheritsManager === true
      ? { inheritsManager: true as const }
      : {}),
    origin: input.placed === undefined ? 'runner' : (input.placedOrigin ?? 'setting'),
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
      placedOrigin: placement?.managerOrigin,
      runnerModel: runnerModels?.manager,
      reported: placement?.reportedManager,
      reportedNote:
        placement?.managerSwitchedAt === undefined
          ? REPORTED_NOT_YET_NOTE
          : `${placement.managerSwitchedAt} に走行中のセッションを切り替えた。切り替え後の init はまだ観測していない`,
    }),
    worker: layerStatus({
      placed: placement?.worker,
      runnerModel: runnerModels?.worker,
      reported: undefined,
      reportedNote: WORKER_REPORTED_NOTE,
      // マネージャーを名乗る runner は作業者も名乗る版（従来）。作業者だけ無いのは「人間がどこにも置いていない」
      inheritsManager: runnerModels?.manager !== undefined,
    }),
  };
}

export { describeLayerModelStatus, describeManagerModelStatus };
export type { LayerModelOrigin, LayerModelStatus, ManagerModelStatus };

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

/** 委譲ごとの指定（`manager_start` / `manager_send` の `model`）を、`model-placement` を名乗らない runner へ渡せないときの断り。設定向けの文言（下）とは別。 */
export function delegationModelRefusedMessage(runnerLabel: string, model: string): string {
  return (
    `この委譲のマネージャーのモデルに ${model} が指定されているが、runner ${runnerLabel} はモデルの受け取りを名乗っていない（版が古い）。` +
    'runner の環境変数のモデルへ黙って落とさず、起こす・再開するのを止めた。runner を新しい版へ上げるか、model を省くこと'
  );
}

/** 走っているセッションのモデルを切り替える口（`manager-set-model`）を名乗らない runner への断り。メッセージも届けていない。 */
export function delegationModelSwitchRefusedMessage(runnerLabel: string, model: string): string {
  return (
    `この委譲は走っているので、マネージャーのモデルを ${model} へ切り替えるには runner の切り替えの口（manager-set-model）が要るが、` +
    `runner ${runnerLabel} はそれを名乗っていない（版が古い）。切り替えていないし、本文も届けていない。` +
    'runner を新しい版へ上げるか、委譲が止まってから送る（再開のときは指定したモデルで入り直す）か、model を省くこと'
  );
}

/** 台帳の記録へ、委譲ごとのマネージャーのモデルを書いた新しい記録を返す。`reportedManager` は古い id なので捨てる（実際との食い違いを誤って出さない）。 */
export function withDelegationManagerModel(
  placement: ModelPlacement | undefined,
  model: string,
  at: string,
  how: 'placed' | 'switched',
): ModelPlacement {
  // 欄を足したときにここで黙って持ち越さないよう、残す欄（作業者の指定）だけを名指しで写す
  return {
    ...(placement?.worker === undefined ? {} : { worker: placement.worker }),
    manager: model,
    managerOrigin: 'delegation',
    placedAt: how === 'placed' ? at : (placement?.placedAt ?? at),
    ...(how === 'switched' ? { managerSwitchedAt: at } : {}),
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
