import { assertNoNul } from '@alteroid/core';
import type {
  ConversationArchiveRead,
  ConversationArchiveRecord,
  ConversationArchiveStore,
  ConversationArchiveThrough,
} from '@alteroid/core';
import { eq } from 'drizzle-orm';

import type { Db } from './db.js';
import { conversationArchive } from './schema.js';

// 読んでから書く形にしない: 1文の upsert で決める（並行2本でも行は1つ）
export class PgConversationArchiveStore implements ConversationArchiveStore {
  readonly #db: Db;

  constructor(db: Db) {
    this.#db = db;
  }

  async read(): Promise<ConversationArchiveRead> {
    const rows = await this.#db.select().from(conversationArchive);
    const records: Record<string, ConversationArchiveRecord> = {};
    for (const row of rows) {
      records[row.conversationId] = {
        through: { id: row.throughId, at: row.throughAt.toISOString() },
        archivedAt: row.archivedAt.toISOString(),
      };
    }
    return { state: 'ok', records };
  }

  async archive(
    conversationId: string,
    through: ConversationArchiveThrough,
  ): Promise<ConversationArchiveRecord> {
    assertNoNul('conversation.id', conversationId);
    const values = {
      throughId: through.id,
      throughAt: new Date(through.at),
      archivedAt: new Date(),
    };
    const rows = await this.#db
      .insert(conversationArchive)
      .values({ conversationId, ...values })
      .onConflictDoUpdate({ target: conversationArchive.conversationId, set: values })
      .returning();
    const row = rows[0];
    if (row === undefined) throw new Error('conversation_archive への書き込みが行を返さなかった');
    return {
      through: { id: row.throughId, at: row.throughAt.toISOString() },
      archivedAt: row.archivedAt.toISOString(),
    };
  }

  async unarchive(conversationId: string): Promise<void> {
    // NUL を含む鍵は書けない（`archive` が断る）ので、消すものも無い。DB へ渡すとエラーになるため、ここで返す
    if (conversationId.includes('\u0000')) return;
    await this.#db
      .delete(conversationArchive)
      .where(eq(conversationArchive.conversationId, conversationId));
  }
}
