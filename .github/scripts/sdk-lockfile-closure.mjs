#!/usr/bin/env node
// 使い方: node sdk-lockfile-closure.mjs <前の pnpm-lock.yaml> <後の pnpm-lock.yaml>
//
// 「SDK（`@anthropic-ai/claude-agent-sdk`）の依存の閉包」の中で lockfile が動いたかを返す。
// `update-claude-sdk.sh` の `changed` の判定に使う（なぜ閉包に絞るかはそちらの冒頭）。
//
// 標準出力（1行1件）:
//   closure=changed | closure=same   閉包の中の項が前後で違うか
//   outside-total=<n>                閉包の外で動いた項の数
//   outside=<節>:<キー>              閉包の外で動いた項（最大 OUTSIDE_LIMIT 件）
// 終了コード: 0 = 判定した / 1 = 判定できない（後の lockfile に根が無い・読めない）
//
// 汎用の YAML パーサを使わない理由: pnpm lockfile v9 の `packages:` / `snapshots:` は「2字下げの
// キー行」で項が切れる固い形で、欲しいのは項の本文の生の文字列（指紋）と、子の名前だけだから。
// ただし形が変わったときに黙って空の閉包を返さないよう、根が1つも見つからなければ落とす。

import { readFileSync } from 'node:fs';
import process from 'node:process';
import { pathToFileURL } from 'node:url';

const ROOT_PREFIX = '@anthropic-ai/claude-agent-sdk@';
const OUTSIDE_LIMIT = 5;

function unquote(text) {
  const t = text.trim();
  if (t.length >= 2 && t.startsWith("'") && t.endsWith("'"))
    return t.slice(1, -1).replace(/''/g, "'");
  if (t.length >= 2 && t.startsWith('"') && t.endsWith('"')) return t.slice(1, -1);
  return t;
}

// 節（`snapshots:` など、行頭から始まるキー）の中の項を、キー → 本文（生の文字列）で返す。
export function parseSection(text, sectionName) {
  const entries = new Map();
  const lines = text.split('\n');
  let inSection = false;
  let key = null;
  let body = [];
  const flush = () => {
    if (key !== null) entries.set(key, body.join('\n').replace(/\s+$/, ''));
    key = null;
    body = [];
  };
  for (const line of lines) {
    if (/^\S/.test(line)) {
      flush();
      inSection = line.trimEnd() === `${sectionName}:`;
      continue;
    }
    if (!inSection) continue;
    // 本文の無い項は `'x@1.0.0': {}` と1行で書かれる。その `{}` も本文として指紋へ入れる。
    const keyMatch = /^ {2}('(?:[^']|'')*'|[^\s'][^:]*?):(?:\s+(\{\}))?$/.exec(line);
    if (keyMatch) {
      flush();
      key = unquote(keyMatch[1]);
      if (keyMatch[2]) body.push(keyMatch[2]);
      continue;
    }
    if (key !== null) body.push(line);
  }
  flush();
  return entries;
}

// snapshot の本文から、`dependencies:` / `optionalDependencies:` の子の snapshot キーを作る。
// 値が `別名@版` の形（別名の依存）ならそのままキーにし、`npm:` は外す。解けない値（`link:` など）は
// snapshot に無いので、たどる側が読み飛ばす。
export function childKeys(body) {
  const keys = [];
  let inGroup = false;
  for (const line of body.split('\n')) {
    const header = /^ {4}(\S.*):$/.exec(line);
    if (header) {
      inGroup = header[1] === 'dependencies' || header[1] === 'optionalDependencies';
      continue;
    }
    if (!inGroup) continue;
    const child = /^ {6}(\S.*?):\s+(\S.*)$/.exec(line);
    if (!child) continue;
    const name = unquote(child[1]);
    let value = unquote(child[2]);
    if (value.startsWith('npm:')) value = value.slice('npm:'.length);
    const beforePeers = value.split('(')[0];
    keys.push(beforePeers.includes('@') ? value : `${name}@${value}`);
  }
  return keys;
}

// `packages:` の項のキーは snapshot のキーから peer の接尾辞（最初の `(` 以降）を落としたもの。
export function packageKeyOf(snapshotKey) {
  const i = snapshotKey.indexOf('(');
  return i < 0 ? snapshotKey : snapshotKey.slice(0, i);
}

export function analyze(text) {
  const snapshots = parseSection(text, 'snapshots');
  const packages = parseSection(text, 'packages');
  const roots = [...snapshots.keys()].filter((k) => k.startsWith(ROOT_PREFIX));
  const closure = new Set(roots);
  const queue = [...roots];
  while (queue.length > 0) {
    const current = queue.shift();
    for (const child of childKeys(snapshots.get(current) ?? '')) {
      if (closure.has(child) || !snapshots.has(child)) continue;
      closure.add(child);
      queue.push(child);
    }
  }
  const fingerprint = [...closure]
    .sort()
    .map(
      (k) =>
        `${k}\n${snapshots.get(k)}\n--packages--\n${packages.get(packageKeyOf(k)) ?? '(packages に項が無い)'}`,
    )
    .join('\n====\n');
  return { snapshots, packages, roots, closure, fingerprint };
}

function changedKeys(beforeMap, afterMap) {
  const out = [];
  for (const key of new Set([...beforeMap.keys(), ...afterMap.keys()])) {
    if (beforeMap.get(key) !== afterMap.get(key)) out.push(key);
  }
  return out.sort();
}

export function compare(beforeText, afterText) {
  const before = analyze(beforeText);
  const after = analyze(afterText);
  if (after.roots.length === 0) {
    return { ok: false, reason: '後の lockfile の snapshots: に SDK の根が1つも見つからない' };
  }
  // 前に根が無い＝SDK の初回の導入。指紋が空と違うので「違う」側へ倒れる（意図した倒し方）。
  const closureChanged = before.fingerprint !== after.fingerprint;

  const inClosure = (section, key) => {
    for (const side of [before, after]) {
      for (const k of side.closure) {
        if (section === 'snapshots' ? k === key : packageKeyOf(k) === key) return true;
      }
    }
    return false;
  };
  const outside = [
    ...changedKeys(before.snapshots, after.snapshots).map((k) => ['snapshots', k]),
    ...changedKeys(before.packages, after.packages).map((k) => ['packages', k]),
  ].filter(([section, key]) => !inClosure(section, key));
  return { ok: true, closureChanged, outside };
}

function main() {
  const [beforePath, afterPath] = process.argv.slice(2);
  if (!beforePath || !afterPath) {
    process.stderr.write('使い方: sdk-lockfile-closure.mjs <前の lockfile> <後の lockfile>\n');
    process.exit(1);
  }
  const result = compare(readFileSync(beforePath, 'utf8'), readFileSync(afterPath, 'utf8'));
  if (!result.ok) {
    process.stderr.write(`sdk-lockfile-closure: 判定できない —— ${result.reason}\n`);
    process.exit(1);
  }
  const lines = [
    `closure=${result.closureChanged ? 'changed' : 'same'}`,
    `outside-total=${result.outside.length}`,
    ...result.outside.slice(0, OUTSIDE_LIMIT).map(([section, key]) => `outside=${section}:${key}`),
  ];
  process.stdout.write(lines.join('\n') + '\n');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
