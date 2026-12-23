import {
  MODEL_SETTING_LAYERS,
  modelCandidateSchema,
  unavailableModelSourceSchema,
  modelSettingSchema,
  accessTokenKindSchema,
  accessTokenOriginSchema,
  accountUsageStateSchema,
  attachmentLimitsSchema,
  attachmentMetaSchema,
  attachmentRefSchema,
  attachmentUsageSchema,
  clientMessageIdSchema,
  agentTokenInputSchema,
  agentTokenViewSchema,
  APPROVAL_TRACE_STATES,
  CREDENTIAL_NAME,
  createMemoryStores,
  hasNul,
  INBOX_EVENT_TYPE_ORDER,
  integrationSourceSchema,
  jobSchema,
  jobStatusSchema,
  nonBlankString,
  stripNul,
  turnFailureKindSchema,
  VACUUM_FULL_TABLES,
  journalEntrySchema,
  journalRetentionClassSchema,
  memoryDocumentMetaSchema,
  mcpServersSchema,
  memoryDocumentSchema,
  modelFamilySchema,
  pendingApprovalSchema,
  permissionGrantSchema,
  pluginPreviewRequestSchema,
  pluginScopeSchema,
  practiceMetaSchema,
  practiceSchema,
  practiceVersionMetaSchema,
  practiceVersionSchema,
  PROGRESS_FORECAST_METHOD,
  runnerCredentialFingerprintSchema,
  runnerCredentialSchema,
  runnerLivenessSchema,
  runnerMcpServersFingerprintSchema,
  runnerProfileFingerprintSchema,
  scheduledRequestSchema,
  scheduleSpecSchema,
  taskSchema,
  tokenDistributionSchema,
  tokenRotationPolicySchema,
  tokenRotationSettingsSchema,
  unreadableApprovalSchema,
  unreadableInboxEventSchema,
  unreadableJobSchema,
  unreadablePracticeSchema,
  unreadableScheduleSchema,
  unreadableTaskSchema,
  unreadableTokenSchema,
  usageAggregateSchema,
  usageBreakdownSchema,
  usageDateSchema,
  WAITING_COUNTERPARTS,
  waitingKindSchema,
  workspaceLocatorSchema,
  type CloneHost,
  type JournalEntry,
  type ManagerPool,
  modelPlacementSchema,
} from '@alteroid/core';
import type { GenerateSpecOptions } from 'hono-openapi';
import { z } from 'zod';

import { createApp } from './app.js';

// core が zod スキーマを持つものはここで再定義しない: 実装とドキュメントのスキーマが2つに分かれ、いつかずれて spec が嘘になるため。
// 例外は成功応答を `.parse()` へ通す面（規則は `app-routes-auth.ts` の `authRoutes` の鎖の先頭の注記）の外向き view（`accountViewSchema`）: ずれても宣言していないものが載らないだけになる。parse を外すなら view も捨てて core のスキーマへ戻す。
// 宣言していない欄は `.parse()` で黙って落ちる: 足し忘れると CLI と Web が同時に盲目になる。

export const errorResponseSchema = z.object({ error: z.string() });

// 添付の meta・usage・limits は core の `attachment-schema.ts` が正本（ここでは再 export するだけ）
export { attachmentLimitsSchema, attachmentMetaSchema };

const attachmentFromSchema = z.enum(['human', 'clone', 'manager', 'integration', 'unknown']);

export const attachmentListQuery = z.object({
  kept: z
    .enum(['1', 'true', '0', 'false'])
    .transform((value) => value === '1' || value === 'true')
    .optional(),
  from: attachmentFromSchema.optional(),
  conversationId: z.string().min(1).optional(),
  q: z.string().min(1).optional(),
  cursor: z.string().min(1).optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
});

export const attachmentListResponseSchema = z.object({
  items: z.array(attachmentMetaSchema),
  nextCursor: z.string().optional(),
  usage: attachmentUsageSchema,
});

export const attachmentKeptBodySchema = z.object({ kept: z.boolean() });

export const attachmentErrorResponseSchema = z.object({
  error: z.string(),
  code: z
    .enum([
      'too_large',
      'image_dimension_too_large',
      'magic_mismatch',
      'too_many',
      'total_too_large',
      'media_type_missing',
      'empty',
      'attachment_missing',
      'attachment_conflict',
      'attachment_forbidden',
      'reserved_source',
      'invalid_source',
    ])
    .optional(),
});

export const integrationKeyCreateErrorResponseSchema = z.object({
  error: z.string(),
  code: z.literal('reserved_source').optional(),
});

// 例外の本文は載せない: トークンの値が載りうるため。
export const JOURNAL_WRITE_FAILED_CODE = 'journal_write_failed';
export const JOURNAL_WRITE_FAILED_MESSAGE = '記録（日誌）が書けなかったので、変更していません';
export const journalWriteFailedResponseSchema = z.object({
  error: z.string(),
  code: z.literal(JOURNAL_WRITE_FAILED_CODE),
});

export const healthResponseSchema = z.object({
  ok: z.literal(true),
  pid: z.number().int(),
  // トークンそのものは返さない: `access grant` を実行できる資格になるため、無認証で読める応答に置けない。
  operator: z.boolean(),
  auth: z.object({
    enabled: z.boolean(),
    providers: z.array(z.object({ id: z.string(), label: z.string(), kind: z.string() })),
  }),
});

export const statusResponseSchema = z.object({
  // 接続情報（パスワード等）は含めない。
  storage: z.string(),
  cloneSessionRefusal: z
    .object({
      streak: z.number().int().nonnegative(),
      category: z.string().nullable(),
      since: z.string().nullable(),
      sessionId: z.string().nullable(),
      autoReopen: z.enum(['enabled', 'disabled', 'halted']),
    })
    .optional(),
});

const isoDateTimeSchema = z.string().datetime({ offset: true });

// core の永続化スキーマ（`authAccountSchema`）をそのまま使わない: あちらは保存の形で、外へ出す形とは別物のため。保存側にフィールドが1つ増えた日に宣言ごと広がる。
const accountViewSchema = z.object({
  id: z.string().min(1),
  displayName: z.string().nullable(),
  email: z.string().nullable(),
  createdAt: isoDateTimeSchema,
  lastLoginAt: isoDateTimeSchema.nullable(),
  grantedAt: isoDateTimeSchema.nullable(),
  grantedBy: z.string().nullable(),
});

export const loginStartResponseSchema = z.object({
  requestId: z.string(),
  authorizationUrl: z.string(),
  claimSecret: z.string(),
  expiresAt: z.string(),
});

export const loginClaimResponseSchema = z.union([
  z.object({ status: z.literal('pending') }),
  z.object({
    status: z.literal('ready'),
    token: z.string(),
    account: accountViewSchema,
    granted: z.boolean(),
  }),
]);

export const meResponseSchema = z.union([
  z.object({ kind: z.literal('operator') }),
  z.object({ kind: z.literal('account'), account: accountViewSchema, granted: z.boolean() }),
]);

export const accountWithIdentitiesSchema = accountViewSchema.extend({
  granted: z.boolean(),
  identities: z.array(
    z.object({
      provider: z.string(),
      subject: z.string(),
      email: z.string().nullable(),
      emailVerified: z.boolean(),
      lastLoginAt: z.string(),
    }),
  ),
});

// 1件でも在るときだけ鍵ごと載せる: `{ count: 0 }` や空配列を作ると「読めない行は無い」と読めてしまうため。行の中身は載せない（id と不正な欄名だけ）。
const rowsUnreadableSchema = z.object({
  count: z.number().int().positive(),
  rows: z.array(z.object({ id: z.string(), reason: z.string() })),
});

export const accessListResponseSchema = z.object({
  accounts: z.array(accountWithIdentitiesSchema),
  rowsUnreadable: rowsUnreadableSchema.optional(),
});

export const accessAccountResponseSchema = z.object({ account: accountWithIdentitiesSchema });

// 値（`altk_...`）も sha256 の全体も返さない: 見分けるための先頭12桁だけ。
const integrationKeyViewSchema = z.object({
  id: z.string(),
  name: z.string(),
  source: z.string(),
  fingerprint: z.string(),
  createdAt: isoDateTimeSchema,
  createdBy: z.string(),
  expiresAt: isoDateTimeSchema.nullable(),
  revokedAt: isoDateTimeSchema.nullable(),
  lastUsedAt: isoDateTimeSchema.nullable(),
  limits: z.object({
    maxBodyBytes: z.number().int().positive(),
    ratePerMinute: z.number().int().positive(),
  }),
});

export const integrationKeysListResponseSchema = z.object({
  keys: z.array(integrationKeyViewSchema),
  rowsUnreadable: rowsUnreadableSchema.optional(),
});

// `scopes` のような選べる許可の一覧は無い: 鍵の種類そのものが「固定の1 source で外部イベントを送る」という1つの能力だけを表すため。
export const integrationKeyCreateRequestSchema = z.object({
  // NUL を落としてから空かを見る: ストアが NUL を落として空の名前で残すと読めない行になり、発行した鍵が使えず失効もできない（#4815）
  name: z
    .string()
    .trim()
    .min(1)
    .max(200)
    .refine((value) => stripNul(value).trim().length > 0, '名前が空（NUL と空白だけ）'),
  source: integrationSourceSchema,
  expiresAt: isoDateTimeSchema.optional(),
  maxBodyBytes: z.number().int().positive().max(2_147_483_647).optional(),
  ratePerMinute: z.number().int().positive().max(2_147_483_647).optional(),
});

export const integrationKeyCreateResponseSchema = z.object({
  key: integrationKeyViewSchema,
  // 鍵の値はこの応答でだけ返す: 保存は sha256 だけで、後からは取り出せない。
  value: z.string(),
});

export const integrationKeyResponseSchema = z.object({ key: integrationKeyViewSchema });

// 値も sha256 の全体も返さない: 見分けるための先頭12桁だけ。
const accessTokenViewSchema = z.object({
  id: z.string(),
  accountId: z.string(),
  name: z.string(),
  kind: accessTokenKindSchema,
  origin: accessTokenOriginSchema,
  // 発行した主体（アカウント id か `operator`）。ログインで発行したトークンは null
  issuedBy: z.string().nullable(),
  fingerprint: z.string(),
  createdAt: isoDateTimeSchema,
  expiresAt: isoDateTimeSchema.nullable(),
  lastUsedAt: isoDateTimeSchema.nullable(),
  revokedAt: isoDateTimeSchema.nullable(),
});

export const accessTokensListResponseSchema = z.object({ tokens: z.array(accessTokenViewSchema) });

// `scopes` のような選べる許可の一覧は無い: 種類は `read` と `full` の2つだけ（連携の鍵と同じく配布範囲の境界）。
export const accessTokenCreateRequestSchema = z.object({
  // 断る（落とさない）: NUL を落とすと別の名前になり、孤立サロゲートは pg で U+FFFD に置き換わって別の名前で残る
  name: z
    .string()
    .trim()
    .min(1)
    .max(200)
    .refine((value) => !hasNul(value), 'NUL を含められない')
    .refine(
      (value) => (value as string & { isWellFormed(): boolean }).isWellFormed(),
      '孤立サロゲートを含められない',
    ),
  kind: accessTokenKindSchema.optional(),
  // 省略は 30 日後。無期限は `null` を明示したときだけ
  expiresAt: isoDateTimeSchema.nullable().optional(),
  // operator の資格では必須。アカウントの資格では省略するか自分の id にする
  accountId: z.string().min(1).optional(),
});

export const accessTokenCreateResponseSchema = z.object({
  token: accessTokenViewSchema,
  // トークンの値はこの応答でだけ返す: 保存は sha256 だけで、後からは取り出せない。
  value: z.string(),
});

export const accessTokenResponseSchema = z.object({ token: accessTokenViewSchema });

export const accessTokenAccountQuerySchema = z.object({ accountId: z.string().min(1).optional() });

const conversationSchema = z.object({
  conversationId: z.string(),
  startedAt: z.string(),
  updatedAt: z.string(),
  messages: z.number().int(),
  preview: z.string(),
  unreadCount: z.number().int(),
  readThrough: isoDateTimeSchema.nullable(),
  // いまの最新の発言がアーカイブした時点のものと同じときだけ true（新しい発言が来れば自動で false に戻る）
  archived: z.boolean(),
});

// 既読の記録が読めないときは全件を未読として数える: 知らせ損ねるほうが取り返しがつかないため。
const readStateUnreadableSchema = z.string().optional();

// アーカイブの記録が読めないときは、どれもアーカイブ済みでないとして扱う: 隠しすぎると会話が消えたように見えるため。
const archiveStateUnreadableSchema = z.string().optional();

const conversationArchiveThroughSchema = z.object({
  id: z.string(),
  at: isoDateTimeSchema,
});

export const conversationArchiveResponseSchema = z.object({
  conversationId: z.string(),
  archived: z.literal(true),
  // アーカイブした時点の、その会話の最新の人間との往復の行
  archivedThrough: conversationArchiveThroughSchema,
  archivedAt: isoDateTimeSchema,
});

export const conversationUnarchiveResponseSchema = z.object({
  conversationId: z.string(),
  archived: z.literal(false),
});

export const conversationDeleteResponseSchema = z.object({
  conversationId: z.string(),
  tombstoneId: z.string(),
  deletedAt: z.string(),
  hiddenCount: z.number().int(),
  attachmentsRemoved: z.number().int(),
  tasksRemoved: z.number().int(),
  queuedDropped: z.number().int(),
  approvalsLinked: z.number().int(),
  incomplete: z.array(z.string()),
  remainsIn: z.array(z.string()),
});

export const conversationsResponseSchema = z.object({
  conversations: z.array(conversationSchema),
  scanned: z.number().int(),
  // `GET /conversations/:id` と同じ意味・同じ名前で揃える（`@alteroid/core` の `reachedStart`）。
  reachedStart: z.boolean(),
  hiddenByLimit: z.number().int(),
  // `/approvals` の `nextCursor` と同じ名前・同じ形（無ければ鍵ごと無い）。
  nextCursor: z.string().optional(),
  readStateUnreadable: readStateUnreadableSchema,
  archiveStateUnreadable: archiveStateUnreadableSchema,
});

const conversationMessageSchema = z.object({
  id: z.string(),
  at: z.string(),
  role: z.enum(['inbound', 'outbound']),
  text: z.string(),
  // 走っている・順番待ちの状態は `GET /chat/:id/stream` の `open.pending` が持つので、ここには足さない: 二重の正本を作らない。
  delivery: z.enum(['withdrawn']).optional(),
  supersedes: z.string().optional(),
  supersededBy: z.string().optional(),
  turnFailure: z.enum(['failed', 'held']).optional(),
  turnFailureKind: turnFailureKindSchema.optional(),
  attachments: z.array(attachmentRefSchema).optional(),
  clientMessageId: z.string().optional(),
});

export const conversationDetailResponseSchema = z.object({
  conversationId: z.string(),
  messages: z.array(conversationMessageSchema),
  scanned: z.number().int(),
  // 「無い」と「判定できない」を2値へ潰さない: 潰すと、判定できない場合が黙ってどちらかへ倒れるため。
  reachedStart: z.boolean(),
  supersededCount: z.number().int(),
  readThrough: isoDateTimeSchema.nullable(),
  unreadCount: z.number().int(),
  readStateUnreadable: readStateUnreadableSchema,
  archived: z.boolean(),
  archiveStateUnreadable: archiveStateUnreadableSchema,
});

// `through` は時刻ではなく発言の id: クライアントが時刻を渡せると、まだ見ていない分まで既読にできてしまうため。
export const conversationReadRequestSchema = z.object({
  through: z.string().min(1),
});

export const unreadConversationCountResponseSchema = z.object({
  count: z.number().int(),
  capped: z.boolean(),
  readStateUnreadable: readStateUnreadableSchema,
});

export const conversationReadResponseSchema = z.object({
  conversationId: z.string(),
  readThrough: isoDateTimeSchema.nullable(),
  unreadCount: z.number().int(),
  readStateUnreadable: readStateUnreadableSchema,
});

export const memoryListResponseSchema = z.object({ documents: z.array(memoryDocumentMetaSchema) });
export const memoryReadResponseSchema = z.object({
  document: memoryDocumentSchema,
  version: z.string(),
});
// PUT の応答だけが持つ: GET は読むだけで「作った」の別が無い。
export const memoryWriteResponseSchema = memoryReadResponseSchema.extend({
  created: z
    .boolean()
    .describe(
      '新規に作ったなら true、既存の記憶を置き換えたなら false（slug の打ち間違いに気づく手掛かり）',
    ),
});
export const memoryConflictResponseSchema = z.object({
  error: z.string(),
  current: memoryReadResponseSchema.nullable(),
});
export const memoryDeleteResponseSchema = z.object({
  ok: z.literal(true),
  slug: z.string(),
});

// `apply` / `enforce` に当たる口を作らない: PracticeStore が持つのは「こう書いてある」までで、「こう実行せよ」ではないため。
export const practiceListResponseSchema = z.object({
  practices: z.array(practiceMetaSchema),
  // 1件でも在るときだけ載せる: 空配列を作ると「読めない行は無い」と読めてしまうため。
  unreadable: z.array(unreadablePracticeSchema).optional(),
});
export const practiceReadResponseSchema = z.object({
  practice: practiceSchema,
  version: z.string(),
});
export const practiceWriteResponseSchema = practiceReadResponseSchema.extend({
  created: z
    .boolean()
    .describe('新規に作ったなら true、既存（読めない形の行を含む）を置き換えたなら false'),
});
export const practiceConflictResponseSchema = z.object({
  error: z.string(),
  current: practiceReadResponseSchema.nullable(),
});
export const practiceDeleteResponseSchema = z.object({
  ok: z.literal(true),
  slug: z.string(),
});

export const practiceVersionListResponseSchema = z.object({
  versions: z.array(practiceVersionMetaSchema),
});
export const practiceVersionReadResponseSchema = z.object({ version: practiceVersionSchema });

const journalNextSchema = z.object({ id: z.string(), at: isoDateTimeSchema }).nullable();

export const journalListResponseSchema = z.object({
  entries: z.array(journalEntrySchema),
  next: journalNextSchema,
  // `oldestAt` / `crossesHorizon` は `since` / `until` / `horizon=true` のいずれかを渡した呼びにだけ載る: どれも渡さない既存の呼びの応答を変えないため。
  oldestAt: isoDateTimeSchema.nullable().optional(),
  crossesHorizon: z.boolean().optional(),
  // 窓（`type` と `since`）が保持期間の掃除の消した範囲（`deletedThroughAt` 以前）にかかる区分だけ載る。載らなければ鍵ごと無い。
  // 地平（`oldestAt` / `crossesHorizon`）とは別の欄: あちらは「日誌がそこまで遡れない」、こちらは「器の掃除が消した」
  retention: z
    .array(
      z.object({
        class: journalRetentionClassSchema,
        types: z.array(z.string()).describe('その区分が消す行の種別'),
        days: z.number().int().nonnegative().describe('その区分の保持日数（最新の走行の設定）'),
        deletedThroughAt:
          isoDateTimeSchema.describe('この時刻以前の、その区分の行は保持期間で消した'),
      }),
    )
    .optional(),
});

const retentionCountSchema = z.object({
  count: z.number().int().nonnegative(),
  capped: z.boolean().describe('真なら数え上げの上限で打ち切った（「count 件以上」）'),
});

// `GET /journal/retention`。値を変える口は無い（環境変数だけ。`GET /attachments/limits` と同じ流儀）
export const journalRetentionResponseSchema = z.object({
  config: z.object({
    mode: z.enum(['on', 'dry', 'off']).describe('on は消す・dry は数えるだけ・off は走らせない'),
    days: z.object({
      metrics: z.number().int().nonnegative(),
      system_events: z.number().int().nonnegative(),
      tool_use: z.number().int().nonnegative(),
    }),
    at: z.string().nullable().describe('走り始める時刻（ローカル、HH:MM）。off なら null'),
    maxRows: z.number().int().positive().describe('1回の走行で消す行の上限（全区分の合計）'),
  }),
  classes: z.array(
    z.object({
      class: journalRetentionClassSchema,
      lastRun: z
        .object({
          mode: z.enum(['dry', 'on']),
          at: isoDateTimeSchema,
          skipped: z.boolean().describe('0日（消さない設定）で数えも消しもしなかった'),
          target: retentionCountSchema,
          remaining: retentionCountSchema,
          oldestAt: isoDateTimeSchema.nullable(),
          deleted: z.number().int().nonnegative().describe('その走行で消した件数（dry は 0）'),
          complete: z.boolean(),
          stoppedBy: z.enum(['max_rows', 'time_budget']).nullable(),
          error: z.string().nullable(),
        })
        .nullable()
        .describe('最後の走行が無い、またはその行にこの区分が無ければ null'),
      deletedThroughAt: isoDateTimeSchema
        .nullable()
        .describe(
          'on で消した最も新しい時刻。この時刻以前の対象は消した。1行も消していなければ null',
        ),
    }),
  ),
  lastRunAt: isoDateTimeSchema.nullable(),
  nextRunAt: isoDateTimeSchema.nullable().describe('次に走る見込み。off なら null'),
  truncated: z
    .boolean()
    .describe('走査の上限に当たった（古い走行の deletedThroughAt を見落としているかもしれない）'),
});

// 再定義せず union から取り出す: 手で書き直すと、schema.ts に日報の項目が増えたときここだけ古いままになるため。
function journalVariant(type: JournalEntry['type']) {
  const found = journalEntrySchema.options.find((option) => option.shape.type.value === type);
  if (found === undefined) {
    throw new Error(`journal エントリ種別 "${type}" が見つからない（schema.ts の変更を確認）`);
  }
  return found;
}

const dailyReportEntrySchema = journalVariant('daily_report');

export const reportsResponseSchema = z.object({ reports: z.array(dailyReportEntrySchema) });

// `updatedAt` は core の `approvalUpdatedAt` で導く: 受け手に `answeredAt ?? createdAt` を書き直させないため。
export const approvalsResponseSchema = z.object({
  approvals: z.array(pendingApprovalSchema.extend({ updatedAt: isoDateTimeSchema })),
  // 1件でも在るときだけ載せる: 空配列を作ると「読めない行は無い」と読めてしまうため。
  unreadable: z.array(unreadableApprovalSchema).optional(),
  // `total` / `nextCursor` は `order` / `limit` / `cursor` のいずれかを渡したときだけ載る（既定の呼びでは鍵ごと無い）: 既存の呼び手（画面・CLI）の応答を変えないため。
  total: z.number().int().optional(),
  nextCursor: z.string().optional(),
});

export const approvalsAnsweredDatesResponseSchema = z.object({
  dates: z.array(z.object({ date: z.string(), count: z.number().int().positive() })),
});

export const approvalByIdResponseSchema = z.object({
  approval: pendingApprovalSchema.extend({ updatedAt: isoDateTimeSchema }),
  settledOn: z.string().nullable(),
});

export const approvalsAnswerResponseSchema = z.object({
  results: z.array(z.object({ id: z.string(), ok: z.boolean(), error: z.string().optional() })),
});

export const approvalTraceResponseSchema = z.object({
  approval: pendingApprovalSchema,
  state: z.enum(APPROVAL_TRACE_STATES),
  questionEntry: journalEntrySchema.nullable(),
  answerEntry: journalEntrySchema.nullable(),
  turnStarts: z.array(journalEntrySchema),
  actions: z.array(journalEntrySchema),
  actionsOmitted: z.number().int().nonnegative(),
  unstampedInTurn: z.number().int().nonnegative(),
  scanned: z.number().int().nonnegative(),
  truncated: z.boolean(),
  // `state` が `tool_use_pruned` のとき、保持期間の掃除が道具の記録を消した範囲の終わり。それ以外は `null`
  toolUsePrunedThroughAt: isoDateTimeSchema.nullable().optional(),
});

export const okResponseSchema = z.object({ ok: z.literal(true) });

export const scheduleCreateResponseSchema = z.object({
  ok: z.literal(true),
  replaced: z
    .boolean()
    .describe(
      '既に在った kind を置き換えたとき true、新しく作ったとき false。置き換えたときは旧本文・旧周期が日誌（decision）に残っている。',
    ),
});

export const clientMessageLookupResponseSchema = z.object({ conversationId: z.string() });

// 他の会話の id・本文・clientMessageId・task の題を載せる欄を作らない: この応答は種類（`kinds`）と件数（`ahead`）しか他の会話について言わない。
export const chatQueueStatusResponseSchema = z.object({
  conversationId: z.string(),
  pending: z
    .array(
      z.object({
        clientMessageId: z.string(),
        state: z.enum(['running', 'starting', 'held', 'queued']),
        ahead: z
          .number()
          .int()
          .min(0)
          .optional()
          .describe(
            '`state` が `queued` のときだけ。受信箱の待ち行列で、この発言より前に並んでいる合図の数（他の会話・内部の合図を含む）。0 なら次の番。',
          ),
      }),
    )
    .describe('`GET /chat/:conversationId/stream` の `open.pending` と同じ集合・同じ並び。'),
  current: z
    .object({
      kinds: z
        .array(z.enum(INBOX_EVENT_TYPE_ORDER))
        .describe('いま処理している束の合図の種類（初出順・重複なし）。'),
      ownConversation: z.boolean().describe('束にこの会話の合図（発言・回答）が含まれるか。'),
      startedAt: z
        .string()
        .describe('受信箱から取り出した時刻（ISO 8601）。モデルへ渡った時刻ではない。'),
    })
    .nullable()
    .describe('いまクローンが処理している物。無ければ `null`。'),
});

// `conversationId` と `clientMessageId` は2つとも省くか、2つとも渡す（片方だけは 400）。
export const cloneInterruptRequestSchema = z.object({
  conversationId: z.string().min(1).optional(),
  clientMessageId: clientMessageIdSchema.optional(),
});

export const cloneInterruptResponseSchema = z.object({
  outcome: z.enum(['interrupted', 'withdrawn', 'not_target', 'starting', 'idle', 'unsupported']),
});

export const cloneSessionReopenRequestSchema = z.object({
  confirm: z.literal(true),
  distill: z.boolean().optional(),
  reason: z.string().trim().min(1).max(500).optional(),
});

export const cloneSessionReopenResponseSchema = z.object({
  outcome: z.enum(['now', 'deferred', 'unsupported']),
  previousSessionId: z.string().nullable().optional(),
  runningManagers: z.number().int().nonnegative().optional(),
});

export const permissionGrantsResponseSchema = z.object({
  grants: z.array(permissionGrantSchema),
  rowsUnreadable: rowsUnreadableSchema.optional(),
});

export const unreadableRowsRemoveRequestSchema = z.object({
  ids: z.array(z.string().min(1)).min(1),
});

export const unreadableRowsRemoveResponseSchema = z.object({
  removedIds: z.array(z.string()),
  count: z.number().int().positive(),
});

export const eventAcceptedResponseSchema = z.object({ ok: z.literal(true), id: z.string() });

// `POST /events` だけが目印を受ける: 受けない口（`POST /events/:source` など）の応答に `duplicate` を載せない
export const eventPostAcceptedResponseSchema = eventAcceptedResponseSchema.extend({
  // 同じ目印（`idempotencyKey`）の出来事を既に受けていて、今回は積まなかったときだけ付く
  duplicate: z.literal(true).optional(),
});

export const scheduleStatusSchema = z.object({
  kind: z.string(),
  description: z.string(),
  nextAt: z.string(),
  // `request` / `spec` / `createdAt` は仕込まれたものだけが持つ: 既定の日報・発意はコードに書かれた既定で、「分からない」ではなく「無い」のため（`unknown` を入れない）。
  request: z.string().optional(),
  spec: scheduleSpecSchema.optional(),
  createdAt: z.string().optional(),
  updatedAt: z.string().optional(),
  lastRunAt: z.string().optional(),
});

// 既定の定期ジョブの名前での 409（`{ error }` だけ）とは、`current` の鍵の有無で見分ける。
export const scheduleConflictResponseSchema = z.object({
  error: z.string(),
  current: scheduledRequestSchema.nullable(),
});

// `DELETE /schedule/{kind}` の本文。`ifMatch` は一覧で見た `updatedAt`。省けば比べない（`{}` を送る今までの呼び手もそのまま通る）
export const scheduleRemoveRequestSchema = z.object({
  ifMatch: z.string().min(1).optional(),
});

export const scheduleListResponseSchema = z.object({
  entries: z.array(scheduleStatusSchema),
  // 1件でも在るときだけ載せる: 空配列を作ると「読めない行は無い」と読めてしまうため。
  unreadable: z.array(unreadableScheduleSchema).optional(),
});

// 位置は行の欄ではなく並び（`entries` の順序）で表す: 数値の優先度を外へ出すと、器が順序を数値で決めているように読める。
// 窓を持たない: 足すのは必要が出てからでよい。
// 導出値は `waitingCounterpart` だけ（`waiting` の行にだけ付く。`taskSchema`＝保存の型には足さない: 行を書き直すたびに古くなる値で、読むたびに計算する）。
// 判定は core の `judgeWaitingCounterpart` の1か所で、API・CLI・画面・クローンの道具が同じものを使う（各口で書き直さない）
export const waitingCounterpartSchema = z.enum(WAITING_COUNTERPARTS);
export const taskListEntrySchema = taskSchema.extend({
  waitingCounterpart: waitingCounterpartSchema.optional(),
});

export const taskListResponseSchema = z.object({
  entries: z.array(taskListEntrySchema),
  // 窓では切らない: 読めない行は「無い」でも「終わった」でもない第3の状態
  unreadable: z.array(unreadableTaskSchema),
});

// 1件を全文で読む口（`GET /tasks/{id}`）。一覧と同じ形の行を `entry` に入れる（本文は一覧も切らない）
export const taskDetailResponseSchema = z.object({ entry: taskSchema });

// 返さないと閉じられない: 閉じる・動かす口は id を取るので、返さないと人間は積めるが自分で閉じられない片道の口になる
export const taskAddedResponseSchema = z.object({ ok: z.literal(true), id: z.string() });

// `current` は読んだ後に変わった行。`ifMatch` の版は `editedAt ?? createdAt`
export const taskConflictResponseSchema = z.object({ error: z.string(), current: taskSchema });

const managerWaitingSchema = z.object({
  requestId: z.string(),
  summary: z.string(),
  kind: waitingKindSchema,
  askedAt: isoDateTimeSchema,
});

const managerDenialSchema = z.object({
  tool: z.string(),
  // `.int()` だけでは `minimum: -9007199254740991` を吐き、負でもありうると宣言してしまう。
  count: z.number().int().nonnegative(),
  // `.optional()` は「層が取れなかった」という第3の状態のために使う: 既定値（'manager' 等）を持たせない。
  actor: z.enum(['manager', 'worker']).optional(),
  lastAt: z.string().optional(),
  // `reasonType` / `reason` / `message` / `inputHead` は意図して宣言しない: `.parse()` が落とし、人間向けの HTTP・CLI・Web へ露出を広げないため（クローン向けの `manager_list` / `manager_report` にだけ出す）。
});

// 指定（設定・runner の環境変数・委譲ごとの指定）と SDK が報告した実際の id、食い違い。作業者の実際の id は取れない（`reportedNote` に理由）
const layerModelStatusSchema = z.object({
  requested: z.string().optional(),
  // 作業者の層だけ。人間がどこにも置いていない（マネージャーのモデルを継ぐ）。`requested` が無いのは名乗りを受けていないからではない
  inheritsManager: z.literal(true).optional(),
  origin: z.enum(['setting', 'runner', 'delegation']),
  reported: z.string().optional(),
  reportedNote: z.string().optional(),
  mismatch: z.boolean(),
});
const managerModelStatusSchema = z.object({
  manager: layerModelStatusSchema,
  worker: layerModelStatusSchema,
});

export const managerSummarySchema = z.object({
  managerId: z.string(),
  status: jobStatusSchema,
  // `live: false` を「送っても届かない」と読み替えない: 器が黙った側でも `ManagerPool.send()` が届いた実測がある。逆に「送れば届く」でもない。
  live: z.boolean(),
  runnerLostSince: z.string().optional(),
  sessionMissingSince: z.string().optional(),
  // `resume-failed` と `unlisted` は1つに畳まない: 読み手の次の一手が違うため。
  sessionMissingKind: z.enum(['resume-failed', 'unlisted']).optional(),
  shutdownObservationArrivedAfterSwap: z.boolean().optional(),
  turnEndedAt: z.string().optional(),
  turnEndReason: z.string().optional(),
  turnEndTail: z.string().optional(),
  toolUseStallAt: z.string().optional(),
  toolUseStallPending: z
    .array(z.object({ id: z.string(), name: z.string().optional() }))
    .optional(),
  cwd: z.string(),
  cwdConfirmed: z.literal(true).optional(),
  requestedCwd: z.string().optional(),
  request: z.string(),
  // 一覧（`GET /managers`）で `request` を先頭に切ったときだけ付く（#5089）。全文は `GET /managers/{id}`
  requestTruncated: z.literal(true).optional(),
  startedAt: z.string(),
  updatedAt: z.string(),
  doneSince: jobSchema.shape.doneSince,
  sessionId: z.string().optional(),
  lastReport: z.string().optional(),
  // 一覧で `lastReport` を先頭に切ったときだけ付く（#5089）
  lastReportTruncated: z.literal(true).optional(),
  lastReportAt: z.string().optional(),
  // `jobSchema` の枝は書き直さず借りる（以下の `jobSchema.shape.*` も同じ）: 欄が片方だけ増えた日に spec が黙って古びるため。
  lastReportStatus: jobSchema.shape.lastReportStatus,
  // 失敗した回だけ載る（`optional`）: 空の値を載せると「失敗していない」と「この器では見ていない」が同じ形になる。`status` は置き換えない（支出上限に当たった回もセッションは生きており `done` のまま）。
  lastFailure: jobSchema.shape.lastFailure,
  lastUnreported: jobSchema.shape.lastUnreported,
  lastFoldedTurn: jobSchema.shape.lastFoldedTurn,
  lastSystemError: jobSchema.shape.lastSystemError,
  lastCgroupEvents: jobSchema.shape.lastCgroupEvents,
  lastExitCause: jobSchema.shape.lastExitCause,
  exitCauseStreak: jobSchema.shape.exitCauseStreak,
  usageStoppedAt: jobSchema.shape.usageStoppedAt,
  supersededBy: jobSchema.shape.supersededBy,
  supersedes: jobSchema.shape.supersedes,
  runnerVanished: z.literal(true).optional(),
  // 一覧と1件の読みのときだけ算出して載る（台帳には残らない）。#6883
  silentTurn: z
    .object({ since: isoDateTimeSchema, basis: z.enum(['activity', 'observing-since']) })
    .optional(),
  runnerListedAt: isoDateTimeSchema.optional(),
  runnerId: z.string().optional(),
  workspace: workspaceLocatorSchema.optional(),
  // 引き取ってよいかの判定は載せない: 答えは時刻で変わり、応答に焼くと読んだ瞬間から古びるため。
  lease: jobSchema.shape.lease,
  // 握り潰しが在るときだけ載る（`optional`）: 常に載せると「待っていない」と「この器では観測していない」が同じ形になる。`status` は `done` のままで置き換えない。
  awaitingBackground: z
    .object({
      tasks: z.number(),
      withheldReports: z.number(),
      breakdown: z.string(),
      since: z.string(),
    })
    .optional(),
  tokenGeneration: z.number().int().nonnegative().optional(),
  activeTokenGeneration: z.number().int().nonnegative().optional(),
  // セッションを起こしたときの鍵の id（値ではない。#6646）。分からないときは欄ごと無い（現役で埋めない）
  tokenId: z.string().optional(),
  // `tokenGeneration` が定義されているときは欄ごと消える（CLI がこの不変条件に依存する）。
  tokenGenerationUnknownReason: z
    .enum(['pool-not-wired', 'not-yet-observed', 'reattached-across-restart'])
    .optional(),
  liveBackgroundTasks: z.number().int().nonnegative().optional(),
  // CLI の木の外へ切り離された生きたプロセスの本数（#6886）。分からないとき（未聴取・古い runner・走査しない構成）は載らない（0 ではない）。
  detachedProcesses: z.number().int().nonnegative().optional(),
  // この委譲の木が器の pids に占めるスレッド数とプロセス数（#6905）。分からないとき（未聴取・古い runner・走査しない構成）は載らない（0/0 ではない）。
  treeTasks: z
    .object({ threads: z.number().int().nonnegative(), processes: z.number().int().nonnegative() })
    .optional(),
  // 担当の答え（`peer_approve`）を待っている peer の確認の本数と最古の待ち始め（#4886）。待っているものが無いとき・分からないときは載らない。
  pendingPeerApprovals: z
    .object({ count: z.number().int().positive(), oldestSince: z.string() })
    .optional(),
  // 名乗らない古い runner の委譲には載らない（`undefined` は「分からない」）。空配列は「越えている相手は居ない」。
  classifierDenials: z
    .array(
      z.object({
        actor: z.string(),
        consecutive: z.number().int().nonnegative(),
        total: z.number().int().nonnegative(),
        firstReason: z.string().optional(),
      }),
    )
    .optional(),
  // `jobSchema` の枝を借りない: 台帳（`Job`）には無い、プロセス内の `#resetTimeSkewMatches` を材料にした計算値のため。
  resetTimeSkewMatch: z.enum(['active', 'stale']).optional(),
  lastUnpushedWorkObservation: jobSchema.shape.lastUnpushedWorkObservation,
  lastRescue: jobSchema.shape.lastRescue,
  // パスは載せない（`ManagerSummary.rescueStash` の doc）: 台帳の `rescueStash` の枝は借りない。
  rescueStash: z
    .object({
      count: z.number().int().positive(),
      totalBytes: z.number().int().nonnegative(),
      latestAt: z.string(),
    })
    .optional(),
  externalOutputs: jobSchema.shape.externalOutputs,
  // 本文は載せない（`ManagerSummary.heldMessages` の doc）: 台帳の `heldMessages` の枝は借りない。
  heldMessages: z
    .object({ count: z.number().int().positive(), oldestHeldAt: z.string() })
    .optional(),
  waiting: z.array(managerWaitingSchema),
  // 拒否を観測したときだけ載せる: 常に `[]` を載せると「数えていない」と「0件だった」が同じ形になる。
  denials: z.array(managerDenialSchema).optional(),
  // 既定の帯（`opus`）で埋めない: 欄が無いことは「不明」のため。
  managerModel: z.string().optional(),
  workerModel: z.string().optional(),
  // 設定を置いた・委譲ごとに指定した委譲だけ載る: 指定した値と置いた時刻（再開はこの値で起こす）。`managerOrigin: delegation` は委譲ごとの指定
  modelPlacement: modelPlacementSchema.optional(),
  modelStatus: managerModelStatusSchema.optional(),
});

export const managersListResponseSchema = z.object({
  managers: z.array(managerSummarySchema),
  // 1件でも在るときだけ載せる: 空配列を作ると「読めない行は無い」と読めてしまうため。行の状態が取れないので、`status` の絞り・`limit`・錨の窓では切らず常に全件を返す。
  unreadable: z.array(unreadableJobSchema).optional(),
});

export const managerDetailResponseSchema = z.object({ manager: managerSummarySchema });

// `managerSummarySchema` を再利用しない: あちらは `ManagerSummary` を丸ごと写す形で、ここに要るのは判定に使った3フィールドだけのため。
const unrecordedManagerSchema = z.object({
  managerId: z.string(),
  status: jobStatusSchema,
  startedAt: z.string(),
});

// HTTP の口（`app.ts` と族のファイル。`GET /usage` は `app-routes-journal.ts`）では組まない: HTTP の口とこのファイルは循環 import で、その最上位で `unrecordedManagerSchema` を使って `.extend()` すると評価順次第で未定義のまま `z.array()` へ渡り、zod が例外を投げることがあるため。
export const usageResponseSchema = usageAggregateSchema.extend({
  breakdown: usageBreakdownSchema,
  // `bySite` に peer があるときだけ載せ、無ければ鍵ごと無い: peer を使っていない器の応答を変えないため。peer の行の入力とキャッシュ書きの読み方（Claude の行と足して比べない）。
  peerNotice: z.string().optional(),
  // 台帳と足さない: こちらは claude.ai 側が言っている値で、台帳は自分で数えた推定値のため。
  account: accountUsageStateSchema,
  // `from` / `to` などの絞り込みに影響されない（全期間を突き合わせる）: 変わると、照会範囲の外の委譲が「記録が無い」に化けるため。
  unrecordedManagers: z.array(unrecordedManagerSchema),
  today: usageDateSchema,
  // 台帳の `date`（と `today`）を切る TZ の IANA 名。日誌の `at` と窓は UTC なので、並べるときはどちらかにそろえる。
  // optional にせず null: 取れないこと（Intl が解決できない TZ 設定）を欄の不在や `UTC` の既定値と読み違えさせないため。
  ledgerTimeZone: z.string().nullable(),
});

export const managerActionResponseSchema = z.object({
  // `session_missing` を 404 にしない: 委譲は台帳に在り、`sessionId` が残っていれば resume で入り直せるため。404 は「そんなものは無い」としてしか読まれない。
  outcome: z.enum([
    'answered',
    'delivered',
    'stopped',
    'not_stopped',
    'session_missing',
    'declined',
    'held',
    'unknown',
  ]),
  detail: z.string(),
});

// `unknown` と `unheard` を1つに畳まない: 前者は runner の設定、後者はネットワーク・登録を疑う材料で、対処が違う。`state` からも導出できない（`lost` でも直前に聞いた版が残りうる）。
const runnerRevisionKnownSchema = z.object({
  status: z.literal('known'),
  commit: z.string(),
  short: z.string(),
  source: z.enum(['build', 'workspace', 'env', 'platform']),
});
const runnerRevisionUnknownSchema = z.object({ status: z.literal('unknown') });
const runnerRevisionStatusSchema = z.discriminatedUnion('status', [
  runnerRevisionKnownSchema,
  runnerRevisionUnknownSchema,
  z.object({ status: z.literal('unheard') }),
]);

const daemonRevisionSchema = z.discriminatedUnion('status', [
  runnerRevisionKnownSchema,
  runnerRevisionUnknownSchema,
]);

// 「空」と「聞けなかった」を分ける。`state` から導出しない: `RunnerRegistry#list()` が並べる状態という実装の都合に依存するため。`RunnerRevisionStatus` の語は借りない（`unknown` の主語が違う）。
const runnerProbeSchema = z.discriminatedUnion('status', [
  z.object({ status: z.literal('asked') }),
  z.object({ status: z.literal('unheard') }),
  // 理由は1行に畳む: 例外は失敗した呼び出しのパラメータを添えてくることがあるため。
  z.object({ status: z.literal('failed'), error: z.string() }),
]);

const runnerPushOutcomeSchema = z.object({
  status: z.enum(['ok', 'failed']),
  at: z.string(),
  error: z.string().optional(),
});

const runnerPushHealthSchema = z.object({
  profile: runnerPushOutcomeSchema.optional(),
  credentials: runnerPushOutcomeSchema.optional(),
  agentToken: runnerPushOutcomeSchema.optional(),
  mcpServers: runnerPushOutcomeSchema.optional(),
  plugins: runnerPushOutcomeSchema.optional(),
  permissionRules: runnerPushOutcomeSchema.optional(),
});

// `errors: null` は「init がこの欄を省いた」であって、読み込みの成功の断定ではない。
const agentPluginLoadSchema = z.object({
  plugins: z.array(z.object({ name: z.string(), version: z.string().optional() })),
  errors: z
    .array(
      z.object({
        plugin: z.string(),
        type: z.string(),
        message: z.string(),
        path: z.string().optional(),
      }),
    )
    .nullable(),
  errorsOmitted: z.number().int().positive().optional(),
});

const clonePluginLoadObservationSchema = z.object({
  at: z.string(),
  pluginLoad: agentPluginLoadSchema,
});

const runnerPluginLoadObservationSchema = clonePluginLoadObservationSchema.extend({
  managerId: z.string(),
});

// `unknown` を「頼めない」と読まない: 名乗らない旧い runner・名乗りをまだ受けていない器のため。
const runnerManagerPeersSchema = z.discriminatedUnion('status', [
  z.object({
    status: z.literal('named'),
    peers: z.array(
      z.object({
        provider: z.string(),
        models: z.array(z.string()).optional(),
      }),
    ),
    closed: z.array(z.object({ provider: z.string(), reason: z.string() })).optional(),
  }),
  z.object({ status: z.literal('unknown') }),
]);

const runnerSummarySchema = z.object({
  // `runnerId` ではなく label が名簿の鍵: `runnerId` は繋がるまで分からず、まだ開けていない1台は label でしか指せないため。
  label: z.string(),
  // `lost` と `unreachable` は別物: 前者は開けていた宛先が黙った（走っていた仕事ごと黙った可能性がある）、後者はまだ開けていない宛先。
  state: runnerLivenessSchema,
  since: z.string(),
  // 原因を見るための窓であって、値は載せない。
  error: z.string().optional(),
  runnerId: z.string().optional(),
  workspacePath: z.string().optional(),
  // `onSwap` の知らせとは別の口: あちらは遷移で、ここは状態。知らせを見落とした後・デーモンの再起動後に、引き取りの判定が正しいかを検算する口が他に無い。名乗らない runner では返らず、無いことを「入れ替わっていない」と読まないこと。
  instanceId: z.string().optional(),
  instanceSince: z.string().optional(),
  // 空であることだけを見ない: 叩けなかったときも空になるので、「鍵が配られていない」と読んでよいのは `credentialsProbe.status === 'asked'` のときだけ。
  credentials: z.array(runnerCredentialFingerprintSchema),
  credentialsProbe: runnerProbeSchema,
  profile: runnerProfileFingerprintSchema.optional(),
  profileProbe: runnerProbeSchema,
  revision: runnerRevisionStatusSchema,
  pushHealth: runnerPushHealthSchema.optional(),
  managerPeers: runnerManagerPeersSchema,
  pluginLoad: runnerPluginLoadObservationSchema.optional(),
});

export const runnersListResponseSchema = z.object({
  runners: z.array(runnerSummarySchema),
  clonePluginLoad: clonePluginLoadObservationSchema.optional(),
  // runner の版と1回の読みで比較できるよう同じ応答の外側へ並べる: 別々の場所に出すと突き合わせ忘れがそのまま見逃しになるため。
  daemonRevision: daemonRevisionSchema,
});

// 「分からない」を表す値（`unknown`）を持つ: 配線されていない・聞きに行けない軸に `ok` / `idle` を作ると「確かめた」と読めるため。
// 鍵の身元（値は載せない。#6646）。`label` はプールの行から引く。行が消えていれば id だけ
const topologyTokenSchema = z.object({ tokenId: z.string(), label: z.string().optional() });

const topologyCloneSchema = z.object({
  state: z.enum(['idle', 'busy', 'usage_blocked', 'unknown']),
  turn: z
    .object({ conversationId: z.string().optional(), kind: z.enum(['normal', 'distill']) })
    .optional(),
  model: z.string().optional(),
  // 欄が無いのは「分からない」。現役で埋めない
  token: topologyTokenSchema.optional(),
});

const topologyStorageSchema = z.object({
  // 接続情報は載せない。
  label: z.string().optional(),
  state: z.enum(['ok', 'unreachable', 'unknown']),
  checkedAt: isoDateTimeSchema.optional(),
  // エラーの種別だけ載せる: 接続先・認証情報を含めないため。
  error: z.string().optional(),
});

const topologyWorkerSchema = z.object({
  agentType: z.string(),
  peer: z.object({ provider: z.string() }).optional(),
  model: z.string().optional(),
  lastTool: z.string().optional(),
  lastToolAt: isoDateTimeSchema.optional(),
  // 欄が無いことは「観測していない」であって「実行中でない」ではない。
  runningTool: z.object({ tool: z.string(), startedAt: isoDateTimeSchema }).optional(),
});

const topologyWaitingSchema = z.object({
  requestId: z.string(),
  kind: waitingKindSchema,
  summary: z.string(),
  askedAt: isoDateTimeSchema,
});

const topologyManagerSchema = z.object({
  managerId: z.string(),
  status: jobStatusSchema,
  live: z.boolean(),
  runnerId: z.string().optional(),
  runnerListedAt: isoDateTimeSchema.optional(),
  usageStoppedAt: jobSchema.shape.usageStoppedAt,
  managerModel: z.string().optional(),
  workerModel: z.string().optional(),
  modelStatus: managerModelStatusSchema.optional(),
  request: z.string(),
  // セッションを起こしたときの鍵（`ManagerSummary.tokenId`）。欄が無いのは「分からない」
  token: topologyTokenSchema.optional(),
  startedAt: isoDateTimeSchema,
  updatedAt: isoDateTimeSchema,
  lastReportAt: isoDateTimeSchema.optional(),
  waiting: z.array(topologyWaitingSchema),
  waitingOmitted: z.number().int().nonnegative().optional(),
  // `status` は `done` のままなので、これが無いと地図は「仕事なし」と「完了待ち」を言い分けられない。
  awaitingBackground: z
    .object({
      tasks: z.number(),
      withheldReports: z.number(),
      breakdown: z.string(),
      since: z.string(),
    })
    .optional(),
  workers: z.array(topologyWorkerSchema),
});

const topologyExternalSchema = z.object({
  // 連携の鍵の id（鍵の値ではない）。
  keyId: z.string(),
  name: z.string(),
  source: z.string(),
  // クローンが処理した時刻ではなく、デーモンが受信箱へ積んだ時刻。
  lastAt: isoDateTimeSchema,
});

const topologyLinkSchema = z.object({
  // 知らない key は読み手が無視する（版ずれ）。
  key: z.string(),
  lastDownAt: isoDateTimeSchema.optional(),
  lastUpAt: isoDateTimeSchema.optional(),
  lastActivityAt: isoDateTimeSchema.optional(),
});

export const topologyResponseSchema = z.object({
  observedAt: isoDateTimeSchema,
  clone: topologyCloneSchema,
  storage: topologyStorageSchema,
  runners: z.array(
    z.object({
      label: z.string(),
      runnerId: z.string().optional(),
      state: runnerLivenessSchema,
      since: isoDateTimeSchema,
    }),
  ),
  managers: z.array(topologyManagerSchema),
  managersOmitted: z.number().int().nonnegative().optional(),
  // `hideIdleAfterMs` を渡した呼びで、1本でも落としたときだけ載る（予算より前に落とした本数）。0 なら欄ごと無い。
  managersHidden: z
    .number()
    .int()
    .positive()
    .optional()
    .describe(
      '`hideIdleAfterMs` を渡したときに、手が空いてその時間たったために `managers` から外した委譲の本数。予算で省いた分（`managersOmitted`）とは別。0 なら欄ごと無い。',
    ),
  // `managers` が空でも「走っているマネージャーは居ない」とは限らない: 壊れた行は `managers` に数えられないため、第3の状態として別に言う。
  unreadable: z.array(unreadableJobSchema).optional(),
  // 1件でも在るときだけ載せる: 欄が無いことは「呼ばれていない」ではなく「観測していない」でありうる。
  externals: z.array(topologyExternalSchema).optional(),
  externalsOmitted: z.number().int().positive().optional(),
  links: z.array(topologyLinkSchema),
});

export const runnersVacateCommandSchema = z.object({
  runnerId: z.string(),
});

// HTTP の状態は握手を飛ばした回も 200 のまま: 「空けると立てた」こと自体は成功しているため。飛ばしたのは載っている委譲への確かめた停止の握手だけで、貸し出しは返していない。
export const runnersVacateResponseSchema = z.object({
  ok: z.literal(true),
  handshakeSkipped: z
    .object({
      reason: z.enum(['runner_unreadable', 'jobs_unreadable']),
      message: z.string(),
      retry: z.literal(true),
    })
    .optional(),
});

// `credentialScopeSchema` と同じ3値。宣言の順の都合で別に持つ（あちらはこの下で定義される）。
const profileScopeSchema = z.enum(['all', 'app', 'runner']);

const profileComposedFingerprintSchema = z.object({
  sha256: z.string().optional(),
  bytes: z.number().optional(),
});

// 本文を返す: 人間が自分で書いたものを読み直せないと typo ひとつ直せないため。
const profileEntrySchema = z.object({
  name: z.string(),
  script: z.string(),
  scope: profileScopeSchema,
  updatedAt: z.string(),
  sha256: z.string(),
  bytes: z.number(),
  // 行の版（本文と撒く先から作る）。`PUT` / `DELETE /profile/{name}` の `ifMatch` へそのまま渡す。
  version: z.string(),
});

// 本文は載せない: 値は送った本人が持っており、応答に載せる理由が無い口で鍵を往復させないため。
const profileEntrySummarySchema = profileEntrySchema.omit({ script: true });

// 本文を返す口は実行環境の持ち主だけが通る（`/access` とは資格が違う）: 鍵をまるごと運ぶ口のため。
export const profileResponseSchema = z.object({
  entries: z.array(profileEntrySchema),
  clone: profileComposedFingerprintSchema,
  runner: profileComposedFingerprintSchema,
});

// 理由を本文で返す: シェルの構文エラーは行番号込みでしか直せないため。
export const profileErrorResponseSchema = z.object({
  error: z.string(),
  detail: z.string(),
});

// 知らない欄は断る（#4840）: `ifMatch` の綴り違いが黙って捨てられると、比べずに上書きする（`/mcp-servers` と同じ）
export const profileEntryUpdateRequestSchema = z.strictObject({
  script: z.string().refine((value) => value.trim().length > 0),
  scope: profileScopeSchema.optional(),
  // 読んだときの行の版（`GET /profile` の各行の `version`）。`null` は「行が無いときだけ作る」。省けば今までどおり比べない
  ifMatch: z.string().min(1).nullable().optional(),
});

// 版が食い違ったときの 409 の本文。`current` はいまの行（本文は載せない。無ければ `null`）
export const profileConflictResponseSchema = z.object({
  error: z.string(),
  detail: z.string(),
  current: profileEntrySummarySchema.nullable(),
});

// `DELETE /profile/{name}` のクエリ。`ifMatch` は読んだときの行の版（`GET /profile` の各行の `version`）。省けば比べない
export const profileEntryDeleteQuery = z.object({
  ifMatch: z.string().min(1).optional(),
});

export const profileUpdateResponseSchema = z.object({
  updatedAt: z.string(),
  entries: z.array(profileEntrySummarySchema),
  composed: z.object({
    clone: profileComposedFingerprintSchema,
    runner: profileComposedFingerprintSchema,
  }),
  clone: z.object({
    ok: z.boolean(),
    error: z.string().optional(),
    output: z.string().optional(),
    names: z.array(z.string()).optional(),
  }),
  runners: z.array(
    z.object({
      runnerId: z.string(),
      ok: z.boolean(),
      error: z.string().optional(),
      output: z.string().optional(),
      names: z.array(z.string()).optional(),
      profile: runnerProfileFingerprintSchema.optional(),
    }),
  ),
  // runner の一覧を読めず、配布を確かめられなかったときだけ載る（伏せた理由）。差し替え自体は効いている
  runnersUnconfirmed: z.string().optional(),
});

// 値を返す: 人間が自分で書いたものを読み直せないと typo ひとつ直せないため。`env` / `headers` に鍵が入りうるので、口は持ち主だけに絞ってある。
export const mcpServersResponseSchema = z.object({
  mcpServers: mcpServersSchema,
  updatedAt: z.string().optional(),
  version: z.string(),
});

// 未知の欄は拒む: 捨てると綴りを間違えた欄が「保存できたのに効かない」になるため。
export const mcpServersUpdateRequestSchema = z.strictObject({
  mcpServers: mcpServersSchema,
  ifMatch: z.string().optional(),
});

// `current` は `GET /mcp-servers` と同じ形（鍵の有無で他の 409 と見分ける）。
export const mcpServersConflictResponseSchema = z.object({
  error: z.string(),
  current: mcpServersResponseSchema,
});

// 名前だけを返す: 値は送った本人が持っており、応答に載せる理由が無い口で鍵を往復させないため。
export const mcpServersUpdateResponseSchema = z.object({
  names: z.array(z.string()),
  updatedAt: z.string(),
  version: z.string(),
  sha256: z.string().optional(),
  appliesFrom: z.string(),
  runners: z.array(
    z.object({
      runnerId: z.string(),
      ok: z.boolean(),
      mcpServers: runnerMcpServersFingerprintSchema.optional(),
      error: z.string().optional(),
    }),
  ),
});

// 定義は core（plugin-source-input.ts）。web の送る前の検査も同じものを使う。`app-routes-plugins.ts` が openapi.ts から取るので、ここから出す
export { pluginPreviewRequestSchema };

const pluginSourceViewSchema = z.object({
  kind: z.enum(['url', 'marketplace']),
  url: z.string(),
  path: z.string().optional(),
  sha: z.string(),
  version: z.string().optional(),
  marketplace: z.string().optional(),
  plugin: z.string().optional(),
});

const pluginPathReasonSchema = z.object({ path: z.string(), reason: z.string() });
const pluginPresenceSchema = z.object({ present: z.boolean(), paths: z.array(z.string()) });

const pluginPreviewSummarySchema = z.object({
  name: z.string(),
  description: z.string().optional(),
  source: pluginSourceViewSchema,
  sha: z.string(),
  fileCount: z.number().int(),
  totalBytes: z.number().int(),
  files: z.array(z.object({ path: z.string(), size: z.number().int(), executable: z.boolean() })),
  counts: z.object({
    skills: z.number().int(),
    agents: z.number().int(),
    commands: z.number().int(),
  }),
  hooks: pluginPresenceSchema,
  modules: pluginPresenceSchema,
  lspServers: pluginPresenceSchema,
  mcp: pluginPresenceSchema,
  executables: z.object({
    extracted: z.array(z.string()),
    notExtracted: z.array(z.string()),
  }),
  shellExecution: pluginPresenceSchema,
  skipped: z.array(pluginPathReasonSchema),
  extractorDrops: z.array(pluginPathReasonSchema),
  skillExcerpts: z.array(
    z.object({ path: z.string(), excerpt: z.string(), truncated: z.boolean() }),
  ),
});

export const pluginPreviewResponseSchema = z.object({
  previewId: z.string(),
  expiresAt: z.string(),
  summary: pluginPreviewSummarySchema,
  // 同じ名前の plugin が既に入っているときだけ載る。確定するとそれを置き換える（#4797）
  replaces: z
    .object({
      name: z.string(),
      source: pluginSourceViewSchema,
      sha: z.string(),
      installedAt: z.string(),
    })
    .optional(),
});

export const pluginInstallRequestSchema = z.strictObject({
  previewId: z.string().min(1).max(256),
  scope: pluginScopeSchema.default('all'),
  enableHooks: z.boolean().default(false),
  enableMcp: z.boolean().default(false),
});

const pluginSummaryViewSchema = z.object({
  name: z.string(),
  description: z.string().optional(),
  source: pluginSourceViewSchema,
  scope: pluginScopeSchema,
  enableHooks: z.boolean(),
  enableMcp: z.boolean(),
  contentSha256: z.string(),
  installedAt: z.string(),
  installedBy: z.string(),
  fileCount: z.number().int(),
  totalBytes: z.number().int(),
});

export const pluginsListResponseSchema = z.object({ plugins: z.array(pluginSummaryViewSchema) });

const pluginRunnerResultSchema = z.object({
  runnerId: z.string(),
  ok: z.boolean(),
  plugins: z
    .object({
      sha256: z.string(),
      plugins: z.array(z.object({ name: z.string(), sha: z.string(), contentSha256: z.string() })),
      updatedAt: z.string(),
    })
    .optional(),
  error: z.string().optional(),
});

export const pluginInstallResponseSchema = z.object({
  plugin: pluginSummaryViewSchema,
  appliesFrom: z.string(),
  runners: z.array(pluginRunnerResultSchema),
});

export const pluginRemoveResponseSchema = z.object({
  name: z.string(),
  appliesFrom: z.string(),
  runners: z.array(pluginRunnerResultSchema),
});

const credentialScopeSchema = z.enum(['all', 'app', 'runner']);

// `runnerCredentialFingerprintSchema` を直接拡張せずここで `.extend()` する: あちらは runner 側の指紋（`GET /runners` の `credentials`）と共有する土台で、runner には scope の概念が無いため。
const credentialFingerprintWithMetaSchema = runnerCredentialFingerprintSchema.extend({
  scope: credentialScopeSchema,
  secret: z.boolean(),
  value: z.string().optional(),
  // デーモンの再起動まで効かない名前の行だけ true（無いのは「効いている」の意味。#4830）
  restartRequired: z.literal(true).optional(),
});

// 値（`auth.json` の中身）は返さない。
export const codexAuthStatusResponseSchema = z.object({
  loggedIn: z.boolean(),
  email: z.string().nullable(),
  planType: z.string().nullable(),
  updatedAt: z.string().nullable(),
  fingerprint: z.string().nullable(),
  failure: z.object({ at: z.string(), reason: z.string() }).nullable(),
});

export const codexLoginResponseSchema = z.object({
  id: z.string(),
  state: z.enum(['pending', 'succeeded', 'failed', 'canceled', 'expired']),
  verificationUrl: z.string(),
  userCode: z.string(),
  startedAt: z.string(),
  finishedAt: z.string().nullable(),
  error: z.string().nullable(),
});

export const codexLogoutResponseSchema = z.object({ removed: z.boolean() });

export const credentialsResponseSchema = z.object({
  credentials: z.array(credentialFingerprintWithMetaSchema),
});

// 名前の形は `runnerCredentialSchema` と同じ `CREDENTIAL_NAME` で見る: 名前は器の中のファイル名になり、パスとして解釈されうる形を最初から認めないため。
// 長さの上限だけはここで見ない（#4818）: 上限を超える古い行を値を空にして外せなくなるため。値を置くときの上限はサービス層（`CredentialEntryRejectedError`）が断る。
const credentialInputSchema = runnerCredentialSchema.extend({
  name: z.string().min(1).regex(CREDENTIAL_NAME, '鍵の名前は英大文字・数字・_ のみ'),
  scope: credentialScopeSchema.optional(),
  secret: z.boolean().optional(),
});

export const credentialsUpdateRequestSchema = z.object({
  credentials: z.array(credentialInputSchema).min(1),
});

export const credentialsUpdateResponseSchema = z.object({
  credentials: z.array(credentialFingerprintWithMetaSchema),
  // 今回の変更でクローン側（scope が app / all。外した・runner へ狭めたときを含む）に関わった名前のうち、デーモンの再起動まで効かないもの。無ければ空（#4830）
  restartRequired: z.array(z.string()),
  // 台ごとに返す: 畳んで1つの成否にしない。
  runners: z.array(
    z.object({
      runnerId: z.string(),
      ok: z.boolean(),
      error: z.string().optional(),
      credentials: z.array(runnerCredentialFingerprintSchema).optional(),
    }),
  ),
});

// `settings` が読めないときは既定値で埋めず `settingsUnreadable` を返す: 既定へすり替えると `off` にしてあった回転を黙って戻すため。
// `rowsUnreadable.rows` はトークンの値を含まない。`tokens` が空で `rowsUnreadable` が在るときは「登録されていない」ではなく「読めた行が無い」。
export const tokensResponseSchema = z.object({
  tokens: z.array(agentTokenViewSchema),
  settings: tokenRotationSettingsSchema.optional(),
  settingsUnreadable: z.object({ reason: z.string() }).optional(),
  rowsUnreadable: z
    .object({
      count: z.number().int().positive(),
      rows: z.array(unreadableTokenSchema),
      carriedOver: z.literal(true).optional(),
    })
    .optional(),
  // プールの版。`PUT /tokens` の `ifMatch` へそのまま渡す（人が変える欄だけから作る。回し手の冷却では変わらない）
  version: z.string().optional(),
});

// `GET /tokens` だけが持つ現役の指名（道具 `token_list` の「現役の指名」と同じ読み口）。3つの状態を別の欄で言う:
// `active` = 指名が在る / `activeNever: true` = まだ一度も無い（何も撒いていない。器の環境変数へは倒れない） / `activeUnreadable` = 読めない。
// どれも無い応答は、現役を返さない古いデーモンのもの（「無い」と読まない）。0 や空の指名では偽らない。
// PUT 系の応答（`tokensResponseSchema` を継ぐ）へは足さない: 書いた直後の応答に載せると、読み直した値かどうかが曖昧になるため。
export const tokensListResponseSchema = tokensResponseSchema.extend({
  active: z
    .object({
      tokenId: z.string(),
      generation: z.number().int().nonnegative(),
      rotatedAt: z.string(),
    })
    .optional(),
  activeNever: z.literal(true).optional(),
  activeUnreadable: z.object({ reason: z.string() }).optional(),
  // 鍵ごとの枠の最後の観測（#6633。デーモンのメモリにだけ在る）。測っていない鍵の行は無い（0% で埋めない）。
  // 欄そのものが無いのは、鍵ごとに測らない構成か古いデーモン
  loads: z.array(z.object({ tokenId: z.string(), state: accountUsageStateSchema })).optional(),
  // いまその鍵で動いている担当（#6646）。クローンと、進行中の委譲（走っている・返事を待っている）だけを載せる。
  // 鍵はセッションを起こしたときのもの（割り当てではなく実際に渡した鍵）。分からない担当は載らない（現役で埋めない）。欄が無いのは数えられなかった・古いデーモン
  usedBy: z
    .array(
      z.object({
        tokenId: z.string(),
        kind: z.enum(['clone', 'manager']),
        managerId: z.string().optional(),
      }),
    )
    .optional(),
});

// 表示の読み直しに失敗したときは `tokens` を載せない: 空の `tokens` は「プールが空」と読めてしまうため。
export const tokensReplaceResponseSchema = tokensResponseSchema.extend({
  tokens: z.array(agentTokenViewSchema).optional(),
  viewUnavailable: z.object({ reason: z.string() }).optional(),
});

export const tokensUnreadableRemoveRequestSchema = z.object({
  ids: z.array(z.string().min(1)).min(1),
});

// 表示の読み直しに失敗したときは `tokens` を載せない: 空の `tokens` は「プールが空」と読めてしまうため。行の中身（トークンの値）は含めない。
export const tokensUnreadableRemoveResponseSchema = tokensResponseSchema.extend({
  tokens: z.array(agentTokenViewSchema).optional(),
  removedIds: z.array(z.string()),
  viewUnavailable: z.object({ reason: z.string() }).optional(),
});

export const tokensUpdateRequestSchema = z.object({
  tokens: z.array(agentTokenInputSchema),
  // 読んだときの版（`GET /tokens` の `version`）。渡せば、いまの版と食い違うとき何も変えずに 409。省けば今までどおり比べない
  ifMatch: z.string().min(1).optional(),
});

// 版が食い違ったときの 409 の本文。`current` はいまのプール（値は出さない）。読み直せなかったときは省く
export const tokensConflictResponseSchema = z.object({
  error: z.string(),
  current: tokensResponseSchema.optional(),
});

export const tokensPolicyUpdateRequestSchema = z.object({
  rotateOn: tokenRotationPolicySchema.optional(),
  cooldownMs: z.number().int().positive().optional(),
  distribution: tokenDistributionSchema.optional(),
});

// 確かめられるのは `cloneModel` の枠だけ: 枠がモデル別のとき、試しが通っても層（別のモデル）は通らないことがある（偽陽性）。応答にも毎回載せる
export const TOKEN_TRY_SCOPE_NOTE =
  '確かめられるのはクローンのモデル（cloneModel）の枠だけです（モデル別の枠では、通っても層は通らないことがあります）';

// 値（鍵）は載せない: `reason` は値を伏せた後の文面。`passed` の `cooldownCleared` は、冷却中の鍵が通って冷却を解いたときだけ true（冷却中でない鍵は何も書かない）。`rejected` の `cooldownKept` も冷却中の鍵だけ true
// `models` が在る応答の注記: 系列ごとに試した範囲を言う。使われていない系列は確かめていない
export const TOKEN_TRY_MODELS_NOTE =
  '使われている系列（クローンと、名乗った manager・作業者のモデル）ごとに試しました。使われていない系列は確かめていません';

export const tokenTryModelResultSchema = z.object({
  family: modelFamilySchema.optional(),
  model: z.string(),
  kind: z.enum(['passed', 'rejected', 'undecidable']),
  reason: z.string().optional(),
  cooldownCleared: z.boolean().optional(),
  cooldownKept: z.boolean().optional(),
});

// `models` は使われている系列ごとの結果（試した順。clone の系列が先頭）。上の `result` は古い画面のために残し、1つでも通れば passed・通らず1つでも拒否なら rejected・全部判定できなければ undecidable。冷却の記録は系列ごとに、試す前の鍵の状態で決める
export const tokenTryResponseSchema = z.object({
  result: z.enum(['passed', 'rejected', 'undecidable']),
  reason: z.string().optional(),
  cooldownCleared: z.boolean().optional(),
  cooldownKept: z.boolean().optional(),
  models: z.array(tokenTryModelResultSchema).optional(),
  note: z.string(),
});

export const tokenTryTooSoonResponseSchema = z.object({
  error: z.string(),
  result: z.literal('too_soon'),
  retryAfterSeconds: z.number().int().positive(),
});

export const tokenTryNotTryableResponseSchema = z.object({
  error: z.string(),
  result: z.literal('not_tryable'),
  cause: z.enum(['disabled', 'invalidated', 'no_value']),
});

// 環境変数の既定。clone はデーモンが読む値（出所つき）、manager / worker は runner が名乗った値（runner ごとに違いうるので配列）。名乗りが無ければ値を作らず `note` に理由を書く
const modelSettingEnvDefaultSchema = z.object({
  envKey: z.string(),
  model: z.string().optional(),
  source: z.enum(['env', 'builtin']).optional(),
  reported: z
    .array(z.object({ runnerId: z.string(), label: z.string(), model: z.string() }))
    .optional(),
  note: z.string().optional(),
  // worker 層だけ。どの runner も作業者のモデルを名乗らない（＝人間がどこにも置いていない。マネージャーのモデルを継ぐ）
  inheritsManager: z.literal(true).optional(),
});

// いま新しく起こしたら何で起きるか（効き始めは `appliesFrom`）。clone は設定 > 環境変数 > 組み込み。manager / worker は設定が無ければ runner の環境変数（値はデーモンに無い）なので `model` は省き、`note` に書く
const modelSettingEffectiveSchema = z.object({
  model: z.string().optional(),
  source: z.enum(['setting', 'env', 'builtin', 'runner_env']),
  // clone だけ: いま開いているセッションが使っているモデル（設定を置いた直後は effective と違いうる）
  openSessionModel: z.string().optional(),
  note: z.string().optional(),
});

export const modelSettingsResponseSchema = z.object({
  layers: z.array(
    z.object({
      layer: z.enum(MODEL_SETTING_LAYERS),
      effective: modelSettingEffectiveSchema,
      // null は「指定が無い（環境変数の既定）」。指定が読めないときは欄ごと無い（`settingsUnreadable`）: 無いと読ませて既定へ倒さない
      setting: modelSettingSchema.nullable().optional(),
      envDefault: modelSettingEnvDefaultSchema,
    }),
  ),
  appliesFrom: z.string(),
  settingsUnreadable: z.object({ reason: z.string() }).optional(),
  // peer の Codex（読み取り専用。許可一覧は runner の環境変数で決まり、この API では変えない）
  peers: z.object({
    readOnly: z.literal(true),
    runners: z.array(
      z.object({ runnerId: z.string(), label: z.string(), managerPeers: runnerManagerPeersSchema }),
    ),
    note: z.string(),
  }),
});

export const modelCandidatesResponseSchema = z.discriminatedUnion('state', [
  z.object({
    state: z.literal('ok'),
    layers: z.array(z.enum(MODEL_SETTING_LAYERS)),
    models: z.array(modelCandidateSchema).min(1),
    // 一部の出所だけ取れなかった。一覧がそのぶん欠けていることがある
    unavailableSources: z.array(unavailableModelSourceSchema),
    note: z.string(),
  }),
  // 取れなかった。候補が無いのではない（手で入力した id は今までどおり指定できる）
  z.object({ state: z.literal('unavailable'), reason: z.string() }),
]);

export const modelSettingsUpdateRequestSchema = z.object({
  model: z.string(),
  force: z.boolean().optional(),
});

export const modelSettingVerificationSchema = z.object({
  result: z.enum(['ok', 'not_found', 'limited', 'unverified', 'unchanged']),
  message: z.string(),
  reason: z.string().optional(),
  // SDK が報告した実際のモデル id（指定との食い違いは unverified になる）
  reportedModel: z.string().optional(),
});

export const modelSettingsUpdateResponseSchema = modelSettingsResponseSchema.extend({
  verification: modelSettingVerificationSchema,
  warning: z.string().optional(),
});

// 保存していない（確認が通らなかった）
export const modelSettingsRefusedResponseSchema = z.object({
  error: z.string(),
  verification: modelSettingVerificationSchema,
  // `force: true` で保存できるか（not_found は強制でも保存しない）
  forceable: z.boolean(),
});

// ここで zod の形にする: core の `dropped-record.ts` は stderr へ出す文字列とプレーンな TS の型しか持たず、zod スキーマが無いため。
const droppedTraceOriginSchema = z.literal('daemon');

export const droppedResponseSchema = z.object({
  origin: droppedTraceOriginSchema,
  since: z.string(),
  limit: z.number().int(),
  total: z.number().int(),
  traces: z.array(z.string()),
});

const progressCount = z.number().int().min(0);
const progressIso = z.string();

const githubObservationBaseShape = {
  observedAt: progressIso,
  observedBy: z.string(),
  query: z.string(),
  limit: z.number().int().positive().optional(),
};
const githubObservationOkSchema = z.object({
  ...githubObservationBaseShape,
  openIssues: progressCount,
  openPulls: progressCount,
  truncated: z.boolean(),
  ci: z
    .object({
      pulls: progressCount,
      success: progressCount,
      failure: progressCount,
      pending: progressCount,
      checks: z.string(),
      truncated: z.boolean().optional(),
    })
    .optional(),
  ciUnavailable: z.string().optional(),
});
const githubObservationFailedSchema = z.object({
  ...githubObservationBaseShape,
  reason: z.string(),
});

const progressForecastBasisSchema = z.object({
  open: progressCount,
  closedInWindow: progressCount,
  openedInWindow: progressCount,
  windowHours: z.number(),
  method: z.literal(PROGRESS_FORECAST_METHOD),
  unreadable: progressCount,
  minClosedInWindow: progressCount,
});

// 進捗は台帳ではなく Task と委譲から数える（#5910）。率（%）は出さない: 分母が定まらないため。`github` はデーモンが GitHub を見に行った結果ではなく、観測した側の申告（`observedBy` を必ず付ける）で、記録が無ければ 0 件ではなく `not_observed`。
export const progressResponseSchema = z.object({
  observedAt: progressIso,
  window: z.object({ hours: z.number(), from: progressIso, to: progressIso }),
  backlog: z.object({
    total: progressCount,
    byOrigin: z.object({
      human: progressCount,
      manager: progressCount,
      external: progressCount,
      self: progressCount,
    }),
    age: z.object({
      oldestAt: progressIso.nullable(),
      medianHours: z.number().nullable(),
      buckets: z.object({
        under1h: progressCount,
        under24h: progressCount,
        under7d: progressCount,
        over7d: progressCount,
      }),
    }),
    byState: z.object({
      untouched: progressCount,
      responded: progressCount,
      delegated: progressCount,
      notApplicable: progressCount,
      unjudgeable: progressCount,
    }),
    completeness: z.object({ unreadable: progressCount, unreadableJobs: progressCount }),
  }),
  inProgress: z.object({
    running: progressCount,
    awaitingHuman: progressCount,
    lost: progressCount,
    lastReport: z.object({
      oldestAt: progressIso.nullable(),
      newestAt: progressIso.nullable(),
      withoutReport: progressCount,
    }),
  }),
  throughput: z.object({
    tasksOpened: progressCount,
    tasksClosed: progressCount,
    delegationsEnded: z.object({ count: progressCount, basis: z.literal('updatedAt') }),
  }),
  forecast: z.discriminatedUnion('state', [
    z.object({
      state: z.literal('estimated'),
      hoursToDrain: z.number().min(0),
      basis: progressForecastBasisSchema,
      notice: z.string(),
    }),
    z.object({ state: z.literal('not_converging'), basis: progressForecastBasisSchema }),
    z.object({
      state: z.literal('unavailable'),
      reason: z.enum(['closed_too_few', 'tasks_younger_than_window']),
      basis: progressForecastBasisSchema,
    }),
  ]),
  github: z.discriminatedUnion('state', [
    z.object({ state: z.literal('not_observed'), reason: z.string() }),
    z.object({
      state: z.literal('observed'),
      repos: z.array(
        z.object({
          repo: z.string(),
          latestOk: githubObservationOkSchema.nullable(),
          latestFailed: githubObservationFailedSchema.nullable(),
        }),
      ),
      scan: z.object({ limit: z.number().int().positive(), reachedLimit: z.boolean() }),
    }),
  ]),
});

// `storedBytes` はデーモンの永続化層をまたいで比較してはならない: 置き場（pg / fs）がこの行に実際に使っている量で、生ログの文字数ではないため。
const archiveEntrySchema = z.object({
  id: z.string(),
  sessionId: z.string(),
  at: z.string(),
  storedBytes: z.number().int(),
  removedAt: z.string().optional(),
  removedBytes: z
    .number()
    .int()
    .optional()
    .describe(
      '消したときの本文の素の UTF-8 バイト数。`storedBytes` とは単位が違い、置き場で' +
        '解放した量ではない——pg は TOAST 圧縮の分だけ `storedBytes` より大きく見えうる（#2074）。',
    ),
  continuity: z.enum(['first', 'continues', 'diverged', 'unknown', 'reseeded']).optional(),
});

export const archiveListResponseSchema = z.object({ entries: z.array(archiveEntrySchema) });

// `absent` と `unknown` は別物: `unknown` は判定はできたが直前の行に指紋が無かった、`absent` はその行自体が判定の門より前に積まれた。
const archiveSessionSummarySchema = z.object({
  sessionId: z.string(),
  rows: z.number().int(),
  storedBytes: z.number().int(),
  maxStoredBytes: z.number().int(),
  firstAt: z.string(),
  lastAt: z.string(),
  continuity: z.object({
    first: z.number().int(),
    continues: z.number().int(),
    diverged: z.number().int(),
    unknown: z.number().int(),
    reseeded: z.number().int(),
    absent: z.number().int(),
  }),
});

export const archiveSessionsResponseSchema = z.object({
  sessions: z.array(archiveSessionSummarySchema),
});

// `alreadyRemoved` を隠さない: 「いま消した」と「前から消えていた」を畳むと、呼び出し側は自分の呼び出しが何をしたのか見失うため。
export const archiveRemoveResponseSchema = z.object({
  ok: z.literal(true),
  id: z.string(),
  bytes: z
    .number()
    .int()
    .describe(
      '消した本文の素の UTF-8 バイト数。`storedBytes` とは単位が違い、置き場で解放した' +
        '量ではない（#2074）。',
    ),
  alreadyRemoved: z.boolean(),
  override: z.object({ managerId: z.string(), reason: z.string() }).optional(),
});

export const archiveRemovedResponseSchema = z.object({
  error: z.literal('removed'),
  removedAt: z.string(),
  bytes: z
    .number()
    .int()
    .describe(
      '消したときの本文の素の UTF-8 バイト数。`storedBytes` とは単位が違い、置き場で' +
        '解放した量ではない（#2074）。',
    ),
  archiveId: z.string().optional(),
});

// NUL を落とした後の長さでも見る: `.min(1)` だけだと NUL だけの要素が空として断られず先へ流れ、どの値にも一致しない「0件」になるため。値そのものは書き換えない。
const nulOnlyRejectedString = z
  .string()
  .min(1)
  .refine((value) => stripNul(value).length > 0, {
    message: 'NUL だけの値は空として断る',
  });

// ここでは集計しない: 複製するとクローンの道具（`manager_list`）とこの口が違う数を見るため。
export const inboxBacklogResponseSchema = z.object({
  total: z.number().int(),
  oldestAt: z.string().optional(),
  byType: z.array(z.object({ type: z.enum(INBOX_EVENT_TYPE_ORDER), count: z.number().int() })),
  bySource: z.array(z.object({ source: z.string(), count: z.number().int() })),
  bySourceOverflowKinds: z.number().int(),
  bySourceOverflowCount: z.number().int(),
  bySourceUnknownCount: z.number().int(),
  distinct: z.number().int(),
  distinctAcrossManagers: z.number().int(),
  undelivered: z.number().int(),
  deliveredOnce: z.number().int(),
  redelivered: z.number().int(),
  maxDeliveries: z.number().int(),
  undeliveredByType: z.array(
    z.object({ type: z.enum(INBOX_EVENT_TYPE_ORDER), count: z.number().int() }),
  ),
  ageBuckets: z.array(z.object({ label: z.string(), count: z.number().int() })),
  observedAt: z.string(),
  humanOriginated: z.object({
    total: z.number().int(),
    byType: z.array(
      z.object({ type: z.enum(['human_message', 'human_answer']), count: z.number().int() }),
    ),
    oldestAt: z.string().optional(),
    undelivered: z.number().int(),
  }),
  // 1件でも在るときだけ載せる: 空配列を作ると「読めない行は無い」と読めてしまうため。`total` には入らない（`total` は読めた行の数）。
  unreadable: z.array(unreadableInboxEventSchema).optional(),
});

// 「在る種類を全部並べた呼びは断る」判定はハンドラ側（`app-routes-workspace.ts` の `POST /inbox/remove`）に置く: `z.array` に特定の組み合わせを禁じる制約は素直に書けないため。
export const inboxRemoveManyRequestSchema = z.object({
  types: z.array(z.enum(INBOX_EVENT_TYPE_ORDER)).min(1),
  sources: z.array(nulOnlyRejectedString).min(1).optional(),
  before: z.string().min(1).optional(),
  reason: nonBlankString,
  dryRun: z.boolean().optional(),
  limit: z.number().int().min(1).optional(),
});

// `droppedFromDelivery` は `dryRun: true` でも欄を省かず 0 を返す: 省くと「配達を止める機構が無い版」と「試算だったから 0」が区別できないため。
export const inboxRemoveManyResponseSchema = z.object({
  ok: z.literal(true),
  dryRun: z.boolean(),
  totalPending: z.number().int(),
  matched: z.number().int(),
  targeted: z.number().int(),
  // `removedIds` は打ち切らない: JSON の応答は人間・スクリプトが読むもので、クローンの道具の文脈窓のような制約が無いため。
  removedIds: z.array(z.string()),
  droppedFromDelivery: z.number().int(),
  remaining: z.number().int(),
});

// 塊の先の日誌が書けなかったので、そこで止めた回の応答（500）。止める前の塊は消えているので、どこまで消したかを返す。
export const inboxRemoveManyStoppedResponseSchema = journalWriteFailedResponseSchema.extend({
  removedIds: z.array(z.string()),
  droppedFromDelivery: z.number().int(),
});

// `confirm: true` を必須にする: UI の確認を経ずにこの口を直接叩く呼び出しを 400 で止めるため。
export const resetRequestSchema = z.object({
  confirm: z.literal(true),
});

export const resetResponseSchema = z.object({
  // 件数を返す: `{ ok: true }` だけでは、対象が既に空だったのか何百件と消したのかが呼び出し側から見えず、本当に消えたか確かめられないため。
  cleared: z.object({
    memory: z.number().int(),
    journal: z.number().int(),
    jobs: z.number().int(),
    approvals: z.number().int(),
    schedules: z.number().int(),
    schedulePhases: z.number().int(),
    inbox: z.number().int(),
    tasks: z.number().int(),
    // ここへ足し忘れると静かに落ちる: zod は未知のキーを黙って捨て、器は消したのに申告には出ない形になるため。
    practices: z.number().int(),
    archive: z.number().int(),
    sessions: z.number().int(),
    profile: z.number().int(),
    usageDaily: z.number().int(),
    usageBaseline: z.number().int(),
    usageLedger: z.number().int(),
    usageTurns: z.number().int(),
    attachments: z.number().int(),
    sessionLog: z.number().int().optional(),
  }),
});

// ---- /maintenance/vacuum-full（次の起動で VACUUM FULL を打つ印）----

const vacuumFullTableSchema = z.enum(VACUUM_FULL_TABLES);

// 知らない欄は断る: `availableByte` の綴り違いが黙って捨てられると、空き容量の無い印として扱われてしまう
// `availableBytes` を必須にする: 空き不明のまま打たない（VACUUM FULL は作り直しの間、古い表と新しい表が並ぶ）
export const vacuumFullRequestSchema = z.strictObject({
  availableBytes: z
    .number()
    .int()
    .positive()
    .describe(
      '人間が入れる、ボリュームの空き容量（バイト）。必須。表ごとに、この値が表の今の大きさ以上のときだけ打つ。',
    ),
  tables: z
    .array(vacuumFullTableSchema)
    .min(1)
    .optional()
    .describe('打つ表（許可した一覧から選ぶ）。省略すれば全部。'),
});

export const vacuumFullMarkSchema = z.object({
  tables: z.array(vacuumFullTableSchema),
  availableBytes: z.number().int(),
  requestedBy: z.string().describe('誰が立てたか（資格の種別と id。鍵の値は載らない）。'),
  requestedAt: z.string(),
});

export const vacuumFullResultSchema = z.object({
  at: z.string().describe('打ち終えた時刻（ISO8601）。'),
  mark: vacuumFullMarkSchema,
  outcomes: z.array(
    z.object({
      table: vacuumFullTableSchema,
      beforeBytes: z
        .number()
        .int()
        .nullable()
        .describe('打つ前の表の大きさ（測れなければ null）。'),
      afterBytes: z
        .number()
        .int()
        .nullable()
        .describe('打った後の大きさ（打っていなければ null）。'),
      ms: z.number().int().describe('かかった時間（ミリ秒）。'),
      state: z.enum(['vacuumed', 'skipped']),
      reason: z
        .enum(['insufficient_space', 'lock_timeout', 'failed'])
        .optional()
        .describe('飛ばした理由: 空き不足／ロック待ち切れ／失敗。'),
      detail: z.string().optional().describe('失敗の理由文。'),
    }),
  ),
});

export const vacuumFullStateResponseSchema = z.object({
  mark: vacuumFullMarkSchema.nullable().describe('次の起動で打つ印。立っていなければ null。'),
  lastResult: vacuumFullResultSchema
    .nullable()
    .describe('最後に打った結果。まだ打っていなければ null。'),
});

export const vacuumFullRequestedResponseSchema = z.object({
  ok: z.literal(true),
  mark: vacuumFullMarkSchema,
});

export const vacuumFullCancelResponseSchema = z.object({
  ok: z.literal(true),
  cancelled: z.boolean().describe('下ろす印が在ったとき true。'),
});

// ---- GET /self/prompt（クローンが実際に焼いたプロンプトを読む。読み取り専用）----

const selfPromptAxis = <T extends z.ZodType>(value: T) =>
  z.union([
    z.object({ available: z.literal(true), value }),
    // 取れない軸は 0 や空配列にせず、取れない理由を値で持つ
    z.object({ available: z.literal(false), reason: z.string() }),
  ]);

const selfPromptRows = <T extends z.ZodType>(row: T) =>
  z.object({
    rows: z.array(row),
    // 上限で切り捨てた件数（切っていなければ 0）。黙って切らない
    omitted: z.number().int().nonnegative(),
  });

const selfPromptFailureSchema = z.object({
  ok: z.literal(false),
  at: z.string(),
  error: z.string(),
});

export const selfPromptMemoryDocumentSchema = z.object({
  slug: z.string(),
  type: z.string(),
  description: z.string().nullable(),
  // 文書の本文の文字数（本文は索引に焼かれない）
  chars: z.number().int().nonnegative(),
  // 焼いた索引の中でこの文書が占めた断片の長さ（カードなら要旨＋節の目次、fact なら目次の1行）。省かれた・取れなかった文書は null（0 ではない）
  indexChars: z.number().int().nonnegative().nullable(),
  // `premise-card` / `indexed-card` / `premise-stub` / `indexed-stub` / `toc-line`。焼かれていなければ null
  indexForm: z.string().nullable(),
  // 索引に焼かれなかった（省かれた）か。true のとき `indexNote` が理由を言う
  omitted: z.boolean(),
  // 省かれた・取れなかった理由。焼かれていれば null
  indexNote: z.string().nullable(),
});

const selfPromptToolSchema = z.object({
  name: z.string(),
  source: z.literal('clone'),
  // `full=0` では省く
  description: z.string().optional(),
  // `full=0` では省く
  inputSchema: z.unknown().optional(),
  descriptionChars: z.number().int().nonnegative(),
  inputSchemaChars: z.number().int().nonnegative(),
});

const selfPromptContextUsageSchema = z.union([
  z.object({
    ok: z.literal(true),
    at: z.string(),
    totalTokens: z.number(),
    rawMaxTokens: z.number(),
    percentage: z.number(),
    autoCompactThreshold: z.number().nullable(),
    isAutoCompactEnabled: z.boolean(),
    categories: selfPromptAxis(
      selfPromptRows(
        z.object({
          name: z.string(),
          tokens: z.number(),
          kind: z.enum(['used', 'free', 'buffer', 'deferred']),
        }),
      ),
    ),
    mcpTools: selfPromptAxis(
      selfPromptRows(
        z.object({
          name: z.string().nullable(),
          serverName: z.string().nullable(),
          tokens: z.number(),
          isLoaded: z.boolean().nullable(),
        }),
      ),
    ),
    systemPromptSections: selfPromptAxis(
      selfPromptRows(z.object({ name: z.string().nullable(), tokens: z.number() })),
    ),
    memoryFiles: selfPromptAxis(
      selfPromptRows(
        z.object({ path: z.string().nullable(), type: z.string().nullable(), tokens: z.number() }),
      ),
    ),
    systemTools: selfPromptAxis(selfPromptRows(z.object({ name: z.string(), tokens: z.number() }))),
    deferredBuiltinTools: selfPromptAxis(
      selfPromptRows(z.object({ name: z.string(), tokens: z.number(), isLoaded: z.boolean() })),
    ),
    mcpInstructions: selfPromptAxis(
      selfPromptRows(z.object({ serverName: z.string(), tokens: z.number() })),
    ),
    messageBreakdown: selfPromptAxis(
      z.object({
        toolCallTokens: z.number(),
        toolResultTokens: z.number(),
        attachmentTokens: z.number(),
        assistantMessageTokens: z.number(),
        userMessageTokens: z.number(),
        toolCallsByType: selfPromptRows(
          z.object({ name: z.string(), callTokens: z.number(), resultTokens: z.number() }),
        ),
      }),
    ),
  }),
  selfPromptFailureSchema,
]);

export const selfPromptResponseSchema = z.object({
  // `full=1`（既定）か。`false` のとき、本文・道具の説明・入力スキーマは省いてある（大きさの欄は残る）
  full: z.boolean(),
  // null = このプロセスでまだセッションを組んでいない（理由は `notice`）。0 や空配列は置かない
  session: z.union([
    z.object({
      ok: z.literal(true),
      builtAt: z.string(),
      resumedFrom: z.string().nullable(),
      sessionId: z.string().nullable(),
      model: z.string(),
    }),
    selfPromptFailureSchema,
    z.null(),
  ]),
  // 以下の欄は、セッションが組まれていない・組み立てに失敗した回は null（取れていない）
  systemPrompt: z
    .object({
      // `full=1` のときだけ
      text: z.string().optional(),
      chars: z.number().int().nonnegative(),
    })
    .nullable(),
  memoryInPrompt: z
    .object({
      documents: z.array(selfPromptMemoryDocumentSchema),
      // スナップショットが載せる件数の上限で切り捨てた文書の数（切っていなければ 0）
      omittedDocuments: z.number().int().nonnegative(),
    })
    .nullable(),
  tools: z.array(selfPromptToolSchema).nullable(),
  builtinTools: z
    .object({
      available: z.literal(false),
      reason: z.string(),
      // 名前と大きさだけは `contextUsage` から引ける。ターン境界をまだ観測していなければ null
      systemTools: selfPromptAxis(
        selfPromptRows(z.object({ name: z.string(), tokens: z.number() })),
      ).nullable(),
      deferredBuiltinTools: selfPromptAxis(
        selfPromptRows(z.object({ name: z.string(), tokens: z.number(), isLoaded: z.boolean() })),
      ).nullable(),
    })
    .nullable(),
  // 名前と種別だけ。接続設定の値（url・args・env・headers・command）は返さない
  externalMcpServers: z
    .array(z.object({ name: z.string(), type: z.enum(['stdio', 'http', 'sse']) }))
    .nullable(),
  externalMcpServersLive: z
    .object({
      at: z.string(),
      failed: z.array(z.string()),
      retained: z.array(z.string()),
    })
    .nullable(),
  plugins: z.array(z.object({ name: z.string() })).nullable(),
  // null = 今のセッションでまだターン境界を観測していない
  contextUsage: selfPromptContextUsageSchema.nullable(),
  // 取れなかった軸の理由・`full=0` で省いたもの・秘密走査の結果。人間が読む文
  notice: z.array(z.string()),
  // 秘密走査の結果。当たった規則の名前と件数だけ（値・位置・前後の文脈は無い）。`scanned` が false になる応答は無い（走査が落ちたら 500 で本文を返さない）
  secretScan: z.object({
    scanned: z.literal(true),
    hits: z.array(z.object({ rule: z.string(), count: z.number().int().positive() })),
  }),
});

// `describeRoute` を付けていない経路は元々 spec に載らないので二重の安全策だが、`/openapi.json` `/docs` 自身を外すことを明示しておく。
export const openApiExcludePaths = ['/openapi.json', '/docs'];

export const openApiDocumentation: GenerateSpecOptions['documentation'] = {
  openapi: '3.1.0',
  info: {
    title: 'alteroid daemon API',
    version: '0.1.0',
    description:
      'alteroidd（常駐デーモン）の HTTP API。クローンとの対話・記憶・日誌・日報・' +
      '承認待ち・委譲先マネージャーの操作までを持つ。**runner の制御面（SDK の ' +
      'start/send/stop など）は含まない** — そこはマネージャーが自分宛の許可確認に ' +
      '自分で答えられてしまう境界であり、外へ出す面ではない（docs/architecture.md ' +
      '「制御面の保護」）。',
  },
  servers: [
    {
      url: 'http://127.0.0.1:4517',
      description:
        '既定の待ち受け。ポートは ALTEROID_PORT で変わる（既定 4517）。既定では ' +
        '127.0.0.1 以外には開いていない（ALTEROID_BIND で変更可）。',
    },
  ],
  tags: [
    { name: 'system', description: '死活監視・停止など、デーモン自体の管理' },
    {
      name: 'maintenance',
      description:
        '器の保守。次の起動の途中で VACUUM FULL を1回打つ印を立てる・下ろす・結果を読む（PostgreSQL の構成だけ）',
    },
    {
      name: 'self',
      description: 'クローン自身の観測（実際に焼いたプロンプトの読み取り。書き込みの口は無い）',
    },
    { name: 'chat', description: '人間とクローンの対話（SSE）と会話終了（蒸留の契機）' },
    {
      name: 'conversations',
      description: '会話の履歴。日誌から組み立てる（新しい状態は持たない）',
    },
    {
      name: 'memory',
      description: '記憶（PersonaStore）。人間が読んでいつでも直せる Markdown 文書群',
    },
    { name: 'journal', description: '日誌（追記専用の記録）。可観測性の中段' },
    { name: 'reports', description: '日報。可観測性の最上段（人間の普段の接点はほぼこれだけ）' },
    { name: 'approvals', description: '承認待ちキュー（`ask_human` の応答口）' },
    {
      name: 'permission-grants',
      description:
        '人間が承認した Bash 許可の記録（Issue #863）。`request_permission` の要求に' +
        '許可されたアカウントが定型文で答えたときだけ記録され、以降 Bash 呼び出しを' +
        '自動で通す（クローン本セッションだけ）。取り消しは即座に（次の呼び出しから）効く',
    },
    { name: 'events', description: '外部イベントの入口（仕事の起点③）' },
    { name: 'schedule', description: '時間起点のジョブ（起点②④）の一覧と手動起動' },
    { name: 'managers', description: '委譲先マネージャーの一覧・状態・生ログ・直接の指示/停止' },
    { name: 'runners', description: '委譲先 runner の名簿と、そこへ配る鍵の指紋' },
    { name: 'topology', description: '稼働の地図（各層の状態と、線の最後の活動。SSE あり）' },
    { name: 'archive', description: 'セッション生ログ（可観測性の最下段）' },
    {
      name: 'mcp-servers',
      description:
        '人間の MCP 連携の登録（.mcp.json 相当。#325）。記憶ストアに置き、クローンの' +
        'セッションへ SDK の mcpServers として渡す。env / headers に鍵が入りうる',
    },
    {
      name: 'auth',
      description:
        'ログイン（誰がこの API を叩いているか）。PRD「権限境界」（クローンが記憶を' +
        '根拠に何を人間へ確認するか）とは別の層で、持つのは許可の2値だけである',
    },
    {
      name: 'access',
      description:
        'アクセス許可の付与・剥奪。alteroid を使う許可（access grant 済み）があれば' +
        '実行環境の持ち主と同格に叩ける（2026-09-06 のオーナー決定）',
    },
    {
      name: 'tokens',
      description:
        '認証トークンのプール（Issue #393）。**回さない**——枠に当たったときに回す' +
        '候補を置くだけの器。値は決して出さない（label と指紋だけ）',
    },
  ],
  components: {
    securitySchemes: {
      bearerAuth: {
        type: 'http',
        scheme: 'bearer',
        description:
          '2種類のトークンが同じ形で通る。①**アクセストークン**（`alt_` で始まる。' +
          '`alteroid login` で発行し、許可されたアカウントのものだけが通る）。' +
          '②**実行環境の持ち主のトークン**（`~/.alteroid/state/daemon.json` の ' +
          '`token`。CLI がこれを使う。ここを読めること自体が境界である）。\n\n' +
          '**`/access/*` `/tokens*` は①②どちらでも通る**（2026-09-06 のオーナー決定' +
          '——alteroid を使う許可があれば実行環境の持ち主と同格）。**②でしか通らない' +
          'のは `/profile`（実行環境そのものを差し替える口）だけである。**\n\n' +
          '`ALTEROID_AUTH=off`（既定はログイン手段が未設定のとき）では認証を要求しない。',
      },
    },
  },
  // 既定で全経路に認証を要求する: 逆にすると、経路を足した人が security を書き忘れたときに黙って穴が開く。
  security: [{ bearerAuth: [] }],
};

// 呼ばれたら throw する: spec 生成でハンドラが実行されたらそれ自体がバグで、黙って何もしないダミーでは隠れるため。
export async function buildOpenApiDocument(): Promise<unknown> {
  const stubManagers: ManagerPool = {
    start() {
      throw new Error('spec 生成専用のスタブ: マネージャーは起こさない');
    },
    send() {
      throw new Error('spec 生成専用のスタブ: マネージャーには送らない');
    },
    abort() {
      throw new Error('spec 生成専用のスタブ: マネージャーは止めない');
    },
    list() {
      throw new Error('spec 生成専用のスタブ: マネージャー一覧は持たない');
    },
    listWithUnreadable() {
      throw new Error('spec 生成専用のスタブ: マネージャー一覧は持たない');
    },
    get() {
      throw new Error('spec 生成専用のスタブ: マネージャーは1件も読まない');
    },
    modelsInUse() {
      throw new Error('spec 生成専用のスタブ: 使われているモデルは読まない');
    },
    denials() {
      throw new Error('spec 生成専用のスタブ: 拒否は数えていない');
    },
    runners() {
      throw new Error('spec 生成専用のスタブ: 器の一覧は持たない');
    },
    pushHealthOf() {
      throw new Error('spec 生成専用のスタブ: 押し込み結果は持たない');
    },
    pluginLoadOf() {
      throw new Error('spec 生成専用のスタブ: plugin の読み込みは観測していない');
    },
    managerPeersOf() {
      throw new Error('spec 生成専用のスタブ: peer の名乗りは持たない');
    },
    runnerReportedModels() {
      throw new Error('spec 生成専用のスタブ: runner のモデルの名乗りは持たない');
    },
    reportedModelFamilies() {
      throw new Error('spec 生成専用のスタブ: runner のモデルの名乗りは持たない');
    },
    reportedModels() {
      throw new Error('spec 生成専用のスタブ: runner のモデルの名乗りは持たない');
    },
    runnerReportedAnthropicRoute() {
      throw new Error('spec 生成専用のスタブ: runner の経路の名乗りは持たない');
    },
    autoFoldOnPlacementPressure() {
      throw new Error('spec 生成専用のスタブ: 配置の逼迫で畳まない');
    },
    autoFoldUnderPressure() {
      throw new Error('spec 生成専用のスタブ: 逼迫の見回りで畳まない');
    },
    repairStrandedTasks() {
      throw new Error('spec 生成専用のスタブ: task の見回りで直さない');
    },
    runnerBacklog() {
      throw new Error('spec 生成専用のスタブ: 器の滞留は観測していない');
    },
    runnerIdOf() {
      throw new Error('spec 生成専用のスタブ: 委譲の像は持たない');
    },
    transcript() {
      throw new Error('spec 生成専用のスタブ: 生ログは持たない');
    },
    unpushedWork() {
      throw new Error('spec 生成専用のスタブ: 未 push の実装は数えない');
    },
    runningManagerOwning() {
      throw new Error('spec 生成専用のスタブ: 走行中の像は持たない');
    },
    runningManagerPinning() {
      throw new Error('spec 生成専用のスタブ: 走行中の像は持たない');
    },
    retentionCheckOf() {
      throw new Error('spec 生成専用のスタブ: 保持期間の掃除は走らせない');
    },
    markSessionPurged() {
      throw new Error('spec 生成専用のスタブ: 保持期間の掃除は走らせない');
    },
    restore() {
      throw new Error('spec 生成専用のスタブ: 引き継ぎはしない');
    },
    resumeStoppedByUsage() {
      throw new Error('spec 生成専用のスタブ: 枠で止まった委譲は起こさない');
    },
    reattachRunner() {
      throw new Error('spec 生成専用のスタブ: 取り直しはしない');
    },
    relocateFrom() {
      throw new Error('spec 生成専用のスタブ: 移送はしない');
    },
    vacate() {
      throw new Error('spec 生成専用のスタブ: 空けない');
    },
    probeTurnEnds() {
      throw new Error('spec 生成専用のスタブ: ターン終了の探りはしない');
    },
    flushWithheldReports() {
      throw new Error('spec 生成専用のスタブ: 握り潰した報告は無い');
    },
    settleStalledUsageWakes() {
      throw new Error('spec 生成専用のスタブ: 枠で止まった借りは清算しない');
    },
    renotifyStalledDenials() {
      throw new Error('spec 生成専用のスタブ: 止まった拒否は知らせ直さない');
    },
    noteSilentManagers() {
      throw new Error('spec 生成専用のスタブ: 無音の担当は見張らない');
    },
    noteStalledAwaitingBackground() {
      throw new Error('spec 生成専用のスタブ: 背景処理待ちの停滞は見張らない');
    },
    sweepRescueRefs() {
      throw new Error('spec 生成専用のスタブ: 退避 ref は掃かない');
    },
    deliverHeldMessages() {
      throw new Error('spec 生成専用のスタブ: 預かった伝言は届けない');
    },
    stop() {
      throw new Error('spec 生成専用のスタブ');
    },
  };

  const stubClone: CloneHost = {
    managers: stubManagers,
    // 読み取り専用のプロパティは throw できない: 関数と違い、参照した瞬間に値が要るため。
    usageBlocked: false,
    usageReleasePending: false,
    usageBlockedResetsAt: undefined,
    usageBlockedTokenId: undefined,
    recycleSessionForToken() {
      throw new Error('spec 生成専用のスタブ: セッションは作らない');
    },
    post() {
      throw new Error('spec 生成専用のスタブ: 受信箱には積まない');
    },
    postPersisted() {
      throw new Error('spec 生成専用のスタブ: 受信箱には積まない');
    },
    dropQueuedInboxEvents() {
      throw new Error('spec 生成専用のスタブ: 配達の待ち行列は無い');
    },
    subscribe() {
      throw new Error('spec 生成専用のスタブ: 購読は無い');
    },
    attach() {
      throw new Error('spec 生成専用のスタブ: 購読は無い');
    },
    queueStatus() {
      throw new Error('spec 生成専用のスタブ: 待ち行列は無い');
    },
    interruptTurn() {
      throw new Error('spec 生成専用のスタブ: ターンは無い');
    },
    reopenSession() {
      throw new Error('spec 生成専用のスタブ: セッションは作らない');
    },
    sessionRefusal() {
      throw new Error('spec 生成専用のスタブ');
    },
    activeTurn() {
      throw new Error('spec 生成専用のスタブ: ターンは無い');
    },
    forgetConversation() {
      throw new Error('spec 生成専用のスタブ');
    },
    anthropicRoute() {
      throw new Error('spec 生成専用のスタブ');
    },
    toolSearchRoute() {
      throw new Error('spec 生成専用のスタブ');
    },
    pluginLoad() {
      throw new Error('spec 生成専用のスタブ');
    },
    claudeCodeVersion() {
      throw new Error('spec 生成専用のスタブ');
    },
    promptSnapshot() {
      throw new Error('spec 生成専用のスタブ');
    },
    endConversation() {
      throw new Error('spec 生成専用のスタブ');
    },
    answerApproval() {
      throw new Error('spec 生成専用のスタブ');
    },
    stop() {
      throw new Error('spec 生成専用のスタブ');
    },
  };

  const app = createApp({
    clone: stubClone,
    stores: createMemoryStores(),
    token: 'spec-generation',
    shutdown: () => undefined,
  });

  const response = await app.request('/openapi.json');
  return response.json();
}
