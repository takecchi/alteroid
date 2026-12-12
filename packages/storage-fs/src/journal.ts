import { randomUUID } from 'node:crypto';
import { appendFile, mkdir, open, readFile, readdir, rm } from 'node:fs/promises';
import { join } from 'node:path';

import {
  addJournalTombstone,
  conversationIdsAfterFromPages,
  conversationIdsWithPrefixFromPages,
  countToolUsesByActorFromPages,
  emptyJournalTombstones,
  isHiddenJournalEntry,
  journalEntrySchema,
  JournalAnchorNotFoundError,
  journalRowType,
  listPageByOverfetch,
  matchesJournalQuery,
  retentionPruneIdsOf,
  retentionStatsOf,
  retentionThroughAtOf,
  toolUseCountsOf,
  stripNulDeep,
  noteDroppedJournalRow,
  noteDroppedJournalRowsSummary,
  UnreadableJournalEntryError,
  withdrawnClientMessageIdsFromPages,
} from '@alteroid/core';
import type {
  JournalCursor,
  JournalEntry,
  JournalEntryInput,
  JournalPage,
  JournalQuery,
  JournalRetentionClass,
  JournalRetentionPruneResult,
  JournalRetentionStats,
  JournalStore,
  JournalTombstones,
  JournalToolUseCount,
} from '@alteroid/core';

import { readTextIfExists, writeFileAtomic } from './atomic.js';

// 書き換えの口は用意しない: 聞かずに実行した判断が日誌に残ることが、人間の事後否定の実体だから
export class FsJournalStore implements JournalStore {
  readonly #dir: string;
  #chain: Promise<unknown> = Promise.resolve();
  // 墓標（`conversation_deleted`）の集合。初回の読み出しで全ファイルから集め、追記したらその場で足す。
  // Promise で持つ: 集めている最中の追記も、集め終わった集合へ足せるため。
  #tombstones: Promise<JournalTombstones> | null = null;

  constructor(dir: string) {
    this.#dir = dir;
  }

  async append(input: JournalEntryInput): Promise<JournalEntry> {
    const entry = journalEntrySchema.parse({
      ...stripNulDeep(input),
      id: randomUUID(),
      at: new Date().toISOString(),
    });

    // 直列化する: 同時追記で行が混ざるため
    const run = this.#chain.then(async () => {
      await mkdir(this.#dir, { recursive: true });
      const file = this.#file(entry.at);
      // 前の追記が改行を書く前に途切れていたら（ディスクフルなど）、先に改行を足す（#4721）: 足さないと書きかけの行の後ろにくっつき、この行まで読めない行になって消えるため
      const separator = (await endsMidLine(file)) ? '\n' : '';
      await appendFile(file, `${separator}${JSON.stringify(entry)}\n`, 'utf8');
    });
    this.#chain = run.catch(() => undefined);
    await run;

    // 書いたあとに足す: 集めている最中だったとき、読み落とした可能性があるため
    if (entry.type === 'conversation_deleted' && this.#tombstones !== null) {
      try {
        addJournalTombstone(await this.#tombstones, entry);
      } catch {
        // 集めるのが失敗していたら、次の読み出しがファイルから集め直す（書いた行は残っている）
      }
    }

    return entry;
  }

  async list(query: JournalQuery = {}): Promise<JournalEntry[]> {
    const order = query.order ?? 'desc';
    const found: JournalEntry[] = [];
    const dropped = new Map<string, number>();
    const limit = query.limit ?? Number.POSITIVE_INFINITY;
    // `limit: 0` は早期 return する: 下のループは push してから件数を判定するので、素通しすると1件返るため
    if (limit <= 0) return found;
    // `since` より古い日のファイルは開かない: 件数指定の無い `since` 問い合わせは常時走り、打ち切らないと日誌全部を毎回読むため
    const sinceDay = query.since?.slice(0, 10);
    const untilDay = query.until?.slice(0, 10);

    let anchor: { file: string; index: number } | null = null;
    let anchorDay: string | undefined;
    if (query.after !== undefined) {
      const after = query.after;
      anchor = await this.#locateAnchor(after, dropped);
      if (anchor === null) {
        noteDroppedJournalRowsSummary(dropped);
        throw new JournalAnchorNotFoundError(
          `after で指定された行（id=${after.id}, at=${after.at}）が見つからない`,
        );
      }
      anchorDay = after.at.slice(0, 10);
    }

    const files = await this.#files(order);
    const tombstoned = await this.#tombstoneSet();

    for (const file of files) {
      const fileDay = file.slice(0, 10);

      // 打ち切り（`break`）の向きを `order` で反転する: asc は古い日から走査するので、反転し忘れると窓の外を黙って落とすため
      if (order === 'desc') {
        if (sinceDay !== undefined && fileDay < sinceDay) break;
        if (untilDay !== undefined && fileDay > untilDay) continue;
      } else {
        if (untilDay !== undefined && fileDay > untilDay) break;
        if (sinceDay !== undefined && fileDay < sinceDay) continue;
      }

      if (anchor !== null && anchorDay !== undefined) {
        if (order === 'desc' && fileDay > anchorDay) continue;
        if (order === 'asc' && fileDay < anchorDay) continue;
      }

      const raw = await readFile(join(this.#dir, file), 'utf8');
      const lines = raw.split('\n').filter((line) => line.length > 0);

      const anchorIndexInThisFile = anchor !== null && file === anchor.file ? anchor.index : null;
      const startIndex =
        order === 'desc'
          ? anchorIndexInThisFile !== null
            ? anchorIndexInThisFile - 1
            : lines.length - 1
          : anchorIndexInThisFile !== null
            ? anchorIndexInThisFile + 1
            : 0;
      const step = order === 'desc' ? -1 : 1;

      for (let i = startIndex; order === 'desc' ? i >= 0 : i < lines.length; i += step) {
        const entry = parseLine(lines[i], dropped);
        if (!entry) continue;
        // `limit` を数える前に外す:後で外すと窓が短くなり、`reachedStart` が誤るため
        if (isHiddenJournalEntry(entry, tombstoned)) continue;
        if (!matchesJournalQuery(entry, query)) continue;
        found.push(entry);
        if (found.length >= limit) {
          noteDroppedJournalRowsSummary(dropped);
          return found;
        }
      }
    }
    noteDroppedJournalRowsSummary(dropped);
    return found;
  }

  async listPage(query: JournalQuery = {}): Promise<JournalPage> {
    return listPageByOverfetch(this, query);
  }

  async countToolUsesByActor(query: {
    since: string;
    until: string;
  }): Promise<{ actor: string; count: number }[]> {
    return countToolUsesByActorFromPages(this, query);
  }

  async conversationIdsAfter(query: { after: JournalCursor; until?: string }): Promise<string[]> {
    return conversationIdsAfterFromPages(this, query);
  }

  async withdrawnClientMessageIds(query: {
    since: string;
    conversationId?: string;
  }): Promise<string[]> {
    return withdrawnClientMessageIdsFromPages(this, query);
  }

  async conversationIdsWithPrefix(query: { prefix: string; limit: number }): Promise<string[]> {
    return conversationIdsWithPrefixFromPages(this, query);
  }

  async retentionStats(
    cls: JournalRetentionClass,
    before: Date,
    cap: number,
  ): Promise<JournalRetentionStats> {
    return retentionStatsOf(await this.#readAllEntries(), cls, before, cap);
  }

  async retentionThroughAt(
    cls: JournalRetentionClass,
    before: Date,
    maxRows: number,
  ): Promise<string | null> {
    return retentionThroughAtOf(await this.#readAllEntries(), cls, before, maxRows);
  }

  async toolUseCounts(
    afterAt: string | null,
    throughAt: string,
    before: Date,
  ): Promise<JournalToolUseCount[]> {
    return toolUseCountsOf(await this.#readAllEntries(), afterAt, throughAt, before);
  }

  // 日付ごとのファイルを書き直す。`append` と同じ `#chain` の内側で行う（消している最中の追記が、書き直し前の中身を踏み戻さないため）。
  // 読めない行（壊れた JSON・形の合わない行）は1バイトも変えずに残す: 何の行か分からないものを保持期間では消さない
  async pruneRetentionBatch(
    cls: JournalRetentionClass,
    before: Date,
    throughAt: string,
    limit: number,
  ): Promise<JournalRetentionPruneResult> {
    const run = this.#chain.then(async () => {
      const files = await this.#files('asc');
      const loaded: { file: string; lines: string[]; entries: (JournalEntry | null)[] }[] = [];
      const dropped = new Map<string, number>();
      for (const file of files) {
        const raw = await readFile(join(this.#dir, file), 'utf8');
        const lines = raw.split('\n').filter((line) => line.length > 0);
        loaded.push({ file, lines, entries: lines.map((line) => parseLine(line, dropped)) });
      }
      const { ids, newestDeletedAt } = retentionPruneIdsOf(
        loaded.flatMap((item) => item.entries.filter((entry) => entry !== null)),
        cls,
        before,
        throughAt,
        limit,
      );
      if (ids.size === 0) return { deleted: 0, newestDeletedAt: null };
      for (const item of loaded) {
        const kept = item.lines.filter((_, index) => {
          const entry = item.entries[index];
          return entry === null || entry === undefined || !ids.has(entry.id);
        });
        if (kept.length === item.lines.length) continue;
        const path = join(this.#dir, item.file);
        if (kept.length === 0) await rm(path, { force: true });
        else await writeFileAtomic(path, `${kept.join('\n')}\n`);
      }
      return { deleted: ids.size, newestDeletedAt };
    });
    this.#chain = run.catch(() => undefined);
    return run;
  }

  // 墓標・隠した行の絞りを通さない全行（保持期間の数え・消しは、読み出しの口ではなく行そのものを相手にする）。読めない行は数えない
  async #readAllEntries(): Promise<JournalEntry[]> {
    const dropped = new Map<string, number>();
    const found: JournalEntry[] = [];
    for (const file of await this.#files('asc')) {
      const raw = await readFile(join(this.#dir, file), 'utf8');
      for (const line of raw.split('\n')) {
        const entry = parseLine(line, dropped);
        if (entry !== null) found.push(entry);
      }
    }
    return found;
  }

  async get(id: string): Promise<JournalEntry | null> {
    const dropped = new Map<string, number>();
    const tombstoned = await this.#tombstoneSet();
    for (const file of await this.#files('desc')) {
      const raw = await readFile(join(this.#dir, file), 'utf8');
      const lines = raw.split('\n').filter((line) => line.length > 0);
      for (let i = lines.length - 1; i >= 0; i -= 1) {
        const entry = parseLine(lines[i], dropped);
        if (entry?.id === id) {
          noteDroppedJournalRowsSummary(dropped);
          return isHiddenJournalEntry(entry, tombstoned) ? null : entry;
        }
        if (entry === null && rawRowId(lines[i]) === id) {
          noteDroppedJournalRowsSummary(dropped);
          throw new UnreadableJournalEntryError({ id });
        }
      }
    }
    noteDroppedJournalRowsSummary(dropped);
    return null;
  }

  async oldestAt(): Promise<string | null> {
    // 全件走査しない: ファイル名が追記時の UTC 日付なので、昇順の先頭から開いて最初に読めた行で止める
    const dropped = new Map<string, number>();
    // 外した行（消した会話の exchange・墓標が名指しした行）の時刻を返さない: list / get と同じ絞りを通す
    const tombstoned = await this.#tombstoneSet();
    for (const file of await this.#files('asc')) {
      const raw = await readFile(join(this.#dir, file), 'utf8');
      const lines = raw.split('\n').filter((line) => line.length > 0);
      for (const line of lines) {
        const entry = parseLine(line, dropped);
        if (entry && !isHiddenJournalEntry(entry, tombstoned)) {
          noteDroppedJournalRowsSummary(dropped);
          return entry.at;
        }
      }
    }
    noteDroppedJournalRowsSummary(dropped);
    return null;
  }

  async clear(): Promise<number> {
    // `append()` と同じ `#chain` で直列化する: 消している最中に追記された日付ファイルを巻き込んで消さないため
    const run = this.#chain.then(async () => {
      const files = await this.#files('desc');
      let removed = 0;
      for (const file of files) {
        const raw = await readFile(join(this.#dir, file), 'utf8');
        removed += raw.split('\n').filter((line) => line.length > 0).length;
        await rm(join(this.#dir, file), { force: true });
      }
      return removed;
    });
    this.#chain = run.catch(() => undefined);
    const removed = await run;
    // 墓標も消えたので、集合も空へ戻す
    this.#tombstones = null;
    return removed;
  }

  #tombstoneSet(): Promise<JournalTombstones> {
    if (this.#tombstones === null) {
      const collecting = this.#collectTombstones();
      this.#tombstones = collecting;
      // 失敗を覚えない: 一時的な読み出しの失敗で、以降ずっと落ち続けないため
      collecting.catch(() => {
        if (this.#tombstones === collecting) this.#tombstones = null;
      });
    }
    return this.#tombstones;
  }

  async #collectTombstones(): Promise<JournalTombstones> {
    const found = emptyJournalTombstones();
    for (const file of await this.#files('asc')) {
      const raw = await readFile(join(this.#dir, file), 'utf8');
      for (const line of raw.split('\n')) {
        if (line.length === 0) continue;
        // `parseLine` を使わない: 読めない行の跡（初出の1行）がここでも出て、`list` / `get` が読むときの跡と二重になるため
        let parsed: ReturnType<typeof journalEntrySchema.safeParse>;
        try {
          parsed = journalEntrySchema.safeParse(JSON.parse(line));
        } catch {
          continue;
        }
        if (parsed.success && parsed.data.type === 'conversation_deleted') {
          addJournalTombstone(found, parsed.data);
        }
      }
    }
    return found;
  }

  #file(at: string): string {
    return join(this.#dir, `${at.slice(0, 10)}.jsonl`);
  }

  // `id` と `at` の両方が一致する行だけを錨と認める: `at` だけでは同一ミリ秒の同着を割れず、`id` だけではファイル名が `at` から決まる事実と揃わないため
  async #locateAnchor(
    after: {
      id: string;
      at: string;
    },
    dropped: Map<string, number>,
  ): Promise<{ file: string; index: number } | null> {
    const file = `${after.at.slice(0, 10)}.jsonl`;
    const raw = await readTextIfExists(join(this.#dir, file));
    if (raw === undefined) return null;
    const lines = raw.split('\n').filter((line) => line.length > 0);
    for (let i = 0; i < lines.length; i += 1) {
      const entry = parseLine(lines[i], dropped);
      if (entry !== null && entry.id === after.id && entry.at === after.at) {
        return { file, index: i };
      }
    }
    return null;
  }

  async #files(order: 'asc' | 'desc'): Promise<string[]> {
    try {
      const names = await readdir(this.#dir);
      const sorted = names.filter((name) => name.endsWith('.jsonl')).sort();
      return order === 'desc' ? sorted.reverse() : sorted;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw error;
    }
  }
}

function rawRowId(line: string | undefined): string | undefined {
  if (!line) return undefined;
  try {
    const raw: unknown = JSON.parse(line);
    if (typeof raw !== 'object' || raw === null) return undefined;
    const id = (raw as { id?: unknown }).id;
    return typeof id === 'string' ? id : undefined;
  } catch {
    return undefined;
  }
}

// 退役した日誌の種別。ファイルは書き換えない（読みで黙って飛ばす）ので、古い行は残り続ける。
// pg は migration で行ごと消したが、fs の日誌は日ごとのファイルに残っており、これが無いと読むたびに「飛ばした」の跡が出続ける。
const RETIRED_JOURNAL_TYPES: ReadonlySet<string> = new Set(['inbox_flow', 'worker_wait']);

// 飛ばした行は `dropped` へ残す: 「読めなかった」と「そんな行は無い」を跡なしで混ぜないため。退役した種別だけは跡も出さない
function parseLine(line: string | undefined, dropped: Map<string, number>): JournalEntry | null {
  if (!line) return null;
  const bytes = Buffer.byteLength(line, 'utf8');
  let raw: unknown;
  try {
    raw = JSON.parse(line);
  } catch {
    noteDroppedJournalRow(dropped, 'unparsable', undefined, bytes);
    return null;
  }
  const parsed = journalEntrySchema.safeParse(raw);
  if (parsed.success) return parsed.data;
  const type =
    typeof raw === 'object' && raw !== null ? (raw as { type?: unknown }).type : undefined;
  if (typeof type === 'string' && RETIRED_JOURNAL_TYPES.has(type)) return null;
  noteDroppedJournalRow(dropped, 'unknown-shape', journalRowType(raw), bytes);
  return null;
}

// 無いファイル・空のファイル・改行で終わるファイルは偽: 末尾の1バイトだけを読む（日誌のファイルは1日分で大きくなりうるため）
async function endsMidLine(file: string): Promise<boolean> {
  let handle;
  try {
    handle = await open(file, 'r');
  } catch {
    return false;
  }
  try {
    const { size } = await handle.stat();
    if (size === 0) return false;
    const last = Buffer.alloc(1);
    await handle.read(last, 0, 1, size - 1);
    return last[0] !== 0x0a;
  } finally {
    await handle.close();
  }
}
