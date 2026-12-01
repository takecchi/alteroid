import type { ManagerSummary } from './manager.js';

/**
 * `done` のまま、背景処理の完了待ちに入らずに、runner が観測している背景処理を残している委譲の本数（#6887）。印を立てないときは `undefined`。
 *
 * - 報告の本文の文言からは判定しない: PRD「委譲の終わり方」の「返事の文面から約束を機械で読み取ることはしない」に反するため。
 *   材料は runner が観測している背景処理の本数（`liveBackgroundTasks`）だけにする
 * - 背景処理待ちの区分（`awaitingBackground`）に居るものは外す: そちらは既に「背景処理待ち」と「黙っている」が見ているため
 * - 担当の待ちに数えていない背景処理（`awaitedBackgroundTasks` が外した、親の作業者が終わった子など）は、完了しても担当を起こすとは限らない。
 *   だから待ちの区分に入らないまま残る
 * - 本数が分からない（`undefined`）委譲には立てない: 取れない軸に 0 も印も作らないため
 * - 起こし直さない理由は切り離したプロセスの軸（`detachedProcessesWhileDoneOf`）と同じ: 担当が意図して残したものと区別できず、
 *   促すかはクローンが報告を読んで決める
 */
export function backgroundTasksWhileDoneOf(
  manager: Pick<ManagerSummary, 'status' | 'awaitingBackground' | 'liveBackgroundTasks'>,
): number | undefined {
  if (manager.status !== 'done') return undefined;
  if (manager.awaitingBackground !== undefined) return undefined;
  const count = manager.liveBackgroundTasks;
  return count === undefined || count === 0 ? undefined : count;
}
