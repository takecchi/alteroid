import { describe, expect, it } from 'vitest';

import { createManagerPool, type ManagerPoolOptions } from './manager.js';
import { createProfileService } from './profile-service.js';
import { fakeRunnerClient } from './runner-client.test-support.js';
import {
  createRunnerRegistry,
  runnerManagerStateSchema,
  type RunnerEvent,
  type RunnerManagerState,
  type RunnerProfileResult,
  type RunnerResumeCommand,
} from './runner-protocol.js';
import type { InboxEvent, Job } from './schema.js';
import { createMemoryStores } from './testing.js';

const JOB: Job = {
  id: 'mgr-stale',
  managerId: 'mgr-stale',
  createdAt: '2026-10-05T00:00:00.000Z',
  updatedAt: '2026-10-05T01:00:00.000Z',
  status: 'running',
  summary: '調べもの',
  request: '調べておいて',
  cwd: '/work/project',
  sessionId: 'sess-1',
  runnerId: 'runner-primary',
};

function staleRunner() {
  let emit: ((event: RunnerEvent) => void) | null = null;
  const alive: RunnerManagerState[] = [];
  const sends: { managerId: string; text: string }[] = [];
  const resumes: RunnerResumeCommand[] = [];
  const stops: string[] = [];
  const stopOptions: ({ keepPeers?: boolean } | undefined)[] = [];
  // `unreadable` は、欄の無い応答（古い runner）が一覧でスキーマに落ちた形（`unreadableIds` に載り、`states` には載らない）
  const behavior: {
    background: number | 'unreadable';
    stopIgnored: boolean;
    waiting: RunnerManagerState['waiting'];
    /** `undefined` は欄の無い古い runner（#6918） */
    cliTurnOpen?: boolean;
  } = { background: 0, stopIgnored: false, waiting: [] };

  const stateOf = (base: RunnerManagerState): RunnerManagerState => ({
    ...base,
    waiting: behavior.waiting,
    liveBackgroundTasks: behavior.background === 'unreadable' ? 0 : behavior.background,
    ...(behavior.cliTurnOpen === undefined ? {} : { cliTurnOpen: behavior.cliTurnOpen }),
  });

  const runner = fakeRunnerClient({
    runnerId: 'runner-primary',
    async connect(onEvent) {
      emit = onEvent;
    },
    async start(command): Promise<{ cwd: string }> {
      alive.push({
        liveBackgroundTasks: 0,
        managerId: command.managerId,
        status: 'running',
        cwd: command.cwd,
        request: command.request,
        waiting: [],
      });
      return { cwd: command.cwd };
    },
    async resume(command): Promise<{ cwd: string }> {
      resumes.push(command);
      alive.push({
        liveBackgroundTasks: 0,
        managerId: command.managerId,
        status: 'running',
        cwd: command.cwd,
        request: command.request,
        waiting: [],
        sessionId: command.sessionId,
      });
      return { cwd: command.cwd };
    },
    async send(managerId, text) {
      sends.push({ managerId, text });
      return true;
    },
    async stop(managerId, options) {
      stops.push(managerId);
      stopOptions.push(options);
      if (behavior.stopIgnored) return;
      const at = alive.findIndex((state) => state.managerId === managerId);
      if (at >= 0) alive.splice(at, 1);
    },
    async list() {
      return behavior.background === 'unreadable' ? [] : alive.map(stateOf);
    },
    async listWithUnreadable() {
      return behavior.background === 'unreadable'
        ? { states: [], unreadableIds: alive.map((state) => state.managerId) }
        : { states: alive.map(stateOf), unreadableIds: [] };
    },
    async setProfile(): Promise<RunnerProfileResult> {
      return { ok: false, error: 'この検証では使わない' };
    },
  });

  return {
    runner,
    sends,
    resumes,
    stops,
    stopOptions,
    behavior,
    push(event: RunnerEvent): void {
      if (emit === null) throw new Error('connect されていない（名乗る前に流している）');
      emit(event);
    },
  };
}

async function settle(): Promise<void> {
  for (let i = 0; i < 20; i += 1) await Promise.resolve();
  await new Promise((resolve) => setTimeout(resolve, 0));
}

function failedReport(): RunnerEvent {
  return {
    type: 'report',
    managerId: 'mgr-stale',
    text: "[failed] You've hit your session limit",
    status: 'done',
    failure: { code: 'usage_limit', via: 'result' },
  } as RunnerEvent;
}

async function setup(
  options: { job?: Job; tokenAvailability?: ManagerPoolOptions['tokenAvailability'] } = {},
) {
  const stores = createMemoryStores();
  await stores.jobs.putJob(options.job ?? JOB);
  const fake = staleRunner();
  const registry = createRunnerRegistry([fake.runner]);
  const inbox: InboxEvent[] = [];
  const active = { tokenId: 'tok-a', generation: 59 };
  const pool = createManagerPool({
    stores,
    post: (event) => inbox.push(event),
    runners: registry,
    profile: createProfileService({ stores, runners: registry }),
    tokenIdentity: () => ({ ...active }),
    ...(options.tokenAvailability === undefined
      ? {}
      : { tokenAvailability: options.tokenAvailability }),
  });
  await pool.restore();
  fake.resumes.length = 0;
  fake.sends.length = 0;
  fake.push(failedReport());
  await settle();
  const rotate = (): void => {
    active.tokenId = 'tok-b';
    active.generation = 60;
  };
  return { pool, fake, stores, active, rotate };
}

async function summaryOf(pool: Awaited<ReturnType<typeof setup>>['pool']) {
  const found = (await pool.list()).find((s) => s.managerId === 'mgr-stale');
  if (found === undefined) throw new Error('mgr-stale が list() に見つからない');
  return found;
}

describe('done の委譲へ send するとき、世代が食い違っていたら新しい鍵で起こし直す（#2851）', () => {
  it('⭐ 再現: 世代が食い違う done・背景処理 0 本 は、旧セッションへ push せず stop → resume で続ける', async () => {
    const s = await setup();
    s.rotate();
    const before = await summaryOf(s.pool);
    expect(before.tokenGeneration).toBe(59);
    expect(before.activeTokenGeneration).toBe(60);

    const result = await s.pool.send('mgr-stale', '続きをお願い');

    expect(result.outcome).toBe('delivered');
    expect(s.fake.sends).toHaveLength(0);
    expect(s.fake.stops).toEqual(['mgr-stale']);
    expect(s.fake.resumes).toHaveLength(1);
    expect(s.fake.resumes[0]?.sessionId).toBe('sess-1');
    expect(s.fake.resumes[0]?.message).toContain('続きをお願い');
    const after = await summaryOf(s.pool);
    expect(after.tokenGeneration).toBe(60);
    expect(after.activeTokenGeneration).toBe(60);
    await s.pool.stop();
  });

  it('⭐ 鍵の付け替えのための畳みでは、runner に peer を預けさせる（keepPeers。#4734）', async () => {
    const s = await setup();
    s.rotate();

    await s.pool.send('mgr-stale', '続きをお願い');

    expect(s.fake.stopOptions).toEqual([{ keepPeers: true }]);
    await s.pool.stop();
  });

  it('対照: 人間・クローンの停止（abort）では peer を預けさせない（今どおり閉じる。#4734）', async () => {
    const s = await setup();

    await s.pool.abort('mgr-stale');

    expect(s.fake.stops).toEqual(['mgr-stale']);
    expect(s.fake.stopOptions).toEqual([undefined]);
    await s.pool.stop();
  });

  it('世代が一致している done へは割り込まない（従来どおり生きたセッションへ push）', async () => {
    const s = await setup();

    const result = await s.pool.send('mgr-stale', '続きを');

    expect(result.outcome).toBe('delivered');
    expect(s.fake.sends).toHaveLength(1);
    expect(s.fake.stops).toHaveLength(0);
    expect(s.fake.resumes).toHaveLength(0);
    await s.pool.stop();
  });

  it('⚠️ 背景処理が1本以上残っている done は、畳まず・流さず、伝言を預かる（held）', async () => {
    const s = await setup();
    s.rotate();
    s.fake.behavior.background = 2;

    const result = await s.pool.send('mgr-stale', '続きを');

    expect(result.outcome).toBe('held');
    expect(result.detail).toContain('背景処理');
    expect(result.detail).toContain('2 本');
    expect(result.detail).toContain('manager_stop');
    expect(s.fake.sends).toHaveLength(0);
    expect(s.fake.stops).toHaveLength(0);
    expect(s.fake.resumes).toHaveLength(0);
    await s.pool.stop();
  });

  it('⚠️ 欄の無い古い runner（状態が読めない）も畳まず・流さず、「分からない」と言って断る（#5763）', async () => {
    const s = await setup();
    s.rotate();
    s.fake.behavior.background = 'unreadable';

    const result = await s.pool.send('mgr-stale', '続きを');

    expect(result.outcome).toBe('held');
    expect(result.detail).toContain('分からない');
    expect(s.fake.sends).toHaveLength(0);
    expect(s.fake.stops).toHaveLength(0);
    expect(s.fake.resumes).toHaveLength(0);
    await s.pool.stop();
  });

  it('⚠️ runner が確認待ちを抱えていれば断る（detail に確認待ちがあると書く）', async () => {
    const s = await setup();
    s.rotate();
    s.fake.behavior.waiting = [
      {
        requestId: 'req-1',
        summary: 'Bash を許可するか',
        kind: 'permission',
        askedAt: '2026-10-05T01:00:00.000Z',
      },
    ];

    const result = await s.pool.send('mgr-stale', '続きを');

    expect(result.outcome).toBe('held');
    expect(result.detail).toContain('確認待ち');
    expect(s.fake.stops).toHaveLength(0);
    expect(s.fake.sends).toHaveLength(0);
    await s.pool.stop();
  });

  it('⚠️ sessionId が無く会話を引き継げない done は、畳まずに断る（黙って会話を切らない）', async () => {
    const stores = createMemoryStores();
    const fake = staleRunner();
    const registry = createRunnerRegistry([fake.runner]);
    const active = { tokenId: 'tok-a', generation: 59 };
    const pool = createManagerPool({
      stores,
      post: () => undefined,
      runners: registry,
      profile: createProfileService({ stores, runners: registry }),
      tokenIdentity: () => ({ ...active }),
    });
    const started = await pool.start({ request: '調べて', cwd: '/work/project' });
    fake.push({
      type: 'report',
      managerId: started.managerId,
      text: '終わった',
      status: 'done',
    } as RunnerEvent);
    await settle();
    active.tokenId = 'tok-b';
    active.generation = 60;

    const result = await pool.send(started.managerId, '続きを');

    expect(result.outcome).toBe('held');
    expect(result.detail).toContain('sessionId');
    expect(fake.stops).toHaveLength(0);
    expect(fake.sends).toHaveLength(0);
    await pool.stop();
  });

  it('畳めたと確かめられなければ resume しない（二重のセッションを作らない）', async () => {
    const s = await setup();
    s.rotate();
    s.fake.behavior.stopIgnored = true;

    const result = await s.pool.send('mgr-stale', '続きを');

    expect(s.fake.stops).toEqual(['mgr-stale']);
    expect(s.fake.resumes).toHaveLength(0);
    expect(s.fake.sends).toHaveLength(0);
    expect(result.outcome).toBe('held');
    expect(result.detail).toContain('畳めた');
    await s.pool.stop();
  });

  it('manager_list の世代の ⚠ は、runner が最後に見た背景処理の本数を添える', async () => {
    const s = await setup();
    s.rotate();
    const summary = await summaryOf(s.pool);
    expect(summary.liveBackgroundTasks).toBeUndefined();
    await s.pool.stop();
  });
});

describe('CLI が背景処理の完了で自分から起こしたターンの間は、done でも畳まない（#6918）', () => {
  it('⭐ runner が cliTurnOpen を返していれば、畳まず・流さず、伝言を預かる（そのターンか完了の知らせを失わない）', async () => {
    const s = await setup();
    s.rotate();
    s.fake.behavior.cliTurnOpen = true;

    const result = await s.pool.send('mgr-stale', '続きを');

    expect(result.outcome).toBe('held');
    expect(result.detail).toContain('CLI が背景処理の完了で自分から起こしたターンが走っている');
    expect(s.fake.stops).toHaveLength(0);
    expect(s.fake.sends).toHaveLength(0);
    expect(s.fake.resumes).toHaveLength(0);
    await s.pool.stop();
  });

  it('⭐ 背景処理と重なっていれば、理由は2つになり、「背景処理だけ」の畳み（待ちの上限・鍵の回転）の対象から外れる', async () => {
    const s = await setup();
    s.rotate();
    s.fake.behavior.background = 1;
    s.fake.behavior.cliTurnOpen = true;

    const result = await s.pool.send('mgr-stale', '続きを');

    expect(result.outcome).toBe('held');
    expect(result.detail).toContain('背景処理');
    expect(result.detail).toContain('CLI が背景処理の完了で自分から起こしたターンが走っている');
    expect(s.fake.stops).toHaveLength(0);
    await s.pool.stop();
  });

  it('cliTurnOpen が false なら今までどおり畳んで新しい鍵で起こし直す', async () => {
    const s = await setup();
    s.rotate();
    s.fake.behavior.cliTurnOpen = false;

    const result = await s.pool.send('mgr-stale', '続きを');

    expect(result.outcome).toBe('delivered');
    expect(s.fake.stops).toEqual(['mgr-stale']);
    expect(s.fake.resumes).toHaveLength(1);
    await s.pool.stop();
  });

  it('欄の無い古い runner（cliTurnOpen が undefined）は今までどおり畳む（断る側へ倒すと古い runner の委譲へ送れなくなる）', async () => {
    const s = await setup();
    s.rotate();

    const result = await s.pool.send('mgr-stale', '続きを');

    expect(result.outcome).toBe('delivered');
    expect(s.fake.stops).toEqual(['mgr-stale']);
    await s.pool.stop();
  });

  it('cliTurnOpen は真偽値だけを受ける（欄の無い応答も読める）', () => {
    const base = {
      managerId: 'mgr-x',
      status: 'done',
      cwd: '/w',
      request: 'r',
      waiting: [],
      liveBackgroundTasks: 0,
    };
    expect(runnerManagerStateSchema.safeParse({ ...base, cliTurnOpen: true }).success).toBe(true);
    expect(runnerManagerStateSchema.safeParse(base).success).toBe(true);
    expect(runnerManagerStateSchema.safeParse({ ...base, cliTurnOpen: 'yes' }).success).toBe(false);
  });
});

describe('畳めない理由が残っていても、古い鍵が ready なら旧セッションへ届ける（#4441）', () => {
  const waitingOne: RunnerManagerState['waiting'] = [
    {
      requestId: 'req-1',
      summary: 'Bash を許可するか',
      kind: 'permission',
      askedAt: '2026-10-05T01:00:00.000Z',
    },
  ];

  it('⭐ 世代が食い違い・背景処理 1 本・古い鍵が ready: 旧セッションへ届け、畳まず、detail と日誌に残す', async () => {
    const asked: string[] = [];
    const s = await setup({
      tokenAvailability: async (tokenId) => {
        asked.push(tokenId);
        return 'ready';
      },
    });
    s.rotate();
    s.fake.behavior.background = 1;

    const result = await s.pool.send('mgr-stale', '続きを');

    expect(result.outcome).toBe('delivered');
    expect(asked).toEqual(['tok-a']);
    expect(s.fake.sends).toEqual([{ managerId: 'mgr-stale', text: '続きを' }]);
    expect(s.fake.stops).toHaveLength(0);
    expect(s.fake.resumes).toHaveLength(0);
    expect(result.detail).toContain('古い鍵（世代 59）のまま旧セッションへ届けた');
    expect(result.detail).toContain('背景処理が 1 本');
    expect(result.detail).toContain('新しい鍵で起こし直していない');
    expect(result.detail).toContain('ready');
    const decisions = (await s.stores.journal.list({ types: ['decision'] })).filter((e) =>
      JSON.stringify(e).includes('旧セッションへ届ける'),
    );
    expect(decisions).toHaveLength(1);
    expect(JSON.stringify(decisions[0])).toContain('mgr-stale');
    await s.pool.stop();
  });

  it('確認待ちが理由のときも、古い鍵が ready なら旧セッションへ届ける', async () => {
    const s = await setup({ tokenAvailability: async () => 'ready' });
    s.rotate();
    s.fake.behavior.waiting = waitingOne;

    const result = await s.pool.send('mgr-stale', '続きを');

    expect(result.outcome).toBe('delivered');
    expect(result.detail).toContain('確認待ちが 1 件');
    expect(s.fake.sends).toHaveLength(1);
    expect(s.fake.stops).toHaveLength(0);
    await s.pool.stop();
  });

  it.each(['cooling', 'disabled', 'invalidated', undefined] as const)(
    '⚠️ 古い鍵が %s なら送らず・畳まず、伝言を預かる（held）',
    async (state) => {
      const s = await setup({ tokenAvailability: async () => state });
      s.rotate();
      s.fake.behavior.background = 1;

      const result = await s.pool.send('mgr-stale', '続きを');

      expect(result.outcome).toBe('held');
      expect(s.fake.sends).toHaveLength(0);
      expect(s.fake.stops).toHaveLength(0);
      await s.pool.stop();
    },
  );

  it('断るときは、抱えている古い鍵がいまどうかを本文で言い、届けずに断ったことを日誌に残す（#4441 の段2の判断材料）', async () => {
    const s = await setup({ tokenAvailability: async () => 'cooling' });
    s.rotate();
    s.fake.behavior.background = 1;

    const result = await s.pool.send('mgr-stale', '続きを');

    expect(result.outcome).toBe('held');
    expect(result.detail).toContain('抱えている古い鍵（tok-a）はいま冷却中');
    expect(result.detail).toContain('畳んでいないし、送ってもいない');
    const decisions = (await s.stores.journal.list({ types: ['decision'] })).filter((e) =>
      JSON.stringify(e).includes('届けずに断った'),
    );
    expect(decisions).toHaveLength(1);
    expect(JSON.stringify(decisions[0])).toContain('鍵の状態=いま冷却中');
    expect(JSON.stringify(decisions[0])).toContain('背景処理が 1 本');
    await s.pool.stop();
  });

  it('鍵の状態を聞けない構成で断るときは、鍵については何も言わず、日誌には聞いていないと残す', async () => {
    const s = await setup();
    s.rotate();
    s.fake.behavior.background = 1;

    const result = await s.pool.send('mgr-stale', '続きを');

    expect(result.outcome).toBe('held');
    expect(result.detail).not.toContain('抱えている古い鍵');
    const decisions = (await s.stores.journal.list({ types: ['decision'] })).filter((e) =>
      JSON.stringify(e).includes('届けずに断った'),
    );
    expect(decisions).toHaveLength(1);
    expect(JSON.stringify(decisions[0])).toContain('鍵の状態=（聞いていない）');
    await s.pool.stop();
  });

  it('⚠️ 注入口を渡さなければ送らず・畳まず、伝言を預かる（held）', async () => {
    const s = await setup();
    s.rotate();
    s.fake.behavior.background = 1;

    const result = await s.pool.send('mgr-stale', '続きを');

    expect(result.outcome).toBe('held');
    expect(s.fake.sends).toHaveLength(0);
    expect(s.fake.stops).toHaveLength(0);
    await s.pool.stop();
  });

  it('⚠️ 注入口が投げたら送らず・畳まず、伝言を預かる（held）', async () => {
    const s = await setup({
      tokenAvailability: async () => {
        throw new Error('プールを読めない');
      },
    });
    s.rotate();
    s.fake.behavior.background = 1;

    const result = await s.pool.send('mgr-stale', '続きを');

    expect(result.outcome).toBe('held');
    expect(s.fake.sends).toHaveLength(0);
    expect(s.fake.stops).toHaveLength(0);
    await s.pool.stop();
  });

  it('⚠️ 畳めない理由が背景処理でなく sessionId 無しでも混じれば、ready でも届けず預かる（絞った範囲）', async () => {
    const stores = createMemoryStores();
    const fake = staleRunner();
    const registry = createRunnerRegistry([fake.runner]);
    const active = { tokenId: 'tok-a', generation: 59 };
    const pool = createManagerPool({
      stores,
      post: () => undefined,
      runners: registry,
      profile: createProfileService({ stores, runners: registry }),
      tokenIdentity: () => ({ ...active }),
      tokenAvailability: async () => 'ready',
    });
    const started = await pool.start({ request: '調べて', cwd: '/work/project' });
    fake.push({
      type: 'report',
      managerId: started.managerId,
      text: '終わった',
      status: 'done',
    } as RunnerEvent);
    await settle();
    active.tokenId = 'tok-b';
    active.generation = 60;
    fake.behavior.background = 1;

    const result = await pool.send(started.managerId, '続きを');

    expect(result.outcome).toBe('held');
    expect(fake.sends).toHaveLength(0);
    expect(fake.stops).toHaveLength(0);
    await pool.stop();
  });
});

describe('版が混ざる窓: runner と daemon は別々にデプロイされる', () => {
  const base = {
    managerId: 'm',
    status: 'done',
    cwd: '/w',
    request: 'r',
    waiting: [],
  };

  it('欄の無い応答は、スキーマが落とす（0 本とも「分からない」とも読まない。#5763）', () => {
    const parsed = runnerManagerStateSchema.safeParse(base);
    expect(parsed.success).toBe(false);
    expect(parsed.error?.issues.map((issue) => issue.path.join('.'))).toEqual([
      'liveBackgroundTasks',
    ]);
  });

  it('新しい daemon は、欄付きの応答を読める', () => {
    expect(
      runnerManagerStateSchema.parse({ ...base, liveBackgroundTasks: 3 }).liveBackgroundTasks,
    ).toBe(3);
  });

  it('古い daemon（欄を知らない schema）は、欄付きの応答を落とさず読める（未知の欄は捨てる）', () => {
    const legacy = runnerManagerStateSchema.pick({
      managerId: true,
      status: true,
      cwd: true,
      request: true,
      waiting: true,
      sessionId: true,
    });
    const parsed = legacy.safeParse({ ...base, liveBackgroundTasks: 3 });
    expect(parsed.success).toBe(true);
  });

  it('負数・小数は欄として受け付けない', () => {
    expect(runnerManagerStateSchema.safeParse({ ...base, liveBackgroundTasks: -1 }).success).toBe(
      false,
    );
    expect(runnerManagerStateSchema.safeParse({ ...base, liveBackgroundTasks: 1.5 }).success).toBe(
      false,
    );
  });
});
