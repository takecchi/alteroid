import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { setup, waitFor } from './clone-test-harness.js';
import { buildActivityDigest } from './digest.js';
import type { InboxEvent, Task } from './schema.js';
import type { Stores } from './store.js';
import { createMemoryStores } from './testing.js';

// 待ち行列の節（断り書き `[system] 待ち行列（…` と digest の `## 待ち行列の先頭`）の「今の出力」を固定する pin。
// 全文の期待は仕様を先に書いたものではなく、今の作りの出力を `vitest run <path> -u` で生成して目で読んだ値である。
// 「滞留の件数と古さ」の行を足す改修（task-queue-backlog-age.test.ts）の前に置いた。
// 今は `waiting` / `needs_decision` の件数が内訳（`queued n / waiting n / needs_decision n`）にあるだけで、`updatedAt` も古さも出ていない。
// 時刻は `Date` だけを止める（実時間の待ちは足さない）。
// 動いた理由（滞留の行を足した実装のコミットで更新）: waiting / needs_decision が混ざる 2 本（断り書き・digest full 形）の全文に、
// 件数の行の次の 1 行 `- 滞留: needs_decision 1 件（最も古いのは 5日3時間前） / waiting 1 件（最も古いのは 1時間20分前）` が入った。
// 開いている件が 0 の 2 本・counts 形の 1 本は 1 字も動いていない（0 件のとき変わらないことの歯）。
// 動いた理由（waiting のしきい値の実装のコミットで更新）: 上の混在 2 本の waiting（w-1）は 1時間20分前で、24 時間を超えていないので数えなくなった。
// 滞留の行は `- 滞留: needs_decision 1 件（最も古いのは 5日3時間前）` だけになった（needs_decision は古さによらず出る）。件数の行・先頭の行・固定の1文は動いていない。

const FROZEN_AT = '2026-11-01T09:00:00.000Z';
const QUEUE_HEAD = '[system] 待ち行列（';
const NOTICE_END = '\n\n---\n';

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(FROZEN_AT));
});

afterEach(() => {
  vi.useRealTimers();
});

function task(id: string, status: Task['status'], updatedAt: string): Task {
  return {
    id,
    createdAt: '2026-10-01T00:00:00.000Z',
    updatedAt,
    status,
    origin: 'self',
    title: `title-${id}`,
    body: `body-${id}`,
  };
}

/** queued / waiting / needs_decision を1件ずつと、閉じた1件。 */
async function seedMixed(stores: Stores): Promise<void> {
  await stores.tasks.add(task('q-1', 'queued', '2026-10-31T09:00:00.000Z'));
  await stores.tasks.add(task('w-1', 'waiting', '2026-11-01T07:40:00.000Z'));
  await stores.tasks.add(task('n-1', 'needs_decision', '2026-10-27T06:00:00.000Z'));
  await stores.tasks.add(task('d-1', 'done', '2026-10-01T00:00:00.000Z'));
}

function noticeOf(input: string): string {
  const start = input.indexOf(QUEUE_HEAD);
  expect(start).toBeGreaterThanOrEqual(0);
  return input.slice(start, input.indexOf(NOTICE_END, start) + NOTICE_END.length);
}

async function noticeForTurn(stores: Stores, event: InboxEvent): Promise<string> {
  const s = setup(undefined, stores);
  s.clone.post(event);
  await waitFor(() => (s.calls[0]?.inputs.length ?? 0) >= 1, 'ターン');
  const input = s.calls[0]?.inputs[0] ?? '';
  await s.clone.stop();
  return noticeOf(input);
}

const noticeForReportTurn = (stores: Stores): Promise<string> =>
  noticeForTurn(stores, {
    type: 'manager_message',
    id: 'evt-report',
    at: new Date().toISOString(),
    managerId: 'mgr-T',
    kind: 'report',
    text: '本文',
  });

// 先頭の3件を出すターン。報告だけのターンは先頭を出さない（2026-11-17 のレビューでの判断。オーナーには未確認。clone-task-intake.ts の `#taskQueueNotice`）ので、先頭の描き方の pin はこちらで取る
const noticeForQuestionTurn = (stores: Stores): Promise<string> =>
  noticeForTurn(stores, {
    type: 'manager_message',
    id: 'evt-question',
    at: new Date().toISOString(),
    managerId: 'mgr-T',
    kind: 'question',
    text: '本文',
  });

function digestSectionOf(digest: string): string {
  const start = digest.indexOf('## 待ち行列の先頭');
  expect(start).toBeGreaterThanOrEqual(0);
  const end = digest.indexOf('\n\n', start);
  return digest.slice(start, end < 0 ? undefined : end);
}

describe('待ち行列の節の今の出力（pin。今の作りで通る）', () => {
  it('断り書き（報告だけのターン）: 件数の内訳と滞留の行だけ。先頭の行と案内の参照は出ない（2026-11-17 のレビューでの判断。オーナーには未確認）', async () => {
    const stores = createMemoryStores();
    await seedMixed(stores);
    const notice = await noticeForReportTurn(stores);
    expect(notice).toMatchInlineSnapshot(`
      "[system] 待ち行列（09:00:00Z に数えた材料）
      - 待ち行列: 開いている 3 件（queued 1 / waiting 1 / needs_decision 1）
      - 滞留: needs_decision 1 件（最も古いのは 5日3時間前）

      ---
      "
    `);
  });

  it('断り書き（質問のターン）: queued / waiting / needs_decision が混ざるとき、件数の内訳・先頭の行・案内の1文だけ（古さは出ない）', async () => {
    const stores = createMemoryStores();
    await seedMixed(stores);
    const notice = await noticeForQuestionTurn(stores);
    expect(notice).toMatchInlineSnapshot(`
      "[system] 待ち行列（09:00:00Z に数えた材料）
      - 待ち行列: 開いている 3 件（queued 1 / waiting 1 / needs_decision 1）
      - 滞留: needs_decision 1 件（最も古いのは 5日3時間前）
      - q-1（状態: queued（待ち行列） / origin: self）title-q-1
      - w-1（状態: waiting（待ち（外の返事・時間待ち）） / origin: self）title-w-1
      - n-1（状態: needs_decision（決めてほしい） / origin: self）title-n-1
      （読み方は〈待ち行列〉）

      ---
      "
    `);
  });

  it('断り書き: 開いている件が0なら、件数の行だけ（閉じた件は出ない）', async () => {
    const stores = createMemoryStores();
    await stores.tasks.add(task('d-1', 'done', '2026-10-01T00:00:00.000Z'));
    const notice = await noticeForReportTurn(stores);
    expect(notice).toMatchInlineSnapshot(`
      "[system] 待ち行列（09:00:00Z に数えた材料）
      - 待ち行列: 開いている 0 件（queued 0 / waiting 0 / needs_decision 0）

      ---
      "
    `);
  });

  it('digest（full 形）: 同じ並びの節の全文（古さは出ない）', async () => {
    const stores = createMemoryStores();
    await seedMixed(stores);
    const digest = await buildActivityDigest(stores, { since: new Date(Date.now() - 60_000) });
    expect(digestSectionOf(digest)).toMatchInlineSnapshot(`
      "## 待ち行列の先頭
      - 待ち行列: 開いている 3 件（queued 1 / waiting 1 / needs_decision 1）
      - 滞留: needs_decision 1 件（最も古いのは 5日3時間前）
      - q-1（状態: queued（待ち行列） / origin: self）title-q-1
      - w-1（状態: waiting（待ち（外の返事・時間待ち）） / origin: self）title-w-1
      - n-1（状態: needs_decision（決めてほしい） / origin: self）title-n-1
      - 待つ相手の居ない waiting: 1 件
        - w-1 title-w-1 / 理由の記録なし（日誌に waiting にした行が見つからない。最終更新 2026-11-01T07:40:00.000Z）
      （読み方は〈待ち行列〉）"
    `);
  });

  it('digest（full 形）: 開いている件が0なら件数の行だけ', async () => {
    const stores = createMemoryStores();
    await stores.tasks.add(task('d-1', 'done', '2026-10-01T00:00:00.000Z'));
    const digest = await buildActivityDigest(stores, { since: new Date(Date.now() - 60_000) });
    expect(digestSectionOf(digest)).toMatchInlineSnapshot(`
      "## 待ち行列の先頭
      - 待ち行列: 開いている 0 件（queued 0 / waiting 0 / needs_decision 0）"
    `);
  });

  it('digest（counts 形）: 待ち行列の件数の行は出さない（断り書きの先頭が同じ件数の行を持つ。節の見出しと先頭の描画も出ない）', async () => {
    const stores = createMemoryStores();
    await seedMixed(stores);
    const counts = await buildActivityDigest(
      stores,
      { since: new Date(Date.now() - 60_000) },
      undefined,
      undefined,
      { shape: 'counts' },
    );
    const lines = counts.split('\n').filter((line) => line.includes('待ち行列'));
    expect(lines).toMatchInlineSnapshot(`[]`);
  });
});
