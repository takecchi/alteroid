import {
  guardArchiveRemoval,
  reasonOf,
  type ArchiveEntry,
  type Job,
  type JournalEntryInput,
  type ManagerPool,
  type RecordRetentionExclusion,
  type SessionPresence,
  type SessionTranscriptTail,
  type Stores,
} from '@alteroid/core';

import type { RecordRetentionDays } from './journal-retention-config.js';

// 退避（archive）と委譲の生ログ（session_entries）の保持期間の掃除。日誌の保持（`journal-retention-poller.ts`）の走行の中で、
// 日誌の区分の後に呼ばれる。消す対象は plan で決め（読むだけ）、消す直前にもう一度その1件の除外条件を確かめる。

const DAY_MS = 24 * 60 * 60_000;
/** この時間以内に動きがあるクローンの退避は、日数の設定に関係なく消さない。 */
const RECENT_ACTIVITY_MS = DAY_MS;

/** 日誌の plan/done に載せる対象の行数の上限。載せきれない分は `itemsOverflow` に数だけ。 */
export const RECORD_RETENTION_ITEMS_MAX = 100;
/** 1回の走行で本文を空にする退避の行数の上限。残りは翌日。 */
export const RECORD_RETENTION_ARCHIVE_MAX_ROWS = 1_000;
/** 1回の走行で生ログを消す委譲（セッション）の件数の上限。残りは翌日。 */
export const RECORD_RETENTION_SESSION_MAX_COUNT = 100;

type RetentionInput = Extract<JournalEntryInput, { type: 'journal_retention' }>;
export type RecordRetentionRecords = NonNullable<RetentionInput['records']>;
type KindResult = RecordRetentionRecords['archive'];
type ResultItem = KindResult['items'][number];
type Total = KindResult['target'];

export interface RecordRetentionPorts {
  readonly stores: Pick<Stores, 'archive' | 'sessions' | 'jobs' | 'sessionTranscriptTail'>;
  readonly managers: Pick<
    ManagerPool,
    'runningManagerOwning' | 'runningManagerPinning' | 'retentionCheckOf' | 'markSessionPurged'
  >;
}

export interface RecordRetentionSettings {
  readonly ports: RecordRetentionPorts;
  readonly days: RecordRetentionDays;
  readonly maxArchiveRows?: number;
  readonly maxSessions?: number;
  readonly itemsMax?: number;
}

interface ArchiveCandidate {
  readonly id: string;
  readonly sessionId: string;
  readonly bytes: number;
}

interface SessionCandidate {
  readonly jobIds: readonly string[];
  readonly projectKey: string;
  readonly sessionId: string;
  readonly rows: number;
  readonly bytes: number;
}

interface KindPlan<T> {
  readonly days: number;
  readonly before: string;
  readonly skipped?: 'disabled' | 'unsupported';
  readonly selected: readonly T[];
  readonly deferred: number;
  readonly excluded: Readonly<Record<string, number>>;
  /** 対象を決められなかった理由。このときは何も選ばない（もう一方の種類は進める） */
  readonly error?: string;
}

export interface RecordRetentionPlan {
  readonly archive: KindPlan<ArchiveCandidate>;
  readonly sessionEntries: KindPlan<SessionCandidate>;
}

function bump(map: Record<string, number>, reason: string): void {
  map[reason] = (map[reason] ?? 0) + 1;
}

function beforeOf(nowMs: number, days: number): string {
  return new Date(nowMs - days * DAY_MS).toISOString();
}

function emptyPlan<T>(
  days: number,
  before: string,
  skipped: 'disabled' | 'unsupported',
): KindPlan<T> {
  return { days, before, skipped, selected: [], deferred: 0, excluded: {} };
}

interface ArchiveContext {
  readonly entries: readonly ArchiveEntry[];
  readonly byId: ReadonlyMap<string, ArchiveEntry>;
  readonly latestAt: ReadonlyMap<string, number>;
  readonly graveIds: ReadonlySet<string>;
  readonly jobIds: ReadonlySet<string>;
  readonly unreadableIds: ReadonlySet<string>;
  readonly cloneSessionId: string | null;
}

async function loadArchiveContext(ports: RecordRetentionPorts): Promise<ArchiveContext> {
  const { stores } = ports;
  const [entries, graves, cloneSessionId, jobs, unreadable] = await Promise.all([
    stores.archive.list(),
    stores.sessions.listTranscriptGraves(),
    stores.sessions.getCloneSessionId(),
    stores.jobs.listJobs(),
    stores.jobs.listUnreadableJobs(),
  ]);
  // 最新の行は、本文を空にした行も含めて数える: 空にしても `at` は変わらず、「そのセッションがいつまで動いていたか」の材料のため
  const latestAt = new Map<string, number>();
  for (const entry of entries) {
    const at = Date.parse(entry.at);
    if ((latestAt.get(entry.sessionId) ?? -Infinity) < at) latestAt.set(entry.sessionId, at);
  }
  return {
    entries,
    byId: new Map(entries.map((entry) => [entry.id, entry])),
    latestAt,
    graveIds: new Set(graves.map((grave) => grave.archiveId)),
    jobIds: new Set(jobs.map((job) => job.id)),
    unreadableIds: new Set(unreadable.flatMap((row) => (row.id === undefined ? [] : [row.id]))),
    cloneSessionId,
  };
}

async function archiveExclusion(
  ports: RecordRetentionPorts,
  ctx: ArchiveContext,
  entry: ArchiveEntry,
  nowMs: number,
  before: string,
): Promise<RecordRetentionExclusion | undefined> {
  if (ctx.graveIds.has(entry.id)) return 'grave';
  // 像の持ち主は `guardArchiveRemoval` で引く（`archive-folder.ts` と同じ判定所。override は渡さない）。
  // ただし拒否をそのまま「消さない」にしない: `restore()` は resume するかを決める前に像を載せ、話しかけられるだけの `done` も像に残る
  // （`grep -Fn -- 'if (!isResumableAfterSwap(fresh, () => this.#now())) continue;' packages/core/src/manager.ts` の直前。#3611 から）ので、像があることは走っていることを言わない。
  // 拒否で止めていた間は、委譲の退避が 7 日を過ぎても1行も減らず、除外も全部 `guard_denied` に潰れて内訳が読めなかった。
  // 守るかは持ち主の状態（`retentionCheckOf`）と、セッションが runner で生きているか（`attached`）で決める。
  // 退避は resume の材料ではない（材料は session_entries。`session-loaders.ts` の `loadSession`）ので、終端の像の退避を消しても続きは送れる
  const guard = guardArchiveRemoval(ports.managers, entry.id, undefined, false);
  // 配線が無く持ち主を確かめられない（`unknown`）ときは、確かめられないまま消さない
  if (guard.kind === 'unknown') return 'guard_denied';
  const { sessionId } = entry;
  const owner =
    guard.kind === 'denied' ? guard.managerId : ctx.jobIds.has(sessionId) ? sessionId : undefined;
  if (guard.kind !== 'denied' && ctx.unreadableIds.has(sessionId)) return 'unreadable_job';
  if (owner !== undefined) {
    const check = await ports.managers.retentionCheckOf(owner, {
      updatedBefore: before,
      excludeAttached: true,
    });
    if (check.kind === 'excluded') return check.reason;
    if (check.kind === 'missing') return 'unreadable_job';
    return undefined;
  }
  // 委譲ではない退避（クローンの退避。`'clone'` という固定の id もある）
  if (sessionId === ctx.cloneSessionId) return 'clone_session';
  const latest = ctx.latestAt.get(sessionId) ?? nowMs;
  if (nowMs - latest < RECENT_ACTIVITY_MS) return 'recent_activity';
  if (latest >= Date.parse(before)) return 'not_old_enough';
  return undefined;
}

async function planArchive(
  settings: RecordRetentionSettings,
  nowMs: number,
): Promise<KindPlan<ArchiveCandidate>> {
  const days = settings.days.archive;
  const before = beforeOf(nowMs, days);
  if (days === 0) return emptyPlan(days, before, 'disabled');
  const { ports } = settings;
  const ctx = await loadArchiveContext(ports);
  const excluded: Record<string, number> = {};
  const eligible: ArchiveCandidate[] = [];
  // 古い行から消す（上限で切る回に、古い順に進む）
  const ordered = [...ctx.entries].sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
  for (const entry of ordered) {
    // 本文を空にした行は数えない（既に済んでいる）
    if (entry.removedAt !== undefined) continue;
    const reason = await archiveExclusion(ports, ctx, entry, nowMs, before);
    if (reason !== undefined) {
      bump(excluded, reason);
      continue;
    }
    eligible.push({ id: entry.id, sessionId: entry.sessionId, bytes: entry.storedBytes });
  }
  const max = settings.maxArchiveRows ?? RECORD_RETENTION_ARCHIVE_MAX_ROWS;
  return {
    days,
    before,
    selected: eligible.slice(0, max),
    deferred: Math.max(0, eligible.length - max),
    excluded,
  };
}

function keyOf(projectKey: string, sessionId: string): string {
  return `${projectKey}\u0000${sessionId}`;
}

type PurgeableTail = SessionTranscriptTail &
  Required<Pick<SessionTranscriptTail, 'sessionPresence' | 'sessionFootprint' | 'purgeSession'>>;

function purgeableTail(ports: RecordRetentionPorts): PurgeableTail | undefined {
  const tail = ports.stores.sessionTranscriptTail;
  if (
    tail?.sessionPresence === undefined ||
    tail.sessionFootprint === undefined ||
    tail.purgeSession === undefined
  ) {
    return undefined;
  }
  return tail as PurgeableTail;
}

interface SessionContext {
  readonly jobs: readonly Job[];
  /** 生ログが1行でも残っている鍵だけ（委譲の鍵に限って引く。全セッションは数えない） */
  readonly presence: ReadonlyMap<string, SessionPresence>;
  readonly cloneKey: { projectKey: string; sessionId: string } | null;
  readonly graveKeys: ReadonlySet<string>;
  /** (projectKey, sessionId) ごとの、その鍵を持つ委譲の数（同じ鍵を持つ委譲が複数あるとき、片方だけ消さない） */
  readonly jobsPerKey: ReadonlyMap<string, readonly Job[]>;
}

async function loadSessionContext(
  ports: RecordRetentionPorts,
  tail: PurgeableTail,
): Promise<SessionContext> {
  const { stores } = ports;
  const [jobs, cloneSessionId, projectKey, graves] = await Promise.all([
    stores.jobs.listJobs(),
    stores.sessions.getCloneSessionId(),
    stores.sessions.getProjectKey(),
    stores.sessions.listLostSessionGraves(),
  ]);
  const jobsPerKey = new Map<string, Job[]>();
  const keys: { projectKey: string; sessionId: string }[] = [];
  for (const job of jobs) {
    if (job.sessionId === undefined || job.projectKey === undefined) continue;
    const key = keyOf(job.projectKey, job.sessionId);
    if (!jobsPerKey.has(key)) keys.push({ projectKey: job.projectKey, sessionId: job.sessionId });
    jobsPerKey.set(key, [...(jobsPerKey.get(key) ?? []), job]);
  }
  const presence = await tail.sessionPresence(keys);
  return {
    jobs,
    presence: new Map(presence.map((row) => [keyOf(row.projectKey, row.sessionId), row])),
    cloneKey:
      projectKey === null || cloneSessionId === null
        ? null
        : { projectKey, sessionId: cloneSessionId },
    graveKeys: new Set(graves.map((grave) => keyOf(grave.projectKey, grave.sessionId))),
    jobsPerKey,
  };
}

/** `undefined` なら消してよい。印の立った委譲は日数・状態を見直さない（消す途中で落ちた回の続き）。 */
async function sessionJobExclusion(
  ports: RecordRetentionPorts,
  ctx: SessionContext,
  job: Job,
  before: string,
): Promise<RecordRetentionExclusion | undefined> {
  if (job.sessionId === undefined || job.projectKey === undefined) return 'no_session_key';
  if (
    ctx.cloneKey !== null &&
    ctx.cloneKey.projectKey === job.projectKey &&
    ctx.cloneKey.sessionId === job.sessionId
  ) {
    return 'clone_session';
  }
  const key = keyOf(job.projectKey, job.sessionId);
  if (ctx.graveKeys.has(key)) return 'grave';
  const present = ctx.presence.get(key);
  if (job.sessionPurgedAt !== undefined) {
    return present === undefined ? 'already_purged' : undefined;
  }
  const check = await ports.managers.retentionCheckOf(job.id, { updatedBefore: before });
  if (check.kind === 'excluded') return check.reason;
  if (check.kind === 'missing') return 'unreadable_job';
  if (present === undefined) return 'no_rows';
  if (present.updatedAt !== null && Date.parse(present.updatedAt) >= Date.parse(before)) {
    return 'not_old_enough';
  }
  return undefined;
}

async function planSessionEntries(
  settings: RecordRetentionSettings,
  nowMs: number,
): Promise<KindPlan<SessionCandidate>> {
  const days = settings.days.sessionEntries;
  const before = beforeOf(nowMs, days);
  if (days === 0) return emptyPlan(days, before, 'disabled');
  const { ports } = settings;
  const tail = purgeableTail(ports);
  if (tail === undefined) return emptyPlan(days, before, 'unsupported');
  const ctx = await loadSessionContext(ports, tail);
  const excluded: Record<string, number> = {};
  const passed = new Map<string, Job[]>();
  const failedKeys = new Set<string>();
  for (const job of ctx.jobs) {
    const reason = await sessionJobExclusion(ports, ctx, job, before);
    if (reason === undefined) {
      const key = keyOf(job.projectKey!, job.sessionId!);
      passed.set(key, [...(passed.get(key) ?? []), job]);
      continue;
    }
    bump(excluded, reason);
    // 同じ鍵を持つ別の委譲が消してよくても、この委譲が消してはいけないなら、その生ログは消さない
    if (reason !== 'no_session_key' && reason !== 'already_purged') {
      failedKeys.add(keyOf(job.projectKey!, job.sessionId!));
    }
  }
  const eligible: {
    jobIds: string[];
    projectKey: string;
    sessionId: string;
    priority: number;
    at: number;
  }[] = [];
  for (const [key, jobs] of passed) {
    if (failedKeys.has(key)) {
      for (let i = 0; i < jobs.length; i += 1) bump(excluded, 'shared_session');
      continue;
    }
    const present = ctx.presence.get(key);
    const first = jobs[0]!;
    eligible.push({
      jobIds: jobs.map((job) => job.id),
      projectKey: first.projectKey!,
      sessionId: first.sessionId!,
      // 印が立っている（前回消す途中で落ちた）ものを先に消す
      priority: jobs.some((job) => job.sessionPurgedAt !== undefined) ? 0 : 1,
      at: Date.parse(present?.updatedAt ?? first.updatedAt),
    });
  }
  eligible.sort((a, b) => a.priority - b.priority || a.at - b.at);
  const max = settings.maxSessions ?? RECORD_RETENTION_SESSION_MAX_COUNT;
  // 行数と大きさは今回選ぶ分だけ、1鍵ずつ数える（全セッションを1文で数えると表の大きさに比例して期限を越えた）。
  // 1鍵が数えられなくても、その鍵だけを外して残りは進める: 1件の失敗で全部を止めると、生ログが1行も減らないまま毎日同じ所で止まる。
  // 外した鍵は消さない（印も立てない）ので、次の回にまた先頭から数え直す
  const selected: SessionCandidate[] = [];
  for (const item of eligible.slice(0, max)) {
    let footprint;
    try {
      footprint = await tail.sessionFootprint({
        projectKey: item.projectKey,
        sessionId: item.sessionId,
      });
    } catch {
      for (let i = 0; i < item.jobIds.length; i += 1) bump(excluded, 'unmeasured');
      continue;
    }
    // 並べ替えの材料（priority / at）は載せない
    selected.push({
      jobIds: item.jobIds,
      projectKey: item.projectKey,
      sessionId: item.sessionId,
      rows: footprint.rows,
      bytes: footprint.bytes,
    });
  }
  return {
    days,
    before,
    selected,
    deferred: Math.max(0, eligible.length - max),
    excluded,
  };
}

/** 読むだけ。消す対象と、消さなかった理由ごとの件数を決める。 */
export async function planRecordRetention(
  settings: RecordRetentionSettings,
  now: Date,
): Promise<RecordRetentionPlan> {
  const nowMs = now.getTime();
  // 種類ごとに受け止める: 片方の問い合わせが落ちただけで両方を止めると、決められた側まで1件も進まない（#7043 では生ログの集計の失敗で退避も止まった）
  const guarded = async <T>(
    days: number,
    plan: () => Promise<KindPlan<T>>,
  ): Promise<KindPlan<T>> => {
    try {
      return await plan();
    } catch (cause) {
      return {
        days,
        before: beforeOf(nowMs, days),
        selected: [],
        deferred: 0,
        excluded: {},
        error: reasonOf(cause),
      };
    }
  };
  return {
    archive: await guarded(settings.days.archive, () => planArchive(settings, nowMs)),
    sessionEntries: await guarded(settings.days.sessionEntries, () =>
      planSessionEntries(settings, nowMs),
    ),
  };
}

/** plan で対象を決められなかった種類ごとの1行（日誌の `error` へ足す）。 */
export function recordPlanErrors(plan: RecordRetentionPlan): string[] {
  const errors: string[] = [];
  if (plan.archive.error !== undefined) {
    errors.push(`退避の対象を決められなかった: ${plan.archive.error}`);
  }
  if (plan.sessionEntries.error !== undefined) {
    errors.push(`生ログの対象を決められなかった: ${plan.sessionEntries.error}`);
  }
  return errors;
}

function totalOf<T>(
  items: readonly T[],
  measure: (item: T) => { rows: number; bytes: number },
): Total {
  return items.reduce<Total>(
    (sum, item) => {
      const { rows, bytes } = measure(item);
      return { count: sum.count + 1, rows: sum.rows + rows, bytes: sum.bytes + bytes };
    },
    { count: 0, rows: 0, bytes: 0 },
  );
}

const NOTHING: Total = { count: 0, rows: 0, bytes: 0 };

function kindResult<T>(
  plan: KindPlan<T>,
  itemsMax: number,
  describe: (item: T) => ResultItem,
  deleted: Total,
  excludedExtra: Readonly<Record<string, number>>,
): KindResult {
  const items = plan.selected.map(describe);
  const excluded: Record<string, number> = { ...plan.excluded };
  for (const [reason, count] of Object.entries(excludedExtra)) {
    excluded[reason] = (excluded[reason] ?? 0) + count;
  }
  return {
    days: plan.days,
    before: plan.before,
    ...(plan.skipped === undefined ? {} : { skipped: plan.skipped }),
    target: totalOf(items, (item) => item),
    items: items.slice(0, itemsMax),
    ...(items.length > itemsMax ? { itemsOverflow: items.length - itemsMax } : {}),
    deferred: plan.deferred,
    deleted,
    excluded,
  };
}

const archiveItem = (item: ArchiveCandidate): ResultItem => ({
  id: item.id,
  sessionId: item.sessionId,
  rows: 1,
  bytes: item.bytes,
});

const sessionItem = (item: SessionCandidate): ResultItem => ({
  id: item.jobIds[0]!,
  sessionId: item.sessionId,
  rows: item.rows,
  bytes: item.bytes,
});

/** plan（消す前の記録）と dry の done に載せる形。`deleted` は 0。 */
export function recordsOfPlan(
  settings: RecordRetentionSettings,
  plan: RecordRetentionPlan,
): RecordRetentionRecords {
  const itemsMax = settings.itemsMax ?? RECORD_RETENTION_ITEMS_MAX;
  return {
    archive: kindResult(plan.archive, itemsMax, archiveItem, NOTHING, {}),
    sessionEntries: kindResult(plan.sessionEntries, itemsMax, sessionItem, NOTHING, {}),
  };
}

export type RecordRetentionStop = 'time_budget' | 'aborted';

export interface RecordRetentionExecution {
  readonly records: RecordRetentionRecords;
  readonly error?: string;
  readonly stoppedBy?: 'time_budget';
  /** 上限で今回選ばなかった対象が残っている */
  readonly deferred: boolean;
}

/**
 * plan で決めた対象を消す。1件ごとに時間の上限と停止の合図を見て、消す直前にその1件の除外条件を引き直す。
 * 途中で投げられたら、そこまでに消した件数を持って止まる（`error`）。残りは次の回: 生ログは印が立った後に落ちても、
 * 印のある委譲は日数に関係なく次の回に消す。
 */
export async function executeRecordRetention(
  settings: RecordRetentionSettings,
  plan: RecordRetentionPlan,
  options: { now: () => Date; stop: () => RecordRetentionStop | undefined },
): Promise<RecordRetentionExecution> {
  const itemsMax = settings.itemsMax ?? RECORD_RETENTION_ITEMS_MAX;
  const { ports } = settings;
  const archiveDeleted = { ...NOTHING };
  const sessionDeleted = { ...NOTHING };
  const archiveExtra: Record<string, number> = {};
  const sessionExtra: Record<string, number> = {};
  let error: string | undefined;
  let stoppedBy: 'time_budget' | undefined;

  const stopped = (): boolean => {
    const reason = options.stop();
    if (reason === undefined) return false;
    if (reason === 'time_budget') stoppedBy = 'time_budget';
    else error = 'デーモンの停止で途中で止めた（残りは次の回）';
    return true;
  };

  try {
    if (plan.archive.selected.length > 0) {
      const ctx = await loadArchiveContext(ports);
      const nowMs = options.now().getTime();
      for (const candidate of plan.archive.selected) {
        if (stopped()) break;
        const entry = ctx.byId.get(candidate.id);
        if (entry === undefined || entry.removedAt !== undefined) {
          bump(archiveExtra, 'raced');
          continue;
        }
        const reason = await archiveExclusion(ports, ctx, entry, nowMs, plan.archive.before);
        if (reason !== undefined) {
          bump(archiveExtra, 'changed_since_plan');
          continue;
        }
        const removal = await ports.stores.archive.remove(candidate.id);
        if (removal.kind !== 'removed') {
          bump(archiveExtra, 'raced');
          continue;
        }
        archiveDeleted.count += 1;
        archiveDeleted.rows += 1;
        archiveDeleted.bytes += removal.bytes;
      }
    }
    if (error === undefined && stoppedBy === undefined && plan.sessionEntries.selected.length > 0) {
      const tail = purgeableTail(ports);
      if (tail === undefined) throw new Error('生ログの預け先が消す口を持たない');
      const ctx = await loadSessionContext(ports, tail);
      for (const candidate of plan.sessionEntries.selected) {
        if (stopped()) break;
        const key = keyOf(candidate.projectKey, candidate.sessionId);
        const jobs = candidate.jobIds.flatMap((id) => {
          const found = ctx.jobsPerKey.get(key)?.find((job) => job.id === id);
          return found === undefined ? [] : [found];
        });
        if (jobs.length !== candidate.jobIds.length) {
          bump(sessionExtra, 'changed_since_plan');
          continue;
        }
        // 引き直し: 計画の後（日誌の消去の間）に、状態や墓標や今のクローンが変わっていないか
        let changed = false;
        for (const job of jobs) {
          if (
            (await sessionJobExclusion(ports, ctx, job, plan.sessionEntries.before)) !== undefined
          ) {
            changed = true;
            break;
          }
        }
        if (changed) {
          bump(sessionExtra, 'changed_since_plan');
          continue;
        }
        // 消す前に印を立てる（ManagerPool を通す）。立てた後は send が resume を投げる前に断る
        let marked = true;
        for (const job of jobs) {
          const mark = await ports.managers.markSessionPurged(job.id, {
            updatedBefore: plan.sessionEntries.before,
          });
          if (mark.kind === 'excluded' || mark.kind === 'missing') {
            marked = false;
            bump(sessionExtra, 'changed_since_plan');
            break;
          }
        }
        // 印だけ立って消さなかった分は、次の回に（日数に関係なく）消す
        if (!marked) continue;
        const purged = await tail.purgeSession({
          projectKey: candidate.projectKey,
          sessionId: candidate.sessionId,
        });
        sessionDeleted.count += 1;
        sessionDeleted.rows += purged.rows;
        sessionDeleted.bytes += candidate.bytes;
      }
    }
  } catch (cause) {
    error = reasonOf(cause);
  }

  const records: RecordRetentionRecords = {
    archive: kindResult(plan.archive, itemsMax, archiveItem, archiveDeleted, archiveExtra),
    sessionEntries: kindResult(
      plan.sessionEntries,
      itemsMax,
      sessionItem,
      sessionDeleted,
      sessionExtra,
    ),
  };
  return {
    records,
    ...(error === undefined ? {} : { error }),
    ...(stoppedBy === undefined ? {} : { stoppedBy }),
    deferred: plan.archive.deferred > 0 || plan.sessionEntries.deferred > 0,
  };
}
