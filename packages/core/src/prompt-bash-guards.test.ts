import { describe, expect, it } from 'vitest';

import { BASH_SHAPE_SUMMARIES } from './bash-shape-guard.js';
import { WAIT_GUARD_SUMMARIES } from './bash-wait-guard.js';
import { buildManagerSystemPrompt } from './prompt.js';

const MANAGER_INPUT = { managerId: 'mgr-test' } as const;
const SHAPE_HEADING = '# この器で断られる Bash の形';
const CLASSIFIER_HEADING = '# 分類器に止められやすい Bash の形';
const WAIT_HEADING = '# この器で断られる Bash の待ちの形';

describe('歯が断る Bash の形をプロンプトに載せる（#5017）', () => {
  const builders = [
    [
      '担当',
      (g?: { shape: boolean; wait: boolean }) =>
        buildManagerSystemPrompt({
          ...MANAGER_INPUT,
          ...(g === undefined ? {} : { bashGuards: g }),
        }),
    ],
    // 経緯: かつては ['作業者', buildWorkerPrompt] の行も同じ歯の検査を通していた。作業者のプロンプトは alteroid が持たなくなった
    // （標準のサブエージェント。2026-12-24）ので行ごと外した。担当（マネージャー）の検査はそのまま残る
  ] as const;

  for (const [label, build] of builders) {
    describe(label, () => {
      it('渡さない・どちらも偽なら、1文字も変わらない', () => {
        const base = build();
        expect(build({ shape: false, wait: false })).toBe(base);
        expect(base).not.toContain('この器で断られる');
      });

      it('形の歯が on なら、全部の形の要約が載り、待ちの形の節は載らない', () => {
        const prompt = build({ shape: true, wait: false });
        expect(prompt.startsWith(build())).toBe(true);
        expect(prompt).toContain(SHAPE_HEADING);
        expect(prompt).not.toContain(WAIT_HEADING);
        for (const { shape, instead } of Object.values(BASH_SHAPE_SUMMARIES)) {
          expect(prompt).toContain(`- ${shape} → ${instead}`);
        }
        expect(prompt).toContain(
          'この器では、次の形の Bash は1回ごとに断られる（打つと、その呼び出しだけが拒否されて理由が返る）。最初から右の書き方で打つこと。',
        );
      });

      it('待ちの歯が ask / deny なら、待ちの形の要約が載り、形の節は載らない', () => {
        const prompt = build({ shape: false, wait: true });
        expect(prompt.startsWith(build())).toBe(true);
        expect(prompt).toContain(WAIT_HEADING);
        expect(prompt).not.toContain(SHAPE_HEADING);
        for (const { shape, instead } of Object.values(WAIT_GUARD_SUMMARIES)) {
          expect(prompt).toContain(`- ${shape} → ${instead}`);
        }
      });

      // 元は「形の歯が off（shapeOff）なら、分類器の短い節（4行）が載り、歯の一覧は載らない」ほか3本が、
      // 「分類器に止められやすい Bash の形」の節の有無を縛っていた。反転（#7034）: その節は人間が使う Claude Code にも無い物なので外した。
      // 形の歯が off のとき（`shapeOff` を渡しても渡さなくても）は何も載らず、待ちの歯の節だけが載ることを縛る。
      it('形の歯が off なら、分類器の節も歯の一覧も載らない（`shapeOff` の欄は無い）', () => {
        const off = build({ shape: false, wait: false });
        expect(off).toBe(build());
        expect(off).not.toContain(CLASSIFIER_HEADING);
        expect(off).not.toContain('分類器');
        expect(off).not.toContain(SHAPE_HEADING);
      });

      it('形の歯が off で待ちの歯が on なら、待ちの節だけが載り、分類器の節は載らない', () => {
        const prompt = build({ shape: false, wait: true });
        expect(prompt).toContain(WAIT_HEADING);
        expect(prompt).not.toContain(CLASSIFIER_HEADING);
      });

      it('形の歯が on なら、既定の呼び出しに分類器の節は載らない', () => {
        expect(build({ shape: true, wait: true })).not.toContain(CLASSIFIER_HEADING);
      });

      it('両方 on なら、形の節の後ろに待ちの節が載る', () => {
        const prompt = build({ shape: true, wait: true });
        expect(prompt.indexOf(SHAPE_HEADING)).toBeGreaterThan(-1);
        expect(prompt.indexOf(WAIT_HEADING)).toBeGreaterThan(prompt.indexOf(SHAPE_HEADING));
      });
    });
  }
});
