import { z } from 'zod';

import type { AnsweredViaLike } from './answered-via.js';
import type { CgroupEventsDeltaLike } from './cgroup-events-format.js';
import { cgroupEventsDeltaSchema, type CgroupEventsDelta } from './cgroup-events.js';
import { CRON_EXPRESSION_MAX, isCronExpression } from './cron.js';
import type { ExitCauseLike, ExitCauseStreakLike } from './exit-cause-format.js';
import {
  exitCauseSchema,
  exitCauseStreakSchema,
  type ExitCauseFacts,
  type ExitCauseStreak,
} from './exit-cause.js';
import type { JournalDiagnosticsEntryLike } from './journal-diagnostics-format.js';
import type { JournalRetentionEntryLike } from './journal-retention-format.js';
import { modelPlacementSchema } from './model-placement.js';
import { stripNul } from './nul-guard.js';
import type { SystemErrorFactsLike } from './system-error-format.js';
import { systemErrorFactsSchema, type SystemErrorFacts } from './system-error.js';
import type { TraceActionLike } from './trace-action.js';
import type {
  UnpushedWorkObservationIncompletenessLike,
  UnpushedWorkObservationSourceLike,
} from './unpushed-work-observation-format.js';
// 書き写さず `usage.js` から読む: 日誌の `turn_usage.layer` / `.site` / `.models` は台帳（`UsageStore`）の同名の列と同じ値であるべきなため
import { MEMORY_SLUG_RULE, PRACTICE_SLUG_RULE } from './slug-rule.js';
import { modelFamilySchema } from './token-model-scope.js';
import { usageLayerSchema, usageSiteSchema, usageTotalsSchema } from './usage.js';

export const turnFailureKindSchema = z.enum(['auth', 'quota', 'other']);

export type TurnFailureKind = z.infer<typeof turnFailureKindSchema>;

const isoDateTime = z.string().datetime({ offset: true });

// 保持期間の区分の正本（`journal-retention.ts` が定義の持ち主。ここに置くのは、日誌の行の形が区分の名前を持つため）
export const journalRetentionClassSchema = z.enum(['metrics', 'system_events', 'tool_use']);

const retentionCountSchema = z.object({
  count: z.number().int().nonnegative(),
  // 上限で打ち切った（`count` は上限で、実際はそれより多い）
  capped: z.boolean(),
});

const journalRetentionClassResultSchema = z.object({
  class: journalRetentionClassSchema,
  // 0 は「消さない」
  days: z.number().int().nonnegative(),
  // これより古い行が対象
  before: isoDateTime,
  skipped: z.literal('disabled').optional(),
  target: retentionCountSchema,
  // その区分で残る（`before` 以降の）行
  remaining: retentionCountSchema,
  // 走行の後の、その区分でいちばん古い行の時刻
  oldestAt: isoDateTime.nullable(),
  // plan で決めた、今回消す範囲の終わり（この時刻以下を消す）
  throughAt: isoDateTime.optional(),
  // done の行の消した件数。dry と plan は 0
  deleted: z.number().int().nonnegative(),
  newestDeletedAt: isoDateTime.nullable(),
  // `before` より古い対象がもう残っていない
  complete: z.boolean(),
});

const retentionRecordItemSchema = z.object({
  // 退避は退避の行の id、委譲の生ログは委譲の id
  id: z.string(),
  sessionId: z.string().optional(),
  rows: z.number().int().nonnegative(),
  bytes: z.number().int().nonnegative(),
});

const retentionRecordTotalSchema = z.object({
  count: z.number().int().nonnegative(),
  rows: z.number().int().nonnegative(),
  bytes: z.number().int().nonnegative(),
});

// 退避（archive）・委譲の生ログ（session_entries）の保持の結果。日誌の区分（`classes`）とは別の欄: 数える単位が行ではなく、除外の理由別の件数を持つため
const journalRetentionRecordKindSchema = z.object({
  days: z.number().int().nonnegative(),
  before: isoDateTime,
  // `disabled` は 0 日（消さない設定）、`unsupported` はその置き場が無い構成（fs 構成の生ログの預け先）
  skipped: z.enum(['disabled', 'unsupported']).optional(),
  // 今回消すと決めた対象（上限で切った後）。bytes は plan 時点の大きさ（退避は格納上の、生ログは `line_bytes` の合計）
  target: retentionRecordTotalSchema,
  // 載せる行数に上限がある。載せきれない分は `itemsOverflow` に数だけ
  items: z.array(retentionRecordItemSchema),
  itemsOverflow: z.number().int().positive().optional(),
  // 条件には合うが、1回の上限で今回は選ばなかった件数（翌日以降に回る）
  deferred: z.number().int().nonnegative(),
  // 消した分。dry と plan は 0。退避の bytes は `remove()` が返す本文の大きさ、生ログの bytes は plan 時点の大きさ
  deleted: retentionRecordTotalSchema,
  // 消さなかった理由ごとの件数（`RECORD_RETENTION_EXCLUSION_LABELS` の鍵。知らない鍵も読めるよう文字列にしてある）
  excluded: z.record(z.string(), z.number().int().positive()),
});

const journalRetentionToolUseCountSchema = z.object({
  // UTC の日付
  day: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  actor: z.string(),
  tool: z.string(),
  count: z.number().int().positive(),
});

export const memorySlugSchema = z
  .string()
  .min(1)
  .max(MEMORY_SLUG_RULE.maxLength)
  .regex(MEMORY_SLUG_RULE.pattern, MEMORY_SLUG_RULE.message);

const memoryFrontmatterStateSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('none') }),
  // `none` に畳まない: 人間が textarea で編集する以上 frontmatter は壊れ、壊れたときに文書ごと記憶から消えるのが最悪の形なため
  z.object({ kind: z.literal('malformed') }),
  z.object({
    kind: z.literal('parsed'),
    description: z.string().optional(),
    type: z.string().optional(),
    parent: z.string().optional(),
  }),
]);
export type MemoryFrontmatterState = z.infer<typeof memoryFrontmatterStateSchema>;

// `fact` や `indexed` を既定にしない: 区分の判定を誤ると文書が黙って縮み、クローンが気づけないため
const memoryDocKindSchema = z.enum(['premise', 'fact', 'indexed']);
export type MemoryDocKind = z.infer<typeof memoryDocKindSchema>;

const memoryDescriptionDriftSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('measured'),
    describedBytes: z.number().int().nonnegative(),
    currentBytes: z.number().int().nonnegative(),
    // 符号つきにする: 本文が縮んだ文書を「変わっていない」と混ぜないため
    deltaBytes: z.number().int(),
  }),
  z.object({
    kind: z.literal('at-least'),
    // `measured` と同じ言葉で語らない: 基準点は「要旨を書いた時点」ではなく書き込みの直前の値で、真の変化量は下限でしか言えないため
    baselineBytes: z.number().int().nonnegative(),
    // 表示側では刷らない: クローンのプロンプトへ毎ターン焼かれ、恒久的なトークン肥大化になるため
    baselineAt: isoDateTime,
    currentBytes: z.number().int().nonnegative(),
    deltaBytes: z.number().int(),
  }),
  // `deltaBytes: 0` と同じ言葉にしない: 「取れなかった」を「変化なし」に見せると欠測が「手を入れなくてよい」側に化けるため
  z.object({ kind: z.literal('unrecorded') }),
]);
export type MemoryDescriptionDrift = z.infer<typeof memoryDescriptionDriftSchema>;

const memoryDescriptionFreshnessSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('fresh') }),
  z.object({
    kind: z.literal('stale'),
    // 閾値で `stale` / `fresh` を切り直さない: 根拠の無い閾値は同じ「常時真」をその閾値の内側で作り直すだけなため
    staleForMs: z.number().int().nonnegative(),
    drift: memoryDescriptionDriftSchema,
  }),
  // `fresh` にも `stale` にも畳まない: 畳むと、索引を失った瞬間に「全部新鮮」か「全部古い」の嘘になるため
  z.object({ kind: z.literal('unknown') }),
  z.object({ kind: z.literal('absent') }),
]);
export type MemoryDescriptionFreshness = z.infer<typeof memoryDescriptionFreshnessSchema>;

export const memoryCreatedAtSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('known'), at: isoDateTime }),
  // `reason` を持たせない: 分からない理由は「日誌にその slug の `memory_update` が無い」の1つだけなため
  z.object({ kind: z.literal('unknown') }),
]);
export type MemoryCreatedAt = z.infer<typeof memoryCreatedAtSchema>;

export const memoryDocumentMetaSchema = z.object({
  slug: memorySlugSchema,
  title: z.string(),
  updatedAt: isoDateTime,
  // `mtime` / `birthtime` から作成時刻を作らない: 作成を観測していない文書の時刻を捏造することになるため
  createdAt: memoryCreatedAtSchema,
  bytes: z.number().int().nonnegative(),
  frontmatter: memoryFrontmatterStateSchema,
  kind: memoryDocKindSchema,
  description: z.string().optional(),
  parent: z.string().optional(),
  descriptionFreshness: memoryDescriptionFreshnessSchema,
});

export const memoryDocumentSchema = memoryDocumentMetaSchema.extend({
  content: z.string(),
});

export type MemoryDocumentMeta = z.infer<typeof memoryDocumentMetaSchema>;
export type MemoryDocument = z.infer<typeof memoryDocumentSchema>;

// `unknown` を `clone-only` に畳まない: 履歴を失った瞬間に「人間は書いていない」という嘘になるため
export type MemoryProtectionStatus =
  { kind: 'human' } | { kind: 'clone-only' } | { kind: 'unknown' };

// 確信が無い箇所には `'markdown'` も `'none'` も立てず `undefined` のままにする: 取れない軸に値を作ることになるため
export const textMarkupSchema = z.enum(['markdown', 'none']);
export type TextMarkup = z.infer<typeof textMarkupSchema>;

// ここ（ファイル冒頭寄り）へ置く: `inboxEventSchema` の `human_answer` が使うので、後方の宣言を先に参照すると TDZ で落ちるため
export const answeredViaSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('operator'), auth: z.enum(['disabled', 'operator-token']) }),
  z.object({ kind: z.literal('account'), accountId: z.string() }),
]);

export type AnsweredVia = z.infer<typeof answeredViaSchema>;

export { describeAnsweredVia } from './answered-via.js';

// 値を足すときは書き手（daemon の HTTP の口。`apps/daemon/src/app-shared.ts` の `humanActionOf` を呼ぶ族のファイル `app-routes-*.ts`）と同じ変更で足す。`.catch` で未知の値を畳まない: 他の enum 欄（`turnFailureKind` など）と同じく、版のずれで読めない行は「読めない行」として数えられる側に倒す（黙って別の種類に読み替えない）
const humanActionKindSchema = z.enum([
  'manager_message',
  'commitment_close',
  'commitment_reopen',
  // task（待ち行列）の側の人間の操作（#5469 P7c-1）。`commitment_*`（廃止した台帳の側の操作）は古い日誌の行を読むために残す。積む・編集は台帳の側にも印が無かったので足さない
  'task_close',
  'task_reopen',
  'task_move',
  'schedule_remove',
  'practice_remove',
  'practice_write',
]);

export type HumanActionKind = z.infer<typeof humanActionKindSchema>;

const humanActionSchema = z.object({
  kind: humanActionKindSchema,
  // 委譲の id・task の id（古い日誌の `commitment_*` は廃止した台帳の行の id）・定期の依頼の kind・やり方の slug。種類ごとに指すものが違うので、型を分けず文字列で持つ
  target: z.string().min(1),
  via: answeredViaSchema,
});

export type HumanAction = z.infer<typeof humanActionSchema>;

type AssertTrue<T extends true> = T;

// `AnsweredVia` をそのまま使わず手で写す: 軽い口（`answered-via.ts`）は zod を import できないため
export type _AssertAnsweredViaMatchesLikeType = AssertTrue<
  [AnsweredVia] extends [AnsweredViaLike]
    ? [AnsweredViaLike] extends [AnsweredVia]
      ? true
      : false
    : false
>;

const approvalOptionSchema = z.object({
  id: z.string().min(1),
  label: z.string().min(1),
  description: z.string().optional(),
  recommended: z.boolean().optional(),
});

export const approvalQuestionSchema = z.object({
  id: z.string().min(1),
  prompt: z.string().min(1),
  options: z.array(approvalOptionSchema).min(1),
  multiple: z.boolean().optional(),
  allowOther: z.boolean().optional(),
});

export type ApprovalQuestion = z.infer<typeof approvalQuestionSchema>;

export const approvalSelectionSchema = z.object({
  questionId: z.string().min(1),
  optionIds: z.array(z.string().min(1)),
  other: z.string().optional(),
});

export type ApprovalSelection = z.infer<typeof approvalSelectionSchema>;

export const clientMessageIdSchema = z
  .string()
  .regex(/^[A-Za-z0-9_-]{1,128}$/, 'clientMessageId は英数字・_ - の1〜128字');

// 中身（bytes）は持たない: 中身は `stores.attachments` に在り、受信箱・日誌・記憶のどこにも書かないため
export const attachmentRefSchema = z.object({
  id: z.string().min(1),
  name: z.string(),
  mediaType: z.string(),
  size: z.number().int().nonnegative(),
  sha256: z.string(),
});

export type AttachmentRef = z.infer<typeof attachmentRefSchema>;

// 担い手の報告に添えて受け取れなかったファイルの、名前と理由。黙って落とさず、報告と日誌に残すため
const rejectedAttachmentSchema = z.object({ name: z.string(), reason: z.string() });

export const inboxEventSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('human_message'),
    id: z.string(),
    at: isoDateTime,
    text: z.string(),
    conversationId: z.string(),
    // 受信箱と日誌の両方に持たせる: どちらか片方だけが知っている状態を作らないため
    supersedes: z.string().optional(),
    attachments: z.array(attachmentRefSchema).optional(),
    clientMessageId: z.string().optional(),
  }),
  z.object({
    type: z.literal('human_answer'),
    id: z.string(),
    at: isoDateTime,
    approvalId: z.string(),
    answer: z.string(),
    selections: z.array(approvalSelectionSchema).optional(),
    conversationId: z.string().optional(),
    answeredVia: answeredViaSchema.optional(),
  }),
  z.object({
    type: z.literal('distill'),
    id: z.string(),
    at: isoDateTime,
    reason: z.enum(['conversation_end', 'shutdown', 'scheduled']),
  }),
  z.object({
    type: z.literal('timer'),
    id: z.string(),
    at: isoDateTime,
    kind: z.string(),
    // 発火時刻から逆算させない: デーモンが止まっていた日の日報を後から作るとき、発火時刻はその日ではないため
    target: z.string().optional(),
    // `manual` で定期の予定の基準を動かさない: 受け取った側が基準を手動実行の時刻へ動かすと、再起動後に位相がずれるため
    cause: z.enum(['schedule', 'schedule_catchup', 'manual']).optional(),
    heldForUsage: z.boolean().optional(),
  }),
  z.object({
    type: z.literal('external'),
    id: z.string(),
    at: isoDateTime,
    source: z.string(),
    payload: z.unknown().optional(),
    // `payload` 丸ごとを畳み込みの鍵にしない: 同じ出来事でも畳んだ件数が違うだけで別の鍵になり、畳み込みが効かなくなるため
    identity: z.string().optional(),
    via: z.object({ keyId: z.string(), name: z.string() }).optional(),
    attachments: z.array(attachmentRefSchema).optional(),
  }),
  z.object({
    type: z.literal('self_initiative'),
    id: z.string(),
    at: isoDateTime,
    reason: z.string(),
    cause: z.enum(['schedule', 'schedule_catchup', 'manual']).optional(),
  }),
  z.object({
    type: z.literal('manager_message'),
    id: z.string(),
    at: isoDateTime,
    managerId: z.string(),
    kind: z.enum(['report', 'question', 'permission']),
    text: z.string(),
    requestId: z.string().optional(),
    // 欄そのものには `z.enum` を置かない: 未知の値が1つ入るだけで台帳の一覧が丸ごと落ちるため（書き込み側は `TextMarkup` の型で縛る）
    markup: z.string().optional(),
    // `status` という名前にしない: 合図が作られた時点ではなく配る瞬間の値で、同じ名前だと読む側が「合図が名乗った値」として照合に誤用するため
    // `z.lazy` で包む: `jobStatusSchema` は下で定義されており、直接参照すると TDZ の `ReferenceError` になるため
    // 配り直しでも新しい値に差し替えない: `#restoreUnread` は積まれた当時の値のまま残り、述語がその差を使っているため
    statusAtDelivery: z.lazy(() => jobStatusSchema).optional(),
    synthesized: z.literal(true).optional(),
    // 本文の文言で判定しない: 判定は構造化された印で行い、文言は表示にだけ使うため（立っていない回はキーごと書かない）
    foldedTurn: z.literal(true).optional(),
    // 枠だけが理由の知らせ（全断片に枠の印が付いた束）。クローンが配る直前に、担当がもう回復しているかを添えるため（#4497）
    quotaStop: z.literal(true).optional(),
    // 全断片が5時間枠（session）の印を持つ枠の知らせ。担当が全員戻っていれば、クローンはターンを起こさず日誌にだけ残す（#4499）
    quotaSessionWindow: z.literal(true).optional(),
    // 名指しの担当がいまの鍵で戻っていれば、クローンがターンを起こさず日誌にだけ残してよい知らせの印（#5048）。立っていない回はキーごと書かない。
    // `movedFromGeneration` は積んだ時点の担当の鍵の世代: 在れば、担当がその世代から別の世代へ移って戻ったときだけ畳む（同じ鍵のまま作業者だけが落ちた回を消さないため）
    // `attached: true` は「デーモンの再起動で担当を引き取り直した」知らせ: 鍵の世代を記録しない回なので、世代ではなく「担当が live で running」だけで畳む
    foldWhenBack: z
      .object({
        movedFromGeneration: z.number().int().optional(),
        attached: z.literal(true).optional(),
      })
      .optional(),
    // 中身（bytes）は持たない: 担い手が報告に添えたファイルの控え。中身は `stores.attachments` に在る
    attachments: z.array(attachmentRefSchema).optional(),
    // 受け取れなかったものを黙って落とさない: 名前と理由をクローンのターンへ出すため
    rejectedAttachments: z.array(rejectedAttachmentSchema).optional(),
  }),
]);

export type InboxEvent = z.infer<typeof inboxEventSchema>;
export type InboxEventType = InboxEvent['type'];

// 本文（`event` の中身）を載せない: 人間の発言がそのまま入りうるため
export const unreadableInboxEventSchema = z.object({
  id: z.string().optional(),
  at: z.string().optional(),
  reason: z.string(),
});
export type UnreadableInboxEvent = z.infer<typeof unreadableInboxEventSchema>;

// HTTP の要求の中の DB の内訳（#5089）。`wallMs` は問い合わせが1本以上走っていた時間で、並行した分を二重に数えない
const httpTimingDbSchema = z.object({
  count: z.number().int().nonnegative(),
  totalMs: z.number().int().nonnegative(),
  wallMs: z.number().int().nonnegative(),
  waitMs: z.number().int().nonnegative(),
});

export const contextUsageObservationSchema = z.object({
  durationMs: z.number().int().nonnegative(),
  totalTokens: z.number().int().nonnegative().optional(),
  rawMaxTokens: z.number().int().nonnegative().optional(),
  percentage: z.number().nonnegative().optional(),
  autoCompactThreshold: z.number().nonnegative().optional(),
  isAutoCompactEnabled: z.boolean().optional(),
  // > [sdk-verbatim Query.getContextUsage]
  // > `detail: 'full'` counts each category with the token-count API;
  // > [sdk-verbatim SDKControlGetContextUsageResponse.categories]
  // > without the per-category token-count calls. Defaults to `'full'`.
  // 件数に上限を持つ: 版が上がって軸が増えたとき、日誌の1行が黙って伸びないため
  categories: z
    .array(
      z.object({
        // `name` で分類しない: SDK の表示名は版が上がれば変わり、変わっても赤くならないため
        name: z.string(),
        tokens: z.number().int().nonnegative(),
        // > [sdk-verbatim SDKControlGetContextUsageResponse.categories.kind]
        // > Classify on this, never on the English name.
        // `.optional()` にして `default` で埋めない: この欄が増える前に書かれた `turn_usage` の行が読み出しで落ちるため、無いことは「観測していない」であって「`used` だった」ではない
        // `z.enum` にしない: SDK が `kind` を足すと書き込み時の `parse` が例外を投げ、`turn_usage` の行そのものが書けなくなるため
        kind: z.string().optional(),
      }),
    )
    .optional(),
  categoriesOmitted: z.number().int().positive().optional(),
  mcpToolTokens: z.number().int().nonnegative().optional(),
  mcpToolCount: z.number().int().nonnegative().optional(),
  // サーバごとの内訳（#5291）。トークンの大きい順、上限を超えた分は名前が固定の「ほか」の1行へ合算する（`mcp-tools-by-server.ts`）。
  // `.optional()` にする: この欄が増える前に書かれた `turn_usage` の行が読み出しで落ちないため
  mcpToolsByServer: z
    .array(
      z.object({
        name: z.string(),
        count: z.number().int().nonnegative(),
        tokens: z.number().int().nonnegative(),
      }),
    )
    .optional(),
  memoryFileTokens: z.number().int().nonnegative().optional(),
  memoryFileCount: z.number().int().nonnegative().optional(),
  systemPromptTokens: z.number().int().nonnegative().optional(),
  systemPromptSectionCount: z.number().int().nonnegative().optional(),
  // 会話の履歴（Messages）の内訳。SDK の `messageBreakdown` の5つの合計と、道具ごとの行（結果のトークンの大きい順、上限を超えた分は固定名の「ほか」の1行へ合算。`message-breakdown.ts`）。
  // `.optional()` にする: この欄が増える前に書かれた行が読み出しで落ちないため。SDK が返さなかった回は欄を作らない（0 を置かない）
  messageBreakdown: z
    .object({
      toolCallTokens: z.number().int().nonnegative(),
      toolResultTokens: z.number().int().nonnegative(),
      attachmentTokens: z.number().int().nonnegative(),
      assistantMessageTokens: z.number().int().nonnegative(),
      userMessageTokens: z.number().int().nonnegative(),
      toolsByName: z.array(
        z.object({
          name: z.string(),
          callTokens: z.number().int().nonnegative(),
          resultTokens: z.number().int().nonnegative(),
        }),
      ),
    })
    .optional(),
  error: z.string().optional(),
});

export type ContextUsageObservation = z.infer<typeof contextUsageObservationSchema>;

// マネージャー本体（メインループ）だけの、そのターンの消費。形は `turn_timing.tokens` に合わせる。作業者の分は混ざらない
export const mainLoopTokensSchema = z.object({
  input: z.number().int().nonnegative(),
  output: z.number().int().nonnegative(),
  cacheRead: z.number().int().nonnegative(),
  cacheCreation: z.number().int().nonnegative(),
});

// peer の1ターンのモデル呼び出しの統計（`AgentRequestStats` の写し）。リクエストごとの配列は持たない: 記録を大きくしないため。
// 読めなかった欄は置かない（0 を作ると「0 トークンだった」と読めるため）。`.optional()` は旧い行・旧い runner が欄を持たないため
export const requestStatsSchema = z.object({
  requests: z.number().int().nonnegative(),
  maxInputTokens: z.number().int().nonnegative().optional(),
  firstRequestInputTokens: z.number().int().nonnegative().optional(),
  firstRequestCachedInputTokens: z.number().int().nonnegative().optional(),
  firstRequestCacheHitRatio: z.number().min(0).max(1).optional(),
});

// `DroppedSignalDigest`（`dropped-signals.ts`）の写し。型の対応は `dropped-signals.ts` が `satisfies` で縛る
const droppedSignalDigestSchema = z.object({
  id: z.string(),
  at: z.string(),
  type: z.string(),
  from: z.string(),
  head: z.string(),
  requestId: z.string().optional(),
});

export const journalEntrySchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('exchange'),
    id: z.string(),
    at: isoDateTime,
    with: z.enum(['human', 'manager', 'self']),
    role: z.enum(['inbound', 'outbound']),
    text: z.string(),
    conversationId: z.string().optional(),
    // `text` の先頭の `[managerId]` を機械が読む鍵にしない: 接頭辞の形は書き手ごとに違い、文言の変更で静かに壊れるため
    managerId: z.string().optional(),
    // 旧発言の行は消さず書き換えず、`supersedes` を持つ新しい `exchange` を追記する: 日誌は追記専用のため
    supersedes: z.string().optional(),
    // 中身（bytes）は日誌に書かない: メタデータだけを持つため
    attachments: z.array(attachmentRefSchema).optional(),
    // 担い手の報告で受け取れなかったファイルの名前と理由。`attachments` と対で、黙って落とさないため
    rejectedAttachments: z.array(rejectedAttachmentSchema).optional(),
    clientMessageId: z.string().optional(),
    // 順番待ちの発言を取り下げた印の行（`with: 'self'`）が、取り下げた発言の `clientMessageId` を持つ。文面（`[判断]` の1行）から id を読み取らない: 文面を直した瞬間に黙って外れるため、印を付ける
    withdrawnClientMessageId: z.string().optional(),
    // 文面で照合しない: 文面を直した瞬間に黙って外れるため、印を付ける
    turnFailure: z.enum(['failed', 'held']).optional(),
    // 無い行を文面から推し量って `auth` / `quota` へ読み替えない: この欄を足す前の行は種別を決めていない＝不明のため
    turnFailureKind: turnFailureKindSchema.optional(),
    // 枠以外で失敗したターンに渡したまま受信箱から外れた合図の要旨（#4633 の案C）。再起動をまたいで次の通常ターンへ届け直すための構造化した写し: 文面（`[判断]` の行）から読み戻さない。`type` を列挙にしない: 版のずれで知らない値の行を、行ごと読めなくしないため
    droppedSignals: z.array(droppedSignalDigestSchema).optional(),
    // 上の要旨を入力に添えたターンが成功し、届け終えた合図の id。外れた行から引く
    droppedSignalsSettled: z.array(z.string()).optional(),
    // `conversationId` では結ばない: 同じ会話で近接した時刻に複数の承認へ回答すると、どの outbound がどの承認への返答か見分けられないため
    approvalId: z.string().optional(),
    answeredApprovalId: z.string().optional(),
  }),
  z.object({
    type: z.literal('decision'),
    id: z.string(),
    at: isoDateTime,
    decision: z.string(),
    grounds: z.string(),
    answeredApprovalId: z.string().optional(),
    /**
     * この判断が書き込んだやり方。`practice_write` / `practice_remove` と
     * `PUT` / `DELETE /practices/:slug` の行にだけ付く。やり方には `memory_update` に当たる専用の
     * 種別が無いので、文面から推測する代わりに構造で持つ。
     *
     * **optional（版のずれへの備え）。** 無い行は「やり方の書き込みではない」とは限らない
     * （この欄が入る前のやり方の書き込みにも無い）。読む側は無い行を壊さず「印なし」として扱う。
     *
     * `kind: 'task'` は、task を足す・閉じる・開き直す・並べ替える・状態を変える・「続く」の印を変える
     * 判断（クローンの `task_*` の道具と、人間の task の口）の行に付く。Web が SSE で task の一覧
     * （と開いている詳細）を取り直す手がかりで、文面から推測する代わりに構造で持つ。
     * `id` はその1件を指す。一括（`task_set_status_many`）のように1件を指せない行は `id` を省く（一覧だけを指す）。
     * 欄が入る前の task の行（宛先なし）は、今までどおり読める。
     */
    target: z
      .discriminatedUnion('kind', [
        z.object({ kind: z.literal('practice'), slug: z.string().min(1) }),
        z.object({ kind: z.literal('task'), id: z.string().min(1).optional() }),
      ])
      .optional(),
    /**
     * 人間が API から直接した操作（クローンの作ったもの・進めていたものを取り消す・書き換える）の印。
     * 文面（grounds）から拾う代わりに構造で持つ: 文言を直した瞬間に黙って外れるため。
     * 器の内部の処理（自動で閉じる・自動で畳む）と、連携の鍵の呼び出しには付けない。
     *
     * **`via` は「人間がした」の証拠ではなく、どの口から来たかの監査の記録である。**
     * 持ち主のトークンや認証を切った構成では、クローンの Bash からも同じ口を叩けるため
     * （docs/architecture.md「承認への回答と許可の記録 — 境界ではなく監査の層」と同じ扱い）。
     *
     * **optional（版のずれへの備え）。** 無い行は「人間の操作ではない」とは限らない
     * （この欄が入る前の人間の操作にも無い）。読む側は無い行を壊さず「印なし」として扱う。
     */
    humanAction: humanActionSchema.optional(),
    /**
     * 器の機構が定型で書いた、判断の材料ではない行の印（要約の「聞かずに決めたこと」の一覧と件数から外す）。
     * 文面から拾う代わりに構造で持つ: 文言を直した瞬間に黙って外れるため。日誌には残り、`journal_read`・Web には全部出る。
     *
     * **optional（版のずれへの備え）。** 無い行は「定型でない」とは限らない
     * （この欄が入る前の定型の行にも無い）。読む側は無い行を壊さず「印なし」として扱う。
     */
    routine: z.literal(true).optional(),
  }),
  // `exchange` に混ぜず種別を分ける: 雑多入れだと `journal_read` の `types` で絞れず、クローンが出どころの混ざった中を漁ることになるため
  // 値（`value`）を入れない: 日誌は Web にもクローンにも流れるため
  z.object({
    type: z.literal('token_rotation'),
    id: z.string(),
    at: isoDateTime,
    // `event` の値を潰さない（数もここに書かない）: `not_rotated` と `exhausted`、`sweep_stopped` と `exhausted`、`reopened` と `recovered` は別の事実で、数え上げの持ち主は直下の `z.enum` のため
    event: z.enum([
      'rotated',
      'not_rotated',
      'exhausted',
      'restored',
      'restore_failed',
      'sweep_stopped',
      'parked',
      'recovered',
      'reopened',
      // 配り方 balanced（#6633）: 割り当てた鍵1本だけを冷却へ入れた（現役は動かさない）／その持ち主を別の鍵へ移した
      'cooled',
      'reassigned',
    ]),
    signal: z
      .enum([
        'reached',
        'quota_rejected',
        'overage_closed',
        'entered_overage',
        'org_policy',
        'warning',
        'none',
        'stranded',
        'settings_unreadable',
      ])
      .optional(),
    // `signal` に畳まない: 「冷却が明けたので見直した」と「記録の上で現役が通らない」が同じ顔になるため
    reason: z
      .enum([
        'pool_changed',
        'settings_changed',
        'tick',
        'runner_connected',
        'account_probe',
        'startup',
        'turn_succeeded',
        'trial_succeeded',
      ])
      .optional(),
    // `unknown` を `stale` にしない: 身元を運べない検知点から来た観測のため
    freshness: z.enum(['current', 'stale', 'unknown']).optional(),
    tokenId: z.string().optional(),
    label: z.string().optional(),
    fromTokenId: z.string().optional(),
    generation: z.number().int().nonnegative().optional(),
    // 省略可能にする: 無いことと「すぐ戻る」を混ぜないため
    earliestAt: isoDateTime.optional(),
    // `default` で埋めない: 無いことは「推測ではない」ではなく、出所を持たない行（この欄を書かない版・以前の行）のため
    cooldownSource: z.enum(['quota_reset', 'overage_reset', 'notice_text', 'default']).optional(),
    // 系列だけを冷やした回だけ入る（#6973）。無いことは「鍵まるごと」: 欄を持たない版・以前の行と同じ読み方になる
    modelFamily: modelFamilySchema.optional(),
    // `turn_success` は残す: 試しの成功を `turn_success` と書いていた版の行が日誌に残っており、読めなくなるため
    recoveredSource: z.enum(['account_probe', 'turn_success', 'trial']).optional(),
    noticeText: z.string().optional(),
    text: z.string(),
  }),
  // `exchange` に混ぜず種別を分ける: 雑多入れだと数えるのに自然文を正規表現で舐めるしかなくなるため
  // この種別が0件でも「空転が無かった」とは読まない: `SubagentStop` フックは作業者が畳んだ瞬間に親のターンが開いていたときにしか発火しないため
  z.object({
    type: z.literal('subagent_stall'),
    id: z.string(),
    at: isoDateTime,
    agentId: z.string(),
    agentType: z.string().optional(),
    ownedTaskCount: z.number().int().nonnegative(),
    sessionTaskCount: z.number().int().nonnegative(),
    wakeupCount: z.number().int().nonnegative(),
    // 2値を潰さない: `woken` はまだ進む見込みがある空転、`limit_reached` は自動では再開しない空転のため
    outcome: z.enum(['woken', 'limit_reached']),
    text: z.string(),
  }),
  z.object({
    type: z.literal('escalation'),
    id: z.string(),
    at: isoDateTime,
    question: z.string(),
    approvalId: z.string(),
    managerId: z.string().optional(),
    answeredAt: isoDateTime.optional(),
    answer: z.string().optional(),
    answeredVia: answeredViaSchema.optional(),
    // 行は消さず、終端は別の新しい行として積む: Task の閉じ方と同じ形にするため
    withdrawnAt: isoDateTime.optional(),
    withdrawnReason: z.string().optional(),
  }),
  z.object({
    type: z.literal('tool_use'),
    id: z.string(),
    at: isoDateTime,
    // 層を `=== 'clone'` と書き写して数え上げない: 判定は `isCloneActor`（`usage.ts`）の1本だけで、書き写すとサブエージェントぶんが委譲した量の側へ落ちるため
    actor: z.string(),
    tool: z.string(),
    // `.optional()` を外さない: `input` は `undefined` でありうり、JSON 直列化でキーごと消えて、zod 4 は読み出しでキーの不在を `invalid_type` として日誌の行ごと落とすため（`runner-protocol.ts` 側の同名の欄と同時に緩めてある）
    input: z.unknown().optional(),
    // `failed` と `interrupted` を潰さない: 失敗は確定、中断はどこまで進んだか分からないで、監査の意味が違うため
    outcome: z.enum(['failed', 'interrupted']).optional(),
    // 書き込み側で切り詰める: 外部（道具・MCP サーバ）が書く無制限長の自由文のため
    error: z.string().optional(),
    answeredApprovalId: z.string().optional(),
  }),
  z.object({
    type: z.literal('memory_update'),
    id: z.string(),
    at: isoDateTime,
    slug: memorySlugSchema,
    cause: z.enum(['distill', 'clone', 'human']),
    // `optional` にする: 既存の日誌エントリを1件も壊さないため（`summary` の自由文は削らない）
    // `describe` を `write` に畳まず、`move_in` / `move_out` を `write` / `remove` にも `move` 1つにも畳まない: 区別が自由文だけに落ちる／増えた側と減った側をバイト数の大小から推測することになるため
    // `write_failed` は「直前の同じ slug の `write`（人間の保存）が本文に届かなかった」を打ち消す行: 日誌を先に書く順序では、本文の書き込みが落ちても `write` の行だけが残るため。`write` を消すのではなく足す（日誌は追記のみ）。
    // `section_delete` を `remove`（文書ごと）にも `write`（全文置換）にも畳まない: 文書の一部だけが消えた事実が、バイト数の減り方からしか読めなくなるため
    action: z
      .enum([
        'write',
        'append',
        'remove',
        'describe',
        'move_in',
        'move_out',
        'section_delete',
        'write_failed',
      ])
      .optional(),
    bytesBefore: z.number().int().nonnegative().optional(),
    bytesAfter: z.number().int().nonnegative().optional(),
    summary: z.string(),
    answeredApprovalId: z.string().optional(),
  }),
  z.object({
    type: z.literal('daily_report'),
    id: z.string(),
    at: isoDateTime,
    date: z.string(),
    body: z.string(),
    // `body` を空にして代用しない: 「書けなかった」と「クローンが空文字を書いた」を区別できず、日報がある日として数えられて再試行が「もう書いた」と判断し、本物の日報が永久に書かれないため
    unavailable: z.string().optional(),
  }),
  z.object({
    type: z.literal('external_event'),
    id: z.string(),
    at: isoDateTime,
    source: z.string(),
    via: z.object({ keyId: z.string(), name: z.string() }).optional(),
    attachments: z.array(attachmentRefSchema).optional(),
    // 要約にしない: 日誌は「何かあったときに掘る」層で、何が届いたのか分からない記録は掘る役に立たないため
    summary: z.string(),
  }),
  z.object({
    type: z.literal('turn_usage'),
    id: z.string(),
    at: isoDateTime,
    layer: usageLayerSchema,
    site: usageSiteSchema,
    managerId: z.string(),
    sessionId: z.string().optional(),
    // 合計に潰さない: `cacheReadInputTokens` と `cacheCreationInputTokens` を分けないと、キャッシュの書き直しに払っているのかが推測になるため
    models: z.record(z.string(), usageTotalsSchema),
    reset: z
      .object({
        fromCostUsd: z.number().nonnegative(),
        toCostUsd: z.number().nonnegative(),
      })
      .optional(),
    // `contextUsage` は持たない: 同じ観測が毎ターン `context_usage` の行に書かれる（失敗したターンも残る唯一の記録）。古い行に残る欄は `z.object` が黙って捨てるので読み込みは落ちない
    // 配列にする: 1ターンに複数回（manual と auto が同じターンで両方）を排除する根拠が無いため。空配列は作らず、起きなければキーごと省く
    compactions: z
      .array(
        z.object({
          trigger: z.enum(['manual', 'auto']),
          preTokens: z.number().int().nonnegative(),
          postTokens: z.number().int().nonnegative().optional(),
        }),
      )
      .optional(),
    // peer の行（site: 'peer'）だけが持つ。取れない行（Claude の peer・旧い runner）は欄ごと無い
    requestStats: requestStatsSchema.optional(),
    // `mainLoopUsage` は持たない: 読み手がおらず、同じ値は `turn_timing.tokens` にある。古い行に残る欄は `z.object` が黙って捨てる
  }),
  // `turn_usage` に相乗りさせない: 消費の行は増分がある回にしか書かれず、失敗したターン・増分がゼロだった回の文脈占有が落ちるため
  z.object({
    type: z.literal('context_usage'),
    id: z.string(),
    at: isoDateTime,
    layer: usageLayerSchema,
    site: usageSiteSchema,
    managerId: z.string(),
    sessionId: z.string().optional(),
    turnSucceeded: z.boolean(),
    contextUsage: contextUsageObservationSchema,
    // そのターンでモデルへ出した要求の本数と、メインループだけの消費。取れなかった回は欄ごと無い（0 を埋めない）。古い行・古い runner は持たない
    numTurns: z.number().int().nonnegative().optional(),
    mainLoop: mainLoopTokensSchema.optional(),
  }),
  // クローンの1ターンを段に分けた時間（#5086）。1ターン1行。段の名前と意味は `turn-timing.ts` の `TurnTimingPhase`。
  // 欄を `.optional()` にして既定値で埋めない: 測れなかった段を「0 秒だった」と読ませないため
  z.object({
    type: z.literal('turn_timing'),
    id: z.string(),
    at: isoDateTime,
    triggers: z.array(z.string()),
    batchSize: z.number().int().nonnegative(),
    kinds: z.array(z.enum(['normal', 'distill'])),
    conversationId: z.string().optional(),
    succeeded: z.boolean(),
    totalMs: z.number().int().nonnegative(),
    firstTextMs: z.number().int().nonnegative().optional(),
    firstResponseMs: z.number().int().nonnegative().optional(),
    phases: z.record(z.string(), z.number().int().nonnegative()),
    tools: z
      .object({
        count: z.number().int().nonnegative(),
        totalMs: z.number().int().nonnegative(),
        top: z.array(
          z.object({
            name: z.string(),
            count: z.number().int().nonnegative(),
            totalMs: z.number().int().nonnegative(),
            maxMs: z.number().int().nonnegative(),
          }),
        ),
      })
      .optional(),
    compactions: z
      .object({
        count: z.number().int().nonnegative(),
        totalMs: z.number().int().nonnegative(),
      })
      .optional(),
    sdk: z
      .object({
        durationMs: z.number().nonnegative().optional(),
        durationApiMs: z.number().nonnegative().optional(),
        numTurns: z.number().int().nonnegative().optional(),
      })
      .optional(),
    // `contextTokens` は持たない: 同じ値が `context_usage` の行にある。古い行に残る欄は `z.object` が黙って捨てるので読み込みは落ちない
    // そのターンのメインループの消費（`result.usage`）。入力の重さと費用を、遅い段と同じ行で突き合わせるため
    tokens: z
      .object({
        input: z.number().int().nonnegative(),
        cacheRead: z.number().int().nonnegative(),
        cacheCreation: z.number().int().nonnegative(),
        output: z.number().int().nonnegative(),
      })
      .optional(),
  }),
  // クローンの1ターンに実際に渡した入力の組み立ての内訳（文字数・件数・識別子だけ。本文と注記の文面は持たない）。1ターン1行。`turn_timing` の隣に置く診断で、組み方は `turn-input-observation.ts`。
  // 欄を `.optional()` にして既定値で埋めない: 取れなかった内訳を「0 字だった」と読ませないため。`notices`・`templates` は 0 のものを省く
  z.object({
    type: z.literal('turn_input'),
    id: z.string(),
    at: isoDateTime,
    kind: z.enum(['normal', 'distill']),
    conversationId: z.string().optional(),
    triggers: z.array(z.string()),
    // `#pushInput` へ渡した文字列そのものの長さ。`totalChars = Σnotices + humanActionsChars + freshMemoryChars + bodyChars`
    totalChars: z.number().int().nonnegative(),
    // 合図の本文（`#runTurn` の `text`）の長さ
    bodyChars: z.number().int().nonnegative(),
    humanActionsChars: z.number().int().nonnegative(),
    freshMemoryChars: z.number().int().nonnegative(),
    // `composeTurnInputText` の欄のうち本文以外（distillGap・contextWindowFold・droppedSignals・redelivery・validity・mergedBatchTruncation・commitment・situation）。`commitment` は待ち行列の断り
    notices: z.record(z.string(), z.number().int().nonnegative()),
    // `notices.situation` の中身の行ごとの長さ（和が `notices.situation` に一致する）。組めなかった回は持たない
    situationParts: z.record(z.string(), z.number().int().nonnegative()).optional(),
    // このターンの入力になった合図ごとの、元の本文（`MANAGER_REPORT_BODY_LIMIT` で切る前）の長さ。先頭 `TURN_INPUT_SIGNALS_LIMIT` 件だけ
    // `chars` は本文に出た回数にかかわらず、その合図1件の切る前の長さ（束で同じ中身を1回しか出さなくても件数ぶん持つ）。
    // `rendered: false` は、束の本文にその合図の中身が出なかったことを表す（同じ中身の external の束の2件目以降・予算で本文を省いた古い報告）。出た合図は欄を持たない。
    // 欄を持たない古い行は「全件が本文に出た」と読む。`framingChars` は `rendered: false` の `chars` を引かない
    signals: z.array(
      z.object({
        kind: z.string(),
        managerId: z.string().optional(),
        chars: z.number().int().nonnegative(),
        rendered: z.literal(false).optional(),
      }),
    ),
    signalsOmitted: z.number().int().positive().optional(),
    // 本文のうち、合図の本文の外にある定型の注記の文字数（定数の識別子名 → 出現回数 × 定数の長さ。0 は省く）。
    // 合図の本文の中にある固定文面は数えない: 拒否の知らせ・拒否の許可確認の固定文面（`DENIAL_*`）は合図の本文の一部で `signals[].chars` に入るため、ここには出ない
    templates: z.record(z.string(), z.number().int().nonnegative()).optional(),
    // 導出値: bodyChars − Σ（`rendered: false` でない signals の chars。省いた分も含む）− Σtemplates、を 0 で下から丸めた値。
    // 本文に出なかった合図は引かない。切り詰め（長い報告の頭だけ・束の予算・外部イベントの上限）で切る前の合図が本文を超えると丸めが起き、丸めた量は `turnInputShortfallChars`（`turn-input-observation.ts`）で取れる（この行には持たない）
    framingChars: z.number().int().nonnegative(),
    // そのターンで解決して渡した添付（画像・ファイルなど）の件数
    attachments: z.number().int().nonnegative(),
  }),
  // HTTP API の要求の時間を、窓（既定 10 分）ごとに経路で束ねた行（#5089）。要求の無い窓は書かない。集め方は `http-timing.ts`
  z.object({
    type: z.literal('http_timing'),
    id: z.string(),
    at: isoDateTime,
    windowStartedAt: isoDateTime,
    windowMs: z.number().int().nonnegative(),
    requests: z.number().int().nonnegative(),
    routes: z.array(
      z.object({
        route: z.string(),
        count: z.number().int().nonnegative(),
        errors: z.number().int().nonnegative(),
        p50Ms: z.number().int().nonnegative(),
        p90Ms: z.number().int().nonnegative(),
        maxMs: z.number().int().nonnegative(),
        totalMs: z.number().int().nonnegative(),
        db: httpTimingDbSchema,
        serializeMs: z.number().int().nonnegative(),
        bytes: z.number().int().nonnegative(),
        maxBytes: z.number().int().nonnegative(),
      }),
    ),
    omittedRoutes: z.number().int().nonnegative().optional(),
    slowest: z.array(
      z.object({
        route: z.string(),
        status: z.number().int(),
        at: isoDateTime,
        totalMs: z.number().int().nonnegative(),
        db: httpTimingDbSchema.extend({
          slowestMs: z.number().int().nonnegative(),
          slowestSql: z.string().optional(),
        }),
        serializeMs: z.number().int().nonnegative(),
        bytes: z.number().int().nonnegative().optional(),
      }),
    ),
  }),
  // `observedBy` を必須にする: 観測した側が名乗った申告で、デーモンは値を確かめられないため
  // 古さを判定しない: `at` をそのまま返し、新しさの判断は読み手に任せるため
  z.object({
    type: z.literal('github_observation'),
    id: z.string(),
    at: isoDateTime,
    observedBy: z.string().min(1).max(200),
    repo: z.string().min(1).max(200),
    query: z.string().max(1000),
    limit: z.number().int().positive().optional(),
    result: z.discriminatedUnion('status', [
      z
        .object({
          status: z.literal('ok'),
          openIssues: z.number().int().nonnegative(),
          openPulls: z.number().int().nonnegative(),
          truncated: z.boolean(),
          // 任意にして `default` で埋めない: この欄が増える前の行が読み出しで丸ごと落ちるため、無いことは「CI を観測していない」であって「0 件だった」ではない
          ci: z
            .object({
              pulls: z.number().int().nonnegative(),
              success: z.number().int().nonnegative(),
              failure: z.number().int().nonnegative(),
              pending: z.number().int().nonnegative(),
              checks: z.string().min(1).max(500),
              truncated: z.boolean().optional(),
            })
            .refine((ci) => ci.success + ci.failure + ci.pending <= ci.pulls, {
              message: 'success + failure + pending は pulls 以下でなければならない',
            })
            .optional(),
          // `ci` と排他にする: 取れなかったのに数を置くと 0 を作ることになり、両方あれば読み手がどちらを信じるか決められないため
          ciUnavailable: z.string().min(1).max(1000).optional(),
        })
        .refine((result) => result.ci === undefined || result.ciUnavailable === undefined, {
          message: '`ci` と `ciUnavailable` は同時に置けない',
          path: ['ciUnavailable'],
        }),
      z.object({ status: z.literal('failed'), reason: z.string().min(1).max(1000) }),
    ]),
  }),
  // 会話の論理削除の墓標。`conversationId` という名前の欄を持たない: 持つと、墓標そのものが外す対象（その会話の `exchange`）に巻き込まれるため
  // 本文を写さない: 消した会話の中身を日誌へ写し直さないため
  z.object({
    type: z.literal('conversation_deleted'),
    id: z.string(),
    at: isoDateTime,
    deletedConversationId: z.string(),
    // `operator` / `account:<id>`（添付の `uploadedBy` と同じ書き方）
    deletedBy: z.string(),
    hiddenCount: z.number().int().nonnegative(),
    // 会話 id を持たないが、この会話から生まれた本文を写している日誌の行（task〔古い行では廃止した台帳〕へ積んだ・直した・片付けた `decision`）。読む口はこの id の行も外す。行そのものは書き換えない
    hiddenEntryIds: z.array(z.string()).optional(),
  }),
  // 保持期間の掃除の走行の記録（「消した」を日誌の中に持つ。読み手が「無い」と「消した」を分けるため）。この種別の行そのものは消さない
  // on の走行は消す前に `plan`、消した後に `done` の2行。dry は `done` の1行だけ
  z.object({
    type: z.literal('journal_retention'),
    id: z.string(),
    at: isoDateTime,
    mode: z.enum(['dry', 'on']),
    phase: z.enum(['plan', 'done']),
    classes: z.array(journalRetentionClassResultSchema),
    // plan の行。消す `tool_use` を 日(UTC) × actor × tool で数えたまとめ（消した後も件数が嘘をつかないため）
    toolUseCounts: z.array(journalRetentionToolUseCountSchema).optional(),
    // 組の数が上限を超えて載せなかった件数
    toolUseCountsOverflow: z.number().int().positive().optional(),
    // 退避と委譲の生ログの保持の結果。欄が無い古い行も読める（日誌の保持を足した時点より前の行）
    records: z
      .object({
        archive: journalRetentionRecordKindSchema,
        sessionEntries: journalRetentionRecordKindSchema,
      })
      .optional(),
    stoppedBy: z.enum(['max_rows', 'time_budget']).optional(),
    error: z.string().optional(),
  }),
]);

export type JournalEntry = z.infer<typeof journalEntrySchema>;

// 日誌の枝そのものから導く: 道具 `github_observation_record` の検証を日誌の枝と食い違わせないように、手で書き直さないため
export const githubObservationInputSchema = (
  journalEntrySchema.options.find(
    (option) => option.shape.type.value === 'github_observation',
  ) as Extract<
    (typeof journalEntrySchema.options)[number],
    { shape: { type: { value: 'github_observation' } } }
  >
).omit({ type: true, id: true, at: true });
export type JournalEntryType = JournalEntry['type'];

// 双方向の完全一致にしない: `TraceActionLike` は `describeTraceAction` が読む欄だけの最小の型で、`id` / `at` / `actor` などのぶんで必ず落ちるため
export type _AssertTraceActionMatchesLikeType = AssertTrue<
  JournalEntry extends TraceActionLike ? true : false
>;

// 双方向の完全一致にしない: `JournalDiagnosticsEntryLike` は実際に読む欄だけの最小の型で、`id` / `at` などのぶんで必ず落ちるため
export type _AssertJournalDiagnosticsMatchesLikeType = AssertTrue<
  Extract<
    JournalEntry,
    { type: 'turn_usage' | 'context_usage' }
  > extends JournalDiagnosticsEntryLike
    ? true
    : false
>;

export type _AssertJournalRetentionMatchesLikeType = AssertTrue<
  Extract<JournalEntry, { type: 'journal_retention' }> extends JournalRetentionEntryLike
    ? true
    : false
>;

export type DailyReport = Extract<JournalEntry, { type: 'daily_report' }>;

export function isDailyReport(entry: JournalEntry): entry is DailyReport {
  return entry.type === 'daily_report';
}

// 「その日の日報はもうあるか」を数える側は `isDailyReport` ではなくこちらを使う: 印の行を数えると、後から本物を書き直す道が閉じるため
export function isWrittenDailyReport(entry: JournalEntry): entry is DailyReport {
  return isDailyReport(entry) && entry.unavailable === undefined;
}

// `satisfies Record<JournalEntryType, true>` で縛る: 足し忘れると、増えた種別だけが絞り込みから漏れて「あるのに見えない」が静かに生まれるため
const journalEntryTypeNames = {
  exchange: true,
  decision: true,
  escalation: true,
  tool_use: true,
  memory_update: true,
  daily_report: true,
  external_event: true,
  turn_usage: true,
  token_rotation: true,
  subagent_stall: true,
  context_usage: true,
  turn_timing: true,
  turn_input: true,
  http_timing: true,
  github_observation: true,
  conversation_deleted: true,
  journal_retention: true,
} satisfies Record<JournalEntryType, true>;

export const JOURNAL_ENTRY_TYPES = Object.keys(journalEntryTypeNames) as [
  JournalEntryType,
  ...JournalEntryType[],
];
export type JournalEntryInput = DistributiveOmit<JournalEntry, 'id' | 'at'>;

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;

export const scheduleKindSchema = z
  .string()
  .min(1)
  .max(64)
  .regex(/^[a-z0-9][a-z0-9._-]*$/, 'kind は英小文字・数字・. _ - のみ');

// 上限を置く: 無いと `Date` の範囲を超える値が保存でき、次の予定が Invalid Date になって、行は保存済みなので再起動しても直らないため
export const SCHEDULE_EVERY_MINUTES_MAX = 525_600;

export const SCHEDULE_EVERY_MINUTES_MAX_MESSAGE = `every の分数は 1以上${SCHEDULE_EVERY_MINUTES_MAX}（1年）以下の整数のみ。それより長い周期は cron 式か単発の予定で書く`;

// 「何回まで」を表す形を足さない: 周期は方針であって抑止装置ではないため
export const scheduleSpecSchema = z.discriminatedUnion('type', [
  // 時刻の範囲までここで見る: 形だけ見て通すと `25:99` が保存でき、検査を経路ごとに置くとどれか1本を通り忘れた時点で穴になるため
  z.object({
    type: z.literal('daily'),
    at: z.string().regex(/^(?:[01]?\d|2[0-3]):[0-5]\d$/, 'HH:MM（00:00〜23:59）で書く'),
  }),
  z.object({
    type: z.literal('every'),
    minutes: z
      .number()
      .int()
      .min(1)
      .max(SCHEDULE_EVERY_MINUTES_MAX, SCHEDULE_EVERY_MINUTES_MAX_MESSAGE),
  }),
  // 「毎週月曜」を `daily` で代用させない: 毎日起きて曜日を見る形になり、7回に6回は上位モデルのターンを空焼きするため
  z.object({
    type: z.literal('cron'),
    expression: z
      .string()
      .max(CRON_EXPRESSION_MAX)
      .refine(
        isCronExpression,
        'cron 式として読めない（分 時 日 月 曜の5欄だけ。秒つきは使えない。例: 毎週月曜 10:00 なら `0 10 * * 1`）',
      ),
  }),
]);

export const scheduledRequestSchema = z.object({
  kind: scheduleKindSchema,
  spec: scheduleSpecSchema,
  request: z.string().min(1),
  createdAt: isoDateTime,
  updatedAt: isoDateTime,
  lastRunAt: isoDateTime.optional(),
  // `lastRunAt` と分ける: 手で起こした1回で位相を動かさないため（一緒にすると、再起動した瞬間に定期の予定がその分ずれる）
  lastScheduledRunAt: isoDateTime.optional(),
  // 印と基準（`lastScheduledRunAt`）の両方を持つ: 印が無いと claim の直後に落ちた発火が「もう動いた」と見えて消え、印だけだと動いた後に落ちたときの二重実行を止められないため
  pendingRun: z.object({ at: isoDateTime, cause: z.enum(['schedule', 'manual']) }).optional(),
});

export type ScheduleSpec = z.infer<typeof scheduleSpecSchema>;
export type ScheduledRequest = z.infer<typeof scheduledRequestSchema>;

// 本文（`request`）を載せない: 人間の依頼文がそのまま入りうるため
export const unreadableScheduleSchema = z.object({
  kind: z.string().optional(),
  reason: z.string(),
});
export type UnreadableSchedule = z.infer<typeof unreadableScheduleSchema>;

// `ScheduledRequest` と同じ行にしない: 既定の仕込みがクローンから「継続中の依頼」に見えて `schedule_remove` で消せてしまい、`schedule_list` の「既定の定期ジョブはここには出ない」の約束が静かに破れるため
// 既定の仕込みの名前をここに書き写さない: 数え上げを持つのは `RESERVED_SCHEDULE_KINDS`（`schedule.ts`）だけで、書き写すと足された後も取り残されるため
export const schedulePhaseSchema = z.object({
  kind: z.string().min(1),
  lastScheduledRunAt: isoDateTime.optional(),
  lastRunAt: isoDateTime.optional(),
});

export type SchedulePhase = z.infer<typeof schedulePhaseSchema>;

// 起点（`origin`）を落とさない: 落とすと、一覧を見たクローンが人間との約束か自分で思い立ったことかを区別できないため
export const taskOriginSchema = z.enum(['human', 'manager', 'external', 'self']);
export type TaskOrigin = z.infer<typeof taskOriginSchema>;

// 順序と状態を持つ待ち行列の1行（#5469 方針案1。P2 は型・ストア・道具まで）。
// waiting = 委譲または人間の返事待ち、needs_decision = 委譲が終わった/失敗した/lost になってクローンの判断待ち。
// P2 では状態を設定できるだけで、委譲の終わりからの自動遷移は P3 の仕事。
export const taskStatusSchema = z.enum([
  'queued',
  'waiting',
  'needs_decision',
  'done',
  'cancelled',
]);

// 書き込み側だけをこの enum で縛る: 保存層に使うと未知の値1つで一覧が丸ごと読めなくなる
// `origin` から導出しない: 人間が積んだ仕事をクローンが片付けることも、クローンが立てた仕事を人間が片付けることもあるため
export const taskClosedBySchema = z.enum(['clone', 'human', 'daemon']);

// 並び（位置）を行の欄にしない: 位置は他の行との関係で決まるので、行を書き直すたびに隣の行と食い違いうる。ストアが持つ（`task.ts` の placeTask）
// 優先度・締切の数値も持たない: 持つのは並びだけ（#5469 方針案1。数値を持つと「やることの一覧」の判断がクローンから器へ移る）
export const taskSchema = z.object({
  id: z.string(),
  createdAt: isoDateTime,
  // 状態・閉じた記録の更新で動く。本文の版には使わない
  updatedAt: isoDateTime,
  status: taskStatusSchema,
  origin: taskOriginSchema,
  source: z.string().optional(),
  // 任意: 台帳から移した行は起点の会話が定まらない（移行で作った行は欄を持たない）ため。必須にすると、起点の無い task を作る道具が嘘の会話 id を要求する
  originConversationId: z.string().optional(),
  // 短い一行。一覧にはこれと要旨だけを出し、全文は id 指定の口へ回す（listing-and-detail）
  title: z.string(),
  // 要約にしない: 器が要約を持つと「頼まれた内容そのもの」が二度と取れなくなるため
  body: z.string(),
  closedAt: isoDateTime.optional(),
  closedReason: z.string().optional(),
  // `z.enum` にしない: 未知の値1つで一覧が丸ごと読めなくなるため
  closedBy: z
    .string()
    .optional()
    .describe(
      "既知の値は 'clone' | 'human' | 'daemon'（taskClosedBySchema）。未知の値も保持する。",
    ),
  // P5 の `task_keep`（返答しても自動で閉じない印）の欄だけ先に置く。P2 には立てる道具が無い。
  // 後から足すと、欄の無い古い行と区別が付かなくなるので、読める形を先に確定させる
  keep: z.literal(true).optional(),
  // 人間が title / body を直した時刻（#5469 P7c-1）。本文の版は `editedAt ?? createdAt`（`taskBodyVersion`）。`updatedAt` は状態の更新で動くので版に使えない。
  // 欄を足すだけで読める形は変わらない（欄の無い古い行は「直していない」）
  editedAt: isoDateTime.optional(),
});

export type TaskStatus = z.infer<typeof taskStatusSchema>;
export type TaskClosedBy = z.infer<typeof taskClosedBySchema>;
export type Task = z.infer<typeof taskSchema>;

// `reason` に依頼の本文（`body`）を載せない: `JSON.stringify(生の値)` を足すと、秘密がテスト出力へ全文で出た事故（`dropped-record.ts`）の再発になるため
export const unreadableTaskSchema = z.object({
  id: z.string().optional(),
  createdAt: isoDateTime.optional(),
  reason: z.string(),
});
export type UnreadableTask = z.infer<typeof unreadableTaskSchema>;

// 返事を結ぶ会話は task の `originConversationId`。無い human の task は「判定できない」: 返事も委譲も会話に結んで探すので、結べない行の「返事なし」は「未着手」ではなく「見えない」であり、丸めて「未着手」と言うと嘘になるため（#4817、teto（クローン）が案A に決定）
export function taskIsResponseJudgeable<T extends Pick<Task, 'origin' | 'originConversationId'>>(
  task: T,
): task is T & { origin: 'human'; originConversationId: string } {
  return task.origin === 'human' && task.originConversationId !== undefined;
}

// 新しい状態を「書く」場所を作らず、既存の日誌の `exchange` を読むだけにする: クローンが手で維持する欄を足すと、クローンはそれを忘れるため（`createdAt` より後の最初の返答）
export function taskRespondedAt(
  task: Pick<Task, 'origin' | 'originConversationId' | 'createdAt'>,
  humanOutboundRepliesByConversation: ReadonlyMap<string, readonly string[]>,
): string | undefined {
  if (!taskIsResponseJudgeable(task)) return undefined;
  const replies = humanOutboundRepliesByConversation.get(task.originConversationId);
  if (replies === undefined) return undefined;
  // 並べ直さない: ソートは組み立て側で1回だけ行うため
  return replies.find((at) => at > task.createdAt);
}

// `lost` を `done` と一緒にしない: 潰すと、戻せなかった仕事が「完了」として片付き、誰も起こし直さないまま消えるため
// `stopped` を「話しかけても続かない」にしない: 人間が止めた Claude Code のセッションを `manager_send` の resume で戻せる能力を消すことになり、禁止2（追加制限禁止）に触れるため
// `stopped` を `done` と一緒にしない: 止めたはずのマネージャーが「待機中」と見えて、話しかけられる相手が残るため
/**
 * **ただし `lost` は「成果が無い」ではない。** 観測しているのは「戻れなかった」
 * ことだけで、デーモンは PR もブランチも見に行かない（リポジトリの事情は
 * マネージャーの領域である）。落ちる直前にマージまで済ませていた仕事が `lost` に
 * なった例が実際にある。**起こし直すかどうかは、外へ出た成果（PR・コミット・送信済みのメール・登録済みの予定・投稿先など）を確かめてから決める。**
 */
export const jobStatusSchema = z.enum([
  'running',
  'waiting_human',
  'done',
  'failed',
  'lost',
  'stopped',
]);

export type JobStatus = z.infer<typeof jobStatusSchema>;

export const workspaceLocatorSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('runner-volume'),
    runnerId: z.string(),
    path: z.string(),
  }),
  z.object({ kind: z.literal('shared-volume'), path: z.string() }),
  // 永続性を確かめずに `runner-volume` と書かない: 存在しない永続性を主張し、「復旧できる」と信じる方向へ嘘をつくため（確かめられないときは `reason` に何が取れなかったかを書く）
  z.object({
    kind: z.literal('unknown'),
    runnerId: z.string(),
    path: z.string(),
    // 空にしない: 理由の無い「分からない」は値と同じため
    reason: z.string(),
  }),
  z.object({
    kind: z.literal('git'),
    repository: z.string(),
    ref: z.string(),
  }),
]);

export type WorkspaceLocator = z.infer<typeof workspaceLocatorSchema>;

// 時刻はすべてデーモンの時計にする: 器をまたいで時計を合わせる前提を置かない（runner へ渡すのは相対の `ttlMs` だけ）
// `runnerId` だけにしない: 名前は器を作り直しても同じで、握っているプロセスの同一性は `instanceId` を並べて初めて表せるため
export const jobLeaseSchema = z.object({
  runnerId: z.string(),
  // 欠けるときは判定しない: `identity()` を持たない runner は名乗らないため
  instanceId: z.string().optional(),
  // 返しても 1 へ戻さない: 返却の契機は runner から遅れて届きうるので、数え直すと runner が覚えている世代より小さい世代を渡して 409 で拒まれ、届かないことを「戻せなかった」と読んだ側が起こし直して二重実行になるため
  fence: z.number().int().nonnegative(),
  grantedAt: isoDateTime,
  seenAt: isoDateTime,
  ttlMs: z.number().int().positive(),
  // 消さず印を立てる: 世代（`fence`）を残すため（確かめていない停止では立てない）
  releasedAt: isoDateTime.optional(),
});

export type JobLease = z.infer<typeof jobLeaseSchema>;

// `unpushedWorkTreeSchema`（`runner-protocol.ts`）を参照せず形を複製する: あちらが `schema.ts` を import しており、逆向きの import が循環参照になるため
export const observedWorktreeBranchSchema = z.object({
  relativePath: z.string(),
  branch: z.string().nullable(),
  remoteOrigin: z
    .object({
      host: z.string(),
      path: z.string(),
    })
    .optional(),
  // `0` で埋めない: 古い行・古い runner は持たないため
  unpushedCommitCount: z.number().int().nonnegative().optional(),
  unpushedCommitCountUnknown: z.string().optional(),
  uncommittedChangeCount: z.number().int().nonnegative().optional(),
  uncommittedChangeCountUnknown: z.string().optional(),
  // 在るときは `branch`（と、この観測で取れなかった `remoteOrigin`）がこの時刻の観測から引き継いだもの: 観測の `at` の枝名として読ませないため
  branchCarriedFromAt: isoDateTime.optional(),
});

// `unavailable` と欄ごとの `undefined` を混ぜない: 確かめようとして取れなかったのと、一度もこの分岐を通っていないのは別のため
// `source` を持つ: 時刻だけだと、器の入れ替えで見失った後に前のターンの観測が「止まる直前にも0件だった」と誤読されるため。無いことをどれかの経路だと見なさない
// 「常に最新の枝が分かる」とは読まない: 報告の前に落ちた委譲は、`git push` も枝作成も `closed` も `shutdown_unpushed_work` も届かなければ拾えないため
// 「成果が届いたか」は含めない: この欄が答えるのは見るべき枝までで、push 済みか・PR が在るかは別の答えのため
const unpushedWorkObservationSourceSchema = z.enum([
  'stop-refusal',
  'report',
  'tool_use',
  'auto-fold',
  'vacate',
  'stop',
  'closed',
  'shutdown',
]);

export type UnpushedWorkObservationSource = z.infer<typeof unpushedWorkObservationSourceSchema>;

export const lastUnpushedWorkObservationSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('observed'),
    at: isoDateTime,
    source: unpushedWorkObservationSourceSchema.optional(),
    cwd: z.string(),
    worktrees: z.array(observedWorktreeBranchSchema),
    truncatedAtCount: z.number().int().positive().optional(),
    stoppedEarly: z.literal(true).optional(),
    scratchRootsUnknown: z.string().optional(),
    // `unreadableDirSample` は写さない: 絶対パスを含みうるため、「出してよい範囲（有無・件数・枝名まで）」の外になる
    unreadableDirCount: z.number().int().positive().optional(),
  }),
  z.object({
    kind: z.literal('unavailable'),
    at: isoDateTime,
    source: unpushedWorkObservationSourceSchema.optional(),
    reason: z.string(),
  }),
]);

export type LastUnpushedWorkObservation = z.infer<typeof lastUnpushedWorkObservationSchema>;

// 理由は分類で、git の生の文面を運ばない: stderr にはパスや URL の断片が混ざりうるため
const rescueNotPushedReasonSchema = z.enum([
  'nothing-tracked',
  'secret-like',
  'too-large',
  'no-credential',
  'no-remote',
  'push-failed',
  'error',
  'timeout',
]);
export type RescueNotPushedReason = z.infer<typeof rescueNotPushedReasonSchema>;

const rescueRemovalReasonSchema = z.enum([
  // 内容が origin の枝に入っていた（runner が `landedAt` を付けた）
  'landed',
  'done',
  'failed',
  'stopped',
]);
export type RescueRemovalReason = z.infer<typeof rescueRemovalReasonSchema>;

const rescueRemovalFailureKindSchema = z.enum([
  'auth',
  'network',
  'timeout',
  'moved',
  'no-remote',
  'no-runner',
  'other',
]);
export type RescueRemovalFailureKind = z.infer<typeof rescueRemovalFailureKindSchema>;

const rescueRemovalSchema = z.object({
  at: isoDateTime,
  reason: rescueRemovalReasonSchema,
  failureKind: rescueRemovalFailureKindSchema.optional(),
  attempts: z.number().int().positive().optional(),
});
export type RescueRemoval = z.infer<typeof rescueRemovalSchema>;

// 未追跡は名前だけを出す: 中身は出さない
export const rescueWorktreeSchema = z.object({
  relativePath: z.string(),
  branch: z.string().nullable(),
  // 在るときは `branch` がこの時刻の回から引き継いだもの: この回の `at` の枝名として読ませないため（`observedWorktreeBranchSchema` と同じ形）
  branchCarriedFromAt: isoDateTime.optional(),
  at: isoDateTime,
  // デーモンが受け取った時点の runner の `instanceId`（runner は送らない）: どの器の `/workspace` で取った退避かを残し、入れ替えの前後を見分けるため
  instanceId: z.string().optional(),
  // 同じ器が全部を見た観測で、この作業ツリーが無いと確かめた時刻（#4985）: 入れ替えで消えたのではなく生きている間に消えたと読ませ、rescue-only の案内から外すため。新しい退避が届けば消える
  goneAt: isoDateTime.optional(),
  pushed: z
    .object({
      ref: z.string(),
      commit: z.string(),
      at: isoDateTime,
      // userinfo・クエリ・フラグメントは落とす: 資格を台帳へ持ち込まないため
      remote: z.string().optional(),
      tree: z.string().optional(),
      landedAt: isoDateTime.optional(),
      // `pushed` を消さず印を付ける: 消した事実と、いつ・なぜを残すため
      removal: rescueRemovalSchema.optional(),
    })
    .optional(),
  notPushed: z
    .object({
      reason: rescueNotPushedReasonSchema,
      failureKind: z.enum(['auth', 'network', 'rejected', 'timeout', 'other']).optional(),
      files: z.array(z.string()).optional(),
      // `secret-like` のとき当たった規則の名前（`SecretPatternName`）。文字列そのものは載せない
      patterns: z.array(z.string()).optional(),
      // 同じ器で同じ理由が続いている起点（デーモンが付ける。runner は送らない）。runner は同じ理由を繰り返し報告しないので、行の `at` からは「いつから送れていないか」が読めないため（#5117）
      since: isoDateTime.optional(),
    })
    .optional(),
  untracked: z
    .object({
      count: z.number().int().positive(),
      paths: z.array(z.string()),
      omitted: z.number().int().nonnegative(),
    })
    .optional(),
  submoduleCount: z.number().int().positive().optional(),
});
export type RescueWorktree = z.infer<typeof rescueWorktreeSchema>;

const lastRescueSchema = z.object({
  at: isoDateTime,
  worktrees: z.array(rescueWorktreeSchema),
  // 猶予は `max(at, terminal.seenAt)` から数える: `at` だけだと、`lost` のまま長く放置されたものが `stopped` へ畳まれた瞬間に猶予ゼロで消えるため
  terminal: z
    .object({ status: z.enum(['done', 'failed', 'stopped']), seenAt: isoDateTime })
    .optional(),
});
export type LastRescue = z.infer<typeof lastRescueSchema>;

/**
 * 未追跡のファイルを、デーモンの非公開の置き場（添付ストア。`uploadedBy: manager:<id>`・保存の印つき）へ預けた記録（#4863 案A）。
 * 退避 ref は公開 repo へ送らないので、未追跡の中身はこちらにしか無い。取り戻すときは `attachmentId` で添付ストアから引く。
 * 同じ (worktree, path) は1件だけ持つ（新しい中身が来たら古い添付を消して差し替える）。
 */
const rescueStashEntrySchema = z.object({
  /** 作業ツリーの、担当の作業場からの相対パス（`RescueWorktree.relativePath`）。 */
  worktree: z.string(),
  /** 作業ツリーの中の相対パス。 */
  path: z.string(),
  attachmentId: z.string().min(1),
  size: z.number().int().nonnegative(),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  at: isoDateTime,
});
export type RescueStashEntry = z.infer<typeof rescueStashEntrySchema>;

/** 1つの委譲が預けられる上限（件数・合計の大きさ）。超える分は預けず、日誌へ `job-budget` として残す。 */
export const RESCUE_STASH_MAX_FILES_PER_JOB = 200;
export const RESCUE_STASH_MAX_BYTES_PER_JOB = 1024 * 1024 * 1024;

export const externalOutputLimits = {
  kindMaxLength: 40,
  whereMaxLength: 500,
  summaryMaxLength: 500,
  /** 超えたら古いほうから落としてよい: 全件は日誌の `tool_use` に残るため。 */
  keptPerJob: 20,
} as const;

// 長さの上限は道具の入口が持つ: ここで締めると、上限を変えた後に古い行を持つ委譲の記録ごと読めなくなるため
export const externalOutputSchema = z.object({
  at: isoDateTime,
  /** 種別（`mail` / `calendar` / `post` / `external_save` など。決まった一覧にはしない）。 */
  kind: z.string().min(1),
  where: z.string().min(1),
  summary: z.string().min(1).optional(),
});
export type ExternalOutput = z.infer<typeof externalOutputSchema>;

/**
 * `manager_send` が届けられずに預かった伝言（1通）。
 * 数と長さの上限は預かる側（`ManagerPool`）が持つ: ここで締めると、上限を変えた後に古い行を持つ委譲の記録ごと読めなくなるため。
 */
const heldMessageSchema = z.object({
  text: z.string(),
  heldAt: isoDateTime,
  /** 預かった時点で届けられなかった理由（`declined` の detail）。 */
  reason: z.string(),
});
export type HeldMessage = z.infer<typeof heldMessageSchema>;

// 双方向の完全一致にしない: `UnpushedWorkObservationIncompletenessLike` は読む4欄だけの最小の型で、`at` / `cwd` / `worktrees` / `source` を持たないため、双方向だと必ず落ちる
export type _AssertUnpushedWorkObservationIncompletenessMatchesLikeType = AssertTrue<
  Extract<
    LastUnpushedWorkObservation,
    { kind: 'observed' }
  > extends UnpushedWorkObservationIncompletenessLike
    ? true
    : false
>;

export type _AssertUnpushedWorkObservationSourceMatchesLikeType = AssertTrue<
  [UnpushedWorkObservationSource] extends [UnpushedWorkObservationSourceLike]
    ? [UnpushedWorkObservationSourceLike] extends [UnpushedWorkObservationSource]
      ? true
      : false
    : false
>;

export const jobSchema = z.object({
  id: z.string(),
  createdAt: isoDateTime,
  updatedAt: isoDateTime,
  status: jobStatusSchema,
  // 専用の欄をクローンに渡させず、`ToolContext.conversationId` を自動で写す:クローンが手で維持する欄を足すと、クローンはそれを忘れるため
  conversationId: z.string().optional(),
  // この委譲が結び付いた task（`manager_start` の `taskId`）。委譲の状態が変わると、デーモンが task の状態を追わせる（#5469 P3）。
  // 起点の会話と違って呼び出し文脈から自動で写さない: 文脈には「いま扱っている task」がまだ無い（P5 以降）。クローンが渡す欄だが、渡し忘れても委譲は走る（結び付かないだけ）
  taskId: z.string().optional(),
  // `taskId` のある委譲が終端（done / failed / lost / stopped）へ入った時刻。入ったときに1回だけ書き、終わった後の書き込みでは進めない
  // （`updatedAt` は終わった後も進むので、起動時の直しが「task がこの後に動かされたか」を比べる基準にできない）。動き出す（resume）と消す。
  endedAt: isoDateTime.optional(),
  managerId: z.string().optional(),
  sessionId: z.string().optional(),
  // `projectKey` + `sessionId` の対で持つ: ローカルのトランスクリプトはコンテナと一緒に消え、無いと器を作り直した後に生ログを引き当てられないため
  projectKey: z.string().optional(),
  summary: z.string(),
  request: z.string().optional(),
  // 頼んだ値のまま残ったものを「確認して一致した」と読まない: 古い runner は応答に `cwd` を持たないため
  cwd: z.string().optional(),
  // 1台構成でも最初から残す: 後から足すと、既存のジョブに宛先が無いため
  runnerId: z.string().optional(),
  workspace: workspaceLocatorSchema.optional(),
  // 欠けているときも引き取りを許す: そうしないと、この欄が無かった頃のジョブと貸し出しを名乗らない runner のジョブが永久に引き取れなくなるため
  lease: jobLeaseSchema.optional(),
  // 台帳に置く: runner は SSE の再接続で同じ出来事を配り直すことがあり、プロセス内の集合では再起動の後の二重を止められないため
  lateDoneNotifiedAt: isoDateTime.optional(),
  runnerSessionSince: isoDateTime.optional(),
  // 同じセッションの2ターン目以降の「report 無しの closed(done)」を拾うため、ターンの始まりを台帳に置く: `runnerSessionSince` はセッションの始まりで、`send()` では進まないため。器の入れ替えをまたいで判定が効くよう永続する
  turnStartedAt: isoDateTime.optional(),
  // 「1セッションにつき1回」にする: `closed` には冪等キーが無く、SSE の再配達で同じ `closed(done)` が2度届くと知らせが「×2」になるため
  silentDoneNotifiedFor: z.union([isoDateTime, z.literal('')]).optional(),
  // `lease.instanceId` を判定材料にしない: 貸し出しは `runner.resume()` を出す前に進むので、resume が失敗した枝で「もう告げた」と読めて二度と告げられなくなるため
  // 名簿を引き直さず、その回に claim した相手を写す: 引き直すと、resume の最中に器が入れ替わった回に「新しい器へ載った」と書いて以後ずっと告げなくなるため
  // 名乗らない値で上書きしない（`undefined` を書き込まない）: 一度名乗った器の値を残すため
  sessionInstanceId: z.string().optional(),
  // 配り方 balanced で割り当てた鍵（#6633）。id だけを持つ（値は台帳に書かない）。引き取り・resume で同じ鍵へ戻すために永続する
  tokenAssignment: z.object({ tokenId: z.string().min(1) }).optional(),
  // 起こした時点のモデルの指定（設定が置いていた分だけ）と SDK が報告した実際の id。resume は起こした時点の値を送る
  modelPlacement: modelPlacementSchema.optional(),
  // `.strict()` にしない: 撤去した `managerProvider` が旧い行に残りうるが、`z.object` は未知の欄を黙って捨てるので読み込みは落ちないため
  // 退避済みトランスクリプト以外の生ログへの入口をここに持たない: runner のローカルパスを台帳に書くと、runner が入れ替わった瞬間に嘘になるため
  archiveIds: z.array(z.string()).optional(),
  lastReport: z.string().optional(),
  // 「受け取った」だけを名乗る: 報告の生成時刻も、クローンのターンへ入った時刻も取れないため
  lastReportAt: z.string().optional(),
  // `event.status` をそのまま書く（書き換え前の値にしない）: 問いは「この報告が運んだ内容はどの status に対応するか」で、書き換え前だとほぼ常に `running` になるため
  // 既定値を作らない: 欄を持たない古い行は比較できず、`describeReportDrift` は何も足さないため
  lastReportStatus: jobStatusSchema.optional(),
  // `status` を `failed` へ倒さない: 支出上限に当たった回もセッションは生きていて、話しかけ直せるため
  lastFailure: z
    .object({
      code: z.string(),
      via: z.string(),
      at: isoDateTime,
      // 安全分類器（safeguards）に止められたターンの印（runner の報告の `failure.refusal` をそのまま写す）。在れば `describeManagerFailure` は
      // 「同じセッションへ続きを頼まず、後継を立てる」と案内する。旧 runner の報告と古い行には無い
      refusal: z.object({ category: z.string().nullable() }).optional(),
    })
    .optional(),
  // `lastFailure` と同じ欄に混ぜない: こちらは SDK からその声明すら届かないまま畳まれた回で、軸が違うため（`reason` は言い換えずそのまま運ぶ）
  lastUnreported: z
    .object({
      reason: z.string(),
      at: isoDateTime,
    })
    .optional(),
  // `lastReport` と同じ欄に混ぜない: 畳まれた本文を混ぜると、完遂した報告と止めた後に打ち切られた途中経過を区別できなくなるため
  // `manager_stop` の応答を組む時点で埋まっていなくても、その待ちのために止めない: 止まらない委譲を止めたい場面でその待ちが効くため
  // 通常の回では `delete` で下ろす: 下ろさないと、再開して報告し始めた後も古い畳まれた本文が居座り、`manager_report` / `manager_list` の見出しを誤らせるため
  lastFoldedTurn: z
    .object({
      text: z.string(),
      at: isoDateTime,
    })
    .optional(),
  // `lastFailure` と同じ欄に混ぜない: こちらはセッションそのものが畳まれた OS 由来の事実で軸が違う。`code` を持たない例外では立てず、取れなかったを値で埋めない
  // 新しいターンの出力が届いた回に下ろす: 下ろさないと、起こし直されたマネージャーに過去の落ち方が貼り付いたままになるため
  lastSystemError: systemErrorFactsSchema.extend({ at: isoDateTime }).optional(),
  // `lastSystemError` と同じ欄に混ぜない: signal で畳まれた回（`lastSystemError` が立たない回）にこそ効く軸のため
  lastCgroupEvents: cgroupEventsDeltaSchema.extend({ at: isoDateTime }).optional(),
  // `lastFailure` と同じ欄に混ぜない: あちらは「ターンが失敗で終わったと SDK が名乗った」事実で、こちらは CLI が落ちた回に runner が付けた判定（確認ではない）のため。
  // 判定を `lastFailure` へ書くと、`describeManagerFailure` が「直近のターンは失敗で終わった」と言い、枠の束（`isQuotaFailure`）が判定を事実として数える。
  // `lastSystemError` と同じく、新しいターンの出力（`report`）が届いた回に下ろす
  lastExitCause: exitCauseSchema.extend({ at: isoDateTime }).optional(),
  // 同じ担当が同じ判定で続けて落ちた数え（`nextExitCauseStreak`）。`report` では下ろさない: 起こし直されて1ターン進んだ後に同じ理由でまた落ちる形を、続きとして見せるため
  exitCauseStreak: exitCauseStreakSchema.optional(),
  // 台帳にも持つ: `#usageStopped` はデーモンが作り直されると消え、終端している `done` / `failed` / `lost` の委譲が誰にも起こされないまま座り続けるため
  usageStoppedAt: isoDateTime.optional(),
  // 台帳にも持つ: `#workerLimitStopped`（作業者の枠の落ちで手を止めた担当の印）はデーモンが作り直されると消え、回転前の鍵で止まった `done` の担当が鍵が回っても起こされず放置されるため。`usageStoppedAt` と別の欄にする: 担当自身は枠で落ちておらず、鍵の回転の契機にも流さない（#4903 / #5030）
  workerLimitStopped: z
    .object({ preRotationKey: z.boolean(), turnStartedAt: isoDateTime.optional() })
    .optional(),
  // 台帳にも持つ: 前任を後継へ引き継いだ事実はデーモンが作り直されても残り、自動の起こし直し（鍵の回転・周回の掃き・起動時の印の組み直し）が前任を起こさない根拠になるため（#4861）
  supersededBy: z.string().optional(),
  // `supersededBy` の逆向き: 後継の側から前任をたどる表示用で、判定には使わない（#4861）
  supersedes: z.string().optional(),
  lastUnpushedWorkObservation: lastUnpushedWorkObservationSchema.optional(),
  // `lastUnpushedWorkObservation` と別の欄にする: あちらは新しいほうが勝つ上書き、こちらは作業ツリーごとに積み増すため
  lastRescue: lastRescueSchema.optional(),
  // 未追跡のファイルの預かり（#4863 案A）。掃除の猶予は `lastRescue` と同じ（`rescue-cleanup.ts`）
  rescueStash: z.array(rescueStashEntrySchema).optional(),
  // コード以外の成果は作業ツリーの観測に映らないので、マネージャー自身が記録したものを持つ。古い順・直近 `keptPerJob` 件
  externalOutputs: z.array(externalOutputSchema).optional(),
  // 台帳に持つ: プロセス内に置くとデーモンの再起動（夜の反映）で預かった伝言が黙って消えるため。古い順
  heldMessages: z.array(heldMessageSchema).optional(),
  // 台帳に持つ: 背景処理は畳んだ時点で殺してあり、その後の resume が失敗して再試行になると、畳んだと知る手が他に無いため（#4472）
  // 本文（`heldMessages`）へは織り込まない: 預かりの字数上限・日誌・本文ごと返す経路に断り書きが混ざるため。実際に届いた回に下ろす
  pendingFoldNotice: z
    .object({
      // 本当に畳んだ背景処理の本数（預けた peer は含まない）
      backgroundTasks: z.number().int().nonnegative(),
      // 畳まずに預けた peer の本数。続いており、止まりどころは起こし直した後に届く。担当にやり直させない（#4881）。欄が無い台帳は 0 本
      peers: z.number().int().nonnegative().optional(),
      // 畳んだ背景処理のコマンド（伏せ字済み・字数を切ってある）。分かった分だけ。担当が起こし直す手がかり（#4850）
      commands: z.array(z.string()).optional(),
      at: isoDateTime,
    })
    .optional(),
  // 台帳に持つ: 預けた peer を期限・器の畳みで閉じたとき、担当は peer が消えたと知る手が他に無く、デーモンの再起動を跨いでも次の起こし直しに添えるため（#4885）
  // `pendingFoldNotice` と同じく、実際に届いた回に下ろす。人が止めた場合は担当が起こされないので、ここへは置かずクローンへ知らせる
  pendingPeerCloseNotice: z
    .object({
      reason: z.enum(['expired', 'replaced', 'shutdown', 'failed']),
      // 閉じた peer。`interrupted` は途中で終わった背景ターンの止まりどころの抜粋（伏せ字済み・字数を切ってある）
      peers: z.array(
        z.object({
          id: z.string(),
          provider: z.string(),
          interrupted: z.string().optional(),
          // この peer を閉じた理由（#4899）。理由の違う peer を1つの知らせに混ぜないため、peer ごとに持つ。欄が無い古い台帳の peer は `reason`（直近の理由）で読む
          reason: z.enum(['expired', 'replaced', 'shutdown', 'failed']).optional(),
        }),
      ),
      at: isoDateTime,
    })
    .optional(),
  // 背景処理の完了待ちで閉じたターンの `report(done)` を受けた時刻（報告のたびに進む）。結び付いた task を `needs_decision` へ倒さない保留の印
  // `status` では表さない: `done` は idle・背景待ち・完了の全部を兼ねるので、台帳の軸だけでは見分けられない。背景待ちでない報告・`closed`・`running` を書く経路で下りる
  // 上限（6 時間）を過ぎると読み手が無視する（`job-awaiting-background.ts`）。欄が無い台帳・古いデーモンの読みは「保留なし」へ倒れる（今までどおり倒す側）
  awaitingBackgroundSince: isoDateTime.optional(),
  // `status` が `done` へ入った時刻。`done` の間は進めず、`done` 以外へ動くと消える（`manager.ts` の `#persist`）
  // `updatedAt` では測らない: `done` のあとも `rescue_ref`・未 push の観測などの書き込みで進み、待機の長さの基準にならない。自動の畳みの「手が空いてから6時間」が永久に届かなくなる
  // 欄が無い既存の `done` は、デプロイ後の最初の書き込みで「いま」が入る。畳みが遅れるだけで、早まることはない（安全側）
  doneSince: isoDateTime.optional(),
  // 保持期間の掃除が、この委譲の生ログ（session_entries）を消すと決めた印。消す前に `ManagerPool#markSessionPurged` が立てる（台帳はプロセスの写しを持つので外から putJob しない）
  // 立った後は `manager_send` を resume の前に断る（続きの材料が無い）。印が立って行が残っている委譲（消す途中で落ちた）は、日数に関係なく次の回に消す
  sessionPurgedAt: isoDateTime.optional(),
  // 台帳に持つ: 背景処理の完了待ちで畳んだ報告の在庫をプロセス内にだけ置くと、配る前にデーモンが再起動（夜の反映）したとき件数も冒頭も消え、クローンに一度も届かないため（#4626）
  // 正はプロセス内の在庫（`manager.ts` の `WithheldReportMemory`）で、これはその写し。`restore()` が読み戻す。`excerpts` は配るときと同じ字数の予算の内に詰めてある
  withheldReports: z
    .object({
      count: z.number().int().nonnegative(),
      firstAt: isoDateTime,
      lastAt: isoDateTime,
      excerpts: z.array(z.object({ at: isoDateTime, line: z.string() })),
      breakdown: z.string(),
      taskCount: z.number().int().nonnegative(),
      flushedAt: isoDateTime.optional(),
    })
    .optional(),
});

export type Job = z.infer<typeof jobSchema>;

export type _AssertSystemErrorFactsMatchesLikeType = AssertTrue<
  [SystemErrorFacts] extends [SystemErrorFactsLike]
    ? [SystemErrorFactsLike] extends [SystemErrorFacts]
      ? true
      : false
    : false
>;

export type _AssertCgroupEventsDeltaMatchesLikeType = AssertTrue<
  [CgroupEventsDelta] extends [CgroupEventsDeltaLike]
    ? [CgroupEventsDeltaLike] extends [CgroupEventsDelta]
      ? true
      : false
    : false
>;

export type _AssertExitCauseMatchesLikeType = AssertTrue<
  [ExitCauseFacts] extends [ExitCauseLike]
    ? [ExitCauseLike] extends [ExitCauseFacts]
      ? true
      : false
    : false
>;

export type _AssertExitCauseStreakMatchesLikeType = AssertTrue<
  [ExitCauseStreak] extends [ExitCauseStreakLike]
    ? [ExitCauseStreakLike] extends [ExitCauseStreak]
      ? true
      : false
    : false
>;

const permissionRequestSchema = z.object({
  rule: z.string(),
  allows: z.array(z.string()),
  denies: z.array(z.string()),
});

export type PermissionRequest = z.infer<typeof permissionRequestSchema>;

export const pendingApprovalSchema = z.object({
  id: z.string(),
  createdAt: isoDateTime,
  question: z.string(),
  context: z.string().optional(),
  jobId: z.string().optional(),
  // `jobId` だけにしない: 1本のマネージャーが同時に複数を待つので、欠けると回答をどの確認へ返すか決められず、答えたのに仕事が再開しないため
  requestId: z.string().optional(),
  answeredAt: isoDateTime.optional(),
  answer: z.string().optional(),
  // `request_permission` の承認待ちには付けない: 許可/拒否は `decision` が持つため
  questions: z.array(approvalQuestionSchema).optional(),
  selections: z.array(approvalSelectionSchema).optional(),
  // `undefined` は「記録なし」と読む: 「わからない」を「わかったが operator ではない」に化けさせないため
  answeredVia: answeredViaSchema.optional(),
  // `undefined` は拾い直しの対象にしない: 遡って配り直すと、とっくに人間の目から消えた古い回答が今さら届くため
  answerDelivery: z.enum(['pending', 'delivered']).optional(),
  conversationId: z.string().optional(),
  // 問いを出したターンが答えていた task の id。回答のターンの返答が自動 done で閉じてよいのはこの task だけ（#5469 P5）。`undefined` は「分からない」と読み、何も閉じない
  taskIds: z.array(z.string()).optional(),
  // 行は消さない: Task の閉じ方と同じく、理由ごと読み戻せるようにするため
  withdrawnAt: isoDateTime.optional(),
  withdrawnReason: z.string().optional(),
  permissionRequest: permissionRequestSchema.optional(),
  // `ask_human` だけが付ける（空なら欄ごと付けない）。`request_permission` は Bash の規則の確認で、添える物が無いため
  attachments: z.array(attachmentRefSchema).optional(),
});

export type PendingApproval = z.infer<typeof pendingApprovalSchema>;

// 本文（`question` / `context` / `answer`）を載せない: 人間の依頼文や回答がそのまま入りうるため
export const unreadableApprovalSchema = z.object({
  id: z.string().optional(),
  reason: z.string(),
});
export type UnreadableApproval = z.infer<typeof unreadableApprovalSchema>;

// 本文（依頼文・報告・cwd など）を載せない: 人間の依頼文・マネージャーの報告がそのまま入りうるため
export const unreadableJobSchema = z.object({
  id: z.string().optional(),
  reason: z.string(),
});
export type UnreadableJob = z.infer<typeof unreadableJobSchema>;

export function approvalUpdatedAt(
  approval: Pick<PendingApproval, 'createdAt' | 'answeredAt' | 'withdrawnAt'>,
): string {
  return approval.withdrawnAt ?? approval.answeredAt ?? approval.createdAt;
}

export { PERMISSION_GRANT_CONSENT_PHRASE } from './permission-grant-consent.js';

// `principalKind` は `'account'` の1値にする: `operator` 経路の回答は `PermissionGrant` を作らない不変条件を型で運ぶため
const permissionGrantRouteSchema = z.object({
  principalKind: z.literal('account'),
  accountId: z.string(),
});

// 行は消さず `revokedAt` を立てる: 終端は別の状態であって削除ではないため
export const permissionGrantSchema = z.object({
  id: z.string(),
  rule: z.string(),
  allows: z.array(z.string()),
  denies: z.array(z.string()),
  approvalId: z.string(),
  answer: z.string(),
  grantedAt: isoDateTime,
  route: permissionGrantRouteSchema,
  revokedAt: isoDateTime.optional(),
  lastUsedAt: isoDateTime.optional(),
});

export type PermissionGrant = z.infer<typeof permissionGrantSchema>;

export const chatStreamEventSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('text'), text: z.string() }),
  // `thinking` に潰さない: 先客が走っているあいだ、届いた発言は受理されているのに誰も考えておらず、長く待たされたときにこそ嘘になるため
  z.object({ type: z.literal('queued') }),
  z.object({ type: z.literal('thinking') }),
  // `queued` にも `thinking` にも潰さない: 枠が閉じている間は入力がモデルへ一度も渡らず、数時間閉じていても「順番待ち」や「考えている」と表示され続けて、誰も手をつけていないことが見えなくなるため
  z.object({ type: z.literal('usage_limited'), message: z.string() }),
  z.object({ type: z.literal('tool'), tool: z.string() }),
  z.object({ type: z.literal('ask_human'), approvalId: z.string(), question: z.string() }),
  // 中身は流さない（控えだけ。中身は GET /attachments/:id）。この呼び出しで添えた分だけを運び、受け手が足していく
  z.object({ type: z.literal('attachments'), attachments: z.array(attachmentRefSchema) }),
  z.object({ type: z.literal('done') }),
  /**
   * ターンの終端（失敗）。`kind` は失敗の種別で、**文面から推し量らずこの欄を読む**（`turnFailureKindSchema`）。
   * 言い切れない失敗は `other`。
   */
  z.object({ type: z.literal('error'), message: z.string(), kind: turnFailureKindSchema }),
]);

export type ChatStreamEvent = z.infer<typeof chatStreamEventSchema>;

// `memorySlugSchema` と別の定数にする: 記憶とやり方は別の器で、片方の制約を緩めたときにもう片方が黙って道連れになる形を作らないため
export const practiceSlugSchema = z
  .string()
  .min(1)
  .max(PRACTICE_SLUG_RULE.maxLength)
  .regex(PRACTICE_SLUG_RULE.pattern, PRACTICE_SLUG_RULE.message);

// `z.enum` にしない: 列挙を書くと仕事の種類の一覧を実装側が決めることになり、north_star の「仕事の型を「実装専用」に狭めていないか」に当たるため
export const practiceKindSchema = z
  .string()
  .min(1)
  .max(128)
  // NUL だけの値は落とした後の形で入口が断る: ストアは NUL を落として残すので、落とした後に空になり、保存層の `practiceSchema` が投げて HTTP が 500 になるため
  .refine((kind) => stripNul(kind).length > 0, {
    message: 'NUL（\\u0000）だけの値は空と同じ',
  });

export const practiceMetaSchema = z.object({
  slug: practiceSlugSchema,
  kind: practiceKindSchema,
  title: z.string(),
  createdAt: isoDateTime,
  updatedAt: isoDateTime,
  // 保存した値にしない: 読むたびに本文から導出する（fs と pg はどちらもコードポイント数を返すので一致する）
  chars: z.number().int().nonnegative(),
});

// 本文（`content`）も題（`title`）も載せない: どちらも人間・クローンの自由文がそのまま入りうるため
export const unreadablePracticeSchema = z.object({
  slug: z.string().optional(),
  reason: z.string(),
});
export type UnreadablePractice = z.infer<typeof unreadablePracticeSchema>;

// トークンの値（`value`）を載せない: 識別に使うのは値を含まない `id` / `label` だけにするため
export const unreadableTokenSchema = z.object({
  id: z.string().optional(),
  label: z.string().optional(),
  reason: z.string(),
});
export type UnreadableToken = z.infer<typeof unreadableTokenSchema>;

// 許可の本文（`allows` / `denies` / `answer` など）を載せない: 識別に使うのは id だけにするため
export const unreadablePermissionGrantSchema = z.object({
  id: z.string().optional(),
  reason: z.string(),
});
export type UnreadablePermissionGrant = z.infer<typeof unreadablePermissionGrantSchema>;

// email・identity・アクセストークンなど行の中身を載せない: 識別に使うのは id だけにするため
export const unreadableAccountSchema = z.object({
  id: z.string().optional(),
  reason: z.string(),
});
export type UnreadableAccount = z.infer<typeof unreadableAccountSchema>;

// 0件なら `undefined` にして `{ count: 0 }` を作らない: 既存の呼び手の応答を変えないため
export function toRowsUnreadable(
  unreadable: readonly { id?: string | undefined; reason: string }[],
): { count: number; rows: { id: string; reason: string }[] } | undefined {
  if (unreadable.length === 0) return undefined;
  return {
    count: unreadable.length,
    rows: unreadable.flatMap((row) =>
      row.id === undefined ? [] : [{ id: row.id, reason: row.reason }],
    ),
  };
}

// 「実行される」欄（`steps` / `required` / `enforce` / `commands` など）を足さない: 器が実行や強制を意味づけると、読んで従わない自由が無くなり、クローンが「制限された自動化ジョブ」に戻るため
export const practiceSchema = practiceMetaSchema.extend({
  content: z.string(),
});

export type PracticeMeta = z.infer<typeof practiceMetaSchema>;
export type Practice = z.infer<typeof practiceSchema>;

export const practiceVersionMetaSchema = z.object({
  slug: practiceSlugSchema,
  // 版を消さず、作り直しても 1 へ戻さない: 消える前の続きから振ると、以前積んだ版が番号の衝突なく読み続けられるため
  version: z.number().int().positive(),
  kind: practiceKindSchema,
  title: z.string(),
  // `createdAt` / `updatedAt` に分けない: 1つの版は書かれたら不変で、「作成」と「更新」の区別が無いため
  at: isoDateTime,
  chars: z.number().int().nonnegative(),
});

export const practiceVersionSchema = practiceVersionMetaSchema.extend({
  content: z.string(),
});

export type PracticeVersionMeta = z.infer<typeof practiceVersionMetaSchema>;
export type PracticeVersion = z.infer<typeof practiceVersionSchema>;
