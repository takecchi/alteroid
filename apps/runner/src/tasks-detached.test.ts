import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { makeTempDirSync } from '../../../vitest.tmpdir.js';

import { TaskBreakdownReader, type ReclaimSessionSnapshot } from './tasks.js';

// 実物の `/proc` を読まない: 走らせる器によって値が変わり、固定できないため（`tasks.test.ts` と同じ偽の `/proc`）。

const OWN_UID = process.getuid?.() ?? 0;
const START_MS = 1_000_000;

let root: string;

beforeEach(() => {
  root = makeTempDirSync('alteroid-proc-detached-');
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
  options: { ppid: number; sid: number; starttime: number; state?: string },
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
    1,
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
  options: { subreaper?: string | null; reclaim?: boolean } = {},
): TaskBreakdownReader {
  writeFileSync(join(root, 'uptime'), '1000 900\n');
  return new TaskBreakdownReader({
    procRoot: root,
    killFn: () => undefined,
    ...(options.reclaim === false
      ? {}
      : {
          reclaim: {
            childUid: OWN_UID,
            mode: 'observe',
            delegationSubreaper: options.subreaper ?? null,
            view: {
              snapshot: () => {
                const current = snapshot();
                return {
                  live: new Set<number>(),
                  knownTerminated: new Set<number>(),
                  ownerListed: new Set<number>(),
                  abandonedOwnerListed: new Set<number>(),
                  anyTrackedDelegations: true,
                  ...current,
                };
              },
            },
          },
        }),
  });
}

async function countsAfterScan(reader: TaskBreakdownReader) {
  vi.setSystemTime(Date.now() + 2_000);
  await reader.read();
  return reader.detachedProcessCounts();
}

describe('CLI の木の外へ切り離された生きたプロセスを委譲ごとに数える（#6886）', () => {
  // 引き取り手を挟まない構成: 委譲の sid = CLI の pid（800）。
  //  800 CLI ─ 801 MCP サーバー
  //          └ 802 前景の Bash ─ 803 その子
  //  805 `nohup vitest &`（Bash が終わって PID 1 に引き取られた。sid は 800 のまま） ─ 806 その子
  //  807 終わったがまだ回収されていない子（ゾンビ）
  function placeCliTree(): void {
    placeProcess(800, 'claude', { ppid: 50, sid: 800, starttime: 10 });
    placeProcess(801, 'mcp', { ppid: 800, sid: 800, starttime: 11 });
    placeProcess(802, 'bash', { ppid: 800, sid: 800, starttime: 12 });
    placeProcess(803, 'sleep', { ppid: 802, sid: 800, starttime: 13 });
    placeProcess(805, 'node', { ppid: 1, sid: 800, starttime: 20 });
    placeProcess(806, 'node', { ppid: 805, sid: 800, starttime: 21 });
    placeProcess(807, 'node', { ppid: 1, sid: 800, starttime: 22, state: 'Z' });
  }

  it('⭐ CLI の子孫（MCP サーバー・走っている Bash）とゾンビは数えず、PID 1 へ切り離されたものとその子だけを数える', async () => {
    placeCliTree();
    const reader = readerOf(() => ({ live: new Set([800]), owners: new Map([[800, 'mgr-a']]) }));

    const counts = await countsAfterScan(reader);

    expect(counts?.byManager.get('mgr-a')).toBe(2);
    expect(counts?.scanned.has('mgr-a')).toBe(true);
  });

  it('切り離したものが居ない委譲は、数え切れた 0 本として名乗る（byManager に無く、scanned には居る）', async () => {
    placeProcess(800, 'claude', { ppid: 50, sid: 800, starttime: 10 });
    placeProcess(802, 'bash', { ppid: 800, sid: 800, starttime: 12 });
    const reader = readerOf(() => ({ live: new Set([800]), owners: new Map([[800, 'mgr-a']]) }));

    const counts = await countsAfterScan(reader);

    expect(counts?.scanned.has('mgr-a')).toBe(true);
    expect(counts?.byManager.has('mgr-a')).toBe(false);
  });

  it('CLI が終わった（名簿には居る）委譲では、残った生きたプロセスを全部数える', async () => {
    placeProcess(805, 'node', { ppid: 1, sid: 800, starttime: 20 });
    placeProcess(806, 'node', { ppid: 805, sid: 800, starttime: 21 });
    const reader = readerOf(() => ({
      ownerListed: new Set([800]),
      owners: new Map([[800, 'mgr-a']]),
    }));

    const counts = await countsAfterScan(reader);

    expect(counts?.byManager.get('mgr-a')).toBe(2);
  });

  it('持ち主が名簿に居ない sid のプロセスは、どの委譲にも数えない', async () => {
    placeCliTree();
    placeProcess(900, 'node', { ppid: 1, sid: 900, starttime: 30 });
    const reader = readerOf(() => ({ live: new Set([800]), owners: new Map() }));

    const counts = await countsAfterScan(reader);

    expect(counts?.byManager.size).toBe(0);
    expect(counts?.scanned.size).toBe(0);
  });

  it('委譲が2本あれば、それぞれの sid の分だけを数える', async () => {
    placeCliTree();
    placeProcess(850, 'claude', { ppid: 50, sid: 850, starttime: 40 });
    placeProcess(855, 'node', { ppid: 1, sid: 850, starttime: 41 });
    const reader = readerOf(() => ({
      live: new Set([800, 850]),
      owners: new Map([
        [800, 'mgr-a'],
        [850, 'mgr-b'],
      ]),
    }));

    const counts = await countsAfterScan(reader);

    expect(counts?.byManager.get('mgr-a')).toBe(2);
    expect(counts?.byManager.get('mgr-b')).toBe(1);
  });

  it('setsid して sid が変わった子も、CLI の子孫だった回の帰属を前の走査から継いで、切り離された後に数える', async () => {
    placeProcess(800, 'claude', { ppid: 50, sid: 800, starttime: 10 });
    placeProcess(802, 'bash', { ppid: 800, sid: 800, starttime: 12 });
    placeProcess(808, 'vitest', { ppid: 802, sid: 808, starttime: 14 });
    const reader = readerOf(() => ({ live: new Set([800]), owners: new Map([[800, 'mgr-a']]) }));

    // まだ Bash の子（CLI の子孫）なので数えない
    expect((await countsAfterScan(reader))?.byManager.has('mgr-a')).toBe(false);

    // Bash が終わり、PID 1 に引き取られた。sid は 808 で、持ち主の pid ではない
    removeProcess(802);
    placeProcess(808, 'vitest', { ppid: 1, sid: 808, starttime: 14 });
    expect((await countsAfterScan(reader))?.byManager.get('mgr-a')).toBe(1);
  });

  it('前の走査の帰属は pid と starttime の組で引く: pid が使い回された別のプロセスは継がない', async () => {
    placeProcess(800, 'claude', { ppid: 50, sid: 800, starttime: 10 });
    placeProcess(802, 'bash', { ppid: 800, sid: 800, starttime: 12 });
    placeProcess(808, 'vitest', { ppid: 802, sid: 808, starttime: 14 });
    const reader = readerOf(() => ({ live: new Set([800]), owners: new Map([[800, 'mgr-a']]) }));
    await countsAfterScan(reader);

    removeProcess(802);
    placeProcess(808, 'other', { ppid: 1, sid: 808, starttime: 99 });
    expect((await countsAfterScan(reader))?.byManager.has('mgr-a')).toBe(false);
  });

  // 引き取り手（tini）を挟む構成: 委譲の sid = tini の pid（700）。
  //  700 tini ─ 701 CLI（いちばん古い直の子） ─ 702 背景の Bash ─ 703 その子
  //          └ 710 postmaster（pg_ctl が setsid して tini に引き取られた） ─ 711 backend
  //          └ 715 `setsid -f` のサーバー
  function placeTiniTree(): void {
    placeProcess(700, 'tini', { ppid: 50, sid: 700, starttime: 10 });
    placeProcess(701, 'claude', { ppid: 700, sid: 700, starttime: 11 });
    placeProcess(702, 'bash', { ppid: 701, sid: 700, starttime: 12 });
    placeProcess(703, 'sleep', { ppid: 702, sid: 700, starttime: 13 });
    placeProcess(710, 'postmaster', { ppid: 700, sid: 710, starttime: 20 });
    placeProcess(711, 'postgres', { ppid: 710, sid: 710, starttime: 21 });
    placeProcess(715, 'server', { ppid: 700, sid: 715, starttime: 15 });
  }

  it('⭐ tini を挟む構成: tini 自身と CLI の枝は数えず、tini に引き取られた枝（setsid したものを含む）を数える', async () => {
    placeTiniTree();
    const reader = readerOf(
      () => ({ live: new Set([700]), owners: new Map([[700, 'mgr-a']]) }),
      { subreaper: '/usr/bin/tini' },
    );

    const counts = await countsAfterScan(reader);

    expect(counts?.byManager.get('mgr-a')).toBe(3);
  });

  it('数えても撃つ判定は変わらない（observe の内訳が数える前と同じ）', async () => {
    placeTiniTree();
    const withOwners = readerOf(
      () => ({ live: new Set([700]), owners: new Map([[700, 'mgr-a']]) }),
      { subreaper: '/usr/bin/tini' },
    );
    const withoutOwners = readerOf(() => ({ live: new Set([700]), owners: new Map() }), {
      subreaper: '/usr/bin/tini',
    });

    vi.setSystemTime(Date.now() + 2_000);
    const a = await withOwners.read();
    const b = await withoutOwners.read();

    expect(a?.reclaim?.notFired).toEqual(b?.reclaim?.notFired);
    expect(a?.reclaim?.signalled).toBe(0);
  });

  it('観測しない構成（降ろす UID が分からない）では数えを作らない（取れない軸に 0 を作らない）', async () => {
    placeCliTree();
    const reader = readerOf(() => ({ owners: new Map([[800, 'mgr-a']]) }), { reclaim: false });

    expect(await countsAfterScan(reader)).toBeUndefined();
  });

  it('走査の後に名簿へ入った委譲は scanned に居ない（0 本とは言わない）', async () => {
    placeCliTree();
    const reader = readerOf(() => ({ live: new Set([800]), owners: new Map([[800, 'mgr-a']]) }));

    const counts = await countsAfterScan(reader);

    expect(counts?.scanned.has('mgr-new')).toBe(false);
  });

  it('最後の走査が 60 秒より古ければ数えを出さない（走査が止まった器で古い本数を今の本数として見せない）', async () => {
    placeCliTree();
    const reader = readerOf(() => ({ live: new Set([800]), owners: new Map([[800, 'mgr-a']]) }));
    await countsAfterScan(reader);

    expect(reader.detachedProcessCounts(Date.now() + 60_000)).toBeDefined();
    expect(reader.detachedProcessCounts(Date.now() + 60_001)).toBeUndefined();
  });

  it('走査が読めなかった回は、前の回の数えを残さない', async () => {
    placeCliTree();
    const reader = readerOf(() => ({ live: new Set([800]), owners: new Map([[800, 'mgr-a']]) }));
    expect(await countsAfterScan(reader)).toBeDefined();

    rmSync(root, { recursive: true, force: true });
    expect(await countsAfterScan(reader)).toBeUndefined();
  });
});
