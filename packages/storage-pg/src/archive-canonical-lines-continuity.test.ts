import { canonicalizeTranscriptLines } from '@alteroid/core';
import type { SessionStoreEntry } from '@anthropic-ai/claude-agent-sdk';
import { beforeEach, describe, expect, it } from 'vitest';

import { createPgStoresFromDb, type PgStores } from './index.js';
import { createMigratedTestDb } from './test-db.test-support.js';

/*
 * クローンの退避が resume のたびに `diverged` になり、畳み込みの鎖が切れて直前の写しが残り続けていた件の、仕組みの証明。
 * CI の既定（PGlite）と real-postgres の job（`ALTEROID_TEST_PG_URL`）の両方で走る。
 *
 * 1. CLI が書く形（CLI のキーの順）の行を `session_entries`（jsonb）へ積む
 * 2. ストアから読み戻して書き出し直す（SDK が resume の材料を一時ディレクトリへ書き出すのと同じく、1行ずつ `JSON.stringify`）
 * 3. 書き出し直した本文を、元の本文の続きとして退避へ通す
 */

let stores: PgStores;

beforeEach(async () => {
  const { db } = await createMigratedTestDb();
  stores = createPgStoresFromDb(db);
});

const KEY = { projectKey: 'proj-canonical', sessionId: 'sess-canonical' };

// CLI が書く行のキーの順（jsonb は長さ→バイト順に並べ替えるので、この順は戻らない）
function cliEntry(i: number): SessionStoreEntry {
  const user = i % 2 === 0;
  return {
    parentUuid: i === 0 ? null : `u-${String(i - 1)}`,
    isSidechain: false,
    userType: 'external',
    cwd: '/work/project',
    sessionId: KEY.sessionId,
    version: '2.1.0',
    gitBranch: 'main',
    type: user ? 'user' : 'assistant',
    message: user
      ? { role: 'user', content: `発言 ${String(i)} "引用" \\ ✓ 🍣` }
      : {
          id: `msg-${String(i)}`,
          type: 'message',
          role: 'assistant',
          model: 'claude-opus-5-5',
          content: [
            { type: 'text', text: `返事 ${String(i)}` },
            {
              type: 'tool_use',
              id: `tu-${String(i)}`,
              name: 'Bash',
              input: { command: 'ls -la', timeout: 120000 },
            },
          ],
          stop_reason: null,
          usage: { input_tokens: 12, output_tokens: 34, cache_read_input_tokens: 0 },
        },
    uuid: `u-${String(i)}`,
    timestamp: `2026-12-16T00:00:${String(i).padStart(2, '0')}.000Z`,
  } as SessionStoreEntry;
}

const jsonl = (entries: readonly unknown[]): string =>
  entries.map((entry) => `${JSON.stringify(entry)}\n`).join('');

async function rewrittenFromStore(entries: SessionStoreEntry[]): Promise<string> {
  await stores.sessionStore.append(KEY, entries);
  const loaded = await stores.sessionStore.load(KEY);
  expect(loaded).not.toBeNull();
  return jsonl(loaded!);
}

describe('jsonb から書き出し直した生ログの退避の連続性（クローンの diverged の原因）', () => {
  it('前提: jsonb を通すと値は同じで、行の字面（キーの順）だけが変わる', async () => {
    const entries = [0, 1, 2, 3].map(cliEntry);
    const original = jsonl(entries);
    const rewritten = await rewrittenFromStore(entries);

    expect(rewritten).not.toBe(original);
    const before = original.trimEnd().split('\n');
    const after = rewritten.trimEnd().split('\n');
    expect(after).toHaveLength(before.length);
    for (const [index, line] of before.entries()) {
      expect(after[index]).not.toBe(line);
      expect(JSON.parse(after[index]!)).toEqual(JSON.parse(line));
    }
  });

  it('⭐ 揃えずに退避すると、書き出し直した本文は前の退避の続きでも diverged になる（今の main の振る舞い）', async () => {
    const entries = [0, 1, 2, 3].map(cliEntry);
    const original = jsonl(entries);
    const resumedAndContinued = (await rewrittenFromStore(entries)) + jsonl([4, 5].map(cliEntry));

    const first = await stores.archive.archive('sess-raw', original);
    const second = await stores.archive.archive('sess-raw', resumedAndContinued);
    expect(first.continuity).toBe('first');
    expect(second.continuity).toBe('diverged');
  });

  it('⭐ 退避の前に各行のキーの順を揃えると、同じ入力が continues になる（案 X）', async () => {
    const entries = [0, 1, 2, 3].map(cliEntry);
    const original = jsonl(entries);
    const resumedAndContinued = (await rewrittenFromStore(entries)) + jsonl([4, 5].map(cliEntry));

    const first = await stores.archive.archive(
      'sess-canonical',
      canonicalizeTranscriptLines(original),
    );
    const second = await stores.archive.archive(
      'sess-canonical',
      canonicalizeTranscriptLines(resumedAndContinued),
    );
    expect(first.continuity).toBe('first');
    expect(second.continuity).toBe('continues');
  });

  it('読めない行・空行・末尾の欠けた行が混じっても落ちず、その行は字面のまま退避に入る', async () => {
    const entries = [0, 1].map(cliEntry);
    const truncated = JSON.stringify(cliEntry(2)).slice(0, 50);
    const body = `${jsonl(entries)}これは JSON ではない\n\n${truncated}`;

    const canonical = canonicalizeTranscriptLines(body);
    const written = await stores.archive.archive('sess-junk', canonical);
    const read = await stores.archive.read(written.id);
    expect(read.kind).toBe('body');
    const lines = (read as { body: string }).body.split('\n');
    expect(lines).toHaveLength(5);
    expect(lines[2]).toBe('これは JSON ではない');
    expect(lines[3]).toBe('');
    expect(lines[4]).toBe(truncated);
    expect(JSON.parse(lines[0]!)).toEqual(entries[0]);
  });
});
