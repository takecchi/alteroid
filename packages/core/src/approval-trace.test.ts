import { describe, expect, it } from 'vitest';

import {
  renderApprovalTrace,
  stampAnsweredApproval,
  traceApproval,
  type ApprovalTrace,
} from './approval-trace.js';
import {
  EXCHANGE_KIND_GAUGE_PREFIX,
  MEMORY_INDEX_REINJECTED_JOURNAL_HEAD,
} from './exchange-kind.js';
import { journalEntrySchema, type JournalEntryInput, type PendingApproval } from './schema.js';
import type { Stores } from './store.js';
import { createMemoryStores } from './testing.js';
import { createCloneTools } from './tools.js';
import { CLONE_ACTOR_ID } from './usage.js';

const RENDER = { budget: 8_000, summaryLimit: 200, detailHint: '（詳細の案内）' } as const;

function past(ms: number): string {
  return new Date(Date.now() - ms).toISOString();
}

async function answered(stores: Stores, id: string): Promise<PendingApproval> {
  const approval: PendingApproval = {
    id,
    createdAt: past(2_000),
    question: `質問 ${id}`,
    answeredAt: past(1_000),
    answer: `(b) でお願いします ${id}`,
  };
  await stores.jobs.putApproval(approval);
  await stores.journal.append({ type: 'escalation', question: approval.question, approvalId: id });
  await stores.journal.append({
    type: 'escalation',
    question: approval.question,
    approvalId: id,
    answeredAt: approval.answeredAt,
    answer: approval.answer,
  });
  return approval;
}

function turnStart(id: string, stamped: boolean): JournalEntryInput {
  return {
    type: 'exchange',
    with: 'self',
    role: 'inbound',
    text: `ターンの入力: human_answer approvalId=${id}（…）\n\n[system] …`,
    ...(stamped ? { answeredApprovalId: id } : {}),
  };
}

async function trace(stores: Stores, id: string): Promise<ApprovalTrace> {
  const found = await traceApproval(stores, id);
  if (found === null) throw new Error(`承認 ${id} が引けない`);
  return found;
}

describe('stampAnsweredApproval（印を立てる規則の1か所）', () => {
  it('答えのターンなら decision / memory_update / tool_use / outbound の exchange に印が立つ', () => {
    const inputs: JournalEntryInput[] = [
      { type: 'decision', decision: 'd', grounds: 'g' },
      { type: 'memory_update', slug: 'values', cause: 'clone', summary: 's' },
      { type: 'tool_use', actor: CLONE_ACTOR_ID, tool: 'Bash' },
      { type: 'exchange', with: 'self', role: 'outbound', text: 't' },
      { type: 'exchange', with: 'human', role: 'outbound', text: 't', conversationId: 'c' },
    ];
    for (const input of inputs) {
      expect(stampAnsweredApproval(input, 'ap-1')).toMatchObject({ answeredApprovalId: 'ap-1' });
    }
  });

  it('答えのターンでなければ（null）入力をそのまま返す——契約の反対側', () => {
    const input: JournalEntryInput = { type: 'decision', decision: 'd', grounds: 'g' };
    expect(stampAnsweredApproval(input, null)).toBe(input);
    expect(stampAnsweredApproval(input, null)).not.toHaveProperty('answeredApprovalId');
  });

  it('inbound の exchange と、行動でない型（escalation など）には立てない', () => {
    const inbound: JournalEntryInput = {
      type: 'exchange',
      with: 'human',
      role: 'inbound',
      text: 't',
    };
    const escalation: JournalEntryInput = { type: 'escalation', question: 'q', approvalId: 'x' };
    expect(stampAnsweredApproval(inbound, 'ap-1')).not.toHaveProperty('answeredApprovalId');
    expect(stampAnsweredApproval(escalation, 'ap-1')).not.toHaveProperty('answeredApprovalId');
  });
});

describe('journalEntrySchema — answeredApprovalId は後方互換', () => {
  it('欄の無い古い行がそのまま読め、在る行は欄を落とさずに読める', () => {
    const base = { id: 'j-1', at: '2026-09-01T00:00:00.000Z' };
    const old = journalEntrySchema.parse({
      ...base,
      type: 'decision',
      decision: 'd',
      grounds: 'g',
    });
    expect(old).not.toHaveProperty('answeredApprovalId');
    for (const entry of [
      { type: 'decision', decision: 'd', grounds: 'g' },
      { type: 'memory_update', slug: 'values', cause: 'clone', summary: 's' },
      { type: 'tool_use', actor: CLONE_ACTOR_ID, tool: 'Bash' },
      { type: 'exchange', with: 'self', role: 'outbound', text: 't' },
    ]) {
      expect(
        journalEntrySchema.parse({ ...base, ...entry, answeredApprovalId: 'ap-1' }),
      ).toHaveProperty('answeredApprovalId', 'ap-1');
    }
  });
});

describe('traceApproval — 対を読む（issue #847 の案B）', () => {
  it('知らない id は null（HTTP では 404、道具では「無い」）', async () => {
    expect(await traceApproval(createMemoryStores(), 'ap-none')).toBeNull();
  });

  it('未回答は unanswered で、「まだ答えが無い」と言う', async () => {
    const stores = createMemoryStores();
    await stores.jobs.putApproval({ id: 'ap-q', createdAt: past(1_000), question: '聞きたい' });
    await stores.journal.append({ type: 'escalation', question: '聞きたい', approvalId: 'ap-q' });
    const found = await trace(stores, 'ap-q');
    expect(found.state).toBe('unanswered');
    expect(found.questionEntry?.type).toBe('escalation');
    expect(renderApprovalTrace(found, RENDER)).toContain('まだ答えが無い');
  });

  it('印の付いた行動だけを、答えの後から古い順に対として並べる', async () => {
    const stores = createMemoryStores();
    await answered(stores, 'ap-1');
    await answered(stores, 'ap-2');
    await stores.journal.append(turnStart('ap-1', true));
    await stores.journal.append({
      type: 'decision',
      decision: 'b の方針で進める',
      grounds: '人間の答え',
      answeredApprovalId: 'ap-1',
    });
    await stores.journal.append({
      type: 'decision',
      decision: '別件',
      grounds: 'g',
      answeredApprovalId: 'ap-2',
    });
    await stores.journal.append({
      type: 'tool_use',
      actor: CLONE_ACTOR_ID,
      tool: 'Bash',
      input: { command: 'git status' },
      answeredApprovalId: 'ap-1',
    });

    const found = await trace(stores, 'ap-1');
    expect(found.state).toBe('paired');
    expect(found.answerEntry?.type).toBe('escalation');
    expect(found.turnStarts).toHaveLength(1);
    expect(found.actions.map((entry) => entry.type)).toEqual(['decision', 'tool_use']);
    const text = renderApprovalTrace(found, RENDER);
    expect(text).toContain('(b) でお願いします ap-1');
    expect(text).toContain('判断: b の方針で進める');
    expect(text).toContain('道具 Bash');
    expect(text).not.toContain('別件');
    expect(text).toContain('（詳細の案内）');
  });

  it('answeredVia が付いていれば答えの行に回答経路を出す。無ければ出さない', async () => {
    const stores = createMemoryStores();
    const approval = await answered(stores, 'ap-1');
    await stores.jobs.putApproval({
      ...approval,
      answeredVia: { kind: 'account', accountId: 'acc-1' },
    });
    const found = await trace(stores, 'ap-1');
    expect(renderApprovalTrace(found, RENDER)).toContain('（回答経路: account（acc-1））');

    const withoutVia = await answered(stores, 'ap-2');
    const foundWithoutVia = await trace(stores, 'ap-2');
    expect(withoutVia.answeredVia).toBeUndefined();
    expect(renderApprovalTrace(foundWithoutVia, RENDER)).not.toContain('回答経路');
  });

  it('印を持つ入口の後に行動が1件も無ければ no_actions で「記録されていない」と言う', async () => {
    const stores = createMemoryStores();
    await answered(stores, 'ap-1');
    await stores.journal.append(turnStart('ap-1', true));
    const found = await trace(stores, 'ap-1');
    expect(found.state).toBe('no_actions');
    expect(renderApprovalTrace(found, RENDER)).toContain(
      '答えの後にこの承認に紐づいた行動は記録されていない',
    );
  });

  it('入口の行が無ければ no_turn_start（「行動が無い」と同じ顔にしない）', async () => {
    const stores = createMemoryStores();
    await answered(stores, 'ap-1');
    const found = await trace(stores, 'ap-1');
    expect(found.state).toBe('no_turn_start');
    expect(renderApprovalTrace(found, RENDER)).toContain('ターンの入口の行が無い');
  });

  it('印の無い入口（記録を始める前の答え）は turn_before_recording で「記録していない」と言う', async () => {
    const stores = createMemoryStores();
    await answered(stores, 'ap-old');
    await stores.journal.append(turnStart('ap-old', false));
    await stores.journal.append({ type: 'tool_use', actor: CLONE_ACTOR_ID, tool: 'Bash' });
    const found = await trace(stores, 'ap-old');
    expect(found.state).toBe('turn_before_recording');
    expect(renderApprovalTrace(found, RENDER)).toContain('行動が無いのではなく、記録していない');
  });

  it('印を持つ入口の区間に印の無い行動が在れば unstamped_actions（記録が動いていない疑い）', async () => {
    const stores = createMemoryStores();
    await answered(stores, 'ap-1');
    await stores.journal.append(turnStart('ap-1', true));
    await stores.journal.append({ type: 'tool_use', actor: CLONE_ACTOR_ID, tool: 'Bash' });
    await stores.journal.append({ type: 'decision', decision: 'd', grounds: 'g' });
    await stores.journal.append({ type: 'exchange', with: 'human', role: 'inbound', text: '次' });
    await stores.journal.append({ type: 'tool_use', actor: CLONE_ACTOR_ID, tool: 'Read' });
    const found = await trace(stores, 'ap-1');
    expect(found.state).toBe('unstamped_actions');
    expect(found.unstampedInTurn).toBe(2);
    expect(renderApprovalTrace(found, RENDER)).toContain('記録が動いていない疑い');
  });

  it('蒸留の行動は区間の中でも「印の無い行動」に数えない（並行して走りうる）', async () => {
    const stores = createMemoryStores();
    await answered(stores, 'ap-1');
    await stores.journal.append(turnStart('ap-1', true));
    await stores.journal.append({
      type: 'tool_use',
      actor: `${CLONE_ACTOR_ID}:distill`,
      tool: 'Read',
    });
    await stores.journal.append({
      type: 'memory_update',
      slug: 'values',
      cause: 'distill',
      summary: 's',
    });
    expect((await trace(stores, 'ap-1')).state).toBe('no_actions');
  });

  it('記憶の索引を載せ直した観測の行は、区間の中でも行動に数えない（印も持たない）', async () => {
    const stores = createMemoryStores();
    await answered(stores, 'ap-1');
    await stores.journal.append(turnStart('ap-1', true));
    await stores.journal.append({
      type: 'exchange',
      with: 'self',
      role: 'outbound',
      text: `${MEMORY_INDEX_REINJECTED_JOURNAL_HEAD}（要約後。違った文書 1 件: values（内容が変わった））。載せ直した文字数 10。全文書数 2`,
    });
    expect((await trace(stores, 'ap-1')).state).toBe('no_actions');
  });

  it('個別の除外に無い計器の行（未読の拾い直し・枠の通知・消費の数え直し）も、区間の中で行動に数えない', async () => {
    const stores = createMemoryStores();
    await answered(stores, 'ap-1');
    await stores.journal.append(turnStart('ap-1', true));
    for (const body of [
      '未読の拾い直しを始める（claimPending が返した総数 3 件）',
      '利用上限に当たった（枠の通知）',
      '自分の消費の累積が数え直された（1.0000 → 0.5000）',
    ]) {
      await stores.journal.append({
        type: 'exchange',
        with: 'self',
        role: 'outbound',
        text: `${EXCHANGE_KIND_GAUGE_PREFIX}${body}`,
      });
    }
    const found = await trace(stores, 'ap-1');
    expect(found.state).toBe('no_actions');
    expect(found.unstampedInTurn).toBe(0);
  });

  it('計器の頭で始まらない outbound の行動は、区間の中で印が無ければ数える（計器の除外が広がりすぎない）', async () => {
    const stores = createMemoryStores();
    await answered(stores, 'ap-1');
    await stores.journal.append(turnStart('ap-1', true));
    await stores.journal.append({
      type: 'exchange',
      with: 'self',
      role: 'outbound',
      text: `${EXCHANGE_KIND_GAUGE_PREFIX}未読の拾い直しを始める（claimPending が返した総数 3 件）`,
    });
    await stores.journal.append({
      type: 'exchange',
      with: 'human',
      role: 'outbound',
      text: '[応答] 承知しました。進めます',
    });
    const found = await trace(stores, 'ap-1');
    expect(found.state).toBe('unstamped_actions');
    expect(found.unstampedInTurn).toBe(1);
  });

  it('人間への返事（with: human）の本文が計器の頭で始まっても、行動に数える（計器の行は self / manager でしか書かれない）', async () => {
    const stores = createMemoryStores();
    await answered(stores, 'ap-1');
    await stores.journal.append(turnStart('ap-1', true));
    await stores.journal.append({
      type: 'exchange',
      with: 'human',
      role: 'outbound',
      text: `${EXCHANGE_KIND_GAUGE_PREFIX}承知しました。進めます`,
    });
    const found = await trace(stores, 'ap-1');
    expect(found.state).toBe('unstamped_actions');
    expect(found.unstampedInTurn).toBe(1);
  });

  it('取り下げた件は withdrawn', async () => {
    const stores = createMemoryStores();
    await stores.jobs.putApproval({
      id: 'ap-w',
      createdAt: past(1_000),
      question: 'q',
      withdrawnAt: past(500),
      withdrawnReason: '不要になった',
    });
    expect((await trace(stores, 'ap-w')).state).toBe('withdrawn');
  });
});

describe('approval_trace（クローンの道具）', () => {
  it('同じ読み口を通り、知らない id には「無い」と答える', async () => {
    const stores = createMemoryStores();
    await answered(stores, 'ap-1');
    await stores.journal.append(turnStart('ap-1', true));
    await stores.journal.append({
      type: 'decision',
      decision: '答えに沿って進めた',
      grounds: 'g',
      answeredApprovalId: 'ap-1',
    });
    const tools = createCloneTools({
      stores,
      emit: () => undefined,
      memoryCause: () => 'clone',
      conversationId: () => undefined,
    });
    const found = tools.find((entry) => entry.name === 'approval_trace');
    if (!found) throw new Error('approval_trace という道具が無い');
    const call = async (id: string) => {
      const result = await found.handler({ id } as never, {});
      return (result.content ?? []).map((part) => ('text' in part ? part.text : '')).join('');
    };
    const reply = await call('ap-1');
    expect(reply).toContain('判断: 答えに沿って進めた');
    expect(reply).toContain('journal_read id=');
    expect(await call('ap-none')).toContain('承認 ap-none は無い');
  });

  it('行動が多くても予算で切り、切ったことと件数を言う', async () => {
    const stores = createMemoryStores();
    await answered(stores, 'ap-1');
    await stores.journal.append(turnStart('ap-1', true));
    for (let i = 0; i < 200; i += 1) {
      await stores.journal.append({
        type: 'tool_use',
        actor: CLONE_ACTOR_ID,
        tool: 'Bash',
        input: { command: `echo ${'x'.repeat(150)} ${i}` },
        answeredApprovalId: 'ap-1',
      });
    }
    const text = renderApprovalTrace(await trace(stores, 'ap-1'), RENDER);
    expect(text.length).toBeLessThan(12_000);
    expect(text).toContain('200 件');
    expect(text).toMatch(/…ほか \d+ 件は省略/);
  });
});

describe('保持期間で道具の記録を消した範囲にかかる承認', () => {
  const retentionDone = (newestDeletedAt: string): JournalEntryInput => ({
    type: 'journal_retention',
    mode: 'on',
    phase: 'done',
    classes: [
      {
        class: 'tool_use',
        days: 90,
        before: new Date().toISOString(),
        target: { count: 0, capped: false },
        remaining: { count: 0, capped: false },
        oldestAt: null,
        deleted: 3,
        newestDeletedAt,
        complete: true,
      },
    ],
  });

  it('答えの時刻が消した範囲にかかるなら、no_actions ではなく tool_use_pruned で「消したので判定できない」と言う', async () => {
    const stores = createMemoryStores();
    await answered(stores, 'ap-1');
    await stores.journal.append(turnStart('ap-1', true));
    await stores.journal.append(retentionDone(past(10)));
    const found = await trace(stores, 'ap-1');
    expect(found.state).toBe('tool_use_pruned');
    expect(found.toolUsePrunedThroughAt).not.toBeNull();
    const text = renderApprovalTrace(found, RENDER);
    expect(text).toContain('保持期間で道具の記録を消したので判定できない');
    expect(text).toContain('行動が無かったのではなく、記録を消した');
    expect(text).not.toContain('記録されていない');
  });

  it('消した範囲が答えより前なら従来どおり no_actions（消した範囲にかかっていない）', async () => {
    const stores = createMemoryStores();
    await answered(stores, 'ap-1');
    await stores.journal.append(turnStart('ap-1', true));
    await stores.journal.append(retentionDone(past(60_000)));
    const found = await trace(stores, 'ap-1');
    expect(found.state).toBe('no_actions');
    expect(found.toolUsePrunedThroughAt).toBeNull();
  });

  it('印を持つ行動が見つかる承認（paired）は、消した範囲にかかっていても paired のまま', async () => {
    const stores = createMemoryStores();
    await answered(stores, 'ap-1');
    await stores.journal.append(turnStart('ap-1', true));
    await stores.journal.append({
      type: 'tool_use',
      actor: CLONE_ACTOR_ID,
      tool: 'Bash',
      input: {},
      answeredApprovalId: 'ap-1',
    });
    await stores.journal.append(retentionDone(past(10)));
    expect((await trace(stores, 'ap-1')).state).toBe('paired');
  });
});
