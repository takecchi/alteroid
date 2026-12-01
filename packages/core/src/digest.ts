import { approvalStateOf } from './approval-state.js';
import { excerptLine } from './excerpt.js';
import { compareIsoInstant } from './iso-instant.js';
import { isManagerInFlight } from './job-status-running.js';
import { scanJournalPages } from './journal-scan.js';
// 型だけを取る: `manager.ts` との間に実行時の循環を作らないため
import type { ManagerAwaitingBackground, SessionMissingKind } from './manager.js';
import { describeScheduleSpec } from './schedule.js';
import { journalBytesChange } from './journal-bytes.js';
import type { Job, JobStatus, JournalEntry, PendingApproval, ScheduledRequest } from './schema.js';
import {
  UnreadableApprovalError,
  describeUnreadableApprovals,
  describeUnreadableJobs,
  describeUnreadableSchedules,
} from './store.js';
import type { Stores, TaskList } from './store.js';
import { describeNamelessWaitingLines, readNamelessWaiting } from './task-nameless-waiting.js';
import { TASK_QUEUE_HEAD_LIMIT, describeTaskQueueHead } from './task-tools.js';
import {
  buildWaitingCounterpartLedger,
  type WaitingCounterpartLedger,
} from './task-waiting-counterpart.js';
import { READING, readingRef } from './turn-readings.js';
import {
  describeUnmeteredUsage,
  describeUnreadableUsageRows,
  formatUsd,
  isCloneActor,
  summarizeUsage,
  usageDate,
} from './usage.js';
import { compareCodeUnits } from './code-unit-order.js';

interface DigestWindow {
  since: Date;
  // 省略時だけ 1ms 足す: たったいま書かれた記録が落ちないようにするため
  until?: Date;
}

export const MAX_ITEMS = 15;

// 履歴の性格の節は `MAX_ITEMS` より短くする: 次の判断の材料ではなく、毎回全文で出すと入力が嵩むため（省略の行から辿れる）
// 使う節: 外部イベントの本文の形・聞かずに決めたこと・記憶の更新・届いた外部イベントの一覧（いずれも `trimHistory` が有効なときだけ）。
// エスカレーションと人間の回答待ちには使わない: 前者は承認待ちキューに載らないマネージャー発の未回答がこの節にしか出ず、後者は次の行動の材料のため
export const DIGEST_BODY_SHAPE_LIMIT = 5;

// マネージャー節の1本ごとの抜粋（依頼・直近の報告）の上限。`trimHistory` が有効なときだけ使い、無効なら従来の 200 字
// 短くする: 毎回の tick で最大 15 本ぶんの全文が積もるため。全文は `manager_list` / `manager_report` で引ける
export const DIGEST_MANAGER_EXCERPT_LIMIT = 80;

// `MAX_ITEMS` を保持の上限にしない: `omitted()` へ渡す「実際に保持できた件数」との差を確かめる余地が無くなるため
export const DIGEST_RETAIN_LIMIT = 200;

// 走査そのものにも上限を置く: ページを読み継ぐだけでは、247万行の窓で約5,000回のクエリが走るため
// 普通の日（1万〜3万行）に当たらない桁にする: 毎日鳴る断り書きは意味を失うため
export const DIGEST_JOURNAL_SCAN_LIMIT = 100_000;

// source 別カウンタのキー数に上限を置く: source は呼び出し元が名乗る任意の文字列で、無制限だと Map が育つため
// 上限を超えた分は `overflowCount` で数え続ける: 黙って捨てないため
export const DIGEST_SOURCE_TALLY_LIMIT = 32;

export type ManagerLiveness = ReadonlyMap<string, boolean>;

// `ManagerLiveness` と別の Map にする: 1つに畳むと、片方だけ取れた回と何も取れなかった回が同じ「載っていない」になるため
export type ManagerAwaitingBackgroundMap = ReadonlyMap<string, ManagerAwaitingBackground>;

// `live` の `undefined` を `true` に倒さない: 省略した側が黙って「繋がっている」と名乗るため（否定でも肯定でもない `/セッション不明` を既定にする）
// 経過時間を作らず `since`（時刻）を渡す: 呼ぶ時刻ごとに違う文字列を返す純関数でなくなるため
export function describeManagerState(
  status: JobStatus,
  live: boolean | undefined,
  awaitingBackground?: { tasks: number; since?: string },
): string {
  const base = describeLiveState(status, live);
  // 背景タスクの内訳（`breakdown`）は載せない: 件数に比例して伸び、溜まっているときほど一覧が重くなるため
  if (awaitingBackground === undefined) return base;
  const sinceSuffix =
    awaitingBackground.since === undefined ? '' : `（${awaitingBackground.since} から）`;
  return `${base}/背景処理待ち×${awaitingBackground.tasks}${sinceSuffix}`;
}

function describeLiveState(status: JobStatus, live: boolean | undefined): string {
  if (live === true) return status;
  if (live === false) return `${status}/セッション切断`;
  return `${status}/セッション不明`;
}

// `describeManagerFailure` をそのまま呼ばない: 200文字超の定型文で、15本並べると節が膨らみ後続の節が tail-cut で押し出されるため
// `code` / `via` を `brief()` で縛る: SDK の値で長さの上限が無く、worst case が際限なく伸びるため
function describeLastFailureLine(failure: Job['lastFailure']): string {
  if (failure === undefined) return '';
  return (
    `\n  ⚠ 直近のターンは失敗で終わっている: ${brief(failure.code, 60)}` +
    `（via: ${brief(failure.via, 60)}, ${failure.at}）。` +
    '全文と次の一手は `manager_list` / `manager_report` で見る。'
  );
}

// `undefined` は空文字にする（「不明」と書かない）: 実際には2つしかない区別が3つに見えるため
export function describeSessionMissingKind(kind: SessionMissingKind | undefined): string {
  if (kind === 'resume-failed') return 'resume でも入り直せなかった。';
  if (kind === 'unlisted') return '名簿に載っていなかった。resume はまだ試していない。';
  return '';
}

// 定義は `job-status-running.ts`（`task.ts` から値を引けるよう、重い依存を持たない置き場に移した）。外へ出していた名前はここから変えない
export { isManagerInFlight };

// `status === 'lost'` と直に書かず名前を付ける: 使う面が2つあり、書き下ろすと `lost` だけを見ている意味論の置き場が消えるため
export function isManagerAwaitingJudgement(status: JobStatus): boolean {
  return status === 'lost';
}

// `isManagerAwaitingJudgement` を書き換えてこれにしない: `failed` を混ぜると `manager_list` の群1（`lost`）の境界が動くため
export function isManagerOutcomeUnobserved(status: JobStatus): boolean {
  return status === 'lost' || status === 'failed';
}

type TerminatedAtFields = Pick<
  Job,
  'status' | 'lease' | 'lastFailure' | 'lastSystemError' | 'lastUnreported' | 'lastReportAt'
>;

/**
 * 終端した担当が終端した時刻（ミリ秒）。取れなければ `undefined`（呼ぶ側は「新しい」側に倒す）。
 * `updatedAt` は使わない: `#persist` が終端した担当にも無条件に進める（退避・預かりの掃除・像の作り直し）ため、古い担当が毎回「新しい」に見える。
 * 代わりに `#persist` に押されない欄の最大を取る: `lease.releasedAt`（`closed` で返す）・`lastFailure.at`・`lastSystemError.at`・`lastUnreported.at`・`lastReportAt`（`report` で終端する done の印）。
 * 最大を取るのは、どれか1つだけでは足りないため: `closed(failed)` は `lastReportAt` を進めず、done は `report` で終端して貸し出しの返却を伴わない。
 * `failed` は終端そのものを刻む欄（返却・失敗・システムエラー）が1つも無ければ取れない扱い: `lastReportAt` だけでは、長く走った担当が今日落ちた回を古く見積もる。
 */
function managerTerminatedAtMs(job: TerminatedAtFields): number | undefined {
  const stamps = [
    job.lease?.releasedAt,
    job.lastFailure?.at,
    job.lastSystemError?.at,
    job.lastUnreported?.at,
  ]
    .map((at) => (at === undefined ? Number.NaN : Date.parse(at)))
    .filter((ms) => !Number.isNaN(ms));
  if (job.status === 'failed' && stamps.length === 0) return undefined;
  const report = job.lastReportAt === undefined ? Number.NaN : Date.parse(job.lastReportAt);
  const all = Number.isNaN(report) ? stamps : [...stamps, report];
  return all.length === 0 ? undefined : Math.max(...all);
}

type ManagerDigestFold = 'listed' | 'idle' | 'old-failed';

/**
 * 要約のマネージャーの節での扱い（#4938 の案1: 手が止まっている担当は1本ずつ出さず、本数と id だけの行に畳む）。
 * `lastFailure` 付きの done・stopped と failed は、判断の材料なので終端が窓の中なら1本ずつ出す。
 * `idle` は手が止まっている done・stopped の1行、`old-failed` は窓より前に終端した failed の1行。
 * `listed`（1本ずつ）に残すもの: 走行中・返事待ち・lost・窓の中で終端したもの・背景処理を待っているもの・終端した時刻が取れないもの。
 * 窓の判定は `updatedAt` ではなく `managerTerminatedAtMs`。
 */
function classifyManagerForDigest(
  job: TerminatedAtFields,
  awaitingBackground: ManagerAwaitingBackground | undefined,
  since: Date,
  foldOldTerminated = true,
): ManagerDigestFold {
  if (awaitingBackground !== undefined) return 'listed';
  if (job.status !== 'done' && job.status !== 'stopped' && job.status !== 'failed') return 'listed';
  if (job.status !== 'failed' && job.lastFailure === undefined) return 'idle';
  // 窓より前に終端した担当を畳むのは #5331 から。畳まない（`ALTEROID_TOKEN_SAVING_EXCERPT` が無効）なら、失敗の印が付いた担当は終端の時刻を問わず1本ずつ出す
  if (!foldOldTerminated) return 'listed';
  const terminatedAt = managerTerminatedAtMs(job);
  if (terminatedAt === undefined || terminatedAt >= since.getTime()) return 'listed';
  return job.status === 'failed' ? 'old-failed' : 'idle';
}

/**
 * 要約の形（#4938 の案2）。`counts` は定期の依頼の tick 用で、担当の節と継続中の依頼の節だけを中身ごと出し、
 * 他の節は件数の行にまとめる。
 */
export type DigestShape = 'full' | 'counts';

interface ActivityDigestOptions {
  /** 省略は `full`。 */
  shape?: DigestShape;
  /**
   * 履歴の節を抑える節約（#5331 の窓より前に終端した担当の畳み・#5332 の履歴系の節の上限）を掛けるか。省略は掛ける。
   * `false` は節約の前の形: 本文の形を `MAX_ITEMS` 件まで、失敗の印が付いた担当は終端の時刻を問わず1本ずつ出す。
   */
  trimHistory?: boolean;
  /**
   * 「聞かずに決めたこと」「記憶の更新」「届いた外部イベント」の一覧を、`trimHistory` が有効でも `MAX_ITEMS` 件まで出すか。省略は出さない（5 件に縮める）。
   * 日報が `true` を渡す: 日報は人間が普段読む唯一の層で、聞かずに決めたことを人間が後から読んで否定できることが最終承認の実体のため（2026-11-17 のレビューでの判断。オーナーには未確認）。
   * 担当の節の抜粋（`DIGEST_MANAGER_EXCERPT_LIMIT`）はこの欄では戻さない（日報でも 80 字でよいと決めてある）。
   */
  keepOversightHistory?: boolean;
}

// 件数の形の要約の断り（`DIGEST_COUNTS_TOOLS_NOTE`）と、手が止まっている担当の行の読み方（`DIGEST_IDLE_MANAGERS_NOTE`）の全文は
// turn-readings.ts に移した（システムプロンプトに1度だけ置く）。要約には参照だけを残す
export { DIGEST_COUNTS_TOOLS_NOTE } from './turn-readings.js';

/** 件数の形の要約（#4938 の案2）で、件数だけにした節の中身は道具で引けることを指す参照。 */
export const DIGEST_COUNTS_TOOLS_REF = readingRef(READING.digestCounts);

/** 手が止まっている担当の行の次に出す参照（依頼と直近の報告を載せていないこと）。 */
const DIGEST_IDLE_MANAGERS_REF = readingRef(READING.digestIdleManagers);

/** 継続中の依頼の節の見出しの先頭と、1件の2行目（状態の行）の前置き。 */
export const STANDING_SECTION_HEADING_HEAD = '## 継続中の依頼';
export const STANDING_LAST_RUN_LABEL = '前回動いた時刻: ';

/**
 * 継続中の依頼の節の1件（2行）。
 */
export function renderStandingRow(
  plan: Pick<ScheduledRequest, 'kind' | 'spec' | 'request' | 'lastRunAt'>,
): string {
  return (
    `- ${plan.kind}（${describeScheduleSpec(plan.spec)}）${brief(plan.request)}` +
    `\n  ${STANDING_LAST_RUN_LABEL}${plan.lastRunAt ?? '（まだ一度も動いていない）'}`
  );
}

/** 全文の要約の件数の行（先頭）。 */
export const DIGEST_COUNTS_LINE_HEAD = '- 件数: ';

// 件数の行の項目
const COUNT_ITEMS: readonly { prefix: string; suffix: string }[] = [
  { prefix: '人間の発言 ', suffix: '' },
  { prefix: '回答待ち ', suffix: '' },
  { prefix: 'エスカレーション ', suffix: '' },
  { prefix: '委譲（この期間に動いた）', suffix: ' 本' },
  { prefix: '自分で決めたこと ', suffix: '' },
  { prefix: '記憶の更新 ', suffix: '' },
  { prefix: '外部イベント（日誌の行数）', suffix: '' },
  { prefix: '委譲側のツール実行 ', suffix: '' },
  { prefix: '自分の手（委譲せず使った道具）', suffix: '' },
  { prefix: '継続中の依頼 ', suffix: '' },
];

function countItem(index: number, value: number): string {
  const item = COUNT_ITEMS[index];
  if (item === undefined) throw new Error(`件数の項目が無い: ${String(index)}`);
  return `${item.prefix}${String(value)}${item.suffix}`;
}

export type UnobservedReportState = 'none' | 'failure-wrapped' | 'delivered';

type JudgementRank = 0 | 1 | 2;

// 新しい値（`3`）を与えない: 群2の中に「`failed` 全部 → `done`/`stopped` 全部」という4つ目の群を黙って作るため
export const JUDGEMENT_RANK_NOT_APPLICABLE = 2 satisfies JudgementRank;

export interface UnobservedOutcomeInput {
  status: JobStatus;
  lastReport?: string;
  lastFailure?: Job['lastFailure'];
}

interface UnobservedOutcome {
  reportState: UnobservedReportState;
  rank: JudgementRank;
}

// 順位を PR の有無で付けない: 依頼の種類によって系統的に間違える（調査だけを頼んだ委譲は PR が無くても価値が高い）ため
export function classifyUnobservedOutcome(
  manager: UnobservedOutcomeInput,
): UnobservedOutcome | null {
  if (!isManagerOutcomeUnobserved(manager.status)) return null;
  const reportState: UnobservedReportState =
    manager.lastReport === undefined
      ? 'none'
      : manager.lastFailure === undefined
        ? 'delivered'
        : 'failure-wrapped';
  const rank: JudgementRank =
    reportState === 'none' ? 0 : reportState === 'failure-wrapped' ? 1 : 2;
  return { reportState, rank };
}

// `manager_list` が行の中の固定の一文を畳むとき、行の字面と突き合わせるために出す（字面をあちらで写さない）
export function describeReportState(state: UnobservedReportState): string {
  switch (state) {
    case 'none':
      return (
        '⚠ 終端までに本文が1文字も届いていない。' +
        'この委譲が何をしたかは、この一覧からは1文字も読めない' +
        '（台帳の報告欄は一度でも届けば残る欄なので、「まだ読んでいない」ではなく「届いていない」である）。'
      );
    case 'failure-wrapped':
      return (
        '⚠ 届いている本文は runner が包んだエラー文であって報告ではない（Issue #714）。' +
        '中身を完遂の報告として読まないこと。'
      );
    case 'delivered':
      return (
        '⚠ 本文は届いているが、完遂した報告とは限らない。' +
        '終端の直前に「喋っただけの本文」がそのまま報告として出る経路が runner に在り、' +
        '台帳からはこの2つを区別できない。'
      );
  }
}

// 対象外では `null` を返す: 一覧は文字数の予算に張り付いていて、行を1本増やすと出る件数が減るため
export function describeUnobservedOutcome(manager: UnobservedOutcomeInput): string | null {
  const outcome = classifyUnobservedOutcome(manager);
  if (outcome === null) return null;
  return describeReportState(outcome.reportState);
}

export interface EscalationGroup {
  approvalId: string;
  question: string;
  managerId: string | undefined;
  // 呼び出し側が `at` で明示的に並べ直す: `journal.list()` の降順の契約への暗黙の依存をこのファイルの外へ置かないため
  at: string;
  // いちばん新しい `at` の行を採る: 古い行が新しい行を上書きして answer が後退するのを防ぐため
  answeredInWindow: { answer: string; at: string } | undefined;
  withdrawnInWindow: { reason: string; at: string } | undefined;
}

function groupEscalations(
  entries: readonly Extract<JournalEntry, { type: 'escalation' }>[],
): EscalationGroup[] {
  const byId = new Map<string, EscalationGroup>();
  for (const entry of entries) {
    const existing = byId.get(entry.approvalId);
    let answeredInWindow = existing?.answeredInWindow;
    if (
      entry.answer !== undefined &&
      (answeredInWindow === undefined || compareIsoInstant(entry.at, answeredInWindow.at) > 0)
    ) {
      answeredInWindow = { answer: entry.answer, at: entry.at };
    }
    let withdrawnInWindow = existing?.withdrawnInWindow;
    if (
      entry.withdrawnAt !== undefined &&
      (withdrawnInWindow === undefined || compareIsoInstant(entry.at, withdrawnInWindow.at) > 0)
    ) {
      withdrawnInWindow = { reason: entry.withdrawnReason ?? '', at: entry.at };
    }
    byId.set(entry.approvalId, {
      approvalId: entry.approvalId,
      question: existing?.question ?? entry.question,
      managerId: existing?.managerId ?? entry.managerId,
      at:
        existing === undefined || compareIsoInstant(entry.at, existing.at) > 0
          ? entry.at
          : existing.at,
      answeredInWindow,
      withdrawnInWindow,
    });
  }
  return [...byId.values()];
}

// `managerId` の有無で id 空間を区別する: 取り違えると、読み手が別の id 空間へ同じ意味で問い合わせて空振りするため
function escalationIdLabel(group: EscalationGroup): string {
  if (group.managerId !== undefined) {
    return `requestId: ${group.approvalId}（マネージャー ${group.managerId} 発。承認待ちキューの id ではない）`;
  }
  return `id: ${group.approvalId}`;
}

// 日誌の行だけでは決めない: 窓の外で回答された場合と本当に未回答の場合を日誌だけでは区別できず、権威ある出所は承認待ちキューのため
// キューを引くのは表示する分（`MAX_ITEMS` 件まで）に絞る: キューは単調に増え、全件を毎回引くと digest 1回のコストが増えるため
// キューにも `managerId` も無い状態をどちらかへ倒さない: 判定できないという3つ目の状態として出す
async function describeEscalationState(
  stores: Stores,
  group: EscalationGroup,
  pendingById: ReadonlyMap<string, PendingApproval>,
): Promise<string> {
  if (group.answeredInWindow !== undefined) {
    return `回答: ${brief(group.answeredInWindow.answer, 80)}`;
  }
  // 取り下げを `pendingById.has` より先に確かめる: 催促する相手がいないため
  if (group.withdrawnInWindow !== undefined) {
    return `取り下げ: ${brief(group.withdrawnInWindow.reason, 80)}`;
  }
  if (pendingById.has(group.approvalId)) {
    return '未回答（承認待ちキューに在る。下の「人間の回答待ち」に同じ id で出ている）';
  }
  let approval: PendingApproval | null;
  try {
    approval = await stores.jobs.getApproval(group.approvalId);
  } catch (error) {
    // 一覧全体を落とさない: この1件だけ「在るが読めない」と出す
    if (!(error instanceof UnreadableApprovalError)) throw error;
    return '承認待ちキューに行は在るが読めない形で入っている（壊れた行。消されたのではない。回答済みかどうかも判定できない）';
  }
  if (approval !== null) {
    // 取り下げを先に見る: `withdrawnAt` の行は `answer` を持たないので、後回しにすると破損の分岐に誤って落ちるため
    if (approvalStateOf(approval) === 'withdrawn') {
      return (
        `この期間の日誌には取り下げ前の行しか無いが、承認待ちキューでは既に取り下げ済み` +
        `（この期間の外で取り下げられた）: ${brief(approval.withdrawnReason ?? '（理由の記録なし）', 80)}`
      );
    }
    const answerText =
      approval.answer === undefined
        ? '（回答の本文が無い記録——answeredAt はあるが answer が欠けている。台帳の破損の可能性がある）'
        : brief(approval.answer, 80);
    return (
      `この期間の日誌には未回答の行しか無いが、承認待ちキューでは既に回答済み` +
      `（この期間の外で回答された）: ${answerText}`
    );
  }
  if (group.managerId !== undefined) {
    return `未回答（マネージャー ${group.managerId} 発の確認。承認待ちキューには載らない設計——欠落ではない）`;
  }
  return '判定できない（承認待ちキューに見つからず、マネージャー発でもない）';
}

// `total` ではなく実際に出した件数（`shown`）から引く: 切る件数が定数から離れた日に、出した数と合図の数が食い違っても読んだ側から気づけないため
function omitted(total: number, shown: number, where: string): string[] {
  if (total <= shown) return [];
  return [`- …ほか ${total - shown} 件（${where}）`];
}

// `since` だけでなく `until` まで書く: `journal_read` も新しい順に返し、手前の最新分が `limit` を食い尽くして狙った時刻に届かないため
function journalWhere(type: JournalEntry['type']): string {
  return (
    `新しい側だけ出している。続きは \`journal_read\` に types=["${type}"] と until を渡して掘る` +
    '（あちらも予算で打ち切り、残りの件数が本文に出る）'
  );
}

function createSourceTally(maxKeys: number) {
  const counts = new Map<string, number>();
  let overflowCount = 0;
  return {
    push(source: string): void {
      const current = counts.get(source);
      if (current !== undefined) {
        counts.set(source, current + 1);
        return;
      }
      if (counts.size >= maxKeys) {
        overflowCount += 1;
        return;
      }
      counts.set(source, 1);
    },
    // 同数は source 名の昇順: `Map` の反復順は挿入順に依存し、出力の並びが実行のたびに変わるため
    get rows(): { source: string; count: number }[] {
      return Array.from(counts, ([source, count]) => ({ source, count })).sort((a, b) => {
        if (a.count !== b.count) return b.count - a.count;
        return compareCodeUnits(a.source, b.source);
      });
    },
    get overflowCount(): number {
      return overflowCount;
    },
  };
}

interface ExternalSourceBreakdown {
  source: string;
  distinctSummaries: number;
  topSummaryCount: number;
}

// `summary` を正規化して寄せない: 揺れを吸収する判定を足すほど、「何をもって同じ本文としたか」が曖昧になるため
function summarizeExternalSources(
  externals: readonly Extract<JournalEntry, { type: 'external_event' }>[],
): ExternalSourceBreakdown[] {
  const summariesBySource = new Map<string, string[]>();
  for (const entry of externals) {
    const list = summariesBySource.get(entry.source);
    if (list === undefined) summariesBySource.set(entry.source, [entry.summary]);
    else list.push(entry.summary);
  }

  const rows: ExternalSourceBreakdown[] = [];
  for (const [source, summaries] of summariesBySource) {
    const countBySummary = new Map<string, number>();
    for (const summary of summaries) {
      countBySummary.set(summary, (countBySummary.get(summary) ?? 0) + 1);
    }
    rows.push({
      source,
      distinctSummaries: countBySummary.size,
      topSummaryCount: Math.max(...countBySummary.values()),
    });
  }

  rows.sort((a, b) => {
    if (a.topSummaryCount !== b.topSummaryCount) return b.topSummaryCount - a.topSummaryCount;
    return compareCodeUnits(a.source, b.source);
  });
  return rows;
}

// 4軸ともここを通す: 値が増えた日に、ここだけ書き忘れないため
// 省いた件数は `MAX_ITEMS` ではなく実際に出した件数から引く: 定数から離れた日に、出した数と合図の数が食い違っても読んだ側から気づけないため
function usageOmitted(total: number, shown: number, axis: string, unit: string): string {
  if (total <= shown) return '';
  return (
    `…ほか ${total - shown} ${unit}` +
    // `axis` だけ渡す: 省略すれば `usage_read` は先頭から出るため
    `（\`usage_read\` に axis="${axis}" を渡すと続きから辿れる）`
  );
}

// 件数を保持配列の `.length` から取らない: 保持の上限に当たった日だけ件数が静かに減るため
function createRetainBucket<T>(retainLimit: number) {
  const retained: T[] = [];
  let count = 0;
  return {
    push(entry: T): void {
      count += 1;
      if (retained.length < retainLimit) retained.push(entry);
    },
    get count(): number {
      return count;
    },
    get retained(): readonly T[] {
      return retained;
    },
  };
}

// 件数の値を焼き込まず定数名で指す: AGENTS.md「数を生成物へ焼き込まない」に従うため
const JOURNAL_SCAN_TRUNCATED_NOTICE =
  '⚠ この期間の日誌が多く、走査を `DIGEST_JOURNAL_SCAN_LIMIT` 件で打ち切った。' +
  'これより下の件数・一覧は、日誌の新しい側から読んだ範囲のものである' +
  '（実際はもっと多い可能性がある）。新しい側から読んでいるので、新しいものは' +
  '1件も落ちていない——足りないとすれば古い側である。';

// ツール実行の件数は打ち切りの外で数えているので、そのことを言う: 言わないと、窓の全部を数えた件数まで「足りないかもしれない」と読めるため
const TOOL_USE_COUNTED_IN_FULL_NOTICE =
  'ただし「ツール実行」の2つの件数は、この走査とは別に窓の全部を数えたもので、打ち切りの影響を受けない。';

const ESCALATION_RETAIN_CAPPED_NOTICE =
  '- ⚠ エスカレーションの件数は少なく出ている可能性がある（保持の上限に当たり、束ねた元の行を全部は読んでいない）';

// 以下は要約の中の固定の注記（#4937）
const EXTERNAL_EVENT_NOTE =
  'この件数は届いた合図の実数ではない —— 受信箱を通った合図は配達のたびに1行' +
  '書かれ（配り直し・畳んでターンを起こさない回も含む）、デーモンが受信箱を' +
  '通さず直接書く行（source `runner` / `boot-storage-footprint` / `boot-tool-search`）も混ざる。';
// 「使った分」の推定値の注記は、台帳の全文（`USAGE_ESTIMATE_NOTICE`）ではなく短い1行にする: 毎回同じ固定文で、全文は `usage_read` の説明と応答にある。
// 「請求明細ではない」は落とさない（確定した金額に読まれるため）
const USAGE_ESTIMATE_DIGEST_LINE = '- 推定値（請求明細ではない。詳しくは `usage_read`）';
export const SOURCE_TALLY_HEADING =
  '**発行元（source）別の件数（正確な総数。上限 `DIGEST_SOURCE_TALLY_LIMIT`=' +
  `${DIGEST_SOURCE_TALLY_LIMIT} 発行元まで追跡する）**`;
const BODY_SHAPE_NOTE_TAIL =
  '「本文の種類」は `summary` の完全一致で数える（末尾に畳んだ件数などの可変値が' +
  '付くことがあるため、完全一致は同じ出来事を過大に分けうる。正規化はしていない）。';

/** 待ち行列の先頭の節の見出しの先頭（#5469 P6b）。 */
export const TASK_QUEUE_SECTION_HEADING_HEAD = '## 待ち行列の先頭';

// ここから `buildActivityDigest` の節を組む段。材料（台帳・日誌の読み出し）は `buildActivityDigest` が読み、値だけをここへ渡す。
// 状態も時計も読まない純関数で、返すのは行の配列（`buildActivityDigest` が `sections` へ足す）。
// 同じファイルに置く理由: `brief` / `omitted` / `journalWhere` / `describeLastFailureLine` などこのファイルの中の道具を使い、
// 別のファイルへ出すと `digest.ts` との間に実行時の循環ができるため。

/** 継続中の依頼の節。出ないときは `[]`。全体の形と定期の依頼の形（`counts`）で同じものを使う。 */
export function renderStandingSection(
  standing: readonly ScheduledRequest[],
  unreadableStandingNote: string | null,
): string[] {
  if (standing.length === 0 && unreadableStandingNote === null) return [];
  const lines = [
    '',
    `${STANDING_SECTION_HEADING_HEAD}（時刻が来れば届く。前回からの続きがあるか見ること）`,
  ];
  const shownStanding = standing.slice(0, MAX_ITEMS);
  for (const plan of shownStanding) lines.push(renderStandingRow(plan));
  if (standing.length > 0) {
    lines.push(...omitted(standing.length, shownStanding.length, '`schedule_list` で全部見える'));
  }
  if (unreadableStandingNote !== null) lines.push(`- ${unreadableStandingNote}`);
  return lines;
}

export interface ManagersSectionInput {
  /** 並べ直し済みの担当（走行中・返事待ちが先。`buildActivityDigest` が窓で絞って並べる）。 */
  managers: readonly Job[];
  unreadableJobNote: string | null;
  liveness: ManagerLiveness | undefined;
  awaitingBackground: ManagerAwaitingBackgroundMap | undefined;
  since: Date;
  /** 窓より前に終端した担当を畳むか（`ActivityDigestOptions.trimHistory` が `false` でないとき）。 */
  foldOldTerminated: boolean;
  /** 1本ごとの依頼と直近の報告の抜粋の上限（字）。 */
  excerptLimit: number;
}

/** マネージャーの節。出ないときは `[]`。全体の形と定期の依頼の形（`counts`）で同じものを使う。 */
export function renderManagersSection(input: ManagersSectionInput): string[] {
  const {
    managers,
    unreadableJobNote,
    liveness,
    awaitingBackground,
    since,
    foldOldTerminated,
    excerptLimit,
  } = input;
  if (managers.length === 0 && unreadableJobNote === null) return [];
  const lines = ['', '## マネージャー（走行中・返事待ちから先に出す）'];
  // #4938 の案1: 手が止まっている担当（done・stopped）は1本ずつ出さず、本数と id だけの1行に畳む
  // 窓より前に終端した failed は別の行に畳む（failed と見えるように）。窓の判定は `updatedAt` ではなく終端の時刻（`classifyManagerForDigest`）
  const foldOf = new Map(
    managers.map((job) => [
      job,
      classifyManagerForDigest(job, awaitingBackground?.get(job.id), since, foldOldTerminated),
    ]),
  );
  const foldedManagers = managers.filter((job) => foldOf.get(job) === 'idle');
  const oldFailedManagers = managers.filter((job) => foldOf.get(job) === 'old-failed');
  const listedManagers = managers.filter((job) => foldOf.get(job) === 'listed');
  const shownManagers = listedManagers.slice(0, MAX_ITEMS);
  for (const job of shownManagers) {
    lines.push(
      `- ${job.id} [${describeManagerState(job.status, liveness?.get(job.id), awaitingBackground?.get(job.id))}] ${brief(job.request ?? job.summary, excerptLimit)}` +
        (job.lastReport === undefined
          ? ''
          : `\n  直近の報告: ${brief(job.lastReport, excerptLimit)}`) +
        describeLastFailureLine(job.lastFailure),
    );
  }
  if (listedManagers.length > 0) {
    lines.push(
      ...omitted(
        listedManagers.length,
        shownManagers.length,
        '`manager_list` で状態を見る。あちらも入る分までで、残りの件数が本文に出る',
      ),
    );
  }
  if (foldedManagers.length > 0) {
    // id の並びにも上限を置く（一覧の節と同じ `MAX_ITEMS`）: 終わった担当が溜まるほど1行が伸びるため
    const foldedIds = foldedManagers.slice(0, MAX_ITEMS).map((job) => job.id);
    const foldedRest = foldedManagers.length - foldedIds.length;
    lines.push(
      `- 手が止まっている担当（done・stopped）${foldedManagers.length} 本: ${foldedIds.join(', ')}` +
        (foldedRest === 0 ? '' : ` …ほか ${foldedRest} 件`),
      DIGEST_IDLE_MANAGERS_REF,
    );
  }
  if (oldFailedManagers.length > 0) {
    const oldFailedIds = oldFailedManagers.slice(0, MAX_ITEMS).map((job) => job.id);
    const oldFailedRest = oldFailedManagers.length - oldFailedIds.length;
    lines.push(
      `- 終端して窓より前の failed ${oldFailedManagers.length} 本: ${oldFailedIds.join(', ')}` +
        (oldFailedRest === 0 ? '' : ` …ほか ${oldFailedRest} 件`),
      '失敗の中身と依頼・報告は、ここには載せていない。`manager_list`（`q` で依頼文から探せる）/ `manager_report`（依頼文・報告の全文）で引ける。',
    );
  }
  if (unreadableJobNote !== null) lines.push(`- ${unreadableJobNote}`);
  return lines;
}

export interface DigestOpeningInput {
  since: Date;
  until: Date;
  /** 走査を打ち切ったときだけ、その名乗り（出さないときは `undefined`）。 */
  journalScanTruncatedNotice: string | undefined;
  /** 件数の行の項目（`COUNT_ITEMS` の順）。 */
  counts: {
    humanTurns: number;
    pending: number;
    escalations: number;
    managers: number;
    decisions: number;
    memoryUpdates: number;
    externals: number;
    delegatedToolUses: number;
    cloneToolUses: number;
    standing: number;
  };
  escalationRetainCapped: boolean;
  /** 読めない行の件数（0 のときは行を作らない）。 */
  unreadable: { jobs: number; approvals: number; schedules: number };
}

/** 全体の形の先頭: 期間・打ち切りの名乗り・件数の1行・保持の上限の注記・読めない行の件数。 */
export function renderDigestOpening(input: DigestOpeningInput): string[] {
  const { since, until, journalScanTruncatedNotice, counts, escalationRetainCapped, unreadable } =
    input;
  return [
    `期間: ${since.toISOString()} 〜 ${until.toISOString()}`,
    ...(journalScanTruncatedNotice === undefined ? [] : [journalScanTruncatedNotice]),
    '',
    // 件数は1行にまとめる（毎回同じ14行・約370字の枠を畳む）。0 も書く: 取れている軸の 0 は「無かった」という情報で、行ごと消すと取れていないのと区別が付かないため。
    // 次の行動のきっかけになる件数（回答待ち・エスカレーション）は先頭側に置く。`externals.length` ではなく `externalsCount` を出す: 上限に当たっている回に、黙って少なく出るため
    `${DIGEST_COUNTS_LINE_HEAD}${[
      countItem(0, counts.humanTurns),
      countItem(1, counts.pending),
      countItem(2, counts.escalations),
      countItem(3, counts.managers),
      countItem(4, counts.decisions),
      countItem(5, counts.memoryUpdates),
      countItem(6, counts.externals),
      countItem(7, counts.delegatedToolUses),
      countItem(8, counts.cloneToolUses),
      countItem(9, counts.standing),
    ].join(' / ')}`,
    ...(escalationRetainCapped ? [ESCALATION_RETAIN_CAPPED_NOTICE] : []),
    // 0件のときは行を作らない: 0 の行は「読めない行は無い」と読めてしまうため
    ...(unreadable.jobs === 0
      ? []
      : [`- 読めない委譲（壊れた行。上の本数には入っていない）: ${unreadable.jobs} 件`]),
    ...(unreadable.approvals === 0
      ? []
      : [`- 読めない承認待ち（壊れた行。上の件数には入っていない）: ${unreadable.approvals} 件`]),
    ...(unreadable.schedules === 0
      ? []
      : [
          `- 読めない継続中の依頼（壊れた行。上の件数には入っていない）: ${unreadable.schedules} 件`,
        ]),
  ];
}

/** 待ち行列の先頭の節（#5469 P6b）。並びは `stores.tasks.list()` のまま。0件でも件数の行は出す（0 は「無かった」という情報）。`nowMs` は滞留の古さの基準時刻。 */
export function renderTaskQueueSection(
  taskList: TaskList,
  nowMs: number,
  namelessWaiting?: readonly string[],
): string[] {
  return [
    '',
    TASK_QUEUE_SECTION_HEADING_HEAD,
    ...describeTaskQueueHead(taskList, {
      limit: TASK_QUEUE_HEAD_LIMIT,
      nowMs,
      ...(namelessWaiting === undefined ? {} : { namelessWaiting }),
    }),
  ];
}

/**
 * 待ち行列の先頭に足す、待つ相手の居ない waiting の行。委譲と承認待ちはこの digest が既に読んだ分を使う（台帳を2回読まない）。
 * 日誌を引くのは先頭の数件だけで、読めなかった回は 0 件と書かず「判定できなかった」と断る。
 */
async function namelessWaitingLinesFor(
  stores: Pick<Stores, 'journal'>,
  taskList: TaskList,
  ledger: WaitingCounterpartLedger,
): Promise<string[]> {
  try {
    return describeNamelessWaitingLines(
      await readNamelessWaiting(stores.journal, taskList.entries, ledger),
    );
  } catch {
    return describeNamelessWaitingLines('failed');
  }
}

/** エスカレーションの節の1行ぶんの材料: 束ねた問いと、その状態の文（状態は `describeEscalationState` が台帳を引いて作る）。 */
export interface EscalationRow {
  group: EscalationGroup;
  state: string;
}

/**
 * エスカレーションの節。`total` は束ねた問いの総数、`shown` は出す分（先頭 `MAX_ITEMS` 件までに切った後）。
 * 状態は台帳（承認待ちキュー）を引くので、切った後の分だけを `buildActivityDigest` が引いて渡す。
 */
export function renderEscalationSection(total: number, shown: readonly EscalationRow[]): string[] {
  if (total === 0) return [];
  const lines = ['', '## エスカレーション'];
  for (const { group, state } of shown) {
    // 行そのものに id を出す: 状態の文言が「同じ id で出ている」と言うので、突き合わせる id を読み手が質問文から探すことになるため
    lines.push(`- ${brief(group.question)} → ${state}（${escalationIdLabel(group)}）`);
  }
  lines.push(...omitted(total, shown.length, journalWhere('escalation')));
  return lines;
}

export interface CountsDigestInput {
  since: Date;
  until: Date;
  journalScanTruncated: boolean;
  /** 継続中の依頼の節・マネージャーの節の行（全体の形と同じもの）。 */
  standingLines: readonly string[];
  managerLines: readonly string[];
  pending: number;
  escalations: number;
  decisions: number;
  memoryUpdates: number;
  externals: number;
  humanTurns: number;
  taskList: TaskList;
  unreadable: { approvals: number; tasks: number };
}

/** 件数の形の要約（#4938 の案2）の全文。担当の節と継続中の依頼の節だけを中身ごと出し、他の節は件数の行にまとめる。 */
export function renderCountsDigest(input: CountsDigestInput): string {
  // 担当・継続中の依頼の読めない行は、2節が自分の断りを持っている。
  const unreadableParts = [
    ['承認待ち', input.unreadable.approvals],
    ['待ち行列の task', input.unreadable.tasks],
  ] as const;
  const unreadableLine = unreadableParts
    .filter(([, count]) => count > 0)
    .map(([label, count]) => `${label} ${count}`)
    .join(' / ');
  return [
    `期間: ${input.since.toISOString()} 〜 ${input.until.toISOString()}`,
    ...(input.journalScanTruncated ? [JOURNAL_SCAN_TRUNCATED_NOTICE] : []),
    ...input.standingLines,
    ...input.managerLines,
    '',
    `- 回答待ち ${input.pending}` +
      ` / エスカレーション ${input.escalations}` +
      ` / 聞かずに決めたこと ${input.decisions} / 記憶の更新 ${input.memoryUpdates}` +
      ` / 外部イベント ${input.externals}` +
      ` / 人間からの発言 ${input.humanTurns}`,
    // 待ち行列の件数の行は出さない: 定期の依頼の tick は断り書き（`taskQueueNoticeFor`）が先頭に同じ件数の行（`describeTaskQueueHead`）を持ち、同じ入力に同じ数が2回載るため
    // 0件のときは行を作らない: 0 の行は「読めない行は無い」と読めてしまうため
    ...(unreadableLine === ''
      ? []
      : [`- 読めない行（壊れた行。上の件数には入っていない）: ${unreadableLine}`]),
    DIGEST_COUNTS_TOOLS_REF,
  ].join('\n');
}

// `liveness` を必須にしない: 省略時は全件 `/セッション不明` になり、黙って「繋がっている」と名乗らないため
// `awaitingBackground` を必須にしない: 省略時は何も書き足さず、取れていないことを「手が空いている」と偽らないため
export async function buildActivityDigest(
  stores: Stores,
  window: DigestWindow,
  liveness?: ManagerLiveness,
  awaitingBackground?: ManagerAwaitingBackgroundMap,
  options: ActivityDigestOptions = {},
): Promise<string> {
  const until = window.until ?? new Date(Date.now() + 1);
  const sinceIso = window.since.toISOString();
  const untilIso = until.toISOString();

  // 読めない委譲の行（`listJobs()` が飛ばしたもの）を消さない。台帳の読みは1回にする（pg は口ごとに全行の scan が走るため）
  const { jobs, unreadable: unreadableJobs } = await stores.jobs.listJobsWithUnreadable();
  const unreadableJobNote = describeUnreadableJobs(unreadableJobs);
  // `pendingOnly` を外さない: 承認待ちキューの行を消す口が無く、全件を毎回引くと digest 1回のコストが単調に増えるため
  const approvalList = await stores.jobs.listApprovals({ pendingOnly: true });
  const pending = approvalList.entries;
  const unreadableApprovalNote = describeUnreadableApprovals(approvalList.unreadable);
  const pendingById = new Map(pending.map((approval) => [approval.id, approval] as const));
  const standingList = await stores.schedules.list();
  const standing = standingList.entries;
  const unreadableStandingNote = describeUnreadableSchedules(standingList.unreadable);
  // 継続中の依頼・待ち行列の未了を期間で切らない: 切ると、2日前に頼まれてまだ手を付けていない仕事だけが静かに落ちるため
  // 待ち行列は `list()` の並びのまま持つ（器は並べ直さない）
  const taskList = await stores.tasks.list();

  // 境界を JS 側で切り直す: `JournalQuery.until` は含む側で `DigestWindow.until` は含まない。クエリ側を外すと OOM に戻り、JS 側を外すと境界のミリ秒が1件ずれるため
  const withinWindow = (entry: JournalEntry): boolean => compareIsoInstant(entry.at, untilIso) < 0;

  // `exchange` は別の走査にする: `JournalQuery.with` は `exchange` にしか効かない契約で、他の種別と1本に混ぜると契約に無い動きになるため
  let humanTurnsCount = 0;
  const exchangeScan = await scanJournalPages(
    stores.journal,
    { types: ['exchange'], with: ['human'], since: sinceIso, until: untilIso, order: 'desc' },
    (page) => {
      for (const entry of page) {
        if (entry.type !== 'exchange' || !withinWindow(entry)) continue;
        if (entry.role === 'inbound') humanTurnsCount += 1;
      }
    },
    { maxScanned: DIGEST_JOURNAL_SCAN_LIMIT },
  );

  const decisionBucket =
    createRetainBucket<Extract<JournalEntry, { type: 'decision' }>>(DIGEST_RETAIN_LIMIT);
  let routineDecisionsCount = 0;
  const escalationBucket =
    createRetainBucket<Extract<JournalEntry, { type: 'escalation' }>>(DIGEST_RETAIN_LIMIT);
  const memoryUpdateBucket =
    createRetainBucket<Extract<JournalEntry, { type: 'memory_update' }>>(DIGEST_RETAIN_LIMIT);
  const externalBucket =
    createRetainBucket<Extract<JournalEntry, { type: 'external_event' }>>(DIGEST_RETAIN_LIMIT);
  const externalSourceTally = createSourceTally(DIGEST_SOURCE_TALLY_LIMIT);
  // ツール実行を層（`actor`）で分ける: 1つの数にまとめると、委譲した量として読める数がクローン自身の手の量で膨らみ、委譲の判断が狂うため
  let cloneToolUsesCount = 0;
  let delegatedToolUsesCount = 0;

  // `tool_use` を走査から外す: 窓の行の大半は `tool_use` で、使うのは層ごとの件数だけなのに、頁ごとに全件を本文（道具の入力）ごと運んでいたため。
  // 口の `until` は含む側なので `until` の1ms 前を渡す: `withinWindow`（`until` を含まない）と同じ答えにするため。`at` はミリ秒精度で、1ms 前までが「`until` より前」の全部になる
  const counted = await stores.journal.countToolUsesByActor({
    since: sinceIso,
    until: new Date(until.getTime() - 1).toISOString(),
  });
  for (const { actor, count } of counted) {
    if (isCloneActor(actor)) cloneToolUsesCount += count;
    else delegatedToolUsesCount += count;
  }

  const activityScan = await scanJournalPages(
    stores.journal,
    {
      types: ['decision', 'escalation', 'memory_update', 'external_event'],
      since: sinceIso,
      until: untilIso,
      order: 'desc',
    },
    (page) => {
      for (const entry of page) {
        if (!withinWindow(entry)) continue;
        switch (entry.type) {
          case 'decision':
            // 定型の行は保持の枠（`DIGEST_RETAIN_LIMIT`）に入れず別に数える: 判断の材料の行を押し出さないため
            if (entry.routine === true) routineDecisionsCount += 1;
            else decisionBucket.push(entry);
            break;
          case 'escalation':
            escalationBucket.push(entry);
            break;
          case 'memory_update':
            memoryUpdateBucket.push(entry);
            break;
          case 'external_event':
            externalBucket.push(entry);
            // `retained` の上限の外で数える: 内側で数えると `DIGEST_RETAIN_LIMIT` を超えた日に保持した行だけを数える形に戻るため
            externalSourceTally.push(entry.source);
            break;
        }
      }
    },
    { maxScanned: DIGEST_JOURNAL_SCAN_LIMIT },
  );

  const journalScanTruncated = exchangeScan.truncated || activityScan.truncated;
  const journalScanTruncatedNotice = `${JOURNAL_SCAN_TRUNCATED_NOTICE}${TOOL_USE_COUNTED_IN_FULL_NOTICE}`;

  const decisions = decisionBucket.retained;
  const decisionsCount = decisionBucket.count;
  // `approvalId` で束ねる: 日誌は追記専用で、同じ問いが「未回答」と「回答あり」の両方として並ぶため
  const escalationGroups = groupEscalations(escalationBucket.retained).sort((a, b) =>
    b.at.localeCompare(a.at),
  );
  const escalationRetainCapped = escalationBucket.count > escalationBucket.retained.length;
  const memoryUpdates = memoryUpdateBucket.retained;
  const memoryUpdatesCount = memoryUpdateBucket.count;
  const externals = externalBucket.retained;
  const externalsCount = externalBucket.count;

  // `isManagerInFlight` を書き下ろさない: `manager_list` と同じ分け方を使うため
  const inFlight = isManagerInFlight;
  // 並べ直す: 材料の順序は器ごとに違い、並べ直さないと期間の外から拾った走行中・返事待ちが古い `done` に押し出されて消えうるため
  const managers = jobs
    .filter((job) => job.updatedAt >= window.since.toISOString() || inFlight(job.status))
    .sort((a, b) => {
      if (inFlight(a.status) !== inFlight(b.status)) return inFlight(a.status) ? -1 : 1;
      return b.updatedAt.localeCompare(a.updatedAt);
    });

  // エスカレーションは束ねた問いの数を出す（日誌の行数ではない）: 1問に「聞いた」「答えた」の2行が付くことがあり、二重に数えるため

  // 担当の節と継続中の依頼の節は、全体の形と定期の依頼の形（`counts`）で同じものを使う: 2つの形で文面がずれると、同じ担当が別の言い方で出るため
  const standingSection = (): string[] => renderStandingSection(standing, unreadableStandingNote);

  const managersSection = (): string[] =>
    renderManagersSection({
      managers,
      unreadableJobNote,
      liveness,
      awaitingBackground,
      since: window.since,
      foldOldTerminated: options.trimHistory !== false,
      excerptLimit: options.trimHistory === false ? 200 : DIGEST_MANAGER_EXCERPT_LIMIT,
    });

  // #4938 の案2: 定期の依頼の tick には、担当の節と継続中の依頼の節だけを中身ごと出し、他の節は件数の行にまとめる。
  // この2節を残す理由: 定期の依頼の指示（`TIMER_REQUEST_INSTRUCTIONS`）が「前回からの続きがあるかを `manager_list` で見る」で、最低限要るのがこの2節のため。
  // 依頼ごとに節を選ぶ欄は足さない: 共通の既定にする決め（2026-10-18）で、依頼の側に節の名前を覚えさせないため。
  // 件数の行に担当の status 別の数・継続中の依頼の数を重ねて載せない: 中身を出した2節と二重になり、食い違って見えるため
  if (options.shape === 'counts') {
    return renderCountsDigest({
      since: window.since,
      until,
      journalScanTruncated,
      standingLines: standingSection(),
      managerLines: managersSection(),
      pending: pending.length,
      escalations: escalationGroups.length,
      decisions: decisionsCount,
      memoryUpdates: memoryUpdatesCount,
      externals: externalsCount,
      humanTurns: humanTurnsCount,
      taskList,
      // 担当・継続中の依頼の読めない行は、上の2節が自分の断りを持っている。
      unreadable: { approvals: approvalList.unreadable.length, tasks: taskList.unreadable.length },
    });
  }

  const sections: string[] = renderDigestOpening({
    since: window.since,
    until,
    journalScanTruncatedNotice: journalScanTruncated ? journalScanTruncatedNotice : undefined,
    counts: {
      humanTurns: humanTurnsCount,
      pending: pending.length,
      escalations: escalationGroups.length,
      managers: managers.length,
      decisions: decisionsCount,
      memoryUpdates: memoryUpdatesCount,
      externals: externalsCount,
      delegatedToolUses: delegatedToolUsesCount,
      cloneToolUses: cloneToolUsesCount,
      standing: standing.length,
    },
    escalationRetainCapped,
    unreadable: {
      jobs: unreadableJobs.length,
      approvals: approvalList.unreadable.length,
      schedules: standingList.unreadable.length,
    },
  });

  const nowMs = Date.now();
  const namelessWaiting = await namelessWaitingLinesFor(
    stores,
    taskList,
    buildWaitingCounterpartLedger({
      jobs,
      jobsUnreadable: unreadableJobs.length,
      approvals: pending,
      approvalsUnreadable: approvalList.unreadable.length,
      nowMs,
    }),
  );
  sections.push(...renderTaskQueueSection(taskList, nowMs, namelessWaiting));

  sections.push(...standingSection());

  sections.push(...managersSection());

  // 履歴の3節（決めたこと・記憶の更新・外部イベント）の件数は `trimHistory` が有効なときだけ縮める: 節約の入り切りに従わせるため。
  // エスカレーションは縮めない: 承認待ちキューに載らないマネージャー発の未回答は、この節にしか出ないため。
  // 日報（`keepOversightHistory`）も縮めない: 人間が後から読んで否定できる材料を減らさないため
  const historyLimit =
    options.trimHistory === false || options.keepOversightHistory === true
      ? MAX_ITEMS
      : DIGEST_BODY_SHAPE_LIMIT;

  appendDecisionsSection(sections, decisions, decisionsCount, routineDecisionsCount, historyLimit);

  // 切った後の分だけ `getApproval` を引く: 切る前の全件に行うと、呼び出し回数が問いの総数に比例するため
  const shownEscalations: EscalationRow[] = [];
  for (const group of escalationGroups.slice(0, MAX_ITEMS)) {
    shownEscalations.push({
      group,
      state: await describeEscalationState(stores, group, pendingById),
    });
  }
  sections.push(...renderEscalationSection(escalationGroups.length, shownEscalations));

  appendPendingSection(sections, pending, unreadableApprovalNote);

  appendMemoryUpdatesSection(sections, memoryUpdates, memoryUpdatesCount, historyLimit);

  appendExternalsSection(
    sections,
    externals,
    externalsCount,
    externalSourceTally,
    options,
    historyLimit,
  );

  sections.push('', ...(await usageSection(stores, window.since, until)));

  return sections.join('\n');
}

/** 要約の全体の形の「聞かずに決めたこと」の節を足す（`buildActivityDigest` から出した）。 */
function appendDecisionsSection(
  sections: string[],
  decisions: readonly Extract<JournalEntry, { type: 'decision' }>[],
  decisionsCount: number,
  routineDecisionsCount: number,
  historyLimit: number,
): void {
  if (decisionsCount > 0 || routineDecisionsCount > 0) {
    sections.push('', '## 聞かずに決めたこと');
    const shownDecisions = decisions.slice(0, historyLimit);
    for (const entry of shownDecisions) {
      sections.push(`- ${entry.at} ${brief(entry.decision)}（根拠: ${brief(entry.grounds, 80)}）`);
    }
    sections.push(...omitted(decisionsCount, shownDecisions.length, journalWhere('decision')));
    if (routineDecisionsCount > 0) {
      sections.push(
        `（器の機構が定型で書いた記録 ${routineDecisionsCount} 件は一覧に入れていない。` +
          '`journal_read` の types=["decision"] で見える）',
      );
    }
  }
}

/** 要約の全体の形の「人間の回答待ち」の節を足す（`buildActivityDigest` から出した）。 */
function appendPendingSection(
  sections: string[],
  pending: readonly PendingApproval[],
  unreadableApprovalNote: string | null,
): void {
  if (pending.length > 0 || unreadableApprovalNote !== null) {
    sections.push('', '## 人間の回答待ち（保留中。他の仕事は進めてよい）');
    const shownPending = pending.slice(0, MAX_ITEMS);
    for (const approval of shownPending) {
      sections.push(
        `- ${approval.id}（${approval.createdAt}）${brief(approval.question)}` +
          (approval.jobId === undefined ? '' : ` [マネージャー ${approval.jobId}]`),
      );
    }
    // 「全部見える」と書く: `approvals_list` は打ち切らないため
    if (pending.length > 0) {
      sections.push(
        ...omitted(pending.length, shownPending.length, '`approvals_list` で全部見える'),
      );
    }
    if (unreadableApprovalNote !== null) sections.push(`- ${unreadableApprovalNote}`);
  }
}

/** 要約の全体の形の「記憶の更新」の節を足す（`buildActivityDigest` から出した）。 */
function appendMemoryUpdatesSection(
  sections: string[],
  memoryUpdates: readonly Extract<JournalEntry, { type: 'memory_update' }>[],
  memoryUpdatesCount: number,
  historyLimit: number,
): void {
  if (memoryUpdatesCount > 0) {
    sections.push('', '## 記憶の更新');
    const shownMemoryUpdates = memoryUpdates.slice(0, historyLimit);
    for (const entry of shownMemoryUpdates) {
      // 無いバイト数を `0` として出さない: 「変化が無かった」と読めてしまうため
      const action = entry.action === undefined ? '' : `/${entry.action}`;
      const change = journalBytesChange(entry);
      const bytes = change === undefined ? '前後バイト数不明（旧形式）' : `${change} バイト`;
      sections.push(
        `- ${entry.slug}（${entry.cause}${action} / ${bytes}）${brief(entry.summary, 120)}`,
      );
    }
    sections.push(
      ...omitted(memoryUpdatesCount, shownMemoryUpdates.length, journalWhere('memory_update')),
    );
  }
}

/** 要約の全体の形の「届いた外部イベント」の節（件数・発行元ごとの数・本文の形）を足す（`buildActivityDigest` から出した）。 */
function appendExternalsSection(
  sections: string[],
  externals: readonly Extract<JournalEntry, { type: 'external_event' }>[],
  externalsCount: number,
  externalSourceTally: ReturnType<typeof createSourceTally>,
  options: ActivityDigestOptions,
  historyLimit: number,
): void {
  if (externalsCount > 0) {
    sections.push('', '## 届いた外部イベント');
    sections.push(EXTERNAL_EVENT_NOTE);
    // 発行元別の件数の表（正確な総数）は縮めない: 一覧を縮めても総数は残すため
    const shownExternals = externals.slice(0, historyLimit);
    for (const entry of shownExternals) {
      sections.push(`- ${entry.source}: ${brief(entry.summary, 120)}`);
    }
    sections.push(
      ...omitted(externalsCount, shownExternals.length, journalWhere('external_event')),
    );

    sections.push('', SOURCE_TALLY_HEADING);
    const bySourceRows = externalSourceTally.rows;
    const shownBySourceRows = bySourceRows.slice(0, MAX_ITEMS);
    for (const row of shownBySourceRows) {
      sections.push(`- ${row.source}: ${row.count} 件`);
    }
    // 畳むときは件数と発行元の数の両方を出す: 片方だけだと「何件消えたか」「何種類消えたか」のどちらかが分からなくなるため
    const foldedSourceRows = bySourceRows.slice(shownBySourceRows.length);
    if (foldedSourceRows.length > 0) {
      const foldedCount = foldedSourceRows.reduce((sum, row) => sum + row.count, 0);
      sections.push(`- その他: ${foldedCount} 件（${foldedSourceRows.length} の発行元）`);
    }
    if (externalSourceTally.overflowCount > 0) {
      sections.push(
        '- 上限（`DIGEST_SOURCE_TALLY_LIMIT`）を超えて現れた発行元: ' +
          `${externalSourceTally.overflowCount} 件（発行元の数は数えていない —— ` +
          'キー数に上限を置いている以上、数えるには上限を外すしかない）',
      );
    }
    // 本文の形は正確な総数側へ載せず、母数を明示した別ブロックにする: `summary` は可変値が付いて実質無限の異なり数を持つため
    sections.push(
      '',
      `**本文の形（保持した ${externals.length} 件の標本。上の件数とは母数が違う）** —— ` +
        BODY_SHAPE_NOTE_TAIL,
    );
    const bodyShapeRows = summarizeExternalSources(externals);
    const shownBodyShapeRows = bodyShapeRows.slice(
      0,
      options.trimHistory === false ? MAX_ITEMS : DIGEST_BODY_SHAPE_LIMIT,
    );
    for (const row of shownBodyShapeRows) {
      sections.push(
        `- ${row.source}: 同じ本文は ${row.distinctSummaries} 種。` +
          `最も多い1種が ${row.topSummaryCount} 件`,
      );
    }
    sections.push(
      ...omitted(
        bodyShapeRows.length,
        shownBodyShapeRows.length,
        `${journalWhere('external_event')}（source では絞れない。読み出した行を自分で ` +
          'source ごとに数える。ここは保持した標本の中の発行元数であって、総数ではない）',
      ),
    );
  }
}

function isLocalMidnight(at: Date): boolean {
  return (
    at.getHours() === 0 &&
    at.getMinutes() === 0 &&
    at.getSeconds() === 0 &&
    at.getMilliseconds() === 0
  );
}

// 取れなかったものを 0 と書かない: 台帳が無かった期間は「記録が無い」であって「使っていない」ではないため
async function usageSection(stores: Stores, since: Date, until: Date): Promise<string[]> {
  const from = usageDate(since);
  // 上端は含まないので 1ms 引いてから日付にする: 境界の日が余分に入らないため
  const to = usageDate(new Date(until.getTime() - 1));
  let aggregate;
  try {
    aggregate = await stores.usage.aggregate({ from, to });
  } catch {
    return ['## 使った分', '（台帳を読めなかった。集計は出せない）'];
  }

  const lines = ['## 使った分'];
  // 日に揃わない窓（直近24時間など）では集計した日付を名乗る（#4756）: 台帳は日ごとにしか持たず、黙ると見出しの期間より広い額が期間の分として読まれるため
  if (!isLocalMidnight(since) || !isLocalMidnight(until)) {
    lines.push(
      `（台帳は日ごとに持つので、${from === to ? from : `${from}〜${to}`} の日ぶんの合計。上の期間より広い）`,
    );
  }
  // 取れなかったことをどの分岐よりも先に書く: 落とすと、取れなかったターンしか無い期間が「記録は無い」と読めるため
  const unreadableLines = describeUnreadableUsageRows(aggregate.unreadableRows);
  const unmeteredLines = describeUnmeteredUsage(aggregate.unmeteredRows);
  const gapLines = [...unreadableLines, ...unmeteredLines];
  lines.push(...gapLines);
  if (aggregate.since === null) {
    lines.push(
      gapLines.length > 0
        ? '（消費の金額の記録がまだ無い。この機能を入れる前の分は残っていない）'
        : '（台帳にまだ記録が無い。この機能を入れる前の分は残っていない）',
    );
    return lines;
  }

  const summary = summarizeUsage(aggregate.rows, aggregate.turnRows);
  if (aggregate.rows.length === 0) {
    lines.push(
      gapLines.length > 0 ? 'この期間、消費の金額を取れた記録は無い。' : 'この期間の記録は無い。',
    );
  } else {
    lines.push(`- 合計: ${formatUsd(summary.total.costUsd)}`);
    lines.push(
      `- 出力トークン: ${summary.total.outputTokens.toLocaleString('en-US')} / ` +
        `入力: ${summary.total.inputTokens.toLocaleString('en-US')} / ` +
        `キャッシュ読み: ${summary.total.cacheReadInputTokens.toLocaleString('en-US')}`,
    );
    const top = <T extends { totals: { costUsd: number } }>(entries: readonly T[]) =>
      [...entries].sort((a, b) => b.totals.costUsd - a.totals.costUsd).slice(0, MAX_ITEMS);
    const shownModels = top(summary.byModel);
    const modelExtra = usageOmitted(summary.byModel.length, shownModels.length, 'model', '件');
    lines.push(
      `- モデル別: ${shownModels
        .map((entry) => `${entry.model} ${formatUsd(entry.totals.costUsd)}`)
        .join(' / ')}${modelExtra === '' ? '' : ` / ${modelExtra}`}`,
    );
    // モデル別と別に層別を出す: `ALTEROID_CLONE_MODEL` を置けばクローンとマネージャーが同じモデル帯に並び、モデル名では層を見分けられないため
    const shownLayers = top(summary.byLayer);
    const layerExtra = usageOmitted(summary.byLayer.length, shownLayers.length, 'layer', '件');
    lines.push(
      `- 層別（誰が）: ${shownLayers
        .map((entry) => `${entry.layer} ${formatUsd(entry.totals.costUsd)}`)
        .join(' / ')}${layerExtra === '' ? '' : ` / ${layerExtra}`}`,
    );
    const shownSites = top(summary.bySite);
    const siteExtra = usageOmitted(summary.bySite.length, shownSites.length, 'site', '件');
    lines.push(
      `- 場所別（どこで）: ${shownSites
        .map((entry) => `${entry.site} ${formatUsd(entry.totals.costUsd)}`)
        .join(' / ')}${siteExtra === '' ? '' : ` / ${siteExtra}`}`,
    );
    lines.push('- 高かった委譲:');
    const shownManagers = top(summary.byManager);
    for (const entry of shownManagers) {
      lines.push(`  - ${entry.managerId}: ${formatUsd(entry.totals.costUsd)}`);
    }
    // 「`usage_read` で全部見える」と書かない: `usage_read` も軸ごとに打ち切るので嘘になるため
    const managerExtra = usageOmitted(
      summary.byManager.length,
      shownManagers.length,
      'manager',
      '本',
    );
    if (managerExtra !== '') lines.push(`  - ${managerExtra}`);
  }

  if (aggregate.beforeLedger) {
    lines.push(
      `- この期間の一部は台帳の始点（${aggregate.since}）より前で、**記録が無い**（0 ではない）`,
    );
  }
  if (aggregate.beforeLayers) {
    // 層の始点を台帳の始点と混ぜない: 層の軸のほうが後から入り、それより前の行の層と場所は既定値であって観測ではないため
    lines.push(
      '- この期間の一部は層と場所の軸の始点' +
        `（${aggregate.layersSince ?? 'まだ1件も記録が無い'}）より前で、` +
        'その分の層と場所は**既定値であって観測ではない**',
    );
  }
  lines.push(USAGE_ESTIMATE_DIGEST_LINE);
  return lines;
}

function brief(value: string, limit = 200): string {
  return excerptLine(value, limit);
}
