import {
  assertValidActiveToken,
  activeAgentTokenSchema,
  cooldownSourceSchema,
  DEFAULT_TOKEN_ROTATION_SETTINGS,
  modelCooldownSchema,
  modelFamilySchema,
  prepareTokensForReplace,
  tokenDistributionSchema,
  tokenRotationPolicySchema,
  UnreadableActiveTokenError,
  UnreadableTokenSettingsError,
  type ActiveAgentToken,
  type AgentToken,
  type ModelCooldowns,
  type TokenPoolStore,
  type TokenRotationSettings,
  type UnreadableToken,
  summarizeInvalidFields,
} from '@alteroid/core';
import { asc, eq } from 'drizzle-orm';

import type { Db } from './db.js';
import { agentTokenActive, agentTokenSettings, agentTokens } from './schema.js';

const SETTINGS_ID = 'default';

const ACTIVE_ID = 'default';

type AgentTokenRow = typeof agentTokens.$inferSelect;

function toRow(token: AgentToken) {
  return {
    id: token.id,
    label: token.label,
    value: token.value ?? null,
    // 既定を書き戻さない: 「'stored' の行」と「列が無い行」が混在するため。
    source: token.source === 'stored' ? 'stored' : null,
    order: token.order,
    disabledAt: token.disabledAt === undefined ? null : new Date(token.disabledAt),
    cooldownUntil: token.cooldownUntil ?? null,
    // `default` で埋めない: null は「出所を言えない」を表すため。
    cooldownSource: token.cooldownSource ?? null,
    lastRejectedAt: token.lastRejectedAt === undefined ? null : new Date(token.lastRejectedAt),
    lastRejectedReason: token.lastRejectedReason ?? null,
    invalidatedAt: token.invalidatedAt === undefined ? null : new Date(token.invalidatedAt),
    invalidatedReason: token.invalidatedReason ?? null,
    createdAt: token.createdAt === undefined ? null : new Date(token.createdAt),
    updatedAt: token.updatedAt === undefined ? null : new Date(token.updatedAt),
    weeklyResetAt: token.weeklyReset?.at ?? null,
    weeklyResetZone: token.weeklyReset?.zone ?? null,
    weeklyResetObservedAt:
      token.weeklyReset === undefined ? null : new Date(token.weeklyReset.observedAt),
    modelCooldowns: token.modelCooldowns ?? null,
  };
}

// 壊れた項目だけ落とし、行ごとは落とさない: 版を戻した・手で書き換えた jsonb 1項目のために、鍵の行そのものが読めなくなるため
function modelCooldownsFromColumn(value: unknown): ModelCooldowns | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
  const kept: ModelCooldowns = {};
  for (const family of modelFamilySchema.options) {
    const parsed = modelCooldownSchema.safeParse((value as Record<string, unknown>)[family]);
    if (parsed.success) kept[family] = parsed.data;
  }
  return Object.keys(kept).length === 0 ? undefined : kept;
}

function fromRow(row: AgentTokenRow): AgentToken {
  const modelCooldowns = modelCooldownsFromColumn(row.modelCooldowns);
  return {
    id: row.id,
    label: row.label,
    ...(row.value === null ? {} : { value: row.value }),
    ...(row.source === 'stored' ? { source: 'stored' as const } : {}),
    order: row.order,
    ...(row.disabledAt === null ? {} : { disabledAt: row.disabledAt.toISOString() }),
    ...(row.cooldownUntil === null ? {} : { cooldownUntil: row.cooldownUntil }),
    // 知らない語をそのまま持ち上げない: 版を戻したときに入りうる語で、`AgentToken` の型が嘘になるため。
    ...(row.cooldownSource === null
      ? {}
      : cooldownSourceSchema.safeParse(row.cooldownSource).success
        ? { cooldownSource: cooldownSourceSchema.parse(row.cooldownSource) }
        : {}),
    ...(row.lastRejectedAt === null ? {} : { lastRejectedAt: row.lastRejectedAt.toISOString() }),
    ...(row.lastRejectedReason === null ? {} : { lastRejectedReason: row.lastRejectedReason }),
    ...(row.invalidatedAt === null ? {} : { invalidatedAt: row.invalidatedAt.toISOString() }),
    ...(row.invalidatedReason === null ? {} : { invalidatedReason: row.invalidatedReason }),
    ...(row.createdAt === null ? {} : { createdAt: row.createdAt.toISOString() }),
    ...(row.updatedAt === null ? {} : { updatedAt: row.updatedAt.toISOString() }),
    // 3列が揃っているときだけ読む: 欠けた組を既定値で埋めると、観測していない予定を名乗るため
    ...(row.weeklyResetAt === null ||
    row.weeklyResetZone === null ||
    row.weeklyResetObservedAt === null
      ? {}
      : {
          weeklyReset: {
            at: row.weeklyResetAt,
            zone: row.weeklyResetZone,
            observedAt: row.weeklyResetObservedAt.toISOString(),
          },
        }),
    ...(modelCooldowns === undefined ? {} : { modelCooldowns }),
  };
}

// この表を runner から読ませない: runner に記憶ストアの鍵があることになるため。
export class PgTokenPoolStore implements TokenPoolStore {
  readonly #db: Db;

  constructor(db: Db) {
    this.#db = db;
  }

  async list(): Promise<AgentToken[]> {
    // 同じ順位は id で並べる（#4843）: 第二の鍵が無いと同順位の並びが不定になり、fs と選ぶ順が食い違うため
    const rows = await this.#db
      .select()
      .from(agentTokens)
      .orderBy(asc(agentTokens.order), asc(agentTokens.id));
    // `source = 'env'` の行を渡さない: 値を持たないので `credentialOf` が「値が無い」で投げるため。
    return rows.filter((row) => row.source !== 'env').map(fromRow);
  }

  async listUnreadable(): Promise<UnreadableToken[]> {
    return [];
  }

  async removeUnreadable(): Promise<string[]> {
    return [];
  }

  // 1トランザクションで delete → insert する: 途中で落ちて半分だけ入ると、`order` の一意性も「全部消えて全部戻る」約束も崩れるため。
  async replace(tokens: readonly AgentToken[]): Promise<AgentToken[]> {
    const prepared = prepareTokensForReplace(tokens);
    await this.#db.transaction(async (tx) => {
      await tx.delete(agentTokens);
      if (prepared.length > 0) {
        await tx.insert(agentTokens).values(prepared.map(toRow));
      }
    });
    return this.list();
  }

  // 読めない行を既定値へすり替えない: `off` にしてあった回転を黙って戻すことになるため。
  async readSettings(): Promise<TokenRotationSettings> {
    const rows = await this.#db
      .select()
      .from(agentTokenSettings)
      .where(eq(agentTokenSettings.id, SETTINGS_ID))
      .limit(1);
    const row = rows[0];
    if (row === undefined) return DEFAULT_TOKEN_ROTATION_SETTINGS;
    const rotateOn = tokenRotationPolicySchema.safeParse(row.rotateOn);
    if (!rotateOn.success) {
      // `summarizeInvalidFields` を通さない: `row.rotateOn` 単体の safeParse では `path` が空になり、欄名が `(root)` に潰れるため。
      throw UnreadableTokenSettingsError.forReason('不正な欄: rotateOn');
    }
    const distribution =
      row.distribution === null ? undefined : tokenDistributionSchema.safeParse(row.distribution);
    if (distribution !== undefined && !distribution.success) {
      throw UnreadableTokenSettingsError.forReason('不正な欄: distribution');
    }
    return {
      rotateOn: rotateOn.data,
      cooldownMs: row.cooldownMs,
      ...(distribution === undefined ? {} : { distribution: distribution.data }),
      ...(row.updatedAt === null ? {} : { updatedAt: row.updatedAt.toISOString() }),
    };
  }

  async readActive(): Promise<ActiveAgentToken | null> {
    const rows = await this.#db
      .select()
      .from(agentTokenActive)
      .where(eq(agentTokenActive.id, ACTIVE_ID))
      .limit(1);
    const row = rows[0];
    // 無いものを「1本目が現役」で埋めない。
    if (row === undefined) return null;
    const parsed = activeAgentTokenSchema.safeParse({
      tokenId: row.tokenId,
      generation: row.generation,
      rotatedAt: row.rotatedAt.toISOString(),
    });
    if (!parsed.success) {
      throw UnreadableActiveTokenError.forReason(summarizeInvalidFields(parsed.error.issues));
    }
    return parsed.data;
  }

  async writeActive(active: ActiveAgentToken): Promise<ActiveAgentToken> {
    assertValidActiveToken(active);
    const rotatedAt = new Date(active.rotatedAt);
    await this.#db
      .insert(agentTokenActive)
      .values({
        id: ACTIVE_ID,
        tokenId: active.tokenId,
        generation: active.generation,
        rotatedAt,
      })
      .onConflictDoUpdate({
        target: agentTokenActive.id,
        set: { tokenId: active.tokenId, generation: active.generation, rotatedAt },
      });
    return active;
  }

  async writeSettings(settings: TokenRotationSettings): Promise<TokenRotationSettings> {
    const updatedAt = settings.updatedAt === undefined ? null : new Date(settings.updatedAt);
    await this.#db
      .insert(agentTokenSettings)
      .values({
        id: SETTINGS_ID,
        rotateOn: settings.rotateOn,
        cooldownMs: settings.cooldownMs,
        distribution: settings.distribution ?? null,
        updatedAt,
      })
      .onConflictDoUpdate({
        target: agentTokenSettings.id,
        set: {
          rotateOn: settings.rotateOn,
          cooldownMs: settings.cooldownMs,
          distribution: settings.distribution ?? null,
          updatedAt,
        },
      });
    return settings;
  }
}
