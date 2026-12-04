// @vitest-environment jsdom
// 承認待ちの添付（ask_human の attachments）が、承認待ちの画面に会話の添付と同じ部品で出ること
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { createMemoryRouter, RouterProvider } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { PendingApproval } from '@alteroid/logic';
import { json, Providers, storeTestBaseUrl } from '~/test-support';

import Approvals from './approvals';

function approval(over: Partial<PendingApproval> = {}): PendingApproval {
  return {
    id: 'a-1',
    createdAt: '2026-12-04T10:00:00.000Z',
    updatedAt: '2026-12-04T10:00:00.000Z',
    question: 'この画面でよいか',
    ...over,
  };
}

const IMAGE = {
  id: 'att-image',
  name: 'screenshot.png',
  mediaType: 'image/png',
  size: 3,
  sha256: 'x',
};
const FILE = {
  id: 'att-file',
  name: 'report.pdf',
  mediaType: 'application/pdf',
  size: 3,
  sha256: 'y',
};

function stub(approvals: PendingApproval[]) {
  const fetchedAttachments: string[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = new URL(
      typeof input === 'string' ? input : input instanceof URL ? input.href : input.url,
    );
    if (url.pathname === '/health') {
      return json({
        ok: true,
        pid: 1,
        operator: true,
        storage: '/tmp/alteroid',
        auth: { enabled: false, providers: [] },
      });
    }
    if (url.pathname === '/approvals') return json({ approvals });
    const attachment = /^\/attachments\/([^/]+)$/.exec(url.pathname);
    if (attachment) {
      fetchedAttachments.push(decodeURIComponent(attachment[1]!));
      return new Response(new Uint8Array([1, 2, 3]));
    }
    return Promise.reject(new TypeError(`Failed to fetch: ${url.href}`));
  }) as typeof fetch;
  return fetchedAttachments;
}

function renderPage() {
  const router = createMemoryRouter([{ path: '/approvals', Component: Approvals }], {
    initialEntries: ['/approvals'],
  });
  render(
    <Providers>
      <RouterProvider router={router} />
    </Providers>,
  );
}

let originalFetch: typeof fetch;
let originalCreate: typeof URL.createObjectURL | undefined;
let originalRevoke: typeof URL.revokeObjectURL | undefined;
beforeEach(() => {
  originalFetch = globalThis.fetch;
  originalCreate = URL.createObjectURL;
  originalRevoke = URL.revokeObjectURL;
  localStorage.clear();
  sessionStorage.clear();
  storeTestBaseUrl();
  URL.createObjectURL = vi.fn(() => 'blob:test-url') as unknown as typeof URL.createObjectURL;
  URL.revokeObjectURL = vi.fn() as unknown as typeof URL.revokeObjectURL;
});
afterEach(() => {
  cleanup();
  globalThis.fetch = originalFetch;
  URL.createObjectURL = originalCreate as typeof URL.createObjectURL;
  URL.revokeObjectURL = originalRevoke as typeof URL.revokeObjectURL;
});

describe('承認待ちの画面の添付', () => {
  it('画像の添付は、取り出した中身を img として、その場に出す', async () => {
    const fetched = stub([approval({ attachments: [IMAGE] })]);
    renderPage();

    const image = await screen.findByAltText('screenshot.png');
    expect(image.tagName).toBe('IMG');
    expect(image.getAttribute('src')).toBe('blob:test-url');
    expect(fetched).toEqual(['att-image']);
  });

  it('画像でない添付は、ダウンロードのボタンで出す（開く前は取り出さない）', async () => {
    const fetched = stub([approval({ attachments: [FILE] })]);
    renderPage();

    expect(await screen.findByRole('button', { name: 'report.pdf をダウンロード' })).toBeTruthy();
    expect(screen.getByText('application/pdf / 3 B')).toBeTruthy();
    expect(screen.queryByRole('img')).toBeNull();
    expect(fetched).toEqual([]);
  });

  it('画像とファイルが混ざっても、それぞれの出し方で出る', async () => {
    stub([approval({ attachments: [IMAGE, FILE] })]);
    renderPage();

    expect(await screen.findByAltText('screenshot.png')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'report.pdf をダウンロード' })).toBeTruthy();
  });

  it('添付が無ければ何も出ない（添付の一覧も、取り出しの通信も無い）', async () => {
    const fetched = stub([approval()]);
    renderPage();

    await screen.findByText('この画面でよいか');
    await waitFor(() => expect(screen.getByRole('button', { name: '回答する' })).toBeTruthy());
    expect(screen.queryByRole('list', { name: '添付' })).toBeNull();
    expect(screen.queryByRole('img')).toBeNull();
    expect(fetched).toEqual([]);
  });

  it('添付が空の配列でも何も出ない', async () => {
    stub([approval({ attachments: [] })]);
    renderPage();

    await screen.findByText('この画面でよいか');
    expect(screen.queryByRole('list', { name: '添付' })).toBeNull();
  });
});
