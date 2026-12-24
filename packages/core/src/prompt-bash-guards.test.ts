import { describe, expect, it } from 'vitest';

import { buildManagerSystemPrompt } from './prompt.js';

const MANAGER_INPUT = { managerId: 'mgr-test' } as const;
const CLASSIFIER_HEADING = '# 分類器に止められやすい Bash の形';
const ENV_HEADING = '# この器で断られる、環境変数の値を出す Bash の形';
// 経緯（#7035）: かつてここは「形の歯（# この器で断られる Bash の形）」と「待ちの歯（# この器で断られる Bash の待ちの形）」の節を縛っていた。
// 両方の歯をコードごと外したので、その節の試験は消した。残るのは分類器の節と環境変数の節
const SHAPE_HEADING = '# この器で断られる Bash の形';
const WAIT_HEADING = '# この器で断られる Bash の待ちの形';

describe('歯・分類器の節をプロンプトに載せる（#5017・#7035）', () => {
  const build = (g?: { classifier?: boolean; env?: boolean }): string =>
    buildManagerSystemPrompt({ ...MANAGER_INPUT, ...(g === undefined ? {} : { bashGuards: g }) });

  it('渡さない・どちらも偽なら、1文字も変わらない', () => {
    const base = build();
    expect(build({})).toBe(base);
    expect(build({ classifier: false, env: false })).toBe(base);
    expect(base).not.toContain('この器で断られる');
    expect(base).not.toContain(CLASSIFIER_HEADING);
  });

  it('classifier なら、分類器の短い節が 4 行で載る', () => {
    const prompt = build({ classifier: true });
    expect(prompt.startsWith(build())).toBe(true);
    expect(prompt).toContain(CLASSIFIER_HEADING);
    expect(prompt).not.toContain(ENV_HEADING);
    const section = prompt.slice(prompt.indexOf(CLASSIFIER_HEADING));
    expect(section.split('\n').filter((l: string) => l.startsWith('- '))).toHaveLength(4);
    expect(section).toContain('git -C <絶対パス>');
  });

  it('env なら、環境変数の節が載る', () => {
    const prompt = build({ env: true });
    expect(prompt).toContain(ENV_HEADING);
    expect(prompt).not.toContain(CLASSIFIER_HEADING);
  });

  it('両方なら、分類器の節の後ろに環境変数の節が載る', () => {
    const prompt = build({ classifier: true, env: true });
    expect(prompt.indexOf(ENV_HEADING)).toBeGreaterThan(prompt.indexOf(CLASSIFIER_HEADING));
  });

  it('形の歯・待ちの歯の節はどの組み合わせでも載らない', () => {
    for (const g of [
      undefined,
      {},
      { classifier: true },
      { env: true },
      { classifier: true, env: true },
    ]) {
      const prompt = build(g);
      expect(prompt).not.toContain(SHAPE_HEADING);
      expect(prompt).not.toContain(WAIT_HEADING);
    }
  });
});
