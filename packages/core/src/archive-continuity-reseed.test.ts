import { describe, expect, it } from 'vitest';

import {
  classifyArchiveContinuity,
  classifyArchiveContinuityYielding,
  describeArchiveContinuityForJournal,
  fingerprintArchiveBody,
  tallyArchiveContinuity,
} from './archive-continuity.js';

// 前の器の最後の退避（PG から置き直す前の、バイト単位で別の形）と、器が置いた材料
const PREVIOUS_BODY = '{"a":1,"b":2}\n';
const SEED = '{"b":2,"a":1}\n{"extra":true}\n';

const previous = { id: 'p1', ...fingerprintArchiveBody(PREVIOUS_BODY) };
const seedPrint = fingerprintArchiveBody(SEED);
const reseed = { chars: seedPrint.bodyChars, md5: seedPrint.bodyMd5 };

type Classify = (
  previous: Parameters<typeof classifyArchiveContinuity>[0],
  body: string,
  options?: Parameters<typeof classifyArchiveContinuity>[2],
) => Promise<ReturnType<typeof classifyArchiveContinuity>>;

const variants: [string, Classify][] = [
  ['同期版', async (p, b, o) => classifyArchiveContinuity(p, b, o)],
  ['Yielding 版', (p, b, o) => classifyArchiveContinuityYielding(p, b, o)],
];

describe.each(variants)('置き直しの判定（%s）', (_name, classify) => {
  it('reseed が在り、本文がその材料で始まれば reseeded（comparedTo は前の id）。日誌の行は無い', async () => {
    const body = `${SEED}{"next":1}\n`;
    const verdict = await classify(previous, body, { reseed });
    expect(verdict).toEqual({ continuity: 'reseeded', comparedTo: 'p1' });
    expect(
      describeArchiveContinuityForJournal({
        caller: 'テスト',
        sessionId: 's',
        continuity: verdict.continuity,
        comparedTo: verdict.comparedTo,
        bodyChars: body.length,
      }),
    ).toBeNull();
  });

  it('reseed が無く前と合わなければ diverged で、障害の通知の文言が出る', async () => {
    const body = `${SEED}{"next":1}\n`;
    const verdict = await classify(previous, body);
    expect(verdict).toEqual({ continuity: 'diverged', comparedTo: 'p1' });
    expect(
      describeArchiveContinuityForJournal({
        caller: 'テスト',
        sessionId: 's',
        continuity: verdict.continuity,
        comparedTo: verdict.comparedTo,
        bodyChars: body.length,
      }),
    ).toContain('continuity=diverged');
  });

  it('reseed は在るが本文がその材料で始まらなければ diverged で、通知が出る', async () => {
    const body = `{"other":1}\n${SEED}`;
    const verdict = await classify(previous, body, { reseed });
    expect(verdict).toEqual({ continuity: 'diverged', comparedTo: 'p1' });
    expect(
      describeArchiveContinuityForJournal({
        caller: 'テスト',
        sessionId: 's',
        continuity: verdict.continuity,
        comparedTo: verdict.comparedTo,
        bodyChars: body.length,
      }),
    ).toContain('continuity=diverged');
  });

  it('本文が reseed.chars より短ければ一致としない', async () => {
    const verdict = await classify(previous, SEED.slice(0, SEED.length - 1), { reseed });
    expect(verdict.continuity).toBe('diverged');
  });

  it('前と先頭が合えば、reseed が在っても continues', async () => {
    const verdict = await classify(previous, `${PREVIOUS_BODY}{"more":1}\n`, { reseed });
    expect(verdict).toEqual({ continuity: 'continues', comparedTo: 'p1' });
  });

  it('前が無ければ first、前の指紋が欠ければ unknown（reseed が在っても変わらない）', async () => {
    expect(await classify(null, SEED, { reseed })).toEqual({ continuity: 'first' });
    expect(await classify({ id: 'p0' }, SEED, { reseed })).toEqual({
      continuity: 'unknown',
      comparedTo: 'p0',
    });
  });
});

describe('Yielding 版の置き直しの照合', () => {
  it('割って計算する長さ（1MB 超）でも、同期版と同じ答えになる', async () => {
    const big = `${'あ😀'.repeat(700_000)}\n`;
    const bigPrint = fingerprintArchiveBody(big);
    const bigReseed = { chars: bigPrint.bodyChars, md5: bigPrint.bodyMd5 };
    const body = `${big}tail\n`;
    expect(await classifyArchiveContinuityYielding(previous, body, { reseed: bigReseed })).toEqual(
      classifyArchiveContinuity(previous, body, { reseed: bigReseed }),
    );
    expect(classifyArchiveContinuity(previous, body, { reseed: bigReseed }).continuity).toBe(
      'reseeded',
    );
  });
});

describe('tallyArchiveContinuity', () => {
  it('reseeded を continues / diverged に畳まず、別に数える', () => {
    expect(tallyArchiveContinuity(['first', 'reseeded', 'reseeded', 'continues'])).toEqual({
      first: 1,
      continues: 1,
      diverged: 0,
      unknown: 0,
      reseeded: 2,
      absent: 0,
    });
  });
});
