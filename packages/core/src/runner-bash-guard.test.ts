import { describe, expect, it, vi } from 'vitest';

import type { AgentPreToolRecord } from './agent-hooks.js';
import { BASH_ENV_GUARD_ENV } from './bash-env-guard.js';
import { RunnerBashGuard } from './runner-bash-guard.js';

// `RunnerBashGuard#decide`（`RunnerSession#onPreToolUse` の `Bash` ブロックを切り出したもの）を、口を偽物にして直に縛る。
// 外から（runner を通して）は見えない差を縛るのが目的: 口を呼ぶ順と回数・口が同期で投げたときの伝わり方・結果が Promise でないこと。
// 決定の中身と note の全文は `runner-bash-guard-pin.test.ts` が縛っている。
// 実時間では待たない。
//
// 経緯（#7035）: かつては release-prod の確認・形の歯・待ちの歯の口の呼び方もここで縛っていた。3つを外したので、
// 環境変数の値を出す形の門（残した）の分だけにした。「判定が例外なら確認に倒す」は、環境変数の門の綴り違い（`ALTEROID_BASH_ENV_GUARD`）で縛り直した。

const ENV_DUMP = 'env';
const ENV_OFF = { [BASH_ENV_GUARD_ENV]: 'off' };

interface Harness {
  guard: RunnerBashGuard;
  calls: string[];
  notes: string[];
  stderr: string[];
  env: NodeJS.ProcessEnv;
}

function harness(
  options: {
    env?: NodeJS.ProcessEnv;
    profileEnv?: () => Record<string, string>;
    actorOf?: (record: AgentPreToolRecord) => string;
    note?: (text: string) => void;
    tryObservation?: (label: string, fn: () => void) => void;
  } = {},
): Harness {
  const calls: string[] = [];
  const notes: string[] = [];
  const stderr: string[] = [];
  const env = options.env ?? {};
  const guard = new RunnerBashGuard({
    env,
    profileEnv:
      options.profileEnv ??
      (() => {
        calls.push('profileEnv');
        return {};
      }),
    actorOf:
      options.actorOf ??
      ((record) => {
        calls.push('actorOf');
        return record.agentId === undefined ? 'manager:m' : 'worker:m';
      }),
    note:
      options.note ??
      ((text) => {
        calls.push('note');
        notes.push(text);
      }),
    // 本物（runner.ts の `#tryObservation`）と同じ握り方: 投げたら標準エラー相当へ 1 行残し、投げ直さない
    tryObservation:
      options.tryObservation ??
      ((label, fn) => {
        calls.push(`tryObservation:${label}`);
        try {
          fn();
        } catch (error) {
          stderr.push(`${label}が失敗した: ${String(error)}`);
        }
      }),
  });
  return { guard, calls, notes, stderr, env };
}

function bash(command: unknown, extra: Partial<AgentPreToolRecord> = {}): AgentPreToolRecord {
  return { toolName: 'Bash', toolInput: { command }, ...extra };
}

describe('口を呼ぶ順と回数', () => {
  it('弾かない形: profileEnv は環境変数の門の判定で 1 回だけ。actorOf・note は呼ばない', () => {
    const h = harness();
    expect(h.guard.decide(bash('echo hi'))).toEqual({ kind: 'none' });
    expect(h.calls).toEqual(['profileEnv']);
  });

  it('環境変数の値を出す形（#6864）: deny。profileEnv → actorOf → tryObservation → note、profileEnv は 1 回だけ', () => {
    const h = harness();
    const outcome = h.guard.decide(bash(ENV_DUMP, { agentId: 'a1', agentType: 'worker' }));
    expect(outcome.kind).toBe('decided');
    expect(outcome.kind === 'decided' ? outcome.decision.kind : undefined).toBe('deny');
    expect(h.calls).toEqual([
      'profileEnv',
      'actorOf',
      'tryObservation:ガードの note の送り出し',
      'note',
    ]);
    expect(h.notes[0]).toContain('Bash の呼び出しを弾いた（worker:m・形=env）');
  });

  it('門を off にした器では、値を出す形でも判定しない。actorOf・note は呼ばない', () => {
    const h = harness({ env: ENV_OFF });
    expect(h.guard.decide(bash(ENV_DUMP))).toEqual({ kind: 'none' });
    expect(h.calls).toEqual(['profileEnv']);
  });

  it('Bash 以外・command が文字列でない: どの口も呼ばない', () => {
    const h = harness();
    expect(h.guard.decide({ toolName: 'Read', toolInput: { command: ENV_DUMP } })).toEqual({
      kind: 'none',
    });
    expect(h.guard.decide({ toolInput: { command: ENV_DUMP } })).toEqual({ kind: 'none' });
    expect(h.guard.decide({ toolName: 'Bash', toolInput: null })).toEqual({ kind: 'none' });
    expect(h.guard.decide({ toolName: 'Bash' })).toEqual({ kind: 'none' });
    expect(h.guard.decide(bash(123))).toEqual({ kind: 'none' });
    expect(h.calls).toEqual([]);
  });
});

describe('結果の形', () => {
  it('Promise ではなく値をそのまま返す（同期）', () => {
    const h = harness();
    for (const record of [bash('echo hi'), bash(ENV_DUMP)]) {
      const outcome = h.guard.decide(record) as unknown as { then?: unknown };
      expect(outcome.then).toBeUndefined();
    }
  });

  it('判定が例外（門の綴り違い）なら decided/ask へ倒す。素通しにも deny にもしない', () => {
    const bad = { [BASH_ENV_GUARD_ENV]: 'yes' };
    expect(harness({ env: bad }).guard.decide(bash('echo hi'))).toMatchObject({
      kind: 'decided',
      decision: { kind: 'ask' },
    });
  });
});

describe('口が同期で投げたときの伝わり方', () => {
  it('note が投げても握る（tryObservation の側）。結果は変わらず、投げ直さない', () => {
    const h = harness({
      note: () => {
        throw new Error('note が落ちた');
      },
    });
    expect(h.guard.decide(bash(ENV_DUMP)).kind).toBe('decided');
    expect(h.stderr).toHaveLength(1);
    expect(h.stderr[0]).toContain('ガードの note の送り出し');
  });

  it('tryObservation 自体が投げる（握る側の後始末が落ちる）と、decide が同期で投げる（戻り値の Promise の拒否ではない）', () => {
    const h = harness({
      tryObservation: () => {
        throw new Error('tryObservation が落ちた');
      },
    });
    expect(() => h.guard.decide(bash(ENV_DUMP))).toThrow('tryObservation が落ちた');
  });

  it('actorOf が投げると握らず、decide が同期で投げる。note は送られない', () => {
    const note = vi.fn();
    const h = harness({
      note,
      actorOf: () => {
        throw new Error('actorOf が落ちた');
      },
    });
    expect(() => h.guard.decide(bash(ENV_DUMP))).toThrow('actorOf が落ちた');
    expect(note).not.toHaveBeenCalled();
  });

  it('actorOf は弾かない形では呼ばれないので、投げる設定でも結果は none', () => {
    const h = harness({
      actorOf: () => {
        throw new Error('actorOf が落ちた');
      },
    });
    expect(h.guard.decide(bash('echo hi'))).toEqual({ kind: 'none' });
  });

  it('profileEnv が投げると判定の例外として確認に倒す。note は送らない', () => {
    const notes: string[] = [];
    const h = harness({
      profileEnv: () => {
        throw new Error('profileEnv が落ちた');
      },
      note: (text) => notes.push(text),
    });
    expect(h.guard.decide(bash('echo hi'))).toMatchObject({
      kind: 'decided',
      decision: { kind: 'ask' },
    });
    expect(notes).toEqual([]);
  });
});

describe('env は参照で渡る（作った後の書き換えが次の呼び出しから効く）', () => {
  it('門を後から off にすると、次の decide から通す', () => {
    const h = harness();
    expect(h.guard.decide(bash(ENV_DUMP)).kind).toBe('decided');
    h.env[BASH_ENV_GUARD_ENV] = 'off';
    expect(h.guard.decide(bash(ENV_DUMP))).toEqual({ kind: 'none' });
  });
});
