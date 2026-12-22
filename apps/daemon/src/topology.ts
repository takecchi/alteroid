import {
  clipWithEllipsis,
  isManagerInFlight,
  type CloneHost,
  type ManagerModels,
  type ManagerPool,
  type ManagerSummary,
  type RunnerRegistry,
  type UnreadableJob,
} from '@alteroid/core';
import { isEmptyCompleteUnpushedWorkObservation } from '@alteroid/core/unpushed-work-observation-format';
import type { z } from 'zod';

import type { topologyResponseSchema } from './openapi.js';
import type { TopologyActivityTracker } from './topology-activity.js';
import {
  cloneManagerLink,
  externalCloneLink,
  EXTERNAL_OTHERS_LINK,
  HUMAN_CLONE_LINK,
  CLONE_STORAGE_LINK,
} from './topology-activity.js';

export type TopologySnapshot = z.infer<typeof topologyResponseSchema>;
type TopologyManager = TopologySnapshot['managers'][number];

export const TOPOLOGY_ENDED_WINDOW_MS = 10 * 60 * 1000;
export const TOPOLOGY_EXTERNAL_WINDOW_MS = TOPOLOGY_ENDED_WINDOW_MS;
// 上限は 5: 左の列は人間・記憶と並び、クローンの左辺へ入る線の出口は 36px に収まる（7本 = 人間 + 5 + 記憶で6px 間隔）ため。
export const TOPOLOGY_EXTERNALS_MAX = 5;
// 古い観測では居座らせない: `/managers` だけが詰まると前の観測が残るため。
export const TOPOLOGY_RUNNER_LISTING_FRESH_MS = 60 * 1000;
export const TOPOLOGY_REQUEST_LIMIT = 200;
const TOPOLOGY_WAITING_SUMMARY_LIMIT = 160;
export const TOPOLOGY_WAITING_PER_MANAGER = 5;
export const TOPOLOGY_RUNNING_TOOL_MAX_MS = 2 * 60 * 60 * 1000;
const TOPOLOGY_WORKERS_PER_MANAGER = 20;
// 件数ではなく文字数で締める: 件数 × 1行の長さは何件で溢れるかが運任せになるため。
export const TOPOLOGY_MANAGERS_CHAR_BUDGET = 40_000;

function clipLine(text: string, limit: number): string {
  return clipWithEllipsis(text.replace(/\s+/g, ' ').trim(), limit);
}

function isActiveStatus(status: ManagerSummary['status']): boolean {
  return isManagerInFlight(status);
}

function isListedOnRunner(manager: ManagerSummary, nowMs: number): boolean {
  if (manager.runnerListedAt === undefined) return false;
  if (manager.status === 'lost' || manager.status === 'failed' || manager.status === 'stopped') {
    return false;
  }
  const listed = Date.parse(manager.runnerListedAt);
  if (Number.isNaN(listed)) return false;
  return nowMs - listed <= TOPOLOGY_RUNNER_LISTING_FRESH_MS;
}

function isStoppedByUsage(manager: ManagerSummary): boolean {
  if (manager.usageStoppedAt === undefined) return false;
  return manager.status !== 'lost' && manager.status !== 'failed' && manager.status !== 'stopped';
}

// 背景処理待ちは終端の窓に関係なく載せる: 台帳の `status` が `done` でも仕事の途中で、窓で落とすと作業者ごと地図から消えるため。
// runner の一覧に載っている委譲・枠で止まっている委譲も窓に関係なく載せる: 窓で落とすと、器の上に居ること・枠で止まっていることが図から消えるため。
function isOnTopology(manager: ManagerSummary, nowMs: number): boolean {
  if (isActiveStatus(manager.status)) return true;
  if (isStoppedByUsage(manager)) return true;
  if (manager.awaitingBackground !== undefined) return true;
  if (isListedOnRunner(manager, nowMs)) return true;
  const updated = Date.parse(manager.updatedAt);
  // 読めない時刻は「直近」と決めない: 古いものを居座らせないため。
  if (Number.isNaN(updated)) return false;
  return nowMs - updated <= TOPOLOGY_ENDED_WINDOW_MS;
}

// 画面の「仕事なし」の判定（`topology-scene.ts` の `managerStatus` → `idle`）を使わない: 画面が受け取るのは予算で切った後の抜粋で、注意の印の欄も載っていないため。予算より前に落とすには、台帳の行そのものから判定する必要がある。
// 迷うものは偽（出す）へ倒す: 隠すのは「もう動いていない・何の印も無い」と言い切れる行だけ。
export function isIdleLongOnTopology(
  manager: ManagerSummary,
  nowMs: number,
  afterMs: number,
): boolean {
  if (manager.status !== 'done' && manager.status !== 'stopped') return false;
  if (isStoppedByUsage(manager)) return false;
  if (manager.awaitingBackground !== undefined || manager.waiting.length > 0) return false;
  if (
    manager.lastFailure !== undefined ||
    manager.lastUnreported !== undefined ||
    manager.lastSystemError !== undefined ||
    manager.runnerLostSince !== undefined ||
    manager.runnerVanished !== undefined ||
    manager.sessionMissingSince !== undefined ||
    manager.heldMessages !== undefined ||
    manager.rescueStash !== undefined ||
    manager.pendingPeerApprovals !== undefined ||
    manager.silentTurn !== undefined
  ) {
    return false;
  }
  if ((manager.toolUseStallPending?.length ?? 0) > 0) return false;
  if ((manager.classifierDenials?.length ?? 0) > 0) return false;
  if ((manager.liveBackgroundTasks ?? 0) > 0 || (manager.detachedProcesses ?? 0) > 0) return false;
  const observation = manager.lastUnpushedWorkObservation;
  if (observation !== undefined && !isEmptyCompleteUnpushedWorkObservation(observation)) {
    return false;
  }
  const since = Date.parse(
    manager.status === 'done' ? (manager.doneSince ?? manager.updatedAt) : manager.updatedAt,
  );
  if (Number.isNaN(since)) return false;
  return nowMs - since >= afterMs;
}

function mayShowRunningTool(manager: ManagerSummary): boolean {
  if (manager.status === 'failed' || manager.status === 'lost' || manager.status === 'stopped') {
    return false;
  }
  if (manager.status === 'running') return manager.live;
  if (manager.status === 'waiting_human') return true;
  return manager.awaitingBackground !== undefined;
}

function topologyManagerOf(
  manager: ManagerSummary,
  activity: TopologyActivityTracker,
  nowMs: number,
  models: ManagerModels,
  tokenLabels?: ReadonlyMap<string, string>,
): TopologyManager {
  const showRunningTool = mayShowRunningTool(manager);
  const waiting = manager.waiting.slice(0, TOPOLOGY_WAITING_PER_MANAGER).map((item) => ({
    requestId: item.requestId,
    kind: item.kind,
    summary: clipLine(item.summary, TOPOLOGY_WAITING_SUMMARY_LIMIT),
    askedAt: item.askedAt,
  }));
  const waitingOmitted = manager.waiting.length - waiting.length;
  const workers = activity
    .workersOf(manager.managerId)
    .slice(0, TOPOLOGY_WORKERS_PER_MANAGER)
    .map((worker) => ({
      agentType: worker.agentType,
      ...(worker.peer === undefined ? {} : { peer: worker.peer }),
      ...(worker.model === undefined ? {} : { model: worker.model }),
      ...(worker.lastTool === undefined ? {} : { lastTool: worker.lastTool }),
      ...(worker.lastToolAt === undefined ? {} : { lastToolAt: worker.lastToolAt }),
      ...(showRunningTool &&
      worker.runningTool !== undefined &&
      nowMs - Date.parse(worker.runningTool.startedAt) <= TOPOLOGY_RUNNING_TOOL_MAX_MS
        ? { runningTool: worker.runningTool }
        : {}),
    }));
  return {
    managerId: manager.managerId,
    status: manager.status,
    live: manager.live,
    ...(manager.runnerId === undefined ? {} : { runnerId: manager.runnerId }),
    ...(manager.runnerListedAt === undefined ? {} : { runnerListedAt: manager.runnerListedAt }),
    ...(manager.usageStoppedAt === undefined ? {} : { usageStoppedAt: manager.usageStoppedAt }),
    ...models,
    ...topologyTokenOf(manager.tokenId, tokenLabels),
    request: clipLine(manager.request, TOPOLOGY_REQUEST_LIMIT),
    startedAt: manager.startedAt,
    updatedAt: manager.updatedAt,
    ...(manager.lastReportAt === undefined ? {} : { lastReportAt: manager.lastReportAt }),
    waiting,
    ...(waitingOmitted > 0 ? { waitingOmitted } : {}),
    ...(manager.awaitingBackground === undefined
      ? {}
      : {
          awaitingBackground: {
            tasks: manager.awaitingBackground.tasks,
            withheldReports: manager.awaitingBackground.withheldReports,
            breakdown: manager.awaitingBackground.breakdown,
            since: manager.awaitingBackground.since,
          },
        }),
    workers,
  };
}

// 背景処理待ち・枠で止まっている委譲は走行中と同じ段にする: 予算で切られるのは終端が先で、クローンの「完了待ち」判定が、載らなかった委譲に途中のものが混じらない前提を置くため。
function rank(manager: ManagerSummary): number {
  if (manager.status === 'waiting_human') return 0;
  if (
    manager.status === 'running' ||
    manager.awaitingBackground !== undefined ||
    isStoppedByUsage(manager)
  ) {
    return 1;
  }
  return 2;
}

type StorageHealth = TopologySnapshot['storage'];

export interface TopologyInputs {
  nowMs: number;
  turn: ReturnType<NonNullable<CloneHost['activeTurn']>> | undefined;
  usageBlocked: boolean;
  storage: StorageHealth;
  runners: readonly { label: string; runnerId?: string; state: string; since: string }[];
  managers: readonly ManagerSummary[];
  unreadable?: readonly UnreadableJob[];
  activity: TopologyActivityTracker;
  modelsOf?: (manager: ManagerSummary) => ManagerModels;
  cloneModel?: string;
  // 鍵の id → ラベル（#6646）。値は持たない。無ければ札は id だけを出す
  tokenLabels?: ReadonlyMap<string, string>;
  // クローンのセッションが使っている鍵の id。分からなければ欄を出さない（現役で埋めない）
  cloneTokenId?: string;
  // 指したときだけ、仕事なしになってこの時間たった委譲を予算の計算より前に落とす（`managersHidden`）。無ければ応答は1文字も変わらない
  hideIdleAfterMs?: number;
}

function topologyTokenOf(
  tokenId: string | undefined,
  labels: ReadonlyMap<string, string> | undefined,
): { token?: TopologySnapshot['clone']['token'] } {
  if (tokenId === undefined) return {};
  const label = labels?.get(tokenId);
  return { token: label === undefined ? { tokenId } : { tokenId, label } };
}

export function buildTopologySnapshot(input: TopologyInputs): TopologySnapshot {
  // `usageBlocked` が先: 枠で止まっていれば、ターンが残っていても「止まっている」が本筋のため。
  const cloneState: TopologySnapshot['clone'] = input.usageBlocked
    ? { state: 'usage_blocked', ...(input.turn ? { turn: input.turn } : {}) }
    : input.turn === undefined
      ? { state: 'unknown' }
      : input.turn === null
        ? { state: 'idle' }
        : { state: 'busy', turn: input.turn };
  const clone: TopologySnapshot['clone'] = {
    ...cloneState,
    ...(input.cloneModel === undefined ? {} : { model: input.cloneModel }),
    ...topologyTokenOf(input.cloneTokenId, input.tokenLabels),
  };

  const listed = input.managers.filter((manager) => isOnTopology(manager, input.nowMs));
  const { hideIdleAfterMs } = input;
  // 予算より前に落とす: 隠す行が予算を食うと、隠してはいけない行が押し出されるため。
  const onMap = (
    hideIdleAfterMs === undefined
      ? listed
      : listed.filter((manager) => !isIdleLongOnTopology(manager, input.nowMs, hideIdleAfterMs))
  ).sort(
    (a, b) =>
      rank(a) - rank(b) ||
      b.startedAt.localeCompare(a.startedAt) ||
      a.managerId.localeCompare(b.managerId),
  );

  const managers: TopologyManager[] = [];
  let used = 0;
  for (const manager of onMap) {
    const row = topologyManagerOf(
      manager,
      input.activity,
      input.nowMs,
      input.modelsOf?.(manager) ?? {},
      input.tokenLabels,
    );
    const size = JSON.stringify(row).length;
    // 1本目は必ず載せる: 1本も載らない一覧は「居ない」と読めるため。
    if (managers.length > 0 && used + size > TOPOLOGY_MANAGERS_CHAR_BUDGET) break;
    managers.push(row);
    used += size;
  }
  const managersOmitted = onMap.length - managers.length;
  const managersHidden = listed.length - onMap.length;

  const shown = new Set(managers.map((manager) => manager.managerId));
  const links = input.activity.links().filter((link) => {
    if (link.key === HUMAN_CLONE_LINK || link.key === CLONE_STORAGE_LINK) return true;
    for (const id of shown) {
      if (link.key === cloneManagerLink(id) || link.key.startsWith(`manager:${id}~`)) return true;
    }
    return false;
  });

  // 札の並びは名前→keyId の順で固定する: 呼ばれるたびに札が入れ替わって見えないように。
  const recent = input.activity.externals().filter((row) => {
    const at = Date.parse(row.lastAt);
    return !Number.isNaN(at) && input.nowMs - at <= TOPOLOGY_EXTERNAL_WINDOW_MS;
  });
  const shownExternals = recent
    .slice(0, TOPOLOGY_EXTERNALS_MAX)
    .sort((a, b) => a.name.localeCompare(b.name) || a.keyId.localeCompare(b.keyId));
  const omittedExternals = recent.slice(TOPOLOGY_EXTERNALS_MAX);
  const externalLinks: TopologySnapshot['links'] = shownExternals.map((row) => ({
    key: externalCloneLink(row.keyId),
    lastDownAt: row.lastAt,
  }));
  if (omittedExternals.length > 0) {
    externalLinks.push({ key: EXTERNAL_OTHERS_LINK, lastDownAt: omittedExternals[0]!.lastAt });
  }

  return {
    observedAt: new Date(input.nowMs).toISOString(),
    clone,
    storage: input.storage,
    runners: input.runners.map((runner) => ({
      label: runner.label,
      ...(runner.runnerId === undefined ? {} : { runnerId: runner.runnerId }),
      state: runner.state as TopologySnapshot['runners'][number]['state'],
      since: runner.since,
    })),
    managers,
    ...(managersOmitted > 0 ? { managersOmitted } : {}),
    ...(managersHidden > 0 ? { managersHidden } : {}),
    // 1件でも在るときだけ載せる: 0件で空配列を作ると「読めない行は無い」と読めるため。
    ...(input.unreadable !== undefined && input.unreadable.length > 0
      ? { unreadable: [...input.unreadable] }
      : {}),
    // 1件でも在るときだけ載せる: 0件で空配列を作ると「呼ばれていない」と読めるため。
    ...(shownExternals.length > 0
      ? {
          externals: shownExternals.map((row) => ({
            keyId: row.keyId,
            name: row.name,
            source: row.source,
            lastAt: row.lastAt,
          })),
        }
      : {}),
    ...(omittedExternals.length > 0 ? { externalsOmitted: omittedExternals.length } : {}),
    links: [...links, ...externalLinks],
  };
}

export function topologySignature(snapshot: TopologySnapshot): string {
  return JSON.stringify({ ...snapshot, observedAt: undefined });
}

const STORAGE_PROBE_INTERVAL_MS = 15_000;
const STORAGE_PROBE_TIMEOUT_MS = 3_000;

// 理由は種別だけにする: 接続エラーの文面には接続先（host:port）が載りうるため。
export function describeProbeError(error: unknown): string {
  if (typeof error === 'object' && error !== null) {
    const code = (error as { code?: unknown }).code;
    if (typeof code === 'string' && /^[A-Za-z0-9_]{1,40}$/.test(code)) return code;
    const name = (error as { name?: unknown }).name;
    if (typeof name === 'string' && /^[A-Za-z0-9_]{1,40}$/.test(name)) return name;
  }
  return 'error';
}

interface StorageHealthTracker {
  current(): StorageHealth;
}

interface StorageHealthOptions {
  label: string | undefined;
  probe: (() => Promise<void>) | undefined;
  now: () => number;
  intervalMs?: number;
  timeoutMs?: number;
}

// 呼び手を待たせない: 古ければ背景で聞き直し、器が詰まっていても地図の応答が止まらないようにするため。手段が無ければ `ok` を作らず `unknown` にする。
export function createStorageHealthTracker(options: StorageHealthOptions): StorageHealthTracker {
  const { label, probe, now } = options;
  const intervalMs = options.intervalMs ?? STORAGE_PROBE_INTERVAL_MS;
  const timeoutMs = options.timeoutMs ?? STORAGE_PROBE_TIMEOUT_MS;
  const base = label === undefined ? {} : { label };
  let result: StorageHealth = { ...base, state: 'unknown' };
  let startedAt: number | null = null;
  let running = false;

  async function refresh(): Promise<void> {
    if (probe === undefined || running) return;
    running = true;
    startedAt = now();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        probe(),
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(
            () => reject(Object.assign(new Error('timeout'), { code: 'TIMEOUT' })),
            timeoutMs,
          );
        }),
      ]);
      result = { ...base, state: 'ok', checkedAt: new Date(now()).toISOString() };
    } catch (error) {
      result = {
        ...base,
        state: 'unreachable',
        checkedAt: new Date(now()).toISOString(),
        error: describeProbeError(error),
      };
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      running = false;
    }
  }

  return {
    current() {
      if (
        probe !== undefined &&
        !running &&
        (startedAt === null || now() - startedAt >= intervalMs)
      ) {
        void refresh();
      }
      return result;
    },
  };
}

interface TopologyServiceDeps {
  clone: Pick<CloneHost, 'usageBlocked' | 'activeTurn'> & {
    // 一覧と読めない行を、台帳の 1 回の scan で受ける（`list()` と `unreadableJobs()` を続けて呼ぶと 2 回走る）
    managers: Pick<ManagerPool, 'listWithUnreadable'>;
  };
  runners?: Pick<RunnerRegistry, 'entries'>;
  activity: TopologyActivityTracker;
  storage: StorageHealthTracker;
  modelsOf: (manager: ManagerSummary) => ManagerModels;
  cloneModel?: string;
  // #6646: 鍵のラベルとクローンの鍵。どちらも無い器（テスト等）では欄を出さない
  tokenLabels?: () => Promise<ReadonlyMap<string, string>>;
  cloneTokenId?: () => string | undefined;
  now?: () => number;
}

const CACHE_KEEP_MS = 60_000;

interface TopologySnapshotOptions {
  // 日誌の追記を受けた再計算と `GET /topology` は 0 のままにする: 直前の出来事を取りこぼさないため。
  maxAgeMs?: number;
  // 仕事なしになってこの時間たった委譲を落とす（`TopologyInputs.hideIdleAfterMs`）。無ければ従来どおり
  hideIdleAfterMs?: number;
}

export interface TopologyService {
  snapshot(options?: TopologySnapshotOptions): Promise<TopologySnapshot>;
}

export function createTopologyService(deps: TopologyServiceDeps): TopologyService {
  const now = deps.now ?? Date.now;
  // 絞りの値ごとに分ける: 引数なしの分と混ぜると、絞った地図が引数なしの呼びへ、またその逆が返る。
  // 値は呼び手が決められるので、古い行は組むたびに捨てる（値を変え続ける呼びで増え続けない）。
  const cached = new Map<number | 'all', { at: number; value: TopologySnapshot }>();
  const inflight = new Map<number | 'all', { at: number; promise: Promise<TopologySnapshot> }>();

  async function build(
    key: number | 'all',
    hideIdleAfterMs: number | undefined,
  ): Promise<TopologySnapshot> {
    const nowMs = now();
    const { managers, unreadable } = await deps.clone.managers.listWithUnreadable();
    // 読めなくても地図は出す: ラベルは飾りで、無ければ id だけを出せば足りるため
    const tokenLabels = await deps.tokenLabels?.().catch(() => undefined);
    const cloneTokenId = deps.cloneTokenId?.();
    const value = buildTopologySnapshot({
      nowMs,
      turn: deps.clone.activeTurn(),
      usageBlocked: deps.clone.usageBlocked,
      storage: deps.storage.current(),
      runners: deps.runners === undefined ? [] : deps.runners.entries(),
      managers,
      unreadable,
      activity: deps.activity,
      modelsOf: deps.modelsOf,
      ...(deps.cloneModel === undefined ? {} : { cloneModel: deps.cloneModel }),
      ...(tokenLabels === undefined ? {} : { tokenLabels }),
      ...(cloneTokenId === undefined ? {} : { cloneTokenId }),
      ...(hideIdleAfterMs === undefined ? {} : { hideIdleAfterMs }),
    });
    for (const [other, entry] of cached) {
      if (nowMs - entry.at > CACHE_KEEP_MS) cached.delete(other);
    }
    cached.set(key, { at: nowMs, value });
    return value;
  }

  return {
    async snapshot(options) {
      const maxAgeMs = options?.maxAgeMs ?? 0;
      const hideIdleAfterMs = options?.hideIdleAfterMs;
      const key = hideIdleAfterMs ?? 'all';
      if (maxAgeMs > 0) {
        const hit = cached.get(key);
        if (hit !== undefined && now() - hit.at < maxAgeMs) return hit.value;
        const running = inflight.get(key);
        if (running !== undefined && now() - running.at < maxAgeMs) return running.promise;
      }
      const promise = build(key, hideIdleAfterMs);
      inflight.set(key, { at: now(), promise });
      const clear = (): void => {
        if (inflight.get(key)?.promise === promise) inflight.delete(key);
      };
      promise.then(clear, clear);
      return promise;
    },
  };
}
