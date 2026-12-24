import { describe, expect, it } from 'vitest';

import { buildManagerSystemPrompt } from './prompt.js';

const MANAGER_INPUT = { managerId: 'mgr-test' } as const;
const ENV_HEADING = '# この器で断られる、環境変数の値を出す Bash の形';
// 経緯: かつてここは「形の歯（# この器で断られる Bash の形）」「待ちの歯（# この器で断られる Bash の待ちの形）」と、
// 形の歯が off のときの「分類器に止められやすい Bash の形」の節を縛っていた。分類器の節は #7034 で、形の歯・待ちの歯は #7035 で
// コードごと外したので、その節の試験は消した。残るのは環境変数の節だけ
const SHAPE_HEADING = '# この器で断られる Bash の形';
const WAIT_HEADING = '# この器で断られる Bash の待ちの形';
const CLASSIFIER_HEADING = '# 分類器に止められやすい Bash の形';

describe('歯が断る Bash の形をプロンプトに載せる（#5017・#7035）', () => {
  const build = (g?: { env?: boolean }): string =>
    buildManagerSystemPrompt({ ...MANAGER_INPUT, ...(g === undefined ? {} : { bashGuards: g }) });

  it('渡さない・偽なら、1文字も変わらない', () => {
    const base = build();
    expect(build({})).toBe(base);
    expect(build({ env: false })).toBe(base);
    expect(base).not.toContain('この器で断られる');
  });

  it('env なら、環境変数の節が載る', () => {
    const prompt = build({ env: true });
    expect(prompt.startsWith(build())).toBe(true);
    expect(prompt).toContain(ENV_HEADING);
  });

  it('形の歯・待ちの歯・分類器の節はどの組み合わせでも載らない', () => {
    for (const g of [undefined, {}, { env: true }]) {
      const prompt = build(g);
      expect(prompt).not.toContain(SHAPE_HEADING);
      expect(prompt).not.toContain(WAIT_HEADING);
      expect(prompt).not.toContain(CLASSIFIER_HEADING);
    }
  });
});
