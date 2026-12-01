import { isAwaitingBackgroundHold } from './job-awaiting-background.js';
import { isRunningJobStatus } from './job-status-running.js';
import type { Job } from './schema.js';

/**
 * 担当の手番のまま、報告も動きも無い委譲を「黙っている」と読む長さ（#6883）。環境変数にしない。値を変えるときはここだけを変える。
 * 受信箱へ1通出す見張り（`MANAGER_SILENCE_NOTICE_MS` の30分・背景待ちの停滞の10分）より長く取る: こちらは止まり方を問わず状態として
 * 出し続ける印で、短いと長い検証・長い推論の途中まで一覧に並び、本当に止まった1本が埋もれる。
 */
export const MANAGER_SILENT_TURN_MS = 60 * 60_000;

/**
 * 黙っている委譲の観測。`since` は最後の動き（または観測を始めた時刻）。
 * `basis` が `observing-since` のときは、デーモンがこの委譲の動きを観測し始めた時刻であって、最後に動いた時刻ではない
 * （`lastEventAt` はプロセス内にしか無く、再起動より前の動きは分からない）。
 */
export interface ManagerSilentTurn {
  since: string;
  basis: 'activity' | 'observing-since';
}

/**
 * 担当の手番のまま `MANAGER_SILENT_TURN_MS` 以上、報告も動きも無ければ、その観測を返す。そうでなければ `undefined`。
 *
 * - 担当の手番: `running`、背景処理の完了待ちで閉じた `done`（`isAwaitingBackgroundHold`）、または走りかけの処理
 *   （runner が観測している背景処理か切り離したプロセス）を残したまま閉じた `done`（`doneWithLiveWork`。#6887）。
 *   `waiting_human`・クローンへの問いが開いている（`waiting` が空でない）間（どちらもクローンの手番）・走りかけの処理を残していないただの `done`（報告して手が空いた）・終端は外す
 * - `doneWithLiveWork` は呼び手が渡す: 本数は runner の観測（`ManagerSummary` の側の材料）で、この関数の入力の `job` には無い。
 *   報告の本文の文言からは判定しない（PRD「委譲の終わり方」）
 * - 最後の動き: `lastEventAt`（作業者の `tool_use` も actor 付きで進める）・`job.lastReportAt`・`job.turnStartedAt` の遅いほう。
 *   **`job.updatedAt` は使わない**: 退避 ref の運び直し・貸し出しの更新などデーモン自身の書き込みで進み、黙っている委譲を動いていると見せる
 * - 起点は `observingSinceMs`（デーモンが観測を始めた時刻）より前へ倒さない: `lastEventAt` は再起動で消えるので、
 *   台帳の時刻だけで判じると、再起動の直後に長いターンの委譲が一度に全部「黙っている」になる
 */
export function silentTurnOf(
  record: {
    readonly job: Pick<
      Job,
      'status' | 'awaitingBackgroundSince' | 'lastReportAt' | 'turnStartedAt'
    >;
    readonly lastEventAt?: string;
    readonly waiting: readonly unknown[];
  },
  nowMs: number,
  observingSinceMs: number,
  doneWithLiveWork: boolean,
): ManagerSilentTurn | undefined {
  const { job } = record;
  if (record.waiting.length > 0) return undefined;
  const ownTurn =
    isRunningJobStatus(job.status) ||
    isAwaitingBackgroundHold(job, nowMs) ||
    (job.status === 'done' && doneWithLiveWork);
  if (!ownTurn) return undefined;
  const activityMs = Math.max(
    ...[record.lastEventAt, job.lastReportAt, job.turnStartedAt]
      .map((at) => (at === undefined ? NaN : Date.parse(at)))
      .filter((ms) => !Number.isNaN(ms)),
    -Infinity,
  );
  const fromObservation = activityMs < observingSinceMs;
  const baseMs = fromObservation ? observingSinceMs : activityMs;
  if (nowMs - baseMs < MANAGER_SILENT_TURN_MS) return undefined;
  return {
    since: new Date(baseMs).toISOString(),
    basis: fromObservation ? 'observing-since' : 'activity',
  };
}
