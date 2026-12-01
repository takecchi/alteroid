import { HEARTBEAT_LOST_MS, reasonOf, type Job } from '@alteroid/core';

import { decideRunnerSwapNotice } from './runner-swap-notice.js';

// 器が一斉に作り直されると `onLost` が1台ごとに来て、クローンの受信箱へ1台1通届く（実測: 約20秒で8通）。
// クローンへの知らせだけをここで1通へ合流する。stderr の1行・移送・日誌は1台ずつその場で行い、ここへは通さない（遅らせると移送が遅れるため）。

/** 窓を「器が名乗らなくなるまでの時間」（core の `HEARTBEAT_LOST_MS`）に揃える。写さずに読む: ずれたら片方だけ直る形を作らないため */
export const RUNNER_LOST_COALESCE_MS = HEARTBEAT_LOST_MS;

interface RunnerLostEntry {
  readonly label: string;
  readonly runnerId?: string | undefined;
  /** 秘匿済みの理由。 */
  readonly reason: string;
}

// 移す時機は `lease.ts` の `judgeLease`（`holderSeenAt`。#4454）に合わせて言う: 貸し出しのある委譲は、器が最後に名乗ってから期限が切れるまで移さず、
// 名乗り直せば移送の挑み直しがその器の委譲を飛ばす（`ManagerPool#shouldRelocateFrom`）。「移送を試みる」とだけ言うと、名乗り直した後も移ったかのように読める。
const NOTICE_TAIL =
  '新しい委譲の宛先からは外します。そこで走っていた委譲は、貸し出しの期限' +
  '（既定では、この器が最後に名乗ってから10分30秒）が切れてから別の器へ移し、' +
  'それまでに名乗り直せば移しません（貸し出しを持たない委譲は、すぐに移します）';

const nameOf = (entry: RunnerLostEntry): string =>
  entry.runnerId === undefined ? entry.label : entry.runnerId;

const fullNameOf = (entry: RunnerLostEntry): string =>
  entry.runnerId === undefined ? entry.label : `${entry.runnerId}（${entry.label}）`;

/** 1台ぶんの文面。stderr の1行にも使う。 */
export function describeRunnerLost(entry: RunnerLostEntry): string {
  return (
    `runner (${entry.label}${entry.runnerId === undefined ? '' : ` / ${entry.runnerId}`}) が` +
    `名乗らなくなりました。${NOTICE_TAIL}: ${entry.reason}`
  );
}

/** 窓の中の台をクローンへ送る1通にする。1台なら `describeRunnerLost` と同じ。 */
function composeRunnerLostNotice(entries: readonly RunnerLostEntry[]): string {
  const [only] = entries;
  if (only === undefined) return '';
  if (entries.length === 1) return describeRunnerLost(only);

  const head = `runner ${entries.length} 台が名乗らなくなりました（${entries.map(nameOf).join('・')}）。${NOTICE_TAIL}。`;
  const firstReason = only.reason;
  if (entries.every((entry) => entry.reason === firstReason)) {
    // 宛先の名指し（runnerId と label の両方）を、ひとまとめの理由の側でも落とさない。
    const detailed = entries.some(
      (entry) => entry.runnerId !== undefined && entry.runnerId !== entry.label,
    );
    const targets = detailed ? `\n宛先: ${entries.map(fullNameOf).join('、')}` : '';
    return `${head}${targets}\n理由（${entries.length} 台とも同じ）: ${firstReason}`;
  }
  return `${head}\n${entries.map((entry) => `- ${fullNameOf(entry)}: ${entry.reason}`).join('\n')}`;
}

// 名乗り直した器の知らせを捨てない: 貸し出しを持たない委譲は名乗らなくなった時点で移しうるうえ、移し終えた委譲は元の器へ戻らないので、捨てるとその事実が落ちるため。
// 貸し出しのある委譲を「移していない」と言い切れるのは、送るのが名乗らなくなってから窓（30秒）のうちで、期限（既定 10分30秒）より十分短いため。
const RELOCATION_STILL_TRIED =
  '貸し出しのある委譲は、期限が切れる前に名乗り直したので移していない' +
  '（移したとすれば貸し出しを持たない委譲だけで、移し終えた委譲は元の器へ戻らない）。';

/** 送る時点で名乗り直している台を、本文の末尾で言う。1台も戻っていなければ何も足さない。 */
function describeRunnersBack(
  entries: readonly RunnerLostEntry[],
  back: readonly RunnerLostEntry[],
): string {
  if (back.length === 0) return '';
  if (entries.length === 1) {
    return `\n送る時点では、この器は名乗り直している（connected）。${RELOCATION_STILL_TRIED}`;
  }
  const scope =
    back.length === entries.length
      ? `${String(entries.length)} 台とも`
      : `うち ${String(back.length)} 台（${back.map(nameOf).join('・')}）が`;
  return `\n送る時点では、${scope}名乗り直している（connected）。${RELOCATION_STILL_TRIED}`;
}

interface RunnerLostSkipDecision {
  readonly skip: boolean;
  /** 日誌の `grounds` に載せる、なぜそう判定したかの文。 */
  readonly grounds: string;
}

/**
 * 送らない回は、いまは無い（2026-12-01 のオーナー判断: 費用を理由に知らせを絞らない）。以前（#5382）は、全台が名乗り直していて、
 * どの器にも未了の委譲が 0 本と数え切れたときだけ送らなかった。数える部品の `decideRunnerSwapNotice`（器の入れ替えの知らせと共通）が常に「起こす」を返すので、ここは常に送る側へ倒れる。
 * 判定の口（`listJobs` / `aliveRunnerIds` / `recordSkipped`）は残してある: 判定を足し直すときに配線を引き直さずに済ませ、日誌の読みを含む経路を試験で固定し続けるため。
 */
function decideRunnerLostNoticeSkip(input: {
  readonly entries: readonly RunnerLostEntry[];
  readonly back: readonly RunnerLostEntry[];
  readonly jobs: readonly Job[] | undefined;
  readonly aliveRunnerIds: ReadonlySet<string> | undefined;
}): RunnerLostSkipDecision {
  const { entries, back, jobs, aliveRunnerIds } = input;
  if (entries.length === 0 || back.length !== entries.length) {
    return { skip: false, grounds: 'まだ名乗り直していない台があるので送る' };
  }
  const grounds: string[] = [];
  for (const entry of entries) {
    const decision = decideRunnerSwapNotice({ runnerId: entry.runnerId, jobs, aliveRunnerIds });
    if (decision.wake) {
      return { skip: false, grounds: `${nameOf(entry)}: ${decision.grounds}（送る）` };
    }
    grounds.push(`${nameOf(entry)}: ${decision.grounds}`);
  }
  return { skip: true, grounds: grounds.join(' / ') };
}

interface RunnerLostNoticeDeps {
  readonly send: (text: string) => void;
  /** 送る時点で、その器がまた名乗っているか。省略時は確かめない（何も足さない）。 */
  readonly isBackNow?: (entry: RunnerLostEntry) => boolean;
  /**
   * 台帳と名簿を読めるとき、`decideRunnerSwapNotice` の判定に従う（いまの判定は常に「送る」）。省略時は常に送る。
   * 読みが投げたら数えられなかったものとして送る。
   */
  readonly listJobs?: () => Promise<readonly Job[]>;
  readonly aliveRunnerIds?: () => ReadonlySet<string>;
  /** 送らなかった回を日誌へ残す（送らない判定が返ったときだけ。`routine` の印付き。いまの判定は送らない回を作らない）。 */
  readonly recordSkipped?: (entry: { decision: string; grounds: string }) => Promise<unknown>;
  readonly warn?: (message: string) => void;
  readonly setTimer?: (fn: () => void, ms: number) => unknown;
  readonly clearTimer?: (handle: unknown) => void;
  readonly windowMs?: number;
}

interface InflightNotice {
  readonly text: string;
  settled: boolean;
}

interface RunnerLostNotice {
  add(entry: RunnerLostEntry): void;
  /** 窓の中の分をすぐ送り、タイマーを止める。空なら何も送らない。 */
  flush(): void;
}

export function createRunnerLostNotice(deps: RunnerLostNoticeDeps): RunnerLostNotice {
  const windowMs = deps.windowMs ?? RUNNER_LOST_COALESCE_MS;
  const setTimer =
    deps.setTimer ??
    ((fn: () => void, ms: number): unknown => {
      const handle = setTimeout(fn, ms);
      handle.unref();
      return handle;
    });
  const clearTimer =
    deps.clearTimer ?? ((handle: unknown): void => clearTimeout(handle as NodeJS.Timeout));

  let pending: RunnerLostEntry[] = [];
  let timer: unknown = undefined;
  let open = false;
  const inflightNotices = new Set<InflightNotice>();

  const skipDecision = async (
    entries: readonly RunnerLostEntry[],
    back: readonly RunnerLostEntry[],
  ): Promise<RunnerLostSkipDecision> => {
    const { listJobs } = deps;
    if (listJobs === undefined) return { skip: false, grounds: '' };
    // 台帳の読みを先に発行する（名簿の読みが同期で投げても、数えられなかった側に倒す）。
    let jobs: readonly Job[] | undefined;
    try {
      jobs = await listJobs();
    } catch {
      jobs = undefined;
    }
    let aliveRunnerIds: ReadonlySet<string> | undefined;
    try {
      aliveRunnerIds = deps.aliveRunnerIds?.();
    } catch {
      aliveRunnerIds = undefined;
    }
    return decideRunnerLostNoticeSkip({ entries, back, jobs, aliveRunnerIds });
  };

  const drain = (allowSkip: boolean): void => {
    open = false;
    timer = undefined;
    const entries = pending;
    pending = [];
    if (entries.length === 0) return;
    // 送る時点で照らす: 窓の30秒のうちに名乗り直した器を「いま名乗っていない」と読ませないため。読み取りが投げたら「戻っていない」側に倒す。
    const back = entries.filter((entry) => {
      try {
        return deps.isBackNow?.(entry) === true;
      } catch {
        return false;
      }
    });
    const text = `${composeRunnerLostNotice(entries)}${describeRunnersBack(entries, back)}`;
    // 全台が戻っているときだけ台帳を読む。flush（停止）は読みの完了を待てないので、常に送る。
    if (!allowSkip || deps.listJobs === undefined || back.length !== entries.length) {
      deps.send(text);
      return;
    }
    // 判定中・日誌書き込み中の知らせ。flush が拾えるように持つ。どちらかが先に `settle` したら、もう一方は何もしない（二重に送らない）。
    const inflight: InflightNotice = { text, settled: false };
    inflightNotices.add(inflight);
    const settle = (): boolean => {
      if (inflight.settled) return false;
      inflight.settled = true;
      inflightNotices.delete(inflight);
      return true;
    };
    const sendOnce = (): void => {
      if (settle()) deps.send(text);
    };
    void skipDecision(entries, back).then((decision) => {
      // flush が先に送っていたら、「送らなかった」と日誌に残さない（食い違うため）。
      if (inflight.settled) return;
      if (!decision.skip) {
        sendOnce();
        return;
      }
      const decisionText = `runner の名乗らなくなった知らせ（${entries.map(nameOf).join('・')}）: 送る時点で全台が名乗り直していて、未了の委譲が 0 本だったので、クローンへ送らなかった（日誌にだけ残す）`;
      // 日誌に残せていない判断で知らせを消さない: 渡されていない・投げた・落ちたときは送る側に倒す。
      const { recordSkipped } = deps;
      if (recordSkipped === undefined) {
        sendOnce();
        return;
      }
      void new Promise<unknown>((resolve) => {
        resolve(
          recordSkipped({
            decision: decisionText,
            grounds: `${decision.grounds}。元の知らせ: ${text}`,
          }),
        );
      }).then(
        () => {
          settle();
        },
        (error: unknown) => {
          deps.warn?.(
            `名乗らなくなった知らせを送らなかった判断を日誌へ残せませんでした（知らせは送ります）: ${reasonOf(error)}\n  ${decisionText}`,
          );
          sendOnce();
        },
      );
    }, sendOnce);
  };

  return {
    add(entry) {
      pending.push(entry); // 窓は最初の1台で開き、延長しない: 来続ける限り送られない形にしないため。
      if (open) return;
      open = true;
      timer = setTimer(() => drain(true), windowMs);
    },
    flush() {
      if (timer !== undefined) clearTimer(timer);
      // 判定中・日誌書き込み中のものは待たずに送る側に倒す: 停止時に知らせを落とさない契約のため（待つと停止が台帳の読みに縛られる）。
      for (const notice of [...inflightNotices]) {
        if (notice.settled) continue;
        notice.settled = true;
        inflightNotices.delete(notice);
        deps.send(notice.text);
      }
      drain(false);
    },
  };
}
