import { afterEach, describe, expect, it, vi } from 'vitest';

import { fingerprintArchiveBody } from './archive-continuity.js';
import { setStderrSinkForTesting } from './dropped-record.js';
import { createManagerPool, type ManagerPool } from './manager.js';
import {
  createRunnerRegistry,
  type RunnerAnswerOutcome,
  type RunnerClient,
  type RunnerEvent,
} from './runner-protocol.js';
import type { Job } from './schema.js';
import { createMemoryStores } from './testing.js';
import type { Stores } from './store.js';

// 退避の本文は参照で届き、デーモンが runner へ取りに行く（#4485）。
// 2026-10-12T03:20Z、6〜35MB の archive の出来事が SSE の1行で届き、デーモンのループが 1.2〜1.4 秒ずつ塞がった。

const ARCHIVE_ID = '0b5c6e1a-2f3d-4a7b-9c8d-1e2f3a4b5c6d';

const job: Job = {
  id: 'mgr-archive',
  createdAt: '2026-10-12T00:00:00.000Z',
  updatedAt: '2026-10-12T00:00:00.000Z',
  status: 'running',
  summary: '退避',
  request: '退避して',
  cwd: '/work/project',
  sessionId: 'sess-1',
  runnerId: 'runner-a',
};

interface Fake {
  runner: RunnerClient;
  emit(event: RunnerEvent): void;
  fetches: string[];
  deletes: string[];
}

function fakeRunner(stored: Map<string, string>): Fake {
  let onEvent: ((event: RunnerEvent) => void) | undefined;
  const fetches: string[] = [];
  const deletes: string[] = [];
  const runner = {
    runnerId: 'runner-a',
    runnerIdKnown: true,
    workspacePath: '/work/project',
    workspacePathKnown: true,
    async connect(listener: (event: RunnerEvent) => void) {
      onEvent = listener;
    },
    async start(command: Parameters<RunnerClient['start']>[0]): Promise<{ cwd: string }> {
      return { cwd: command.cwd };
    },
    async resume(command: Parameters<RunnerClient['resume']>[0]): Promise<{ cwd: string }> {
      return { cwd: command.cwd };
    },
    async send() {
      return true;
    },
    async answer(): Promise<RunnerAnswerOutcome> {
      return { delivered: false };
    },
    async stop() {
      /* 使わない */
    },
    async list() {
      return [
        {
          managerId: job.id,
          status: 'running' as const,
          cwd: '/work/project',
          request: '退避して',
          waiting: [],
          sessionId: 'sess-1',
        },
      ];
    },
    async transcript() {
      return null;
    },
    async credentials() {
      /* 使わない */
    },
    async close() {
      /* 使わない */
    },
    async fetchArchive(managerId: string, archiveId: string) {
      fetches.push(`${managerId}/${archiveId}`);
      return stored.get(archiveId);
    },
    async deleteArchive(managerId: string, archiveId: string) {
      deletes.push(`${managerId}/${archiveId}`);
      stored.delete(archiveId);
    },
  } as unknown as RunnerClient;
  return {
    runner,
    emit: (event) => {
      if (onEvent === undefined) throw new Error('connect() がまだ呼ばれていない');
      onEvent(event);
    },
    fetches,
    deletes,
  };
}

let pool: ManagerPool | undefined;
afterEach(async () => {
  await pool?.stop();
  pool = undefined;
});

async function setup(stored: Map<string, string>): Promise<{ stores: Stores; fake: Fake }> {
  const stores = createMemoryStores();
  await stores.jobs.putJob(job);
  const fake = fakeRunner(stored);
  pool = createManagerPool({
    stores,
    post: () => undefined,
    runners: createRunnerRegistry([fake.runner]),
  });
  await pool.restore();
  return { stores, fake };
}

async function archiveIdsOf(stores: Stores): Promise<readonly string[]> {
  return (await stores.jobs.listJobs()).find((entry) => entry.id === job.id)?.archiveIds ?? [];
}

describe('参照で届いた退避は、runner へ取りに行って置き場へ入れてから消させる（#4485）', () => {
  it('取りに行った本文を置き場へ入れ、台帳に id を残し、runner に消させる', async () => {
    const { stores, fake } = await setup(new Map([[ARCHIVE_ID, '大きな生ログ']]));
    fake.emit({ type: 'archive', managerId: job.id, ref: { id: ARCHIVE_ID, chars: 6 } });

    await vi.waitFor(async () => expect(await archiveIdsOf(stores)).toHaveLength(1));
    const [archiveId] = await archiveIdsOf(stores);
    const read = await stores.archive.read(archiveId!);
    expect(read).toEqual({ kind: 'body', body: '大きな生ログ' });
    expect(fake.fetches).toEqual([`${job.id}/${ARCHIVE_ID}`]);
    await vi.waitFor(() => expect(fake.deletes).toEqual([`${job.id}/${ARCHIVE_ID}`]));
  });

  it('runner に本文が無ければ置き場へ入れず、消させもせず、跡を残す', async () => {
    // 跡が出るまで待つ（実時間の待ちを置かない: #2146）
    const lines: string[] = [];
    setStderrSinkForTesting((line) => lines.push(line));
    try {
      const { stores, fake } = await setup(new Map());
      fake.emit({ type: 'archive', managerId: job.id, ref: { id: ARCHIVE_ID, chars: 6 } });
      await vi.waitFor(() =>
        expect(
          lines.some(
            (line) => line.includes('トランスクリプトの退避') && line.includes(ARCHIVE_ID),
          ),
        ).toBe(true),
      );
      expect(fake.fetches).toHaveLength(1);
      expect(await archiveIdsOf(stores)).toEqual([]);
      expect(fake.deletes).toEqual([]);
    } finally {
      setStderrSinkForTesting(null);
    }
  });

  // 器の入れ替えの前後か（#4896）。参照を受けた時と取りに行った時の instanceId を比べた結果を、日誌の文に添える
  it('runner に本文が無かったとき、日誌の文に器の入れ替えかどうかの材料を添える', async () => {
    for (const [instanceId, expected] of [
      [undefined, '入れ替えの前後かは判定できない'],
      ['boot-1', '入れ替わっていない（instanceId=boot-1）'],
    ] as const) {
      const lines: string[] = [];
      setStderrSinkForTesting((line) => lines.push(line));
      try {
        const stores = createMemoryStores();
        await stores.jobs.putJob(job);
        const fake = fakeRunner(new Map());
        if (instanceId !== undefined) {
          Object.assign(fake.runner, {
            instanceId,
            identity: async () => ({ runnerId: 'runner-a', instanceId }),
          });
        }
        // 名簿は開けた瞬間に名乗りを聞く（`register`）。静的な配列で渡すと名乗りを採らない
        const registry = createRunnerRegistry();
        await registry.register({ label: 'http://runner-a:4518', open: async () => fake.runner });
        const local = createManagerPool({ stores, post: () => undefined, runners: registry });
        pool = local;
        await local.restore();
        fake.emit({ type: 'archive', managerId: job.id, ref: { id: ARCHIVE_ID, chars: 6 } });
        await vi.waitFor(() => expect(lines.join('')).toContain(ARCHIVE_ID));
        expect(lines.join('')).toContain(expected);
      } finally {
        setStderrSinkForTesting(null);
        await pool?.stop();
        pool = undefined;
      }
    }
  });

  it('本文つきで届いた退避（古い runner）は、これまでどおり置き場へ入れ、取りに行かない', async () => {
    const { stores, fake } = await setup(new Map());
    fake.emit({ type: 'archive', managerId: job.id, body: '古い形の本文' });

    await vi.waitFor(async () => expect(await archiveIdsOf(stores)).toHaveLength(1));
    const [archiveId] = await archiveIdsOf(stores);
    expect(await stores.archive.read(archiveId!)).toEqual({ kind: 'body', body: '古い形の本文' });
    expect(fake.fetches).toEqual([]);
  });
});

describe('置き直した resume の材料から始まる退避は、reseed の指紋で reseeded と判定する（diverged の誤報にしない）', () => {
  const SEED = '{"b":2,"a":1}\n';
  const seedPrint = fingerprintArchiveBody(SEED);
  const reseed = { chars: seedPrint.bodyChars, md5: seedPrint.bodyMd5 };

  async function failureRows(stores: Stores): Promise<string[]> {
    const entries = await stores.journal.list({ types: ['exchange'] });
    return entries
      .filter((entry) => entry.type === 'exchange' && entry.text.includes('continuity='))
      .map((entry) => (entry.type === 'exchange' ? entry.text : ''));
  }

  async function archiveContinuities(stores: Stores): Promise<(string | undefined)[]> {
    const entries = await stores.archive.list();
    return entries.map((entry) => entry.continuity).sort();
  }

  it('reseed が在り、本文がその材料で始まれば reseeded。障害の通知は出ない', async () => {
    const { stores, fake } = await setup(new Map());
    await stores.archive.archive(job.id, '{"a":1,"b":2}\n');
    fake.emit({ type: 'archive', managerId: job.id, body: `${SEED}{"next":1}\n`, reseed });

    await vi.waitFor(async () => expect(await archiveIdsOf(stores)).toHaveLength(1));
    expect(await archiveContinuities(stores)).toEqual(['first', 'reseeded']);
    expect(await failureRows(stores)).toEqual([]);
  });

  it('送り直し（body＋id）に reseed が載っていれば、同じく reseeded で通知は出ない', async () => {
    const { stores, fake } = await setup(new Map());
    await stores.archive.archive(job.id, '{"a":1,"b":2}\n');
    fake.emit({
      type: 'archive',
      managerId: job.id,
      id: ARCHIVE_ID,
      body: `${SEED}{"next":1}\n`,
      reseed,
    });

    await vi.waitFor(async () => expect(await archiveIdsOf(stores)).toHaveLength(1));
    expect(await archiveContinuities(stores)).toEqual(['first', 'reseeded']);
    expect(await failureRows(stores)).toEqual([]);
  });

  it('reseed が無く前と合わなければ diverged で、障害の通知が出る（本当の食い違いは残す）', async () => {
    const { stores, fake } = await setup(new Map());
    await stores.archive.archive(job.id, '{"a":1,"b":2}\n');
    fake.emit({ type: 'archive', managerId: job.id, body: `${SEED}{"next":1}\n` });

    await vi.waitFor(async () =>
      expect((await failureRows(stores)).some((row) => row.includes('continuity=diverged'))).toBe(
        true,
      ),
    );
    expect(await archiveContinuities(stores)).toEqual(['diverged', 'first']);
  });

  it('reseed は在るが本文がその材料で始まらなければ diverged で、通知が出る', async () => {
    const { stores, fake } = await setup(new Map());
    await stores.archive.archive(job.id, '{"a":1,"b":2}\n');
    fake.emit({ type: 'archive', managerId: job.id, body: '{"other":true}\n', reseed });

    await vi.waitFor(async () =>
      expect((await failureRows(stores)).some((row) => row.includes('continuity=diverged'))).toBe(
        true,
      ),
    );
    expect(await archiveContinuities(stores)).toEqual(['diverged', 'first']);
  });
});

describe('送り直しの本文と参照の取り寄せが同じ id で競っても、二重に入れず、落とした扱いにしない（#4899）', () => {
  const BODY = '同じ退避の本文';

  // 取り寄せを手で止める: 送り直しの本文が届く時点を決めるため
  function gatedFetch(fake: Fake, outcome: () => string | undefined) {
    let release: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    fake.runner.fetchArchive = async (managerId, archiveId) => {
      fake.fetches.push(`${managerId}/${archiveId}`);
      await gate;
      return outcome();
    };
    return () => release?.();
  }

  // 終わりの印にする別の退避: 先に流した本文の処理が済んだことを、実時間の待ちなしで確かめるため
  async function settle(stores: Stores, fake: Fake): Promise<readonly string[]> {
    fake.emit({ type: 'archive', managerId: job.id, body: '終わりの印' });
    let ids: readonly string[] = [];
    await vi.waitFor(async () => {
      ids = await archiveIdsOf(stores);
      const last = ids.at(-1);
      expect(last).toBeDefined();
      expect(await stores.archive.read(last!)).toEqual({ kind: 'body', body: '終わりの印' });
    });
    return ids;
  }

  it('取り寄せ中に同じ id の本文が届き、取り寄せが成功したら、置き場へ入れるのは1回だけ', async () => {
    const lines: string[] = [];
    setStderrSinkForTesting((line) => lines.push(line));
    try {
      const { stores, fake } = await setup(new Map());
      const release = gatedFetch(fake, () => BODY);
      fake.emit({ type: 'archive', managerId: job.id, ref: { id: ARCHIVE_ID, chars: 6 } });
      await vi.waitFor(() => expect(fake.fetches).toHaveLength(1));
      fake.emit({ type: 'archive', managerId: job.id, id: ARCHIVE_ID, body: BODY });
      release();
      await vi.waitFor(async () => expect(await archiveIdsOf(stores)).toHaveLength(1));
      const ids = await settle(stores, fake);
      expect(ids).toHaveLength(2);
      expect(lines.join('')).not.toContain('トランスクリプトの退避');
    } finally {
      setStderrSinkForTesting(null);
    }
  });

  it('取り寄せ中に同じ id の本文が届き、取り寄せが「無い」で落ちたら、本文を1回だけ入れ、落とした日誌を出さない', async () => {
    const lines: string[] = [];
    setStderrSinkForTesting((line) => lines.push(line));
    try {
      const { stores, fake } = await setup(new Map());
      const release = gatedFetch(fake, () => undefined);
      fake.emit({ type: 'archive', managerId: job.id, ref: { id: ARCHIVE_ID, chars: 6 } });
      await vi.waitFor(() => expect(fake.fetches).toHaveLength(1));
      fake.emit({ type: 'archive', managerId: job.id, id: ARCHIVE_ID, body: BODY });
      release();
      await vi.waitFor(async () => expect(await archiveIdsOf(stores)).toHaveLength(1));
      const ids = await settle(stores, fake);
      expect(ids).toHaveLength(2);
      expect(await stores.archive.read(ids[0]!)).toEqual({ kind: 'body', body: BODY });
      expect(lines.join('')).not.toContain('トランスクリプトの退避');
      expect(fake.deletes).toEqual([]);
    } finally {
      setStderrSinkForTesting(null);
    }
  });

  it('参照で取り終えた後に同じ id の本文が届いても、置き場へ入れない', async () => {
    const { stores, fake } = await setup(new Map([[ARCHIVE_ID, BODY]]));
    fake.emit({ type: 'archive', managerId: job.id, ref: { id: ARCHIVE_ID, chars: 6 } });
    await vi.waitFor(async () => expect(await archiveIdsOf(stores)).toHaveLength(1));
    fake.emit({ type: 'archive', managerId: job.id, id: ARCHIVE_ID, body: BODY });
    const ids = await settle(stores, fake);
    expect(ids).toHaveLength(2);
  });

  it('参照の取り寄せが無い（runner が送り直して消した）まま本文が先に届いても、本文を入れ、id の無い本文は従来どおり入れる', async () => {
    const { stores, fake } = await setup(new Map());
    fake.emit({ type: 'archive', managerId: job.id, id: ARCHIVE_ID, body: BODY });
    await vi.waitFor(async () => expect(await archiveIdsOf(stores)).toHaveLength(1));
    expect(fake.fetches).toEqual([]);
  });
});

describe('置き場への書き込みの失敗と後始末（切り出しで崩れうる順序）', () => {
  const BODY = '同じ退避の本文';

  async function setupWith(
    stored: Map<string, string>,
    wrap: (stores: Stores) => Stores,
  ): Promise<{ stores: Stores; fake: Fake }> {
    const stores = wrap(createMemoryStores());
    await stores.jobs.putJob(job);
    const fake = fakeRunner(stored);
    pool = createManagerPool({
      stores,
      post: () => undefined,
      runners: createRunnerRegistry([fake.runner]),
    });
    await pool.restore();
    return { stores, fake };
  }

  // 終わりの印にする別の退避: 先に流した出来事の処理が済んだことを、実時間の待ちなしで確かめる
  async function settleWith(stores: Stores, fake: Fake, count: number): Promise<readonly string[]> {
    fake.emit({ type: 'archive', managerId: job.id, body: '終わりの印' });
    let ids: readonly string[] = [];
    await vi.waitFor(async () => {
      ids = await archiveIdsOf(stores);
      expect(ids).toHaveLength(count);
      expect(await stores.archive.read(ids.at(-1)!)).toEqual({ kind: 'body', body: '終わりの印' });
    });
    return ids;
  }

  it('置き場への書き込みが落ちたら、runner に消させず、台帳に id を足さず、跡を残す。続けて同じ id の本文が届けば、落とした扱いにせず入れる', async () => {
    const lines: string[] = [];
    setStderrSinkForTesting((line) => lines.push(line));
    try {
      let writes = 0;
      const { stores, fake } = await setupWith(new Map([[ARCHIVE_ID, BODY]]), (base) => ({
        ...base,
        archive: {
          ...base.archive,
          archive: async (sessionId, transcript) => {
            writes += 1;
            if (writes === 1) throw new Error('置き場への書き込みが落ちた');
            return base.archive.archive(sessionId, transcript);
          },
        },
      }));
      fake.emit({ type: 'archive', managerId: job.id, ref: { id: ARCHIVE_ID, chars: 6 } });
      await vi.waitFor(() =>
        expect(
          lines.some(
            (line) =>
              line.includes('トランスクリプトの退避') &&
              line.includes(`managerId=${job.id}`) &&
              line.includes('置き場への書き込みが落ちた'),
          ),
        ).toBe(true),
      );
      expect(await archiveIdsOf(stores)).toEqual([]);
      expect(fake.deletes).toEqual([]);

      // 取り寄せの結果は「入れられなかった」になっているので、本文は捨てずに入れる
      fake.emit({ type: 'archive', managerId: job.id, id: ARCHIVE_ID, body: BODY });
      await vi.waitFor(async () => expect(await archiveIdsOf(stores)).toHaveLength(1));
      const [archiveId] = await archiveIdsOf(stores);
      expect(await stores.archive.read(archiveId!)).toEqual({ kind: 'body', body: BODY });
      expect(writes).toBe(2);
    } finally {
      setStderrSinkForTesting(null);
    }
  });

  it('runner への「消して」が落ちても、入れた退避を取り消さず、落とした跡も残さない', async () => {
    const lines: string[] = [];
    setStderrSinkForTesting((line) => lines.push(line));
    try {
      const { stores, fake } = await setup(new Map([[ARCHIVE_ID, BODY]]));
      fake.runner.deleteArchive = async (managerId, archiveId) => {
        fake.deletes.push(`${managerId}/${archiveId}`);
        throw new Error('runner が消せなかった');
      };
      fake.emit({ type: 'archive', managerId: job.id, ref: { id: ARCHIVE_ID, chars: 6 } });
      await vi.waitFor(() => expect(fake.deletes).toEqual([`${job.id}/${ARCHIVE_ID}`]));
      const ids = await settleWith(stores, fake, 2);
      expect(await stores.archive.read(ids[0]!)).toEqual({ kind: 'body', body: BODY });
      expect(lines.join('')).not.toContain('トランスクリプトの退避');
    } finally {
      setStderrSinkForTesting(null);
    }
  });

  // 退避の id ごとの結果は 512 件まで覚え、古いものから忘れる（`ARCHIVE_REF_OUTCOMES_MAX`）
  const REMEMBERED = 512;
  const idOf = (n: number): string => `id-${String(n).padStart(4, '0')}`;

  it('参照の取り寄せの結果は512件を超えたら古いものから忘れ、忘れた id の本文は入れる', async () => {
    const stored = new Map<string, string>();
    for (let n = 0; n <= REMEMBERED; n += 1) stored.set(idOf(n), `本文${String(n)}`);
    const { stores, fake } = await setup(stored);
    for (let n = 0; n <= REMEMBERED; n += 1) {
      fake.emit({ type: 'archive', managerId: job.id, ref: { id: idOf(n), chars: 4 } });
    }
    await vi.waitFor(async () => expect(await archiveIdsOf(stores)).toHaveLength(REMEMBERED + 1));

    // 最も古い id（0 番）は忘れられている: 本文が来れば入れる。最も新しい id は覚えている: 入れない
    fake.emit({ type: 'archive', managerId: job.id, id: idOf(0), body: '忘れた id の本文' });
    fake.emit({
      type: 'archive',
      managerId: job.id,
      id: idOf(REMEMBERED),
      body: '覚えた id の本文',
    });
    const ids = await settleWith(stores, fake, REMEMBERED + 3);
    const reads = await Promise.all(ids.map((id) => stores.archive.read(id)));
    const texts = reads.map((read) => (read.kind === 'body' ? read.body : undefined));
    expect(texts).toContain('忘れた id の本文');
    expect(texts).not.toContain('覚えた id の本文');
  });

  it('本文で届いた id は512件を超えたら古いものから忘れ、忘れた id への参照の取り寄せが「無い」で落ちたら跡を残す', async () => {
    const lines: string[] = [];
    setStderrSinkForTesting((line) => lines.push(line));
    try {
      const { stores, fake } = await setup(new Map());
      for (let n = 0; n <= REMEMBERED; n += 1) {
        fake.emit({ type: 'archive', managerId: job.id, id: idOf(n), body: `本文${String(n)}` });
      }
      await vi.waitFor(async () => expect(await archiveIdsOf(stores)).toHaveLength(REMEMBERED + 1));

      // 覚えている id（最も新しい）への参照が落ちても跡は出ない
      fake.emit({ type: 'archive', managerId: job.id, ref: { id: idOf(REMEMBERED), chars: 4 } });
      await settleWith(stores, fake, REMEMBERED + 2);
      expect(lines.join('')).not.toContain('トランスクリプトの退避');

      // 忘れた id（最も古い）への参照が落ちたら、落とした扱いにして跡を残す
      fake.emit({ type: 'archive', managerId: job.id, ref: { id: idOf(0), chars: 4 } });
      await vi.waitFor(() =>
        expect(
          lines.some((line) => line.includes('トランスクリプトの退避') && line.includes(idOf(0))),
        ).toBe(true),
      );
    } finally {
      setStderrSinkForTesting(null);
    }
  });

  it('本文も参照も無い退避の出来事は、置き場へ入れず、跡を残す', async () => {
    const lines: string[] = [];
    setStderrSinkForTesting((line) => lines.push(line));
    try {
      const { stores, fake } = await setup(new Map());
      fake.emit({ type: 'archive', managerId: job.id } as RunnerEvent);
      await vi.waitFor(() =>
        expect(
          lines.some(
            (line) =>
              line.includes('トランスクリプトの退避') &&
              line.includes('本文も参照も無い退避の出来事が届いた'),
          ),
        ).toBe(true),
      );
      expect(await archiveIdsOf(stores)).toEqual([]);
      expect(fake.fetches).toEqual([]);
    } finally {
      setStderrSinkForTesting(null);
    }
  });
});

describe('預けた退避を取りに行く呼び出しが落ちても、やり直して本文を置き場へ入れる', () => {
  it('⭐ fetchArchive() が2回投げても、3回目で取れた本文を置き場へ入れ、runner に消させる', async () => {
    const stores = createMemoryStores();
    await stores.jobs.putJob(job);
    const fake = fakeRunner(new Map([[ARCHIVE_ID, '一時的に取れなかった生ログ']]));
    const fetchOnce = fake.runner.fetchArchive.bind(fake.runner);
    let attempts = 0;
    fake.runner.fetchArchive = async (managerId, archiveId) => {
      attempts += 1;
      if (attempts <= 2) throw new Error(`fetch failed（${String(attempts)} 回目）`);
      return fetchOnce(managerId, archiveId);
    };
    pool = createManagerPool({
      stores,
      post: () => undefined,
      runners: createRunnerRegistry([fake.runner]),
    });
    await pool.restore();

    // やり直しの待ち（既定 1 秒・5 秒）は偽の時計で進める。
    vi.useFakeTimers();
    try {
      fake.emit({ type: 'archive', managerId: job.id, ref: { id: ARCHIVE_ID, chars: 13 } });
      await vi.advanceTimersByTimeAsync(1_000 + 5_000);
    } finally {
      vi.useRealTimers();
    }

    await vi.waitFor(async () => expect(await archiveIdsOf(stores)).toHaveLength(1));
    const [archiveId] = await archiveIdsOf(stores);
    expect(await stores.archive.read(archiveId!)).toEqual({
      kind: 'body',
      body: '一時的に取れなかった生ログ',
    });
    expect(attempts).toBe(3);
    await vi.waitFor(() => expect(fake.deletes).toEqual([`${job.id}/${ARCHIVE_ID}`]));
  });

  it('やり直しの回数を使い切ったら、置き場へ入れず、消させもせず、跡を残す', async () => {
    const lines: string[] = [];
    setStderrSinkForTesting((line) => lines.push(line));
    try {
      const stores = createMemoryStores();
      await stores.jobs.putJob(job);
      const fake = fakeRunner(new Map([[ARCHIVE_ID, '取れない']]));
      let attempts = 0;
      fake.runner.fetchArchive = async () => {
        attempts += 1;
        throw new Error('fetch failed');
      };
      pool = createManagerPool({
        stores,
        post: () => undefined,
        runners: createRunnerRegistry([fake.runner]),
      });
      await pool.restore();

      // やり直しの待ち（既定 1・5・30・120 秒の4回）は偽の時計で進める。
      vi.useFakeTimers();
      try {
        fake.emit({ type: 'archive', managerId: job.id, ref: { id: ARCHIVE_ID, chars: 4 } });
        await vi.advanceTimersByTimeAsync(1_000 + 5_000 + 30_000 + 120_000);
      } finally {
        vi.useRealTimers();
      }

      await vi.waitFor(() =>
        expect(
          lines.some(
            (line) =>
              line.includes('トランスクリプトの退避') &&
              !line.includes('やり直す') &&
              line.includes(ARCHIVE_ID),
          ),
        ).toBe(true),
      );
      expect(attempts).toBe(5);
      expect(await archiveIdsOf(stores)).toEqual([]);
      expect(fake.deletes).toEqual([]);
    } finally {
      setStderrSinkForTesting(null);
    }
  });
});
