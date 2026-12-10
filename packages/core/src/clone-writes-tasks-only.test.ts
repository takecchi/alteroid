import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

import { createClone } from './clone.js';
import { readCloneToolsSource } from './clone-tools-sources.test-support.js';
import {
  fakeScriptedSdk,
  fakeSdk,
  waitFor,
  waitForTerminal,
  wireEvents,
} from './clone-test-harness.js';
import type { ScriptedStep } from './clone-test-harness.js';
import { createLocalRunner } from './runner-local.js';
import { createRunnerRegistry } from './runner-protocol.js';
import { renderMemoryDocuments } from './memory.js';
import type { InboxEvent } from './schema.js';
import { buildCloneSystemPrompt } from './prompt.js';
import { createMemoryStores } from './testing.js';

// #5923（台帳の撤去の段2a）: クローンは台帳（CommitmentStore）へ書かない。人間の発言は同じ id の Task だけを開き、回答は何も開かない。

const say = (text: string): ScriptedStep[] => [
  { delta: text },
  { assistant: [{ type: 'text', text }] },
];

function boot(script: () => ScriptedStep[] = () => say('受けた')) {
  const stores = createMemoryStores();
  const { fn } = fakeScriptedSdk(() => script());
  const clone = createClone({
    stores,
    queryFn: fn,
    env: {},
    inboxSettleMs: 0,
    reportSettleMs: 0,
    runners: createRunnerRegistry([
      createLocalRunner({ workspacePath: '/work', queryFn: fakeSdk().fn, env: {} }),
    ]),
  });
  const { events } = wireEvents(clone, 'conv-1');
  return { clone, stores, events };
}

function human(id: string, text: string): InboxEvent {
  return {
    type: 'human_message',
    id,
    at: new Date().toISOString(),
    text,
    conversationId: 'conv-1',
  };
}

describe('クローンは Task だけに書く', () => {
  it('人間の発言は同じ id の Task を開く', async () => {
    const s = boot();
    s.clone.post(human('evt-a', '調べてほしい'));
    await waitFor(async () => (await s.stores.tasks.get('evt-a')) !== null, 'Task が積まれる');
    await waitForTerminal(s.events);

    expect((await s.stores.tasks.get('evt-a'))?.origin).toBe('human');
    await s.clone.stop();
  });

  it('日誌に「台帳に開いた」という記録を残さない', async () => {
    const s = boot();
    s.clone.post(human('evt-b', '調べてほしい'));
    await waitFor(async () => (await s.stores.tasks.get('evt-b')) !== null, 'Task');
    await waitForTerminal(s.events);

    const rows = await s.stores.journal.list({});
    expect(JSON.stringify(rows)).not.toContain('台帳に開いた');
    await s.clone.stop();
  });

  it('回答（human_answer）は Task に何も開かない', async () => {
    const s = boot(() => say('承認の回答を受けた'));
    s.clone.post({
      type: 'human_answer',
      id: 'ans-1',
      at: new Date().toISOString(),
      approvalId: 'appr-1',
      answer: '進めてよい',
      conversationId: 'conv-1',
    });
    await waitForTerminal(s.events);

    expect((await s.stores.tasks.list({ includeClosed: true })).entries).toEqual([]);
    await s.clone.stop();
  });
});

describe('台帳の書き込みの道具を案内する文が残っていない', () => {
  const removed = /commitment_(open|close_many|close|reopen|edit)\b/;
  const root = fileURLToPath(new URL('.', import.meta.url));

  it('システムプロンプトに、消した道具の名前も「台帳へ載る」の文も無い', () => {
    const prompt = buildCloneSystemPrompt({ memory: renderMemoryDocuments([]) });
    expect(prompt).not.toMatch(removed);
    expect(prompt).not.toContain('自動的に台帳へ載る');
    expect(prompt).not.toContain('台帳に載せること');
    expect(prompt).toContain('task_set_status_many');
  });

  it.each([
    'prompt.ts',
    'digest.ts',
    'clone.ts',
    'clone-graves.ts',
    'clone-batch-merge.ts',
    'clone-digest.ts',
    'clone-daily-report.ts',
    'clone-task-tidy.ts',
    'clone-denial-journal.ts',
    'clone-tool-use-journal.ts',
    'clone-approval-answers.ts',
    'clone-failure-text.ts',
    'clone-redelivery-text.ts',
    'clone-human-answer-prompt.ts',
    'clone-turn-input-text.ts',
    'clone-turn-input.ts',
    'clone-turn-notices.ts',
    'clone-task-intake.ts',
    'clone-usage-ledger.ts',
    'tools.ts',
    'manager.ts',
    'manager-task-link.ts',
    'manager-closed-apply.ts',
    'manager-closed-front.ts',
    'manager-closed-notice.ts',
    'manager-denial.ts',
    'manager-note.ts',
    'manager-self-fenced.ts',
    'manager-session.ts',
    'manager-tool-use.ts',
    'manager-parked-peers.ts',
    'manager-report-apply.ts',
    'manager-waiting.ts',
  ])('%s に、消した道具の名前が残っていない', (file) => {
    // tools.ts は道具の実装ソース（tools.ts と clone-tools-*.ts）を全部読む。入口は clone-tools-sources.test-support.ts
    const source =
      file === 'tools.ts' ? readCloneToolsSource() : readFileSync(`${root}${file}`, 'utf8');
    expect(source.length, `${file} の本文が空`).toBeGreaterThan(0);
    // 許す1種: 日誌に残っている人間の操作の種別ラベル（`HUMAN_ACTION_LABEL`。古い日誌の行を読むために残す）
    const historical = /^\s+commitment_(close|reopen): '/;
    const hits = source.split('\n').filter((line) => removed.test(line) && !historical.test(line));
    expect(hits, `${file} に消した道具の名前が在る`).toEqual([]);
  });
});
