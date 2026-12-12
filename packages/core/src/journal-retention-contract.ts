import type { JournalRetentionClass } from './journal-retention.js';
import type { JournalEntryInput } from './schema.js';
import type { JournalStore } from './store.js';

// vitest に依存しない素の非同期関数にする: storage-fs / storage-pg へ vitest を持ち込まないため。
// 行の `at` は `append` が `new Date()` で決めるので、呼び手が時計を差し替える口（`setNow`）を渡す（vitest なら `vi.setSystemTime`）。
// 空の器に当てること: 期待値は「この契約が積んだ行だけ」から導く（他の行が在ると数えが合わない）。
type JournalStoreRetentionContractSubject = Pick<
  JournalStore,
  | 'append'
  | 'list'
  | 'oldestAt'
  | 'retentionStats'
  | 'retentionThroughAt'
  | 'toolUseCounts'
  | 'pruneRetentionBatch'
>;

function fail(property: string, detail: string): never {
  throw new Error(`JournalStore の保持期間の契約（${property}）が破れている — ${detail}`);
}

const FAR_FUTURE = new Date('2100-01-01T00:00:00.000Z');
const FAR_PAST = new Date('2000-01-01T00:00:00.000Z');

interface Seeded {
  name: string;
  id: string;
  at: string;
}

export async function verifyJournalStoreRetentionContract(
  journal: JournalStoreRetentionContractSubject,
  options: { setNow: (iso: string) => void },
): Promise<void> {
  const seeded: Seeded[] = [];
  const pending: { row: Seeded; input: JournalEntryInput }[] = [];
  // 行は先に登録し、まとめて時刻の順（同着は登録の順）に積む: インメモリ・fs の地平（`oldestAt`）は「積んだ順の先頭」で引くので、実運用と同じく積む順を時刻の順にそろえる
  const put = (name: string, at: string, input: JournalEntryInput): Seeded => {
    const row: Seeded = { name, id: '', at };
    seeded.push(row);
    pending.push({ row, input });
    return row;
  };
  const flush = async (): Promise<void> => {
    const ordered = pending
      .map((item, index) => ({ item, index }))
      .sort((a, b) => Date.parse(a.item.row.at) - Date.parse(b.item.row.at) || a.index - b.index);
    for (const { item } of ordered) {
      options.setNow(item.row.at);
      const entry = await journal.append(item.input);
      if (entry.at !== item.row.at) {
        fail(
          '前提',
          `${item.row.name} の at を ${item.row.at} にできなかった（実際は ${entry.at}）`,
        );
      }
      item.row.id = entry.id;
    }
  };
  const toolUse = (name: string, at: string, actor: string, tool: string) =>
    put(name, at, { type: 'tool_use', actor, tool, input: { n: name } });
  const timing = (name: string, at: string) =>
    put(name, at, {
      type: 'turn_timing',
      triggers: [],
      batchSize: 1,
      kinds: ['normal'],
      succeeded: true,
      totalMs: 1,
      phases: {},
    });
  const selfEvent = (name: string, at: string, source: string) =>
    put(name, at, { type: 'external_event', source, summary: name });

  const t0 = toolUse('t0', '2025-12-30T00:00:00.000Z', 'clone', 'Bash');
  const t1 = toolUse('t1', '2026-01-01T23:59:59.999Z', 'clone', 'Bash');
  const t2 = toolUse('t2', '2026-01-02T00:00:00.000Z', 'clone', 'Bash');
  // t2 と同じ時刻（同着）。書いた順は t2 → t3
  const t3 = toolUse('t3', '2026-01-02T00:00:00.000Z', 'worker', 'Read');
  const t4 = toolUse('t4', '2026-01-02T12:00:00.000Z', 'clone', 'Bash');
  const t5 = toolUse('t5', '2026-01-03T00:00:00.000Z', 'clone', 'Read');
  const t6 = toolUse('t6', '2026-01-05T00:00:00.000Z', 'clone', 'Bash');

  const m1 = timing('m1', '2026-01-02T01:00:00.000Z');
  const m2 = put('m2', '2026-01-03T01:00:00.000Z', {
    type: 'http_timing',
    windowStartedAt: '2026-01-03T00:50:00.000Z',
    windowMs: 600_000,
    requests: 0,
    routes: [],
    slowest: [],
  });
  const m3 = timing('m3', '2026-01-04T01:00:00.000Z');
  const m4 = timing('m4', '2026-01-06T01:00:00.000Z');

  const s1 = selfEvent('s1', '2026-01-02T02:00:00.000Z', 'runner');
  const s2 = selfEvent('s2', '2026-01-03T02:00:00.000Z', 'loop-stall');
  const s3 = selfEvent('s3', '2026-01-04T02:00:00.000Z', 'runner');

  // 守る行。どの区分の掃除でも1行も消えない。時刻は区分の行と混ぜる（掃除の範囲の中にも外にも置く）
  const protectedRows: Seeded[] = [];
  const guard = (name: string, at: string, input: JournalEntryInput): void => {
    protectedRows.push(put(name, at, input));
  };
  guard('p-human-in', '2025-12-31T00:00:00.000Z', {
    type: 'exchange',
    with: 'human',
    role: 'inbound',
    text: 'h',
    conversationId: 'retention-contract-conv',
  });
  guard('p-human-out', '2026-01-02T03:00:00.000Z', {
    type: 'exchange',
    with: 'human',
    role: 'outbound',
    text: 'h',
    conversationId: 'retention-contract-conv',
  });
  guard('p-manager', '2026-01-02T03:00:00.000Z', {
    type: 'exchange',
    with: 'manager',
    role: 'outbound',
    text: 'm',
  });
  guard('p-self', '2026-01-03T03:00:00.000Z', {
    type: 'exchange',
    with: 'self',
    role: 'outbound',
    text: 's',
  });
  guard('p-decision', '2026-01-02T03:00:00.000Z', {
    type: 'decision',
    decision: 'd',
    grounds: 'g',
  });
  guard('p-escalation', '2026-01-03T03:00:00.000Z', {
    type: 'escalation',
    question: 'q',
    approvalId: 'retention-contract-approval',
  });
  guard('p-memory', '2026-01-02T03:00:00.000Z', {
    type: 'memory_update',
    slug: 'retention-contract',
    cause: 'clone',
    summary: 's',
  });
  guard('p-daily-report', '2026-01-03T03:00:00.000Z', {
    type: 'daily_report',
    date: '2026-01-02',
    body: 'b',
  });
  guard('p-conversation-deleted', '2026-01-02T03:00:00.000Z', {
    type: 'conversation_deleted',
    deletedConversationId: 'retention-contract-no-such-conversation',
    deletedBy: 'operator',
    hiddenCount: 0,
  });
  guard('p-token-rotation', '2026-01-02T03:00:00.000Z', {
    type: 'token_rotation',
    event: 'rotated',
    text: 't',
  });
  // 承認に結び付く tool_use: 区分の tool_use と同じ actor・tool・時刻帯に置く（件数にも入れない）
  guard('p-tool-use-approved', '2026-01-02T04:00:00.000Z', {
    type: 'tool_use',
    actor: 'clone',
    tool: 'Bash',
    input: { n: 'approved' },
    answeredApprovalId: 'retention-contract-approval',
  });
  // 外部連携の合図（source が自己診断の名前でも、鍵が配達した印 `via` を持てば連携の合図）
  guard('p-external', '2026-01-02T04:00:00.000Z', {
    type: 'external_event',
    source: 'github',
    summary: 'e',
  });
  guard('p-external-runner-via', '2026-01-02T04:00:00.000Z', {
    type: 'external_event',
    source: 'runner',
    summary: 'spoof',
    via: { keyId: 'retention-contract-key', name: 'k' },
  });
  guard('p-journal-retention', '2026-01-03T04:00:00.000Z', {
    type: 'journal_retention',
    mode: 'dry',
    phase: 'done',
    classes: [],
  });

  await flush();

  const ids = (rows: readonly Seeded[]): string => [...rows.map((row) => row.id)].sort().join(',');
  const names = (rows: readonly Seeded[]): string => rows.map((row) => row.name).join(',');
  const ms = (at: string): number => Date.parse(at);
  const byAt = (rows: readonly Seeded[]): Seeded[] =>
    rows
      .map((row, index) => ({ row, index }))
      .sort((a, b) => ms(a.row.at) - ms(b.row.at) || a.index - b.index)
      .map((x) => x.row);

  const classRows: Record<JournalRetentionClass, Seeded[]> = {
    tool_use: [t0, t1, t2, t3, t4, t5, t6],
    metrics: [m1, m2, m3, m4],
    system_events: [s1, s2, s3],
  };
  const deleted = new Set<string>();
  const live = (cls: JournalRetentionClass): Seeded[] =>
    classRows[cls].filter((row) => !deleted.has(row.id));
  const markDeleted = (rows: readonly Seeded[]): void => {
    for (const row of rows) deleted.add(row.id);
  };

  const survivors = async (): Promise<string> => {
    const rows = await journal.list();
    return rows
      .map((row) => row.id)
      .sort()
      .join(',');
  };
  const expectSurvivors = async (property: string, detail: string): Promise<void> => {
    const expected = ids(seeded.filter((row) => !deleted.has(row.id)));
    const actual = await survivors();
    if (actual !== expected) fail(property, `${detail}（残った行の id が期待と違う）`);
  };
  const expectHorizon = async (property: string): Promise<void> => {
    const remaining = seeded.filter((row) => !deleted.has(row.id));
    const oldest = byAt(remaining)[0]?.at ?? null;
    const actual = await journal.oldestAt();
    if (actual !== oldest) {
      fail(property, `消した後の地平（oldestAt）が [${actual}]、期待は [${oldest}]`);
    }
  };

  await expectSurvivors('前提', '積んだ行が全部読める');
  await expectHorizon('前提');

  // ---- retentionStats: 数え・境界・上限 ----
  const stats = journal.retentionStats.bind(journal);
  for (const cls of ['tool_use', 'metrics', 'system_events'] as const) {
    const rows = classRows[cls];
    const all = await stats(cls, FAR_FUTURE, 1000);
    if (all.target.count !== rows.length || all.target.capped || all.remaining.count !== 0) {
      fail(
        `${cls} の数え`,
        `before が最後の行より後ろなら対象は ${rows.length} 件・残りは 0 件のはずが target=${JSON.stringify(all.target)} remaining=${JSON.stringify(all.remaining)}（守る行を数えた・別の区分を数えた）`,
      );
    }
    const oldest = byAt(rows)[0]?.at ?? null;
    if (all.oldestAt !== oldest)
      fail(`${cls} の oldestAt`, `[${all.oldestAt}]、期待は [${oldest}]`);
    const none = await stats(cls, FAR_PAST, 1000);
    if (none.target.count !== 0 || none.remaining.count !== rows.length) {
      fail(`${cls} の数え`, `before が最初の行より前なら対象 0 件・残り ${rows.length} 件のはず`);
    }
    // before ちょうどの行は対象に含めない（`at < before`）、残る側に入れる
    for (const row of rows) {
      const older = rows.filter((other) => ms(other.at) < ms(row.at)).length;
      const edge = await stats(cls, new Date(row.at), 1000);
      if (edge.target.count !== older || edge.remaining.count !== rows.length - older) {
        fail(
          `${cls} の before の境界`,
          `before = ${row.at} で target=${edge.target.count} remaining=${edge.remaining.count}、期待は ${older} / ${rows.length - older}（ちょうどの時刻は対象に含めず、残す側へ入れる）`,
        );
      }
    }
  }
  // 上限: 打ち切ったら capped と上限の値、ちょうど届いただけなら capped でない
  const capped = await stats('tool_use', FAR_FUTURE, 3);
  if (!capped.target.capped || capped.target.count !== 3) {
    fail(
      '上限',
      `対象 ${classRows.tool_use.length} 件を上限 3 で数えて ${JSON.stringify(capped.target)}`,
    );
  }
  const exact = await stats('tool_use', FAR_FUTURE, classRows.tool_use.length);
  if (exact.target.capped || exact.target.count !== classRows.tool_use.length) {
    fail(
      '上限',
      `上限と同じ件数（${classRows.tool_use.length}）は capped にしない: ${JSON.stringify(exact.target)}`,
    );
  }
  const cappedRemaining = await stats('tool_use', FAR_PAST, 2);
  if (!cappedRemaining.remaining.capped || cappedRemaining.remaining.count !== 2) {
    fail('上限', `remaining も同じ上限で打ち切る: ${JSON.stringify(cappedRemaining.remaining)}`);
  }

  // ---- retentionThroughAt ----
  const sortedTool = byAt(classRows.tool_use);
  const through = journal.retentionThroughAt.bind(journal);
  const expectThrough = async (
    property: string,
    before: Date,
    maxRows: number,
    expected: string | null,
  ): Promise<void> => {
    const actual = await through('tool_use', before, maxRows);
    if (actual !== expected)
      fail(
        property,
        `maxRows=${maxRows} before=${before.toISOString()} で [${actual}]、期待は [${expected}]`,
      );
  };
  await expectThrough('throughAt', FAR_FUTURE, 1, sortedTool[0]?.at ?? null);
  await expectThrough('throughAt', FAR_FUTURE, 3, sortedTool[2]?.at ?? null);
  await expectThrough('throughAt', FAR_FUTURE, 1000, sortedTool.at(-1)?.at ?? null);
  await expectThrough('throughAt（対象なし）', FAR_PAST, 5, null);
  await expectThrough('throughAt（maxRows 0）', FAR_FUTURE, 0, null);
  // before の手前までしか数えない（t6 は before と同時刻なので対象外）
  await expectThrough('throughAt（before で切れる）', new Date(t6.at), 1000, t5.at);
  // 同着をまたいでも、行数で数えた先の行の時刻を返す（t2・t3 は同じ時刻）
  await expectThrough('throughAt（同着）', FAR_FUTURE, 4, t3.at);

  // ---- toolUseCounts ----
  const countKey = (rows: readonly { day: string; actor: string; tool: string; count: number }[]) =>
    rows
      .map((row) => `${row.day}|${row.actor}|${row.tool}=${row.count}`)
      .sort()
      .join(' ');
  const toolMeta: Record<string, { actor: string; tool: string }> = {
    t0: { actor: 'clone', tool: 'Bash' },
    t1: { actor: 'clone', tool: 'Bash' },
    t2: { actor: 'clone', tool: 'Bash' },
    t3: { actor: 'worker', tool: 'Read' },
    t4: { actor: 'clone', tool: 'Bash' },
    t5: { actor: 'clone', tool: 'Read' },
    t6: { actor: 'clone', tool: 'Bash' },
  };
  const expectedCounts = (afterAt: string | null, throughAt: string, before: Date): string => {
    const tally = new Map<string, number>();
    for (const row of classRows.tool_use) {
      const when = ms(row.at);
      if (afterAt !== null && when <= ms(afterAt)) continue;
      if (when > ms(throughAt) || when >= before.getTime()) continue;
      const meta = toolMeta[row.name];
      if (meta === undefined) continue;
      const key = `${new Date(when).toISOString().slice(0, 10)}|${meta.actor}|${meta.tool}`;
      tally.set(key, (tally.get(key) ?? 0) + 1);
    }
    return [...tally]
      .map(([key, n]) => `${key}=${n}`)
      .sort()
      .join(' ');
  };
  const expectCounts = async (
    property: string,
    afterAt: string | null,
    throughAt: string,
    before: Date,
    mustEqual?: string,
  ): Promise<void> => {
    const actual = countKey(await journal.toolUseCounts(afterAt, throughAt, before));
    const expected = expectedCounts(afterAt, throughAt, before);
    if (mustEqual !== undefined && expected !== mustEqual) {
      fail('前提', `${property} の期待値の導出が想定と違う [${expected}]`);
    }
    if (actual !== expected) fail(property, `[${actual}]、期待は [${expected}]`);
  };
  // 日（UTC）の切り方: t1（01-01 23:59:59.999Z）と t2（01-02 00:00:00.000Z）は別の日。承認に結び付く行は数えない
  await expectCounts(
    '全区間',
    null,
    t6.at,
    FAR_FUTURE,
    '2025-12-30|clone|Bash=1 2026-01-01|clone|Bash=1 2026-01-02|clone|Bash=2 2026-01-02|worker|Read=1 2026-01-03|clone|Read=1 2026-01-05|clone|Bash=1',
  );
  // 区間は (afterAt, throughAt]: afterAt の行は含めず、同着（t2・t3）もまとめて外れ、throughAt の行は含める
  await expectCounts(
    '下限は含めない',
    t2.at,
    t5.at,
    FAR_FUTURE,
    '2026-01-02|clone|Bash=1 2026-01-03|clone|Read=1',
  );
  await expectCounts(
    '上限は含める（同着の t3 も入る）',
    t1.at,
    t2.at,
    FAR_FUTURE,
    '2026-01-02|clone|Bash=1 2026-01-02|worker|Read=1',
  );
  await expectCounts('前の区間の続き', t5.at, t6.at, FAR_FUTURE, '2026-01-05|clone|Bash=1');
  // before より新しい行は throughAt の内でも数えない（`at < before`）
  await expectCounts(
    'before で切れる',
    null,
    t6.at,
    new Date(t5.at),
    '2025-12-30|clone|Bash=1 2026-01-01|clone|Bash=1 2026-01-02|clone|Bash=2 2026-01-02|worker|Read=1',
  );
  await expectCounts('空の区間', t6.at, t6.at, FAR_FUTURE, '');

  // 数えるだけでは何も消えない
  await expectSurvivors(
    '数えの副作用',
    '数える口（retentionStats / retentionThroughAt / toolUseCounts）が行を消した',
  );

  // ---- pruneRetentionBatch: tool_use（limit・境界・2回目・同着・古い順） ----
  const prune = journal.pruneRetentionBatch.bind(journal);
  // before = t6（t6 は残す）・throughAt = t4（t5 は範囲の外）・limit 2 → 古い順に t0, t1 だけ。書いた順ではなく at の順
  const first = await prune('tool_use', new Date(t6.at), t4.at, 2);
  if (first.deleted !== 2 || first.newestDeletedAt !== t1.at) {
    fail(
      'limit',
      `limit 2 で ${first.deleted} 件・newest=[${first.newestDeletedAt}]、期待は 2 件・[${t1.at}]（古い順に limit で止める）`,
    );
  }
  markDeleted([t0, t1]);
  await expectSurvivors('limit で止まる', '1回目で t0・t1 だけが消えるはず');
  await expectHorizon('消した後の地平（tool_use の最古を消した後）');
  // 2回目: 1回目が止めた所（t2 と t3 は同じ時刻）から続けて、同じ引数で残りを消す
  const second = await prune('tool_use', new Date(t6.at), t4.at, 2);
  if (second.deleted !== 2 || second.newestDeletedAt !== t3.at) {
    fail(
      '2回目',
      `${second.deleted} 件・newest=[${second.newestDeletedAt}]、期待は 2 件（t2・t3）・[${t3.at}]`,
    );
  }
  markDeleted([t2, t3]);
  await expectSurvivors('2回目', '同着の t2・t3 が2回目で消えるはず');
  const third = await prune('tool_use', new Date(t6.at), t4.at, 2);
  if (third.deleted !== 1 || third.newestDeletedAt !== t4.at) {
    fail(
      'throughAt は含める',
      `t4（throughAt ちょうど）が消えるはずが ${third.deleted} 件・[${third.newestDeletedAt}]`,
    );
  }
  markDeleted([t4]);
  const fourth = await prune('tool_use', new Date(t6.at), t4.at, 100);
  if (fourth.deleted !== 0 || fourth.newestDeletedAt !== null) {
    fail(
      '範囲の外は消さない',
      `throughAt より新しい t5・before ちょうどの t6 を消した: ${JSON.stringify(fourth)}`,
    );
  }
  await expectSurvivors('範囲の外', 't5 と t6 は残るはず');
  const statsAfter = await stats('tool_use', new Date(t6.at), 1000);
  if (
    statsAfter.target.count !== 1 ||
    statsAfter.remaining.count !== 1 ||
    statsAfter.oldestAt !== t5.at
  ) {
    fail(
      '消した後の数え',
      `target=1（t5）・remaining=1（t6）・oldestAt=${t5.at} のはずが ${JSON.stringify(statsAfter)}`,
    );
  }
  // 他の区分は動かない
  for (const cls of ['metrics', 'system_events'] as const) {
    const unchanged = await stats(cls, FAR_FUTURE, 1000);
    if (unchanged.target.count !== classRows[cls].length) {
      fail('区分の独立', `tool_use の掃除が ${cls} の行を消した`);
    }
  }

  // ---- metrics: before ちょうどは残す ----
  const metrics = await prune('metrics', new Date(m4.at), FAR_FUTURE.toISOString(), 100);
  if (metrics.deleted !== 3 || metrics.newestDeletedAt !== m3.at) {
    fail(
      'metrics',
      `${metrics.deleted} 件・newest=[${metrics.newestDeletedAt}]、期待は 3 件（m1〜m3。m4 は before ちょうどで残す）`,
    );
  }
  markDeleted([m1, m2, m3]);
  await expectSurvivors('metrics', 'm4 と、計測以外は残るはず');

  // ---- system_events: throughAt ちょうどは消す、鍵の配達は消さない ----
  const system = await prune('system_events', FAR_FUTURE, s2.at, 100);
  if (system.deleted !== 2 || system.newestDeletedAt !== s2.at) {
    fail(
      'system_events',
      `${system.deleted} 件・newest=[${system.newestDeletedAt}]、期待は 2 件（s1・s2。s3 は throughAt の外）`,
    );
  }
  markDeleted([s1, s2]);
  await expectSurvivors(
    'system_events',
    's3 と、外部連携の合図（source が github・via つき）は残るはず',
  );

  // ---- 全部を掃除しても、守る行は1行も消えない ----
  for (const cls of ['tool_use', 'metrics', 'system_events'] as const) {
    let rounds = 0;
    for (;;) {
      const result = await prune(cls, FAR_FUTURE, FAR_FUTURE.toISOString(), 2);
      if (result.deleted === 0) break;
      rounds += 1;
      if (rounds > 20) fail(cls, '掃除が終わらない（deleted が 0 にならない）');
    }
    markDeleted(classRows[cls]);
    if (live(cls).length !== 0) fail('前提', '期待の更新に失敗');
  }
  await expectSurvivors(
    '守る行',
    `どの区分の掃除でも消えない行（${names(protectedRows)}）が消えた、または区分の行が残った`,
  );
  const left = await survivors();
  if (left !== ids(protectedRows)) {
    fail('守る行', `全区分を掃除した後に残るのは守る行だけのはずが [${left}]`);
  }
  await expectHorizon('消した後の地平（全区分を掃除した後）');
  for (const cls of ['tool_use', 'metrics', 'system_events'] as const) {
    const empty = await stats(cls, FAR_FUTURE, 10);
    if (empty.target.count !== 0 || empty.remaining.count !== 0 || empty.oldestAt !== null) {
      fail('空の区分', `${cls} の数えが空にならない: ${JSON.stringify(empty)}`);
    }
  }
}
