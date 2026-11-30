import { constants } from 'node:buffer';

/**
 * 文字列1本に収まる長さ（UTF-16 の単位）の上限。UTF-8 の1バイトから戻る字は高々1単位なので、本文のバイト数がこれ以下なら1本に読める。
 * resume の本文は主セッションの生ログ（`entries`）を全件運び、これには予算が無いので、長く続いた委譲ではこれを超える（実測 5.45 億字）。
 */
export const MAX_STRING_CHARS = constants.MAX_STRING_LENGTH;

/** 本文が JSON として読めなかった（形が崩れている・1つの値が文字列の上限を超えている）。`message` に本文の中身は載せない。 */
export class ResumeBodyError extends Error {}

const QUOTE = 0x22;
const BACKSLASH = 0x5c;
const COMMA = 0x2c;
const COLON = 0x3a;
const OPEN_OBJECT = 0x7b;
const CLOSE_OBJECT = 0x7d;
const OPEN_ARRAY = 0x5b;
const CLOSE_ARRAY = 0x5d;

/**
 * resume の本文を読む。`maxStringChars` バイト以下なら1本の文字列にして `JSON.parse` する（今までと同じ）。
 * 超えるなら、最上位のオブジェクトの欄ごとに切り、`entries` は要素ごとに切って、切った1片ずつ `JSON.parse` する:
 * 1本にすると V8 が文字列を作れず、hono の検証器がそれを `Malformed JSON in request body` の 400 に化けさせて、大きな委譲が二度と resume できなくなったため。
 * 切る位置は JSON の構造の字（ASCII）だけで決まり、UTF-8 の多バイト文字の途中には来ない（多バイト文字のバイトは全部 0x80 以上）。
 * 切った片は1片ずつ `JSON.parse` が検めるので、受け付けた本文は全体としても正しい JSON で、値は `JSON.parse(全体)` と同じになる。
 */
export function parseResumeBody(bytes: Uint8Array, maxStringChars = MAX_STRING_CHARS): unknown {
  // 1本で読める大きさなら今までの道を通す: 切って読む道は、1本で読めない本文のためだけのもの
  if (bytes.byteLength <= maxStringChars) return parseText(new TextDecoder().decode(bytes));
  return new SplittingReader(bytes, maxStringChars).readTopLevelObject();
}

function parseText(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    // 構文の誤りの文言を返さない: V8 の文言は本文の一部を引用するため
    throw new ResumeBodyError('JSON の形が崩れている');
  }
}

class SplittingReader {
  readonly #bytes: Uint8Array;
  readonly #maxStringChars: number;
  readonly #decoder = new TextDecoder();

  constructor(bytes: Uint8Array, maxStringChars: number) {
    this.#bytes = bytes;
    this.#maxStringChars = maxStringChars;
  }

  readTopLevelObject(): Record<string, unknown> {
    const bytes = this.#bytes;
    // 先頭の BOM は読み飛ばす: 1本で読む道（`TextDecoder`）も落とすので、大きさで読み方が変わらないように揃える
    let i = bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf ? 3 : 0;
    i = this.#skipWhitespace(i);
    this.#expect(i, OPEN_OBJECT);
    i = this.#skipWhitespace(i + 1);
    const result: Record<string, unknown> = {};
    if (bytes[i] === CLOSE_OBJECT) {
      i += 1;
    } else {
      for (;;) {
        this.#expect(i, QUOTE);
        const keyEnd = this.#endOfString(i);
        const key = this.#parseSlice(i, keyEnd);
        if (typeof key !== 'string') throw new ResumeBodyError('JSON の形が崩れている');
        i = this.#skipWhitespace(keyEnd);
        this.#expect(i, COLON);
        i = this.#skipWhitespace(i + 1);
        let value: unknown;
        if (key === 'entries' && bytes[i] === OPEN_ARRAY) {
          [value, i] = this.#readArrayByElement(i);
        } else {
          const end = this.#endOfValue(i);
          value = this.#parseSlice(i, end);
          i = end;
        }
        // 代入ではなく自前の欄として置く: `__proto__` の欄を `JSON.parse` と同じく1つの欄として残すため（代入するとプロトタイプが差し替わる）
        Object.defineProperty(result, key, {
          value,
          writable: true,
          enumerable: true,
          configurable: true,
        });
        i = this.#skipWhitespace(i);
        if (bytes[i] === COMMA) {
          i = this.#skipWhitespace(i + 1);
          continue;
        }
        this.#expect(i, CLOSE_OBJECT);
        i += 1;
        break;
      }
    }
    if (this.#skipWhitespace(i) !== bytes.length)
      throw new ResumeBodyError('JSON の形が崩れている');
    return result;
  }

  #readArrayByElement(start: number): [unknown[], number] {
    const bytes = this.#bytes;
    const items: unknown[] = [];
    let i = this.#skipWhitespace(start + 1);
    if (bytes[i] === CLOSE_ARRAY) return [items, i + 1];
    for (;;) {
      const end = this.#endOfValue(i);
      items.push(this.#parseSlice(i, end));
      i = this.#skipWhitespace(end);
      if (bytes[i] === COMMA) {
        i = this.#skipWhitespace(i + 1);
        continue;
      }
      this.#expect(i, CLOSE_ARRAY);
      return [items, i + 1];
    }
  }

  #parseSlice(start: number, end: number): unknown {
    if (end - start > this.#maxStringChars) {
      throw new ResumeBodyError(
        `1つの値が ${String(end - start)} バイトあり、文字列1本の上限（${String(this.#maxStringChars)} 字）を超えている`,
      );
    }
    return parseText(this.#decoder.decode(this.#bytes.subarray(start, end)));
  }

  /** `start` から始まる値の終わり（直後の位置）。中身の正しさは見ない（`#parseSlice` の `JSON.parse` が検める）。 */
  #endOfValue(start: number): number {
    const bytes = this.#bytes;
    const first = bytes[start];
    if (first === QUOTE) return this.#endOfString(start);
    if (first === OPEN_OBJECT || first === OPEN_ARRAY) {
      let depth = 0;
      let i = start;
      while (i < bytes.length) {
        const byte = bytes[i];
        if (byte === QUOTE) {
          i = this.#endOfString(i);
          continue;
        }
        if (byte === OPEN_OBJECT || byte === OPEN_ARRAY) depth += 1;
        else if (byte === CLOSE_OBJECT || byte === CLOSE_ARRAY) depth -= 1;
        i += 1;
        if (depth === 0) return i;
      }
      throw new ResumeBodyError('JSON の形が崩れている（閉じていない）');
    }
    let i = start;
    while (i < bytes.length) {
      const byte = bytes[i]!;
      if (byte === COMMA || byte === CLOSE_OBJECT || byte === CLOSE_ARRAY || isWhitespace(byte))
        break;
      i += 1;
    }
    if (i === start) throw new ResumeBodyError('JSON の形が崩れている');
    return i;
  }

  /** `start`（開きの `"`）から始まる文字列の終わり（閉じの `"` の直後）。 */
  #endOfString(start: number): number {
    const bytes = this.#bytes;
    let from = start + 1;
    for (;;) {
      const quote = bytes.indexOf(QUOTE, from);
      if (quote < 0) throw new ResumeBodyError('JSON の形が崩れている（文字列が閉じていない）');
      let backslashes = 0;
      for (let k = quote - 1; k > start && bytes[k] === BACKSLASH; k -= 1) backslashes += 1;
      if (backslashes % 2 === 0) return quote + 1;
      from = quote + 1;
    }
  }

  #skipWhitespace(start: number): number {
    let i = start;
    while (i < this.#bytes.length && isWhitespace(this.#bytes[i]!)) i += 1;
    return i;
  }

  #expect(at: number, byte: number): void {
    if (this.#bytes[at] !== byte) throw new ResumeBodyError('JSON の形が崩れている');
  }
}

function isWhitespace(byte: number): boolean {
  return byte === 0x20 || byte === 0x09 || byte === 0x0a || byte === 0x0d;
}
