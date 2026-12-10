import { readConversationWindow } from './conversation.js';
import { reasonOf } from './dropped-record.js';
import { EXCHANGE_KIND_DECISION_PREFIX } from './exchange-kind.js';
import { excerptRow, fillListingBudget, renderFilledListing } from './excerpt.js';
import type { Job, Task } from './schema.js';
import type { Stores, TaskList } from './store.js';
import { isTaskClosed } from './task.js';
import { describeTaskQueueSummary } from './task-tools.js';
import {
  buildWaitingCounterpartLedger,
  isDelegationKeepingTaskWaiting,
  judgeWaitingCounterpart,
  type WaitingCounterpartLedger,
} from './task-waiting-counterpart.js';

// 定期ジョブ task_tidy（待ち行列の古い側の棚卸し）の候補の数え上げ。印は「器が数えた材料」で判定ではない: 閉じる・戻す・相手を作るのはクローンが決める。
// 器は task の状態を1件も動かさない（このファイルは `tasks` を読むだけ）。数（上限・閾値・線）は設定にせず定数で持つ。

const DAY_MS = 24 * 60 * 60 * 1000;

/** 1回に載せる候補の上限。 */
export const TASK_TIDY_LIST_LIMIT = 20;
/** 候補がこの件数に満たない日は、ターンを起こさない。 */
export const TASK_TIDY_THRESHOLD = 5;
/** 最終更新からこれを「超えた」ものを古いと数える（ちょうどは数えない）。 */
export const TASK_TIDY_STALE_MS = 3 * DAY_MS;
/** この期間の器の記録に載っていて、その後 task が動いていなければ、候補の並びの後ろへ回す。 */
export const TASK_TIDY_DEFER_MS = 7 * DAY_MS;
export const TASK_TIDY_BUDGET = 6_000;
const TASK_TIDY_TITLE_EXCERPT = 80;
const TASK_TIDY_SAME_TITLE_SHOWN = 3;
// 人間の発言の最新を探す幅。会話の行は器の返答（outbound）が混ざるので、1件では足りない
const TASK_TIDY_HUMAN_LOOKUP = 20;
// 載せた id の記録の件数の上限（7日の間に毎日1本、手で起こした分を足しても余る幅）
const TASK_TIDY_LISTED_LOOKUP = 50;

/** 載せた id を日誌へ残す行の文頭。次回の検索 `q` と前方一致の確認が同じ語を使うので、1か所だけで持つ。 */
export const TASK_TIDY_LISTED_HEAD = '棚卸しの候補に載せた';
const LISTED_PREFIX = `${EXCHANGE_KIND_DECISION_PREFIX}${TASK_TIDY_LISTED_HEAD}: `;

/** 接頭辞（`[判断] `）を除いた本文。書く側は接頭辞を書く箇所に置く（exchange-kind-coverage の歯は書く箇所の式で接頭辞を見るため）。 */
export function taskTidyListedBody(ids: readonly string[]): string {
  return `${TASK_TIDY_LISTED_HEAD}: ${ids.join(', ')}`;
}

/** 日誌に残る形そのもの（接頭辞つき）。 */
export function taskTidyListedText(ids: readonly string[]): string {
  return `${EXCHANGE_KIND_DECISION_PREFIX}${taskTidyListedBody(ids)}`;
}

/** 載せた id の行から id を読み戻す。文頭が合わない行は `null`（前方一致の確認。`q` は部分一致なので別の行も拾う）。 */
export function parseTaskTidyListedText(text: string): string[] | null {
  if (!text.startsWith(LISTED_PREFIX)) return null;
  return text
    .slice(LISTED_PREFIX.length)
    .split(', ')
    .map((id) => id.trim())
    .filter((id) => id !== '');
}

type DelegationJob = Pick<Job, 'status' | 'taskId' | 'awaitingBackgroundSince' | 'endedAt'>;

interface TaskTidyMarks {
  /** waiting で、走っている委譲も答えの無い問いも無い（台帳を読み切れていて `none`）。 */
  noCounterpart: boolean;
  /** 結び付いた委譲が1本以上あり、全部が task を waiting に留める線の外（読めない行が在れば付けない）。 */
  delegationsFinished: boolean;
  /** 題を畳んで比べて同じ、他の開いた task の id。 */
  sameTitleIds: string[];
}

export interface TaskTidyCandidate {
  task: Task;
  marks: TaskTidyMarks;
  /** 過去の棚卸しで載せた後、task が動いていない（並びを後ろへ回した）。件数からは外さない。 */
  deferred: boolean;
}

function normalizeTitle(title: string): string {
  return title.trim().replaceAll(/\s+/gu, ' ').toLowerCase();
}

function updatedAtMs(task: Pick<Task, 'updatedAt'>): number {
  return Date.parse(task.updatedAt);
}

interface TaskTidySelectInput {
  /** 開いている task（queued / waiting / needs_decision）。並びは問わない。 */
  tasks: readonly Task[];
  ledger: WaitingCounterpartLedger;
  /** 委譲の台帳。`complete` が偽（読めない行・読み失敗）なら「委譲は全部終わっている」の印は付けない。 */
  jobs: { entries: readonly DelegationJob[]; complete: boolean };
  /** task id → 直近の「載せた」記録の時刻（過去 7 日の分だけ渡す）。 */
  listedAt: ReadonlyMap<string, string>;
  nowMs: number;
}

/** 純関数。候補の条件・古い順・後ろへ回す並べ替えだけを持つ（読み取りは `readTaskTidy`）。 */
export function selectTaskTidyCandidates(input: TaskTidySelectInput): TaskTidyCandidate[] {
  const { tasks, ledger, jobs, listedAt, nowMs } = input;

  const idsByTitle = new Map<string, string[]>();
  for (const task of tasks) {
    const key = normalizeTitle(task.title);
    // 空の題どうしは「同じ題」と数えない: 題が無いことは、同じ仕事であることの根拠にならない
    if (key === '') continue;
    idsByTitle.set(key, [...(idsByTitle.get(key) ?? []), task.id]);
  }

  const jobsByTask = new Map<string, DelegationJob[]>();
  for (const job of jobs.entries) {
    if (job.taskId === undefined) continue;
    jobsByTask.set(job.taskId, [...(jobsByTask.get(job.taskId) ?? []), job]);
  }

  const candidates: TaskTidyCandidate[] = [];
  for (const task of tasks) {
    const sameTitleIds = (idsByTitle.get(normalizeTitle(task.title)) ?? []).filter(
      (id) => id !== task.id,
    );
    const linked = jobsByTask.get(task.id) ?? [];
    const marks: TaskTidyMarks = {
      noCounterpart: judgeWaitingCounterpart(task, ledger) === 'none',
      delegationsFinished:
        jobs.complete &&
        linked.length > 0 &&
        linked.every((job) => !isDelegationKeepingTaskWaiting(job, nowMs)),
      sameTitleIds,
    };
    const stale = nowMs - updatedAtMs(task) > TASK_TIDY_STALE_MS;
    if (!stale && !marks.noCounterpart && !marks.delegationsFinished && sameTitleIds.length === 0) {
      continue;
    }
    const listed = listedAt.get(task.id);
    const deferred =
      listed !== undefined &&
      !Number.isNaN(updatedAtMs(task)) &&
      updatedAtMs(task) <= Date.parse(listed);
    candidates.push({ task, marks, deferred });
  }

  // 古い順。読めない時刻は最後へ（古いと確かめられない行を先頭へ置かない）。安定ソート: 同時刻は台帳の並びのまま
  const oldestFirst = [...candidates].sort((a, b) => {
    const left = updatedAtMs(a.task);
    const right = updatedAtMs(b.task);
    if (Number.isNaN(left) || Number.isNaN(right)) {
      return Number.isNaN(left) === Number.isNaN(right) ? 0 : Number.isNaN(left) ? 1 : -1;
    }
    return left - right;
  });
  return [...oldestFirst.filter((c) => !c.deferred), ...oldestFirst.filter((c) => c.deferred)];
}

/** 判定の材料のうち読み切れなかったもの。0 件と書かず「判定できなかった」と言うために持つ。 */
interface TaskTidyIncomplete {
  counterpart: boolean;
  delegations: boolean;
  listedRecords: boolean;
}

export type TaskTidyReading =
  | { kind: 'unreadable'; reason: string }
  | {
      kind: 'read';
      list: TaskList;
      openCount: number;
      /** 全候補（並び済み）。載せるのは先頭 `TASK_TIDY_LIST_LIMIT` 件まで。 */
      candidates: TaskTidyCandidate[];
      incomplete: TaskTidyIncomplete;
    };

async function readListedAt(
  journal: Pick<Stores['journal'], 'list'>,
  nowMs: number,
): Promise<ReadonlyMap<string, string> | null> {
  try {
    // `types: ['exchange']` を書かない: `with` を渡せば exchange だけが返る契約（`JournalQuery.with`）で、書くと会話の窓の手組みの歯
    // （scripts/conversation-window-single-source.test.ts）に当たる。これは会話の窓ではなく、クローン自身の跡（with: 'self'）を語で探す読みである
    const entries = await journal.list({
      with: ['self'],
      q: TASK_TIDY_LISTED_HEAD,
      since: new Date(nowMs - TASK_TIDY_DEFER_MS).toISOString(),
      order: 'desc',
      limit: TASK_TIDY_LISTED_LOOKUP,
    });
    const listedAt = new Map<string, string>();
    // 新しい順に読むので、最初に出会った時刻が直近の記録
    for (const entry of entries) {
      if (entry.type !== 'exchange') continue;
      const ids = parseTaskTidyListedText(entry.text);
      if (ids === null) continue;
      for (const id of ids) if (!listedAt.has(id)) listedAt.set(id, entry.at);
    }
    return listedAt;
  } catch {
    return null;
  }
}

interface TaskTidyLedgers {
  ledger: WaitingCounterpartLedger;
  jobs: { entries: readonly DelegationJob[]; complete: boolean };
}

/**
 * 委譲の台帳は1回だけ読み、「待つ相手なし」の判定（`buildWaitingCounterpartLedger`）と「委譲は全部終わっている」の印の両方に渡す。
 * `readWaitingCounterpartLedger` を使わない: あちらは委譲の台帳を中で読むので、印のためにもう1回読むことになるため。
 * 読み失敗は投げず、その軸を読み切れなかった側へ倒す（`readWaitingCounterpartLedger` と同じ扱い）。
 */
async function readLedgers(stores: Pick<Stores, 'jobs'>, nowMs: number): Promise<TaskTidyLedgers> {
  let jobs: readonly DelegationJob[] | null = null;
  let jobsUnreadable = 0;
  try {
    const read = await stores.jobs.listJobsWithUnreadable();
    jobs = read.jobs;
    jobsUnreadable = read.unreadable.length;
  } catch {
    // null のまま（読み切れなかった側へ倒れる）
  }
  let approvals: Awaited<ReturnType<Stores['jobs']['listApprovals']>>['entries'] | null = null;
  let approvalsUnreadable = 0;
  try {
    const read = await stores.jobs.listApprovals({ pendingOnly: true });
    approvals = read.entries;
    approvalsUnreadable = read.unreadable.length;
  } catch {
    // 同上
  }
  return {
    ledger: buildWaitingCounterpartLedger({
      jobs,
      jobsUnreadable,
      approvals,
      approvalsUnreadable,
      nowMs,
    }),
    jobs: { entries: jobs ?? [], complete: jobs !== null && jobsUnreadable === 0 },
  };
}

/** task の一覧が読めなければ `unreadable`（呼び手はターンを起こさず、日誌に失敗を残す）。台帳・日誌の読み失敗は `incomplete` で言う。 */
export async function readTaskTidy(
  stores: Pick<Stores, 'tasks' | 'jobs' | 'journal'>,
  nowMs: number,
): Promise<TaskTidyReading> {
  let list: TaskList;
  try {
    list = await stores.tasks.list();
  } catch (error) {
    return { kind: 'unreadable', reason: reasonOf(error) };
  }
  const open = list.entries.filter((task) => !isTaskClosed(task.status));
  const { ledger, jobs } = await readLedgers(stores, nowMs);
  const listedAt = await readListedAt(stores.journal, nowMs);
  return {
    kind: 'read',
    list,
    openCount: open.length,
    candidates: selectTaskTidyCandidates({
      tasks: open,
      ledger,
      jobs,
      listedAt: listedAt ?? new Map(),
      nowMs,
    }),
    incomplete: {
      counterpart: !(ledger.jobsComplete && ledger.approvalsComplete),
      delegations: !jobs.complete,
      listedRecords: listedAt === null,
    },
  };
}

/** 読み切れなかった材料の断り（候補の件数が少なく見えうるので、見送りの行にも入れる）。無ければ空。 */
export function describeTaskTidyIncomplete(incomplete: TaskTidyIncomplete): string[] {
  const lines: string[] = [];
  if (incomplete.counterpart) {
    lines.push(
      '- 「待つ相手なし」の印: 判定できなかった（委譲か承認待ちの台帳を読み切れていない。印が無いことは相手が居る意味ではない）',
    );
  }
  if (incomplete.delegations) {
    lines.push(
      '- 「委譲は全部終わっている」の印: 判定できなかった（委譲の台帳に読めない行か読み失敗が在り、言い切れない）',
    );
  }
  if (incomplete.listedRecords) {
    lines.push(
      '- 前回までに載せた記録: 日誌を読めなかったので、後ろへ回す並べ替えはしていない（0 件だったのではない）',
    );
  }
  return lines;
}

/**
 * 経過を日で言う。1日未満は「0日」と書かず `null` を返す: 「人間の発言なし 0日」は「発言が無い」と読めてしまい、実際は直近に発言があったことと逆に読まれるため。
 * 時刻が読めなければ `undefined`（`NaN日` と書かない）。
 */
function elapsedWholeDays(elapsedMs: number): number | null | undefined {
  if (Number.isNaN(elapsedMs)) return undefined;
  const days = Math.floor(elapsedMs / DAY_MS);
  return days < 1 ? null : days;
}

// 載せる行だけに引く。人間の発言（role inbound）の最新からの経過を言う。日誌が読めなければ読めなかったと言う（無いとは言わない）
async function humanSilenceMark(
  journal: Pick<Stores['journal'], 'list'>,
  task: Task,
  nowMs: number,
): Promise<string | null> {
  const conversationId = task.originConversationId;
  if (conversationId === undefined) return null;
  try {
    const entries = await readConversationWindow(journal, {
      scan: TASK_TIDY_HUMAN_LOOKUP,
      conversationId,
      order: 'desc',
    });
    const latest = entries.find((entry) => entry.type === 'exchange' && entry.role === 'inbound');
    if (latest !== undefined) {
      const days = elapsedWholeDays(nowMs - Date.parse(latest.at));
      if (days === undefined) return '人間の最後の発言の時刻が読めない';
      return days === null ? '人間の発言 1日以内にあり' : `人間の発言なし ${days}日`;
    }
    // 窓が埋まっていて見つからないときは「無い」と言い切らない（器の返答だけで窓が埋まった可能性が残る）
    return entries.length >= TASK_TIDY_HUMAN_LOOKUP
      ? `人間の発言は直近 ${TASK_TIDY_HUMAN_LOOKUP} 件のやり取りに無い`
      : '起点の会話に人間の発言なし';
  } catch {
    return '人間の発言は読めなかった';
  }
}

function describeCandidateRow(
  candidate: TaskTidyCandidate,
  humanMark: string | null,
  nowMs: number,
): string {
  const { task, marks } = candidate;
  const days = elapsedWholeDays(nowMs - updatedAtMs(task));
  const age =
    days === undefined
      ? '最終更新 不明'
      : days === null
        ? '最終更新 1日以内'
        : `最終更新 ${days}日前`;
  const shownSame = marks.sameTitleIds.slice(0, TASK_TIDY_SAME_TITLE_SHOWN).join(', ');
  const moreSame = marks.sameTitleIds.length - TASK_TIDY_SAME_TITLE_SHOWN;
  const tags = [
    marks.noCounterpart ? '待つ相手なし' : null,
    marks.delegationsFinished ? '委譲は全部終わっている' : null,
    marks.sameTitleIds.length > 0
      ? `同じ題: ${shownSame}${moreSame > 0 ? ` ほか ${moreSame} 件` : ''}`
      : null,
    humanMark,
  ]
    .filter((tag): tag is string => tag !== null)
    .map((tag) => `[${tag}]`)
    .join('');
  return `- ${task.id}（${task.status} / origin: ${task.origin} / ${age}）${excerptRow(task.title, TASK_TIDY_TITLE_EXCERPT)}${tags === '' ? '' : ` ${tags}`}`;
}

export interface TaskTidyBody {
  /** 件数の行・読めない行・滞留・候補の行（入力の本文にそのまま積む）。 */
  lines: string[];
  /** 行として実際に載せた task の id（日誌へ残す）。 */
  listedIds: string[];
}

/** 載せる行（先頭 `TASK_TIDY_LIST_LIMIT` 件、文字数の予算まで）を作る。人間の発言の印はこの行だけについて日誌を引く。 */
export async function describeTaskTidyBody(
  reading: Extract<TaskTidyReading, { kind: 'read' }>,
  journal: Pick<Stores['journal'], 'list'>,
  nowMs: number,
): Promise<TaskTidyBody> {
  const { candidates, list, incomplete } = reading;
  const top = candidates.slice(0, TASK_TIDY_LIST_LIMIT);
  const rows: string[] = [];
  for (const candidate of top) {
    rows.push(
      describeCandidateRow(
        candidate,
        await humanSilenceMark(journal, candidate.task, nowMs),
        nowMs,
      ),
    );
  }
  const fill = fillListingBudget(rows, TASK_TIDY_BUDGET);
  const unlisted = candidates.length - fill.shown;
  const omittedLine = `  - …ほか ${unlisted} 件は載せていない（1回に載せるのは古い側の先頭 ${TASK_TIDY_LIST_LIMIT} 件・${TASK_TIDY_BUDGET} 字まで。全部は task_list で見える）`;
  const listing = renderFilledListing(fill.lines, fill, { omitted: () => omittedLine });
  const withCap = fill.rest > 0 || unlisted === 0 ? listing : `${listing}\n${omittedLine}`;
  return {
    lines: [
      ...describeTaskQueueSummary(list, nowMs),
      ...describeTaskTidyIncomplete(incomplete),
      `- 棚卸しの候補: ${candidates.length} 件（最終更新から 3 日を超えたもの、または印のあるもの。古い順。過去 7 日に載せて動いていないものは後ろ）`,
      withCap,
    ],
    listedIds: top.slice(0, fill.shown).map((candidate) => candidate.task.id),
  };
}
