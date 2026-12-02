import { describe, expect, it } from 'vitest';

import { inspectBashCommand } from './bash-wait-guard.js';

// 引用符の中の文の語「tail」と、別の引数の `-f` を結んで「tail -f の形」と断っていた（#4976 の判定の誤検知）。
// tail の追従のフラグは、tail と引用の同じ側に在るものだけを数える。引用符の中の命令（`bash -c "tail -f x"`）と、上限の無い tail -f は今までどおり止める。

describe('引用符の中の語の tail と、別の引数の -f を結ばない', () => {
  it.each([
    [
      'gh api の -f の値の文に tail が在る',
      'gh api -X POST repos/x/y/pulls -f title="ログの tail の出力を直す" -f head=fix/x -f base=main',
    ],
    ['単引用符の値の文', "gh api -X POST repos/x/y/issues -f title='tail の出力' -f body=x"],
    ['--follow を持つ別の命令の引数', 'curl -d "see tail output" --follow-redirects x'],
    ['値の文の後ろの --follow', 'gh api repos/x/y -f q="tail of log" --follow'],
    ['引用符の中の -f は tail のフラグではない', 'tail -n 5 "my -f file"'],
  ])('%s: %s', (_label, command) => {
    expect(inspectBashCommand(command)).toEqual({ blocked: false });
  });
});

describe('上限の無い tail -f は今までどおり止める', () => {
  it.each([
    ['素の tail -f', 'tail -f file'],
    ['パイプの右の tail -f', 'cat x.log | tail -f'],
    ['timeout の無い --follow=name', 'tail --follow=name x.log'],
    ['引用符の中の命令の tail -f', 'bash -c "tail -f x.log"'],
    ['単引用符の中の命令の tail -f', "ssh host 'tail -f /var/log/x.log'"],
    ['引用符で包んだ -f', 'tail "-f" x.log'],
    [
      '値の文に tail が在っても、後ろに本物の tail -f',
      'gh api -f title="tail の出力" repos/x/y; tail -f x.log',
    ],
    [
      '値の文に tail が在り、&& の後ろに本物の tail -F',
      'gh api -f title="tail の出力" repos/x/y && tail -F x.log',
    ],
    ['引用符の中の命令の --follow', 'bash -c "tail --follow=name x.log"'],
  ])('%s: %s', (_label, command) => {
    const verdict = inspectBashCommand(command);
    expect(verdict.blocked).toBe(true);
    if (!verdict.blocked) throw new Error('unreachable');
    expect(verdict.form).toBe('tail-f');
  });
});
