import type { Query, SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';

import type { Turn } from './clone.js';
import { InputQueue } from './input-queue.js';

export class CloneSdkSession<Q extends { close(): void } = Query, I = SDKUserMessage> {
  #query: Q | null = null;
  #reader: Promise<void> | null = null;
  // .catch(...) まで含めた Promise を控える: 外すと pump が投げたとき、stop() が待つ前に unhandled rejection になるため
  #pumpLoop: Promise<void> | null = null;

  get query(): Q | null {
    return this.#query;
  }

  get reader(): Promise<void> | null {
    return this.#reader;
  }

  get pumpLoop(): Promise<void> | null {
    return this.#pumpLoop;
  }

  open(query: Q, reader: Promise<void>): void {
    this.#query = query;
    this.#reader = reader;
    this.#inputEndedForRecycle = false;
  }

  clearQuery(): void {
    this.#query = null;
    const waiters = this.#clearedWaiters.splice(0);
    for (const resolve of waiters) resolve();
  }

  /**
   * 作り直しのために入力を閉じた（`#inputStream` が境界で `return` した）セッション。`open()` で下ろす。
   * 立っている間に来たターンは、閉じたセッションのものではなく次のセッションのものである（境界は `turn === null` のときにしか閉じないため）。
   */
  #inputEndedForRecycle = false;

  get inputEndedForRecycle(): boolean {
    return this.#inputEndedForRecycle;
  }

  markInputEndedForRecycle(): void {
    this.#inputEndedForRecycle = true;
  }

  readonly #clearedWaiters: (() => void)[] = [];

  // `reader` を待たない: `#read` の `finally` は `clearQuery()` の後に退避（蒸留）を待つので、それまで次のターンを止めることになるため
  whenQueryCleared(): Promise<void> {
    if (this.#query === null) return Promise.resolve();
    return new Promise<void>((resolve) => {
      this.#clearedWaiters.push(resolve);
    });
  }

  closeQuery(): void {
    try {
      this.#query?.close();
    } catch {
      // 既に閉じている
    }
  }

  beginPumpLoop(promise: Promise<void>): void {
    this.#pumpLoop = promise;
  }

  #stopped = false;

  get stopped(): boolean {
    return this.#stopped;
  }

  markStopped(): void {
    this.#stopped = true;
  }

  #turn: Turn | null = null;

  get turn(): Turn | null {
    return this.#turn;
  }

  beginTurn(turn: Turn): void {
    this.#turn = turn;
  }

  // 回す印が立っていれば入力待ちの #inputStream を起こす: 起こさないと次の入力が届くまで古いトークンのまま走り続けるため
  finishTurn(): void {
    const turn = this.#turn;
    this.#turn = null;
    turn?.resolve();
    if (this.#recycleForToken || this.#recycleForContextWindow || this.#reopen !== null) {
      this.wakeInput();
    }
  }

  readonly #input = new InputQueue<I>(true);

  enqueueInput(message: I): void {
    this.#input.enqueue(message);
  }

  dequeueInput(): I | undefined {
    return this.#input.dequeue();
  }

  waitForInput(): Promise<void> {
    return this.#input.wait();
  }

  wakeInput(): void {
    this.#input.wake();
  }

  #recycleForToken = false;
  #recycleForContextWindow = false;

  /** 鍵の付け替えを最初に頼まれた時刻（ms）。頼まれていなければ `undefined`。 */
  #tokenRecycleRequestedAt: number | undefined;

  // 頼まれ直しで時刻を動かさない: 待ちの上限（`Clone#inputStream`）は最初に頼まれた時から数える。続けて回ると永久に延びるため
  requestTokenRecycle(now: number = Date.now()): void {
    this.#recycleForToken = true;
    this.#tokenRecycleRequestedAt ??= now;
  }

  get wantsTokenRecycle(): boolean {
    return this.#recycleForToken;
  }

  get tokenRecycleRequestedAt(): number | undefined {
    return this.#tokenRecycleRequestedAt;
  }

  takeTokenRecycle(): boolean {
    const wanted = this.#recycleForToken;
    this.#recycleForToken = false;
    this.#tokenRecycleRequestedAt = undefined;
    return wanted;
  }

  armContextWindowRecycle(): void {
    this.#recycleForContextWindow = true;
  }

  get wantsContextWindowRecycle(): boolean {
    return this.#recycleForContextWindow;
  }

  takeContextWindowRecycle(): boolean {
    const wanted = this.#recycleForContextWindow;
    this.#recycleForContextWindow = false;
    return wanted;
  }

  // 文脈窓の印と分ける: 人間の操作による開き直しは「蒸留するか」を運び、文脈窓の畳み（常に蒸留する）の挙動を変えないため
  #reopen: { distill: boolean } | null = null;

  armReopen(request: { distill: boolean }): void {
    this.#reopen = { distill: request.distill };
  }

  get wantsReopen(): boolean {
    return this.#reopen !== null;
  }

  takeReopen(): { distill: boolean } | null {
    const request = this.#reopen;
    this.#reopen = null;
    return request;
  }

  #resumedFrom: string | null = null;
  #sawInit = false;

  get resumedFrom(): string | null {
    return this.#resumedFrom;
  }

  get sawInit(): boolean {
    return this.#sawInit;
  }

  beginSession(resume: string | null): void {
    this.#resumedFrom = resume;
    this.#sawInit = false;
  }

  markSawInit(): void {
    this.#sawInit = true;
  }

  #sdkSessionId: string | null = null;

  get sdkSessionId(): string | null {
    return this.#sdkSessionId;
  }

  setSdkSessionId(id: string | null): void {
    this.#sdkSessionId = id;
  }

  // 観測のたびに読み直さない: 回した後に届いた前のセッションの観測が新しい身元を名乗り、世代の照合が素通しになるため
  #sessionTokenIdentity: { tokenId: string; generation: number } | undefined;

  get sessionTokenIdentity(): { tokenId: string; generation: number } | undefined {
    return this.#sessionTokenIdentity;
  }

  captureSessionTokenIdentity(identity: { tokenId: string; generation: number } | undefined): void {
    this.#sessionTokenIdentity = identity;
  }
}
