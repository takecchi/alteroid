// Bash のコマンド文字列を読む道具（引用符・注釈・ヒアドキュメントの外側を見分ける／単純コマンドへ分ける／前置きを読み飛ばして語を取る）。
// 読む側は `bash-env-guard.ts`（環境変数の値を出す形の門）だけである。
//
// 経緯（#7035）: ここは `bash-wait-guard.ts`（待ちの歯）と `bash-shape-guard.ts`（形の歯）の中に在った。
// マネージャーを人間が使う Claude Code に寄せるため、2つの歯と release-prod の門と Bash の入力の書き換えを外したが、
// 環境変数の門はまだ要る（伏せ字が本番で効くと確かめてから別に外す）ので、門が使う読み取りだけをここへ移した。
// 門を外すときは、このファイルも一緒に消す。

const SEGMENT_BOUNDARY = new Set([';', '&', '|', '\n', '(', ')', '\u0060']);

// 中を読む入れ子の深さの上限: `bash -c` の引数は最初の1段だけ（depth 0 のときだけ）、コマンド置換は depth 1 まで。無限に再帰しない
const MAX_SUBSTITUTION_DEPTH = 1;

function unquote(token: string): string {
  return token.replace(/['"\\]/g, '');
}

// 語の引用符を、シェルが外すのと同じ順で1段はがす（`bash -c` の引数・バッククォートの中身を取り出すため）
function dequote(token: string): string {
  let out = '';
  for (let i = 0; i < token.length; i += 1) {
    const ch = token.charAt(i);
    if (ch === "'") {
      const j = token.indexOf("'", i + 1);
      if (j < 0) {
        out += token.slice(i + 1);
        break;
      }
      out += token.slice(i + 1, j);
      i = j;
    } else if (ch === '"') {
      i += 1;
      while (i < token.length && token.charAt(i) !== '"') {
        const c = token.charAt(i);
        if (c === '\\' && '"\\$\u0060\n'.includes(token.charAt(i + 1)) && i + 1 < token.length) {
          out += token.charAt(i + 1);
          i += 2;
        } else {
          out += c;
          i += 1;
        }
      }
    } else if (ch === '\\') {
      out += token.charAt(i + 1);
      i += 1;
    } else {
      out += ch;
    }
  }
  return out;
}

// ヒアドキュメントの本文の終わり（終端の行の末尾）の位置を返す。終端が無い・ヒアドキュメントでなければ -1
function heredocEnd(command: string, at: number): number {
  let j = at + 2;
  let dash = false;
  if (command.charAt(j) === '-') {
    dash = true;
    j += 1;
  }
  while (command.charAt(j) === ' ' || command.charAt(j) === '\t') j += 1;
  if (!/[A-Za-z_'"\\]/.test(command.charAt(j))) return -1;
  let delimiter: string;
  const q = command.charAt(j);
  if (q === "'" || q === '"') {
    const close = command.indexOf(q, j + 1);
    if (close < 0) return -1;
    delimiter = command.slice(j + 1, close);
    j = close + 1;
  } else {
    const m = /^\\?([A-Za-z_][A-Za-z0-9_]*)/.exec(command.slice(j));
    if (m === null) return -1;
    delimiter = m[1] ?? '';
    j += m[0].length;
  }
  let lineStart = command.indexOf('\n', j);
  if (lineStart < 0) return -1;
  lineStart += 1;
  while (lineStart <= command.length) {
    let lineEnd = command.indexOf('\n', lineStart);
    if (lineEnd < 0) lineEnd = command.length;
    const line = command.slice(lineStart, lineEnd);
    if ((dash ? line.replace(/^\t+/, '') : line) === delimiter) return lineEnd;
    if (lineEnd >= command.length) return -1;
    lineStart = lineEnd + 1;
  }
  return -1;
}

// `from` は `$(` の直後。対応する `)` の位置を返す（無ければ -1）。入れ子の引用符・括弧・ヒアドキュメントの本文を読み飛ばす
function findMatchingParen(command: string, from: number): number {
  let depth = 1;
  for (let i = from; i < command.length; i += 1) {
    const ch = command.charAt(i);
    if (ch === '\\') {
      i += 1;
    } else if (ch === "'") {
      const j = command.indexOf("'", i + 1);
      if (j < 0) return -1;
      i = j;
    } else if (ch === '"') {
      const j = skipDouble(command, i + 1);
      if (j < 0) return -1;
      i = j;
    } else if (
      ch === '<' &&
      command.charAt(i + 1) === '<' &&
      command.charAt(i + 2) !== '<' &&
      command.charAt(i - 1) !== '<'
    ) {
      const end = heredocEnd(command, i);
      if (end >= 0) i = end;
    } else if (ch === '(') {
      depth += 1;
    } else if (ch === ')') {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

// `from` は開き `"` の直後。閉じ `"` の位置を返す（無ければ -1）
function skipDouble(command: string, from: number): number {
  for (let i = from; i < command.length; i += 1) {
    const ch = command.charAt(i);
    if (ch === '\\') {
      i += 1;
    } else if (ch === '"') {
      return i;
    } else if (ch === '$' && command.charAt(i + 1) === '(') {
      const close = findMatchingParen(command, i + 2);
      if (close < 0) return -1;
      i = close;
    } else if (ch === '\u0060') {
      const close = findBacktickClose(command, i + 1);
      if (close < 0) return -1;
      i = close;
    }
  }
  return -1;
}

function findBacktickClose(command: string, from: number): number {
  for (let i = from; i < command.length; i += 1) {
    const ch = command.charAt(i);
    if (ch === '\\') i += 1;
    else if (ch === '\u0060') return i;
  }
  return -1;
}

type Substitution = { start: number; end: number; body: string };

// 二重引用符の中の `$(...)` とバッククォートを集める（実行されるので中を読む）。単一引用符・ANSI-C 引用・注釈の中は見ない
// `$((...))`（算術）は集めない
function findQuotedSubstitutions(command: string): Substitution[] {
  const found: Substitution[] = [];
  const n = command.length;
  let i = 0;
  while (i < n) {
    const ch = command.charAt(i);
    if (ch === '\\') {
      i += 2;
    } else if (ch === "'") {
      const j = command.indexOf("'", i + 1);
      if (j < 0) break;
      i = j + 1;
    } else if (ch === '$' && command.charAt(i + 1) === "'") {
      i += 2;
      while (i < n && command.charAt(i) !== "'") i += command.charAt(i) === '\\' ? 2 : 1;
      i += 1;
    } else if (ch === '#' && (i === 0 || ' \t\n;&|()'.includes(command.charAt(i - 1)))) {
      const j = command.indexOf('\n', i);
      if (j < 0) break;
      i = j + 1;
    } else if (ch === '"') {
      i += 1;
      while (i < n && command.charAt(i) !== '"') {
        const c = command.charAt(i);
        if (c === '\\') {
          i += 2;
        } else if (c === '$' && command.charAt(i + 1) === '(') {
          const close = findMatchingParen(command, i + 2);
          const end = close < 0 ? n : close + 1;
          if (command.charAt(i + 2) !== '(') {
            found.push({ start: i, end, body: command.slice(i + 2, close < 0 ? n : close) });
          }
          i = end;
        } else if (c === '\u0060') {
          const close = findBacktickClose(command, i + 1);
          const end = close < 0 ? n : close + 1;
          const raw = command.slice(i + 1, close < 0 ? n : close);
          found.push({ start: i, end, body: raw.replace(/\\([\\$\u0060])/g, '$1') });
          i = end;
        } else {
          i += 1;
        }
      }
      i += 1;
    } else {
      i += 1;
    }
  }
  return found;
}

// 取り出した置換の範囲を同じ長さの `x` に置き換えた写しを返す（外側の引用符の読み取りが、入れ子の引用符で狂わないようにする）
function maskSubstitutions(command: string, subs: readonly Substitution[]): string {
  let out = '';
  let at = 0;
  for (const s of subs) {
    out += command.slice(at, s.start) + 'x'.repeat(s.end - s.start);
    at = s.end;
  }
  return out + command.slice(at);
}

// 注釈の文字を空白へ置き換えた写しを返す（注釈はここで落とす）
function scrubComments(command: string, comment: readonly boolean[]): string {
  if (!comment.some(Boolean)) return command;
  let out = '';
  for (let i = 0; i < command.length; i += 1) out += comment[i] ? ' ' : command.charAt(i);
  return out;
}

function splitSegments(command: string, outside: readonly boolean[]): string[][] {
  const segments: string[][] = [];
  let tokens: string[] = [];
  let tokenStart = -1;
  const endToken = (end: number): void => {
    if (tokenStart >= 0) tokens.push(command.slice(tokenStart, end));
    tokenStart = -1;
  };
  for (let i = 0; i < command.length; i += 1) {
    const ch = command.charAt(i);
    if (outside[i] && SEGMENT_BOUNDARY.has(ch)) {
      endToken(i);
      segments.push(tokens);
      tokens = [];
    } else if (outside[i] && (ch === ' ' || ch === '\t')) {
      endToken(i);
    } else if (tokenStart < 0) {
      tokenStart = i;
    }
  }
  endToken(command.length);
  segments.push(tokens);
  return segments;
}

const KEYWORDS = new Set([
  'if',
  'then',
  'elif',
  'else',
  'while',
  'until',
  'do',
  'time',
  'coproc',
  '!',
  '{',
]);

const ASSIGNMENT_RE = /^[A-Za-z_][A-Za-z0-9_]*\+?=/;

// 前置きの命令ごとに、値を1つ取る短い選択肢
const WRAPPERS: Record<string, ReadonlySet<string>> = {
  sudo: new Set(['-u', '-g', '-h', '-p', '-C', '-T', '-r', '-t', '-U']),
  doas: new Set(['-u', '-C']),
  nice: new Set(['-n']),
  ionice: new Set(['-c', '-n', '-p']),
  nohup: new Set(),
  command: new Set(),
  builtin: new Set(),
  exec: new Set(['-a']),
  setsid: new Set(),
  stdbuf: new Set(['-i', '-o', '-e']),
  chronic: new Set(),
  unbuffer: new Set(),
  caffeinate: new Set(['-t', '-w']),
  xargs: new Set(['-n', '-I', '-P', '-d', '-L', '-s', '-E', '-a']),
};

const TIMEOUT_VALUE_OPTIONS = new Set(['-k', '-s', '--signal', '--kill-after']);

export type CommandWord = { name: string; args: string[]; rawArgs: string[] };

// コマンドの位置にある語と、その引数を返す（前置きを読み飛ばす）。`rawArgs` は引用符を外す前の引数（`args` と同じ並び）
// `keepEnv` を立てると `env` を前置きとして読み飛ばさず、`env` そのものを語として返す（引数なしの `env` を見分けるため。`bash-env-guard.ts`）
export function commandWordOf(tokens: readonly string[], keepEnv = false): CommandWord | undefined {
  const t = tokens.map(unquote);
  let i = 0;
  while (i < t.length) {
    const word = t[i] ?? '';
    const base = word.slice(word.lastIndexOf('/') + 1);
    if (word === '' || KEYWORDS.has(word) || ASSIGNMENT_RE.test(word)) {
      i += 1;
    } else if (base === 'env' && !keepEnv) {
      i += 1;
      while (i < t.length) {
        const o = t[i] ?? '';
        if (o === '-u' || o === '-C' || o === '-S') i += 2;
        else if (o.startsWith('-') || ASSIGNMENT_RE.test(o)) i += 1;
        else break;
      }
    } else if (base === 'timeout') {
      i += 1;
      while (i < t.length && (t[i] ?? '').startsWith('-')) {
        i += TIMEOUT_VALUE_OPTIONS.has(t[i] ?? '') ? 2 : 1;
      }
      i += 1;
    } else if (WRAPPERS[base] !== undefined) {
      const valued = WRAPPERS[base];
      i += 1;
      while (i < t.length && (t[i] ?? '').startsWith('-')) {
        i += valued?.has(t[i] ?? '') === true ? 2 : 1;
      }
    } else {
      return { name: base, args: t.slice(i + 1), rawArgs: tokens.slice(i + 1) };
    }
  }
  return undefined;
}

const SHELLS = new Set(['bash', 'sh', 'zsh', 'dash', 'ksh', 'ash']);

// `bash -c '<script>'` の `<script>`（引用符を外す前の語）。`-lc`・`-ec` のような組み合わせも読む
function shellScriptOperand(rawArgs: readonly string[]): string | undefined {
  for (let i = 0; i < rawArgs.length; i += 1) {
    const a = unquote(rawArgs[i] ?? '');
    if (a === '--' || !(a.startsWith('-') || a.startsWith('+')) || a === '-') return undefined;
    if (/^-[A-Za-z]*c[A-Za-z]*$/.test(a)) return rawArgs[i + 1];
    if (a === '-o' || a === '+o' || a === '-O' || a === '+O') i += 1;
  }
  return undefined;
}

/**
 * 単純コマンドごとの語の並び（引用符は外す前のまま）を返す。注釈は落とし、
 * `bash -c` の引数（1段）と二重引用符の中の `$(...)`・バッククォート（1段）の中も読む。引用符の外の `$(...)`・バッククォートは区切りとして分かれる。
 */
export function simpleCommandTokens(command: string, depth = 0): string[][] {
  const subs = depth <= MAX_SUBSTITUTION_DEPTH ? findQuotedSubstitutions(command) : [];
  const visible = subs.length > 0 ? maskSubstitutions(command, subs) : command;
  const scan = computeQuoteScan(visible);
  const scrubbed = scrubComments(visible, scan.comment);
  const tokenMask = scan.outside.map((o, i) => o || scan.comment[i] === true);
  const out: string[][] = [];
  for (const tokens of splitSegments(scrubbed, tokenMask)) {
    if (tokens.length === 0) continue;
    out.push(tokens);
    if (depth !== 0) continue;
    const word = commandWordOf(tokens);
    if (word === undefined || !SHELLS.has(word.name)) continue;
    const script = shellScriptOperand(word.rawArgs);
    if (script !== undefined) out.push(...simpleCommandTokens(dequote(script), depth + 1));
  }
  for (const sub of subs) out.push(...simpleCommandTokens(sub.body, depth + 1));
  return out;
}

// 規則を変えるときは findHeredocs も変える: 同じ一致を返す写しを bash-command-scan-heredoc.test.ts が突き合わせるため
export const HEREDOC_RE =
  /<<-?\s*(['"]?)([A-Za-z_][\w]*)\1[^\n]*\n[\s\S]*?\n[ \t]*\2(?=[\s;&|]|$)/g;

// 本文ごと消す（改行は残す）。`findHeredocs` と同じ一致を返す写しを `bash-command-scan-heredoc.test.ts` が突き合わせる
export function stripHeredocs(command: string): string {
  const spans = findHeredocs(command);
  if (spans.length === 0) return command;
  let out = '';
  let cursor = 0;
  for (const span of spans) {
    out += command.slice(cursor, span.start);
    out += command.slice(span.start, span.end).replace(/[^\n]/g, ' ');
    cursor = span.end;
  }
  return out + command.slice(cursor);
}

interface HeredocSpan {
  readonly start: number;
  readonly end: number;
  readonly bodyStart: number;
  readonly bodyEnd: number;
}

const HEREDOC_OPENER_RE = /<<-?\s*(['"]?)([A-Za-z_][\w]*)\1[^\n]*\n/g;

const HEREDOC_WORD_START_RE = /[A-Za-z_]/;
const HEREDOC_WORD_CHAR_RE = /\w/;
const HEREDOC_TERMINATOR_FOLLOW_RE = /[\s;&|]/;

interface HeredocTerminator {
  readonly newline: number;
  readonly end: number;
}

function firstTerminatorAtOrAfter(
  list: readonly HeredocTerminator[],
  from: number,
): HeredocTerminator | undefined {
  let lo = 0;
  let hi = list.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if ((list[mid]?.newline ?? Infinity) < from) lo = mid + 1;
    else hi = mid;
  }
  return list[lo];
}

// 正規表現で探さない: 本文の部分が、終端の無いヒアドキュメントが並ぶ入力で2乗になるため
export function findHeredocs(command: string): HeredocSpan[] {
  if (!command.includes('<<')) return [];

  const terminators = new Map<string, HeredocTerminator[]>();
  for (
    let newline = command.indexOf('\n');
    newline !== -1;
    newline = command.indexOf('\n', newline + 1)
  ) {
    let i = newline + 1;
    while (command[i] === ' ' || command[i] === '\t') i += 1;
    const first = command[i];
    if (first === undefined || !HEREDOC_WORD_START_RE.test(first)) continue;
    let j = i + 1;
    while (j < command.length && HEREDOC_WORD_CHAR_RE.test(command[j] ?? '')) j += 1;
    const next = command[j];
    if (next !== undefined && !HEREDOC_TERMINATOR_FOLLOW_RE.test(next)) continue;
    const word = command.slice(i, j);
    const list = terminators.get(word);
    const entry = { newline, end: j };
    if (list === undefined) terminators.set(word, [entry]);
    else list.push(entry);
  }

  const spans: HeredocSpan[] = [];
  HEREDOC_OPENER_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = HEREDOC_OPENER_RE.exec(command)) !== null) {
    const quote = m[1] ?? '';
    const word = m[2] ?? '';
    const bodyStart = m.index + m[0].length;
    const lengths = quote === '' ? word.length : 1;
    let found: HeredocTerminator | undefined;
    for (let k = 0; k < lengths && found === undefined; k += 1) {
      const delimiter = quote === '' ? word.slice(0, word.length - k) : word;
      const list = terminators.get(delimiter);
      if (list !== undefined) found = firstTerminatorAtOrAfter(list, bodyStart);
    }
    if (found === undefined) {
      HEREDOC_OPENER_RE.lastIndex = m.index + 1;
      continue;
    }
    spans.push({ start: m.index, end: found.end, bodyStart, bodyEnd: found.newline });
    HEREDOC_OPENER_RE.lastIndex = found.end;
  }
  return spans;
}

// 素の文字を1文字ずつ読む: 引用符の選択肢と開始文字が重ならず、後戻りの余地が無いため指数的に増えない
const ENV_ASSIGNMENT_VALUE_SRC = String.raw`(?:"[^"]*"|'[^']*'|[^\s"'])*`;
const ENV_ASSIGNMENT_BODY_SRC = String.raw`[A-Za-z_][A-Za-z0-9_]*=${ENV_ASSIGNMENT_VALUE_SRC}`;

// 末尾の空白を `\s+` にしない: `\s` は改行を含み、代入の鎖が改行を跨いで繋がると、2乗の後戻りになるため（`timeout` と `env` の前置きの末尾も同じ）
const ENV_ASSIGNMENT_SRC = String.raw`${ENV_ASSIGNMENT_BODY_SRC}[ \t]+`;

// 継続時間の選択肢は先頭の文字（数字 / `.`）で排他に保つ: 後戻りが指数的に増えないため
// パスの上限（`[^\s=]{0,62}`）を外さない: 無制限だと、空白の無い長い1語（`a;a;a;…`）で各開始位置が語末まで走り2乗になるため
// パスを `/`・`./`・`../`・`~/` で始まる形に限る: 任意の文字から始めると、すべての開始位置で最大64文字先まで `/` を探して遅くなるため
const TIMEOUT_COMMAND_OPTION_SRC = String.raw`(?:--kill-after(?:=\S*|[ \t]+\S+)[ \t]+|--signal(?:=\S*|[ \t]+\S+)[ \t]+|--(?:foreground|preserve-status|verbose)[ \t]+|-[fvp]+[ \t]+|-[fvp]*[ks](?:\S+|[ \t]+\S+)[ \t]+)`;
const TIMEOUT_PATH_SRC = String.raw`(?:(?:~|\.{1,2})?\/(?:[^\s=]{0,62}\/)?)`;
const TIMEOUT_COMMAND_PREFIX_SRC = String.raw`${TIMEOUT_PATH_SRC}?timeout[ \t]+(?:${TIMEOUT_COMMAND_OPTION_SRC})*[^\s-]\S*[ \t]+`;

// `env NAME=値 ...` の `NAME=値` を読まない: 同じ入力を複数の分割で読めてしまうと、後戻りが指数的に増えるため
const ENV_COMMAND_OPTION_SRC = String.raw`(?:-u[ \t]+\S+[ \t]+|--unset=\S+[ \t]+|-S[ \t]+\S+[ \t]+|-i[ \t]+|--[ \t]+)`;
const ENV_COMMAND_PREFIX_SRC = String.raw`env\b[ \t]+(?:${ENV_COMMAND_OPTION_SRC})*`;

// `!` と `{` を lookbehind の文字集合に足さない: 直後のあらゆる位置が開始位置になり、繰り返し入力で2乗の後戻りになるため
// 予約語の直後の空白を `[ \t]+` に固定し `\s+` にしない: 予約語の連鎖が改行を跨いで繋がり、2乗になるため
// 選択肢の先頭の語を互いに重ならせない: 重なると後戻りが指数的に増えるため
const SHELL_KEYWORD_PREFIX_SRC = String.raw`(?:(?:if|then|elif|else|while|until|do|coproc|time(?:[ \t]+-p)?|[!{])[ \t]+)`;

const LEADING_COMMAND_PREFIX_NAME_SRC = String.raw`(?:sudo|doas|nice|ionice|nohup|command|builtin|exec|xargs|setsid|stdbuf|chronic|unbuffer|caffeinate)`;

const GH_WORD_SRC = String.raw`(?:\\gh|"gh"|'gh'|(?:[^\s;&|()<>\u0060"']*\/)?gh)`;

// オプションを `-\S+(?:[ \t]+\S+)?` にしない: 次の繰り返し単位の前置きコマンド名を値として飲み込め、指数的な後戻りになるため
// 値は `-` で始まらず、次の前置き・予約語・代入・`env`・`gh` の語の始まりでもない語に絞る: 値と読む読みと読まない読みが同じ続きへ再合流し、指数的に増えるため
// `timeout` と `flock` を値から外さない: 外すと `sudo -u timeout gh …` の `timeout` を値として読めず、すり抜けるため
const LEADING_COMMAND_PREFIX_VALUE_SRC = String.raw`(?!-)(?!(?:(?:if|then|elif|else|while|until|do|coproc|time)[ \t]|[!{][ \t]|[A-Za-z_][A-Za-z0-9_]*=|env\b|${LEADING_COMMAND_PREFIX_NAME_SRC}\b|${GH_WORD_SRC}\s))\S+`;

const LEADING_COMMAND_PREFIX_OPTION_SRC = String.raw`(?:-[A-Za-z][ \t]+${LEADING_COMMAND_PREFIX_VALUE_SRC}[ \t]+|-\S+[ \t]+)`;

const LEADING_COMMAND_PREFIX_SRC = String.raw`(?:${LEADING_COMMAND_PREFIX_NAME_SRC}\b[ \t]+(?:${LEADING_COMMAND_PREFIX_OPTION_SRC})*)`;

// 値を取らない側は、値を取る名前を否定の先読みで除く: 1つの語の読み方を常に1通りに保ち、指数的な後戻りを避けるため
// ファイルの位置引数を `-` で始まらない語に絞る: `'sudo ' + '-u flock '.repeat(n)` で2乗になるため
const FLOCK_OPTION_SRC = String.raw`(?:-[A-Za-z]*[wE][ \t]+\S+|--(?:wait|timeout|conflict-exit-code)(?:=\S+|[ \t]+\S+)|(?!-[A-Za-z]*[wE](?:[ \t]|$))(?!--(?:wait|timeout|conflict-exit-code)(?:[ \t=]|$))(?!-c(?:[ \t]|$))(?!--command(?:[ \t=]|$))-\S+)`;

const FLOCK_PREFIX_SRC = String.raw`(?:flock\b(?:[ \t]+${FLOCK_OPTION_SRC})*[ \t]+(?!-)\S+[ \t]+)`;

const LEADING_ENV_PREFIX_SRC = String.raw`(?:${SHELL_KEYWORD_PREFIX_SRC}|${ENV_ASSIGNMENT_SRC}|${TIMEOUT_COMMAND_PREFIX_SRC}|${ENV_COMMAND_PREFIX_SRC}|${LEADING_COMMAND_PREFIX_SRC}|${FLOCK_PREFIX_SRC})*`;

// `\u0060` はバッククォートの unicode エスケープ——`String.raw`
// の中に生のバッククォード文字を書くとテンプレートリテラル自体が終端してしまうため
const COMMAND_POSITION_LOOKBEHIND_SRC = String.raw`(?<=^|[;&|\n()\u0060])`;

type OutsideQuoteScanState = 'outside' | 'single' | 'double' | 'ansiC' | 'unknown';

// `$'…'` を専用の状態 `ansiC` で追う: ANSI-C クオートの中では `\'` がエスケープとして効くので、普通の単一引用符として読むと閉じ引用符を誤認するため
// `comment` を別に返す: `outside` のままだとコメントの中の区切りまで実行される文として読み、偽陽性が増えるため
export function computeQuoteScan(command: string): { outside: boolean[]; comment: boolean[] } {
  const mask: boolean[] = new Array(command.length);
  const comment: boolean[] = new Array(command.length);
  let state: OutsideQuoteScanState | 'comment' = 'outside';
  let escapedEnd = -2;
  for (let i = 0; i < command.length; i++) {
    const ch = command[i];
    if (state === 'comment' && ch === '\n') state = 'outside';
    mask[i] = state === 'outside';
    comment[i] = state === 'comment';
    if (state === 'unknown' || state === 'comment') continue;
    if (state === 'outside') {
      if (ch === '\\') {
        if (i + 1 >= command.length) {
          state = 'unknown';
        } else {
          i += 1;
          escapedEnd = i;
        }
      } else if (
        ch === '#' &&
        (i === 0 || (i - 1 !== escapedEnd && ' \t\n;&|()'.includes(command[i - 1] as string)))
      ) {
        state = 'comment';
        mask[i] = false;
        comment[i] = true;
      } else if (ch === '$' && command[i + 1] === "'") {
        state = 'ansiC';
        i += 1;
      } else if (ch === "'") {
        state = 'single';
      } else if (ch === '"') {
        state = 'double';
      }
    } else if (state === 'single') {
      if (ch === "'") state = 'outside';
    } else if (state === 'double') {
      if (ch === '\\') {
        if (i + 1 >= command.length) {
          state = 'unknown';
        } else {
          i += 1;
        }
      } else if (ch === '"') {
        state = 'outside';
      }
    } else if (state === 'ansiC') {
      if (ch === '\\') {
        if (i + 1 >= command.length) {
          state = 'unknown';
        } else {
          i += 1;
        }
      } else if (ch === "'") {
        state = 'outside';
      }
    }
  }
  return { outside: mask, comment };
}

// パス部分の量指定子を無制限の `\S*` にしない: `;` が大量に並ぶ入力でコマンド位置の候補が増え、各候補で後戻りして2乗になるため。`\S{0,64}` に絞る
const SHELL_VAR_SRC = String.raw`"?\$(?:(?:SHELL|BASH)\b|\{(?:SHELL|BASH)\})"?`;

const SHELL_NAME_SRC = String.raw`(?:(?:\S{0,64}\/)?(?:bash|dash|ksh|mksh|ash|yash|sh|zsh|fish|csh|tcsh)\b|${SHELL_VAR_SRC})`;

function commandPositionStartBefore(command: string, index: number): number {
  for (let i = index - 1; i >= 0; i -= 1) {
    const ch = command[i];
    if (
      ch === ';' ||
      ch === '&' ||
      ch === '|' ||
      ch === '\n' ||
      ch === '(' ||
      ch === ')' ||
      ch === '\u0060'
    ) {
      return i + 1;
    }
  }
  return 0;
}

const DATA_HEREDOC_READER_RE = new RegExp(
  String.raw`^[ \t]*${LEADING_ENV_PREFIX_SRC}(?:cat|tee)\b`,
);

const SCRIPT_RUN_SHELL_TAIL_SRC = String.raw`(?:[ \t]+(?!-[A-Za-z]*c\b|--(?:version|help)\b)-\S*)*(?:[ \t]+(?!-)\S|[ \t]*(?:$|[;&|)\n]))`;

const SCRIPT_RUN_RE = new RegExp(
  String.raw`${COMMAND_POSITION_LOOKBEHIND_SRC}[ \t]*${LEADING_ENV_PREFIX_SRC}(?:${SHELL_NAME_SRC}${SCRIPT_RUN_SHELL_TAIL_SRC}|source\b|\.[ \t]|\.{0,2}\/\S)|>\([ \t]*${LEADING_ENV_PREFIX_SRC}${SHELL_NAME_SRC}`,
);

const STRING_EXEC_RE = /\$\(|`|(?:^|[\s;&|()])eval\b/;

// ヒアドキュメントの本文を消すのは、読み手が `cat` / `tee` で、開始の行に `|` が無く、書いたファイルを走らせうる形も文字列を組み立てて走らせうる形も無いときだけ: どれかが在ると本文が後で実行されるため
export function stripDataHeredocsForWaitForms(command: string): string {
  const spans = findHeredocs(command).filter((span) => {
    const lineEnd = command.indexOf('\n', span.start);
    const openerRest = command.slice(span.start, lineEnd < 0 ? command.length : lineEnd);
    if (openerRest.includes('|')) return false;
    const prefix = command.slice(commandPositionStartBefore(command, span.start), span.start);
    return DATA_HEREDOC_READER_RE.test(prefix);
  });
  if (spans.length === 0) return command;
  let out = '';
  let cursor = 0;
  for (const span of spans) {
    out += command.slice(cursor, span.bodyStart);
    out += command.slice(span.bodyStart, span.bodyEnd).replace(/[^\n]/g, ' ');
    cursor = span.bodyEnd;
  }
  out += command.slice(cursor);
  if (SCRIPT_RUN_RE.test(out) || STRING_EXEC_RE.test(out)) return command;
  return out;
}
