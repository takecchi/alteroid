import { describe, expect, it } from 'vitest';

import { BUILTIN_MODEL_CANDIDATES } from './builtin-model-candidates.js';
import {
  builtinOnlyModelCandidates,
  collectModelCandidates,
  modelCandidatesFrom,
  modelCandidatesFromUsage,
  readModelCandidates,
  type ModelSourceRead,
} from './model-candidates.js';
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
          sources: ['sdk'],
          resolvedModel: 'claude-sonnet-5-6',
          displayName: 'Sonnet',
          description: 'Sonnet 5.6',
        },
        {
          id: 'opus',
          sources: ['sdk'],
          resolvedModel: 'claude-opus-5-6',
          displayName: 'Opus',
          description: 'Opus 5.6',
        },
        {
          id: 'claude-sonnet-5-6',
          sources: ['sdk'],
          displayName: 'Sonnet',
          description: 'Sonnet 5.6',
        },
        { id: 'claude-opus-5-6', sources: ['sdk'], displayName: 'Opus', description: 'Opus 5.6' },
      ],
    });
  });

  it('default は候補にせず、その解決先だけを残す', () => {
    const read = modelCandidatesFrom([{ value: 'default', resolvedModel: 'claude-opus-5-6' }]);
    expect(read).toEqual({ state: 'ok', models: [{ id: 'claude-opus-5-6', sources: ['sdk'] }] });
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

describe('modelCandidatesFromUsage', () => {
  it('Claude のモデルだけを、重複なく、最後に使った日が新しい順に並べる', () => {
    const read = modelCandidatesFromUsage([
      { model: 'claude-opus-5-5', date: '2026-11-01' },
      { model: 'claude-sonnet-5-5', date: '2026-12-01' },
      { model: 'claude-opus-5-5', date: '2026-12-10' },
      { model: 'gpt-6', date: '2026-12-20' },
      { model: 'claude opus', date: '2026-12-20' },
    ]);
    expect(read).toEqual({
      state: 'ok',
      models: [
        {
          id: 'claude-opus-5-5',
          sources: ['usage_ledger'],
          description: 'この器で最後に使った日: 2026-12-10',
        },
        {
          id: 'claude-sonnet-5-5',
          sources: ['usage_ledger'],
          description: 'この器で最後に使った日: 2026-12-01',
        },
      ],
    });
  });

  it('1件も無ければ、取れなかったと言う', () => {
    expect(modelCandidatesFromUsage([]).state).toBe('unavailable');
  });
});

describe('collectModelCandidates', () => {
  const ok = (models: Extract<ModelSourceRead, { state: 'ok' }>['models']) => () =>
    Promise.resolve<ModelSourceRead>({ state: 'ok', models });
  const down = (reason: string) => () =>
    Promise.resolve<ModelSourceRead>({ state: 'unavailable', reason });
  const sdkRead = ok([
    { id: 'claude-opus-5-6', sources: ['sdk'], displayName: 'Opus', description: '説明' },
  ]);

  it('同じ id は1件にまとめ、出所を両方残し、版の読める表示名を使う', async () => {
    const read = await collectModelCandidates({
      sdk: sdkRead,
      modelsApi: ok([
        { id: 'claude-opus-5-6', sources: ['models_api'], displayName: 'Claude Opus 5.6' },
        { id: 'claude-opus-5-5', sources: ['models_api'], displayName: 'Claude Opus 5.5' },
      ]),
      usageLedger: ok([{ id: 'claude-opus-4-1', sources: ['usage_ledger'] }]),
    });
    expect(read.state).toBe('ok');
    if (read.state !== 'ok') return;
    // 組み込みは最後に足され、同じ id の行には出所だけが足される（claude-opus-4-1 の台帳は読まれない）
    expect(read.models).toContainEqual({
      id: 'claude-opus-5-6',
      sources: ['sdk', 'models_api', 'builtin'],
      displayName: 'Claude Opus 5.6',
      description: '説明',
    });
    expect(read.models).toContainEqual({
      id: 'claude-opus-5-5',
      sources: ['models_api', 'builtin'],
      displayName: 'Claude Opus 5.5',
    });
    expect(read.models.map((m) => m.id)).not.toContain('claude-opus-4-1');
    expect(read.unavailableSources).toEqual([]);
  });

  it('SDK だけが失敗しても、Models API の一覧と失敗の理由を返す', async () => {
    const read = await collectModelCandidates({
      sdk: () => Promise.reject(new Error('boom')),
      modelsApi: ok([{ id: 'claude-opus-5-5', sources: ['models_api'] }]),
      usageLedger: down('読まない'),
    });
    expect(read.state).toBe('ok');
    if (read.state !== 'ok') return;
    expect(read.models[0]).toEqual({
      id: 'claude-opus-5-5',
      sources: ['models_api', 'builtin'],
      displayName: 'Claude Opus 5.5',
    });
    expect(read.models.map((m) => m.id)).toEqual(
      expect.arrayContaining(BUILTIN_MODEL_CANDIDATES.map((m) => m.id)),
    );
    expect(read.unavailableSources).toEqual([{ source: 'sdk', reason: 'Error: boom' }]);
  });

  // 反転: 以前は全出所が取れないと `state: 'unavailable'` と理由を返した。組み込みの候補を必ず足すようになったので、
  // 候補は組み込みの分が出て、理由は出所ごとに `unavailableSources` へ残る（理由が消えていないことは同じ）。
  it('どこからも取れなくても、組み込みの候補を出し、出所ごとの理由を残す', async () => {
    const read = await collectModelCandidates({
      sdk: down('A'),
      modelsApi: down('B'),
      usageLedger: down('C'),
    });
    expect(read.state).toBe('ok');
    if (read.state !== 'ok') return;
    expect(read.models.map((m) => m.id)).toEqual(BUILTIN_MODEL_CANDIDATES.map((m) => m.id));
    expect(read.models.every((m) => m.sources.length === 1 && m.sources[0] === 'builtin')).toBe(
      true,
    );
    expect(read.unavailableSources).toEqual([
      { source: 'sdk', reason: 'A' },
      { source: 'models_api', reason: 'B' },
      { source: 'usage_ledger', reason: 'C' },
    ]);
  });

  it('組み込みは、指定の6つが順に出る', async () => {
    const read = await collectModelCandidates({
      sdk: down('A'),
      modelsApi: down('B'),
      usageLedger: down('C'),
    });
    expect(read.state === 'ok' ? read.models.map((m) => m.id) : []).toEqual([
      'claude-opus-5-6',
      'claude-opus-5-5',
      'claude-fable-5-2',
      'claude-sonnet-5-6',
      'claude-sonnet-5-5',
      'claude-haiku-5-5',
    ]);
  });

  it('SDK と同じ id は1件にまとめ、出所に builtin を足し、表示名は報告された行を優先する', async () => {
    const read = await collectModelCandidates({
      sdk: sdkRead,
      modelsApi: ok([{ id: 'claude-sonnet-5-6', sources: ['models_api'] }]),
      usageLedger: down('読まない'),
    });
    expect(read.state).toBe('ok');
    if (read.state !== 'ok') return;
    const opus = read.models.filter((m) => m.id === 'claude-opus-5-6');
    expect(opus).toEqual([
      {
        id: 'claude-opus-5-6',
        sources: ['sdk', 'builtin'],
        displayName: 'Opus',
        description: '説明',
      },
    ]);
    const sonnet = read.models.find((m) => m.id === 'claude-sonnet-5-6');
    expect(sonnet).toEqual({
      id: 'claude-sonnet-5-6',
      sources: ['models_api', 'builtin'],
      displayName: 'Claude Sonnet 5.6',
    });
    expect(new Set(read.models.map((m) => m.id)).size).toBe(read.models.length);
  });

  it('組み込みを足しても、台帳は Models API が取れたときは読まない', async () => {
    let ledgerRead = false;
    await collectModelCandidates({
      sdk: sdkRead,
      modelsApi: ok([{ id: 'claude-opus-5-5', sources: ['models_api'] }]),
      usageLedger: () => {
        ledgerRead = true;
        return down('x')();
      },
    });
    expect(ledgerRead).toBe(false);
  });
});

describe('builtinOnlyModelCandidates', () => {
  it('組み込みの候補を ok で返し、sdk と models_api の両方に同じ理由を残す', () => {
    const read = builtinOnlyModelCandidates('鍵が無い');
    expect(read).toEqual({
      state: 'ok',
      models: BUILTIN_MODEL_CANDIDATES.map(({ id, displayName }) => ({
        id,
        sources: ['builtin'],
        displayName,
      })),
      unavailableSources: [
        { source: 'sdk', reason: '鍵が無い' },
        { source: 'models_api', reason: '鍵が無い' },
      ],
    });
  });
});
