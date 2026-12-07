import { getHeapStatistics } from 'node:v8';

/**
 * V8 のヒープが上限（`heap_size_limit`）に近づいたことを、イベントループが止まる前に知らせる。
 *
 * `loop-stall` の行は止まった後にしか出ないので、止まらないまま高止まりしているヒープには誰も気づけない。
 * 分母は `heapTotal`（いま確保している量）ではなく上限である: 確保量は使用量に追従して伸びるので、使用/確保 は上限への近さを表さない。
 */

/** 使用が上限のこの割合以上なら「高い」とする。`loop-stall` の行の先頭の印もこの値で決める。 */
export const HEAP_HIGH_RATIO = 0.85;
/** 一度知らせた後、使用がこの割合を下回るまで再び知らせない。 */
export const HEAP_REARM_RATIO = 0.75;
const DEFAULT_INTERVAL_MS = 30_000;

const MB = 1024 * 1024;
export const toMb = (bytes: number): number => Math.round(bytes / MB);

/** ヒープの読み取り（bytes）。 */
export interface HeapReading {
  readonly heapUsed: number;
  readonly heapTotal: number;
  /** V8 の上限（`v8.getHeapStatistics().heap_size_limit`）。 */
  readonly heapLimit: number;
  readonly rss: number;
}

/** 知らせる内容（MB に丸めた値と、上限に対する使用の割合 0〜1）。 */
export interface HeapHigh {
  readonly heapUsedMb: number;
  readonly heapTotalMb: number;
  readonly heapLimitMb: number;
  readonly rssMb: number;
  readonly ratio: number;
}

export function readHeap(): HeapReading {
  const memory = process.memoryUsage();
  return {
    heapUsed: memory.heapUsed,
    heapTotal: memory.heapTotal,
    heapLimit: getHeapStatistics().heap_size_limit,
    rss: memory.rss,
  };
}

/** 使用の上限に対する割合の整数%。 */
export function heapPercent(heapUsedMb: number, heapLimitMb: number): number {
  return heapLimitMb > 0 ? Math.round((heapUsedMb / heapLimitMb) * 100) : 0;
}

/** 使用・確保・上限・割合を区別して読める1文（`loop-stall` の行の末尾と同じ形）。 */
export function describeHeap(heap: {
  readonly heapUsedMb: number;
  readonly heapTotalMb: number;
  readonly heapLimitMb: number;
  readonly rssMb: number;
}): string {
  return (
    `ヒープ 使用 ${String(heap.heapUsedMb)}MB・確保 ${String(heap.heapTotalMb)}MB` +
    `（上限 ${String(heap.heapLimitMb)}MB の ${String(heapPercent(heap.heapUsedMb, heap.heapLimitMb))}%）・` +
    `RSS ${String(heap.rssMb)}MB。`
  );
}

/** 日誌へ積む知らせの文。 */
export function describeHeapHigh(high: HeapHigh): string {
  return (
    `ヒープが上限の ${String(Math.round(HEAP_HIGH_RATIO * 100))}% を超えた` +
    `（使用 ${String(high.heapUsedMb)} / 上限 ${String(high.heapLimitMb)} MB）。` +
    describeHeap(high) +
    'この知らせは上限を越えて高くなった跨ぎの1回だけで、使用が下がって再び越えるまで繰り返さない。' +
    '近くの時刻の loop-stall の行（GC の停止・止まった長さ）を見て、止まりと結びつくか読むこと。'
  );
}

interface HeapWatchOptions {
  readonly onHigh: (high: HeapHigh) => void;
  /** 見張りの周期。 */
  readonly intervalMs?: number;
  /** 使用/上限 がこの割合以上になった周に1回だけ知らせる。 */
  readonly ratio?: number;
  /** 知らせた後、使用/上限 がこの割合を下回るまで再び知らせない。 */
  readonly rearmRatio?: number;
  /** ヒープの読み取り。試験で差し替える。既定は `process.memoryUsage()` と `v8.getHeapStatistics().heap_size_limit`。 */
  readonly read?: () => HeapReading;
}

/** 見張りを始める。返り値で止める。タイマーは unref するので、これだけでプロセスを引き止めない。 */
export function startHeapWatch(options: HeapWatchOptions): () => void {
  const ratio = options.ratio ?? HEAP_HIGH_RATIO;
  const rearmRatio = options.rearmRatio ?? HEAP_REARM_RATIO;
  const read = options.read ?? readHeap;
  // 知らせた後は、rearm を下回るまで false: 毎周知らせると日誌が溢れるため
  let armed = true;
  const timer = setInterval(() => {
    let heap: HeapReading;
    try {
      heap = read();
    } catch {
      return;
    }
    if (!(heap.heapLimit > 0)) return;
    const current = heap.heapUsed / heap.heapLimit;
    if (!armed) {
      if (current < rearmRatio) armed = true;
      return;
    }
    if (current < ratio) return;
    armed = false;
    options.onHigh({
      heapUsedMb: toMb(heap.heapUsed),
      heapTotalMb: toMb(heap.heapTotal),
      heapLimitMb: toMb(heap.heapLimit),
      rssMb: toMb(heap.rss),
      ratio: current,
    });
  }, options.intervalMs ?? DEFAULT_INTERVAL_MS);
  timer.unref();
  return () => {
    clearInterval(timer);
  };
}
