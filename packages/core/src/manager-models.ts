import { ANTHROPIC_ROUTE_NONE_LINE } from './anthropic-route-env.js';
import { WORKER_MODEL_UNSET_LABEL } from './model-status-format.js';
import type { ManagerPool } from './manager.js';
import {
  describeManagerModelStatus,
  managerModelStatusOf,
  type ManagerModelStatus,
  type ModelPlacement,
} from './model-placement.js';

type ManagerModelSource = Pick<ManagerPool, 'runnerReportedModels'>;

export interface ManagerModels {
  managerModel?: string;
  workerModel?: string;
  /** 指定（出所つき）・SDK が報告した実際の id・食い違い。起こした時点の記録か報告が在る委譲だけに付く。 */
  modelStatus?: ManagerModelStatus;
}

/**
 * runner が `hello` で名乗った値を返す。デーモンの環境変数や既定の帯では埋めない: 動いていないモデルを名乗ることになるため。
 * 起こした時点で設定が置いたモデルが在る層は、その値（実際に載せた値）を `managerModel` / `workerModel` にし、`modelStatus` を足す。
 */
export function managerModelsOf(
  pool: ManagerModelSource | undefined,
  summary: { runnerId?: string | undefined; modelPlacement?: ModelPlacement | undefined },
): ManagerModels {
  const models =
    summary.runnerId === undefined ? undefined : pool?.runnerReportedModels(summary.runnerId);
  const placement = summary.modelPlacement;
  const managerModel = placement?.manager ?? models?.manager;
  const workerModel = placement?.worker ?? models?.worker;
  return {
    ...(managerModel === undefined ? {} : { managerModel }),
    ...(workerModel === undefined ? {} : { workerModel }),
    ...(placement === undefined
      ? {}
      : { modelStatus: managerModelStatusOf({ placement, runnerModels: models }) }),
  };
}

export const MODEL_UNKNOWN_LABEL = '不明（名乗りを受けていない）';

export function describeManagerModels(models: ManagerModels): string {
  if (models.modelStatus !== undefined) return describeManagerModelStatus(models.modelStatus);
  // マネージャーを名乗る runner が作業者を名乗らないのは「人間がどこにも置いていない」。名乗りを受けていない「不明」とは別
  const worker =
    models.workerModel ?? (models.managerModel === undefined ? '不明' : WORKER_MODEL_UNSET_LABEL);
  return `マネージャー ${models.managerModel ?? '不明'} / 作業者 ${worker}`;
}

interface RunnerModelSource extends ManagerModelSource {
  runners(): Promise<{
    runners: readonly { label: string; state: string; runnerId?: string }[];
  }>;
}

export const RUNNER_MODELS_UNVERIFIED =
  'runner のモデルを確かめられなかった（マネージャー層・作業者層のモデルは不明）';

// 名乗りの無い runner は既定の帯で埋めず「不明」と書く: 動いていないモデルを名乗ることになるため。
export async function collectRunnerModelLines(pool: RunnerModelSource): Promise<string[]> {
  try {
    const fleet = await pool.runners();
    const lines: string[] = [];
    for (const runner of fleet.runners) {
      if (runner.runnerId === undefined) continue;
      if (runner.state !== 'connected' && runner.state !== 'vacating') continue;
      const models = managerModelsOf(pool, runner);
      const named =
        models.managerModel === undefined && models.workerModel === undefined
          ? MODEL_UNKNOWN_LABEL
          : describeManagerModels(models);
      lines.push(`runner ${runner.label === '' ? runner.runnerId : runner.label}: ${named}`);
    }
    return lines;
  } catch {
    return [RUNNER_MODELS_UNVERIFIED];
  }
}

interface RunnerRouteSource extends Pick<ManagerPool, 'runnerReportedAnthropicRoute'> {
  runners(): Promise<{
    runners: readonly { label: string; state: string; runnerId?: string }[];
  }>;
}

// 「何も置かれていない」（`[]`）とは別に言う。
export const RUNNER_ROUTE_UNREPORTED_LABEL = '名乗っていない（古い runner）';

export async function collectRunnerRouteLines(pool: RunnerRouteSource): Promise<string[]> {
  try {
    const fleet = await pool.runners();
    const lines: string[] = [];
    for (const runner of fleet.runners) {
      if (runner.runnerId === undefined) continue;
      if (runner.state !== 'connected' && runner.state !== 'vacating') continue;
      const head = `runner ${runner.label === '' ? runner.runnerId : runner.label}:`;
      const reported = pool.runnerReportedAnthropicRoute(runner.runnerId);
      if (reported === undefined) {
        lines.push(`${head} ${RUNNER_ROUTE_UNREPORTED_LABEL}`);
      } else if (reported.length === 0) {
        lines.push(`${head} ${ANTHROPIC_ROUTE_NONE_LINE}`);
      } else {
        lines.push(head, ...reported.map((line) => `  ${line}`));
      }
    }
    return lines;
  } catch {
    return [RUNNER_MODELS_UNVERIFIED];
  }
}
