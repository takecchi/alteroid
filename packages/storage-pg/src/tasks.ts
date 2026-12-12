import {
  addTaskRow,
  editTaskRow,
  extractRowField,
  hasNul,
  isTaskClosed,
  listTaskRows,
  moveTaskRow,
  prepareTask,
  setTaskRowKeep,
  setTaskRowStatus,
  taskSchema,
  taskStatusSchema,
  UnreadableTaskError,
  unreadableTaskSchema,
} from '@alteroid/core';
import type {
  EditTaskOptions,
  SetTaskStatusOptions,
  TaskEditPatch,
  TaskEditResult,
  Task,
  TaskAddResult,
  TaskList,
  TaskMoveResult,
  TaskPlacement,
  TaskRow,
  TaskSetKeepResult,
  TaskSetStatusResult,
  TaskStatus,
  TaskStore,
  UnreadableTask,
} from '@alteroid/core';
import { eq, or, sql } from 'drizzle-orm';
import type { SQL } from 'drizzle-orm';

import type { Db } from './db.js';
import { stripNulls } from './db.js';
import { tasks } from './schema.js';

// 全操作を1本の advisory lock で直列化する: 並びは行どうしの関係（隣の rank）で決まるので、行ロックでは足りない。
// 別々のデーモンが同じ表を触っても、2つの `add` が同じ隙間へ同じ rank を割り当てたり、振り直しが互いを踏んだりしない。
// 規模が小さい表（開いている task は人間が把握できる数）なので、表全体を直列化しても詰まらない。
const TASK_LOCK_NAMESPACE = 'alteroid.tasks';

// 閉じた行を読まない条件（#6965）。閉じた行は消えずに溜まるので、全行を読むと件数に比例して全操作と lock の時間が延びる。
// 閉じた状態の集合は SQL に書き写さず core の `isTaskClosed` から作る: 状態が増えたときに条件だけが古いまま残らないため。
// `coalesce` で欄が無い行を開いている側へ倒す: status の読めない行は閉じたとは言えず、読めない行として既定の一覧に出し続けるため。
const CLOSED_TASK_STATUSES = taskStatusSchema.options.filter(isTaskClosed);
const isOpenTaskRow = sql`coalesce(${tasks.task}->>'status', '') not in (${sql.join(
  CLOSED_TASK_STATUSES.map((status) => sql`${status}`),
  sql`, `,
)})`;

interface RawRow {
  id: string;
  rank: number;
  task: unknown;
}

interface Loaded {
  rows: TaskRow[];
  unreadable: (UnreadableTask & { id: string })[];
}

// 1行が読めなくても投げない: 一覧が丸ごと落ちるため
function split(raw: readonly RawRow[]): Loaded {
  const rows: TaskRow[] = [];
  const unreadable: Loaded['unreadable'] = [];
  for (const row of raw) {
    const parsed = taskSchema.safeParse(row.task);
    if (parsed.success) {
      rows.push({ rank: row.rank, task: parsed.data });
      continue;
    }
    // `createdAt` 以外を覗かない（`FsTaskStore` と同じ理由）
    const createdAt = extractRowField(row.task, 'createdAt');
    unreadable.push({
      id: row.id,
      createdAt:
        createdAt !== undefined && unreadableTaskSchema.shape.createdAt.safeParse(createdAt).success
          ? createdAt
          : undefined,
      reason: parsed.error.message,
    });
  }
  return { rows, unreadable };
}

function unreadableError(id: string, reason: string): UnreadableTaskError {
  return UnreadableTaskError.forRow({ id, reason });
}

/**
 * 規則は core の `task.ts` に1本だけあり、ここは「開いている行と対象の行を読む → core の関数で次の行を作る → 参照が変わった行だけ書く」を
 * advisory lock の中で行う。並びの規則を SQL に書き直さない（3実装が同じ観測結果になることを `task-store-contract.ts` が測る）。
 */
export class PgTaskStore implements TaskStore {
  readonly #db: Db;

  constructor(db: Db) {
    this.#db = db;
  }

  async list(options?: { includeClosed?: boolean }): Promise<TaskList> {
    const includeClosed = options?.includeClosed === true;
    const loaded = await this.#load(this.#db, includeClosed ? undefined : isOpenTaskRow);
    return {
      entries: listTaskRows(loaded.rows, includeClosed),
      unreadable: loaded.unreadable,
    };
  }

  async get(id: string): Promise<Task | null> {
    if (hasNul(id)) return null;
    const rows = await this.#db
      .select({ id: tasks.id, rank: tasks.rank, task: tasks.task })
      .from(tasks)
      .where(eq(tasks.id, id))
      .limit(1);
    const row = rows[0];
    if (row === undefined) return null;
    const loaded = split([row]);
    const found = loaded.rows[0];
    if (found !== undefined) return found.task;
    throw unreadableError(id, loaded.unreadable[0]?.reason ?? '');
  }

  async add(entry: Task, placement?: TaskPlacement): Promise<TaskAddResult> {
    const prepared = prepareTask(entry);
    return this.#mutate(prepared.id, (loaded) => {
      // 読めない行の id も「在った」とする（fs と同じ）
      if (loaded.unreadable.some((row) => row.id === prepared.id)) {
        return { rows: loaded.rows, result: { kind: 'existed' } };
      }
      return addTaskRow(loaded.rows, prepared, placement);
    });
  }

  async move(id: string, placement: TaskPlacement): Promise<TaskMoveResult> {
    if (hasNul(id)) return { kind: 'not-found' };
    return this.#mutate(id, (loaded) => {
      this.#throwIfUnreadable(loaded, id);
      return moveTaskRow(loaded.rows, id, placement);
    });
  }

  async setStatus(
    id: string,
    status: TaskStatus,
    options: SetTaskStatusOptions,
  ): Promise<TaskSetStatusResult> {
    if (hasNul(id)) return { kind: 'not-found' };
    return this.#mutate(id, (loaded) => {
      this.#throwIfUnreadable(loaded, id);
      return setTaskRowStatus(loaded.rows, id, status, options);
    });
  }

  async setKeep(id: string, keep: boolean): Promise<TaskSetKeepResult> {
    if (hasNul(id)) return { kind: 'not-found' };
    return this.#mutate(id, (loaded) => {
      this.#throwIfUnreadable(loaded, id);
      return setTaskRowKeep(loaded.rows, id, keep);
    });
  }

  async edit(id: string, patch: TaskEditPatch, options: EditTaskOptions): Promise<TaskEditResult> {
    if (hasNul(id)) return { kind: 'not-found' };
    return this.#mutate(id, (loaded) => {
      this.#throwIfUnreadable(loaded, id);
      return editTaskRow(loaded.rows, id, patch, options);
    });
  }

  async clear(): Promise<number> {
    const removed = await this.#db.delete(tasks).returning({ id: tasks.id });
    return removed.length;
  }

  // 条件は core の `isTaskOfConversation` と同じ。jsonb の欄をそのまま見る: 読めない形の行も同じ条件で消え、fs と答えが揃うため。
  // 他の書き込みと同じ advisory lock の中で消す: 並びを振り直す書き込みが、読んだ後に消えた行を upsert で書き戻さないため。
  async removeForConversation(conversationId: string): Promise<number> {
    if (hasNul(conversationId)) return 0;
    return this.#db.transaction(async (tx) => {
      await tx.execute(
        sql`select pg_advisory_xact_lock(hashtext(${TASK_LOCK_NAMESPACE}), hashtext('rows'))`,
      );
      const removed = await tx
        .delete(tasks)
        .where(
          sql`${tasks.task}->>'originConversationId' = ${conversationId} or (${tasks.task}->>'origin' in ('human', 'self') and ${tasks.task}->>'source' = ${conversationId})`,
        )
        .returning({ id: tasks.id });
      return removed.length;
    });
  }

  #throwIfUnreadable(loaded: Loaded, id: string): void {
    const broken = loaded.unreadable.find((row) => row.id === id);
    if (broken !== undefined) throw unreadableError(id, broken.reason);
  }

  async #load(reader: Pick<Db, 'select'>, where?: SQL): Promise<Loaded> {
    const query = reader.select({ id: tasks.id, rank: tasks.rank, task: tasks.task }).from(tasks);
    return split(await (where === undefined ? query : query.where(where)));
  }

  /**
   * 読むのは開いている行と、操作の対象の1行だけ（#6965）。core の行操作が閉じた行を見るのは対象そのものとしてだけで、
   * 並びの計算（`placeTask`）は開いている行しか見ない。⟹ 閉じた行を外しても、書く行も rank も全行を読んだときと同じになる。
   * 対象の行は閉じていても読む: reopen・閉じた件への `setKeep`・`move` / `edit` の `closed`・`add` の `existed` が要るため。
   */
  async #mutate<T>(
    targetId: string,
    run: (loaded: Loaded) => { rows: TaskRow[]; result: T },
  ): Promise<T> {
    return this.#db.transaction(async (tx) => {
      await tx.execute(
        sql`select pg_advisory_xact_lock(hashtext(${TASK_LOCK_NAMESPACE}), hashtext('rows'))`,
      );
      const loaded = await this.#load(tx, or(isOpenTaskRow, eq(tasks.id, targetId)));
      const { rows, result } = run(loaded);
      const before = new Map(loaded.rows.map((row) => [row.task.id, row]));
      // core の関数は変えていない行を同じ参照で返す。参照が違う行（新規・rank が動いた・状態が変わった）だけ書く
      for (const row of rows) {
        if (before.get(row.task.id) === row) continue;
        const value = stripNulls(row.task);
        await tx
          .insert(tasks)
          .values({ id: row.task.id, rank: row.rank, task: value })
          .onConflictDoUpdate({ target: tasks.id, set: { rank: row.rank, task: value } });
      }
      return result;
    });
  }
}
