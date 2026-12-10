import { afterEach, describe, expect, it, vi } from 'vitest';

import { EXCHANGE_KIND_DECISION_PREFIX } from './exchange-kind.js';
import type { Job, Task } from './schema.js';
import type { Stores } from './store.js';
import {
  TASK_TIDY_BUDGET,
  TASK_TIDY_LIST_LIMIT,
  TASK_TIDY_STALE_MS,
  describeTaskTidyBody,
  parseTaskTidyListedText,
  readTaskTidy,
  selectTaskTidyCandidates,
  taskTidyListedText,
  type TaskTidyReading,
} from './task-tidy.js';
import { buildWaitingCounterpartLedger } from './task-waiting-counterpart.js';
import { createMemoryStores } from './testing.js';

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const NOW = Date.parse('2026-12-10T00:00:00.000Z');
const iso = (ms: number): string => new Date(ms).toISOString();

function task(id: string, over: Partial<Task> = {}): Task {
  return {
    id,
    createdAt: iso(NOW - 30 * DAY),
    updatedAt: iso(NOW - DAY),
    status: 'queued',
    origin: 'self',
    title: `${id} の仕事`,
    body: `${id} の本文`,
    ...over,
  };
}

function job(id: string, taskId: string, over: Partial<Job> = {}): Job {
  return {
    id,
    createdAt: iso(NOW - 20 * DAY),
    updatedAt: iso(NOW - 20 * DAY),
    status: 'done',
    summary: '調べ物',
    taskId,
    endedAt: iso(NOW - 10 * DAY),
    ...over,
  };
}

const emptyLedger = () =>
  buildWaitingCounterpartLedger({
    jobs: [],
    jobsUnreadable: 0,
    approvals: [],
    approvalsUnreadable: 0,
    nowMs: NOW,
  });

function select(
  tasks: Task[],
  over: {
    ledger?: ReturnType<typeof emptyLedger>;
    jobs?: { entries: Job[]; complete: boolean };
    listedAt?: Map<string, string>;
  } = {},
) {
  return selectTaskTidyCandidates({
    tasks,
    ledger: over.ledger ?? emptyLedger(),
    jobs: over.jobs ?? { entries: [], complete: true },
    listedAt: over.listedAt ?? new Map(),
    nowMs: NOW,
  });
}

const idsOf = (candidates: { task: Task }[]): string[] => candidates.map((c) => c.task.id);

describe('候補の条件: 古さの線', () => {
  it('ちょうど 3 日は入らず、1ms 超えれば入る', () => {
    const exactly = task('exact', { updatedAt: iso(NOW - TASK_TIDY_STALE_MS) });
    const over = task('over', { updatedAt: iso(NOW - TASK_TIDY_STALE_MS - 1) });
    expect(idsOf(select([exactly, over]))).toEqual(['over']);
  });

  it('印も古さも無い task は候補に入らない', () => {
    expect(select([task('fresh')])).toEqual([]);
  });

  it('並びは最終更新の古い順（入力の並びに依らない）。読めない時刻は最後', () => {
    const a = task('a', { updatedAt: iso(NOW - 5 * DAY) });
    const b = task('b', { updatedAt: iso(NOW - 9 * DAY) });
    const c = task('c', { updatedAt: iso(NOW - 7 * DAY) });
    const broken = task('broken', { updatedAt: 'いつか' });
    expect(idsOf(select([a, broken, b, c]))).toEqual(['b', 'c', 'a']);
  });
});

describe('印', () => {
  it('待つ相手なし: waiting で台帳を読み切れていて相手が無い。waiting 以外には付かない', () => {
    const waiting = task('w', { status: 'waiting' });
    const queued = task('q', { status: 'queued' });
    const [only, ...rest] = select([waiting, queued]);
    expect(rest).toEqual([]);
    expect(only?.task.id).toBe('w');
    expect(only?.marks.noCounterpart).toBe(true);
  });

  it('待つ相手なし: 走っている委譲か答えの無い問いが在れば付かない', () => {
    const withJob = buildWaitingCounterpartLedger({
      jobs: [job('j1', 'w', { status: 'running', endedAt: undefined })],
      jobsUnreadable: 0,
      approvals: [],
      approvalsUnreadable: 0,
      nowMs: NOW,
    });
    expect(select([task('w', { status: 'waiting' })], { ledger: withJob })).toEqual([]);

    const withQuestion = buildWaitingCounterpartLedger({
      jobs: [],
      jobsUnreadable: 0,
      approvals: [{ taskIds: ['w'], conversationId: undefined }],
      approvalsUnreadable: 0,
      nowMs: NOW,
    });
    expect(select([task('w', { status: 'waiting' })], { ledger: withQuestion })).toEqual([]);
  });

  it('待つ相手なし: 台帳を読み切れなければ（unknown）印を付けない', () => {
    const unknown = buildWaitingCounterpartLedger({
      jobs: null,
      jobsUnreadable: 0,
      approvals: [],
      approvalsUnreadable: 0,
      nowMs: NOW,
    });
    expect(select([task('w', { status: 'waiting' })], { ledger: unknown })).toEqual([]);
  });

  it('委譲は全部終わっている: 結び付いた委譲が1本以上あり、全部が線の外', () => {
    const t = task('t');
    const [hit] = select([t], {
      jobs: { entries: [job('j1', 't'), job('j2', 't')], complete: true },
    });
    expect(hit?.marks.delegationsFinished).toBe(true);
  });

  it('委譲は全部終わっている: 1本でも走っていれば・猶予の内なら・委譲が無ければ付かない', () => {
    const t = task('t');
    const running = job('j2', 't', { status: 'running', endedAt: undefined });
    expect(select([t], { jobs: { entries: [job('j1', 't'), running], complete: true } })).toEqual(
      [],
    );
    const justEnded = job('j3', 't', { endedAt: iso(NOW - 60_000) });
    expect(select([t], { jobs: { entries: [justEnded], complete: true } })).toEqual([]);
    expect(select([t], { jobs: { entries: [], complete: true } })).toEqual([]);
    // 別の task の委譲は数えない
    expect(select([t], { jobs: { entries: [job('j4', 'other')], complete: true } })).toEqual([]);
  });

  it('委譲は全部終わっている: 読めない行が1つでもあれば（complete が偽）付けない', () => {
    expect(select([task('t')], { jobs: { entries: [job('j1', 't')], complete: false } })).toEqual(
      [],
    );
  });

  it('同じ題: trim・空白の連続・大文字小文字を畳んで一致する他の開いた task の id が付く', () => {
    const a = task('a', { title: '  Fix   the Bug ' });
    const b = task('b', { title: 'fix the bug' });
    const c = task('c', { title: 'fix the bug2' });
    const hits = select([a, b, c]);
    expect(idsOf(hits).sort()).toEqual(['a', 'b']);
    expect(hits.find((h) => h.task.id === 'a')?.marks.sameTitleIds).toEqual(['b']);
    expect(hits.find((h) => h.task.id === 'b')?.marks.sameTitleIds).toEqual(['a']);
  });

  it('同じ題: 空の題どうしは同じ題と数えない', () => {
    expect(select([task('a', { title: ' ' }), task('b', { title: '' })])).toEqual([]);
  });
});

describe('後ろへ回す（記録の時刻は listedAt。過去 7 日の分だけが渡る）', () => {
  const old = (id: string, days: number): Task => task(id, { updatedAt: iso(NOW - days * DAY) });

  it('載せた記録より後に動いていない task は、順序を保ったまま後ろへ回る（件数からは外さない）', () => {
    const tasks = [old('a', 20), old('b', 19), old('c', 18), old('d', 17)];
    const listedAt = new Map([
      ['a', iso(NOW - 2 * DAY)],
      ['c', iso(NOW - 2 * DAY)],
    ]);
    expect(idsOf(select(tasks, { listedAt }))).toEqual(['b', 'd', 'a', 'c']);
  });

  it('載せた後に更新された task は前のまま（動いていない task だけが後ろへ回る）', () => {
    // c は記録（5 日前）から動いていない。a は記録の後（4 日前）に動いた。両方とも記録に載っている
    const tasks = [old('b', 19), old('c', 18), old('a', 4)];
    const listedAt = new Map([
      ['a', iso(NOW - 5 * DAY)],
      ['c', iso(NOW - 5 * DAY)],
    ]);
    const hits = select(tasks, { listedAt });
    expect(idsOf(hits)).toEqual(['b', 'a', 'c']);
    expect(hits.map((h) => h.deferred)).toEqual([false, false, true]);
  });

  it('記録の時刻ちょうどから動いていない task は後ろ（その時刻「より後」に動いたものだけが前）', () => {
    const at = iso(NOW - 5 * DAY);
    const t = task('a', { updatedAt: at });
    expect(
      select([t, old('z', 30)], { listedAt: new Map([['a', at]]) }).map((c) => c.deferred),
    ).toEqual([false, true]);
  });
});

// 日誌の `at` は書いた時刻（memory の store は `new Date()`）。時計だけを偽にして、本物の store の絞り（since・types・with・conversationId）を通す
function useClock(ms: number): void {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(ms);
}

afterEach(() => {
  vi.useRealTimers();
});

async function recordListed(stores: Stores, ids: string[], at: number): Promise<void> {
  useClock(at);
  await stores.journal.append({
    type: 'exchange',
    with: 'self',
    role: 'outbound',
    text: taskTidyListedText(ids),
  });
  useClock(NOW);
}

async function read(stores: Stores): Promise<Extract<TaskTidyReading, { kind: 'read' }>> {
  const reading = await readTaskTidy(stores, NOW);
  if (reading.kind !== 'read') throw new Error(`読めなかった: ${reading.reason}`);
  return reading;
}

describe('readTaskTidy: 過去の「載せた」記録から後ろへ回す', () => {
  async function stores3(): Promise<Stores> {
    const stores = createMemoryStores();
    await stores.tasks.add(task('a', { updatedAt: iso(NOW - 20 * DAY) }));
    await stores.tasks.add(task('b', { updatedAt: iso(NOW - 19 * DAY) }));
    await stores.tasks.add(task('c', { updatedAt: iso(NOW - 18 * DAY) }));
    return stores;
  }

  it('7 日以内に載せて updatedAt が動いていなければ後ろ', async () => {
    const stores = await stores3();
    await recordListed(stores, ['a'], NOW - 2 * DAY);
    expect(idsOf((await read(stores)).candidates)).toEqual(['b', 'c', 'a']);
  });

  it('載せた記録より後に task が更新されていれば前のまま', async () => {
    const stores = await stores3();
    // d は記録（5 日前）の後の 4 日前に動いた。c は記録から動いていない
    await stores.tasks.add(task('d', { updatedAt: iso(NOW - 4 * DAY) }));
    await recordListed(stores, ['c', 'd'], NOW - 5 * DAY);
    expect(idsOf((await read(stores)).candidates)).toEqual(['a', 'b', 'd', 'c']);
  });

  it('記録が 7 日より前なら読まれず、前のまま', async () => {
    const stores = await stores3();
    await recordListed(stores, ['a'], NOW - 7 * DAY - 60_000);
    expect(idsOf((await read(stores)).candidates)).toEqual(['a', 'b', 'c']);
  });

  it('文頭が合わない行（`q` で拾われた別の文）は記録と読まない', async () => {
    const stores = await stores3();
    useClock(NOW - DAY);
    await stores.journal.append({
      type: 'exchange',
      with: 'self',
      role: 'outbound',
      text: `${EXCHANGE_KIND_DECISION_PREFIX}前回の「棚卸しの候補に載せた: a」の行を見た`,
    });
    useClock(NOW);
    expect(idsOf((await read(stores)).candidates)).toEqual(['a', 'b', 'c']);
  });

  it('載せた id の行は文頭 + id 列で、読み戻せる', () => {
    expect(taskTidyListedText(['x', 'y'])).toBe(
      `${EXCHANGE_KIND_DECISION_PREFIX}棚卸しの候補に載せた: x, y`,
    );
    expect(parseTaskTidyListedText(taskTidyListedText(['x', 'y']))).toEqual(['x', 'y']);
    expect(parseTaskTidyListedText('棚卸しの候補に載せた: x')).toBeNull();
  });
});

describe('readTaskTidy: 読めなかったとき', () => {
  it('task の一覧が読めなければ unreadable（0 件に丸めない）', async () => {
    const stores = createMemoryStores();
    const broken = {
      ...stores,
      tasks: {
        ...stores.tasks,
        list: () => Promise.reject(new Error('task の台帳が壊れている')),
      },
    } as Stores;
    const reading = await readTaskTidy(broken, NOW);
    expect(reading.kind).toBe('unreadable');
    if (reading.kind === 'unreadable') expect(reading.reason).toContain('task の台帳が壊れている');
  });

  it('委譲の台帳が読めなければ、待つ相手なし・委譲の印は付けず「判定できなかった」と言う', async () => {
    const stores = createMemoryStores();
    await stores.tasks.add(task('w', { status: 'waiting' }));
    const broken = {
      ...stores,
      jobs: {
        ...stores.jobs,
        listJobsWithUnreadable: () => Promise.reject(new Error('jobs 不可')),
      },
    } as Stores;
    const reading = await read(broken);
    expect(reading.candidates).toEqual([]);
    expect(reading.incomplete).toEqual({
      counterpart: true,
      delegations: true,
      listedRecords: false,
    });
    const body = await describeTaskTidyBody(reading, broken.journal, NOW);
    const text = body.lines.join('\n');
    expect(text).toContain('「待つ相手なし」の印: 判定できなかった');
    expect(text).toContain('「委譲は全部終わっている」の印: 判定できなかった');
  });

  it('日誌が読めなければ、後ろへ回せなかったことを 0 件と書かず言う', async () => {
    const stores = createMemoryStores();
    await stores.tasks.add(task('a', { updatedAt: iso(NOW - 20 * DAY) }));
    const broken = {
      ...stores,
      journal: { ...stores.journal, list: () => Promise.reject(new Error('日誌 不可')) },
    } as Stores;
    const reading = await read(broken);
    expect(idsOf(reading.candidates)).toEqual(['a']);
    expect(reading.incomplete.listedRecords).toBe(true);
    const body = await describeTaskTidyBody(reading, broken.journal, NOW);
    expect(body.lines.join('\n')).toContain(
      '日誌を読めなかったので、後ろへ回す並べ替えはしていない',
    );
  });

  it('委譲の台帳は1回だけ読む（「待つ相手なし」と「委譲は全部終わっている」で同じ読みを使う）', async () => {
    const stores = createMemoryStores();
    await stores.tasks.add(task('w', { status: 'waiting', updatedAt: iso(NOW - 10 * DAY) }));
    let jobReads = 0;
    const counting = {
      ...stores,
      jobs: {
        ...stores.jobs,
        listJobsWithUnreadable: () => {
          jobReads += 1;
          return stores.jobs.listJobsWithUnreadable();
        },
      },
    } as Stores;
    const reading = await read(counting);
    expect(idsOf(reading.candidates)).toEqual(['w']);
    expect(jobReads).toBe(1);
  });

  it('読み取りは task の状態を1件も動かさない', async () => {
    const stores = createMemoryStores();
    for (let i = 0; i < 6; i += 1) {
      await stores.tasks.add(task(`t${i}`, { updatedAt: iso(NOW - (10 + i) * DAY) }));
    }
    const before = JSON.stringify(await stores.tasks.list({ includeClosed: true }));
    const reading = await read(stores);
    await describeTaskTidyBody(reading, stores.journal, NOW);
    expect(JSON.stringify(await stores.tasks.list({ includeClosed: true }))).toBe(before);
  });
});

describe('describeTaskTidyBody: 行の形・上限・人間の発言の印', () => {
  async function bodyOf(stores: Stores): Promise<{ text: string; ids: string[] }> {
    const reading = await read(stores);
    const body = await describeTaskTidyBody(reading, stores.journal, NOW);
    return { text: body.lines.join('\n'), ids: body.listedIds };
  }

  it('行は id・状態・origin・最終更新・題・印を持つ。題は 80 字で切る', async () => {
    const stores = createMemoryStores();
    await stores.tasks.add(
      task('w1', {
        status: 'waiting',
        origin: 'human',
        updatedAt: iso(NOW - 12 * DAY),
        title: 'あ'.repeat(120),
      }),
    );
    const { text } = await bodyOf(stores);
    expect(text).toContain(`- w1（waiting / origin: human / 最終更新 12日前）${'あ'.repeat(80)}…`);
    expect(text).not.toContain('あ'.repeat(81));
    expect(text).toContain('[待つ相手なし]');
  });

  it('20 件を超えたら先頭 20 件だけを載せ、載せなかった分を件数で言う', async () => {
    const stores = createMemoryStores();
    for (let i = 0; i < TASK_TIDY_LIST_LIMIT + 5; i += 1) {
      // i が小さいほど古い
      await stores.tasks.add(
        task(`t${String(i).padStart(2, '0')}`, { updatedAt: iso(NOW - (60 - i) * DAY) }),
      );
    }
    const { text, ids } = await bodyOf(stores);
    expect(ids).toHaveLength(TASK_TIDY_LIST_LIMIT);
    expect(ids[0]).toBe('t00');
    expect(ids.at(-1)).toBe('t19');
    expect(text).toContain('棚卸しの候補: 25 件');
    expect(text).toContain('…ほか 5 件は載せていない');
    expect(text).not.toContain('t20（');
    expect(text.length).toBeLessThan(TASK_TIDY_BUDGET + 1_000);
  });

  it('人間の発言の印: 最新の発言からの日数・発言なし・起点なし・読めなかった', async () => {
    const stores = createMemoryStores();
    await stores.tasks.add(
      task('said', { originConversationId: 'c-said', updatedAt: iso(NOW - 9 * DAY) }),
    );
    await stores.tasks.add(
      task('mute', { originConversationId: 'c-mute', updatedAt: iso(NOW - 8 * DAY) }),
    );
    await stores.tasks.add(task('nocv', { updatedAt: iso(NOW - 7 * DAY) }));

    useClock(NOW - 12 * DAY);
    await stores.journal.append({
      type: 'exchange',
      with: 'human',
      role: 'inbound',
      text: '頼む',
      conversationId: 'c-said',
    });
    // 器の返答（outbound）は人間の発言ではない
    useClock(NOW - 2 * DAY);
    await stores.journal.append({
      type: 'exchange',
      with: 'human',
      role: 'outbound',
      text: '了解',
      conversationId: 'c-said',
    });
    await stores.journal.append({
      type: 'exchange',
      with: 'human',
      role: 'outbound',
      text: '了解',
      conversationId: 'c-mute',
    });
    useClock(NOW);

    const rows = (await bodyOf(stores)).text
      .split('\n')
      .filter(
        (line) =>
          line.startsWith('- said') || line.startsWith('- mute') || line.startsWith('- nocv'),
      );
    expect(rows).toHaveLength(3);
    expect(rows[0]).toContain('[人間の発言なし 12日]');
    expect(rows[1]).toContain('[起点の会話に人間の発言なし]');
    expect(rows[2]).not.toContain('人間の発言');

    const reading = await read(stores);
    const unreadable = {
      list: () => Promise.reject(new Error('日誌 不可')),
    } as unknown as Stores['journal'];
    const body = await describeTaskTidyBody(reading, unreadable, NOW);
    const failing = body.lines
      .join('\n')
      .split('\n')
      .filter((line) => line.startsWith('- said') || line.startsWith('- mute'));
    expect(failing).toHaveLength(2);
    for (const line of failing) expect(line).toContain('[人間の発言は読めなかった]');
    expect(body.lines.join('\n')).not.toMatch(/- nocv.*人間の発言/u);
  });

  it('1日未満の経過は「0日」と書かない（人間の発言は「1日以内にあり」、最終更新は「1日以内」）', async () => {
    const stores = createMemoryStores();
    // 同じ題の2件は古さによらず候補になる（最終更新が1日未満の行を作るため）
    await stores.tasks.add(
      task('fresh1', {
        title: '同じ仕事',
        originConversationId: 'c-fresh',
        updatedAt: iso(NOW - 3 * HOUR),
      }),
    );
    await stores.tasks.add(task('fresh2', { title: '同じ仕事', updatedAt: iso(NOW - 2 * HOUR) }));
    useClock(NOW - 5 * HOUR);
    await stores.journal.append({
      type: 'exchange',
      with: 'human',
      role: 'inbound',
      text: 'まだ要る',
      conversationId: 'c-fresh',
    });
    useClock(NOW);

    const { text } = await bodyOf(stores);
    const row = text.split('\n').find((line) => line.startsWith('- fresh1'));
    expect(row).toContain('最終更新 1日以内');
    expect(row).toContain('[人間の発言 1日以内にあり]');
    expect(text).not.toContain('0日');
  });

  it('人間の発言の印を引くのは載せる行だけ（20 件を超えた分は日誌を引かない）', async () => {
    const stores = createMemoryStores();
    for (let i = 0; i < TASK_TIDY_LIST_LIMIT + 3; i += 1) {
      await stores.tasks.add(
        task(`t${i}`, { originConversationId: `c${i}`, updatedAt: iso(NOW - (60 - i) * DAY) }),
      );
    }
    const reading = await read(stores);
    const conversationLookups: (string | undefined)[] = [];
    const counting = {
      list: (query: { conversationId?: string }) => {
        conversationLookups.push(query.conversationId);
        return stores.journal.list(query);
      },
    } as unknown as Stores['journal'];
    await describeTaskTidyBody(reading, counting, NOW);
    expect(conversationLookups).toHaveLength(TASK_TIDY_LIST_LIMIT);
    expect(conversationLookups).not.toContain('c20');
  });
});
