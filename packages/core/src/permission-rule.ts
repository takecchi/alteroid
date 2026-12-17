/**
 * シェルの区切り・展開文字。判定に使う唯一の定義（呼び出し側で書き写さない）。
 * 規則側とコマンド側の両方に使う: コマンド側は、前方一致の後ろへ
 * `gh release edit; rm -rf /` のように継ぎ足されても規則が通ってしまうのを塞ぐため。
 * 規則側は、`Bash(gh pr view$(whoami))` のような規則を許すと `allows` / `denies` の検算が
 * 信頼できなくなるため。不一致は `deny` ではなく既存の確認フローへ委ねる。
 * `\` はエスケープ・行継続に使えるので独自に足した。
 */
const SHELL_METACHARACTERS = /[;&|$`()<>\\\n\r]/;

export function containsShellMetacharacters(value: string): boolean {
  return SHELL_METACHARACTERS.test(value);
}

// 二重引用符の中でも bash が解釈する文字（展開・エスケープ）。`;&|()<>` は二重引用符の中では字面どおりになる。
const DOUBLE_QUOTE_ACTIVE = /[$`\\]/;

/**
 * コマンド側の判定。引用符の中の区切り文字は字面どおりの文字なので数えない: `--subject "feat: x (#6354)"` のように
 * 引数の本文へ `(` が入るだけで不一致にすると、人間が承認した許可が通らず分類器へ回る（#5431）。
 * 単一引用符の中は全部が字面、二重引用符の中は `$` `` ` `` `\` だけが効く。閉じていない引用符は解釈できないので真に倒す。
 * 引用符の外の `#` も数える: bash は語頭の `#` から行末までをコメントとして捨てるので、`#'` の後ろの引用符を
 * 開始と数えて改行を字面として飛ばすと、次の行が単独のコマンドとして走る穴になる（#5432 のレビュー）。
 * 改行・復帰は引用符の中でも数える: 走査が bash とずれたときの被害を行の境界で止める安全側の倒し方で、
 * 本文に改行が要るときは `--body-file` に任せる。
 * 規則側（{@link containsShellMetacharacters}）は引用符を許さず従来どおり: 規則は広がる方向の検算の基準だから。
 */
export function hasUnquotedShellMetacharacters(command: string): boolean {
  return firstShellHazard(command) !== undefined;
}

/**
 * {@link hasUnquotedShellMetacharacters} が真になった理由の種類（最初に当たったもの）。値は日誌と人間への知らせに載るので、文字そのものではなく種類だけを持つ。
 * - `newline`: 改行・復帰（引用符の中も数える）
 * - `expansion-in-double-quotes`: 二重引用符の中の `$` `` ` `` `\`
 * - `unquoted-hash`: 引用符の外の `#`
 * - `unquoted-metacharacter`: 引用符の外の `;&|$`()<>\`
 * - `unclosed-quote`: 閉じていない引用符
 */
export type ShellHazard =
  | 'newline'
  | 'expansion-in-double-quotes'
  | 'unquoted-hash'
  | 'unquoted-metacharacter'
  | 'unclosed-quote';

// 判定の正本はここ1か所（`hasUnquotedShellMetacharacters` はこの結果の有無を見るだけ）: 理由を出す側と照合する側で走査を2本持つと、ずれたときに「外れた理由」が嘘になるため
export function firstShellHazard(command: string): ShellHazard | undefined {
  let quote: "'" | '"' | null = null;
  for (const ch of command) {
    if (ch === '\n' || ch === '\r') return 'newline';
    if (quote === "'") {
      if (ch === "'") quote = null;
      continue;
    }
    if (quote === '"') {
      if (ch === '"') quote = null;
      else if (DOUBLE_QUOTE_ACTIVE.test(ch)) return 'expansion-in-double-quotes';
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (ch === '#') return 'unquoted-hash';
    if (SHELL_METACHARACTERS.test(ch)) return 'unquoted-metacharacter';
  }
  return quote === null ? undefined : 'unclosed-quote';
}

export type PermissionRuleKind = 'exact' | 'prefix';

export interface ParsedPermissionRule {
  kind: PermissionRuleKind;
  command: string;
}

export type PermissionRuleParseResult =
  ({ ok: true } & ParsedPermissionRule) | { ok: false; reason: string };

const RULE_WRAPPER = /^Bash\((.+)\)$/s;
const PREFIX_SUFFIX = ':*';

/** 失敗は例外にしない: `request_permission` が `reason` をそのまま断り文に使うため。 */
export function parsePermissionRule(rule: string): PermissionRuleParseResult {
  const wrapped = RULE_WRAPPER.exec(rule);
  if (wrapped === null) {
    return {
      ok: false,
      reason: '規則は Bash(<コマンド>) または Bash(<コマンド>:*) の形である必要がある',
    };
  }
  const inner = wrapped[1] ?? '';
  const isPrefix = inner.endsWith(PREFIX_SUFFIX);
  const command = isPrefix ? inner.slice(0, -PREFIX_SUFFIX.length) : inner;
  if (command.length === 0) {
    return { ok: false, reason: '規則の中身が空である（Bash() / Bash(:*) は不正）' };
  }
  if (containsShellMetacharacters(command)) {
    return {
      ok: false,
      reason: '規則の中身にシェルの区切り・展開文字が含まれている（規則として不正）',
    };
  }
  return { ok: true, kind: isPrefix ? 'prefix' : 'exact', command };
}

/** 不一致は `deny` を意味しない（呼び出し側が「何も決めない」か「要求の拒否」かを選ぶ）。 */
export function matchPermissionRule(rule: string, command: string): boolean {
  if (hasUnquotedShellMetacharacters(command)) return false;
  const parsed = parsePermissionRule(rule);
  if (!parsed.ok) return false;
  if (parsed.kind === 'exact') return command === parsed.command;
  // startsWith だけにしない: `gh release editfoo` が `gh release edit` に一致してしまう。
  return command === parsed.command || command.startsWith(`${parsed.command} `);
}

/**
 * 規則に一致しなかったコマンドが、どの理由で外れたか（その理由が無ければ一致していた、と言える「近い外れ」だけ）。
 * - `shell`: 字面は規則の形に当たるが、シェルの区切り・展開文字で外れた
 * - `leading-words`: 規則の語の並びが、先頭ではなく途中から始まる（`timeout 60 gh pr merge …`・`GH_TOKEN=… gh …`・`cd x && gh …` の形）
 * - `options-between-words`: 先頭の語は合うが、規則の語の間に `-` で始まる語が挟まる（`gh -R o/r pr merge …` の形）
 */
export type PermissionRuleMissCause =
  | { kind: 'shell'; hazard: ShellHazard }
  | { kind: 'leading-words' }
  | { kind: 'options-between-words' };

function wordsOf(value: string): string[] {
  return value
    .trim()
    .split(/\s+/)
    .filter((word) => word.length > 0);
}

function sameWords(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((word, index) => word === b[index]);
}

// 規則の語が途中から並ぶか。完全一致の規則は後ろに語が残らないことまで求める
function startsLater(
  tokens: readonly string[],
  ruleWords: readonly string[],
  exact: boolean,
): boolean {
  for (let start = 1; start + ruleWords.length <= tokens.length; start += 1) {
    if (!sameWords(tokens.slice(start, start + ruleWords.length), ruleWords)) continue;
    if (!exact || start + ruleWords.length === tokens.length) return true;
  }
  return false;
}

// 先頭の語が合い、残りの規則の語が順に現れ、飛ばした語に `-` で始まるものが在るか
function optionsInterleaved(
  tokens: readonly string[],
  ruleWords: readonly string[],
  exact: boolean,
): boolean {
  if (ruleWords.length < 2 || tokens[0] !== ruleWords[0]) return false;
  let next = 1;
  let skippedOption = false;
  let index = 1;
  for (; index < tokens.length && next < ruleWords.length; index += 1) {
    const token = tokens[index] as string;
    if (token === ruleWords[next]) {
      next += 1;
      continue;
    }
    if (token.startsWith('-')) skippedOption = true;
  }
  if (next < ruleWords.length || !skippedOption) return false;
  return !exact || index === tokens.length;
}

/**
 * `matchPermissionRule` が偽のとき、外れた理由が「近い外れ」の形なら返す。一致している・遠い（理由を言えない）なら `undefined`。
 * 照合そのものは変えない（ここは読むだけの説明で、何も通さない）。語の切り分けは空白だけで、引用符の中の空白は見ない粗い判定である。
 */
export function explainPermissionRuleMiss(
  rule: string,
  command: string,
): PermissionRuleMissCause | undefined {
  if (matchPermissionRule(rule, command)) return undefined;
  const parsed = parsePermissionRule(rule);
  if (!parsed.ok) return undefined;
  const exact = parsed.kind === 'exact';
  const literal = exact
    ? command === parsed.command
    : command === parsed.command || command.startsWith(`${parsed.command} `);
  const hazard = firstShellHazard(command);
  if (literal) return hazard === undefined ? undefined : { kind: 'shell', hazard };
  const tokens = wordsOf(command);
  const ruleWords = wordsOf(parsed.command);
  if (startsLater(tokens, ruleWords, exact)) return { kind: 'leading-words' };
  if (optionsInterleaved(tokens, ruleWords, exact)) return { kind: 'options-between-words' };
  return undefined;
}

const SHELL_HAZARD_TEXT: Readonly<Record<ShellHazard, string>> = {
  newline: '改行が在る（引用符の中の改行も外す。本文は --body-file で渡す）',
  'expansion-in-double-quotes':
    '二重引用符の中に $・バッククォート・\\ が在る（単一引用符なら外れない）',
  'unquoted-hash': '引用符の外に # が在る（引用符で囲めば外れない）',
  'unquoted-metacharacter':
    '引用符の外に ; & | $ ( ) < > などが在る（コマンドを繋がず1つだけ打つ）',
  'unclosed-quote': '閉じていない引用符が在る',
};

/** 外れた理由の説明文（日誌と人間への知らせで同じ文を使う）。コマンドの本文は載せない。 */
export function describePermissionRuleMissCause(cause: PermissionRuleMissCause): string {
  switch (cause.kind) {
    case 'shell':
      return SHELL_HAZARD_TEXT[cause.hazard];
    case 'leading-words':
      return '規則の語が先頭に無い（timeout・env・変数の代入・cd などの前置きを外し、規則の語から打つ）';
    case 'options-between-words':
      return '規則の語の間にオプションが挟まっている（-R などは規則の語の後ろへ置く）';
  }
}

/**
 * `'narrow'` / `'medium'` / `'broad'` は前方一致で、固定された先頭の語数が少ないほど広い。
 * `'invalid'` を `'broad'` 等へ倒さない: 壊れた規則が「広いだけの規則」に見えてしまうため。
 */
export type PermissionRuleBreadthLevel = 'exact' | 'narrow' | 'medium' | 'broad' | 'invalid';

export interface PermissionRuleBreadth {
  level: PermissionRuleBreadthLevel;
}

const NARROW_PREFIX_WORD_COUNT = 3;

/** 表示専用。独自にパースし直さない: 書式が増えたときに一覧の表示と実際の挙動がずれるため。 */
export function describePermissionRuleBreadth(rule: string): PermissionRuleBreadth {
  const parsed = parsePermissionRule(rule);
  if (!parsed.ok) return { level: 'invalid' };
  if (parsed.kind === 'exact') return { level: 'exact' };
  const prefixWordCount = parsed.command.split(/\s+/).filter((word) => word.length > 0).length;
  const level: PermissionRuleBreadthLevel =
    prefixWordCount >= NARROW_PREFIX_WORD_COUNT
      ? 'narrow'
      : prefixWordCount === 2
        ? 'medium'
        : 'broad';
  return { level };
}

/**
 * 一覧に出す一致の説明。Web の許可の画面と CLI の `permission list` が同じ文を出すため、文はここ1か所で作る（#5907）。
 * 頭の語は `displayRule`（伏せ字を通した規則）から {@link parsePermissionRule} で取る: 画面に出す文へ鍵が入らないため。
 * 広さの判定は伏せる前の `rule` で行う（伏せ字の置き換えで語数が変わっても広さは変わらない）。
 * 伏せた結果が規則として読めなくなったときは、頭の語を `…` にする。
 */
export function describePermissionRuleBreadthText(
  rule: string,
  displayRule: string = rule,
): string {
  const breadth = describePermissionRuleBreadth(rule);
  if (breadth.level === 'invalid') return '⚠️ 規則が不正（照合されない。壊れている可能性がある）';
  if (breadth.level === 'exact') return 'この文字列のコマンドだけが通る（最も狭い）';
  const shown = parsePermissionRule(displayRule);
  const head = shown.ok ? shown.command : '…';
  switch (breadth.level) {
    case 'narrow':
      return `「${head}」で始まるコマンドが通る（狭い）`;
    case 'medium':
      return `「${head}」で始まるコマンドが通る（中くらい。後ろの引数は何でもよい）`;
    case 'broad':
      return `「${head}」で始まるコマンドなら何でも通る（広い）`;
  }
}

export interface PermissionRequestCandidate {
  rule: string;
  allows: readonly string[];
  denies: readonly string[];
}

export type PermissionRequestValidation = { ok: true } | { ok: false; reason: string };

/** `allows` も空を許さない: 空集合は `every` が常に真になり、検査が素通りするため。 */
export function validatePermissionRequest(
  request: PermissionRequestCandidate,
): PermissionRequestValidation {
  const parsed = parsePermissionRule(request.rule);
  if (!parsed.ok) return { ok: false, reason: parsed.reason };
  if (request.allows.length === 0) {
    return {
      ok: false,
      reason: 'allows が空である（この規則が通すべき具体例を少なくとも1つ渡すこと）',
    };
  }
  if (request.denies.length === 0) {
    return {
      ok: false,
      reason: 'denies が空である（この規則が拒むべき具体例を少なくとも1つ渡すこと）',
    };
  }
  // 空文字・空白だけの例は断る: allows では断りの文の末尾が空になって何が悪いか読めず、denies ではどの規則にも一致しないので黙って通り、意味の無い例が承認の行に残るため（#6490）
  for (const field of ['allows', 'denies'] as const) {
    const index = request[field].findIndex((command) => command.trim() === '');
    if (index !== -1) {
      return {
        ok: false,
        reason: `${field} の ${String(index + 1)} 件目が空である（空文字・空白だけの例は渡さないこと）`,
      };
    }
  }
  const failingAllow = request.allows.find(
    (command) => !matchPermissionRule(request.rule, command),
  );
  if (failingAllow !== undefined) {
    return {
      ok: false,
      reason: `allows のうち規則に一致しない例がある: ${failingAllow}`,
    };
  }
  const passingDeny = request.denies.find((command) => matchPermissionRule(request.rule, command));
  if (passingDeny !== undefined) {
    return {
      ok: false,
      reason: `denies のうち規則に一致してしまう例がある: ${passingDeny}`,
    };
  }
  return { ok: true };
}
