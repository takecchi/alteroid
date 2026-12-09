import { expectNulRejected } from './nul-contract-support.js';
import type { ConversationArchiveStore } from './store.js';

// vitest に依存しない素の非同期関数にする。器は空の状態で渡す: この関数は記録を書く
export async function verifyConversationArchiveStoreContract(
  store: ConversationArchiveStore,
): Promise<void> {
  function fail(message: string): never {
    throw new Error(`会話のアーカイブの器の契約違反: ${message}`);
  }

  const initial = await store.read();
  if (initial.state !== 'ok') fail(`空の器の read() が ok でない: ${initial.state}`);
  if (Object.keys(initial.records).length !== 0) fail('空の器に記録が在る');

  const through1 = { id: 'row-1', at: '2026-10-01T00:00:01.000Z' };
  const archived = await store.archive('c-a', through1);
  if (archived.through.id !== through1.id || archived.through.at !== through1.at) {
    fail(`archive() の返り値の through が渡した値と違う: ${JSON.stringify(archived)}`);
  }
  if (Number.isNaN(Date.parse(archived.archivedAt))) fail('archivedAt が時刻として読めない');

  const reread = await store.read();
  const recordA = reread.state === 'ok' ? reread.records['c-a'] : undefined;
  if (recordA === undefined || recordA.through.id !== through1.id) {
    fail(`記録を読み戻せない: ${JSON.stringify(reread)}`);
  }
  if (recordA.through.at !== through1.at) fail(`through.at が変わった: ${recordA.through.at}`);
  if (reread.state === 'ok' && reread.records['c-b'] !== undefined) {
    fail('記録していない会話に記録が在る');
  }

  // 同じ内容でもう1度: 冪等（行が増えず、同じ through のまま）
  await store.archive('c-a', through1);
  const again = await store.read();
  if (
    again.state !== 'ok' ||
    Object.keys(again.records).length !== 1 ||
    again.records['c-a']?.through.id !== through1.id
  ) {
    fail(`同じ内容の archive() を2度呼んだら変わった: ${JSON.stringify(again)}`);
  }

  // 別の行で置き換える（新しい発言のあとに、もう1度アーカイブしたとき）
  const through2 = { id: 'row-2', at: '2026-10-01T00:00:02.000Z' };
  await store.archive('c-a', through2);
  await store.archive('c-b', { id: 'row-b', at: '2026-10-01T00:00:03.000Z' });
  const replaced = await store.read();
  if (
    replaced.state !== 'ok' ||
    replaced.records['c-a']?.through.id !== through2.id ||
    replaced.records['c-a']?.through.at !== through2.at
  ) {
    fail(`別の行で置き換えられない: ${JSON.stringify(replaced)}`);
  }
  if (replaced.records['c-b']?.through.id !== 'row-b') {
    fail(`別の会話を記録したら、この会話の記録が動いた: ${JSON.stringify(replaced)}`);
  }

  // 並行して同じ会話を記録しても、どれか1つに決まる（行が2つにならない）
  await Promise.all([
    store.archive('c-c', { id: 'row-c1', at: '2026-10-01T00:00:04.000Z' }),
    store.archive('c-c', { id: 'row-c2', at: '2026-10-01T00:00:05.000Z' }),
  ]);
  const raced = await store.read();
  const racedC = raced.state === 'ok' ? raced.records['c-c'] : undefined;
  if (racedC === undefined || (racedC.through.id !== 'row-c1' && racedC.through.id !== 'row-c2')) {
    fail(`並行の archive() で記録が壊れた: ${JSON.stringify(raced)}`);
  }

  // 解除: 行を消す。他の会話は残る。無くても成功する
  await store.unarchive('c-a');
  const unarchived = await store.read();
  if (unarchived.state !== 'ok' || unarchived.records['c-a'] !== undefined) {
    fail(`unarchive() の後に記録が残る: ${JSON.stringify(unarchived)}`);
  }
  if (unarchived.records['c-b']?.through.id !== 'row-b') {
    fail(`別の会話を解除したら、この会話の記録が消えた: ${JSON.stringify(unarchived)}`);
  }
  await store.unarchive('c-a');
  await store.unarchive('never-archived');

  // 解除した会話をもう1度記録できる
  await store.archive('c-a', through2);
  const restored = await store.read();
  if (restored.state !== 'ok' || restored.records['c-a']?.through.id !== through2.id) {
    fail(`解除した会話をもう1度記録できない: ${JSON.stringify(restored)}`);
  }

  const beforeNul = await store.read();
  await expectNulRejected(
    fail,
    'archiveの会話idのNUL',
    () => store.archive('c-\u0000-nul', { id: 'row-nul', at: '2026-10-01T00:05:00.000Z' }),
    'c-',
  );
  // 解除は NUL を含む鍵でも断らず成功する（書けない鍵なので、消すものが無いだけ）
  await store.unarchive('c-\u0000-nul');
  const afterNul = await store.read();
  if (JSON.stringify(afterNul) !== JSON.stringify(beforeNul)) {
    fail('NULで断ったのに何かを書いた');
  }
}
