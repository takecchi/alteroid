import type { CloneHost, Stores } from '@alteroid/core';
import { createMemoryStores } from '@alteroid/core';
import { beforeEach, describe, expect, it } from 'vitest';

import { createApp } from './app.js';
import { readJournalRetentionConfig } from './journal-retention-config.js';
import type { JournalRetentionConfig } from './journal-retention-config.js';
import { judgeReadTokenRoute } from './read-token-gate.js';
import { journalRetentionResponseSchema } from './openapi.js';

const OPERATOR = { authorization: 'Bearer test-token' };
const NOW = new Date('2026-06-01T03:00:00.000Z');

let stores: Stores;

const config = (over: Partial<JournalRetentionConfig> = {}): JournalRetentionConfig => ({
  ...readJournalRetentionConfig({}),
  at: { hour: 5, minute: 0 },
  ...over,
});

function buildApp(journalRetentionConfig: JournalRetentionConfig) {
  return createApp({
    clone: {
      post: () => 'conversation-1',
      postPersisted: () => Promise.resolve('persisted'),
      subscribe: () => () => undefined,
      stop: () => Promise.resolve(),
    } as unknown as CloneHost,
    stores,
    token: 'test-token',
    shutdown: () => undefined,
    now: () => NOW,
    journalEvents: { subscribe: () => () => undefined },
    journalRetentionConfig,
  });
}

async function get(journalRetentionConfig: JournalRetentionConfig) {
  const response = await buildApp(journalRetentionConfig).request('/journal/retention', {
    headers: OPERATOR,
  });
  expect(response.status).toBe(200);
  return journalRetentionResponseSchema.parse(await response.json());
}

const classRow = (over: Record<string, unknown>) => ({
  class: 'tool_use' as const,
  days: 90,
  before: '2026-03-01T00:00:00.000Z',
  target: { count: 0, capped: false },
  remaining: { count: 0, capped: false },
  oldestAt: null,
  deleted: 0,
  newestDeletedAt: null,
  complete: true,
  ...over,
});

beforeEach(() => {
  stores = createMemoryStores();
});

describe('GET /journal/retention', () => {
  it('走行が無い: 設定は出て、区分の lastRun は null・lastRunAt は null・nextRunAt は今日の時刻', async () => {
    const body = await get(config());
    expect(body.config).toMatchObject({ mode: 'dry', at: '05:00' });
    expect(body.config.days).toEqual({ metrics: 30, system_events: 30, tool_use: 90 });
    expect(body.classes.map((item) => item.class)).toEqual([
      'metrics',
      'system_events',
      'tool_use',
    ]);
    expect(body.classes.every((item) => item.lastRun === null)).toBe(true);
    expect(body.classes.every((item) => item.deletedThroughAt === null)).toBe(true);
    expect(body.lastRunAt).toBeNull();
    expect(body.nextRunAt).not.toBeNull();
    expect(body.truncated).toBe(false);
  });

  it('dry の後: 数えただけ（deleted 0・deletedThroughAt null）で、以上の印（capped）を落とさない', async () => {
    await stores.journal.append({
      type: 'journal_retention',
      mode: 'dry',
      phase: 'done',
      classes: [
        classRow({
          class: 'metrics',
          days: 30,
          target: { count: 100000, capped: true },
          remaining: { count: 100000, capped: true },
          oldestAt: '2026-01-01T00:00:00.000Z',
          complete: false,
        }),
      ],
    });
    const body = await get(config());
    const metrics = body.classes.find((item) => item.class === 'metrics')!;
    expect(metrics.lastRun).toMatchObject({
      mode: 'dry',
      deleted: 0,
      target: { count: 100000, capped: true },
      oldestAt: '2026-01-01T00:00:00.000Z',
      complete: false,
      stoppedBy: null,
      error: null,
    });
    expect(metrics.deletedThroughAt).toBeNull();
    expect(body.classes.find((item) => item.class === 'tool_use')!.lastRun).toBeNull();
    expect(body.lastRunAt).not.toBeNull();
  });

  it('on で途中で止まった後: stoppedBy と deletedThroughAt が出る', async () => {
    await stores.journal.append({
      type: 'journal_retention',
      mode: 'on',
      phase: 'done',
      classes: [
        classRow({
          deleted: 5000,
          newestDeletedAt: '2026-02-01T00:00:00.000Z',
          remaining: { count: 20000, capped: false },
          target: { count: 20000, capped: false },
          complete: false,
        }),
      ],
      stoppedBy: 'max_rows',
    });
    const body = await get(config({ mode: 'on' }));
    const tool = body.classes.find((item) => item.class === 'tool_use')!;
    expect(tool.lastRun).toMatchObject({ mode: 'on', deleted: 5000, stoppedBy: 'max_rows' });
    expect(tool.deletedThroughAt).toBe('2026-02-01T00:00:00.000Z');
  });

  it('error の後: error の文を落とさない', async () => {
    await stores.journal.append({
      type: 'journal_retention',
      mode: 'on',
      phase: 'done',
      classes: [classRow({ complete: false })],
      error: 'connection refused',
    });
    const body = await get(config({ mode: 'on' }));
    expect(body.classes.find((item) => item.class === 'tool_use')!.lastRun?.error).toBe(
      'connection refused',
    );
  });

  it('off のとき nextRunAt は null・at も null（走行の跡は残っていれば出る）', async () => {
    const body = await get(config({ mode: 'off', at: null }));
    expect(body.nextRunAt).toBeNull();
    expect(body.config.at).toBeNull();
    expect(body.config.mode).toBe('off');
  });

  it('read のトークンの許可表に載っている（読むだけの口）', () => {
    expect(judgeReadTokenRoute('GET', '/journal/retention').allowed).toBe(true);
    expect(judgeReadTokenRoute('POST', '/journal/retention').allowed).toBe(false);
  });

  it('POST は無い（手で走らせる口は作らない）', async () => {
    const response = await buildApp(config()).request('/journal/retention', {
      method: 'POST',
      headers: OPERATOR,
    });
    expect(response.status).toBe(404);
  });
});
