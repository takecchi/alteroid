/**
 * 安全分類器（safeguards）に止められたターンの後、alteroid が自分で組む知らせ（synthetic）を担当へ入れずに持つ（#7064）。
 *
 * 止められたセッションは生きていて、作業者や背景処理も走り続ける。それらの知らせを入れると同じセッションに次のターンが起き、
 * SDK の案内どおりならそのターンも止められうる。クローンと人間には「同じセッションへ続きを頼まず、止めてから supersedes で
 * 後継を立てる」と案内している（#7061・#7063）が、alteroid が自分で入れる知らせはその案内を通らない。
 *
 * - 印は、止められたターンが終わったときに立てる。後のターンが止められずに終わったら下ろし、持っていた分を届ける
 * - 持つのは alteroid が自分で組む知らせだけ。クローン・人間の入力は持たない（判断はクローン。自動で止める・後継を立てる、はしない）
 * - 入力を入れていないのにターンが回った（CLI が背景処理の完了から自分で起こした）ことは、止める口が無いので観測だけする
 *
 * 持つ・下ろす・畳むのどれでも、何を何通持っていたかを note に残す: 黙って消えると、担当が起きない理由が誰にも見えないため。
 */

/** 持つ知らせの種類（note に種類ごとの通数で出す）。 */
export type RefusalHeldKind =
  'worker_stop' | 'background_output' | 'manager_notice' | 'cancelled_nudge' | 'reopened_nudge';

const KIND_LABELS: Record<RefusalHeldKind, string> = {
  worker_stop: '作業者が背景処理を残して畳んだ知らせ',
  background_output: '作業者が残した背景処理の完了',
  manager_notice: '確認待ちの peer・作業者の上限の知らせ',
  cancelled_nudge: '取り消された呼び出しの後の一言',
  reopened_nudge: '鍵の差し替えで開き直した後の一言',
};

/** ターンの終わりで分かったこと。`notes` は日誌へ出す文、`releasing` は報告を出した後に `release()` を呼ぶべきか。 */
export interface RefusalTurnEnded {
  readonly notes: readonly string[];
  readonly releasing: boolean;
}

export class RunnerRefusalHold {
  #holding = false;
  readonly #held: { kind: RefusalHeldKind; text: string }[] = [];
  /** 直前のターンの終わりから、担当へ入力が入ったか（alteroid の知らせ・クローンの言葉を問わない）。 */
  #inputSinceTurnEnded = false;

  /** 止められたターンの後で、まだ止められずに終わるターンが来ていないか。 */
  get holding(): boolean {
    return this.#holding;
  }

  /** 担当へ入力を入れた（`RunnerSession#push`）。 */
  noteInput(): void {
    this.#inputSinceTurnEnded = true;
  }

  /**
   * 知らせを持つなら持って、日誌へ出す文を返す。持たない（印が無い）なら `null`（呼び手はそのまま入れる）。
   */
  hold(kind: RefusalHeldKind, text: string): string | null {
    if (!this.#holding) return null;
    this.#held.push({ kind, text });
    return (
      `安全分類器に止められたセッションなので、${KIND_LABELS[kind]}を担当へ入れずに持った（#7064）。` +
      `いま持っている知らせ: ${this.#summary()}。止められずに終わるターンが来るまで、alteroid からは担当を起こさない` +
      '（クローン・人間が manager_send で続きを頼めば届く。manager_stop で止めれば、持っていた知らせは届けない）。'
    );
  }

  /**
   * ターンの終わり。止められたターンなら印を立てる。印がある間に止められずに終わったなら `releasing` を返す
   * （下ろすのは報告を出した後の `release()`: 報告の区切りで走る知らせも、それまでは持つため）。
   * 入力を入れていないのにターンが回ったなら、CLI が自分で起こしたターンとして note を足す。
   */
  noteTurnEnded(refused: boolean): RefusalTurnEnded {
    const wasHolding = this.#holding;
    const cliTurn = wasHolding && !this.#inputSinceTurnEnded;
    this.#inputSinceTurnEnded = false;
    const notes: string[] = [];
    if (cliTurn) {
      notes.push(
        '安全分類器に止められたセッションで、alteroid もクローンも入力を入れていないのに、CLI が自分でターンを回した' +
          '（背景処理の完了の知らせから CLI が起こしたと見られる。runner の判定であって確認ではない）。' +
          `このターンは${refused ? 'また安全分類器に止められた' : '止められずに終わった'}（#7064）。`,
      );
    }
    if (refused) {
      if (!wasHolding) {
        this.#holding = true;
        notes.push(
          'このターンは安全分類器に止められた。以後、alteroid が自分で組む知らせ（作業者・背景処理の完了など）は、' +
            '止められずに終わるターンが来るまで担当へ入れずに持つ（#7064）。クローン・人間の manager_send は今までどおり届く。',
        );
      }
      return { notes, releasing: false };
    }
    return { notes, releasing: wasHolding };
  }

  /** 印を下ろし、持っていた知らせを持った順に返す。`note` は日誌へ出す文。 */
  release(extraPeerNotices: number): { texts: string[]; note: string } {
    this.#holding = false;
    const summary = this.#summary(extraPeerNotices);
    const texts = this.#held.splice(0).map((item) => item.text);
    return {
      texts,
      note:
        '止められずに終わったターンが来たので、知らせを持つのをやめた（#7064）。' +
        (summary === 'なし'
          ? '持っていた知らせは無かった。'
          : `持っていた知らせを届けた（${String(texts.length)}通を1通にまとめて入れた）: ${summary}。`),
    };
  }

  /**
   * 畳むとき。持っていた知らせを届けずに捨て、日誌へ出す文を返す。印が無く、持っていた分も無ければ `null`。
   * peer の知らせは runner の溜め場に残してあり、畳みの既存の経路（預かり・閉じの集め）が運ぶので、数だけ添える。
   */
  drop(peerNoticesKept: number): string | null {
    if (!this.#holding && this.#held.length === 0) return null;
    this.#holding = false;
    const summary = this.#summary();
    this.#held.length = 0;
    return (
      '安全分類器に止められたまま畳まれた（#7064）。' +
      (summary === 'なし'
        ? '持っていた知らせは無かった。'
        : `持っていた知らせを担当へ届けずに捨てた: ${summary}。`) +
      (peerNoticesKept === 0
        ? ''
        : `背景の peer の知らせ ${String(peerNoticesKept)} 件は、今までどおり預かり・閉じの集めへ移す。`)
    );
  }

  #summary(peerNotices = 0): string {
    const counts = new Map<RefusalHeldKind, number>();
    for (const item of this.#held) counts.set(item.kind, (counts.get(item.kind) ?? 0) + 1);
    const parts = [...counts].map(([kind, count]) => `${KIND_LABELS[kind]} ${String(count)}通`);
    if (peerNotices > 0) parts.push(`背景の peer の知らせ ${String(peerNotices)} 件`);
    return parts.length === 0 ? 'なし' : parts.join('・');
  }
}
