import type { TurnOutcome } from './clone.js';
import { reasonOf } from './dropped-record.js';
import { EXCHANGE_KIND_DECISION_PREFIX, EXCHANGE_KIND_FAILURE_PREFIX } from './exchange-kind.js';
import { buildTaskTidyPrompt } from './prompt.js';
import type { InboxEvent, JournalEntryInput } from './schema.js';
import type { Stores } from './store.js';
import {
  type TaskTidyBody,
  TASK_TIDY_THRESHOLD,
  describeTaskTidyBody,
  describeTaskTidyIncomplete,
  readTaskTidy,
  taskTidyListedBody,
} from './task-tidy.js';
import { turnInputEntry } from './turn-input.js';

/**
 * `Clone` が協力者へ渡す口（`clone-daily-report.ts` と同じ形。値ではなく読む関数にするのは、構築の途中でこの協力者を作るため）。
 * 口の戻りは Promise を直に返す: 間に `async` の関数を挟むと `await` の段が増え、ターンと日誌の書き込みの時機が動く。
 */
export interface CloneTaskTidyPorts {
  /** `Clone` の `#stores` */
  stores(): Stores;
  /** `Clone` の `#journal` */
  journal(entry: JournalEntryInput): Promise<void>;
  /** `Clone` の `#runInternal` */
  runInternal(text: string): Promise<TurnOutcome>;
}

/**
 * 定期ジョブ task_tidy の1回。候補を数え、閾値に満たなければターンを起こさず日誌に1行だけ残し、満たせば1ターンを起こす。
 * 器は task の状態を1件も動かさない（`stores.tasks` は読むだけ）。claim / complete の継続依頼の経路には入れない:
 * この回は「その時点の状態」への仕事で、取りこぼしを後から拾わない（`taskTidyEntry` の `catchUpMissed: false`）。
 */
export class CloneTaskTidy {
  readonly #ports: CloneTaskTidyPorts;

  constructor(ports: CloneTaskTidyPorts) {
    this.#ports = ports;
  }

  async run(event: Extract<InboxEvent, { type: 'timer' }>): Promise<void> {
    const now = new Date();
    const nowMs = now.getTime();
    const stores = this.#ports.stores();
    const reading = await readTaskTidy(stores, nowMs);

    if (reading.kind === 'unreadable') {
      // ターンを起こさない: 一覧を読めないまま「候補 0 件」と数えると、棚卸しが要る日を黙って見送るため
      await this.#journalSelf(
        'outbound',
        `${EXCHANGE_KIND_FAILURE_PREFIX}待ち行列の棚卸しは、task の一覧を読めなかったので行わなかった（理由: ${reading.reason}）。0 件だったのではない`,
      );
      return;
    }

    if (reading.candidates.length < TASK_TIDY_THRESHOLD) {
      const incomplete = describeTaskTidyIncomplete(reading.incomplete);
      await this.#journalSelf(
        'outbound',
        `${EXCHANGE_KIND_DECISION_PREFIX}待ち行列の棚卸しは見送った（候補 ${reading.candidates.length} 件。閾値 ${TASK_TIDY_THRESHOLD} 件未満）` +
          (incomplete.length === 0
            ? ''
            : `。ただし判定できなかった材料が在り、候補は少なく数えている可能性がある: ${incomplete.map((line) => line.replace(/^- /u, '')).join(' / ')}`),
      );
      return;
    }

    let body: TaskTidyBody;
    try {
      body = await describeTaskTidyBody(reading, stores.journal, nowMs);
    } catch (error) {
      await this.#journalSelf(
        'outbound',
        `${EXCHANGE_KIND_FAILURE_PREFIX}待ち行列の棚卸しの入力を組めなかったので行わなかった（理由: ${reasonOf(error)}）`,
      );
      return;
    }
    const prompt = buildTaskTidyPrompt({
      openCount: reading.openCount,
      candidateCount: reading.candidates.length,
      shownCount: body.listedIds.length,
      lines: body.lines,
    });
    // ターンの直前に残す: 次回の棚卸しがこの記録から「載せたのに動いていない」task を後ろへ回す（`readTaskTidy`）
    await this.#journalSelf(
      'outbound',
      `${EXCHANGE_KIND_DECISION_PREFIX}${taskTidyListedBody(body.listedIds)}`,
    );
    await this.#ports.journal(
      turnInputEntry({
        type: 'timer',
        kind: event.kind,
        cause: event.cause ?? 'schedule',
        request: false,
        digest: prompt,
      }),
    );
    await this.#ports.runInternal(prompt);
  }

  // `clone-daily-report.ts` と同じ形でここにも1本置く（ソース走査の試験が `#journalSelf(` の呼びで書き手を数えるため）
  #journalSelf(role: 'inbound' | 'outbound', text: string): Promise<void> {
    return this.#ports.journal({ type: 'exchange', with: 'self', role, text });
  }
}
