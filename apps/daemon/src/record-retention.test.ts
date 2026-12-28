import {
  createManagerPool,
  createMemoryStores,
  createRunnerRegistry,
  fakeRunnerClient,
  type Job,
  type JournalEntry,
  type RunnerEvent,
  type RunnerManagerState,
  type SessionFootprint,
  type SessionPresence,
  type SessionTranscriptTail,
  type Stores,
} from '@alteroid/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  runJournalRetentionOnce,
  startJournalRetentionPolling,
} from './journal-retention-poller.js';
import type { RecordRetentionSettings } from './record-retention.js';

type RetentionRow = Extract<JournalEntry, { type: 'journal_retention' }>;

const NOW = new Date('2026-12-17T00:00:00.000Z');
const DAY_MS = 24 * 60 * 60_000;
const ago = (days: number, hours = 0): Date =>
  new Date(NOW.getTime() - days * DAY_MS - hours * 60 * 60_000);
const DAYS = { metrics: 30, system_events: 30, tool_use: 14 } as const;
const PROJECT = 'proj-1';

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
  vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function job(id: string, over: Partial<Job> = {}): Job {
  return {
    id,
    createdAt: ago(30).toISOString(),
    updatedAt: ago(20).toISOString(),
    status: 'done',
    summary: '調べ物',
    sessionId: `sess-${id}`,
    projectKey: PROJECT,
    ...over,
  };
}

/** 偽の預け先が持つ、(projectKey, sessionId) ごとの行数・大きさ・索引の時刻。 */
type FakeSession = SessionFootprint & SessionPresence;

/** メモリの生ログの預け先。(projectKey, sessionId) ごとの行数・大きさ・索引の時刻だけを持つ。 */
function fakeTail(initial: FakeSession[]) {
  const rows = new Map(initial.map((fp) => [`${fp.projectKey}/${fp.sessionId}`, { ...fp }]));
  const purged: string[] = [];
  const control = {
    failOn: undefined as string | undefined,
    failMeasureOn: new Set<string>(),
    presenceKeys: [] as string[][],
    failPresence: false,
    measured: [] as string[],
  };
  const tail = {
    async readTail() {
      return null;
    },
    async measureSize() {
      return null;
    },
    async sessionPresence(keys: readonly { projectKey: string; sessionId: string }[]) {
      control.presenceKeys.push(keys.map((key) => key.sessionId));
      if (control.failPresence) {
        throw new Error('PostgreSQL の問い合わせが 30000ms 以内に返らなかった');
      }
      return keys.flatMap((key) => {
        const fp = rows.get(`${key.projectKey}/${key.sessionId}`);
        return fp === undefined || fp.rows === 0
          ? []
          : [{ projectKey: fp.projectKey, sessionId: fp.sessionId, updatedAt: fp.updatedAt }];
      });
    },
    async sessionFootprint(key: { projectKey: string; sessionId: string }) {
      control.measured.push(key.sessionId);
      if (control.failMeasureOn.has(key.sessionId)) {
        throw new Error('PostgreSQL の問い合わせが 30000ms 以内に返らなかった');
      }
      const fp = rows.get(`${key.projectKey}/${key.sessionId}`);
      return { rows: fp?.rows ?? 0, bytes: fp?.bytes ?? 0 };
    },
    async purgeSession(key: { projectKey: string; sessionId: string }) {
      const id = `${key.projectKey}/${key.sessionId}`;
      if (control.failOn === key.sessionId) throw new Error('消している途中で落ちた');
      const fp = rows.get(id);
      rows.delete(id);
      purged.push(key.sessionId);
      return { rows: fp?.rows ?? 0, sessions: fp === undefined ? 0 : 1 };
    },
  } as unknown as SessionTranscriptTail;
  return { tail, rows, purged, control };
}

function footprint(sessionId: string, updatedAt: Date, rows = 3, bytes = 3000): FakeSession {
  return { projectKey: PROJECT, sessionId, rows, bytes, updatedAt: updatedAt.toISOString() };
}

function setup(footprints: FakeSession[] = [], over: Partial<RecordRetentionSettings> = {}) {
  const stores = createMemoryStores();
  const managers = createManagerPool({
    stores,
    post: () => {},
    runners: createRunnerRegistry(),
    now: () => NOW.getTime(),
  });
  const tailState = fakeTail(footprints);
  const ports = {
    stores: { ...stores, sessionTranscriptTail: tailState.tail } as Stores,
    managers,
  };
  const settings: RecordRetentionSettings = {
    ports,
    days: { archive: 7, sessionEntries: 14 },
    ...over,
  };
  const run = (mode: 'on' | 'dry' = 'on', extra: { timeBudgetMs?: number } = {}) =>
    runJournalRetentionOnce({
      journal: stores.journal,
      mode,
      days: DAYS,
      maxRows: 1000,
      now: () => NOW,
      sleep: async () => undefined,
      batchPauseMs: 0,
      records: settings,
      ...extra,
    });
  return { stores, managers, settings, run, ...tailState };
}

async function putArchive(stores: Stores, sessionId: string, at: Date, body = 'x'.repeat(200)) {
  vi.setSystemTime(at);
  const written = await stores.archive.archive(sessionId, `${body}${at.getTime()}`);
  vi.setSystemTime(NOW);
  return written.id;
}

async function isBodyKept(stores: Stores, id: string): Promise<boolean> {
  return (await stores.archive.read(id)).kind === 'body';
}

async function rowsOf(stores: Stores): Promise<RetentionRow[]> {
  const rows = await stores.journal.list({ types: ['journal_retention'], order: 'asc' });
  return rows.filter((row): row is RetentionRow => row.type === 'journal_retention');
}

describe('archive — 委譲の退避と、クローンの退避', () => {
  it('終端の委譲で job.updatedAt が7日より前の退避と、最新の行が7日より前のクローンの退避は本文が空になる', async () => {
    const { stores, run } = setup();
    await stores.jobs.putJob(job('mgr-old', { updatedAt: ago(8).toISOString() }));
    await stores.jobs.putJob(
      job('mgr-failed', { status: 'failed', updatedAt: ago(9).toISOString() }),
    );
    await stores.jobs.putJob(
      job('mgr-stopped', { status: 'stopped', updatedAt: ago(9).toISOString() }),
    );
    const delegated = await putArchive(stores, 'mgr-old', ago(8));
    const failed = await putArchive(stores, 'mgr-failed', ago(8));
    const stopped = await putArchive(stores, 'mgr-stopped', ago(8));
    const cloneOld = await putArchive(stores, 'old-clone-session', ago(9));
    const cloneFixed = await putArchive(stores, 'clone', ago(10));

    const { entry } = await run();

    for (const id of [delegated, failed, stopped, cloneOld, cloneFixed]) {
      expect((await stores.archive.read(id)).kind).toBe('removed');
    }
    const archive = entry.records?.archive;
    expect(archive?.target.count).toBe(5);
    expect(archive?.deleted.count).toBe(5);
    expect(archive?.deleted.bytes).toBeGreaterThan(0);
    expect(archive?.excluded).toEqual({});
    // 行そのものは残る（本文だけを空にする）
    expect((await stores.archive.list()).map((row) => row.id)).toHaveLength(5);
  });

  it('消してはいけない退避は残り、除外の理由ごとの件数が done に載る', async () => {
    const { stores, run } = setup();
    const old = ago(20).toISOString();
    await stores.jobs.putJob(job('mgr-running', { status: 'running', updatedAt: old }));
    await stores.jobs.putJob(job('mgr-waiting', { status: 'waiting_human', updatedAt: old }));
    await stores.jobs.putJob(job('mgr-lost', { status: 'lost', updatedAt: old }));
    await stores.jobs.putJob(job('mgr-bg', { awaitingBackgroundSince: old, updatedAt: old }));
    await stores.jobs.putJob(
      job('mgr-held', {
        heldMessages: [{ text: 'x', heldAt: old, reason: 'declined' }],
        updatedAt: old,
      }),
    );
    await stores.jobs.putJob(job('mgr-usage', { usageStoppedAt: old, updatedAt: old }));
    await stores.jobs.putJob(job('mgr-young', { updatedAt: ago(3).toISOString() }));
    const kept: Record<string, string> = {};
    for (const id of [
      'mgr-running',
      'mgr-waiting',
      'mgr-lost',
      'mgr-bg',
      'mgr-held',
      'mgr-usage',
      'mgr-young',
    ]) {
      kept[id] = await putArchive(stores, id, ago(20));
    }
    // 今のクローンのセッション（行が古くても）
    await stores.sessions.setCloneSessionId('current-clone');
    kept.current = await putArchive(stores, 'current-clone', ago(30));
    // 24時間以内に動きがあるクローンのセッション（古い行を持っていても）
    await putArchive(stores, 'busy-clone', ago(30));
    kept.busyRecent = await putArchive(stores, 'busy-clone', ago(0, 3));
    // まだ7日に達していないクローンのセッション
    kept.fiveDays = await putArchive(stores, 'five-day-clone', ago(5));
    // 墓標
    kept.grave = await putArchive(stores, 'grave-clone', ago(20));
    await stores.sessions.addTranscriptGrave({ archiveId: kept.grave });

    const { entry } = await run();

    for (const [name, id] of Object.entries(kept)) {
      expect(await isBodyKept(stores, id), name).toBe(true);
    }
    const archive = entry.records?.archive;
    expect(archive?.deleted.count).toBe(0);
    expect(archive?.target.count).toBe(0);
    expect(archive?.excluded).toEqual({
      running: 1,
      waiting_human: 1,
      lost: 1,
      awaiting_background: 1,
      held_messages: 1,
      usage_stopped: 1,
      not_old_enough: 2,
      clone_session: 1,
      // busy-clone の古い行と新しい行はどちらも、そのセッションの最新の行が新しいので守られる
      recent_activity: 2,
      grave: 1,
    });
  });

  // 元の題名は「guardArchiveRemoval が拒む行（走行中の委譲が持つ行）は消さず guard_denied と数える」で、拒否をそのまま「消さない」として縛っていた。
  // 期待値を反転した経緯: `restore()` は話しかけられるだけの `done` も像へ載せるので、像があること（＝ guard の拒否）は走っていることを言わない。
  // 本番（2026-12-27T20:05Z の走行）では、それで委譲の退避 1,112 行が 7 日を過ぎても消えず、除外も全部 `guard_denied` に潰れていた。
  // いまは拒否で持ち主を引き、守るかは持ち主の状態で決める。持ち主が終端で古く attached でもなければ消す（守る側の歯は下の「像のある委譲の退避」）
  it('guardArchiveRemoval が拒む行でも、持ち主が終端で古く何も保留していなければ消す（guard_denied に数えない）', async () => {
    const { stores, managers, settings } = setup();
    await stores.jobs.putJob(job('mgr-owner', { updatedAt: ago(20).toISOString() }));
    const owned = await putArchive(stores, 'mgr-owner', ago(20));
    const guarded = {
      ...settings,
      ports: {
        ...settings.ports,
        managers: {
          runningManagerOwning: (id: string) => (id === owned ? 'mgr-owner' : undefined),
          runningManagerPinning: () => undefined,
          retentionCheckOf: managers.retentionCheckOf.bind(managers),
          markSessionPurged: managers.markSessionPurged.bind(managers),
        } satisfies RecordRetentionSettings['ports']['managers'],
      },
    };

    const { entry } = await runJournalRetentionOnce({
      journal: stores.journal,
      mode: 'on',
      days: DAYS,
      maxRows: 1000,
      now: () => NOW,
      records: guarded,
    });

    expect(await isBodyKept(stores, owned)).toBe(false);
    expect(entry.records?.archive.deleted.count).toBe(1);
    expect(entry.records?.archive.excluded).toEqual({});
  });

  it('既に本文を空にした行は数えない', async () => {
    const { stores, run } = setup();
    await stores.jobs.putJob(job('mgr-old', { updatedAt: ago(20).toISOString() }));
    const done = await putArchive(stores, 'mgr-old', ago(20));
    await stores.archive.remove(done);

    const { entry } = await run();

    expect(entry.records?.archive.target.count).toBe(0);
    expect(entry.records?.archive.excluded).toEqual({});
  });

  it('1回の行数の上限を越える分は deferred に数え、翌日に続きから消す', async () => {
    const { stores, settings } = setup();
    const limited = { ...settings, maxArchiveRows: 2 };
    for (let i = 0; i < 5; i += 1) await putArchive(stores, `clone-${i}`, ago(20 - i));

    const first = await runJournalRetentionOnce({
      journal: stores.journal,
      mode: 'on',
      days: DAYS,
      maxRows: 1000,
      now: () => NOW,
      records: limited,
    });
    expect(first.entry.records?.archive.deleted.count).toBe(2);
    expect(first.entry.records?.archive.deferred).toBe(3);
    expect(first.entry.stoppedBy).toBe('max_rows');

    const second = await runJournalRetentionOnce({
      journal: stores.journal,
      mode: 'on',
      days: DAYS,
      maxRows: 1000,
      now: () => NOW,
      records: limited,
    });
    expect(second.entry.records?.archive.deleted.count).toBe(2);
    expect(second.entry.records?.archive.deferred).toBe(1);
    const remaining = (await stores.archive.list()).filter((row) => row.removedAt === undefined);
    expect(remaining).toHaveLength(1);
  });

  it('消す途中で投げられても、そこまでの件数を done に残し、翌日に続きから消す', async () => {
    const { stores, settings } = setup();
    const ids: string[] = [];
    for (let i = 0; i < 4; i += 1) ids.push(await putArchive(stores, `clone-${i}`, ago(20 - i)));
    const realRemove = stores.archive.remove.bind(stores.archive);
    let calls = 0;
    stores.archive.remove = async (id) => {
      calls += 1;
      if (calls === 3) throw new Error('退避の置き場が落ちた');
      return realRemove(id);
    };

    const first = await runJournalRetentionOnce({
      journal: stores.journal,
      mode: 'on',
      days: DAYS,
      maxRows: 1000,
      now: () => NOW,
      records: settings,
    });

    expect(first.entry.error).toContain('退避の置き場が落ちた');
    expect(first.entry.records?.archive.deleted.count).toBe(2);
    stores.archive.remove = realRemove;

    const second = await runJournalRetentionOnce({
      journal: stores.journal,
      mode: 'on',
      days: DAYS,
      maxRows: 1000,
      now: () => NOW,
      records: settings,
    });
    expect(second.entry.error).toBeUndefined();
    expect(second.entry.records?.archive.deleted.count).toBe(2);
    for (const id of ids) expect((await stores.archive.read(id)).kind).toBe('removed');
  });
});

// 偽の持ち主（スタブの `runningManagerOwning`）では測れない形を、本物の ManagerPool の `restore()` で作る:
// 像へ載るのは走っている委譲だけではなく、話しかけられるだけの `done` も載る（`restore()` は resume するかを決める前に像を載せる。#3611 から）。
describe('archive — 像のある委譲の退避（本物の ManagerPool を restore() させる）', () => {
  const RUNNER = 'runner-primary';

  function livingRunner(alive: readonly RunnerManagerState[]) {
    let emit: ((event: RunnerEvent) => void) | null = null;
    const runner = fakeRunnerClient({
      runnerId: RUNNER,
      async connect(onEvent) {
        emit = onEvent;
      },
      async list() {
        return [...alive];
      },
      async setProfile() {
        return { ok: true as const };
      },
    });
    return { runner, emit: (event: RunnerEvent) => emit?.(event) };
  }

  function living(id: string): RunnerManagerState {
    return {
      liveBackgroundTasks: 0,
      managerId: id,
      status: 'running',
      cwd: '/work/project',
      request: '調べて',
      waiting: [],
      sessionId: `sess-${id}`,
    };
  }

  it('拾い直した done の像の退避は 7 日を過ぎたら消え、running・attached・7 日以内の像の退避は消えない。除外は理由ごとに数える', async () => {
    const stores = createMemoryStores();
    // 拾い直しと report は 10 日前に起きた（その時刻で `updatedAt` が書かれる）。保持の走行は今
    let clock = ago(10).getTime();
    const tenDaysAgo = ago(10).toISOString();
    const ids = ['mgr-done', 'mgr-running', 'mgr-attached-done', 'mgr-done-young'] as const;
    const archived: Record<string, string> = {};
    for (const id of ids) archived[id] = await putArchive(stores, id, ago(10));
    const delegated = (id: string, over: Partial<Job>): Job =>
      job(id, {
        runnerId: RUNNER,
        cwd: '/work/project',
        request: '調べて',
        archiveIds: [archived[id]!],
        updatedAt: tenDaysAgo,
        ...over,
      });
    // runner にセッションが無い done（話しかけられたら resume する）
    await stores.jobs.putJob(delegated('mgr-done', {}));
    // runner で走っている
    await stores.jobs.putJob(delegated('mgr-running', { status: 'running' }));
    // runner で走っていて、拾い直した後に report で done になる（セッションは閉じていない）
    await stores.jobs.putJob(delegated('mgr-attached-done', { status: 'running' }));
    // runner にセッションが無い done で、まだ 7 日に達していない
    await stores.jobs.putJob(delegated('mgr-done-young', { updatedAt: ago(3).toISOString() }));
    const fake = livingRunner([living('mgr-running'), living('mgr-attached-done')]);
    const pool = createManagerPool({
      stores,
      post: () => {},
      runners: createRunnerRegistry([fake.runner]),
      now: () => clock,
    });
    await pool.restore();
    fake.emit({ type: 'report', managerId: 'mgr-attached-done', text: '終わった', status: 'done' });
    await vi.waitFor(async () => {
      expect((await stores.jobs.getJob('mgr-attached-done'))?.status).toBe('done');
    });
    // 前提: 4行とも guard が拒む行（像のある委譲が持つ行）である。直す前の形なら4行とも guard_denied に潰れていた
    for (const id of ids) expect(pool.runningManagerOwning(archived[id]!), id).toBe(id);
    expect((await stores.jobs.getJob('mgr-done'))?.status).toBe('done');
    expect((await stores.jobs.getJob('mgr-running'))?.status).toBe('running');

    clock = NOW.getTime();
    const { entry } = await runJournalRetentionOnce({
      journal: stores.journal,
      mode: 'on',
      days: DAYS,
      maxRows: 1000,
      now: () => NOW,
      records: {
        ports: {
          stores: { ...stores, sessionTranscriptTail: fakeTail([]).tail } as Stores,
          managers: pool,
        },
        days: { archive: 7, sessionEntries: 14 },
      },
    });

    expect((await stores.archive.read(archived['mgr-done']!)).kind).toBe('removed');
    for (const id of ['mgr-running', 'mgr-attached-done', 'mgr-done-young'] as const) {
      expect(await isBodyKept(stores, archived[id]!), id).toBe(true);
    }
    const archive = entry.records?.archive;
    expect(archive?.deleted.count).toBe(1);
    expect(archive?.excluded).toEqual({ running: 1, live_session: 1, not_old_enough: 1 });
    // 消した後も、done の委譲へは続きを送れる見込みが残る: 台帳の状態も生ログの印も動かしていない
    const done = await stores.jobs.getJob('mgr-done');
    expect(done?.status).toBe('done');
    expect(done?.sessionPurgedAt).toBeUndefined();
  });
});

describe('session_entries — 委譲の生ログ', () => {
  it('終端で job.updatedAt と sessions.updated_at の両方が14日より前なら、印を立ててから消す', async () => {
    const { stores, rows, purged, run } = setup([
      footprint('sess-mgr-a', ago(20)),
      footprint('sess-mgr-b', ago(20)),
    ]);
    await stores.jobs.putJob(job('mgr-a'));
    await stores.jobs.putJob(job('mgr-b', { status: 'failed' }));

    const { entry } = await run();

    expect(purged.sort()).toEqual(['sess-mgr-a', 'sess-mgr-b']);
    expect(rows.size).toBe(0);
    expect((await stores.jobs.getJob('mgr-a'))?.sessionPurgedAt).toBe(NOW.toISOString());
    expect((await stores.jobs.getJob('mgr-a'))?.status).toBe('done');
    const session = entry.records?.sessionEntries;
    expect(session?.target).toEqual({ count: 2, rows: 6, bytes: 6000 });
    expect(session?.deleted).toEqual({ count: 2, rows: 6, bytes: 6000 });
    expect(session?.items.map((item) => item.id).sort()).toEqual(['mgr-a', 'mgr-b']);
    expect(session?.deferred).toBe(0);
  });

  it('plan（消す前）には対象の id・行数・大きさが載り、done には消した件数と大きさが載る', async () => {
    const { stores, run } = setup([footprint('sess-mgr-a', ago(20), 5, 123)]);
    await stores.jobs.putJob(job('mgr-a'));

    await run();

    const [plan, done] = await rowsOf(stores);
    expect(plan?.phase).toBe('plan');
    expect(plan?.records?.sessionEntries.items).toEqual([
      { id: 'mgr-a', sessionId: 'sess-mgr-a', rows: 5, bytes: 123 },
    ]);
    expect(plan?.records?.sessionEntries.deleted).toEqual({ count: 0, rows: 0, bytes: 0 });
    expect(done?.phase).toBe('done');
    expect(done?.records?.sessionEntries.deleted).toEqual({ count: 1, rows: 5, bytes: 123 });
  });

  it('消してはいけない委譲の生ログは残り、除外の理由ごとの件数が載る', async () => {
    const old = ago(20).toISOString();
    const fp = (sid: string, at: Date = ago(20)) => footprint(sid, at);
    const { stores, rows, purged, run } = setup([
      fp('sess-mgr-running'),
      fp('sess-mgr-waiting'),
      fp('sess-mgr-lost'),
      fp('sess-mgr-bg'),
      fp('sess-mgr-held'),
      fp('sess-mgr-usage'),
      fp('sess-mgr-young-job'),
      fp('sess-mgr-young-index', ago(3)),
      fp('current-clone'),
      fp('sess-mgr-grave'),
      fp('sess-mgr-shared'),
    ]);
    await stores.jobs.putJob(job('mgr-running', { status: 'running' }));
    await stores.jobs.putJob(job('mgr-waiting', { status: 'waiting_human' }));
    await stores.jobs.putJob(job('mgr-lost', { status: 'lost' }));
    await stores.jobs.putJob(job('mgr-bg', { awaitingBackgroundSince: old }));
    await stores.jobs.putJob(
      job('mgr-held', { heldMessages: [{ text: 'x', heldAt: old, reason: 'declined' }] }),
    );
    await stores.jobs.putJob(job('mgr-usage', { usageStoppedAt: old }));
    await stores.jobs.putJob(job('mgr-young-job', { updatedAt: ago(3).toISOString() }));
    // job は古いが、生ログの索引（sessions.updated_at）が新しい
    await stores.jobs.putJob(job('mgr-young-index'));
    // 今のクローンのセッション（(projectKey, sessionId) の組が一致）
    await stores.sessions.setProjectKey(PROJECT);
    await stores.sessions.setCloneSessionId('current-clone');
    await stores.jobs.putJob(job('mgr-clone', { sessionId: 'current-clone' }));
    await stores.sessions.addLostSessionGrave({ projectKey: PROJECT, sessionId: 'sess-mgr-grave' });
    await stores.jobs.putJob(job('mgr-grave'));
    // 同じ鍵を持つ別の委譲が走行中なら、片方が終わっていても消さない
    await stores.jobs.putJob(job('mgr-shared', { sessionId: 'sess-mgr-shared' }));
    await stores.jobs.putJob(
      job('mgr-shared-running', { sessionId: 'sess-mgr-shared', status: 'running' }),
    );
    // 鍵が無い委譲は対象外
    await stores.jobs.putJob(job('mgr-nokey', { sessionId: undefined }));

    const { entry } = await run();

    expect(purged).toEqual([]);
    expect(rows.size).toBe(11);
    const session = entry.records?.sessionEntries;
    expect(session?.deleted.count).toBe(0);
    expect(session?.excluded).toEqual({
      running: 2,
      waiting_human: 1,
      lost: 1,
      awaiting_background: 1,
      held_messages: 1,
      usage_stopped: 1,
      not_old_enough: 2,
      clone_session: 1,
      grave: 1,
      shared_session: 1,
      no_session_key: 1,
    });
    // 印も立っていない
    for (const id of ['mgr-held', 'mgr-lost', 'mgr-young-index']) {
      expect((await stores.jobs.getJob(id))?.sessionPurgedAt).toBeUndefined();
    }
  });

  it('消す前に除外条件が変わった委譲は、印を立てず消さない（計画の後の再確認）', async () => {
    const { stores, managers, settings, rows, purged } = setup([footprint('sess-mgr-a', ago(20))]);
    await stores.jobs.putJob(job('mgr-a'));
    // plan の後・消す前に、預かった伝言が付いた
    const flipping = {
      ...settings,
      ports: {
        ...settings.ports,
        managers: {
          runningManagerOwning: () => undefined,
          runningManagerPinning: () => undefined,
          retentionCheckOf: managers.retentionCheckOf.bind(managers),
          markSessionPurged: async () => ({ kind: 'excluded', reason: 'held_messages' }) as const,
        },
      },
    };

    const { entry } = await runJournalRetentionOnce({
      journal: stores.journal,
      mode: 'on',
      days: DAYS,
      maxRows: 1000,
      now: () => NOW,
      records: flipping,
    });

    expect(purged).toEqual([]);
    expect(rows.size).toBe(1);
    expect(entry.records?.sessionEntries.deleted.count).toBe(0);
    expect(entry.records?.sessionEntries.excluded).toEqual({ changed_since_plan: 1 });
  });

  it('消す途中で落ちたら印だけ残り、翌日は日数に関係なく続きから消す', async () => {
    const { stores, rows, purged, control, run } = setup([
      footprint('sess-mgr-a', ago(20)),
      footprint('sess-mgr-b', ago(20)),
    ]);
    await stores.jobs.putJob(job('mgr-a'));
    await stores.jobs.putJob(job('mgr-b'));
    control.failOn = 'sess-mgr-a';

    const first = await run();

    expect(first.entry.error).toContain('消している途中で落ちた');
    // 印は立ったが、行は残っている
    expect((await stores.jobs.getJob('mgr-a'))?.sessionPurgedAt).toBeDefined();
    expect(rows.has(`${PROJECT}/sess-mgr-a`)).toBe(true);
    expect(first.entry.records?.sessionEntries.deleted.count).toBe(0);

    // 翌日: 印のある委譲は、job.updatedAt も索引も「新しい」ことになっていても消す
    control.failOn = undefined;
    await stores.jobs.putJob({
      ...(await stores.jobs.getJob('mgr-a'))!,
      updatedAt: ago(1).toISOString(),
    });
    rows.set(`${PROJECT}/sess-mgr-a`, footprint('sess-mgr-a', ago(1)));

    const second = await run();

    expect(second.entry.error).toBeUndefined();
    expect(purged.sort()).toEqual(['sess-mgr-a', 'sess-mgr-b']);
    expect(rows.size).toBe(0);
    expect(second.entry.records?.sessionEntries.deleted.count).toBe(2);
  });

  it('印のある委譲の行が既に無ければ already_purged と数える（毎日再計画されても消し済みを数え直さない）', async () => {
    const { stores, run } = setup([]);
    await stores.jobs.putJob(job('mgr-a', { sessionPurgedAt: ago(5).toISOString() }));

    const { entry } = await run();

    expect(entry.records?.sessionEntries.excluded).toEqual({ already_purged: 1 });
    expect(entry.records?.sessionEntries.target.count).toBe(0);
  });

  it('1回の件数の上限を越える分は deferred に数え、印の立った委譲を先に消す', async () => {
    const { stores, settings, purged } = setup([
      footprint('sess-mgr-a', ago(30)),
      footprint('sess-mgr-b', ago(25)),
      footprint('sess-mgr-c', ago(20)),
    ]);
    await stores.jobs.putJob(job('mgr-a'));
    await stores.jobs.putJob(job('mgr-b'));
    await stores.jobs.putJob(job('mgr-c', { sessionPurgedAt: ago(1).toISOString() }));

    const { entry } = await runJournalRetentionOnce({
      journal: stores.journal,
      mode: 'on',
      days: DAYS,
      maxRows: 1000,
      now: () => NOW,
      records: { ...settings, maxSessions: 2 },
    });

    // 印のある mgr-c が先、残りの枠で最も古い mgr-a
    expect(purged).toEqual(['sess-mgr-c', 'sess-mgr-a']);
    expect(entry.records?.sessionEntries.deferred).toBe(1);
    expect(entry.stoppedBy).toBe('max_rows');
  });

  it('行数と大きさは今回選ぶ分の鍵だけを数え、残っているかは委譲の鍵だけに聞く（全セッションを数えない）', async () => {
    const { stores, settings, control } = setup([
      footprint('sess-mgr-a', ago(30)),
      footprint('sess-mgr-b', ago(25)),
      footprint('sess-mgr-c', ago(20)),
      // 委譲の台帳に無いセッション（クローンの生ログなど）
      footprint('sess-orphan', ago(40)),
    ]);
    await stores.jobs.putJob(job('mgr-a'));
    await stores.jobs.putJob(job('mgr-b'));
    await stores.jobs.putJob(job('mgr-c'));

    await runJournalRetentionOnce({
      journal: stores.journal,
      mode: 'dry',
      days: DAYS,
      maxRows: 1000,
      now: () => NOW,
      records: { ...settings, maxSessions: 2 },
    });

    expect(control.measured).toEqual(['sess-mgr-a', 'sess-mgr-b']);
    expect(control.presenceKeys.flat().sort()).toEqual(['sess-mgr-a', 'sess-mgr-b', 'sess-mgr-c']);
  });

  it('生ログの対象を決められなくても、退避は消し、error には生ログの分だけを書く', async () => {
    const { stores, run, purged, control } = setup([footprint('sess-mgr-a', ago(20))]);
    await stores.jobs.putJob(job('mgr-a'));
    const body = await putArchive(stores, 'old-clone', ago(20));
    control.failPresence = true;

    const { entry } = await run();

    expect(await isBodyKept(stores, body)).toBe(false);
    expect(entry.records?.archive.deleted.count).toBe(1);
    expect(purged).toEqual([]);
    expect(entry.records?.sessionEntries.target.count).toBe(0);
    expect(entry.error).toMatch(/^生ログの対象を決められなかった: .*30000ms/);
    expect(entry.error).not.toMatch(/退避/);
  });

  it('1つの鍵が数えられなくても、その鍵だけを外して残りは消し、外した鍵は次の回に消す', async () => {
    const { stores, run, purged, rows, control } = setup([
      footprint('sess-mgr-a', ago(30)),
      footprint('sess-mgr-b', ago(25)),
    ]);
    await stores.jobs.putJob(job('mgr-a'));
    await stores.jobs.putJob(job('mgr-b'));
    control.failMeasureOn.add('sess-mgr-a');

    const first = await run();

    expect(first.entry.error).toBeUndefined();
    expect(purged).toEqual(['sess-mgr-b']);
    expect(first.entry.records?.sessionEntries.excluded).toEqual({ unmeasured: 1 });
    expect(first.entry.records?.sessionEntries.deleted.count).toBe(1);
    // 数えられなかった鍵は印も立てず、行も残す
    expect((await stores.jobs.getJob('mgr-a'))?.sessionPurgedAt).toBeUndefined();
    expect(rows.has(`${PROJECT}/sess-mgr-a`)).toBe(true);

    control.failMeasureOn.clear();
    const second = await run();

    expect(purged).toEqual(['sess-mgr-b', 'sess-mgr-a']);
    expect(second.entry.records?.sessionEntries.excluded).toEqual({ already_purged: 1 });
    expect(rows.size).toBe(0);
  });

  it('生ログの預け先が消す口を持たない構成（fs）は unsupported と書き、何も消さない', async () => {
    const { stores, managers } = setup();
    const noTail = {
      ports: { stores: { ...stores, sessionTranscriptTail: undefined } as Stores, managers },
      days: { archive: 7, sessionEntries: 14 },
    };

    const { entry } = await runJournalRetentionOnce({
      journal: stores.journal,
      mode: 'on',
      days: DAYS,
      maxRows: 1000,
      now: () => NOW,
      records: noTail,
    });

    expect(entry.records?.sessionEntries.skipped).toBe('unsupported');
    expect(entry.error).toBeUndefined();
  });
});

describe('日誌の保持の走行の中での扱い', () => {
  it('dry は数えるだけで何も消さず、done に対象と除外が載る（plan は書かない）', async () => {
    const { stores, rows, purged, run } = setup([footprint('sess-mgr-a', ago(20))]);
    await stores.jobs.putJob(job('mgr-a'));
    const body = await putArchive(stores, 'old-clone', ago(20));

    const { entry } = await run('dry');

    expect(await isBodyKept(stores, body)).toBe(true);
    expect(purged).toEqual([]);
    expect(rows.size).toBe(1);
    expect((await stores.jobs.getJob('mgr-a'))?.sessionPurgedAt).toBeUndefined();
    expect((await rowsOf(stores)).map((row) => row.phase)).toEqual(['done']);
    expect(entry.records?.archive.target.count).toBe(1);
    expect(entry.records?.archive.deleted.count).toBe(0);
    expect(entry.records?.sessionEntries.target.count).toBe(1);
    expect(entry.records?.sessionEntries.deleted.count).toBe(0);
  });

  it('0日は消さない設定: 数えも消しもせず skipped: disabled', async () => {
    const { stores, settings } = setup([footprint('sess-mgr-a', ago(20))]);
    await stores.jobs.putJob(job('mgr-a'));
    const body = await putArchive(stores, 'old-clone', ago(20));

    const { entry } = await runJournalRetentionOnce({
      journal: stores.journal,
      mode: 'on',
      days: DAYS,
      maxRows: 1000,
      now: () => NOW,
      records: { ...settings, days: { archive: 0, sessionEntries: 0 } },
    });

    expect(await isBodyKept(stores, body)).toBe(true);
    expect(entry.records?.archive.skipped).toBe('disabled');
    expect(entry.records?.sessionEntries.skipped).toBe('disabled');
  });

  async function seedOldMetric(stores: Stores): Promise<void> {
    vi.setSystemTime(ago(40));
    await stores.journal.append({
      type: 'turn_timing',
      triggers: [],
      batchSize: 1,
      kinds: ['normal'],
      succeeded: true,
      totalMs: 1,
      phases: {},
    });
    vi.setSystemTime(NOW);
  }

  it('日誌の区分が時間を使い切っても、退避・生ログは自分の枠で進んで消える', async () => {
    const { stores, run, purged } = setup([footprint('sess-mgr-a', ago(20))]);
    await stores.jobs.putJob(job('mgr-a'));
    const body = await putArchive(stores, 'old-clone', ago(20));
    await seedOldMetric(stores);

    const { entry } = await run('on', { timeBudgetMs: 0 });

    // 区分は時間切れで止まり、古い計測の行が残る
    expect(entry.stoppedBy).toBe('time_budget');
    expect(entry.classes.find((item) => item.class === 'metrics')?.deleted).toBe(0);
    // records は別枠で消えた
    expect((await stores.archive.read(body)).kind).toBe('removed');
    expect(purged).toEqual(['sess-mgr-a']);
    expect(entry.records?.archive.deleted.count).toBe(1);
    expect(entry.records?.sessionEntries.deleted.count).toBe(1);
  });

  it('records 自身の時間の上限に達していたら消さず、stoppedBy: time_budget で翌日に回す', async () => {
    const { stores, settings } = setup([footprint('sess-mgr-a', ago(20))]);
    await stores.jobs.putJob(job('mgr-a'));
    const body = await putArchive(stores, 'old-clone', ago(20));

    const { entry } = await runJournalRetentionOnce({
      journal: stores.journal,
      mode: 'on',
      days: DAYS,
      maxRows: 1000,
      now: () => NOW,
      records: settings,
      recordsTimeBudgetMs: 0,
    });

    expect(entry.stoppedBy).toBe('time_budget');
    expect(await isBodyKept(stores, body)).toBe(true);
    expect(entry.records?.archive.deleted.count).toBe(0);
    expect(entry.records?.sessionEntries.deleted.count).toBe(0);
  });

  it('日誌の保持が off なら、退避も生ログも走らない', async () => {
    const { stores, settings, purged } = setup([footprint('sess-mgr-a', ago(20))]);
    await stores.jobs.putJob(job('mgr-a'));
    const body = await putArchive(stores, 'old-clone', ago(20));

    const poller = startJournalRetentionPolling({
      journal: stores.journal,
      config: { mode: 'off', days: DAYS, at: null, maxRows: 1000 },
      records: settings,
      now: () => NOW,
    });

    expect(await poller.refresh()).toBeNull();
    poller.stop();
    expect(await isBodyKept(stores, body)).toBe(true);
    expect(purged).toEqual([]);
    expect(await rowsOf(stores)).toEqual([]);
  });

  it('退避・生ログの対象を決められなくても、日誌の区分の掃除は進み、失敗は done の error に残る', async () => {
    const { stores, settings } = setup();
    for (let i = 0; i < 3; i += 1) {
      vi.setSystemTime(ago(40));
      await stores.journal.append({
        type: 'turn_timing',
        triggers: [],
        batchSize: 1,
        kinds: ['normal'],
        succeeded: true,
        totalMs: 1,
        phases: {},
      });
    }
    vi.setSystemTime(NOW);
    stores.archive.list = async () => {
      throw new Error('退避の一覧が読めない');
    };

    const { entry } = await runJournalRetentionOnce({
      journal: stores.journal,
      mode: 'on',
      days: DAYS,
      maxRows: 1000,
      now: () => NOW,
      records: settings,
    });

    expect(entry.error).toContain('退避の一覧が読めない');
    expect(entry.classes.find((item) => item.class === 'metrics')?.deleted).toBe(3);
  });

  it('records を渡さない（従来の呼び方）なら、行に records 欄は付かない', async () => {
    const { stores } = setup();

    const { entry } = await runJournalRetentionOnce({
      journal: stores.journal,
      mode: 'on',
      days: DAYS,
      maxRows: 1000,
      now: () => NOW,
    });

    expect(entry.records).toBeUndefined();
  });
});
