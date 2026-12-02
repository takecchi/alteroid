import type { AgentEvent } from './agent-events.js';

type ToolResultEvent = Extract<AgentEvent, { type: 'tool_result' }>;

/**
 * runner がその時点で CLI を畳みにかかっていたか（取り消しの出所の候補として記録に載せる）。
 * `input-closed-*` は入力を閉じ終えた後（CLI が走りかけのターンを回している間）。`idle-release`・`token-rotation` は閉じる意図が立っているだけで、まだ閉じていない。
 */
export type RunnerClosingState =
  | 'stopping'
  | 'idle-release'
  | 'token-rotation'
  | 'input-closed-idle-release'
  | 'input-closed-token-rotation'
  | undefined;

// 中断の時刻は取らず、取り消しの時点で `signal.aborted` を読む: リスナーを足すと、答えで外れる確認のリスナーの約束（`runner-request-queue.ts`）の外に、外れないリスナーが残るため
interface AskRecord {
  askedAt: number;
  signal: AbortSignal;
}

interface CancelledCall {
  toolUseId: string;
  at: number;
  parentToolUseId: string | null;
}

export interface CancelledCallsAtTurnEnd {
  /** そのターンで取り消しがあったときの締めの記録（ターンの終わり方つき）。無ければ無い */
  record?: string;
  /** 担当へ入れる言い直し（alteroid 製の1通）。入れないときは無い */
  nudge?: string;
}

// 確認の記録を無制限に溜めない: 担当は何百回も確認を出しうるが、照らすのは同じターンの取り消しだけのため
const ASK_RECORD_LIMIT = 200;

/**
 * provider（Claude Code）が許可の判断ではない理由で道具の呼び出しを取り消したことを、出所の材料と時刻つきで記録し、
 * 担当がそれを「利用者の拒否」と読んで止まったままにならないよう、言い直しの1通を組む。
 *
 * 同じ文になる経路は2つある（`claude-provider.ts` の `CLAUDE_CANCELLED_TOOL_RESULT_TEXT`）: ターンの中断と、runner が入力を閉じた後の
 * 呼び出し（PreToolUse のフックを runner へ問い合わせられず、ターンを止めないまま取り消される）。後者は runner の側で
 * 「入力を閉じた後か」が分かるので、そうなら経路を名指す。それ以外は出所を alteroid 側から言い切れない（中断の理由は SDK の中に
 * しか無く、ホストへは流れない）。だから判定ではなく、alteroid 側で取り消しにつながりうる操作（runner の畳み・確認の待ちの中断・
 * 応答の差し替え・直前の入力）を、取り消しの時点の観測としてそのまま並べる。
 */
export class ProviderCancelledCalls {
  readonly #now: () => number;
  #lastInput: { at: number; synthetic: boolean } | undefined;
  readonly #asks = new Map<string, AskRecord>();
  #turnCancelled: CancelledCall[] = [];
  #lastMainResultCancelled = false;
  #refusalFellBackAt: number | undefined;
  // 言い直しを入れたターンがまた取り消しで止まったら、もう入れない（記録だけ残す）: 同じ取り消しが続く回に、言い直しと取り消しが交互に回り続けないため
  #nudgedLastTurn = false;

  constructor(now: () => number = Date.now) {
    this.#now = now;
  }

  noteInput(synthetic: boolean): void {
    this.#lastInput = { at: this.#now(), synthetic };
  }

  noteAsk(toolUseId: string, signal: AbortSignal): void {
    this.#asks.delete(toolUseId);
    this.#asks.set(toolUseId, { askedAt: this.#now(), signal });
    while (this.#asks.size > ASK_RECORD_LIMIT) {
      const oldest = this.#asks.keys().next().value;
      if (oldest === undefined) break;
      this.#asks.delete(oldest);
    }
  }

  noteRefusal(fellBack: boolean): void {
    if (fellBack) this.#refusalFellBackAt = this.#now();
  }

  /** 取り消しを含む結果なら、日誌へ残す記録の一文を返す。 */
  noteToolResult(event: ToolResultEvent, closing: RunnerClosingState): string | undefined {
    const cancelled = new Set(event.providerCancelledToolUseIds ?? []);
    const parent = event.parentToolUseId ?? null;
    if (parent === null && (event.toolUseIds?.length ?? 0) > 0) {
      this.#lastMainResultCancelled = cancelled.size > 0;
    }
    if (cancelled.size === 0) return undefined;
    const at = this.#now();
    for (const toolUseId of cancelled) {
      this.#turnCancelled.push({ toolUseId, at, parentToolUseId: parent });
    }
    return this.#describe([...cancelled], parent, at, closing);
  }

  takeAtTurnEnd(
    terminalReason: string | undefined,
    closing: RunnerClosingState,
  ): CancelledCallsAtTurnEnd {
    const cancelled = this.#turnCancelled;
    const lastMainCancelled = this.#lastMainResultCancelled;
    this.#turnCancelled = [];
    this.#lastMainResultCancelled = false;
    this.#refusalFellBackAt = undefined;
    if (cancelled.length === 0) {
      this.#nudgedLastTurn = false;
      return {};
    }
    const main = cancelled.filter((call) => call.parentToolUseId === null);
    const record =
      `取り消しのあったターンが終わった（取り消し ${String(cancelled.length)} 件・うち担当本人 ${String(main.length)} 件。` +
      `ターンの終わり方: ${terminalReason ?? '（provider が名乗らなかった）'}・時刻 ${new Date(this.#now()).toISOString()}）。`;
    // 担当本人の呼び出しが取り消されたまま終わったときだけ言い直す: 作業者の分は作業者の報告で担当へ戻り、担当が後で別の道具を回していれば止まってはいないため
    const wantsNudge = main.length > 0 && lastMainCancelled && closing !== 'stopping';
    if (!wantsNudge) return { record };
    // 印は下ろさない: 取り消しの無いターンを挟むまで、続く取り消しには言い直さない
    if (this.#nudgedLastTurn) {
      return {
        record: `${record} 言い直しを入れた後も取り消しが続いているので、今回は言い直しを入れていない（取り消しの無いターンを挟めば、また入れる）。`,
      };
    }
    this.#nudgedLastTurn = true;
    return {
      record,
      nudge: providerCancelledNudge(
        main.map((call) => call.toolUseId),
        isInputClosed(closing),
      ),
    };
  }

  #describe(
    toolUseIds: string[],
    parent: string | null,
    at: number,
    closing: RunnerClosingState,
  ): string {
    const who = parent === null ? '担当本人' : `作業者（Task の tool_use ${parent}）`;
    const asks = toolUseIds.map((id) => {
      const ask = this.#asks.get(id);
      if (ask === undefined) return `${id}=確認の待ちなし`;
      return ask.signal.aborted
        ? `${id}=確認の待ちを SDK が中断していた（${secondsBefore(ask.askedAt, at)}に訊かれた）`
        : `${id}=確認の待ちあり（${secondsBefore(ask.askedAt, at)}に訊かれ、中断の合図は来ていない）`;
    });
    const input =
      this.#lastInput === undefined
        ? 'このセッションでまだ無い'
        : `${secondsBefore(this.#lastInput.at, at)}（${this.#lastInput.synthetic ? 'alteroid 製' : '依頼者の言葉'}。優先度は付けていないので割り込みにはならない）`;
    const refusal =
      this.#refusalFellBackAt === undefined
        ? 'なし'
        : `あり（${secondsBefore(this.#refusalFellBackAt, at)}。応答の差し替えで走りかけの呼び出しが取り消されうる）`;
    const path = isInputClosed(closing)
      ? 'runner がこの CLI の入力を閉じた後の呼び出しで、Claude Code は PreToolUse のフックを runner へ問い合わせられず、' +
        'ターンを止めないまま取り消した（ターンの中断ではない。閉じた後の呼び出しは、このターンが終わるまで全部同じ文で返る）。'
      : 'alteroid は担当へ interrupt を送らず、入力に優先度も付けない。上のどれにも当たらなければ、取り消しは SDK の内側で起きている。';
    return (
      `道具の呼び出し ${String(toolUseIds.length)} 件（${who}・${toolUseIds.join(', ')}）が、誰も拒否していないのに ` +
      `Claude Code に取り消された（結果の文は "The user doesn't want to take this action right now…" だが、許可の拒否ではない）。` +
      `時刻 ${new Date(at).toISOString()}。` +
      `alteroid 側の材料: runner の畳み=${describeClosing(closing)} / 確認=${asks.join('; ')} / ` +
      `直前の入力=${input} / 拒否からの降格（応答の差し替え）=${refusal}。` +
      path
    );
  }
}

function isInputClosed(closing: RunnerClosingState): boolean {
  return closing === 'input-closed-idle-release' || closing === 'input-closed-token-rotation';
}

function describeClosing(closing: RunnerClosingState): string {
  switch (closing) {
    case 'stopping':
      return '止めている最中（CLI を閉じる）';
    case 'idle-release':
      return '手が空いた CLI を畳みにかかっている（入力はまだ閉じていない）';
    case 'token-rotation':
      return '鍵の付け替えで畳む意図が立っている（入力はまだ閉じていない）';
    case 'input-closed-idle-release':
      return '手が空いた CLI を畳むため入力を閉じた後';
    case 'input-closed-token-rotation':
      return '鍵の付け替えで入力を閉じた後';
    default:
      return 'なし';
  }
}

function secondsBefore(then: number, at: number): string {
  const seconds = Math.max(0, at - then) / 1000;
  return `${seconds.toFixed(1)} 秒前`;
}

/**
 * 担当へ入れる言い直し。`inputClosed` なら、取り消しの経路（runner が入力を閉じた後でフックに問い合わせられなかった）を名指す:
 * この1通は開き直した新しいセッションに届くので、打ち直せば通ることも言える。
 */
export function providerCancelledNudge(
  toolUseIds: readonly string[],
  inputClosed = false,
): string {
  const why = inputClosed
    ? 'alteroid が CLI を畳み直すため入力を閉じた後の呼び出しで、Claude Code が許可の確認（フック）を問い合わせられずに入れた決まり文句で、許可の判断ではない。' +
      'このセッションは開き直してあるので、打ち直せば通る。'
    : 'Claude Code がターンを中断したとき、または alteroid が CLI の入力を閉じた後で許可の確認（フック）を問い合わせられなかったときに入れる決まり文句で、許可の判断ではない。';
  return (
    `（alteroid より: 直前の道具の呼び出し ${String(toolUseIds.length)} 件（${toolUseIds.join(', ')}）に返った ` +
    `"The user doesn't want to take this action right now. STOP what you are doing and wait for the user to tell you how to proceed." は、` +
    `利用者もクローンも拒否していない。${why}` +
    '止まって指示を待つ必要は無い。その呼び出しがまだ要るなら同じ入力で打ち直し、作業を続けること。）'
  );
}
