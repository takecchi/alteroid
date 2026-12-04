import {
  createManagerPool,
  createMemoryStores,
  createRunnerRegistry,
  fakeCloneHost,
  type JobStore,
  type PendingApproval,
} from '@alteroid/core';
import { createFsStores } from '@alteroid/storage-fs';
import { createPgStoresFromDb } from '@alteroid/storage-pg';
import { beforeAll, describe, expect, it } from 'vitest';

import { makeTempDir } from '../../../vitest.tmpdir.js';

import { createApp } from './app.js';
import { createMigratedPglite, migratedTemplate } from './pglite-template.test-support.js';

const ATTACHMENTS = [
  {
    id: 'att-image',
    name: 'screenshot.png',
    mediaType: 'image/png',
    size: 1234,
    sha256: 'a'.repeat(64),
  },
  {
    id: 'att-file',
    name: 'report.pdf',
    mediaType: 'application/pdf',
    size: 98_765,
    sha256: 'b'.repeat(64),
  },
];

const withAttachments: PendingApproval = {
  id: 'ap-attach',
  createdAt: '2026-12-04T00:00:00.000Z',
  question: 'この画面でよいか',
  attachments: ATTACHMENTS,
};

const withoutAttachments: PendingApproval = {
  id: 'ap-plain',
  createdAt: '2026-12-04T00:01:00.000Z',
  question: '添付の無い確認',
};

describe('PendingApproval の attachments（承認待ちの添付）', () => {
  beforeAll(async () => {
    await migratedTemplate();
  }, 30_000);

  const implementations: Array<[string, () => Promise<{ jobs: JobStore }>]> = [
    ['インメモリ実装', async () => createMemoryStores()],
    ['fs 実装', async () => createFsStores(await makeTempDir('alteroid-test-'))],
    [
      'pg 実装（PGlite）',
      async () => {
        const { db } = await createMigratedPglite();
        return createPgStoresFromDb(db);
      },
    ],
  ];

  it.each(implementations)('put/get/list で落ちない（移行なし）——%s', async (_label, open) => {
    const { jobs } = await open();
    await jobs.putApproval(withAttachments);
    await jobs.putApproval(withoutAttachments);

    expect(await jobs.getApproval('ap-attach')).toEqual(withAttachments);
    const listed = (await jobs.listApprovals({ pendingOnly: true })).entries;
    expect(listed.find((entry) => entry.id === 'ap-attach')?.attachments).toEqual(ATTACHMENTS);
    expect(listed.find((entry) => entry.id === 'ap-plain')).not.toHaveProperty('attachments');
  });

  it('GET /approvals と GET /approvals/:id が attachments を返す（添付の無い件には欄が付かない）', async () => {
    const stores = createMemoryStores();
    await stores.jobs.putApproval(withAttachments);
    await stores.jobs.putApproval(withoutAttachments);
    const app = createApp({
      clone: fakeCloneHost({
        managers: createManagerPool({ stores, post: () => {}, runners: createRunnerRegistry() }),
      }),
      stores,
      token: 'test-token',
      shutdown: () => {},
    });
    const get = (path: string) =>
      app.request(path, { headers: { authorization: 'Bearer test-token' } });

    const list = await get('/approvals');
    expect(list.status).toBe(200);
    const { approvals } = (await list.json()) as { approvals: PendingApproval[] };
    expect(approvals.find((entry) => entry.id === 'ap-attach')?.attachments).toEqual(ATTACHMENTS);
    expect(approvals.find((entry) => entry.id === 'ap-plain')).not.toHaveProperty('attachments');

    const one = await get('/approvals/ap-attach');
    expect(one.status).toBe(200);
    const { approval } = (await one.json()) as { approval: PendingApproval };
    expect(approval.attachments).toEqual(ATTACHMENTS);
  });
});
