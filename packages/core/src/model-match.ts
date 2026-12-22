import { modelFamilyOf, modelFamilySchema } from './token-model-scope.js';

// `[1m]` のような接尾辞は別名にも完全な id にも付く。比べるのは接尾辞を除いた部分
function withoutSuffix(model: string): string {
  return model.replace(/\[[^\]]*\]$/, '').trim();
}

// 別名（`opus` など）は SDK が版へ解決するので、返ってきた id と文字列では比べない。完全な id だけを文字列で比べる
function isFullModelId(model: string): boolean {
  const base = withoutSuffix(model).toLowerCase();
  return !(modelFamilySchema.options as readonly string[]).includes(base);
}

// 前方一致にしない: `claude-opus-5-5` を頼んで `claude-opus-5` が答えても一致に見え、版の取り違えを見逃すため
const DATE_SUFFIX = /^-\d{8}$/;

function sameOrDated(longer: string, base: string): boolean {
  return (
    longer === base || (longer.startsWith(base) && DATE_SUFFIX.test(longer.slice(base.length)))
  );
}

/**
 * 指定したモデルが、SDK の報告した実際のモデルと食い違っていないか。設定の確認（`model-trial.ts`）と、走っている委譲・クローンの
 * 「指定と実際」の表示（`model-placement.ts`）が同じ規則を使う（2か所に書くと片方だけ直って食い違う）。
 * - 指定が帯の名前（`opus`）: 報告された id の系列（`modelFamilyOf`）が同じなら一致。報告に系列の語が無ければ判定できないので食い違いにしない
 *   （`ANTHROPIC_DEFAULT_OPUS_MODEL` で別名を別の id へ固定した構成を、偽の食い違いにしない）
 * - 指定が完全な id: 日付の接尾辞（`claude-opus-5-5-20260101`）と `[1m]` を許して一致
 * 食い違いは、指定が黙って別のモデルに置き換わった疑い。
 */
export function reportedModelMismatch(requested: string, reported: string): boolean {
  if (!isFullModelId(requested)) {
    const wanted = modelFamilyOf(withoutSuffix(requested));
    const got = modelFamilyOf(reported);
    return wanted !== undefined && got !== undefined && wanted !== got;
  }
  const want = withoutSuffix(requested).toLowerCase();
  const got = withoutSuffix(reported).toLowerCase();
  return !(sameOrDated(got, want) || sameOrDated(want, got));
}
