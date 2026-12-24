import { describe, expect, it } from 'vitest';

import { shouldEscalateDenial } from './denial-escalation.js';

// 拒否（manager.ts）の知らせを間引く規則（#5819）。経緯（#7035）: 作業者の上限到達の知らせも同じ規則だったが、待たせるのをやめて外した
describe('知らせを間引く規則（1件目、そのあとは3倍ごと）', () => {
  const escalatedUpTo = (limit: number, decide: (count: number) => boolean): number[] =>
    Array.from({ length: limit }, (_, index) => index + 1).filter(decide);

  it('1・3・9・27・81 件目だけ知らせる', () => {
    expect(escalatedUpTo(100, shouldEscalateDenial)).toEqual([1, 3, 9, 27, 81]);
  });

  it('0 件以下では知らせない', () => {
    expect(shouldEscalateDenial(0)).toBe(false);
    expect(shouldEscalateDenial(-1)).toBe(false);
  });
});
