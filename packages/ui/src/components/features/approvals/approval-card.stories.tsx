import type { Meta, StoryObj } from '@storybook/react-vite';
import { useState } from 'react';

import { ApprovalCard } from './approval-card';

const meta = {
  title: 'Features/Approvals/ApprovalCard',
  component: ApprovalCard,
  parameters: { layout: 'padded' },
  tags: ['autodocs'],
  decorators: [
    (Story) => (
      <div className="max-w-2xl">
        <Story />
      </div>
    ),
  ],
} satisfies Meta<typeof ApprovalCard>;

export default meta;
type Story = StoryObj<typeof meta>;

const base = {
  createdAt: '2026-09-29T20:06:00Z',
  jobLink: (
    <>
      {'job '}
      <a href="#" className="hover:underline">
        mgr-2b8e1c04
      </a>
    </>
  ),
  question: '本番の DB へ **migrate** を当ててよいか。',
  context:
    '`usage_daily_key_idx` を作り直す。当てているあいだ `/usage` が数秒遅くなる。\n\n- 戻すときは `down` を当てる\n- 夜の release/prod（UTC 19:17）より前に当てたい',
};

function Unanswered() {
  const [draft, setDraft] = useState('');
  const [sent, setSent] = useState<string | null>(null);
  return (
    <>
      <ApprovalCard
        {...base}
        state="unanswered"
        draft={draft}
        onDraftChange={setDraft}
        onSubmit={(text) => setSent(text)}
      />
      {sent !== null && <p className="mt-2 text-xs text-muted-foreground">送った: {sent}</p>}
    </>
  );
}

export const Default: Story = {
  args: { ...base, state: 'unanswered' },
  render: () => <Unanswered />,
};

export const PermissionRequest: Story = {
  args: {
    ...base,
    state: 'unanswered',
    question: '`git push` を許可リストに入れてよいか。',
    allowAnswer: '許可します',
    allowRecordsPermission: 'records',
    onSubmit: () => undefined,
  },
};

export const PermissionRequestAsOperator: Story = {
  args: {
    ...base,
    state: 'unanswered',
    question: '`git push` を許可リストに入れてよいか。',
    allowAnswer: '許可します',
    allowRecordsPermission: 'not-recorded-operator',
    onSubmit: () => undefined,
  },
};

export const Answered: Story = {
  args: {
    ...base,
    state: 'answered',
    answer: 'はい、進めてよい\n夜の release より前なら問題ない',
    answeredVia: 'Web UI（持ち主）',
  },
};

export const Withdrawn: Story = {
  args: {
    ...base,
    state: 'withdrawn',
    withdrawnReason: '別の手順で索引を作り直せたので、migrate は要らなくなった',
  },
};

export const CustomTime: Story = {
  args: {
    ...base,
    state: 'unanswered',
    time: (
      <>
        <span>2026/09/30 05:06</span>
        <span>(42 分前)</span>
      </>
    ),
  },
};

export const WithErrorAndTrailing: Story = {
  args: {
    ...base,
    state: 'unanswered',
    error: <p className="text-sm text-destructive">送れなかった: 通信に失敗した</p>,
    trailing: (
      <div className="mt-3 border-t border-border pt-3 text-[11px] text-muted-foreground">
        この確認が上がった会話（画面が差し込む）
      </div>
    ),
  },
};

export const WithAttachments: Story = {
  args: {
    ...base,
    state: 'unanswered',
    // 添付の表示は呼ぶ側が作る（apps/web は MessageAttachments）。見本では名前だけの札で代える
    attachments: (
      <ul aria-label="添付" className="flex flex-wrap gap-2 text-xs">
        <li className="rounded-md border border-border px-3 py-2">migration-plan.pdf</li>
        <li className="rounded-md border border-border px-3 py-2">before-after.png</li>
      </ul>
    ),
    onSubmit: () => undefined,
  },
};

export const WithQuestions: Story = {
  args: {
    ...base,
    state: 'unanswered',
    questions: [
      {
        id: 'deploy',
        prompt: 'デプロイ先',
        options: [
          { id: 'railway', label: 'Railway', description: '今の本番と同じ', recommended: true },
          { id: 'fly', label: 'Fly.io' },
        ],
      },
      {
        id: 'notify',
        prompt: '通知先',
        multiple: true,
        options: [
          { id: 'slack', label: 'Slack' },
          { id: 'mail', label: 'メール' },
        ],
      },
    ],
    questionsSummary: '設問 2 件（うち複数選択 1）（選択肢つき）',
    onSubmitQuestions: () => undefined,
  },
};
