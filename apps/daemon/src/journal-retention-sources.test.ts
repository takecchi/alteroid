import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  BOOT_DEFERRED_INDEXES_EVENT_SOURCE,
  BOOT_FOOTPRINT_EVENT_SOURCE,
  BOOT_TOOL_SEARCH_EVENT_SOURCE,
  BOOT_TOOL_SEARCH_OBSERVED_EVENT_SOURCE,
  DAEMON_HEAP_HIGH_SOURCE,
  JOURNAL_RETENTION_SYSTEM_EVENT_SOURCES,
} from '@alteroid/core';
import { describe, expect, it } from 'vitest';

import { PG_TIMEOUT_JOURNAL_SOURCE } from './pg-timeout-journal.js';

// 日誌の保持期間（system_events 区分）の許可リストと、`type: 'external_event'` を書く経路を結ぶ歯。
// 許可リストは「器が自分で積む自己診断」だけ。書き手が増えたとき、ここが落ちて「区分に入れるか」を決めさせる。
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const SCAN_DIRS = ['apps/daemon/src', 'packages/core/src'];

// 書き手のファイル → その経路が名乗りうる source（許可リストに入るべきもの）。
const SELF_WRITERS: Record<string, readonly string[]> = {
  'apps/daemon/src/app-context.ts': ['chat-stream'],
  'apps/daemon/src/app-routes-topology.ts': ['journal-stream'],
  'apps/daemon/src/boot-deferred-indexes.ts': [BOOT_DEFERRED_INDEXES_EVENT_SOURCE],
  'apps/daemon/src/boot-footprint.ts': [BOOT_FOOTPRINT_EVENT_SOURCE],
  'apps/daemon/src/boot-tool-search.ts': [
    BOOT_TOOL_SEARCH_EVENT_SOURCE,
    BOOT_TOOL_SEARCH_OBSERVED_EVENT_SOURCE,
  ],
  'apps/daemon/src/index.ts': ['runner', 'loop-stall', DAEMON_HEAP_HIGH_SOURCE],
  'apps/daemon/src/pg-timeout-journal.ts': [PG_TIMEOUT_JOURNAL_SOURCE],
  'apps/daemon/src/runner-event-journal-fold.ts': ['runner'],
};

// 外から届く合図の配達（source は外の鍵が決める）。保持の対象に入れない。
const EXTERNAL_DELIVERY = ['packages/core/src/clone.ts'];
// 契約・区分の定義が例として書く行（書き手ではない）。
const FIXTURES = ['packages/core/src/journal-retention-contract.ts'];

function walk(dir: string): string[] {
  return readdirSync(path.join(ROOT, dir), { withFileTypes: true }).flatMap((dirent) => {
    const rel = `${dir}/${dirent.name}`;
    if (dirent.isDirectory()) return dirent.name === 'node_modules' ? [] : walk(rel);
    return /\.tsx?$/.test(dirent.name) &&
      !/\.test(-support)?\.tsx?$|\.test-support\.ts$/.test(dirent.name)
      ? [rel]
      : [];
  });
}

function writers(): string[] {
  return SCAN_DIRS.flatMap(walk)
    .filter((file) =>
      /type: 'external_event',\s*source/.test(readFileSync(path.join(ROOT, file), 'utf8')),
    )
    .sort();
}

describe('system_events の許可リストと書き手', () => {
  it('external_event を書く経路は、既知の自己診断か外部配達のどちらかに分類済み', () => {
    const known = [...Object.keys(SELF_WRITERS), ...EXTERNAL_DELIVERY, ...FIXTURES].sort();
    expect(writers()).toEqual(known);
  });

  it('自己診断の書き手が名乗る source は、全部が許可リストに入っている', () => {
    const allowed = new Set<string>(JOURNAL_RETENTION_SYSTEM_EVENT_SOURCES);
    for (const [file, sources] of Object.entries(SELF_WRITERS)) {
      for (const source of sources) expect(allowed.has(source), `${file}: ${source}`).toBe(true);
    }
  });

  it('許可リストに、書き手のいない source が紛れていない', () => {
    const named = new Set(Object.values(SELF_WRITERS).flat());
    expect([...JOURNAL_RETENTION_SYSTEM_EVENT_SOURCES].sort()).toEqual([...named].sort());
  });

  it('外部配達の経路は許可リストの source を予約していない（外の鍵が許可リストの名で消されない）', () => {
    // 外から届いた行は `via` を持つので区分から外れる（保持の判定は via の有無も見る）。
    // ここでは配達経路のファイルがソースに存在することだけを確かめ、分類の表が古くならないようにする。
    for (const file of EXTERNAL_DELIVERY) {
      expect(readFileSync(path.join(ROOT, file), 'utf8')).toContain("type: 'external_event'");
    }
  });
});
