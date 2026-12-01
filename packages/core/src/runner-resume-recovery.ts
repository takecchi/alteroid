import type { AgentUserInput } from './agent-session.js';

export type ResumeRecoveryOutcome = 'recovered' | 'unresumable' | 'not-a-resume-failure';

export function decideResumeRecoveryOutcome(input: {
  readonly progressed: boolean;
  readonly record: string | null;
}):
  | { readonly outcome: 'not-a-resume-failure' }
  | { readonly outcome: 'unresumable' }
  | { readonly outcome: 'recovered'; readonly record: string } {
  if (input.progressed) return { outcome: 'not-a-resume-failure' };
  return input.record === null
    ? { outcome: 'unresumable' }
    : { outcome: 'recovered', record: input.record };
}

/**
 * 引き継ぎの1通を synthetic にするか。引き継いだ未配達の入力に、依頼者の言葉を含むもの（synthetic でないもの）が1件でも在れば偽、全部 synthetic か0件なら真。
 * 1通を割らない: 割るとターンの数が変わるため、混ざるなら依頼者の言葉の側へ倒す（synthetic に数えると、その依頼が利用者の発言として扱われない）。
 */
export function isHandoffSynthetic(carried: readonly { readonly synthetic?: boolean }[]): boolean {
  return carried.every((input) => input.synthetic === true);
}

export interface ResumeRecoveryHost {
  takeResumeAttempt(): { sessionId: string } | null;
  hasProgressed(): boolean;
  /** まだ `#seed` を消さない: `recovered` に決まった後で `teardownForRecreate` が消す。 */
  renderSeedRecord(): string | null;
  discardCarriedOverWork(): void;
  emitResumeFailed(input: { sessionId: string; reason: string; recovered: boolean }): void;
  /** 前の器へ向けて積まれたまま届かなかった入力（本文が空のものは除く）。 */
  teardownForRecreate(): AgentUserInput[];
  pushHandoff(input: {
    sessionId: string;
    reason: string;
    record: string;
    carried: readonly string[];
    synthetic: boolean;
  }): void;
  openSession(): void;
}

export function recoverFromFailedResume(
  host: ResumeRecoveryHost,
  reason: string,
): ResumeRecoveryOutcome {
  const attempt = host.takeResumeAttempt();
  if (attempt === null) return 'not-a-resume-failure';

  const progressed = host.hasProgressed();
  const record = host.renderSeedRecord();
  const decision = decideResumeRecoveryOutcome({ progressed, record });

  if (decision.outcome === 'not-a-resume-failure') return decision.outcome;

  host.discardCarriedOverWork();

  if (decision.outcome === 'unresumable') {
    host.emitResumeFailed({ sessionId: attempt.sessionId, reason, recovered: false });
    return 'unresumable';
  }

  const carried = host.teardownForRecreate();
  host.emitResumeFailed({ sessionId: attempt.sessionId, reason, recovered: true });
  host.pushHandoff({
    sessionId: attempt.sessionId,
    reason,
    record: decision.record,
    carried: carried.map((input) => input.text),
    synthetic: isHandoffSynthetic(carried),
  });
  host.openSession();
  return 'recovered';
}
