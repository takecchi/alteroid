import {
  SKIP_PRECOMPACT_THRESHOLD_BYTES,
  assertNoNul,
  classifySessionEntry,
  countCodePoints,
  hasNul,
  sessionEntryLineBytes,
} from '@alteroid/core';
import type {
  LostSessionGrave,
  ResumeSeedLoad,
  SessionFootprint,
  SessionPresence,
  SessionPurge,
  SessionTranscriptTail,
} from '@alteroid/core';
import type { SessionKey, SessionStore, SessionStoreEntry } from '@anthropic-ai/claude-agent-sdk';
import { and, asc, desc, eq, gt, isNull, lt, lte, ne, or, gte, sql } from 'drizzle-orm';

import type { Db } from './db.js';
import { rowsOf, stripNulls, toIso, toNumber } from './db.js';
import { STATEMENT_TIMEOUT_MS, withStatementTimeout } from './footprint.js';
import { sessionEntries, sessions } from './schema.js';

// 行数の上限を外さない: 1行の大きさが一定でないので、費用の天井になるため。
const TAIL_SCAN_ROWS = 2_000;
const TAIL_FIRST_BATCH_ROWS = 16;
// 埋め直しの1文ごとの期限。束は小さい（行数で切る）ので、これを超えるのは器が詰まっているときだけ
const BACKFILL_STATEMENT_TIMEOUT_MS = 10_000;
// 埋め直しの1束の予算（entry の格納上の大きさ）。`pg_column_size` は圧縮後で実体より小さく見えるので、JS へ戻すと数倍になりうる前提で 8MB に絞った
const BACKFILL_BATCH_BYTES = 8 * 1024 * 1024;
// 生ログが残っているかを1文で確かめる鍵の数。1鍵は索引を1回引くだけなので、1文の費用は鍵の数に比例して小さい
const PRESENCE_BATCH_KEYS = 500;

function hasKeyNul(key: { projectKey: string; sessionId: string; subpath?: string }): boolean {
  return (
    hasNul(key.projectKey) ||
    hasNul(key.sessionId) ||
    (key.subpath !== undefined && hasNul(key.subpath))
  );
}

export class PgSessionStore implements SessionStore, SessionTranscriptTail {
  readonly #db: Db;

  constructor(db: Db) {
    this.#db = db;
  }

  // 1つのトランザクションで束ねる: 途中で落ちると索引の `sessions` が古いままになり、uuid の無い行は呼び直しで二重に積まれるため。
  async append(key: SessionKey, entries: SessionStoreEntry[]): Promise<void> {
    if (entries.length === 0) return;
    const subpath = key.subpath ?? '';
    assertNoNul('sessionStore.projectKey', key.projectKey);
    assertNoNul('sessionStore.sessionId', key.sessionId);
    assertNoNul('sessionStore.subpath', subpath);
    for (const entry of entries) {
      if (typeof entry.uuid === 'string') assertNoNul('sessionStore.entry.uuid', entry.uuid);
    }

    // 1文にまとめない: 片方の衝突指定が他方に効いて、uuid 無しの行が黙って落ちるため。
    // 種類ごとに分けて積まない（#4729）: 分けると uuid 無しの行が後ろへ回り、SDK の約束（1回の append の中は渡された順で積む）を破るため。
    // 渡された順のまま、同じ種類が続く区間ごとに1文で積む
    const runs: { idempotent: boolean; entries: SessionStoreEntry[] }[] = [];
    for (const entry of entries) {
      const idempotent = typeof entry.uuid === 'string';
      const last = runs.at(-1);
      if (last !== undefined && last.idempotent === idempotent) last.entries.push(entry);
      else runs.push({ idempotent, entries: [entry] });
    }

    await this.#db.transaction(async (tx) => {
      for (const run of runs) {
        const values = run.entries.map((entry) => {
          // 分類とバイトは `stripNulls` を掛けた後の値で取る: 預かった行がそのまま runner へ戻るため
          const stored = stripNulls(entry);
          return {
            projectKey: key.projectKey,
            sessionId: key.sessionId,
            subpath,
            uuid: run.idempotent ? (entry.uuid ?? null) : null,
            entry: stored,
            kind: classifySessionEntry(stored),
            lineBytes: sessionEntryLineBytes(stored),
          };
        });
        if (!run.idempotent) {
          await tx.insert(sessionEntries).values(values);
          continue;
        }
        await tx
          .insert(sessionEntries)
          .values(values)
          .onConflictDoNothing({
            target: [
              sessionEntries.projectKey,
              sessionEntries.sessionId,
              sessionEntries.subpath,
              sessionEntries.uuid,
            ],
            // 述語を省かない: 部分ユニーク索引が選ばれず、同じ行が二重に積まれるため。
            where: sql`${sessionEntries.uuid} is not null`,
          });
      }

      await tx
        .insert(sessions)
        .values({
          projectKey: key.projectKey,
          sessionId: key.sessionId,
          subpath,
          updatedAt: new Date(),
        })
        .onConflictDoUpdate({
          target: [sessions.projectKey, sessions.sessionId, sessions.subpath],
          set: { updatedAt: new Date() },
        });
    });
  }

  async load(key: SessionKey): Promise<SessionStoreEntry[] | null> {
    if (hasKeyNul(key)) return null;
    const rows = await this.#db
      .select({ entry: sessionEntries.entry })
      .from(sessionEntries)
      .where(this.#keyFilter(key))
      .orderBy(asc(sessionEntries.seq));
    if (rows.length === 0) return null;
    return rows.map((row) => row.entry as SessionStoreEntry);
  }

  /**
   * マネージャーの resume の材料。`load()` は SDK の契約（全件）なので変えず、こちらで減らす。判定は次の順:
   * 1. 主の記録に未判定（`kind is null`）の行が1行でも在れば全件（埋め終わるまでは減らさない）
   * 2. `line_bytes` の合計が閾値以下なら全件
   * 3. `kind = 'boundary'` が無ければ全件
   * 4. 最後の境目の `seq` から後と、それより前の `nonchain` を `seq` 順で返す
   */
  async loadForResume(key: LostSessionGrave): Promise<ResumeSeedLoad | null> {
    if (hasKeyNul(key)) return null;
    const main = { ...key, subpath: '' };
    const base = this.#keyFilter(main);
    const [stat] = await this.#db
      .select({
        unclassified: sql<number | string>`count(*) filter (where ${sessionEntries.kind} is null)`,
        totalBytes: sql<number | string | null>`sum(${sessionEntries.lineBytes})`,
      })
      .from(sessionEntries)
      .where(base);
    const unclassified = toNumber(stat?.unclassified ?? 0);
    const totalBytes = stat?.totalBytes == null ? undefined : toNumber(stat.totalBytes);
    const all = async (reason: ResumeSeedLoad['reason']): Promise<ResumeSeedLoad | null> => {
      const entries = await this.load(main);
      if (entries === null) return null;
      return {
        entries,
        reduced: false,
        reason,
        totalBytes: reason === 'unclassified-rows' ? undefined : totalBytes,
        sentBytes: reason === 'unclassified-rows' ? undefined : totalBytes,
      };
    };
    if (unclassified > 0) return all('unclassified-rows');
    if (totalBytes === undefined || totalBytes <= SKIP_PRECOMPACT_THRESHOLD_BYTES) {
      return all('under-threshold');
    }
    const [boundary] = await this.#db
      .select({ seq: sql<number | string | null>`max(${sessionEntries.seq})` })
      .from(sessionEntries)
      .where(and(base, eq(sessionEntries.kind, 'boundary')));
    if (boundary?.seq == null) return all('no-boundary');
    const boundarySeq = toNumber(boundary.seq);
    const rows = await this.#db
      .select({ entry: sessionEntries.entry, lineBytes: sessionEntries.lineBytes })
      .from(sessionEntries)
      .where(
        and(
          base,
          or(
            gte(sessionEntries.seq, boundarySeq),
            and(lt(sessionEntries.seq, boundarySeq), eq(sessionEntries.kind, 'nonchain')),
          ),
        ),
      )
      .orderBy(asc(sessionEntries.seq));
    return {
      entries: rows.map((row) => row.entry),
      reduced: true,
      reason: 'after-last-boundary',
      totalBytes,
      sentBytes: rows.reduce((sum, row) => sum + (row.lineBytes ?? 0), 0),
    };
  }

  /**
   * 未判定（`kind is null`）の行を `seq` の keyset で小さな束ずつ読み、分類とバイトを書き込む（既存の行の埋め直し。起動時の移行では埋めない）。
   * 束の間はイベントループへ返す。1文ごとに `statement_timeout` を掛ける。`signal` が立てば打ち切る。
   * 束の間に append された行は `kind` を持って入るので、拾わない。update は `kind is null` の行だけに掛ける（並行して埋めても二重にならない）。
   */
  async backfillKinds(
    options: {
      batchRows?: number;
      /** 1束の entry の格納上の大きさの予算（`pg_column_size` の合計）。 */
      batchBytes?: number;
      statementTimeoutMs?: number;
      signal?: AbortSignal;
    } = {},
  ): Promise<{ updated: number; batches: number; aborted: boolean }> {
    const batchRows = options.batchRows ?? 200;
    const batchBytes = options.batchBytes ?? BACKFILL_BATCH_BYTES;
    const timeoutMs = options.statementTimeoutMs ?? BACKFILL_STATEMENT_TIMEOUT_MS;
    let cursor = 0;
    let updated = 0;
    let batches = 0;
    for (;;) {
      if (options.signal?.aborted === true) return { updated, batches, aborted: true };
      // 束を行数に加えて大きさでも締める（1行が数十 MB になりうる: #4485）。先に seq と格納の大きさだけを引き、予算に収まる所までの範囲を決めてから、その範囲の entry だけを読む。
      // `pg_column_size` は圧縮後（TOAST 済み）の大きさで、JS へ戻した実体より小さく見積もる。予算（格納で 8MB）は、その伸びを見込んだ上で、デーモンのヒープに載せてよい量として決めた。
      // 1行で予算を超える行は、その1行だけの束にする（先頭の1行は必ず入れる）。
      const sizes = await withStatementTimeout(this.#db, timeoutMs, (tx) =>
        tx
          .select({
            seq: sessionEntries.seq,
            size: sql<number>`pg_column_size(${sessionEntries.entry})::int`,
          })
          .from(sessionEntries)
          .where(and(gt(sessionEntries.seq, cursor), isNull(sessionEntries.kind)))
          .orderBy(asc(sessionEntries.seq))
          .limit(batchRows),
      );
      if (sizes.length === 0) return { updated, batches, aborted: false };
      let taken = 0;
      let spent = 0;
      for (const row of sizes) {
        if (taken > 0 && spent + row.size > batchBytes) break;
        spent += row.size;
        taken += 1;
      }
      const lastSeq = sizes[taken - 1]!.seq;
      const rows = await withStatementTimeout(this.#db, timeoutMs, (tx) =>
        tx
          .select({ seq: sessionEntries.seq, entry: sessionEntries.entry })
          .from(sessionEntries)
          .where(
            and(
              gt(sessionEntries.seq, cursor),
              lte(sessionEntries.seq, lastSeq),
              isNull(sessionEntries.kind),
            ),
          )
          .orderBy(asc(sessionEntries.seq)),
      );
      if (rows.length === 0) {
        // 範囲の行が先に埋められた（並行）。進めて続ける
        cursor = lastSeq;
        continue;
      }
      const tuples = rows.map(
        (row) =>
          sql`(${row.seq}::bigint, ${classifySessionEntry(row.entry)}::text, ${sessionEntryLineBytes(row.entry)}::integer)`,
      );
      await withStatementTimeout(this.#db, timeoutMs, (tx) =>
        tx.execute(
          sql`update session_entries as t set kind = v.kind, line_bytes = v.line_bytes
              from (values ${sql.join(tuples, sql`, `)}) as v(seq, kind, line_bytes)
              where t.seq = v.seq and t.kind is null`,
        ),
      );
      updated += rows.length;
      batches += 1;
      cursor = lastSeq;
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
  }

  // `load()` を使わない: 全件を戻すので、巨大なセッションでは SDK が `load()` に掛けている 60 秒の予算に当たるため。
  // `.length` で数えない: 補助面の文字が境目に絡むと、返す量が `maxChars` を上回る契約を破って古い行を静かに落とすため。
  async readTail(key: LostSessionGrave, maxChars: number): Promise<string | null> {
    if (hasKeyNul(key)) return null;

    // 新しい側から keyset（`seq < 前の束の最後の seq`）で、小さい束ずつ読み進める。
    // 一度に `TAIL_SCAN_ROWS` 行を引かない: 必要なのは末尾の `maxChars` 字だけなのに、pg ドライバが jsonb を行ごとに JS のオブジェクトへ戻すため、
    // 1行 20KB の委譲では毎回 2000 行ぶん（約 40MB）を戻して捨てていた。
    // 束は TAIL_FIRST_BATCH_ROWS 行から始めて倍に増やす（16 → 32 → 64 …）: 見回りの窓（20 万字）は 1行 20KB なら約 10 行で満ちるので、
    // 16 行で始めれば1往復で済み、余分に戻す行も最後の束の端数だけで済む。倍にするので、1行が小さい場合（1KB なら約 200 行要る）も
    // 往復は 4 回（16+32+64+128）で足り、2000 行を読み切る最悪でも 7 回（最後の束は残りの 992 行）で済む。
    // 読む行の合計は `TAIL_SCAN_ROWS` を越えない（最後の束はその残りへ切る）。
    // 束の間に append された行は読まない: 新しい行の `seq` は前の束の最後の `seq` より大きく、`seq < cursor` の外だから。
    // 1回目の束より後ろに積まれた行は、2回目以降の束にも混ざらない。ただし、先に `seq` を取った書き込みが後から commit される場合に限り、
    // その行は cursor より下に現れうる（1文の snapshot で読んでいた今までとの差。窓の中の1行が増えるだけで、契約は変わらない）。
    const lines: string[] = [];
    let chars = 0;
    let cursor: number | undefined;
    let scanned = 0;
    let batch = TAIL_FIRST_BATCH_ROWS;
    let done = false;
    while (!done && scanned < TAIL_SCAN_ROWS) {
      const limit = Math.min(batch, TAIL_SCAN_ROWS - scanned);
      const rows = await this.#db
        .select({ seq: sessionEntries.seq, entry: sessionEntries.entry })
        .from(sessionEntries)
        .where(
          and(
            eq(sessionEntries.projectKey, key.projectKey),
            eq(sessionEntries.sessionId, key.sessionId),
            eq(sessionEntries.subpath, ''),
            cursor === undefined ? undefined : lt(sessionEntries.seq, cursor),
          ),
        )
        .orderBy(desc(sessionEntries.seq))
        .limit(limit);
      scanned += rows.length;

      // `chars >= maxChars` で止めない: 返す長さは `chars - 1` なので、`maxChars` を下回るため。
      for (const row of rows) {
        const line = JSON.stringify(row.entry);
        lines.push(line);
        chars += countCodePoints(line) + 1;
        if (chars > maxChars + 1) {
          done = true;
          break;
        }
      }
      if (rows.length < limit) break;
      cursor = rows[rows.length - 1]!.seq;
      batch *= 2;
    }
    if (lines.length === 0) return null;
    return lines.reverse().join('\n');
  }

  // `pg_column_size` で測らない: 圧縮後の格納バイトで、予算（実テキスト基準）と比べると圧縮の効くセッションを小さく見積もるため。
  // 測れなかったら `0` にしない: `null` を返す。
  async measureSize(key: LostSessionGrave): Promise<number | null> {
    if (hasKeyNul(key)) return null;
    try {
      return await withStatementTimeout(this.#db, STATEMENT_TIMEOUT_MS, async (tx) => {
        const [row] = await tx
          .select({
            textBytes: sql<
              number | string | null
            >`sum(octet_length(${sessionEntries.entry}::text))`,
          })
          .from(sessionEntries)
          .where(
            and(
              eq(sessionEntries.projectKey, key.projectKey),
              eq(sessionEntries.sessionId, key.sessionId),
              eq(sessionEntries.subpath, ''),
            ),
          );
        if (row === undefined || row.textBytes === null) return 0;
        return toNumber(row.textBytes);
      });
    } catch {
      return null;
    }
  }

  async listSessions(projectKey: string): Promise<{ sessionId: string; mtime: number }[]> {
    if (hasNul(projectKey)) return [];
    const rows = await this.#db
      .select({ sessionId: sessions.sessionId, updatedAt: sessions.updatedAt })
      .from(sessions)
      .where(and(eq(sessions.projectKey, projectKey), eq(sessions.subpath, '')));
    return rows.map((row) => ({
      sessionId: row.sessionId,
      mtime: Math.floor(new Date(row.updatedAt).getTime()),
    }));
  }

  async listSubkeys(key: { projectKey: string; sessionId: string }): Promise<string[]> {
    if (hasKeyNul(key)) return [];
    const rows = await this.#db
      .select({ subpath: sessions.subpath })
      .from(sessions)
      .where(
        and(
          eq(sessions.projectKey, key.projectKey),
          eq(sessions.sessionId, key.sessionId),
          ne(sessions.subpath, ''),
        ),
      );
    return rows.map((row) => row.subpath);
  }

  // 1つのトランザクションで束ねる: 2文目が落ちると `sessions` の行だけが残り、中身の無いセッションが一覧に出続けるため。
  async delete(key: SessionKey): Promise<void> {
    if (hasKeyNul(key)) return;
    await this.#db.transaction(async (tx) => {
      await tx.delete(sessionEntries).where(this.#keyFilter(key));
      await tx
        .delete(sessions)
        .where(
          and(
            eq(sessions.projectKey, key.projectKey),
            eq(sessions.sessionId, key.sessionId),
            eq(sessions.subpath, key.subpath ?? ''),
          ),
        );
    });
  }

  // 鍵ごとに `exists` で1行だけ確かめる（`session_entries_key_idx` の先頭2列に乗る）: 全行を group by すると、表の大きさに比例して
  // 問い合わせの期限（30 秒）を越え、保持の掃除が丸ごと止まった（2026-12-25 の本番）。時刻も鍵ごとに `sessions` の主キーで引く。
  // 束に分ける: 鍵の数は委譲の数だけ増え、1文の引数の配列を際限なく大きくしないため。
  async sessionPresence(keys: readonly LostSessionGrave[]): Promise<SessionPresence[]> {
    const unique = new Map<string, LostSessionGrave>();
    for (const key of keys) {
      if (hasKeyNul(key)) continue;
      unique.set(`${key.projectKey}\u0000${key.sessionId}`, key);
    }
    const all = [...unique.values()];
    const found: SessionPresence[] = [];
    for (let start = 0; start < all.length; start += PRESENCE_BATCH_KEYS) {
      const batch = all.slice(start, start + PRESENCE_BATCH_KEYS);
      const result = await this.#db.execute(sql`
        select k.project_key as "projectKey", k.session_id as "sessionId",
          (select max(${sessions.updatedAt}) from ${sessions}
            where ${sessions.projectKey} = k.project_key and ${sessions.sessionId} = k.session_id) as "updatedAt"
        from unnest(${sql.param(batch.map((key) => key.projectKey))}::text[], ${sql.param(batch.map((key) => key.sessionId))}::text[])
          as k(project_key, session_id)
        where exists (
          select 1 from ${sessionEntries}
          where ${sessionEntries.projectKey} = k.project_key and ${sessionEntries.sessionId} = k.session_id
        )
      `);
      for (const row of rowsOf(result) as {
        projectKey: string;
        sessionId: string;
        updatedAt: Date | string | null;
      }[]) {
        found.push({
          projectKey: row.projectKey,
          sessionId: row.sessionId,
          updatedAt: row.updatedAt === null ? null : toIso(row.updatedAt),
        });
      }
    }
    return found;
  }

  // 本文を読まずに数える。鍵1つ分だけ（`session_entries_key_idx` の範囲）なので、表全体の大きさに比例しない。
  // `line_bytes` が無い行（未判定）は格納上の大きさで補う（0 にすると、埋め直しの前は大きさを過小に言う）
  async sessionFootprint(key: LostSessionGrave): Promise<SessionFootprint> {
    if (hasKeyNul(key)) return { rows: 0, bytes: 0 };
    const [row] = await this.#db
      .select({
        rows: sql<number | string>`count(*)`,
        bytes: sql<
          number | string | null
        >`sum(coalesce(${sessionEntries.lineBytes}, pg_column_size(${sessionEntries.entry})))`,
      })
      .from(sessionEntries)
      .where(
        and(
          eq(sessionEntries.projectKey, key.projectKey),
          eq(sessionEntries.sessionId, key.sessionId),
        ),
      );
    return {
      rows: row === undefined ? 0 : toNumber(row.rows),
      bytes: row === undefined || row.bytes === null ? 0 : toNumber(row.bytes),
    };
  }

  // `delete()` を subpath ごとに呼ばない: 途中で落ちると主だけ消えて子が残る。全 subpath を1つのトランザクションで消す。
  async purgeSession(key: LostSessionGrave): Promise<SessionPurge> {
    if (hasKeyNul(key)) return { rows: 0, sessions: 0 };
    return this.#db.transaction(async (tx) => {
      const removedEntries = await tx
        .delete(sessionEntries)
        .where(
          and(
            eq(sessionEntries.projectKey, key.projectKey),
            eq(sessionEntries.sessionId, key.sessionId),
          ),
        )
        .returning({ seq: sessionEntries.seq });
      const removedSessions = await tx
        .delete(sessions)
        .where(and(eq(sessions.projectKey, key.projectKey), eq(sessions.sessionId, key.sessionId)))
        .returning({ subpath: sessions.subpath });
      return { rows: removedEntries.length, sessions: removedSessions.length };
    });
  }

  #keyFilter(key: SessionKey) {
    return and(
      eq(sessionEntries.projectKey, key.projectKey),
      eq(sessionEntries.sessionId, key.sessionId),
      eq(sessionEntries.subpath, key.subpath ?? ''),
    );
  }

  // SDK の `SessionStore` interface にこのメソッドを足さない: fs 構成では SDK 自身がローカルディスクへ直接書き、触れる預け先が無いため。
  // 1つのトランザクションで束ねる: 2文目が落ちると `sessions` の行だけが残るため。
  async clearAll(): Promise<number> {
    return this.#db.transaction(async (tx) => {
      const removedEntries = await tx.delete(sessionEntries).returning({ seq: sessionEntries.seq });
      await tx.delete(sessions);
      return removedEntries.length;
    });
  }
}
