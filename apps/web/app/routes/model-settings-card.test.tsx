// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type {
  ModelCandidatesState,
  ModelSettingRefused,
  ModelSettingsLayer,
  ModelSettingsState,
} from '@alteroid/logic';
import { json, Providers, storeTestBaseUrl } from '~/test-support';

import { ModelSettingsCard } from './model-settings-card';

// 画面は文言を書き写さず API の `appliesFrom` を出す。試料の文言は API の実物と同じ形にしてあるが、画面が持つ文言ではない
const APPLIES_FROM = '次に起こすセッション・次の委譲から効く（走っているセッションはそのまま）';

function layer(name: ModelSettingsLayer['layer'], over: Partial<ModelSettingsLayer> = {}) {
  return {
    layer: name,
    setting: null,
    effective: { model: 'opus', source: 'builtin' },
    envDefault: {
      envKey: `ALTEROID_${name.toUpperCase()}_MODEL`,
      model: 'opus',
      source: 'builtin',
    },
    ...over,
  } satisfies ModelSettingsLayer;
}

function state(over: Partial<ModelSettingsState> = {}): ModelSettingsState {
  return {
    layers: [layer('clone'), layer('manager'), layer('worker')],
    appliesFrom: APPLIES_FROM,
    peers: {
      readOnly: true,
      runners: [
        {
          runnerId: 'runner-a',
          label: 'http://runner:4518',
          managerPeers: {
            status: 'named',
            peers: [{ provider: 'codex', models: ['gpt-6-astra', 'gpt-6.1-sol'] }],
          },
        },
      ],
      note: '許可一覧は runner の環境変数の名乗りで、ここからは変えられない',
    },
    ...over,
  };
}

interface Sent {
  method: string;
  url: string;
  body: unknown;
}

let originalFetch: typeof fetch;
let sent: Sent[];
let current: ModelSettingsState;
let candidates: ModelCandidatesState;
let putReply: (body: { model: string; force?: boolean }) => Response;

beforeEach(() => {
  originalFetch = globalThis.fetch;
  localStorage.clear();
  storeTestBaseUrl();
  sent = [];
  current = state();
  // 既定は「取れなかった」: 手入力の形を測る試験がそのまま使う。プルダウンの試験は LISTED を置く
  candidates = { state: 'unavailable', reason: '現役の鍵が無い' };
  // 共通の stubFetch を使わない: openapi-fetch は Request を渡し、method と本文は Request からしか読めないため
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = input instanceof Request ? input : new Request(input, init);
    const { url, method } = request;
    if (url.endsWith('/model-settings/models')) return json(candidates);
    if (url.includes('/model-settings')) {
      const body: unknown = await request
        .clone()
        .json()
        .catch(() => undefined);
      sent.push({ method, url, body });
      if (method === 'PUT') return putReply(body as { model: string; force?: boolean });
      if (method === 'DELETE') {
        current = state();
        return json(current);
      }
      return json(current);
    }
    if (url.includes('/me')) return json({ status: 'open' });
    return json({});
  }) as typeof fetch;
});

afterEach(() => {
  cleanup();
  globalThis.fetch = originalFetch;
});

function renderCard() {
  render(
    <Providers>
      <ModelSettingsCard />
    </Providers>,
  );
}

// 一覧の問い合わせが「取れなかった」と返ってから、手入力の欄が出る
async function manualFormShown() {
  await screen.findByText(APPLIES_FROM);
  await screen.findByLabelText('マネージャーのモデル');
}

const LISTED: ModelCandidatesState = {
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
    {
      id: 'claude-opus-5-6',
      sources: ['sdk', 'models_api'],
      displayName: 'Claude Opus 5.6',
      description: 'Opus 5.6',
    },
  ],
  unavailableSources: [],
  note: '3層で共通',
};

const managerSelect = () => screen.getByLabelText<HTMLSelectElement>('マネージャーのモデルを選ぶ');

async function pickManager(value: string) {
  await waitFor(() => expect(managerSelect().disabled).toBe(false));
  fireEvent.change(managerSelect(), { target: { value } });
}

const saveManager = () => fireEvent.click(screen.getAllByRole('button', { name: '保存' })[1]!);

function withManagerSet(model: string) {
  return state({
    layers: [
      layer('clone'),
      layer('manager', {
        setting: { model, updatedAt: '2026-12-22T01:02:03.000Z', updatedBy: 'cli:takecchi' },
        effective: { model, source: 'setting' },
      }),
      layer('worker'),
    ],
  });
}

function refusal(
  result: ModelSettingRefused['verification']['result'],
  forceable: boolean,
): Response {
  return json(
    {
      error: `${result} のため保存していない`,
      verification: { result, message: `確認の結果: ${result}`, reason: `理由: ${result}` },
      forceable,
    } satisfies ModelSettingRefused,
    422,
  );
}

describe('モデルの節の表示', () => {
  it('3層を並べ、未設定は環境変数の既定つきで出し、効き始めの文言は API のものを常に出す', async () => {
    renderCard();

    expect(await screen.findByText(APPLIES_FROM)).toBeTruthy();
    expect(screen.getByRole('listitem', { name: 'クローン' })).toBeTruthy();
    expect(screen.getByRole('listitem', { name: 'マネージャー' })).toBeTruthy();
    expect(screen.getByRole('listitem', { name: '作業者' })).toBeTruthy();
    expect(screen.getAllByText(/未設定 — 環境変数の既定 opus/).length).toBe(3);
    expect(screen.getAllByText(/環境変数の既定: ALTEROID_CLONE_MODEL = opus/).length).toBe(1);
    expect(screen.getAllByText(/いま使われるモデル: opus（組み込みの既定）/).length).toBe(3);
  });

  it('指定がある層は、指定した値と最後に変えた時刻・誰がを出す', async () => {
    current = withManagerSet('claude-opus-5-5');
    renderCard();

    expect(await screen.findByText('claude-opus-5-5')).toBeTruthy();
    expect(screen.getByText(/最後に変えた: .*cli:takecchi/)).toBeTruthy();
    expect(
      screen.getByText(/いま使われるモデル: claude-opus-5-5（この画面・CLI での指定）/),
    ).toBeTruthy();
  });

  it('peer の Codex の許可一覧は読み取り専用で並べ、変える入力は無い', async () => {
    renderCard();

    expect(await screen.findByText(/peer の Codex（読み取り専用）/)).toBeTruthy();
    expect(screen.getByText(/Codex: gpt-6-astra, gpt-6.1-sol/)).toBeTruthy();
    expect(screen.getByText(/ここからは変えられない/)).toBeTruthy();
    // 入力欄は3層ぶんだけ
    await manualFormShown();
    expect(screen.getAllByRole('textbox').length).toBe(3);
  });

  it('保存が読めないときは「未設定」と書かず、その旨を出す', async () => {
    current = state({ settingsUnreadable: { reason: 'テーブルを読めない' } });
    renderCard();

    expect(
      await screen.findByText(/保存された指定が読めなかった: テーブルを読めない/),
    ).toBeTruthy();
    expect(screen.getAllByText(/この層の指定は読めなかった/).length).toBe(3);
    expect(screen.queryByText(/未設定 — 環境変数の既定/)).toBeNull();
    // 効き始めの文言は読めなくても出る
    expect(screen.getByText(APPLIES_FROM)).toBeTruthy();
  });

  it('名乗りが無くて値が取れないときは、値を作らず note を出す', async () => {
    current = state({
      layers: [
        layer('clone'),
        layer('manager', {
          effective: { source: 'runner_env', note: 'runner が名乗っていない' },
          envDefault: { envKey: 'ALTEROID_MANAGER_MODEL', note: '名乗りを受けていない' },
        }),
        layer('worker'),
      ],
    });
    renderCard();

    expect(
      await screen.findByText(/いま使われるモデル: 分からない（runner が名乗っていない）/),
    ).toBeTruthy();
    expect(screen.getByText(/ALTEROID_MANAGER_MODEL = 取れない/)).toBeTruthy();
    expect(screen.getByText('名乗りを受けていない')).toBeTruthy();
  });
});

describe('選べるモデルの一覧', () => {
  it('台帳からの候補はそう書き、取れなかった出所の理由も出す', async () => {
    candidates = {
      ...LISTED,
      models: [...LISTED.models, { id: 'claude-opus-5-5', sources: ['usage_ledger'] }],
      unavailableSources: [{ source: 'models_api', reason: '403 scope' }],
    };
    renderCard();
    await screen.findByText(APPLIES_FROM);
    await pickManager('claude-opus-5-5');

    expect(managerSelect().selectedOptions[0]?.text).toBe('claude-opus-5-5（利用の台帳から）');
    expect(screen.getByText(/Models API: 403 scope/)).toBeTruthy();
  });

  it('組み込みの候補は出所「組み込みの一覧」と書き、取れなかった SDK・Models API の理由を出し、手入力の口も残す', async () => {
    candidates = {
      ...LISTED,
      models: [{ id: 'claude-haiku-5-5', sources: ['builtin'], displayName: 'Claude Haiku 5.5' }],
      unavailableSources: [
        { source: 'sdk', reason: '鍵が無い' },
        { source: 'models_api', reason: '鍵が無い' },
      ],
    };
    renderCard();
    await screen.findByText(APPLIES_FROM);
    await pickManager('claude-haiku-5-5');

    expect([...managerSelect().options].map((option) => option.text)).toEqual([
      '未設定（環境変数の既定に戻す）',
      'claude-haiku-5-5 — Claude Haiku 5.5',
      '一覧に無い id を手で入力する…',
    ]);
    expect(
      screen.getByText(/出所: 組み込みの一覧（alteroid が持つ。使えるかは保存時に確かめる）/),
    ).toBeTruthy();
    expect(screen.getByText(/SDK: 鍵が無い/)).toBeTruthy();
    expect(screen.getByText(/Models API: 鍵が無い/)).toBeTruthy();
  });

  it('取れたら、候補から選んで保存できる', async () => {
    candidates = LISTED;
    putReply = (body) => {
      current = withManagerSet(body.model);
      return json({ ...current, verification: { result: 'ok', message: '通った' } });
    };
    renderCard();
    await screen.findByText(APPLIES_FROM);
    await pickManager('claude-opus-5-6');
    expect([...managerSelect().options].map((option) => option.text)).toEqual([
      '未設定（環境変数の既定に戻す）',
      'opus（いまは claude-opus-5-6） — Opus',
      'claude-opus-5-6 — Claude Opus 5.6',
      '一覧に無い id を手で入力する…',
    ]);
    expect(screen.getByText('Opus 5.6 / 出所: SDK・Models API')).toBeTruthy();
    expect(screen.queryByRole('textbox')).toBeNull();
    saveManager();

    expect(await screen.findByText('通った')).toBeTruthy();
    expect(sent.find((entry) => entry.method === 'PUT')?.body).toEqual({
      model: 'claude-opus-5-6',
    });
    await waitFor(() => expect(managerSelect().value).toBe('claude-opus-5-6'));
  });

  it('いまの指定が候補に無くても消えずに選ばれていて、未設定を選んで保存すると既定へ戻る', async () => {
    candidates = LISTED;
    current = withManagerSet('claude-opus-5-5');
    renderCard();
    await screen.findByText(APPLIES_FROM);
    await waitFor(() => expect(managerSelect().disabled).toBe(false));
    expect(managerSelect().value).toBe('claude-opus-5-5');
    expect(managerSelect().selectedOptions[0]?.text).toBe(
      'claude-opus-5-5（いまの指定。一覧に無い）',
    );

    await pickManager('');
    saveManager();

    expect(await screen.findByText(/指定を外した/)).toBeTruthy();
    expect(sent.some((entry) => entry.method === 'DELETE')).toBe(true);
    expect(managerSelect().value).toBe('');
  });

  it('一覧に無い id も手で入力して送れる', async () => {
    candidates = LISTED;
    putReply = () => refusal('not_found', false);
    renderCard();
    await screen.findByText(APPLIES_FROM);
    await pickManager(' manual');
    fireEvent.change(screen.getByLabelText('マネージャーのモデル'), {
      target: { value: 'claude-opus-5-5' },
    });
    saveManager();

    expect(await screen.findByText('保存していない')).toBeTruthy();
    expect(sent.find((entry) => entry.method === 'PUT')?.body).toEqual({
      model: 'claude-opus-5-5',
    });
  });

  it('取れなかったら、理由を出して手入力に戻す', async () => {
    renderCard();
    await manualFormShown();

    expect(screen.getByText(/一覧を取れなかった.*現役の鍵が無い/)).toBeTruthy();
    expect(screen.queryByRole('combobox')).toBeNull();
    expect(screen.getAllByRole('textbox').length).toBe(3);
  });

  it('いまの指定が読めないときは、未設定を選んだ状態に見せない', async () => {
    candidates = LISTED;
    current = state({ settingsUnreadable: { reason: '壊れた行' } });
    renderCard();
    await screen.findByText(APPLIES_FROM);

    expect(managerSelect().selectedOptions[0]?.text).toBe('（いまの指定は読めない）');
  });
});

describe('保存・確認の結果・出し直し・既定へ戻す', () => {
  it('帯の名前でも版つき id でも、入力したまま送り、保存後の指定を出す', async () => {
    putReply = (body) => {
      current = withManagerSet(body.model);
      return json({
        ...current,
        verification: {
          result: 'ok',
          message: 'そのモデルで1ターン通った',
          reportedModel: body.model,
        },
      });
    };
    renderCard();
    await manualFormShown();

    fireEvent.change(screen.getByLabelText('マネージャーのモデル'), {
      target: { value: ' claude-opus-5-5[1m] ' },
    });
    fireEvent.click(screen.getAllByRole('button', { name: '保存' })[1]!);

    expect(await screen.findByText('そのモデルで1ターン通った')).toBeTruthy();
    expect(screen.getByText('保存した')).toBeTruthy();
    expect(screen.getByText('確認できた')).toBeTruthy();
    const put = sent.find((entry) => entry.method === 'PUT');
    expect(put?.url).toContain('/model-settings/manager');
    // 前後の空白だけ落とす。値は絞り込まない
    expect(put?.body).toEqual({ model: 'claude-opus-5-5[1m]' });
    await waitFor(() => expect(screen.getByText('claude-opus-5-5[1m]')).toBeTruthy());
  });

  it('not_found は保存していないと出し、確かめずに保存する口を出さない', async () => {
    putReply = () => refusal('not_found', false);
    renderCard();
    await manualFormShown();

    fireEvent.change(screen.getByLabelText('作業者のモデル'), {
      target: { value: 'claude-nope-9' },
    });
    fireEvent.click(screen.getAllByRole('button', { name: '保存' })[2]!);

    expect(await screen.findByText('保存していない')).toBeTruthy();
    expect(screen.getByText('見つからない・使えない')).toBeTruthy();
    expect(screen.getByText('確認の結果: not_found')).toBeTruthy();
    expect(screen.queryByRole('button', { name: /確かめずに保存する/ })).toBeNull();
    expect(screen.getByText(/強制しても保存しない/)).toBeTruthy();
    // 入力は残す: 打ち直しの手間を増やさないため
    expect((screen.getByLabelText('作業者のモデル') as HTMLInputElement).value).toBe(
      'claude-nope-9',
    );
    // 保存されていない: 指定は未設定のまま
    expect(screen.getAllByText(/未設定 — 環境変数の既定 opus/).length).toBe(3);
  });

  it.each(['limited', 'unverified'] as const)(
    '%s の 422 は理由を出し、確かめずに保存するで force: true を付けて出し直せる',
    async (result) => {
      const bodies: { model: string; force?: boolean }[] = [];
      putReply = (body) => {
        bodies.push(body);
        if (body.force !== true) return refusal(result, true);
        current = withManagerSet(body.model);
        return json({
          ...current,
          verification: { result, message: `確認の結果: ${result}` },
          warning: '確認が通らないまま保存した',
        });
      };
      renderCard();
      await manualFormShown();

      fireEvent.change(screen.getByLabelText('マネージャーのモデル'), {
        target: { value: 'claude-opus-5-5' },
      });
      fireEvent.click(screen.getAllByRole('button', { name: '保存' })[1]!);

      expect(await screen.findByText('保存していない')).toBeTruthy();
      expect(screen.getByText(`理由: ${result}`)).toBeTruthy();
      fireEvent.click(screen.getByRole('button', { name: 'claude-opus-5-5 を確かめずに保存する' }));

      expect(await screen.findByText('確認が通らないまま保存した')).toBeTruthy();
      expect(screen.getByText('保存した')).toBeTruthy();
      expect(bodies).toEqual([
        { model: 'claude-opus-5-5' },
        { model: 'claude-opus-5-5', force: true },
      ]);
    },
  );

  it('既定へ戻すは DELETE を打ち、指定を外した旨を出す。未設定の層では押せない', async () => {
    current = withManagerSet('claude-opus-5-5');
    renderCard();
    await manualFormShown();
    await screen.findByText('claude-opus-5-5');

    expect(
      (
        screen.getByRole('button', {
          name: 'クローンの指定を外して既定へ戻す',
        }) as HTMLButtonElement
      ).disabled,
    ).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: 'マネージャーの指定を外して既定へ戻す' }));

    expect(await screen.findByText(/指定を外した。環境変数の既定に戻る/)).toBeTruthy();
    const del = sent.find((entry) => entry.method === 'DELETE');
    expect(del?.url).toContain('/model-settings/manager');
    await waitFor(() => expect(screen.queryByText('claude-opus-5-5')).toBeNull());
  });

  it('保存の失敗（400 など）は結果の札ではなくエラーとして出す', async () => {
    putReply = () => json({ error: '層が3つ以外' }, 400);
    renderCard();
    await manualFormShown();

    fireEvent.change(screen.getByLabelText('クローンのモデル'), { target: { value: 'x' } });
    fireEvent.click(screen.getAllByRole('button', { name: '保存' })[0]!);

    expect(await screen.findByText(/層が3つ以外/)).toBeTruthy();
    expect(screen.queryByText('保存した')).toBeNull();
  });
});
