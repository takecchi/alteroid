import { describe, expect, it } from 'vitest';

import { classifyArchiveContinuity, fingerprintArchiveBody } from './archive-continuity.js';
import { createSecretValueRedactor } from './secret-value-redaction.js';
import {
  canonicalizeTranscriptLines,
  canonicalizeTranscriptLinesYielding,
  canonicalTranscriptLine,
} from './transcript-canonical-lines.js';
import { redactImagesInTranscript } from './transcript-image-redaction.js';

// CLI が書く行の形（キーは CLI の順。jsonb を通すとこの順は保たれない）
function cliLine(i: number, extra: Record<string, unknown> = {}): string {
  return JSON.stringify({
    parentUuid: i === 0 ? null : `u-${String(i - 1)}`,
    isSidechain: false,
    userType: 'external',
    cwd: '/work',
    sessionId: 'sess-1',
    version: '2.1.0',
    type: i % 2 === 0 ? 'user' : 'assistant',
    message: { role: i % 2 === 0 ? 'user' : 'assistant', content: `発言 ${String(i)} "引用" \\ ✓` },
    uuid: `u-${String(i)}`,
    timestamp: '2026-12-16T00:00:00.000Z',
    ...extra,
  });
}

// jsonb を通した後のように、キーの順を入れ替えた同じ値の行
function reorderedLine(line: string): string {
  const reverse = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(reverse);
    if (typeof value !== 'object' || value === null) return value;
    const record = value as Record<string, unknown>;
    return Object.fromEntries(
      Object.keys(record)
        .reverse()
        .map((key) => [key, reverse(record[key])]),
    );
  };
  return JSON.stringify(reverse(JSON.parse(line)));
}

describe('退避の本文の各行のキーの順を揃える', () => {
  it('入れ子まで含めてキーの順を揃え、値は変えない。2回当てても変わらない', () => {
    const line = cliLine(3);
    const canonical = canonicalTranscriptLine(line);
    expect(canonical).not.toBe(line);
    expect(JSON.parse(canonical)).toEqual(JSON.parse(line));
    expect(Object.keys(JSON.parse(canonical) as object)).toEqual(
      Object.keys(JSON.parse(line) as object).sort(),
    );
    expect(canonicalTranscriptLine(canonical)).toBe(canonical);
    // 順だけが違う同じ値の行は、同じ字面に揃う
    expect(canonicalTranscriptLine(reorderedLine(line))).toBe(canonical);
  });

  it('JSON として読めない行・空行・末尾の欠けた行は落とさず、字面のまま通す', () => {
    const good = cliLine(0);
    const truncated = cliLine(1).slice(0, 40);
    const body = ['これは JSON ではない', '', good, '{"broken": ', '', truncated].join('\n');
    let out = '';
    expect(() => {
      out = canonicalizeTranscriptLines(body);
    }).not.toThrow();
    const lines = out.split('\n');
    expect(lines).toHaveLength(6);
    expect(lines[0]).toBe('これは JSON ではない');
    expect(lines[1]).toBe('');
    expect(lines[2]).toBe(canonicalTranscriptLine(good));
    expect(lines[3]).toBe('{"broken": ');
    expect(lines[4]).toBe('');
    expect(lines[5]).toBe(truncated);
  });

  it('標準の直列化と字面が違う行（空白・\\u のエスケープ・大きな整数）は、中身の字面が変わりうるので触らない', () => {
    const spaced = '{"b": 1, "a": 2}';
    const escaped = '{"b":"\\u0041BC","a":1}';
    const bigInt = '{"b":12345678901234567890,"a":1}';
    for (const line of [spaced, escaped, bigInt]) {
      expect(canonicalTranscriptLine(line)).toBe(line);
    }
  });

  it('`__proto__` というキーも自前のキーとして残す', () => {
    const line = '{"z":1,"__proto__":{"x":1}}';
    const canonical = canonicalTranscriptLine(line);
    expect(canonical).toBe('{"__proto__":{"x":1},"z":1}');
  });

  it('1行も変わらなければ元の文字列をそのまま返し、改行の数と末尾の改行を保つ', () => {
    const sorted = `${canonicalTranscriptLine(cliLine(0))}\n${canonicalTranscriptLine(cliLine(1))}\n`;
    expect(canonicalizeTranscriptLines(sorted)).toBe(sorted);
    const body = `${cliLine(0)}\n${cliLine(1)}\n`;
    expect(canonicalizeTranscriptLines(body).endsWith('\n')).toBe(true);
    expect(canonicalizeTranscriptLines(body).split('\n')).toHaveLength(3);
  });

  it('ループへ順番を返す版は、同期の版と同じ答えを返す', async () => {
    const body = `${Array.from({ length: 50 }, (_, i) => cliLine(i)).join('\n')}\n`;
    expect(await canonicalizeTranscriptLinesYielding(body, 64)).toBe(
      canonicalizeTranscriptLines(body),
    );
  });

  it('伏せた結果（画像の控え・秘密の伏せ字）は、揃えた後も変わらない', () => {
    const secret = 'sk-test-secret-value-0123456789abcdef';
    const redactor = createSecretValueRedactor({ env: { ANTHROPIC_API_KEY: secret } });
    const imageLine = JSON.stringify({
      parentUuid: null,
      type: 'user',
      message: {
        role: 'user',
        content: [
          { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'aGVsbG8=' } },
          { type: 'text', text: `鍵は ${secret} です` },
        ],
      },
      uuid: 'u-img',
    });
    const body = `${imageLine}\n${cliLine(1, { note: `env に ${secret}` })}\n`;
    const redacted = redactor.redactText(redactImagesInTranscript(body));
    const canonical = canonicalizeTranscriptLines(redacted);

    expect(canonical).not.toContain(secret);
    expect(canonical).not.toContain('aGVsbG8=');
    expect(canonical).toContain('[画像の控え]');
    // 行ごとに値として同じ（変わったのはキーの順だけ）
    const before = redacted.split('\n');
    const after = canonical.split('\n');
    expect(after).toHaveLength(before.length);
    for (const [index, line] of before.entries()) {
      if (line === '') {
        expect(after[index]).toBe('');
        continue;
      }
      expect(JSON.parse(after[index]!)).toEqual(JSON.parse(line));
    }
    // 揃えた本文へもう一度伏せる処理を当てても変わらない（伏せ漏れが無く、揃えた形が崩れない）。
    // 揃えるのは伏せた後でなければならない: 画像の控えは `{type, text}` の順で書き直されるので、先に揃えると順が崩れる
    expect(redactor.redactText(redactImagesInTranscript(canonical))).toBe(canonical);
  });

  it('書き出し直しでキーの順が入れ替わった本文は、揃えないと diverged、揃えると continues になる', () => {
    const original = `${[0, 1, 2].map((i) => cliLine(i)).join('\n')}\n`;
    const rewritten = `${[0, 1, 2].map((i) => reorderedLine(cliLine(i))).join('\n')}\n${cliLine(3)}\n`;

    const raw = classifyArchiveContinuity(
      { id: 'prev', ...fingerprintArchiveBody(original) },
      rewritten,
    );
    expect(raw.continuity).toBe('diverged');

    const canonical = classifyArchiveContinuity(
      { id: 'prev', ...fingerprintArchiveBody(canonicalizeTranscriptLines(original)) },
      canonicalizeTranscriptLines(rewritten),
    );
    expect(canonical.continuity).toBe('continues');
  });
});
