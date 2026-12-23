import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import { Readable } from 'node:stream';
import type { ReadableStream as NodeWebReadableStream } from 'node:stream/web';

import type {
  RunnerEvent,
  RunnerHost,
  RunnerManagerPeersAnnouncement,
  RunnerPickupFileKind,
} from '@alteroid/core';
import {
  DEFAULT_SSE_HEARTBEAT_MS,
  isArchiveRefId,
  isOutboxFileId,
  readAttachmentLimits,
  readExecutionResources,
  reasonOf,
  RunnerAttachmentRejectedError,
  RunnerAttachmentStageError,
  runnerAttachmentBodyLimit,
  resolveBuildRevision,
  RUNNER_CAPABILITIES,
  startSseHeartbeat,
  RunnerFenceError,
  runnerAnswerCommandSchema,
  runnerSetModelCommandSchema,
  runnerRescueRefDeleteRequestSchema,
  runnerMessageCommandSchema,
  runnerResumeCommandSchema,
  runnerSetCredentialsCommandSchema,
  runnerSetMcpServersCommandSchema,
  runnerSetPermissionRulesCommandSchema,
  runnerSetPluginCommandSchema,
  runnerRetainPluginsCommandSchema,
  decodeRunnerPlugin,
  RunnerPluginExtractError,
  RUNNER_PLUGIN_BODY_LIMIT_BYTES,
  RUNNER_PLUGIN_RETAIN_BODY_LIMIT_BYTES,
  runnerSetCodexAuthCommandSchema,
  runnerTakeCodexAuthWriteBackCommandSchema,
  runnerSetProfileCommandSchema,
  runnerStartCommandSchema,
  writeStderrLine,
} from '@alteroid/core';
import { zValidator } from '@hono/zod-validator';
import { z } from 'zod';
import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import type { Context } from 'hono';
import { createMiddleware } from 'hono/factory';
import { streamSSE } from 'hono/streaming';

import { MAX_STRING_CHARS, parseResumeBody, ResumeBodyError } from './resume-body.js';
import type { TaskBreakdownReader } from './tasks.js';

// 逆向きのコールバックを足さない: runner の中の子プロセス（マネージャー）がその経路で記憶へ届くようになるため。
interface RunnerAppDeps {
  host: RunnerHost;
  outbox: Outbox;
  // 鍵そのものではなくハッシュだけ持つ: 素の鍵を環境変数に置くとマネージャーが読めて、自分宛の許可確認に自分で allow を返せるため。
  tokenSha256: string;
  // 既定を持たない: 降ろす UID を知らない読み手は観測が動かないため、起動の側（`index.ts`）が組んで渡す。
  taskBreakdownReader: TaskBreakdownReader;
  // hello で名乗るモデル（既定の帯で埋めず、起動の側が env から決めた値を載せる）。
  managerModel: string;
  // 人間が置いたときだけ。無ければ hello に載せない（JSON が欄ごと落とす）: 「指定なし（マネージャーを継ぐ）」であって、偽の値で埋めない。
  workerModel: string | undefined;
  /** resume の本文を1本の文字列で読む上限（既定は V8 の上限）。試験だけが小さくする: 5 億字を超える本文を作らずに、切って読む道を通すため。 */
  resumeBodyMaxStringChars?: number;
}

const TRANSCRIPT_TAIL_MAX_CHARS = 2_000_000;

// 別口の添付の控え（クエリ）。`size` は10進の整数、`sha256` は小文字の hex（64桁）だけを受ける。
const attachmentStageQuery = z.object({
  name: z.string(),
  type: z.string(),
  size: z
    .string()
    .regex(/^\d{1,16}$/)
    .transform(Number),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
});

const AUTH_SCHEME = /^Bearer\s+(.+)$/i;

/**
 * hello に載せる peer の欄。開いている peer が無ければ `managerPeers` を送らない
 * （`manager-peers` の能力で「無い」と読める）。閉じている理由は在るときだけ送る。
 */
function helloManagerPeers(
  announcement: RunnerManagerPeersAnnouncement | undefined,
): Partial<RunnerManagerPeersAnnouncement> {
  if (announcement === undefined) return {};
  return {
    ...(announcement.managerPeers.length === 0 ? {} : { managerPeers: announcement.managerPeers }),
    ...(announcement.managerPeersClosed === undefined
      ? {}
      : { managerPeersClosed: announcement.managerPeersClosed }),
  };
}

function sha256(value: string): Buffer {
  return createHash('sha256').update(value, 'utf8').digest();
}

// 定数時間で比べる: 総当たりに時間の手がかりを与えないため。
function matches(header: string | undefined, expectedHex: string): boolean {
  const token = AUTH_SCHEME.exec(header ?? '')?.[1];
  if (token === undefined) return false;
  // 不正な hex は例外にならず、切れた Buffer になる（下の長さの検査で落ちる）。
  const expected = Buffer.from(expectedHex, 'hex');
  if (expected.length !== 32) return false;
  return timingSafeEqual(sha256(token), expected);
}

// 連番を `RunnerEvent` に載せない: wire の形を変えずに、取りこぼしの手当てを配送層だけで済ませるため。
type OutboxSeq = number;

// 列の1件。連番と `queuedAt` は `push` のときに1回だけ振り、以後は書き換えない（差し戻しで振り直すと、次の接続で同じ出来事が2回届き、最古の時刻の計器が嘘になるため）。
interface OutboxItem {
  event: RunnerEvent;
  queuedAt: string;
  seq: OutboxSeq;
  // 書き出した本文（`JSON.stringify(event)`）の字数。書き終えるまで無い
  chars?: number;
}

interface OutboxPendingGroup {
  type: string;
  managerId?: string;
  count: number;
  oldestAt: string;
}

// 畳む直前に、まだデーモンへ届けていない分（`pending` と同じ範囲）の内訳。購読の有無は区別しない: 出来事は列にしか無いため。
export interface OutboxShutdownSnapshot {
  count: number;
  oldestAt?: string;
  groups: OutboxPendingGroup[];
}

/**
 * `/events` の1接続が持つのは「次に書く連番」（cursor）だけ。出来事そのものは `Outbox` の列にしか無い。
 * 書き込みが成功したら `wrote` で進める。失敗・締め切り越え・置き換えのときは進めず、cursor は接続と一緒に捨てる。
 */
interface OutboxSubscription {
  /** 新しい接続に置き換えられたら true。以後 `wrote` は何も進めない（止まっていた書き込みが後から成功で返っても、書き終えたことにしない）。 */
  readonly superseded: boolean;
  /** 次に書く1件。書き終える（`wrote`）まで同じものを返す。 */
  peek(): OutboxItem | undefined;
  wrote(item: OutboxItem, chars?: number): void;
  /** この接続がこれから書く件数（cursor 以降。書きかけの1件を含む）。 */
  pending(): number;
  detach(): void;
}

interface SubscriptionState {
  cursor: OutboxSeq;
  superseded: boolean;
  wake: () => void;
  onSuperseded: (() => void) | undefined;
}

// 溜める量に上限を置かない: 上限は取りこぼしになるため。落とすのは、書き終えた分（控え）だけである。
export class Outbox {
  // 連番の昇順の1本の列。連番が `#written` 以下は書いた分（控え）、より大きいのはまだ書いていない分。
  readonly #log: OutboxItem[] = [];
  #current: SubscriptionState | null = null;
  #nextSeq: OutboxSeq = 1;
  // 書き終えた連番の最大。接続が変わっても持ち越す（次の接続は、ここより後ろから書き始める）。
  #written: OutboxSeq = 0;
  // `#log` の先頭からの、書き終えた分の件数と字数の合計。
  #sentCount = 0;
  #sentChars = 0;
  /** 字数で控えから落とした出来事のうち、いちばん新しい連番。繋ぎ直しで、それより前を求められたら送り直せない。 */
  #droppedForCharsThrough: OutboxSeq = 0;

  static readonly SENT_HISTORY_LIMIT = 1000;
  /**
   * 控えの字数（書き出した本文の合計）の上限（#4669）。生ログの写し（`mirror`）は1件で最大100万字になり、件数だけでは
   * 数十 MB〜を抱えうるため。控えが要るのは「書いたが届いたか分からない」直近の分だけで、届いた分は二度と要らない。
   * 値は `/journal/stream`・`/chat` の送り待ちの上限（1,600万字）に揃える。直近の1件は必ず残す。
   */
  static readonly SENT_HISTORY_MAX_CHARS = 16_000_000;

  push(event: RunnerEvent): OutboxSeq {
    const seq = this.#nextSeq++;
    this.#log.push({ event, queuedAt: new Date().toISOString(), seq });
    this.#current?.wake();
    return seq;
  }

  /**
   * 接続を1本つなぐ。古い接続があれば置き換え（`superseded`）、`onSuperseded` で畳ませる。
   * 古い接続の分を引き出して渡す必要は無い: 古い側は何も持たず、書き終えていない分は列に残っていて、新しい接続が `#written` の後ろから書くため。
   */
  subscribe(options: {
    lastEventId?: OutboxSeq;
    wake: () => void;
    onSuperseded?: () => void;
  }): OutboxSubscription {
    const state: SubscriptionState = {
      cursor: this.#startCursor(options.lastEventId),
      superseded: false,
      wake: options.wake,
      onSuperseded: options.onSuperseded,
    };
    const previous = this.#current;
    this.#current = state;
    if (previous !== null) {
      previous.superseded = true;
      previous.onSuperseded?.();
    }
    return {
      get superseded() {
        return state.superseded;
      },
      peek: () => this.#log[this.#lowerBound(state.cursor)],
      wrote: (item, chars) => {
        if (state.superseded) return;
        this.#markWritten(item, chars);
        state.cursor = Math.max(state.cursor, item.seq + 1);
        this.#trim();
      },
      pending: () => this.#log.length - this.#lowerBound(state.cursor),
      detach: () => {
        if (this.#current === state) this.#current = null;
      },
    };
  }

  // 書き終えた連番は二度数えない: 読み返して再送した分が控えに二重に入り、デーモンへ同じ出来事が2回届くため。
  #markWritten(item: OutboxItem, chars?: number): void {
    if (item.seq <= this.#written) return;
    if (chars !== undefined) item.chars = chars;
    this.#written = item.seq;
    for (
      let next = this.#log[this.#sentCount];
      next !== undefined;
      next = this.#log[this.#sentCount]
    ) {
      if (next.seq > this.#written) break;
      next.chars ??= JSON.stringify(next.event).length;
      this.#sentChars += next.chars;
      this.#sentCount += 1;
    }
  }

  // 古い方から落とすのは、書き終えた分（先頭の塊）だけ: まだ書いていない分は落とさない。
  // 繋ぎ直しで読み返している最中の分を落とさない条件は要らない: 書き終えた分が増えるのは `wrote` が `#written` を進めたときだけで、
  // そのとき cursor は書いた連番の次へ進んでいて書き終えた分は全部その手前に居る。読み返しの間は `#written` が進まず控えも増えないので、ここは回らない。
  #trim(): void {
    while (
      this.#sentCount > Outbox.SENT_HISTORY_LIMIT ||
      (this.#sentChars > Outbox.SENT_HISTORY_MAX_CHARS && this.#sentCount > 1)
    ) {
      const first = this.#log[0];
      if (first === undefined) break;
      this.#log.shift();
      this.#sentCount -= 1;
      this.#sentChars -= first.chars ?? 0;
      if (this.#sentCount < Outbox.SENT_HISTORY_LIMIT) {
        this.#droppedForCharsThrough = Math.max(this.#droppedForCharsThrough, first.seq);
      }
    }
  }

  #lowerBound(seq: OutboxSeq): number {
    let low = 0;
    let high = this.#log.length;
    while (low < high) {
      const mid = (low + high) >> 1;
      if ((this.#log[mid] as OutboxItem).seq < seq) low = mid + 1;
      else high = mid;
    }
    return low;
  }

  // 字数で落とした分より前を求められたら、送り直せないことを黙らない（#4669）。届いていたかは runner からは分からない
  #noteDroppedBefore(lastEventId: OutboxSeq): void {
    if (lastEventId < this.#droppedForCharsThrough) {
      writeStderrLine(
        `alteroid-runner: 繋ぎ直しで連番 ${String(lastEventId)} より後を求められたが、` +
          `${String(this.#droppedForCharsThrough)} までは控えの字数の上限で落としてあり、送り直せない` +
          `（届いていなければ、その間の出来事は失われた）\n`,
      );
    }
  }

  // 申告が無ければ、まだ書いていない分だけを書く。申告 L があれば L の次から書く（L が書き終えた分より先なら、届いたものとして飛ばす）。
  // 振っていない連番の申告は、残っている列を先頭から書く: runner が入れ替わると連番は1から数え直され、前の runner の高い値で絞ると1件も書けないため。
  #startCursor(lastEventId: OutboxSeq | undefined): OutboxSeq {
    if (lastEventId === undefined) return this.#written + 1;
    if (lastEventId >= this.#nextSeq) return this.#log[0]?.seq ?? this.#nextSeq;
    this.#noteDroppedBefore(lastEventId);
    return lastEventId + 1;
  }

  // 購読中は、その接続がこれから書く分（読み返しの最中の分を含む）。購読が無いときは、書き終えた後ろ。
  #pendingFrom(): OutboxSeq {
    return this.#current?.cursor ?? this.#written + 1;
  }

  get pending(): number {
    return this.#log.length - this.#lowerBound(this.#pendingFrom());
  }

  get oldestPendingAt(): string | undefined {
    return this.#log[this.#lowerBound(this.#pendingFrom())]?.queuedAt;
  }

  get subscribed(): boolean {
    return this.#current !== null;
  }

  // まだデーモンへ届けていない分（`pending` と同じ範囲。購読中はその接続の cursor 以降、購読が無いときは書き終えた後ろ）の内訳。
  describeForShutdown(): OutboxShutdownSnapshot {
    const pending = this.#log.slice(this.#lowerBound(this.#pendingFrom()));
    const groups = new Map<string, OutboxPendingGroup>();
    for (const item of pending) {
      const managerId = 'managerId' in item.event ? item.event.managerId : undefined;
      const key = `${item.event.type} ${managerId ?? ''}`;
      const existing = groups.get(key);
      if (existing === undefined) {
        groups.set(key, {
          type: item.event.type,
          ...(managerId === undefined ? {} : { managerId }),
          count: 1,
          oldestAt: item.queuedAt,
        });
      } else {
        existing.count += 1;
        if (item.queuedAt < existing.oldestAt) existing.oldestAt = item.queuedAt;
      }
    }
    return {
      count: pending.length,
      ...(pending[0] === undefined ? {} : { oldestAt: pending[0].queuedAt }),
      groups: [...groups.values()],
    };
  }
}

// 何が失われるかを名指しする（#629）: Outbox はメモリだけで、直後の exit(0) で消える。0 件なら書かない。
export function formatOutboxShutdownReport(snapshot: OutboxShutdownSnapshot): string | null {
  if (snapshot.count === 0) return null;
  const lines = [
    `alteroid-runner: 畳む直前、まだデーモンへ届けていない出来事が ${snapshot.count} 件、このプロセスの終了と一緒に失われる` +
      `${snapshot.oldestAt === undefined ? '' : `（最古 ${snapshot.oldestAt}）`}。Outbox はプロセス内メモリだけで、` +
      'ディスクにも DB にも無い——この直後に process.exit(0) するので、これより後は無い。',
    '  内訳:',
  ];
  for (const group of snapshot.groups) {
    lines.push(
      `    type=${group.type}` +
        `${group.managerId === undefined ? '' : ` managerId=${group.managerId}`}` +
        ` count=${group.count} oldest=${group.oldestAt}`,
    );
  }
  return `${lines.join('\n')}\n`;
}

// createRunnerApp の中で作らない: テストが app を作り直すたびに変わり、器の入れ替わりに見えるため。
const INSTANCE_ID = randomUUID();

// 書き込みに期限を切る: 読まなくなった接続の `writeSSE` は返らず、1件の詰まりが後続の配送を全部止めるため。
// デーモンの無音の見張り（`RUNNER_STREAM_SILENCE_TIMEOUT_MS`）と同じ式にする。
// 環境変数にしない: 差し替える理由が無いため（試験は偽の時計で進める）。
export const SSE_WRITE_DEADLINE_MS = DEFAULT_SSE_HEARTBEAT_MS * 3;

// デーモンの名乗りの確認の期限（`runner-protocol.ts` の `HEARTBEAT_PROBE_MS` = 5000ms）の写しではない: 期限に届く前の兆しを残したいので、その半分から出す。
const SLOW_HEALTH_MS = 2_500;

async function withDeadline<T>(
  run: () => Promise<T>,
  deadlineMs: number,
): Promise<{ outcome: 'done'; value: T } | { outcome: 'deadline-exceeded' }> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<{ outcome: 'deadline-exceeded' }>((resolve) => {
    timer = setTimeout(() => resolve({ outcome: 'deadline-exceeded' }), deadlineMs);
    timer.unref?.();
  });
  try {
    return await Promise.race([
      run().then((value) => ({ outcome: 'done' as const, value })),
      deadline,
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

// 添付の置き場に断られたら、投げずに 422 の本文として返す（呼び側が `c.json(result, 422)` にする）。ほかの例外はそのまま投げる。
async function rejectingAttachment<T>(
  run: () => Promise<T>,
): Promise<{ ok: true; value: T } | { ok: false; error: string }> {
  try {
    return { ok: true, value: await run() };
  } catch (error) {
    if (error instanceof RunnerAttachmentRejectedError)
      return { ok: false, error: reasonOf(error) };
    throw error;
  }
}

// 出し箱と rescue-files の退避先の GET / DELETE の共通部分（違うのは host のどのメソッドを呼ぶかだけ）。
// `fileId` の形を先に検める: パス区切りや `..` を退避先のパスへ通さないため。
async function serveSpilledFile(c: Context, host: RunnerHost, kind: RunnerPickupFileKind) {
  const fileId = c.req.param('fileId') ?? '';
  if (!isOutboxFileId(fileId)) return c.json({ error: 'invalid fileId' as const }, 400);
  const file = await host.openPickupFile(kind, c.req.param('id') ?? '', fileId);
  if (file === undefined) return c.json({ error: 'not found' as const }, 404);
  return c.body(Readable.toWeb(file.stream) as ReadableStream, 200, {
    'content-type': 'application/octet-stream',
    'content-length': String(file.size),
  });
}

async function deleteSpilledFile(c: Context, host: RunnerHost, kind: RunnerPickupFileKind) {
  const fileId = c.req.param('fileId') ?? '';
  if (!isOutboxFileId(fileId)) return c.json({ error: 'invalid fileId' as const }, 400);
  if (!(await host.deletePickupFile(kind, c.req.param('id') ?? '', fileId))) {
    return c.json({ error: 'invalid managerId' as const }, 400);
  }
  return c.body(null, 204);
}

// 本文かクエリを schema で検め、形が違えば `{ ok: false, error }` の 400 で断る。
// zValidator の既定の 400 を使わない: ZodError の整形が変わった時点で、本文（鍵・スクリプト・依頼文・メッセージ等）が返りうるため。
function validated<Target extends 'json' | 'query', Schema extends z.ZodType>(
  target: Target,
  schema: Schema,
  error: string,
) {
  return zValidator(target, schema, (result, c: Context) => {
    if (!result.success) return c.json({ ok: false, error }, 400);
    return undefined;
  });
}

// hono の検証器（`validator.js` の `jsonRegex`）と同じ: JSON と名乗らない本文は読まずに空として検め、形の誤りで断る
const JSON_CONTENT_TYPE = /^application\/([a-z-.]+\+)?json(;\s*[a-zA-Z0-9-]+=([^;]+))*$/i;

const RESUME_SHAPE_ERROR = '再開命令の入力の形が不正（置いていない）';

/**
 * resume の本文を読んで schema で検める。`validated('json', …)` を使わない: hono の検証器は本文を1本の文字列にしてから読み、
 * 文字列の上限（5 億字余り）を超える本文（長く続いた委譲の生ログ）を `Malformed JSON in request body` の 400 にして、原因の分からないまま断るため。
 */
async function readResumeCommand(
  c: Context,
  maxStringChars: number,
): Promise<
  { ok: true; command: z.infer<typeof runnerResumeCommandSchema> } | { ok: false; error: string }
> {
  let value: unknown = {};
  if (JSON_CONTENT_TYPE.test(c.req.header('content-type') ?? '')) {
    let bytes: Uint8Array;
    try {
      bytes = new Uint8Array(await c.req.arrayBuffer());
    } catch (error) {
      return {
        ok: false,
        error: `再開命令の本文を読み切れなかった（置いていない）: ${reasonOf(error)}`,
      };
    }
    try {
      value = parseResumeBody(bytes, maxStringChars);
    } catch (error) {
      if (!(error instanceof ResumeBodyError)) throw error;
      return {
        ok: false,
        error: `再開命令の本文（${String(bytes.byteLength)} バイト）を JSON として読めなかった（置いていない）: ${reasonOf(error)}`,
      };
    }
  }
  const parsed = runnerResumeCommandSchema.safeParse(value);
  if (!parsed.success) return { ok: false, error: RESUME_SHAPE_ERROR };
  return { ok: true, command: parsed.data };
}

export function createRunnerApp(deps: RunnerAppDeps) {
  const { host, outbox } = deps;
  const revision = resolveBuildRevision();
  const { taskBreakdownReader } = deps;
  // 数えが無い（観測しない構成・走査が読めなかった・古い）ときは欄ごと付けない: 取れない軸に 0 を作らないため（#6886）
  // 委譲の木のスレッド数・プロセス数（`treeTasks`、#6905）も同じ写しから、同じ条件で付ける: 切り離しの数えと帰属が別になると食い違うため
  const withObservedCounts = <T extends { managerId: string }>(
    managers: readonly T[],
  ): Array<
    T & { detachedProcesses?: number; treeTasks?: { threads: number; processes: number } }
  > => {
    const counts = taskBreakdownReader.detachedProcessCounts();
    if (counts === undefined) return [...managers];
    // 走査の後に名簿へ入った委譲は数えていない: 0 本とは言わず欄を付けない
    return managers.map((manager) =>
      counts.scanned.has(manager.managerId)
        ? {
            ...manager,
            detachedProcesses: counts.byManager.get(manager.managerId) ?? 0,
            treeTasks: counts.tree.byManager.get(manager.managerId) ?? { threads: 0, processes: 0 },
          }
        : manager,
    );
  };
  const attachmentBodyMax = runnerAttachmentBodyLimit(readAttachmentLimits().limits);
  const resumeBodyMaxStringChars = deps.resumeBodyMaxStringChars ?? MAX_STRING_CHARS;
  const tooLarge = (c: Context) =>
    c.json(
      { ok: false, error: `本文が大きすぎる（${attachmentBodyMax} バイトまで。置いていない）` },
      413,
    );

  const control = createMiddleware(async (c, next) => {
    if (!matches(c.req.header('authorization'), deps.tokenSha256)) {
      return c.json({ error: 'unauthorized' as const }, 401);
    }
    // 認証の前に時計を進めない: `/livez` を叩くだけで貸し出し期限が延び、自己失効が機能しなくなるため。
    host.noteDaemonContact();
    await next();
  });

  const app = new Hono()
    // Hono の既定の `console.error(err)` を使わない: 例外の本文を出さないため。
    .onError((err, c) => {
      if ('getResponse' in err) {
        const res = err.getResponse();
        return c.newResponse(res.body, res);
      }
      writeStderrLine(
        `alteroid-runner: HTTP 経路で例外を捕まえました（本文は出しません）: ${reasonOf(err)}\n`,
      );
      return c.text('Internal Server Error', 500);
    })
    .get('/livez', (c) => c.json({ ok: true }))

    .use('/health', control)
    .use('/events', control)
    .use('/managers', control)
    .use('/managers/*', control)
    .use('/credentials', control)
    .use('/profile', control)
    .use('/mcp-servers', control)
    .use('/permission-rules', control)
    .use('/plugins', control)
    .use('/plugins/*', control)
    .use('/codex-auth', control)
    .use('/codex-auth/*', control)
    .use('/rescue-refs/*', control)

    .get('/health', async (c) => {
      const startedAt = performance.now();
      const tasks = await taskBreakdownReader.read();
      const resources = {
        ...(await readExecutionResources()),
        pidOwnerRecords: host.delegationPidOwnerRecords(),
        ...(tasks === undefined ? {} : { tasks }),
      };
      // 遅かった回だけ残す: デーモンの名乗りの確認（期限 5000ms）が全台同時に倒れたとき、器の側で遅れたのかを器のログだけで言えるようにするため（#4454）。
      const elapsedMs = performance.now() - startedAt;
      if (elapsedMs >= SLOW_HEALTH_MS) {
        writeStderrLine(
          `alteroid-runner: /health の材料集め（/proc の走査と cgroup の読み）に ${String(Math.round(elapsedMs))}ms かかりました` +
            `（デーモンの名乗りの確認の期限は 5000ms）\n`,
        );
      }
      return c.json({
        ok: true,
        runnerId: host.runnerId,
        // 起動をまたいで引き継がない: 変わることが役目で、引き継ぐと器の入れ替えが見えなくなるため。
        instanceId: INSTANCE_ID,
        workspacePath: host.workspacePath,
        managers: host.list().length,
        pendingEvents: outbox.pending,
        ...(outbox.oldestPendingAt === undefined
          ? {}
          : { oldestPendingAt: outbox.oldestPendingAt }),
        resources,
        credentials: host.credentials(),
        profile: host.profile(),
        mcpServers: host.mcpServers(),
        plugins: host.plugins(),
        revision,
      });
    })

    .post(
      '/credentials',
      validated('json', runnerSetCredentialsCommandSchema, '鍵の入力の形が不正（置いていない）'),
      async (c) => {
        const fingerprints = await host.setCredentials(c.req.valid('json').credentials);
        return c.json({ ok: true, credentials: fingerprints });
      },
    )

    // script は鍵を含みうる。大きさの上限を付けない: 共有すべき既存の上限が daemon にも core にも無く、新しい制限を発明することになるため。
    .post(
      '/profile',
      validated(
        'json',
        runnerSetProfileCommandSchema,
        'プロファイルの入力の形が不正（置いていない）',
      ),
      async (c) => {
        const result = await host.setProfile(c.req.valid('json').script);
        return c.json(result);
      },
    )

    // 袋の形だけをここで受け、中身の検査は `host.setMcpServers` に任せる。
    .post(
      '/mcp-servers',
      validated(
        'json',
        runnerSetMcpServersCommandSchema,
        'MCP サーバの登録の袋の形が不正（置いていない）',
      ),
      (c) => {
        try {
          const placed = host.setMcpServers(c.req.valid('json').mcpServers);
          return c.json({ ok: true, ...(placed === undefined ? {} : { mcpServers: placed }) });
        } catch (error) {
          return c.json({ ok: false, error: reasonOf(error) }, 400);
        }
      },
    )

    /**
     * 委譲先の許可規則（#4952。人間が承認した許可）の一覧を丸ごと置き直す。**制御面である**（門番を外さないこと）:
     * マネージャーが叩けると、自分のセッションに許可規則を足せる。袋の形だけをここで受け、中身の検査は `host.setPermissionRules` に任せる。
     * 規則の本文は返さない（件数と、変わったかだけ）。
     */
    .post(
      '/permission-rules',
      validated(
        'json',
        runnerSetPermissionRulesCommandSchema,
        '許可規則の一覧の袋の形が不正（置いていない）',
      ),
      (c) => {
        try {
          const placed = host.setPermissionRules(c.req.valid('json').rules);
          return c.json({ ok: true, ...placed });
        } catch (error) {
          return c.json({ ok: false, error: reasonOf(error) }, 400);
        }
      },
    )

    /**
     * plugin を1本置く。**制御面である**（門番を外さないこと）。plugin の hooks とコードは
     * マネージャーの SDK 子プロセスが読むので、マネージャーが叩けると自分に効くものを自分で差し替えられる。
     *
     * **受けて検査し、置き場へ展開する**（メモリに残すのは指紋と展開先だけ）。不正（base64・path・
     * `contentSha256` の不一致・scope が `app`・名前が URL と違う）なら 400、展開の失敗は 500 で、
     * どちらも前の状態が残る。**本文を返さない**（`/mcp-servers` と同じ）。`bodyLimit` は本文を読む前に掛かる（鍵の無い呼びは更にその前に 401）。
     */
    .post(
      '/plugins/:name',
      bodyLimit({
        maxSize: RUNNER_PLUGIN_BODY_LIMIT_BYTES,
        onError: (c) =>
          c.json(
            {
              ok: false,
              error: `本文が大きすぎる（${RUNNER_PLUGIN_BODY_LIMIT_BYTES} バイトまで。置いていない）`,
            },
            413,
          ),
      }),
      validated('json', runnerSetPluginCommandSchema, 'plugin の入力の形が不正（置いていない）'),
      async (c) => {
        try {
          const placed = await host.setPlugin(
            c.req.param('name'),
            decodeRunnerPlugin(c.req.valid('json')),
          );
          return c.json({ ok: true, plugin: placed });
        } catch (error) {
          // 検査で落ちたのは送り手の不正（400）。展開で落ちたのは runner 側の事情（500）で、
          // 送り直せば通りうるので、400 と区別して返す。どちらも前の状態が残る。
          const status = error instanceof RunnerPluginExtractError ? 500 : 400;
          return c.json({ ok: false, error: reasonOf(error) }, status);
        }
      },
    )
    /**
     * 残す plugin の名前の一覧。一覧に無いものを runner はメモリから外す（外すのは新しい
     * 名乗りの一覧が正本だから）。形が不正なら 400 で、何も外さない。
     */
    .put(
      '/plugins',
      bodyLimit({
        maxSize: RUNNER_PLUGIN_RETAIN_BODY_LIMIT_BYTES,
        onError: (c) => c.json({ ok: false, error: '本文が大きすぎる（外していない）' }, 413),
      }),
      validated(
        'json',
        runnerRetainPluginsCommandSchema,
        'plugin の一覧の形が不正（外していない）',
      ),
      (c) => {
        const placed = host.retainPlugins(c.req.valid('json').names);
        return c.json({ ok: true, ...(placed === undefined ? {} : { plugins: placed }) });
      },
    )
    // Codex の ChatGPT ログイン。値は受け取るだけで、応答には指紋しか載せない。
    .post(
      '/codex-auth',
      validated(
        'json',
        runnerSetCodexAuthCommandSchema,
        'Codex の ChatGPT ログインの袋の形が不正（置いていない）',
      ),
      async (c) => {
        try {
          const codexAuth = await host.setCodexAuth(c.req.valid('json').codexAuth);
          return c.json({ ok: true, codexAuth });
        } catch (error) {
          return c.json({ ok: false, error: reasonOf(error) }, 500);
        }
      },
    )
    // Codex が書き換えた auth.json を、知らせた指紋と一致するときだけ渡す。値を返すのは
    // この制御面の口だけ（デーモンだけが叩ける。合鍵のハッシュで守る）。
    .post(
      '/codex-auth/write-back',
      validated('json', runnerTakeCodexAuthWriteBackCommandSchema, '指紋が無い'),
      (c) =>
        c.json({
          ok: true,
          writeBack: host.takeCodexAuthWriteBack(c.req.valid('json').fingerprint),
        }),
    )

    // heartbeat を流す: 無音が続くと読む側（undici）の `bodyTimeout`（300000ms）で必ず切れるため。
    .get('/events', (c) => {
      return streamSSE(c, async (stream) => {
        let wake: (() => void) | null = null;
        let closed = false;

        // 申告の無い・不正な Last-Event-ID は、無いものとして書いていない分だけを流す。
        const lastEventIdHeader = c.req.header('Last-Event-ID');
        const lastEventId =
          lastEventIdHeader === undefined ? Number.NaN : Number(lastEventIdHeader);

        // この接続が持つのは「次に書く連番」だけ。書き終えた分を `wrote` で進めない限り、出来事は列に残る（差し戻しは要らない）。
        // 置き換えられた後は何もしない: 止まっていた書き込みが後から成功で返っても、書き終えたことにしない（`wrote` が見る）。
        const subscription = outbox.subscribe({
          ...(Number.isInteger(lastEventId) && lastEventId >= 0 ? { lastEventId } : {}),
          wake: () => wake?.(),
          onSuperseded: () => stream.abort(),
        });
        stream.onAbort(() => {
          closed = true;
          wake?.();
        });

        let stopHeartbeat: (() => void) | null = null;

        try {
          // `hello` にも締め切りを掛ける: 読まなくなった接続だと本ループに入る前に固着し、heartbeat も始まらないため。
          const helloResult = await withDeadline(
            () =>
              stream.writeSSE({
                event: 'hello',
                data: JSON.stringify({
                  type: 'hello',
                  runnerId: host.runnerId,
                  capabilities: RUNNER_CAPABILITIES,
                  // `managerProvider` / `managerProviders` は名乗らない（2026-10-07 の決定。マネージャー層は常に
                  // Claude）。名乗ると旧いデーモンが `provider` 付きの命令を送ってくるため。
                  managerModel: deps.managerModel,
                  workerModel: deps.workerModel,
                  attachmentBodyLimit: attachmentBodyMax,
                  attachmentStageLimit: host.attachmentStageLimit,
                  // 接続のたびにいまの実効の env から読む: 鍵・プロファイルが降りるたびに変わるため（その後の変化は `anthropic_route`）
                  anthropicRoute: host.anthropicRoute(),
                  // 接続のたびにいまの開閉を読む: 資格が届く・外れるたびに変わるため（その後の変化は `manager_peers`）
                  ...helloManagerPeers(host.managerPeers()),
                }),
              }),
            SSE_WRITE_DEADLINE_MS,
          );
          if (subscription.superseded) {
            // 何もしない: 書き終えていない分は列に残っていて、新しい接続が書く。
          } else if (helloResult.outcome === 'deadline-exceeded') {
            writeStderrLine(
              `alteroid-runner: /events への hello 書き込みが ${String(SSE_WRITE_DEADLINE_MS)}ms を超えたため接続を畳みます` +
                `（この接続が抱えていた ${String(subscription.pending())} 件を箱へ戻します）\n`,
            );
            stream.abort();
            return;
          }

          stopHeartbeat = startSseHeartbeat(stream, DEFAULT_SSE_HEARTBEAT_MS, () => wake?.());

          for (;;) {
            if (closed || stream.aborted || stream.closed || subscription.superseded) break;
            const item = subscription.peek();
            if (item === undefined) {
              await new Promise<void>((resolve) => {
                wake = resolve;
              });
              wake = null;
              continue;
            }
            // 書き終える（`wrote`）まで cursor を進めない: 書けたか分からない1件を、次の接続が同じ連番で書き直せるように。
            const data = JSON.stringify(item.event);
            const result = await withDeadline(
              () =>
                stream.writeSSE({
                  event: item.event.type,
                  data,
                  id: String(item.seq),
                }),
              SSE_WRITE_DEADLINE_MS,
            );
            if (subscription.superseded) {
              // `result` を読まずに抜ける: 書き終えていない分は新しい接続が書いており、進むと二重に書く。
              break;
            }
            if (result.outcome === 'deadline-exceeded') {
              // cursor は進めない: 書きかけの1件も後続も列に残り、次の接続が書く。
              // `break` だけで済ませず `stream.abort()` を呼ぶ: pending の書き込みがある間は `close()` が解決せず、応答が終わらないため。
              writeStderrLine(
                `alteroid-runner: /events への書き込みが ${String(SSE_WRITE_DEADLINE_MS)}ms を超えたため接続を畳みます` +
                  `（書きかけの1件を含め ${String(subscription.pending())} 件を箱へ戻します）\n`,
              );
              stream.abort();
              break;
            }
            // 届いたとは限らないので控えにする（書き終えた分として列に残す）: hono の `write()` は死んだ接続へ書いても例外を出さないため。
            subscription.wrote(item, data.length);
          }
        } catch (error) {
          // 書き込みが投げた（相手が読まなくなった接続など）ときはここで受け止め、ほかの /events の跡と同じ1行で書く（#5011）:
          // 外へ抜くと hono の `streamSSE` が `console.error` でスタックごと標準エラーへ出し、跡の書き先（試験の準備）も通らないため。
          // hono の `onError` は使わない: 渡すと相手へ取り決めに無い `event: error` を、壊れた接続へもう一度書こうとするため。
          // 書けなかった分は cursor が進んでいないので列に残り、接続を閉じるのは hono の `run` が今どおりする
          writeStderrLine(
            `alteroid-runner: /events への書き込みが失敗したため接続を畳みます（${String(subscription.pending())} 件を箱へ戻します）: ${reasonOf(error)}\n`,
          );
        } finally {
          stopHeartbeat?.();
          subscription.detach();
        }
      });
    })

    .get('/managers', (c) => c.json({ managers: withObservedCounts(host.list()) }))

    .post(
      '/managers',
      bodyLimit({ maxSize: attachmentBodyMax, onError: tooLarge }),
      validated('json', runnerStartCommandSchema, '起動命令の入力の形が不正（置いていない）'),
      async (c) => {
        const started = await rejectingAttachment(() => host.start(c.req.valid('json')));
        if (!started.ok) return c.json(started, 422);
        const { cwd, sessionGeneration } = started.value;
        return c.json({ ok: true, cwd, sessionGeneration });
      },
    )

    .post('/managers/:id/resume', async (c) => {
      const read = await readResumeCommand(c, resumeBodyMaxStringChars);
      if (!read.ok) return c.json(read, 400);
      const { command } = read;
      // `bodyLimit` を掛けない: 本文の生ログ `entries` は上限が無く大きく、掛けると正当な resume を壊すため。添付の `data` の合計だけを比べる。
      const attachmentDataBytes = (command.attachments ?? []).reduce(
        (sum, item) => sum + (item.data?.length ?? 0),
        0,
      );
      if (attachmentDataBytes > attachmentBodyMax) return tooLarge(c);
      if (command.managerId !== c.req.param('id')) {
        return c.json({ error: 'manager_id が経路と本文で食い違っている' as const }, 400);
      }
      try {
        const resumed = await rejectingAttachment(() => host.resume(command));
        if (!resumed.ok) return c.json(resumed, 422);
        return c.json({
          ok: true,
          cwd: resumed.value.cwd,
          reusedLiveSession: resumed.value.reusedLiveSession,
          sessionGeneration: resumed.value.sessionGeneration,
        });
      } catch (error) {
        // 世代が古い resume を 500 に落とさない: 5xx は再試行されるため、古い命令を延々と投げ直される。
        if (error instanceof RunnerFenceError) {
          return c.json(
            { error: 'fenced' as const, expected: error.expected, given: error.given },
            409,
          );
        }
        throw error;
      }
    })

    .post(
      '/managers/:id/messages',
      bodyLimit({ maxSize: attachmentBodyMax, onError: tooLarge }),
      validated('json', runnerMessageCommandSchema, 'メッセージの入力の形が不正（置いていない）'),
      async (c) => {
        const command = c.req.valid('json');
        const sent = await rejectingAttachment(() =>
          host.send(c.req.param('id'), command.text, command.attachments, command.synthetic),
        );
        if (!sent.ok) return c.json(sent, 422);
        if (!sent.value) return c.json({ error: 'not found' as const }, 404);
        return c.json({ ok: true });
      },
    )

    .post(
      '/managers/:id/answers',
      validated('json', runnerAnswerCommandSchema, '回答の入力の形が不正（置いていない）'),
      async (c) => {
        const outcome = await host.answer(c.req.param('id'), c.req.valid('json'));
        return c.json({
          ok: outcome.delivered,
          ...(outcome.decision === undefined ? {} : { decision: outcome.decision }),
        });
      },
    )

    .post(
      '/managers/:id/model',
      validated(
        'json',
        runnerSetModelCommandSchema,
        'モデルの切り替えの入力の形が不正（切り替えていない）',
      ),
      async (c) => {
        const switched = await host.setModel(c.req.param('id'), c.req.valid('json').model);
        if (!switched) return c.json({ error: 'not found' as const }, 404);
        return c.json({ ok: true });
      },
    )

    .post(
      '/rescue-refs/delete',
      validated(
        'json',
        runnerRescueRefDeleteRequestSchema,
        '退避 ref の後始末の入力の形が不正（消していない）',
      ),
      async (c) => {
        const result = await host.deleteRescueRef(c.req.valid('json'), {
          signal: c.req.raw.signal,
        });
        return c.json(result);
      },
    )

    .delete('/managers/:id', async (c) => {
      // `keepPeers=1`: 鍵の付け替えのための畳み。peer を閉じずに預ける（#4734）
      const keepPeers = c.req.query('keepPeers') === '1';
      await host.stop(c.req.param('id'), keepPeers ? { keepPeers: true } : {});
      return c.json({ ok: true });
    })

    .get('/managers/:id/transcript', async (c) => {
      const body = await host.transcript(c.req.param('id'));
      if (body === null) return c.json({ error: 'not found' as const }, 404);
      return c.text(body);
    })

    // 上限を持たせる: 末尾の読みは `maxChars` に比例して読み・メモリを使うので、上限が無いと全文を読む口と変わらない。
    // 見回りが使う値（`TURN_END_PROBE_CHARS` = 20万字）の10倍まで許し、それ以上は断る（全文は `/transcript` が持つ）。
    .get('/managers/:id/transcript/tail', async (c) => {
      const raw = c.req.query('maxChars');
      const maxChars = raw !== undefined && /^[0-9]+$/.test(raw) ? Number(raw) : Number.NaN;
      if (!Number.isSafeInteger(maxChars) || maxChars < 1 || maxChars > TRANSCRIPT_TAIL_MAX_CHARS) {
        return c.json(
          { error: `maxChars は 1 以上 ${String(TRANSCRIPT_TAIL_MAX_CHARS)} 以下の整数` },
          400,
        );
      }
      const body = await host.transcriptTail(c.req.param('id'), maxChars);
      if (body === null) return c.json({ error: 'not found' as const }, 404);
      return c.text(body);
    })

    .get('/managers/:id/unpushed-work', async (c) => {
      const result = await host.unpushedWork(c.req.param('id'), { signal: c.req.raw.signal });
      if (result === undefined) return c.json({ error: 'not found' as const }, 404);
      return c.json(result);
    })

    // 大きいファイルの別口（Issue #4128 段3a）。デーモンが中身をストリームで押す向きだけで、runner から取りに行く経路は無い。
    // 本文は `bodyLimit` で縛らず、置き場が流しながら数えて `size` と上限で断る。置き先と作法は命令の添付と同じ。
    .put(
      '/managers/:id/attachments/:attachmentId',
      validated(
        'query',
        attachmentStageQuery,
        '別口の添付の控え（クエリ）の形が不正（置いていない）',
      ),
      async (c) => {
        const contentType = c.req.header('content-type')?.split(';')[0]?.trim().toLowerCase();
        if (contentType !== 'application/octet-stream') {
          return c.json(
            { ok: false, error: 'content-type は application/octet-stream だけを受ける' },
            415,
          );
        }
        const query = c.req.valid('query');
        const raw = c.req.raw.body;
        const body: AsyncIterable<Uint8Array> =
          raw === null ? Readable.from([]) : Readable.fromWeb(raw as NodeWebReadableStream);
        try {
          await host.stageAttachment(
            c.req.param('id'),
            {
              id: c.req.param('attachmentId'),
              name: query.name,
              mediaType: query.type,
              size: query.size,
              sha256: query.sha256,
            },
            body,
          );
        } catch (error) {
          if (error instanceof RunnerAttachmentRejectedError) {
            const status = error instanceof RunnerAttachmentStageError ? error.status : 422;
            return c.json({ ok: false, error: reasonOf(error) }, status);
          }
          throw error;
        }
        return c.json({
          ok: true,
          id: c.req.param('attachmentId'),
          name: query.name,
          mediaType: query.type,
          size: query.size,
          sha256: query.sha256,
        });
      },
    )

    // 出し箱の退避先。デーモンが取りに来る向きだけで、runner からは押し上げない。中身は SSE に載せない。
    // `fileId` の形を先に検める: パス区切りや `..` を退避先のパスへ通さないため。
    .get('/managers/:id/outbox/:fileId', (c) => serveSpilledFile(c, host, 'outbox'))

    // 無くても 204: 受け取った後に消す呼び出しが再送されても同じ結果になる（冪等）
    .delete('/managers/:id/outbox/:fileId', (c) => deleteSpilledFile(c, host, 'outbox'))

    // 未追跡のファイルの預かりの退避先（`rescue_files`。#4863）。出し箱の退避先とは別の dir（予算・掃除を共有しない）。
    // デーモンが取りに来る向きだけ。`fileId` の形を先に検める
    .get('/managers/:id/rescue-files/:fileId', (c) => serveSpilledFile(c, host, 'rescue'))

    .delete('/managers/:id/rescue-files/:fileId', (c) => deleteSpilledFile(c, host, 'rescue'))

    // 預けた生ログの退避の本文（#4485）。デーモンが取りに来る向きだけで、SSE には載せない。`archiveId` の形を先に検める
    .get('/managers/:id/archive/:archiveId', (c) => {
      const archiveId = c.req.param('archiveId');
      if (!isArchiveRefId(archiveId)) return c.json({ error: 'invalid archiveId' as const }, 400);
      const body = host.readArchive(c.req.param('id'), archiveId);
      if (body === undefined) return c.json({ error: 'not found' as const }, 404);
      // 全部を返し終えた時点で取り終えた印を付ける（#4899）。読み手が最後の塊を受け取って次を求めたときに印を付ける
      // （`highWaterMark: 0` で、読まれるまで引かない）。途中で切れたら印は付かず、これまでどおり待つ・送り直す
      const managerId = c.req.param('id');
      const bytes = new TextEncoder().encode(body);
      const CHUNK = 1024 * 1024;
      let offset = 0;
      const stream = new ReadableStream<Uint8Array>(
        {
          pull(controller) {
            if (offset >= bytes.length) {
              controller.close();
              host.markArchiveFetched(managerId, archiveId);
              return;
            }
            controller.enqueue(bytes.subarray(offset, offset + CHUNK));
            offset += CHUNK;
          },
        },
        { highWaterMark: 0 },
      );
      return c.body(stream, 200, {
        'content-type': 'text/plain; charset=utf-8',
        'content-length': String(bytes.length),
      });
    })

    // 無くても 204（冪等）
    .delete('/managers/:id/archive/:archiveId', (c) => {
      const archiveId = c.req.param('archiveId');
      if (!isArchiveRefId(archiveId)) return c.json({ error: 'invalid archiveId' as const }, 400);
      host.deleteArchive(c.req.param('id'), archiveId);
      return c.body(null, 204);
    });

  return app;
}
