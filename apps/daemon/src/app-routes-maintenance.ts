import { VACUUM_FULL_TABLES } from '@alteroid/core';
import { Hono } from 'hono';
import { describeRoute } from 'hono-openapi';
import type { AppContext } from './app-context.js';
import type { AppDeps } from './app.js';
import {
  describeActor,
  errorResponse,
  invalidWith,
  jsonBody,
  jsonResponse,
  NO_ACCESS_GRANT_DESCRIPTION,
  REQUIRED_JSON_BODY,
} from './app-shared.js';
import type { AuthVariables } from './auth.js';
import {
  vacuumFullCancelResponseSchema,
  vacuumFullRequestedResponseSchema,
  vacuumFullRequestSchema,
  vacuumFullStateResponseSchema,
} from './openapi.js';

const NOT_AVAILABLE =
  'この構成（PostgreSQL ではない）では使えない（VACUUM FULL は PostgreSQL の表を縮める操作）';
const NOT_AVAILABLE_RESPONSE =
  '記憶の置き場が PostgreSQL ではない構成（fs など）。この口は使えない。';

// 資格は他の管理系の口（`/mcp-servers`・`/profile` など）と同じ: `authenticate` を通った人間（持ち主・許可されたアカウント）だけ。`read` のトークンと連携の鍵は既定で拒否される（許可表に載せない）。
export function maintenanceRoutes(ctx: AppContext, deps: AppDeps) {
  return (
    new Hono<{ Variables: AuthVariables }>()
      .get(
        '/maintenance/vacuum-full',
        describeRoute({
          tags: ['maintenance'],
          summary: '次の起動で打つ VACUUM FULL の印と、最後に打った結果を読む',
          responses: {
            200: jsonResponse(
              '立っている印（無ければ null）と、最後に打った結果（まだ打っていなければ null）。',
              vacuumFullStateResponseSchema,
            ),
            403: errorResponse(NO_ACCESS_GRANT_DESCRIPTION),
            501: errorResponse(NOT_AVAILABLE_RESPONSE),
          },
        }),
        async (c) => {
          if (deps.vacuumFull === undefined) return c.json({ error: NOT_AVAILABLE }, 501);
          return c.json(vacuumFullStateResponseSchema.parse(await deps.vacuumFull.read()));
        },
      )

      // 印を立てるだけで、いま打たない: 表が止まるのは次の起動の途中の1回だけ。自動では立てない（人間がこの口で立てたときだけ）。
      .post(
        '/maintenance/vacuum-full',
        describeRoute({
          tags: ['maintenance'],
          summary: '次の起動の途中で VACUUM FULL を1回打つ印を立てる',
          description:
            '人間が「次の起動で縮める」と立てたときだけ、デーモンが起動の途中（受け付けを始める前）に1回打つ。' +
            '自動では打たない。`availableBytes`（ボリュームの空き容量）は必須で、無ければ 400。' +
            '表ごとに、空き容量が表の今の大きさ以上のときだけ打ち、足りない表は飛ばす（小さい表から順）。' +
            '打つ前に印は下りるので、1回打てば繰り返さない。表は打っている間、読み書きとも止まる。' +
            'すでに印が立っていれば上書きする。',
          requestBody: REQUIRED_JSON_BODY,
          responses: {
            200: jsonResponse('印を立てた。', vacuumFullRequestedResponseSchema),
            400: errorResponse(
              '形が不正（空き容量が無い・正の整数でない、許可していない表、知らない欄）。印は立てていない。',
            ),
            403: errorResponse(NO_ACCESS_GRANT_DESCRIPTION),
            415: errorResponse('content-type が application/json ではない。'),
            501: errorResponse(NOT_AVAILABLE_RESPONSE),
          },
        }),
        jsonBody(
          vacuumFullRequestSchema,
          invalidWith(
            `VACUUM FULL の印の形が不正（空き容量 availableBytes は必須の正の整数、tables は ${VACUUM_FULL_TABLES.join('・')} から選ぶ。印は立てていない）`,
          ),
        ),
        async (c) => {
          if (deps.vacuumFull === undefined) return c.json({ error: NOT_AVAILABLE }, 501);
          const { availableBytes, tables } = c.req.valid('json');
          const mark = {
            tables: VACUUM_FULL_TABLES.filter((table) =>
              (tables ?? VACUUM_FULL_TABLES).includes(table),
            ),
            availableBytes,
            requestedBy: describeActor(c.get('principal')),
            requestedAt: ctx.clock().toISOString(),
          };
          // 日誌を先に書き、書けなければ印を立てずに 500（表を止める操作の印なので、記録の無い印を作らない）
          await deps.stores.journal.append({
            type: 'decision',
            decision: `次の起動で VACUUM FULL を打つ印を立てた（${mark.tables.join(', ')}）`,
            grounds: `${mark.requestedBy}（POST /maintenance/vacuum-full）。入れられた空き容量は ${String(availableBytes)} バイト。次の起動の途中で1回だけ打つ。`,
          });
          await deps.vacuumFull.request(mark);
          return c.json(vacuumFullRequestedResponseSchema.parse({ ok: true, mark }));
        },
      )

      .delete(
        '/maintenance/vacuum-full',
        describeRoute({
          tags: ['maintenance'],
          summary: '次の起動で打つ VACUUM FULL の印を下ろす',
          responses: {
            200: jsonResponse(
              '印を下ろした（`cancelled`）。立っていなければ `cancelled: false`。',
              vacuumFullCancelResponseSchema,
            ),
            403: errorResponse(NO_ACCESS_GRANT_DESCRIPTION),
            501: errorResponse(NOT_AVAILABLE_RESPONSE),
          },
        }),
        async (c) => {
          if (deps.vacuumFull === undefined) return c.json({ error: NOT_AVAILABLE }, 501);
          const cancelled = await deps.vacuumFull.cancel();
          if (cancelled) {
            await deps.stores.journal.append({
              type: 'decision',
              decision: '次の起動で VACUUM FULL を打つ印を下ろした',
              grounds: `${describeActor(c.get('principal'))}（DELETE /maintenance/vacuum-full）`,
            });
          }
          return c.json(vacuumFullCancelResponseSchema.parse({ ok: true, cancelled }));
        },
      )
  );
}
