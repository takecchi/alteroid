import { afterEach, describe, expect, it } from 'vitest';

import { describeManagerFailure } from './clone-tools-manager-describe.js';
import { createManagerPool } from './manager.js';
import { fakeRunnerClient } from './runner-client.test-support.js';
import { createRunnerRegistry, type RunnerEvent } from './runner-protocol.js';
import { createMemoryStores } from './testing.js';
import { RESTART_BEFORE_CHECK_ADVICE_CORE } from './usage-limits.js';

// デーモン側: 安全分類器に止められたマネージャーのターンの報告（`failure.refusal`）を台帳の `lastFailure.refusal` に残し、
// クローンが `manager_list` / `manager_report` で読む注記（`describeManagerFailure`）が「同じセッションへ manager_send で続きを頼まず、
// manager_stop の後 supersedes で後継を立てる」と案内することを縛る（#7060）。
// 枠ではないので、枠の印（`usageStoppedAt`）は立たず、鍵の回転での自動の起こし直しの対象にもならない（今までどおり）。
// 実時間では待たない: 出来事を流してマイクロタスクを流しきる。時計は注入する。

const JOB_ID = 'mgr-refusal';
const NOW_ISO = '2026-12-31T00:00:00.000Z';
const OLD_ISO = '2026-12-30T00:00:00.000Z';

const opened: { stop(): Promise<void> }[] = [];

afterEach(async () => {
  for (const pool of opened.splice(0)) await pool.stop();
});

async function settle(): Promise<void> {
  for (let i = 0; i < 200; i += 1) await Promise.resolve();
}

async function open() {
  let emit = null as ((event: RunnerEvent) => void) | null;
  const runner = fakeRunnerClient({
    runnerId: 'runner-primary',
    async connect(onEvent) {
      emit = onEvent;
    },
    async list() {
      return [
        {
          liveBackgroundTasks: 0,
          managerId: JOB_ID,
          status: 'running',
          cwd: '/work/project',
          request: '調べて',
          waiting: [],
          sessionId: 'sess-1',
        },
      ];
    },
    async setProfile() {
      return { ok: true as const };
    },
  });
  const stores = createMemoryStores();
  await stores.jobs.putJob({
    id: JOB_ID,
    createdAt: OLD_ISO,
    updatedAt: OLD_ISO,
    status: 'running',
    summary: '調べ物',
    request: '調べて',
    cwd: '/work/project',
    sessionId: 'sess-1',
    runnerId: 'runner-primary',
  });
  const pool = createManagerPool({
    stores,
    now: () => Date.parse(NOW_ISO),
    post: () => {},
    runners: createRunnerRegistry([runner]),
  });
  opened.push(pool);
  await pool.restore();
  await settle();
  return {
    stores,
    async report(failure: NonNullable<Extract<RunnerEvent, { type: 'report' }>['failure']>) {
      emit?.({
        type: 'report',
        managerId: JOB_ID,
        text: '（このターンは応答を返さずに終わった: success / result_is_error）\nAPI Error: …',
        status: 'done',
        failure,
        synthesized: 'turn_failed',
      } as RunnerEvent);
      await settle();
      const summary = (await pool.list()).find((entry) => entry.managerId === JOB_ID);
      if (summary === undefined) throw new Error('一覧に居ない');
      return summary;
    },
  };
}

describe('安全分類器に止められたマネージャーのターン（デーモン側の台帳と、クローンへの注記）', () => {
  it('failure.refusal を lastFailure.refusal に写す。枠ではないので usageStoppedAt は立たない', async () => {
    const s = await open();
    const summary = await s.report({
      code: 'success',
      via: 'result_is_error',
      refusal: { category: 'reasoning_extraction' },
    });
    expect(summary.lastFailure).toEqual({
      code: 'success',
      via: 'result_is_error',
      at: NOW_ISO,
      refusal: { category: 'reasoning_extraction' },
    });
    expect(summary.usageStoppedAt).toBeUndefined();
    expect(summary.status).toBe('done');
    expect((await s.stores.jobs.getJob(JOB_ID))?.lastFailure?.refusal).toEqual({
      category: 'reasoning_extraction',
    });
  });

  it('生きている done の注記: manager_send での続行も「manager_start で起こし直さない」も勧めず、manager_stop の後 supersedes で後継を立てると言う', async () => {
    const s = await open();
    const summary = await s.report({
      code: 'success',
      via: 'result_is_error',
      refusal: { category: 'reasoning_extraction' },
    });
    const note =
      describeManagerFailure(summary.lastFailure, summary.lastReport, summary.status) ?? '';
    expect(note).toContain('⚠ 直近のターンは報告ではなく失敗で終わっている');
    expect(note).toContain('安全分類器（safeguards: reasoning_extraction）に止められて終わった');
    expect(note).toContain('**manager_send で続きを頼まないこと。**');
    expect(note).not.toContain('manager_send で続きから進む');
    expect(note).not.toContain(RESTART_BEFORE_CHECK_ADVICE_CORE);
    const stopAt = note.indexOf('manager_stop でこのセッションを止めてから');
    expect(stopAt).toBeGreaterThan(-1);
    expect(
      note.indexOf('manager_start の supersedes に この managerId を渡して後継を立てること'),
    ).toBeGreaterThan(stopAt);
    // 前任が生きている done のままだと manager_start が断る件と噛み合わせる
    expect(note).toContain('前任が生きている done のままだと manager_start は断る');
  });

  it('既に終端している（stopped / failed / lost）なら manager_stop は求めず、supersedes で後継を立てるとだけ言う', () => {
    const failure = {
      code: 'success',
      via: 'result_is_error',
      at: NOW_ISO,
      refusal: { category: null },
    };
    for (const status of ['stopped', 'failed', 'lost'] as const) {
      const note = describeManagerFailure(failure, '本文', status) ?? '';
      expect(note).toContain('安全分類器（safeguards: 不明）に止められて終わった');
      expect(note).not.toContain('manager_stop');
      expect(note).toContain(
        'manager_start の supersedes に この managerId を渡して後継を立てること',
      );
    }
  });

  it('陰性対照: refusal の無い失敗の注記は今までどおり（生きている done なら manager_send で続きから進む）', async () => {
    const s = await open();
    const summary = await s.report({ code: 'error_during_execution', via: 'result_subtype' });
    expect(summary.lastFailure?.refusal).toBeUndefined();
    const note =
      describeManagerFailure(summary.lastFailure, summary.lastReport, summary.status) ?? '';
    expect(note).toContain('manager_send で続きから進む');
    expect(note).toContain(RESTART_BEFORE_CHECK_ADVICE_CORE);
    expect(note).not.toContain('安全分類器');
  });
});
