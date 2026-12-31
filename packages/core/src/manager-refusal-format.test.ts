import { describe, expect, it } from 'vitest';

import { managerRefusalOf } from './manager-refusal-format.js';
import type { JobStatus } from './schema.js';

// クローンへの注記・Web UI・CLI が同じこれを読んで「安全分類器に止められたか」「止める手順が要るか」を決める（#7062）。
// 文言は各面が持つので、ここで縛るのは判定だけ。

const REFUSED = {
  code: 'success',
  via: 'result_is_error',
  at: '2026-12-31T00:00:00.000Z',
  refusal: { category: 'reasoning_extraction' },
};

describe('managerRefusalOf', () => {
  it('refusal が無い失敗・失敗が無い回（undefined / null）は null（今までどおりの文を出させる）', () => {
    // 台帳の `lastFailure` と同じ形（refusal は省略可）で渡す
    const quota: { code: string; via: string; refusal?: { category: string | null } } = {
      code: 'success/429',
      via: 'result_is_error',
    };
    expect(managerRefusalOf(quota, 'done')).toBeNull();
    expect(managerRefusalOf(undefined, 'done')).toBeNull();
    expect(managerRefusalOf(null, 'done')).toBeNull();
  });

  it('生きている3値（running / waiting_human / done）は alreadyEnded: false（止めてから後継を立てる）', () => {
    for (const status of ['running', 'waiting_human', 'done'] as const) {
      expect(managerRefusalOf(REFUSED, status)).toEqual({
        category: 'reasoning_extraction',
        alreadyEnded: false,
      });
    }
  });

  it('終端した3値（stopped / failed / lost）は alreadyEnded: true（後継を立てるだけ）', () => {
    for (const status of ['stopped', 'failed', 'lost'] as const) {
      expect(managerRefusalOf(REFUSED, status)?.alreadyEnded).toBe(true);
    }
  });

  it('category が付かなかった回は null のまま運ぶ（作り物を載せない）', () => {
    expect(managerRefusalOf({ ...REFUSED, refusal: { category: null } }, 'done')).toEqual({
      category: null,
      alreadyEnded: false,
    });
  });

  it('知らない status（版のずれ）は終端と決めつけない: 止める手順を案内する側へ倒す', () => {
    expect(managerRefusalOf(REFUSED, 'paused' as JobStatus)?.alreadyEnded).toBe(false);
  });
});
