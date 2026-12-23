import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { captureStdout } from './test-support.js';

vi.mock('./target.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./target.js')>()),
  resolveTarget: () =>
    Promise.resolve({ baseUrl: 'http://127.0.0.1:4517', headers: {}, note: null, remote: false }),
}));

const { modelModelsCommand, modelShowCommand, modelSetCommand, modelUnsetCommand } =
  await import('./model.js');
const { program } = await import('./index.js');
const { renderManagerList } = await import('./chat.js');

interface Reply {
  status: number;
  body: unknown;
}

const APPLIES_FROM = '次に起こすセッション・次の委譲から効く（走っているセッションはそのまま）';

let replies: Map<string, Reply>;
let sent: { method: string; path: string; body: unknown }[];
let originalFetch: typeof fetch;

function setReply(method: string, path: string, reply: Reply): void {
  replies.set(`${method} ${path}`, reply);
}

beforeEach(() => {
  originalFetch = globalThis.fetch;
  replies = new Map();
  sent = [];
  globalThis.fetch = ((input: unknown, init?: RequestInit) => {
    const url =
      typeof input === 'string' ? input : String((input as { url?: string }).url ?? input);
    const method = init?.method ?? 'GET';
    const path = new URL(url).pathname;
    const body =
      typeof init?.body === 'string' && init.body.length > 0
        ? (JSON.parse(init.body) as unknown)
        : undefined;
    sent.push({ method, path, body });
    const reply = replies.get(`${method} ${path}`) ?? { status: 200, body: {} };
    return Promise.resolve(
      new Response(JSON.stringify(reply.body), {
        status: reply.status,
        headers: { 'content-type': 'application/json' },
      }),
    );
  }) as typeof fetch;
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  vi.restoreAllMocks();
});

function view(overrides: { manager?: unknown; unreadable?: boolean } = {}) {
  return {
    layers: [
      {
        layer: 'clone',
        effective: {
          model: 'opus',
          source: 'builtin',
          openSessionModel: 'sonnet',
          note: 'いま開いているセッションは sonnet のまま（次に開くセッションから opus）',
        },
        setting: null,
        envDefault: { envKey: 'ALTEROID_CLONE_MODEL', model: 'opus', source: 'builtin' },
      },
      {
        layer: 'manager',
        effective: overrides.manager ?? {
          model: 'claude-opus-5-5',
          source: 'setting',
        },
        ...(overrides.unreadable === true
          ? {}
          : {
              setting: {
                model: 'claude-opus-5-5',
                updatedAt: '2026-12-22T01:02:03.000Z',
                updatedBy: 'アカウント alice',
              },
            }),
        envDefault: {
          envKey: 'ALTEROID_MANAGER_MODEL',
          reported: [{ runnerId: 'r1', label: 'runner-a', model: 'opus' }],
        },
      },
      {
        layer: 'worker',
        effective: { source: 'runner_env', note: 'runner の環境変数で起きる' },
        setting: null,
        envDefault: { envKey: 'ALTEROID_WORKER_MODEL', note: '名乗りを受けていない' },
      },
    ],
    appliesFrom: APPLIES_FROM,
    ...(overrides.unreadable === true ? { settingsUnreadable: { reason: '壊れた行' } } : {}),
    peers: {
      readOnly: true,
      runners: [
        {
          runnerId: 'r1',
          label: 'runner-a',
          managerPeers: {
            status: 'named',
            peers: [{ provider: 'codex', models: ['gpt-6-astra', 'gpt-6.1-sol'] }],
          },
        },
      ],
      note: 'peer の Codex は読み取り専用（許可一覧は環境変数で決まり、この API では変えない）',
    },
  };
}

describe('alteroid model show', () => {
  it('層ごとの設定・環境変数の既定・effective・変えた人と時刻・peer（読み取り専用）・appliesFrom を出す', async () => {
    setReply('GET', '/model-settings', { status: 200, body: view() });
    const read = captureStdout();

    await modelShowCommand();

    const text = read();
    expect(text).toContain('設定: 未設定');
    expect(text).toContain('環境変数の既定: opus（ALTEROID_CLONE_MODEL: 組み込みの既定）');
    expect(text).toContain(
      '設定: claude-opus-5-5（アカウント alice が 2026-12-22T01:02:03.000Z に変更）',
    );
    expect(text).toContain('runner-a: opus（runner が名乗った値。ALTEROID_MANAGER_MODEL）');
    expect(text).toContain('いま開いているセッションは sonnet のまま');
    expect(text).toContain('値はデーモンに無い（runner の環境変数）');
    expect(text).toContain('peer の Codex（読み取り専用）');
    expect(text).toContain('gpt-6-astra, gpt-6.1-sol');
    // 最後の行は appliesFrom（API の文言そのまま）
    expect(text.trimEnd().split('\n').at(-1)).toBe(`効き始め: ${APPLIES_FROM}`);
  });

  it('指定が読めないときは「未設定」と書かない', async () => {
    setReply('GET', '/model-settings', { status: 200, body: view({ unreadable: true }) });
    const read = captureStdout();

    await modelShowCommand();

    const text = read();
    expect(text).toContain('指定が読めない（壊れた行）');
    expect(text).toContain('設定: 読めない（壊れた行）');
  });

  it('--json は応答をそのまま出す', async () => {
    setReply('GET', '/model-settings', { status: 200, body: view() });
    const read = captureStdout();

    await modelShowCommand({ json: true });

    expect((JSON.parse(read()) as { appliesFrom: string }).appliesFrom).toBe(APPLIES_FROM);
  });
});

describe('alteroid model models', () => {
  const listed = {
    state: 'ok',
    layers: ['clone', 'manager', 'worker'],
    models: [
      {
        id: 'opus',
        sources: ['sdk'],
        resolvedModel: 'claude-opus-5-6',
        displayName: 'Opus',
        description: 'Opus 5.6',
      },
      { id: 'claude-opus-5-6', sources: ['sdk', 'models_api'] },
      { id: 'claude-sonnet-5-5', sources: ['usage_ledger'] },
    ],
    unavailableSources: [{ source: 'models_api', reason: '403 scope' }],
    note: '3層で共通',
  };

  it('選べる id を表示名・説明・出所つきで並べ、取れなかった出所と、一覧に無いいまの指定はそう書く', async () => {
    setReply('GET', '/model-settings/models', { status: 200, body: listed });
    setReply('GET', '/model-settings', { status: 200, body: view() });
    const read = captureStdout();

    await modelModelsCommand();

    const lines = read().split('\n');
    expect(lines).toContain('選べるモデル（clone / manager / worker で共通）');
    expect(lines).toContain('  opus（いまは claude-opus-5-6）  Opus — Opus 5.6  [SDK]');
    expect(lines).toContain('  claude-opus-5-6  [SDK・Models API]');
    expect(lines).toContain('  claude-sonnet-5-5  [利用の台帳（いま使えるとは限らない）]');
    expect(lines).toContain('⚠ Models API からは取れなかった: 403 scope');
    expect(lines).toContain('  clone: 未設定');
    expect(lines).toContain('  manager: claude-opus-5-5（一覧に無い）');
  });

  it('組み込みの候補は出所「組み込みの一覧」で出し、SDK と同じ id は出所を並べ、取れなかった出所の理由も出す', async () => {
    const BUILTIN = '組み込みの一覧（alteroid が持つ。使えるかは保存時に確かめる）';
    setReply('GET', '/model-settings/models', {
      status: 200,
      body: {
        ...listed,
        models: [
          { id: 'claude-opus-5-6', sources: ['sdk', 'builtin'] },
          { id: 'claude-haiku-5-5', sources: ['builtin'], displayName: 'Claude Haiku 5.5' },
        ],
        unavailableSources: [
          { source: 'sdk', reason: '鍵が無い' },
          { source: 'models_api', reason: '鍵が無い' },
        ],
      },
    });
    setReply('GET', '/model-settings', { status: 200, body: view() });
    const read = captureStdout();

    await modelModelsCommand();

    const lines = read().split('\n');
    expect(lines).toContain(`  claude-opus-5-6  [SDK・${BUILTIN}]`);
    expect(lines).toContain(`  claude-haiku-5-5  Claude Haiku 5.5  [${BUILTIN}]`);
    expect(lines).toContain('⚠ SDK からは取れなかった: 鍵が無い');
    expect(lines).toContain('⚠ Models API からは取れなかった: 鍵が無い');
  });

  it('--json は応答をそのまま出す', async () => {
    setReply('GET', '/model-settings/models', { status: 200, body: listed });
    const read = captureStdout();

    await modelModelsCommand({ json: true });

    expect(JSON.parse(read())).toEqual(listed);
  });

  it('取れなかったときは理由を出して失敗で終わる（--json は応答も出す）', async () => {
    const body = { state: 'unavailable', reason: '鍵が無い' };
    setReply('GET', '/model-settings/models', { status: 200, body });
    const read = captureStdout();

    await expect(modelModelsCommand()).rejects.toThrow(/取れなかった.*鍵が無い/);
    expect(read()).toBe('');
    await expect(modelModelsCommand({ json: true })).rejects.toThrow(/鍵が無い/);
    expect(JSON.parse(read())).toEqual(body);
  });
});

describe('alteroid model set', () => {
  it('ok: 前→後・確認の結果・SDK が報告した id・appliesFrom を出す', async () => {
    setReply('GET', '/model-settings', { status: 200, body: view() });
    setReply('PUT', '/model-settings/clone', {
      status: 200,
      body: {
        ...view(),
        verification: {
          result: 'ok',
          message: '指定のモデルで本物の1ターンが答えた',
          reportedModel: 'claude-opus-5-5',
        },
      },
    });
    const read = captureStdout();

    await modelSetCommand('clone', 'claude-opus-5-5');

    const text = read();
    expect(text).toContain(
      'clone のモデルを指定した: 環境変数の既定（opus（ALTEROID_CLONE_MODEL: 組み込みの既定）） → claude-opus-5-5',
    );
    expect(text).toContain('確認: ok');
    expect(text).toContain('SDK が報告した実際のモデル id: claude-opus-5-5');
    expect(text.trimEnd().split('\n').at(-1)).toBe(`効き始め: ${APPLIES_FROM}`);
    expect(sent.find((s) => s.method === 'PUT')?.body).toEqual({ model: 'claude-opus-5-5' });
  });

  it('not_found: 保存していないと言い、非0（reject）で終わる。--force でも保存しないと言う', async () => {
    setReply('GET', '/model-settings', { status: 200, body: view() });
    setReply('PUT', '/model-settings/manager', {
      status: 422,
      body: {
        error: 'manager のモデルに nope は指定できない（保存しない）。保存していない',
        verification: {
          result: 'not_found',
          message: 'そのモデルは存在しない',
          reason: 'unknown model',
        },
        forceable: false,
      },
    });

    const failure = await modelSetCommand('manager', 'nope').then(
      () => null,
      (error: unknown) => (error as Error).message,
    );

    expect(failure).toContain('保存していない');
    expect(failure).toContain('not_found');
    expect(failure).toContain('--force でも保存しない');
    expect(failure).not.toContain('--force を付けると');
  });

  it('limited の 422: 理由と --force の案内を出して非0。--force を付ければ force: true で撃ち、警告を出す', async () => {
    setReply('GET', '/model-settings', { status: 200, body: view() });
    setReply('PUT', '/model-settings/worker', {
      status: 422,
      body: {
        error: 'worker のモデルに opus を指定する確認が通らなかった。保存していない',
        verification: { result: 'limited', message: '枠が無い', reason: 'weekly limit' },
        forceable: true,
      },
    });

    const failure = await modelSetCommand('worker', 'opus').then(
      () => null,
      (error: unknown) => (error as Error).message,
    );
    expect(failure).toContain('limited');
    expect(failure).toContain('weekly limit');
    expect(failure).toContain('--force を付けると、確かめずに保存できる');
    expect(failure).toContain('alteroid model set worker opus --force');

    setReply('PUT', '/model-settings/worker', {
      status: 200,
      body: {
        ...view(),
        verification: { result: 'limited', message: '枠が無い', reason: 'weekly limit' },
        warning: '確認が通らないまま指定した',
      },
    });
    const read = captureStdout();
    await modelSetCommand('worker', 'opus', { force: true });
    const text = read();
    expect(text).toContain('⚠ 確認が通らないまま指定した');
    expect(text).toContain(`効き始め: ${APPLIES_FROM}`);
    expect(sent.filter((s) => s.method === 'PUT').at(-1)?.body).toEqual({
      model: 'opus',
      force: true,
    });
  });

  it('層が断られたら API の文言を出して非0', async () => {
    setReply('GET', '/model-settings', { status: 200, body: view() });
    setReply('PUT', '/model-settings/distill', {
      status: 400,
      body: { error: '層「distill」は指定できない。指定できるのは clone・manager・worker の 3 つ' },
    });

    await expect(modelSetCommand('distill', 'opus')).rejects.toThrow(
      '層「distill」は指定できない。指定できるのは clone・manager・worker の 3 つ',
    );
  });

  it('同じ値なら何もしていないと言う', async () => {
    setReply('GET', '/model-settings', { status: 200, body: view() });
    setReply('PUT', '/model-settings/manager', {
      status: 200,
      body: { ...view(), verification: { result: 'unchanged', message: '指定は既にこの値' } },
    });
    const read = captureStdout();

    await modelSetCommand('manager', 'claude-opus-5-5');

    expect(read()).toContain('既に claude-opus-5-5 で、何も変えていない');
  });
});

describe('alteroid model unset', () => {
  it('外した結果に、戻った先（環境変数の既定）と appliesFrom を出す', async () => {
    setReply('GET', '/model-settings', { status: 200, body: view() });
    const after = view();
    after.layers[1] = { ...after.layers[1]!, setting: null } as never;
    setReply('DELETE', '/model-settings/manager', { status: 200, body: after });
    const read = captureStdout();

    await modelUnsetCommand('manager');

    const text = read();
    expect(text).toContain('manager のモデルの指定を外した: claude-opus-5-5 → 環境変数の既定');
    expect(text).toContain('戻った先（環境変数の既定）: runner-a: opus');
    expect(text.trimEnd().split('\n').at(-1)).toBe(`効き始め: ${APPLIES_FROM}`);
  });

  it('403 は持ち主だけの案内で非0', async () => {
    setReply('GET', '/model-settings', { status: 200, body: view() });
    setReply('DELETE', '/model-settings/manager', {
      status: 403,
      body: { error: '実行環境の持ち主だけが操作できる' },
    });

    await expect(modelUnsetCommand('manager')).rejects.toThrow('持ち主だけ');
  });

  it('read のトークンの 403（持ち主の文言ではない）は API の文言をそのまま出して非0', async () => {
    setReply('GET', '/model-settings', { status: 200, body: view() });
    setReply('PUT', '/model-settings/manager', {
      status: 403,
      body: { error: 'read のアクセストークンでは書き込めない' },
    });

    await expect(modelSetCommand('manager', 'opus')).rejects.toThrow(
      'デーモンの応答: read のアクセストークンでは書き込めない',
    );
  });
});

describe('登録と委譲一覧', () => {
  it('model show / models / set / unset が登録され、set は --force を受ける', () => {
    const model = program.commands.find((c) => c.name() === 'model');
    expect(model?.commands.map((c) => c.name())).toEqual(['show', 'models', 'set', 'unset']);
    const set = model?.commands.find((c) => c.name() === 'set');
    expect((set?.options ?? []).map((o) => o.long)).toContain('--force');
  });

  it('委譲一覧は、指定・実際の id・食い違いの印の行を出す（modelStatus が無い委譲は行を足さない）', () => {
    const base = {
      managerId: 'mgr-1',
      status: 'running',
      live: true,
      request: '調べる',
      cwd: '/w',
      startedAt: '2026-12-22T00:00:00.000Z',
      updatedAt: '2026-12-22T00:00:00.000Z',
      waiting: [],
    };
    const withStatus = renderManagerList([
      {
        ...base,
        modelStatus: {
          manager: {
            requested: 'claude-opus-5-5',
            origin: 'setting',
            reported: 'claude-opus-5-6',
            mismatch: true,
          },
          worker: {
            requested: 'sonnet',
            origin: 'setting',
            reportedNote: '作業者の実際のモデル id は SDK の init に載らない',
            mismatch: false,
          },
        },
      },
    ] as never);
    expect(withStatus).toContain(
      'モデル: マネージャー 指定 claude-opus-5-5（設定）/ 実際: claude-opus-5-6 ⚠ 指定と食い違う',
    );
    expect(withStatus).toContain('作業者 指定 sonnet（設定）');
    expect(renderManagerList([base] as never)).not.toContain('モデル:');
  });
});
