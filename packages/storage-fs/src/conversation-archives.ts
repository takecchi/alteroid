import { mkdir, readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import { assertNoNul } from '@alteroid/core';
import type {
  ConversationArchiveRead,
  ConversationArchiveRecord,
  ConversationArchiveStore,
  ConversationArchiveThrough,
} from '@alteroid/core';
import { z } from 'zod';

import { writeFileAtomic } from './atomic.js';
import { withPathLock } from './file-lock.js';

const recordSchema = z.object({
  through: z.object({ id: z.string().min(1), at: z.string().datetime({ offset: true }) }),
  archivedAt: z.string().datetime({ offset: true }),
});

const fileSchema = z.object({
  conversations: z.record(z.string(), recordSchema),
});

type FileContent = z.output<typeof fileSchema>;

// 書くのは `withPathLock` の中で読み直してから: 読んでから書くまでに別の入口が足した記録を、古い内容で踏み戻さないため
export class FsConversationArchiveStore implements ConversationArchiveStore {
  readonly #path: string;

  constructor(dir: string) {
    this.#path = join(dir, 'conversation-archives.json');
  }

  async #load(): Promise<
    { state: 'ok'; content: FileContent } | { state: 'unreadable'; reason: string }
  > {
    let raw: string;
    try {
      raw = await readFile(this.#path, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        return { state: 'ok', content: { conversations: {} } };
      }
      return { state: 'unreadable', reason: describeError(error) };
    }
    let json: unknown;
    try {
      json = JSON.parse(raw);
    } catch (error) {
      return { state: 'unreadable', reason: `JSON として読めない: ${describeError(error)}` };
    }
    const parsed = fileSchema.safeParse(json);
    if (!parsed.success) {
      const fields = parsed.error.issues.map((issue) => issue.path.join('.') || '(根)');
      return { state: 'unreadable', reason: `不正な欄: ${[...new Set(fields)].join(', ')}` };
    }
    return { state: 'ok', content: parsed.data };
  }

  async read(): Promise<ConversationArchiveRead> {
    const loaded = await this.#load();
    if (loaded.state === 'unreadable') return loaded;
    return { state: 'ok', records: loaded.content.conversations };
  }

  async archive(
    conversationId: string,
    through: ConversationArchiveThrough,
  ): Promise<ConversationArchiveRecord> {
    assertNoNul('conversation.id', conversationId);
    await mkdir(dirname(this.#path), { recursive: true });
    return withPathLock(this.#path, async () => {
      const loaded = await this.#load();
      // 読めないファイルはこの会話の記録で書き直す: 既読の記録（`FsConversationReadStore.advance`）と同じ。
      // 失う記録は「アーカイブ済み」の印だけで、会話は一覧へ戻る（隠しすぎない側）
      const content: FileContent = loaded.state === 'ok' ? loaded.content : { conversations: {} };
      const record: ConversationArchiveRecord = {
        through: { id: through.id, at: through.at },
        archivedAt: new Date().toISOString(),
      };
      await this.#write({
        conversations: { ...content.conversations, [conversationId]: record },
      });
      return record;
    });
  }

  async unarchive(conversationId: string): Promise<void> {
    await mkdir(dirname(this.#path), { recursive: true });
    await withPathLock(this.#path, async () => {
      const loaded = await this.#load();
      // 読めないファイルは書き換えない: どれも既にアーカイブ済みとして扱われておらず、壊れた中身を調べる手がかりを黙って消さないため
      if (loaded.state === 'unreadable') return;
      if (!Object.hasOwn(loaded.content.conversations, conversationId)) return;
      const rest = Object.entries(loaded.content.conversations).filter(
        ([id]) => id !== conversationId,
      );
      await this.#write({ conversations: Object.fromEntries(rest) });
    });
  }

  async #write(content: FileContent): Promise<void> {
    await writeFileAtomic(this.#path, `${JSON.stringify(content, null, 2)}\n`);
  }
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
