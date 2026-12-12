import type { z } from 'zod';

import {
  BOOT_DEFERRED_INDEXES_EVENT_SOURCE,
  BOOT_FOOTPRINT_EVENT_SOURCE,
  BOOT_TOOL_SEARCH_EVENT_SOURCE,
  BOOT_TOOL_SEARCH_OBSERVED_EVENT_SOURCE,
} from './distill-gap.js';
import { DAEMON_HEAP_HIGH_SOURCE } from './daemon-self-notice.js';
import { journalRetentionClassSchema, type JournalEntry, type JournalEntryType } from './schema.js';

/**
 * 日誌の保持期間の区分（docs/architecture.md「日誌の保持期間 — 人間が否定するための行は消さない」）。
 * ここに無い行（human / manager / self の exchange・decision・escalation・memory_update・daily_report・conversation_deleted・
 * 承認に結び付く tool_use・外部連携の external_event・token_rotation・journal_retention 自身ほか）は、どの区分の掃除でも消さない。
 */
export const JOURNAL_RETENTION_CLASSES = journalRetentionClassSchema.options;
export type JournalRetentionClass = z.infer<typeof journalRetentionClassSchema>;

/** `journal_retention` の `toolUseCounts` に載せる組（日 × actor × tool）の上限。超えた分は `toolUseCountsOverflow` に件数で足す。 */
export const JOURNAL_RETENTION_TOOL_USE_COUNTS_MAX = 5_000;

export function isJournalRetentionClass(value: unknown): value is JournalRetentionClass {
  return JOURNAL_RETENTION_CLASSES.some((cls) => cls === value);
}

/** 計測の種別。読み手は診断（最大7日）と self_status の直近 N 件だけで、利用量の集計は台帳 `usage_daily` が持つ。 */
export const JOURNAL_RETENTION_METRIC_TYPES = [
  'turn_usage',
  'context_usage',
  'turn_timing',
  'turn_input',
  'http_timing',
] as const satisfies readonly JournalEntryType[];

/**
 * 器が自分で積む自己診断の `external_event` の source（許可リスト）。**ここに無い source は外部連携の合図として残す**。
 * 数え方: `type: 'external_event'` を書く経路を apps/daemon・packages/core の非テストで全部数えた
 * （`apps/daemon/src/journal-retention-sources.test.ts` が同じ数え方を歯にしている）。外部連携の配達（`clone.ts` の `#journalIncomingBody`）は
 * 外の鍵が決めた source をそのまま書くので入れない（`source: 'clone'` の self-prompt もここ）。
 */
export const JOURNAL_RETENTION_SYSTEM_EVENT_SOURCES = [
  'runner',
  'loop-stall',
  DAEMON_HEAP_HIGH_SOURCE,
  BOOT_FOOTPRINT_EVENT_SOURCE,
  BOOT_TOOL_SEARCH_EVENT_SOURCE,
  BOOT_TOOL_SEARCH_OBSERVED_EVENT_SOURCE,
  BOOT_DEFERRED_INDEXES_EVENT_SOURCE,
  'pg-timeout',
  'chat-stream',
  'journal-stream',
] as const;

/**
 * 区分を構造の欄だけで言う（本文の文言は見ない）。pg は同じものから SQL を組む。
 * - `types`: 行の種別
 * - `sources`: 指定があれば `external_event` の `source` がこの中にあること
 * - `withoutVia`: 指定があれば `via`（連携の鍵が配達した印）を持たないこと。自己診断は鍵を通らないので持たない
 * - `withoutAnsweredApprovalId`: 指定があれば `answeredApprovalId`（承認に結び付く印）を持たないこと
 */
export interface JournalRetentionSpec {
  readonly types: readonly JournalEntryType[];
  readonly sources?: readonly string[];
  readonly withoutVia?: true;
  readonly withoutAnsweredApprovalId?: true;
}

export const JOURNAL_RETENTION_SPECS: Readonly<Record<JournalRetentionClass, JournalRetentionSpec>> =
  {
    metrics: { types: JOURNAL_RETENTION_METRIC_TYPES },
    system_events: {
      types: ['external_event'],
      sources: JOURNAL_RETENTION_SYSTEM_EVENT_SOURCES,
      withoutVia: true,
    },
    tool_use: { types: ['tool_use'], withoutAnsweredApprovalId: true },
  };

/** fs・インメモリが使う判定。pg の SQL（`JOURNAL_RETENTION_SPECS` から組む）と同じ意味にする。時刻（`before` など）は見ない。 */
export function isJournalRetentionTarget(cls: JournalRetentionClass, entry: JournalEntry): boolean {
  const spec = JOURNAL_RETENTION_SPECS[cls];
  if (!spec.types.includes(entry.type)) return false;
  if (spec.sources !== undefined) {
    if (entry.type !== 'external_event' || !spec.sources.includes(entry.source)) return false;
  }
  if (spec.withoutVia === true && entry.type === 'external_event' && entry.via !== undefined) {
    return false;
  }
  if (
    spec.withoutAnsweredApprovalId === true &&
    entry.type === 'tool_use' &&
    entry.answeredApprovalId !== undefined
  ) {
    return false;
  }
  return true;
}

export interface JournalRetentionCount {
  /** 数えた件数。上限（`cap`）を越えたら `cap` を返し、`capped` を立てる（実際は `count` 件より多い） */
  count: number;
  /** 上限で打ち切った（実際は `count` より多い） */
  capped: boolean;
}

export interface JournalRetentionStats {
  /** `before` より古い対象 */
  target: JournalRetentionCount;
  /** `before` 以降の対象（その区分で残る行） */
  remaining: JournalRetentionCount;
  /** その区分でいちばん古い行の時刻。1件も無ければ `null` */
  oldestAt: string | null;
}

export interface JournalToolUseCount {
  /** `YYYY-MM-DD`（UTC） */
  day: string;
  actor: string;
  tool: string;
  count: number;
}

export interface JournalRetentionPruneResult {
  deleted: number;
  /** 今回消した行で最も新しい `at`。1件も消さなかったら `null` */
  newestDeletedAt: string | null;
}

// ---- fs・インメモリが使う、行の列に対する同じ意味の純関数（pg は同じ意味を SQL で書く） ----
// 時刻は `Date.parse` の数で比べる: `at` は offset つきの ISO を許す（`isoDateTime`）ので、文字列の大小に頼らない。

function targetsOf(entries: Iterable<JournalEntry>, cls: JournalRetentionClass): JournalEntry[] {
  const found: JournalEntry[] = [];
  for (const entry of entries) if (isJournalRetentionTarget(cls, entry)) found.push(entry);
  return found;
}

/** 古い順（`at`、同着は渡された順＝書いた順）。 */
function oldestFirst(rows: readonly JournalEntry[]): JournalEntry[] {
  return rows
    .map((entry, index) => ({ entry, index, ms: Date.parse(entry.at) }))
    .sort((a, b) => a.ms - b.ms || a.index - b.index)
    .map((row) => row.entry);
}

/** `entries` は書いた順。 */
export function retentionStatsOf(
  entries: Iterable<JournalEntry>,
  cls: JournalRetentionClass,
  before: Date,
  cap: number,
): JournalRetentionStats {
  const beforeMs = before.getTime();
  let target = 0;
  let remaining = 0;
  let oldestMs: number | null = null;
  let oldestAt: string | null = null;
  for (const entry of targetsOf(entries, cls)) {
    const ms = Date.parse(entry.at);
    if (ms < beforeMs) target += 1;
    else remaining += 1;
    if (oldestMs === null || ms < oldestMs) {
      oldestMs = ms;
      oldestAt = entry.at;
    }
  }
  return {
    target: cappedCount(target, cap),
    remaining: cappedCount(remaining, cap),
    oldestAt,
  };
}

export function retentionThroughAtOf(
  entries: Iterable<JournalEntry>,
  cls: JournalRetentionClass,
  before: Date,
  maxRows: number,
): string | null {
  if (maxRows <= 0) return null;
  const beforeMs = before.getTime();
  const older = oldestFirst(
    targetsOf(entries, cls).filter((entry) => Date.parse(entry.at) < beforeMs),
  );
  if (older.length === 0) return null;
  return older[Math.min(maxRows, older.length) - 1]?.at ?? null;
}

export function toolUseCountsOf(
  entries: Iterable<JournalEntry>,
  afterAt: string | null,
  throughAt: string,
  before: Date,
): JournalToolUseCount[] {
  const afterMs = afterAt === null ? Number.NEGATIVE_INFINITY : Date.parse(afterAt);
  const throughMs = Date.parse(throughAt);
  const beforeMs = before.getTime();
  const tally = new Map<string, JournalToolUseCount>();
  for (const entry of targetsOf(entries, 'tool_use')) {
    if (entry.type !== 'tool_use') continue;
    const ms = Date.parse(entry.at);
    if (!(ms > afterMs && ms <= throughMs && ms < beforeMs)) continue;
    const day = new Date(ms).toISOString().slice(0, 10);
    const key = JSON.stringify([day, entry.actor, entry.tool]);
    const row = tally.get(key);
    if (row === undefined) tally.set(key, { day, actor: entry.actor, tool: entry.tool, count: 1 });
    else row.count += 1;
  }
  return [...tally.values()];
}

/** 消す行の id を、古い順に最大 `limit` 件選ぶ。`at < before` かつ `at <= throughAt`。 */
export function retentionPruneIdsOf(
  entries: Iterable<JournalEntry>,
  cls: JournalRetentionClass,
  before: Date,
  throughAt: string,
  limit: number,
): { ids: Set<string>; newestDeletedAt: string | null } {
  if (limit <= 0) return { ids: new Set(), newestDeletedAt: null };
  const beforeMs = before.getTime();
  const throughMs = Date.parse(throughAt);
  const chosen = oldestFirst(
    targetsOf(entries, cls).filter((entry) => {
      const ms = Date.parse(entry.at);
      return ms < beforeMs && ms <= throughMs;
    }),
  ).slice(0, limit);
  let newest: JournalEntry | undefined;
  for (const entry of chosen) {
    if (newest === undefined || Date.parse(entry.at) >= Date.parse(newest.at)) newest = entry;
  }
  return { ids: new Set(chosen.map((entry) => entry.id)), newestDeletedAt: newest?.at ?? null };
}

/** 件数を上限で打ち切る共通の形（3実装で同じ意味にする）。`found` は上限 + 1 までに数えた件数。 */
export function cappedCount(found: number, cap: number): JournalRetentionCount {
  return found > cap ? { count: cap, capped: true } : { count: found, capped: false };
}
