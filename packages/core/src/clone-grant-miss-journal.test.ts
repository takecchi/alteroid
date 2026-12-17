import type { SDKMessage } from '@anthropic-ai/claude-agent-sdk';
import { describe, expect, it } from 'vitest';

import { CloneDenialJournal } from './clone-denial-journal.js';
import { setup, waitForDone } from './clone-test-harness.js';
import type { FakeCall, Setup } from './clone-test-harness.js';
import { describePermissionEvidence } from './clone-tools-approval.js';
import type { Stores } from './store.js';
import { createMemoryStores, humanMessage } from './testing.js';

/**
 * 人間が承認した許可に一致しなかった Bash が止められたとき、拒否の行に「どの許可に近く、何で外れたか」を添える（#5431）。
 * 走行中の拒否の合図（`system/permission_denied`）は入力を持たない（SDK の型 `SDKPermissionDeniedMessage` に `tool_input` の欄が無い）ので、
 * 外れた理由は PreToolUse で決めて `tool_use_id` で拒否へ結ぶ。合図の形はこの試験でも入力の無い形にそろえる。
 */

const SHA = '0123456789abcdef0123456789abcdef01234567';

const GRANT = {
  id: 'grant-merge',
  rule: 'Bash(gh pr merge:*)',
  allows: ['gh pr merge 1 --squash'],
  denies: ['gh pr view 1'],
  approvalId: 'ap-merge',
  answer: '許可します',
  grantedAt: '2026-12-17T00:00:00.000Z',
  route: { principalKind: 'account' as const, accountId: 'acc-1' },
};

// 本物の live の合図の形: tool_use_id はあり、入力は無い
const liveDenial = (toolUseId: string): SDKMessage =>
  ({
    type: 'system',
    subtype: 'permission_denied',
    tool_name: 'Bash',
    tool_use_id: toolUseId,
    decision_reason: '[Destructive or Unwanted Actions]',
    decision_reason_type: 'classifier',
    message: 'Permission for this action was denied by the Claude Code auto mode classifier.',
  }) as unknown as SDKMessage;

async function openWithGrant(secondTurnLive: SDKMessage[], grants = [GRANT]) {
  let turns = 0;
  const s = setup(undefined, createMemoryStores(), {
    beforeAssistant: () => {
      turns += 1;
      return turns === 2 ? secondTurnLive : [];
    },
  });
  for (const grant of grants) await s.stores.permissionGrants.put(grant);
  s.clone.post(humanMessage('やあ'));
  await waitForDone(s.events);
  const options = (s.calls[0] as FakeCall).options;
  const preToolUse = options.hooks?.PreToolUse?.[0]?.hooks?.[0];
  const postToolUse = options.hooks?.PostToolUse?.[0]?.hooks?.[0];
  if (preToolUse === undefined || postToolUse === undefined) throw new Error('フックが無い');
  const pre = (toolUseId: string, command: string) =>
    preToolUse(
      { tool_name: 'Bash', tool_input: { command }, tool_use_id: toolUseId } as never,
      undefined,
      {} as never,
    ) as Promise<{ hookSpecificOutput?: { permissionDecision?: string } }>;
  const post = (toolUseId: string, command: string) =>
    postToolUse(
      {
        tool_name: 'Bash',
        tool_use_id: toolUseId,
        tool_input: { command },
        tool_response: { output: 'ok' },
      } as never,
      undefined,
      {} as never,
    );
  return { s, pre, post };
}

async function secondTurn(s: Setup): Promise<void> {
  s.events.length = 0;
  s.clone.post(humanMessage('two'));
  await waitForDone(s.events);
}

async function selfLines(stores: Stores, mark: string): Promise<string[]> {
  const rows = await stores.journal.list({ types: ['exchange'], with: ['self'] });
  return rows
    .map((row) => (row.type === 'exchange' ? row.text : ''))
    .filter((text) => text.includes(mark))
    .reverse();
}

describe('拒否の合図が入力を持たなくても、PreToolUse の allow との突き合わせは tool_use_id で効く（#5431 の見分けの前提）', () => {
  it('許可に一致して allow → 入力の無い live の拒否 → 「allow を返したのに拒否された」の行が出る', async () => {
    const command = `gh pr merge 123 -R owner/repo --squash --match-head-commit ${SHA}`;
    const { s, pre } = await openWithGrant([liveDenial('tu-funnel')]);
    expect((await pre('tu-funnel', command)).hookSpecificOutput?.permissionDecision).toBe('allow');
    await secondTurn(s);
    await s.clone.stop();

    const lines = await selfLines(s.stores, 'PreToolUse が allow を返したのに');
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('Bash(gh pr merge:*)（grant grant-merge）');
    expect(lines[0]).toContain('合図の出所: live');
  });
});

describe('許可に近いが外れた Bash の拒否には、外れた理由を添える（#5431）', () => {
  it('改行で外れた: 拒否の行に許可の id・規則・理由・先頭の語・文字数が載り、本文は載らない（全文）', async () => {
    const command = 'gh pr merge 7 --squash --body "line-one\nline-two-private"';
    const { s, pre } = await openWithGrant([liveDenial('tu-nl')]);
    expect((await pre('tu-nl', command)).hookSpecificOutput).toBeUndefined();
    await secondTurn(s);
    await s.clone.stop();

    expect(await selfLines(s.stores, '確認へ上がらずに止められた')).toEqual([
      '[判断] Bash の実行が、確認へ上がらずに止められた（分類: classifier / 理由: [Destructive or Unwanted Actions] / モデルへの拒否文: Permission for this action was denied by the Claude Code auto mode classifier.）。止められたのは クローン本体 の手（合図の出所: live）。入力の形: 入力は付いていない（走行中の合図には入力の欄が無い。ターン終わりの記録が届けば、続く note に形だけ残る）。' +
        `許可の照合: 人間が承認した許可 grant-merge の規則 Bash(gh pr merge:*) に近いが、一致しなかった（外れた理由: 改行が在る（引用符の中の改行も外す。本文は --body-file で渡す）。先頭の語: gh / 文字数: ${String(command.length)}）。この呼び出しは許可では通らず、分類器の判定になった。` +
        '許可モードは auto で、この層に確認を回す相手は居ない。',
    ]);
    const all = (await s.stores.journal.list({ types: ['exchange'] }))
      .map((row) => (row.type === 'exchange' ? row.text : ''))
      .join('\n');
    expect(all).not.toContain('line-two-private');
    expect(all).not.toContain('pr merge 7');
  });

  it.each([
    ['前置き', 'timeout 60 gh pr merge 1 --squash', '規則の語が先頭に無い'],
    [
      '-R の位置',
      `gh -R owner/repo pr merge 1 --squash --match-head-commit ${SHA}`,
      '規則の語の間にオプションが挟まっている',
    ],
    ['引用符の外の #', 'gh pr merge 1 --subject note #12', '引用符の外に # が在る'],
    ['二重引用符の中の $', 'gh pr merge 1 --body "cost $5"', '二重引用符の中に $'],
  ])('%s で外れた理由が載る', async (_label, command, cause) => {
    const { s, pre } = await openWithGrant([liveDenial('tu-x')]);
    await pre('tu-x', command);
    await secondTurn(s);
    await s.clone.stop();

    const lines = await selfLines(s.stores, '確認へ上がらずに止められた');
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain(
      '許可 grant-merge の規則 Bash(gh pr merge:*) に近いが、一致しなかった',
    );
    expect(lines[0]).toContain(cause);
  });

  it('どの許可にも近くない Bash の拒否には「近い規則も無かった」と添える', async () => {
    const { s, pre } = await openWithGrant([liveDenial('tu-far')]);
    await pre('tu-far', 'git push origin main');
    await secondTurn(s);
    await s.clone.stop();

    const lines = await selfLines(s.stores, '確認へ上がらずに止められた');
    expect(lines[0]).toContain(
      '許可の照合: 生きている許可 1 件のどれにも一致せず、近い規則も無かった（先頭の語: git / 文字数: 20）。',
    );
  });

  it('生きている許可が無ければ何も添えない（許可を持たない器の行は変わらない）', async () => {
    const { s, pre } = await openWithGrant([liveDenial('tu-none')], []);
    await pre('tu-none', 'gh pr merge 1 --body "a\nb"');
    await secondTurn(s);
    await s.clone.stop();

    const lines = await selfLines(s.stores, '確認へ上がらずに止められた');
    expect(lines).toHaveLength(1);
    expect(lines[0]).not.toContain('許可の照合');
  });

  it('決着した（PostToolUse が来た）呼び出しの控えは、同じ id の拒否に添えない', async () => {
    const command = 'gh pr merge 1 --body "a\nb"';
    const { s, pre, post } = await openWithGrant([liveDenial('tu-settled')]);
    await pre('tu-settled', command);
    await post('tu-settled', command);
    await secondTurn(s);
    await s.clone.stop();

    const lines = await selfLines(s.stores, '確認へ上がらずに止められた');
    expect(lines).toHaveLength(1);
    expect(lines[0]).not.toContain('許可の照合');
  });
});

describe('人間への問い（request_permission の「直前の拒否」）にも、外れた理由が載る（#5431）', () => {
  it('入力の無い live の拒否でも、PreToolUse で控えた先頭の語で照合でき、外れた理由が問いの文に載る', async () => {
    const journal = new CloneDenialJournal({
      journal: async () => undefined,
      permissionMode: () => 'auto',
    });
    journal.rememberGrantMiss('tu-ask', {
      kind: 'near',
      grantId: 'grant-merge',
      rule: 'Bash(gh pr merge:*)',
      cause: '改行が在る（引用符の中の改行も外す。本文は --body-file で渡す）',
      headWord: 'gh',
      chars: 30,
    });
    await journal.noteDenial(
      {
        tool: 'Bash',
        toolUseId: 'tu-ask',
        reasonType: 'classifier',
        reason: '[Destructive or Unwanted Actions]',
      },
      'live',
    );

    const evidence = describePermissionEvidence('Bash(gh pr merge:*)', () =>
      journal.recentDenials(),
    );
    expect(evidence).toContain('先頭の語 gh');
    expect(evidence).toContain(
      '（ここからは器の原文ではない） 許可の照合: 人間が承認した許可 grant-merge の規則 Bash(gh pr merge:*) に近いが、一致しなかった',
    );
    expect(evidence).toContain('改行が在る');
  });

  it('控えが無い拒否の問いの文は変わらない（照合の文を足さない）', async () => {
    const journal = new CloneDenialJournal({
      journal: async () => undefined,
      permissionMode: () => 'auto',
    });
    await journal.noteDenial(
      { tool: 'Bash', toolUseId: 'tu-plain', input: { command: 'gh pr merge 1' } },
      'result',
    );
    const evidence = describePermissionEvidence('Bash(gh pr merge:*)', () =>
      journal.recentDenials(),
    );
    expect(evidence).toContain('先頭の語 gh');
    expect(evidence).not.toContain('許可の照合');
  });
});
