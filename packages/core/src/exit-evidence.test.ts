import { describe, expect, it } from 'vitest';

import type { AgentEvent } from './agent-events.js';
import {
  EXIT_CAUSE_STREAK_GAP_MS,
  nextExitCauseStreak,
  withExitCauseNote,
  type ExitCauseStreak,
} from './exit-cause.js';
import { describeExitCauseKind, EXIT_CAUSE_UNKNOWN_LABEL } from './exit-cause-format.js';
import { ExitEvidence } from './exit-evidence.js';

const noRedact = (text: string): string => text;

const init: AgentEvent = {
  type: 'session_started',
  sessionId: 'sess-1',
  runtime: {
    sessionId: 'sess-1',
    model: null,
    agentVersion: null,
    apiKeySource: null,
    permissionMode: null,
    mcpServers: null,
    pluginLoad: null,
  },
};

function succeeded(): AgentEvent {
  return { type: 'turn_ended', succeeded: true, body: '済んだ', errorLines: [], denials: [] };
}

function failedTurn(failure: {
  via: 'assistant_error' | 'result_subtype' | 'result_is_error';
  code: string;
  text: string;
  status?: number;
}): AgentEvent {
  return {
    type: 'turn_ended',
    // 実 CLI の形に合わせる: API の失敗は `subtype: success`・`is_error: true` で届き、fold すると `succeeded: true` に `failure` が付く
    succeeded: failure.via === 'result_is_error',
    failure,
    body: failure.text,
    outcome: failure.via === 'result_is_error' ? undefined : failure.code.split('/')[0],
    errorLines: [],
    denials: [],
  } as AgentEvent;
}

function retry(status: number | null, error?: string): AgentEvent {
  return {
    type: 'request_retry',
    status,
    ...(error === undefined ? {} : { error }),
    attempt: 3,
    maxRetries: 10,
  };
}

function classify(events: AgentEvent[], options: { resumed?: boolean; generation?: number } = {}) {
  const evidence = new ExitEvidence();
  for (const event of events) evidence.observe(1, event);
  return evidence.classify({
    generation: options.generation ?? 1,
    resumed: options.resumed ?? false,
    redact: noRedact,
  });
}

describe('ExitEvidence — 落ちる直前に読めていた印から、落ちた理由を判定する', () => {
  it('result が 429 で失敗していたら枠（quota）と判定し、材料に状態番号と文言の頭を載せる', () => {
    const cause = classify([
      init,
      failedTurn({
        via: 'result_is_error',
        code: 'success/429',
        status: 429,
        text: "You've hit your limit · resets 3pm",
      }),
    ]);
    expect(cause.kind).toBe('quota');
    expect(cause.basis).toContain('code=success/429');
    expect(cause.basis).toContain("You've hit your limit");
  });

  it('assistant.error が authentication_failed なら認証（auth）と判定する', () => {
    const cause = classify([
      init,
      {
        type: 'assistant_message',
        parentToolUseId: null,
        blocks: [],
        errorCode: 'authentication_failed',
      },
    ]);
    expect(cause.kind).toBe('auth');
    expect(cause.basis).toContain('assistant.error=authentication_failed');
  });

  it('api_retry の状態番号から判定する（401 → auth・403 → forbidden・529 → api_error・応答なし → api_error）', () => {
    expect(classify([init, retry(401)]).kind).toBe('auth');
    expect(classify([init, retry(403)]).kind).toBe('forbidden');
    expect(classify([init, retry(529, 'server_error')]).kind).toBe('api_error');
    const noResponse = classify([init, retry(null)]);
    expect(noResponse.kind).toBe('api_error');
    expect(noResponse.basis).toContain('status=null（応答なし）');
    expect(noResponse.basis).toContain('3/10 回目');
  });

  it('rate_limit_event の status=rejected が届いていたら枠と判定する', () => {
    const cause = classify([
      init,
      { type: 'rate_limit', facts: { status: 'rejected' } } as AgentEvent,
    ]);
    expect(cause.kind).toBe('quota');
    expect(cause.basis).toContain('status=rejected');
  });

  it('印が混ざったら最後のものを採る（429 の再試行の後に 401 で終わった回は auth）', () => {
    expect(classify([init, retry(429), retry(401)]).kind).toBe('auth');
    expect(classify([init, retry(401), retry(429)]).kind).toBe('quota');
  });

  it('成功したターンより前の印は名乗らない（越えた 429 を、無関係な落ち方の理由にしない）', () => {
    const cause = classify([init, retry(429), succeeded()]);
    expect(cause.kind).toBe('unknown');
    expect(cause.basis).toContain('最後の result: succeeded');
    expect(cause.basis).not.toContain('api_retry');
  });

  it('状態番号も provider の語も無い失敗の result は turn_error と判定する', () => {
    const cause = classify([
      init,
      failedTurn({ via: 'result_subtype', code: 'error_during_execution', text: '' }),
    ]);
    expect(cause.kind).toBe('turn_error');
    expect(cause.basis).toContain('subtype=error_during_execution');
  });

  it('init が来ないまま終わった回は、resume で開いたなら resume、そうでなければ before_init', () => {
    expect(classify([], { resumed: true }).kind).toBe('resume');
    expect(classify([], { resumed: false }).kind).toBe('before_init');
    const cause = classify([]);
    expect(cause.basis).toContain('この CLI から届いた出来事 0 件');
    expect(cause.basis).toContain('init は届いていなかった');
    expect(cause.basis).toContain('result は1つも届いていなかった');
  });

  it('資格が無い回（assistant.error=authentication_failed の後に状態番号の無い result）は auth のまま', () => {
    const cause = classify([
      init,
      {
        type: 'assistant_message',
        parentToolUseId: null,
        blocks: [],
        errorCode: 'authentication_failed',
      },
      failedTurn({
        via: 'result_is_error',
        code: 'success',
        text: 'Not logged in · Please run /login',
      }),
    ]);
    expect(cause.kind).toBe('auth');
    expect(cause.basis).toContain('Not logged in');
  });

  it('resume の会話が見つからない回（init の前に error_during_execution の result だけ）は resume', () => {
    const cause = classify(
      [
        {
          type: 'turn_ended',
          succeeded: false,
          failure: { via: 'result_subtype', code: 'error_during_execution', text: '' },
          outcome: 'error_during_execution',
          body: '',
          errorLines: ['No conversation found with session ID: 0000'],
          denials: [],
        },
      ],
      { resumed: true },
    );
    expect(cause.kind).toBe('resume');
    expect(cause.basis).toContain('No conversation found with session ID');
  });

  it('init の前でも、状態番号の印があればそちらを採る（起動直後の 401 は auth）', () => {
    expect(classify([retry(401)], { resumed: true }).kind).toBe('auth');
  });

  it('init が来て、失敗の印が何も無ければ unknown（判定できなかった）とし、材料は添える', () => {
    const cause = classify([init]);
    expect(cause.kind).toBe('unknown');
    expect(cause.basis).toContain('init は届いていた');
    expect(cause.basis).toContain('最後の出来事: session_started');
  });

  it('世代が替わったら前の CLI の印を持ち越さない', () => {
    const evidence = new ExitEvidence();
    evidence.observe(1, init);
    evidence.observe(1, retry(429));
    // 新しい CLI（世代 2）からは何も届かないまま落ちた
    const cause = evidence.classify({ generation: 2, resumed: true, redact: noRedact });
    expect(cause.kind).toBe('resume');
    expect(cause.basis).toContain('この CLI から届いた出来事 0 件');
  });

  it('材料の provider の文言には伏せ字を通す（鍵らしい値を出さない）', () => {
    const evidence = new ExitEvidence();
    evidence.observe(1, init);
    evidence.observe(
      1,
      failedTurn({
        via: 'result_is_error',
        code: 'success/401',
        status: 401,
        text: 'Invalid bearer token sk-ant-oat01-SECRET',
      }),
    );
    const cause = evidence.classify({
      generation: 1,
      resumed: false,
      redact: (text) => text.replaceAll('sk-ant-oat01-SECRET', '[REDACTED]'),
    });
    expect(cause.kind).toBe('auth');
    expect(cause.basis).not.toContain('SECRET');
    expect(cause.basis).toContain('[REDACTED]');
  });
});

describe('describeExitCauseKind — 判定の名前を文にする', () => {
  it('知らない名前（版のずれ）は「判定できなかった」の文に倒す', () => {
    expect(describeExitCauseKind('something_new')).toBe(EXIT_CAUSE_UNKNOWN_LABEL);
    expect(describeExitCauseKind('unknown')).toBe(EXIT_CAUSE_UNKNOWN_LABEL);
    expect(describeExitCauseKind('quota')).toContain('429');
  });
});

describe('nextExitCauseStreak — 同じ担当が同じ判定で続けて落ちた数え', () => {
  const t0 = '2026-12-10T08:56:00.000Z';
  const t1 = '2026-12-10T09:04:00.000Z';

  it('前が無ければ 1 から数える', () => {
    expect(nextExitCauseStreak(undefined, 'auth', t0)).toEqual({
      kind: 'auth',
      count: 1,
      firstAt: t0,
      lastAt: t0,
    });
  });

  it('同じ判定が間を空けずに続いたら数を足し、最初の時刻を保つ', () => {
    const first = nextExitCauseStreak(undefined, 'auth', t0);
    expect(nextExitCauseStreak(first, 'auth', t1)).toEqual({
      kind: 'auth',
      count: 2,
      firstAt: t0,
      lastAt: t1,
    });
  });

  it('判定が替わったら数え直す', () => {
    const first = nextExitCauseStreak(undefined, 'auth', t0);
    expect(nextExitCauseStreak(first, 'quota', t1)).toEqual({
      kind: 'quota',
      count: 1,
      firstAt: t1,
      lastAt: t1,
    });
  });

  it('直前の落ちから間が空きすぎたら数え直す（境目ちょうどは続き）', () => {
    const previous: ExitCauseStreak = { kind: 'auth', count: 2, firstAt: t0, lastAt: t0 };
    const atEdge = new Date(Date.parse(t0) + EXIT_CAUSE_STREAK_GAP_MS).toISOString();
    const beyond = new Date(Date.parse(t0) + EXIT_CAUSE_STREAK_GAP_MS + 1).toISOString();
    expect(nextExitCauseStreak(previous, 'auth', atEdge).count).toBe(3);
    expect(nextExitCauseStreak(previous, 'auth', beyond).count).toBe(1);
  });

  it('前の時刻が読めない形なら、続きだと言い張らず数え直す', () => {
    const broken: ExitCauseStreak = { kind: 'auth', count: 4, firstAt: 'x', lastAt: 'x' };
    expect(nextExitCauseStreak(broken, 'auth', t1).count).toBe(1);
  });
});

describe('withExitCauseNote — [障害] の行の末尾に判定と続きの数えを足す', () => {
  const base = 'マネージャーのセッションが落ちた: Error: Claude Code process exited with code 1';

  it('base は1文字も変えず、判定と材料の1行を足す', () => {
    const text = withExitCauseNote(base, {
      kind: 'auth',
      basis: 'assistant.error=authentication_failed',
    });
    expect(text.startsWith(`${base}\n`)).toBe(true);
    expect(text).toContain('落ちた理由の判定（確認ではない）');
    expect(text).toContain('認証');
    expect(text).toContain('判定に使った材料: assistant.error=authentication_failed');
  });

  it('判定が無い回（古い runner）は何も足さない', () => {
    expect(withExitCauseNote(base, undefined)).toBe(base);
  });

  it('続きは 2 回目から、回数と最初の時刻を足す（1 回目は足さない）', () => {
    const cause = { kind: 'auth', basis: '材料' };
    const once = withExitCauseNote(base, cause, {
      kind: 'auth',
      count: 1,
      firstAt: '2026-12-10T08:56:00.000Z',
      lastAt: '2026-12-10T08:56:00.000Z',
    });
    expect(once).not.toContain('続けて');
    const thrice = withExitCauseNote(base, cause, {
      kind: 'auth',
      count: 3,
      firstAt: '2026-12-10T08:56:00.000Z',
      lastAt: '2026-12-10T09:04:00.000Z',
    });
    expect(thrice).toContain('続けて 3 回目');
    expect(thrice).toContain('最初は 2026-12-10T08:56:00.000Z');
  });
});
