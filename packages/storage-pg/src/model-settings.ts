import { assertNoNul } from '@alteroid/core';
import type { ModelSetting, ModelSettingStore, ModelSettingsRead } from '@alteroid/core';
import { eq } from 'drizzle-orm';

import type { Db } from './db.js';
import { modelSettings } from './schema.js';

// 読んでから書く形にしない: 1文の upsert で決める（並行2本でも行は1つ）
export class PgModelSettingStore implements ModelSettingStore {
  readonly #db: Db;

  constructor(db: Db) {
    this.#db = db;
  }

  async read(): Promise<ModelSettingsRead> {
    const rows = await this.#db.select().from(modelSettings);
    const settings: Record<string, ModelSetting> = {};
    for (const row of rows) {
      settings[row.layer] = {
        model: row.model,
        updatedAt: row.updatedAt.toISOString(),
        updatedBy: row.updatedBy,
      };
    }
    return { state: 'ok', settings };
  }

  async set(layer: string, input: { model: string; updatedBy: string }): Promise<ModelSetting> {
    assertNoNul('model_setting.layer', layer);
    assertNoNul('model_setting.model', input.model);
    assertNoNul('model_setting.updated_by', input.updatedBy);
    const values = { model: input.model, updatedBy: input.updatedBy, updatedAt: new Date() };
    const rows = await this.#db
      .insert(modelSettings)
      .values({ layer, ...values })
      .onConflictDoUpdate({ target: modelSettings.layer, set: values })
      .returning();
    const row = rows[0];
    if (row === undefined) throw new Error('model_settings への書き込みが行を返さなかった');
    return {
      model: row.model,
      updatedAt: row.updatedAt.toISOString(),
      updatedBy: row.updatedBy,
    };
  }

  async remove(layer: string): Promise<void> {
    // NUL を含む鍵は書けない（`set` が断る）ので、外すものも無い。DB へ渡すとエラーになるため、ここで返す
    if (layer.includes('\u0000')) return;
    await this.#db.delete(modelSettings).where(eq(modelSettings.layer, layer));
  }
}
