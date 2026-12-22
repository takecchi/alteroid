import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { verifyModelSettingStoreContract } from '@alteroid/core/contracts';
import { beforeEach, describe, expect, it } from 'vitest';

import { makeTempDir } from '../../../vitest.tmpdir.js';

import { createFsStores } from './index.js';

let root: string;
let stores: ReturnType<typeof createFsStores>;

beforeEach(async () => {
  root = await makeTempDir('alteroid-test-');
  stores = createFsStores(root);
});

const FILE = (): string => join(root, 'jobs', 'model-settings.json');

describe('FsModelSettingStore', () => {
  it('器の契約（3実装で同じことを測る）', async () => {
    await verifyModelSettingStoreContract(stores.modelSettings);
  });

  it('器を作り直しても指定が残る', async () => {
    await stores.modelSettings.set('worker', { model: 'claude-sonnet-5-5', updatedBy: 'operator' });
    const reopened = createFsStores(root);
    expect(await reopened.modelSettings.read()).toMatchObject({
      state: 'ok',
      settings: { worker: { model: 'claude-sonnet-5-5', updatedBy: 'operator' } },
    });
  });

  it('壊れたファイルは「指定が無い」ではなく「読めない」。外しても書き換えず、指定し直せば書き直す', async () => {
    await mkdir(join(root, 'jobs'), { recursive: true });
    await writeFile(FILE(), '{ not json', 'utf8');
    expect((await stores.modelSettings.read()).state).toBe('unreadable');
    await stores.modelSettings.remove('clone');
    expect(await readFile(FILE(), 'utf8')).toBe('{ not json');

    await stores.modelSettings.set('clone', { model: 'opus', updatedBy: 'operator' });
    expect(await stores.modelSettings.read()).toMatchObject({
      state: 'ok',
      settings: { clone: { model: 'opus' } },
    });
  });

  it('形の合わないファイルも「読めない」', async () => {
    await mkdir(join(root, 'jobs'), { recursive: true });
    await writeFile(FILE(), JSON.stringify({ settings: { clone: { model: '' } } }), 'utf8');
    expect((await stores.modelSettings.read()).state).toBe('unreadable');
  });
});
