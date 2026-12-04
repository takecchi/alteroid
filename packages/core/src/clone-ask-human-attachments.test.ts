import { describe, expect, it } from 'vitest';

import { setStderrSinkForTesting } from './dropped-record.js';
import { createMemoryStores } from './testing.js';
import { createCloneTools } from './tools.js';

const LIMITS = {
  maxImageBytes: 100,
  maxFileBytes: 50,
  maxLargeFileBytes: 0,
  maxPerMessage: 2,
  maxTotalBytes: 60,
  retentionDays: 30,
};

type Stores = ReturnType<typeof createMemoryStores>;

function harness(options: { conversationId?: string; putFails?: boolean } = {}) {
  const stores = createMemoryStores();
  const wrapped: Stores = options.putFails
    ? {
        ...stores,
        jobs: {
          ...stores.jobs,
          putApproval: async () => {
            throw new Error('ストアが落ちた（putApproval）');
          },
        },
      }
    : stores;
  const tools = createCloneTools({
    stores: wrapped,
    emit: () => undefined,
    memoryCause: () => 'clone',
    attachmentLimits: LIMITS,
    conversationId: () => options.conversationId,
  });
  return {
    stores,
    async call(name: string, args: Record<string, unknown>): Promise<string> {
      const found = tools.find((entry) => entry.name === name);
      const result = await found!.handler(args as never, {});
      return result.content.map((b) => (b.type === 'text' ? b.text : '')).join('');
    },
  };
}

async function putBytes(
  stores: Stores,
  name: string,
  extra: { kept?: boolean; conversationId?: string } = {},
) {
  return stores.attachments.put({
    name,
    mediaType: 'text/plain',
    bytes: new Uint8Array(10).fill(65),
    ...extra,
  });
}

async function pending(stores: Stores) {
  return (await stores.jobs.listApprovals({ pendingOnly: true })).entries;
}

describe('ask_human の attachments', () => {
  describe('宛先の会話が在るとき', () => {
    it('承認待ちに refs が入り、どこにも結ばれていない添付は会話へ結ばれる', async () => {
      const h = harness({ conversationId: 'conv-now' });
      const meta = await putBytes(h.stores, 'screenshot.txt');

      const out = await h.call('ask_human', { question: 'これでよいか', attachments: [meta.id] });

      const [approval] = await pending(h.stores);
      expect(approval?.attachments).toEqual([
        {
          id: meta.id,
          name: 'screenshot.txt',
          mediaType: 'text/plain',
          size: 10,
          sha256: meta.sha256,
        },
      ]);
      expect(out).toContain('添付 1 件つき');
      expect((await h.stores.attachments.getMeta(meta.id))?.conversationId).toBe('conv-now');
    });

    it('すでに別の会話へ結ばれた添付は結び直さず、そのまま添える', async () => {
      const h = harness({ conversationId: 'conv-now' });
      const meta = await putBytes(h.stores, 'old.txt', { conversationId: 'conv-other' });

      await h.call('ask_human', { question: 'これは？', attachments: [meta.id] });

      const [approval] = await pending(h.stores);
      expect(approval?.attachments?.map((ref) => ref.id)).toEqual([meta.id]);
      expect((await h.stores.attachments.getMeta(meta.id))?.conversationId).toBe('conv-other');
    });

    it('無い id が混ざると、承認待ちに積まずに断り、ほかの添付も結ばない', async () => {
      const h = harness({ conversationId: 'conv-now' });
      const meta = await putBytes(h.stores, 'a.txt');

      const out = await h.call('ask_human', {
        question: 'これでよいか',
        attachments: [meta.id, 'no-such-id'],
      });

      expect(out).toContain('承認待ちには積まなかった');
      expect(out).toContain('no-such-id');
      expect(await pending(h.stores)).toEqual([]);
      expect((await h.stores.attachments.getMeta(meta.id))?.conversationId).toBeUndefined();
    });

    it('個数の上限を超えたら、積まずに断る（人間の発言と同じ基準）', async () => {
      const h = harness({ conversationId: 'conv-now' });
      const ids = [];
      for (const name of ['a.txt', 'b.txt', 'c.txt']) ids.push((await putBytes(h.stores, name)).id);

      const out = await h.call('ask_human', { question: '多すぎる', attachments: ids });

      expect(out).toContain('承認待ちには積まなかった');
      expect(await pending(h.stores)).toEqual([]);
    });

    it('putApproval が落ちたら、新しく結んだ添付の結び付けを戻して投げ直す', async () => {
      const h = harness({ conversationId: 'conv-now', putFails: true });
      const meta = await putBytes(h.stores, 'a.txt');
      const kept = await putBytes(h.stores, 'bound.txt', { conversationId: 'conv-now' });
      setStderrSinkForTesting(() => undefined);
      try {
        await expect(
          h.call('ask_human', { question: 'これでよいか', attachments: [meta.id, kept.id] }),
        ).rejects.toThrow('未記録');
      } finally {
        setStderrSinkForTesting(null);
      }

      expect((await h.stores.attachments.getMeta(meta.id))?.conversationId).toBeUndefined();
      // 以前から同じ会話に結ばれていたものは戻さない
      expect((await h.stores.attachments.getMeta(kept.id))?.conversationId).toBe('conv-now');
    });
  });

  describe('宛先の会話が無いとき（結ぶ先が無い）', () => {
    it('どこにも結ばれておらず保存の印も無い添付は、積まずに断り、file_keep を案内する', async () => {
      const h = harness();
      const meta = await putBytes(h.stores, 'a.txt');

      const out = await h.call('ask_human', { question: 'これでよいか', attachments: [meta.id] });

      expect(out).toContain('承認待ちには積まなかった');
      expect(out).toContain('file_keep');
      expect(out).toContain(meta.id);
      expect(await pending(h.stores)).toEqual([]);
      expect((await h.stores.attachments.getMeta(meta.id))?.conversationId).toBeUndefined();
    });

    it('保存の印付きの添付は積める（何にも結ばない）', async () => {
      const h = harness();
      const meta = await putBytes(h.stores, 'keep.txt', { kept: true });

      const out = await h.call('ask_human', { question: 'これでよいか', attachments: [meta.id] });

      const [approval] = await pending(h.stores);
      expect(approval?.attachments?.map((ref) => ref.id)).toEqual([meta.id]);
      expect(approval).not.toHaveProperty('conversationId');
      expect(out).toContain('添付 1 件つき');
      expect((await h.stores.attachments.getMeta(meta.id))?.conversationId).toBeUndefined();
    });

    it('すでにどこかへ結ばれた添付は積める', async () => {
      const h = harness();
      const meta = await putBytes(h.stores, 'bound.txt', { conversationId: 'conv-other' });

      await h.call('ask_human', { question: 'これでよいか', attachments: [meta.id] });

      const [approval] = await pending(h.stores);
      expect(approval?.attachments?.map((ref) => ref.id)).toEqual([meta.id]);
    });

    it('無い id は断る（会話のときと同じ基準）', async () => {
      const h = harness();
      const out = await h.call('ask_human', { question: 'これでよいか', attachments: ['nope'] });
      expect(out).toContain('承認待ちには積まなかった');
      expect(out).toContain('nope');
      expect(await pending(h.stores)).toEqual([]);
    });
  });

  it('attachments が無い・空なら、承認待ちに attachments の欄は付かない', async () => {
    const h = harness({ conversationId: 'conv-now' });
    await h.call('ask_human', { question: '一つ目' });
    await h.call('ask_human', { question: '二つ目', attachments: [] });

    const rows = await pending(h.stores);
    expect(rows).toHaveLength(2);
    for (const row of rows) expect(row).not.toHaveProperty('attachments');
  });

  it('approvals_list の id 指定の全文に [添付 n件] と id・name・type・size が出る', async () => {
    const h = harness({ conversationId: 'conv-now' });
    const meta = await putBytes(h.stores, 'report.txt');
    await h.call('ask_human', { question: '見てほしい', attachments: [meta.id] });
    const [approval] = await pending(h.stores);

    const full = await h.call('approvals_list', { id: approval?.id });

    expect(full).toContain('[添付 1件]');
    expect(full).toContain(`id=${meta.id} name=report.txt type=text/plain size=10`);
  });
});
