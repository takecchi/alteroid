// `manager_start` / `manager_send` の `model`（この委譲 1 本のマネージャーのモデル）を、起こす・送る前に確かめる補助。
// 2つの道具が使うのでここへ置く（互いを import すると循環になる）。このファイルから道具のファイルを import しない（一方向）。

import {
  describeDelegationModelRefusal,
  describeDelegationModelUnwired,
} from './delegation-model.js';
import type { ToolContext } from './clone-tools-context.js';

export type DelegationModelCheck =
  { ok: true; model: string | undefined } | { ok: false; message: string };

/**
 * `raw` が無ければ何も確かめず通す（既定を使う）。あるなら、口が無ければ断り、`ok` 以外は理由を返す（黙って既定に落とさない）。
 * `doneNothing` は「起こしていない。」「送っていない。」など、何もしていないことを言う文。
 */
export async function checkDelegationModel(
  context: Pick<ToolContext, 'verifyDelegationModel'>,
  raw: string | undefined,
  doneNothing: string,
): Promise<DelegationModelCheck> {
  if (raw === undefined) return { ok: true, model: undefined };
  const verify = context.verifyDelegationModel;
  if (verify === undefined) {
    return { ok: false, message: describeDelegationModelUnwired(doneNothing) };
  }
  let verdict: Awaited<ReturnType<typeof verify>>;
  try {
    verdict = await verify(raw);
  } catch (error) {
    return {
      ok: false,
      message: describeDelegationModelRefusal(
        {
          kind: 'unverified',
          reason: `確認が失敗した（${error instanceof Error ? error.name : 'unknown'}）`,
        },
        raw,
        doneNothing,
      ),
    };
  }
  if (verdict.kind === 'ok') return { ok: true, model: verdict.model };
  return { ok: false, message: describeDelegationModelRefusal(verdict, raw, doneNothing) };
}
