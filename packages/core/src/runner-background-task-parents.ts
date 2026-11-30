/**
 * 背景処理の「task id → 起こした作業者の task id（`parentTaskId`）」の控え。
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

  /** 一覧の1回分を控える。`parentTaskId` を持たない（担当自身が起こした）要素は控えない。 */
  noteLiveSet(tasks: readonly { id: string; parentTaskId?: string }[]): void {
    for (const task of tasks) {
      if (task.parentTaskId === undefined) continue;
      this.#parents.delete(task.id);
      this.#parents.set(task.id, task.parentTaskId);
    }
    while (this.#parents.size > BACKGROUND_TASK_PARENTS_LIMIT) {
      const oldest = this.#parents.keys().next().value;
      if (oldest === undefined) break;
      this.#parents.delete(oldest);
    }
  }

  /** 控えが無ければ `undefined`（担当自身の背景処理・控えより前のもの・上限で溢れたもの）。 */
  parentOf(taskId: string): string | undefined {
    return this.#parents.get(taskId);
  }
}

export const BACKGROUND_TASK_PARENTS_LIMIT = 500;
