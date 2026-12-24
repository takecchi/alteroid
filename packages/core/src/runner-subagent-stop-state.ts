// 経緯（#7035）: かつてはここに、作業者を背景処理の完了まで待たせる起こし直しの通算（`recordSubagentWakeup`）・
// 上限到達の note の間引き（`recordSubagentLimitReachedNote`）・待ちの上限（`SUBAGENT_BACKGROUND_WAIT_MS` = 30分）も在った。
// 待たせるのをやめたので外した。残るのは背景処理の所有者の表と、観測の「1回だけ出す」印。
export class RunnerSubagentStopState {
  /**
   * 値は作業者の `agent_id`。マネージャー自身が起こしたものは空文字 `''` にする:
   * 「マネージャーのものだった」と「表に無い」を混ぜると、経路が壊れて表が空になった
   * 状態が「全部マネージャーのものだった」に化ける。
   */
  #backgroundTaskOwners = new Map<string, string>();

  /**
   * `#backgroundTaskOwners` と同じ呼び出しで控え、別の枝刈りにはしない（所有者を引けない
   * id にだけ command が残っても使い道が無い）。`tool_input.command` が読めたときだけ控え、
   * 「取れなかった」を空文字と混ぜない。
   */
  #backgroundTaskCommands = new Map<string, string>();

  /** 1セッションに1回だけ出す: 毎回出すと壊れていることの通知が雑音になる。 */
  #ownerLookupFailureNoted = false;

  /** 1セッションに1回だけ出す: 毎回出すと、作業者が畳むたびに1行増えて雑音になる。 */
  #settledOnlyNoted = false;

  /** 観測専用で、何の判定にも使わない。 */
  #stopFirings = 0;

  /**
   * 1セッションに1回だけ出す: マネージャーのターンが閉じるたびに来るので、毎回出すと
   * 日誌がターン数ぶんの同じ行で埋まる。2回目以降の「0件で閉じた」回は残らないので、
   * 在り高が最後まで 0 のセッションでは発火回数を言えない。
   */
  #stopIdleNoted = false;

  setBackgroundTaskOwner(taskId: string, owner: string, command?: string): void {
    this.#backgroundTaskOwners.set(taskId, owner);
    // 読めなかったときに、既に控えている値を空文字や `undefined` で上書きしない。
    if (typeof command === 'string') this.#backgroundTaskCommands.set(taskId, command);
    while (this.#backgroundTaskOwners.size > BACKGROUND_TASK_OWNER_LIMIT) {
      const oldest = this.#backgroundTaskOwners.keys().next();
      if (oldest.done === true) break;
      this.#backgroundTaskOwners.delete(oldest.value);
      this.#backgroundTaskCommands.delete(oldest.value);
    }
  }

  backgroundTaskOwner(taskId: string): string | undefined {
    return this.#backgroundTaskOwners.get(taskId);
  }

  backgroundTaskCommand(taskId: string): string | undefined {
    return this.#backgroundTaskCommands.get(taskId);
  }

  hasBackgroundTaskOwner(taskId: string): boolean {
    return this.#backgroundTaskOwners.has(taskId);
  }

  get ownerLookupFailureNoted(): boolean {
    return this.#ownerLookupFailureNoted;
  }

  markOwnerLookupFailureNoted(): void {
    this.#ownerLookupFailureNoted = true;
  }

  get settledOnlyNoted(): boolean {
    return this.#settledOnlyNoted;
  }

  markSettledOnlyNoted(): void {
    this.#settledOnlyNoted = true;
  }

  /** 呼び出し側のどの分岐を通っても通算が進むよう、最初に呼ぶ。加算後の値を返す。 */
  incrementStopFirings(): number {
    this.#stopFirings += 1;
    return this.#stopFirings;
  }

  get stopFirings(): number {
    return this.#stopFirings;
  }

  get stopIdleNoted(): boolean {
    return this.#stopIdleNoted;
  }

  markStopIdleNoted(): void {
    this.#stopIdleNoted = true;
  }
}

/**
 * 超えたら古い側（`Map` の挿入順）から捨てる。引くのは登録の直後の `SubagentStop` / `Stop`
 * なので、新しい側を落とすと、いま畳もうとしている作業者の分がまず消える。
 */
export const BACKGROUND_TASK_OWNER_LIMIT = 500;
