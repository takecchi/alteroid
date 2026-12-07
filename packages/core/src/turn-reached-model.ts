import type { AgentTurnUsage } from './agent-events.js';

/**
 * 失敗の無いターンが、実際にモデルへ届いたか（#6951）。担当の `usage` の `answered` の判定に使う。
 * `failure` が無いことは「API が拒まなかった」であって「API が通った」ではない: `num_turns: 0`・tokens 0 の成功の result は
 * モデルへ要求を出しておらず、鍵が通るかについて何も言っていない。これを `answered` にすると、回し手が枠で止まった鍵を `recovered` にする。
 *
 * mainLoop（`result.usage`）を先に見る: そのターンの要求ぶんの tokens で、届いたかの直接の証拠のため。
 * どちらも載らない回（Codex の完了したターン。mainLoop も `num_turns` も持たない）は真へ倒す: その provider ではターンの完了そのものがサーバーの応答で、
 * 偽へ倒すと Codex の担当の成功が回し手へ1件も届かなくなるため。
 */
export function turnReachedModel(usage: AgentTurnUsage | undefined): boolean {
  const mainLoop = usage?.mainLoopUsage;
  if (mainLoop !== undefined) {
    return (
      mainLoop.inputTokens +
        mainLoop.outputTokens +
        mainLoop.cacheReadInputTokens +
        mainLoop.cacheCreationInputTokens >
      0
    );
  }
  const numTurns = usage?.numTurns;
  if (numTurns !== undefined) return numTurns > 0;
  return true;
}
