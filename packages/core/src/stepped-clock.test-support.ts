import { vi } from 'vitest';

/**
 * `Date.now` を止め、指定した回だけ決まった進みを返す時計。
 * 借りの帳面（`RunnerOwedWake`）は作られたときの `Date.now` を握るので、クローン・runner を作る前に差し込む。
 * タイマー（`setTimeout`）は偽にしない: `vi.useFakeTimers` は `Date.now` とタイマーを同じ時計で進めるので、
 * 「タイマーは発火したが `Date.now` はまだ猶予の 1ms 手前」という本物で起きる食い違いを作れないため。
 */
export function steppedClock() {
  const real = Date.now.bind(Date);
  let frozenAt: number | undefined;
  let nextReads: number[] = [];
  let last = 0;
  const spy = vi.spyOn(Date, 'now').mockImplementation(() => {
    if (frozenAt === undefined) return real();
    last = nextReads.shift() ?? last;
    return frozenAt + last;
  });
  return {
    /** いまの実時刻で止める。以後は `readsNext` で進めるまで同じ時刻を返す */
    freeze: (): void => {
      frozenAt = real();
      last = 0;
      nextReads = [];
    },
    /** 次の読みから順に、止めた時刻からこれだけ進んだ値を返す。尽きたら最後の値のまま */
    readsNext: (...offsetsMs: number[]): void => {
      nextReads = [...offsetsMs];
    },
    restore: (): void => {
      spy.mockRestore();
    },
  };
}
