// lost の判定はここで書き下ろさず isManagerAwaitingJudgement から取る: 2箇所に status === 'lost' を書くと分け方が割れるため
import { isManagerAwaitingJudgement } from './digest.js';
import { reasonOf } from './dropped-record.js';
import {
  INBOX_BACKLOG_LOUD_THRESHOLD,
  describeInboxBacklogQueuedInMemory,
  foldInboxBacklogByType,
} from './inbox-backlog.js';
import { formatDurationMinutes, formatMinutesAgo } from './format-elapsed.js';
import type { InboxBacklogBreakdown } from './inbox-backlog.js';
import type { ManagerSummary } from './manager.js';
import { backgroundTasksWhileDoneOf } from './manager-background-while-done.js';
import { detachedProcessesWhileDoneOf } from './manager-detached-processes.js';
import { MANAGER_SILENT_TURN_MS } from './manager-silent-turn.js';
import type { RunnerLiveness } from './runner-protocol.js';
import { sectionBlock } from './section-block.js';
import {
  tokenAvailabilityAt,
  tokenAvailabilityFor,
  tokenCooling,
  type CooldownSource,
  type ModelCooldown,
} from './token-pool.js';
import type { ModelFamily } from './token-model-scope.js';
import { READING, readingRef } from './turn-readings.js';
import { RESTART_BEFORE_CHECK_ADVICE_CODE_SPAN } from './usage-limits.js';

// 区分の読み方の全文は turn-readings.ts に移した（システムプロンプトに1度だけ置く）。診断が過去の会話の中の全文を数えるので、名前はここからも出す
export { READINGS_NOTICE } from './turn-readings.js';

// 節はターンの入口に置く: プロンプトの組み立ては起点の数だけ散っていて、1か所入れ忘れるとその起点にだけ全体の見えないターンが生まれるため。
// #taskQueueNoticeFor に混ぜない: 材料の器も読めなかったときの倒れ先も違い、規則が違うものを同じ場所に置かないため。
// 「空き枠」を作らない: 「手が空いている」は「置ける」ではなく、置けるかどうかは答えないため。
// 指図を書かない: 出すのは数と、その数が何を意味しないかの断りだけにするため。
// 起床を増やさない: 新しい受信箱イベントも post もポーラーも足さず、既に走ると決まったターンの本文だけに足すため

// 後から grep で全部拾えるように固定する
export const SITUATION_HEAD = '[system] いまの全体';

// 数えた時刻を名乗る: 節は会話履歴に溜まり、数が変わらなければ古い節と新しい節が1バイトも違わず、どれが最新か判定できないため。
// 秒までしか出さず日付を出さない: 毎ターンの文字数を増やさないことを優先したため。
// export して使い回す: 同じ判定関数を2つ持つと、片方だけ直して忘れる形が再発するため
export function readAtLabel(at: number): string {
  return `${new Date(at).toISOString().slice(11, 19)}Z`;
}

// status の綴りを括弧で添える: 本数の隣に無いと、日本語の見出しから status の値を推測することになるため
const LOST_LABEL = '戻れなかった(lost)';

// 「起こし直せ」と書かない: 確かめる前に manager_start を撃つと同じ仕事が2本になるため。
// 本数ではなく到達口を書く: 本数だけだと名指しできず、manager_list の本文は予算で切られるので status で絞る綴りを渡すため
const LOST_NOTICE =
  `**${LOST_LABEL} は「終わった」ではない。** 見ているのは「前のセッションへ戻れたか」だけで、` +
  '**成果の有無は1度も観測していない** — 落ちる前に成果が既に外へ出ていた（PR・コミット・送信済みのメール・登録済みの予定・投稿先など）' +
  '実例がある。⟹ 誰かがそこを確かめるまで終われない。' +
  RESTART_BEFORE_CHECK_ADVICE_CODE_SPAN +
  // 引き方（名指しの綴り・中身の読み先）は参照の先へ移した（2026-11-17 のレビューでの判断。オーナーには未確認）。事故対策の文（成果を観測していない・確かめる前に起こし直さない）は判断の場面の隣に毎ターン残す
  readingRef(READING.lost);

// status の区分にしない: 軸の実体は lastFailure で status と独立に立ち、枠(429)で畳まれた回も status は done のままのため
const LAST_FAILURE_LABEL = '直近のターンが失敗で終わっている';

// idle から外さない: 外すと「置けない」と読まれ、空き枠を作らない原則を壊すため。
// status で切り出せると書かない: この軸には絞りの綴りが無く、引けるのは各行の ⚠ だけのため
const LAST_FAILURE_NOTICE =
  `**${LAST_FAILURE_LABEL}委譲は、区分の中では見分けが付かない。** ` +
  '⟹ **この本数のぶん、「手が空いている」は「仕事を終えて空いた」を意味しない。** ' +
  readingRef(READING.lastFailure);

// lastTurnFailed と排他にしない: 利用上限で止まった委譲は通常 lastTurnFailed 側にも数えられ、走行中は usage_notice が先に届いて重ならないこともあり、片方からもう一方を推測できないため
const USAGE_STOPPED_LABEL = '枠(利用上限)で止まっている';

// idle から外さない: 外すと「置けない」と読まれ、空き枠を作らない原則を壊すため。
// 「ずっと done/running のまま座る」と書き切らない: 印が下りる前に failed / lost / stopped へ確定することがあり、集計からは見分けられないため
const USAGE_STOPPED_NOTICE =
  `**${USAGE_STOPPED_LABEL}委譲は、区分の中では見分けが付かない。** ` +
  '⟹ **この本数のぶん、「手が空いている」は「仕事を終えて空いた」を意味しない。** ' +
  readingRef(READING.usageStopped);

// lost に数えない: lost は resume を試して戻れなかったと確かめた事実に付く名前で、器の判定がそこまで進んでいない委譲は lost の絞りに掛からないため
const RUNNER_VANISHED_LABEL = '宛先の runner が名簿から entry ごと消えている';

// running から外さない: 外すと「置けない」と読まれ、空き枠を作らない原則を壊すため
const RUNNER_VANISHED_NOTICE =
  `**${RUNNER_VANISHED_LABEL}委譲は、\`manager_list status: ["lost"]\` の絞りでは見えない。** ` +
  '⟹ **必ず「走行中」の内側に座る**（区分とは足し合わせない）。' +
  readingRef(READING.runnerVanished);

// 止まり方を問わない軸（#6883）。区分にしない: 走行中にも背景処理待ちにも、走りかけの処理を残した done（#6887）なら手が空いているにも座り、外すと「置けない」と読まれるため
const SILENT_TURN_LABEL = `担当の手番のまま報告も動きも ${String(MANAGER_SILENT_TURN_MS / 60_000)} 分以上無い`;

const SILENT_TURN_NOTICE =
  `**${SILENT_TURN_LABEL}委譲は、区分の中では見分けが付かない。** ` +
  '⟹ **この本数のぶん、「走行中」「背景処理待ち」は「進んでいる」を意味せず、「手が空いている」は「仕事を終えて空いた」を意味しない。** ' +
  readingRef(READING.silentTurn);

// done のまま、知らせの来ないプロセスを残している軸（#6886）。区分にしない: 「手が空いている」にも「背景処理待ち」にも座り、外すと「置けない」と読まれるため
const DETACHED_PROCESSES_LABEL =
  'done のまま、CLI の木の外へ切り離された生きたプロセスを残している';

const DETACHED_PROCESSES_NOTICE =
  `**${DETACHED_PROCESSES_LABEL}委譲は、区分の中では見分けが付かない。** ` +
  '⟹ **この本数のぶん、「手が空いている」は「仕事を終えて空いた」を意味しない。** ' +
  readingRef(READING.detachedProcesses);

// done のまま、背景処理の完了待ちに入らずに背景処理を残している軸（#6887）。区分にしない: 「手が空いている」に座り、外すと「置けない」と読まれるため
const BACKGROUND_WHILE_DONE_LABEL = 'done のまま、背景処理の完了待ちに入らずに背景処理を残している';

const BACKGROUND_WHILE_DONE_NOTICE =
  `**${BACKGROUND_WHILE_DONE_LABEL}委譲は、区分の中では見分けが付かない。** ` +
  '⟹ **この本数のぶん、「手が空いている」は「仕事を終えて空いた」を意味しない。** ' +
  readingRef(READING.backgroundWhileDone);

// 横断する軸（reachable / lastTurnFailed* / usageStopped* / runnerVanished / silentTurn / detachedProcesses / backgroundWhileDone）を6つの区分と足し合わせない: status と独立に立ち、走行中にも返事待ちにも重なりうるため。
// lost を other に入れない: 毎ターン載る節で other に潰れて、どの面からも本数が読めなかったため。
// lastTurnFailed / usageStopped を区分にしない: done のまま座るのは仕様で、idle から外すと「置けない」と読まれるため。
// lastUnreported / lastSystemError を lastTurnFailed に畳まない: 別の軸で、畳むと本数と ⚠ 行がまた食い違うため。
// *Idle に割る: 食い違いが起きるのは「手が空いている」と並んだときだけのため
interface ManagerSituationCounts {
  readonly total: number;
  readonly running: number;
  readonly waitingHuman: number;
  readonly awaitingBackground: number;
  readonly idle: number;
  readonly lost: number;
  readonly other: number;
  readonly reachable: number;
  readonly lastTurnFailed: number;
  readonly lastTurnFailedIdle: number;
  readonly usageStopped: number;
  readonly usageStoppedIdle: number;
  // runnerVanished に idle 側の部分集合を作らない: status === 'running' のときしか立たず、値が常に 0 になる軸の行を作ることになるため
  readonly runnerVanished: number;
  // silentTurn に idle 側の部分集合を作らない: 走りかけの処理を残した done（#6887）では idle にも座るが、内訳を割ると行が増えるだけで打つ手（manager_list の ⚠ 黙っている）は変わらないため
  readonly silentTurn: number;
  // detachedProcesses に idle 側の部分集合を作らない: 背景処理待ちの done にも立ち、idle だけに割ると片方が落ちるため
  readonly detachedProcesses: number;
  // backgroundWhileDone に idle 側の部分集合を作らない: 区分の外の done に座るが、上の区分とは足し合わせない軸として並べるため
  readonly backgroundWhileDone: number;
}

// 背景処理待ちを status より先に見る: case 'report' は status を awaitingBackground の分岐より前に書くので握り潰された回の status は done へ潰れており、先に status を見ると idle へ吸い込まれて問いが消えるため。
// lost は背景処理待ちより後ろで見る: 印が立ったまま lost へ落ちた回で、握り潰しのほうが消えるため
export function countManagerSituation(managers: readonly ManagerSummary[]): ManagerSituationCounts {
  let running = 0;
  let waitingHuman = 0;
  let awaitingBackground = 0;
  let idle = 0;
  let lost = 0;
  let other = 0;
  let reachable = 0;
  let lastTurnFailed = 0;
  let lastTurnFailedIdle = 0;
  let usageStopped = 0;
  let usageStoppedIdle = 0;
  let runnerVanished = 0;
  let silentTurn = 0;
  let detachedProcesses = 0;
  let backgroundWhileDone = 0;
  for (const manager of managers) {
    if (manager.live) reachable += 1;
    // 区分の分岐より前に数える: 横断する軸を else if の鎖に混ぜると、どの区分に入ったかでこの軸が落ちるため
    if (manager.lastFailure !== undefined) lastTurnFailed += 1;
    if (manager.usageStoppedAt !== undefined) usageStopped += 1;
    if (manager.runnerVanished !== undefined) runnerVanished += 1;
    if (manager.silentTurn !== undefined) silentTurn += 1;
    if (detachedProcessesWhileDoneOf(manager) !== undefined) detachedProcesses += 1;
    if (backgroundTasksWhileDoneOf(manager) !== undefined) backgroundWhileDone += 1;
    if (manager.awaitingBackground !== undefined) awaitingBackground += 1;
    else if (manager.status === 'running') running += 1;
    else if (manager.status === 'waiting_human') waitingHuman += 1;
    else if (manager.status === 'done' && manager.live) {
      idle += 1;
      // idle の枝の中で数える: 外側で条件を書き直すと、status が done へ潰れた握り潰しの回（awaitingBackground）までここへ数えることになるため
      if (manager.lastFailure !== undefined) lastTurnFailedIdle += 1;
      if (manager.usageStoppedAt !== undefined) usageStoppedIdle += 1;
    } else if (isManagerAwaitingJudgement(manager.status)) lost += 1;
    else other += 1;
  }
  return {
    total: managers.length,
    running,
    waitingHuman,
    awaitingBackground,
    idle,
    lost,
    other,
    reachable,
    lastTurnFailed,
    lastTurnFailedIdle,
    usageStopped,
    usageStoppedIdle,
    runnerVanished,
    silentTurn,
    detachedProcesses,
    backgroundWhileDone,
  };
}

// 実測（4時間36分）より意図して短く取る: 低稼働が事故の水準へ育つ前に、少なくとも1回は「0本」を見せるため。
// 閾値と ⚠ を持たせない: 持たせた瞬間、この節が低稼働を判定する側へ回るため。出すのは数え上げの材料だけで、判定はクローンに委ねる
export const RECENT_MANAGER_START_WINDOW_MS = 3 * 60 * 60 * 1000;

const RECENT_MANAGER_START_WINDOW_HOURS = RECENT_MANAGER_START_WINDOW_MS / (60 * 60 * 1000);

// at を自分で引き直さない: この節が名乗る「いつ数えたか」と数えた瞬間がずれ、1つの節が2つの「いま」を持つため。
// 壊れた startedAt は数えず専用の「読めなかった」状態も持たせない: startedAt は job.createdAt を直接写すだけで壊れる経路が無いため
export function countRecentManagerStarts(managers: readonly ManagerSummary[], at: number): number {
  const from = at - RECENT_MANAGER_START_WINDOW_MS;
  let count = 0;
  for (const manager of managers) {
    const startedAtMs = Date.parse(manager.startedAt);
    if (Number.isNaN(startedAtMs)) continue;
    if (startedAtMs >= from && startedAtMs <= at) count += 1;
  }
  return count;
}

// 窓を掛けない: 窓の外にこそ値が要り、掛けるといちばん見たい「直近の開始が窓の外にあること」が消えるため。
// 1本も居ない・全部 NaN なら undefined: 「経過を言えない」を 0 や -Infinity のような偽の値と取り違えない形で返すため
export function latestManagerStartAt(managers: readonly ManagerSummary[]): number | undefined {
  let latest: number | undefined;
  for (const manager of managers) {
    const startedAtMs = Date.parse(manager.startedAt);
    if (Number.isNaN(startedAtMs)) continue;
    if (latest === undefined || startedAtMs > latest) latest = startedAtMs;
  }
  return latest;
}

// RunnerLiveness の6値は畳まない: unreachable / unusable / lost / vacating の違いはクローンの判断材料そのものため
export function countRunnerStates(
  runners: readonly { readonly state: RunnerLiveness }[],
): ReadonlyMap<RunnerLiveness, number> {
  const byState = new Map<RunnerLiveness, number>();
  for (const runner of runners) byState.set(runner.state, (byState.get(runner.state) ?? 0) + 1);
  return byState;
}

// 委譲の5区分は 0 でも全部書く: 「手が空いている」の行を消すとこの節が在る理由そのものが消えるため。
// **`lost`（判断待ち）だけは、0 のときに書かない。** 他の5区分は0でも必ず出るので行が無いことは算術で 0 と確定し、毎ターン載る節に変わらない行を足すと変わる行が読まれなくなるため。この規則を残りの5区分へ広げない: あちらは 0 そのものが判断材料のため。
// 器の行は 0 の state を書かない: 6値ぜんぶを並べると state の一覧に化けて実際に居る state が読みにくくなるため。
// 数えられなかったときは 0 で埋めず、この関数を呼ばずに describeSituationUnavailable が「数えられなかった」と名乗る
// 「必ず通る」へ反転させない: 現役の鍵が通るとは言えず、言えるのは「1手も始まらない、とは言えない」までのため
// 系列が分からない側（モデルの語が無い・名乗りが無い）は入れない: 入れると「その系列で使える」と言えない本数を言うことになるため
export interface TokenUses {
  readonly clone?: ModelFamily | undefined;
  readonly manager?: readonly ModelFamily[] | undefined;
}

// 鍵まるごとの冷却と、系列だけの冷却を分けて数える。系列ごとの使える本数は配り手と同じ規則（tokenAvailabilityFor）で数える
function describeModelScopedTokens(input: {
  readonly tokens: readonly TokenSituationRow[];
  readonly at: number;
  readonly uses: TokenUses | undefined;
}): { readonly stopped: string; readonly perUse: string; readonly wholeLabelNeeded: boolean } {
  const { tokens, at } = input;
  const familyOnly = tokens.filter(
    (row) =>
      tokenAvailabilityFor(row, [], at) === 'ready' && tokenAvailabilityAt(row, at) === 'cooling',
  );
  const byFamily = new Map<ModelFamily, number>();
  for (const row of familyOnly) {
    for (const [family, cooldown] of Object.entries(row.modelCooldowns ?? {})) {
      if (cooldown.until > at) {
        byFamily.set(family as ModelFamily, (byFamily.get(family as ModelFamily) ?? 0) + 1);
      }
    }
  }
  const stopped =
    familyOnly.length === 0
      ? ''
      : ` / 系列だけ止まっている ${String(familyOnly.length)}（${[...byFamily]
          .map(([family, count]) => `${family} ${String(count)}`)
          .join('・')}）`;
  const usable = (families: readonly ModelFamily[]): string =>
    String(
      tokens.filter((row) => tokenAvailabilityFor(row, families, at) === 'ready').length,
    );
  const parts: string[] = [];
  const clone = input.uses?.clone;
  if (clone !== undefined) parts.push(`clone（${clone}）に使える ${usable([clone])} 本`);
  const manager = input.uses?.manager ?? [];
  if (manager.length > 0) parts.push(`manager（${manager.join('+')}）に使える ${usable(manager)} 本`);
  // 系列だけ止まっている鍵が無い回は出さない: そのとき「使える N」と系列ごとの本数は必ず一致し、毎ターン載る節に同じ数を足すだけになるため
  return {
    stopped,
    perUse:
      parts.length === 0 || familyOnly.length === 0 ? '' : `。借りる系列ごと: ${parts.join('・')}`,
    wholeLabelNeeded: familyOnly.length > 0,
  };
}

export function describeTokenSituation(input: {
  readonly tokens: readonly TokenSituationRow[] | undefined;
  readonly active: { readonly tokenId: string } | null | undefined;
  readonly at: number;
  readonly uses?: TokenUses;
}): string {
  // 読めなかったことを 0 や「無し」で埋めない。それでも不変条件の行は落とさない: プールの状態に依存しないので、読めなくても真のため。
  // tokens と active を1つの「プールを読めなかった」に潰さない: tokens が読めていた回にも「読めなかった」という嘘が出るため
  if (input.tokens === undefined) {
    return (
      '認証トークン: **プールを読めなかった**（塞がっているかどうかは、ここからは言えない）。' +
      TOKEN_INVARIANT
    );
  }

  const ready = input.tokens.filter((row) => tokenStateOf(row, input.at) === 'ready');
  // 冷却中は鍵まるごとだけ数える: 系列だけ冷えた鍵は下の「系列だけ止まっている」で別に数え、足すと全体 = 本数になる
  const cooling = input.tokens.filter(
    (row) =>
      tokenStateOf(row, input.at) === 'cooling' &&
      tokenAvailabilityFor(row, [], input.at) === 'cooling',
  );
  const scoped = describeModelScopedTokens({
    tokens: input.tokens,
    at: input.at,
    uses: input.uses,
  });
  // disabled と invalidated を1つの「外されている」へ合算しない: token_list が別の語で分けており、プール全体の内訳だけが潰れるため
  const disabled = input.tokens.filter((row) => tokenStateOf(row, input.at) === 'disabled');
  const invalidated = input.tokens.filter((row) => tokenStateOf(row, input.at) === 'invalidated');
  const active = input.active;

  const current = ((): string => {
    if (active === undefined) {
      // 「プールを読めなかった」と書かない: 読めた内訳と同じ行の中で矛盾した2つの主張が並ぶため
      return '**現役の指名を読めなかった**（プールの内訳は下のとおり読めている）';
    }
    if (active === null) {
      // 「1本目が現役」と書かない（TokenPoolStore.readActive の doc）
      return '現役の指名は**まだ一度も無い**（プールからまだ一度も回していないので、鍵は撒かれていない）';
    }
    const row = input.tokens.find((token) => token.id === active.tokenId);
    if (row === undefined) {
      return '現役として記録された行がプールに無い（人間が消した）';
    }
    const state = tokenStateOf(row, input.at);
    const cooling = state === 'cooling' ? tokenCooling(row) : undefined;
    const until =
      cooling !== undefined
        ? '。冷却明けは ' +
          new Date(cooling.until).toISOString() +
          // 出所を添える: その期限が推測なのかどうかが判断に効くため
          '（' +
          (TOKEN_COOLDOWN_SOURCE_LABEL[cooling.source ?? 'unrecorded'] ?? '出所の記録が無い') +
          '）'
        : '';
    return '現役は「' + row.label + '」（記録上は ' + TOKEN_STATE_LABEL[state] + until + '）';
  })();

  return (
    '認証トークン: ' +
    current +
    '。プール ' +
    String(input.tokens.length) +
    ' 本: 使える ' +
    String(ready.length) +
    scoped.stopped +
    (scoped.wholeLabelNeeded ? ' / 冷却中（鍵まるごと） ' : ' / 冷却中 ') +
    String(cooling.length) +
    // 語は TOKEN_STATE_LABEL を使い回す: 文言を複製すると token_list 側の語と字面が割れるため
    ' / ' +
    TOKEN_STATE_LABEL.disabled +
    ' ' +
    String(disabled.length) +
    ' / ' +
    TOKEN_STATE_LABEL.invalidated +
    ' ' +
    String(invalidated.length) +
    scoped.perUse +
    '。' +
    TOKEN_INVARIANT
  );
}

// 値は受けない
export interface TokenSituationRow {
  readonly id: string;
  readonly label: string;
  readonly disabledAt?: string;
  readonly invalidatedAt?: string;
  readonly cooldownUntil?: number;
  // 既定で埋めない: 「推測だと観測した」という嘘になるため
  readonly cooldownSource?: CooldownSource;
  // 系列だけの冷却。(a) は保守側: モデルを知らないこの読み手には、系列だけ冷えた鍵も冷却中に見える（tokenAvailabilityAt）
  readonly modelCooldowns?: Partial<Record<ModelFamily, Pick<ModelCooldown, 'until' | 'source'>>>;
}

// 入れ子の三項演算子で書かず Record にする: 値が増えたとき tsc が落ち、新しい値だけが静かに嘘を言わないため。
// unrecorded を鍵に持つ: 「出所が無い」は取れなかったことで、default（推測だと観測した）ではないため
const TOKEN_COOLDOWN_SOURCE_LABEL: Record<CooldownSource | 'unrecorded', string> = {
  quota_reset: '出所は枠のリセット時刻（権威ある値）',
  overage_reset: '出所は課金枠のリセット時刻（権威ある値）',
  notice_text: '**出所は上限の文言に書かれていた時刻。推測である**',
  default: '**出所は設定の既定。ただの推測である**',
  unrecorded: '出所の記録が無い',
};

const TOKEN_STATE_LABEL: Record<'ready' | 'cooling' | 'disabled' | 'invalidated', string> = {
  ready: '使える',
  cooling: '冷却中',
  disabled: '人間が外している',
  invalidated: '失効',
};

// 枠が閉じているあいだクローンのターンは走らないので、書けているなら枠は全面的には閉じていない。プールの状態に依存しないので、読めなかった回でも落とさない。
// システムプロンプトへは移さず毎ターン数字の隣に出す（#674。2026-11 のオーナー判断で、他の固定文を移したときもここだけは残した）。試験が毎ターン在ることを確かめるので export する
export const TOKEN_INVARIANT =
  '\n**⚠️ 枠を理由に仕事を見送らないこと。** 枠が閉じているあいだ、あなたのターンは' +
  '1つも走らない（`#usageBlocked`）—— **いまあなたが書けているなら、枠は全面的には' +
  '閉じていない。** ⟹「枠が塞がっているので何もしない」は、書ける状況では必ず偽である。' +
  'そして**過去に受け取った上限の文言は、既に降りた鍵についての事実でありうる**' +
  '（回っても文言は文脈に残る）—— 現役の状態は上の行か `token_list` で見る。' +
  '**冷却中でも「1手も始まらない」とは言えない**（記録の冷却は観測から書いた見立てで、' +
  '実際に通るかは試すまで分からない）。**心配なら本数を絞る。見送りは選ばない。**';

// 自前で判定を書かず tokenAvailabilityAt に寄せる: 2か所で書くと、系列の冷却のような新しい欄が片方にだけ効くため
function tokenStateOf(
  row: TokenSituationRow,
  at: number,
): 'ready' | 'cooling' | 'disabled' | 'invalidated' {
  return tokenAvailabilityAt(row, at);
}

// 「読めなかった」と「0件」を同じ「行が無い」に潰さない: 受信箱の pending() は読めないことがあり、潰すと「読めなかった」が「0件」と見分けが付かなくなるため。
// 閾値 50: 詰まりとした28件の倍を超えたら、詰まりでは説明が付かないため。
// 指図を書かない・本文を載せない: 毎ターン載るので行の肥大がそのままトークンの肥大になるため。
// メモリの配達待ち行列を器の行数と合算しない: 器が詰まっているのかメモリの配達が詰まっているのか区別できなくなるため。
// typeBreakdown は閾値超えの回だけ埋める: 重い peekPending() を平常時に呼ばないため。見出しの件数と typeBreakdown.total は最大 events.length 件ずれうるので、行の文言に明記する
function describeSituationInboxBacklog(
  backlog:
    | {
        readonly count: number;
        readonly oldestAt?: string;
        readonly typeBreakdown?: InboxBacklogBreakdown;
      }
    | 'unreadable'
    | undefined,
): string | null {
  if (backlog === undefined) return null;
  if (backlog === 'unreadable') {
    // 0 という数字を書かない: 「数えられなかった」を「0件」と見分けられなくなるため
    return '受信箱の未処理を数えられなかった（`manager_list` で自分で引くこと）。';
  }
  if (backlog.count === 0) return null;
  const oldest =
    backlog.oldestAt === undefined ? '' : `（最も古いものは ${backlog.oldestAt} から）`;
  const base = `受信箱の未処理 ${backlog.count} 件${oldest}。`;
  if (backlog.count <= INBOX_BACKLOG_LOUD_THRESHOLD) return base;
  // 古い軸名（配達回数）を名乗らない: クローンが manager_list を引く前にその名前を覚え、誤った名前で読んだ数字から誤った結論が立つため
  if (backlog.typeBreakdown === undefined) {
    return (
      `⚠ ${base}` + '内訳（種類 / 同一本文 / 器の入れ替え回数 / 齢）は `manager_list` で割れる。'
    );
  }
  const typeLine = foldInboxBacklogByType(backlog.typeBreakdown.byType);
  // 読めない行が在るときはその数を言う: 言わないと、ずれの理由が「1件前後」に見えるため
  const unreadableCount = backlog.typeBreakdown.unreadable?.length ?? 0;
  const unreadableClause =
    unreadableCount === 0
      ? ''
      : `（このほか読めない行が ${unreadableCount} 件あり、この数にも種類にも入っていない。` +
        '壊れた行であって、処理済みではない。`manager_list` で id が分かる）';
  return (
    `⚠ ${base}種類: ${typeLine}` +
    `（器の生の行 ${backlog.typeBreakdown.total} 件を数えた${unreadableClause}——このターン自身の分は` +
    '引いていないので、上の件数と1件前後ずれることがある。本文は載せない。' +
    '残り（送信元 / 同一本文 / 器の入れ替え回数 / 齢）は `manager_list` で見る）。'
  );
}

// 畳んだ報告が 1 本も無いときは空文字で、行は本数だけのまま（事実だけを出し、指図は足さない）。
// M は担当をまたいだ畳んだ報告の本数の合計で、N（背景処理待ちの担当の数）とは数えるものが違う。
// 最長は `since`（畳み始めの時刻。flush の経過の言い方・manager_list と同じ起点）の最も古いものからの経過で、`lastAt` ではない。
// 時刻が読めない・未来のときは、嘘の分を出さず最長だけ省く。
function describeWithheldReportsClause(managers: readonly ManagerSummary[], at: number): string {
  let reports = 0;
  let oldest: number | undefined;
  for (const manager of managers) {
    const held = manager.awaitingBackground;
    if (held === undefined || held.withheldReports <= 0) continue;
    reports += held.withheldReports;
    const since = Date.parse(held.since);
    if (Number.isNaN(since) || since > at) continue;
    if (oldest === undefined || since < oldest) oldest = since;
  }
  if (reports === 0) return '';
  const longest = oldest === undefined ? '' : `・最長${formatDurationMinutes(at - oldest)}`;
  return `（うち畳んだ報告 ${String(reports)} 本${longest}）`;
}

interface SituationInput {
  readonly managers: readonly ManagerSummary[];
  readonly runners: readonly { readonly state: RunnerLiveness }[];
  readonly tokens?: readonly TokenSituationRow[] | undefined;
  readonly active?: { readonly tokenId: string } | null | undefined;
  // 鍵を借りている系列（clone と、名乗った runner の manager・作業者）。無ければ系列ごとの使える本数は出さない
  readonly tokenUses?: TokenUses | undefined;
  readonly at?: number;
  // 'unreadable' を「省略」と同じ undefined へ潰さない: 「0件」と見分けが付かなくなるため
  readonly backlog?:
    | {
        readonly count: number;
        readonly oldestAt?: string;
        readonly typeBreakdown?: InboxBacklogBreakdown;
      }
    | 'unreadable'
    | undefined;
  readonly queuedInMemory?: number | undefined;
}

/** 節を組む1行と、その行の名前（診断が行ごとの長さを数える）。名前は文字列には現れない。 */
export interface SituationPart {
  readonly name: string;
  readonly line: string;
}

/** 節の文字列は部分の連結そのものにする: 文字列と診断の内訳が別々に組まれて食い違う形を作らないため。 */
export function describeSituation(input: SituationInput): string {
  return sectionBlock(describeSituationParts(input).map((part) => part.line));
}

/**
 * 節の各行の長さ（その行の後ろの改行1つを含む）と、`sectionBlock` が末尾に足す区切り（`separator`）。
 * 値の和は `describeSituation` の文字列の長さに一致する（`sectionBlock` は行を `\n` で繋ぎ、`\n---\n` を足す）。
 */
export function situationPartChars(parts: readonly SituationPart[]): Record<string, number> {
  const chars: Record<string, number> = {};
  for (const part of parts) chars[part.name] = part.line.length + 1;
  chars.separator = sectionBlock([]).length;
  return chars;
}

export function describeSituationParts(input: SituationInput): SituationPart[] {
  const counts = countManagerSituation(input.managers);
  const byState = countRunnerStates(input.runners);
  const runnerBreakdown = [...byState.entries()]
    .map(([state, count]) => `${state} ${count}`)
    .join(' / ');
  const inboxBacklogLine = describeSituationInboxBacklog(input.backlog);
  const inboxQueuedLine = describeInboxBacklogQueuedInMemory(input.queuedInMemory);
  const at = input.at ?? Date.now();
  // at をそのまま渡す: ここで Date.now() を引き直すと、節が名乗る時刻とこの本数の観測時刻がずれるため
  const withheldReportsClause = describeWithheldReportsClause(input.managers, at);
  const recentStarts = countRecentManagerStarts(input.managers, at);
  const latestStart = latestManagerStartAt(input.managers);
  const lastStartClause =
    latestStart === undefined ? '' : `（最後の起動は ${formatMinutesAgo(at - latestStart)}）`;
  const showTokens = !(input.tokens === undefined && input.active === undefined);
  // lost は「その他」の直前に置く: lost はそこから切り出したもので、隣に並べば「その他が減って lost が増えた」と読めるため
  // 経過の句だけ引数にする: 経過は時刻の流れだけで毎回変わる部分で、本数の部分と分けて読めるようにするため
  const delegationLineWith = (startClause: string): string =>
    `委譲 全 ${counts.total} 本: 走行中 ${counts.running} / 返事待ち ${counts.waitingHuman} / ` +
    `背景処理待ち ${counts.awaitingBackground}${withheldReportsClause} / 手が空いている ${counts.idle} / ` +
    (counts.lost === 0 ? '' : `${LOST_LABEL} ${counts.lost} / `) +
    `その他 ${counts.other}。話しかけられる ${counts.reachable} 本。` +
    // 横断する軸は分割の後ろに置く: 区分の並びの中へ差し込むと、足せば total になる数の列に別の軸が混ざるため
    (counts.lastTurnFailed === 0
      ? ''
      : `${LAST_FAILURE_LABEL}のは ${counts.lastTurnFailed} 本` +
        `（うち「手が空いている」に数えたものが ${counts.lastTurnFailedIdle} 本。` +
        '上の区分とは足し合わせない）。') +
    // lastTurnFailed の直後に置く: 離すと片方だけが「唯一の失敗の軸」に見えるため
    (counts.usageStopped === 0
      ? ''
      : `${USAGE_STOPPED_LABEL}のは ${counts.usageStopped} 本` +
        `（うち「手が空いている」に数えたものが ${counts.usageStoppedIdle} 本。` +
        '上の区分とは足し合わせない）。') +
    (counts.runnerVanished === 0
      ? ''
      : `${RUNNER_VANISHED_LABEL}のは ${counts.runnerVanished} 本` +
        '（必ず「走行中」の内側。上の区分とは足し合わせない）。') +
    (counts.silentTurn === 0
      ? ''
      : `${SILENT_TURN_LABEL}のは ${counts.silentTurn} 本` +
        '（「走行中」か「背景処理待ち」、または走りかけの処理を残した done の内側。上の区分とは足し合わせない）。') +
    (counts.detachedProcesses === 0
      ? ''
      : `${DETACHED_PROCESSES_LABEL}のは ${counts.detachedProcesses} 本` +
        '（status が done の委譲の内側。上の区分とは足し合わせない）。') +
    (counts.backgroundWhileDone === 0
      ? ''
      : `${BACKGROUND_WHILE_DONE_LABEL}のは ${counts.backgroundWhileDone} 本` +
        '（status が done の委譲の内側。上の区分とは足し合わせない）。') +
    // 0 本でも出す: 0 が合図で、閾値も ⚠ も持たないため
    `直近${RECENT_MANAGER_START_WINDOW_HOURS}時間に起こした ${recentStarts} 本${startClause}。`;
  const runnerLine = `器 ${input.runners.length} 台${runnerBreakdown === '' ? '' : `: ${runnerBreakdown}`}。`;
  const tokenLine = showTokens
    ? describeTokenSituation({
        tokens: input.tokens,
        active: input.active,
        at,
        ...(input.tokenUses === undefined ? {} : { uses: input.tokenUses }),
      })
    : null;
  return [
    {
      name: 'head',
      line: `${SITUATION_HEAD}（${readAtLabel(at)} に数えた材料だけ。何をするかは決めない）。`,
    },
    { name: 'delegation', line: delegationLineWith(lastStartClause) },
    // 断りは本数の直後に並べる: 数と、そこから何を確かめるかを離すと数だけが読まれるため。0 のときは1文字も出さない
    ...(counts.lost === 0 ? [] : [{ name: 'lostNotice', line: LOST_NOTICE }]),
    ...(counts.lastTurnFailed === 0
      ? []
      : [{ name: 'lastFailureNotice', line: LAST_FAILURE_NOTICE }]),
    ...(counts.usageStopped === 0
      ? []
      : [{ name: 'usageStoppedNotice', line: USAGE_STOPPED_NOTICE }]),
    ...(counts.runnerVanished === 0
      ? []
      : [{ name: 'runnerVanishedNotice', line: RUNNER_VANISHED_NOTICE }]),
    ...(counts.silentTurn === 0 ? [] : [{ name: 'silentTurnNotice', line: SILENT_TURN_NOTICE }]),
    ...(counts.detachedProcesses === 0
      ? []
      : [{ name: 'detachedProcessesNotice', line: DETACHED_PROCESSES_NOTICE }]),
    ...(counts.backgroundWhileDone === 0
      ? []
      : [{ name: 'backgroundWhileDoneNotice', line: BACKGROUND_WHILE_DONE_NOTICE }]),
    { name: 'runners', line: runnerLine },
    { name: 'readings', line: READINGS_REF },
    ...(inboxBacklogLine === null ? [] : [{ name: 'inboxBacklog', line: inboxBacklogLine }]),
    // メモリの配達待ち行列は器の行数の直後に置く: 離すと器の行数の1行だけが「受信箱の全部」に見えるため
    ...(inboxQueuedLine === null ? [] : [{ name: 'inboxQueued', line: inboxQueuedLine }]),
    // 鍵の行は最後に置く: 数えた材料の後に、判断を縛る不変条件が来る順にするため
    ...(tokenLine === null ? [] : [{ name: 'tokens', line: tokenLine }]),
  ];
}

// 区分の読み方は全文をシステムプロンプトに置き、ここは参照だけにする（2026-11 のオーナー判断で #4269 の B3「毎ターン全文」を変えた）。
// 参照は委譲の本数が 0 でも出す: B3 の「0 本でも読み方を落とさない」は、参照が指す全文で保つため
const READINGS_REF = readingRef(READING.categories);

// 行を消さず、0 でも埋めない: 0 で埋めると「全部片付いている」と読め、いちばん見落としたい向きへ倒れるため
export function describeSituationUnavailable(error: unknown, at: number = Date.now()): string {
  return sectionBlock([
    // こちらも時刻を名乗る: 数えられた節だけが名乗る形にすると非対称そのものが理由を要求するため
    `${SITUATION_HEAD}を数えられなかった（${readAtLabel(at)} 時点）: ${reasonOf(error)}`,
    'これは「全部片付いている」ではなく「**数えられなかった**」である。' +
      '本数が要るなら `manager_list` / `runner_list` を自分で呼ぶこと。',
  ]);
}
