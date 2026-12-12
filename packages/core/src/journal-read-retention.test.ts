import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { Stores } from './store.js';
import { createMemoryStores } from './testing.js';
import { createCloneTools } from './tools.js';

function call(stores: Stores) {
  const list = createCloneTools({
    stores,
    emit: () => undefined,
    memoryCause: () => 'clone',
    conversationId: () => undefined,
  });
  return async (name: string, args: Record<string, unknown>): Promise<string> => {
    const found = list.find((entry) => entry.name === name);
    if (!found) throw new Error(`道具 ${name} が無い`);
    const result = (await found.handler(args as never, {} as never)) as {
      content: { text: string }[];
    };
    return result.content.map((part) => part.text).join('');
  };
}

const classResult = (
  over: Partial<{ class: 'metrics' | 'system_events' | 'tool_use'; days: number }> & {
    deleted?: number;
    newestDeletedAt?: string | null;
  } = {},
) => ({
  class: over.class ?? ('tool_use' as const),
  days: over.days ?? 90,
  before: '2026-01-01T00:00:00.000Z',
  target: { count: 0, capped: false },
  remaining: { count: 0, capped: false },
  oldestAt: null,
  deleted: over.deleted ?? 0,
  newestDeletedAt: over.newestDeletedAt ?? null,
  complete: true,
});

describe('journal_read — 保持期間で消した範囲を名乗る', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  async function seed(): Promise<Stores> {
    const stores = createMemoryStores();
    vi.setSystemTime(new Date('2026-02-20T00:00:00.000Z'));
    await stores.journal.append({
      type: 'exchange',
      with: 'manager',
      role: 'inbound',
      text: '残っている古い往復',
    });
    vi.setSystemTime(new Date('2026-03-01T05:00:00.000Z'));
    await stores.journal.append({
      type: 'journal_retention',
      mode: 'on',
      phase: 'done',
      classes: [
        classResult({ deleted: 9, newestDeletedAt: '2025-12-01T00:00:00.000Z' }),
        classResult({ class: 'metrics', days: 30 }),
      ],
    });
    return stores;
  }

  it('since が消した範囲にかかるなら、「消した」を地平の文とは別の文で出す', async () => {
    const stores = await seed();
    const reply = await call(stores)('journal_read', {
      types: ['tool_use'],
      since: '2025-11-01T00:00:00.000Z',
    });
    expect(reply).toContain(
      '道具の使用（tool_use）は保持期間（90 日）の掃除で、2025-12-01T00:00:00.000Z 以前を消した',
    );
    expect(reply).toContain('記録が無かったのではなく消したため');
    // 地平の文（日誌の最古がここ。それより前は判定できない）は、別の理由で出る別の文
    expect(reply).toContain('日誌の最古は 2026-02-20T00:00:00.000Z');
    const lines = reply.split('\n');
    expect(lines.filter((line) => line.includes('保持期間'))).toHaveLength(1);
    expect(lines.find((line) => line.includes('保持期間'))).not.toContain('判定できない');
  });

  it('消した範囲より後ろの窓、種別が重ならない呼びには出さない', async () => {
    const stores = await seed();
    const after = await call(stores)('journal_read', {
      types: ['tool_use'],
      since: '2026-01-01T00:00:00.000Z',
    });
    expect(after).not.toContain('保持期間');
    const other = await call(stores)('journal_read', {
      types: ['exchange'],
      since: '2025-11-01T00:00:00.000Z',
    });
    expect(other).not.toContain('保持期間');
  });

  it('種別を絞らなければ全種別を頼んだものとして、消した区分を名乗る', async () => {
    const stores = await seed();
    const reply = await call(stores)('journal_read', { since: '2025-11-01T00:00:00.000Z' });
    expect(reply).toContain('保持期間（90 日）の掃除で');
  });

  it('since なしで新しい側の1ページだけを読んだ呼びには出さない（next が在り、返した行が新しい）', async () => {
    const stores = await seed();
    const reply = await call(stores)('journal_read', { limit: 1 });
    expect(reply).not.toContain('保持期間');
  });

  it('0件で読み切った呼びには出す（消した種別を頼み、古い側の端まで読んだ）', async () => {
    const stores = await seed();
    const reply = await call(stores)('journal_read', { types: ['tool_use'] });
    expect(reply).toContain('保持期間（90 日）の掃除で');
  });

  it('asc の先頭ページで、返した行が消した範囲の中なら出す（古い行を読んだ）', async () => {
    // 古い行を先に積む（asc は積んだ順＝時刻順で返る）
    const stores = createMemoryStores();
    vi.setSystemTime(new Date('2025-11-15T00:00:00.000Z'));
    await stores.journal.append({
      type: 'exchange',
      with: 'manager',
      role: 'inbound',
      text: '消した範囲の中の古い往復',
    });
    vi.setSystemTime(new Date('2026-03-01T05:00:00.000Z'));
    await stores.journal.append({
      type: 'journal_retention',
      mode: 'on',
      phase: 'done',
      classes: [classResult({ deleted: 9, newestDeletedAt: '2025-12-01T00:00:00.000Z' })],
    });
    const reply = await call(stores)('journal_read', { order: 'asc', limit: 1 });
    expect(reply).toContain('保持期間（90 日）の掃除で');
  });

  it('何も消していない器（dry だけ）では出さない', async () => {
    const stores = createMemoryStores();
    vi.setSystemTime(new Date('2026-03-01T05:00:00.000Z'));
    await stores.journal.append({
      type: 'journal_retention',
      mode: 'dry',
      phase: 'done',
      classes: [classResult()],
    });
    const reply = await call(stores)('journal_read', { since: '2025-11-01T00:00:00.000Z' });
    expect(reply).not.toContain('保持期間の掃除');
  });
});
