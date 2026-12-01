import { randomUUID } from 'node:crypto';

import type { AgentInputImage, AgentUserInput } from './agent-session.js';

/** 外からの指示を渡してから、会話に載った印（`input_taken`）を待つ既定の期限。 */
export const UNTAKEN_INPUT_NOTICE_MS = 5 * 60_000;

export interface WatchUptake {
  /** 知らせの文面に載せる本文の抜粋（`excerptLine` 済み）。 */
  readonly excerpt: string;
}

export interface UntakenInput {
  readonly deliveredAt: Date;
  readonly excerpt: string;
}

interface WatchedInput {
  readonly excerpt: string;
  deliveredAt?: Date;
  timer?: NodeJS.Timeout;
}

/**
 * 担当へ渡した入力が、CLI の会話に載った印を受けたかを見張る。
 *
 * 印を出さない CLI（`replayObserved` が立たない）では何も出さない: 載らなかったのか印が無いだけなのか判定できず、偽の知らせになるため。
 * 見張りは CLI の作り直しでは解かない: 渡したのに載らずに CLI ごと消えた入力こそ、知らせる対象のため。
 */
export class RunnerInputReceipts {
  readonly #watched = new Map<string, WatchedInput>();
  #replayObserved = false;
  readonly #noticeMs: number;
  readonly #isStopped: () => boolean;
  readonly #onUntaken: (input: UntakenInput) => void;

  constructor(options: {
    noticeMs: number;
    isStopped: () => boolean;
    onUntaken: (input: UntakenInput) => void;
  }) {
    this.#noticeMs = options.noticeMs;
    this.#isStopped = options.isStopped;
    this.#onUntaken = options.onUntaken;
  }

  /** 積む入力すべてに id を付ける。`watchUptake` が付いた入力だけ見張る。 */
  stamp(
    text: string,
    images: readonly AgentInputImage[] | undefined,
    watchUptake: WatchUptake | undefined,
  ): AgentUserInput {
    const id = randomUUID();
    if (watchUptake !== undefined) this.#watched.set(id, { excerpt: watchUptake.excerpt });
    return images === undefined || images.length === 0 ? { text, id } : { text, images, id };
  }

  /** `#inputStream` が SDK へ渡す直前に呼ぶ。見張る入力ならここから期限を数える。 */
  delivered(input: AgentUserInput): void {
    const entry = input.id === undefined ? undefined : this.#watched.get(input.id);
    if (input.id === undefined || entry === undefined) return;
    const id = input.id;
    entry.deliveredAt = new Date();
    // unref する: 期限待ちのタイマーがプロセスの終了を引き留めないため
    entry.timer = setTimeout(() => this.#expire(id), this.#noticeMs);
    entry.timer.unref();
  }

  taken(id: string): void {
    this.#replayObserved = true;
    this.#release(id);
  }

  /** セッションの畳み（`stop` / `#finish`）で全部解く。 */
  clear(): void {
    for (const entry of this.#watched.values()) {
      if (entry.timer !== undefined) clearTimeout(entry.timer);
    }
    this.#watched.clear();
  }

  #release(id: string): void {
    const entry = this.#watched.get(id);
    if (entry === undefined) return;
    if (entry.timer !== undefined) clearTimeout(entry.timer);
    this.#watched.delete(id);
  }

  #expire(id: string): void {
    const entry = this.#watched.get(id);
    // 解くのは知らせる前: 後から印が来ても2度は出さないため
    this.#release(id);
    if (entry?.deliveredAt === undefined) return;
    if (!this.#replayObserved || this.#isStopped()) return;
    this.#onUntaken({ deliveredAt: entry.deliveredAt, excerpt: entry.excerpt });
  }
}
