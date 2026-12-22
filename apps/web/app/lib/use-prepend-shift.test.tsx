// @vitest-environment jsdom
import { cleanup, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';

import { isPrepended, usePrependShift } from './use-prepend-shift';

const rows = (...keys: string[]) => keys.map((key) => ({ key }));

afterEach(() => {
  cleanup();
});

describe('isPrepended（virtua の shift を立てる「先頭側に足した」の判定）', () => {
  it('前の先頭の前に行が足されたら true', () => {
    expect(isPrepended(rows('c', 'd'), rows('a', 'b', 'c', 'd'))).toBe(true);
  });

  it('先頭と末尾の両方に足されても、前の先頭の前に足されていれば true', () => {
    expect(isPrepended(rows('c', 'd'), rows('b', 'c', 'd', 'e'))).toBe(true);
  });

  it('末尾に足しただけなら false', () => {
    expect(isPrepended(rows('a', 'b'), rows('a', 'b', 'c'))).toBe(false);
  });

  it('途中に差し込んだだけなら false', () => {
    expect(isPrepended(rows('a', 'c'), rows('a', 'b', 'c'))).toBe(false);
  });

  it('中身が丸ごと入れ替わった（会話を切り替えた）なら false', () => {
    expect(isPrepended(rows('a', 'b'), rows('x', 'y', 'z'))).toBe(false);
  });

  it('先頭が消えただけ・減っただけなら false（shift は先頭側の増加にだけ立てる）', () => {
    expect(isPrepended(rows('a', 'b', 'c'), rows('b', 'c'))).toBe(false);
  });

  it('前が空（初めて読めた）なら false', () => {
    expect(isPrepended([], rows('a', 'b'))).toBe(false);
  });
});

describe('usePrependShift', () => {
  it('先頭に足された描画で true、その後の別の変化（末尾への追加）では false に戻る', () => {
    const first = rows('c', 'd');
    const { result, rerender } = renderHook(({ items }) => usePrependShift(items), {
      initialProps: { items: first },
    });
    expect(result.current).toBe(false);

    rerender({ items: rows('a', 'b', 'c', 'd') });
    expect(result.current).toBe(true);

    rerender({ items: rows('a', 'b', 'c', 'd', 'e') });
    expect(result.current).toBe(false);
  });

  it('一覧が同じもののまま描き直されても、判定を変えない', () => {
    const grown = rows('a', 'c');
    const { result, rerender } = renderHook(({ items }) => usePrependShift(items), {
      initialProps: { items: rows('c') },
    });
    rerender({ items: grown });
    expect(result.current).toBe(true);
    rerender({ items: grown });
    expect(result.current).toBe(true);
  });
});
