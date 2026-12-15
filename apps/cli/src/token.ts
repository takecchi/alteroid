import { stdin } from 'node:process';
import { stdout } from './terminal-out.js';
import type { InferRequestType, InferResponseType } from 'hono/client';
import type { DaemonClient } from './client.js';

import {
  describeAuthFailure,
  fetchDaemon,
  forbiddenError,
  resolveTarget,
  type Target,
} from './target.js';
import { confirmIrreversible } from './confirm.js';
import { redactError } from './redact.js';
import { readBodyArg } from './input-errors.js';

// デーモンの応答の型から導く（型付きクライアントの `InferResponseType`）: 手で写さない。欄が増えたら tsc が教える
// 型だけ: 実行時は従来どおり `fetchDaemon` で撃つ（`createClient` は呼ばない）
type TokensView = InferResponseType<DaemonClient['tokens']['$get'], 200>;
type AgentTokenView = TokensView['tokens'][number];
type TokenRotationSettings = InferResponseType<DaemonClient['tokens']['policy']['$put'], 200>;
type TokenHolder = NonNullable<TokensView['usedBy']>[number];
type TokenLoad = NonNullable<TokensView['loads']>[number];
type AgentTokenInput = InferRequestType<DaemonClient['tokens']['$put']>['json']['tokens'][number];
// 置き換えの応答と、読めない行を消す応答（どちらも読み直しに失敗すると `viewUnavailable` だけを返す）
type PutTokensView = InferResponseType<DaemonClient['tokens']['$put'], 200>;
type RemoveUnreadableView = InferResponseType<
  DaemonClient['tokens']['unreadable']['remove']['$post'],
  200
>;

function describeDistribution(settings: TokenRotationSettings): string {
  return `配り方: ${settings.distribution ?? 'balanced'}（未設定なら balanced（既定））\n`;
}

// 直し方は両方を渡す形だけを案内する: 読めない現在値は、両方揃った入力でしか上書きできないため
export const SETTINGS_UNREADABLE_FIX_COMMAND =
  'alteroid token policy <free_exhausted|overage_exhausted|off> --cooldown-ms <ミリ秒>';

function describeSettingsUnreadable(reason: string | undefined): string {
  return (
    `回転の設定は読めない（消えたのではなく、読めない形で入っている）: ${reason ?? '理由不明'}\n` +
    `直すには、回す契機と冷却の既定の両方を指定して保存し直す（片方だけでは保存できない）:\n` +
    `  ${SETTINGS_UNREADABLE_FIX_COMMAND}\n`
  );
}

// 返さない版（どの欄も無い）は一行も出さない: 「まだ一度も無い」と偽らないため
export function describeActive(view: TokensView): string {
  if (view.active !== undefined) {
    return `現役の指名: ${view.active.tokenId}（世代 ${String(view.active.generation)}、${view.active.rotatedAt}）\n`;
  }
  if (view.activeUnreadable !== undefined) {
    return `現役の指名は読めない（${view.activeUnreadable.reason}）。下の一覧のどれが現役かは言えない。\n`;
  }
  if (view.activeNever === true) {
    // 器の環境変数へは倒れない（2026-09-14 から）: 指名が無い間、回し手は何も撒かない
    return '現役の指名: まだ一度も無い（プールからまだ一度も回していないので、鍵は撒かれていない）\n';
  }
  return '';
}

function describeRowsUnreadable(unreadable: TokensView['rowsUnreadable'] | undefined): string {
  if (unreadable === undefined || unreadable.count === 0) return '';
  const lines = unreadable.rows.map((row) => {
    const identity =
      [
        row.id === undefined ? null : `id=${row.id}`,
        row.label === undefined ? null : `label=${row.label}`,
      ]
        .filter((part) => part !== null)
        .join(' ') || '（id もラベルも取れない）';
    return `  ${identity}  ${row.reason}\n`;
  });
  return (
    `読めないトークンの行が ${String(unreadable.count)} 件ある（消えたのではなく、読めない形で入っている）。` +
    'この一覧には載っていない:\n' +
    lines.join('') +
    'プールを書き換える操作（token add / remove / disable / enable）は、この行を捨てずに持ち越す。\n' +
    '消すには、id を指す: alteroid token remove-unreadable <id>' +
    (unreadable.rows.some((row) => row.id === undefined)
      ? '（id が取れない行は、この口では消せない）'
      : '') +
    '\n'
  );
}

function describeCarriedOver(view: PutTokensView): string {
  // 件数を言わない: 読み直しに失敗しており、「持ち越した行は無い」と読めてしまうため
  if (view.viewUnavailable !== undefined) {
    return (
      '保存した。ただし、保存後のプールを読み直せなかった（今の姿は分からない。' +
      '撃ち直さず、alteroid token list で確かめる）。\n'
    );
  }
  const unreadable = view.rowsUnreadable;
  if (unreadable === undefined || unreadable.count === 0) return '';
  return (
    `読めないトークンの行 ${String(unreadable.count)} 行は、捨てずに持ち越した` +
    '（消すには alteroid token remove-unreadable <id>。id は token list で見る）。\n'
  );
}

export async function tokenRemoveUnreadableCommand(
  ids: readonly string[],
  options: { yes?: boolean } = {},
): Promise<void> {
  const target = await resolveTarget();
  if (target.note !== null) throw new Error(target.note);
  await confirmIrreversible(
    `読めないトークンの行（id: ${ids.join(', ')}）を消します。壊れた行は消すと残りません。`,
    options,
  );
  const result = (await request(target, '/tokens/unreadable/remove', {
    method: 'POST',
    body: JSON.stringify({ ids }),
  })) as RemoveUnreadableView;
  stdout.write(
    `読めないトークンの行を ${String(result.removedIds.length)} 行消した（id: ${result.removedIds.join(', ')}）。\n`,
  );
  // 残りの件数を言わない: 読み直しに失敗しており、「読めない行は無い」と読めてしまうため
  if (result.viewUnavailable !== undefined) {
    stdout.write(
      '消した後のプールを読み直せなかった（残りの読めない行は分からない。' +
        'alteroid token list で確かめる）。\n',
    );
    return;
  }
  const left = result.rowsUnreadable;
  if (left !== undefined) {
    stdout.write(
      `読めない行は、まだ ${String(left.count)} 行ある（alteroid token list で見る）。\n`,
    );
  }
}

export async function tokenListCommand(): Promise<void> {
  const target = await resolveTarget();
  if (target.note !== null) {
    stdout.write(`${target.note}\n`);
    return;
  }
  const view = (await request(target, '/tokens')) as TokensView;

  // 既定値で埋めない: 空欄と壊れた値を混同すると、設定したことが無いと誤読するため
  if (view.settings === undefined) {
    stdout.write(describeSettingsUnreadable(view.settingsUnreadable?.reason));
  } else {
    stdout.write(
      `回す契機: ${view.settings.rotateOn}（resetsAt が取れないときの冷却の既定 ${String(view.settings.cooldownMs)}ms）\n`,
    );
    stdout.write(describeDistribution(view.settings));
  }

  stdout.write(describeActive(view));
  stdout.write(describeRowsUnreadable(view.rowsUnreadable));

  if (view.tokens.length === 0 && view.rowsUnreadable !== undefined) {
    // 「登録されていません」と言わない: 読めない行が使えるかどうかは、ここからは分からないため
    stdout.write('読めたトークンの行は無い（登録されていない、とは言えない）。\n');
    stdout.write('読めない行が使えるかどうかは分からないので、自動切替が効かないとも言えない。\n');
    return;
  }

  if (view.tokens.length === 0) {
    stdout.write('トークンは登録されていません。\n');
    stdout.write(
      '**この状態では、クローンもマネージャーも走れません。** ' +
        '2026-09-14 から、認証は器の環境変数（CLAUDE_CODE_OAUTH_TOKEN）では持たず、' +
        'トークンプール（DB）だけが出所です。\n',
    );
    stdout.write('登録するには: alteroid token add --label <名前> --file <path>\n');
    return;
  }

  const now = Date.now();
  stdout.write(`本数: ${describePoolCounts(view.tokens, now)}\n`);
  stdout.write('\n');
  for (const token of [...view.tokens].sort((a, b) => a.order - b.order)) {
    const identity = `sha256=${token.sha256 ?? '（指紋が取れていない）'}`;
    const activeMark = view.active?.tokenId === token.id ? '  ← 現役' : '';
    stdout.write(
      `${String(token.order)}. ${token.label}  id=${token.id}  ${identity}${activeMark}\n`,
    );
    const stamps = describeStamps(token);
    if (stamps !== null) stdout.write(`   ${stamps}\n`);
    const status = describeStatus(token, now);
    if (status !== null) stdout.write(`   ${status}\n`);
    if (token.weeklyReset !== undefined) {
      stdout.write(`   ${describeWeeklyReset(token.weeklyReset, now)}\n`);
    }
    if (view.loads !== undefined) stdout.write(`   ${describeTokenLoad(view.loads, token.id)}\n`);
    if (view.usedBy !== undefined)
      stdout.write(`   ${describeTokenHolders(view.usedBy, token.id)}\n`);
  }
}

const WINDOW_LABELS: Readonly<Record<string, string>> = {
  five_hour: '5時間',
  seven_day: '週',
  seven_day_opus: '週（Opus）',
  seven_day_sonnet: '週（Sonnet）',
};

// 測っていない鍵を 0% と書かない: 「空いている」と読めるため（#6633）
export function describeTokenLoad(loads: readonly TokenLoad[], tokenId: string): string {
  const load = loads.find((entry) => entry.tokenId === tokenId);
  if (load === undefined) return '枠: まだ測っていない（デーモンの起動後、この鍵の観測が無い）';
  const { state } = load;
  switch (state.state) {
    case 'ok': {
      const parts = state.usage.windows.flatMap((window) =>
        window.utilization === undefined
          ? []
          : [
              `${WINDOW_LABELS[window.kind] ?? window.kind} ${String(Math.round(window.utilization))}%`,
            ],
      );
      if (parts.length === 0) return `枠: 使用率が取れない（${state.usage.at} 時点）`;
      return `枠: ${parts.join(' / ')}（${state.usage.at} 時点）`;
    }
    case 'failed':
    case 'unavailable':
      return `枠: 測れなかった — ${state.reason}（${state.at}）`;
    case 'unknown':
      return '枠: まだ測っていない';
    default: {
      // 実行時の倒れ先: 新しいデーモンが知らない状態を返しても、一覧の表示ごと落とさない
      const unhandled: never = state;
      void unhandled;
      return '枠: この CLI が知らない状態（CLI が古い）';
    }
  }
}

// 無い時刻を「不明」と書かず、その行だけ出さない: 取れなかったことを埋めないため
function describeStamps(token: AgentTokenView): string | null {
  const parts: string[] = [];
  if (token.createdAt !== undefined) parts.push(`置いた ${token.createdAt}`);
  if (token.updatedAt !== undefined) parts.push(`最後の更新 ${token.updatedAt}`);
  return parts.length === 0 ? null : parts.join(' / ');
}

type ModelCooldownView = NonNullable<
  NonNullable<AgentTokenView['modelCooldowns']>[keyof NonNullable<AgentTokenView['modelCooldowns']>]
>;

function liveModelCooldownsOf(token: AgentTokenView, now: number): [string, ModelCooldownView][] {
  return Object.entries(token.modelCooldowns ?? {}).flatMap(([family, cooldown]) =>
    cooldown !== undefined && cooldown.until > now
      ? [[family, cooldown] as [string, ModelCooldownView]]
      : [],
  );
}

// 一覧の頭の本数。冷却中を、鍵まるごとと系列だけに分けて数える（合算すると、Fable だけ止まった鍵がまるごと止まっているように読める）。外した・失効した鍵は数えない
export function describePoolCounts(tokens: readonly AgentTokenView[], now: number): string {
  let ready = 0;
  let wholeKey = 0;
  let familyOnly = 0;
  const byFamily = new Map<string, number>();
  for (const token of tokens) {
    if (token.disabledAt !== undefined || token.invalidatedAt !== undefined) continue;
    if (token.cooldownUntil !== undefined && token.cooldownUntil > now) {
      wholeKey += 1;
      continue;
    }
    const scoped = liveModelCooldownsOf(token, now);
    if (scoped.length === 0) {
      ready += 1;
      continue;
    }
    familyOnly += 1;
    for (const [family] of scoped) byFamily.set(family, (byFamily.get(family) ?? 0) + 1);
  }
  const family =
    familyOnly === 0
      ? ''
      : ` / 系列だけ止まっている ${String(familyOnly)} 本（${[...byFamily]
          .map(([name, count]) => `${name} ${String(count)}`)
          .join('・')}）`;
  return `使える ${String(ready)} 本${family} / 冷却中（鍵まるごと） ${String(wholeKey)} 本`;
}

function describeStatus(token: AgentTokenView, now: number): string | null {
  const parts: string[] = [];
  if (token.disabledAt !== undefined) {
    parts.push(`外されている（人間が明示的に。${token.disabledAt}）`);
  }
  if (token.invalidatedAt !== undefined) {
    parts.push(`失効: ${token.invalidatedReason ?? '理由不明'}（${token.invalidatedAt}）`);
  }
  if (token.cooldownUntil !== undefined && token.cooldownUntil > now) {
    const remainingMinutes = Math.ceil((token.cooldownUntil - now) / 60_000);
    parts.push(`冷却中（あと約 ${String(remainingMinutes)} 分。${describeCooldownSource(token)}）`);
  }
  // 系列だけの冷却は鍵まるごとの冷却とは別の語で出す（#6973）: 他の系列では使える
  for (const [family, cooldown] of liveModelCooldownsOf(token, now)) {
    const remainingMinutes = Math.ceil((cooldown.until - now) / 60_000);
    parts.push(
      `系列 ${family} だけ休止中（あと約 ${String(remainingMinutes)} 分。明け ${new Date(cooldown.until).toISOString()}。` +
        `原文: ${cooldown.reason}）`,
    );
  }
  if (token.lastRejectedReason !== undefined) {
    parts.push(`最後の拒否: ${token.lastRejectedReason}（${token.lastRejectedAt ?? '?'}）`);
  }
  // 断りを同じ行に置く: 実測の隣に判定を並べると、行ごと実測として読まれるため
  if (token.recovery !== undefined) {
    parts.push(`見込み: ${describeRecovery(token.recovery)}（文言からの分類。実測ではない）`);
  }
  return parts.length === 0 ? null : parts.join(' / ');
}

// 権威ある値のときも出所を言う: 何も書かないと「推測ではない」と「まだ対応していない版」の両方を意味してしまうため
function describeCooldownSource(token: AgentTokenView): string {
  switch (token.cooldownSource) {
    case 'quota_reset':
      return '出所は枠の resetsAt（権威ある値）';
    case 'overage_reset':
      return '出所は課金枠の overageResetsAt（権威ある値。枠そのものではない）';
    case 'notice_text':
      return '出所は上限の文言に書かれていた時刻（推測。ただし既定よりは良い）';
    case 'default':
      return '出所は設定の既定（ただの推測である）';
    // 型で塞いだ分岐にも倒れ先を持つ: CLI とデーモンは別に配られ、知らない語が来うるため
    default:
      return '出所は記録されていない';
  }
}

function describeRecovery(recovery: 'time' | 'action' | 'unknown'): string {
  return recovery === 'time'
    ? '時間で戻る'
    : recovery === 'action'
      ? '人間が動かないと戻らない（入金・管理者・座席種別）'
      : '分からない';
}

// 値をコマンドライン引数で受けない: `argv` は同じ器の他のプロセスから見えるため
export async function tokenAddCommand(options: { label: string; file?: string }): Promise<void> {
  // 標準入力を読む前に断る: 読み切ってから落ちると、渡した値が無駄になり理由も遅れるため
  const target = await resolveTarget();
  if (target.note !== null) throw new Error(target.note);
  const raw = await readBodyArg(options.file, stdin);
  const value = raw.trim();
  if (value.length === 0) {
    throw new Error('値が空である（ファイルか標準入力から、空でない値を渡す）');
  }

  const current = (await request(target, '/tokens')) as TokensView;
  const inputs: AgentTokenInput[] = [
    ...current.tokens.map(toInput),
    { label: options.label, value },
  ];
  const view = await putTokens(target, inputs, current.version);
  stdout.write(`トークン「${options.label}」を追加しました。\n`);
  stdout.write(describeCarriedOver(view));
}

export async function tokenRemoveCommand(
  id: string,
  options: { yes?: boolean } = {},
): Promise<void> {
  const target = await resolveTarget();
  // 確認を出す前に断る: 未ログインのまま「消してよいか」を聞くのは無意味なため
  if (target.note !== null) throw new Error(target.note);
  const current = (await request(target, '/tokens')) as TokensView;
  if (!current.tokens.some((token) => token.id === id)) {
    throw new Error(
      `id ${id} のトークンは見つかりません（alteroid token list で id を確かめてください）`,
    );
  }
  await confirmIrreversible(
    `トークン（id ${id}）を削除します。値は読み出せないので、登録し直すには元の値が要ります（値を残したまま外すなら alteroid token disable ${id}）。`,
    options,
  );
  const inputs = current.tokens.filter((token) => token.id !== id).map(toInput);
  const view = await putTokens(target, inputs, current.version);
  stdout.write(`トークン（id ${id}）を削除しました。\n`);
  stdout.write(describeCarriedOver(view));
}

export async function tokenDisableCommand(id: string): Promise<void> {
  await setDisabled(id, true);
}

export async function tokenEnableCommand(id: string): Promise<void> {
  await setDisabled(id, false);
}

async function setDisabled(id: string, disabled: boolean): Promise<void> {
  const target = await resolveTarget();
  if (target.note !== null) throw new Error(target.note);
  const current = (await request(target, '/tokens')) as TokensView;
  if (!current.tokens.some((token) => token.id === id)) {
    throw new Error(
      `id ${id} のトークンは見つかりません（alteroid token list で id を確かめてください）`,
    );
  }
  const inputs = current.tokens.map((token) =>
    token.id === id ? { ...toInput(token), disabled } : toInput(token),
  );
  const view = await putTokens(target, inputs, current.version);
  stdout.write(`トークン（id ${id}）を${disabled ? '外しました' : '戻しました'}。\n`);
  stdout.write(describeCarriedOver(view));
}

type TokenTryView =
  | InferResponseType<DaemonClient['tokens'][':id']['try']['$post'], 200>
  | InferResponseType<DaemonClient['tokens'][':id']['try']['$post'], 409>
  | InferResponseType<DaemonClient['tokens'][':id']['try']['$post'], 429>;

const TRY_SCOPE_NOTE =
  '確かめられるのはクローンのモデル（cloneModel）の枠だけです（モデル別の枠では、通っても層は通らないことがあります）。\n';

const TRY_MODELS_NOTE =
  '試したのは使われている系列（クローンのモデルと、名乗った manager・作業者のモデル）です。使われていない系列は確かめていません。\n';

type TryModelResult = NonNullable<Extract<TokenTryView, { models?: unknown }>['models']>[number];

// 例: fable: 上限（You've hit your Fable limit …）・冷却を記録／opus: 通った・冷却を解いた
function describeTryModels(models: readonly TryModelResult[]): string {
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
        // 型で塞いだ分岐にも倒れ先を持つ: CLI とデーモンは別に配られ、知らない語が来うるため
        default:
          return `${label}: この CLI が知らない結果（CLI が古い）`;
      }
    })
    .join('／');
}

const NOT_TRYABLE_CAUSE: Readonly<Record<string, string>> = {
  disabled: '外されている（disabled）ので',
  invalidated: '失効している（invalidated）ので',
  no_value: '値が無いので',
};

export async function tokenTryCommand(id: string): Promise<void> {
  const target = await resolveTarget();
  if (target.note !== null) throw new Error(target.note);
  const view = (await request(
    target,
    `/tokens/${encodeURIComponent(id)}/try`,
    { method: 'POST' },
    [409, 429],
  )) as TokenTryView;

  if (view.result === 'too_soon') {
    // 試していないので例外にする: 何もせず 0 で返すと、スクリプトが「確かめた」と誤読するため
    throw new Error(
      `直前に試したばかりです。あと ${String(view.retryAfterSeconds)} 秒で試せます（試していません）。`,
    );
  }
  if (view.result === 'not_tryable') {
    throw new Error(
      `トークン（id ${id}）は${NOT_TRYABLE_CAUSE[view.cause] ?? '試せない状態なので'}試しませんでした。`,
    );
  }
  // 系列ごとの結果が在れば、それを出す。無い応答（古いデーモン）は今までの文
  if ('models' in view && view.models !== undefined && view.models.length > 0) {
    stdout.write(`トークン（id ${id}）: ${describeTryModels(view.models)}\n`);
    stdout.write(
      '冷却は、冷却中だった系列だけ書き換えます（冷却中でない系列と判定できなかった系列は何も書きません）。\n',
    );
    stdout.write(TRY_MODELS_NOTE);
    return;
  }
  if (view.result === 'passed') {
    stdout.write(
      view.cooldownCleared === true
        ? `トークン（id ${id}）は通りました。冷却を解きました。\n`
        : `トークン（id ${id}）は通りました（冷却中ではなかったので、何も変えていません）。\n`,
    );
  } else if (view.result === 'rejected') {
    stdout.write(
      `トークン（id ${id}）は拒否されました: ${view.reason ?? '理由は分かりません'}\n` +
        (view.cooldownKept === true
          ? '冷却はそのままです。\n'
          : '冷却中ではなかったので、何も変えていません。\n'),
    );
  } else {
    stdout.write(
      `トークン（id ${id}）は試せませんでした（判定できなかった）: ${view.reason ?? '理由は分かりません'}\n` +
        '何も変えていません。\n',
    );
  }
  stdout.write(TRY_SCOPE_NOTE);
}

const ROTATE_ON_VALUES: readonly string[] = ['free_exhausted', 'overage_exhausted', 'off'];
const DISTRIBUTION_VALUES: readonly string[] = ['failover', 'balanced'];

export async function tokenPolicyCommand(
  value: string | undefined,
  options: { cooldownMs?: string; distribution?: string } = {},
): Promise<void> {
  const patch: { rotateOn?: string; cooldownMs?: number; distribution?: string } = {};
  if (value !== undefined) {
    if (!ROTATE_ON_VALUES.includes(value)) {
      throw new Error(
        `token policy の第1引数は ${ROTATE_ON_VALUES.join(' / ')} のいずれか（渡されたのは ${value}）。` +
          'free_exhausted は無料枠が尽きたら回す、overage_exhausted は課金枠まで閉じてから回す、' +
          'off は回さない（記録だけする）',
      );
    }
    patch.rotateOn = value;
  }
  if (options.cooldownMs !== undefined) {
    const parsed = Number(options.cooldownMs);
    if (!Number.isFinite(parsed) || parsed <= 0) {
      throw new Error(
        `--cooldown-ms は正の数（ミリ秒）で指定する（渡されたのは ${options.cooldownMs}）`,
      );
    }
    patch.cooldownMs = parsed;
  }
  if (options.distribution !== undefined) {
    if (!DISTRIBUTION_VALUES.includes(options.distribution)) {
      throw new Error(
        `--distribution は ${DISTRIBUTION_VALUES.join(' / ')} のいずれか（渡されたのは ${options.distribution}）。` +
          'failover は現役の鍵が枠に当たるまで同じ鍵を使う、' +
          'balanced は同じコンテナ（runner・クローン）に同じ鍵を使い続け、混み具合が 90% を超えたら新しい作業から空いている鍵へ移す（既定）',
      );
    }
    patch.distribution = options.distribution;
  }

  const target = await resolveTarget();
  const readOnly =
    value === undefined && options.cooldownMs === undefined && options.distribution === undefined;
  if (target.note !== null) {
    // 設定を変える側は例外にする: 何もせず 0 で返すと、cron などが「済んだ」と誤読するため
    if (!readOnly) throw new Error(target.note);
    stdout.write(`${target.note}\n`);
    return;
  }

  if (readOnly) {
    const current = (await request(target, '/tokens')) as TokensView;
    if (current.settings === undefined) {
      stdout.write(describeSettingsUnreadable(current.settingsUnreadable?.reason));
      return;
    }
    printSettings(current.settings);
    return;
  }

  const settings = (await request(target, '/tokens/policy', {
    method: 'PUT',
    body: JSON.stringify(patch),
  })) as TokenRotationSettings;
  printSettings(settings);
}

function printSettings(settings: TokenRotationSettings): void {
  stdout.write(`回す契機: ${settings.rotateOn}\n`);
  stdout.write(
    `冷却の既定（resetsAt が取れないときのフォールバック）: ${String(settings.cooldownMs)}ms\n`,
  );
  stdout.write(describeDistribution(settings));
}

function toInput(token: AgentTokenView): AgentTokenInput {
  return { id: token.id, label: token.label, order: token.order };
}

// 読んだときの版を渡す: 読んでから（確認を待つ間に）ほかで足された行を、全文置換で黙って消さないため。古いデーモンは版を返さないので、そのときだけ省く
async function putTokens(
  target: Target,
  tokens: AgentTokenInput[],
  ifMatch: string | undefined,
): Promise<PutTokensView> {
  return (await request(target, '/tokens', {
    method: 'PUT',
    body: JSON.stringify({ tokens, ...(ifMatch === undefined ? {} : { ifMatch }) }),
  })) as PutTokensView;
}

// `passThrough` の状態は失敗として投げず本文を返す: 手動の試しの 409 / 429 は「試さなかった」という結果そのもので、本文に理由と待ち秒数が載るため
async function request(
  target: Target,
  path: string,
  init: RequestInit = {},
  passThrough: readonly number[] = [],
): Promise<unknown> {
  const response = await fetchDaemon(target, path, init);

  if (!response.ok && passThrough.includes(response.status)) return response.json();
  if (!response.ok) {
    if (response.status === 403) {
      // `not_operator` の文言を消さない: デーモン側で門が戻ったとき `unknown` へ落ちて案内が消えるため
      throw await forbiddenError(response, target, {
        notOperator:
          '認証トークンのプールを触れるのは、その実行環境の持ち主だけです。\n' +
          'デーモンが動いているのと同じ環境で実行してください:\n' +
          '  docker compose exec app alteroid token list\n',
        unknown:
          '認証トークンのプールへのアクセスが拒否されました（403）。理由を判別できな' +
          'かったため、次にすべきことは案内しません。',
      });
    }
    const described = describeAuthFailure(response.status, target);
    if (described !== null) throw new Error(described);
    const body = (await response.json().catch(() => ({}))) as { error?: unknown; code?: unknown };
    if (response.status === 409 && path === '/tokens') {
      throw new Error(
        '読んだ後に、認証トークンのプールがほかで変わっていたので、変えていません。\n' +
          'alteroid token list でいまの姿を確かめてから、もう一度実行してください。',
      );
    }
    if (response.status === 500 && body.code === 'journal_write_failed') {
      throw new Error(
        '記録（日誌）が書けなかったので、変更していません。\n' +
          'デーモンの記憶ディレクトリ（日誌の置き場所）に書けるか確かめてから、もう一度実行してください。',
      );
    }
    if (typeof body.error === 'string') throw new Error(redactError(body.error));
    if (response.status >= 500 && init.method === 'PUT') {
      throw new Error(
        `デーモンが失敗を返しました（${String(response.status)}、${path}）。変更されたかどうかは分かりません。\n` +
          'alteroid token list で今の姿を確かめてください（デーモンの標準エラーに理由の跡があります）。',
      );
    }
    throw new Error(`${path} が失敗しました (${String(response.status)})`);
  }
  return response.json();
}

// 0 件を「誰も使っていない」と書く: 欄が在るのは数えられた回だけなので、空は本当に空である（#6646）
// 委譲の名前は地図と同じ頭8文字: 画面ごとに形が違うと、同じ委譲だと突き合わせられないため
export function describeTokenHolders(holders: readonly TokenHolder[], tokenId: string): string {
  const mine = holders.filter((holder) => holder.tokenId === tokenId);
  if (mine.length === 0) return '使用中: いまこの鍵で動いている担当は無い';
  const names = mine.map((holder) =>
    holder.kind === 'clone'
      ? 'クローン'
      : (holder.managerId?.slice(0, 8) ?? `知らない担当（${holder.kind}）`),
  );
  return `使用中: ${names.join(' / ')}`;
}

const WEEK_MS = 7 * 24 * 60 * 60 * 1000;
const WEEKDAY_JA = ['日', '月', '火', '水', '木', '金', '土'];

// 推測だと同じ行で言う（#6651）: 実測の隣に判定を並べると、行ごと実測として読まれるため
export function describeWeeklyReset(
  weeklyReset: { at: number; zone: string; observedAt: string },
  now: number,
): string {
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
    return `週の枠のリセット: 時間帯 ${weeklyReset.zone} を読めない（観測した回 ${new Date(weeklyReset.at).toISOString()}）`;
  }
  const weekday = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(
    parts.find((part) => part.type === 'weekday')?.value ?? '',
  );
  const hour = parts.find((part) => part.type === 'hour')?.value ?? '??';
  const minute = parts.find((part) => part.type === 'minute')?.value ?? '??';
  const weeksAhead = now <= weeklyReset.at ? 0 : Math.ceil((now - weeklyReset.at) / WEEK_MS);
  const next = new Date(weeklyReset.at + weeksAhead * WEEK_MS).toISOString();
  return `週の枠のリセット: 毎週 ${WEEKDAY_JA[weekday] ?? '?'}曜 ${hour}:${minute}（${weeklyReset.zone}）。次は ${next}（上限の文言から読んだ推測。${weeklyReset.observedAt} に観測）`;
}
