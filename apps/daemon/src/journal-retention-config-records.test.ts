import { describe, expect, it } from 'vitest';

import { readJournalRetentionConfig } from './journal-retention-config.js';

describe('退避・生ログの保持日数の環境変数', () => {
  it('既定は退避 7 日・生ログ 14 日', () => {
    const config = readJournalRetentionConfig({});

    expect(config.recordDays).toEqual({ archive: 7, sessionEntries: 14 });
    expect(config.notes).toEqual([]);
  });

  it('値は日数として読まれ、0 は「消さない」', () => {
    const config = readJournalRetentionConfig({
      ALTEROID_ARCHIVE_RETENTION_DAYS: '0',
      ALTEROID_SESSION_RETENTION_DAYS: '30',
    });

    expect(config.recordDays).toEqual({ archive: 0, sessionEntries: 30 });
  });

  it.each(['abc', '-1', 'NaN'])(
    '不正値 %j は既定へ倒し、notes で知らせる（0 にして消さない側へも倒さない）',
    (raw) => {
      const config = readJournalRetentionConfig({
        ALTEROID_ARCHIVE_RETENTION_DAYS: raw,
        ALTEROID_SESSION_RETENTION_DAYS: raw,
      });

      expect(config.recordDays).toEqual({ archive: 7, sessionEntries: 14 });
      expect(config.notes.some((note) => note.includes('ALTEROID_ARCHIVE_RETENTION_DAYS'))).toBe(
        true,
      );
      expect(config.notes.some((note) => note.includes('ALTEROID_SESSION_RETENTION_DAYS'))).toBe(
        true,
      );
    },
  );
});
