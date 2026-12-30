import { execFileSync, spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { makeTempDir } from '../../../vitest.tmpdir.js';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { ScratchSweeper } from './scratch-sweep.js';
import type { ProcessSpawnFn } from './unpushed-work.js';

const GIT_ENV: Record<string, string> = {
  PATH: process.env.PATH ?? '',
  HOME: '/nonexistent',
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_SYSTEM: '/dev/null',
  GIT_AUTHOR_NAME: 't',
  GIT_AUTHOR_EMAIL: 't@example.com',
  GIT_COMMITTER_NAME: 't',
  GIT_COMMITTER_EMAIL: 't@example.com',
};
const realSpawn: ProcessSpawnFn = (o) =>
  spawn(o.command, o.args, {
    ...(o.cwd === undefined ? {} : { cwd: o.cwd }),
    env: o.env as NodeJS.ProcessEnv,
    signal: o.signal,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
const g = (cwd: string, ...a: string[]) =>
  execFileSync('git', a, { cwd, env: GIT_ENV, encoding: 'utf8' });
const OLD = 'mgr-aaaa1111-0000-0000-0000-000000000000';
const NEW = 'mgr-bbbb2222-0000-0000-0000-000000000000';
let root: string, origins: string, t: number, live: string[], known: string[];
const ctl = new AbortController();
const sw = () =>
  new ScratchSweeper({
    tmpRoot: root,
    spawn: realSpawn,
    env: GIT_ENV,
    liveManagerIds: () => live,
    knownManagerIds: () => known,
    graceMs: 1000,
    startedAt: 0,
    now: () => t,
  });
async function clone(dir: string): Promise<string> {
  const repo = path.join(root, dir, 'repo');
  const bare = path.join(origins, `${dir}.git`);
  await mkdir(repo, { recursive: true });
  g(origins, 'init', '-q', '--bare', bare);
  g(repo, 'init', '-q', '-b', 'main');
  g(repo, 'remote', 'add', 'origin', bare);
  await writeFile(path.join(repo, '.gitignore'), 'node_modules/\n');
  g(repo, 'add', '.');
  g(repo, 'commit', '-qm', 'x');
  g(repo, 'push', '-q', 'origin', 'main');
  g(repo, 'fetch', '-q', 'origin');
  return repo;
}
async function nm(dir: string) {
  await mkdir(path.join(dir, 'node_modules', 'p'), { recursive: true });
  await writeFile(path.join(dir, 'node_modules', 'p', 'i.js'), 'x');
  return path.join(dir, 'node_modules');
}
beforeEach(async () => {
  root = await makeTempDir('repro-root-');
  origins = await makeTempDir('repro-orig-');
  t = 0;
  live = [];
  known = [];
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
  await rm(origins, { recursive: true, force: true });
});

it('A: 後継（live）が前任の clone をそのまま使っていても node_modules を消す', async () => {
  const repo = await clone('mgr-aaaa1111');
  const n = await nm(repo);
  known = [OLD];
  live = [NEW];
  const s = sw();
  await s.sweep(ctl.signal, 'r');
  t = 1000;
  await nm(repo); // 直前に入れ直した（最終更新は今）
  const ev = await s.sweep(ctl.signal, 'r');
  console.log('A', JSON.stringify(ev?.removed));
  expect(existsSync(n)).toBe(false);
});
it('B: 後継が前任の clone から自分の作業場へ worktree を切った: 前任の clone の node_modules は消え、後継の worktree の node_modules は残る', async () => {
  const repo = await clone('mgr-aaaa1111');
  const n1 = await nm(repo);
  const wt = path.join(root, 'mgr-bbbb2222', 'wt');
  await mkdir(path.dirname(wt), { recursive: true });
  g(repo, 'worktree', 'add', '-q', '-b', 'f', wt);
  const n2 = await nm(wt);
  known = [OLD];
  live = [NEW];
  const s = sw();
  await s.sweep(ctl.signal, 'r');
  t = 1000;
  const ev = await s.sweep(ctl.signal, 'r');
  console.log('B', JSON.stringify(ev?.removed), JSON.stringify(ev?.kept));
  expect(existsSync(n1)).toBe(false);
  expect(existsSync(n2)).toBe(true);
});
it('C: 後継が前任の作業場の中へ worktree を切った: その node_modules も消える', async () => {
  const repo = await clone('mgr-aaaa1111');
  const wt = path.join(root, 'mgr-aaaa1111', 'wt-next');
  g(repo, 'worktree', 'add', '-q', '-b', 'f', wt);
  const n2 = await nm(wt);
  known = [OLD];
  live = [NEW];
  const s = sw();
  await s.sweep(ctl.signal, 'r');
  t = 1000;
  const ev = await s.sweep(ctl.signal, 'r');
  console.log('C', JSON.stringify(ev?.removed));
  expect(existsSync(n2)).toBe(false);
});
it('D: runner 再起動後（既知の id を忘れた）: 後継が使う clean な前任の clone は丸ごと消える', async () => {
  const repo = await clone('mgr-aaaa1111');
  await nm(repo);
  known = [];
  live = [NEW];
  const s = sw();
  await s.sweep(ctl.signal, 'r');
  t = 1000;
  const ev = await s.sweep(ctl.signal, 'r');
  console.log('D', JSON.stringify(ev?.removed));
  expect(existsSync(repo)).toBe(false);
});
it('E: 担当 id ではない mgr-<16進4桁以上>… の名前（例 mgr-2026-12-30-work）は対象になる', async () => {
  const repo = await clone('mgr-2026-12-30-work');
  const n = await nm(repo);
  await writeFile(path.join(repo, 'wip.txt'), 'w'); // 未追跡があるので丸ごとは消えない
  live = [NEW];
  const s = sw();
  await s.sweep(ctl.signal, 'r');
  t = 1000;
  const ev = await s.sweep(ctl.signal, 'r');
  console.log('E', JSON.stringify(ev?.removed), JSON.stringify(ev?.kept.map((k) => k.reason)));
  expect(existsSync(n)).toBe(false);
});
it('F: mgr- 規則に当たらない名前（work-x・mgr-next）には触らない', async () => {
  const r1 = await clone('work-x');
  const n1 = await nm(r1);
  const r2 = await clone('mgr-next');
  const n2 = await nm(r2);
  const s = sw();
  await s.sweep(ctl.signal, 'r');
  t = 1000;
  const ev = await s.sweep(ctl.signal, 'r');
  expect(ev).toBeNull();
  expect(existsSync(n1)).toBe(true);
  expect(existsSync(n2)).toBe(true);
});
