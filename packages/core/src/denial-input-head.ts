import { codePointBoundary } from './excerpt.js';
import { redactEnvSecrets } from './redact-env-secrets.js';

export const DENIAL_INPUT_HEAD_LIMIT = 160;

// 空にしない: 「切った」と「切っていない」を分けるため
const TRUNCATION_MARK = '…';

// 空にしない: 「伏せた」という事実自体を残すため
const REDACTED = '[REDACTED]';

// `credentials.ts` の具体名の一覧を流用しない: 載っていない秘密が伏せ字の対象から漏れるため
const SECRET_ENV_NAME_PATTERN = /TOKEN|KEY|SECRET|PASSWORD|CREDENTIAL|AUTH/i;

// パターンを語単位の一致にしない: `ACCESSKEY` のような区切りの無い名前が伏せ漏れになるため
export function isSecretEnvName(name: string): boolean {
  const withoutAuthorWords = name
    .split(/[^A-Za-z0-9]+/)
    .filter((word) => !/^authors?$/i.test(word))
    .join('_');
  return SECRET_ENV_NAME_PATTERN.test(withoutAuthorWords);
}

// 短い値を渡さない: redactEnvSecrets は長さの下限が無く、`LANG=C` のような値まで置換して出力が `[REDACTED]` だらけになるため
const SECRET_ENV_VALUE_MIN_LENGTH = 8;

// `alwaysSecretValues` は名前の判定を通さずに伏せる: 資格の正本は名前と値しか降りず「秘密か」の印が無いため、`DB_PASS` のような名前の値が取りこぼされる。8字未満を除く扱いは env と同じ
function redactSecretEnvValues(
  text: string,
  env: NodeJS.ProcessEnv | undefined,
  alwaysSecretValues: Iterable<string> = [],
): string {
  const candidates: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(env ?? {})) {
    if (!isSecretEnvName(name)) continue;
    if (typeof value !== 'string' || value.length < SECRET_ENV_VALUE_MIN_LENGTH) continue;
    candidates[name] = value;
  }
  let index = 0;
  for (const value of alwaysSecretValues) {
    if (value.length < SECRET_ENV_VALUE_MIN_LENGTH) continue;
    candidates[`__ALWAYS_SECRET_${index}`] = value;
    index += 1;
  }
  return redactEnvSecrets(text, candidates);
}

const SECRET_ISH_MIN_LENGTH = 24;

const SECRET_ASSIGNMENT_NAME = `[A-Za-z_][A-Za-z0-9_]*(?:${SECRET_ENV_NAME_PATTERN.source})[A-Za-z0-9_]*`;

// パスワードは最後の `@` まで取る: 生の `@` を含むパスワードの後半を残さないため
// scheme を32文字までに絞る: 上限が無いと長い連なりの語の境目ごとに走り出し、入力の長さの2乗になりうるため
const URL_USERINFO_WITH_PASSWORD = /\b([a-z][a-z0-9+.-]{0,31}:\/\/[^\s:/@?#"'`]*:)[^\s/?#"'`]+@/gi;

const URL_USERINFO_TOKEN_ONLY = /\b([a-z][a-z0-9+.-]{0,31}):\/\/[^\s:/@?#"'`]+@/gi;

// 後ろ向き先読みと長さの上限を外さない: scheme が無くどこからでも走り出すため、外すと入力の長さの2乗になる
// scheme の無い `token@host` を伏せない: ssh の宛先・メールと見分けられず、巻き込みが大きすぎるため
const SCHEMELESS_NON_CREDENTIAL_USERS: readonly string[] = [
  'mailto',
  'xmpp',
  'sip',
  'sips',
  'tel',
  'callto',
  'im',
  'acct',
];

// 資格ではない user（ISO の時刻 `2026-12-06T23:20`・数字だけの時刻 `12:34`・`mailto:` などの scheme）では走り出さない: 空白の無い文が続くと、それを user、後ろから次のメールアドレスの `@` までを pass と読むため。
// 置換の側で一致を丸ごと残す形にしない: 一致が後ろの `app:pass@host` まで呑み込み、本物の資格が伏せられないまま残るため
const SCHEMELESS_NON_CREDENTIAL_USER_AHEAD = [
  String.raw`\d{4}-\d{2}-\d{2}T\d{2}:[0-5]\d(?!\d)`,
  String.raw`\d{1,64}:`,
  ...SCHEMELESS_NON_CREDENTIAL_USERS.map((user) => `${user}:`),
].join('|');

// `i` は scheme の名前の大文字（`MAILTO:`）を拾うため。ほかの文字クラスは大小両方を書いてあるので、`i` で広がらない
const URL_SCHEMELESS_USERINFO_WITH_PASSWORD = new RegExp(
  // `\x60` はバッククォート（テンプレート文字列の中に生では書けない）
  String.raw`(?<![A-Za-z0-9._~%+:@-])(?!${SCHEMELESS_NON_CREDENTIAL_USER_AHEAD})([A-Za-z0-9._~%+-]{1,64}:)([^\s/?#"'\x60@]{1,128})@(?=[A-Za-z0-9][A-Za-z0-9.-])`,
  'gi',
);

const USERNAME_ONLY_SCHEMES: ReadonlySet<string> = new Set([
  'ssh',
  'git+ssh',
  'ssh+git',
  'sftp',
  'git',
  'rsync',
]);

function redactCredentialPatterns(text: string): string {
  return CREDENTIAL_RULES.reduce((result, rule) => rule.apply(result), text);
}

export type SecretPatternName =
  | 'env-secret-value'
  | 'url-userinfo-password'
  | 'url-userinfo-token'
  | 'schemeless-userinfo'
  | 'github-token'
  | 'github-pat'
  | 'anthropic-key'
  | 'aws-access-key'
  | 'private-key-pem'
  | 'openai-key'
  | 'slack-token'
  | 'stripe-key'
  | 'google-api-key'
  | 'bearer'
  | 'secret-assignment'
  | 'secret-json-field';

interface CredentialRule {
  readonly name: SecretPatternName;
  // 固有の接頭辞を持つ形か: 形だけの規則（`a:b@c` や `…KEY=…`）はバイナリのでたらめなバイト列にも当たるため
  readonly prefixed: boolean;
  readonly apply: (text: string) => string;
  // 判定だけを狭める口: 伏せ字の側まで狭めると、ログに残る鍵が増えるため
  readonly detect?: (text: string) => boolean;
}

const SECRET_ASSIGNMENT = new RegExp(`\\b(${SECRET_ASSIGNMENT_NAME})=(\\S+)`, 'gi');

const QUOTED_VALUE = /^(["'`])(.*)\1/;

// 名前に小文字を含む代入の引用符つきの値は、鍵らしい塊のときだけ数える: JSX の属性（`i18nKey="settings.title"`）を拾わないため。大文字だけの名前（`.env` やシェル）は値を問わず数える
function isSecretAssignmentValue(name: string, value: string): boolean {
  // 式・変数の参照は鍵の文字列そのものではない: JSX の `onKeyDown={handle}`・`token=${t}`・`TOKEN=$(cat f)`
  if (value.startsWith('{') || value.startsWith('$')) return false;
  const quoted = QUOTED_VALUE.exec(value);
  if (quoted === null || !/[a-z]/.test(name)) return true;
  const inner = quoted[2] ?? '';
  return /^[A-Za-z0-9_+/=-]{16,}$/.test(inner) && /[0-9]/.test(inner) && /[A-Za-z]/.test(inner);
}

// userinfo の3つを先に当てる: ほかの規則が userinfo の一部だけを先に伏せると、形が崩れてこの規則に合わなくなるため
const CREDENTIAL_RULES: readonly CredentialRule[] = [
  {
    name: 'url-userinfo-password',
    prefixed: false,
    apply: (text) =>
      text.replace(URL_USERINFO_WITH_PASSWORD, (_m, head: string) => `${head}${REDACTED}@`),
  },
  {
    name: 'url-userinfo-token',
    prefixed: false,
    apply: (text) =>
      text.replace(URL_USERINFO_TOKEN_ONLY, (match, scheme: string) =>
        USERNAME_ONLY_SCHEMES.has(scheme.toLowerCase()) ? match : `${scheme}://${REDACTED}@`,
      ),
  },
  {
    name: 'schemeless-userinfo',
    prefixed: false,
    apply: (text) =>
      text.replace(
        URL_SCHEMELESS_USERINFO_WITH_PASSWORD,
        (_match, head: string) => `${head}${REDACTED}@`,
      ),
  },
  {
    name: 'github-token',
    prefixed: true,
    apply: (text) => text.replace(/\bgh[oprsu]_[A-Za-z0-9]{20,255}\b/g, REDACTED),
  },
  {
    name: 'github-pat',
    prefixed: true,
    apply: (text) => text.replace(/\bgithub_pat_[A-Za-z0-9_]{20,300}\b/g, REDACTED),
  },
  {
    name: 'anthropic-key',
    prefixed: true,
    apply: (text) => text.replace(/\bsk-ant-[A-Za-z0-9_-]{10,300}\b/g, REDACTED),
  },
  {
    name: 'aws-access-key',
    prefixed: true,
    apply: (text) => text.replace(/\bAKIA[0-9A-Z]{16}\b/g, REDACTED),
  },
  {
    name: 'private-key-pem',
    prefixed: true,
    // END が無ければ本文の終わりまで伏せる: 途中で切れた抜粋に鍵の本体を残さないため。PUBLIC KEY・CERTIFICATE は当てない
    apply: (text) =>
      text.replace(
        /-----BEGIN [A-Z0-9 ]{0,40}PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]{0,40}PRIVATE KEY-----|$)/g,
        REDACTED,
      ),
  },
  {
    name: 'openai-key',
    prefixed: true,
    apply: (text) =>
      text
        .replace(/\bsk-proj-[A-Za-z0-9_-]{20,300}\b/g, REDACTED)
        .replace(/\bsk-[A-Za-z0-9]{40,300}\b/g, REDACTED),
  },
  {
    name: 'slack-token',
    prefixed: true,
    apply: (text) => text.replace(/\bxox[abprs]-[A-Za-z0-9-]{10,300}/g, REDACTED),
  },
  {
    name: 'stripe-key',
    prefixed: true,
    apply: (text) => text.replace(/\b(?:sk|rk)_live_[A-Za-z0-9]{16,300}\b/g, REDACTED),
  },
  {
    name: 'google-api-key',
    prefixed: true,
    apply: (text) => text.replace(/\bAIza[0-9A-Za-z_-]{35}(?![0-9A-Za-z_-])/g, REDACTED),
  },
  {
    name: 'bearer',
    prefixed: true,
    apply: (text) => text.replace(/\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, `Bearer ${REDACTED}`),
  },
  {
    name: 'secret-assignment',
    prefixed: false,
    apply: (text) =>
      text.replace(SECRET_ASSIGNMENT, (_match, name: string) => `${name}=${REDACTED}`),
    detect: (text) =>
      Array.from(text.matchAll(SECRET_ASSIGNMENT)).some(([, name = '', value = '']) =>
        isSecretAssignmentValue(name, value),
      ),
  },
  {
    name: 'secret-json-field',
    prefixed: false,
    apply: (text) =>
      text.replace(
        new RegExp(`"(${SECRET_ASSIGNMENT_NAME})"\\s*:\\s*"([^"]*)"`, 'gi'),
        (_match, name: string) => `"${name}":"${REDACTED}"`,
      ),
  },
];

/**
 * 規則を1つずつ元の `text` に当てる: 伏せる順に当てたときと「どれかが当たる」の真偽は変わらない。
 * `binary` では環境変数の鍵の値と固有の接頭辞を持つ形だけを見る: PNG のようなバイト列が、形だけの規則（`a:b@c`）に当たるため。
 */
export function secretPatternsInBody(
  text: string,
  env: NodeJS.ProcessEnv | undefined,
  options: { readonly binary?: boolean } = {},
): SecretPatternName[] {
  const hits: SecretPatternName[] = [];
  if (redactSecretEnvValues(text, env) !== text) hits.push('env-secret-value');
  for (const rule of CREDENTIAL_RULES) {
    if (options.binary === true && !rule.prefixed) continue;
    const hit = rule.detect === undefined ? rule.apply(text) !== text : rule.detect(text);
    if (hit) hits.push(rule.name);
  }
  return hits;
}

// 伏せ字の `[REDACTED]` が元の文に在っても、新しく伏せた分と数え違えない: 退避してから規則を当て、最後に戻す。私用領域の文字で挟むのは、通常の文に現れないため
const PRE_EXISTING_REDACTED_HOLDER = 'pre-existing-redacted';

/**
 * `CREDENTIAL_RULES` を規則ごとに当て、伏せた箇所を `[redacted:<規則名>]` に置き換えて、規則ごとの当たりの件数を返す（`GET /self/prompt` の秘密走査）。
 * 規則の定義を二重に持たず、`redactSecretsInBody` と同じ規則を使う。値・位置・前後の文脈は返さない（名前と件数だけ）。
 * `exclude` は呼び手が別の規則で置き換える規則の名前（その規則は当てない）。
 */
export function redactCredentialRulesNamed(
  text: string,
  exclude: ReadonlySet<SecretPatternName> = new Set(),
): { text: string; hits: Map<SecretPatternName, number> } {
  const hits = new Map<SecretPatternName, number>();
  let result = text.split(REDACTED).join(PRE_EXISTING_REDACTED_HOLDER);
  for (const rule of CREDENTIAL_RULES) {
    if (exclude.has(rule.name)) continue;
    const applied = rule.apply(result);
    if (applied === result) continue;
    const count = applied.split(REDACTED).length - 1;
    hits.set(rule.name, (hits.get(rule.name) ?? 0) + count);
    result = applied.split(REDACTED).join(`[redacted:${rule.name}]`);
  }
  return { text: result.split(PRE_EXISTING_REDACTED_HOLDER).join(REDACTED), hits };
}

function redactKnownSecretPatterns(text: string): string {
  let result = redactCredentialPatterns(text);
  // 40桁 hex は取りこぼしより誤伏せを選ぶ: 秘密ではない大半を伏せても実害は小さいため
  result = result.replace(/\b[0-9a-f]{40}\b/gi, REDACTED);
  result = result.replace(
    new RegExp(`\\b[A-Za-z0-9_-]{${SECRET_ISH_MIN_LENGTH},}\\b`, 'g'),
    (match) => (/[0-9]/.test(match) && /[A-Za-z]/.test(match) ? REDACTED : match),
  );

  return result;
}

export function redactSecretsInText(
  text: string,
  env: NodeJS.ProcessEnv | undefined,
  alwaysSecretValues?: Iterable<string>,
): string {
  return redactKnownSecretPatterns(redactSecretEnvValues(text, env, alwaysSecretValues));
}

// 40桁の SHA と英数字混在の長い塊を伏せない: コミットの sha・UUID・枝名が化けると報告や日誌が観測として使えなくなるため
export function redactSecretsInBody(text: string, env: NodeJS.ProcessEnv | undefined): string {
  return redactCredentialPatterns(redactSecretEnvValues(text, env));
}

const QUERY_PARAMS_TAIL = /\bparams:[\s\S]*$/i;

// `buildDenialInputHead` では `params:` を落とさない: 道具の入力に `params:` は普通に現れ、その先頭を残す契約を変えないため
// `params:` の落としを先に行う: 落とす部分を伏せ字の取りこぼしに頼らないため
export function redactErrorText(
  text: string,
  env: NodeJS.ProcessEnv | undefined,
  alwaysSecretValues?: Iterable<string>,
): string {
  return redactSecretsInText(
    text.replace(QUERY_PARAMS_TAIL, `params: ${REDACTED}`),
    env,
    alwaysSecretValues,
  );
}

// 一致鍵に使わない（`matchInputOf` を使う）: `command` 以外の欄を捨てるため、使うと撃ち直しにまで1回限りの許可が及ぶ
export function rawLineOf(toolInput: unknown): string | undefined {
  if (toolInput === undefined) return undefined;
  if (typeof toolInput === 'string') return toolInput;
  if (typeof toolInput === 'object' && toolInput !== null && !Array.isArray(toolInput)) {
    const command = (toolInput as Record<string, unknown>).command;
    if (typeof command === 'string') return command;
  }
  try {
    return JSON.stringify(toolInput);
  } catch {
    return undefined;
  }
}

// `description` のような欄も鍵から外さない: 欄ごとの意味を知る前提を持ち込むと、新しい欄のたびに見直しが要るため
export function matchInputOf(toolInput: unknown): string | undefined {
  if (toolInput === undefined) return undefined;
  try {
    return JSON.stringify(sortKeysDeep(toolInput));
  } catch {
    return undefined;
  }
}

// 普通の代入（`sorted[key] = …`）にしない: `__proto__` という自前の欄がプロトタイプの書き換えに化け、鍵から消えるため
function sortKeysDeep(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeysDeep);
  if (value !== null && typeof value === 'object') {
    const source = value as Record<string, unknown>;
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(source).sort()) {
      Object.defineProperty(sorted, key, {
        value: sortKeysDeep(source[key]),
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
    return sorted;
  }
  return value;
}

// 伏せてから切る: 先に切ると、境界で割れたトークンの断片がどのパターンにも合わず残るため
export function buildDenialInputHead(
  toolInput: unknown,
  env: NodeJS.ProcessEnv | undefined,
  alwaysSecretValues?: Iterable<string>,
): string | undefined {
  const raw = rawLineOf(toolInput);
  if (raw === undefined) return undefined;
  const redacted = redactSecretsInText(raw, env, alwaysSecretValues);
  return redacted.length > DENIAL_INPUT_HEAD_LIMIT
    ? `${redacted.slice(0, codePointBoundary(redacted, DENIAL_INPUT_HEAD_LIMIT))}${TRUNCATION_MARK}`
    : redacted;
}
