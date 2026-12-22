import { z } from 'zod';

/**
 * モデルを人間が指定できる層。蒸留（クローンのセッションと同じモデルに従う）と peer の Codex（許可一覧の仕組み）は含めない。
 * 保存は層の名前をキーにした写像（`ModelSettingStore`）で、後から層を足してもストアの形は変わらない。受け付ける3つへ絞るのは API の側。
 */
export const MODEL_SETTING_LAYERS = ['clone', 'manager', 'worker'] as const;
export type ModelSettingLayer = (typeof MODEL_SETTING_LAYERS)[number];

export function isModelSettingLayer(value: string): value is ModelSettingLayer {
  return (MODEL_SETTING_LAYERS as readonly string[]).includes(value);
}

export const MODEL_SETTING_MAX_LENGTH = 128;

/** 画面・CLI・API が同じ文言を出すため core に置く。 */
export const MODEL_SETTINGS_APPLIES_FROM =
  '次に起こすセッション・次の委譲から効く（走っているセッションはそのまま）';

export const modelSettingSchema = z.object({
  model: z.string().min(1),
  updatedAt: z.string().datetime({ offset: true }),
  // 誰が変えたか（`describeActor` の文字列）。日誌と同じ言い方で残す
  updatedBy: z.string().min(1),
});
export type ModelSetting = z.infer<typeof modelSettingSchema>;

export type ModelSettingsRead =
  | { state: 'ok'; settings: Record<string, ModelSetting> }
  | { state: 'unreadable'; reason: string };

// 空白・制御文字（NUL を含む）を含まない1語。ゼロ幅や不可視の空白も弾く: 見えない文字が入ったモデル名は目で見て直せない
const FORBIDDEN_IN_MODEL = /[\p{Cc}\p{Cf}\p{Z}]/u;

export type ParsedModelSetting = { ok: true; model: string } | { ok: false; reason: string };

/**
 * 値の検証。既知のモデル名の一覧では絞らない: 一覧に無い名前を断ると、SDK が新モデルを増やすたびに人間が選べなくなる
 * （north_star 禁止1。`model-tier.ts`）。帯の名前（`opus`）も、版まで含む id（`claude-opus-5-5`）も、`[1m]` 付きも通る。
 * 存在するかは保存の前の本物の1ターンで確かめる（`model-trial.ts`）。
 */
export function parseModelSettingValue(raw: string): ParsedModelSetting {
  const model = raw.trim();
  if (model.length === 0) return { ok: false, reason: 'モデルが空' };
  if ([...model].length > MODEL_SETTING_MAX_LENGTH) {
    return { ok: false, reason: `モデルは ${String(MODEL_SETTING_MAX_LENGTH)} 字まで` };
  }
  if (FORBIDDEN_IN_MODEL.test(model)) {
    return { ok: false, reason: 'モデルに空白や制御文字は使えない' };
  }
  return { ok: true, model };
}
