import { describe, expect, it } from 'vitest';

import type { AgentSubagentStopRecord } from './agent-hooks.js';
import { RunnerSubagentStopObserver } from './runner-subagent-stop.js';
import { RunnerSubagentStopState } from './runner-subagent-stop-state.js';

// `RunnerSubagentStopObserver#observe`（`RunnerSession#onSubagentStop` を切り出したもの）を、口を偽物にして直に縛る。
// 経緯（#7035）: かつてここは「作業者が背景処理を残して畳もうとしたとき、完了まで最大30分待たせて起こし直す／上限で打ち切る」の口の呼び順（`wait` の3通り・
// 待ちの前後の `stopped`／世代の確認・周回数・`recordSubagentWakeup` ほか）を縛っていた。待たせるのをやめたので、その試験は消し、
// 「待たない・畳んだ作業者に addContext を返さない・日誌とマネージャーへの知らせ・台帳（recordCutOff）」を縛る形に書き直した。
// note の全文は `runner-subagent-stop-pin.test.ts` が縛っている。

interface Options {
  /** 所有者の表に最初から載せる（`taskId → agentId`）。 */
  owners?: Record<string, string>;
  note?: (text: string) => void;
  notifyManager?: (text: string) => void;
  settleAgent?: (agentId: string) => void;
  tryObservation?: (label: string, fn: () => void) => void;
  resumeGuidance?: (agentId: string) => string;
  recordCutOff?: (agentId: string, tasks: readonly unknown[]) => void;
}

function harness(options: Options = {}) {
  const calls: string[] = [];
  const notes: string[] = [];
  const manager: string[] = [];
  const cutOffs: { agentId: string; tasks: readonly unknown[] }[] = [];
  const real = new RunnerSubagentStopState();
  for (const [id, owner] of Object.entries(options.owners ?? {})) {
    real.setBackgroundTaskOwner(id, owner, 'sleep 90');
  }
  const observer = new RunnerSubagentStopObserver({
    workerTools: {
      settleAgent: (agentId) => {
        calls.push(`settleAgent:${agentId}`);
        options.settleAgent?.(agentId);
      },
    },
    tryObservation:
      options.tryObservation ??
      ((label, fn) => {
        calls.push(`tryObservation:${label}`);
        try {
          fn();
        } catch {
          // 本物の `tryObservation` と同じく握る
        }
      }),
    stopState: {
      backgroundTaskOwner: (id) => real.backgroundTaskOwner(id),
      hasBackgroundTaskOwner: (id) => real.hasBackgroundTaskOwner(id),
      get ownerLookupFailureNoted() {
        return real.ownerLookupFailureNoted;
      },
      markOwnerLookupFailureNoted: () => real.markOwnerLookupFailureNoted(),
      get settledOnlyNoted() {
        return real.settledOnlyNoted;
      },
      markSettledOnlyNoted: () => real.markSettledOnlyNoted(),
    },
    cutOffWorkers: {
      recordCutOff: (agentId, tasks = []) => {
        calls.push(`recordCutOff:${agentId}`);
        cutOffs.push({ agentId, tasks });
        options.recordCutOff?.(agentId, tasks);
      },
    },
    notifyManager:
      options.notifyManager ??
      ((text) => {
        calls.push('notifyManager');
        manager.push(text);
      }),
    note:
      options.note ??
      ((text) => {
        calls.push('note');
        notes.push(text);
      }),
    resumeGuidance: (agentId) => {
      calls.push(`resumeGuidance:${agentId}`);
      return options.resumeGuidance?.(agentId) ?? `案内(${agentId})`;
    },
  });
  return { observer, calls, notes, manager, cutOffs, real };
}

const shell = (id: string, status = 'running', extra: Record<string, unknown> = {}) => ({
  id,
  type: 'shell',
  status,
  description: 'd',
  ...extra,
});

const record = (extra: Partial<AgentSubagentStopRecord> = {}): AgentSubagentStopRecord => ({
  agentId: 'agent-1',
  agentType: 'worker',
  stopHookActive: false,
  backgroundTasks: [],
  sessionCrons: [],
  ...extra,
});

const CONTINUE = { kind: 'continue' } as const;

describe('背景処理を残して畳んだ作業者を、待たせない（#7035）', () => {
  it('当人の背景処理が走ったまま: すぐ continue（addContext を返さない）。日誌1行・台帳・マネージャーへの知らせが1回', async () => {
    const h = harness({ owners: { a: 'agent-1' } });
    const result = await h.observer.observe(record({ backgroundTasks: [shell('a')] }));
    expect(result).toEqual(CONTINUE);
    expect(h.notes).toHaveLength(1);
    expect(h.notes[0]).toContain('残ったまま畳んだ');
    expect(h.notes[0]).toContain('待たせず');
    expect(h.cutOffs).toHaveLength(1);
    expect(h.manager).toHaveLength(1);
    expect(h.manager[0]).toContain('agent_id=agent-1');
    expect(h.manager[0]).toContain('id=a');
    expect(h.manager[0]).toContain('案内(agent-1)');
  });

  it('待ちの上限・起こし直しの回数は進めない（通算・間引きの状態に触れない）', async () => {
    const h = harness({ owners: { a: 'agent-1' } });
    await h.observer.observe(record({ backgroundTasks: [shell('a')] }));
    expect(h.real.subagentWakeupTotal('agent-1')).toBe(0);
  });

  it('settleAgent の片付けが先頭。台帳 → マネージャーへの知らせの順', async () => {
    const h = harness({ owners: { a: 'agent-1' } });
    await h.observer.observe(record({ backgroundTasks: [shell('a')] }));
    expect(h.calls).toEqual([
      'tryObservation:作業者の道具の見張りの片付け',
      'settleAgent:agent-1',
      'note',
      'recordCutOff:agent-1',
      'resumeGuidance:agent-1',
      'notifyManager',
    ]);
  });

  it('recordCutOff には id と command だけを渡す（command が無ければ欄ごと省く）', async () => {
    const h = harness({ owners: { a: 'agent-1', b: 'agent-1' } });
    await h.observer.observe(
      record({ backgroundTasks: [shell('a', 'running', { command: 'pnpm test' }), shell('b')] }),
    );
    expect(h.cutOffs).toStrictEqual([
      { agentId: 'agent-1', tasks: [{ id: 'a', command: 'pnpm test' }, { id: 'b' }] },
    ]);
  });

  it('他の作業者の背景処理・終わった側だけのときは、マネージャーへ知らせない', async () => {
    const other = harness({ owners: { a: 'agent-2' } });
    await other.observer.observe(record({ backgroundTasks: [shell('a')] }));
    expect(other.manager).toEqual([]);
    expect(other.cutOffs).toEqual([]);

    const settledOnly = harness({ owners: { a: 'agent-1' } });
    await settledOnly.observer.observe(record({ backgroundTasks: [shell('a', 'completed')] }));
    expect(settledOnly.manager).toEqual([]);
    expect(settledOnly.notes).toHaveLength(1);
    expect(settledOnly.cutOffs).toEqual([]);
  });

  it('結果は Promise で、待たずにその場で決まる（診断の note は呼んだ直後に出ている）', async () => {
    const h = harness({ owners: { a: 'agent-1' } });
    const promise = h.observer.observe(record({ backgroundTasks: [shell('a')] }));
    expect(promise).toBeInstanceOf(Promise);
    expect(h.notes).toHaveLength(1);
    expect(h.manager).toHaveLength(1);
    await promise;
  });
});

describe('診断の回', () => {
  it('当人の分が無い: 所有者を引けなかった診断が1回だけ。2 回目は出ない', async () => {
    const h = harness();
    const input = record({ backgroundTasks: [shell('x')] });
    expect(await h.observer.observe(input)).toEqual(CONTINUE);
    expect(await h.observer.observe(input)).toEqual(CONTINUE);
    expect(h.notes).toHaveLength(1);
    expect(h.notes[0]).toContain('所有者を引けなかった');
    expect(h.manager).toEqual([]);
  });

  it('readError の回: 片付けの後は何も引かず、失敗の note 1 本', async () => {
    const h = harness();
    const result = await h.observer.observe(record({ readError: new Error('読めなかった') }));
    expect(result).toEqual(CONTINUE);
    expect(h.notes).toEqual(['SubagentStop の観測に失敗した: Error: 読めなかった']);
  });

  it('agentId が無い回: 片付けず（tryObservation を呼ばない）、診断だけ', async () => {
    const h = harness({ owners: { a: 'agent-1' } });
    const result = await h.observer.observe(
      record({ agentId: undefined, backgroundTasks: [shell('a'), shell('b')] }),
    );
    expect(result).toEqual(CONTINUE);
    expect(h.calls).toEqual(['note']);
    expect(h.manager).toEqual([]);
  });
});

describe('口が同期で投げたとき', () => {
  it('settleAgent が投げても tryObservation が握り、本体は続く', async () => {
    const h = harness({
      settleAgent: () => {
        throw new Error('settle が落ちた');
      },
    });
    const result = await h.observer.observe(record({ backgroundTasks: [shell('x')] }));
    expect(result).toEqual(CONTINUE);
    expect(h.notes[0]).toContain('所有者を引けなかった');
  });

  it('tryObservation 自体が投げたら、先頭の片付けは try の外なので observe は reject する（握らない）', async () => {
    const h = harness({
      tryObservation: () => {
        throw new Error('tryObservation が落ちた');
      },
    });
    await expect(h.observer.observe(record())).rejects.toThrow('tryObservation が落ちた');
    expect(h.notes).toEqual([]);
  });

  it('診断の note が投げたら、失敗の note が 1 本出て continue。旗は note の前に立っている', async () => {
    let thrown = false;
    const texts: string[] = [];
    const h = harness({
      note: (text) => {
        texts.push(text);
        if (!thrown) {
          thrown = true;
          throw new Error('note が落ちた');
        }
      },
    });
    const input = record({ backgroundTasks: [shell('x')] });
    expect(await h.observer.observe(input)).toEqual(CONTINUE);
    expect(await h.observer.observe(input)).toEqual(CONTINUE);
    expect(texts).toHaveLength(2);
    expect(texts[1]).toBe('SubagentStop の観測に失敗した: Error: note が落ちた');
  });

  it('失敗の note も投げたら、黙って諦める（continue）', async () => {
    const h = harness({
      note: () => {
        throw new Error('note が落ちた');
      },
    });
    expect(await h.observer.observe(record({ backgroundTasks: [shell('x')] }))).toEqual(CONTINUE);
  });

  it('recordCutOff が投げたら、マネージャーへは知らせず continue、失敗の note が出る', async () => {
    const h = harness({
      owners: { a: 'agent-1' },
      recordCutOff: () => {
        throw new Error('cutOff が落ちた');
      },
    });
    const result = await h.observer.observe(record({ backgroundTasks: [shell('a')] }));
    expect(result).toEqual(CONTINUE);
    expect(h.manager).toEqual([]);
    expect(h.notes.at(-1)).toBe('SubagentStop の観測に失敗した: Error: cutOff が落ちた');
  });

  it('resumeGuidance が投げたら、マネージャーへは知らせず continue', async () => {
    const h = harness({
      owners: { a: 'agent-1' },
      resumeGuidance: () => {
        throw new Error('案内が落ちた');
      },
    });
    const result = await h.observer.observe(record({ backgroundTasks: [shell('a')] }));
    expect(result).toEqual(CONTINUE);
    expect(h.manager).toEqual([]);
    expect(h.notes.at(-1)).toBe('SubagentStop の観測に失敗した: Error: 案内が落ちた');
  });

  it('notifyManager が投げても continue（失敗の note）', async () => {
    const h = harness({
      owners: { a: 'agent-1' },
      notifyManager: () => {
        throw new Error('知らせが落ちた');
      },
    });
    const result = await h.observer.observe(record({ backgroundTasks: [shell('a')] }));
    expect(result).toEqual(CONTINUE);
    expect(h.notes.at(-1)).toBe('SubagentStop の観測に失敗した: Error: 知らせが落ちた');
  });
});

describe('参照のまま使うこと（値に写さない）', () => {
  it('stopState: 作った後に外から載せた所有者が効く。ここが立てた旗が外から見える', async () => {
    const h = harness();
    h.real.setBackgroundTaskOwner('late', 'agent-1', 'sleep 1');
    const result = await h.observer.observe(record({ backgroundTasks: [shell('late')] }));
    expect(result).toEqual(CONTINUE);
    expect(h.manager).toHaveLength(1);
    expect(h.real.ownerLookupFailureNoted).toBe(false);
    await h.observer.observe(record({ backgroundTasks: [shell('orphan')] }));
    expect(h.real.ownerLookupFailureNoted).toBe(true);
  });
});
