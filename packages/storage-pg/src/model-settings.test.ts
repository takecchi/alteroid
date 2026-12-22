import { verifyModelSettingStoreContract } from '@alteroid/core/contracts';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { Db } from './db.js';
import { createPgStoresFromDb, migrate, type PgStores } from './index.js';
import { createMigratedTestDb, type TestDbHandle } from './test-db.test-support.js';

let client: TestDbHandle;
let db: Db;
let stores: PgStores;

beforeEach(async () => {
  ({ client, db } = await createMigratedTestDb());
  stores = createPgStoresFromDb(db);
});

afterEach(async () => {
  await client.close();
});

describe('PgModelSettingStore', () => {
  it('器の契約（3実装で同じことを測る）', async () => {
    await verifyModelSettingStoreContract(stores.modelSettings);
  });

  it('migrate を2回通しても置いた指定が残る（create table if not exists が no-op）', async () => {
    await stores.modelSettings.set('manager', { model: 'claude-opus-5-5', updatedBy: 'operator' });
    await migrate(db);
    expect(await stores.modelSettings.read()).toMatchObject({
      state: 'ok',
      settings: { manager: { model: 'claude-opus-5-5', updatedBy: 'operator' } },
    });
  }, 30_000);
});
