// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';

import type { ManagerStatus } from '@alteroid/logic';

import { refusalFailureNote, terminalFailureNote } from './manager-failure-note';

afterEach(() => {
  cleanup();
});

function renderNote(status: ManagerStatus) {
  render(<div>{terminalFailureNote(status)}</div>);
}

describe('terminalFailureNote', () => {
  it('failed / lost は「依頼者が望まない終わり方」の終端の言葉になる', () => {
    for (const status of ['failed', 'lost'] as const) {
      cleanup();
      renderNote(status);
      expect(screen.getByText('このマネージャーはもう終わっている')).toBeTruthy();
      expect(screen.getByText(/依頼者が望まない終わり方で既に終端している/)).toBeTruthy();
      expect(
        screen.getByText(/続けたいなら話しかけて resume を試みるしかなく、届く保証は無い/),
      ).toBeTruthy();
      expect(screen.queryByText(/自動では続かない/)).toBeNull();
      expect(screen.queryByText(/セッションは生きているので/)).toBeNull();
    }
  });

  it('stopped は「人間・クローンが明示的に停止させた」終端の言葉になる', () => {
    renderNote('stopped');
    expect(screen.getByText('このマネージャーはもう終わっている')).toBeTruthy();
    expect(
      screen.getByText(/人間・クローンが明示的に停止させ、確かめたうえで既に終端している/),
    ).toBeTruthy();
    expect(
      screen.getByText(/続けたいなら話しかけて resume を試みるしかなく、届く保証は無い/),
    ).toBeTruthy();
    expect(screen.queryByText(/原因の有無にかかわらず/)).toBeNull();
    expect(screen.queryByText(/セッションは生きているので/)).toBeNull();
  });

  it('生きている3値（running / waiting_human / done）は null——呼び出し側が自分の文言を書く', () => {
    for (const status of ['running', 'waiting_human', 'done'] as const) {
      expect(terminalFailureNote(status)).toBeNull();
    }
  });
});

describe('refusalFailureNote（安全分類器に止められた回。#7062）', () => {
  const REFUSED = {
    code: 'success',
    via: 'result_is_error',
    at: '2026-12-31T00:00:00.000Z',
    refusal: { category: 'reasoning_extraction' },
  };

  it('生きている3値: 「話しかけて続きを頼まない」「停止してから後継を立てる」を言い、「生きているので続く」は言わない', () => {
    for (const status of ['running', 'waiting_human', 'done'] as const) {
      cleanup();
      render(<div>{refusalFailureNote(REFUSED, status)}</div>);
      expect(
        screen.getByText('このターンは安全分類器（safeguards: reasoning_extraction）に止められた'),
      ).toBeTruthy();
      expect(screen.getByText('話しかけて続きを頼まないこと')).toBeTruthy();
      expect(
        screen.getByText(
          /このマネージャーを停止してから、この委譲を前任（supersedes）として後継を立てる/,
        ),
      ).toBeTruthy();
      expect(screen.queryByText(/生きているので/)).toBeNull();
    }
  });

  it('終端した3値: 停止は求めず、後継を立てるとだけ言う', () => {
    for (const status of ['stopped', 'failed', 'lost'] as const) {
      cleanup();
      render(<div>{refusalFailureNote(REFUSED, status)}</div>);
      expect(screen.getByText(/この委譲を前任（supersedes）として後継を立てる/)).toBeTruthy();
      expect(screen.queryByText(/停止してから/)).toBeNull();
    }
  });

  it('category が無ければ「不明」と書く', () => {
    render(<div>{refusalFailureNote({ ...REFUSED, refusal: { category: null } }, 'done')}</div>);
    expect(screen.getByText('このターンは安全分類器（safeguards: 不明）に止められた')).toBeTruthy();
  });

  it('refusal が無い失敗・失敗が無い回は null（呼び出し側が今までの文を出す）', () => {
    expect(
      refusalFailureNote({ code: 'billing_error', via: 'assistant_error', at: REFUSED.at }, 'done'),
    ).toBeNull();
    expect(refusalFailureNote(undefined, 'done')).toBeNull();
  });
});
