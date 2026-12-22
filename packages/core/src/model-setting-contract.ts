import { expectNulRejected } from './nul-contract-support.js';
import type { ModelSettingStore } from './store.js';

// vitest に依存しない素の非同期関数にする。器は空の状態で渡す: この関数は指定を書く
export async function verifyModelSettingStoreContract(store: ModelSettingStore): Promise<void> {
  function fail(message: string): never {
    throw new Error(`モデルの指定の器の契約違反: ${message}`);
  }

  const initial = await store.read();
  if (initial.state !== 'ok') fail(`空の器の read() が ok でない: ${initial.state}`);
  if (Object.keys(initial.settings).length !== 0) fail('空の器に指定が在る');

  const saved = await store.set('clone', { model: 'vendor-model-a-1', updatedBy: 'operator' });
  if (saved.model !== 'vendor-model-a-1' || saved.updatedBy !== 'operator') {
    fail(`set() の返り値が渡した値と違う: ${JSON.stringify(saved)}`);
  }
  if (Number.isNaN(Date.parse(saved.updatedAt))) fail('updatedAt が時刻として読めない');

  const reread = await store.read();
  if (reread.state !== 'ok' || reread.settings['clone']?.model !== 'vendor-model-a-1') {
    fail(`指定を読み戻せない: ${JSON.stringify(reread)}`);
  }
  if (reread.settings['clone']?.updatedAt !== saved.updatedAt)
    fail('updatedAt が読み戻しで変わった');
  if (reread.settings['manager'] !== undefined) fail('指定していない層に指定が在る');

  // 置き換え（upsert）。別の層は動かない。層の名前は文字列で、将来の層も入る
  await store.set('clone', { model: 'opus[1m]', updatedBy: 'account:a1' });
  await store.set('worker', { model: 'sonnet', updatedBy: 'operator' });
  await store.set('distill', { model: 'haiku', updatedBy: 'operator' });
  const replaced = await store.read();
  if (replaced.state !== 'ok') fail('置き換え後に read() が ok でない');
  if (replaced.settings['clone']?.model !== 'opus[1m]') fail('同じ層の指定を置き換えられない');
  if (replaced.settings['clone']?.updatedBy !== 'account:a1') fail('updatedBy が置き換わらない');
  if (replaced.settings['worker']?.model !== 'sonnet') fail('別の層を指定したら、他の層が動いた');
  if (replaced.settings['distill']?.model !== 'haiku') fail('将来の層の名前を保存できない');
  if (Object.keys(replaced.settings).length !== 3) {
    fail(`層の数が合わない: ${JSON.stringify(replaced)}`);
  }

  // 並行して同じ層を書いても、どれか1つに決まる（行が2つにならない）
  await Promise.all([
    store.set('manager', { model: 'opus', updatedBy: 'a' }),
    store.set('manager', { model: 'sonnet', updatedBy: 'b' }),
  ]);
  const raced = await store.read();
  const racedModel = raced.state === 'ok' ? raced.settings['manager']?.model : undefined;
  if (racedModel !== 'opus' && racedModel !== 'sonnet') {
    fail(`並行の set() で指定が壊れた: ${JSON.stringify(raced)}`);
  }

  // 外す: 他の層は残る。無くても成功する
  await store.remove('clone');
  const removed = await store.read();
  if (removed.state !== 'ok' || removed.settings['clone'] !== undefined) {
    fail(`remove() の後に指定が残る: ${JSON.stringify(removed)}`);
  }
  if (removed.settings['worker']?.model !== 'sonnet') fail('別の層を外したら、この層が消えた');
  await store.remove('clone');
  await store.remove('never-set');

  // 外した層をもう1度指定できる
  await store.set('clone', { model: 'vendor-model-a-2', updatedBy: 'operator' });
  const restored = await store.read();
  if (restored.state !== 'ok' || restored.settings['clone']?.model !== 'vendor-model-a-2') {
    fail(`外した層をもう1度指定できない: ${JSON.stringify(restored)}`);
  }

  const beforeNul = await store.read();
  await expectNulRejected(
    fail,
    'set の層の名前の NUL',
    () => store.set('cl\u0000one', { model: 'opus', updatedBy: 'operator' }),
    'cl\u0000one',
  );
  await expectNulRejected(
    fail,
    'set のモデルの NUL',
    () => store.set('clone', { model: 'op\u0000us', updatedBy: 'operator' }),
    'op\u0000us',
  );
  await expectNulRejected(
    fail,
    'set の updatedBy の NUL',
    () => store.set('clone', { model: 'opus', updatedBy: 'oper\u0000ator' }),
    'oper\u0000ator',
  );
  // 外すのは NUL を含む鍵でも断らず成功する（書けない鍵なので、外すものが無いだけ）
  await store.remove('cl\u0000one');
  const afterNul = await store.read();
  if (JSON.stringify(afterNul) !== JSON.stringify(beforeNul)) fail('NULで断ったのに何かを書いた');
}
