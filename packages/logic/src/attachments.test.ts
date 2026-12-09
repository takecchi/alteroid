import { DEFAULT_ATTACHMENT_LIMITS } from '@alteroid/core';
import { describe, expect, it } from 'vitest';

import {
  ATTACHMENT_IMAGE_MAX_BYTES,
  ATTACHMENT_MAX_COUNT,
  ATTACHMENT_OTHER_MAX_BYTES,
  ATTACHMENT_TOTAL_MAX_BYTES,
  DEFAULT_ATTACHMENT_CHECK_LIMITS,
  attachmentMediaType,
  checkAttachments,
  isImageMediaType,
  isPlayableVideo,
} from './attachments.js';

const file = (name: string, size: number, type = 'text/plain') => ({ name, size, type });

describe('送る前の検査の上限の値', () => {
  it('core の既定（サーバの契約）と同じ値で、値そのものも固定する（画像 5 MiB / その他 25 MiB / 10 個 / 合計 50 MiB）', () => {
    const MIB = 1024 * 1024;
    expect(ATTACHMENT_IMAGE_MAX_BYTES).toBe(5 * MIB);
    expect(ATTACHMENT_OTHER_MAX_BYTES).toBe(25 * MIB);
    expect(ATTACHMENT_MAX_COUNT).toBe(10);
    expect(ATTACHMENT_TOTAL_MAX_BYTES).toBe(50 * MIB);
    expect(DEFAULT_ATTACHMENT_CHECK_LIMITS).toEqual({
      maxImageBytes: DEFAULT_ATTACHMENT_LIMITS.maxImageBytes,
      maxFileBytes: DEFAULT_ATTACHMENT_LIMITS.maxFileBytes,
      maxLargeFileBytes: 0,
      maxPerMessage: DEFAULT_ATTACHMENT_LIMITS.maxPerMessage,
      maxTotalBytes: DEFAULT_ATTACHMENT_LIMITS.maxTotalBytes,
    });
  });
});

describe('checkAttachments', () => {
  it('上限ちょうどは通し、1バイト超えは理由つきで断る（画像 5 MiB / その他 25 MiB）', () => {
    const { accepted, rejected } = checkAttachments(
      [],
      [
        file('a.png', ATTACHMENT_IMAGE_MAX_BYTES, 'image/png'),
        file('b.png', ATTACHMENT_IMAGE_MAX_BYTES + 1, 'image/png'),
        file('c.pdf', ATTACHMENT_OTHER_MAX_BYTES, 'application/pdf'),
        file('d.pdf', ATTACHMENT_OTHER_MAX_BYTES + 1, 'application/pdf'),
      ],
    );
    expect(accepted.map((f) => f.name)).toEqual(['a.png', 'c.pdf']);
    expect(rejected.map((r) => r.name)).toEqual(['b.png', 'd.pdf']);
    expect(rejected[0]?.reason).toBe('画像は 1 つ 5 MiB まで（5,242,881 バイトある）');
    expect(rejected[1]?.reason).toBe('ファイルは 1 つ 25 MiB まで（26,214,401 バイトある）');
  });

  it('個数は 10 個まで（すでに添えた分も数える）', () => {
    const existing = Array.from({ length: ATTACHMENT_MAX_COUNT - 1 }, (_, i) => file(`e${i}`, 1));
    const { accepted, rejected } = checkAttachments(existing, [file('x', 1), file('y', 1)]);
    expect(accepted.map((f) => f.name)).toEqual(['x']);
    expect(rejected).toEqual([{ name: 'y', reason: '1 発言に添えられるのは 10 個まで（11 個）' }]);
  });

  it('合計は 50 MiB まで', () => {
    const big = ATTACHMENT_OTHER_MAX_BYTES;
    const { accepted, rejected } = checkAttachments(
      [file('e', big)],
      [file('a', big), file('b', 1)],
    );
    expect(accepted.map((f) => f.name)).toEqual(['a']);
    expect(rejected[0]?.reason).toBe('1 発言の合計は 50 MiB まで（52,428,801 バイトある）');
  });

  it('空のファイルは断る', () => {
    expect(checkAttachments([], [file('z', 0)]).rejected[0]?.reason).toContain('空');
  });
});

describe('デーモンの上限を渡したとき（#3204）', () => {
  const MIB = 1024 * 1024;
  const limits = {
    maxImageBytes: 40 * MIB,
    maxFileBytes: 200 * MIB,
    maxLargeFileBytes: 0,
    maxPerMessage: 2,
    maxTotalBytes: 100 * MIB,
  };
  const sized = (name: string, size: number, type = 'application/octet-stream') => ({
    name,
    size,
    type,
  });

  it('既定値を超え、渡した上限の内側にあるものは通す', () => {
    const { accepted, rejected } = checkAttachments(
      [],
      [sized('a.png', 6 * MIB, 'image/png'), sized('b.bin', 26 * MIB)],
      limits,
    );
    expect(accepted.map((f) => f.name)).toEqual(['a.png', 'b.bin']);
    expect(rejected).toEqual([]);
  });

  it('渡した上限（個数・大きさ・合計）で断る。理由の数字も渡した値', () => {
    const r = checkAttachments(
      [sized('e', MIB)],
      [sized('big.png', 41 * MIB, 'image/png'), sized('x', 1), sized('y', 1)],
      limits,
    );
    expect(r.rejected[0]?.reason).toBe('画像は 1 つ 40 MiB まで（41.0 MiB ある）');
    expect(r.accepted.map((f) => f.name)).toEqual(['x']);
    expect(r.rejected[1]?.reason).toBe('1 発言に添えられるのは 2 個まで（3 個）');
  });

  it('渡さなければ既定値', () => {
    expect(checkAttachments([], [sized('a.png', 6 * MIB, 'image/png')]).rejected).toHaveLength(1);
  });
});

describe('型の判定', () => {
  it('画像は4種だけ。型が空なら octet-stream', () => {
    expect(isImageMediaType('IMAGE/PNG')).toBe(true);
    expect(isImageMediaType('image/svg+xml')).toBe(false);
    expect(attachmentMediaType({ type: '' })).toBe('application/octet-stream');
    expect(attachmentMediaType({ type: 'text/csv' })).toBe('text/csv');
  });

  it('その場で再生する動画は mp4・webm・ogg だけ（大小文字は問わない）', () => {
    expect(isPlayableVideo('video/mp4')).toBe(true);
    expect(isPlayableVideo('VIDEO/WEBM')).toBe(true);
    expect(isPlayableVideo('video/ogg')).toBe(true);
    expect(isPlayableVideo('video/quicktime')).toBe(false);
    expect(isPlayableVideo('video/x-matroska')).toBe(false);
    expect(isPlayableVideo('audio/mpeg')).toBe(false);
  });
});

describe('上限に null を渡したとき（#3204）', () => {
  it('既定値で検査する（古いデーモンの 404）', () => {
    const big = { name: 'a.png', size: 6 * 1024 * 1024, type: 'image/png' };
    expect(checkAttachments([], [big], null).rejected).toHaveLength(1);
  });
});
