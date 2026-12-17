import { describe, expect, it } from 'vitest';

import { owedWakeReopenedNudge, RunnerOwedWake } from './runner-owed-wake.js';

/** 担当が背景処理を1本残してターンを閉じた状態を作る。 */
function closedTurnWith(task: { id: string; taskType: string }): RunnerOwedWake {
  const owed = new RunnerOwedWake();
  owed.noteTurnActivity();
  owed.noteLiveSet([task]);
  owed.noteTurnEnded();
  return owed;
}

describe('RunnerOwedWake: 背景処理の完了で CLI が起こすはずのターンを、まだ回していないか', () => {
  it('ターンの外で一覧から消えた背景処理は、借りとして残る', () => {
    const owed = closedTurnWith({ id: 'agent-1', taskType: 'local_agent' });
    owed.noteLiveSet([]);
    expect(owed.takeOwed()).toEqual([{ id: 'agent-1', taskType: 'local_agent' }]);
  });

  it('完了の知らせだけでも（一覧から消える前でも）借りに数える', () => {
    const owed = closedTurnWith({ id: 'bash-1', taskType: 'local_bash' });
    owed.noteTaskFinished('bash-1');
    expect(owed.takeOwed()).toEqual([{ id: 'bash-1', taskType: 'local_bash' }]);
  });

  it('一覧に載ったことのない id の完了の知らせ（前景の作業者）は借りに数えない', () => {
    const owed = new RunnerOwedWake();
    owed.noteTurnActivity();
    owed.noteTaskFinished('foreground-agent');
    owed.noteTurnEnded();
    expect(owed.takeOwed()).toEqual([]);
  });

  it('借りが生じた後に始まったターンが終われば、借りは返る', () => {
    const owed = closedTurnWith({ id: 'agent-1', taskType: 'local_agent' });
    owed.noteTaskFinished('agent-1');
    owed.noteTurnActivity();
    owed.noteLiveSet([]);
    owed.noteTurnEnded();
    expect(owed.takeOwed()).toEqual([]);
  });

  it('借りより前に始まったターンの終わりでは返さない（途中で届いた知らせは次のターンへ回されうる）', () => {
    const owed = new RunnerOwedWake();
    owed.noteTurnActivity();
    owed.noteLiveSet([{ id: 'bash-1', taskType: 'local_bash' }]);
    owed.noteLiveSet([]);
    owed.noteTurnEnded();
    expect(owed.takeOwed()).toEqual([{ id: 'bash-1', taskType: 'local_bash' }]);
  });

  it('始まったターンが開いたままなら返さない（終わりを見るまで借りは残る）', () => {
    const owed = closedTurnWith({ id: 'agent-1', taskType: 'local_agent' });
    owed.noteLiveSet([]);
    owed.noteTurnActivity();
    expect(owed.takeOwed()).toEqual([{ id: 'agent-1', taskType: 'local_agent' }]);
  });

  it('増えた背景処理は借りに数えない', () => {
    const owed = new RunnerOwedWake();
    owed.noteLiveSet([{ id: 'bash-1', taskType: 'local_bash' }]);
    expect(owed.takeOwed()).toEqual([]);
  });

  it('CLI の再起動で一覧を空から数え直しても、消えたとは数えない', () => {
    const owed = closedTurnWith({ id: 'agent-1', taskType: 'local_agent' });
    owed.resetLiveSet();
    owed.noteLiveSet([]);
    expect(owed.takeOwed()).toEqual([]);
  });

  it('取り出した借りは空になる（同じ借りで二度起こさない）', () => {
    const owed = closedTurnWith({ id: 'agent-1', taskType: 'local_agent' });
    owed.noteLiveSet([]);
    expect(owed.takeOwed()).toHaveLength(1);
    expect(owed.takeOwed()).toEqual([]);
  });
});

describe('RunnerOwedWake#blocksInputClose: CLI の入力を閉じる（手の空いた CLI の畳み・鍵の付け替えの畳み直し）のを控えるか', () => {
  const GRACE = 60_000;

  function clocked(): { owed: RunnerOwedWake; advance: (ms: number) => void } {
    let now = 1_000_000;
    return {
      owed: new RunnerOwedWake(() => now),
      advance: (ms) => {
        now += ms;
      },
    };
  }

  it('借りもターンの開きも無ければ控えない', () => {
    const { owed } = clocked();
    owed.noteTurnActivity();
    owed.noteTurnEnded();
    expect(owed.blocksInputClose(GRACE)).toBe(false);
  });

  it('ターンが開いている間は控える（status が done のままの、CLI が自分で起こしたターンを含む）', () => {
    const { owed, advance } = clocked();
    owed.noteTurnActivity();
    advance(10 * GRACE);
    expect(owed.blocksInputClose(GRACE)).toBe(true);
    owed.noteTurnEnded();
    expect(owed.blocksInputClose(GRACE)).toBe(false);
  });

  it('背景処理がターンの外で終わり、CLI がまだターンを起こしていない間は控える', () => {
    const { owed, advance } = clocked();
    owed.noteTurnActivity();
    owed.noteLiveSet([{ id: 'bash-1', taskType: 'local_bash' }]);
    owed.noteTurnEnded();
    advance(5_000);
    owed.noteLiveSet([]);
    advance(GRACE - 1);
    expect(owed.blocksInputClose(GRACE)).toBe(true);
  });

  it('知らせで起きたターンが終われば、借りは返り、控えない', () => {
    const { owed, advance } = clocked();
    owed.noteTurnActivity();
    owed.noteLiveSet([{ id: 'bash-1', taskType: 'local_bash' }]);
    owed.noteTurnEnded();
    owed.noteLiveSet([]);
    advance(1_000);
    owed.noteTurnActivity();
    expect(owed.blocksInputClose(GRACE)).toBe(true);
    owed.noteTurnEnded();
    expect(owed.blocksInputClose(GRACE)).toBe(false);
  });

  it('借りが残っても、ターンが起きないまま猶予が過ぎたら控えない（知らせは前のターンの中で読まれている）', () => {
    const { owed, advance } = clocked();
    owed.noteTurnActivity();
    owed.noteLiveSet([{ id: 'bash-1', taskType: 'local_bash' }]);
    owed.noteTurnEnded();
    owed.noteLiveSet([]);
    advance(GRACE);
    expect(owed.blocksInputClose(GRACE)).toBe(false);
  });

  it('ターンの途中で生じた借りは、そのターンの終わりから猶予を数える（長いターンの後に起こすターンを待つ）', () => {
    const { owed, advance } = clocked();
    owed.noteTurnActivity();
    owed.noteLiveSet([{ id: 'bash-1', taskType: 'local_bash' }]);
    owed.noteLiveSet([]);
    advance(10 * GRACE);
    owed.noteTurnEnded();
    advance(GRACE - 1);
    expect(owed.blocksInputClose(GRACE)).toBe(true);
    advance(1);
    expect(owed.blocksInputClose(GRACE)).toBe(false);
  });

  it('CLI のプロセスが終われば、turn_ended が来なくてもターンの開きは外れる。借りと猶予は残す（#6919 の案A）', () => {
    const { owed, advance } = clocked();
    owed.noteTurnActivity();
    owed.noteLiveSet([{ id: 'bash-1', taskType: 'local_bash' }]);
    owed.noteTurnEnded();
    owed.noteLiveSet([]);
    advance(1_000);
    owed.noteTurnActivity();
    owed.noteProcessEnded();
    // 猶予の内なので、借りでまだ控える
    expect(owed.blocksInputClose(GRACE)).toBe(true);
    advance(GRACE);
    // 猶予が過ぎれば控えない: 落ちたプロセスのターンの開きが残らない
    expect(owed.blocksInputClose(GRACE)).toBe(false);
    expect(owed.takeOwed()).toEqual([{ id: 'bash-1', taskType: 'local_bash' }]);
  });

  it('借りで控えている残りの長さを返す（猶予が過ぎたこと自体は出来事にならないので、待つ側はこの長さの後に判定し直す）', () => {
    const { owed, advance } = clocked();
    expect(owed.owedGraceLeftMs(GRACE)).toBe(0);
    owed.noteTurnActivity();
    owed.noteLiveSet([{ id: 'bash-1', taskType: 'local_bash' }]);
    owed.noteTurnEnded();
    owed.noteLiveSet([]);
    advance(15_000);
    expect(owed.owedGraceLeftMs(GRACE)).toBe(GRACE - 15_000);
    advance(GRACE);
    expect(owed.owedGraceLeftMs(GRACE)).toBe(0);
  });

  it('inputCloseHold は、控えるかと残りの長さを同じ時刻読みから返す（猶予の境目で、控えるのに残り 0 を返さない。#6985）', () => {
    // 読むたびに 1ms 進む時計: 2回読む作りなら、境目で「控える」と「残り 0」が同時に出る
    let now = 1_000_000;
    const owed = new RunnerOwedWake(() => now++);
    owed.noteTurnActivity();
    owed.noteLiveSet([{ id: 'bash-1', taskType: 'local_bash' }]);
    owed.noteTurnEnded();
    owed.noteLiveSet([]);
    const owedAt = now - 1;
    now = owedAt + GRACE - 1;
    expect(owed.inputCloseHold(GRACE)).toEqual({ blocks: true, owedGraceLeftMs: 1 });
    expect(owed.inputCloseHold(GRACE)).toEqual({ blocks: false, owedGraceLeftMs: 0 });

    // ターンが開いていれば、借りの猶予が過ぎていても控える（残りは 0。起こすのはターンの終わり）
    owed.noteTurnActivity();
    expect(owed.inputCloseHold(GRACE)).toEqual({ blocks: true, owedGraceLeftMs: 0 });
  });

  it('生きている背景処理の数は直前の一覧の数で、プロセスの起動で 0 へ戻る（クローンが入力を閉じる判定に使う）', () => {
    const owed = new RunnerOwedWake();
    expect(owed.liveCount).toBe(0);
    owed.noteLiveSet([
      { id: 'bash-1', taskType: 'local_bash' },
      { id: 'agent-1', taskType: 'local_agent' },
    ]);
    expect(owed.liveCount).toBe(2);
    owed.noteLiveSet([{ id: 'agent-1', taskType: 'local_agent' }]);
    expect(owed.liveCount).toBe(1);
    owed.resetLiveSet();
    expect(owed.liveCount).toBe(0);
  });
});

describe('owedWakeReopenedNudge', () => {
  it('id・種類・command・出力の置き場所を並べ、待たずに確かめて続けよと言う', () => {
    const text = owedWakeReopenedNudge([
      { id: 'agent-1', taskType: 'local_agent', outputFile: '/tmp/agent-1.output' },
      { id: 'bash-1', taskType: 'local_bash', command: 'pnpm test', outputFile: null },
    ]);
    expect(text).toContain('- id=agent-1 種類=local_agent 出力: /tmp/agent-1.output');
    expect(text).toContain('- id=bash-1 種類=local_bash command=pnpm test 出力: 取れなかった');
    expect(text).toContain('待っていても来ない');
    expect(text).toContain('続きを進めよ');
  });
});
