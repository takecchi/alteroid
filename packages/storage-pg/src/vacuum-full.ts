import {
  collapseErrorCause,
  parseVacuumFullMark,
  writeStderrLine,
  type VacuumFullControl,
  type VacuumFullMark,
  type VacuumFullResult,
  type VacuumFullState,
  type VacuumFullTable,
  type VacuumFullTableOutcome,
} from '@alteroid/core';
import { eq, sql } from 'drizzle-orm';
import { Client } from 'pg';

import { rowsOf, toNumber, type Db } from './db.js';
import { PG_CONNECT_TIMEOUT_MS } from './pg-timeouts.js';
import { daemonState } from './schema.js';

// 別の key に置く: 印は1回で下りる（打つ前に消える）が、最後の結果は次の印までずっと残す
export const VACUUM_FULL_MARK_KEY = 'maintenance_vacuum_full_mark';
export const VACUUM_FULL_LAST_RESULT_KEY = 'maintenance_vacuum_full_last_result';

/** 表が止まるのを待つ上限。切れたらその表は飛ばす（何分も受け付けを止めない） */
export const VACUUM_FULL_LOCK_TIMEOUT_MS = 30_000;
// 打つ文の期限は長く取る: GB 級の表の作り直しは分〜時間かかる。無期限にはしない（経路が半開きのとき起動が永久に止まる）
const VACUUM_FULL_STATEMENT_TIMEOUT = '6h';
// lock_not_available（`lock_timeout` が切れたときの SQLSTATE）
const LOCK_NOT_AVAILABLE = '55P03';

/** `VACUUM` はトランザクションの中で打てないので、プールとは別の専用の接続を通す */
export interface VacuumSession {
  exec(statement: string): Promise<void>;
  close(): Promise<void>;
}
export type OpenVacuumSession = () => Promise<VacuumSession>;

export function openPgVacuumSession(url: string): OpenVacuumSession {
  return async () => {
    const client = new Client({
      connectionString: url,
      connectionTimeoutMillis: PG_CONNECT_TIMEOUT_MS,
    });
    // 切れた接続の `error` でプロセスごと落とさない（失敗は問い合わせの失敗として届く）
    client.on('error', () => undefined);
    await client.connect();
    return {
      exec: async (statement) => {
        await client.query(statement);
      },
      close: () => client.end().catch(() => undefined),
    };
  };
}

export class PgVacuumFullStore implements VacuumFullControl {
  readonly #db: Db;

  constructor(db: Db) {
    this.#db = db;
  }

  async read(): Promise<VacuumFullState> {
    return {
      mark: parseVacuumFullMark(await readJson(this.#db, VACUUM_FULL_MARK_KEY)),
      lastResult: parseLastResult(await readJson(this.#db, VACUUM_FULL_LAST_RESULT_KEY)),
    };
  }

  async request(mark: VacuumFullMark): Promise<void> {
    // 口の検査と同じ検査を器でも通す: 空き容量の無い印・許可していない表を含む印は、どの口から来ても入れない
    if (parseVacuumFullMark(mark) === null) {
      throw new Error(
        'VACUUM FULL の印が不正（空き容量が正の整数でない、または許可していない表を含む）',
      );
    }
    const value = JSON.stringify(mark);
    await this.#db
      .insert(daemonState)
      .values({ key: VACUUM_FULL_MARK_KEY, value })
      .onConflictDoUpdate({ target: daemonState.key, set: { value } });
  }

  async cancel(): Promise<boolean> {
    const removed = await this.#db
      .delete(daemonState)
      .where(eq(daemonState.key, VACUUM_FULL_MARK_KEY))
      .returning({ key: daemonState.key });
    return removed.length > 0;
  }
}

async function readJson(db: Db, key: string): Promise<unknown> {
  const rows = await db
    .select({ value: daemonState.value })
    .from(daemonState)
    .where(eq(daemonState.key, key))
    .limit(1);
  const raw = rows[0]?.value;
  if (raw === undefined || raw === null) return null;
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    return null;
  }
}

// 最後の結果は自分が書いた形だけ信じる: 壊れていれば「結果なし」として読む（GET を落とさない）
function parseLastResult(value: unknown): VacuumFullResult | null {
  if (typeof value !== 'object' || value === null) return null;
  const record = value as Record<string, unknown>;
  const mark = parseVacuumFullMark(record.mark);
  if (mark === null || typeof record.at !== 'string' || !Array.isArray(record.outcomes)) {
    return null;
  }
  return { at: record.at, mark, outcomes: record.outcomes as VacuumFullTableOutcome[] };
}

// `pg_total_relation_size` は表の共有ロックを取る。別の接続が ACCESS EXCLUSIVE を握っていると測りが止まるので、VACUUM と同じ待ちの上限を掛ける
async function tableBytes(db: Db, table: VacuumFullTable, lockTimeoutMs: number): Promise<number> {
  return db.transaction(async (tx) => {
    await tx.execute(sql`select set_config('lock_timeout', ${String(lockTimeoutMs)}, true)`);
    const result = await tx.execute(
      sql`select pg_total_relation_size(to_regclass(${table})) as bytes`,
    );
    const row = rowsOf(result)[0] as { bytes: number | string | null } | undefined;
    if (row?.bytes === null || row?.bytes === undefined) {
      throw new Error(`表 ${table} の大きさを測れなかった（表が無い）`);
    }
    return toNumber(row.bytes);
  });
}

// ドライバが包んだ失敗（drizzle の `cause`）の奥の SQLSTATE まで辿る
function sqlStateOf(error: unknown): string | undefined {
  for (let current = error, depth = 0; current instanceof Object && depth < 5; depth += 1) {
    const code = (current as { code?: unknown }).code;
    if (typeof code === 'string') return code;
    current = (current as { cause?: unknown }).cause;
  }
  return undefined;
}

export interface RunVacuumFullOptions {
  openSession: OpenVacuumSession;
  lockTimeoutMs?: number;
  now?: () => Date;
  warn?: (line: string) => void;
}

/**
 * 立っている印があれば、起動の途中で VACUUM FULL を1回打つ。印が無ければ何もしない（`null`）。
 * 投げない: 縮められなくても起動は続ける（空きが残るだけで、答えは変わらない）。
 *
 * 打つ前に印を消す（消せたときだけ打つ）: 途中で落ちても次の起動で繰り返さない。
 * 表ごとに、入れられた空き容量が表の今の大きさ以上のときだけ打つ（作り直しは古い表と新しい表が並ぶので、表の大きさが必要量の上限）。小さい表から順に打つ。
 */
export async function runVacuumFullOnBoot(
  db: Db,
  options: RunVacuumFullOptions,
): Promise<VacuumFullResult | null> {
  const warn = options.warn ?? ((line: string) => writeStderrLine(line));
  try {
    const raw = await readJson(db, VACUUM_FULL_MARK_KEY);
    if (raw === null) return null;
    // 先に消す。消した行が自分の分でなければ（同時に起きた別の起動が先に取った）打たない
    const claimed = await db
      .delete(daemonState)
      .where(eq(daemonState.key, VACUUM_FULL_MARK_KEY))
      .returning({ key: daemonState.key });
    if (claimed.length === 0) return null;
    const mark = parseVacuumFullMark(raw);
    if (mark === null) {
      warn('alteroid: VACUUM FULL の印が不正（空き容量が無い等）なので、打たずに印だけ下ろした\n');
      return null;
    }
    const outcomes = await vacuumTables(db, mark, options);
    const result: VacuumFullResult = {
      at: (options.now?.() ?? new Date()).toISOString(),
      mark,
      outcomes,
    };
    await saveLastResult(db, result, warn);
    return result;
  } catch (error) {
    warn(
      `alteroid: 起動の途中の VACUUM FULL を最後まで進められなかった（起動は続ける）: ${collapseErrorCause(error)}\n`,
    );
    return null;
  }
}

async function saveLastResult(
  db: Db,
  result: VacuumFullResult,
  warn: (line: string) => void,
): Promise<void> {
  const value = JSON.stringify(result);
  try {
    await db
      .insert(daemonState)
      .values({ key: VACUUM_FULL_LAST_RESULT_KEY, value })
      .onConflictDoUpdate({ target: daemonState.key, set: { value } });
  } catch (error) {
    warn(
      `alteroid: VACUUM FULL の結果を保存できなかった（起動は続ける）: ${collapseErrorCause(error)}\n`,
    );
  }
}

async function vacuumTables(
  db: Db,
  mark: VacuumFullMark,
  options: RunVacuumFullOptions,
): Promise<VacuumFullTableOutcome[]> {
  const lockTimeoutMs = options.lockTimeoutMs ?? VACUUM_FULL_LOCK_TIMEOUT_MS;
  const sized: {
    table: VacuumFullTable;
    bytes: number | null;
    unmeasured?: VacuumFullTableOutcome;
  }[] = [];
  for (const table of mark.tables) {
    try {
      sized.push({ table, bytes: await tableBytes(db, table, lockTimeoutMs) });
    } catch (error) {
      const lockTimedOut = sqlStateOf(error) === LOCK_NOT_AVAILABLE;
      sized.push({
        table,
        bytes: null,
        unmeasured: {
          table,
          beforeBytes: null,
          afterBytes: null,
          ms: 0,
          state: 'skipped',
          reason: lockTimedOut ? 'lock_timeout' : 'failed',
          ...(lockTimedOut ? {} : { detail: collapseErrorCause(error) }),
        },
      });
    }
  }
  // 小さい表から: 先に小さい表を縮めて、大きい表の判断は後で確かめる
  sized.sort((a, b) => (a.bytes ?? Infinity) - (b.bytes ?? Infinity));

  const outcomes: VacuumFullTableOutcome[] = [];
  for (const { table, bytes, unmeasured } of sized) {
    if (bytes === null) {
      if (unmeasured !== undefined) outcomes.push(unmeasured);
    } else if (mark.availableBytes < bytes) {
      outcomes.push({
        table,
        beforeBytes: bytes,
        afterBytes: null,
        ms: 0,
        state: 'skipped',
        reason: 'insufficient_space',
      });
    } else {
      outcomes.push(await vacuumOne(db, table, bytes, options));
    }
  }
  return outcomes;
}

async function vacuumOne(
  db: Db,
  table: VacuumFullTable,
  beforeBytes: number,
  options: RunVacuumFullOptions,
): Promise<VacuumFullTableOutcome> {
  // `table` は `parseVacuumFullMark` を通った許可一覧の名前だけなので、そのまま SQL へ連結してよい（任意の識別子は入らない）
  const lockTimeoutMs = options.lockTimeoutMs ?? VACUUM_FULL_LOCK_TIMEOUT_MS;
  const started = performance.now();
  const elapsed = () => Math.round(performance.now() - started);
  let session: VacuumSession | undefined;
  try {
    session = await options.openSession();
    await session.exec(`SET lock_timeout = ${String(Math.floor(lockTimeoutMs))}`);
    await session.exec(`SET statement_timeout = '${VACUUM_FULL_STATEMENT_TIMEOUT}'`);
    await session.exec(`VACUUM (FULL, ANALYZE) ${table}`);
  } catch (error) {
    const ms = elapsed();
    const lockTimedOut = sqlStateOf(error) === LOCK_NOT_AVAILABLE;
    return {
      table,
      beforeBytes,
      afterBytes: null,
      ms,
      state: 'skipped',
      reason: lockTimedOut ? 'lock_timeout' : 'failed',
      ...(lockTimedOut ? {} : { detail: collapseErrorCause(error) }),
    };
  } finally {
    await session?.close();
  }
  const ms = elapsed();
  let afterBytes: number | null = null;
  try {
    afterBytes = await tableBytes(db, table, lockTimeoutMs);
  } catch {
    // 打った後の大きさだけ測れなかった: 打ったこと自体は成功として残す
  }
  return { table, beforeBytes, afterBytes, ms, state: 'vacuumed' };
}
