// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react';
import { createMemoryRouter, RouterProvider } from 'react-router';
import { afterEach, describe, expect, it } from 'vitest';

import type { ManagerSummary } from '@alteroid/logic';
import { Providers } from '~/test-support';

import { ManagerModelStatusLine } from './manager-model-status';
import { ManagerStatusCard } from './manager-status-card';

const BASE: ManagerSummary = {
  managerId: 'mgr-1',
  status: 'running',
  live: true,
  cwd: '/work/project',
  request: 'PR を出して',
  startedAt: '2026-08-16T03:00:00.000Z',
  updatedAt: '2026-08-16T03:15:00.000Z',
  waiting: [],
};

afterEach(cleanup);

function renderCard(manager: ManagerSummary) {
  const router = createMemoryRouter(
    [
      {
        path: '/',
        Component: () => <ManagerStatusCard manager={manager} id={manager.managerId} />,
      },
    ],
    { initialEntries: ['/'] },
  );
  render(
    <Providers>
      <RouterProvider router={router} />
    </Providers>,
  );
}

describe('マネージャーの指定と実際のモデル', () => {
  it('作業者層に指定が無ければ「取れない」ではなく「指定なし（マネージャーのモデルを継ぐ）」と読ませる', () => {
    renderCard({
      ...BASE,
      modelStatus: {
        manager: { requested: 'claude-opus-5-5', origin: 'runner', mismatch: false },
        worker: { origin: 'runner', inheritsManager: true, mismatch: false },
      },
    });
    const worker = screen.getByTestId('model-status-作業者');
    expect(worker.textContent).toContain('指定なし（マネージャーのモデルを継ぐ）');
    expect(worker.textContent).not.toContain('取れない');
  });

  it('一致しているときは指定と実際を並べ、食い違いの札を出さない', async () => {
    renderCard({
      ...BASE,
      modelStatus: {
        manager: {
          requested: 'claude-opus-5-5',
          origin: 'setting',
          reported: 'claude-opus-5-5',
          mismatch: false,
        },
        worker: {
          requested: 'sonnet',
          origin: 'runner',
          reportedNote: '作業者の実際の id は取れない',
          mismatch: false,
        },
      },
    });

    expect(await screen.findByText(/指定: claude-opus-5-5/)).toBeTruthy();
    expect(screen.getByText(/実際（SDK の報告）: claude-opus-5-5/)).toBeTruthy();
    expect(screen.queryByText(/食い違っている/)).toBeNull();
  });

  it('食い違いは札で見せる', async () => {
    renderCard({
      ...BASE,
      modelStatus: {
        manager: {
          requested: 'claude-opus-5-5',
          origin: 'setting',
          reported: 'claude-opus-5-6',
          mismatch: true,
        },
        worker: { requested: 'sonnet', origin: 'runner', mismatch: false },
      },
    });

    expect(await screen.findByText('⚠ 指定と実際が食い違っている')).toBeTruthy();
    expect(screen.getByText(/実際（SDK の報告）: claude-opus-5-6/)).toBeTruthy();
  });

  it('実際の id が取れないときは値を作らず理由を出す', async () => {
    renderCard({
      ...BASE,
      modelStatus: {
        manager: { requested: 'opus', origin: 'runner', mismatch: false },
        worker: {
          requested: 'sonnet',
          origin: 'runner',
          reportedNote: 'SDK は作業者のモデルを報告しない',
          mismatch: false,
        },
      },
    });

    expect(
      await screen.findByText(/実際: 分からない（SDK は作業者のモデルを報告しない）/),
    ).toBeTruthy();
    expect(screen.queryByText(/食い違っている/)).toBeNull();
  });

  it('modelStatus が無い委譲には何も足さない', async () => {
    renderCard(BASE);
    expect(await screen.findByText('作業者')).toBeTruthy();
    expect(screen.queryByText('モデルの指定と実際')).toBeNull();
  });

  it('一覧の1行は食い違いの札と、指定・実際を出す', () => {
    render(
      <ManagerModelStatusLine
        manager={{
          ...BASE,
          modelStatus: {
            manager: {
              requested: 'claude-opus-5-5',
              origin: 'setting',
              reported: 'claude-opus-5-6',
              mismatch: true,
            },
            worker: { origin: 'runner', mismatch: false },
          },
        }}
      />,
    );
    expect(screen.getByText('⚠ 食い違い')).toBeTruthy();
    expect(screen.getByText(/指定 claude-opus-5-5 \/ 実際 claude-opus-5-6/)).toBeTruthy();
  });
});
