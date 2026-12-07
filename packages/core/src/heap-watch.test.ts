import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { describeHeapHigh, startHeapWatch, type HeapHigh, type HeapReading } from './heap-watch.js';
import { describeLoopStall, startLoopStallWatch, type LoopStall } from './loop-stall.js';

const MB = 1024 * 1024;
const LIMIT_MB = 1000;

// 使用量だけを動かす。上限 1000MB なので、使用の MB 数がそのまま千分率になる
let usedMb = 0;
let highs: HeapHigh[] = [];
let stop: (() => void) | undefined;

const read = (): HeapReading => ({
  heapUsed: usedMb * MB,
  heapTotal: (usedMb + 50) * MB,
  heapLimit: LIMIT_MB * MB,
  rss: (usedMb + 200) * MB,
});

async function tick(): Promise<void> {
  await vi.advanceTimersByTimeAsync(30_000);
}

beforeEach(() => {
  vi.useFakeTimers();
  usedMb = 100;
  highs = [];
  stop = startHeapWatch({ onHigh: (high) => highs.push(high), read });
});

afterEach(() => {
  stop?.();
  stop = undefined;
  vi.useRealTimers();
});

describe('heap-watch', () => {
  it('85% 未満では知らせない', async () => {
    usedMb = 849;
    await tick();
    expect(highs).toEqual([]);
  });

  it('85% ちょうどで知らせ、使用・確保・上限・RSS・割合を持つ', async () => {
    usedMb = 850;
    await tick();
    expect(highs).toEqual([
      { heapUsedMb: 850, heapTotalMb: 900, heapLimitMb: 1000, rssMb: 1050, ratio: 0.85 },
    ]);
  });

  it('高いまま周が重なっても、跨いだ1回だけ知らせる', async () => {
    usedMb = 900;
    await tick();
    await tick();
    usedMb = 990;
    await tick();
    await tick();
    expect(highs).toHaveLength(1);
  });

  it('rearm（75%）に届かない下がり方では、再び越えても知らせない', async () => {
    usedMb = 900;
    await tick();
    usedMb = 760;
    await tick();
    usedMb = 900;
    await tick();
    expect(highs).toHaveLength(1);
  });

  it('rearm（75%）を下回った後に再び越えたら、もう一度知らせる', async () => {
    usedMb = 900;
    await tick();
    usedMb = 749;
    await tick();
    expect(highs).toHaveLength(1);
    usedMb = 860;
    await tick();
    expect(highs).toHaveLength(2);
    expect(highs[1]?.heapUsedMb).toBe(860);
  });

  it('ratio と rearmRatio と intervalMs は差し替えられる', async () => {
    stop?.();
    stop = startHeapWatch({
      onHigh: (high) => highs.push(high),
      read,
      ratio: 0.5,
      rearmRatio: 0.2,
      intervalMs: 1_000,
    });
    usedMb = 500;
    await vi.advanceTimersByTimeAsync(1_000);
    expect(highs).toHaveLength(1);
    usedMb = 250;
    await vi.advanceTimersByTimeAsync(1_000);
    usedMb = 600;
    await vi.advanceTimersByTimeAsync(1_000);
    expect(highs).toHaveLength(1);
  });

  it('上限が読めない（0）周は何もしない', async () => {
    stop?.();
    stop = startHeapWatch({
      onHigh: (high) => highs.push(high),
      read: () => ({ ...read(), heapLimit: 0 }),
    });
    usedMb = 900;
    await tick();
    expect(highs).toEqual([]);
  });

  it('止めた後は呼ばない', async () => {
    stop?.();
    usedMb = 900;
    await tick();
    expect(highs).toEqual([]);
  });

  it('知らせの文に使用・確保・上限・割合・RSS と loop-stall を見る読み方が載る', () => {
    const text = describeHeapHigh({
      heapUsedMb: 10_500,
      heapTotalMb: 10_800,
      heapLimitMb: 12_336,
      rssMb: 11_000,
      ratio: 10_500 / 12_336,
    });
    expect(text).toContain('使用 10500 / 上限 12336 MB');
    expect(text).toContain(
      'ヒープ 使用 10500MB・確保 10800MB（上限 12336MB の 85%）・RSS 11000MB。',
    );
    expect(text).toContain('loop-stall');
  });
});

const STALL: LoopStall = {
  stalledMs: 2_000,
  since: '2026-11-13T00:00:00.000Z',
  gcCount: 1,
  gcTotalMs: 1,
  gcMaxMs: 1,
  heapUsedMb: 2_786,
  heapTotalMb: 2_866,
  heapLimitMb: 12_336,
  rssMb: 3_044,
  cpuUserMs: 1_200,
  cpuSystemMs: 0,
  windowMs: 2_500,
};

describe('loop-stall の行のヒープの文', () => {
  it('使用・確保・上限・上限に対する割合・RSS を区別して載せる', () => {
    expect(describeLoopStall(STALL)).toContain(
      'ヒープ 使用 2786MB・確保 2866MB（上限 12336MB の 23%）・RSS 3044MB。',
    );
  });

  it('85% 未満では先頭の印が付かない', () => {
    const text = describeLoopStall({ ...STALL, heapUsedMb: 849, heapLimitMb: 1_000 });
    expect(text).not.toContain('⚠');
    expect(text.startsWith('イベントループが')).toBe(true);
  });

  it('85% 以上で先頭に印が付き、使用と上限が載る', () => {
    const text = describeLoopStall({ ...STALL, heapUsedMb: 850, heapLimitMb: 1_000 });
    expect(text.startsWith('⚠ ヒープが上限の 85% を超えている（使用 850 / 上限 1000 MB）。')).toBe(
      true,
    );
  });

  it('上限が試験で差し替えられる（options の readHeapLimit）', async () => {
    vi.useFakeTimers();
    let now = 0;
    const stalls: LoopStall[] = [];
    const stopWatch = startLoopStallWatch({
      intervalMs: 500,
      thresholdMs: 1_000,
      now: () => now,
      cpuUsage: () => ({ user: 0, system: 0 }),
      readCpuThrottle: async () => undefined,
      readPressure: async () => undefined,
      readMemoryEvents: async () => undefined,
      readSteal: async () => undefined,
      readSchedstat: () => undefined,
      measureThreadpoolWait: async () => undefined,
      readHeapLimit: () => 4_096 * MB,
      onStall: (stall) => stalls.push(stall),
    });
    try {
      now += 500;
      await vi.advanceTimersByTimeAsync(500);
      now += 500 + 4_000;
      await vi.advanceTimersByTimeAsync(500);
      await vi.advanceTimersByTimeAsync(50);
    } finally {
      stopWatch();
      vi.useRealTimers();
    }
    expect(stalls).toHaveLength(1);
    expect(stalls[0]?.heapLimitMb).toBe(4_096);
    expect(describeLoopStall(stalls[0] as LoopStall)).toContain('上限 4096MB の ');
  });
});
