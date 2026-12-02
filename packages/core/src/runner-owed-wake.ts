/**
 * 背景処理の完了で CLI が起こすはずのターン（「借り」）を、まだ回していないかを数え、CLI のターンが開いているかを持つ。
 *
 * 担当のターンの外で背景処理（作業者・背景の Bash）が終わると、続きのターンは alteroid ではなく CLI が自分で起こす
 * （`RunnerSession#push` の doc。alteroid が起こすと二重に回る）。runner が CLI の入力を閉じる経路（鍵・環境変数の差し替えの
 * 畳み直し `#reopenForTokenRotation` と、手の空いた CLI の畳み `RunnerSession#releaseCliIfIdle`）は、どちらもこのターンの前後で
 * 入力を閉じうる:
 * - 起こす直前に閉じると、知らせは閉じた古いプロセスに残ったまま、開き直したセッションには二度と届かない。
 * - 起こしたターンの途中に閉じると、本体はそのターンを最後まで回すが、以後の道具の呼び出しは PreToolUse のフックを runner へ
 *   問い合わせられず、ターンを止めないまま1件ずつ "The user doesn't want to take this action right now…" で取り消される
 *   （`claude-provider.ts` の `CLAUDE_CANCELLED_TOOL_RESULT_TEXT`）。担当はそれを利用者の拒否と読んで止まる。
 * だから入力を閉じる側は、借りとターンの開きをここで1か所から読み、その間は閉じない（`blocksInputClose`）。
 * 猶予が過ぎて閉じた畳み直しは、残った借りを読んで新しいセッションへ一言入れて起こす（`takeOwed`）。
 *
 * 状態（`status`）で判定しない: `running` へ戻すのは `push()` と確認への答えだけで、CLI が自分で始めたターンの間も `done` のまま
 * だから。代わりに「借りが生じた後に始まったターンが終わったか」を、出来事の順番（`#seq`）で比べる。
 */
export class RunnerOwedWake {
  readonly #now: () => number;
  #seq = 0;
  #turnOpen = false;
  #turnStartedAt = 0;
  /** 借りが最初に生じた順番。借りが無ければ `undefined`。 */
  #owedSince: number | undefined;
  /** 借りが最初に生じた時刻（ms）。 */
  #owedAt = 0;
  /** 直前のターンが終わった時刻（ms）。 */
  #turnEndedAt = 0;
  /** 借りの元になった背景処理（id → 種類）。挿入順を保つ。 */
  readonly #owed = new Map<string, string>();
  /** 直前の `background_tasks_changed` で載っていた背景処理（id → 種類）。 */
  #lastLive = new Map<string, string>();

  constructor(now: () => number = Date.now) {
    this.#now = now;
  }

  /**
   * CLI の入力を閉じる（手の空いた CLI の畳み・鍵の付け替えの畳み直し）のを今は控えるべきか。
   * `status` は CLI が自分で始めたターンの間も `done` のままなので、`done` だけで閉じると、背景処理の完了で CLI が起こしたターンの
   * 途中（以後の呼び出しが、フックに問い合わせられず1件ずつ取り消される。ターンの中断ではない）か、起こす直前（知らせが閉じた
   * プロセスに残ったまま失われる）で入力を閉じてしまう。
   *
   * 借りは `graceMs` の間だけ控える: 走っている途中に届いた知らせはそのターンの中で読まれて次のターンが来ないことがあり、
   * 借りが返らないまま残るため（控え続けると、その担当の CLI は二度と畳めず、鍵も古いまま残る）。数え始めは借りが生じた時刻と直前のターンの
   * 終わりの遅い方: ターンの途中で生じた借りは、そのターンが終わってから CLI が次のターンを起こすため。
   * `graceMs` の間 CLI がターンを起こさなかったなら、その知らせはもう読まれている（CLI は生きていたので、閉じて失った知らせではない）。
   * ターンの開きには猶予を付けない: ターンは `turn_ended` か CLI のプロセスの終わり（`noteProcessEnded`）で閉じ、閉じるまで待てば足りるため。
   * 生きたまま `result` を出さない CLI では閉じない（#6919。上限の時間で外す案Bは、実例が見えてから決める）。
   */
  blocksInputClose(graceMs: number): boolean {
    return this.#turnOpen || this.owedGraceLeftMs(graceMs) > 0;
  }

  /**
   * 借りのために控えている残りの長さ（ms）。借りが無い・猶予が過ぎたなら 0。
   * 閉じるのを待っている側は、ほかに起こす出来事が無くても、この長さの後に判定し直す（借りの猶予が過ぎたことは出来事にならないため）。
   */
  owedGraceLeftMs(graceMs: number): number {
    if (this.#owedSince === undefined) return 0;
    return Math.max(0, Math.max(this.#owedAt, this.#turnEndedAt) + graceMs - this.#now());
  }

  /**
   * ターンが動いている合図（ターンの頭の `init`・本体の発言）。閉じていたターンを開く。
   * 本体の発言でも開く: `init` がターンごとに来るのは SDK の doc の言い分で（"normally ahead of every other message of that turn"）、
   * 来なかった版でも「ターンが始まった」を取りこぼさないため。
   */
  noteTurnActivity(): void {
    if (this.#turnOpen) return;
    this.#turnOpen = true;
    this.#turnStartedAt = ++this.#seq;
  }

  /**
   * ターンの終わり。借りが生じた後に始まったターンが終われば、借りは返った（CLI が完了の知らせを読んだ）。
   * 借りより前に始まったターンの終わりでは返さない: 走っている途中に届いた知らせは、次のターンへ回されうるため。
   */
  noteTurnEnded(): void {
    const startedAfterOwed =
      this.#turnOpen && this.#owedSince !== undefined && this.#turnStartedAt > this.#owedSince;
    this.#turnOpen = false;
    this.#turnEndedAt = this.#now();
    if (startedAfterOwed) this.#clear();
  }

  /**
   * 背景処理の一覧（REPLACE 意味論）。前回載っていて今回消えたもの（完了・打ち切り）を借りに数える。
   * 増えた側は数えない: 起こしたのは担当自身で、CLI が起こすターンの理由にはならないため。
   */
  noteLiveSet(tasks: readonly { id: string; taskType: string }[]): void {
    const next = new Map(tasks.map((task) => [task.id, task.taskType] as const));
    for (const [id, taskType] of this.#lastLive) {
      if (!next.has(id)) this.#owe(id, taskType);
    }
    this.#lastLive = next;
  }

  /**
   * 完了の知らせ（`task_notification`）。一覧から消えるより前に届くことがあるので、ここでも借りに数える。
   * 一覧に載ったことのない id は数えない: 背景へ回していない（前景の）作業者の完了まで借りに数え、何も抱えていない担当を起こすため。
   */
  noteTaskFinished(taskId: string): void {
    const taskType = this.#lastLive.get(taskId);
    if (taskType !== undefined) this.#owe(taskId, taskType);
  }

  /**
   * CLI のプロセスが終わった（`turn_ended` を出さずに落ちた・閉じた回を含む）。ターンはプロセスの中にしか無いので、開きを外す（#6919 の案A）。
   * 借りは消さない: 開き直した先への一言（`takeOwed`）の材料で、猶予の数え方も変えない。
   * runner・クローンの入力を閉じる判定は、これが無くても止まらない: 落ちたプロセスの開きは、次のプロセスのターンの終わりで外れ、
   * 次のプロセスを開くのは入力を積んだ回（`status` が `running`・`turn !== null`）か、開きが無い回だけのため。
   * 効くのは開きを外へ出す所（`RunnerManagerState.cliTurnOpen`。#6918）で、外さないと、死んだプロセスのターンが走っているとデーモンに言い続ける。
   */
  noteProcessEnded(): void {
    this.#turnOpen = false;
  }

  /**
   * 直前の一覧に載っていた背景処理の数。クローンが入力を閉じる判定に使う（runner は `RunnerSdkSession#liveBackgroundTasks` を見る）。
   * 生きている間に閉じると、その完了の知らせは閉じたプロセスに残ったまま開き直したセッションへは届かず、借りもまだ生じていないので一言も入らない。
   */
  get liveCount(): number {
    return this.#lastLive.size;
  }

  /** CLI のプロセスが（再）起動した: 一覧は空から数え直す（`SDKBackgroundTasksChangedMessage` の doc）。借りは消さない。 */
  resetLiveSet(): void {
    this.#lastLive = new Map();
  }

  /** 返っていない借りを取り出して空にする。借りが無ければ空の配列。 */
  takeOwed(): { id: string; taskType: string }[] {
    if (this.#owedSince === undefined) return [];
    const owed = [...this.#owed].map(([id, taskType]) => ({ id, taskType }));
    this.#clear();
    return owed;
  }

  #owe(id: string, taskType: string): void {
    if (this.#owedSince === undefined) {
      this.#owedSince = ++this.#seq;
      this.#owedAt = this.#now();
    }
    this.#owed.set(id, taskType);
  }

  #clear(): void {
    this.#owedSince = undefined;
    this.#owed.clear();
  }
}

/**
 * 畳み直しで消えた完了の知らせの代わりに、新しいセッションへ入れる一言。
 * 「要るなら確かめよ」と任意の言い方にしない: 担当は完了の知らせを待ってターンを閉じており、任意に読むと「待つだけ」へ戻るため（#4902 と同じ形）。
 */
export function owedWakeReopenedNudge(
  owed: readonly { id: string; taskType: string; command?: string; outputFile: string | null }[],
): string {
  const lines = owed.map(
    (task) =>
      `- id=${task.id} 種類=${task.taskType}` +
      (task.command === undefined ? '' : ` command=${task.command}`) +
      ` 出力: ${task.outputFile ?? '取れなかった（完了の知らせを受け取っていないか、output_file が無い）'}`,
  );
  return [
    '（alteroid より: 背景処理が終わった直後に、鍵・環境変数の差し替えのためセッションを畳んで開き直した（会話は続いている）。' +
      '完了の知らせは畳んだ前のプロセスに届いたまま、このセッションには届かない。待っていても来ない。',
    '終わった背景処理:',
    ...lines,
    '待たずに、いま結果（作業者の報告・出力のファイル・CI などの状態）を自分で確かめ、続きを進めよ。' +
      'もう終わっていたなら、そう報告して終えること）',
  ].join('\n');
}
