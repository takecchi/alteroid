import { describe, expect, it } from 'vitest';

import { modelCandidatesFrom, readModelCandidates } from './model-candidates.js';
import type { UsageProbeHandle, UsageProbeQuery } from './usage-probe.js';

const REPORTED = [
  {
    value: 'default',
    resolvedModel: 'claude-sonnet-5-6',
    displayName: 'Default (recommended)',
    description: '既定',
    supportsEffort: true,
  },
  {
    value: 'sonnet',
    resolvedModel: 'claude-sonnet-5-6',
    displayName: 'Sonnet',
    description: 'Sonnet 5.6',
  },
  { value: 'opus', resolvedModel: 'claude-opus-5-6', displayName: 'Opus', description: 'Opus 5.6' },
];

const OPTIONS = { cwd: '/tmp', token: 'dummy-token' };

function sdk(handle: Partial<UsageProbeHandle>, seen: { env?: NodeJS.ProcessEnv } = {}) {
  return ((params) => {
    if (params.options.env !== undefined) seen.env = params.options.env;
    return handle as UsageProbeHandle;
  }) satisfies UsageProbeQuery;
}

describe('modelCandidatesFrom', () => {
  it('帯の名前と、解決先の版まで含む id を、SDK の表示名・説明つきで1件ずつ並べる', () => {
    expect(modelCandidatesFrom(REPORTED)).toEqual({
      state: 'ok',
      models: [
        {
          id: 'sonnet',
          resolvedModel: 'claude-sonnet-5-6',
          displayName: 'Sonnet',
          description: 'Sonnet 5.6',
        },
        {
          id: 'opus',
          resolvedModel: 'claude-opus-5-6',
          displayName: 'Opus',
          description: 'Opus 5.6',
        },
        { id: 'claude-sonnet-5-6', displayName: 'Sonnet', description: 'Sonnet 5.6' },
        { id: 'claude-opus-5-6', displayName: 'Opus', description: 'Opus 5.6' },
      ],
    });
  });

  it('default は候補にせず、その解決先だけを残す', () => {
    const read = modelCandidatesFrom([{ value: 'default', resolvedModel: 'claude-opus-5-6' }]);
    expect(read).toEqual({ state: 'ok', models: [{ id: 'claude-opus-5-6' }] });
  });

  it.each([[[]], [undefined], [[{ name: 'opus' }]]])(
    '空・読めない形（%j）は、空の一覧ではなく取れなかったと言う',
    (reported) => {
      expect(modelCandidatesFrom(reported).state).toBe('unavailable');
    },
  );
});

describe('readModelCandidates', () => {
  it('渡した鍵で SDK に聞く', async () => {
    const seen: { env?: NodeJS.ProcessEnv } = {};
    const read = await readModelCandidates(
      sdk({ supportedModels: () => Promise.resolve(REPORTED) }, seen),
      OPTIONS,
    );
    expect(read.state).toBe('ok');
    expect(seen.env?.CLAUDE_CODE_OAUTH_TOKEN).toBe('dummy-token');
    expect(seen.env).not.toHaveProperty('ANTHROPIC_API_KEY');
  });

  it('SDK が失敗したら、理由を添えて取れなかったと言う', async () => {
    const read = await readModelCandidates(
      sdk({ supportedModels: () => Promise.reject(new Error('boom')) }),
      OPTIONS,
    );
    expect(read).toMatchObject({ state: 'unavailable', reason: expect.stringContaining('boom') });
  });

  it('答えが来なければ、締め切りで取れなかったと言う', async () => {
    const read = await readModelCandidates(
      sdk({ supportedModels: () => new Promise(() => undefined) }),
      { ...OPTIONS, timeoutMs: 5 },
    );
    expect(read).toMatchObject({ state: 'unavailable', reason: expect.stringContaining('5ms') });
  });

  it('SDK に聞く口が無ければ、取れなかったと言う', async () => {
    expect((await readModelCandidates(sdk({}), OPTIONS)).state).toBe('unavailable');
  });
});
