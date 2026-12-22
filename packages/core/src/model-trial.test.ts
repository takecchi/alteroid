import type { SDKMessage } from '@anthropic-ai/claude-agent-sdk';
import { describe, expect, it } from 'vitest';

import { classifyModelTrial, reportedModelMismatch, runModelTrial } from './model-trial.js';

function stream(messages: object[]): () => AsyncIterable<SDKMessage> {
  return () =>
    (async function* () {
      for (const message of messages) yield message as SDKMessage;
    })();
}

const OPTIONS = { cwd: '/tmp', token: 'dummy-token-value', model: 'claude-opus-5-5' };

const init = (model: string) => ({ type: 'system', subtype: 'init', model });
const answered = { type: 'result', subtype: 'success', is_error: false, result: 'pong' };

describe('runModelTrial（SDK の応答を偽物にして、本物の1ターンの分け方を測る）', () => {
  it('答えたら ok。SDK が報告した実際のモデルも返す', async () => {
    const result = await runModelTrial(stream([init('claude-opus-5-5'), answered]), OPTIONS);
    expect(result).toEqual({ kind: 'ok', reportedModel: 'claude-opus-5-5' });
  });

  it('model_not_found は not_found', async () => {
    const result = await runModelTrial(
      stream([
        init('claude-opus-9-9'),
        { type: 'assistant', error: 'model_not_found', message: { content: [] } },
        { type: 'result', subtype: 'success', is_error: true, result: 'no such model' },
      ]),
      { ...OPTIONS, model: 'claude-opus-9-9' },
    );
    expect(result.kind).toBe('not_found');
  });

  it('rate_limit_event の rejected は limited', async () => {
    const result = await runModelTrial(
      stream([
        {
          type: 'rate_limit_event',
          rate_limit_info: { status: 'rejected', rateLimitType: 'seven_day_opus' },
        },
        { type: 'result', subtype: 'success', is_error: true, result: 'limit' },
      ]),
      OPTIONS,
    );
    expect(result.kind).toBe('limited');
  });

  it('HTTP 429 の result は limited', async () => {
    const result = await runModelTrial(
      stream([
        {
          type: 'result',
          subtype: 'success',
          is_error: true,
          api_error_status: 429,
          result: 'too many',
        },
      ]),
      OPTIONS,
    );
    expect(result.kind).toBe('limited');
  });

  it('assistant の rate_limit（枠）は limited', async () => {
    const result = await runModelTrial(
      stream([
        { type: 'assistant', error: 'rate_limit', message: { content: [] } },
        { type: 'result', subtype: 'error_during_execution', is_error: true },
      ]),
      OPTIONS,
    );
    expect(result.kind).toBe('limited');
  });

  it('404 だけでは not_found と言わない（強制でも保存できない分類なので、経路の誤りを巻き込まない）', async () => {
    const result = await runModelTrial(
      stream([
        {
          type: 'result',
          subtype: 'success',
          is_error: true,
          api_error_status: 404,
          result: 'not found',
        },
      ]),
      OPTIONS,
    );
    expect(result.kind).toBe('unverified');
  });

  it('1件もメッセージが届かなければ unverified', async () => {
    expect((await runModelTrial(stream([]), OPTIONS)).kind).toBe('unverified');
  });

  it('SDK が投げたら unverified', async () => {
    const result = await runModelTrial(() => {
      throw new Error('boom');
    }, OPTIONS);
    expect(result.kind).toBe('unverified');
  });

  it('答えたが、指定と実際のモデルが食い違えば unverified（黙って別のモデルに倒れていない）', async () => {
    const result = await runModelTrial(stream([init('claude-sonnet-5-5'), answered]), OPTIONS);
    expect(result.kind).toBe('unverified');
    expect(result.kind === 'unverified' && result.reason).toContain('claude-sonnet-5-5');
  });
});

describe('reportedModelMismatch', () => {
  it('別名は版へ解決されるので比べない', () => {
    expect(reportedModelMismatch('opus', 'claude-opus-5-5')).toBe(false);
    expect(reportedModelMismatch('opus[1m]', 'claude-opus-5-5')).toBe(false);
  });

  it('完全な id は、日付の接尾辞や [1m] の違いを食い違いに数えない', () => {
    expect(reportedModelMismatch('claude-opus-5-5', 'claude-opus-5-5-20260101')).toBe(false);
    expect(reportedModelMismatch('claude-opus-5-5[1m]', 'claude-opus-5-5')).toBe(false);
  });

  it('版が違えば食い違い', () => {
    expect(reportedModelMismatch('claude-opus-5-5', 'claude-opus-5-6')).toBe(true);
  });

  it('完全な id の前方一致は一致にしない（日付の接尾辞だけを許す）', () => {
    expect(reportedModelMismatch('claude-opus-5-5', 'claude-opus-5')).toBe(true);
    expect(reportedModelMismatch('claude-opus-5', 'claude-opus-5-5')).toBe(true);
    expect(reportedModelMismatch('claude-opus-5-5', 'claude-opus-5-5-preview')).toBe(true);
    expect(reportedModelMismatch('claude-opus-5-5-20260101', 'claude-opus-5-5')).toBe(false);
  });
});

describe('classifyModelTrial', () => {
  it('usable でない・名指しの失敗も無い・枠でもないものは unverified（理由を持つ）', () => {
    expect(
      classifyModelTrial({
        requested: 'opus',
        verdict: { verdict: 'undecidable', reason: '締め切りに間に合わなかった' },
        failures: [],
      }),
    ).toEqual({ kind: 'unverified', reason: '締め切りに間に合わなかった' });
  });
});
