import { describe, expect, it } from 'vitest';

import {
  SKIP_PRECOMPACT_THRESHOLD_BYTES,
  classifySessionEntry,
  selectResumeSeed,
  sessionEntryLineBytes,
} from './resume-seed.js';

const boundary = { parentUuid: null, type: 'system', subtype: 'compact_boundary', uuid: 'b' };
const partial = {
  parentUuid: 'x',
  type: 'system',
  subtype: 'compact_boundary',
  compactMetadata: { preservedSegment: { headUuid: 'h' } },
};
const chain = (id: string, pad = '') => ({ parentUuid: 'p', type: 'user', uuid: id, pad });
const title = { type: 'custom-title', customTitle: 'T' };

/** 行のバイトがちょうど `bytes` になる chain の行。 */
function chainOfBytes(id: string, bytes: number) {
  const base = sessionEntryLineBytes(chain(id));
  return chain(id, 'x'.repeat(bytes - base));
}

describe('classifySessionEntry', () => {
  it('compact_boundary は boundary、部分要約の印を持てば partial_boundary', () => {
    expect(classifySessionEntry(boundary)).toBe('boundary');
    expect(classifySessionEntry({ ...boundary, compactMetadata: { trigger: 'auto' } })).toBe(
      'boundary',
    );
    expect(classifySessionEntry(partial)).toBe('partial_boundary');
    expect(
      classifySessionEntry({ ...boundary, compactMetadata: { preservedMessages: ['a'] } }),
    ).toBe('partial_boundary');
  });

  it('parentUuid をキーとして持たない行は nonchain、null でも持っていれば chain', () => {
    expect(classifySessionEntry(title)).toBe('nonchain');
    expect(classifySessionEntry({ type: 'user', parentUuid: null })).toBe('chain');
    expect(classifySessionEntry(chain('a'))).toBe('chain');
  });
});

describe('selectResumeSeed', () => {
  it('合計がちょうど閾値なら全部返す', () => {
    const rest = chainOfBytes(
      'r',
      SKIP_PRECOMPACT_THRESHOLD_BYTES -
        sessionEntryLineBytes(boundary) -
        sessionEntryLineBytes(chain('a')),
    );
    const entries = [chain('a'), boundary, rest];
    const total = entries.reduce((sum, entry) => sum + sessionEntryLineBytes(entry), 0);
    expect(total).toBe(SKIP_PRECOMPACT_THRESHOLD_BYTES);
    expect(selectResumeSeed(entries)).toEqual(entries);
  });

  it('1バイトでも超えたら、最後の boundary より前は nonchain だけ残す', () => {
    const head = chainOfBytes('head', SKIP_PRECOMPACT_THRESHOLD_BYTES);
    const entries = [head, title, chain('c'), boundary, chain('after'), title];
    expect(selectResumeSeed(entries)).toEqual([title, boundary, chain('after'), title]);
  });

  it('partial_boundary では切らない（その手前に boundary が無ければ全部）', () => {
    const entries = [chainOfBytes('head', SKIP_PRECOMPACT_THRESHOLD_BYTES), title, partial];
    expect(selectResumeSeed(entries)).toEqual(entries);
  });

  it('最後の boundary で切る（古い boundary と partial は数えない）', () => {
    const second = { ...boundary, uuid: 'b2' };
    const entries = [
      chainOfBytes('head', SKIP_PRECOMPACT_THRESHOLD_BYTES),
      boundary,
      chain('mid'),
      partial,
      title,
      second,
      chain('tail'),
    ];
    expect(selectResumeSeed(entries)).toEqual([title, second, chain('tail')]);
  });

  it('boundary が無ければ超えていても全部', () => {
    const entries = [chainOfBytes('head', SKIP_PRECOMPACT_THRESHOLD_BYTES + 10), title];
    expect(selectResumeSeed(entries)).toEqual(entries);
  });
});
