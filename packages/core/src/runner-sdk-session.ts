import type { AgentLiveBackgroundTask } from './agent-events.js';
import type { AgentManagerSession, AgentUserInput } from './agent-session.js';
import { InputQueue } from './input-queue.js';
import { RunnerBackgroundWaiters } from './runner-background-waiters.js';
import { type RunnerLease } from './runner-protocol.js';
import type { JobStatus } from './schema.js';

export class RunnerSdkSession {
  #query: AgentManagerSession | null = null;
  #reader: Promise<void> | null = null;
  /**
   * resume に失敗して新しいセッションを開くと、前の `#inputStream` がまだ
   * 入力を待っている。世代を進めて畳まないと、新しいセッション宛の指示を
   * 死んだストリームが横取りする。
   */
  #generation = 0;

  get query(): AgentManagerSession | null {
    return this.#query;
  }

  get reader(): Promise<void> | null {
    return this.#reader;
  }

  get generation(): number {
    return this.#generation;
  }

  open(query: AgentManagerSession, reader: Promise<void>): void {
    this.#query = query;
    this.#reader = reader;
  }

  /** `#query` / `#reader` は null に戻さない（畳んだ後は破棄するだけで作り直さない）。 */
  #openInputGate: (() => void) | undefined;

  /**
   * 最初の入力を CLI へ流す前の関門を張る（開くときに置く規則が在る回だけ。規則の置き直しが済むか失敗が決まるまで入力を止める）。
   * 前の関門が残っていれば開けてから張る。返した Promise は `openInputGate` で解ける。
   * 関門は、閉じ（`closeQuery`）・停止（`markStopped`）・畳み直し（`teardownForRecreate`）でも開く: 入力の流れを永久に止めないため。
   */
  armInputGate(): Promise<void> {
    this.openInputGate();
    return new Promise<void>((resolve) => {
      this.#openInputGate = resolve;
    });
  }

  openInputGate(): void {
    const open = this.#openInputGate;
    this.#openInputGate = undefined;
    open?.();
  }

  closeQuery(): void {
    this.openInputGate();
    try {
      this.#query?.close();
    } catch {
      // 既に閉じている
    }
  }

  teardownForRecreate(): void {
    this.#generation += 1;
    this.#backgroundWaiters.releaseAll();
    this.closeQuery();
    this.#query = null;
    this.#reader = null;
  }

  #stopped = false;
  #status: JobStatus = 'running';

  get stopped(): boolean {
    return this.#stopped;
  }

  markStopped(): void {
    this.#stopped = true;
    this.openInputGate();
    this.#backgroundWaiters.releaseAll();
  }

  get status(): JobStatus {
    return this.#status;
  }

  // `done` に入った時刻。`done` のまま書き直しても動かさない: 手が空いてからの長さ（`RunnerSession#releaseCliIfIdle`）を測るため
  #doneSince: number | undefined;

  get doneSince(): number | undefined {
    return this.#doneSince;
  }

  setStatus(status: JobStatus): void {
    if (status !== 'done') this.#doneSince = undefined;
    else if (this.#status !== 'done' || this.#doneSince === undefined) this.#doneSince = Date.now();
    this.#status = status;
  }

  #transcriptPath: string | undefined;

  get transcriptPath(): string | undefined {
    return this.#transcriptPath;
  }

  setTranscriptPath(path: string): void {
    this.#transcriptPath = path;
  }

  /**
   * REPLACE 意味論: 届いた `tasks` で丸ごと入れ替える。差分計算しない
   * （取りこぼした終了通知で古い「実行中」表示が居座らないため）。
   */
  #liveBackgroundTasks: readonly AgentLiveBackgroundTask[] = [];

  get liveBackgroundTasks(): readonly AgentLiveBackgroundTask[] {
    return this.#liveBackgroundTasks;
  }

  resetLiveBackgroundTasks(): void {
    this.#liveBackgroundTasks = [];
  }

  replaceLiveBackgroundTasks(tasks: readonly AgentLiveBackgroundTask[]): void {
    this.#liveBackgroundTasks = tasks;
    this.#backgroundWaiters.recheck();
  }

  /**
   * セッションの寿命に結ぶ: `markStopped` / `teardownForRecreate` で待っている者を全員解く
   * （解かれた側は起こし直さずに返す）。
   */
  readonly #backgroundWaiters = new RunnerBackgroundWaiters();

  get backgroundWaiters(): RunnerBackgroundWaiters {
    return this.#backgroundWaiters;
  }

  /** 計器であって何も分岐させない。`dropped-record.ts` が生の Map を直接読み書きする。 */
  readonly #unclassifiedFailures = new Map<string, number>();

  get unclassifiedFailures(): Map<string, number> {
    return this.#unclassifiedFailures;
  }

  #leaseTtlMs: number | undefined;

  get leaseTtlMs(): number | undefined {
    return this.#leaseTtlMs;
  }

  /** 世代（fence）は比べない: 比べるのは Host の1か所だけ（#5514）。ここは自己失効が読む ttl を受け取るだけ。 */
  acceptLease(lease: RunnerLease | undefined): void {
    if (lease === undefined) return;
    this.#leaseTtlMs = lease.ttlMs;
  }

  /**
   * 印だけを持ち、立てた時点ではセッションに触らない: 触ると走っていたターンを
   * 殺すか失敗として報告することになる。境界条件が真になるまで下ろさない。
   */
  #recycleForToken = false;

  /**
   * `#recycleForToken`（畳みたい意図）とは別物。`#read` は `for await` の正常終了が
   * 「自分から閉じた」のか「SDK が自分の理由で閉じた」のかを、この印だけで判定する
   * （観測上は同じ形で、開き直してよいのは前者だけ）。
   */
  #endedInputForTokenRotation = false;

  /**
   * `#recycleForToken` のうち、Claude の鍵（プールが持つ資格）の指紋が変わった回だけに立つ印（#5021）。
   * `#recycleForToken` だけで「回転前の鍵で走っている」と言わない: `GH_TOKEN` の差し替えや peer の開閉でも立ち、そのときは鍵は同じため。
   */
  #onPreRotationClaudeKey = false;

  requestTokenRecycle(claudeKeyChanged = false): void {
    this.#recycleForToken = true;
    if (claudeKeyChanged) this.#onPreRotationClaudeKey = true;
  }

  get wantsTokenRecycle(): boolean {
    return this.#recycleForToken;
  }

  get onPreRotationClaudeKey(): boolean {
    return this.#onPreRotationClaudeKey;
  }

  /** 新しい CLI プロセスを起こす時点で下ろす: 起こすのはもう新しい env のもとのため（境界での開き直し以外の経路でも下ろす）。 */
  clearPreRotationClaudeKey(): void {
    this.#onPreRotationClaudeKey = false;
  }

  consumeTokenRecycleAtBoundary(): void {
    this.#recycleForToken = false;
    this.#endedInputForTokenRotation = true;
  }

  takeEndedForTokenRotation(): boolean {
    const ended = this.#endedInputForTokenRotation;
    this.#endedInputForTokenRotation = false;
    return ended;
  }

  /** `#endedInputForTokenRotation` と同じ役割の、手が空いた CLI を畳んだ回の印。開き直しは次の入力まで遅らせるので印を分ける。 */
  #endedInputForIdleRelease = false;

  markEndedForIdleRelease(): void {
    this.#endedInputForIdleRelease = true;
  }

  takeEndedForIdleRelease(): boolean {
    const ended = this.#endedInputForIdleRelease;
    this.#endedInputForIdleRelease = false;
    return ended;
  }

  /**
   * runner が自分からこの CLI の入力を閉じた後（`#read` が印を取るまで）なら、その理由。印を下ろさずに読む。
   * 閉じた後も CLI は走りかけのターンを最後まで回し、その間の道具の呼び出しはフックを問い合わせられずに取り消されるので、
   * 取り消しの記録（`ProviderCancelledCalls`）が出所の材料に読む。`wantsTokenRecycle` は閉じた時点で下りるので代わりにならない。
   */
  get inputClosedFor(): 'token-rotation' | 'idle-release' | undefined {
    if (this.#endedInputForTokenRotation) return 'token-rotation';
    if (this.#endedInputForIdleRelease) return 'idle-release';
    return undefined;
  }

  readonly #input = new InputQueue<AgentUserInput>();

  enqueueInput(message: AgentUserInput): void {
    this.#input.enqueue(message);
  }

  dequeueInput(): AgentUserInput | undefined {
    return this.#input.dequeue();
  }

  drainInput(): AgentUserInput[] {
    return this.#input.drain();
  }

  waitForInput(): Promise<void> {
    return this.#input.wait();
  }

  wakeInput(): void {
    this.#input.wake();
  }

  /**
   * `stop()` と `#finish()` のどちらの畳みでも、`stop()` が戻ったら畳み終わっている
   * 約束を保つために、走っている畳みの Promise を控える。
   */
  #closing: Promise<void> | null = null;

  get closing(): Promise<void> | null {
    return this.#closing;
  }

  async trackClosing(run: () => Promise<void>): Promise<void> {
    const promise = run();
    this.#closing = promise;
    try {
      await promise;
    } finally {
      // 自分が控えた Promise のときだけ消す: 後から始まった畳みの `#closing` を消さないため。
      if (this.#closing === promise) this.#closing = null;
    }
  }
}
