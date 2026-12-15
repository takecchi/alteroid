import {
  TOKEN_TRIAL_FALSE_POSITIVE_WINDOW_MS,
  TOKEN_TRIAL_INTERVAL_MS,
  UnreadableActiveTokenError,
  credentialOf,
  describeTrialFailureFold,
  doubledTrialIntervalMs,
  reasonOf,
  selectTokenForTrial,
  type ActiveAgentToken,
  type AgentToken,
  type Stores,
  type TokenCandidateVerdict,
  type TokenRotationOutcome,
  type TokenRotator,
  type TokenTrialPort,
  writeStderrLine,
} from '@alteroid/core';
import { startPeriodicRun } from './periodic-runner.js';

// 見回りの粒度。試しの間隔は鍵ごとに 30 分（`TOKEN_TRIAL_INTERVAL_MS`）、偽陽性の確認窓は 15 分なので、60 秒ごとに鍵と現役の指名を読む必要は無い
// （試しが最大 +4 分遅れるだけ。窓の判定は時刻の比較で、見回りの粒度に依らない）。
const TOKEN_TRIAL_WATCH_TICK_MS = 5 * 60_000;

// `transition === 'rejected'` だけを見ない: 試しはデーモンの中の1ターンで `#rateLimits` の記憶が書き換わらず、同じ鍵の再拒否は `statusNow: 'rejected'` だけで届くため。
// 世代の照合（`freshness === 'current'`）は要求しない: 古い観測が紛れても間隔が伸びるだけで、倒れる向きは安全側（試す回数が減る）のため。
export function isRejectionForTrialBackoff(observation: {
  transition?: 'entered_overage' | 'rejected';
  statusNow?: string;
  observedBy?: { tokenId?: string };
}): observation is { observedBy: { tokenId: string } } & typeof observation {
  if (observation.observedBy?.tokenId === undefined) return false;
  return observation.transition === 'rejected' || observation.statusNow === 'rejected';
}

interface TokenTrialWatchOptions {
  stores: Stores;
  trial: TokenTrialPort;
  recordTrialVerdict: TokenRotator['recordTrialVerdict'];
  recordTrialSuccess: TokenRotator['recordTrialSuccess'];
  onOutcome: (outcome: TokenRotationOutcome) => Promise<void>;
  now?: () => number;
  tickMs?: number;
  signal?: AbortSignal;
}

export interface TokenTrialWatch {
  noteRejection(tokenId: string, at?: number): void;
  stop(): void;
}

function annotateOutcome(outcome: TokenRotationOutcome, note: string): TokenRotationOutcome {
  if (note === '') return outcome;
  if (outcome.kind === 'rotated') return { ...outcome, why: `${outcome.why}${note}` };
  if (outcome.kind === 'ignored' && outcome.recovered !== undefined) {
    return { ...outcome, why: `${outcome.why}${note}` };
  }
  return outcome;
}

export function startTokenTrialWatch(options: TokenTrialWatchOptions): TokenTrialWatch {
  const now = options.now ?? (() => Date.now());
  const tickMs = options.tickMs ?? TOKEN_TRIAL_WATCH_TICK_MS;

  const lastTriedAt = new Map<string, number>();
  const failureCount = new Map<string, number>();
  const intervalOverride = new Map<string, number>();
  const pendingConfirmation = new Map<string, number>();
  let activeUnreadable = false;

  const intervalMsFor = (tokenId: string): number =>
    intervalOverride.get(tokenId) ?? TOKEN_TRIAL_INTERVAL_MS;

  function confirmPendingSuccesses(at: number): void {
    for (const [tokenId, successAt] of pendingConfirmation) {
      if (at - successAt >= TOKEN_TRIAL_FALSE_POSITIVE_WINDOW_MS) {
        pendingConfirmation.delete(tokenId);
        intervalOverride.delete(tokenId);
      }
    }
  }

  async function handleFailure(
    token: AgentToken,
    verdict: Exclude<TokenCandidateVerdict, { verdict: 'usable' }>,
  ): Promise<void> {
    const count = (failureCount.get(token.id) ?? 0) + 1;
    failureCount.set(token.id, count);
    if (verdict.verdict === 'unusable') {
      await options.recordTrialVerdict({
        tokenId: token.id,
        verdict,
        ...(options.trial.model === undefined ? {} : { model: options.trial.model }),
      });
      writeStderrLine(
        `alteroidd: 認証トークンの試し（id ${token.id} / 「${token.label}」）は通らなかった` +
          `（${verdict.reason}）。連続不通過: ${String(count)}\n`,
      );
      return;
    }
    writeStderrLine(
      `alteroidd: 認証トークンの試し（id ${token.id} / 「${token.label}」）は判定できなかった` +
        `（${verdict.reason}）。連続不通過（未判定を含む）: ${String(count)}\n`,
    );
  }

  async function handleSuccess(token: AgentToken): Promise<void> {
    const failedBefore = failureCount.get(token.id) ?? 0;
    failureCount.delete(token.id);
    pendingConfirmation.set(token.id, now());
    const fold = describeTrialFailureFold(failedBefore);

    // 現役かどうかは回し手が自分の直列のキューの中で読んで決める: こちらで読むと、読んだ後に回転が割り込むため。
    const outcome = await options.recordTrialSuccess({
      tokenId: token.id,
      ...(options.trial.model === undefined ? {} : { model: options.trial.model }),
    });
    await options.onOutcome(annotateOutcome(outcome, fold));
  }

  async function runOneTrial(token: AgentToken): Promise<void> {
    lastTriedAt.set(token.id, now());
    let verdict: TokenCandidateVerdict;
    try {
      verdict = await options.trial.trial({ id: token.id, ...credentialOf(token) });
    } catch (error) {
      verdict = { verdict: 'undecidable', reason: reasonOf(error) };
    }
    if (verdict.verdict === 'usable') {
      await handleSuccess(token);
      return;
    }
    await handleFailure(token, verdict);
  }

  async function tickBody(): Promise<void> {
    const at = now();
    confirmPendingSuccesses(at);
    const tokens = await options.stores.tokens.list();
    // 指名が読めないときは `null` を渡さずこの回の試しをやめる: `null` で「指名が無い」と偽装すると、壊れた指名のまま別のトークンを試しうるため。
    let active: ActiveAgentToken | null;
    try {
      active = await options.stores.tokens.readActive();
    } catch (error) {
      if (!(error instanceof UnreadableActiveTokenError)) throw error;
      // 読めないに変わったときだけ書く: 定期処理なので、読めない状態が続くあいだ毎回書くと埋もれるため。
      if (!activeUnreadable) {
        activeUnreadable = true;
        writeStderrLine(
          `alteroidd: 現役の指名が読めない（${reasonOf(error)}）。読めるようになるまで` +
            'トークンの試しを止める。\n',
        );
      }
      return;
    }
    if (activeUnreadable) {
      activeUnreadable = false;
      writeStderrLine('alteroidd: 現役の指名が読めるようになった。トークンの試しを再開する。\n');
    }
    const target = selectTokenForTrial({
      tokens,
      active,
      at,
      lastTriedAt: Object.fromEntries(lastTriedAt),
      intervalMsFor,
    });
    if (target === undefined || target.value === undefined) return;
    await runOneTrial(target);
  }

  // 骨組みは起動時にすぐ1回走らせるが、この監視は従来どおり最初の回を `tickMs` 後にする（起動直後に試さない）ため、最初の1回は空で返す。
  // 投げた失敗は骨組みが stderr に1行残して次の回を予約する（未処理の拒否にならない）。
  let skipFirst = true;
  const periodic = startPeriodicRun({
    intervalMs: tickMs,
    signal: options.signal,
    run: async () => {
      if (skipFirst) {
        skipFirst = false;
        return;
      }
      await tickBody();
    },
  });

  return {
    noteRejection: (tokenId, at) => {
      const when = at ?? now();
      const successAt = pendingConfirmation.get(tokenId);
      if (successAt === undefined) return;
      if (when - successAt > TOKEN_TRIAL_FALSE_POSITIVE_WINDOW_MS) return;
      pendingConfirmation.delete(tokenId);
      intervalOverride.set(tokenId, doubledTrialIntervalMs(intervalMsFor(tokenId)));
    },
    stop: periodic.stop,
  };
}
