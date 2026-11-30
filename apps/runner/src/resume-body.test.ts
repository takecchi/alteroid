import { describe, expect, it } from 'vitest';

import { MAX_STRING_CHARS, parseResumeBody, ResumeBodyError } from './resume-body.js';

const utf8 = (text: string) => new TextEncoder().encode(text);

// 上限を本文全体より1だけ小さくして、「1本で読めない」側（切って読む道）を通す。切った片はどれも全体より短いので上限に収まる
const splitting = (bytes: Uint8Array) => parseResumeBody(bytes, bytes.byteLength - 1);

const SAMPLES: string[] = [
  JSON.stringify({
    entries: [
      { type: 'user', uuid: 'u-1', message: { content: '続き🙂"引用"\\と\n改行' } },
      { type: 'assistant', nested: [[1, 2], { a: [] }, {}], n: -1.5e3, t: true, f: false, z: null },
      'ただの文字列 } ] , :',
      42,
      null,
    ],
    managerId: 'mgr-1',
    sessionId: 'sess-1',
    cwd: '/workspace',
    request: '元の依頼',
    message: '短い1文',
    subagents: [{ subpath: 'subagents/agent-a', entries: [{ type: 'user' }] }],
  }),
  // 欄の順が違う・entries が空・空白と改行で整形されている
  `  {\n\t"managerId" : "mgr-1" ,\r\n "entries" : [ ] , "x": {"entries": [1, 2]} }  `,
  // entries が無い
  JSON.stringify({ managerId: 'mgr-1', request: 'r' }),
  // entries が配列でない（切らずにそのまま読む）
  JSON.stringify({ entries: { not: 'array' }, managerId: 'mgr-1' }),
  // 同じ欄が2回（JSON.parse は後のほうを採る）
  '{"managerId":"old","managerId":"new","entries":[1],"entries":[2,3]}',
  // 文字列の中の、逃がした逆斜線と引用符の並び
  JSON.stringify({ entries: ['\\', '\\"', '"\\\\"', 'a\\'], managerId: 'm' }),
  '{}',
  // 先頭の BOM（1本で読む道の TextDecoder は落とす）
  '\uFEFF{"entries":[1],"managerId":"m"}',
];

describe('parseResumeBody: 1本で読めない大きさの本文を、切って読む', () => {
  it.each(SAMPLES.map((text, index) => [index, text]))(
    '切って読んだ値は、1本の文字列を JSON.parse した値と同じ（例 %i）',
    (_index, text) => {
      const expected: unknown = JSON.parse(text.replace(/^\uFEFF/, ''));
      expect(splitting(utf8(text))).toEqual(expected);
      expect(parseResumeBody(utf8(text))).toEqual(expected);
    },
  );

  it('`__proto__` の欄はプロトタイプを差し替えず、JSON.parse と同じく1つの欄として残る', () => {
    const text = '{"__proto__":{"polluted":true},"entries":[]}';
    const value = splitting(utf8(text)) as Record<string, unknown>;
    expect(Object.getPrototypeOf(value)).toBe(Object.prototype);
    expect((value as { polluted?: unknown }).polluted).toBeUndefined();
    expect(Object.keys(value)).toEqual(Object.keys(JSON.parse(text) as object));
    expect(value['__proto__']).toEqual({ polluted: true });
  });

  it.each([
    ['閉じていない', '{"entries":[1,2'],
    ['要素の間の区切りが無い', '{"entries":[1 2]}'],
    ['欄の名前が文字列でない', '{entries:[1]}'],
    ['後ろにごみ', '{"entries":[]} x'],
    ['要素が JSON でない', '{"entries":[{"a":}]}'],
    ['括弧の対応が崩れている', '{"entries":[{"a":1]]}'],
    ['文字列が閉じていない', '{"entries":["abc]}'],
    ['空', ''],
  ])('形が崩れた本文（%s）は ResumeBodyError で断る', (_label, text) => {
    // 空の本文は「全体より1小さい」上限が作れないので 0 で切る道へ入れる
    expect(() => parseResumeBody(utf8(text), Math.max(0, utf8(text).byteLength - 1))).toThrow(
      ResumeBodyError,
    );
    // 1本で読む道も、同じ種類の誤りで断る（hono の文言には戻らない）
    expect(() => parseResumeBody(utf8(text))).toThrow(ResumeBodyError);
  });

  it('切って読む道は、最上位がオブジェクトでない本文を断る（1本で読む道は読めて、schema が形の誤りで断る）', () => {
    expect(() => splitting(utf8('[1,2]'))).toThrow(ResumeBodyError);
    expect(parseResumeBody(utf8('[1,2]'))).toEqual([1, 2]);
  });

  it('崩れた本文の文言に、本文の中身を引用しない', () => {
    const secret = 'SHOULD-NOT-LEAK';
    const bytes = utf8(`{"entries":[{"token":"${secret}" x}]}`);
    for (const max of [bytes.byteLength - 1, MAX_STRING_CHARS]) {
      try {
        parseResumeBody(bytes, max);
        expect.unreachable();
      } catch (error) {
        expect((error as Error).message).not.toContain(secret);
      }
    }
  });

  it('1つの値が上限を超えるときは、その大きさを言って断る（その値だけは1本にしないと読めない）', () => {
    const text = JSON.stringify({ entries: ['a'.repeat(100)], managerId: 'm' });
    expect(() => parseResumeBody(utf8(text), 64)).toThrow(/102 バイト.*上限（64 字）/);
    // 要素ごとに上限以下なら、全体が上限を超えていても読める
    const many = JSON.stringify({ entries: Array.from({ length: 50 }, () => 'a'.repeat(40)) });
    expect(utf8(many).byteLength).toBeGreaterThan(64);
    expect(parseResumeBody(utf8(many), 64)).toEqual(JSON.parse(many));
  });

  it('既定の上限は V8 の文字列の長さの上限（buffer.constants.MAX_STRING_LENGTH）', async () => {
    const { constants } = await import('node:buffer');
    expect(MAX_STRING_CHARS).toBe(constants.MAX_STRING_LENGTH);
  });
});
