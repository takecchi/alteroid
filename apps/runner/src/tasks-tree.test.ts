import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { makeTempDirSync } from '../../../vitest.tmpdir.js';

import { TaskBreakdownReader, type ReclaimSessionSnapshot } from './tasks.js';

// 実物の `/proc` を読まない: 走らせる器によって値が変わり、固定できないため（`tasks-detached.test.ts` と同じ偽の `/proc`）。

const OWN_UID = process.getuid?.() ?? 0;
const START_MS = 1_000_000;

let root: string;

beforeEach(() => {
  root = makeTempDirSync('alteroid-proc-tree-');
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(START_MS);
});

afterEach(() => {
  vi.useRealTimers();
  rmSync(root, { recursive: true, force: true });
});

function placeProcess(
  pid: number,
  comm: string,
  options: { ppid: number; sid: number; starttime: number; threads?: number; state?: string },
): void {
  const fields = [
    options.state ?? 'S',
    options.ppid,
    1,
    options.sid,
    0,
    -1,
    0,
    0,
    0,
    0,
    0,
    0,
    0,
    0,
    0,
    20,
    0,
    options.threads ?? 1,
    0,
    options.starttime,
  ];
  const dir = join(root, String(pid));
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'stat'), `${pid} (${comm}) ${fields.join(' ')}\n`);
}

function removeProcess(pid: number): void {
  rmSync(join(root, String(pid)), { recursive: true });
}

function readerOf(
  snapshot: () => Partial<ReclaimSessionSnapshot> & { owners: ReadonlyMap<number, string> },
  options: {
    subreaper?: string | null;
    reclaim?: boolean;
    ownerUidOf?: (procRoot: string, pid: string) => Promise<number | undefined>;
  } = {},
): TaskBreakdownReader {
  writeFileSync(join(root, 'uptime'), '1000 900\n');
  return new TaskBreakdownReader({
    procRoot: root,
    killFn: () => undefined,
    ...(options.ownerUidOf === undefined ? {} : { ownerUidOf: options.ownerUidOf }),
    ...(options.reclaim === false
      ? {}
      : {
          reclaim: {
            childUid: OWN_UID,
            mode: 'observe',
            delegationSubreaper: options.subreaper ?? null,
            view: {
              snapshot: () => ({
                live: new Set<number>(),
                knownTerminated: new Set<number>(),
                ownerListed: new Set<number>(),
                abandonedOwnerListed: new Set<number>(),
                anyTrackedDelegations: true,
                ...snapshot(),
              }),
            },
          },
        }),
  });
}

async function scan(reader: TaskBreakdownReader) {
  vi.setSystemTime(Date.now() + 2_000);
  const breakdown = await reader.read();
  return { breakdown, counts: reader.detachedProcessCounts() };
}

// 委譲ごと（畳んだ分を含む）＋ unattributed の合計が、同じ走査の全体と一致する
function expectConserved(breakdown: Awaited<ReturnType<typeof scan>>['breakdown']): void {
  if (breakdown === undefined) throw new Error('走査が読めなかった');
  const parts = [
    ...(breakdown.byDelegation ?? []),
    ...(breakdown.othersDelegations === undefined ? [] : [breakdown.othersDelegations]),
    ...(breakdown.unattributed === undefined ? [] : [breakdown.unattributed]),
  ];
  expect(parts.reduce((sum, part) => sum + part.threads, 0)).toBe(breakdown.threads);
  expect(parts.reduce((sum, part) => sum + part.processes, 0)).toBe(breakdown.processes);
}

// どの委譲にも属さないもの（合わせて 24 スレッド・5 プロセス）:
//  1 init ─ 50 runner 自身
//         ├ 900 名簿に居ない持ち主の木 ─ 901
//         └ 777 持ち主の分からない孤児（ppid 1・どの委譲の sid でもない）
function placeUnattributed(): void {
  placeProcess(1, 'init', { ppid: 0, sid: 1, starttime: 1, threads: 1 });
  placeProcess(50, 'runner', { ppid: 1, sid: 50, starttime: 2, threads: 12 });
  placeProcess(900, 'node', { ppid: 1, sid: 900, starttime: 30, threads: 5 });
  placeProcess(901, 'node', { ppid: 900, sid: 900, starttime: 31, threads: 4 });
  placeProcess(777, 'node', { ppid: 1, sid: 777, starttime: 32, threads: 2 });
}
const UNATTRIBUTED = { threads: 24, processes: 5 };

describe('委譲の木のスレッド数・プロセス数を委譲ごとに数える（#6905）', () => {
  // 引き取り手（tini）を挟む構成: 委譲の sid = tini の pid（700）。
  //  700 tini ─ 701 CLI ─ 702 背景の Bash ─ 703 試験（スレッド多）
  //                    └ 704 終わったがまだ回収されていない子（ゾンビ）
  function placeTiniTree(): void {
    placeProcess(700, 'tini', { ppid: 50, sid: 700, starttime: 10, threads: 1 });
    placeProcess(701, 'claude', { ppid: 700, sid: 700, starttime: 11, threads: 10 });
    placeProcess(702, 'bash', { ppid: 701, sid: 700, starttime: 12, threads: 2 });
    placeProcess(703, 'vitest', { ppid: 702, sid: 700, starttime: 13, threads: 40 });
    placeProcess(704, 'node', { ppid: 701, sid: 700, starttime: 14, threads: 1, state: 'Z' });
  }
  const TINI_VIEW = () => ({ live: new Set([700]), owners: new Map([[700, 'mgr-a']]) });

  it('⭐ tini → CLI → 背景の Bash → 試験（スレッド多）の木が、1つの委譲に全部入る（ゾンビも枠を持つので数える）', async () => {
    placeUnattributed();
    placeTiniTree();

    const { breakdown, counts } = await scan(readerOf(TINI_VIEW, { subreaper: '/usr/bin/tini' }));

    expect(counts?.tree.byManager.get('mgr-a')).toEqual({ threads: 54, processes: 5 });
    expect(breakdown?.byDelegation).toEqual([{ managerId: 'mgr-a', threads: 54, processes: 5 }]);
  });

  it('⭐ setsid して tini に引き取られた子（とその子）も、同じ委譲に入る', async () => {
    placeUnattributed();
    placeTiniTree();
    placeProcess(710, 'postmaster', { ppid: 700, sid: 710, starttime: 20, threads: 6 });
    placeProcess(711, 'postgres', { ppid: 710, sid: 710, starttime: 21, threads: 3 });

    const { counts } = await scan(readerOf(TINI_VIEW, { subreaper: '/usr/bin/tini' }));

    expect(counts?.tree.byManager.get('mgr-a')).toEqual({ threads: 63, processes: 7 });
  });

  it('⭐ 前の走査で帰属を覚えた孤児（ppid=1）は、次の走査でも同じ委譲に入る（台帳）。unattributed へは落ちない', async () => {
    placeUnattributed();
    placeProcess(800, 'claude', { ppid: 50, sid: 800, starttime: 10, threads: 10 });
    placeProcess(802, 'bash', { ppid: 800, sid: 800, starttime: 12, threads: 2 });
    placeProcess(808, 'vitest', { ppid: 802, sid: 808, starttime: 14, threads: 30 });
    const reader = readerOf(() => ({
      live: new Set([800]),
      owners: new Map([[800, 'mgr-a']]),
    }));
    expect((await scan(reader)).counts?.tree.byManager.get('mgr-a')).toEqual({
      threads: 42,
      processes: 3,
    });

    // Bash が終わり、試験は PID 1 に引き取られた（sid は 808 で、持ち主の pid ではない）
    removeProcess(802);
    placeProcess(808, 'vitest', { ppid: 1, sid: 808, starttime: 14, threads: 30 });
    const { breakdown, counts } = await scan(reader);

    expect(counts?.tree.byManager.get('mgr-a')).toEqual({ threads: 40, processes: 2 });
    expect(breakdown?.unattributed).toEqual(UNATTRIBUTED);
    expectConserved(breakdown);
  });

  it('runner 自身・init・名簿に居ない持ち主の木・持ち主の分からない孤児は、器ごとに unattributed へまとまる', async () => {
    placeUnattributed();
    placeTiniTree();

    const { breakdown } = await scan(readerOf(TINI_VIEW, { subreaper: '/usr/bin/tini' }));

    expect(breakdown?.unattributed).toEqual(UNATTRIBUTED);
  });

  it('⭐ 委譲ごと＋unattributed の合計が、同じ走査の threads / processes と一致する', async () => {
    placeUnattributed();
    placeTiniTree();
    placeProcess(710, 'postmaster', { ppid: 700, sid: 710, starttime: 20, threads: 6 });
    placeProcess(850, 'claude', { ppid: 50, sid: 850, starttime: 40, threads: 9 });
    placeProcess(855, 'node', { ppid: 1, sid: 850, starttime: 41, threads: 3 });

    const { breakdown } = await scan(
      readerOf(
        () => ({
          live: new Set([700, 850]),
          owners: new Map([
            [700, 'mgr-a'],
            [850, 'mgr-b'],
          ]),
        }),
        { subreaper: '/usr/bin/tini' },
      ),
    );

    expect(breakdown?.byDelegation).toEqual([
      { managerId: 'mgr-a', threads: 60, processes: 6 },
      { managerId: 'mgr-b', threads: 12, processes: 2 },
    ]);
    // 全体: 24 + 60 + 12 = 96 スレッド、5 + 6 + 2 = 13 プロセス
    expect(breakdown?.threads).toBe(96);
    expect(breakdown?.processes).toBe(13);
    expectConserved(breakdown);
  });

  it('CLI を畳んだ委譲は 0/0 と数え切れている（scanned に居て、木が無い）。byDelegation には並べない', async () => {
    placeUnattributed();
    placeProcess(800, 'claude', { ppid: 50, sid: 800, starttime: 10, threads: 10 });
    const reader = readerOf(() => ({
      live: new Set([800]),
      ownerListed: new Set([850]),
      owners: new Map([
        [800, 'mgr-a'],
        [850, 'mgr-folded'],
      ]),
    }));

    const { breakdown, counts } = await scan(reader);

    expect(counts?.scanned.has('mgr-folded')).toBe(true);
    expect(counts?.tree.byManager.has('mgr-folded')).toBe(false);
    expect(breakdown?.byDelegation?.map((entry) => entry.managerId)).toEqual(['mgr-a']);
    expectConserved(breakdown);
  });

  it('観測しない構成（降ろす UID が分からない）では、委譲ごとの欄を3つとも作らない', async () => {
    placeUnattributed();
    placeProcess(800, 'claude', { ppid: 50, sid: 800, starttime: 10, threads: 10 });
    const reader = readerOf(() => ({ owners: new Map([[800, 'mgr-a']]) }), { reclaim: false });

    const { breakdown, counts } = await scan(reader);

    expect(counts).toBeUndefined();
    expect(breakdown).toBeDefined();
    expect(breakdown).not.toHaveProperty('byDelegation');
    expect(breakdown).not.toHaveProperty('othersDelegations');
    expect(breakdown).not.toHaveProperty('unattributed');
  });

  it('走査が読めなかった回（所有 UID が EAGAIN）は、委譲ごとの欄を出さない（0 に潰さない）', async () => {
    placeUnattributed();
    placeProcess(800, 'claude', { ppid: 50, sid: 800, starttime: 10, threads: 10 });
    const reader = readerOf(() => ({ live: new Set([800]), owners: new Map([[800, 'mgr-a']]) }), {
      ownerUidOf: () => Promise.reject(Object.assign(new Error('busy'), { code: 'EAGAIN' })),
    });

    const { breakdown, counts } = await scan(reader);

    expect(counts).toBeUndefined();
    expect(breakdown).not.toHaveProperty('byDelegation');
    expect(breakdown).not.toHaveProperty('unattributed');
  });

  // 10 本の委譲（CLI 1本ずつ）。pid は managerId の並びと逆順にして、同数のときの並びが走査順に依らないことを見る
  function placeTenDelegations(): ReadonlyMap<number, string> {
    const threadsOf = [3, 7, 7, 1, 9, 2, 4, 5, 6, 8];
    const owners = new Map<number, string>();
    threadsOf.forEach((threads, index) => {
      const pid = 2000 + (threadsOf.length - index);
      placeProcess(pid, 'claude', { ppid: 50, sid: pid, starttime: 10 + index, threads });
      owners.set(pid, `mgr-${String(index + 1).padStart(2, '0')}`);
    });
    return owners;
  }

  it('byDelegation は threads の大きい順（同数は managerId 順）で 8 件まで、超えた分は othersDelegations へ畳む', async () => {
    placeUnattributed();
    const owners = placeTenDelegations();

    const { breakdown } = await scan(readerOf(() => ({ live: new Set(owners.keys()), owners })));

    expect(breakdown?.byDelegation?.map((entry) => `${entry.managerId}:${entry.threads}`)).toEqual([
      'mgr-05:9',
      'mgr-10:8',
      'mgr-02:7',
      'mgr-03:7',
      'mgr-09:6',
      'mgr-08:5',
      'mgr-07:4',
      'mgr-01:3',
    ]);
    expect(breakdown?.othersDelegations).toEqual({ count: 2, threads: 3, processes: 2 });
    expectConserved(breakdown);
  });

  it('8 本以下なら othersDelegations は無い', async () => {
    placeUnattributed();
    placeProcess(800, 'claude', { ppid: 50, sid: 800, starttime: 10, threads: 10 });

    const { breakdown } = await scan(
      readerOf(() => ({ live: new Set([800]), owners: new Map([[800, 'mgr-a']]) })),
    );

    expect(breakdown).not.toHaveProperty('othersDelegations');
  });
});
