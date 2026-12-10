import { describe, expect, it } from 'vitest';

import { setup, waitFor, type Setup } from './clone-test-harness.js';
import { EXCHANGE_KIND_DECISION_PREFIX } from './exchange-kind.js';
import { TASK_TIDY_KIND, taskTidyEntry } from './schedule.js';
import type { InboxEvent, Task } from './schema.js';
import { READING, readingRef, TASK_TIDY_INSTRUCTIONS } from './turn-readings.js';

const DAY = 24 * 60 * 60 * 1000;
const TASK_TIDY_REF = readingRef(READING.taskTidy);

function task(id: string, ageDays: number, over: Partial<Task> = {}): Task {
  const at = new Date(Date.now() - ageDays * DAY).toISOString();
  return {
    id,
    createdAt: at,
    updatedAt: at,
    status: 'queued',
    origin: 'self',
    title: `${id} の仕事`,
    body: `${id} の本文`,
    ...over,
  };
}

async function selfLines(s: Setup): Promise<string[]> {
  const exchanges = await s.stores.journal.list({ types: ['exchange'], order: 'asc' });
  return exchanges.flatMap((entry) =>
    entry.type === 'exchange' && entry.with === 'self' ? [entry.text] : [],
  );
}

// 刻みが実際に積む合図そのものを流す（形を試験で書き写さない）
function timerEvent(): InboxEvent {
  const event = taskTidyEntry({ at: { hour: 4, minute: 0 } }).event(new Date());
  expect(event).toMatchObject({ type: 'timer', kind: TASK_TIDY_KIND });
  return event;
}

describe('クローン — 定期ジョブ task_tidy（待ち行列の棚卸し）', () => {
  it('候補が 4 件ではターンを起こさず、見送りの1行だけが日誌に残る', async () => {
    const s = setup(() => '今回は動かない');
    for (const id of ['a', 'b', 'c', 'd']) await s.stores.tasks.add(task(id, 10));
    // 古くない・印も無い task は候補に数えない
    await s.stores.tasks.add(task('fresh', 0));

    s.clone.post(timerEvent());
    const skipLine = `${EXCHANGE_KIND_DECISION_PREFIX}待ち行列の棚卸しは見送った（候補 4 件。閾値 5 件未満）`;
    await waitFor(async () => (await selfLines(s)).includes(skipLine), '見送りの行が日誌に残る');

    // 見送りの後に別の合図を流し、モデルへ出た最初の入力がそれであること（棚卸しのターンが起きていないこと）を確かめる
    s.clone.post({
      type: 'self_initiative',
      id: 'evt-after-skip',
      at: new Date().toISOString(),
      reason: '定期 tick',
    });
    await waitFor(() => s.calls.length >= 1, '後続の合図のターンが起きる');
    expect(s.calls).toHaveLength(1);
    expect((s.calls[0]?.inputs ?? []).join('\n')).not.toContain(TASK_TIDY_REF);
    expect(
      (await selfLines(s)).filter((line) => line.includes('ターンの入力: timer kind=task_tidy')),
    ).toEqual([]);
    await s.clone.stop();
  });

  it('候補が 5 件ならターンが起き、入力に参照と候補の行が載る（指示の全文は入力に出ない）。task の状態は1件も動かない', async () => {
    const s = setup(() => '棚卸した（何も動かさない）');
    for (const [i, id] of ['a', 'b', 'c', 'd', 'e'].entries()) {
      await s.stores.tasks.add(task(id, 20 - i));
    }
    const before = JSON.stringify(await s.stores.tasks.list({ includeClosed: true }));

    s.clone.post(timerEvent());
    await waitFor(() => s.calls.length >= 1, '棚卸しのターンが起きる');
    const input = (s.calls[0]?.inputs ?? []).join('\n');

    expect(input).toContain('[system] 定期ジョブ task_tidy の時刻になった。');
    expect(input).toContain('開いている 5 件のうち候補 5 件。ここに 5 件');
    expect(input).toContain(TASK_TIDY_REF);
    for (const id of ['a', 'b', 'c', 'd', 'e'])
      expect(input).toContain(`- ${id}（queued / origin: self / 最終更新`);
    expect(input).not.toContain(TASK_TIDY_INSTRUCTIONS);
    expect(input).not.toContain('1件ずつ決めよ');

    await s.clone.stop();

    // ターンの前後で task の状態が1件も変わっていない（器は setStatus / move を呼ばない）
    expect(JSON.stringify(await s.stores.tasks.list({ includeClosed: true }))).toBe(before);

    const lines = await selfLines(s);
    const listed = lines.findIndex((line) =>
      line.startsWith(`${EXCHANGE_KIND_DECISION_PREFIX}棚卸しの候補に載せた: `),
    );
    const turnInput = lines.findIndex((line) =>
      line.startsWith('ターンの入力: timer kind=task_tidy'),
    );
    expect(listed).toBeGreaterThanOrEqual(0);
    expect(lines[listed]).toBe(
      `${EXCHANGE_KIND_DECISION_PREFIX}棚卸しの候補に載せた: a, b, c, d, e`,
    );
    // ターンの直前に載せた id を残し、その後に入力を残す
    expect(turnInput).toBeGreaterThan(listed);
    expect(lines.some((line) => line.includes('見送った'))).toBe(false);
  });

  it('task の一覧が読めなければターンを起こさず、失敗を日誌に残す（0 件と書かない）', async () => {
    const s = setup(() => '今回は動かない');
    const failing = {
      ...s.stores.tasks,
      list: () => Promise.reject(new Error('台帳が壊れている')),
    };
    // 差し替えは stores の写しではなく、同じ object の tasks を直す（クローンは setup の stores を握っている）
    Object.assign(s.stores, { tasks: failing });

    s.clone.post(timerEvent());
    await waitFor(
      async () =>
        (await selfLines(s)).some((line) =>
          line.includes('task の一覧を読めなかったので行わなかった'),
        ),
      '失敗の行が日誌に残る',
    );
    const line = (await selfLines(s)).find((text) => text.includes('task の一覧を読めなかった'));
    expect(line).toContain('台帳が壊れている');
    expect(line).toContain('0 件だったのではない');
    expect(s.calls).toHaveLength(0);
    await s.clone.stop();
  });
});
