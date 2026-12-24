/**
 * `RunnerSession` へ戻さない: ここは `#emit` に触れない純粋な状態の器にしてある。
 *
 * 経緯（#7035）: かつては「背景処理の待ちの上限（30分）で打ち切った作業者」を消費する欄（`consumeCutOff`）と、
 * 次の道具の結果へ注記を相乗りさせるための待ち行列（`recordPendingNotification`・`drainPendingNotifications`）、
 * 打ち切った背景処理の一覧（`cutOffTasks`）も持っていた。作業者を待たせるのをやめ、注記は入力の流れでの知らせに替えたので外した。
 * 残るのは「畳んだ後も背景処理が走っている作業者」の台帳と、後で終わった背景処理の完了の待ち行列。
 */
export class RunnerCutOffWorkers {
  /** 消費しない。畳んだ後に届く背景処理の完了を、その作業者に結ぶために残す。 */
  readonly #cutOffAgentIds = new Set<string>();

  readonly #pendingBackgroundTaskOutputs: PendingBackgroundTaskOutput[] = [];

  recordCutOff(agentId: string): void {
    // delete してから add する: Set は add だけでは既存の鍵の挿入順を動かさない。
    this.#cutOffAgentIds.delete(agentId);
    this.#cutOffAgentIds.add(agentId);
    while (this.#cutOffAgentIds.size > CUT_OFF_AGENT_TASKS_LIMIT) {
      const oldest = this.#cutOffAgentIds.values().next().value;
      if (oldest === undefined) break;
      this.#cutOffAgentIds.delete(oldest);
    }
  }

  isCutOff(agentId: string): boolean {
    return this.#cutOffAgentIds.has(agentId);
  }

  recordPendingBackgroundTaskOutput(item: PendingBackgroundTaskOutput): void {
    this.#pendingBackgroundTaskOutputs.push(item);
    while (this.#pendingBackgroundTaskOutputs.length > PENDING_BACKGROUND_TASK_OUTPUT_LIMIT) {
      this.#pendingBackgroundTaskOutputs.shift();
    }
  }

  drainPendingBackgroundTaskOutputs(): PendingBackgroundTaskOutput[] {
    if (this.#pendingBackgroundTaskOutputs.length === 0) return [];
    const items = [...this.#pendingBackgroundTaskOutputs];
    this.#pendingBackgroundTaskOutputs.length = 0;
    return items;
  }
}

export const CUT_OFF_AGENT_TASKS_LIMIT = 500;

export const PENDING_BACKGROUND_TASK_OUTPUT_LIMIT = 500;

export interface PendingBackgroundTaskOutput {
  readonly agentId: string;
  readonly taskId: string;
  readonly command?: string;
  /**
   * 積んだ理由。無ければ畳んだ作業者が残した背景処理の分（#1554）。`worker_finished` は、起こした作業者が普通に終わっていて
   * 完了の知らせを受け取る者が居ない分（担当の待ちから外した子）。
   * 必須にしない: 既存の呼び出しと文面を1文字も変えないため。
   */
  readonly reason?: 'worker_finished';
  /** 読めなかったときは `null`。作り物のパスを主張しない。 */
  readonly outputFile: string | null;
}
