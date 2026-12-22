import type { Meta, StoryObj } from '@storybook/react-vite';

import { ChatQueueStatus } from './chat-queue-status';

const meta = {
  title: 'Features/Chat/ChatQueueStatus',
  component: ChatQueueStatus,
} satisfies Meta<typeof ChatQueueStatus>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Waiting: Story = {
  args: { line: '前に 2 件 · いま処理中: 定期の仕事（1分23秒）' },
};

export const Unavailable: Story = { args: { line: null } };
