import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

import { makeTempDir } from '../../../vitest.tmpdir.js';
import { setup, waitFor, waitForDone } from './clone-test-harness.js';
import type { FakeCall } from './clone-test-harness.js';
import type { Stores } from './store.js';
import { humanMessage } from './testing.js';

/**
 * クローンが生ログを archive へ渡す2か所（reopen／文脈窓で畳む前の退避と、PreCompact の退避）で、
 * 各行のキーの順を揃えてから書くことを固定する歯。
 * 揃えないと、resume で jsonb から書き出し直された生ログの退避が前の退避と先頭で合わず `diverged` になり、
 * 畳み込みの鎖が切れて直前の写しが残り続ける（`transcript-canonical-lines.ts`）。
 */

// CLI の順（type が後ろ、uuid が最後）
const CLI_LINES = [0, 1, 2].map((i) =>
  JSON.stringify({
    parentUuid: i === 0 ? null : `u-${String(i - 1)}`,
    sessionId: 'sess-fake',
    type: i % 2 === 0 ? 'user' : 'assistant',
    message: { role: i % 2 === 0 ? 'user' : 'assistant', content: `発言 ${String(i)}` },
    uuid: `u-${String(i)}`,
  }),
);

// jsonb を通した後のように、同じ値でキーの順だけが違う行
function reordered(line: string): string {
  const parsed = JSON.parse(line) as Record<string, unknown>;
  const message = parsed.message as Record<string, unknown>;
  return JSON.stringify({
    uuid: parsed.uuid,
    type: parsed.type,
    message: { content: message.content, role: message.role },
    sessionId: parsed.sessionId,
    parentUuid: parsed.parentUuid,
  });
}

async function plant(lines: readonly string[]): Promise<string> {
  const dir = await makeTempDir('alteroid-archive-canonical-');
  const path = join(dir, 'transcript.jsonl');
  await writeFile(path, `${lines.join('\n')}\n`, 'utf8');
  return path;
}

async function archivedRows(
  stores: Stores,
): Promise<{ body: string; continuity: string | undefined }[]> {
  const rows: { body: string; continuity: string | undefined }[] = [];
  for (const entry of await stores.archive.list()) {
    const read = await stores.archive.read(entry.id);
    if (read.kind === 'body') rows.push({ body: read.body, continuity: entry.continuity });
  }
  return rows;
}

function expectSortedKeys(body: string): void {
  for (const line of body.split('\n')) {
    if (line === '') continue;
    const keys = Object.keys(JSON.parse(line) as object);
    expect(keys).toEqual([...keys].sort());
  }
}

describe('クローンは退避の本文の各行のキーの順を揃えて書く', () => {
  it('PreCompact の退避: キーの順を揃え、resume で書き出し直された続きの退避も continues になる', async () => {
    const s = setup();
    s.clone.post(humanMessage('やあ'));
    await waitForDone(s.events);

    const hook = (s.calls[0] as FakeCall).options.hooks?.PreCompact?.[0]?.hooks?.[0];
    if (hook === undefined) throw new Error('PreCompact フックが登録されていない');
    const fire = async (path: string) =>
      hook({ session_id: 'sess-fake', transcript_path: path } as never, undefined, {
        signal: new AbortController().signal,
      } as never);

    await fire(await plant(CLI_LINES));
    // resume 後: 前の行は jsonb を通した順で書き出し直され、その後に新しい行が CLI の順で続く
    await fire(
      await plant([
        ...CLI_LINES.map(reordered),
        JSON.stringify({
          parentUuid: 'u-2',
          type: 'user',
          message: { role: 'user', content: '続き' },
          uuid: 'u-3',
        }),
      ]),
    );

    const rows = await archivedRows(s.stores);
    expect(rows).toHaveLength(2);
    for (const row of rows) expectSortedKeys(row.body);
    expect(rows.map((row) => row.continuity).sort()).toEqual(['continues', 'first']);
    await s.clone.stop();
  });

  it('reopen の退避（#salvageTranscript）: キーの順を揃えて書く', async () => {
    const s = setup();
    s.clone.post(humanMessage('やあ'));
    await waitForDone(s.events);

    const path = await plant(CLI_LINES);
    const hook = (s.calls[0] as FakeCall).options.hooks?.PostToolUse?.[0]?.hooks?.[0];
    if (hook === undefined) throw new Error('PostToolUse フックが登録されていない');
    await hook({ tool_name: 'Read', transcript_path: path } as never, undefined, {
      signal: new AbortController().signal,
    } as never);

    if (s.clone.reopenSession === undefined) throw new Error('reopenSession が無い');
    await s.clone.reopenSession({ reason: '試験', distill: false, actor: 'アカウント alice' });
    await waitFor(async () => (await s.stores.archive.list()).length > 0, '退避されること');

    const rows = await archivedRows(s.stores);
    expect(rows).toHaveLength(1);
    expectSortedKeys(rows[0]!.body);
    expect(rows[0]!.body).not.toBe(`${CLI_LINES.join('\n')}\n`);
    await s.clone.stop();
  });
});
