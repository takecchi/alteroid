import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import type { Options, Query, SDKMessage, query as sdkQuery } from '@anthropic-ai/claude-agent-sdk';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { makeTempDirSync } from '../../../vitest.tmpdir.js';

import { createCredentialStore } from './credentials.js';
import { managerScratchDirOf } from './prompt.js';
import type { RunnerEvent } from './runner-protocol.js';
import { createRunnerHost, type RunnerHost, type RunnerHostOptions } from './runner.js';
import { matchesManagerScratchDirName } from './unpushed-work.js';

// 経緯（#7036）: マネージャーの作業場 `/tmp/mgr-<先頭8桁>` を、append の指示で守らせていた。
// 今は runner が担当の cwd を最初からその場所にする（子を別の uid で起こす構成だけ。同じ uid で動く構成は人間の手元で、作業場を勝手に作らない）。
// 作業場の探索の規則（未 push の観測・退避・report_attach の線）は名前で引くので、cwd がその名前に当たる限り変わらない

const MANAGER_A = 'mgr-7a1c9e02-0000-0000-0000-000000000000';
const MANAGER_B = 'mgr-b3d4f5a6-0000-0000-0000-000000000000';

function fakeSdk(started: Options[]): typeof sdkQuery {
  return ((params: { prompt: AsyncIterable<unknown>; options?: Options }) => {
    started.push(params.options ?? {});
    let finish: (() => void) | null = null;
    async function* generate(): AsyncGenerator<SDKMessage, void> {
      yield {
        type: 'system',
        subtype: 'init',
        session_id: `sess-${started.length}`,
        uuid: `uuid-init-${started.length}`,
      } as unknown as SDKMessage;
      void (async () => {
        for await (const message of params.prompt) void message;
      })();
      await new Promise<void>((resolve) => {
        finish = resolve;
      });
    }
    return Object.assign(generate(), {
      close: () => finish?.(),
      interrupt: async () => undefined,
    }) as unknown as Query;
  }) as unknown as typeof sdkQuery;
}

// 自分の uid を「子」に見立てる: chown が自分の uid へなら通るので、root でなくても別 uid の構成の経路を通せる
function selfAsChild(): Pick<RunnerHostOptions, 'childUser'> {
  const uid = process.getuid?.();
  const gid = process.getgid?.();
  if (uid === undefined || gid === undefined) throw new Error('uid の取れない環境');
  return { childUser: { uid, gid } };
}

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

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, env: GIT_ENV, encoding: 'utf8' });
}

let root: string;
let scratchRoot: string;
let shared: string;
let hosts: RunnerHost[] = [];
let started: Options[];
let events: RunnerEvent[];

beforeEach(() => {
  root = makeTempDirSync('alteroid-manager-scratch-cwd-');
  scratchRoot = join(root, 'scratch-root');
  shared = join(root, 'shared');
  mkdirSync(scratchRoot);
  mkdirSync(shared);
  started = [];
  events = [];
});

afterEach(async () => {
  await Promise.all(hosts.map((host) => host.shutdown().catch(() => undefined)));
  hosts = [];
});

function hostOf(extra: Partial<RunnerHostOptions> = {}): RunnerHost {
  const host = createRunnerHost({
    runnerId: 'runner-scratch-cwd',
    workspacePath: shared,
    emit: (event) => events.push(event),
    queryFn: fakeSdk(started),
    env: { ...GIT_ENV },
    readCgroupEventCountersFn: async () => ({}),
    finishUnpushedWorkFn: async () => ({ cwd: shared, worktrees: [] }),
    managerScratchRoot: scratchRoot,
    outboxRoot: join(root, 'outbox'),
    outboxStagedRoot: join(root, 'outbox-staged'),
    ...extra,
  });
  hosts.push(host);
  return host;
}

describe('マネージャーの cwd は runner が用意した専用の作業場になる（#7036）', () => {
  it('新しく起こした担当は、共有の workspacePath ではなく作業場を cwd にする（SDK へ渡る cwd・list・戻り値とも）', async () => {
    const host = hostOf(selfAsChild());
    const expected = managerScratchDirOf(MANAGER_A, scratchRoot);

    const result = await host.start({ managerId: MANAGER_A, request: '依頼', cwd: shared });

    expect(result.cwd).toBe(expected);
    expect(host.list()[0]?.cwd).toBe(expected);
    expect(started[0]?.cwd).toBe(expected);
    expect(statSync(expected).isDirectory()).toBe(true);
    expect(expected).toBe(join(scratchRoot, 'mgr-7a1c9e02'));
    // 未 push の観測・退避・report_attach が引く名前の規則に当たる
    expect(matchesManagerScratchDirName('mgr-7a1c9e02', MANAGER_A)).toBe(true);
  });

  it('cwd を省いても（空文字）作業場になる', async () => {
    const host = hostOf(selfAsChild());
    const result = await host.start({ managerId: MANAGER_A, request: '依頼', cwd: '' });
    expect(result.cwd).toBe(managerScratchDirOf(MANAGER_A, scratchRoot));
  });

  it('作業場は担当ごとに別で、他の委譲と共有されない', async () => {
    const host = hostOf(selfAsChild());
    const a = await host.start({ managerId: MANAGER_A, request: '依頼', cwd: shared });
    const b = await host.start({ managerId: MANAGER_B, request: '依頼', cwd: shared });
    expect(a.cwd).not.toBe(b.cwd);
    expect(a.cwd).not.toBe(shared);
    expect(b.cwd).not.toBe(shared);
  });

  it('既に在る作業場でも起こせる（中身を消さない）', async () => {
    const dir = managerScratchDirOf(MANAGER_A, scratchRoot);
    mkdirSync(dir);
    writeFileSync(join(dir, 'keep.txt'), 'x');
    const host = hostOf(selfAsChild());
    const result = await host.start({ managerId: MANAGER_A, request: '依頼', cwd: shared });
    expect(result.cwd).toBe(dir);
    expect(existsSync(join(dir, 'keep.txt'))).toBe(true);
  });

  it('呼び出し側が実在する別の cwd を名指したときは、それを守る（特定のリポジトリで始める担当を動かさない）', async () => {
    const repo = join(root, 'some-repo');
    mkdirSync(repo);
    const host = hostOf(selfAsChild());
    const result = await host.start({ managerId: MANAGER_A, request: '依頼', cwd: repo });
    // 作業場そのものは `claude-tmp` のために別途できるが、cwd にはならない
    expect(result.cwd).toBe(repo);
    expect(started[0]?.cwd).toBe(repo);
  });

  it('対照: 子を降ろさない構成（人間の手元）では作業場を作らず、従来どおり workspacePath', async () => {
    const host = hostOf();
    const result = await host.start({ managerId: MANAGER_A, request: '依頼', cwd: shared });
    expect(result.cwd).toBe(shared);
    expect(existsSync(managerScratchDirOf(MANAGER_A, scratchRoot))).toBe(false);
  });

  it('作業場を作れなければ、共有の cwd のまま開いて note を残す', async () => {
    // 作業場の根が通常のファイルなら mkdir が失敗する
    const notADir = join(root, 'not-a-dir');
    writeFileSync(notADir, 'x');
    const host = hostOf({ ...selfAsChild(), managerScratchRoot: notADir });
    const result = await host.start({ managerId: MANAGER_A, request: '依頼', cwd: shared });
    expect(result.cwd).toBe(shared);
    expect(
      events.some((e) => e.type === 'note' && e.managerId === MANAGER_A && /作業場/.test(e.text)),
    ).toBe(true);
  });
});

describe('resume でも同じ作業場に戻る（#7036）', () => {
  it('台帳の cwd が作業場なら、同じ場所で開く', async () => {
    const host = hostOf(selfAsChild());
    const dir = managerScratchDirOf(MANAGER_A, scratchRoot);
    mkdirSync(dir);
    const result = await host.resume({
      managerId: MANAGER_A,
      sessionId: 'sess-old',
      cwd: dir,
      request: '続き',
    });
    expect(result.cwd).toBe(dir);
    expect(started.at(-1)?.cwd).toBe(dir);
  });

  it('器が替わって作業場が無くなっていても、作り直して同じ場所で開く（共有の cwd へ落とさない）', async () => {
    const host = hostOf(selfAsChild());
    const dir = managerScratchDirOf(MANAGER_A, scratchRoot);
    expect(existsSync(dir)).toBe(false);
    const result = await host.resume({
      managerId: MANAGER_A,
      sessionId: 'sess-old',
      cwd: dir,
      request: '続き',
    });
    expect(result.cwd).toBe(dir);
    expect(statSync(dir).isDirectory()).toBe(true);
  });

  it('作業場の導入前に起こした担当（台帳の cwd が共有の workspacePath）は、cwd を動かさない', async () => {
    const host = hostOf(selfAsChild());
    const result = await host.resume({
      managerId: MANAGER_A,
      sessionId: 'sess-old',
      cwd: shared,
      request: '続き',
    });
    expect(result.cwd).toBe(shared);
    expect(started.at(-1)?.cwd).toBe(shared);
  });
});

describe('器が消えるときの退避は、cwd になった作業場の下でも今までどおり効く（#7036）', () => {
  it('作業場の下の作業ツリーの未 push の変更を、畳む直前の退避 ref が拾う', async () => {
    const bare = join(root, 'origin.git');
    git(root, 'init', '-q', '--bare', bare);
    const credentials = createCredentialStore({
      dir: join(root, 'cred'),
      seed: { GH_TOKEN: 'test-token-value-for-rescue' },
    });
    const host = hostOf({ ...selfAsChild(), credentials, rescueIntervalMs: 3_600_000 });
    const result = await host.start({ managerId: MANAGER_A, request: '依頼', cwd: shared });

    // 担当が自分の cwd（作業場）の下で clone して作業した形
    const repo = join(result.cwd, 'repo');
    mkdirSync(repo);
    git(repo, 'init', '-q', '-b', 'main');
    git(repo, 'remote', 'add', 'origin', bare);
    writeFileSync(join(repo, 'a.txt'), 'one\n');
    git(repo, 'add', 'a.txt');
    git(repo, 'commit', '-qm', 'first');
    git(repo, 'push', '-q', 'origin', 'main');
    git(repo, 'fetch', '-q', 'origin');
    writeFileSync(join(repo, 'a.txt'), 'edited in scratch cwd\n');

    await host.shutdown();

    const rescued = events.filter(
      (e): e is Extract<RunnerEvent, { type: 'rescue_ref' }> =>
        e.type === 'rescue_ref' && e.managerId === MANAGER_A,
    );
    expect(rescued).toHaveLength(1);
    const ref = rescued[0]?.worktrees[0]?.pushed?.ref;
    expect(ref).toMatch(/^refs\/alteroid-rescue\/mgr-7a1c9e02-0000-0000-0000-000000000000\//);
    expect(git(bare, 'show', `${ref as string}:a.txt`)).toBe('edited in scratch cwd\n');
    rmSync(root, { recursive: true, force: true });
  });
});
