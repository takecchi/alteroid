import { mkdir, readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import { assertNoNul, modelSettingSchema } from '@alteroid/core';
import type { ModelSetting, ModelSettingStore, ModelSettingsRead } from '@alteroid/core';
import { z } from 'zod';

import { writeFileAtomic } from './atomic.js';
import { withPathLock } from './file-lock.js';

const fileSchema = z.object({
  settings: z.record(z.string(), modelSettingSchema),
});

type FileContent = z.output<typeof fileSchema>;

// 書くのは `withPathLock` の中で読み直してから: 読んでから書くまでに別の入口が足した指定を、古い内容で踏み戻さないため
export class FsModelSettingStore implements ModelSettingStore {
  readonly #path: string;

  constructor(dir: string) {
    this.#path = join(dir, 'model-settings.json');
  }

  async #load(): Promise<
    { state: 'ok'; content: FileContent } | { state: 'unreadable'; reason: string }
  > {
    let raw: string;
    try {
      raw = await readFile(this.#path, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        return { state: 'ok', content: { settings: {} } };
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

  async read(): Promise<ModelSettingsRead> {
    const loaded = await this.#load();
    if (loaded.state === 'unreadable') return loaded;
    return { state: 'ok', settings: loaded.content.settings };
  }

  async set(layer: string, input: { model: string; updatedBy: string }): Promise<ModelSetting> {
    assertNoNul('model_setting.layer', layer);
    assertNoNul('model_setting.model', input.model);
    assertNoNul('model_setting.updated_by', input.updatedBy);
    await mkdir(dirname(this.#path), { recursive: true });
    return withPathLock(this.#path, async () => {
      const loaded = await this.#load();
      // 読めないファイルはこの層の指定で書き直す: 人間が指定し直して直せる道を残す（読めないままは `read()` が `unreadable` で言い続ける）
      const content: FileContent = loaded.state === 'ok' ? loaded.content : { settings: {} };
      const record: ModelSetting = {
        model: input.model,
        updatedAt: new Date().toISOString(),
        updatedBy: input.updatedBy,
      };
      await this.#write({ settings: { ...content.settings, [layer]: record } });
      return record;
    });
  }

  async remove(layer: string): Promise<void> {
    await mkdir(dirname(this.#path), { recursive: true });
    await withPathLock(this.#path, async () => {
      const loaded = await this.#load();
      // 読めないファイルは書き換えない: 壊れた中身を調べる手がかりを黙って消さない
      if (loaded.state === 'unreadable') return;
      if (!Object.hasOwn(loaded.content.settings, layer)) return;
      const rest = Object.entries(loaded.content.settings).filter(([name]) => name !== layer);
      await this.#write({ settings: Object.fromEntries(rest) });
    });
  }

  async #write(content: FileContent): Promise<void> {
    await writeFileAtomic(this.#path, `${JSON.stringify(content, null, 2)}\n`);
  }
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
