// 選べるモデルの一覧に、alteroid が組み込みで持つ候補。人間がプルダウンから選べるようにするためだけの置き場である。
//
// 出所（観測 2026-12-24）: Anthropic 公式の Models overview と各モデルのページ（Claude API ID）、および
// 同梱の Claude Code（@anthropic-ai/claude-agent-sdk 0.3.357 の linux-x64 実行体）の文字列。id は推測で書かない。
//
// 指定できる値をこの一覧で絞るものではない（`parseModelSettingValue` の方針どおり。一覧に無い id も手で入力でき、保存の前に確かめる）。
// SDK の supportedModels や Models API が報告しないときも、人間が選べるように置く。
export const BUILTIN_MODEL_CANDIDATES: readonly { readonly id: string; readonly displayName: string }[] =
  [
    { id: 'claude-opus-5-6', displayName: 'Claude Opus 5.6' },
    { id: 'claude-opus-5-5', displayName: 'Claude Opus 5.5' },
    { id: 'claude-fable-5-2', displayName: 'Claude Fable 5.2' },
    { id: 'claude-sonnet-5-6', displayName: 'Claude Sonnet 5.6' },
    { id: 'claude-sonnet-5-5', displayName: 'Claude Sonnet 5.5' },
    { id: 'claude-haiku-5-5', displayName: 'Claude Haiku 5.5' },
  ];
