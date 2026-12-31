import { isManagerOutcomeUnobserved } from './job-status-running.js';
import type { JobStatus } from './schema.js';

/**
 * 直近のターンが安全分類器（safeguards）に止められたかと、そのセッションが既に終端しているか（`manager_stop` が要らないか）の判定。
 * クローンへの注記（`describeManagerFailure`）と Web UI の注記（`FailureNote`）が同じこれを読む: 判定の写しを2つに作ると、片方だけが
 * 「生きているので続けられる」と言い続ける形で割れるため。文言はそれぞれの面が持つ（ここには置かない）。
 * ブラウザが読む軽い口（`@alteroid/core/manager-refusal-format`）なので、重い依存を import しない。
 */
export interface ManagerRefusalView {
  /** provider が付けた分類（`reasoning_extraction` など）。付かなければ null。 */
  readonly category: string | null;
  /** `stopped` / `failed` / `lost`: 止める手順が要らず、`supersedes` で後継を立てるだけでよい。 */
  readonly alreadyEnded: boolean;
}

export function managerRefusalOf(
  failure: { readonly refusal?: { readonly category: string | null } } | null | undefined,
  status: JobStatus,
): ManagerRefusalView | null {
  const refusal = failure?.refusal;
  if (refusal === undefined) return null;
  return {
    category: refusal.category,
    alreadyEnded: isManagerOutcomeUnobserved(status) || status === 'stopped',
  };
}
