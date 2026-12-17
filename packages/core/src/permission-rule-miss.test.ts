import { describe, expect, it } from 'vitest';

import {
  describePermissionRuleMissCause,
  explainPermissionRuleMiss,
  firstShellHazard,
  hasUnquotedShellMetacharacters,
  matchPermissionRule,
} from './permission-rule.js';

const MERGE = 'Bash(gh pr merge:*)';
const SHA = '0123456789abcdef0123456789abcdef01234567';

describe('照合が外れた理由（explainPermissionRuleMiss。#5431）', () => {
  it('一致するコマンドには理由を返さない（-R が規則の語の後ろにある報告の形）', () => {
    const command = `gh pr merge 123 -R owner/repo --squash --match-head-commit ${SHA}`;
    expect(matchPermissionRule(MERGE, command)).toBe(true);
    expect(explainPermissionRuleMiss(MERGE, command)).toBeUndefined();
  });

  it.each([
    ['改行（引用符の中）', `gh pr merge 1 --squash --body "a\nb"`, 'newline'],
    [
      '二重引用符の中の $',
      'gh pr merge 1 --squash --body "costs $5"',
      'expansion-in-double-quotes',
    ],
    [
      '二重引用符の中のバッククォート',
      'gh pr merge 1 --body "see `x`"',
      'expansion-in-double-quotes',
    ],
    ['引用符の外の #', 'gh pr merge 1 --subject note #12', 'unquoted-hash'],
    ['引用符の外の区切り', 'gh pr merge 1 --squash; echo done', 'unquoted-metacharacter'],
    ['閉じていない引用符', 'gh pr merge 1 --body "open', 'unclosed-quote'],
  ] as const)('%s: シェルの文字で外れた', (_label, command, hazard) => {
    expect(matchPermissionRule(MERGE, command)).toBe(false);
    expect(explainPermissionRuleMiss(MERGE, command)).toEqual({ kind: 'shell', hazard });
  });

  it.each([
    ['timeout の前置き', 'timeout 60 gh pr merge 1 --squash'],
    ['変数の代入の前置き', 'GH_TOKEN=x gh pr merge 1 --squash'],
    ['cd と && の前置き', 'cd /tmp/x && gh pr merge 1 --squash'],
  ])('%s: 規則の語が先頭に無い', (_label, command) => {
    expect(matchPermissionRule(MERGE, command)).toBe(false);
    expect(explainPermissionRuleMiss(MERGE, command)).toEqual({ kind: 'leading-words' });
  });

  it('-R が規則の語の間（gh の直後）にある: オプションが挟まっている', () => {
    const command = `gh -R owner/repo pr merge 123 --squash --match-head-commit ${SHA}`;
    expect(matchPermissionRule(MERGE, command)).toBe(false);
    expect(explainPermissionRuleMiss(MERGE, command)).toEqual({ kind: 'options-between-words' });
  });

  it('遠いコマンドには理由を返さない（近い外れだけを言う）', () => {
    expect(explainPermissionRuleMiss(MERGE, 'gh pr view 1')).toBeUndefined();
    expect(explainPermissionRuleMiss(MERGE, 'git push origin main')).toBeUndefined();
    expect(explainPermissionRuleMiss(MERGE, 'gh pr mergeable 1')).toBeUndefined();
  });

  it('完全一致の規則: 前置きは近い外れ、後ろに語が残るものは近くない', () => {
    const exact = 'Bash(gh pr list)';
    expect(explainPermissionRuleMiss(exact, 'timeout 5 gh pr list')).toEqual({
      kind: 'leading-words',
    });
    expect(explainPermissionRuleMiss(exact, 'timeout 5 gh pr list --limit 3')).toBeUndefined();
    // 完全一致の規則はシェルの文字を含めないので、字面が一致したまま区切り文字で外れる形は起きない
    expect(explainPermissionRuleMiss(exact, 'gh pr list # x')).toBeUndefined();
  });

  it('壊れた規則には理由を返さない', () => {
    expect(explainPermissionRuleMiss('Bash()', 'gh pr merge 1')).toBeUndefined();
    expect(explainPermissionRuleMiss('Read(x)', 'gh pr merge 1')).toBeUndefined();
  });

  it('説明文はコマンドの本文を含まない（種類ごとの固定の文）', () => {
    const command = 'gh pr merge 1 --body "secret-ish-token-value\nmore"';
    const cause = explainPermissionRuleMiss(MERGE, command);
    if (cause === undefined) throw new Error('理由が返らない');
    const text = describePermissionRuleMissCause(cause);
    expect(text).toContain('改行');
    expect(text).not.toContain('secret-ish-token-value');
  });
});

describe('firstShellHazard は hasUnquotedShellMetacharacters と同じ判定である', () => {
  it.each([
    'gh pr merge 1',
    'gh pr merge 1 --subject "feat: x (#6354)"',
    "gh pr merge 1 --body 'a $b'",
    'gh pr merge 1 --body "a $b"',
    'a\nb',
    'a # b',
    "a 'b",
    'a | b',
    'a\\ b',
    '"a\\"b"',
    '',
  ])('%j', (command) => {
    expect(firstShellHazard(command) !== undefined).toBe(hasUnquotedShellMetacharacters(command));
  });
});
