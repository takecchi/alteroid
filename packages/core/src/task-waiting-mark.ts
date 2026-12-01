// `waiting` の task のうち、待つ相手が居ない（`waitingCounterpart: 'none'`）行の印と意味の言い方。クローンの `task_list`・CLI・画面が同じ字を使う。
// 葉に置く: CLI は `cli-light` から読むので、判定（`task-waiting-counterpart.ts`）の依存を引き込まないため。

export const NAMELESS_WAITING_MARK = '⚠ 待つ相手が居ない';

export const NAMELESS_WAITING_MEANING =
  '走っている委譲も答えの無い問いも結び付いていない返事待ち（器は状態を動かさない。戻す・押す・閉じるはクローンか人間が決める）';
