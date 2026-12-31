import type { AgentLiveBackgroundTask, AgentTurnEnded } from './agent-events.js';
import { describeManagerRefusal } from './clone-refusal.js';
import { resultTextOf } from './runner-failure-classify.js';
import type { RunnerEvent, RunnerOutboxFile, RunnerOutboxRejectedFile } from './runner-protocol.js';
import type { RunnerSdkSession } from './runner-sdk-session.js';
import { FAILED_REPORT_PARTIAL_MARKER, type SdkFailure } from './sdk-failure.js';

/**
 * **鍵の器（`CredentialStore`）が無い器で、マネージャーが `Not logged in` で落ちたときの案内。**
 * 器が無いのは、デーモンの同一プロセスの runner（`createLocalRunner` に `credentials` を渡さない構成）。
 * そこではトークンプールの鍵を降ろす先が無く（`setCredentials` が断る）、マネージャーの子には器の鍵が届かない。
 * 別プロセスの runner（`apps/runner`）は必ず器を作るので、この案内は出ない（本番の runner の挙動は変えない）。
 */
const NO_CREDENTIAL_DIR_HINT =
  '鍵の置き場（ALTEROID_CREDENTIAL_DIR）が無いと、ローカル runner のマネージャーへ鍵が届かない。' +
  'この runner には鍵の置き場が無い（同一プロセスの runner は置き場を持たない）。' +
  '`ALTEROID_CREDENTIAL_DIR` 付きの runner（apps/runner）を別に起こし、デーモンの `ALTEROID_RUNNER_URL` で繋ぐこと。';

/**
 * `RunnerSession` が口として渡すもの。7 本。
 * 値で渡すのは作った後に変わらない欄（`managerId`。`RunnerSession` では `readonly`）だけ。
 * `sdkSession`・`pending`・`outwardActions` は参照のまま渡す（写すと、`RunnerSession` の他の経路が変えた状態をここが見られず、
 * ここが `splice(0)` した配列や `setStatus` した状態を他の経路が見られなくなる。`sdkSession` は getter を持つので、値へ写さない）。
 * 関数の口は async の皮で包まずに渡す（すべて同期で、`await` を足すと `report` を出した後に呼ぶ 2 つの順序と、呼び元の周回数が動くため）。
 * 背景処理の一覧の読みと出し箱の取り込み（唯一の `await`）は `#applyTurnEnded` に残し、算出した値を引数で受ける:
 * `emit` を `async` にして呼び元が `await` すると、出し箱が空の回にも 1 周回増えるため。
 */
interface RunnerReportEmitterPorts {
  /** `RunnerSession#sdkSession`（使うのは `setStatus`・`status`・`wantsTokenRecycle`・`wakeInput` だけ）。参照。 */
  sdkSession: Pick<RunnerSdkSession, 'setStatus' | 'status' | 'wantsTokenRecycle' | 'wakeInput'>;
  /** `RunnerSession#pending`（確認待ちの要求。中身だけが変わる参照で、差し替わらない。ここは読むだけ）。参照。 */
  pending: readonly unknown[];
  /** `RunnerSession#outwardActions`（外へ出した行いの控え。ここが `splice(0)` で空へ戻す）。参照。 */
  outwardActions: string[];
  /** `RunnerSession#emit`（`report` を降ろす）。同期。 */
  emit: (event: RunnerEvent) => void;
  /** `RunnerSession#id`（作った後に変わらない）。 */
  managerId: string;
  /** `RunnerSession#wakeForFinishedBackgroundTaskOutputs`（溜まった完了を起こす）。同期。 */
  wakeForFinishedBackgroundTaskOutputs: () => void;
  /** `RunnerSession#deliverPeerNotices`（確認待ちの間に溜めた peer の知らせを届ける）。同期。 */
  deliverPeerNotices: () => void;
  /** 報告の本文（`text`・`fullText`）から、子が持つ秘密の値を伏せる。`RunnerSession#secretValueRedactor().redactText`。 */
  redactText: (text: string) => string;
}

/** `RunnerSession#applyTurnEnded` の前半が算出した、報告の組み立てに要る値。評価順は前半の側で決まっており、ここでは並べ替えない。 */
interface RunnerReportEmitArgs {
  said: readonly string[];
  failure: SdkFailure | undefined;
  /** 安全分類器に止められたターンか（`refusalOfFailure` の結果。`failure` が在るときだけ立つ）。 */
  refused?: { category: string | null } | undefined;
  noCredentialDirHint: boolean;
  openedWorkersThisTurn: number;
  workerRejectionsThisTurn: readonly string[];
  failedWorkerNotificationsThisTurn: number;
  failedWorkerNotificationsNamingLimitThisTurn: number;
  /** 取り込みの `await` より前に 1 回だけ読んだ背景処理の一覧。 */
  liveBackground: readonly AgentLiveBackgroundTask[];
  /** 出し箱の取り込みの結果（空なら `{}`）。 */
  outbox: { files?: RunnerOutboxFile[]; rejectedFiles?: RunnerOutboxRejectedFile[] };
}

/**
 * `RunnerSession#applyTurnEnded` の「後半」（報告の本文の組み立て・出し箱の取り込み・`setStatus`・`report` の送出・後始末の呼び出し）を受け持つ側。
 * 切り出し前の `RunnerSession` から切り出した。振る舞いは変えていない。自前の欄は無い。
 * `emit` は同期・戻り値 void のまま保つ（`await` は無い。出し箱の取り込みの `await` は呼び元 `#applyTurnEnded` に残る）。
 */
export class RunnerReportEmitter {
  readonly #sdkSession: RunnerReportEmitterPorts['sdkSession'];
  readonly #pending: RunnerReportEmitterPorts['pending'];
  readonly #outwardActions: RunnerReportEmitterPorts['outwardActions'];
  readonly #emit: RunnerReportEmitterPorts['emit'];
  readonly #id: RunnerReportEmitterPorts['managerId'];
  readonly #wakeForFinishedBackgroundTaskOutputs: RunnerReportEmitterPorts['wakeForFinishedBackgroundTaskOutputs'];
  readonly #deliverPeerNotices: RunnerReportEmitterPorts['deliverPeerNotices'];
  readonly #redactText: RunnerReportEmitterPorts['redactText'];

  constructor(ports: RunnerReportEmitterPorts) {
    this.#sdkSession = ports.sdkSession;
    this.#pending = ports.pending;
    this.#outwardActions = ports.outwardActions;
    this.#emit = ports.emit;
    this.#id = ports.managerId;
    this.#wakeForFinishedBackgroundTaskOutputs = ports.wakeForFinishedBackgroundTaskOutputs;
    this.#deliverPeerNotices = ports.deliverPeerNotices;
    this.#redactText = ports.redactText;
  }

  emit(
    event: AgentTurnEnded,
    {
      said,
      failure,
      refused,
      noCredentialDirHint,
      openedWorkersThisTurn,
      workerRejectionsThisTurn,
      failedWorkerNotificationsThisTurn,
      failedWorkerNotificationsNamingLimitThisTurn,
      liveBackground,
      outbox,
    }: RunnerReportEmitArgs,
  ): void {
    // 失敗した回の報告に失敗であることを載せる: 上限の英語文言が「マネージャーの報告」として流れ、「報告が来た」と「エラーで死んだ」が区別できなくなるため
    // 本文（`text`）の側でも包む: 構造化した `failure` を見ていない読み手にはエラー文が報告として見えるため
    // 失敗で終わった回は `contentless` に含めない: 上限に当たった事実をクローンが知る必要があるため
    const outcome =
      failure === undefined
        ? reportText(said, resultTextOf(event))
        : {
            text:
              failedReportText(
                said,
                failure,
                refused === undefined
                  ? ''
                  : `\n（${describeManagerRefusal(refused.category, { managerId: this.#id, alreadyEnded: false })}）`,
                resultTextOf(event).text,
                openedWorkersThisTurn,
                workerRejectionsThisTurn,
                failedWorkerNotificationsThisTurn,
                failedWorkerNotificationsNamingLimitThisTurn,
              ) + (noCredentialDirHint ? `\n\n${NO_CREDENTIAL_DIR_HINT}` : ''),
            contentless: false,
          };
    this.#sdkSession.setStatus(this.#pending.length > 0 ? 'waiting_human' : 'done');
    if (this.#sdkSession.wantsTokenRecycle) this.#sdkSession.wakeInput();
    // 3条件（失敗でない・`done`・背景処理が在る）が揃うときだけ載せる、欠けたら配る側へ倒す: 上限・拒否や確認待ちを黙って畳むと人間の判断が止まるため
    // 数えるのは担当が待っている背景処理だけ（`awaitedBackgroundTasks`）: 終わった作業者が残したものまで数えると、担当が仕事を終えた報告を誰も起こさない待ちで握り潰すため
    const awaited = awaitedBackgroundTasks(liveBackground);
    const awaitingBackground =
      failure === undefined && this.#sdkSession.status === 'done' && awaited.length > 0
        ? {
            count: awaited.length,
            breakdown: summarizeBackgroundTasks(awaited),
          }
        : undefined;
    const outwardActions = this.#outwardActions.splice(0);
    this.#emit({
      type: 'report',
      managerId: this.#id,
      reportId: event.id,
      // 生ログは伏せて残るのに、報告の本文が平文でデーモンの `lastReport` へ残るのを防ぐ
      text: this.#redactText(outcome.text),
      ...('fullText' in outcome && outcome.fullText !== undefined
        ? { fullText: this.#redactText(outcome.fullText) }
        : {}),
      status: this.#sdkSession.status,
      ...(failure === undefined
        ? {}
        : {
            failure: {
              code: failure.code,
              via: failure.via,
              ...(failure.status === undefined ? {} : { status: failure.status }),
              ...(refused === undefined ? {} : { refusal: { category: refused.category } }),
            },
          }),
      ...(outcome.contentless ? { contentless: true } : {}),
      ...(awaitingBackground === undefined ? {} : { awaitingBackground }),
      ...(outwardActions.length === 0 ? {} : { outwardActions }),
      ...(failure === undefined ? {} : { synthesized: 'turn_failed' }),
      ...outbox,
    });
    // `report` を出した後に呼ぶ: `push()` が状態を `running` へ戻すので、先に呼ぶと `report.status` / `awaitingBackground` が嘘になるため
    this.#wakeForFinishedBackgroundTaskOutputs();
    // 確認待ちの間に溜めた peer の知らせも、同じ理由でここで届ける
    this.#deliverPeerNotices();
    return;
  }
}

/**
 * 担当（本体）が完了を待っている背景処理。親の作業者（`parentTaskId`）が一覧から消えた子を外す。
 * 子の完了は起こした作業者へ届くもので、作業者が終わっていれば、それで担当のターンが起きる保証が無い（alteroid も起こさない。
 * 打ち切った作業者の分だけは #1554 の経路が起こす）。数えると、担当が仕事を終えた報告が「背景処理待ち」で握られ、
 * 30分のまとめ配りまで届かない。親がまだ一覧に居る子は数える（親が待ちに入っているので、子も同じ待ちの内）。
 * 外すのは報告の握りの判定だけで、在り高（畳み直しの境界・`liveBackgroundTasks` の観測）は変えない: 子はまだ走っており、
 * 畳むと子ごと落ちるため。
 * 外した子の完了を担当が起こされるのは、その一部だけ: `RunnerSession#onTaskNotification` は、外した子のうち親が
 * 一度は一覧に載った（背景の）作業者だったものだけを起こす（`isParentGone` に加えて `wasListed`）。一度も載らなかった親は
 * 前景の（同期の）作業者でありうるので、ここでは外しても起こさない（その残りは SubagentStop と #1554 が面倒を見る）。
 * 起こす側は待ちから外した分より狭いので、ここの線を広げるなら向こうも見直すこと（待ちからも外れ起こされもしない子が増える）。
 */
export function awaitedBackgroundTasks<T extends AgentLiveBackgroundTask>(
  tasks: readonly T[],
): readonly T[] {
  return tasks.filter(
    (task) => task.parentTaskId === undefined || !isParentGone(task.parentTaskId, tasks),
  );
}

/**
 * 親の作業者が一覧に居ない。`awaitedBackgroundTasks` が待ちから外す線であり、完了で担当を起こす線
 * （`RunnerSession#onTaskNotification`）もこれを通したうえで、親が一度は載ったことを足して狭める。
 * 線を1つの関数に置くのは、待ちに数えたのに起こす（二重の起こし）が静かに生まれないようにするため。
 */
export function isParentGone(parentTaskId: string, live: readonly { id: string }[]): boolean {
  return !live.some((task) => task.id === parentTaskId);
}

function summarizeBackgroundTasks(tasks: readonly { id: string; taskType: string }[]): string {
  const counts = new Map<string, number>();
  for (const task of tasks) {
    counts.set(task.taskType, (counts.get(task.taskType) ?? 0) + 1);
  }
  return [...counts.entries()]
    .map(([taskType, count]) => `${taskType}×${String(count)}`)
    .join(', ');
}

// `result` が含まれていなくても落とさずに足す: 本文には出ないまま結果だけが来ることがあり、黙って捨てると終わり方が分からなくなるため
// `（報告なし）` という文字列に一致させない: `contentless` は構造化された印で、文言の判定ではないため
// 結論は「`result` を覆う最後の発言の並び」で切る: Codex の `turn_ended.body` は最後の agentMessage で、SDK の `result` も CLI 2.1.351 までは最後の text ブロックだったので、どちらも最後の発言1つになる
// 全文（`fullText`）は捨てずに運ぶ: 途中の発言を見たいときに `manager_report` と画面から引けることがオーナーの条件のため
export function reportText(
  said: readonly string[],
  result: { text: string; empty: boolean },
): { text: string; fullText?: string; contentless: boolean } {
  const body = said.join('\n\n').trim();
  if (body.length === 0) return { text: result.text, contentless: result.empty };
  const finalReply = finalReplyOf(said, result.text);
  const full =
    finalReply !== undefined || body.includes(result.text.trim())
      ? body
      : `${body}\n\n${result.text}`;
  const last = (finalReply ?? said.slice(-1)).join('\n\n').trim();
  const conclusion =
    finalReply !== undefined || last.includes(result.text.trim())
      ? last
      : `${last}\n\n${result.text}`.trim();
  if (conclusion === full) return { text: full, contentless: false };
  return { text: conclusion, fullText: full, contentless: false };
}

// 区切りの空白を無視して突き合わせる: CLI 2.1.352 からの `result` は最終応答の text ブロックを区切り無しで連結したもので（`PART-A` と `PART-B` の2ブロックが `"PART-A…PART-B…"`）、
// 発言は1ブロックずつ trim して積むので、そのまま `includes` すると「result が発言に無い」と読んで結論へ result を重ねて足すため
function finalReplyOf(said: readonly string[], resultText: string): string[] | undefined {
  const target = withoutWhitespace(resultText);
  if (target.length === 0) return undefined;
  for (let start = said.length - 1; start >= 0; start -= 1) {
    const tail = said.slice(start);
    if (withoutWhitespace(tail.join('')).includes(target)) return tail;
  }
  return undefined;
}

function withoutWhitespace(text: string): string {
  return text.replace(/\s+/g, '');
}

// 先頭で「応答ではない」と言い切る: 支出上限の英語文言が「マネージャーの報告」として台帳・日誌・受信箱へ入るため
// SDK の文言を言い換えない（人間が検索できる形で残す）。途中まで出ていた本文も捨てない: 次に何を頼み直すかの材料のため
// `openedWorkers` が0のときは1文字も足さない: 委譲と無関係な失敗まで作業者絡みに見えるため（AGENTS.md「取れない軸に0の行を作らない」）
// 3つの証拠を足し合わせて全部載せない: 本文が太るだけでいちばん確かな証拠が埋もれるため（`workerRejections` → `failedWorkerNotifications` → `openedWorkers` の順に差し替える）
// 「本体は当たっていない」とは言わない: 作業者自身の発言に拒否の印が付いていても、本体の状態は分からないため
function failedReportText(
  said: readonly string[],
  failure: SdkFailure,
  refusalNote: string,
  result: string,
  openedWorkers: number,
  workerRejections: readonly string[] = [],
  failedWorkerNotifications = 0,
  failedWorkerNotificationsNamingLimit = 0,
): string {
  const body = failure.text.length > 0 ? failure.text : result;
  // `via === 'assistant_error'` のときだけ「本体も当たっている」と言い切る: この via は本体自身の assistant メッセージに拒否の印が付いた回にしか立たないため
  const bodyHit = failure.via === 'assistant_error';
  const workerNote =
    workerRejections.length > 0
      ? bodyHit
        ? `\n（このターンでは作業者の発言に SDK の拒否の印が付いていた: ${describeRejectionCodes(workerRejections)}。作業者が当たったことは確かで、本体の発言にも拒否の印が付いていたので、本体も当たっている）`
        : `\n（このターンでは作業者の発言に SDK の拒否の印が付いていた: ${describeRejectionCodes(workerRejections)}。作業者が当たったことは確かだが、本体も当たったかは SDK からは分からない）`
      : failedWorkerNotifications > 0
        ? `\n（このターンでは作業者 ${String(failedWorkerNotifications)} 体が失敗で終わった${
            failedWorkerNotificationsNamingLimit > 0
              ? `（うち ${String(failedWorkerNotificationsNamingLimit)} 体は枠(429)を名乗った）`
              : ''
          }。${
            bodyHit
              ? '本体の発言にも拒否の印が付いていたので、本体も当たっている'
              : '本体も当たったかは SDK からは分からない'
          }）`
        : openedWorkers > 0
          ? `\n（このターンでは作業者が ${String(openedWorkers)} 体開いていた。${
              bodyHit
                ? '作業者が当たったかは SDK からは分からないが、本体の発言には拒否の印が付いていたので、本体は当たっている'
                : 'どちらが当たったかは SDK からは分からない'
            }）`
          : '';
  // 拒否の注記は SDK の本文の直後・作業者の注記の前に置く: `（` で始まる行なので、本文を切り出す側（`failedReportBodyOf`）はその手前で止まる
  const head = `（このターンは応答を返さずに終わった: ${failure.code} / ${failure.via}）\n${body}${refusalNote}${workerNote}`;
  const partial = said.join('\n\n').trim();
  return partial.length === 0 ? head : `${head}\n\n${FAILED_REPORT_PARTIAL_MARKER}\n${partial}`;
}

function describeRejectionCodes(codes: readonly string[]): string {
  const counts = new Map<string, number>();
  for (const code of codes) counts.set(code, (counts.get(code) ?? 0) + 1);
  return [...counts].map(([code, n]) => `${code} ×${String(n)}`).join(' / ');
}
