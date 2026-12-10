import type { AgentEvent } from './agent-events.js';
import { excerptLine } from './excerpt.js';
import { turnFailureKindOf } from './sdk-failure.js';

/** 判定の名前。`exit-cause-format.ts` の `EXIT_CAUSE_LABELS` と同じ語を使う。 */
export type ExitCauseKind =
  | 'quota'
  | 'auth'
  | 'forbidden'
  | 'api_error'
  | 'turn_error'
  | 'resume'
  | 'before_init'
  | 'unknown';

export interface ExitCause {
  kind: ExitCauseKind;
  basis: string;
}

// 材料に載せる provider の文言の長さ。長い英文を日誌・受信箱へ無制限に運ばないため
const EXIT_EVIDENCE_TEXT_LIMIT = 120;

type Signal = Exclude<ExitCauseKind, 'resume' | 'before_init' | 'unknown'>;

interface LastTurn {
  succeeded: boolean;
  outcome?: string;
  failureCode?: string;
  failureVia?: string;
  status?: number;
  terminalReason?: string;
  text?: string;
}

interface LastRetry {
  status: number | null;
  error?: string;
  attempt?: number;
  maxRetries?: number;
}

function signalOfStatus(status: number | null | undefined): Signal | undefined {
  if (status === undefined) return undefined;
  if (status === 429) return 'quota';
  if (status === 401) return 'auth';
  if (status === 403) return 'forbidden';
  // 応答の無い失敗（接続・時間切れ）と 5xx（529 の過負荷を含む）は一時的な失敗としてまとめる
  if (status === null || status >= 500) return 'api_error';
  return undefined;
}

// provider の語のうち、言い切れるものだけを印にする（`sdk-failure.ts` の `TURN_FAILURE_KIND_BY_ASSISTANT_ERROR` と同じ線）
function signalOfProviderError(code: string | undefined): Signal | undefined {
  switch (code) {
    case 'authentication_failed':
    case 'oauth_org_not_allowed':
      return 'auth';
    case 'rate_limit':
    case 'billing_error':
      return 'quota';
    case 'server_error':
      return 'api_error';
    default:
      return undefined;
  }
}

/**
 * CLI 1本（1世代）ぶんの、落ちる直前に読めていたストリームの印を覚える。CLI が例外で終わったときに `classify` で判定する。
 *
 * 成功したターンで失敗の印を下ろす: 何時間も前に再試行で越えた 429 を、無関係な落ち方の理由として名乗らないため。
 * 出来事の数と init の有無は下ろさない: 「起動の段で終わったか」はプロセス全体の事実のため。
 * 文言（provider の生の英文）では判定しない: 判定は状態番号と provider が付けた語だけで行い、文言は材料として添えるだけにする。
 */
export class ExitEvidence {
  #generation: number | undefined;
  #events = 0;
  #initSeen = false;
  #lastType: string | undefined;
  #lastTurn: LastTurn | undefined;
  #lastRetry: LastRetry | undefined;
  #retries = 0;
  #assistantError: string | undefined;
  #rateLimitRejected = false;
  // 最後に立った印。印の種類が混ざったとき（429 の再試行の後に 401 で終わった等）は、最後のものを採る
  #signal: Signal | undefined;

  /** 世代が替わったら（新しい CLI を起こしたら）覚えたものを捨てる。 */
  observe(generation: number, event: AgentEvent): void {
    if (this.#generation !== generation) this.#reset(generation);
    this.#events += 1;
    this.#lastType = event.type;
    switch (event.type) {
      case 'session_started':
        this.#initSeen = true;
        return;
      case 'request_retry': {
        this.#retries += 1;
        this.#lastRetry = {
          status: event.status,
          ...(event.error === undefined ? {} : { error: event.error }),
          ...(event.attempt === undefined ? {} : { attempt: event.attempt }),
          ...(event.maxRetries === undefined ? {} : { maxRetries: event.maxRetries }),
        };
        this.#raise(signalOfStatus(event.status) ?? signalOfProviderError(event.error));
        return;
      }
      case 'rate_limit':
        if (event.facts.status === 'rejected') {
          this.#rateLimitRejected = true;
          this.#raise('quota');
        }
        return;
      case 'assistant_message':
        if (event.errorCode !== undefined) {
          this.#assistantError = event.errorCode;
          this.#raise(signalOfProviderError(event.errorCode));
        }
        return;
      case 'turn_ended':
        this.#observeTurnEnded(event);
        return;
      default:
        return;
    }
  }

  #observeTurnEnded(event: Extract<AgentEvent, { type: 'turn_ended' }>): void {
    // `succeeded` だけで成功と読まない: API の失敗（401・429・529 など）の result は `subtype: success`・`is_error: true` で届き、
    // `succeeded: true` に `failure` が付いた形になる（実 CLI 2.1.337 の録りを再生して観測。`sdk-failure.ts` の `isAnsweredResult` と同じ線）
    const answered = event.succeeded && event.failure === undefined;
    const text = event.failure?.text || event.errorLines.join(' / ') || event.body;
    this.#lastTurn = {
      succeeded: answered,
      ...(event.outcome === undefined ? {} : { outcome: event.outcome }),
      ...(event.failure === undefined
        ? {}
        : { failureCode: event.failure.code, failureVia: event.failure.via }),
      ...(event.failure?.status === undefined ? {} : { status: event.failure.status }),
      ...(event.terminalReason === undefined ? {} : { terminalReason: event.terminalReason }),
      ...(answered || text === '' ? {} : { text }),
    };
    if (answered) {
      this.#signal = undefined;
      this.#lastRetry = undefined;
      this.#retries = 0;
      this.#assistantError = undefined;
      this.#rateLimitRejected = false;
      return;
    }
    const kind = turnFailureKindOf(event.failure);
    if (kind === 'quota' || kind === 'auth') {
      this.#raise(kind);
      return;
    }
    const byStatus = signalOfStatus(event.failure?.status);
    if (byStatus !== undefined) {
      this.#raise(byStatus);
      return;
    }
    // 状態番号の無い失敗の result で、同じターンの手前の印（assistant.error など）を上書きしない: 資格が無い回は
    // assistant.error=authentication_failed の後に状態番号の無い result が来る（実 CLI 2.1.337 で観測）ため
    this.#signal ??= 'turn_error';
  }

  #raise(signal: Signal | undefined): void {
    if (signal !== undefined) this.#signal = signal;
  }

  #reset(generation: number): void {
    this.#generation = generation;
    this.#events = 0;
    this.#initSeen = false;
    this.#lastType = undefined;
    this.#lastTurn = undefined;
    this.#lastRetry = undefined;
    this.#retries = 0;
    this.#assistantError = undefined;
    this.#rateLimitRejected = false;
    this.#signal = undefined;
  }

  /**
   * 判定と材料を返す。`generation` が覚えている世代と違えば（その世代の出来事が1つも来ていなければ）、出来事0件として判定する。
   * `resumed` はその CLI を resume で起こしたか。`redact` は provider の文言に通す伏せ字（鍵らしい値を出さないため）。
   */
  classify(input: {
    generation: number;
    resumed: boolean;
    redact: (text: string) => string;
  }): ExitCause {
    if (this.#generation !== input.generation) this.#reset(input.generation);
    const basis = this.#basis(input.redact);
    // init の前の「一般の失敗の result」は起動の段の印として読む: resume の会話が見つからない・読めない jsonl の回は、
    // init が来ないまま error_during_execution の result だけが届いて終わる（実 CLI 2.1.337 で観測）ため。状態番号の印はそちらを採る
    const generic = this.#signal === undefined || this.#signal === 'turn_error';
    if (!this.#initSeen && generic) {
      return { kind: input.resumed ? 'resume' : 'before_init', basis };
    }
    if (this.#signal !== undefined) return { kind: this.#signal, basis };
    return { kind: 'unknown', basis };
  }

  #basis(redact: (text: string) => string): string {
    const parts: string[] = [];
    parts.push(`この CLI から届いた出来事 ${String(this.#events)} 件`);
    parts.push(this.#initSeen ? 'init は届いていた' : 'init は届いていなかった');
    if (this.#lastType !== undefined) parts.push(`最後の出来事: ${this.#lastType}`);
    const turn = this.#lastTurn;
    if (turn === undefined) {
      parts.push('result は1つも届いていなかった');
    } else {
      const fields = [
        turn.succeeded ? 'succeeded' : 'failed',
        ...(turn.outcome === undefined ? [] : [`subtype=${turn.outcome}`]),
        ...(turn.failureCode === undefined
          ? []
          : [`code=${turn.failureCode}`, `via=${turn.failureVia ?? '?'}`]),
        ...(turn.terminalReason === undefined ? [] : [`terminal_reason=${turn.terminalReason}`]),
      ];
      const text =
        turn.text === undefined
          ? ''
          : ` 「${excerptLine(redact(turn.text), EXIT_EVIDENCE_TEXT_LIMIT)}」`;
      parts.push(`最後の result: ${fields.join(' ')}${text}`);
    }
    const retry = this.#lastRetry;
    if (retry !== undefined) {
      const round =
        retry.attempt === undefined
          ? ''
          : ` ${String(retry.attempt)}${retry.maxRetries === undefined ? '' : `/${String(retry.maxRetries)}`} 回目`;
      parts.push(
        `最後の api_retry: status=${retry.status === null ? 'null（応答なし）' : String(retry.status)}` +
          `${retry.error === undefined ? '' : ` error=${retry.error}`}${round}（この CLI で ${String(this.#retries)} 本）`,
      );
    }
    if (this.#assistantError !== undefined) parts.push(`assistant.error=${this.#assistantError}`);
    if (this.#rateLimitRejected) parts.push('rate_limit_event の status=rejected が届いていた');
    return parts.join('・');
  }
}
