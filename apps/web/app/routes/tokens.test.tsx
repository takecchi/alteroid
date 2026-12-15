// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { createMemoryRouter, RouterProvider } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { formatDateTime } from '@alteroid/logic';
import { holdRequests, json, Providers, stubFetch, storeTestBaseUrl } from '~/test-support';

import Tokens from './tokens';

let originalFetch: typeof fetch;

beforeEach(() => {
  originalFetch = globalThis.fetch;
  localStorage.clear();
  storeTestBaseUrl();
});

afterEach(() => {
  cleanup();
  globalThis.fetch = originalFetch;
});

const DEFAULT_SETTINGS = { rotateOn: 'free_exhausted', cooldownMs: 18_000_000 };

function stubScreen(options: {
  tokens?: unknown[];
  settings?: unknown;
  settingsUnreadable?: { reason: string };
  rowsUnreadable?: {
    count: number;
    rows: { id?: string; label?: string; reason: string }[];
  };
  tokensStatus?: number;
  journalEntries?: unknown[];
  // 現役の指名の欄（active / activeNever / activeUnreadable）。省くと現役を返さない版のデーモンの応答になる
  activeFields?: Record<string, unknown>;
}) {
  const {
    tokens = [],
    settings = DEFAULT_SETTINGS,
    settingsUnreadable,
    rowsUnreadable,
    tokensStatus = 200,
    journalEntries = [],
    activeFields = {},
  } = options;
  return stubFetch((url) => {
    if (url.includes('/tokens')) {
      if (tokensStatus !== 200) {
        return json({ error: '実行環境の持ち主だけが操作できる' }, tokensStatus);
      }
      const rows = rowsUnreadable === undefined ? {} : { rowsUnreadable };
      return settingsUnreadable === undefined
        ? json({ tokens, settings, ...rows, ...activeFields })
        : json({ tokens, settingsUnreadable, ...rows, ...activeFields });
    }
    if (url.includes('/journal')) return json({ entries: journalEntries });
    return undefined;
  });
}

async function waitForPoolLoaded(): Promise<void> {
  await screen.findByRole('heading', { name: 'トークン一覧' });
}

function renderTokens(initialEntries: string[] = ['/']) {
  const router = createMemoryRouter([{ path: '/', Component: Tokens }], {
    initialEntries,
  });
  return render(
    <Providers>
      <RouterProvider router={router} />
    </Providers>,
  );
}

interface StubTokenRow {
  id: string;
  label: string;
  order: number;
  sha256?: string;
  source?: 'stored';
  disabledAt?: string;
}

// PUT を受けたらその場で一覧を書き換える: 1回きりの応答では「置いたのに一覧に反映されない」を見逃すため
// 共有の stubFetch を使わない: openapi-fetch は fetch(new Request(...)) の形で呼ぶので init が undefined になり、method も本文も落ちるため
function stubCrudScreen(
  initial: StubTokenRow[],
  options: {
    putViewUnavailable?: boolean;
  } = {},
) {
  let rows = initial;
  const puts: {
    id?: string;
    label: string;
    value?: string;
    order?: number;
    disabled?: boolean;
  }[][] = [];

  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = input instanceof Request ? input : null;
    const url = request?.url ?? (typeof input === 'string' ? input : String(input));
    const method = request?.method ?? init?.method ?? 'GET';

    if (url.includes('/journal')) return json({ entries: [] });
    if (!url.includes('/tokens')) {
      return Promise.reject(new TypeError(`Failed to fetch: ${url}`));
    }
    if (method === 'PUT') {
      const body = (request !== null ? await request.json() : JSON.parse(String(init?.body))) as {
        tokens: {
          id?: string;
          label: string;
          value?: string;
          order?: number;
          disabled?: boolean;
        }[];
      };
      puts.push(body.tokens);
      rows = body.tokens.map((tokenInput, index) => {
        const existing = rows.find((row) => row.id === tokenInput.id);
        return {
          id: tokenInput.id ?? existing?.id ?? `new-${String(puts.length)}-${String(index)}`,
          label: tokenInput.label,
          order: tokenInput.order ?? index,
          sha256: existing?.sha256 ?? 'f'.repeat(12),
          source: 'stored' as const,
          ...(tokenInput.disabled === undefined
            ? existing?.disabledAt === undefined
              ? {}
              : { disabledAt: existing.disabledAt }
            : tokenInput.disabled
              ? { disabledAt: '2026-09-14T00:00:00.000Z' }
              : {}),
        };
      });
      if (options.putViewUnavailable === true) {
        return json({ viewUnavailable: { reason: '保存した。保存後のプールを読み直せなかった' } });
      }
      return json({ tokens: rows, settings: DEFAULT_SETTINGS });
    }
    return json({ tokens: rows, settings: DEFAULT_SETTINGS });
  }) as typeof fetch;

  const dropRow = (id: string) => {
    rows = rows.filter((row) => row.id !== id);
  };

  return { puts, dropRow };
}

describe('/tokens 画面 — プールの4状態', () => {
  it('使用可能・休止中・無効化済み・失効を、それぞれ区別して出す', async () => {
    const future = Date.now() + 60 * 60 * 1000;
    stubScreen({
      tokens: [
        { id: 't-ready', label: 'ready-token', order: 0, sha256: 'a'.repeat(12), source: 'stored' },
        {
          id: 't-cooling',
          label: 'cooling-token',
          order: 1,
          sha256: 'b'.repeat(12),
          source: 'stored',
          cooldownUntil: future,
        },
        {
          id: 't-disabled',
          label: 'disabled-token',
          order: 2,
          sha256: 'c'.repeat(12),
          source: 'stored',
          disabledAt: '2026-08-01T00:00:00.000Z',
        },
        {
          id: 't-invalidated',
          label: 'invalidated-token',
          order: 3,
          sha256: 'd'.repeat(12),
          source: 'stored',
          invalidatedAt: '2026-08-02T00:00:00.000Z',
          invalidatedReason: 'account suspended',
        },
      ],
    });

    renderTokens();

    await waitForPoolLoaded();

    expect(screen.getByText('使用可能')).toBeTruthy();
    expect(screen.getByText('休止中')).toBeTruthy();
    expect(
      screen.getByText('無効化済み（人間が外した。自動では戻らない。「戻す」で人間が戻す）'),
    ).toBeTruthy();
    expect(screen.getByText('失効（通らないと確定。人間が外すまで戻らない）')).toBeTruthy();
    const disabledRow = screen.getByText('disabled-token').closest('li') as HTMLElement;
    expect(disabledRow.textContent).toContain(
      '人間が明示的に外した。自動では戻らない。「戻す」で人間が戻す',
    );
    expect(within(disabledRow).getByRole('button', { name: 'disabled-token を戻す' })).toBeTruthy();
    expect(disabledRow.textContent).not.toMatch(/外した。戻らない/);
    expect(screen.getByText('ready-token')).toBeTruthy();
    expect(screen.getByText('cooling-token')).toBeTruthy();
    expect(screen.getByText('disabled-token')).toBeTruthy();
    expect(screen.getByText('invalidated-token')).toBeTruthy();
  });
});

describe('/tokens 画面 — 値を絶対に出さない', () => {
  it('応答に value を混ぜても、画面のどこにも出ない', async () => {
    stubScreen({
      tokens: [
        {
          id: 't-leak',
          label: 'leaky-token',
          order: 0,
          sha256: 'a'.repeat(12),
          source: 'stored',
          value: 'sk-ant-oat01-super-secret-value-should-never-render',
        },
      ],
    });

    renderTokens();

    await waitForPoolLoaded();

    expect(screen.queryByText(/sk-ant-oat01-super-secret-value-should-never-render/)).toBeNull();
    expect(document.body.textContent).not.toContain(
      'sk-ant-oat01-super-secret-value-should-never-render',
    );
  });
});

describe('/tokens 画面 — 不明と、そもそも無いを混ぜない', () => {
  it('断られたことが一度も無い行は「断られた記録が無い」と言う（空文字や - で濁さない）', async () => {
    stubScreen({
      tokens: [{ id: 't-clean', label: 'clean-token', order: 0, sha256: 'e'.repeat(12) }],
    });

    renderTokens();

    await waitForPoolLoaded();
    expect(screen.getByText('断られた記録が無い')).toBeTruthy();
  });
});

describe('/tokens 画面 — recovery（回復の見込み）を潰さない', () => {
  it('time / action / unknown の3値が、それぞれ別の文言で出る', async () => {
    stubScreen({
      tokens: [
        {
          id: 't-time',
          label: 'recovery-time-token',
          order: 0,
          sha256: 'b'.repeat(12),
          lastRejectedAt: '2026-08-25T00:00:00.000Z',
          lastRejectedReason: 'resets in 5 hours',
          recovery: 'time',
        },
        {
          id: 't-action',
          label: 'recovery-action-token',
          order: 1,
          sha256: 'c'.repeat(12),
          lastRejectedAt: '2026-08-25T00:00:00.000Z',
          lastRejectedReason: 'payment required',
          recovery: 'action',
        },
        {
          id: 't-unknown-2',
          label: 'recovery-unknown-token-2',
          order: 2,
          sha256: 'd'.repeat(12),
          lastRejectedAt: '2026-08-25T00:00:00.000Z',
          lastRejectedReason: 'unrecognized message',
          recovery: 'unknown',
        },
      ],
    });

    renderTokens();

    await waitForPoolLoaded();

    expect(screen.getByText('分類: 時間で戻る見込み（リセットを待てば良い）')).toBeTruthy();
    expect(
      screen.getByText('分類: 人の対応が要る見込み（入金・管理者の設定・座席種別の変更など）'),
    ).toBeTruthy();
    expect(
      screen.getByText(
        '分類: どちらとも言えない（時間で戻るとも、人の対応が要るとも言えない。捨てる判断の根拠にしないこと）',
      ),
    ).toBeTruthy();
  });
});

// 未知の値で投げない: サーバのほうが新しい窓が必ず在り、投げると1行の未知が一覧を丸ごと消すため
describe('/tokens 画面 — 知らない値が届いても落ちない', () => {
  it('recovery が知らない値でも、画面は出て、知らないことをそのまま言う', async () => {
    stubScreen({
      tokens: [
        {
          id: 't-known',
          label: 'known-token',
          order: 0,
          sha256: 'e'.repeat(12),
        },
        {
          id: 't-future',
          label: 'from-newer-daemon',
          order: 1,
          sha256: 'f'.repeat(12),
          lastRejectedAt: '2026-08-25T00:00:00.000Z',
          lastRejectedReason: 'something new',
          recovery: 'a_value_this_bundle_does_not_know',
        },
      ],
    });

    renderTokens();

    await waitForPoolLoaded();

    expect(screen.getByText('known-token')).toBeTruthy();
    expect(screen.getByText('from-newer-daemon')).toBeTruthy();
    expect(screen.getByText(/未知の回復の見込み/)).toBeTruthy();
    expect(screen.getByText(/a_value_this_bundle_does_not_know/)).toBeTruthy();
  });

  it('切り替えの event が知らない値でも、履歴は出る', async () => {
    stubScreen({
      tokens: [{ id: 't-1', label: 'token-1', order: 0, sha256: 'a'.repeat(12) }],
      journalEntries: [
        {
          type: 'token_rotation',
          id: 'j-future',
          at: '2026-08-26T00:00:00.000Z',
          event: 'a_future_event',
          text: '新しいデーモンが書いた行',
        },
      ],
    });

    renderTokens();

    await waitForPoolLoaded();

    expect(await screen.findByText(/未知の切り替えの出来事/)).toBeTruthy();
    expect(screen.getByText(/a_future_event/)).toBeTruthy();
  });
});

describe('/tokens 画面 — 休止は原文と絶対時刻の両方を出す', () => {
  it('cooldownUntil の絶対時刻と lastRejectedReason の原文が両方出る', async () => {
    const cooldownUntil = Date.parse('2026-08-25T05:00:00.000Z');
    stubScreen({
      tokens: [
        {
          id: 't-mismatch',
          label: 'mismatch-token',
          order: 0,
          sha256: 'f'.repeat(12),
          cooldownUntil,
          lastRejectedAt: '2026-08-25T00:00:00.000Z',
          lastRejectedReason: 'weekly limit resets 5pm',
        },
      ],
    });

    renderTokens();

    await waitForPoolLoaded();

    const expectedAbsolute = formatDateTime(new Date(cooldownUntil).toISOString());
    expect(screen.getByText(new RegExp(expectedAbsolute.replace(/[/:]/g, '\\$&')))).toBeTruthy();
    expect(screen.getByText('weekly limit resets 5pm')).toBeTruthy();
    expect(screen.getByText(/記録が無い（この期限が確かな値かどうかは言えない）/)).toBeTruthy();
  });

  it('休止の期限の出所を3値で言い分ける（推測のときだけ言う形にしない）', async () => {
    const cooldownUntil = Date.parse('2026-08-25T05:00:00.000Z');
    const cases = [
      { source: 'quota_reset' as const, text: /利用枠の復活時刻（確かな値）/ },
      { source: 'overage_reset' as const, text: /従量課金枠の復活時刻/ },
      { source: 'default' as const, text: /設定の既定（ただの推測である）/ },
    ];
    for (const one of cases) {
      stubScreen({
        tokens: [
          {
            id: `t-${one.source}`,
            label: one.source,
            order: 0,
            sha256: 'f'.repeat(12),
            cooldownUntil,
            cooldownSource: one.source,
          },
        ],
      });

      const view = renderTokens();

      await waitForPoolLoaded();
      expect(screen.getByText(one.text), one.source).toBeTruthy();
      view.unmount();
    }
  });
});

describe('/tokens 画面 — 現役の指名（#5457）', () => {
  const POOL = [
    { id: 'tok-a', label: 'first', order: 0, sha256: 'aaaaaaaaaaaa', source: 'stored' },
    { id: 'tok-b', label: 'second', order: 1, sha256: 'bbbbbbbbbbbb', source: 'stored' },
  ];
  const rowOf = (label: string) => screen.getByText(label).closest('li') as HTMLElement;

  it('現役が在るとき: 指名を言い、「現役」の印は現役の鍵の行にだけ付く（使用可能とは別の印）', async () => {
    stubScreen({
      tokens: POOL,
      activeFields: {
        active: { tokenId: 'tok-b', generation: 3, rotatedAt: '2026-10-29T00:00:00.000Z' },
      },
    });

    renderTokens();

    await waitForPoolLoaded();
    const note = await screen.findByTestId('active-note');
    expect(note.textContent).toContain('現役の指名: tok-b');
    expect(note.textContent).toContain('世代 3');
    expect(within(rowOf('second')).getByText('現役')).toBeTruthy();
    expect(within(rowOf('first')).queryByText('現役')).toBeNull();
    // 両方とも「使用可能」だが、印が付くのは現役だけ
    expect(within(rowOf('first')).getByText('使用可能')).toBeTruthy();
  });

  it('まだ一度も無いとき: 「まだ一度も無い」と言い、どの行にも印は付かない', async () => {
    stubScreen({ tokens: POOL, activeFields: { activeNever: true } });

    renderTokens();

    await waitForPoolLoaded();
    const note = await screen.findByTestId('active-note');
    expect(note.textContent).toContain('まだ一度も無い');
    expect(screen.queryByText('現役')).toBeNull();
  });

  it('読めないとき: 理由を言い、「まだ一度も無い」とは言わず、印は付けず、一覧は出る', async () => {
    stubScreen({
      tokens: POOL,
      activeFields: { activeUnreadable: { reason: 'generation が数値でない（テスト用）' } },
    });

    renderTokens();

    await waitForPoolLoaded();
    const note = await screen.findByTestId('active-note');
    expect(note.textContent).toContain('現役の指名は読めない');
    expect(note.textContent).toContain('generation が数値でない（テスト用）');
    expect(note.textContent).not.toContain('まだ一度も無い');
    expect(screen.queryByText('現役')).toBeNull();
    expect(screen.getByText('first')).toBeTruthy();
    expect(screen.getByText('second')).toBeTruthy();
  });

  it('対照: 現役を返さない版のデーモンでは、現役について何も言わない', async () => {
    stubScreen({ tokens: POOL });

    renderTokens();

    await waitForPoolLoaded();
    expect(screen.getByText('first')).toBeTruthy();
    expect(screen.queryByTestId('active-note')).toBeNull();
    expect(screen.queryByText('現役')).toBeNull();
  });
});

describe('/tokens 画面 — 空のプール', () => {
  it('プールが0件のとき、まだ1件も無いと言う（0件と未取得を混同しない）', async () => {
    stubScreen({ tokens: [] });

    renderTokens();

    expect(await screen.findByText(/登録された認証トークンがまだ1件も無い/)).toBeTruthy();
    expect(screen.queryByText(/読めないトークンの行/)).toBeNull();
  });

  it('読めない行が在るとき、「まだ1件も無い」と言わず、件数と id・ラベルを断る。値は出ない（#2346）', async () => {
    stubScreen({
      tokens: [],
      rowsUnreadable: {
        count: 1,
        rows: [{ id: 'tok-bad', label: 'broken-label', reason: '不正な欄: order' }],
      },
    });

    renderTokens();

    expect(await screen.findByText(/読めないトークンの行が 1 件ある/)).toBeTruthy();
    expect(screen.getByText('tok-bad')).toBeTruthy();
    expect(screen.getByText(/broken-label/)).toBeTruthy();
    expect(screen.getByText(/不正な欄: order/)).toBeTruthy();
    expect(screen.getByText(/読めた認証トークンの行は無い/)).toBeTruthy();
    expect(screen.queryByText(/登録された認証トークンがまだ1件も無い/)).toBeNull();
    expect(screen.queryByText(/これは正常/)).toBeNull();
  });

  it('読めない行が在っても、読めた行は今までどおり出る。設定の軸とは独立（#2346）', async () => {
    stubScreen({
      tokens: [{ id: 'tok-a', label: 'first', order: 0, sha256: 'aaaaaaaaaaaa', source: 'stored' }],
      rowsUnreadable: { count: 1, rows: [{ reason: '不正な行' }] },
    });

    renderTokens();

    expect(await screen.findByText(/読めないトークンの行が 1 件ある/)).toBeTruthy();
    expect(screen.getByText(/id もラベルも取れない/)).toBeTruthy();
    expect(screen.getByText('first')).toBeTruthy();
    expect(screen.queryByText(/切り替えの設定は読めない/)).toBeNull();
  });

  it('断りは「持ち越す」と言い、「一緒に捨てる」と言わない。id のある行にだけ消すボタンが出る（#2354）', async () => {
    stubScreen({
      tokens: [],
      rowsUnreadable: {
        count: 2,
        rows: [
          { id: 'tok-bad', label: 'broken-label', reason: '不正な欄: order' },
          { reason: 'x' },
        ],
      },
    });

    renderTokens();

    expect(await screen.findByText(/捨てずに持ち越す/)).toBeTruthy();
    expect(screen.queryByText(/一緒に捨てる/)).toBeNull();
    expect(screen.getByText(/番号が取れない行は、ここでは消せない/)).toBeTruthy();
    expect(screen.getAllByRole('button', { name: / の行を消す$/ })).toHaveLength(1);
    expect(screen.getByRole('button', { name: 'tok-bad の行を消す' })).toBeTruthy();
  });

  it('「この行を消す」は id を指して POST /tokens/unreadable/remove を呼ぶ。値は送らない（#2354）', async () => {
    const posts: unknown[] = [];
    let unreadable = true;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = input instanceof Request ? input : null;
      const url = request?.url ?? (typeof input === 'string' ? input : String(input));
      const method = request?.method ?? init?.method ?? 'GET';
      if (url.includes('/journal')) return json({ entries: [] });
      if (url.includes('/tokens/unreadable/remove') && method === 'POST') {
        posts.push(request !== null ? await request.json() : JSON.parse(String(init?.body)));
        unreadable = false;
        return json({ tokens: [], settings: DEFAULT_SETTINGS, removedIds: ['tok-bad'] });
      }
      if (url.includes('/tokens')) {
        return json({
          tokens: [],
          settings: DEFAULT_SETTINGS,
          ...(unreadable
            ? {
                rowsUnreadable: {
                  count: 1,
                  rows: [{ id: 'tok-bad', label: 'broken-label', reason: '不正な欄: order' }],
                },
              }
            : {}),
        });
      }
      return Promise.reject(new TypeError(`Failed to fetch: ${url}`));
    }) as typeof fetch;

    renderTokens();

    fireEvent.click(await screen.findByRole('button', { name: / の行を消す$/ }));
    const dialog = await screen.findByRole('alertdialog');
    expect(dialog.textContent).toContain('元に戻せません');
    expect(posts).toEqual([]);
    fireEvent.click(within(dialog).getByRole('button', { name: 'やめる' }));
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    expect(posts).toEqual([]);
    fireEvent.click(screen.getByRole('button', { name: / の行を消す$/ }));
    fireEvent.click(
      within(await screen.findByRole('alertdialog')).getByRole('button', { name: '消す' }),
    );

    await waitFor(() => {
      expect(posts).toEqual([{ ids: ['tok-bad'] }]);
    });
    await waitFor(() => {
      expect(screen.queryByText(/読めないトークンの行が/)).toBeNull();
    });
  });

  it('消した後の読み直しに失敗した応答（viewUnavailable, 200）でも、失敗とは言わず、再取得で消えた姿へ戻る（#2390）', async () => {
    const posts: unknown[] = [];
    let unreadable = true;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = input instanceof Request ? input : null;
      const url = request?.url ?? (typeof input === 'string' ? input : String(input));
      const method = request?.method ?? init?.method ?? 'GET';
      if (url.includes('/journal')) return json({ entries: [] });
      if (url.includes('/tokens/unreadable/remove') && method === 'POST') {
        posts.push(request !== null ? await request.json() : JSON.parse(String(init?.body)));
        unreadable = false;
        return json({
          removedIds: ['tok-bad'],
          viewUnavailable: { reason: '読めない行は消した。消した後のプールを読み直せなかった' },
        });
      }
      if (url.includes('/tokens')) {
        return json({
          tokens: [],
          settings: DEFAULT_SETTINGS,
          ...(unreadable
            ? {
                rowsUnreadable: {
                  count: 1,
                  rows: [{ id: 'tok-bad', label: 'broken-label', reason: '不正な欄: order' }],
                },
              }
            : {}),
        });
      }
      return Promise.reject(new TypeError(`Failed to fetch: ${url}`));
    }) as typeof fetch;

    renderTokens();

    fireEvent.click(await screen.findByRole('button', { name: / の行を消す$/ }));
    fireEvent.click(
      within(await screen.findByRole('alertdialog')).getByRole('button', { name: '消す' }),
    );

    await waitFor(() => {
      expect(posts).toEqual([{ ids: ['tok-bad'] }]);
    });
    await waitFor(() => {
      expect(screen.queryByText(/読めないトークンの行が/)).toBeNull();
    });
    expect(screen.queryByText(/消せなかった|保存できなかった/)).toBeNull();
  });
});

describe('/tokens 画面 — 403', () => {
  it('alteroid を使う許可が無ければ、専用の文言を出す（汎用のエラー表示に投げない）', async () => {
    stubScreen({ tokensStatus: 403 });

    renderTokens();

    expect(await screen.findByText(/使う許可があるアカウントだけが見られる/)).toBeTruthy();
    expect(screen.queryByText('alteroid token list')).toBeNull();
  });

  it('一覧が読めたあとの再取得だけが 403 でも、一覧は残し、上に注記を出す', async () => {
    let forbidden = false;
    stubFetch((url) => {
      if (url.includes('/tokens')) {
        if (forbidden) return json({ error: '実行環境の持ち主だけが操作できる' }, 403);
        return json({
          tokens: [
            {
              id: 't-ready',
              label: 'ready-token',
              order: 0,
              sha256: 'a'.repeat(12),
              source: 'stored',
            },
          ],
          settings: DEFAULT_SETTINGS,
        });
      }
      if (url.includes('/journal')) return json({ entries: [] });
      return undefined;
    });

    renderTokens();
    expect(await screen.findByText('ready-token')).toBeTruthy();

    forbidden = true;
    fireEvent.focus(window);

    expect(await screen.findByText('トークンの一覧を読み込めませんでした')).toBeTruthy();
    expect(screen.getByText('ready-token')).toBeTruthy();
    expect(screen.queryByText(/使う許可があるアカウントだけが見られる/)).toBeNull();
  });
});

describe('/tokens 画面 — 切り替えの履歴（エラー状況）', () => {
  it('journal の token_rotation が出る', async () => {
    stubScreen({
      tokens: [],
      journalEntries: [
        {
          type: 'token_rotation',
          id: 'jr-1',
          at: '2026-08-25T00:00:00.000Z',
          event: 'exhausted',
          earliestAt: '2026-08-25T05:00:00.000Z',
          text: '候補が無いので全層が止まった',
        },
      ],
    });

    renderTokens();

    expect(await screen.findByText('候補が無いので全層が止まった')).toBeTruthy();
    expect(screen.getByText('候補が無い（全層が止まる）')).toBeTruthy();
  });

  it('切り替えの記録が0件なら、その旨を言う', async () => {
    stubScreen({ tokens: [], journalEntries: [] });

    renderTokens();

    expect(await screen.findByText('切り替えの記録がまだ1件も無い。')).toBeTruthy();
  });
});

describe('/tokens 画面 — 追加・削除・無効化/有効化（2026-09-14）', () => {
  it('追加すると、既存行を土台に PUT /tokens が全置換で呼ばれ、一覧に反映される', async () => {
    const { puts } = stubCrudScreen([
      { id: 't-existing', label: 'existing-token', order: 0, sha256: 'a'.repeat(12) },
    ]);

    renderTokens();
    await waitForPoolLoaded();

    fireEvent.change(screen.getByLabelText('ラベル（人間が読む名前。秘密ではない）'), {
      target: { value: 'new-token' },
    });
    fireEvent.change(screen.getByLabelText('値（claude setup-token の出力）'), {
      target: { value: 'sk-ant-oat01-new-secret' },
    });
    fireEvent.click(screen.getByRole('button', { name: '追加' }));

    expect(await screen.findByText('new-token')).toBeTruthy();
    expect(puts).toEqual([
      [
        { id: 't-existing', label: 'existing-token', order: 0 },
        { label: 'new-token', value: 'sk-ant-oat01-new-secret' },
      ],
    ]);
    expect(document.body.textContent).not.toContain('sk-ant-oat01-new-secret');
  });

  it('保存した後の読み直しに失敗した応答（viewUnavailable, 200）でも、失敗とは言わず、再取得で保存後の姿になる。フォームは空に戻る（#2396）', async () => {
    const { puts } = stubCrudScreen(
      [{ id: 't-existing', label: 'existing-token', order: 0, sha256: 'a'.repeat(12) }],
      { putViewUnavailable: true },
    );

    renderTokens();
    await waitForPoolLoaded();

    const labelInput = screen.getByLabelText('ラベル（人間が読む名前。秘密ではない）');
    const valueInput = screen.getByLabelText('値（claude setup-token の出力）');
    fireEvent.change(labelInput, { target: { value: 'new-token' } });
    fireEvent.change(valueInput, { target: { value: 'sk-ant-oat01-new-secret' } });
    fireEvent.click(screen.getByRole('button', { name: '追加' }));

    expect(await screen.findByText('new-token')).toBeTruthy();
    expect(puts).toHaveLength(1);
    expect((labelInput as HTMLInputElement).value).toBe('');
    expect((valueInput as HTMLInputElement).value).toBe('');
    expect(screen.queryByText(/保存できなかった|失敗/)).toBeNull();
    expect(document.body.textContent).not.toContain('sk-ant-oat01-new-secret');
  });

  it('削除すると、その行を除いた一覧で PUT /tokens が呼ばれ、画面から消える', async () => {
    const { puts } = stubCrudScreen([
      { id: 't-a', label: 'token-a', order: 0, sha256: 'a'.repeat(12) },
      { id: 't-b', label: 'token-b', order: 1, sha256: 'b'.repeat(12) },
    ]);

    renderTokens();
    await waitForPoolLoaded();
    expect(await screen.findByText('token-a')).toBeTruthy();

    const rows = screen.getAllByText('削除');
    fireEvent.click(rows[0]!);
    fireEvent.click(
      within(await screen.findByRole('alertdialog')).getByRole('button', { name: '削除する' }),
    );

    await screen.findByText('token-b');
    expect(screen.queryByText('token-a')).toBeNull();
    expect(puts).toEqual([[{ id: 't-b', label: 'token-b', order: 1 }]]);
  });

  it('「削除」は押しただけでは PUT せず、「やめる」で閉じ、「削除する」で初めて PUT する（#3067）', async () => {
    const { puts } = stubCrudScreen([
      { id: 't-a', label: 'token-a', order: 0, sha256: 'a'.repeat(12) },
    ]);
    renderTokens();
    await waitForPoolLoaded();
    expect(await screen.findByText('token-a')).toBeTruthy();

    fireEvent.click(screen.getByText('削除'));
    const dialog = await screen.findByRole('alertdialog');
    expect(dialog.textContent).toContain('元に戻せません');
    expect(dialog.textContent).toContain('claude setup-token の出力がもう一度要ります');
    expect(puts).toHaveLength(0);

    fireEvent.click(within(dialog).getByRole('button', { name: 'やめる' }));
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    expect(puts).toHaveLength(0);
    expect(screen.getByText('token-a')).toBeTruthy();

    fireEvent.click(screen.getByText('削除'));
    fireEvent.click(
      within(await screen.findByRole('alertdialog')).getByRole('button', { name: '削除する' }),
    );
    await waitFor(() => expect(puts).toHaveLength(1));
  });

  it('無効化すると disabled: true で PUT され、バッジが「無効化済み」に変わる', async () => {
    const { puts } = stubCrudScreen([
      { id: 't-a', label: 'token-a', order: 0, sha256: 'a'.repeat(12) },
    ]);

    renderTokens();
    await waitForPoolLoaded();

    fireEvent.click(screen.getByRole('button', { name: 'token-a を無効化する' }));

    expect(await screen.findByText(/無効化済み/)).toBeTruthy();
    expect(puts).toEqual([[{ id: 't-a', label: 'token-a', order: 0, disabled: true }]]);
  });

  it('別の所で先に消された行を「削除する」と、PUT せず「見つかりません」を出し、その行は画面から消える（#3147）', async () => {
    const { puts, dropRow } = stubCrudScreen([
      { id: 't-a', label: 'token-a', order: 0, sha256: 'a'.repeat(12) },
      { id: 't-b', label: 'token-b', order: 1, sha256: 'b'.repeat(12) },
    ]);
    renderTokens();
    await waitForPoolLoaded();
    expect(await screen.findByText('token-a')).toBeTruthy();

    dropRow('t-a');
    fireEvent.click(screen.getAllByText('削除')[0]!);
    fireEvent.click(
      within(await screen.findByRole('alertdialog')).getByRole('button', { name: '削除する' }),
    );

    expect(await screen.findByText(/id t-a のトークンは見つかりません/)).toBeTruthy();
    await waitFor(() => expect(screen.queryByText('token-a')).toBeNull());
    expect(screen.getByText('token-b')).toBeTruthy();
    expect(puts).toHaveLength(0);
  });

  it('別の所で先に消された行を「無効化する」と、PUT せず「見つかりません」を出し、その行は画面から消える（#3147）', async () => {
    const { puts, dropRow } = stubCrudScreen([
      { id: 't-a', label: 'token-a', order: 0, sha256: 'a'.repeat(12) },
      { id: 't-b', label: 'token-b', order: 1, sha256: 'b'.repeat(12) },
    ]);
    renderTokens();
    await waitForPoolLoaded();
    expect(await screen.findByText('token-a')).toBeTruthy();

    dropRow('t-a');
    fireEvent.click(screen.getByRole('button', { name: 'token-a を無効化する' }));

    expect(await screen.findByText(/id t-a のトークンは見つかりません/)).toBeTruthy();
    await waitFor(() => expect(screen.queryByText('token-a')).toBeNull());
    expect(screen.getByText('token-b')).toBeTruthy();
    expect(puts).toHaveLength(0);
  });

  it('戻す（有効化）と disabled: false で PUT される', async () => {
    const { puts } = stubCrudScreen([
      {
        id: 't-a',
        label: 'token-a',
        order: 0,
        sha256: 'a'.repeat(12),
        disabledAt: '2026-08-01T00:00:00.000Z',
      },
    ]);

    renderTokens();
    await waitForPoolLoaded();

    fireEvent.click(screen.getByRole('button', { name: 'token-a を戻す' }));

    expect(await screen.findByText('使用可能')).toBeTruthy();
    expect(puts).toEqual([[{ id: 't-a', label: 'token-a', order: 0, disabled: false }]]);
  });

  it('行のボタン（無効化する・戻す・削除）は、どのトークンかを aria-label に持つ。見える文言は変えない（#3378）', async () => {
    stubCrudScreen([
      { id: 't-a', label: 'token-a', order: 0, sha256: 'a'.repeat(12) },
      {
        id: 't-b',
        label: 'token-b',
        order: 1,
        sha256: 'b'.repeat(12),
        disabledAt: '2026-08-01T00:00:00.000Z',
      },
    ]);
    renderTokens();
    await waitForPoolLoaded();
    expect(await screen.findByText('token-a')).toBeTruthy();

    const disable = screen.getByRole('button', { name: 'token-a を無効化する' });
    expect(disable.textContent).toBe('無効化する');
    const enable = screen.getByRole('button', { name: 'token-b を戻す' });
    expect(enable.textContent).toBe('戻す');
    expect(screen.getByRole('button', { name: 'token-a を削除' }).textContent).toBe('削除');
    expect(screen.getByRole('button', { name: 'token-b を削除' }).textContent).toBe('削除');
    expect(screen.queryByRole('button', { name: '無効化する' })).toBeNull();
  });
});

// 共有の stubFetch を使わない: openapi-fetch は fetch(new Request(...)) の形で呼ぶので method / 本文が落ちるため
// /tokens/policy を先に判定する: '/tokens/policy'.includes('/tokens') が真で、順序を逆にすると素の /tokens 分岐に食われるため
type StubSettings = { rotateOn: string; cooldownMs: number; distribution?: string };
function stubPolicyScreen(initial: StubSettings = DEFAULT_SETTINGS) {
  let settings: StubSettings = { ...initial };
  const puts: { rotateOn?: string; cooldownMs?: number; distribution?: string }[] = [];
  let failNext: { status: number; error: string } | undefined;

  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = input instanceof Request ? input : null;
    const url = request?.url ?? (typeof input === 'string' ? input : String(input));
    const method = request?.method ?? init?.method ?? 'GET';

    if (url.includes('/journal')) return json({ entries: [] });

    if (url.includes('/tokens/policy')) {
      if (method !== 'PUT') return Promise.reject(new TypeError(`unexpected method: ${method}`));
      const body = (request !== null ? await request.json() : JSON.parse(String(init?.body))) as {
        rotateOn?: string;
        cooldownMs?: number;
      };
      puts.push(body);
      if (failNext !== undefined) {
        const { status, error } = failNext;
        return json({ error }, status);
      }
      settings = { ...settings, ...body };
      return json(settings);
    }

    if (url.includes('/tokens')) return json({ tokens: [], settings });

    return Promise.reject(new TypeError(`Failed to fetch: ${url}`));
  }) as typeof fetch;

  return {
    puts,
    failNextUpdate(status: number, error: string) {
      failNext = { status, error };
    },
  };
}

describe('/tokens 画面 — 配り方（#6633）', () => {
  // #6642 で既定が balanced になった（元は failover を指していた）
  it('未設定の行は「未設定。既定」と言い、選択欄は既定の balanced を指す', async () => {
    stubPolicyScreen();

    renderTokens();
    await waitForPoolLoaded();

    expect(screen.getByText(/未設定。既定/, { selector: ':not(option)' })).toBeTruthy();
    expect(screen.getByLabelText('配り方を変える')).toHaveProperty('value', 'balanced');
    expect(screen.getByRole('button', { name: '変更なし' })).toHaveProperty('disabled', true);
  });

  it('failover から balanced を選んで保存すると、配り方を載せて PUT /tokens/policy が呼ばれ、表示が変わる', async () => {
    const { puts } = stubPolicyScreen({ ...DEFAULT_SETTINGS, distribution: 'failover' });

    renderTokens();
    await waitForPoolLoaded();

    fireEvent.change(screen.getByLabelText('配り方を変える'), { target: { value: 'balanced' } });
    fireEvent.click(screen.getByRole('button', { name: '保存' }));

    await waitFor(() => {
      expect(puts).toEqual([{ ...DEFAULT_SETTINGS, distribution: 'balanced' }]);
    });
    // 選択肢（option）にも同じ文が在るので、保存済みの表示の側だけを数える
    expect(
      await screen.findByText(
        '同じ担当には同じトークンを使い続け、混んできたら新しい作業から空いているトークンへ移す',
        {
          selector: ':not(option)',
        },
      ),
    ).toBeTruthy();
  });

  it('balanced から failover へ戻すと、failover を明示して送る', async () => {
    const { puts } = stubPolicyScreen({ ...DEFAULT_SETTINGS, distribution: 'balanced' });

    renderTokens();
    await waitForPoolLoaded();

    expect(screen.getByLabelText('配り方を変える')).toHaveProperty('value', 'balanced');
    fireEvent.change(screen.getByLabelText('配り方を変える'), { target: { value: 'failover' } });
    fireEvent.click(screen.getByRole('button', { name: '保存' }));

    await waitFor(() => {
      expect(puts).toEqual([{ ...DEFAULT_SETTINGS, distribution: 'failover' }]);
    });
  });

  it('配り方を触らずに別の欄を保存しても、配り方は送らない（未設定の行へ既定値を書き込まない）', async () => {
    const { puts } = stubPolicyScreen();

    renderTokens();
    await waitForPoolLoaded();

    fireEvent.change(screen.getByLabelText('切り替える条件を変える'), { target: { value: 'off' } });
    fireEvent.click(screen.getByRole('button', { name: '保存' }));

    await waitFor(() => expect(puts).toHaveLength(1));
    expect(puts[0]).not.toHaveProperty('distribution');
  });

  it('未設定の行から failover を選ぶと、failover を明示して送る（既定から外す変更として送る）', async () => {
    const { puts } = stubPolicyScreen();

    renderTokens();
    await waitForPoolLoaded();

    fireEvent.change(screen.getByLabelText('配り方を変える'), { target: { value: 'failover' } });
    fireEvent.click(screen.getByRole('button', { name: '保存' }));

    await waitFor(() => {
      expect(puts).toEqual([{ ...DEFAULT_SETTINGS, distribution: 'failover' }]);
    });
  });

  it('知らない配り方が届いても画面は落ちず、知らないことをそのまま言う', async () => {
    stubPolicyScreen({ ...DEFAULT_SETTINGS, distribution: 'round_robin' });

    renderTokens();
    await waitForPoolLoaded();

    expect(screen.getByText(/未知の配り方（round_robin）/)).toBeTruthy();
  });
});

describe('/tokens 画面 — トークンごとの枠の使用率（#6633）', () => {
  const ROWS = [
    { id: 't-a', label: 'measured', order: 0, sha256: 'a'.repeat(12), source: 'stored' },
    { id: 't-b', label: 'unmeasured', order: 1, sha256: 'b'.repeat(12), source: 'stored' },
    { id: 't-c', label: 'failed', order: 2, sha256: 'c'.repeat(12), source: 'stored' },
  ];
  const AT = '2026-11-09T12:00:00.000Z';

  function rowOf(label: string): HTMLElement {
    const row = screen.getByText(label).closest('li');
    if (row === null) throw new Error(`行が無い: ${label}`);
    return row;
  }

  it('測れた行は窓ごとの使用率を時刻つきで出し、測っていない行は 0% と書かず「まだ測っていない」と言う', async () => {
    stubScreen({
      tokens: ROWS,
      activeFields: {
        loads: [
          {
            tokenId: 't-a',
            state: {
              state: 'ok',
              usage: {
                at: AT,
                limitsAvailable: true,
                windows: [
                  { kind: 'five_hour', utilization: 42.4 },
                  { kind: 'seven_day', utilization: 61 },
                ],
              },
            },
          },
          {
            tokenId: 't-c',
            state: { state: 'failed', at: AT, reason: 'probe が時間切れ' },
          },
        ],
      },
    });

    renderTokens();
    await waitForPoolLoaded();
    await screen.findByText('measured');

    expect(within(rowOf('measured')).getByText(/5時間 42% \/ 週 61%/)).toBeTruthy();
    expect(within(rowOf('measured')).getByText(new RegExp(formatDateTime(AT)))).toBeTruthy();
    expect(within(rowOf('unmeasured')).getByText(/まだ測っていない/)).toBeTruthy();
    expect(within(rowOf('unmeasured')).queryByText(/0%/)).toBeNull();
    expect(within(rowOf('failed')).getByText(/測れなかった — probe が時間切れ/)).toBeTruthy();
  });

  it('loads の欄ごと無い（鍵ごとに測らない構成・古いデーモン）なら、使用率の行そのものを出さない', async () => {
    stubScreen({ tokens: ROWS });

    renderTokens();
    await waitForPoolLoaded();
    await screen.findByText('measured');

    expect(screen.queryByText('枠の使用率')).toBeNull();
    expect(screen.queryByText(/まだ測っていない/)).toBeNull();
  });
});

describe('/tokens 画面 — 切り替えの設定を書き込む（Issue #1123）', () => {
  it('切り替える条件を変えて保存すると、その値だけで PUT /tokens/policy が呼ばれ、表示に反映される', async () => {
    const { puts } = stubPolicyScreen();

    renderTokens();
    await waitForPoolLoaded();

    fireEvent.change(screen.getByLabelText('切り替える条件を変える'), { target: { value: 'off' } });
    fireEvent.click(screen.getByRole('button', { name: '保存' }));

    expect(await screen.findByText('切り替えない（記録だけする）')).toBeTruthy();
    expect(puts).toEqual([{ rotateOn: 'off', cooldownMs: DEFAULT_SETTINGS.cooldownMs }]);
  });

  it('休止の既定を変えて保存すると PUT /tokens/policy が呼ばれ、表示に反映される', async () => {
    const { puts } = stubPolicyScreen();

    renderTokens();
    await waitForPoolLoaded();

    fireEvent.change(screen.getByLabelText('休止の既定を変える（時間）'), {
      target: { value: '1' },
    });
    fireEvent.click(screen.getByRole('button', { name: '保存' }));

    await waitFor(() => {
      expect(puts).toEqual([{ rotateOn: DEFAULT_SETTINGS.rotateOn, cooldownMs: 3_600_000 }]);
    });
    expect(await screen.findByText(/^1時間/)).toBeTruthy();
  });

  it('保存前は「変更なし」で無効、値を変えると「保存」で押せるようになる', async () => {
    stubPolicyScreen();

    renderTokens();
    await waitForPoolLoaded();

    expect(screen.getByRole('button', { name: '変更なし' })).toHaveProperty('disabled', true);

    fireEvent.change(screen.getByLabelText('切り替える条件を変える'), {
      target: { value: 'overage_exhausted' },
    });

    expect(screen.getByRole('button', { name: '保存' })).toHaveProperty('disabled', false);
  });

  // 形に合う入力をサーバが断ったとき（規則のずれ）は、サーバの 400 の本文をそのまま人間へ見せる
  it('形に合う入力をサーバが 400 で断ったら、握り潰さずサーバの文言をそのまま出す', async () => {
    const { failNextUpdate } = stubPolicyScreen();
    failNextUpdate(400, '設定の入力の形が不正: cooldownMs は正の整数である必要がある');

    renderTokens();
    await waitForPoolLoaded();

    fireEvent.change(screen.getByLabelText('休止の既定を変える（時間）'), {
      target: { value: '1' },
    });
    fireEvent.click(screen.getByRole('button', { name: '保存' }));

    expect(
      await screen.findByText(/設定の入力の形が不正: cooldownMs は正の整数である必要がある/),
    ).toBeTruthy();
    expect(screen.getByLabelText('休止の既定を変える（時間）')).toHaveProperty('value', '1');
  });

  // #5903: 時と分の2つの欄。保存済みのミリ秒を割って初期値にし、送る中身はミリ秒のまま
  it('保存済みの値を時と分に割って欄の初期値にする（18000000 は 5 時間 0 分）', async () => {
    stubPolicyScreen();

    renderTokens();
    await waitForPoolLoaded();

    expect(screen.getByLabelText('休止の既定を変える（時間）')).toHaveProperty('value', '5');
    expect(screen.getByLabelText('休止の既定を変える（分）')).toHaveProperty('value', '0');
    expect(screen.getByText(/^5時間。/)).toBeTruthy();
  });

  it('端数のある値は時と分に割り、分の表示は時間に丸めない（5400000 は 1 時間 30 分）', async () => {
    stubPolicyScreen({ rotateOn: 'free_exhausted', cooldownMs: 5_400_000 });

    renderTokens();
    await waitForPoolLoaded();

    expect(screen.getByLabelText('休止の既定を変える（時間）')).toHaveProperty('value', '1');
    expect(screen.getByLabelText('休止の既定を変える（分）')).toHaveProperty('value', '30');
    expect(screen.getByText(/^1時間30分。/)).toBeTruthy();
  });

  it('時と分を入れて保存すると、ミリ秒に換算して送る（2 時間 30 分は 9000000）', async () => {
    const { puts } = stubPolicyScreen();

    renderTokens();
    await waitForPoolLoaded();

    fireEvent.change(screen.getByLabelText('休止の既定を変える（時間）'), {
      target: { value: '2' },
    });
    fireEvent.change(screen.getByLabelText('休止の既定を変える（分）'), {
      target: { value: '30' },
    });
    fireEvent.click(screen.getByRole('button', { name: '保存' }));

    await waitFor(() => {
      expect(puts).toEqual([{ rotateOn: DEFAULT_SETTINGS.rotateOn, cooldownMs: 9_000_000 }]);
    });
  });

  it('時の欄だけ入れて分を空にすると、分は 0 として送る', async () => {
    const { puts } = stubPolicyScreen();

    renderTokens();
    await waitForPoolLoaded();

    fireEvent.change(screen.getByLabelText('休止の既定を変える（時間）'), {
      target: { value: '1' },
    });
    fireEvent.change(screen.getByLabelText('休止の既定を変える（分）'), {
      target: { value: '' },
    });
    fireEvent.click(screen.getByRole('button', { name: '保存' }));

    await waitFor(() =>
      expect(puts).toEqual([{ rotateOn: 'free_exhausted', cooldownMs: 3_600_000 }]),
    );
  });

  it('触っていない欄は保存済みの値のまま送る（端数のミリ秒を落とさない）', async () => {
    const { puts } = stubPolicyScreen({ rotateOn: 'free_exhausted', cooldownMs: 5_400_500 });

    renderTokens();
    await waitForPoolLoaded();

    fireEvent.change(screen.getByLabelText('切り替える条件を変える'), { target: { value: 'off' } });
    fireEvent.click(screen.getByRole('button', { name: '保存' }));

    await waitFor(() => expect(puts).toEqual([{ rotateOn: 'off', cooldownMs: 5_400_500 }]));
  });

  // #5903: 形に合わない入力は送らず、画面の語で直し方を言う（サーバの文ではない）
  it.each([
    ['分が負の数', '0', '-5', /時と分は、0 以上の整数（半角の数字）で入れる/],
    ['時が小数', '1.5', '0', /時と分は、0 以上の整数（半角の数字）で入れる/],
    ['時と分が両方 0', '0', '0', /休止の既定は 0 分より長くする/],
    ['時と分が両方空', '', '', /休止の既定は 0 分より長くする/],
    ['大きすぎる', '99999999999999999', '0', /休止の既定が長すぎる/],
  ])('%s: PUT を送らず、画面の語で言う', async (_name, hours, minutes, expected) => {
    const { puts } = stubPolicyScreen();

    renderTokens();
    await waitForPoolLoaded();

    fireEvent.change(screen.getByLabelText('休止の既定を変える（時間）'), {
      target: { value: hours },
    });
    fireEvent.change(screen.getByLabelText('休止の既定を変える（分）'), {
      target: { value: minutes },
    });
    fireEvent.click(screen.getByRole('button', { name: '保存' }));

    expect(await screen.findByText(expected)).toBeTruthy();
    expect(screen.queryByText(/cooldownMs/)).toBeNull();
    expect(puts).toEqual([]);
  });

  it('形に合わない入力で出した文は、直して保存し直すと消える', async () => {
    const { puts } = stubPolicyScreen();

    renderTokens();
    await waitForPoolLoaded();

    fireEvent.change(screen.getByLabelText('休止の既定を変える（時間）'), {
      target: { value: '0' },
    });
    fireEvent.change(screen.getByLabelText('休止の既定を変える（分）'), {
      target: { value: '0' },
    });
    fireEvent.click(screen.getByRole('button', { name: '保存' }));
    expect(await screen.findByText(/休止の既定は 0 分より長くする/)).toBeTruthy();

    fireEvent.change(screen.getByLabelText('休止の既定を変える（分）'), {
      target: { value: '10' },
    });
    fireEvent.click(screen.getByRole('button', { name: '保存' }));
    await waitFor(() =>
      expect(puts).toEqual([{ rotateOn: 'free_exhausted', cooldownMs: 600_000 }]),
    );
    expect(screen.queryByText(/休止の既定は 0 分より長くする/)).toBeNull();
  });

  it('送信中は「保存」が押せず、前の失敗は送り直した瞬間に消え、成功すれば下書きが空に戻る', async () => {
    const { failNextUpdate } = stubPolicyScreen();
    failNextUpdate(400, '設定の入力の形が不正: cooldownMs は正の整数である必要がある');

    renderTokens();
    await waitForPoolLoaded();

    fireEvent.change(screen.getByLabelText('休止の既定を変える（時間）'), {
      target: { value: '1' },
    });
    const save = () => screen.getByRole<HTMLButtonElement>('button', { name: '保存' });
    fireEvent.click(save());
    expect(await screen.findByText(/cooldownMs は正の整数である必要がある/)).toBeTruthy();
    expect(save().disabled).toBe(false);

    const hold = holdRequests(({ method }) => method === 'PUT');
    fireEvent.click(save());
    expect(screen.queryByText(/cooldownMs は正の整数である必要がある/)).toBeNull();
    await waitFor(() => expect(hold.held()).toBe(1));
    expect(save().disabled).toBe(true);
    hold.open();
    expect(await screen.findByText(/cooldownMs は正の整数である必要がある/)).toBeTruthy();
    expect(save().disabled).toBe(false);
  });

  it('保存が通ると、下書きが消えて保存済みの値の表示に戻る（送信中は押せない）', async () => {
    stubPolicyScreen();

    renderTokens();
    await waitForPoolLoaded();

    fireEvent.change(screen.getByLabelText('切り替える条件を変える'), { target: { value: 'off' } });
    const hold = holdRequests(({ method }) => method === 'PUT');
    fireEvent.click(screen.getByRole('button', { name: '保存' }));
    await waitFor(() => expect(hold.held()).toBe(1));
    expect(screen.getByRole<HTMLButtonElement>('button', { name: '保存' }).disabled).toBe(true);
    hold.open();
    await waitFor(() =>
      expect(screen.getByRole('button', { name: '変更なし' })).toHaveProperty('disabled', true),
    );
    expect(screen.getByLabelText('切り替える条件を変える')).toHaveProperty('value', 'off');
  });
});

function stubUnreadableScreen(
  options: { reason: string; tokens?: unknown[] } = { reason: '理由' },
) {
  const { reason, tokens = [] } = options;
  let readable:
    { rotateOn: string; cooldownMs: number; distribution?: string; updatedAt: string } | undefined;
  const puts: { rotateOn?: string; cooldownMs?: number; distribution?: string }[] = [];
  let failNext: { status: number; error: string } | undefined;

  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = input instanceof Request ? input : null;
    const url = request?.url ?? (typeof input === 'string' ? input : String(input));
    const method = request?.method ?? init?.method ?? 'GET';

    if (url.includes('/journal')) return json({ entries: [] });

    if (url.includes('/tokens/policy')) {
      if (method !== 'PUT') return Promise.reject(new TypeError(`unexpected method: ${method}`));
      const body = (request !== null ? await request.json() : JSON.parse(String(init?.body))) as {
        rotateOn?: string;
        cooldownMs?: number;
        distribution?: string;
      };
      puts.push(body);
      if (failNext !== undefined) {
        const { status, error } = failNext;
        return json({ error }, status);
      }
      // 両方揃ったときだけ通す: 読めない現在値は片方だけの patch では埋められないため
      if (body.rotateOn === undefined || body.cooldownMs === undefined) {
        return json(
          { error: '設定の入力の形が不正: 読めない現在値は両方揃った patch でしか埋められない' },
          500,
        );
      }
      readable = {
        rotateOn: body.rotateOn,
        cooldownMs: body.cooldownMs,
        ...(body.distribution === undefined ? {} : { distribution: body.distribution }),
        updatedAt: '2026-01-01T00:00:00.000Z',
      };
      return json(readable);
    }

    if (url.includes('/tokens')) {
      return readable === undefined
        ? json({ tokens, settingsUnreadable: { reason } })
        : json({ tokens, settings: readable });
    }

    return Promise.reject(new TypeError(`Failed to fetch: ${url}`));
  }) as typeof fetch;

  return {
    puts,
    failNextUpdate(status: number, error: string) {
      failNext = { status, error };
    },
  };
}

describe('/tokens 画面 — 切り替えの設定が読めない（issue #2096）', () => {
  it('reason と「消えたのではない」旨が出て、一覧は道連れにならない。既定値は出ない', async () => {
    const REASON = 'rotateOn が enum の外（テスト用）';
    stubScreen({
      tokens: [
        { id: 't-a', label: 'ready-token', order: 0, sha256: 'a'.repeat(12), source: 'stored' },
      ],
      settingsUnreadable: { reason: REASON },
    });

    renderTokens();
    await waitForPoolLoaded();

    expect(screen.getByText('ready-token')).toBeTruthy();
    expect(
      await screen.findByText(new RegExp(`切り替えの設定は読めない（消えたのではなく.*${REASON}`)),
    ).toBeTruthy();
    expect(screen.getByLabelText('切り替える条件を選ぶ')).toHaveProperty('value', '');
    expect(screen.getByLabelText('休止の既定を選ぶ（時間）')).toHaveProperty('value', '');
    expect(screen.getByLabelText('休止の既定を選ぶ（分）')).toHaveProperty('value', '');
    expect(screen.getByRole('button', { name: '保存' })).toHaveProperty('disabled', true);
  });

  it('settingsUnreadable も reason も無いとき、理由不明のまま落ちない', async () => {
    // ここだけ生の stubFetch を使う: stubScreen は settings を既定値で埋めてしまい省略できないため
    stubFetch((url) => {
      if (url.includes('/tokens')) return json({ tokens: [] });
      if (url.includes('/journal')) return json({ entries: [] });
      return undefined;
    });

    renderTokens();
    await waitForPoolLoaded();

    expect(await screen.findByText(/切り替えの設定は読めない.*理由不明/)).toBeTruthy();
  });

  // #6633 で配り方が3つ目の欄になった: 元は「両方選んで初めて押せる」。配り方を省くと読めない行が黙って failover で上書きされるので、3つ揃うまで押せない形へ広げた
  it('どれかが欠けていると保存が押せない。配り方・条件・休止の既定の3つを選んで初めて押せる', async () => {
    stubUnreadableScreen({ reason: '理由' });

    renderTokens();
    await waitForPoolLoaded();

    expect(screen.getByLabelText('配り方を選ぶ')).toHaveProperty('value', '');

    fireEvent.change(screen.getByLabelText('切り替える条件を選ぶ'), {
      target: { value: 'off' },
    });
    expect(screen.getByRole('button', { name: '保存' })).toHaveProperty('disabled', true);

    fireEvent.change(screen.getByLabelText('休止の既定を選ぶ（時間）'), {
      target: { value: '1' },
    });
    expect(screen.getByRole('button', { name: '保存' })).toHaveProperty('disabled', true);

    fireEvent.change(screen.getByLabelText('配り方を選ぶ'), { target: { value: 'balanced' } });
    expect(screen.getByRole('button', { name: '保存' })).toHaveProperty('disabled', false);
  });

  it('形に合わない休止の既定は送らず、画面の語で言う（#5903）', async () => {
    const { puts } = stubUnreadableScreen({ reason: '理由' });

    renderTokens();
    await waitForPoolLoaded();

    fireEvent.change(screen.getByLabelText('配り方を選ぶ'), { target: { value: 'failover' } });
    fireEvent.change(screen.getByLabelText('切り替える条件を選ぶ'), { target: { value: 'off' } });
    fireEvent.change(screen.getByLabelText('休止の既定を選ぶ（分）'), { target: { value: '-5' } });
    fireEvent.click(screen.getByRole('button', { name: '保存' }));

    expect(await screen.findByText(/時と分は、0 以上の整数（半角の数字）で入れる/)).toBeTruthy();
    expect(puts).toEqual([]);
  });

  it('3つ選んで保存すると PUT /tokens/policy に3つの欄が送られ、成功後は一覧が取り直されて通常の設定カードに戻る', async () => {
    const { puts } = stubUnreadableScreen({ reason: '理由' });

    renderTokens();
    await waitForPoolLoaded();

    fireEvent.change(screen.getByLabelText('配り方を選ぶ'), { target: { value: 'balanced' } });
    fireEvent.change(screen.getByLabelText('切り替える条件を選ぶ'), {
      target: { value: 'overage_exhausted' },
    });
    fireEvent.change(screen.getByLabelText('休止の既定を選ぶ（時間）'), {
      target: { value: '1' },
    });
    fireEvent.click(screen.getByRole('button', { name: '保存' }));

    expect(await screen.findByLabelText('切り替える条件を変える')).toBeTruthy();
    expect(screen.queryByLabelText('切り替える条件を選ぶ')).toBeNull();
    expect(puts).toEqual([
      { rotateOn: 'overage_exhausted', cooldownMs: 3_600_000, distribution: 'balanced' },
    ]);
  });

  it('保存に失敗したら ErrorNote で理由を出し、下書きは残る', async () => {
    const { failNextUpdate } = stubUnreadableScreen({ reason: '理由' });
    failNextUpdate(500, '読めない現在値は両方揃った patch でしか埋められない');

    renderTokens();
    await waitForPoolLoaded();

    fireEvent.change(screen.getByLabelText('配り方を選ぶ'), { target: { value: 'failover' } });
    fireEvent.change(screen.getByLabelText('切り替える条件を選ぶ'), {
      target: { value: 'off' },
    });
    fireEvent.change(screen.getByLabelText('休止の既定を選ぶ（時間）'), {
      target: { value: '1' },
    });
    fireEvent.click(screen.getByRole('button', { name: '保存' }));

    expect(
      await screen.findByText(/読めない現在値は両方揃った patch でしか埋められない/),
    ).toBeTruthy();
    expect(screen.getByLabelText('切り替える条件を選ぶ')).toHaveProperty('value', 'off');
  });

  it('送信中は「保存」が押せず、前の失敗は送り直した瞬間に消える', async () => {
    const { failNextUpdate } = stubUnreadableScreen({ reason: '理由' });
    failNextUpdate(500, '読めない現在値は両方揃った patch でしか埋められない');

    renderTokens();
    await waitForPoolLoaded();

    fireEvent.change(screen.getByLabelText('配り方を選ぶ'), { target: { value: 'failover' } });
    fireEvent.change(screen.getByLabelText('切り替える条件を選ぶ'), { target: { value: 'off' } });
    fireEvent.change(screen.getByLabelText('休止の既定を選ぶ（時間）'), {
      target: { value: '1' },
    });
    const save = () => screen.getByRole<HTMLButtonElement>('button', { name: '保存' });
    fireEvent.click(save());
    expect(await screen.findByText(/読めない現在値は両方揃った/)).toBeTruthy();
    expect(save().disabled).toBe(false);

    const hold = holdRequests(({ method }) => method === 'PUT');
    fireEvent.click(save());
    expect(screen.queryByText(/読めない現在値は両方揃った/)).toBeNull();
    await waitFor(() => expect(hold.held()).toBe(1));
    expect(save().disabled).toBe(true);
    hold.open();
    expect(await screen.findByText(/読めない現在値は両方揃った/)).toBeTruthy();
  });
});

describe('/tokens 画面 — 使用量からの行き先（issue #2109）', () => {
  it('?tokenId=<id> で飛んでくると、その行が id を持ち、控えめに強調される', async () => {
    stubScreen({
      tokens: [
        { id: 't-a', label: 'row-a', order: 0, sha256: 'a'.repeat(12), source: 'stored' },
        { id: 't-b', label: 'row-b', order: 1, sha256: 'b'.repeat(12), source: 'stored' },
      ],
    });

    renderTokens(['/?tokenId=t-b']);
    await waitForPoolLoaded();
    await screen.findByText('row-b');

    const targetRow = document.getElementById('token-t-b');
    const otherRow = document.getElementById('token-t-a');
    expect(targetRow).not.toBeNull();
    expect(targetRow?.className).toContain('border-primary');
    expect(otherRow?.className).not.toContain('border-primary');
    expect(screen.queryByText(/はいまの一覧に無い/)).toBeNull();
  });

  it('?tokenId=<id> で飛んでくると、その行へ scrollIntoView する', async () => {
    stubScreen({
      tokens: [
        { id: 't-a', label: 'row-a', order: 0, sha256: 'a'.repeat(12), source: 'stored' },
        { id: 't-b', label: 'row-b', order: 1, sha256: 'b'.repeat(12), source: 'stored' },
      ],
    });

    const scrollIntoView = vi.spyOn(Element.prototype, 'scrollIntoView');

    renderTokens(['/?tokenId=t-b']);
    await waitForPoolLoaded();
    await screen.findByText('row-b');

    const targetRow = document.getElementById('token-t-b');
    expect(scrollIntoView.mock.instances).toContain(targetRow);

    scrollIntoView.mockRestore();
  });

  it('プールに無い id で飛んでくると、頭に着地しつつ「いまの一覧に無い」旨を出す', async () => {
    stubScreen({
      tokens: [{ id: 't-a', label: 'row-a', order: 0, sha256: 'a'.repeat(12), source: 'stored' }],
    });

    renderTokens(['/?tokenId=t-removed']);
    await waitForPoolLoaded();

    expect(
      await screen.findByText(/はいまの一覧に無い（外したか、別の実行環境のもの）/),
    ).toBeTruthy();
    expect(screen.getByText('t-removed')).toBeTruthy();
    expect(screen.getByText('row-a')).toBeTruthy();
    expect(document.getElementById('token-t-a')?.className).not.toContain('border-primary');
  });

  it('tokenId を付けずに開くと、これまでどおり何も強調されず注記も出ない', async () => {
    stubScreen({
      tokens: [{ id: 't-a', label: 'row-a', order: 0, sha256: 'a'.repeat(12), source: 'stored' }],
    });

    renderTokens();
    await waitForPoolLoaded();

    expect(screen.queryByText(/はいまの一覧に無い/)).toBeNull();
    expect(document.getElementById('token-t-a')?.className).not.toContain('border-primary');
  });
});

describe('/tokens 画面 — 日誌が書けず保存しなかった 500（#2886）', () => {
  const JOURNAL_MESSAGE = '記録（日誌）が書けなかったので、変更していません';
  const HINT =
    /何も変更していない。もう一度試すか、記録の置き場所（ディスクの空き・書き込み権限）を確かめる/;

  function stubFailingWrites(body: { error: string; code?: string }) {
    const puts: string[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = input instanceof Request ? input : null;
      const url = request?.url ?? (typeof input === 'string' ? input : String(input));
      const method = request?.method ?? init?.method ?? 'GET';
      if (url.includes('/journal')) return json({ entries: [] });
      if (url.includes('/tokens')) {
        if (method === 'PUT') {
          puts.push(url);
          return json(body, 500);
        }
        return json({
          tokens: [
            {
              id: 't-1',
              label: 'existing-token',
              order: 0,
              sha256: 'a'.repeat(12),
              source: 'stored',
            },
          ],
          settings: DEFAULT_SETTINGS,
        });
      }
      return Promise.reject(new TypeError(`Failed to fetch: ${url}`));
    }) as typeof fetch;
    return { puts };
  }

  it('追加: サーバの文言と次にすることが出て、入力したラベルと値は残る', async () => {
    const { puts } = stubFailingWrites({ error: JOURNAL_MESSAGE, code: 'journal_write_failed' });
    renderTokens();
    await waitForPoolLoaded();

    fireEvent.change(screen.getByLabelText('ラベル（人間が読む名前。秘密ではない）'), {
      target: { value: 'new-token' },
    });
    fireEvent.change(screen.getByLabelText('値（claude setup-token の出力）'), {
      target: { value: 'sk-ant-oat01-keep-me' },
    });
    fireEvent.click(screen.getByRole('button', { name: '追加' }));

    expect(await screen.findByText(JOURNAL_MESSAGE)).toBeTruthy();
    expect(screen.getByText(HINT)).toBeTruthy();
    expect(puts).toHaveLength(1);
    expect(screen.getByLabelText('ラベル（人間が読む名前。秘密ではない）')).toHaveProperty(
      'value',
      'new-token',
    );
    expect(screen.getByLabelText('値（claude setup-token の出力）')).toHaveProperty(
      'value',
      'sk-ant-oat01-keep-me',
    );
  });

  it('追加: 送信中は「追加」が押せず、前の失敗は送り直した瞬間に消え、終わればまた出る', async () => {
    stubFailingWrites({ error: JOURNAL_MESSAGE, code: 'journal_write_failed' });
    renderTokens();
    await waitForPoolLoaded();

    fireEvent.change(screen.getByLabelText('ラベル（人間が読む名前。秘密ではない）'), {
      target: { value: 'new-token' },
    });
    fireEvent.change(screen.getByLabelText('値（claude setup-token の出力）'), {
      target: { value: 'sk-ant-oat01-keep-me' },
    });
    const add = () => screen.getByRole<HTMLButtonElement>('button', { name: '追加' });
    fireEvent.click(add());
    expect(await screen.findByText(JOURNAL_MESSAGE)).toBeTruthy();
    expect(add().disabled).toBe(false);

    const hold = holdRequests(({ method }) => method === 'PUT');
    fireEvent.click(add());
    expect(screen.queryByText(JOURNAL_MESSAGE)).toBeNull();
    await waitFor(() => expect(hold.held()).toBe(1));
    expect(add().disabled).toBe(true);
    hold.open();
    expect(await screen.findByText(JOURNAL_MESSAGE)).toBeTruthy();
    expect(add().disabled).toBe(false);
  });

  it('有効化・無効化: 行のそばに同じ文言と次にすることが出る', async () => {
    stubFailingWrites({ error: JOURNAL_MESSAGE, code: 'journal_write_failed' });
    renderTokens();
    await waitForPoolLoaded();

    fireEvent.click(screen.getByRole('button', { name: 'existing-token を無効化する' }));

    expect(await screen.findByText(JOURNAL_MESSAGE)).toBeTruthy();
    expect(screen.getByText(HINT)).toBeTruthy();
  });

  it('切り替える条件・休止の既定: 同じ文言と次にすることが出て、変えた入力は残る', async () => {
    stubFailingWrites({ error: JOURNAL_MESSAGE, code: 'journal_write_failed' });
    renderTokens();
    await waitForPoolLoaded();

    fireEvent.change(screen.getByLabelText('切り替える条件を変える'), { target: { value: 'off' } });
    fireEvent.click(screen.getByRole('button', { name: '保存' }));

    expect(await screen.findByText(JOURNAL_MESSAGE)).toBeTruthy();
    expect(screen.getByText(HINT)).toBeTruthy();
    expect(screen.getByLabelText('切り替える条件を変える')).toHaveProperty('value', 'off');
  });

  it('code の無い失敗（保存そのものの失敗）は、サーバの文言だけで、日誌の案内は出さない', async () => {
    stubFailingWrites({ error: 'トークンのプールを保存できなかった' });
    renderTokens();
    await waitForPoolLoaded();

    fireEvent.click(screen.getByRole('button', { name: 'existing-token を無効化する' }));

    expect(await screen.findByText('トークンのプールを保存できなかった')).toBeTruthy();
    expect(screen.queryByText(HINT)).toBeNull();
  });
});

describe('/tokens 画面 — どの担当がその鍵で動いているか（#6646）', () => {
  const ROWS = [
    { id: 't-a', label: 'alice', order: 0, sha256: 'a'.repeat(12), source: 'stored' },
    { id: 't-b', label: 'bob', order: 1, sha256: 'b'.repeat(12), source: 'stored' },
  ];

  function rowOf(label: string): HTMLElement {
    const row = screen.getByText(label).closest('li');
    if (row === null) throw new Error(`行が無い: ${label}`);
    return row;
  }

  it('現役の印の横に「〇〇で使用中」を担当ごとに出す（委譲は地図と同じ頭8文字）', async () => {
    stubScreen({
      tokens: ROWS,
      activeFields: {
        active: { tokenId: 't-a', generation: 1, rotatedAt: '2026-11-09T00:00:00.000Z' },
        usedBy: [
          { tokenId: 't-a', kind: 'manager', managerId: 'mgr-01ad099a-3525' },
          { tokenId: 't-b', kind: 'clone' },
          { tokenId: 't-b', kind: 'manager', managerId: 'mgr-b4d06dc6-8f45' },
        ],
      },
    });

    renderTokens();
    await waitForPoolLoaded();
    await screen.findByText('alice');

    expect(within(rowOf('alice')).getByText('現役')).toBeTruthy();
    expect(within(rowOf('alice')).getByText('mgr-01ad で使用中')).toBeTruthy();
    expect(within(rowOf('bob')).getByText('クローンで使用中')).toBeTruthy();
    expect(within(rowOf('bob')).getByText('mgr-b4d0 で使用中')).toBeTruthy();
    expect(within(rowOf('alice')).queryByText('クローンで使用中')).toBeNull();
  });

  it('usedBy の欄が無い（古いデーモン・数えられない）ときは何も出さない', async () => {
    stubScreen({ tokens: ROWS });

    renderTokens();
    await waitForPoolLoaded();
    await screen.findByText('alice');

    expect(screen.queryByText(/で使用中/)).toBeNull();
  });
});

describe('/tokens 画面 — 週の枠のリセット（#6651）', () => {
  it('控えた行は「毎週 何曜 何時（時間帯）」と次の回を、推測だと断って出す', async () => {
    stubScreen({
      tokens: [
        {
          id: 't-a',
          label: 'alice',
          order: 0,
          sha256: 'a'.repeat(12),
          source: 'stored',
          // JST 11/11（水）22:00
          weeklyReset: {
            at: Date.parse('2026-11-11T13:00:00.000Z'),
            zone: 'Asia/Tokyo',
            observedAt: '2026-11-09T12:00:00.000Z',
          },
        },
        { id: 't-b', label: 'bob', order: 1, sha256: 'b'.repeat(12), source: 'stored' },
      ],
    });

    renderTokens();
    await waitForPoolLoaded();
    await screen.findByText('alice');

    const alice = screen.getByText('alice').closest('li') as HTMLElement;
    expect(within(alice).getByText('週の枠のリセット')).toBeTruthy();
    expect(
      within(alice).getByText(/毎週 水曜 22:00（Asia\/Tokyo）。次は .*上限の文言から読んだ推測/),
    ).toBeTruthy();
    // 控えていない行には出さない（既定の曜日で埋めない）
    const bob = screen.getByText('bob').closest('li') as HTMLElement;
    expect(within(bob).queryByText('週の枠のリセット')).toBeNull();
  });
});

describe('/tokens 画面 — 系列だけの冷却（#6973）', () => {
  it('系列だけ冷えた鍵は「休止中」と言わず、系列と明けを別の行に出し、一覧の本数も鍵まるごとと分けて数える', async () => {
    const future = Date.now() + 3 * 24 * 60 * 60 * 1000;
    stubScreen({
      tokens: [
        { id: 't-ready', label: 'ready-token', order: 0, sha256: 'a'.repeat(12), source: 'stored' },
        {
          id: 't-fable',
          label: 'fable-token',
          order: 1,
          sha256: 'b'.repeat(12),
          source: 'stored',
          modelCooldowns: {
            fable: {
              until: future,
              rejectedAt: '2026-12-15T00:00:00.000Z',
              reason: "You've hit your Fable limit",
              recovery: 'time',
            },
          },
        },
        {
          id: 't-whole',
          label: 'whole-token',
          order: 2,
          sha256: 'c'.repeat(12),
          source: 'stored',
          cooldownUntil: Date.now() + 60 * 60 * 1000,
        },
      ],
    });

    renderTokens();
    await waitForPoolLoaded();

    const row = screen.getByText('fable-token').closest('li') as HTMLElement;
    expect(within(row).getByText('一部の系列だけ休止中（fable）')).toBeTruthy();
    expect(within(row).queryByText('休止中')).toBeNull();
    expect(within(row).getByText('系列 fable の休止')).toBeTruthy();
    expect(within(row).getByText("You've hit your Fable limit")).toBeTruthy();
    expect(screen.getByTestId('pool-counts').textContent).toBe(
      '使える 1 本 / 系列だけ止まっている 1 本（fable 1） / 冷却中（鍵まるごと） 1 本',
    );
  });
});

describe('/tokens 画面 — いま試す', () => {
  function stubTry(reply: { status: number; body: unknown }) {
    const posts: string[] = [];
    const rows = [
      { id: 't-a', label: 'token-a', order: 0, sha256: 'a'.repeat(12), source: 'stored' as const },
      {
        id: 't-d',
        label: 'token-d',
        order: 1,
        sha256: 'd'.repeat(12),
        source: 'stored' as const,
        disabledAt: '2026-08-01T00:00:00.000Z',
      },
    ];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = input instanceof Request ? input : null;
      const url = request?.url ?? String(input);
      const method = request?.method ?? init?.method ?? 'GET';
      if (url.includes('/journal')) return json({ entries: [] });
      if (method === 'POST' && url.includes('/try')) {
        posts.push(new URL(url).pathname);
        return json(reply.body, reply.status);
      }
      return json({ tokens: rows, settings: DEFAULT_SETTINGS });
    }) as typeof fetch;
    return { posts };
  }

  it('押すと POST /tokens/:id/try を撃ち、通ったことを出す', async () => {
    const { posts } = stubTry({
      status: 200,
      body: { result: 'passed', cooldownCleared: true, note: 'x' },
    });
    renderTokens();
    await waitForPoolLoaded();

    fireEvent.click(screen.getByRole('button', { name: 'token-a をいま試す' }));

    expect(await screen.findByText('通りました。冷却を解きました。')).toBeTruthy();
    expect(posts).toEqual(['/tokens/t-a/try']);
  });

  it('拒否されたら理由と、冷却がそのままであることを出す', async () => {
    stubTry({
      status: 200,
      body: { result: 'rejected', reason: '枠が尽きている', cooldownKept: true, note: 'x' },
    });
    renderTokens();
    await waitForPoolLoaded();

    fireEvent.click(screen.getByRole('button', { name: 'token-a をいま試す' }));

    expect(
      await screen.findByText('拒否されました: 枠が尽きている。冷却はそのままです。'),
    ).toBeTruthy();
  });

  it('models が在れば、系列ごとの結果を出す（fable は上限・冷却を記録、opus は通った・冷却を解いた）', async () => {
    stubTry({
      status: 200,
      body: {
        result: 'passed',
        cooldownCleared: true,
        note: 'x',
        models: [
          {
            family: 'fable',
            model: 'claude-fable-5',
            kind: 'rejected',
            reason: "You've hit your Fable limit",
            cooldownKept: true,
          },
          { family: 'opus', model: 'claude-opus-4-8', kind: 'passed', cooldownCleared: true },
        ],
      },
    });
    renderTokens();
    await waitForPoolLoaded();

    fireEvent.click(screen.getByRole('button', { name: 'token-a をいま試す' }));

    expect(
      await screen.findByText(
        /fable: 上限（You've hit your Fable limit）・冷却を記録／opus: 通った・冷却を解いた/,
      ),
    ).toBeTruthy();
  });

  it('間隔内（429）は、あと何秒かを出す', async () => {
    stubTry({
      status: 429,
      body: { error: 'x', result: 'too_soon', retryAfterSeconds: 200 },
    });
    renderTokens();
    await waitForPoolLoaded();

    fireEvent.click(screen.getByRole('button', { name: 'token-a をいま試す' }));

    expect(await screen.findByText(/あと 200 秒で試せます/)).toBeTruthy();
  });

  it('無効化した行では押せない。注記（使われている系列の枠だけ）が見える', async () => {
    stubTry({ status: 200, body: { result: 'passed', note: 'x' } });
    renderTokens();
    await waitForPoolLoaded();

    expect(
      (screen.getByRole('button', { name: 'token-d をいま試す' }) as HTMLButtonElement).disabled,
    ).toBe(true);
    expect(
      (screen.getByRole('button', { name: 'token-a をいま試す' }) as HTMLButtonElement).disabled,
    ).toBe(false);
    expect(
      screen.getByText(
        /確かめられるのは、使われている系列（クローンのモデルと、名乗った manager・作業者のモデル）の枠だけです/,
      ),
    ).toBeTruthy();
  });
});
