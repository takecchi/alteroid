import { execFileSync, spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, symlink, utimes, writeFile } from 'node:fs/promises';
import path from 'node:path';

import { makeTempDir } from '../../../vitest.tmpdir.js';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  DEFAULT_SCRATCH_SWEEP_GRACE_MS,
  DEFAULT_SCRATCH_SWEEP_INTERVAL_MS,
  ScratchSweeper,
  resolveScratchSweepGraceMs,
  resolveScratchSweepIntervalMs,
  type ScratchSweeperOptions,
  unsafeNodeModulesTarget,
} from './scratch-sweep.js';
import { rm } from 'node:fs/promises';
import type { ProcessSpawnFn } from './unpushed-work.js';

const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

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

function g(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, env: GIT_ENV, encoding: 'utf8' });
}

const ID_A = 'mgr-aaaa1111-0000-0000-0000-000000000000';
const GRACE = 1000;
// 片付けの時計を実時間の1年先に置く: 猶予のあいだの更新（mtime。#7054）を見るので、試験の中で作ったファイルが「いま更新された」と読まれないため
const EPOCH = Date.now() + 365 * 24 * 60 * 60_000;

describe('/tmp の委譲の作業場の片付け（#3039）', () => {
  let root: string;
  let origins: string;
  let t: number;
  let live: string[];
  let known: string[];
  let liveDirs: string[];
  let rmCalls: string[];
  let spawnFn: ProcessSpawnFn;

  const sweeper = (extra: Partial<ScratchSweeperOptions> = {}): ScratchSweeper =>
    new ScratchSweeper({
      tmpRoot: root,
      spawn: (o) => spawnFn(o),
      env: GIT_ENV,
      liveManagerIds: () => live,
      knownManagerIds: () => known,
      liveWorkDirs: () => liveDirs,
      graceMs: GRACE,
      startedAt: EPOCH,
      now: () => EPOCH + t,
      rmFn: async (p) => {
        rmCalls.push(p);
        await rm(p, { recursive: true, force: true });
      },
      ...extra,
    });
  const ctl = new AbortController();

  async function makeClone(dir: string, repoName = 'repo'): Promise<string> {
    const repo = path.join(root, dir, repoName);
    const bare = path.join(origins, `${dir}-${repoName}.git`);
    await mkdir(repo, { recursive: true });
    g(origins, 'init', '-q', '--bare', bare);
    g(repo, 'init', '-q', '-b', 'main');
    g(repo, 'remote', 'add', 'origin', bare);
    await writeFile(path.join(repo, 'a.txt'), 'one\n');
    g(repo, 'add', 'a.txt');
    g(repo, 'commit', '-qm', 'first');
    g(repo, 'push', '-q', 'origin', 'main');
    g(repo, 'fetch', '-q', 'origin');
    return repo;
  }

  async function expire(s: ScratchSweeper): Promise<void> {
    t = 0;
    await s.sweep(ctl.signal, 'r1');
    t = GRACE;
  }

  beforeEach(async () => {
    root = await makeTempDir('scratch-sweep-root-');
    origins = await makeTempDir('scratch-sweep-origins-');
    t = 0;
    live = [];
    known = [];
    liveDirs = [];
    rmCalls = [];
    spawnFn = realSpawn;
  });
  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
    await rm(origins, { recursive: true, force: true });
  });

  it('猶予未満は消さず、猶予を過ぎて clean なら消す（何も無い回は送らない）', async () => {
    await makeClone('mgr-aaaa1111');
    const s = sweeper();
    t = 0;
    expect(await s.sweep(ctl.signal, 'r1')).toBeNull();
    t = GRACE - 1;
    expect(await s.sweep(ctl.signal, 'r1')).toBeNull();
    expect(existsSync(path.join(root, 'mgr-aaaa1111'))).toBe(true);
    t = GRACE;
    const event = await s.sweep(ctl.signal, 'r1');
    expect(existsSync(path.join(root, 'mgr-aaaa1111'))).toBe(false);
    expect(event?.removed.map((i) => i.name)).toEqual(['mgr-aaaa1111']);
    expect(event?.kept).toEqual([]);
    expect(event?.statfs).toBeDefined();
    t = GRACE * 5;
    expect(await s.sweep(ctl.signal, 'r1')).toBeNull();
  });

  it('基点が symlink を挟んでいても（macOS の /var → /private/var）、自分の作業ツリーへの依存と読まずに消す（#4399）', async () => {
    const realRoot = root;
    const linkParent = await makeTempDir('scratch-sweep-link-');
    root = path.join(linkParent, 'tmp');
    await symlink(realRoot, root);
    try {
      await makeClone('mgr-aaaa1111');
      const s = sweeper();
      await expire(s);
      const event = await s.sweep(ctl.signal, 'r1');
      expect(event?.kept).toEqual([]);
      expect(event?.removed.map((i) => i.name)).toEqual(['mgr-aaaa1111']);
      expect(existsSync(path.join(realRoot, 'mgr-aaaa1111'))).toBe(false);
    } finally {
      await rm(linkParent, { recursive: true, force: true });
      await rm(realRoot, { recursive: true, force: true });
    }
  });

  it('走行中のセッションに当たる作業場は、猶予を過ぎても消さない。閉じた後は閉じてから数える', async () => {
    await makeClone('mgr-aaaa1111-wt2');
    live = [ID_A];
    const s = sweeper();
    t = 0;
    await s.sweep(ctl.signal, 'r1');
    t = GRACE * 100;
    expect(await s.sweep(ctl.signal, 'r1')).toBeNull();
    expect(existsSync(path.join(root, 'mgr-aaaa1111-wt2'))).toBe(true);
    live = [];
    expect(await s.sweep(ctl.signal, 'r1')).toBeNull();
    t += GRACE - 1;
    expect(await s.sweep(ctl.signal, 'r1')).toBeNull();
    expect(existsSync(path.join(root, 'mgr-aaaa1111-wt2'))).toBe(true);
    t += 1;
    expect((await s.sweep(ctl.signal, 'r1'))?.removed).toHaveLength(1);
  });

  it('調べている間に再開した委譲の作業場は、消す直前の突き合わせで守る', async () => {
    await makeClone('mgr-aaaa1111');
    const s = sweeper();
    await expire(s);
    spawnFn = (o) => {
      live = [ID_A];
      return realSpawn(o);
    };
    const event = await s.sweep(ctl.signal, 'r1');
    expect(existsSync(path.join(root, 'mgr-aaaa1111', 'repo', 'a.txt'))).toBe(true);
    expect(rmCalls).toEqual([]);
    expect(event).toBeNull();
  });

  it('未 push のコミットがあれば残す（ファイルが在る）', async () => {
    const repo = await makeClone('mgr-aaaa1111');
    await writeFile(path.join(repo, 'b.txt'), 'two\n');
    g(repo, 'add', 'b.txt');
    g(repo, 'commit', '-qm', 'unpushed');
    const s = sweeper();
    await expire(s);
    const event = await s.sweep(ctl.signal, 'r1');
    expect(existsSync(path.join(repo, 'b.txt'))).toBe(true);
    expect(event?.removed).toEqual([]);
    expect(event?.kept).toMatchObject([
      { name: 'mgr-aaaa1111', reason: 'unpushed-commits', count: 1 },
    ]);
  });

  it('HEAD は push 済みで、別のローカル枝にだけ未 push のコミットがあれば残す', async () => {
    const repo = await makeClone('mgr-aaaa1111');
    g(repo, 'checkout', '-q', '-b', 'other');
    await writeFile(path.join(repo, 'o.txt'), 'other\n');
    g(repo, 'add', 'o.txt');
    g(repo, 'commit', '-qm', 'only on other');
    g(repo, 'checkout', '-q', 'main');
    const s = sweeper();
    await expire(s);
    const event = await s.sweep(ctl.signal, 'r1');
    expect(existsSync(path.join(repo, 'a.txt'))).toBe(true);
    expect(event?.kept).toMatchObject([{ reason: 'unpushed-commits', count: 1 }]);
  });

  it('detached HEAD の未 push のコミットは残す（枝に載っていない）', async () => {
    const repo = await makeClone('mgr-aaaa1111');
    g(repo, 'checkout', '-q', '--detach');
    await writeFile(path.join(repo, 'd.txt'), 'detached\n');
    g(repo, 'add', 'd.txt');
    g(repo, 'commit', '-qm', 'detached');
    const s = sweeper();
    await expire(s);
    const event = await s.sweep(ctl.signal, 'r1');
    expect(existsSync(path.join(repo, 'd.txt'))).toBe(true);
    expect(event?.kept).toMatchObject([{ reason: 'unpushed-commits' }]);
  });

  it('git stash の変更だけがある作業場は残す', async () => {
    const repo = await makeClone('mgr-aaaa1111');
    await writeFile(path.join(repo, 'a.txt'), 'stashed\n');
    g(repo, 'stash', 'push', '-q');
    const s = sweeper();
    await expire(s);
    const event = await s.sweep(ctl.signal, 'r1');
    expect(existsSync(path.join(repo, 'a.txt'))).toBe(true);
    expect(event?.removed).toEqual([]);
    expect(event?.kept).toMatchObject([{ name: 'mgr-aaaa1111', reason: 'stash' }]);
  });

  it('追跡済みの未コミットの変更があれば残す', async () => {
    const repo = await makeClone('mgr-aaaa1111');
    await writeFile(path.join(repo, 'a.txt'), 'changed\n');
    const s = sweeper();
    await expire(s);
    const event = await s.sweep(ctl.signal, 'r1');
    expect(existsSync(path.join(repo, 'a.txt'))).toBe(true);
    expect(event?.kept).toMatchObject([{ name: 'mgr-aaaa1111', reason: 'tracked-changes' }]);
  });

  it('未追跡のファイルが1つでもあれば残し、件数と名前を載せる（.gitignore は数えない）', async () => {
    const repo = await makeClone('mgr-aaaa1111');
    await writeFile(path.join(repo, '.gitignore'), 'ignored.txt\n');
    g(repo, 'add', '.gitignore');
    g(repo, 'commit', '-qm', 'ignore');
    g(repo, 'push', '-q', 'origin', 'main');
    g(repo, 'fetch', '-q', 'origin');
    await writeFile(path.join(repo, 'scratch.txt'), 'x');
    await writeFile(path.join(repo, 'ignored.txt'), 'x');
    const s = sweeper();
    await expire(s);
    const event = await s.sweep(ctl.signal, 'r1');
    expect(existsSync(path.join(repo, 'scratch.txt'))).toBe(true);
    expect(event?.removed).toEqual([]);
    expect(event?.kept).toMatchObject([
      {
        name: 'mgr-aaaa1111',
        reason: 'untracked-files',
        count: 1,
        untracked: { count: 1, names: ['repo/scratch.txt'] },
      },
    ]);
  });

  it('残す名前が上限で切られるとき、絵文字の途中で切らない（孤立サロゲートを残さない）', async () => {
    const dir = path.join(root, 'mgr-aaaa1111');
    await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, `${'a'.repeat(199)}😀.txt`), 'x');
    const s = sweeper();
    await expire(s);
    const event = await s.sweep(ctl.signal, 'r1');
    const names = event?.kept[0]?.files?.names ?? [];
    expect(names).toHaveLength(1);
    const name = names[0] as string;
    expect(name.endsWith('…')).toBe(true);
    expect(LONE_SURROGATE.test(name)).toBe(false);
  });

  it('この runner が一度でも起こした委譲（畳まれて live から消えたもの）は、猶予を過ぎても消さない', async () => {
    await makeClone('mgr-aaaa1111');
    known = [ID_A];
    live = [];
    const s = sweeper();
    t = 0;
    await s.sweep(ctl.signal, 'r1');
    t = GRACE * 1000;
    expect(await s.sweep(ctl.signal, 'r1')).toBeNull();
    expect(existsSync(path.join(root, 'mgr-aaaa1111', 'repo', 'a.txt'))).toBe(true);
    expect(rmCalls).toEqual([]);
    await makeClone('mgr-bbbb2222');
    t += 1;
    await s.sweep(ctl.signal, 'r1');
    t += GRACE;
    expect((await s.sweep(ctl.signal, 'r1'))?.removed.map((i) => i.name)).toEqual(['mgr-bbbb2222']);
  });

  it('git が失敗する（判定できない）なら残す', async () => {
    await makeClone('mgr-aaaa1111');
    const s = sweeper();
    await expire(s);
    spawnFn = (o) => realSpawn({ ...o, command: 'false', args: [] });
    const event = await s.sweep(ctl.signal, 'r1');
    expect(existsSync(path.join(root, 'mgr-aaaa1111', 'repo', 'a.txt'))).toBe(true);
    expect(event?.kept).toMatchObject([{ name: 'mgr-aaaa1111', reason: 'undecidable' }]);
    expect(event?.removed).toEqual([]);
  });

  it('git が期限切れでも残す', async () => {
    await makeClone('mgr-aaaa1111');
    const s = sweeper({ gitTimeoutMs: 50 });
    await expire(s);
    spawnFn = (o) => realSpawn({ ...o, command: 'sleep', args: ['5'] });
    const event = await s.sweep(ctl.signal, 'r1');
    expect(existsSync(path.join(root, 'mgr-aaaa1111', 'repo', 'a.txt'))).toBe(true);
    expect(event?.kept).toMatchObject([{ reason: 'undecidable' }]);
  });

  it('読めない子ディレクトリがあれば残す（探索の打ち切りも）', async () => {
    await makeClone('mgr-aaaa1111');
    const s = sweeper({
      gitReaddirFn: async (dir) => {
        if (dir.endsWith('mgr-aaaa1111')) {
          return [
            { name: 'repo', isDirectory: () => true },
            { name: 'locked', isDirectory: () => true },
          ];
        }
        throw new Error('EACCES');
      },
    });
    await expire(s);
    const event = await s.sweep(ctl.signal, 'r1');
    expect(existsSync(path.join(root, 'mgr-aaaa1111'))).toBe(true);
    expect(event?.kept).toMatchObject([{ reason: 'undecidable' }]);
  });

  it('深さ5に .git（未 push のコミット付き）がある作業場は消えない。深さ上限を超える枝は判定できないとして残す', async () => {
    const deep = path.join(root, 'mgr-aaaa1111', 'a', 'b', 'c', 'd');
    await mkdir(path.dirname(deep), { recursive: true });
    await mkdir(deep, { recursive: true });
    const repo = path.join(deep, 'repo');
    await mkdir(repo);
    const bare = path.join(origins, 'deep.git');
    g(origins, 'init', '-q', '--bare', bare);
    g(repo, 'init', '-q', '-b', 'main');
    g(repo, 'remote', 'add', 'origin', bare);
    await writeFile(path.join(repo, 'a.txt'), 'one\n');
    g(repo, 'add', 'a.txt');
    g(repo, 'commit', '-qm', 'unpushed');
    const s = sweeper();
    await expire(s);
    const event = await s.sweep(ctl.signal, 'r1');
    expect(existsSync(path.join(repo, 'a.txt'))).toBe(true);
    expect(event?.kept).toMatchObject([{ name: 'mgr-aaaa1111', reason: 'unpushed-commits' }]);

    const s2 = sweeper({ maxDepth: 2 });
    await expire(s2);
    const event2 = await s2.sweep(ctl.signal, 'r1');
    expect(existsSync(path.join(repo, 'a.txt'))).toBe(true);
    expect(event2?.kept).toMatchObject([{ reason: 'undecidable' }]);
  });

  it('主リポジトリが clean でも、残す linked worktree が依存していれば主を残す', async () => {
    const main = await makeClone('mgr-aaaa1111');
    const wt = path.join(root, 'mgr-bbbb2222', 'wt');
    await mkdir(path.dirname(wt), { recursive: true });
    g(main, 'worktree', 'add', '-q', '-b', 'feat', wt);
    await writeFile(path.join(wt, 'a.txt'), 'dirty in worktree\n');
    const s = sweeper();
    await expire(s);
    const event = await s.sweep(ctl.signal, 'r1');
    expect(existsSync(path.join(wt, 'a.txt'))).toBe(true);
    expect(existsSync(path.join(main, 'a.txt'))).toBe(true);
    expect(event?.kept.map((i) => `${i.name}:${i.reason ?? ''}`).sort()).toEqual([
      'mgr-aaaa1111:worktree-dependency',
      'mgr-bbbb2222:tracked-changes',
    ]);
    expect(event?.removed).toEqual([]);
  });

  it('linked worktree 側だけが clean なら、その側だけ消す（主は残る）', async () => {
    const main = await makeClone('mgr-aaaa1111');
    await writeFile(path.join(main, 'a.txt'), 'dirty\n');
    const wt = path.join(root, 'mgr-bbbb2222', 'wt');
    await mkdir(path.dirname(wt), { recursive: true });
    g(main, 'worktree', 'add', '-q', '-b', 'feat', wt);
    const s = sweeper();
    await expire(s);
    const event = await s.sweep(ctl.signal, 'r1');
    expect(existsSync(path.join(root, 'mgr-bbbb2222'))).toBe(false);
    expect(existsSync(path.join(main, 'a.txt'))).toBe(true);
    expect(event?.removed.map((i) => i.name)).toEqual(['mgr-bbbb2222']);
  });

  it('主と linked の両方が clean なら両方消える（不動点）', async () => {
    const main = await makeClone('mgr-aaaa1111');
    const wt = path.join(root, 'mgr-bbbb2222', 'wt');
    await mkdir(path.dirname(wt), { recursive: true });
    g(main, 'worktree', 'add', '-q', '-b', 'feat', wt);
    const s = sweeper();
    await expire(s);
    const event = await s.sweep(ctl.signal, 'r1');
    expect(event?.removed.map((i) => i.name).sort()).toEqual(['mgr-aaaa1111', 'mgr-bbbb2222']);
  });

  describe('node_modules の片付け（猶予後・git が無視するものだけ）', () => {
    async function makeIgnoredNm(dir: string): Promise<{ repo: string; nm: string }> {
      const repo = await makeClone(dir);
      await writeFile(path.join(repo, '.gitignore'), 'node_modules/\n');
      g(repo, 'add', '.gitignore');
      g(repo, 'commit', '-qm', 'ignore nm');
      g(repo, 'push', '-q', 'origin', 'main');
      g(repo, 'fetch', '-q', 'origin');
      const nm = path.join(repo, 'node_modules');
      await mkdir(path.join(nm, 'pkg'), { recursive: true });
      await writeFile(path.join(nm, 'pkg', 'index.js'), 'x');
      return { repo, nm };
    }

    it('無視されている node_modules だけが消え、作業場・未 push・未追跡・stash は残る', async () => {
      const { repo, nm } = await makeIgnoredNm('mgr-aaaa1111');
      await writeFile(path.join(repo, 'b.txt'), 'two\n');
      g(repo, 'add', 'b.txt');
      g(repo, 'commit', '-qm', 'unpushed');
      await writeFile(path.join(repo, 'wip.txt'), 'wip');
      await writeFile(path.join(repo, 'a.txt'), 'stashed\n');
      g(repo, 'stash', 'push', '-q');
      known = [ID_A];
      const s = sweeper();
      await expire(s);
      const event = await s.sweep(ctl.signal, 'r1');
      expect(existsSync(nm)).toBe(false);
      expect(existsSync(path.join(repo, 'b.txt'))).toBe(true);
      expect(existsSync(path.join(repo, 'wip.txt'))).toBe(true);
      expect(g(repo, 'stash', 'list')).not.toBe('');
      expect(event?.removed).toMatchObject([
        { name: 'mgr-aaaa1111', kind: 'node_modules', count: 1, paths: ['repo/node_modules'] },
      ]);
      await mkdir(nm, { recursive: true });
      await writeFile(path.join(nm, 'again.js'), 'x');
      t += 10;
      expect((await s.sweep(ctl.signal, 'r1'))?.removed).toMatchObject([{ kind: 'node_modules' }]);
      expect(existsSync(nm)).toBe(false);
    });

    it('作業場ごと残すと決まったもの（未 push）でも node_modules は片付ける', async () => {
      const { repo, nm } = await makeIgnoredNm('mgr-aaaa1111');
      await writeFile(path.join(repo, 'b.txt'), 'two\n');
      g(repo, 'add', 'b.txt');
      g(repo, 'commit', '-qm', 'unpushed');
      const s = sweeper();
      await expire(s);
      const event = await s.sweep(ctl.signal, 'r1');
      expect(existsSync(nm)).toBe(false);
      expect(existsSync(path.join(repo, 'b.txt'))).toBe(true);
      expect(event?.removed.map((i) => i.kind)).toEqual(['node_modules']);
      expect(event?.kept).toMatchObject([{ reason: 'unpushed-commits' }]);
    });

    it('.gitignore に無い node_modules は消えない', async () => {
      const repo = await makeClone('mgr-aaaa1111');
      const nm = path.join(repo, 'node_modules');
      await mkdir(nm);
      await writeFile(path.join(nm, 'f.js'), 'x');
      known = [ID_A];
      const s = sweeper();
      await expire(s);
      await s.sweep(ctl.signal, 'r1');
      expect(existsSync(path.join(nm, 'f.js'))).toBe(true);
      expect(rmCalls).toEqual([]);
    });

    it('追跡済みのファイルを含む node_modules は消えない', async () => {
      const { repo, nm } = await makeIgnoredNm('mgr-aaaa1111');
      g(repo, 'add', '-f', 'node_modules/pkg/index.js');
      g(repo, 'commit', '-qm', 'track a file in nm');
      g(repo, 'push', '-q', 'origin', 'main');
      g(repo, 'fetch', '-q', 'origin');
      known = [ID_A];
      const s = sweeper();
      await expire(s);
      await s.sweep(ctl.signal, 'r1');
      expect(existsSync(path.join(nm, 'pkg', 'index.js'))).toBe(true);
      expect(rmCalls).toEqual([]);
    });

    it('check-ignore が通っても（多重防御）、ls-files に追跡済みが出れば消さない', async () => {
      const { repo, nm } = await makeIgnoredNm('mgr-aaaa1111');
      g(repo, 'add', '-f', 'node_modules/pkg/index.js');
      g(repo, 'commit', '-qm', 'track a file in nm');
      g(repo, 'push', '-q', 'origin', 'main');
      g(repo, 'fetch', '-q', 'origin');
      known = [ID_A];
      const s = sweeper();
      await expire(s);
      spawnFn = (o) =>
        o.args[0] === 'check-ignore'
          ? realSpawn({ ...o, command: 'true', args: [] })
          : realSpawn(o);
      await s.sweep(ctl.signal, 'r1');
      expect(existsSync(path.join(nm, 'pkg', 'index.js'))).toBe(true);
      expect(rmCalls).toEqual([]);
    });

    it('生きたセッションの作業場は猶予後でも触らない。猶予未満も触らない', async () => {
      const { nm } = await makeIgnoredNm('mgr-aaaa1111');
      live = [ID_A];
      const s = sweeper();
      t = 0;
      await s.sweep(ctl.signal, 'r1');
      t = GRACE * 100;
      expect(await s.sweep(ctl.signal, 'r1')).toBeNull();
      expect(existsSync(nm)).toBe(true);
      live = [];
      known = [ID_A];
      await s.sweep(ctl.signal, 'r1');
      t += GRACE - 1;
      await s.sweep(ctl.signal, 'r1');
      expect(existsSync(nm)).toBe(true);
      t += 1;
      expect((await s.sweep(ctl.signal, 'r1'))?.removed).toMatchObject([{ kind: 'node_modules' }]);
      expect(existsSync(nm)).toBe(false);
    });

    it('消す直前に再開された委譲の node_modules は消さない', async () => {
      const { nm } = await makeIgnoredNm('mgr-aaaa1111');
      known = [ID_A];
      const s = sweeper();
      await expire(s);
      spawnFn = (o) => {
        live = [ID_A];
        return realSpawn(o);
      };
      await s.sweep(ctl.signal, 'r1');
      expect(existsSync(nm)).toBe(true);
      expect(rmCalls).toEqual([]);
    });

    it('symlink の node_modules は消さず、辿らない', async () => {
      const repo = await makeClone('mgr-aaaa1111');
      await writeFile(path.join(repo, '.gitignore'), 'node_modules\n');
      g(repo, 'add', '.gitignore');
      g(repo, 'commit', '-qm', 'ignore');
      g(repo, 'push', '-q', 'origin', 'main');
      g(repo, 'fetch', '-q', 'origin');
      const outside = await makeTempDir('scratch-sweep-nm-outside-');
      await writeFile(path.join(outside, 'precious'), 'p');
      await symlink(outside, path.join(repo, 'node_modules'));
      known = [ID_A];
      const s = sweeper();
      await expire(s);
      await s.sweep(ctl.signal, 'r1');
      expect(existsSync(path.join(repo, 'node_modules'))).toBe(true);
      expect(existsSync(path.join(outside, 'precious'))).toBe(true);
      expect(rmCalls).toEqual([]);
      await rm(outside, { recursive: true, force: true });
    });

    it('途中が symlink（realpath が合わない）なら rm を呼ばず unsafe-target で残す', async () => {
      const { nm } = await makeIgnoredNm('mgr-aaaa1111');
      known = [ID_A];
      const s = sweeper({ realpathFn: async () => '/somewhere/else' });
      await expire(s);
      const event = await s.sweep(ctl.signal, 'r1');
      expect(existsSync(nm)).toBe(true);
      expect(rmCalls).toEqual([]);
      expect(event?.kept).toMatchObject([{ reason: 'unsafe-target' }]);
    });

    it('git 作業ツリーの外の node_modules は消さない（中身のある非 git ディレクトリとして残る）', async () => {
      const dir = path.join(root, 'mgr-aaaa1111');
      await mkdir(path.join(dir, 'node_modules'), { recursive: true });
      await writeFile(path.join(dir, 'node_modules', 'f.js'), 'x');
      await writeFile(path.join(dir, 'notes.txt'), 'n');
      const s = sweeper();
      await expire(s);
      const event = await s.sweep(ctl.signal, 'r1');
      expect(existsSync(path.join(dir, 'node_modules', 'f.js'))).toBe(true);
      expect(event?.kept).toMatchObject([
        { reason: 'non-git-content', count: 1, files: { count: 1, names: ['notes.txt'] } },
      ]);
    });

    describe('使われている最中の物は消さない（#7054）', () => {
      const ID_B = 'mgr-bbbb2222-0000-0000-0000-000000000000';
      const touch = async (p: string): Promise<void> => {
        const at = new Date(EPOCH + t);
        await utimes(p, at, at);
      };

      it('本筋（#3053）: 走行中の別の担当が居ても、作業場の中で誰も作業せず更新も古ければ、止めた担当の node_modules は消える', async () => {
        const { repo, nm } = await makeIgnoredNm('mgr-aaaa1111');
        const elsewhere = await makeClone('mgr-bbbb2222');
        known = [ID_A, ID_B];
        live = [ID_B];
        liveDirs = [elsewhere];
        const s = sweeper();
        await expire(s);
        const event = await s.sweep(ctl.signal, 'r1');
        expect(existsSync(nm)).toBe(false);
        expect(existsSync(path.join(repo, 'a.txt'))).toBe(true);
        expect(event?.removed).toMatchObject([{ name: 'mgr-aaaa1111', kind: 'node_modules' }]);
        expect(event?.deferred).toBeUndefined();
      });

      it('A: 走行中の後継が、止めた担当の clone の中で作業している（作業場所がその下にある）なら消さない', async () => {
        const { repo, nm } = await makeIgnoredNm('mgr-aaaa1111');
        known = [ID_A, ID_B];
        live = [ID_B];
        liveDirs = [path.join(repo, 'packages')];
        const s = sweeper();
        await expire(s);
        const event = await s.sweep(ctl.signal, 'r1');
        expect(existsSync(nm)).toBe(true);
        expect(rmCalls).toEqual([]);
        expect(event?.removed).toEqual([]);
        expect(event?.deferred).toMatchObject([
          { name: 'mgr-aaaa1111', managerId: ID_A, scope: 'node_modules', reason: 'in-use' },
        ]);
      });

      it('A: 作業場所が分からなくても、猶予のあいだに node_modules の直下が更新されていれば消さない', async () => {
        const { nm } = await makeIgnoredNm('mgr-aaaa1111');
        known = [ID_A];
        const s = sweeper();
        await expire(s);
        await writeFile(path.join(nm, '.modules.yaml'), 'x');
        await touch(path.join(nm, '.modules.yaml'));
        const event = await s.sweep(ctl.signal, 'r1');
        expect(existsSync(nm)).toBe(true);
        expect(event?.deferred).toMatchObject([
          { name: 'mgr-aaaa1111', scope: 'node_modules', reason: 'recently-modified' },
        ]);
      });

      it('作業ツリーの直下（.git を含む）が猶予のあいだに更新されていれば消さない。古くなれば消す', async () => {
        const { repo, nm } = await makeIgnoredNm('mgr-aaaa1111');
        known = [ID_A];
        const s = sweeper();
        await expire(s);
        await touch(path.join(repo, '.git'));
        expect((await s.sweep(ctl.signal, 'r1'))?.deferred).toMatchObject([
          { reason: 'recently-modified' },
        ]);
        expect(existsSync(nm)).toBe(true);
        t += GRACE + 1;
        const event = await s.sweep(ctl.signal, 'r1');
        expect(existsSync(nm)).toBe(false);
        expect(event?.removed).toMatchObject([{ kind: 'node_modules' }]);
      });

      it('B: 止めた担当の clone に、走行中の後継の作業場の worktree がつながっていれば、clone の node_modules を消さない（後継の分も触らない）', async () => {
        const { repo, nm } = await makeIgnoredNm('mgr-aaaa1111');
        const wt = path.join(root, 'mgr-bbbb2222', 'wt');
        await mkdir(path.dirname(wt), { recursive: true });
        g(repo, 'worktree', 'add', '-q', '-b', 'feat', wt);
        await mkdir(path.join(wt, 'node_modules', 'p'), { recursive: true });
        known = [ID_A, ID_B];
        live = [ID_B];
        const s = sweeper();
        await expire(s);
        const event = await s.sweep(ctl.signal, 'r1');
        expect(existsSync(nm)).toBe(true);
        expect(existsSync(path.join(wt, 'node_modules', 'p'))).toBe(true);
        expect(rmCalls).toEqual([]);
        expect(event?.deferred).toMatchObject([{ name: 'mgr-aaaa1111', reason: 'in-use' }]);
      });

      it('B: worktree が決まりの外にあっても、走行中の担当がその中で作業していれば消さない', async () => {
        const { repo, nm } = await makeIgnoredNm('mgr-aaaa1111');
        const wt = path.join(root, 'work-elsewhere', 'wt');
        await mkdir(path.dirname(wt), { recursive: true });
        g(repo, 'worktree', 'add', '-q', '-b', 'feat', wt);
        known = [ID_A];
        liveDirs = [wt];
        const s = sweeper();
        await expire(s);
        await s.sweep(ctl.signal, 'r1');
        expect(existsSync(nm)).toBe(true);
        expect(rmCalls).toEqual([]);
      });

      it('C: 後継が止めた担当の作業場の中へ切った worktree で作業していれば、その node_modules を消さない', async () => {
        const repo = await makeClone('mgr-aaaa1111');
        await writeFile(path.join(repo, '.gitignore'), 'node_modules/\n');
        g(repo, 'add', '.gitignore');
        g(repo, 'commit', '-qm', 'ignore nm');
        g(repo, 'push', '-q', 'origin', 'main');
        const wt = path.join(root, 'mgr-aaaa1111', 'wt-next');
        g(repo, 'worktree', 'add', '-q', '-b', 'feat', wt);
        const nm = path.join(wt, 'node_modules');
        await mkdir(path.join(nm, 'p'), { recursive: true });
        known = [ID_A, ID_B];
        live = [ID_B];
        liveDirs = [wt];
        const s = sweeper();
        await expire(s);
        const event = await s.sweep(ctl.signal, 'r1');
        expect(existsSync(nm)).toBe(true);
        expect(rmCalls).toEqual([]);
        expect(event?.deferred).toMatchObject([{ name: 'mgr-aaaa1111', reason: 'in-use' }]);
      });

      it('更新を読めない（判定できない）なら消さず、理由を見送りに載せる', async () => {
        const { nm } = await makeIgnoredNm('mgr-aaaa1111');
        known = [ID_A];
        const s = sweeper({
          lstatFn: async () => {
            throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' });
          },
        });
        await expire(s);
        const event = await s.sweep(ctl.signal, 'r1');
        expect(existsSync(nm)).toBe(true);
        expect(event?.deferred).toMatchObject([{ reason: 'undecidable' }]);
      });

      it('worktree の一覧を取れない（判定できない）なら消さない', async () => {
        const { nm } = await makeIgnoredNm('mgr-aaaa1111');
        known = [ID_A];
        const s = sweeper();
        await expire(s);
        spawnFn = (o) =>
          o.args[0] === 'worktree' ? realSpawn({ ...o, command: 'false', args: [] }) : realSpawn(o);
        const event = await s.sweep(ctl.signal, 'r1');
        expect(existsSync(nm)).toBe(true);
        expect(event?.deferred).toMatchObject([{ reason: 'undecidable' }]);
      });

      it('この runner が知らない id の clean な作業場でも、走行中の担当がその中で作業していれば丸ごとは消さない', async () => {
        const repo = await makeClone('mgr-aaaa1111');
        live = [ID_B];
        liveDirs = [repo];
        const s = sweeper();
        await expire(s);
        const event = await s.sweep(ctl.signal, 'r1');
        expect(existsSync(path.join(repo, 'a.txt'))).toBe(true);
        expect(rmCalls).toEqual([]);
        expect(event?.deferred).toMatchObject([
          { name: 'mgr-aaaa1111', scope: 'directory', reason: 'in-use' },
        ]);
      });

      it('同じ見送りが続く間は送らない。使われなくなれば次の回で消す', async () => {
        const { repo, nm } = await makeIgnoredNm('mgr-aaaa1111');
        known = [ID_A];
        liveDirs = [repo];
        const s = sweeper();
        await expire(s);
        expect((await s.sweep(ctl.signal, 'r1'))?.deferred).toHaveLength(1);
        t += 10;
        expect(await s.sweep(ctl.signal, 'r1')).toBeNull();
        liveDirs = [];
        t += 10;
        expect((await s.sweep(ctl.signal, 'r1'))?.removed).toMatchObject([
          { kind: 'node_modules' },
        ]);
        expect(existsSync(nm)).toBe(false);
      });
    });

    describe('runner が作り直されて既知の担当を忘れても、使われている最中の作業場は丸ごと消さない（#7055）', () => {
      const ID_B = 'mgr-bbbb2222-0000-0000-0000-000000000000';
      const touch = async (p: string): Promise<void> => {
        const at = new Date(EPOCH + t);
        await utimes(p, at, at);
      };

      it('本筋: 誰も中で作業せず更新も古い clean な孤児は、走行中の別の担当が居ても丸ごと消える', async () => {
        const { repo } = await makeIgnoredNm('mgr-aaaa1111');
        known = [];
        live = [ID_B];
        const s = sweeper();
        await expire(s);
        const event = await s.sweep(ctl.signal, 'r1');
        expect(existsSync(path.join(root, 'mgr-aaaa1111'))).toBe(false);
        expect(existsSync(repo)).toBe(false);
        expect(event?.removed).toMatchObject([{ name: 'mgr-aaaa1111', kind: 'directory' }]);
        expect(event?.deferred).toBeUndefined();
      });

      it('D: 後継が猶予のあいだに node_modules を入れ直していれば、前任の clean な作業場を丸ごとは消さない', async () => {
        const { repo, nm } = await makeIgnoredNm('mgr-aaaa1111');
        known = [];
        live = [ID_B];
        const s = sweeper();
        await expire(s);
        await writeFile(path.join(nm, '.modules.yaml'), 'x');
        await touch(path.join(nm, '.modules.yaml'));
        const event = await s.sweep(ctl.signal, 'r1');
        expect(existsSync(path.join(repo, 'a.txt'))).toBe(true);
        expect(existsSync(nm)).toBe(true);
        expect(rmCalls).toEqual([]);
        expect(event?.removed).toEqual([]);
        expect(event?.deferred).toMatchObject([
          { name: 'mgr-aaaa1111', scope: 'directory', reason: 'recently-modified' },
        ]);
      });

      it('D: 後継が猶予のあいだに git を打っていれば（作業ツリーの直下の .git の更新）丸ごとは消さない。古くなれば消す', async () => {
        const repo = await makeClone('mgr-aaaa1111');
        known = [];
        live = [ID_B];
        const s = sweeper();
        await expire(s);
        await touch(path.join(repo, '.git'));
        expect((await s.sweep(ctl.signal, 'r1'))?.deferred).toMatchObject([
          { scope: 'directory', reason: 'recently-modified' },
        ]);
        expect(existsSync(path.join(repo, 'a.txt'))).toBe(true);
        t += GRACE + 1;
        expect((await s.sweep(ctl.signal, 'r1'))?.removed).toMatchObject([
          { name: 'mgr-aaaa1111', kind: 'directory' },
        ]);
        expect(existsSync(repo)).toBe(false);
      });

      it('git の無い node_modules だけの作業場でも、猶予のあいだに更新されていれば消さない', async () => {
        const nm = path.join(root, 'mgr-aaaa1111', 'node_modules');
        await mkdir(path.join(nm, 'p'), { recursive: true });
        const s = sweeper();
        await expire(s);
        await touch(path.join(nm, 'p'));
        const event = await s.sweep(ctl.signal, 'r1');
        expect(existsSync(path.join(nm, 'p'))).toBe(true);
        expect(event?.deferred).toMatchObject([
          { scope: 'directory', reason: 'recently-modified' },
        ]);
      });

      it('更新を読めない（判定できない）なら丸ごとは消さない', async () => {
        const repo = await makeClone('mgr-aaaa1111');
        const s = sweeper({
          lstatFn: async () => {
            throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' });
          },
        });
        await expire(s);
        const event = await s.sweep(ctl.signal, 'r1');
        expect(existsSync(path.join(repo, 'a.txt'))).toBe(true);
        expect(rmCalls).toEqual([]);
        expect(event?.deferred).toMatchObject([{ scope: 'directory', reason: 'undecidable' }]);
      });

      it('見送った linked worktree が依存する主リポジトリは、clean でも消さない（更新で見送り）', async () => {
        const main = await makeClone('mgr-aaaa1111');
        const wt = path.join(root, 'mgr-bbbb2222', 'wt');
        await mkdir(path.dirname(wt), { recursive: true });
        g(main, 'worktree', 'add', '-q', '-b', 'feat', wt);
        const s = sweeper();
        await expire(s);
        await touch(path.join(wt, 'a.txt'));
        const event = await s.sweep(ctl.signal, 'r1');
        expect(existsSync(path.join(wt, 'a.txt'))).toBe(true);
        expect(existsSync(path.join(main, 'a.txt'))).toBe(true);
        expect(g(wt, 'status', '--porcelain')).toBe('');
        expect(rmCalls).toEqual([]);
        expect(event?.kept).toMatchObject([
          { name: 'mgr-aaaa1111', reason: 'worktree-dependency' },
        ]);
        expect(event?.deferred).toMatchObject([
          { name: 'mgr-bbbb2222', scope: 'directory', reason: 'recently-modified' },
        ]);
      });

      it('見送った linked worktree が依存する主リポジトリは、clean でも消さない（走行中の担当がその中で作業）', async () => {
        const main = await makeClone('mgr-aaaa1111');
        const wt = path.join(root, 'mgr-bbbb2222', 'wt');
        await mkdir(path.dirname(wt), { recursive: true });
        g(main, 'worktree', 'add', '-q', '-b', 'feat', wt);
        live = ['mgr-cccc3333-0000-0000-0000-000000000000'];
        liveDirs = [wt];
        const s = sweeper();
        await expire(s);
        await s.sweep(ctl.signal, 'r1');
        expect(existsSync(path.join(main, 'a.txt'))).toBe(true);
        expect(existsSync(path.join(wt, 'a.txt'))).toBe(true);
        expect(g(wt, 'status', '--porcelain')).toBe('');
        expect(rmCalls).toEqual([]);
      });
    });
  });

  describe('孤児の非 git の作業場・ファイル（中身があれば残す）', () => {
    it('中身のある非 git ディレクトリとファイルは残り、空のものと node_modules だけのものは消える', async () => {
      await mkdir(path.join(root, 'mgr-aaaa1111', 'sub'), { recursive: true });
      await writeFile(path.join(root, 'mgr-aaaa1111', 'sub', 'result.txt'), 'data');
      await writeFile(path.join(root, 'mgr-bbbb2222-run.log'), 'important log');
      await mkdir(path.join(root, 'mgr-cccc3333', 'empty-sub'), { recursive: true });
      await writeFile(path.join(root, 'mgr-dddd4444-run.log'), '');
      await mkdir(path.join(root, 'mgr-eeee5555', 'node_modules', 'p'), { recursive: true });
      await writeFile(path.join(root, 'mgr-eeee5555', 'node_modules', 'p', 'i.js'), 'x');
      const s = sweeper();
      await expire(s);
      const event = await s.sweep(ctl.signal, 'r1');
      expect(existsSync(path.join(root, 'mgr-aaaa1111', 'sub', 'result.txt'))).toBe(true);
      expect(existsSync(path.join(root, 'mgr-bbbb2222-run.log'))).toBe(true);
      expect(event?.removed.map((i) => i.name).sort()).toEqual([
        'mgr-cccc3333',
        'mgr-dddd4444-run.log',
        'mgr-eeee5555',
      ]);
      expect(
        event?.kept.map((i) => `${i.name}:${i.reason ?? ''}:${String(i.files?.count)}`).sort(),
      ).toEqual(['mgr-aaaa1111:non-git-content:1', 'mgr-bbbb2222-run.log:non-git-content:1']);
      expect(event?.kept.find((i) => i.name === 'mgr-aaaa1111')?.files?.names).toEqual([
        'sub/result.txt',
      ]);
    });
  });

  it('当たらない名前（.pnpm-store・21文字・mgr-c65）には降りず、触らない', async () => {
    for (const name of ['.pnpm-store', 'abcdefghijklmnopqrstu', 'mgr-c65', 'tsx-1001']) {
      await mkdir(path.join(root, name, 'x'), { recursive: true });
      await writeFile(path.join(root, name, 'x', 'f'), 'keep');
    }
    const readdirs: string[] = [];
    const s = sweeper({
      gitReaddirFn: async (dir) => {
        readdirs.push(dir);
        return [];
      },
    });
    await expire(s);
    const event = await s.sweep(ctl.signal, 'r1');
    expect(event).toBeNull();
    for (const name of ['.pnpm-store', 'abcdefghijklmnopqrstu', 'mgr-c65', 'tsx-1001']) {
      expect(existsSync(path.join(root, name, 'x', 'f'))).toBe(true);
    }
    expect(readdirs).toEqual([]);
    expect(rmCalls).toEqual([]);
  });

  describe('片付けの名前の規則は、runner が作る作業場の形だけ（#7056）', () => {
    const NOT_RUNNER_FORMS = [
      'mgr-2026-12-30-work',
      'mgr-dead-beef',
      'mgr-cafe',
      'mgr-c654e04',
      'mgr-aaaa1111b',
      'mgr-aaaa1111.log',
    ];

    it('E: mgr- ＋16進4桁以上で始まっても runner の形（mgr-<先頭8桁>・mgr-<先頭8桁>-*）でない名前には、node_modules も含めて触らない', async () => {
      const nms: string[] = [];
      for (const name of NOT_RUNNER_FORMS.slice(0, -1)) {
        const repo = await makeClone(name);
        await writeFile(path.join(repo, '.gitignore'), 'node_modules/\n');
        g(repo, 'add', '.gitignore');
        g(repo, 'commit', '-qm', 'ignore nm');
        g(repo, 'push', '-q', 'origin', 'main');
        g(repo, 'fetch', '-q', 'origin');
        await mkdir(path.join(repo, 'node_modules', 'p'), { recursive: true });
        nms.push(path.join(repo, 'node_modules', 'p'));
      }
      await writeFile(path.join(root, 'mgr-aaaa1111.log'), '');
      live = ['mgr-bbbb2222-0000-0000-0000-000000000000'];
      const s = sweeper();
      await expire(s);
      expect(await s.sweep(ctl.signal, 'r1')).toBeNull();
      for (const nm of nms) expect(existsSync(nm)).toBe(true);
      expect(existsSync(path.join(root, 'mgr-aaaa1111.log'))).toBe(true);
      expect(rmCalls).toEqual([]);
    });

    it('本物の作業場の形（mgr-<先頭8桁>・mgr-<先頭8桁>-*）は今までどおり猶予後に片付ける', async () => {
      const repo = await makeClone('mgr-aaaa1111');
      await mkdir(path.join(root, 'mgr-bbbb2222-verify'));
      await writeFile(path.join(root, 'mgr-cccc3333-p10.sh'), '');
      const s = sweeper();
      await expire(s);
      const event = await s.sweep(ctl.signal, 'r1');
      expect(existsSync(repo)).toBe(false);
      expect(existsSync(path.join(root, 'mgr-bbbb2222-verify'))).toBe(false);
      expect(existsSync(path.join(root, 'mgr-cccc3333-p10.sh'))).toBe(false);
      expect(event?.removed.map((i) => i.name).sort()).toEqual([
        'mgr-aaaa1111',
        'mgr-bbbb2222-verify',
        'mgr-cccc3333-p10.sh',
      ]);
    });

    it('node_modules を消す直前の安全検査も、runner の形でない作業場の下を拒む', async () => {
      const real = async (p: string): Promise<string> => p;
      expect(
        await unsafeNodeModulesTarget(root, `${root}/mgr-2026-12-30-work/repo/node_modules`, real),
      ).toBeDefined();
      expect(
        await unsafeNodeModulesTarget(root, `${root}/mgr-aaaa1111-wt/repo/node_modules`, real),
      ).toBeUndefined();
    });
  });

  it('ファイルと .git の無いディレクトリは猶予後に消す。シンボリックリンクは追わず、リンクだけ消す', async () => {
    await writeFile(path.join(root, 'mgr-aaaa1111-p10-verify.log'), '');
    await mkdir(path.join(root, 'mgr-bbbb2222-logs'));
    const outside = await makeTempDir('scratch-sweep-outside-');
    await writeFile(path.join(outside, 'precious'), 'p');
    await symlink(outside, path.join(root, 'mgr-cccc3333'));
    const s = sweeper();
    await expire(s);
    const event = await s.sweep(ctl.signal, 'r1');
    expect(event?.removed.map((i) => `${i.name}:${i.kind}`).sort()).toEqual([
      'mgr-aaaa1111-p10-verify.log:file',
      'mgr-bbbb2222-logs:directory',
      'mgr-cccc3333:symlink',
    ]);
    expect(existsSync(path.join(root, 'mgr-cccc3333'))).toBe(false);
    expect(existsSync(path.join(outside, 'precious'))).toBe(true);
    await rm(outside, { recursive: true, force: true });
  });

  it('同じ「残した」は繰り返し送らない。消えて再び残せば再び送る', async () => {
    const repo = await makeClone('mgr-aaaa1111');
    await writeFile(path.join(repo, 'a.txt'), 'dirty\n');
    const s = sweeper();
    await expire(s);
    expect((await s.sweep(ctl.signal, 'r1'))?.kept).toHaveLength(1);
    t += 10;
    expect(await s.sweep(ctl.signal, 'r1')).toBeNull();
    t += 10;
    expect(await s.sweep(ctl.signal, 'r1')).toBeNull();
    g(repo, 'checkout', '--', 'a.txt');
    expect((await s.sweep(ctl.signal, 'r1'))?.removed).toHaveLength(1);
  });

  it('/tmp を読めない回は理由を運び、同じ理由は繰り返さない', async () => {
    const s = sweeper({
      readdirFn: async () => {
        throw new Error('EMFILE');
      },
    });
    expect((await s.sweep(ctl.signal, 'r1'))?.scanError).toContain('EMFILE');
    expect(await s.sweep(ctl.signal, 'r1')).toBeNull();
  });

  it('rm が失敗したら残した（rm-failed）として運ぶ', async () => {
    await writeFile(path.join(root, 'mgr-aaaa1111-run.log'), '');
    const s = sweeper({
      rmFn: async () => {
        throw new Error('EBUSY');
      },
    });
    await expire(s);
    expect((await s.sweep(ctl.signal, 'r1'))?.kept).toMatchObject([{ reason: 'rm-failed' }]);
  });

  it('中断された回は何も消さない', async () => {
    await writeFile(path.join(root, 'mgr-aaaa1111-run.log'), '');
    const s = sweeper();
    await expire(s);
    const aborted = new AbortController();
    aborted.abort();
    await s.sweep(aborted.signal, 'r1');
    expect(existsSync(path.join(root, 'mgr-aaaa1111-run.log'))).toBe(true);
  });

  it('statfs の観測と、取れなかった理由', async () => {
    await writeFile(path.join(root, 'mgr-aaaa1111-run.log'), '');
    const ok = sweeper({
      statfsFn: async () => ({ bsize: 4096, blocks: 100, bfree: 40, files: 1000, ffree: 250 }),
    });
    await expire(ok);
    expect((await ok.sweep(ctl.signal, 'r1'))?.statfs).toEqual({
      totalBytes: 409600,
      usedBytes: 245760,
      totalInodes: 1000,
      usedInodes: 750,
    });
    await writeFile(path.join(root, 'mgr-bbbb2222-run.log'), '');
    const ng = sweeper({
      statfsFn: async () => {
        throw new Error('ENOSYS');
      },
    });
    await expire(ng);
    expect((await ng.sweep(ctl.signal, 'r1'))?.statfs).toEqual({
      unavailable: expect.stringContaining('ENOSYS'),
    });
  });
});

describe('消す直前の安全検査（基点・対象の形）', () => {
  const file = (name: string) => ({
    name,
    isDirectory: () => false,
    isSymbolicLink: () => false,
  });
  async function run(tmpRoot: string, names: string[]) {
    const calls: string[] = [];
    const s = new ScratchSweeper({
      tmpRoot,
      spawn: realSpawn,
      env: GIT_ENV,
      liveManagerIds: () => [],
      graceMs: 0,
      startedAt: 0,
      now: () => 0,
      readdirFn: async () => names.map(file),
      sizeFn: async () => 0,
      rmFn: async (p) => {
        calls.push(p);
      },
    });
    const event = await s.sweep(new AbortController().signal, 'r1');
    return { calls, event };
  }

  it.each(['', '/', 'relative/tmp', '.', '/tmp/..'])(
    '基点が %j なら rm を呼ばず残す',
    async (base) => {
      const { calls, event } = await run(base, ['mgr-aaaa1111-run.log']);
      expect(calls).toEqual([]);
      expect(event?.kept).toMatchObject([{ reason: 'unsafe-target' }]);
    },
  );

  // 名前は片付けの名前の規則（`mgr-<先頭8桁>` か `mgr-<先頭8桁>-*`。#7056）に当てる: 当たらない名前は候補の段で落ち、測りたい消す直前の検査まで届かないため
  it.each([
    ['mgr-aaaa1111-x/..'],
    ['mgr-aaaa1111-x/../..'],
    ['mgr-aaaa1111-x/sub'],
    ['mgr-aaaa1111-x/../../etc'],
  ])('対象 %j が基点の直下でなければ rm を呼ばず残す', async (name) => {
    const { calls, event } = await run('/tmp/scratch-guard-base', [name]);
    expect(calls).toEqual([]);
    expect(event?.kept).toMatchObject([{ reason: 'unsafe-target' }]);
  });

  it('正しい形（基点の直下・mgr- 規則）なら rm を呼ぶ', async () => {
    const { calls } = await run('/tmp/scratch-guard-base', ['mgr-aaaa1111-run.log']);
    expect(calls).toEqual(['/tmp/scratch-guard-base/mgr-aaaa1111-run.log']);
  });
});

describe('node_modules を消す直前の安全検査（基点・対象の形）', () => {
  const real = async (p: string): Promise<string> => p;
  const BASE = '/tmp/nm-guard-base';

  it.each(['', '/', 'relative/tmp', '.', '/tmp/..'])('基点が %j なら安全でない', async (base) => {
    expect(
      await unsafeNodeModulesTarget(base, `${base}/mgr-aaaa1111/repo/node_modules`, real),
    ).toBeDefined();
  });

  it.each([
    [BASE],
    [`${BASE}/mgr-aaaa1111`],
    [`${BASE}/mgr-aaaa1111/repo/src`],
    [`${BASE}/other/node_modules`],
    [`${BASE}/node_modules`],
    [`${BASE}/mgr-aaaa1111/../../etc/node_modules`],
    ['/etc/node_modules'],
  ])('対象 %j は安全でない', async (target) => {
    expect(await unsafeNodeModulesTarget(BASE, target, real)).toBeDefined();
  });

  it('正しい形は通り、途中の symlink（realpath のずれ）は通らない', async () => {
    const ok = `${BASE}/mgr-aaaa1111/repo/node_modules`;
    expect(await unsafeNodeModulesTarget(BASE, ok, real)).toBeUndefined();
    expect(await unsafeNodeModulesTarget(BASE, ok, async () => '/x/y')).toBeDefined();
    expect(
      await unsafeNodeModulesTarget(BASE, ok, async (p) =>
        p === BASE ? '/real/base' : '/real/base/mgr-aaaa1111/repo/node_modules',
      ),
    ).toBeUndefined();
    expect(
      await unsafeNodeModulesTarget(BASE, ok, async () => {
        throw new Error('ENOENT');
      }),
    ).toBeDefined();
  });

  it('基点が空・/・相対のとき、sweep から rm が1度も呼ばれない', async () => {
    const dirEntry = (name: string) => ({ name, isDirectory: () => true });
    const trueSpawn: ProcessSpawnFn = (o) =>
      spawn('true', [], { env: {}, signal: o.signal, stdio: ['ignore', 'pipe', 'pipe'] });
    for (const base of ['', '/', 'relative/tmp']) {
      const calls: string[] = [];
      const s = new ScratchSweeper({
        tmpRoot: base,
        spawn: trueSpawn,
        env: {},
        liveManagerIds: () => [],
        knownManagerIds: () => ['mgr-aaaa1111-0000'],
        graceMs: 0,
        startedAt: 0,
        now: () => 0,
        // 更新の判定（#7054）で先に見送らせない: 測りたいのは消す直前の安全検査であるため
        lstatFn: async () => ({ mtimeMs: -1 }),
        readdirFn: async () => [
          { name: 'mgr-aaaa1111', isDirectory: () => true, isSymbolicLink: () => false },
        ],
        gitReaddirFn: async (dir) =>
          dir.endsWith('mgr-aaaa1111')
            ? [dirEntry('repo')]
            : dir.endsWith('repo')
              ? [dirEntry('.git'), dirEntry('node_modules')]
              : [],
        rmFn: async (p) => {
          calls.push(p);
        },
      });
      await s.sweep(new AbortController().signal, 'r1');
      expect(calls, `base=${JSON.stringify(base)}`).toEqual([]);
    }
  });
});

describe('片付けの猶予・周期の env', () => {
  it('既定と、範囲外は既定へ倒す', () => {
    expect(resolveScratchSweepGraceMs({})).toBe(DEFAULT_SCRATCH_SWEEP_GRACE_MS);
    expect(resolveScratchSweepIntervalMs({})).toBe(DEFAULT_SCRATCH_SWEEP_INTERVAL_MS);
    expect(resolveScratchSweepGraceMs({ ALTEROID_SCRATCH_SWEEP_GRACE_MS: '5000' })).toBe(5000);
    expect(resolveScratchSweepGraceMs({ ALTEROID_SCRATCH_SWEEP_GRACE_MS: '-1' })).toBe(
      DEFAULT_SCRATCH_SWEEP_GRACE_MS,
    );
    expect(resolveScratchSweepGraceMs({ ALTEROID_SCRATCH_SWEEP_GRACE_MS: 'abc' })).toBe(
      DEFAULT_SCRATCH_SWEEP_GRACE_MS,
    );
    expect(resolveScratchSweepIntervalMs({ ALTEROID_SCRATCH_SWEEP_INTERVAL_MS: '30000' })).toBe(
      30000,
    );
    expect(resolveScratchSweepIntervalMs({ ALTEROID_SCRATCH_SWEEP_INTERVAL_MS: '0' })).toBe(
      DEFAULT_SCRATCH_SWEEP_INTERVAL_MS,
    );
    expect(
      resolveScratchSweepIntervalMs({ ALTEROID_SCRATCH_SWEEP_INTERVAL_MS: '99999999999' }),
    ).toBe(DEFAULT_SCRATCH_SWEEP_INTERVAL_MS);
  });
});
