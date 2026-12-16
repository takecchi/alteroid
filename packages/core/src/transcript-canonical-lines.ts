import {
  eachLine,
  LOOP_YIELD_CHARS,
  runSteps,
  runStepsYielding,
  type YieldingSteps,
} from './loop-yield.js';

/**
 * 退避（archive）へ書く生ログの本文の各行を、オブジェクトのキーの順だけ揃えた形へ直す。
 *
 * **なぜ要るか:** クローンの生ログは PG のセッションストア（`session_entries.entry` は jsonb）にも積まれ、resume のたびに
 * SDK がストアの行から生ログを書き出し直す。jsonb はキーの書いた順を保たないので、書き出し直した行は CLI が最初に書いた行と
 * 字面が違い、resume 後の最初の退避が前の退避と先頭で合わず `diverged` になる（`archive-continuity.ts`）。`diverged` は
 * 畳み込みの含有の鎖を切るので、その直前の写しが1行ずつ畳まれずに残り続けていた。両方の本文を同じ順に揃えれば、
 * バイト単位の先頭一致の判定はそのままで `continues` に戻る。
 *
 * - **キーの順だけを変える。** `JSON.stringify(JSON.parse(line)) === line` の行（JS の標準の直列化のままの行）だけを直す。
 *   空白・エスケープ・数の書き方が標準と違う行は、直すと中身の字面まで変わりうるので触らない。
 * - **JSON として読めない行・空行・末尾の欠けた行は字面のまま通す。** 落とさない。
 * - **触らない行は元の文字列から切り出して繋ぐ。** 1行も変わらなければ元の文字列をそのまま返す（`transcript-image-redaction.ts` と同じ形）。
 * - **決定的にする。** 同じ入力は同じ出力で、2回当てても変わらない。
 * - 揃えるのは退避に書く本文だけ。SDK に渡す生ログ・`session_entries` には当てない（resume の正本の形を変えないため）。
 */

function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (typeof value !== 'object' || value === null) return value;
  const record = value as Record<string, unknown>;
  // `Object.fromEntries` で作る: 代入で組むと `__proto__` というキーが自前のプロパティにならず、プロトタイプを差し替えてしまうため
  return Object.fromEntries(
    Object.keys(record)
      .sort()
      .map((key) => [key, sortKeys(record[key])]),
  );
}

/** 1行をキーの順を揃えた形へ直す。直せない行・直すと字面の中身まで変わりうる行は、そのまま返す。 */
export function canonicalTranscriptLine(line: string): string {
  // 生ログの行はオブジェクトなので、`{` で始まらない行は読まない（読む手間を省く）
  if (!line.startsWith('{')) return line;
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return line;
  }
  if (JSON.stringify(parsed) !== line) return line;
  const sorted = JSON.stringify(sortKeys(parsed));
  return sorted === line ? line : sorted;
}

function* canonicalSteps(body: string, yieldChars: number): YieldingSteps<string> {
  const parts: string[] = [];
  let copiedUpTo = 0;
  yield* eachLine(body, yieldChars, (line, start, end) => {
    const replaced = canonicalTranscriptLine(line);
    if (replaced === line) return;
    parts.push(body.slice(copiedUpTo, start), replaced);
    copiedUpTo = end;
  });
  if (parts.length === 0) return body;
  parts.push(body.slice(copiedUpTo));
  return parts.join('');
}

export function canonicalizeTranscriptLines(body: string): string {
  return runSteps(canonicalSteps(body, LOOP_YIELD_CHARS));
}

/** {@link canonicalizeTranscriptLines} と同じ結果を、約 `yieldChars` 字ごとにループへ順番を返しながら作る（生ログは数十 MB に育つ）。 */
export function canonicalizeTranscriptLinesYielding(
  body: string,
  yieldChars: number = LOOP_YIELD_CHARS,
): Promise<string> {
  return runStepsYielding(canonicalSteps(body, yieldChars));
}
