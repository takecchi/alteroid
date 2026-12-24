#!/usr/bin/env node
// 最初の import に置く（枠の大きさは最初に枠を使う処理で決まる。理由は packages/core/src/threadpool-size.ts）
import '@alteroid/core/threadpool-size';

import { randomUUID } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

import { query } from '@anthropic-ai/claude-agent-sdk';
import { serve } from '@hono/node-server';

import {
  CLONE_MODEL,
  CLONE_MODEL_ENV_KEY,
  CLONE_PERMISSION_MODE_ENV_KEY,
  DAEMON_RUNNER_REGISTRY_SOURCE,
  DAEMON_TOKEN_POOL_REOPENED_SOURCE,
  DEFAULT_PERMISSION_MODE,
  applyAppScopedEnvVars,
  builtinOnlyModelCandidates,
  seedDefaultEnvVars,
  createClone,
  createLocalRunner,
  createProfileApplier,
  createCredentialService,
  createMcpServerService,
  createDelegatedPermissionRuleService,
  createPluginDistributionService,
  createPluginFetcher,
  resolveMarketplaceUrl,
  createCodexChatgptAuthService,
  startCodexDeviceLogin,
  createProfileService,
  createProfileVessel,
  createRunnerRegistry,
  describePlacementDecision,
  createScheduler,
  createTokenPoolService,
  createTokenPoolWriteLock,
  createManualTokenTry,
  createTokenRotator,
  noteDroppedRecord,
  DAILY_REPORT_RETRY_DELAYS_MS,
  tokenAvailabilityAt,
  foldModelsByFamily,
  modelFamilyOf,
  distributionOf,
  DEFAULT_TOKEN_ROTATION_SETTINGS,
  tokenRestoreEntry,
  tokenRotationEntry,
  probeTokenCandidate,
  runTokenTrial,
  runModelTrial,
  createDelegationModelVerifier,
  type ModelCandidatesRead,
  type ModelTrialResult,
  installUncaughtNet,
  placedClonePermissionMode,
  placedEnvValue,
  placedManagerModels,
  reasonOf,
  redactErrorText,
  resolveCloneModel,
  decideCloneModel,
  type ModelSettingsRead,
  staleObservedRecoveryForBlockedKey,
  WITHHELD_ENV_KEYS,
  writeStderrSync,
  DAEMON_HEAP_HIGH_SOURCE,
  describeHeapHigh,
  describeLoopStall,
  startHeapWatch,
  startLoopStallWatch,
  type ModelFamily,
  type RunnerClient,
  type RunnerPlacementResources,
  type RunnerSource,
  type SelfFacts,
  type Stores,
  type TokenTrialPort,
  type TokenRotationEntry,
  type TokenRotationOutcome,
  readAttachmentLimits,
  readIntegrationAttachmentNoticeBytes,
  applyAttachmentRequestTimeout,
  attachmentCopiesDir,
  writeStderrLine,
  DAEMON_FORCED_EXIT_MS,
} from '@alteroid/core';
import { codexLoginEnvOf } from './codex-login-env.js';
import { reportBootToolSearch, reportBootToolSearchObserved } from './boot-tool-search.js';

import { createApp, parseAllowedOrigins } from './app.js';
import { startTokenRotationWatch, type TokenRotationWatch } from './token-watch.js';
import { startHttpTimingCollector } from './http-timing.js';
import {
  isRejectionForTrialBackoff,
  startTokenTrialWatch,
  type TokenTrialWatch,
} from './token-trial-watch.js';
import {
  RunnerEventJournalFold,
  createRunnerEventJournalWriter,
} from './runner-event-journal-fold.js';
import { TokenRotationJournalFold } from './token-rotation-journal-fold.js';
import { startUsagePolling } from './usage-poller.js';
import { createTokenLoadBook, startTokenLoadSampling } from './token-load.js';
import {
  CLONE_ASSIGNMENT_UNIT,
  createTokenAssignmentBook,
  type TokenEvacuation,
} from './token-assignment.js';
import { listModelCandidates } from './list-model-candidates.js';
import { startManagerPolling } from './manager-poller.js';
import { readArchiveFoldConfig, startArchiveFolding } from './archive-folder.js';
import { readJournalRetentionConfig } from './journal-retention-config.js';
import { startJournalRetentionPolling } from './journal-retention-poller.js';
import { startSessionEntryKindBackfill } from './session-entry-kind-backfill.js';
import {
  readAttachmentPruneConfig,
  reportAttachmentPruned,
  startAttachmentPruning,
} from './attachment-prune.js';
import { startCloneMcpConfigSweeping } from './clone-mcp-config-sweep.js';
import { bindHostnameOf, workspaceOf } from './boot-env.js';
import { AUTH_WITHHELD_ENV_KEYS, planAuth, unknownAuthModeNote } from './auth.js';
import { createJournalBus } from './journal-bus.js';
import { createWorkerToolBus } from './topology-activity.js';
import {
  createHttpRunner,
  describeRunnerDropped,
  describeRunnerUnknown,
  managerIdOfRunnerPath,
  RunnerHttpError,
  type RunnerDroppedEventReport,
  type RunnerUnknownReport,
} from './runner-client.js';
import { createRunnerLostNotice, describeRunnerLost } from './runner-lost-notice.js';
import { clearRuntimeInfo, writeRuntimeInfo } from './runtime.js';
import { noteRunnerSwap } from './runner-swap-notice.js';
import { buildSchedule, readScheduleConfig } from './schedule.js';
import { startDailyReportCatchup } from './report-catchup.js';
import type { DailyReportCatchup } from './report-catchup.js';
import {
  createAgentTokenHolder,
  createRunnerTokenSync,
  createTokenSpread,
  runnerProfileEnvNames,
} from './token-spread.js';
import { resolvePort } from './port.js';
import { pruneExtractedPluginsOnBoot } from './plugin-prune.js';
import { openStorage } from './storage.js';

export { createApp, type AppType } from './app.js';
export { createJournalBus } from './journal-bus.js';

const DEFAULT_BIND = '127.0.0.1';

const RUNNER_URLS_ENV = 'ALTEROID_RUNNER_URLS';
const RUNNER_URL_ENV = 'ALTEROID_RUNNER_URL';

// 猶予と forced exit は core の `DAEMON_SHUTDOWN_GRACE_MS` / `DAEMON_FORCED_EXIT_MS`（CLI も同じ値を引く。`packages/core/src/shutdown-grace.ts`）。
const FORCED_EXIT_MS = DAEMON_FORCED_EXIT_MS;

// forced exit（`FORCED_EXIT_MS`）の内側に収める: 待ったあとに台帳への書き込みの完了待ち・runner の口を閉じる・`storage.close()` が残るため。
// 積み上げ（#4932）: runner の畳みの待ちの上限は自分の SIGTERM から50秒（`apps/runner/src/index.ts` の `PICKUP_WAIT_LIMIT_MS` の写し）+ 取り寄せの余裕2秒 = 52秒。
// forced exit（55秒）までの残り3秒が、待ったあとの片付けの分。runner の SIGTERM がデーモンより2秒を超えて遅れた回は受け取り切れず、
// 待てずに諦めたものは `noteRunnerFarewellGaveUp` が残す。`packages/core/src/manager.ts` の `RUNNER_FAREWELL_WAIT_MS` と同じ値。
const RUNNER_PICKUP_WAIT_LIMIT_MS = 50_000;
const RUNNER_FAREWELL_DEADLINE_MS = RUNNER_PICKUP_WAIT_LIMIT_MS + 2_000;

/**
 * 停止の骨組み。`main` の中の閉じた関数だと、時計の位置を試験から押さえられないため切り出した（振る舞いは変えていない）。
 * 強制 exit の時計は先頭（SIGTERM の瞬間）で張る: `drain` の await（日誌・台帳・runner・DB）が返らなくなっても、
 * 注記どおり「SIGTERM から `forcedExitMs`」で落ちるため。後ろで張ると、固まった停止は器の SIGKILL まで居座る。
 * 締切の起点も同じ瞬間にする: 最後の蒸留が長引いたぶんは待ちから引かれ、強制 exit を超えないため。
 */
export async function shutdownThenExit(deps: {
  forcedExitMs: number;
  farewellWindowMs: number;
  drain: () => Promise<void>;
  stopClone: (farewellDeadlineAt: number) => Promise<unknown>;
  closeStorage: () => Promise<unknown>;
}): Promise<void> {
  const forced = setTimeout(() => process.exit(0), deps.forcedExitMs);
  forced.unref();
  const farewellDeadlineAt = Date.now() + deps.farewellWindowMs;

  await deps.drain();
  try {
    await deps.stopClone(farewellDeadlineAt);
  } catch {
    // 片付けに失敗しても落ちる
  }
  await deps.closeStorage().catch(() => undefined);
  process.exit(0);
}

// `server.timeout` は入れず TCP keepalive にする: `write()` のたびにタイマーがリセットされ、イベントが来ないだけの健全な長時間接続を切ってしまうため。
const TCP_KEEPALIVE_DELAY_MS = 30_000;

// 単数形 `ALTEROID_RUNNER_URL` を落とさない: 既に動いている構成が、名簿を複数化しただけで委譲先を失うため。
export function parseRunnerUrls(env: NodeJS.ProcessEnv): string[] {
  const raw = [...(env[RUNNER_URLS_ENV] ?? '').split(','), env[RUNNER_URL_ENV] ?? ''];
  const urls: string[] = [];
  for (const value of raw) {
    const url = value.trim();
    if (url.length === 0 || urls.includes(url)) continue;
    urls.push(url);
  }
  return urls;
}

// ここでは1台も開かない: 接続を返す形だと runner が上がるまで待ち受けを開けず、runner に依存しない経路まで止まるため。
function runnerSeeds(options: {
  workspace: string;
  env: NodeJS.ProcessEnv;
  withheldEnvKeys: string[];
  profilePath: string;
  onRunnerUnknown: (report: RunnerUnknownReport) => void;
  onRunnerDropped: (report: RunnerDroppedEventReport) => void;
}): RunnerSource[] {
  const urls = parseRunnerUrls(process.env);
  if (urls.length > 0) {
    // runner と同じ読み方（前後の空白を落とす）で読む: 片側だけ落とすと、同じ値を置いても鍵が食い違って 401 になるため。
    const token = placedEnvValue(process.env, 'ALTEROID_RUNNER_TOKEN');
    if (token === null) {
      throw new Error(
        `${RUNNER_URLS_ENV} / ${RUNNER_URL_ENV} があるのに ALTEROID_RUNNER_TOKEN が無い` +
          '（runner の制御面は鍵で守る。runner には sha256 を渡すこと）',
      );
    }
    return urls.map((url) => ({
      label: url,
      open: () => openHttpRunner(url, token, options.onRunnerUnknown, options.onRunnerDropped),
    }));
  }
  return [
    {
      label: '同一プロセス',
      open: async () =>
        createLocalRunner({
          runnerId: 'runner-local',
          workspacePath: options.workspace,
          env: options.env,
          withheldEnvKeys: options.withheldEnvKeys,
          // クローン側とは別のファイルにする: こちらには伏せる鍵の `unset` が付くため。
          profile: createProfileVessel({
            path: options.profilePath,
            withheldEnvKeys: [...WITHHELD_ENV_KEYS, ...options.withheldEnvKeys],
          }),
        }),
    },
  ];
}

// 鍵の拒否は素の `Error` に包み直さず恒久的な失敗のまま投げる: 名簿が「待てば直る」と読んで永久に叩き続けるため。
async function openHttpRunner(
  baseUrl: string,
  token: string,
  onUnknown: (report: RunnerUnknownReport) => void,
  onDroppedEvent: (report: RunnerDroppedEventReport) => void,
): Promise<RunnerClient> {
  try {
    return await createHttpRunner({ baseUrl, token, onUnknown, onDroppedEvent });
  } catch (error) {
    if (error instanceof RunnerHttpError && (error.status === 401 || error.status === 403)) {
      throw new RunnerHttpError(
        `runner (${baseUrl}) に鍵を拒まれた（${error.status}）。` +
          'ALTEROID_RUNNER_TOKEN と runner の ALTEROID_RUNNER_TOKEN_SHA256 が揃っているか確かめること。',
        error.status,
      );
    }
    throw error;
  }
}

// 同一プロセスであることを伏せない: ローカル構成には既知の穴（マネージャーが `/proc/1/environ` から記憶ストアの鍵に届く）が残っているため。
// 「繋がっている」とは言わない: 名簿は動的で、ここに並ぶのは宛先であって生死ではないため。
function describeRunner(): string {
  const urls = parseRunnerUrls(process.env);
  return urls.length > 0
    ? `別プロセスの manager-runner（${urls.join(', ')}）。マネージャーはそこで走り、記憶ストアの鍵を持たない。` +
        '繋ぐのは背景なので、上がっていなければ委譲だけが待たされる'
    : '同一プロセスの runner（ローカル構成）。マネージャーはデーモンと同じ器で走るので、記憶ストアへの経路が残っている';
}

export function tokenRotationStream(event: TokenRotationEntry['event']): NodeJS.WritableStream {
  switch (event) {
    case 'rotated':
    case 'not_rotated':
    case 'restored':
    case 'recovered':
    case 'reopened':
    case 'cooled':
    case 'reassigned':
      // cooled / reassigned は正常側（#6633）: 休ませたのは1本だけで、他の鍵で作業は続くため
      return process.stdout;
    // `parked` は異常側に置く: 運ぶ事実が「いま通る鍵が1本も無い」で、正常な行に混ぜると最も重い状態が最も普通の状態と同じ場所へ出るため。
    case 'exhausted':
    case 'sweep_stopped':
    case 'restore_failed':
    case 'parked':
      return process.stderr;
    // 既定へは倒さない: 倒すと新しい event が黙っていずれかの標準ストリームへ流れるため。
    default:
      return assertTokenRotationEventHandled(event);
  }
}

export function reopenedTokenOf(
  outcome: TokenRotationOutcome,
): { tokenId: string; label: string; how: ReopenedHow } | undefined {
  if (outcome.kind === 'rotated') {
    return { tokenId: outcome.toTokenId, label: outcome.toLabel, how: '回した' };
  }
  // `parked` は戻ったことにしない: 撒いた鍵はまだ通らず、起こしても同じところで止まって保持していた合図を1件無駄に焼くため。
  if (outcome.kind === 'ignored' && outcome.recovered !== undefined) {
    // `source` は拾わない: 宣言した戻り値の型に無い欄を spread で紛れ込ませないため。
    return {
      tokenId: outcome.recovered.tokenId,
      label: outcome.recovered.label,
      how: 'また通るようになった',
    };
  }
  // `parked` の側（起こさない）へ倒さない: こちらは `cooldownUntil` を過ぎたときにしか立たない。
  if (outcome.kind === 'ignored' && outcome.reopened !== undefined) {
    return {
      tokenId: outcome.reopened.tokenId,
      label: outcome.reopened.label,
      how: '冷却が明けた',
    };
  }
  return undefined;
}

// 3値を潰さない: 根拠の強さが違い、読む側が次に確かめるものが違うため。
type ReopenedHow = '回した' | 'また通るようになった' | '冷却が明けた';

type ReopenedToken = { tokenId: string; label: string; how: ReopenedHow };

// 呼び手ごとに判定を書き写さない: 片方だけ直したときに黙ってずれるため。
export function worthDeliveringNow(blocked: boolean, releasePending: boolean): boolean {
  return blocked && !releasePending;
}

// 値の正本を core 側に置く: `packages/core` は `apps/daemon` に依存できないため。
export const TOKEN_POOL_REOPENED_SOURCE = DAEMON_TOKEN_POOL_REOPENED_SOURCE;

// 時間の窓や件数の上限で畳まず、最後に配った合図の身元を状態として持つ: 恣意的な定数は本物の合図を黙って失わせるため。
// `restore()` / `resumeStoppedByUsage()` はこの門にも、クローンのセッションの作り直し待ち（`pendingTokenWake`）にも通さない: マネージャーはクローンと独立に枠で止まりうるため。
export interface CloneWakeGate {
  decide(
    reopened: ReopenedToken,
    cloneBlocked: boolean,
    releasePending: boolean,
    staleSameKeyRecovery: boolean,
  ): { kind: 'wake'; folded: number } | { kind: 'fold' };
  observeUnusable(): void;
}

// 区切りに制御文字を使わず長さを前置きする: エスケープのつもりの NUL が実バイトで保存され、`scripts/check-tracked-nul-bytes.test.ts`（CI の vitest）が落ちたため。
function deliveredIdentity(reopened: ReopenedToken): string {
  return `${String(reopened.tokenId.length)}:${reopened.tokenId}${reopened.how}`;
}

export function createCloneWakeGate(): CloneWakeGate {
  const folded = new Map<string, number>();
  // トークン id ごとの Map にする: 単一の変数だと別トークンの配達で上書きされ、畳むべき合図が配られるため。
  // 全消去は `observeUnusable()` のときだけにする: `cloneBlocked` が偽の回に消すと、鍵が通らなくなっていないのに同じ合図がもう一度配られるため。
  const told = new Map<string, string>();
  return {
    decide(reopened, cloneBlocked, releasePending, staleSameKeyRecovery) {
      const tokenId = reopened.tokenId;
      // `回した` はこのトークンの印を先に捨てる: `rotated` は `observeUnusable()` を経ないため、A→B→A→B の2回目の起こし直しが畳まれる。
      // 身元に世代を入れない: 身元は受信箱の畳み込み鍵（`payload.identity`）にも使われ、同じ鍵へ回した未読が畳まれなくなるため。
      if (reopened.how === '回した') told.delete(tokenId);
      if (!worthDeliveringNow(cloneBlocked, releasePending)) {
        // ここでは `told` に触らない: 止まっていない／もう起こしてある、はどちらもこのトークンの鍵が通る・通らないを意味しないため。
        folded.set(tokenId, (folded.get(tokenId) ?? 0) + 1);
        return { kind: 'fold' };
      }
      // 3つ目の条件（`told` の一致）より前に見る: `observeUnusable()` が `told` を全消去した直後こそ、この輪が踏まれるため。
      // `told` は更新しない: 本物の配達が起きたわけではないため。
      if (staleSameKeyRecovery) {
        folded.set(tokenId, (folded.get(tokenId) ?? 0) + 1);
        return { kind: 'fold' };
      }
      const identity = deliveredIdentity(reopened);
      if (told.get(tokenId) === identity) {
        folded.set(tokenId, (folded.get(tokenId) ?? 0) + 1);
        return { kind: 'fold' };
      }
      const count = folded.get(tokenId) ?? 0;
      folded.delete(tokenId);
      told.set(tokenId, identity);
      return { kind: 'wake', folded: count };
    },
    observeUnusable() {
      told.clear();
    },
  };
}

export function describeReopenedTokenNotice(
  reopened: ReopenedToken,
  folded: number,
  observedAt: string,
): string {
  const base =
    `認証トークンが通る状態に戻った（${reopened.how}）: ` +
    `「${reopened.label}」（id ${reopened.tokenId}）。` +
    '枠で止まっていた仕事は、ここから再開できる。';
  if (folded <= 0) return base;
  return (
    `${base}（この間に同じ合図が ${String(folded + 1)} 件届き、1件にまとめた。` +
    `本文は ${observedAt} の観測である）`
  );
}

// `console.warn` で倒さず例外にする: `entry.event` はこのプロセスが直前に組み立てた値で、別デプロイを跨いで読み直した値ではないため。
function assertTokenRotationEventHandled(event: never): never {
  throw new Error(`alteroidd: 認証トークンの日誌で未知の event: ${String(event)}`);
}

export async function main(): Promise<void> {
  // 読めない port は黙って既定やランダムな port へ倒さず断る: 設定の誤りが成功に見えるため。
  const resolvedPort = resolvePort(process.env);
  if (!resolvedPort.ok) throw new Error(resolvedPort.message);
  const port = resolvedPort.port;

  const storage = await openStorage();
  const { paths } = storage;

  // 日誌の書き手は `journalBus` を通す: 通さない書き手の追記は `GET /journal/stream` に流れないため。
  const journalBus = createJournalBus(storage.stores.journal);
  // 口だけ先に作り、地図が後から購読する: プールが `createApp` より先に作られるため。
  const workerToolBus = createWorkerToolBus();
  const stores: Stores = { ...storage.stores, journal: journalBus.journal };

  await seedDefaultEnvVars(stores);
  // 子へ渡す env の土台は書き写す前のスナップショットにする: 書き写した後の `process.env` だと、正本から外した名前の古い値が子に残り続けるため。
  const bootEnvSnapshot: NodeJS.ProcessEnv = { ...process.env };
  const localRunnerEnv: NodeJS.ProcessEnv = { ...bootEnvSnapshot };
  await applyAppScopedEnvVars(stores, process.env, localRunnerEnv);
  await pruneExtractedPluginsOnBoot({ root: paths.root, store: stores.plugins });

  const workspace = workspaceOf(process.env, process.cwd());
  const runnerEventJournalFold = new RunnerEventJournalFold();

  // 器の生死や設定の押し込みの不明は日誌へ載せない: 黙って死んだ器へ挑み直すたびに1行増え、`journal_read` の窓が同じ行で埋まって本物の記録が押し出されるため。
  // 同一本文の反復だけを畳む（#1311）。キーごとに窓を持ち、書く型は `external_event` / `runner` の1つに固定してある。
  const runnerEventJournalWriter = createRunnerEventJournalWriter({
    journal: stores.journal,
    fold: runnerEventJournalFold,
    now: Date.now,
    onDropped: ({ kind, summary, error }) => {
      writeStderrLine(
        `alteroidd: runner の出来事${kind === 'folded' ? '（畳んだ要約）' : ''}を日誌へ残せませんでした: ${reasonOf(error)}\n` +
          `  ${summary}\n`,
      );
    },
  });

  const reportRunnerUnknown = (report: RunnerUnknownReport): void => {
    const managerId = managerIdOfRunnerPath(report.path);
    if (managerId === undefined) {
      writeStderrLine(`alteroidd: ${describeRunnerUnknown(report)}\n`);
      return;
    }
    void runnerEventJournalWriter.write(`unknown:${managerId}`, describeRunnerUnknown(report));
  };

  const reportRunnerDropped = (report: RunnerDroppedEventReport): void => {
    const summary = describeRunnerDropped(report);
    void stores.journal
      .append({ type: 'external_event', source: 'runner', summary })
      .catch((error: unknown) => {
        writeStderrLine(
          `alteroidd: runner の捨てた出来事を日誌へ残せませんでした: ${reasonOf(error)}\n` +
            `  ${summary}\n`,
        );
      });
  };

  const reportRunnerLost = (report: { label: string; runnerId?: string; error: string }): void => {
    const summary =
      `runner (${report.label}${report.runnerId === undefined ? '' : ` / ${report.runnerId}`}) を` +
      `失いました（onLost）: ${report.error}`;
    void runnerEventJournalWriter.write(`lost:${report.label}:${report.runnerId ?? ''}`, summary);
  };

  // デーモンのイベントループが止まったら、何が走っていたかと GC・ヒープを添えて日誌に残す（#4485）。
  // 名乗りの確認の失敗は「止まっていた」までしか言えず、元を絞れないため
  startLoopStallWatch({
    onStall: (stall) => {
      const summary = describeLoopStall(stall);
      void stores.journal
        .append({ type: 'external_event', source: 'loop-stall', summary })
        .catch((error: unknown) => {
          writeStderrLine(
            `alteroidd: ループの停止を日誌へ残せませんでした: ${reasonOf(error)}\n  ${summary}\n`,
          );
        });
    },
  });

  // 止まらないまま上限に近づいたヒープも知らせる。`loop-stall` は止まった後にしか出ない。
  // 上限を越えた跨ぎの1回だけ積む（毎周積むと日誌が溢れる。`startHeapWatch` が再武装の閾値まで黙る）
  startHeapWatch({
    onHigh: (high) => {
      const summary = describeHeapHigh(high);
      void stores.journal
        .append({ type: 'external_event', source: DAEMON_HEAP_HIGH_SOURCE, summary })
        .catch((error: unknown) => {
          writeStderrLine(
            `alteroidd: ヒープの高止まりを日誌へ残せませんでした: ${reasonOf(error)}\n  ${summary}\n`,
          );
        });
    },
  });

  const seeds = runnerSeeds({
    workspace,
    env: localRunnerEnv,
    withheldEnvKeys: storage.withheldEnvKeys,
    profilePath: join(paths.state, 'runner-profile.sh'),
    onRunnerUnknown: reportRunnerUnknown,
    onRunnerDropped: reportRunnerDropped,
  });

  // 宛先は後から差し替える: クローンが立ち上がるより先に名簿が動きうるため（`takeOverOnSwap` / `relocateOnLost` / `autoFoldOnPlacementResources` も同じ）。
  // 直に呼ばない: まだ初期化されていない `const` を触る経路が残るため。
  let postToClone: ((text: string) => void) | undefined = undefined;
  const announce = (text: string): void => {
    writeStderrLine(`alteroidd: ${text}\n`);
    postToClone?.(text);
  };
  // 送る時点の `postToClone` と名簿を読む（どちらも後から決まるため。`runners` は下で作るが、読むのは窓が閉じた後）。
  const runnerLostNotice = createRunnerLostNotice({
    send: (text) => postToClone?.(text),
    isBackNow: (lost) =>
      runners.entries().some((entry) => entry.label === lost.label && entry.state === 'connected'),
    // 全台が名乗り直していて未了の委譲が 0 本なら送らない（日誌にだけ残す）。数えられなければ送る。
    listJobs: () => stores.jobs.listJobs(),
    aliveRunnerIds,
    recordSkipped: (entry) => stores.journal.append({ type: 'decision', ...entry, routine: true }),
    warn: (message) => writeStderrLine(`alteroidd: ${message}\n`),
  });
  let takeOverOnSwap: (runnerId?: string) => void = () => {};
  let relocateOnLost: (runnerId?: string) => void = () => {};
  let autoFoldOnPlacementResources: (
    reports: readonly {
      readonly runnerId: string;
      readonly resources: RunnerPlacementResources | undefined;
    }[],
  ) => void = () => {};
  // 名乗りが済んでいる台の runnerId（`runners` は下で作るが、呼ばれるのは作った後）
  function aliveRunnerIds(): ReadonlySet<string> {
    return new Set(
      runners
        .entries()
        .flatMap((entry) =>
          entry.state === 'connected' && entry.runnerId !== undefined ? [entry.runnerId] : [],
        ),
    );
  }
  const runners = createRunnerRegistry([], {
    notify: ({ label, error }) => {
      announce(
        `runner (${label}) を開けず、挑み直しても直らない失敗だったので諦めました: ${redactErrorText(error, process.env)}`,
      );
    },
    onLost: ({ label, runnerId, error }) => {
      // stderr・報告・移送は1台ずつその場で行う。合流するのはクローンへの知らせだけ（受信箱が1台1通になるため）。
      const entry = { label, runnerId, reason: redactErrorText(error, process.env) };
      writeStderrLine(`alteroidd: ${describeRunnerLost(entry)}\n`);
      runnerLostNotice.add(entry);
      reportRunnerLost({ label, runnerId, error });
      relocateOnLost(runnerId);
    },
    // 起こす口は `reattachRunner` と `takeOver()` の両方を繋ぐ: `restore()` だけに繋いだ版は1本も拾えなかったため。
    // 数えられない・読めないときは必ずクローンを起こす: 起こさないのは対象が0本と数え切れたときだけ。
    // 起こさなかった回は `external_event` ではなく `decision` で残す: 起こしたかどうかが日誌から区別できなくなるため。
    onSwap: ({ label, runnerId, before, after }) => {
      const text =
        `runner (${label}${runnerId === undefined ? '' : ` / ${runnerId}`}) に` +
        `別のプロセスが応え始めました（器の入れ替え）。` +
        `そこで走っていた委譲の引き取りを試みます` +
        `（貸し出し期限が切れていない委譲は、切れてから自動で引き取ります）: ` +
        `${before} → ${after}`;
      writeStderrLine(`alteroidd: ${text}\n`);
      void noteRunnerSwap({
        notice: text,
        runnerId,
        listJobs: () => stores.jobs.listJobs(),
        aliveRunnerIds,
        journal: (entry) => stores.journal.append(entry),
        wake: postToClone,
        warn: (message) => writeStderrLine(`alteroidd: ${message}\n`),
      });
      takeOverOnSwap(runnerId);
    },
    // `await` しない: `select()`（延いては `manager_start` の応答）を待たせないため。
    onPlacementResources: (reports) => {
      autoFoldOnPlacementResources(reports);
    },
    // 配置の判断を日誌へ1行残す（#5113）: 残っていないと、後から「なぜその器を選び続けたか」を辿れない。待たない（配置を待たせない）
    onPlacementDecision: (decision) => {
      void stores.journal
        .append({
          type: 'decision',
          decision: `[配置] ${describePlacementDecision(decision)}`,
          grounds:
            '自動配置（manager_start の器の指名なし）の判断。段（健全 → 聞けなかった → pids 飽和）が先、同じ段は点数' +
            '（メモリの余り × pids の余り × コア数 ÷（委譲＋直近の失敗＋1））の大きい方（#5113）',
        })
        .catch((error: unknown) => {
          noteDroppedRecord('配置の判断', decision.chosen, error);
        });
    },
  });
  const runnerDescription = describeRunner();

  // 差し替えられたモデル帯は黙って通さない: 上位帯から降りたことが起動ログに出ていなければ誰も気づけないため。
  const cloneModel = resolveCloneModel();
  if (cloneModel !== CLONE_MODEL) {
    process.stdout.write(
      `alteroidd: クローンのモデル帯を ${CLONE_MODEL} から ${cloneModel} へ差し替えています` +
        `（${CLONE_MODEL_ENV_KEY}）。既定へ戻すにはこの環境変数を外してください\n`,
    );
  }

  // 値が読めない綴りでもそのまま出す: 直後の `createClone` が落ちた後のログだけでは、置いた本人が綴りを疑えないため。
  const placedClonePermission = placedClonePermissionMode();
  if (placedClonePermission !== null) {
    process.stdout.write(
      `alteroidd: ${CLONE_PERMISSION_MODE_ENV_KEY} が置かれています` +
        `（既定 ${DEFAULT_PERMISSION_MODE} → ${placedClonePermission}）。` +
        `これは実行環境の設定であって、クローンの道具を減らすものではありません\n`,
    );
  }

  // 正本はここではない: 実際に SDK へ渡すのは runner で、ここが読むのは自己認識に載せる宣言のため。
  const placedManagerTiers = placedManagerModels();
  for (const { key, value, fallback } of placedManagerTiers) {
    process.stdout.write(
      `alteroidd: ${key} が置かれています（既定 ${fallback} → ${value}）。` +
        `実際にセッションへ渡すのは runner なので、効いているかは runner の起動ログで確かめてください\n`,
    );
  }

  // プロファイルからは伏せる名前を置かせない: 開けると、保存の入口を通ったものがそのまま runner へ降り、下の層の境界を上書きできてしまうため。
  const profile = createProfileApplier({
    vessel: createProfileVessel({
      path: join(paths.state, 'profile.sh'),
      withheldEnvKeys: [...WITHHELD_ENV_KEYS, ...storage.withheldEnvKeys],
    }),
    baseEnv: () => process.env,
  });

  // インスタンスは1つだけ作って全経路へ渡す: 別インスタンスを持つと直列化の意味が消え、層ごとに違う本文が残る（`mcpServerService` / `credentialService` も同じ）。
  const profileService = createProfileService({ stores, applier: profile, runners });

  const mcpServerService = createMcpServerService({ stores, runners });

  const permissionRuleService = createDelegatedPermissionRuleService({ stores, runners });

  const pluginDistributionService = createPluginDistributionService({ stores, runners });

  // 取り元の URL を書き写し前の環境（`bootEnvSnapshot`）から読む: 正本の環境変数はクローンが書けるので、そこから取り元を差し替えられないようにするため
  const pluginFetcher = createPluginFetcher({
    marketplaceUrl: resolveMarketplaceUrl(bootEnvSnapshot.ALTEROID_PLUGIN_MARKETPLACE_URL),
  });

  const codexAuthService = createCodexChatgptAuthService({
    store: stores.codexAuth,
    runners,
    journal: async (entry) => {
      await stores.journal.append(entry);
    },
    // デーモンの env をそのまま子へ渡さない: 記憶ストアの鍵などが漏れるため。渡すのは PATH とプロキシ・証明書の名前だけ。
    startDeviceLogin: () => startCodexDeviceLogin({ env: codexLoginEnvOf(bootEnvSnapshot) }),
  });

  const credentialService = createCredentialService({
    stores,
    runners,
    // 伏せる鍵の名前を渡す: 渡し忘れると、伏せたはずの環境変数を鍵の名前として注入し直せる穴が開くため。
    withheldEnvKeys: [...WITHHELD_ENV_KEYS, ...storage.withheldEnvKeys],
    // 再開の合図は入れない: 鍵の枠切れと違い、止まっていた層を起こす理由が無いため。
    onApplied: () => {
      clone.recycleSessionForToken();
    },
  });

  // 1つだけ作って `tokenPoolService` と `tokenRotator` の両方へ渡す: 別々だと互いの `serial()` が待たず、`PUT /tokens` 直後の `observe()` が古い一覧で書き戻して足した鍵が消える。
  const tokenPoolWriteLock = createTokenPoolWriteLock();

  const tokenPoolService = createTokenPoolService({
    stores,
    writeLock: tokenPoolWriteLock,
    onChanged: (change) => {
      tokenWatch?.poke(change === 'settings' ? 'settings_changed' : 'pool_changed');
    },
  });

  {
    // 保存はし直さない: 書くとデーモンを起こしただけで `updatedAt` が動き、本文を最後に変えた時刻の意味が消えるため。
    const applied = await profileService
      .restore()
      .catch((error: unknown) => ({ ok: false, error: reasonOf(error), output: undefined }));
    if (applied !== null && !applied.ok) {
      // 黙って古い環境で走らせない: 何が効いていないかが見えないと、鍵が届いていないのか権限が足りないのかを切り分けられないため。
      writeStderrLine(
        `alteroidd: 実行環境プロファイルを読めませんでした（クローンには効きません）: ${applied.error ?? '理由不明'}\n`,
      );
    }
  }

  const hostname = bindHostnameOf(process.env, DEFAULT_BIND);

  const authPlan = planAuth(process.env, { port });
  process.stdout.write(`alteroidd: ${authPlan.description}\n`);
  // 起動時の1度だけ（planAuth はここでしか呼ばない）ので、同じ値の注意が重ねて出ることはない
  const unknownAuthMode = unknownAuthModeNote(process.env);
  if (unknownAuthMode !== null) writeStderrLine(`alteroidd: ${unknownAuthMode}\n`);

  // 鍵は入れない: そのままシステムプロンプトへ載るため。
  const self: SelfFacts = {
    storage: storage.description,
    // パスだけを渡さない: pg 構成でここに残るのは state だけで記憶ではなく、「記憶: PostgreSQL」と並べたときに矛盾して見えるため。
    local:
      storage.kind === 'pg'
        ? `${paths.root}（デーモンのローカル状態だけ。記憶は上の器にあり、ここには無い）`
        : `${paths.root}（記憶もここにある。人間が直接開いて書き換える）`,
    workspace,
    // `createClone` へ渡す `cwd` と同じ値にする: 違うと自己認識が嘘になるため。
    cwd: paths.root,
    runner: runnerDescription,
    // 待ち受けアドレスではなく人間が叩く先を渡す: `ALTEROID_BIND=0.0.0.0` は入口ではなく、TLS を手前で終端すれば scheme も違うため。
    entrypoint: authPlan.publicBaseUrl,
    auth: authPlan.description,
    // 固定値を載せない: 人間が帯を動かしたのに、クローンは既定を自分の帯だと思ったまま判断するため。
    // マネージャー・作業者の帯は載せない: 実際に効くのは runner の環境変数で、デーモンの環境からは取れないため。
    models: { clone: cloneModel },
  };

  // 箱を先に作る: probe が現役の env でアカウントを測るために要り、渡さないと回した後は降りたトークンのアカウントを測り続けるため。
  const agentTokenHolder = createAgentTokenHolder();

  // `= undefined` を明示する: `let` だけだと `prefer-const` が `const` を勧めるが、上の closure がこの束縛を参照するため `const` にできない。
  let tokenWatch: TokenRotationWatch | undefined = undefined;
  let tokenTrialWatch: TokenTrialWatch | undefined = undefined;

  // 高々1つしか持たない: 畳むより先に2回回ったら、前の回の合図は古い鍵の話で、入れても同じ結論を2回焼くだけのため。
  // 畳まれるまで入れない: ターンの最中に入れると古い鍵のターンに消費されて、そのターンが死ぬため。
  let pendingTokenWake: (() => void) | undefined = undefined;

  const cloneWakeGate = createCloneWakeGate();

  const tokenRotationJournalFold = new TokenRotationJournalFold();

  // 実セッションに相乗りしない: ターンを回した直後のセッションへ usage 要求を出すと `ProcessTransport is not ready for writing` で失敗するため。
  // 鍵ごとの枠の帳面（#6633）: 現役は下の probe が、それ以外は `tokenLoadSampler` が書く
  const tokenLoadBook = createTokenLoadBook();

  // 配り方 balanced の割り当て（#6633）。設定が読めないときは既定（balanced）と読む: 通る鍵が1本なら全員がその鍵を使うので、読めなくても仕事は止まらない
  const tokenAssignments = createTokenAssignmentBook({
    readTokens: () => stores.tokens.list(),
    balanced: async () =>
      distributionOf(
        await stores.tokens.readSettings().catch(() => DEFAULT_TOKEN_ROTATION_SETTINGS),
      ) === 'balanced',
    loads: () => tokenLoadBook.snapshot(),
  });

  const usagePoller = startUsagePolling({
    queryFn: query,
    cwd: paths.root,
    env: () => agentTokenHolder.values(),
    identity: () => agentTokenHolder.identity(),
    onState: (state, measuredBy) => {
      if (measuredBy !== undefined) tokenLoadBook.record(measuredBy.tokenId, state);
      tokenWatch?.observeAccount(state, measuredBy);
    },
    withheldEnvKeys: storage.withheldEnvKeys,
  });

  const tokenLoadSampler = startTokenLoadSampling({
    queryFn: query,
    cwd: paths.root,
    withheldEnvKeys: storage.withheldEnvKeys,
    tokens: () => stores.tokens.list(),
    activeTokenId: () => agentTokenHolder.identity()?.tokenId,
    book: tokenLoadBook,
  });

  // 回転で撒いた結果は担い手のプールへも渡す（#4725）: 落ちた runner へ撒き直させるため（`agentTokenPushes`）
  const tokenSpread = createTokenSpread({
    runners,
    clone: agentTokenHolder,
    profileEnvNames: () => runnerProfileEnvNames(stores),
    cloneProfileEnvNames: () => Promise.resolve(Object.keys(profile.env())),
    onShadowed: (names, target) => {
      // 先を言い分ける: runner は `runner` / `all` の行、クローンは `app` / `all` の行が影にするので、直す行が違うため。
      const where = target === 'clone' ? 'クローンの' : 'runner へ渡る';
      writeStderrLine(
        `alteroidd: ${where}実行環境プロファイルが認証の鍵と同じ名前を宣言しています。` +
          `回した鍵は${target === 'clone' ? 'クローン' : 'runner'}でこれに上書きされます: ${names.join(', ')}\n`,
      );
    },
  });
  // 器の環境変数（`CLAUDE_CODE_OAUTH_TOKEN`）へフォールバックしない: トークンプールは DB 駆動のみで、通る行が無い状態を環境変数で埋め合わせる経路を残さないため。
  // 鍵を借りている系列: クローンと、名乗った runner の manager・作業者。クローンは後で作るので、作った後に差し込む
  let managerFamiliesInUse: () => ModelFamily[] = () => [];
  let managerModelsInUse: () => Promise<string[]> = () => Promise.resolve([]);
  // 設定で替わりうるので、起動時の固定値ではなく「いま開いているクローンのセッションのモデル」を読む。クローンを作った後に差し込む
  let liveCloneModel: () => string = () => cloneModel;
  const tokenRotator = createTokenRotator({
    stores,
    writeLock: tokenPoolWriteLock,
    familiesInUse: () => {
      const clonesFamily = modelFamilyOf(liveCloneModel());
      return [
        ...new Set([
          ...(clonesFamily === undefined ? [] : [clonesFamily]),
          ...managerFamiliesInUse(),
        ]),
      ];
    },
    probe: {
      probe: (token) =>
        probeTokenCandidate(query, {
          token: token.value,
          cwd: paths.root,
          withheldEnvKeys: storage.withheldEnvKeys,
        }),
    },
    spread: tokenSpread,
  });

  // クローンを作る前に撒き直す: `createClone` は構築の中でループを回し始めるので、後にすると最初のターンが撒く前の状態で走る窓ができるため。
  {
    const restored = await tokenRotator
      .restore()
      .catch((error: unknown) => ({ kind: 'failed' as const, why: reasonOf(error) }));
    // `restore()` が投げた場合は `tokenRestoreEntry` を通さない: `TokenRestoreOutcome` ではなく型が受けないため。
    const entry =
      restored.kind === 'failed'
        ? ({
            type: 'token_rotation' as const,
            event: 'restore_failed' as const,
            text: `認証トークン: 起動時の撒き直しが落ちた。${restored.why}`,
          } satisfies TokenRotationEntry)
        : tokenRestoreEntry(restored);
    if (entry !== null) {
      tokenRotationStream(entry.event).write(
        `alteroidd: ${entry.text.split('\n')[0] ?? entry.text}\n`,
      );
      await stores.journal.append(entry).catch((error: unknown) => {
        noteDroppedRecord('認証トークンの撒き直し', 'journal', error);
      });
    }
  }

  // クローンを作る前に割り当てる: `createClone` は構築の中で最初のターンを回し始めるため（撒き直しを先にするのと同じ理由）
  // 借りる側のモデルを添える: Fable だけ冷えた鍵をクローン（fable）へ配らないため。系列が分からなければ載せない（保守側）。
  // distill などクローンのセッションの中で走るものは、クローンの作業単位に含まれる
  // 最初のセッションが使うモデル（設定があれば設定）の系列で割り当てる。読めないときは環境変数の既定（クローン側も同じに倒す）
  const firstCloneModel = decideCloneModel(
    await stores.modelSettings.read().catch((error: unknown): ModelSettingsRead => ({
      state: 'unreadable',
      reason: reasonOf(error),
    })),
  ).model;
  const cloneFamily = modelFamilyOf(firstCloneModel);
  const cloneAssignmentHint =
    cloneFamily === undefined ? {} : { models: { tiers: [[cloneFamily]] } };
  await tokenAssignments
    .assign(CLONE_ASSIGNMENT_UNIT, cloneAssignmentHint)
    .catch((error: unknown) => {
      noteDroppedRecord('クローンへの鍵の割り当て', CLONE_ASSIGNMENT_UNIT, error);
    });

  const activeTokenValue = async (): Promise<string | undefined> => {
    const active = await stores.tokens.readActive().catch(() => null);
    if (active?.tokenId === undefined) return undefined;
    return (await stores.tokens.list()).find((token) => token.id === active.tokenId)?.value;
  };

  // 現役の鍵で、指定のモデルの本物の1ターンを試す。鍵が無ければ試せなかった（`unverified`）と言う: 別の経路へ黙って倒さない。
  // Web/CLI の口（createApp）と、クローンの委譲ごとのモデル指定の確認（delegationModelVerifier）が同じものを使う。
  const modelTrial = async (model: string): Promise<ModelTrialResult> => {
    const token = await activeTokenValue();
    if (token === undefined) {
      return { kind: 'unverified', reason: '試しに使える現役の認証トークンがプールに無い' };
    }
    return runModelTrial(query, {
      token,
      cwd: paths.root,
      model,
      withheldEnvKeys: storage.withheldEnvKeys,
    });
  };
  const modelCandidates = async (): Promise<ModelCandidatesRead> => {
    const token = await activeTokenValue();
    if (token === undefined) {
      return builtinOnlyModelCandidates('一覧を聞くための現役の認証トークンがプールに無い');
    }
    return listModelCandidates({
      query,
      token,
      usage: stores.usage,
      cwd: paths.root,
      withheldEnvKeys: storage.withheldEnvKeys,
    });
  };
  // 鍵の識別は秘密の値でなく、プールの鍵の id と世代。鍵が回れば覚えを捨てる。
  const delegationModelVerifier = createDelegationModelVerifier({
    candidates: modelCandidates,
    trial: modelTrial,
    keyIdentity: async () => {
      const active = await stores.tokens.readActive().catch(() => null);
      if (active?.tokenId === undefined) return undefined;
      return `${active.tokenId}:${String(active.generation)}`;
    },
  });

  const clone = createClone({
    delegationModelVerifier,
    childEnvBase: bootEnvSnapshot,
    stores,
    // 上限は env から読み直さず置き場の構成から渡す: 道具・担い手のプールが読み直すと枠が開くため。
    attachmentLimits: storage.attachmentLimits,
    accountUsage: () => usagePoller.state(),
    tokenLoads: () => tokenLoadBook.snapshot(),
    scheduler: () => scheduler.list(),
    onScheduledRunNotStarted: (kind, delayMs) => scheduler.retrySoon(kind, delayMs),
    onScheduledRunClaimed: (kind, at) => scheduler.noteClaimed(kind, at),
    cwd: paths.root,
    runners,
    profile,
    profileService,
    credentialService,
    // `storage.withheldEnvKeys` は使わない: pg 構成では `ALTEROID_DATABASE_URL` を含み、それはクローンが記憶ストアへ到達するために要る鍵のため。
    withheldEnvKeys: [...AUTH_WITHHELD_ENV_KEYS],
    mcpServerService,
    pluginDistributionService,
    permissionRuleService,
    codexAuthService,
    self,
    // 割り当てが在ればその鍵、無ければ現役（#6633）。委譲の比べる先は現役のまま（`managerTokenIdentity`）
    credentials: () => {
      const assigned = tokenAssignments.valueOf(CLONE_ASSIGNMENT_UNIT);
      return assigned === undefined
        ? agentTokenHolder.values()
        : { CLAUDE_CODE_OAUTH_TOKEN: assigned };
    },
    tokenIdentity: () =>
      tokenAssignments.target(CLONE_ASSIGNMENT_UNIT) ?? agentTokenHolder.identity(),
    managerTokenIdentity: () => agentTokenHolder.identity(),
    managerTokenAssignment: {
      assign: (managerId, hint) => tokenAssignments.assign(managerId, hint),
      target: (managerId) => tokenAssignments.target(managerId),
    },
    tokenAvailability: async (tokenId) => {
      const token = (await tokenPoolService.list()).tokens.find((entry) => entry.id === tokenId);
      return token === undefined ? undefined : tokenAvailabilityAt(token, Date.now());
    },
    syncRunnerToken: createRunnerTokenSync(agentTokenHolder),
    agentTokenPushes: tokenSpread,
    // 取り出してから呼ぶ: 呼んだ後に消すと、合図の中で例外が出た回だけ残り、次に畳まれたときにもう一度入るため。
    onTokenSessionRecycled: () => {
      const wake = pendingTokenWake;
      pendingTokenWake = undefined;
      wake?.();
    },
    onWorkerToolEvent: (event) => workerToolBus.emit(event),
    // 起動時の `reportBootToolSearch`（見込み）の隣に、最初のターンの観測（実際）を出す（#4921）
    onFirstTurnToolSearch: (line) => reportBootToolSearchObserved(stores, line),
    onUsageObservation: async (observation) => {
      // 成功の観測は `observe` へ渡さない: あちらは枠の観測しか扱わず、成功は別の生産者（`reconsider` の `turn_success`）へ振るため。
      if (observation.succeeded === true) {
        tokenWatch?.observeTurnSuccess(observation.observedBy, observation.model);
        return;
      }
      if (isRejectionForTrialBackoff(observation)) {
        tokenTrialWatch?.noteRejection(observation.observedBy.tokenId);
      }
      // 割り当てた鍵の知らせは現役を回さず、その鍵だけを休ませて持ち主を移す（#6633）。帳面が出していない身元は従来どおり回し手へ
      const assignedBy = observation.observedBy;
      if (assignedBy?.tokenId !== undefined && assignedBy.generation !== undefined) {
        const freshness = tokenAssignments.freshnessOf({
          tokenId: assignedBy.tokenId,
          generation: assignedBy.generation,
        });
        // 前の割り当ての遅れた知らせは捨てる: 持ち主はもう別の鍵へ移っており、休ませると関係の無い鍵の期限を書くため
        if (freshness === 'stale') return;
        if (freshness === 'current') {
          const cooled = await tokenRotator.coolAssigned({
            ...observation,
            observedBy: { ...assignedBy, tokenId: assignedBy.tokenId },
          });
          await settleCooledToken(cooled, observation.notice?.text);
          return;
        }
      }
      const outcome = await tokenRotator.observe(observation);
      // 当たった文言は言い換えずそのまま添える: 人間が claude.ai と突き合わせられ、回復の見込みの分類も効くため。
      await settleTokenOutcome(outcome, {
        ...(observation.notice === undefined ? {} : { noticeText: observation.notice.text }),
      });
    },
    ...(storage.sessionStore === undefined ? {} : { sessionStore: storage.sessionStore }),
  });

  managerFamiliesInUse = () => clone.managers.reportedModelFamilies();
  managerModelsInUse = () => clone.managers.modelsInUse();
  liveCloneModel = () => clone.currentModel ?? cloneModel;

  // 写しを読み直してから見る: 非同期で読むため、空のまま見ると正本に置かれた接続先を見落とす。
  await credentialService.fingerprints().catch(() => undefined);
  for (const line of clone.anthropicRoute()) process.stdout.write(`alteroidd: ${line}\n`);
  await reportBootToolSearch(stores, clone.toolSearchRoute());

  const managerPoller = startManagerPolling({
    managers: clone.managers,
  });

  const archiveFoldConfig = readArchiveFoldConfig();
  for (const note of archiveFoldConfig.notes) writeStderrLine(`alteroidd: ${note}\n`);
  const archiveFolder = startArchiveFolding({
    stores,
    managers: clone.managers,
    everyMinutes: archiveFoldConfig.everyMinutes,
  });

  // 日誌の保持期間の掃除（既定は on。1日1回、`ALTEROID_JOURNAL_RETENTION_AT` を過ぎてから）。クローンのターンは起こさない
  const journalRetentionConfig = readJournalRetentionConfig();
  for (const note of journalRetentionConfig.notes) writeStderrLine(`alteroidd: ${note}\n`);
  const journalRetentionAbort = new AbortController();
  const journalRetentionPoller = startJournalRetentionPolling({
    journal: stores.journal,
    config: journalRetentionConfig,
    signal: journalRetentionAbort.signal,
    // 退避・委譲の生ログの保持。日誌の保持と同じ走行・同じ mode（off なら走らない）
    records: {
      ports: { stores, managers: clone.managers },
      days: journalRetentionConfig.recordDays,
    },
  });

  const sessionEntryKindBackfill = startSessionEntryKindBackfill({
    run: storage.backfillSessionEntryKinds,
  });

  const attachmentPruneConfig = readAttachmentPruneConfig();
  for (const note of [
    ...readAttachmentLimits().notes,
    ...readIntegrationAttachmentNoticeBytes().notes,
    ...attachmentPruneConfig.notes,
  ]) {
    writeStderrLine(`alteroidd: ${note}\n`);
  }
  const attachmentPruner = startAttachmentPruning({
    stores,
    copiesDir: attachmentCopiesDir(paths.root),
    everyMinutes: attachmentPruneConfig.everyMinutes,
    onResult: reportAttachmentPruned,
  });
  // 起動時に1回、その後は周期。デーモンが異常終了して /tmp に残ったクローンの MCP 設定（資格入り）を掃く（#5222）
  const cloneMcpConfigSweeper = startCloneMcpConfigSweeping({ journal: stores.journal });

  // 割り当てた鍵1本を休ませた結果を日誌へ残し、持ち主を移す（#6633）
  async function settleCooledToken(
    outcome: Awaited<ReturnType<typeof tokenRotator.coolAssigned>>,
    noticeText: string | undefined,
  ): Promise<void> {
    if (outcome.kind === 'ignored') return;
    if (outcome.kind === 'cooled') {
      const cooldownAt =
        outcome.cooldownUntil === undefined
          ? undefined
          : new Date(outcome.cooldownUntil).toISOString();
      // 系列だけを冷やしたときは、全体の枠が尽きたと読まれない文にする: 他の系列ではこの鍵は止まっていない
      const head =
        outcome.modelFamily === undefined
          ? `認証トークン: 割り当てた「${outcome.label}」（id ${outcome.tokenId}）が枠に当たったので休ませた${cooldownAt === undefined ? '' : `（${cooldownAt} まで）`}。`
          : `認証トークン: 割り当てた「${outcome.label}」（id ${outcome.tokenId}）は、系列 ${outcome.modelFamily} だけ止まった${cooldownAt === undefined ? '' : `（明け ${cooldownAt}）`}。他の系列ではこの鍵は止まっていない。`;
      await appendTokenRotationJournal({
        type: 'token_rotation',
        event: 'cooled',
        signal: outcome.signal,
        freshness: 'current',
        ...(outcome.modelFamily === undefined ? {} : { modelFamily: outcome.modelFamily }),
        text:
          head +
          '使用中のトークン（現役）は切り替えていない。' +
          (noticeText === undefined ? '' : `\n当たった文言: ${noticeText}`),
      });
    }
    await settleReassignment(await tokenAssignments.evacuate(outcome.tokenId));
  }

  // 持ち主を移した結果を日誌へ残し、移ったクローンは畳み直し、委譲は枠で止まっていれば起こす（#6633）
  async function settleReassignment(result: TokenEvacuation): Promise<void> {
    if (result.moved.length === 0 && result.stranded.length === 0) return;
    const lines = [
      ...result.moved.map((move) =>
        move.from === undefined
          ? `${move.unitId}: 割り当て待ちだったので「${move.label}」（id ${move.to.tokenId}）を割り当てた`
          : `${move.unitId}: ${move.from.tokenId} → 「${move.label}」（id ${move.to.tokenId}）`,
      ),
      ...result.stranded.map(
        (unitId) => `${unitId}: 通るトークンが無いので割り当てを外した（使用中のトークンで走る）`,
      ),
    ];
    await appendTokenRotationJournal({
      type: 'token_rotation',
      event: 'reassigned',
      text: `認証トークン: 休ませたトークンを使っていた作業を移した\n${lines.join('\n')}`,
    });
    const cloneMove = result.moved.find((move) => move.unitId === CLONE_ASSIGNMENT_UNIT);
    if (cloneMove !== undefined) {
      const cloneRecycled = clone.recycleSessionForToken();
      const cloneWake = cloneWakeFor({
        tokenId: cloneMove.to.tokenId,
        label: cloneMove.label,
        how: '回した',
      });
      if (cloneRecycled === 'now') cloneWake();
      else pendingTokenWake = cloneWake;
    } else if (result.stranded.includes(CLONE_ASSIGNMENT_UNIT)) {
      clone.recycleSessionForToken();
    }
    const movedManagers = [...result.moved.map((move) => move.unitId), ...result.stranded].filter(
      (unitId) => unitId !== CLONE_ASSIGNMENT_UNIT,
    );
    if (movedManagers.length === 0) return;
    // 走っている委譲は次の send で畳み直される（StaleTokenFold が割り当てと比べる）。枠で止まっている委譲だけをここで起こす
    void clone.managers
      .restore()
      .then(() => clone.managers.resumeStoppedByUsage())
      .then((nudged) => {
        if (nudged.length === 0) return;
        process.stdout.write(
          `alteroidd: 鍵の割り当てを移したので、枠で止まっていた委譲へ続きを促しました: ${nudged.join(', ')}\n`,
        );
      })
      .catch((error: unknown) => {
        writeStderrLine(
          `alteroidd: 鍵の割り当てを移した後の委譲の起こし直しに失敗しました: ${reasonOf(error)}\n`,
        );
      });
  }

  async function appendTokenRotationJournal(entry: TokenRotationEntry): Promise<void> {
    tokenRotationStream(entry.event).write(
      `alteroidd: ${entry.text.split('\n')[0] ?? entry.text}\n`,
    );
    await stores.journal.append(entry).catch((error: unknown) => {
      noteDroppedRecord('認証トークンの割り当て', 'journal', error);
    });
  }

  // クローンへ「鍵が通る状態に戻った」を知らせる合図を組む（回した・戻った回と、balanced で割り当てを移した回が同じ門を通る。#6633）
  function cloneWakeFor(reopened: ReopenedToken): () => void {
    return () => {
      // 判定は `staleObservedRecoveryForBlockedKey` と同じ関数を呼び、コピーしない: 片方だけ直したときに黙ってずれるため。
      const observedRecovery = reopened.how === 'また通るようになった';
      const staleSameKeyRecovery = staleObservedRecoveryForBlockedKey({
        observedRecovery,
        reopenedTokenId: reopened.tokenId,
        blockedResetsAt: clone.usageBlockedResetsAt,
        blockedTokenId: clone.usageBlockedTokenId,
      });
      const decision = cloneWakeGate.decide(
        reopened,
        clone.usageBlocked,
        clone.usageReleasePending,
        staleSameKeyRecovery,
      );
      if (decision.kind === 'fold') {
        // 畳んだ理由は4つを言い分ける: 潰すと、往復・ターンを跨いだ反復・同じ鍵の使い回し・本当に静かな場合が跡から読めなくなるため。
        const why = !clone.usageBlocked
          ? 'クローンは枠で止まっていないので起こさない'
          : clone.usageReleasePending
            ? 'クローンは枠で止まっているが、再開の印が既に立っている（もう起こしてあるので重ねない）'
            : staleSameKeyRecovery
              ? '同じ鍵・同じ回復予定時刻（resetsAt）に対する観測ベースの使い回しで、プールの構成は変わっていない'
              : '前に同じ合図（同じ鍵・同じ根拠）を配ってあり、そのあいだ鍵が通らなくなったことを観測していない';
        process.stdout.write(
          `alteroidd: 認証トークンが通る状態に戻った合図を畳んだ（${why}）: ` +
            `「${reopened.label}」（id ${reopened.tokenId}）\n`,
        );
      } else {
        // 本文の観測時刻と合図の `at` は同じ値にする: `new Date()` を2回呼ぶと本文の内側と外側でズレた時刻を名乗るため。
        const observedAt = new Date().toISOString();
        clone.post({
          type: 'external',
          id: randomUUID(),
          at: observedAt,
          source: TOKEN_POOL_REOPENED_SOURCE,
          payload: {
            text: describeReopenedTokenNotice(reopened, decision.folded, observedAt),
            tokenId: reopened.tokenId,
            observedRecovery,
          },
          // 畳み込みの鍵を `payload.text` から取らない: 畳んだ件数を含むため、件数が違うだけで別の鍵になり受信箱側の畳み込みが効かない。
          identity: deliveredIdentity(reopened),
        });
      }
    };
  }

  // 観測から来た回と状態から来た回で同じここを通す: 別々に書くと、片方だけが `parked` を知らない・セッションを作り直す、という食い違いが静かに生まれるため。
  async function settleTokenOutcome(
    outcome: TokenRotationOutcome,
    observed?: { noticeText?: string },
  ): Promise<void> {
    const entry = tokenRotationEntry(outcome, observed);

    // `parked` でもセッションを作り直す: 冷却が明けた後に古い鍵のまま挑むのが最悪の形のため。
    // 返り値を捨てない: `'deferred'` のときに再開の合図を先に入れると、古い鍵のターンに消費されてそのターンが死ぬため。
    // 割り当てを持つクローンは現役が回っても走る鍵が変わらないので畳まない（#6633）
    const recycled =
      (outcome.kind === 'rotated' || outcome.kind === 'parked') &&
      tokenAssignments.target(CLONE_ASSIGNMENT_UNIT) === undefined
        ? clone.recycleSessionForToken()
        : 'now';

    // `parked` では起こさない: 撒いた鍵は `cooldownUntil` まで通らず、起こしても同じところで止まって保持していた合図を1件無駄に焼くため。
    // マネージャーの `restore()` はクローンの門にも、クローンのセッションの作り直しにも待たせない（下で `recycled` より先に呼ぶ）: マネージャーはクローンと独立に枠で止まりうるため。
    // `reopenedTokenOf` より前に呼ぶ: 鍵が通らなくなったことを観測した後の「また通るようになった」は新しい知らせとして配る必要があるため。
    if (outcome.kind === 'parked' || outcome.kind === 'exhausted') {
      cloneWakeGate.observeUnusable();
    }

    const reopened = reopenedTokenOf(outcome);
    if (reopened !== undefined) {
      // クローンへの知らせだけを持つ（マネージャーの起こし直しは含めない。下で先に呼ぶ）。
      // 合図は新しい鍵で受け取れるようになってから入れる: 走行中のターンは古い鍵のままで、そこへ入れると合図がそのターンに消費されるため。
      const wake = cloneWakeFor(reopened);
      // マネージャーの起こし直しは、クローンのセッションの作り直し（`recycled`）を待たずに先に呼ぶ: マネージャーはクローンのセッションと独立に枠で止まりうるため、
      // クローンが長いターンの最中・受信箱が詰まっている間も後ろに並ばせない。待たせるのはクローンへの知らせ（上の `wake`）だけ。
      // 待たない: 引き取りは runner への問い合わせで落ちうる・遅いため、回した結果の記録を縛らない。
      // `restore()` → `resumeStoppedByUsage()` の順を逆にも並行にもしない: 同じ委譲へ一言が2つ入る窓ができるため。
      void clone.managers
        .restore()
        .then(() => clone.managers.resumeStoppedByUsage())
        .then((nudged) => {
          if (nudged.length === 0) return;
          process.stdout.write(
            `alteroidd: 認証トークンが戻ったので、枠で止まっていた委譲へ続きを促しました: ${nudged.join(', ')}\n`,
          );
        })
        .catch((error: unknown) => {
          writeStderrLine(
            `alteroidd: 認証トークンが戻った後のマネージャーの引き継ぎに失敗しました: ${reasonOf(error)}\n`,
          );
        });
      if (recycled === 'now') wake();
      else pendingTokenWake = wake;
    }

    if (entry === null) return;
    // 畳みの外で常に書く: 畳むのは日誌への追記だけのため。
    tokenRotationStream(entry.event).write(
      `alteroidd: ${entry.text.split('\n')[0] ?? entry.text}\n`,
    );

    // 要約を先に書く: 日誌は時系列で読まれ、要約より後に次の1件目が来る必要があるため。
    const folded = tokenRotationJournalFold.observe(entry, Date.now());
    if (folded.summary !== undefined) {
      await stores.journal.append(folded.summary).catch((error: unknown) => {
        noteDroppedRecord('認証トークンの切替（畳んだ要約）', 'journal', error);
      });
    }
    if (!folded.write) return;
    // 追記の失敗を投げ直さない: 回せたのに「回し手が落ちた」として報告されるため。
    await stores.journal.append(entry).catch((error: unknown) => {
      noteDroppedRecord('認証トークンの切替', 'journal', error);
    });
  }

  tokenWatch = startTokenRotationWatch({
    rotator: tokenRotator,
    onOutcome: async (outcome) => {
      await settleTokenOutcome(outcome);
      // 割り当てた鍵が通らなくなった（外された・消えた・値が替わった・冷却に入った）持ち主を移し直す（#6633）。目盛り・プールの変更ごとに見る
      await tokenAssignments
        .reconcile()
        .then((moved) => settleReassignment(moved))
        .catch((error: unknown) => {
          noteDroppedRecord('鍵の割り当ての見直し', 'reconcile', error);
        });
    },
  });

  // 自動の試しと手動の試しで同じ口を使う（偽陽性の性質も同じ）。
  const tokenTrialPort: TokenTrialPort = {
    // 試したモデルを記録の口へ渡す: 系列だけの上限なら、その系列の冷却だけを書き・消すため
    get model() {
      return liveCloneModel();
    },
    // いま開いている clone のモデルが先頭、続いて設定・走行中の委譲が指定した manager・作業者のモデル（無ければ runner が名乗ったもの）
    modelsInUse: async () =>
      foldModelsByFamily([liveCloneModel(), ...(await managerModelsInUse())]),
    trial: (token, trialOptions) =>
      runTokenTrial(query, {
        token: token.value,
        cwd: paths.root,
        // 層と同じモデルを渡す: 枠がモデル別のことがあり、層とモデルが違うと試しが通っても層は通らない偽陽性になるため。
        model: trialOptions?.model ?? liveCloneModel(),
        withheldEnvKeys: storage.withheldEnvKeys,
      }),
  };

  tokenTrialWatch = startTokenTrialWatch({
    stores,
    trial: tokenTrialPort,
    recordTrialVerdict: (input) => tokenRotator.recordTrialVerdict(input),
    recordTrialSuccess: (input) => tokenRotator.recordTrialSuccess(input),
    onOutcome: (outcome) => settleTokenOutcome(outcome),
  });

  // 手動の試しは自動の見回し（`tokenTrialWatch`）の中の `lastTriedAt` と別に、最終試行時刻を持つ。
  const manualTokenTry = createManualTokenTry({
    listTokens: () => stores.tokens.list(),
    trial: tokenTrialPort,
    recordTrialVerdict: (input) => tokenRotator.recordTrialVerdict(input),
    recordTrialSuccess: (input) => tokenRotator.recordTrialSuccess(input),
    onOutcome: (outcome) => settleTokenOutcome(outcome),
  });

  // 撒き直しの後に見直す: 先に記録どおりの状態を作らないと、撒き直せていない状態を見て判定することになるため。
  tokenWatch.poke('startup');

  // 起動ごとに作り直す: 状態ファイルが残っていても、PID の再利用で別プロセスを自分だと誤認させないため。
  const token = randomUUID();

  const schedule = readScheduleConfig();
  for (const note of schedule.notes) writeStderrLine(`alteroidd: ${note}\n`);
  const scheduler = createScheduler({
    entries: buildSchedule(schedule),
    post: (event) => clone.post(event),
    schedules: stores.schedules,
    inbox: stores.inbox,
    // 位相の読み書きの失敗を黙らせない: 時計は止まらないので、ここが唯一「効いていない」に気づける場所のため。
    onError: (message) => {
      writeStderrLine(`alteroidd: ${message}\n`);
    },
  });

  postToClone = (text: string): void => {
    clone.post({
      type: 'external',
      id: randomUUID(),
      at: new Date().toISOString(),
      source: DAEMON_RUNNER_REGISTRY_SOURCE,
      payload: { text },
    });
  };

  // 起動時に1度きりにしない: runner を待たずに立ち上がる構成では、誰も繋がっていない名簿を見て「引き取るものは無い」と結論してしまうため。
  const takeOver = async (): Promise<void> => {
    const restored = await clone.managers.restore().catch((error: unknown) => {
      writeStderrLine(`alteroidd: マネージャーの引き継ぎに失敗しました: ${reasonOf(error)}\n`);
      return [];
    });
    if (restored.length > 0) {
      process.stdout.write(
        `alteroidd: 再起動前のマネージャーを引き継ぎました: ${restored
          .map((manager) => manager.managerId)
          .join(', ')}\n`,
      );
    }
  };
  runners.subscribe(() => {
    void takeOver();
    tokenWatch?.poke('runner_connected');
  });
  // 起こす数をこちらで絞らない: 絞った回に現れた委譲が拾われないため。
  takeOverOnSwap = (runnerId) => {
    if (runnerId !== undefined) {
      void clone.managers.reattachRunner(runnerId).catch((error: unknown) => {
        writeStderrLine(
          `alteroidd: 入れ替わった runner (${runnerId}) の取り直しに失敗しました: ${reasonOf(error)}\n`,
        );
      });
    }
    void takeOver();
    tokenWatch?.poke('runner_connected');
  };
  relocateOnLost = (runnerId) => {
    if (runnerId !== undefined) clone.managers.relocateFrom(runnerId);
  };
  autoFoldOnPlacementResources = (reports) => {
    for (const report of reports) {
      // `pids` が取れなかった器は渡さない: 「聞けなかった」を「逼迫していない」に倒さないため。
      if (report.resources?.pids === undefined) continue;
      clone.managers.autoFoldOnPlacementPressure(report.runnerId, report.resources.pids);
    }
  };

  // 捨てた値は黙って飲み込まない: 許可したつもりとの差が境界の穴になるため。
  const { origins: allowedOrigins, rejected } = parseAllowedOrigins(
    process.env.ALTEROID_ALLOWED_ORIGINS,
  );
  for (const value of rejected) {
    writeStderrLine(
      `alteroidd: ALTEROID_ALLOWED_ORIGINS の "${value}" を無視しました` +
        '（scheme://host[:port] の形だけを受け付けます。* と経路付きは不可）\n',
    );
  }
  if (allowedOrigins.length > 0) {
    process.stdout.write(
      `alteroidd: 次のオリジンからのブラウザ呼び出しを許可します: ${allowedOrigins.join(', ')}\n`,
    );
  }

  // HTTP API の要求ごとの時間（#5089）。窓ごとに日誌へ1行、遅い要求はその場で stderr へ
  const httpTiming = startHttpTimingCollector({
    journal: stores.journal,
    writeLine: (line) => {
      writeStderrLine(line);
    },
    onDropped: (error) => {
      noteDroppedRecord('HTTP API の時間（http_timing）', 'journal', error);
    },
  });

  const app = createApp({
    clone,
    stores,
    token,
    httpTiming,
    shutdown: () => void shutdown(),
    scheduler,
    storage: storage.description,
    runners,
    cloneModel: self.models.clone,
    // 割り当てが在ればそれ、無ければ現役（クローンは割り当てが無いとき現役の鍵で走る）
    cloneTokenId: () =>
      tokenAssignments.target(CLONE_ASSIGNMENT_UNIT)?.tokenId ??
      agentTokenHolder.identity()?.tokenId,
    journalEvents: journalBus,
    // ポーラーと同じ値を名乗る（`GET /journal/retention`）: 環境を二度読むと、片方だけ読み直された設定を名乗りうる
    journalRetentionConfig,
    workerToolEvents: workerToolBus,
    storageProbe: storage.probe,
    accountUsage: () => usagePoller.state(),
    allowedOrigins,
    auth: { plan: authPlan },
    profile: profileService,
    credentials: credentialService,
    mcpServers: mcpServerService,
    permissionRules: permissionRuleService,
    pluginFetcher,
    pluginDistribution: pluginDistributionService,
    codexAuth: codexAuthService,
    tokens: tokenPoolService,
    tokenTry: manualTokenTry,
    modelTrial,
    modelCandidates,
    tokenLoads: () => tokenLoadBook.snapshot(),
    clearSessionLog: storage.clearSessionLog,
    vacuumFull: storage.vacuumFull,
    attachmentCopiesDir: attachmentCopiesDir(paths.root),
    attachmentLimits: storage.attachmentLimits,
  });
  // 黙って外へ出さない: ここは叩けばクローンのターンが起きる実行の口のため。
  // 認証が無くても起動は止めない: 手前に境界を置いて開ける運用を壊さないため
  if (hostname !== DEFAULT_BIND && hostname !== 'localhost' && hostname !== '::1') {
    writeStderrLine(
      authPlan.enabled
        ? `alteroidd: ${hostname} で待ち受けます。認証は有効ですが、` +
            'TLS は手前の層（リバースプロキシ・トンネル）で終端してください' +
            '（トークンが平文で流れます）。\n'
        : `alteroidd: ⚠ ${hostname} で待ち受けます。この API に認証はありません。` +
            'このままでは、届く人は誰でもクローンのターンを起こし、記憶を読めます。' +
            '外から届く形で使うなら、必ずログイン（ALTEROID_GOOGLE_CLIENT_ID / ALTEROID_GOOGLE_CLIENT_SECRET）を立ててください' +
            '（ALTEROID_AUTH=off を置いているなら外す）。' +
            '手前に別の境界（認証付きのリバースプロキシ・トンネル）を置いているときだけ、このままでよい。\n',
    );
  }

  const server = serve({ fetch: app.fetch, port, hostname });
  // 大きいファイルの上げ（`POST /attachments`。2 GiB）が Node 既定の 300 秒で切られないように
  applyAttachmentRequestTimeout(server as unknown as { requestTimeout: number });

  server.on('connection', (socket) => {
    socket.setKeepAlive(true, TCP_KEEPALIVE_DELAY_MS);
  });

  server.on('error', (error: unknown) => {
    // `process.stderr.write` は使わない: fd がパイプだと非同期で、直後の exit に巻き込まれて書いた行が失われることがあるため。
    writeStderrSync(`alteroidd: 待ち受けに失敗しました (port ${port}): ${reasonOf(error)}\n`);
    process.exit(1);
  });

  // 待ち受けを開けてから runner へ繋ぐ: 逆にすると、runner に依存しない chat・日誌・日報・承認への回答が runner が上がるまで受け付けられない。
  for (const seed of seeds) {
    void runners.register(seed).catch((error: unknown) => {
      writeStderrLine(
        `alteroidd: runner (${seed.label}) を名簿に載せられません: ${reasonOf(error)}\n`,
      );
    });
  }

  let dailyReportCatchup: DailyReportCatchup | undefined;
  let stopping = false;
  async function shutdown(): Promise<void> {
    if (stopping) return;
    stopping = true;
    await shutdownThenExit({
      forcedExitMs: FORCED_EXIT_MS,
      farewellWindowMs: RUNNER_FAREWELL_DEADLINE_MS,
      drain: drainBeforeClone,
      stopClone: (farewellDeadlineAt) => clone.stop({ farewellDeadlineAt }),
      closeStorage: () => storage.close(),
    });
  }
  async function drainBeforeClone(): Promise<void> {
    scheduler.stop();
    dailyReportCatchup?.stop();
    usagePoller.stop();
    tokenLoadSampler.stop();
    managerPoller.stop();
    archiveFolder.stop();
    // 走行中の掃除は次のバッチの前で止まり、done の行（中断した旨）を書く。それを待ってから日誌の書き手を畳む
    journalRetentionAbort.abort();
    journalRetentionPoller.stop();
    sessionEntryKindBackfill.stop();
    attachmentPruner.stop();
    cloneMcpConfigSweeper.stop();
    tokenWatch?.stop();
    tokenTrialWatch?.stop();
    // 窓に残っている器喪失の知らせは、クローンが止まる前に送る。
    runnerLostNotice.flush();
    const foldedAtShutdown = tokenRotationJournalFold.flush();
    if (foldedAtShutdown !== undefined) {
      await stores.journal.append(foldedAtShutdown).catch((error: unknown) => {
        noteDroppedRecord('認証トークンの切替（畳んだ要約、停止時）', 'journal', error);
      });
    }
    await journalRetentionPoller.whenIdle();
    await runnerEventJournalWriter.flushAll();
    server.close();
    // 最後の窓も書く: 夜の反映のたびに器が入れ替わり、書かずに落ちると反映前の数分が毎回欠けるため
    await httpTiming.stop().catch(() => undefined);
    await runners.stop().catch(() => undefined);
    await clearRuntimeInfo(paths.state).catch(() => undefined);
  }

  await writeRuntimeInfo(paths.state, {
    pid: process.pid,
    port,
    startedAt: new Date().toISOString(),
    token,
  });

  process.on('SIGTERM', () => void shutdown());
  process.on('SIGINT', () => void shutdown());

  await scheduler.refresh().catch((error: unknown) => {
    writeStderrLine(`alteroidd: 継続中の依頼を読み込めませんでした: ${reasonOf(error)}\n`);
  });
  scheduler.start();

  const standing = scheduler.list().filter((entry) => entry.request !== undefined);
  if (standing.length > 0) {
    process.stdout.write(
      `alteroidd: 継続中の依頼: ${standing.map((entry) => entry.kind).join(', ')}\n`,
    );
  }

  if (schedule.dailyReportAt !== null) {
    dailyReportCatchup = startDailyReportCatchup({
      journal: stores.journal,
      at: schedule.dailyReportAt,
      lookbackDays: schedule.reportLookbackDays,
      post: (event) => clone.post(event),
      retryDelaysMs: DAILY_REPORT_RETRY_DELAYS_MS,
    });
  }

  process.stdout.write(
    `alteroidd: http://${hostname}:${port} （記憶: ${storage.description} / 作業: ${workspace}）\n`,
  );
}

// argv[1] を素の文字列と比べない: `import.meta.url` は realpath 済み・パーセントエンコード済みで、空白入りパスや symlink で誤判定するため。
function invokedDirectly(): boolean {
  const entry = process.argv[1];
  if (entry === undefined) return false;
  try {
    return import.meta.url === pathToFileURL(realpathSync(entry)).href;
  } catch {
    return false;
  }
}

if (invokedDirectly()) {
  // module のトップレベルにも `main()` の中にも置かない: 前者は `main` を import するテストにまで網が張られ、後者は `main()` の頭までの窓が開く。
  // `uncaughtException` へ上げない: 既定の終了が止まり、器が「壊れた」と判定できる唯一の材料（プロセスの終了）が消えるため。
  installUncaughtNet('alteroidd');

  main().catch((error: unknown) => {
    writeStderrSync(`alteroidd: 起動に失敗しました: ${reasonOf(error)}\n`);
    process.exit(1);
  });
}
