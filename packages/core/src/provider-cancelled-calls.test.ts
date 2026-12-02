import { describe, expect, it } from 'vitest';

import { ProviderCancelledCalls } from './provider-cancelled-calls.js';

function clock(start = Date.parse('2026-12-01T15:32:00.000Z')) {
  let now = start;
  return {
    now: () => now,
    advance: (ms: number) => {
      now += ms;
    },
  };
}

const cancelled = (ids: string[], parentToolUseId: string | null = null) =>
  ({
    type: 'tool_result',
    toolUseIds: ids,
    providerCancelledToolUseIds: ids,
    parentToolUseId,
  }) as const;

const ok = (ids: string[], parentToolUseId: string | null = null) =>
  ({ type: 'tool_result', toolUseIds: ids, parentToolUseId }) as const;

describe('ProviderCancelledCalls — 取り消しの記録', () => {
  it('取り消しの時刻・id・拒否ではないこと・alteroid 側の材料を1行に残す', () => {
    const c = clock();
    const calls = new ProviderCancelledCalls(c.now);
    calls.noteInput(false);
    c.advance(2_500);

    const record = calls.noteToolResult(cancelled(['toolu_018bd3e1']), undefined);

    expect(record).toContain('toolu_018bd3e1');
    expect(record).toContain('担当本人');
    expect(record).toContain('2026-12-01T15:32:02.500Z');
    expect(record).toContain('許可の拒否ではない');
    expect(record).toContain('runner の畳み=なし');
    expect(record).toContain('直前の入力=2.5 秒前（依頼者の言葉');
    expect(record).toContain('確認=toolu_018bd3e1=確認の待ちなし');
  });

  it('取り消しを含まない結果では何も残さない', () => {
    const calls = new ProviderCancelledCalls();
    expect(calls.noteToolResult(ok(['toolu_a']), undefined)).toBeUndefined();
  });

  it('確認の待ちを SDK が中断していたら、それを道筋として残す', () => {
    const c = clock();
    const calls = new ProviderCancelledCalls(c.now);
    const controller = new AbortController();
    calls.noteAsk('toolu_a', controller.signal);
    c.advance(1_200);
    controller.abort();

    const record = calls.noteToolResult(cancelled(['toolu_a']), undefined);

    expect(record).toContain('toolu_a=確認の待ちを SDK が中断していた（1.2 秒前に訊かれた）');
  });

  it('確認の待ちが中断されていなければ、そう残す', () => {
    const calls = new ProviderCancelledCalls();
    calls.noteAsk('toolu_a', new AbortController().signal);

    const record = calls.noteToolResult(cancelled(['toolu_a']), undefined);

    expect(record).toContain('中断の合図は来ていない');
  });

  it('runner が CLI を畳みにかかっていた・降格して再試行していた回は、それを材料に載せる', () => {
    const calls = new ProviderCancelledCalls();
    calls.noteRefusal(true);

    const record = calls.noteToolResult(cancelled(['toolu_a']), 'idle-release');

    expect(record).toContain('runner の畳み=手が空いた CLI を畳みにかかっている');
    expect(record).toContain('拒否からの降格（応答の差し替え）=あり');
  });

  it('runner が入力を閉じた後の取り消しは、ターンの中断ではなく、フックに問い合わせられなかった経路として名指す', () => {
    const calls = new ProviderCancelledCalls();

    const rotation = calls.noteToolResult(cancelled(['toolu_a']), 'input-closed-token-rotation');
    const idle = calls.noteToolResult(cancelled(['toolu_b']), 'input-closed-idle-release');

    expect(rotation).toContain('runner の畳み=鍵の付け替えで入力を閉じた後');
    expect(rotation).toContain('PreToolUse のフックを runner へ問い合わせられず');
    expect(rotation).toContain('ターンの中断ではない');
    expect(rotation).not.toContain('中断は SDK の内側で起きている');
    expect(idle).toContain('runner の畳み=手が空いた CLI を畳むため入力を閉じた後');
  });

  it('入力を閉じる前（意図だけ）なら、閉じた後とは言わない', () => {
    const calls = new ProviderCancelledCalls();
    const record = calls.noteToolResult(cancelled(['toolu_a']), 'token-rotation');
    expect(record).toContain('入力はまだ閉じていない');
    expect(record).not.toContain('PreToolUse のフックを runner へ問い合わせられず');
  });

  it('作業者の中の取り消しは、どの Task の中かを残す', () => {
    const calls = new ProviderCancelledCalls();
    const record = calls.noteToolResult(cancelled(['toolu_w'], 'toolu_task'), undefined);
    expect(record).toContain('作業者（Task の tool_use toolu_task）');
  });
});

describe('ProviderCancelledCalls — ターンの終わりの言い直し', () => {
  it('担当本人の呼び出しが取り消されたままターンが終わったら、拒否ではないと言い直す1通を組む', () => {
    const calls = new ProviderCancelledCalls();
    calls.noteToolResult(cancelled(['toolu_a', 'toolu_b']), undefined);

    const end = calls.takeAtTurnEnd('aborted_tools', undefined);

    expect(end.record).toContain('ターンの終わり方: aborted_tools');
    expect(end.nudge).toContain('toolu_a, toolu_b');
    expect(end.nudge).toContain('拒否していない');
    expect(end.nudge).toContain('打ち直し');
  });

  it('取り消しの後に担当が別の道具を回していれば、止まっていないので言い直さない（記録は残す）', () => {
    const calls = new ProviderCancelledCalls();
    calls.noteToolResult(cancelled(['toolu_a']), undefined);
    calls.noteToolResult(ok(['toolu_next']), undefined);

    const end = calls.takeAtTurnEnd('completed', undefined);

    expect(end.record).toBeDefined();
    expect(end.nudge).toBeUndefined();
  });

  it('作業者の中だけの取り消しでは、担当へ言い直さない', () => {
    const calls = new ProviderCancelledCalls();
    calls.noteToolResult(cancelled(['toolu_w'], 'toolu_task'), undefined);

    expect(calls.takeAtTurnEnd('completed', undefined).nudge).toBeUndefined();
  });

  it('入力を閉じた後の取り消しなら、言い直しでもその経路を名指し、開き直したので打ち直せば通ると言う', () => {
    const calls = new ProviderCancelledCalls();
    calls.noteToolResult(cancelled(['toolu_a']), 'input-closed-token-rotation');

    const end = calls.takeAtTurnEnd('completed', 'input-closed-token-rotation');

    expect(end.nudge).toContain('入力を閉じた後');
    expect(end.nudge).toContain('打ち直せば通る');
    expect(end.nudge).not.toContain('ターンを中断したとき');
  });

  it('経路が分からない取り消しの言い直しは、ターンの中断だけに決めつけない', () => {
    const calls = new ProviderCancelledCalls();
    calls.noteToolResult(cancelled(['toolu_a']), undefined);

    const nudge = calls.takeAtTurnEnd('aborted_tools', undefined).nudge;

    expect(nudge).toContain('ターンを中断したとき');
    expect(nudge).toContain('入力を閉じた後');
  });

  it('runner が止めている最中なら言い直さない', () => {
    const calls = new ProviderCancelledCalls();
    calls.noteToolResult(cancelled(['toolu_a']), 'stopping');

    expect(calls.takeAtTurnEnd(undefined, 'stopping').nudge).toBeUndefined();
  });

  it('取り消しの無いターンでは何も返さず、前のターンの取り消しを持ち越さない', () => {
    const calls = new ProviderCancelledCalls();
    calls.noteToolResult(cancelled(['toolu_a']), undefined);
    calls.takeAtTurnEnd('aborted_tools', undefined);

    expect(calls.takeAtTurnEnd('completed', undefined)).toEqual({});
  });

  it('言い直した後も取り消しが続く間は言い直さない（取り消しの無いターンを挟めば、また言い直す）', () => {
    const calls = new ProviderCancelledCalls();
    calls.noteToolResult(cancelled(['toolu_a']), undefined);
    expect(calls.takeAtTurnEnd('aborted_tools', undefined).nudge).toBeDefined();

    calls.noteToolResult(cancelled(['toolu_b']), undefined);
    const second = calls.takeAtTurnEnd('aborted_tools', undefined);
    expect(second.nudge).toBeUndefined();
    expect(second.record).toContain('今回は言い直しを入れていない');
    calls.noteToolResult(cancelled(['toolu_b2']), undefined);
    expect(calls.takeAtTurnEnd('aborted_tools', undefined).nudge).toBeUndefined();

    calls.takeAtTurnEnd('completed', undefined);
    calls.noteToolResult(cancelled(['toolu_c']), undefined);
    expect(calls.takeAtTurnEnd('aborted_tools', undefined).nudge).toBeDefined();
  });
});
