// @vitest-environment jsdom
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { createMemoryRouter, RouterProvider } from 'react-router';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { JournalFeedProvider } from '@alteroid/swr';

import { json, Providers, storeTestBaseUrl } from '~/test-support';

import Journal from './journal';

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

const DAYS = { metrics: 30, system_events: 30, tool_use: 90 };

const lastRun = (over: Record<string, unknown> = {}) => ({
  mode: 'dry',
  at: '2026-12-12T20:00:00.000Z',
  skipped: false,
  target: { count: 120, capped: true },
  remaining: { count: 120, capped: true },
  oldestAt: null,
  deleted: 0,
  complete: false,
  stoppedBy: null,
  error: null,
  ...over,
});

const READOUT = {
  config: { mode: 'dry', days: DAYS, at: '05:00', maxRows: 500000 },
  classes: [
    { class: 'metrics', lastRun: lastRun(), deletedThroughAt: null },
    { class: 'system_events', lastRun: lastRun(), deletedThroughAt: null },
    { class: 'tool_use', lastRun: lastRun(), deletedThroughAt: null },
  ],
  lastRunAt: '2026-12-12T20:00:00.000Z',
  nextRunAt: '2026-12-13T20:00:00.000Z',
  truncated: false,
};

function stub(retention: () => Response | Promise<Response>): void {
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const path = new URL(url).pathname;
    if (path === '/journal') return json({ entries: [], next: null });
    if (path === '/journal/retention') return retention();
    return Promise.reject(new TypeError(`Failed to fetch: ${url}`));
  }) as typeof fetch;
}

function renderPage() {
  const router = createMemoryRouter([{ path: '/', Component: Journal }], {
    initialEntries: ['/'],
  });
  render(
    <Providers>
      <JournalFeedProvider value={{ status: 'live', recent: [] }}>
        <RouterProvider router={router} />
      </JournalFeedProvider>
    </Providers>,
  );
}

describe('日誌の画面の保持期間の帯', () => {
  it('dry: 数えるだけ・区分ごとの日数・最後の走行を1本の帯で言う', async () => {
    stub(() => json(READOUT));
    renderPage();
    const band = await screen.findByRole('note', { name: '日誌の保持期間' });
    expect(band.textContent).toContain('保持: dry（数えるだけ。何も消していない）');
    expect(band.textContent).toContain('計測 30日・器の自己診断 30日・道具の使用 90日');
    expect(band.textContent).toContain('最後の走行 2026-12-12T20:00:00.000Z');
    expect(band.textContent).not.toContain('以前を消した');
  });

  it('on で消した後: 区分ごとの「ここまで消した」時刻を言う', async () => {
    stub(() =>
      json({
        ...READOUT,
        config: { ...READOUT.config, mode: 'on' },
        classes: [
          {
            class: 'tool_use',
            lastRun: lastRun({ mode: 'on', deleted: 5 }),
            deletedThroughAt: '2026-09-01T00:00:00.000Z',
          },
        ],
      }),
    );
    renderPage();
    const band = await screen.findByRole('note', { name: '日誌の保持期間' });
    expect(band.textContent).toContain('保持: 消す');
    expect(band.textContent).toContain('道具の使用は 2026-09-01T00:00:00.000Z 以前を消した');
  });

  it('取得に失敗したら、帯で失敗を言う（設定が無いとは読ませない）', async () => {
    stub(() => json({ error: 'internal' }, 500));
    renderPage();
    const failure = await screen.findByRole('alert');
    expect(failure.textContent).toContain('日誌の保持期間を読み込めませんでした');
    expect(screen.queryByRole('note', { name: '日誌の保持期間' })).toBeNull();
    // 日誌の本体の表示は止めない
    await waitFor(() =>
      expect(screen.getByText('この条件では何も記録されていない。')).toBeTruthy(),
    );
  });
});
