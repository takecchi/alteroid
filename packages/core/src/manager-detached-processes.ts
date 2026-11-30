import type { ManagerSummary } from './manager.js';

/**
 * `done` のまま、CLI の木の外へ切り離された生きたプロセスを残している委譲の本数（#6886）。印を立てないときは `undefined`。
 *
 * - `&`・`nohup`・`setsid` で切り離した試験やビルドは SDK の背景処理の一覧に載らず、終わっても担当は起こされない。
 *   担当は「済んだら続きを進める」と報告して `done` で閉じたまま、ただの「手が空いた」委譲と見分けが付かなくなる
 * - `done` だけに立てる: `running`・`waiting_human` は担当かクローンの手番の内側で、切り離したものを担当が見ている途中でありうる。
 *   背景処理の完了待ちで閉じた `done` にも立てる: 待っている背景処理とは別に、知らせの来ないプロセスが残っているため
 * - 本数が分からない（`undefined`）委譲には立てない: 取れない軸に 0 も印も作らないため
 * - 開発用サーバーのように担当が意図して残したものとは区別できない。だから起こし直さず、印として出すだけにする
 */
export function detachedProcessesWhileDoneOf(
  manager: Pick<ManagerSummary, 'status' | 'detachedProcesses'>,
): number | undefined {
  if (manager.status !== 'done') return undefined;
  const count = manager.detachedProcesses;
  return count === undefined || count === 0 ? undefined : count;
}
