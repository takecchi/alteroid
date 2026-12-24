import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { composePeerCloseNotices, rescueStashClause } from './manager-notices.js';
import { buildManagerSystemPrompt } from './prompt.js';
import { formatWorkspaceCloneHintLines, type WorkspaceCloneHint } from './workspace-swap-hints.js';

// マネージャーから見たユーザーは人間と同じ相手であり、相手をクローンと呼ぶ文はマネージャーへ届けない（#5469 P1）。
// システムプロンプト以外の経路（道具の説明・結果・拒否の理由・再開文・知らせ）をここで押さえる。
// 作業者向けのプロンプトと、クローンだけが読む文（日誌・クローン宛の確認）は対象外。
const WORD = 'クローン';

function readSource(name: string): string {
  return readFileSync(fileURLToPath(new URL(`./${name}`, import.meta.url)), 'utf8');
}

describe('マネージャーに届く文に「クローン」の語が残っていない（#5469 P1）', () => {
  it('システムプロンプト', () => {
    expect(buildManagerSystemPrompt({ managerId: 'mgr-test' })).not.toContain(WORD);
  });

  // 経緯（#7035）: ここに「本番デプロイ起動の拒否の理由」（`bash-release-prod-guard.ts` の文言）の検査が在った。PreToolUse の門を外し、
  // 確認は settings の `permissions.ask` の規則へ移したので、alteroid が書く文言は無くなった。検査も消した

  it('1回だけの許可で分類器の拒否を上書いたときの allow の reason（ソースの当該ブロックを読む）', () => {
    const source = readSource('runner.ts');
    const at = source.indexOf("kind: 'allow',");
    expect(at).toBeGreaterThan(-1);
    expect(source.slice(at, at + 120)).not.toContain(WORD);
  });

  it('peer の閉じの知らせ（人間が止めた場合を含む全理由）', () => {
    for (const reason of ['expired', 'replaced', 'shutdown', 'stopped'] as const) {
      const text = composePeerCloseNotices({ reason, peers: [{ id: 'p1', provider: 'codex' }] });
      expect(text).not.toContain(WORD);
    }
  });

  it('救出の預かりの段落（rescue_restore を持たない器の文を含む）', () => {
    const stash = [
      {
        worktree: '.',
        path: 'a.txt',
        attachmentId: 'att-1',
        size: 1,
        sha256: 'a'.repeat(64),
        at: '2026-10-29T00:00:00.000Z',
      },
    ];
    for (const restorable of [true, false]) {
      for (const from of [undefined, 'mgr-old']) {
        const text = rescueStashClause(stash, {
          restorable,
          ...(from === undefined ? {} : { from }),
        });
        expect(text).not.toContain(WORD);
      }
    }
  });

  it('器の入れ替え後の再開文が指す、省略の行', () => {
    const hints: WorkspaceCloneHint[] = Array.from({ length: 200 }, (_, i) => ({
      kind: 'clone',
      relativePath: `repo-${String(i)}`,
      unpushed: { kind: 'known', n: 1 },
      uncommitted: { kind: 'known', n: 1 },
    }));
    const text = formatWorkspaceCloneHintLines(hints, undefined, 'short');
    expect(text).toContain('省略');
    expect(text).not.toContain(WORD);
  });

  it('peer_approve の道具説明（ソースの当該ブロックを読む。道具の組み立てに broker が要るため）', () => {
    const source = readSource('peer-broker.ts');
    const start = source.indexOf("'peer_approve',");
    expect(start).toBeGreaterThan(-1);
    const end = source.indexOf('tool(', start + 1);
    const block = source.slice(start, end === -1 ? undefined : end);
    expect(block).not.toContain(WORD);
  });

  it('peer_run / peer_reply の結果文に載る escalate の案内', () => {
    const source = readSource('peer-broker.ts');
    const at = source.indexOf('escalate=判断できないので');
    expect(at).toBeGreaterThan(-1);
    expect(source.slice(at, at + 40)).not.toContain(WORD);
  });
});
