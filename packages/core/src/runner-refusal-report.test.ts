import type { Options, Query, SDKMessage, query as sdkQuery } from '@anthropic-ai/claude-agent-sdk';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { makeTempDirSync } from '../../../vitest.tmpdir.js';

import { failedReportBodyOf } from './quota-stop-notice.js';
import { createRunnerHost, type RunnerHost } from './runner.js';
import type { RunnerEvent } from './runner-protocol.js';

// マネージャーのターンが安全分類器（safeguards）に止められて終わったとき、runner の報告がそれを構造化した印（`failure.refusal`）と
// 本文の注記で運ぶことを、SDK のメッセージを入口に外から見える `report` だけで縛る（#7060）。
// 判定はクローン層と同じ `refusalOfFailure`: そのターンの `refusal` の合図を主、失敗文の `safeguards flagged` を弱い補助にする。
// `api_error_status` には依らない（値が分かっていないため。ここでは欄を付けない回と 400 を付けた回の両方を通す）。
// 実時間では待たない（待つのはマイクロタスクの周回と `setTimeout(0)` だけ）。

const FLAGGED =
  "API Error: Claude Opus 5.5's safeguards flagged this message. It looked like a request for Claude's internal reasoning. " +
  'Start a new session to continue. Details: [reasoning_extraction]';

interface Started {
  options: Options;
  push: (message: SDKMessage) => void;
  finish: () => void;
}

function fakeRunnerSdk(): { fn: typeof sdkQuery; started: Started[] } {
  const started: Started[] = [];
  const fn = ((input: { options: Options }) => {
    let emit: ((message: SDKMessage | null) => void) | null = null;
    const buffered: SDKMessage[] = [];
    const record: Started = {
      options: input.options,
      finish: () => emit?.(null),
      push: (message) => {
        if (emit) {
          const resolve = emit;
          emit = null;
          resolve(message);
        } else {
          buffered.push(message);
        }
      },
    };
    started.push(record);
    async function* generate(): AsyncGenerator<SDKMessage, void> {
      yield {
        type: 'system',
        subtype: 'init',
        session_id: `sess-${started.length}`,
        uuid: `uuid-${started.length}`,
      } as unknown as SDKMessage;
      for (;;) {
        const next = buffered.shift();
        if (next !== undefined) {
          yield next;
          continue;
        }
        const message = await new Promise<SDKMessage | null>((resolve) => {
          emit = resolve;
        });
        emit = null;
        if (message === null) return;
        yield message;
      }
    }
    return Object.assign(generate(), {
      close: () => record.finish(),
      interrupt: async () => undefined,
      applyFlagSettings: async () => undefined,
    }) as unknown as Query;
  }) as unknown as typeof sdkQuery;
  return { fn, started };
}

let dir: string;
let host: RunnerHost | undefined;

beforeEach(() => {
  dir = makeTempDirSync('alteroid-runner-refusal-report-');
});

afterEach(async () => {
  await host?.shutdown().catch(() => undefined);
  host = undefined;
});

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

type Report = Extract<RunnerEvent, { type: 'report' }>;

async function open(): Promise<{ started: Started; reports: () => Report[] }> {
  const events: RunnerEvent[] = [];
  const { fn, started } = fakeRunnerSdk();
  host = createRunnerHost({
    runnerId: 'runner-test',
    workspacePath: dir,
    emit: (event) => {
      events.push(event);
    },
    queryFn: fn,
    env: {},
  });
  await host.start({ managerId: 'mgr-1', request: '走る', cwd: dir });
  const first = started[0];
  if (first === undefined) throw new Error('セッションが開いていない');
  events.length = 0;
  return {
    started: first,
    reports: () => events.filter((event): event is Report => event.type === 'report'),
  };
}

function result(
  started: Started,
  fields: { text: string; isError?: boolean; status?: number; uuid?: string },
): void {
  started.push({
    type: 'result',
    subtype: 'success',
    result: fields.text,
    session_id: 'sess-mgr',
    uuid: fields.uuid ?? 'uuid-result',
    ...(fields.isError === undefined ? {} : { is_error: fields.isError }),
    ...(fields.status === undefined ? {} : { api_error_status: fields.status }),
  } as unknown as SDKMessage);
}

function refusal(started: Started, subtype: string, category?: string): void {
  started.push({
    type: 'system',
    subtype,
    original_model: 'claude-opus-5-5',
    ...(category === undefined ? {} : { api_refusal_category: category }),
    session_id: 'sess-mgr',
    uuid: `uuid-refusal-${subtype}`,
  } as unknown as SDKMessage);
}

async function settle(): Promise<void> {
  await tick();
  await tick();
}

describe('安全分類器に止められたターンの報告（failure.refusal と本文の注記）', () => {
  it('result_is_error の失敗文が safeguards flagged なら、構造の合図が無く api_error_status も無くても refusal を載せる。category は Details から拾う', async () => {
    const rig = await open();
    result(rig.started, { text: FLAGGED, isError: true });
    await settle();
    const [report] = rig.reports();
    expect(report?.failure).toEqual({
      code: 'success',
      via: 'result_is_error',
      refusal: { category: 'reasoning_extraction' },
    });
    // 区分は変えない: 合流窓・畳みの判定は今までどおり `turn_failed` を読む
    expect(report?.synthesized).toBe('turn_failed');
    expect(report?.status).toBe('done');
  });

  it('本文の注記: SDK の本文はそのまま残し、その直後に「manager_send で続きを頼まず、manager_stop の後 supersedes で後継を立てる」を置く', async () => {
    const rig = await open();
    result(rig.started, { text: FLAGGED, isError: true, status: 400 });
    await settle();
    const text = rig.reports()[0]?.text ?? '';
    expect(
      text.startsWith('（このターンは応答を返さずに終わった: success/400 / result_is_error）\n'),
    ).toBe(true);
    // 本文を切り出す側（枠の束の材料）は、注記の手前で止まって SDK の文言だけを返す
    expect(failedReportBodyOf(text)).toBe(FLAGGED);
    expect(text).toContain('安全分類器（safeguards: reasoning_extraction）に止められて終わった');
    expect(text).toContain('**manager_send で続きを頼まないこと。**');
    const stopAt = text.indexOf('manager_stop でこのセッションを止めてから');
    const supersedesAt = text.indexOf(
      'manager_start の supersedes に managerId=mgr-1 を渡して後継を立てること',
    );
    expect(stopAt).toBeGreaterThan(-1);
    expect(supersedesAt).toBeGreaterThan(stopAt);
    expect(rig.reports()[0]?.failure?.status).toBe(400);
  });

  it('構造の合図（model_refusal_no_fallback）が同じターンに来ていれば、失敗文が safeguards の文言でなくても refusal を載せ、category は合図のものを使う', async () => {
    const rig = await open();
    refusal(rig.started, 'model_refusal_no_fallback', 'cyber');
    result(rig.started, { text: 'API Error: request was refused', isError: true });
    await settle();
    expect(rig.reports()[0]?.failure?.refusal).toEqual({ category: 'cyber' });
  });

  it('陰性対照: safeguards と無関係な失敗（429 の枠）には refusal も注記も付けない', async () => {
    const rig = await open();
    result(rig.started, { text: 'API Error: 429 rate limited', isError: true, status: 429 });
    await settle();
    const [report] = rig.reports();
    expect(report?.failure).toEqual({ code: 'success/429', via: 'result_is_error', status: 429 });
    expect(report?.text).not.toContain('安全分類器');
  });

  it('答えが返ったターンは、本文に safeguards flagged と書いてあっても、拒否の合図が来ていても失敗にも拒否にもしない', async () => {
    const rig = await open();
    refusal(rig.started, 'model_refusal_fallback', 'bio');
    result(rig.started, { text: `調べた結果: ${FLAGGED}` });
    await settle();
    const [report] = rig.reports();
    expect(report?.failure).toBeUndefined();
    expect(report?.text).not.toContain('manager_stop');
  });

  it('拒否の合図はそのターンで畳まれ、次のターンの無関係な失敗へ持ち越さない', async () => {
    const rig = await open();
    refusal(rig.started, 'model_refusal_fallback', 'bio');
    result(rig.started, { text: '済んだ', uuid: 'uuid-result-1' });
    await settle();
    result(rig.started, {
      text: 'API Error: 500 overloaded',
      isError: true,
      uuid: 'uuid-result-2',
    });
    await settle();
    const reports = rig.reports();
    expect(reports).toHaveLength(2);
    expect(reports[1]?.failure).toEqual({ code: 'success', via: 'result_is_error' });
  });
});
