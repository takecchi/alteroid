import { describe, expect, it } from 'vitest';

import {
  DENIAL_ASK_AFTER_ANSWER_PARAGRAPH,
  DENIAL_ASK_AFTER_ANSWER_PARAGRAPH_BASH_RULE,
} from './classifier-denial-streak.js';
import { askDeliveryOf } from './manager-waiting.js';
import { buildDenialAskSummary } from './runner-permission-denied-text.js';
import { READING, readingRef } from './turn-readings.js';

// 分類器が使えなかった回の 2 回目の確認（#7002）は、書き出しが変わっても分類器の拒否の確認として配られる:
// 許可確認向けの参照（permissionAfterAnswer）は足さず、固定の段落を参照へ置き換える。
describe('askDeliveryOf: 判定できなかった回の確認', () => {
  it.each([
    [
      'Bash（一時規則を足せる）',
      true,
      DENIAL_ASK_AFTER_ANSWER_PARAGRAPH_BASH_RULE,
      READING.denialAfterAnswerBashRule,
    ],
    ['Bash 以外（足せない）', false, DENIAL_ASK_AFTER_ANSWER_PARAGRAPH, READING.denialAfterAnswer],
  ])('%s', (_name, ruleable, paragraph, reading) => {
    for (const streak of [null, '連続の段落']) {
      const summary = buildDenialAskSummary(
        streak,
        '担当',
        'Bash',
        ruleable,
        'Classifier unavailable',
        'git push',
        true,
      );
      const { text, markup } = askDeliveryOf('permission', summary);
      expect(markup).toBe('none');
      expect(text).toContain(readingRef(reading));
      expect(text).not.toContain(paragraph);
      expect(text).not.toContain(readingRef(READING.permissionAfterAnswer));
      expect(text).toContain('判定できなかった');
      expect(text).toContain('理由: Classifier unavailable');
    }
  });
});
