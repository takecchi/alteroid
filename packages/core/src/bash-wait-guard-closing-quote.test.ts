import { describe, expect, it } from 'vitest';

import { inspectBashCommand } from './bash-wait-guard.js';

// 引数を実行しないコマンド（echo など）の引用符の中身を消すとき、閉じる引用符まで空白にしていた。
// 写しの上では開く引用符だけが残り、後ろの命令が全部引用の中に見えて、`echo "abc" && tail -f x.log` の本物の待ちを見落としていた。
// 待ちの判定（tail -f・ループ・gh run watch の背景）は、どれもこの写しの上で見るので、3つとも同じ形で確かめる。

describe('引用符の値を持つ echo などの後ろの、本物の待ちを止める', () => {
  it.each([
    ['tail-f', '&& の後ろの tail -f', 'echo "abc" && tail -f x.log'],
    ['tail-f', '; の後ろの tail -f（引用の中に空白）', 'echo "a b" ; tail -f x.log'],
    ['tail-f', '単引用符の後ろの tail -f', "echo 'a b' && tail -f x.log"],
    ['tail-f', "$'…' の後ろの tail -f", "echo $'a b' && tail -f x.log"],
    ['tail-f', '値の中に tail の語', 'printf "tail の出力" && tail --follow=name x.log'],
    ['tail-f', 'コメントの中の引用符は次の行を隠さない', "echo hi # don't\ntail -f x.log"],
    ['while-sleep', 'while ループ', 'echo "start"; while true; do sleep 5; done'],
    ['until-sleep', 'until ループ', "echo 'wait' && until test -f done; do sleep 5; done"],
    ['for-sleep', '条件の無い for', 'echo "go"; for ((;;)); do sleep 5; done'],
    ['gh-run-watch-background', 'gh run watch を背景へ', 'echo "watch" && gh run watch 123 &'],
  ] as const)('%s: %s: %s', (form, _label, command) => {
    const verdict = inspectBashCommand(command);
    expect(verdict.blocked).toBe(true);
    if (!verdict.blocked) throw new Error('unreachable');
    expect(verdict.form).toBe(form);
  });
});

describe('引用符の中の説明の文は、今までどおり待ちの形と読まない', () => {
  it.each([
    ['tail -f の説明', 'echo "tail -f x.log"'],
    ['引用符が2つ並ぶ', 'echo "a" "tail -f x.log"'],
    ['while の説明', 'gh pr comment 1 --body "while true; do sleep 5; done"'],
    ['until の説明', "echo 'until false; do sleep 1; done'"],
    ['for の説明', 'echo "for ((;;)); do sleep 5; done"'],
    ['gh run watch の背景の説明', 'gh issue comment 1 --body "gh run watch 123 &"'],
    ['閉じた引用の後ろの上限のある tail', 'echo "a" && timeout 60 tail -f x.log'],
  ])('%s: %s', (_label, command) => {
    expect(inspectBashCommand(command)).toEqual({ blocked: false });
  });
});
