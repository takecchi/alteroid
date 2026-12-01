import { readdir, readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';

import { CGROUP_ROOT, readExecutionResources } from '@alteroid/core';

// 生きているプロセスの素性は含めない: 他のマネージャーの仕事が覗ける形にしないため。`cmdline` / `cwd` / `environ` は読まず、`stat` と `uptime` と所有 UID だけを使う。
interface TaskBreakdown {
  threads: number;
  processes: number;
  zombies: number;
  zombieCommands?: Array<{ command: string; count: number }>;
  oldestZombieSeconds?: number;
  // 走査が「読めなかった」で欠けたときは欄ごと出さない: 「0本だった」と「数えられなかった」を分けるため。
  reclaim?: ReclaimObservation;
  // 器の pids を食っているのがどの委譲かの内訳（#6905）。`reclaim` と同じ走査・同じ条件で欠ける。ゼロの委譲は並べない（居ないのと同じ）。
  byDelegation?: DelegationTaskCount[];
  // `byDelegation` の上限（`DELEGATION_BREAKDOWN_LIMIT`）を超えた分の畳み。
  othersDelegations?: { count: number; threads: number; processes: number };
  // どの委譲にも属さないもの（runner 自身・root のプロセス・名簿に居ない持ち主の木・持ち主の分からない孤児）。
  unattributed?: TaskCount;
}

interface TaskCount {
  threads: number;
  processes: number;
}

interface DelegationTaskCount extends TaskCount {
  managerId: string;
}

type ReclaimMode = 'observe' | 'reclaim';

// 名前・コマンド・パスで候補を選ばない: 素性を読まない約束と、パターンでプロセスを選ばない規約の両方に反するため。
interface ReclaimObservation {
  mode: ReclaimMode;
  // 委譲の CLI の引き取り手（#4494）。`null` は探したが無かった。起動ログにしか出ないと、クローンから効いているかを確かめられないため。
  subreaper: { command: string | null };
  candidates: number;
  candidateThreads: number;
  roots: number;
  largestTreeCandidates: number;
  singletonTrees: number;
  // 起動からの齢であって、孤児になってからの齢ではない: `ppid` が 1 へ移った時刻は `/proc` に無いため。
  oldestAgeSec?: number;
  medianAgeSec?: number;
  ageBuckets?: Array<{ upToSec?: number; count: number }>;
  signalled: number;
  killed: number;
  freedThreads: number;
  lastRunAt: number;
  // `/health` とは別に読み直す: 走査と同じ瞬間の値で、候補数と対にするため。
  pidsAtScan?: { current: number; max: number };
  notFired: ReclaimNotFired;
}

export interface ReclaimScanOptions {
  // 降ろす UID が分からない器では観測しない: 常設物と alteroid の子を所有 UID で分けられず、候補が `ppid == 1` の全部になるため。
  childUid: number;
  // `reclaim` は撃つ。`observe` は、委譲が0本のときの全員（`fireNoDelegations`）を撃たずに `observeOnly` へ数える。
  mode: ReclaimMode;
  view: ReclaimSessionView;
  // 起動時に決まった委譲の引き取り手（`delegationSubreaperOf`）。`null` は探したが無かった。
  delegationSubreaper: string | null;
}

export interface ReclaimSessionView {
  // 値ではなく関数で受ける: `TaskBreakdownReader` は1度だけ構築されて走り続け、値だと起動時点の空集合に固定されるため。
  // 材料を欄ごとの関数にしない: 欄ごとに呼ぶと別々の時点で計算し直され、境目の時刻をまたぐと同じ pid が2つの欄に入りうるため。1回の走査では頭で1回だけ呼ぶ。
  snapshot: () => ReclaimSessionSnapshot;
}

export interface ReclaimSessionSnapshot {
  live: ReadonlySet<number>;
  // runner プロセスを跨いで持ち越さない: 作り直し直後の古い孤児は「記憶に無い」側に落とし、撃たないため。
  knownTerminated: ReadonlySet<number>;
  // 持ち主が名簿に居るので `knownTerminated` に入れていない CLI の pid。観測の内訳にだけ使い、撃つ判定には渡さない。
  ownerListed: ReadonlySet<number>;
  // `knownTerminated` の部分集合（#5162）: 鍵の付け替えの畳みで背景処理を畳んだだけで、持ち主はまだ名簿に居る（または戻り待ち）委譲の pid。
  // 引き取り手（tini）を挟む構成では、この sid の木のうち CLI の枝だけを撃つ。空なら絞らない（木を丸ごと撃つ）。
  abandonedOwnerListed: ReadonlySet<number>;
  // `live` の大きさで代用しない: `childUser` 無しの構成では常に空集合で、生きた委譲があっても分岐1が撃ってしまうため。
  anyTrackedDelegations: boolean;
  // 持ち主が名簿に居る委譲の CLI の pid（終わった CLI の pid も含む）→ 持ち主の managerId（#6886）。切り離されたプロセスを委譲ごとに数えるためだけに使い、撃つ判定には渡さない。
  owners: ReadonlyMap<number, string>;
}

interface ReclaimHeldCounts {
  sidUnknown: number;
  sidLive: number;
  sidLeaderPresent: number;
  sidUnrecognised: number;
}

// 合計は `sidUnrecognised` と一致する。数えるだけで、撃つ判定には使わない（#5157）。
interface UnrecognisedOwnerSplit {
  ownerLive: number;
  ownerListed: number;
  ownerUnknown: number;
}

interface ReclaimNotFired {
  outsideRoots: {
    total: number;
    parentInScan: number;
    bySid?: ReclaimHeldCounts & { wouldFire: number; unrecognisedBy?: UnrecognisedOwnerSplit };
  };
  held?: ReclaimHeldCounts & { unrecognisedBy?: UnrecognisedOwnerSplit };
  observeOnly?: number;
}

interface TaskBreakdownOptions {
  procRoot?: string;
  reclaim?: ReclaimScanOptions;
  cgroupRoot?: string;
  procCgroupPath?: string;
  ownerUidOf?: (procRoot: string, pid: string) => Promise<number | undefined>;
  killFn?: (pid: number, signal: NodeJS.Signals) => void;
}

// Linux の `USER_HZ`（`sysconf(_SC_CLK_TCK)`）は実質 100 で固定: `/proc/<pid>/stat` の `starttime` はこの刻みで書かれる。
const CLOCK_TICKS_PER_SECOND = 100;
// `/proc` の全走査は O(pids) で、`/health` は頻繁に叩かれる: 毎回数え直すと heartbeat を遅くするためメモを持つ。
const SCAN_MEMO_TTL_MS = 1000;
const DEFAULT_PROC_CGROUP_PATH = '/proc/self/cgroup';

const ZOMBIE_COMMAND_LIMIT = 8;
const ZOMBIE_COMMAND_OTHER_LABEL = 'その他';

const DEFAULT_REAP_GRACE_MS = 10_000;

const INIT_PID = 1;

// `D` は候補にしない: シグナルが届かず、段1で「送ったのに減らない」が数え方の問題に見えるため。
// `Z` は候補にしない: tini の領分で、二重に数えるため。
const RECLAIM_EXCLUDED_STATES = new Set(['D', 'Z']);

const RECLAIM_AGE_BUCKET_BOUNDARIES_SEC = [60, 600, 3600, 21600] as const;

// 掃除の間隔（`RECLAIM_SWEEP_INTERVAL_MS`）の数回分。これより古い数えは出さない: 走査が止まった器で、古い本数を今の本数として見せないため。
const DETACHED_COUNT_MAX_AGE_MS = 60_000;

/**
 * 委譲ごとの、CLI の木の外へ切り離された生きたプロセスの本数（#6886）。`scanned` に居て `byManager` に無い委譲は 0 本と数え切れている。
 * `scanned` に居ない委譲（走査の後に名簿へ入ったもの）は数えていない。
 * 走査が読めなかった回・観測しない構成（降ろす UID が分からない）では作らない: 取れない軸に 0 を作らないため。
 */
interface DetachedTally {
  scanned: ReadonlySet<string>;
  byManager: ReadonlyMap<string, number>;
  // 同じ帰属で数えた、委譲の木（tini・CLI・子孫・切り離したもの・ゾンビ）の全部（#6905）。帰属を2回計算しないため、同じ走査で一緒に作る。
  tree: TreeTally;
}

/**
 * `byManager` は帰属が1本以上あった委譲だけ。`DetachedTally.scanned` に居て無い委譲は 0/0 と数え切れている（読む側が埋める）。
 * `unattributed` と委譲ごとの合計は、同じ走査の `TaskBreakdown.threads` / `processes` と一致する。
 */
interface TreeTally {
  byManager: ReadonlyMap<string, TaskCount>;
  unattributed: TaskCount;
}

// これを超えた委譲は `othersDelegations` へ畳む: `/health` と一覧を、委譲が増えても1行に収めるため。
const DELEGATION_BREAKDOWN_LIMIT = 8;

export interface DetachedProcessCounts extends DetachedTally {
  at: number;
}

export class TaskBreakdownReader {
  readonly #root: string;
  readonly #reclaim: ReclaimScanOptions | undefined;
  readonly #cgroupRoot: string;
  readonly #procCgroupPath: string;
  readonly #ownerUidOf: (procRoot: string, pid: string) => Promise<number | undefined>;
  readonly #killFn: (pid: number, signal: NodeJS.Signals) => void;
  #cache: { at: number; value: TaskBreakdown | undefined } | undefined;
  // 走っている走査に相乗りさせる: `/health`（名乗りの確認・配置の資源の問い）と回収の掃除は別々に来るので、走査が遅い器ほど
  // 走査中に次の要求が届き、O(pids) の走査が並んで器をさらに重くする。並んだ走査は回収の帳面（`#reaper` / `#lineage`）も並行に書き換え、
  // 古い写しで始めた走査が後から終わると、新しい走査が書いた系譜を古い系譜で上書きする（#4454 の仮説3の調べで見つけた）。
  #inflight: Promise<TaskBreakdown | undefined> | undefined;
  readonly #reaper = new Map<number, ReaperEntry>();
  readonly #lineage = new Map<number, LineageEntry>();
  readonly #branches = new Map<number, BranchEntry>();
  // 回収の系譜（`#lineage`）と分ける: 数えるための帰属は名簿に居る持ち主の pid を起点にしていて、撃つ判定の系譜へ混ぜると撃つ範囲が変わるため。
  readonly #detachedLineage = new Map<number, LineageEntry>();
  #detached: DetachedProcessCounts | undefined;

  constructor(options: TaskBreakdownOptions = {}) {
    this.#root = options.procRoot ?? '/proc';
    this.#reclaim = options.reclaim;
    this.#cgroupRoot = options.cgroupRoot ?? CGROUP_ROOT;
    this.#procCgroupPath = options.procCgroupPath ?? DEFAULT_PROC_CGROUP_PATH;
    this.#ownerUidOf = options.ownerUidOf ?? readOwnerUid;
    this.#killFn = options.killFn ?? ((pid, signal) => process.kill(pid, signal));
  }

  // 同期 I/O（`readdirSync` 等）にしない: 走査は O(pids) で、pids が枯れた器では `/health` が長時間止まり「消えた器」に化け、reclaim の欠落で「0本」と「数えられなかった」を分ける区別も消えるため。
  async read(): Promise<TaskBreakdown | undefined> {
    const now = Date.now();
    if (this.#cache !== undefined && now - this.#cache.at < SCAN_MEMO_TTL_MS) {
      return this.#cache.value;
    }
    return this.#scan(now);
  }

  // `read()` に任せない: ttl が `maxAgeMs` より長いと、古いのに走査されず回収が止まるため。
  async sweepIfStale(maxAgeMs: number): Promise<void> {
    const now = Date.now();
    if (this.#cache !== undefined && now - this.#cache.at < maxAgeMs) return;
    await this.#scan(now);
  }

  // 走査を待たない: `GET /managers` は送るかの判定に使われ、pids が枯れた器で走査に塞がると「消えた器」に化けるため。最後の走査の写しを返す。
  detachedProcessCounts(now: number = Date.now()): DetachedProcessCounts | undefined {
    const detached = this.#detached;
    if (detached === undefined || now - detached.at > DETACHED_COUNT_MAX_AGE_MS) return undefined;
    return detached;
  }

  // 走っている走査があれば、新しく始めずにその結果を返す。返す値はその走査を始めた時点の写しで、`ttlMs` より古いことがある
  // （走査そのものが `ttlMs` より長くかかる器でだけ起きる。そういう器で走査を重ねるほうが、写しの古さより害が大きい）。
  #scan(now: number): Promise<TaskBreakdown | undefined> {
    if (this.#inflight !== undefined) return this.#inflight;
    const inflight = this.#scanOnce(now).finally(() => {
      if (this.#inflight === inflight) this.#inflight = undefined;
    });
    this.#inflight = inflight;
    return inflight;
  }

  async #scanOnce(now: number): Promise<TaskBreakdown | undefined> {
    const scanned = await scanTasks(this.#root, CLOCK_TICKS_PER_SECOND, now, this.#reclaim, {
      cgroupRoot: this.#cgroupRoot,
      procCgroupPath: this.#procCgroupPath,
      ownerUidOf: this.#ownerUidOf,
      killFn: this.#killFn,
      reaper: this.#reaper,
      lineage: this.#lineage,
      branches: this.#branches,
      detachedLineage: this.#detachedLineage,
    });
    const value = scanned?.breakdown;
    this.#cache = { at: now, value };
    // 読めなかった回は前の数えを残さない: 古い本数を今の本数として見せないため
    this.#detached = scanned?.detached === undefined ? undefined : { at: now, ...scanned.detached };
    return value;
  }
}

// デーモンの heartbeat（`HEARTBEAT_INTERVAL_MS`）と同じ間隔にする: 揃えておけば、デーモンが居ない間の掃除の遅れを heartbeat と同じ尺で読めるため。
const RECLAIM_SWEEP_INTERVAL_MS = 10_000;

// `/health` だけに走査を任せない: デーモンが居ない間は誰も叩かず、畳んだ木が撃たれないまま残るため。
export function startReclaimSweep(reader: Pick<TaskBreakdownReader, 'sweepIfStale'>): () => void {
  const intervalMs = RECLAIM_SWEEP_INTERVAL_MS;
  let running = false;
  const handle = setInterval(() => {
    // 重ねて走らせない: 走査は O(pids) で、遅い器では前の回が終わる前に次が来るため。
    if (running) return;
    running = true;
    // 失敗は握る: 次の回で取り戻せるが、unhandled rejection はランナーごと落とすため。
    void reader
      .sweepIfStale(intervalMs)
      .catch(() => undefined)
      .finally(() => {
        running = false;
      });
  }, intervalMs);
  handle.unref();
  return () => clearInterval(handle);
}

interface ScannedProcess {
  pid: number;
  ppid: number;
  state: string;
  numThreads: number;
  starttime: number;
  sid: number | undefined;
  ownerUid: number | undefined;
}

// これ以外のエラーは「読めなかった」として扱う: `EAGAIN` / `EMFILE` を黙って飛ばすと「孤児は居ない」という嘘になるため。
const VANISHED_ERROR_CODES = new Set(['ENOENT', 'ESRCH']);

interface ScanHealth {
  degraded: boolean;
}

function isVanished(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  return code !== undefined && VANISHED_ERROR_CODES.has(code);
}

async function scanTasks(
  root: string,
  clockTicksPerSecond: number,
  nowMs: number,
  reclaim: ReclaimScanOptions | undefined,
  deps: {
    cgroupRoot: string;
    procCgroupPath: string;
    ownerUidOf: (procRoot: string, pid: string) => Promise<number | undefined>;
    killFn: (pid: number, signal: NodeJS.Signals) => void;
    reaper: Map<number, ReaperEntry>;
    lineage: Map<number, LineageEntry>;
    branches: Map<number, BranchEntry>;
    detachedLineage: Map<number, LineageEntry>;
  },
): Promise<{ breakdown: TaskBreakdown; detached: DetachedTally | undefined } | undefined> {
  let entries: string[];
  try {
    entries = await readdir(root);
  } catch {
    return undefined;
  }

  const health: ScanHealth = { degraded: false };
  const uptimeSeconds = await readUptimeSeconds(root);

  let threads = 0;
  let processes = 0;
  let zombies = 0;
  const zombieCommandCounts = new Map<string, number>();
  let oldestZombieStarttime: number | undefined;
  const scanned: ScannedProcess[] = [];

  for (const entry of entries) {
    if (!/^\d+$/.test(entry)) continue;
    const parsed = await readStat(root, entry, health);
    if (parsed === undefined) continue;

    processes += 1;
    threads += parsed.numThreads;

    if (parsed.state === 'Z') {
      zombies += 1;
      zombieCommandCounts.set(parsed.comm, (zombieCommandCounts.get(parsed.comm) ?? 0) + 1);
      if (oldestZombieStarttime === undefined || parsed.starttime < oldestZombieStarttime) {
        oldestZombieStarttime = parsed.starttime;
      }
    }

    if (reclaim !== undefined) {
      scanned.push({
        pid: Number(entry),
        ppid: parsed.ppid,
        state: parsed.state,
        numThreads: parsed.numThreads,
        starttime: parsed.starttime,
        sid: parsed.sid,
        ownerUid: await ownerUidOrDegraded(deps.ownerUidOf, root, entry, health),
      });
    }
  }

  const result: TaskBreakdown = { threads, processes, zombies };

  if (zombieCommandCounts.size > 0) {
    result.zombieCommands = topZombieCommands(zombieCommandCounts);
  }

  if (oldestZombieStarttime !== undefined && uptimeSeconds !== undefined) {
    const ageSeconds = ageSecondsOf(uptimeSeconds, oldestZombieStarttime, clockTicksPerSecond);
    if (Number.isFinite(ageSeconds)) {
      result.oldestZombieSeconds = Math.max(0, ageSeconds);
    }
  }

  if (reclaim !== undefined && !health.degraded) {
    const observed = await observeReclaim(
      scanned,
      reclaim,
      clockTicksPerSecond,
      uptimeSeconds,
      nowMs,
      deps,
    );
    result.reclaim = observed.observation;
    Object.assign(result, delegationBreakdownOf(observed.detached.tree));
    return { breakdown: result, detached: observed.detached };
  }

  return { breakdown: result, detached: undefined };
}

// threads の大きい順、同数は managerId 順（出力を安定させるため）。
function delegationBreakdownOf(
  tree: TreeTally,
): Required<Pick<TaskBreakdown, 'byDelegation' | 'unattributed'>> &
  Pick<TaskBreakdown, 'othersDelegations'> {
  const sorted = [...tree.byManager]
    .filter(([, count]) => count.processes > 0)
    .map(([managerId, count]) => ({ managerId, ...count }))
    .sort((a, b) => b.threads - a.threads || (a.managerId < b.managerId ? -1 : 1));
  const rest = sorted.slice(DELEGATION_BREAKDOWN_LIMIT);
  return {
    byDelegation: sorted.slice(0, DELEGATION_BREAKDOWN_LIMIT),
    ...(rest.length === 0
      ? {}
      : {
          othersDelegations: {
            count: rest.length,
            threads: rest.reduce((sum, entry) => sum + entry.threads, 0),
            processes: rest.reduce((sum, entry) => sum + entry.processes, 0),
          },
        }),
    unattributed: tree.unattributed,
  };
}

// 起動からの経過秒（`/proc/uptime`）から、プロセスの開始（`starttime` はクロック刻み）を引いて切り捨てる。
// 負や有限でない値の扱い（0 へ丸める・捨てる）は呼び手が決める。
function ageSecondsOf(
  uptimeSeconds: number,
  starttime: number,
  clockTicksPerSecond: number,
): number {
  return Math.floor(uptimeSeconds - starttime / clockTicksPerSecond);
}

// 投げたら「読めなかった」として数える: 握り潰して `undefined` にすると、候補から静かに漏れて「孤児は居ない」に化けるため。
async function ownerUidOrDegraded(
  ownerUidOf: (procRoot: string, pid: string) => Promise<number | undefined>,
  root: string,
  pid: string,
  health: ScanHealth,
): Promise<number | undefined> {
  try {
    return await ownerUidOf(root, pid);
  } catch (error) {
    if (!isVanished(error)) health.degraded = true;
    return undefined;
  }
}

function childrenByPpidOf(scanned: readonly ScannedProcess[]): Map<number, ScannedProcess[]> {
  const children = new Map<number, ScannedProcess[]>();
  for (const entry of scanned) {
    const siblings = children.get(entry.ppid);
    if (siblings === undefined) children.set(entry.ppid, [entry]);
    else siblings.push(entry);
  }
  return children;
}

async function observeReclaim(
  scanned: readonly ScannedProcess[],
  reclaim: ReclaimScanOptions,
  clockTicksPerSecond: number,
  uptimeSeconds: number | undefined,
  nowMs: number,
  deps: {
    cgroupRoot: string;
    procCgroupPath: string;
    killFn: (pid: number, signal: NodeJS.Signals) => void;
    reaper: Map<number, ReaperEntry>;
    lineage: Map<number, LineageEntry>;
    branches: Map<number, BranchEntry>;
    detachedLineage: Map<number, LineageEntry>;
  },
): Promise<{ observation: ReclaimObservation; detached: DetachedTally }> {
  // 走査の索引は1回だけ作って、帰属・枝・判定・片付けへ渡す。
  const children = childrenByPpidOf(scanned);
  const byPid = new Map(scanned.map((entry) => [entry.pid, entry]));

  // root が所有する `ppid == 1` のプロセス（runner 自身など）を種にしない: その部分木に居る生きたセッションまで候補に入るため。
  const roots = scanned.filter(
    (entry) =>
      entry.ppid === INIT_PID && entry.ownerUid === reclaim.childUid && entry.pid !== INIT_PID,
  );

  // 判定材料は1回だけ取る: BFS の途中で値が動くと、同じ回の中で判定がぶれるため。
  const { view, mode } = reclaim;
  const snapshot = view.snapshot();
  const liveSessionPids = snapshot.live;
  const knownTerminatedSessionPids = snapshot.knownTerminated;
  const anyTrackedDelegations = snapshot.anyTrackedDelegations;
  // sid と同じ pid が走査に実在するなら撃たない（`byPid.has(sid)`）: pid が使い回されて別の委譲の配下が新しいセッションを開いたか、本人がまだ生きているため。

  const attributions = attributeSids(
    scanned,
    byPid,
    liveSessionPids,
    knownTerminatedSessionPids,
    deps.lineage,
  );
  deps.lineage.clear();
  for (const entry of scanned) {
    const attribution = attributions.get(entry.pid);
    if (attribution === undefined || attribution.source === 'own') continue;
    deps.lineage.set(entry.pid, { starttime: entry.starttime, sid: attribution.sid });
  }
  // 枝は引き取り手（tini）を挟む構成でだけ付ける: 挟まない構成では追跡している pid が CLI そのもので、直の子に枝の区別が無いため。
  const ownerListedSessionPids = snapshot.ownerListed;
  const abandonedOwnerListedSessionPids = snapshot.abandonedOwnerListed;
  const tiniInUse = typeof reclaim.delegationSubreaper === 'string';
  const branches = tiniInUse
    ? attributeBranches(
        scanned,
        byPid,
        children,
        new Set([...liveSessionPids, ...knownTerminatedSessionPids, ...ownerListedSessionPids]),
        deps.branches,
      )
    : new Map<number, Branch>();
  deps.branches.clear();
  for (const entry of scanned) {
    const branch = branches.get(entry.pid);
    if (branch !== undefined) deps.branches.set(entry.pid, { starttime: entry.starttime, branch });
  }
  const detached = countDetachedByOwner(
    scanned,
    byPid,
    children,
    snapshot.owners,
    tiniInUse,
    deps.detachedLineage,
  );
  const narrowToCliBranch: CliBranchNarrowing | undefined =
    tiniInUse && abandonedOwnerListedSessionPids.size > 0
      ? {
          sids: abandonedOwnerListedSessionPids,
          branchOf: (pid) => deps.branches.get(pid)?.branch,
        }
      : undefined;
  const verdictOf = (entry: ScannedProcess): ReapVerdict =>
    reapVerdictOf(
      entry,
      attributions.get(entry.pid),
      liveSessionPids,
      knownTerminatedSessionPids,
      anyTrackedDelegations,
      byPid,
      narrowToCliBranch,
    );
  const firesVerdict = (verdict: ReapVerdict): boolean =>
    verdict === 'fireNoDelegations' ? mode === 'reclaim' : isFireVerdict(verdict);
  const heldUnrecognisedBy = emptyUnrecognisedSplit();
  const outsideUnrecognisedBy = emptyUnrecognisedSplit();
  // 撃たずに残した abandonTree の木の引き取られた枝も「持ち主が名簿に居るので守っている」に数える（#5162）
  const ownerListedForSplit = new Set([
    ...ownerListedSessionPids,
    ...abandonedOwnerListedSessionPids,
  ]);
  const noteUnrecognised = (split: UnrecognisedOwnerSplit, entry: ScannedProcess) => {
    split[
      unrecognisedOwnerKindOf(
        entry,
        attributions.get(entry.pid),
        liveSessionPids,
        ownerListedForSplit,
      )
    ] += 1;
  };

  let candidates = 0;
  let candidateThreads = 0;
  let oldestStarttime: number | undefined;
  let largestTreeCandidates = 0;
  let singletonTrees = 0;
  const candidateStarttimes: number[] = [];
  const fireCandidates: Array<{ pid: number; starttime: number; numThreads: number }> = [];
  const held = emptyHeldCounts();
  let observeOnly = 0;

  // 除外 state のプロセスも通り抜ける: 撃てない親の下に撃てる子が居ることがあるため。
  const visited = new Set<number>();
  for (const root of roots) {
    let treeCandidates = 0;
    const queue = [root];
    for (let entry = queue.pop(); entry !== undefined; entry = queue.pop()) {
      if (visited.has(entry.pid)) continue;
      visited.add(entry.pid);

      if (entry.ownerUid === reclaim.childUid && !RECLAIM_EXCLUDED_STATES.has(entry.state)) {
        candidates += 1;
        candidateThreads += entry.numThreads;
        treeCandidates += 1;
        candidateStarttimes.push(entry.starttime);
        if (oldestStarttime === undefined || entry.starttime < oldestStarttime) {
          oldestStarttime = entry.starttime;
        }

        const verdict = verdictOf(entry);
        if (isFireVerdict(verdict)) {
          if (firesVerdict(verdict)) {
            fireCandidates.push({
              pid: entry.pid,
              starttime: entry.starttime,
              numThreads: entry.numThreads,
            });
          } else {
            observeOnly += 1;
          }
        } else {
          held[verdict] += 1;
          if (verdict === 'sidUnrecognised') noteUnrecognised(heldUnrecognisedBy, entry);
        }
      }

      for (const child of children.get(entry.pid) ?? []) {
        if (child.pid !== entry.pid) queue.push(child);
      }
    }

    if (treeCandidates > largestTreeCandidates) largestTreeCandidates = treeCandidates;
    if (treeCandidates === 1) singletonTrees += 1;
  }

  const outsideRoots = { total: 0, parentInScan: 0 };
  const outsideBySid = { ...emptyHeldCounts(), wouldFire: 0 };
  for (const entry of scanned) {
    if (visited.has(entry.pid)) continue;
    if (entry.pid === INIT_PID) continue;
    if (entry.ownerUid !== reclaim.childUid || RECLAIM_EXCLUDED_STATES.has(entry.state)) continue;
    outsideRoots.total += 1;
    if (byPid.has(entry.ppid)) outsideRoots.parentInScan += 1;
    const verdict = verdictOf(entry);
    if (isFireVerdict(verdict)) outsideBySid.wouldFire += 1;
    else {
      outsideBySid[verdict] += 1;
      if (verdict === 'sidUnrecognised') noteUnrecognised(outsideUnrecognisedBy, entry);
    }
  }

  const fired = reconcileReaper(deps.reaper, fireCandidates, byPid, nowMs, deps.killFn);

  const observation: ReclaimObservation = {
    mode,
    subreaper: { command: reclaim.delegationSubreaper },
    candidates,
    candidateThreads,
    roots: roots.length,
    largestTreeCandidates,
    singletonTrees,
    signalled: fired.signalled,
    killed: fired.killed,
    freedThreads: fired.freedThreads,
    lastRunAt: nowMs,
    notFired: {
      outsideRoots: {
        ...outsideRoots,
        bySid: { ...outsideBySid, unrecognisedBy: outsideUnrecognisedBy },
      },
      held: { ...held, unrecognisedBy: heldUnrecognisedBy },
      ...(mode === 'observe' ? { observeOnly } : {}),
    },
  };

  if (oldestStarttime !== undefined && uptimeSeconds !== undefined) {
    const ageSeconds = ageSecondsOf(uptimeSeconds, oldestStarttime, clockTicksPerSecond);
    if (Number.isFinite(ageSeconds)) observation.oldestAgeSec = Math.max(0, ageSeconds);
  }

  if (candidateStarttimes.length > 0 && uptimeSeconds !== undefined) {
    const ages = candidateStarttimes.map((starttime) =>
      Math.max(0, ageSecondsOf(uptimeSeconds, starttime, clockTicksPerSecond)),
    );
    observation.medianAgeSec = medianAgeOf(ages);
    observation.ageBuckets = bucketAges(ages);
  }

  const { pids } = await readExecutionResources({
    cgroupRoot: deps.cgroupRoot,
    procCgroupPath: deps.procCgroupPath,
  });
  if (pids !== undefined) observation.pidsAtScan = pids;

  return { observation, detached };
}

/**
 * 委譲ごとに、CLI の木の外へ切り離された生きたプロセスを数える（#6886）。`&`・`nohup`・`setsid` で切り離した試験やビルドは
 * SDK の背景処理の一覧（`background_tasks_changed`）に載らず、終わっても誰も担当を起こさない。その本数を委譲の観測に載せるため。
 *
 * - 帰属: 自分の sid が持ち主の pid か、祖先・前の走査（`lineage`）から継いだ sid（`attributeSids` と同じ継ぎ方）。
 *   `setsid` した子は sid が変わるが、引き取り手（tini）を挟む構成では tini の子として残るので祖先から継げる
 * - 数えないもの: 持ち主の pid そのもの（CLI、または tini）と、CLI の子孫（いま走っている Bash・`run_in_background` の Bash・MCP サーバー。
 *   SDK が追っているか、CLI と一緒に終わる）。ゾンビ（`Z`）は走っていないので数えない
 * - CLI の pid: tini を挟む構成では tini の直の子のうち starttime がいちばん古いもの（`attributeBranches` と同じ見立て）、挟まない構成では持ち主の pid そのもの。
 *   CLI が走査に居ない（終わった）委譲は、帰属したものを全部数える（追っている者が居ない）
 *
 * 同じ帰属で、委譲ごとの木のスレッド数・プロセス数も数える（#6905）。ここで帰属を計算し直さない: 切り離しの数えと木の数えが別の帰属を見ると、
 * 合計（委譲ごと＋`unattributed`）が走査の `threads` / `processes` と一致する保証が崩れるため。数えるのは帰属した全部（tini・CLI・子孫・切り離したもの・ゾンビ）。
 * 撃つ判定の系譜（`deps.lineage`）には混ぜない。
 *
 * 枝（`deps.branches`）の台帳は使わない: 台帳の `adopted` は一度引き取られたら外さない作りで、ここで要るのは「いま CLI の子孫か」だけだから。
 */
function countDetachedByOwner(
  scanned: readonly ScannedProcess[],
  byPid: ReadonlyMap<number, ScannedProcess>,
  childrenByPpid: ReadonlyMap<number, readonly ScannedProcess[]>,
  owners: ReadonlyMap<number, string>,
  tiniInUse: boolean,
  lineage: Map<number, LineageEntry>,
): DetachedTally {
  const ownerSids = new Set(owners.keys());
  const attributions = attributeSids(scanned, byPid, ownerSids, new Set(), lineage);
  lineage.clear();
  for (const entry of scanned) {
    const attribution = attributions.get(entry.pid);
    if (attribution === undefined || attribution.source === 'own') continue;
    lineage.set(entry.pid, { starttime: entry.starttime, sid: attribution.sid });
  }

  const cliOf = new Map<number, number>();
  for (const sid of ownerSids) {
    if (!byPid.has(sid)) continue;
    if (!tiniInUse) {
      cliOf.set(sid, sid);
      continue;
    }
    const oldest = (childrenByPpid.get(sid) ?? [])
      .filter((child) => child.pid !== sid)
      .sort((a, b) => a.starttime - b.starttime || a.pid - b.pid)[0];
    if (oldest !== undefined) cliOf.set(sid, oldest.pid);
  }

  const counts = new Map<string, number>();
  const treeByManager = new Map<string, TaskCount>();
  const unattributed: TaskCount = { threads: 0, processes: 0 };
  for (const entry of scanned) {
    const attribution = attributions.get(entry.pid);
    const managerId = attribution === undefined ? undefined : owners.get(attribution.sid);
    if (attribution === undefined || managerId === undefined) {
      addTask(unattributed, entry);
      continue;
    }
    const tree = treeByManager.get(managerId) ?? { threads: 0, processes: 0 };
    addTask(tree, entry);
    treeByManager.set(managerId, tree);
    if (entry.pid === attribution.sid || entry.state === 'Z') continue;
    const cli = cliOf.get(attribution.sid);
    if (cli !== undefined && isWithinTree(entry, cli, byPid)) continue;
    counts.set(managerId, (counts.get(managerId) ?? 0) + 1);
  }
  return {
    scanned: new Set(owners.values()),
    byManager: counts,
    tree: { byManager: treeByManager, unattributed },
  };
}

// ゾンビは pids の枠を1つ持つので数える。スレッド数は `stat` の `num_threads` のまま。
function addTask(into: TaskCount, entry: ScannedProcess): void {
  into.threads += entry.numThreads;
  into.processes += 1;
}

function isWithinTree(
  entry: ScannedProcess,
  rootPid: number,
  byPid: ReadonlyMap<number, ScannedProcess>,
): boolean {
  const seen = new Set<number>();
  for (
    let current: ScannedProcess | undefined = entry;
    current !== undefined && !seen.has(current.pid);
    current = byPid.get(current.ppid)
  ) {
    if (current.pid === rootPid) return true;
    seen.add(current.pid);
  }
  return false;
}

// 分岐1（委譲が0本）には pid 使い回しの守りを適用しない: 生きた委譲が無く使い回しの危険が無い上、`setsid nohup` で孤立したサーバの残骸が永久に残るため。
// 分岐1は `liveSessionPids` の大きさで判定しない: `ReclaimSessionSnapshot.anyTrackedDelegations` の理由と同じ。
// 終端した委譲の sid が走査に居ない回は、呼び手（`reapVerdictOf`）が先に返す。ここへ来て `knownTerminated` に入っている sid は、走査に居るもの（`sidLeaderPresent`）だけである。
function reapVerdictFor(
  sid: number | undefined,
  liveSessionPids: ReadonlySet<number>,
  knownTerminatedSessionPids: ReadonlySet<number>,
  anyTrackedDelegations: boolean,
): 'fireNoDelegations' | keyof ReclaimHeldCounts {
  if (!anyTrackedDelegations) return 'fireNoDelegations';
  if (sid === undefined) return 'sidUnknown';
  if (liveSessionPids.has(sid)) return 'sidLive';
  if (knownTerminatedSessionPids.has(sid)) return 'sidLeaderPresent';
  return 'sidUnrecognised';
}

// 撃つ判定は2つだけ: 委譲が0本のときの全員（`fireNoDelegations`。`observe` では撃たずに数える）と、終端した委譲の帰属で撃つもの（`fire`）。
// 帰属の出所（自分の sid・祖先・台帳）は撃つかどうかに効かないので、判定の名前では分けない。
type ReapVerdict = 'fireNoDelegations' | 'fire' | keyof ReclaimHeldCounts;

function isFireVerdict(verdict: ReapVerdict): verdict is 'fireNoDelegations' | 'fire' {
  return verdict === 'fireNoDelegations' || verdict === 'fire';
}

// 'own' は自分の sid、'inherited' は祖先（木）か台帳（前の走査）から継いだ sid。
interface SidAttribution {
  sid: number;
  source: 'own' | 'inherited';
}

// pid と starttime の組で1つのプロセスを指す: pid が別のプロセスへ使い回されても引かないため。
interface LineageEntry {
  starttime: number;
  sid: number;
}

function attributeSids(
  scanned: readonly ScannedProcess[],
  byPid: ReadonlyMap<number, ScannedProcess>,
  liveSessionPids: ReadonlySet<number>,
  knownTerminatedSessionPids: ReadonlySet<number>,
  lineage: ReadonlyMap<number, LineageEntry>,
): Map<number, SidAttribution> {
  const result = new Map<number, SidAttribution>();
  const settled = new Set<number>();

  const ownOf = (entry: ScannedProcess): SidAttribution | undefined =>
    entry.sid !== undefined &&
    (liveSessionPids.has(entry.sid) || knownTerminatedSessionPids.has(entry.sid))
      ? { sid: entry.sid, source: 'own' }
      : undefined;
  const ledgerOf = (entry: ScannedProcess): SidAttribution | undefined => {
    const row = lineage.get(entry.pid);
    return row !== undefined && row.starttime === entry.starttime
      ? { sid: row.sid, source: 'inherited' }
      : undefined;
  };

  for (const start of scanned) {
    if (settled.has(start.pid)) continue;
    const chain: ScannedProcess[] = [];
    const onChain = new Set<number>();
    let top: ScannedProcess | undefined = start;
    while (top !== undefined && !settled.has(top.pid) && !onChain.has(top.pid)) {
      chain.push(top);
      onChain.add(top.pid);
      const parent: ScannedProcess | undefined = byPid.get(top.ppid);
      top = parent !== undefined && parent.pid !== top.pid ? parent : undefined;
    }
    let above: SidAttribution | undefined =
      top !== undefined && settled.has(top.pid) ? result.get(top.pid) : undefined;
    for (let i = chain.length - 1; i >= 0; i -= 1) {
      const entry = chain[i] as ScannedProcess;
      const attribution =
        ownOf(entry) ??
        (above === undefined ? undefined : ({ sid: above.sid, source: 'inherited' } as const)) ??
        ledgerOf(entry);
      if (attribution !== undefined) result.set(entry.pid, attribution);
      settled.add(entry.pid);
      above = attribution;
    }
  }
  return result;
}

// 引き取り手（tini）を挟む構成で、追跡している pid（tini）の木の中の子孫がどちらの枝に居たか（#5162）。
//  cli: tini の直の子のうち starttime がいちばん古いもの（tini が起こした CLI）と、その子孫。背景の Bash とその子。
//  adopted: tini の直の子のうち CLI ではないもの（親が先に終わって tini に引き取られた、切り離されたサーバー。`pg_ctl` の postmaster・`setsid -f` など）と、その子孫。
type Branch = 'cli' | 'adopted';

// pid と starttime の組で引く: pid が別のプロセスへ使い回されても引かないため。
interface BranchEntry {
  starttime: number;
  branch: Branch;
}

// 鍵の付け替えの畳み（`abandonTree`）で捨てた委譲の sid は、持ち主が名簿に居る間 CLI の枝だけを撃つ。
// 引き取られた枝と、枝の分からない子孫は撃たずに守る。理由は2つ:
//  - #5044 が撃ちたいのは畳んだ背景処理で、担当が自分で切り離して起こした長生きのサーバーではない
//  - `pg_ctl` の postmaster が、鍵の入れ替えのたびに撃たれていた（#5162）
// 手放すもの: 最後の走査より後に生まれて台帳に無い背景処理は、枝が分からないので撃たない。
// 木の丸ごとを撃つ従来の形（持ち主が名簿から消えた後・failed / lost・tini を挟まない構成）はこの絞りに掛からない。
interface CliBranchNarrowing {
  sids: ReadonlySet<number>;
  branchOf: (pid: number) => Branch | undefined;
}

function isOutsideCliBranch(
  entry: ScannedProcess,
  firingSid: number,
  narrowing: CliBranchNarrowing | undefined,
): boolean {
  return (
    narrowing !== undefined &&
    narrowing.sids.has(firingSid) &&
    narrowing.branchOf(entry.pid) !== 'cli'
  );
}

// 追跡している pid が走査に居る間だけ、その直の子から枝を決める。tini は CLI が終われば終わるので、撃つ回には居ない: 台帳（前の走査の枝）を引き継ぐ。
// 台帳の `adopted` は外さない: `pg_ctl` の postmaster は引き取られる直前まで CLI の枝の子（pg_ctl の子）に見えるため。
function attributeBranches(
  scanned: readonly ScannedProcess[],
  byPid: ReadonlyMap<number, ScannedProcess>,
  childrenByPpid: ReadonlyMap<number, readonly ScannedProcess[]>,
  trackedPids: ReadonlySet<number>,
  ledger: ReadonlyMap<number, BranchEntry>,
): Map<number, Branch> {
  const cliChildOf = new Map<number, number>();
  for (const pid of trackedPids) {
    const oldest = (childrenByPpid.get(pid) ?? [])
      .filter((child) => child.pid !== pid)
      .sort((a, b) => a.starttime - b.starttime || a.pid - b.pid)[0];
    if (oldest !== undefined) cliChildOf.set(pid, oldest.pid);
  }

  const result = new Map<number, Branch | undefined>();
  const visiting = new Set<number>();
  const ledgerBranchOf = (entry: ScannedProcess): Branch | undefined => {
    const row = ledger.get(entry.pid);
    return row !== undefined && row.starttime === entry.starttime ? row.branch : undefined;
  };
  const branchOf = (entry: ScannedProcess): Branch | undefined => {
    if (result.has(entry.pid)) return result.get(entry.pid);
    if (visiting.has(entry.pid)) return undefined;
    visiting.add(entry.pid);
    const parent = entry.ppid === entry.pid ? undefined : byPid.get(entry.ppid);
    const recorded = ledgerBranchOf(entry);
    let branch: Branch | undefined;
    if (parent !== undefined && trackedPids.has(parent.pid)) {
      branch =
        cliChildOf.get(parent.pid) === entry.pid && recorded !== 'adopted' ? 'cli' : 'adopted';
    } else {
      const parentBranch = parent === undefined ? undefined : branchOf(parent);
      branch =
        parentBranch === 'adopted' || recorded === 'adopted'
          ? 'adopted'
          : (parentBranch ?? recorded);
    }
    visiting.delete(entry.pid);
    result.set(entry.pid, branch);
    return branch;
  };

  const branches = new Map<number, Branch>();
  for (const entry of scanned) {
    const branch = branchOf(entry);
    if (branch !== undefined) branches.set(entry.pid, branch);
  }
  return branches;
}

// 終端した委譲の判定を分岐1より先に置く: 委譲が0本になった後ほど、終わった委譲の木が残りやすいため。
// 帰属を継ぐのは自分の sid が認識できないときだけ: 生きた委譲のもの・読めないものは継がない。
function reapVerdictOf(
  entry: ScannedProcess,
  attribution: SidAttribution | undefined,
  liveSessionPids: ReadonlySet<number>,
  knownTerminatedSessionPids: ReadonlySet<number>,
  anyTrackedDelegations: boolean,
  byPid: ReadonlyMap<number, ScannedProcess>,
  narrowToCliBranch: CliBranchNarrowing | undefined,
): ReapVerdict {
  const { sid } = entry;
  if (sid !== undefined && !liveSessionPids.has(sid)) {
    if (knownTerminatedSessionPids.has(sid)) {
      if (!byPid.has(sid)) {
        return isOutsideCliBranch(entry, sid, narrowToCliBranch) ? 'sidUnrecognised' : 'fire';
      }
    } else if (
      attribution !== undefined &&
      attribution.source !== 'own' &&
      knownTerminatedSessionPids.has(attribution.sid) &&
      !liveSessionPids.has(attribution.sid) &&
      !byPid.has(attribution.sid)
    ) {
      if (isOutsideCliBranch(entry, attribution.sid, narrowToCliBranch)) return 'sidUnrecognised';
      return 'fire';
    }
  }
  return reapVerdictFor(sid, liveSessionPids, knownTerminatedSessionPids, anyTrackedDelegations);
}

function emptyUnrecognisedSplit(): UnrecognisedOwnerSplit {
  return { ownerLive: 0, ownerListed: 0, ownerUnknown: 0 };
}

// 数えるためだけの分類で、`reapVerdictOf` には渡さない（判定を変えない）。
// 辿る sid は `reapVerdictOf` が帰属を継ぐときと同じ（自分の sid と、先祖・台帳から継いだ sid）。live を名簿より先に見る。
function unrecognisedOwnerKindOf(
  entry: ScannedProcess,
  attribution: SidAttribution | undefined,
  liveSessionPids: ReadonlySet<number>,
  ownerListedSessionPids: ReadonlySet<number>,
): keyof UnrecognisedOwnerSplit {
  const sids = [entry.sid, attribution?.sid].filter((sid): sid is number => sid !== undefined);
  if (sids.some((sid) => liveSessionPids.has(sid))) return 'ownerLive';
  if (sids.some((sid) => ownerListedSessionPids.has(sid))) return 'ownerListed';
  return 'ownerUnknown';
}

function emptyHeldCounts(): ReclaimHeldCounts {
  return { sidUnknown: 0, sidLive: 0, sidLeaderPresent: 0, sidUnrecognised: 0 };
}

interface ReaperEntry {
  // pid だけでは同じプロセスと決まらない: starttime が違えば、pid が使い回された別のプロセスとみなす。
  starttime: number;
  sigtermAt: number;
  sigkillAt: number | undefined;
  numThreads: number;
}

// 手順の順序を入れ替えない: 先に「居ない」エントリを片付けないと、同じ回に「消えた」と「まだ発砲していない」が両立する pid が生まれるため。
function reconcileReaper(
  reaper: Map<number, ReaperEntry>,
  fireCandidates: readonly { pid: number; starttime: number; numThreads: number }[],
  byPid: ReadonlyMap<number, ScannedProcess>,
  nowMs: number,
  killFn: (pid: number, signal: NodeJS.Signals) => void,
): { signalled: number; killed: number; freedThreads: number } {
  let freedThreads = 0;
  for (const [pid, entry] of [...reaper.entries()]) {
    if (byPid.get(pid)?.starttime === entry.starttime) continue;
    freedThreads += entry.numThreads;
    reaper.delete(pid);
  }

  let signalled = 0;
  for (const candidate of fireCandidates) {
    if (reaper.has(candidate.pid)) continue;
    try {
      killFn(candidate.pid, 'SIGTERM');
    } catch {
      continue;
    }
    reaper.set(candidate.pid, {
      starttime: candidate.starttime,
      sigtermAt: nowMs,
      sigkillAt: undefined,
      numThreads: candidate.numThreads,
    });
    signalled += 1;
  }

  let killed = 0;
  const fireByPid = new Map(fireCandidates.map((candidate) => [candidate.pid, candidate]));
  for (const [pid, entry] of reaper) {
    if (entry.sigkillAt !== undefined) continue;
    if (nowMs - entry.sigtermAt < DEFAULT_REAP_GRACE_MS) continue;
    if (fireByPid.get(pid)?.starttime !== entry.starttime) continue;
    try {
      killFn(pid, 'SIGKILL');
    } catch {
      continue;
    }
    entry.sigkillAt = nowMs;
    killed += 1;
  }

  return { signalled, killed, freedThreads };
}

function medianAgeOf(ages: readonly number[]): number {
  const sorted = [...ages].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  const upper = sorted.at(mid) ?? 0;
  if (sorted.length % 2 === 1) return upper;
  const lower = sorted.at(mid - 1) ?? 0;
  return Math.floor((lower + upper) / 2);
}

function bucketAges(ages: readonly number[]): Array<{ upToSec?: number; count: number }> {
  const buckets = RECLAIM_AGE_BUCKET_BOUNDARIES_SEC.map((upToSec) => ({ upToSec, count: 0 }));
  const tail: { upToSec?: number; count: number } = { count: 0 };
  for (const age of ages) {
    const bucket = buckets.find((candidate) => age < candidate.upToSec);
    if (bucket !== undefined) bucket.count += 1;
    else tail.count += 1;
  }
  return [...buckets, tail];
}

// ここで `catch` しない: 消えた（`ENOENT`）と読めなかった（`EAGAIN` 等）の区別は呼び出し側が付けるため。
async function readOwnerUid(root: string, pid: string): Promise<number | undefined> {
  return (await stat(join(root, pid))).uid;
}

async function readText(path: string): Promise<string | undefined> {
  try {
    return (await readFile(path, 'utf8')).trim();
  } catch {
    return undefined;
  }
}

async function readUptimeSeconds(root: string): Promise<number | undefined> {
  const raw = await readText(join(root, 'uptime'));
  if (raw === undefined) return undefined;
  const value = Number(raw.split(/\s+/)[0]);
  return Number.isFinite(value) ? value : undefined;
}

// 最後の `) ` で切ってから空白分割する: `comm` は括弧で囲まれ、中に空白や `)` を含みうるため。
async function readStat(
  root: string,
  pid: string,
  health: ScanHealth,
): Promise<
  | {
      comm: string;
      state: string;
      ppid: number;
      numThreads: number;
      starttime: number;
      sid: number | undefined;
    }
  | undefined
> {
  let raw: string;
  try {
    raw = (await readFile(join(root, pid, 'stat'), 'utf8')).trim();
  } catch (error) {
    if (!isVanished(error)) health.degraded = true;
    return undefined;
  }
  const openIdx = raw.indexOf('(');
  const closeIdx = raw.lastIndexOf(') ');
  if (openIdx === -1 || closeIdx === -1 || closeIdx < openIdx) return undefined;
  const comm = raw.slice(openIdx + 1, closeIdx);
  const rest = raw
    .slice(closeIdx + 2)
    .trimEnd()
    .split(/\s+/);
  const state = rest[0];
  const ppid = Number(rest[1]);
  const sidRaw = Number(rest[3]);
  const numThreads = Number(rest[17]);
  const starttime = Number(rest[19]);
  if (state === undefined || state.length === 0) return undefined;
  if (!Number.isFinite(ppid) || ppid < 0) return undefined;
  if (!Number.isFinite(numThreads) || numThreads <= 0) return undefined;
  if (!Number.isFinite(starttime) || starttime < 0) return undefined;
  // sid が壊れていてもレコード全体は捨てない: 数え上げは sid に依存せず、撃つ判定だけが `undefined` を「不明」として扱うため。
  const sid = Number.isFinite(sidRaw) && sidRaw >= 0 ? sidRaw : undefined;
  return { comm, state, ppid, numThreads, starttime, sid };
}

function topZombieCommands(counts: Map<string, number>): Array<{ command: string; count: number }> {
  const sorted = [...counts.entries()].sort((a, b) => b[1] - a[1]);
  if (sorted.length <= ZOMBIE_COMMAND_LIMIT) {
    return sorted.map(([command, count]) => ({ command, count }));
  }
  const top = sorted.slice(0, ZOMBIE_COMMAND_LIMIT);
  const restCount = sorted.slice(ZOMBIE_COMMAND_LIMIT).reduce((sum, [, count]) => sum + count, 0);
  return [
    ...top.map(([command, count]) => ({ command, count })),
    { command: ZOMBIE_COMMAND_OTHER_LABEL, count: restCount },
  ];
}
