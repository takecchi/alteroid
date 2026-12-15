import type {
  AgentTokenView,
  TokenAvailability,
  TokenDistribution,
  TokenLoad,
  TokenRecovery,
  TokenRotationEntry,
  TokenRotationSettings,
} from '@alteroid/logic';

// token-pool.ts の tokenAvailabilityAt を import せず書き写す: core の1関数のつもりでも sideEffects 未宣言でバンドラがパッケージ全体を tree-shake できず、1.2MB のチャンクを作った事故があるため
export function tokenAvailabilityAt(
  token: Pick<AgentTokenView, 'disabledAt' | 'invalidatedAt' | 'cooldownUntil' | 'modelCooldowns'>,
  // 既定引数に Date.now() を持つ: コンポーネント本体で直接 Date.now() を呼ぶと react-hooks/purity に落ちるため
  at: number = Date.now(),
): TokenAvailability {
  if (token.disabledAt !== undefined) return 'disabled';
  if (token.invalidatedAt !== undefined) return 'invalidated';
  if (token.cooldownUntil !== undefined && token.cooldownUntil > at) return 'cooling';
  // 系列だけの冷却も冷却中と読む（保守側。core の tokenAvailabilityAt と同じ見え方）。系列ごとの見分けは liveModelCooldowns / summarizePool
  if (Object.values(token.modelCooldowns ?? {}).some((one) => one.until > at)) return 'cooling';
  return 'ready';
}

type ModelCooldownView = NonNullable<
  NonNullable<AgentTokenView['modelCooldowns']>[keyof NonNullable<AgentTokenView['modelCooldowns']>]
>;

// 明けた系列は出さない（鍵は ready と同じ）
export function liveModelCooldowns(
  token: Pick<AgentTokenView, 'modelCooldowns'>,
  at: number = Date.now(),
): { family: string; cooldown: ModelCooldownView }[] {
  return Object.entries(token.modelCooldowns ?? {}).flatMap(([family, cooldown]) =>
    cooldown !== undefined && cooldown.until > at ? [{ family, cooldown }] : [],
  );
}

// 鍵まるごとの冷却（cooldownUntil）が生きているか。系列だけの冷却は含めない
export function isWholeKeyCooling(
  token: Pick<AgentTokenView, 'disabledAt' | 'invalidatedAt' | 'cooldownUntil'>,
  at: number = Date.now(),
): boolean {
  return (
    token.disabledAt === undefined &&
    token.invalidatedAt === undefined &&
    token.cooldownUntil !== undefined &&
    token.cooldownUntil > at
  );
}

export interface PoolCounts {
  ready: number;
  // 鍵まるごとの冷却は無く、系列だけ冷えている鍵
  familyOnly: number;
  byFamily: [string, number][];
  wholeKey: number;
}

// 一覧の「冷却中」を、鍵まるごとと系列だけに分けて数える（#6973）。外した・失効した鍵は数えない
export function summarizePool(
  tokens: readonly Pick<
    AgentTokenView,
    'disabledAt' | 'invalidatedAt' | 'cooldownUntil' | 'modelCooldowns'
  >[],
  at: number = Date.now(),
): PoolCounts {
  const counts: PoolCounts = { ready: 0, familyOnly: 0, byFamily: [], wholeKey: 0 };
  const byFamily = new Map<string, number>();
  for (const token of tokens) {
    const availability = tokenAvailabilityAt(token, at);
    if (availability === 'ready') counts.ready += 1;
    if (availability !== 'cooling') continue;
    if (isWholeKeyCooling(token, at)) {
      counts.wholeKey += 1;
      continue;
    }
    counts.familyOnly += 1;
    for (const { family } of liveModelCooldowns(token, at)) {
      byFamily.set(family, (byFamily.get(family) ?? 0) + 1);
    }
  }
  counts.byFamily = [...byFamily];
  return counts;
}

export function describePoolCounts(counts: PoolCounts): string {
  const family =
    counts.familyOnly === 0
      ? ''
      : ` / 系列だけ止まっている ${String(counts.familyOnly)} 本（${counts.byFamily
          .map(([name, count]) => `${name} ${String(count)}`)
          .join('・')}）`;
  return `使える ${String(counts.ready)} 本${family} / 冷却中（鍵まるごと） ${String(counts.wholeKey)} 本`;
}

// 送られてくる値は投げずに「未知である」とそのまま出す: サーバのほうが新しい窓が必ず在り、投げると1行の未知が一覧を丸ごと消すため
// 黙って既知のどれかへ寄せない: 寄せると読む側は嘘の状態を見るため
// ここに数を書かない: 数のほうが先に腐り、数え上げの持ち主は schema.ts の z.enum のため
function describeUnknown(value: never, label: string): string {
  return `未知の${label}（${String(value)}）。この画面より新しいサーバが送った値である`;
}

// 送られてくる値には使わない: サーバのほうが新しい窓で throw するため（この画面が自分で作る値にだけ使う）
function assertNever(value: never, label: string): never {
  throw new Error(`未知の${label}: ${JSON.stringify(value)}`);
}

export function describeAvailability(state: TokenAvailability): {
  label: string;
  tone: 'ok' | 'warn' | 'neutral' | 'danger';
} {
  switch (state) {
    case 'ready':
      return { label: '使用可能', tone: 'ok' };
    case 'cooling':
      return { label: '休止中', tone: 'warn' };
    case 'disabled':
      return {
        label: '無効化済み（人間が外した。自動では戻らない。「戻す」で人間が戻す）',
        tone: 'neutral',
      };
    case 'invalidated':
      return { label: '失効（通らないと確定。人間が外すまで戻らない）', tone: 'danger' };
    default:
      return assertNever(state, 'トークンの状態');
  }
}

// 3値を2値へ潰さない: 枠と課金枠の食い違いが画面から消えるため
// 無い回は「記録が無い」と出す: 古い行か欄を返さない版のデーモンのどちらかで、どちらも権威ある値とは言えないため
export function describeCooldownSource(source: AgentTokenView['cooldownSource']): string {
  switch (source) {
    case undefined:
      return '記録が無い（この期限が確かな値かどうかは言えない）';
    case 'quota_reset':
      return '利用枠の復活時刻（確かな値）';
    case 'overage_reset':
      return '従量課金枠の復活時刻（確かな値。利用枠そのものではない）';
    case 'notice_text':
      return '上限の文言に書かれていた時刻（推測。ただし既定よりは良い）';
    case 'default':
      return '設定の既定（ただの推測である）';
    default:
      return describeUnknown(source, '休止の期限の出所');
  }
}

export function describeFingerprint(token: AgentTokenView): string {
  if (token.sha256 !== undefined) return token.sha256;
  // 「不明」ではなく想定外であることを名指しする: 実装上ここには来ないはずのため
  return '（識別用の値が無い。想定外の行）';
}

// unknown を「取れなかった」と扱わない: 実装が持つ正規の3値目のため
export function describeRecovery(recovery: TokenRecovery): string {
  switch (recovery) {
    case 'time':
      return '分類: 時間で戻る見込み（リセットを待てば良い）';
    case 'action':
      return '分類: 人の対応が要る見込み（入金・管理者の設定・座席種別の変更など）';
    case 'unknown':
      return '分類: どちらとも言えない（時間で戻るとも、人の対応が要るとも言えない。捨てる判断の根拠にしないこと）';
    default:
      // 投げない: 送られてくる値で、サーバのほうが新しい窓を先に持つため
      return describeUnknown(recovery, '回復の見込み');
  }
}

export function describeRotateOn(policy: TokenRotationSettings['rotateOn']): string {
  switch (policy) {
    case 'free_exhausted':
      return '無料枠が尽きたら切り替える（既定）';
    case 'overage_exhausted':
      return '課金枠まで使い切ってから切り替える';
    case 'off':
      return '切り替えない（記録だけする）';
    default:
      // 投げない: 送られてくる値で、サーバのほうが新しい窓を先に持つため
      return describeUnknown(policy, '切り替える条件');
  }
}

// satisfies Record<…, true> で縛る: 配列リテラルに型注釈を付けた形では、値が増えた日に欠けたまま黙って通り、書き込み側は「選べない値が在る」ことを何も言わないため
export const ROTATE_ON_OPTIONS = Object.keys({
  free_exhausted: true,
  overage_exhausted: true,
  off: true,
} satisfies Record<TokenRotationSettings['rotateOn'], true>) as TokenRotationSettings['rotateOn'][];

const BALANCED_LABEL =
  '同じ担当には同じトークンを使い続け、混んできたら新しい作業から空いているトークンへ移す';

// 欄が無いのを balanced と読む: サーバの distributionOf（DEFAULT_TOKEN_DISTRIBUTION、#6642）と同じ読み方のため
export function describeDistribution(distribution: TokenRotationSettings['distribution']): string {
  switch (distribution) {
    case undefined:
      return `${BALANCED_LABEL}（未設定。既定）`;
    case 'failover':
      return '1本ずつ使い、止まったら次へ切り替える';
    case 'balanced':
      return BALANCED_LABEL;
    default:
      // 投げない: 送られてくる値で、サーバのほうが新しい窓を先に持つため
      return describeUnknown(distribution, '配り方');
  }
}

// ROTATE_ON_OPTIONS と同じ形で縛る: 値が増えた日に選べない値が黙って残らないため
export const DISTRIBUTION_OPTIONS = Object.keys({
  balanced: true,
  failover: true,
} satisfies Record<TokenDistribution, true>) as TokenDistribution[];

const LOAD_WINDOW_LABELS: Readonly<Record<string, string>> = {
  five_hour: '5時間',
  seven_day: '週',
  seven_day_opus: '週（Opus）',
  seven_day_sonnet: '週（Sonnet）',
};

// 測っていない鍵を 0% と書かない: 「空いている」と読めるため（#6633。CLI の describeTokenLoad と同じ線）
// 測れなかった回は理由を原文で出す: 「まだ測っていない」と潰すと、壊れているのか待てば出るのかが区別できないため
export function describeTokenLoad(
  loads: readonly TokenLoad[],
  tokenId: string,
): { text: string; at?: string } {
  const load = loads.find((entry) => entry.tokenId === tokenId);
  if (load === undefined) {
    return { text: 'まだ測っていない（デーモンの起動後、このトークンの観測が無い）' };
  }
  const { state } = load;
  switch (state.state) {
    case 'ok': {
      const parts = state.usage.windows.flatMap((window) =>
        window.utilization === undefined
          ? []
          : [
              `${LOAD_WINDOW_LABELS[window.kind] ?? window.kind} ${String(Math.round(window.utilization))}%`,
            ],
      );
      if (parts.length === 0) return { text: '使用率が取れない', at: state.usage.at };
      return { text: parts.join(' / '), at: state.usage.at };
    }
    case 'failed':
    case 'unavailable':
      return { text: `測れなかった — ${state.reason}`, at: state.at };
    case 'unknown':
      return { text: 'まだ測っていない' };
    default:
      // 投げない: 送られてくる値で、サーバのほうが新しい窓を先に持つため
      return {
        // 判別子だけ出す: 丸ごと渡すと [object Object] になるため
        text: describeUnknown((state as { state: never }).state, '枠の観測の状態'),
      };
  }
}

// ここだけ assertNever を使わない: 送られてくる値でサーバのほうが新しい窓を先に持ち、throw すると1行の未知が一覧全部を消すため
// not_rotated は freshness も見て言い分ける: stale の回は契機に当たっており、「契機に当たらなかった」と書くと嘘になるため
// event を増やして分けない: 外向きの面（openapi.json）が動くうえ、freshness に既に在る情報のため
export function describeEvent(
  event: TokenRotationEntry['event'],
  freshness?: TokenRotationEntry['freshness'],
): {
  label: string;
  tone: 'ok' | 'warn' | 'neutral' | 'danger';
} {
  switch (event) {
    case 'rotated':
      return {
        label:
          '切り替えた（次のトークンを渡した。動いている最中のセッションにはまだ反映されていない）',
        tone: 'warn',
      };
    case 'exhausted':
      return { label: '候補が無い（全層が止まる）', tone: 'danger' };
    case 'sweep_stopped':
      return {
        label: '候補を試し切る前に打ち切った（まだ試していない候補が残っている）',
        tone: 'warn',
      };
    case 'not_rotated':
      return freshness === 'stale'
        ? {
            label: '切り替えなかった（すでに切り替えた後の通知。条件には当たっている）',
            tone: 'neutral',
          }
        : { label: '切り替えなかった（条件に当たらなかった。正常）', tone: 'neutral' };
    case 'parked':
      // rotated と同じ warn にしない: 撒けてはいるがいま通る鍵は1本も無く、exhausted と同じ重さの danger のため
      return {
        label: 'いま使える鍵が無い（いちばん早く戻る鍵を渡して待っている）',
        tone: 'danger',
      };
    case 'recovered':
      return { label: '止まっていた使用中のトークンが、また通ることを確認できた', tone: 'ok' };
    case 'reopened':
      // recovered と label を同じ文にしない: あちらは観測、こちらは時計で、同じ文だと読む側は observed だと思うため
      return {
        label: '使用中のトークンの休止が明けた（時刻が過ぎただけ。通ることまでは確認していない）',
        tone: 'ok',
      };
    case 'restored':
      return { label: '起動時に使用中のトークンを渡し直した', tone: 'neutral' };
    case 'restore_failed':
      return { label: '起動時の渡し直しに失敗', tone: 'danger' };
    case 'cooled':
      return {
        label:
          '割り当てたトークン1本が枠に当たったので休ませた（使用中のトークンは切り替えていない）',
        tone: 'warn',
      };
    case 'reassigned':
      return { label: '休ませたトークンを使っていた作業を、別のトークンへ移した', tone: 'neutral' };
    default:
      return { label: describeUnknown(event, '切り替えの出来事'), tone: 'neutral' };
  }
}

export function describeFreshness(freshness: NonNullable<TokenRotationEntry['freshness']>): string {
  switch (freshness) {
    case 'current':
      return '現在の観測';
    case 'stale':
      return '古い観測';
    case 'unknown':
      return '不明（どのトークンの観測か分からない箇所からの記録。「古い観測」とは別の意味）';
    default:
      // 投げない: 送られてくる値で、サーバのほうが新しい窓を先に持つため
      return describeUnknown(freshness, '観測の新しさ');
  }
}

export function describeRecoveredSource(
  source: NonNullable<TokenRotationEntry['recoveredSource']>,
): string {
  switch (source) {
    case 'account_probe':
      return 'セッションを使わずに、利用枠を直接確かめて観測した';
    case 'turn_success':
      return '実際の応答が成功したので観測できた（セッション単位の上限にも効く）';
    case 'trial':
      return '試しに使って通ったので観測できた（実際のターンの成功ではない）';
    default:
      return describeUnknown(source, '回復の観測元');
  }
}

type RotationSignal = NonNullable<TokenRotationEntry['signal']>;
type RotationReason = NonNullable<TokenRotationEntry['reason']>;

// Record にする: schema の enum に値が増えると型検査が落ち、足し忘れに気づけるため
// 表に無い値は素の値のまま出す: 送られてくる値はこの画面より新しいことがあるため
const ROTATION_SIGNAL_LABELS: Record<RotationSignal, string> = {
  reached: '利用枠に達して、仕事が止まった',
  quota_rejected: '利用枠が尽きた（従量課金枠は見ていない）',
  overage_closed: '利用枠が尽き、従量課金枠も閉じている',
  entered_overage: '従量課金枠から使い始めた（まだ動く）',
  org_policy: '組織の方針で止められている（利用枠の話ではない）',
  warning: '利用枠が近づいている',
  none: '切り替える材料が無かった',
  stranded: '使っているトークンは通らないのに、通る候補が在る',
  settings_unreadable: '切り替えの設定が読めなかった',
};

const ROTATION_REASON_LABELS: Record<RotationReason, string> = {
  pool_changed: 'トークンの一覧が変わった',
  settings_changed: '切り替えの設定が変わった',
  tick: '定期の見張り',
  runner_connected: '実行環境が繋がった',
  account_probe: '利用枠を直接確かめた結果が届いた',
  startup: '起動した直後',
  turn_succeeded: '使っているトークンで応答が成功した',
  trial_succeeded: '試しに使った候補が通った',
};

function rotationLabel(labels: Record<string, string>, value: string): string {
  return Object.hasOwn(labels, value) ? labels[value]! : `${value}（この画面にまだ言い方が無い値）`;
}

export function describeRotationSignal(signal: RotationSignal): string {
  return rotationLabel(ROTATION_SIGNAL_LABELS, signal);
}

export function describeRotationReason(reason: RotationReason): string {
  return rotationLabel(ROTATION_REASON_LABELS, reason);
}

const WEEK_MS = 7 * 24 * 60 * 60 * 1000;
const WEEKDAY_JA = ['日', '月', '火', '水', '木', '金', '土'];

/** 週の枠のリセット（#6651）を「毎週 火曜 22:00（Asia/Tokyo）」の形と、次の瞬間にする。時間帯が読めなければ `undefined`。 */
export function weeklyResetSchedule(
  weeklyReset: NonNullable<AgentTokenView['weeklyReset']>,
  // 既定引数に Date.now() を持つ: コンポーネント本体で直接 Date.now() を呼ぶと react-hooks/purity に落ちるため
  at: number = Date.now(),
): { schedule: string; nextAt: number } | undefined {
  let parts: Intl.DateTimeFormatPart[];
  try {
    parts = new Intl.DateTimeFormat('en-US', {
      timeZone: weeklyReset.zone,
      weekday: 'short',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    }).formatToParts(new Date(weeklyReset.at));
  } catch {
    return undefined;
  }
  const weekday = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(
    parts.find((part) => part.type === 'weekday')?.value ?? '',
  );
  const hour = parts.find((part) => part.type === 'hour')?.value;
  const minute = parts.find((part) => part.type === 'minute')?.value;
  if (weekday < 0 || hour === undefined || minute === undefined) return undefined;
  // 7日ずつ足す: 夏時間のある時間帯では壁時計が1時間ずれうるが、予定の言い方（曜日と時刻）は観測した回の壁時計で出す
  const weeksAhead = at <= weeklyReset.at ? 0 : Math.ceil((at - weeklyReset.at) / WEEK_MS);
  return {
    schedule: `毎週 ${WEEKDAY_JA[weekday]}曜 ${hour}:${minute}（${weeklyReset.zone}）`,
    nextAt: weeklyReset.at + weeksAhead * WEEK_MS,
  };
}

// 画面にも1行で出す注記。デーモンの応答の `note` と同じ内容（応答を待たずに、押す前から読めるようにするため）
export const TOKEN_TRY_SCOPE_NOTE =
  '確かめられるのは、使われている系列（クローンのモデルと、名乗った manager・作業者のモデル）の枠だけです。名乗りが無ければクローンのモデルの枠だけです';

interface TryModelView {
  family?: string;
  model: string;
  kind: string;
  reason?: string;
  cooldownCleared?: boolean;
  cooldownKept?: boolean;
}

// 系列ごとの結果を1文にする（例: 「fable: 上限（…）・冷却を記録／opus: 通った・冷却を解いた」）。未知の kind は投げずに素の値を出す
export function describeTryModels(models: readonly TryModelView[]): string {
  return models
    .map((one) => {
      const label = one.family ?? one.model;
      switch (one.kind) {
        case 'passed':
          return `${label}: 通った${one.cooldownCleared === true ? '・冷却を解いた' : ''}`;
        case 'rejected':
          return `${label}: 上限（${one.reason ?? '理由は分かりません'}）${one.cooldownKept === true ? '・冷却を記録' : ''}`;
        case 'undecidable':
          return `${label}: 判定できなかった（${one.reason ?? '理由は分かりません'}）`;
        default:
          return `${label}: 未知の結果（${one.kind}）`;
      }
    })
    .join('／');
}

// 値は載せない（応答にも無い）。未知の結果は投げずにそのまま出す: サーバのほうが新しい窓があり、投げると行の操作が丸ごと消えるため
export function describeTryResult(view: {
  result: string;
  reason?: string;
  cooldownCleared?: boolean;
  cooldownKept?: boolean;
  retryAfterSeconds?: number;
  cause?: string;
  models?: readonly TryModelView[];
}): { tone: 'ok' | 'warn'; text: string } {
  // 系列ごとの結果が在れば、それを出す。無い応答（古いデーモン）は下の今までの文
  if (view.models !== undefined && view.models.length > 0) {
    const passed = view.result === 'passed';
    return {
      tone: passed ? 'ok' : 'warn',
      text: `${describeTryModels(view.models)}。冷却は、冷却中だった系列だけ書き換えます（冷却中でない系列と判定できなかった系列は何も書きません）。`,
    };
  }
  switch (view.result) {
    case 'passed':
      return {
        tone: 'ok',
        text:
          view.cooldownCleared === true
            ? '通りました。冷却を解きました。'
            : '通りました（冷却中ではなかったので、何も変えていません）。',
      };
    case 'rejected':
      return {
        tone: 'warn',
        text:
          `拒否されました: ${view.reason ?? '理由は分かりません'}。` +
          (view.cooldownKept === true
            ? '冷却はそのままです。'
            : '冷却中ではなかったので、何も変えていません。'),
      };
    case 'undecidable':
      return {
        tone: 'warn',
        text: `試せませんでした（判定できなかった）: ${view.reason ?? '理由は分かりません'}。何も変えていません。`,
      };
    case 'too_soon':
      return {
        tone: 'warn',
        text: `直前に試したばかりです。あと ${String(view.retryAfterSeconds ?? 0)} 秒で試せます（試していません）。`,
      };
    case 'not_tryable':
      return {
        tone: 'warn',
        text: `この鍵は試せません（${view.cause ?? '理由は分かりません'}）。試していません。`,
      };
    default:
      return {
        tone: 'warn',
        text: `未知の結果（${view.result}）。この画面より新しいサーバが送った値である`,
      };
  }
}
