import { describe, expect, it } from 'vitest';

import {
  describeMemoryDuplicateHeadings,
  MEMORY_DUPLICATE_HEADING_BUDGET,
} from './memory-duplicate-headings.js';
import { scanMemorySections } from './memory-sections.js';

function idOf(content: string, heading: string, nth = 0): string {
  const matches = scanMemorySections(content).sections.filter((s) => s.heading === heading);
  return (matches[nth] as { id: string }).id;
}

describe('describeMemoryDuplicateHeadings — 食い違い・重複の候補', () => {
  it('同じ文書の中で同じ見出しが2回出る節を、文書・節id つきで候補に挙げる', () => {
    const content =
      '# 方針\n\n## 返信の締め切り\n\n24時間以内。\n\n## 返信の締め切り\n\n48時間以内に改めた。\n';
    const out = describeMemoryDuplicateHeadings([{ slug: 'policy', content }]);

    expect(out).toContain('全 1 組');
    expect(out).toContain('「返信の締め切り」— 同じ文書の中に在る');
    expect(out).toContain(`policy [${idOf(content, '## 返信の締め切り', 0)}]`);
    expect(out).toContain(`policy [${idOf(content, '## 返信の締め切り', 1)}]`);
  });

  it('本文は1文字も載せない（見出し・節id・文字数だけ）', () => {
    const content = '## 締め切り\n\nBODY-SECRET-ONE\n\n## 締め切り\n\nBODY-SECRET-TWO\n';
    const out = describeMemoryDuplicateHeadings([{ slug: 'a', content }]);

    expect(out).not.toContain('BODY-SECRET-ONE');
    expect(out).not.toContain('BODY-SECRET-TWO');
  });

  it('別々の文書に同じ見出しが在るものも拾い、同じ文書の中の重複を先に並べる', () => {
    const cross = [
      { slug: 'alpha', content: '## 経緯\n\nA\n' },
      { slug: 'beta', content: '## 経緯\n\nB\n' },
    ];
    const within = { slug: 'gamma', content: '## 締め切り\n\nX\n\n## 締め切り\n\nY\n' };
    const out = describeMemoryDuplicateHeadings([...cross, within]);

    expect(out).toContain('「経緯」— 別々の文書に在る: alpha [');
    const withinAt = out.indexOf('「締め切り」');
    const crossAt = out.indexOf('「経緯」');
    expect(withinAt).toBeGreaterThanOrEqual(0);
    expect(withinAt).toBeLessThan(crossAt);
  });

  it('見出しの深さ・全角半角・英字の大小・空白の違いは同じ見出しとして畳む', () => {
    const content = '## Reply  Deadline\n\nA\n\n### ｒｅｐｌｙ deadline\n\nB\n';
    const out = describeMemoryDuplicateHeadings([{ slug: 'a', content }]);

    expect(out).toContain('全 1 組');
  });

  it('見出しも中身も同一の節が同じ文書に在るときは、節id が曖昧で節の道具では指せないと名乗る', () => {
    // 節の中身は次の見出しの直前まで（空行込み）なので、末尾の節にも同じ空行を置いて中身を揃える
    const content = '## 同じ\n\n同じ本文\n\n## 同じ\n\n同じ本文\n\n';
    expect(idOf(content, '## 同じ', 0)).toBe(idOf(content, '## 同じ', 1));
    const out = describeMemoryDuplicateHeadings([{ slug: 'a', content }]);

    expect(out).toContain('⚠同じ文書に見出しも中身も同一の節が在る');
  });

  it('別々の文書で節id が一致するだけなら曖昧とは名乗らない（文書が違えば指せる）', () => {
    const content = '## 同じ\n\n同じ本文\n';
    const out = describeMemoryDuplicateHeadings([
      { slug: 'a', content },
      { slug: 'b', content },
    ]);

    expect(out).toContain('全 1 組');
    expect(out).not.toContain('⚠同じ文書に見出しも中身も同一の節が在る');
  });

  it('重複が無ければ「無い」と言い、それが食い違いの不在の保証ではないことも言う', () => {
    const out = describeMemoryDuplicateHeadings([
      { slug: 'a', content: '## 一\n\nx\n' },
      { slug: 'b', content: '## 二\n\ny\n' },
    ]);

    expect(out).toContain('同じ見出しが2箇所以上に在る節は無い');
    expect(out).toContain('見出しを変えて足した訂正は、ここでは拾えない');
  });

  it('候補が多くても予算で締め、省いた組の数を名乗る', () => {
    const documents = Array.from({ length: 200 }, (_, index) => ({
      slug: `doc-${String(index)}`,
      content: `## 見出し${String(index)}\n\na\n\n## 見出し${String(index)}\n\nb\n`,
    }));
    const out = describeMemoryDuplicateHeadings(documents);

    expect(out).toContain('全 200 組');
    expect(out).toMatch(/…ほか \d+ 組は省略（全 200 組のうち \d+ 組だけ出した/);
    expect(out.length).toBeLessThan(MEMORY_DUPLICATE_HEADING_BUDGET + 600);
  });
});
