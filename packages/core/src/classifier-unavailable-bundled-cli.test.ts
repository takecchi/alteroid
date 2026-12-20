import { createReadStream, existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';

import { describe, expect, it } from 'vitest';

import {
  CLASSIFIER_UNAVAILABLE_REASON,
  isClassifierUnavailableReason,
} from './classifier-unavailable.js';

// SDK 同梱の CLI の実行体（約 320MB）に、使えなかった回の文言が入っていることを見張る歯（#7002）。
// SDK を上げて文言が変わったら、ここが落ちて気づける。
// 弱さ: 0.3.353 の実行体では `Classifier unavailable` は単独の文字列ではなく、`Classifier unavailable - blocking for safety` の先頭として在る。
// ⟹ 「その語句が実行体から消えた」は捕まえるが、「reason がちょうどその文字列か」は保証しない。

const require = createRequire(import.meta.url);

function nativePackageNames(): string[] {
  const arch = process.arch === 'arm64' ? 'arm64' : 'x64';
  if (process.platform === 'linux') {
    return [
      `@anthropic-ai/claude-agent-sdk-linux-${arch}`,
      `@anthropic-ai/claude-agent-sdk-linux-${arch}-musl`,
    ];
  }
  if (process.platform === 'darwin') return [`@anthropic-ai/claude-agent-sdk-darwin-${arch}`];
  if (process.platform === 'win32') return [`@anthropic-ai/claude-agent-sdk-win32-${arch}`];
  return [];
}

/** SDK の解決先から、同梱の `claude` 実行体の絶対パスを探す。見つからなければ undefined。 */
function bundledCliPath(): string | undefined {
  const sdkRequire = createRequire(require.resolve('@anthropic-ai/claude-agent-sdk'));
  for (const name of nativePackageNames()) {
    try {
      const dir = dirname(sdkRequire.resolve(`${name}/package.json`));
      for (const file of ['claude', 'claude.exe']) {
        const path = join(dir, file);
        if (existsSync(path)) return path;
      }
    } catch {
      // 次の候補へ
    }
  }
  return undefined;
}

/** 塊ごとに読み、境界を跨ぐ一致も拾う（直前の塊の末尾 needle.length - 1 バイトを次の塊の頭へ重ねる）。 */
async function fileContainsBytes(
  path: string,
  needle: Buffer,
  chunkBytes = 16 * 1024 * 1024,
): Promise<boolean> {
  let carry: Buffer = Buffer.alloc(0);
  const stream = createReadStream(path, { highWaterMark: chunkBytes });
  for await (const chunk of stream) {
    const window = Buffer.concat([carry, chunk as Buffer]);
    if (window.includes(needle)) {
      stream.destroy();
      return true;
    }
    carry = window.subarray(Math.max(0, window.length - (needle.length - 1)));
  }
  return false;
}

describe('文言の一致（A）', () => {
  it('厳密一致（前後の空白だけ許す）。大文字小文字・句点・後ろの文言違いは一致させない', () => {
    expect(isClassifierUnavailableReason('Classifier unavailable')).toBe(true);
    expect(isClassifierUnavailableReason(' \n Classifier unavailable\t')).toBe(true);
    for (const reason of [
      'Classifier unavailable.',
      'classifier unavailable',
      'Classifier unavailable - blocking for safety',
      'Auto mode classifier unavailable, denying with retry guidance (fail closed)',
      '',
      undefined,
    ]) {
      expect(isClassifierUnavailableReason(reason)).toBe(false);
    }
  });
});

describe('塊ごとの検索の境界', () => {
  it('塊の境界を跨ぐ一致も拾い、無いものは拾わない', async () => {
    const { mkdtemp, writeFile, rm } = await import('node:fs/promises');
    const { tmpdir } = await import('node:os');
    const dir = await mkdtemp(join(tmpdir(), 'cu-chunk-'));
    try {
      const file = join(dir, 'f.bin');
      const needle = Buffer.from('Classifier unavailable');
      // 塊 8 バイトで、needle が境界を跨ぐ位置に置く
      await writeFile(
        file,
        Buffer.concat([Buffer.from('xxxxxxxxxxxxx'), needle, Buffer.from('yy')]),
      );
      expect(await fileContainsBytes(file, needle, 8)).toBe(true);
      await writeFile(file, Buffer.from('Classifier unavailabl' + 'x'.repeat(50)));
      expect(await fileContainsBytes(file, needle, 8)).toBe(false);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe('同梱の CLI に使えなかった回の文言が入っている', () => {
  const path = bundledCliPath();
  // 実行体が無い環境: CI では落とす（歯が黙って抜けるのを避ける）。手元では理由を書いて skip する
  if (path === undefined) {
    if (process.env['CI'] !== undefined && process.env['CI'] !== '') {
      it('同梱の CLI の実行体が見つからない（CI では落とす）', () => {
        throw new Error(
          'SDK 同梱の claude 実行体が見つからない。この歯が抜けるので CI では落とす（#7002）',
        );
      });
    } else {
      it.skip('同梱の CLI の実行体が見つからないので skip（手元のみ。CI では落ちる）', () => {});
    }
    return;
  }
  it(`実行体に「${CLASSIFIER_UNAVAILABLE_REASON}」が在る`, async () => {
    expect(await fileContainsBytes(path, Buffer.from(CLASSIFIER_UNAVAILABLE_REASON))).toBe(true);
  }, 120_000);
});
