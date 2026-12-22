// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';

import { ChatQueueStatus } from './chat-queue-status';

afterEach(cleanup);

describe('ChatQueueStatus', () => {
  it('渡された1行をそのまま出す', () => {
    render(<ChatQueueStatus line="前に 2 件 · いま処理中: 定期の仕事（1分23秒）" />);
    expect(screen.getByTestId('chat-queue-status').textContent).toBe(
      '前に 2 件 · いま処理中: 定期の仕事（1分23秒）',
    );
  });

  it('null なら何も描かない', () => {
    render(<ChatQueueStatus line={null} />);
    expect(screen.queryByTestId('chat-queue-status')).toBeNull();
  });
});
