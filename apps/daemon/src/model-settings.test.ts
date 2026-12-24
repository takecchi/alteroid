import type { CloneHost, ModelCandidatesRead, ModelTrialResult, Stores } from '@alteroid/core';
import {
  MODEL_SETTINGS_APPLIES_FROM,
  captureStderr,
  createAuthProviderRegistry,
  createAuthService,
  createMemoryStores,
  failingJournalAppend,
  fakeCloneHost,
  sha256Hex,
} from '@alteroid/core';
import { beforeEach, describe, expect, it } from 'vitest';

import { createApp } from './app.js';
import type { AuthPlan } from './auth.js';

const OPERATOR = { authorization: 'Bearer test-token' };
const JSON_HEADERS = { 'content-type': 'application/json' };
const bearer = (value: string) => ({ authorization: `Bearer ${value}` });
const LOGIN_ALICE = 'alt_alice-login-token';

const PLAN: AuthPlan = {
  enabled: true,
  providers: [],
  publicBaseUrl: 'http://127.0.0.1:4517',
  tokenTtlDays: 30,
  description: 'テスト',
};

let stores: Stores;
let trialResult: ModelTrialResult;
let trialCalls: string[];

function fakeClone(): CloneHost {
  return fakeCloneHost({
    post: () => 'conversation-1',
    subscribe: () => () => undefined,
    stop: () => Promise.resolve(),
    usageBlocked: false,
    managers: {
      list: () => Promise.resolve([]),
      listWithUnreadable: () => Promise.resolve({ managers: [], unreadable: [] }),
      runnerReportedModels: (runnerId: string) =>
        runnerId === 'r1' ? { manager: 'claude-opus-5-5', worker: 'sonnet' } : undefined,
      managerPeersOf: () => ({
        status: 'named',
        peers: [{ provider: 'codex', models: ['gpt-6'] }],
      }),
    },
  } as unknown as Partial<CloneHost>);
}

function buildApp(
  used: Stores = stores,
  env: NodeJS.ProcessEnv = {},
  modelCandidates?: () => Promise<ModelCandidatesRead>,
) {
  return createApp({
    ...(modelCandidates === undefined ? {} : { modelCandidates }),
    clone: fakeClone(),
    stores: used,
    token: 'test-token',
    shutdown: () => undefined,
    env,
    journalEvents: { subscribe: () => () => undefined },
    auth: {
      plan: PLAN,
      service: createAuthService({
        store: used.auth,
        providers: createAuthProviderRegistry([]),
      }),
    },
    runners: {
      entries: () => [{ label: 'r-one', runnerId: 'r1', state: 'connected' }],
    } as never,
    modelTrial: (model) => {
      trialCalls.push(model);
      return Promise.resolve(trialResult);
    },
  });
}

function put(app: ReturnType<typeof buildApp>, layer: string, body: unknown, headers = OPERATOR) {
  return app.request(`/model-settings/${layer}`, {
    method: 'PUT',
    headers: { ...headers, ...JSON_HEADERS },
    body: JSON.stringify(body),
  });
}

async function read(app: ReturnType<typeof buildApp>) {
  const response = await app.request('/model-settings', { headers: OPERATOR });
  return (await response.json()) as {
    layers: {
      layer: string;
      setting?: { model: string; updatedBy: string } | null;
      envDefault: Record<string, unknown>;
    }[];
    appliesFrom: string;
    peers: { readOnly: boolean; runners: unknown[] };
  };
}

const settingOf = (view: Awaited<ReturnType<typeof read>>, layer: string) =>
  view.layers.find((one) => one.layer === layer)?.setting;

beforeEach(() => {
  stores = createMemoryStores();
  trialResult = { kind: 'ok' };
  trialCalls = [];
});

describe('GET /model-settings/models', () => {
  const candidates = async (modelCandidates?: () => Promise<ModelCandidatesRead>) => {
    const response = await buildApp(stores, {}, modelCandidates).request('/model-settings/models', {
      headers: OPERATOR,
    });
    expect(response.status).toBe(200);
    return (await response.json()) as Record<string, unknown>;
  };

  it('取れた一覧を、id・表示名・説明・出所と、取れなかった出所と、当てはまる層つきで返す', async () => {
    const models = [
      {
        id: 'opus',
        sources: ['sdk' as const],
        resolvedModel: 'claude-opus-5-6',
        displayName: 'Opus',
        description: 'Opus 5.6',
      },
      { id: 'claude-opus-5-5', sources: ['usage_ledger' as const] },
    ];
    const unavailableSources = [{ source: 'models_api' as const, reason: '403' }];
    expect(
      await candidates(() => Promise.resolve({ state: 'ok', models, unavailableSources })),
    ).toMatchObject({
      state: 'ok',
      layers: ['clone', 'manager', 'worker'],
      models,
      unavailableSources,
    });
  });

  it('口が unavailable を返したときは、その理由をそのまま返し、一覧の欄を作らない（古い形の応答）', async () => {
    expect(
      await candidates(() => Promise.resolve({ state: 'unavailable', reason: '鍵が無い' })),
    ).toEqual({ state: 'unavailable', reason: '鍵が無い' });
  });

  // 反転: 以前は未配線・throw のとき `state: 'unavailable'` を返した。組み込みの候補を必ず出すようになり、
  // 取れなかった理由は `unavailableSources` へ残る（理由が消えていないことは同じ）。
  it('未配線・取得が throw のときも、組み込みの候補を ok で返し、sdk と models_api の両方に理由を残す', async () => {
    const builtinIds = [
      'claude-opus-5-6',
      'claude-opus-5-5',
      'claude-fable-5-2',
      'claude-sonnet-5-6',
      'claude-sonnet-5-5',
      'claude-haiku-5-5',
    ];
    for (const read of [
      await candidates(() => Promise.reject(new Error('boom'))),
      await candidates(),
    ]) {
      expect(read).toMatchObject({ state: 'ok', layers: ['clone', 'manager', 'worker'] });
      const models = read.models as { id: string; sources: string[] }[];
      expect(models.map((m) => m.id)).toEqual(builtinIds);
      expect(models.every((m) => m.sources.join() === 'builtin')).toBe(true);
      const missing = read.unavailableSources as { source: string; reason: string }[];
      expect(missing.map((m) => m.source)).toEqual(['sdk', 'models_api']);
      expect(missing[0]?.reason).toBe(missing[1]?.reason);
      expect(missing[0]?.reason.length).toBeGreaterThan(0);
    }
  });

  it('一覧に無い id の指定も、断らず・消さずに返す', async () => {
    const app = buildApp(stores, {}, () =>
      Promise.resolve({
        state: 'ok',
        models: [{ id: 'opus', sources: ['sdk'] }],
        unavailableSources: [],
      }),
    );
    expect((await put(app, 'manager', { model: 'claude-opus-5-5' })).status).toBe(200);
    expect(settingOf(await read(app), 'manager')?.model).toBe('claude-opus-5-5');
  });
});

describe('GET /model-settings', () => {
  it('3層ぶんの指定（無ければ null）と既定、効き始め、peer（読み取り専用）を返す', async () => {
    const view = await read(buildApp(stores, { ALTEROID_CLONE_MODEL: 'sonnet' }));
    expect(view.layers.map((one) => one.layer)).toEqual(['clone', 'manager', 'worker']);
    expect(settingOf(view, 'clone')).toBeNull();
    expect(view.layers[0]?.envDefault).toEqual({
      envKey: 'ALTEROID_CLONE_MODEL',
      model: 'sonnet',
      source: 'env',
    });
    expect(view.layers[1]?.envDefault).toEqual({
      envKey: 'ALTEROID_MANAGER_MODEL',
      reported: [{ runnerId: 'r1', label: 'r-one', model: 'claude-opus-5-5' }],
    });
    expect(view.layers[2]?.envDefault).toMatchObject({
      reported: [{ model: 'sonnet' }],
    });
    expect(view.appliesFrom).toBe(MODEL_SETTINGS_APPLIES_FROM);
    expect(view.peers.readOnly).toBe(true);
    expect(view.peers.runners).toHaveLength(1);
  });

  it('組み込みの既定は出所を builtin と言う', async () => {
    const view = await read(buildApp());
    expect(view.layers[0]?.envDefault).toMatchObject({ model: 'opus', source: 'builtin' });
  });

  it('runner の名乗りが無ければ値を作らず理由を書く', async () => {
    const app = createApp({
      clone: fakeClone(),
      stores,
      token: 'test-token',
      shutdown: () => undefined,
      env: {},
    });
    const view = await read(app as never);
    const manager = view.layers[1]?.envDefault;
    expect(manager).not.toHaveProperty('model');
    expect(manager).not.toHaveProperty('reported');
    expect(manager?.note).toContain('ALTEROID_MANAGER_MODEL');
  });

  it('指定が読めないときは、指定なし（null）と見せず欄ごと省いて理由を返す', async () => {
    const broken: Stores = {
      ...stores,
      modelSettings: {
        ...stores.modelSettings,
        read: () => Promise.resolve({ state: 'unreadable', reason: '壊れている' }),
      },
    };
    const view = (await read(buildApp(broken))) as unknown as {
      layers: object[];
      settingsUnreadable: { reason: string };
    };
    expect(view.settingsUnreadable.reason).toBe('壊れている');
    for (const layer of view.layers) expect(layer).not.toHaveProperty('setting');
  });
});

describe('PUT /model-settings/:layer', () => {
  it('3層以外は 400 で、層の名前を挙げて断る', async () => {
    const response = await put(buildApp(), 'distill', { model: 'opus' });
    expect(response.status).toBe(400);
    const body = (await response.json()) as { error: string };
    expect(body.error).toContain('distill');
    expect(body.error).toContain('clone・manager・worker');
    expect(trialCalls).toEqual([]);
  });

  it.each(['', '  ', 'a b', 'x'.repeat(129)])(
    '不正な値は 400（試しも保存もしない）: %j',
    async (model) => {
      const app = buildApp();
      expect((await put(app, 'clone', { model })).status).toBe(400);
      expect(trialCalls).toEqual([]);
      expect(settingOf(await read(app), 'clone')).toBeNull();
    },
  );

  it('版つき id は確認が ok なら保存され、GET に出る。応答に効き始めと確認の結果が載る', async () => {
    const app = buildApp();
    trialResult = { kind: 'ok', reportedModel: 'claude-opus-5-5' };
    const response = await put(app, 'manager', { model: 'claude-opus-5-5' });
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      verification: { result: string; reportedModel?: string };
      appliesFrom: string;
      warning?: string;
    };
    expect(trialCalls).toEqual(['claude-opus-5-5']);
    expect(body.verification).toMatchObject({ result: 'ok', reportedModel: 'claude-opus-5-5' });
    expect(body.appliesFrom).toBe(MODEL_SETTINGS_APPLIES_FROM);
    expect(body.warning).toBeUndefined();
    const saved = settingOf(await read(app), 'manager');
    expect(saved).toMatchObject({
      model: 'claude-opus-5-5',
      updatedBy: '実行環境の持ち主による操作',
    });
  });

  it('not_found は 422 で保存しない（GET が変わらない）。force でも保存しない', async () => {
    const app = buildApp();
    trialResult = { kind: 'not_found', reason: 'model_not_found' };
    for (const body of [{ model: 'claude-opus-9-9' }, { model: 'claude-opus-9-9', force: true }]) {
      const response = await put(app, 'clone', body);
      expect(response.status).toBe(422);
      const refused = (await response.json()) as {
        forceable: boolean;
        verification: { result: string };
      };
      expect(refused.forceable).toBe(false);
      expect(refused.verification.result).toBe('not_found');
    }
    expect(settingOf(await read(app), 'clone')).toBeNull();
    expect(await stores.journal.list()).toHaveLength(0);
  });

  it('limited は force 無しでは 422 で保存せず、force なら保存して警告を載せる', async () => {
    const app = buildApp();
    trialResult = { kind: 'limited', reason: '枠が無い' };
    const refused = await put(app, 'worker', { model: 'opus' });
    expect(refused.status).toBe(422);
    expect(((await refused.json()) as { forceable: boolean }).forceable).toBe(true);
    expect(settingOf(await read(app), 'worker')).toBeNull();

    const forced = await put(app, 'worker', { model: 'opus', force: true });
    expect(forced.status).toBe(200);
    const body = (await forced.json()) as { warning?: string; verification: { result: string } };
    expect(body.verification.result).toBe('limited');
    expect(body.warning).toContain('確認が通らないまま');
    expect(settingOf(await read(app), 'worker')).toMatchObject({ model: 'opus' });
  });

  it('unverified も force 無しでは保存しない', async () => {
    const app = buildApp();
    trialResult = { kind: 'unverified', reason: '試せなかった' };
    expect((await put(app, 'clone', { model: 'opus' })).status).toBe(422);
    expect(settingOf(await read(app), 'clone')).toBeNull();
  });

  it('試しが投げても保存へ進まない（unverified として 422）', async () => {
    const app = createApp({
      clone: fakeClone(),
      stores,
      token: 'test-token',
      shutdown: () => undefined,
      env: {},
      modelTrial: () => Promise.reject(new Error('boom')),
    });
    const response = await put(app as never, 'clone', { model: 'opus' });
    expect(response.status).toBe(422);
  });

  it('試す口が無い構成でも黙って保存しない（unverified）', async () => {
    const app = createApp({
      clone: fakeClone(),
      stores,
      token: 'test-token',
      shutdown: () => undefined,
      env: {},
    });
    expect((await put(app as never, 'clone', { model: 'opus' })).status).toBe(422);
  });

  it('日誌に、誰が・どの層を・何から何へ・確認の結果・force の有無が残る', async () => {
    const app = buildApp();
    await put(app, 'clone', { model: 'claude-opus-5-5' });
    trialResult = { kind: 'limited', reason: '枠が無い' };
    await put(app, 'clone', { model: 'claude-opus-5-6', force: true });
    // 新しい順で返る: 古い順に並べ直す
    const entries = (await stores.journal.list())
      .filter((entry) => entry.type === 'decision')
      .reverse();
    expect(entries).toHaveLength(2);
    const [first, second] = entries as unknown as { decision: string; grounds: string }[];
    expect(first?.decision).toContain('clone のモデル: 環境変数の既定（opus） → claude-opus-5-5');
    expect(first?.grounds).toContain('実行環境の持ち主による操作');
    expect(first?.grounds).toContain('確認の結果: ok');
    expect(first?.grounds).toContain('force: なし');
    expect(second?.decision).toContain('claude-opus-5-5 → claude-opus-5-6');
    expect(second?.grounds).toContain('確認の結果: limited');
    expect(second?.grounds).toContain('force: あり');
  });

  it('同じ値なら何もしない（試さず、日誌も書かない）', async () => {
    const app = buildApp();
    await put(app, 'clone', { model: 'opus' });
    const again = await put(app, 'clone', { model: ' opus ' });
    expect(again.status).toBe(200);
    expect(((await again.json()) as { verification: { result: string } }).verification.result).toBe(
      'unchanged',
    );
    expect(trialCalls).toEqual(['opus']);
    expect(await stores.journal.list()).toHaveLength(1);
  });

  it('日誌が書けないと保存しない（500）', async () => {
    const app = buildApp(failingJournalAppend(stores, 'journal down'));
    await captureStderr(async () => {
      const response = await put(app, 'clone', { model: 'claude-opus-5-5' });
      expect(response.status).toBe(500);
      expect(((await response.json()) as { code: string }).code).toBe('journal_write_failed');
    });
    expect(settingOf(await read(app), 'clone')).toBeNull();
  });
});

describe('DELETE /model-settings/:layer', () => {
  it('指定を外して環境変数の既定へ戻し、日誌に残す。無ければ何もしない', async () => {
    const app = buildApp();
    await put(app, 'worker', { model: 'claude-sonnet-5-5' });
    const response = await app.request('/model-settings/worker', {
      method: 'DELETE',
      headers: OPERATOR,
    });
    expect(response.status).toBe(200);
    expect(settingOf(await read(app), 'worker')).toBeNull();
    const decisions = (await stores.journal.list())
      .filter((entry) => entry.type === 'decision')
      .reverse();
    expect(decisions).toHaveLength(2);
    expect((decisions[1] as unknown as { decision: string }).decision).toContain(
      'claude-sonnet-5-5 → 環境変数の既定',
    );

    await app.request('/model-settings/worker', { method: 'DELETE', headers: OPERATOR });
    expect(await stores.journal.list()).toHaveLength(2);
  });

  it('3層以外は 400', async () => {
    const response = await buildApp().request('/model-settings/peer:codex', {
      method: 'DELETE',
      headers: OPERATOR,
    });
    expect(response.status).toBe(400);
  });

  it('日誌が書けないと外さない（500）', async () => {
    await stores.modelSettings.set('clone', { model: 'opus[1m]', updatedBy: 'operator' });
    const app = buildApp(failingJournalAppend(stores, 'journal down'));
    await captureStderr(async () => {
      const response = await app.request('/model-settings/clone', {
        method: 'DELETE',
        headers: OPERATOR,
      });
      expect(response.status).toBe(500);
    });
    expect(settingOf(await read(app), 'clone')).toMatchObject({ model: 'opus[1m]' });
  });
});

describe('資格', () => {
  async function readToken(app: ReturnType<typeof buildApp>): Promise<string> {
    await stores.auth.putAccount({
      id: 'alice',
      displayName: 'alice',
      email: null,
      createdAt: '2026-01-01T00:00:00.000Z',
      lastLoginAt: null,
      grantedAt: '2026-01-01T00:00:00.000Z',
      grantedBy: 'operator',
    });
    await stores.auth.putAccessToken({
      id: 'tok-alice',
      accountId: 'alice',
      sha256: sha256Hex(LOGIN_ALICE),
      label: 'laptop',
      createdAt: '2026-01-01T00:00:00.000Z',
      expiresAt: null,
      lastUsedAt: null,
      revokedAt: null,
      kind: 'full',
      origin: 'login',
      issuedBy: null,
    });
    const issued = await app.request('/access-tokens', {
      method: 'POST',
      headers: { ...bearer(LOGIN_ALICE), ...JSON_HEADERS },
      body: JSON.stringify({ name: 'read の鍵', kind: 'read' }),
    });
    return ((await issued.json()) as { value: string }).value;
  }

  it('read のアクセストークンは読めるが書けない（許可表には GET だけを載せた）', async () => {
    const app = buildApp();
    const value = await readToken(app);
    const readable = await app.request('/model-settings', { headers: bearer(value) });
    expect(readable.status).toBe(200);
    expect(
      ((await readable.json()) as { layers: { layer: string }[] }).layers.map((one) => one.layer),
    ).toEqual(['clone', 'manager', 'worker']);
    await captureStderr(async () => {
      expect((await put(app, 'clone', { model: 'opus' }, bearer(value) as never)).status).toBe(403);
      expect(
        (
          await app.request('/model-settings/clone', {
            method: 'DELETE',
            headers: bearer(value),
          })
        ).status,
      ).toBe(403);
    });
    expect(settingOf(await read(app), 'clone')).toBeNull();
  });

  it('ログインのアカウントが書くと、誰がはそのアカウントで残る', async () => {
    const app = buildApp();
    await readToken(app);
    const response = await put(
      app,
      'clone',
      { model: 'claude-opus-5-5' },
      bearer(LOGIN_ALICE) as never,
    );
    expect(response.status).toBe(200);
    expect(settingOf(await read(app), 'clone')?.updatedBy).toContain('alice');
  });

  it('クローンの道具（MCP）の名前に、モデルを書き換えるものが無い', async () => {
    const { readFile } = await import('node:fs/promises');
    const source = await readFile(new URL('./app-routes-mcp.ts', import.meta.url), 'utf8');
    expect(source).not.toMatch(/model-settings|modelSettings/);
  });
});
