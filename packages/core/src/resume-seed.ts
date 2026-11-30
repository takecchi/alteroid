/**
 * 同梱の CLI は、生ログの jsonl が一定のバイト数を超えると、読み込みのときに要約の境目より前の会話の行を捨てる。
 * その捨てる分を、デーモンが runner へ送らずに済ませるための純粋関数（行の分類と、resume の材料の選び出し）。
 *
 * 写し: CLI 2.1.318（SDK 0.3.318 同梱）の `SKIP_PRECOMPACT_THRESHOLD = 5242880`
 */
export const SKIP_PRECOMPACT_THRESHOLD_BYTES = 5_242_880;

/**
 * - `boundary`: 全体の要約の境目（`compact_boundary`。部分要約の印を持たない）
 * - `partial_boundary`: 部分要約の境目（`compactMetadata.preservedSegment` か `preservedMessages` を持つ）。CLI はこれより前を捨てない
 * - `nonchain`: `parentUuid` を自分のキーとして持たない行（題名・file-history-snapshot など。会話の鎖に乗らず、CLI は境目を越えて残す）
 * - `chain`: それ以外
 */
export type SessionEntryKind = 'boundary' | 'partial_boundary' | 'nonchain' | 'chain';

export function classifySessionEntry(entry: unknown): SessionEntryKind {
  if (typeof entry !== 'object' || entry === null) return 'nonchain';
  const record = entry as Record<string, unknown>;
  if (record.type === 'system' && record.subtype === 'compact_boundary') {
    const metadata = record.compactMetadata;
    const meta =
      typeof metadata === 'object' && metadata !== null
        ? (metadata as Record<string, unknown>)
        : undefined;
    // `?.` の意味で見る: 値が null でも undefined でも「持たない」ではなく、CLI は真偽で見る
    if (meta?.preservedSegment || meta?.preservedMessages) return 'partial_boundary';
    return 'boundary';
  }
  return Object.hasOwn(record, 'parentUuid') ? 'chain' : 'nonchain';
}

/** runner が書く1行のバイト数（`JSON.stringify` + 改行。`runner-resume-config-dir.ts` の `jsonlLines` と同じ形）。 */
export function sessionEntryLineBytes(entry: unknown): number {
  return Buffer.byteLength(JSON.stringify(entry)) + 1;
}

/**
 * resume の材料を選ぶ。行ごとのバイトの合計が閾値以下なら全部。
 * 超えるなら、最後の `boundary`（partial は数えない）より前は `nonchain` だけを残し、その行から後は全部返す。`boundary` が無ければ全部。
 */
export function selectResumeSeed<T>(entries: readonly T[]): T[] {
  let total = 0;
  for (const entry of entries) total += sessionEntryLineBytes(entry);
  if (total <= SKIP_PRECOMPACT_THRESHOLD_BYTES) return [...entries];
  let boundaryIndex = -1;
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    if (classifySessionEntry(entries[i]) === 'boundary') {
      boundaryIndex = i;
      break;
    }
  }
  if (boundaryIndex < 0) return [...entries];
  return entries.filter(
    (entry, index) => index >= boundaryIndex || classifySessionEntry(entry) === 'nonchain',
  );
}
