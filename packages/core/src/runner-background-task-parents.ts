/**
 * 背景処理の「task id → 起こした作業者の task id（`parentTaskId`）」の控えと、一度でも一覧に載った id の控え。
 *
 * 完了の知らせ（`task_notification`）には親が載らず、載る一覧（`background_tasks_changed`）は完了した子を
 * 外してから届くことがある。完了の時点で親を引けるよう、一覧に載っている間に控える。
 *
 * `RunnerSession` の私有欄にしない: 状態だけで `#emit` などに触れず、上限の作法（`recordCutOff` と同じ
 * delete → add）をここ1箇所に置くため。`RunnerCutOffWorkers` へ足さない: あちらは「打ち切った作業者」だけの器で、
 * 打ち切っていない作業者の子まで載せると名前と中身がずれる。
 * 一覧（`liveBackgroundTasks`）から引き直さない: 完了した子は一覧から外れていて、親が分からなくなるため。
 */
export class RunnerBackgroundTaskParents {
  readonly #parents = new Map<string, string>();

  readonly #everListed = new Set<string>();

  /** 一覧の1回分を控える。`parentTaskId` を持たない（担当自身が起こした）要素の親は控えない。 */
  noteLiveSet(tasks: readonly { id: string; parentTaskId?: string }[]): void {
    for (const task of tasks) {
      this.#everListed.delete(task.id);
      this.#everListed.add(task.id);
      if (task.parentTaskId === undefined) continue;
      this.#parents.delete(task.id);
      this.#parents.set(task.id, task.parentTaskId);
    }
    trim(this.#parents);
    trim(this.#everListed);
  }

  /** 控えが無ければ `undefined`（担当自身の背景処理・控えより前のもの・上限で溢れたもの）。 */
  parentOf(taskId: string): string | undefined {
    return this.#parents.get(taskId);
  }

  /**
   * 一度でも一覧に載った id か（外れた後も残す）。前景の（同期の）作業者は背景へ回されるまで一覧に載らないので、
   * 一度も載っていない親は「終わった」のではなく、まだ前景で生きている作業者でありうる。
   * 「一覧に居ない」を「終わった」と読まないための印。
   */
  wasListed(taskId: string): boolean {
    return this.#everListed.has(taskId);
  }
}

export const BACKGROUND_TASK_PARENTS_LIMIT = 500;

function trim(collection: Map<string, string> | Set<string>): void {
  while (collection.size > BACKGROUND_TASK_PARENTS_LIMIT) {
    const oldest = collection.keys().next().value;
    if (oldest === undefined) break;
    collection.delete(oldest);
  }
}
