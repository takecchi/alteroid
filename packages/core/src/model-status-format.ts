// zod・SDK を読むものを足さない: CLI の軽い口（`cli-light.ts`）から出すため。委譲ごとの「指定・実際・食い違い」の型と字面の持ち主はここで、
// `model-placement.ts`（zod を読む）から切り出した。出力は1文字も変えていない（Web・manager_list・CLI が同じ字面を引く）。

export type LayerModelOrigin = 'setting' | 'runner' | 'delegation';

const ORIGIN_LABELS: Record<LayerModelOrigin, string> = {
  setting: '設定',
  runner: 'runner の環境変数（無ければ組み込みの既定）',
  delegation: '委譲ごとの指定',
};

/**
 * 作業者の層に既定のモデルは無い。人間が置かなければ Claude Code 標準のまま（マネージャーのモデルを継ぐ）。表示の文言の正本。
 * 作業者の層は「指定なし」と「Sonnet などを置いた」が別の状態で、後者を 0 や偽の値で表さない。
 */
export const WORKER_MODEL_UNSET_LABEL = '指定なし（マネージャーのモデルを継ぐ）';

export interface LayerModelStatus {
  /** 指定した値。設定が置いていればその値、無ければ runner が名乗った値、どちらも無ければ欄ごと無い。 */
  requested?: string | undefined;
  /** 作業者の層だけ。人間がどこにも置いていない（マネージャーのモデルを継ぐ）。`requested` が無い理由が「名乗りを受けていない」ではないことを示す。 */
  inheritsManager?: true | undefined;
  /**
   * `setting`: デーモンの設定を runner へ渡した。`runner`: runner の環境変数（無ければ組み込みの既定）に任せた。
   * `delegation`: クローンが `manager_start` / `manager_send` で、この委譲だけに指定した（設定より優先する）。
   */
  origin: LayerModelOrigin;
  reported?: string | undefined;
  /** `reported` が無い理由（取れない軸を空欄や 0 にしない）。 */
  reportedNote?: string | undefined;
  mismatch: boolean;
}

export interface ManagerModelStatus {
  manager: LayerModelStatus;
  worker: LayerModelStatus;
}

export function describeLayerModelStatus(label: string, status: LayerModelStatus): string {
  const origin = ORIGIN_LABELS[status.origin];
  const actual =
    status.reported === undefined
      ? `実際: ${status.reportedNote ?? '不明'}`
      : `実際: ${status.reported}`;
  // 指定が無いのは「名乗りを受けていない」ではなく「人間がどこにも置いていない」: 出所の括弧を付けない（置いた出所が無い）
  if (status.requested === undefined && status.inheritsManager === true) {
    return `${label} ${WORKER_MODEL_UNSET_LABEL} / ${actual}${status.mismatch ? ' ⚠ 指定と食い違う' : ''}`;
  }
  const requested = status.requested ?? '不明（名乗りを受けていない）';
  return `${label} 指定 ${requested}（${origin}）/ ${actual}${status.mismatch ? ' ⚠ 指定と食い違う' : ''}`;
}

/** 1行。何も置かれていない委譲の出力を変えないため、呼び手は `placement` が無い・何も報告が無いときは呼ばない。 */
export function describeManagerModelStatus(status: ManagerModelStatus): string {
  return [
    describeLayerModelStatus('マネージャー', status.manager),
    describeLayerModelStatus('作業者', status.worker),
  ].join(' ／ ');
}
