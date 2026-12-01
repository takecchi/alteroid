import { describe, expect, it } from 'vitest';

import {
  buildActivityDigest,
  DIGEST_RETAIN_LIMIT,
  DIGEST_ROUTINE_DECISION_TAG,
  MAX_ITEMS,
} from './digest.js';
import { journalEntrySchema } from './schema.js';
import type { Stores } from './store.js';
import { createMemoryStores } from './testing.js';

// decision の `routine`（器の機構が定型で書いた行の印）は、要約の「聞かずに決めたこと」の一覧から外さず、行の頭の札（〔定型〕）で見分けさせる試験。
// 以前（トークン節約の系統3 #5330）は、定型の行を一覧にも件数にも入れず「器の機構が定型で書いた記録 N 件は一覧に入れていない」の1行だけを出していた。
// 費用を理由に絞らない方針で、除外を外した（印と書く側は残る）。

const window = () => ({ since: new Date(Date.now() - 60_000) });
const NOTE_HEAD = '器の機構が定型で書いた記録';

function sectionOf(digest: string, heading: string): string {
  const lines = digest.split('\n');
  const start = lines.findIndex((line) => line.startsWith(heading));
  if (start < 0) return '';
  const rest = lines.slice(start + 1);
  const end = rest.findIndex((line) => line.startsWith('## '));
  return [lines[start], ...(end < 0 ? rest : rest.slice(0, end))].join('\n');
}

const paths = Array.from({ length: 20 }, (_, i) => `packages/some/deep/dir/file-${i}.txt`);
const routineRow = (i: number) =>
  ({
    type: 'decision',
    decision: `作業ツリー /tmp/wt-${i} の未追跡のファイル 20 件を、デーモンの置き場へ預けなかった。`,
    grounds: paths.map((p) => `${p}（secret-like）`).join('、'),
    routine: true,
  }) as const;

async function seed(stores: Stores, human: number, routine: number): Promise<void> {
  for (let i = 0; i < human; i += 1) {
    await stores.journal.append({ type: 'decision', decision: `判断 ${i}`, grounds: '記憶' });
  }
  for (let i = 0; i < routine; i += 1) await stores.journal.append(routineRow(i));
}

const rowsOf = (section: string): string[] =>
  section.split('\n').filter((line) => line.startsWith('- '));
const taggedOf = (section: string): string[] =>
  rowsOf(section).filter((row) => row.includes(DIGEST_ROUTINE_DECISION_TAG));

describe('decision.routine の要約への効き方', () => {
  it('routine の行も一覧と件数に入り、行の頭に札が付く（札の無い行は札なし）', async () => {
    const stores = createMemoryStores();
    await seed(stores, 2, 3);
    const digest = await buildActivityDigest(stores, window());
    expect(digest).toContain('自分で決めたこと 5 /');
    const section = sectionOf(digest, '## 聞かずに決めたこと');
    expect(section).toContain('判断 0');
    expect(section).toContain('未追跡のファイル');
    expect(section).not.toContain(NOTE_HEAD);
    expect(taggedOf(section)).toHaveLength(3);
    const humanRows = rowsOf(section).filter((row) => row.includes('判断 '));
    expect(humanRows).toHaveLength(2);
    expect(humanRows.some((row) => row.includes(DIGEST_ROUTINE_DECISION_TAG))).toBe(false);
    // 札は日時の次、本文の頭に付く
    expect(rowsOf(section).find((row) => row.includes('未追跡のファイル'))).toMatch(
      /^- \S+ 〔定型〕作業ツリー /u,
    );
  });

  it('定型の行が無いときは札を1文字も出さない（印の無い、定型と同じ文面の古い行にも付けない）', async () => {
    const stores = createMemoryStores();
    await seed(stores, 3, 0);
    await stores.journal.append({ ...routineRow(9), routine: undefined });
    const digest = await buildActivityDigest(stores, window());
    expect(digest).not.toContain(DIGEST_ROUTINE_DECISION_TAG);
    expect(digest).not.toContain(NOTE_HEAD);
    expect(digest).toContain('自分で決めたこと 4 /');
    expect(sectionOf(digest, '## 聞かずに決めたこと')).toContain('未追跡のファイル');
  });

  it('定型の行だけの窓でも、行は札付きで出て、件数は数える', async () => {
    const stores = createMemoryStores();
    await seed(stores, 0, 2);
    const digest = await buildActivityDigest(stores, window());
    expect(digest).toContain('自分で決めたこと 2 /');
    const section = sectionOf(digest, '## 聞かずに決めたこと');
    expect(taggedOf(section)).toHaveLength(2);
    expect(section).not.toContain(NOTE_HEAD);
  });

  it('保持上限（DIGEST_RETAIN_LIMIT）は routine も同じ枠で数え、出すのは MAX_ITEMS 件までで残りは件数で示す', async () => {
    const stores = createMemoryStores();
    for (let i = 0; i < DIGEST_RETAIN_LIMIT + 5; i += 1) {
      await stores.journal.append(routineRow(i));
    }
    const digest = await buildActivityDigest(stores, window());
    const section = sectionOf(digest, '## 聞かずに決めたこと');
    expect(taggedOf(section)).toHaveLength(MAX_ITEMS);
    expect(section).toContain('…ほか');
    expect(section).not.toContain(NOTE_HEAD);
  });

  it('counts の形の「聞かずに決めたこと」も定型を数える', async () => {
    const stores = createMemoryStores();
    await seed(stores, 2, 4);
    const counts = await buildActivityDigest(stores, window(), undefined, undefined, {
      shape: 'counts',
    });
    expect(counts).toContain('聞かずに決めたこと 6 ');
  });

  it('schema は routine の有る行も無い行も読む', () => {
    const base = {
      type: 'decision',
      id: 'j1',
      at: '2026-10-01T00:00:00.000Z',
      decision: 'd',
      grounds: 'g',
    };
    expect(journalEntrySchema.safeParse(base).success).toBe(true);
    const withMark = journalEntrySchema.safeParse({ ...base, routine: true });
    expect(withMark.success).toBe(true);
    expect(journalEntrySchema.safeParse({ ...base, routine: false }).success).toBe(false);
  });
});
