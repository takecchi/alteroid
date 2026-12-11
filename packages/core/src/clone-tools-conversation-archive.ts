// 会話のアーカイブ／解除（conversation_archive / conversation_unarchive）の道具。
// `tools.ts` から呼ぶ（`createCloneTools` が並びのまま連結する）。このファイルから `tools.ts` を import しない（一方向）。
// 会話の**削除**の道具は作らない: 消すのは持ち主が決める（`DELETE /conversations/:id` はクローンへ出さない）。
//
// dryRun を持たない（Why not）: アーカイブは中身を消さず、`conversation_unarchive` に同じ id を渡せばまとめて戻せる。
// `task_set_status_many` が既定を試算にしているのは「まとめて開き直す口が無く撃ち間違えが実質戻せない」ためで、ここには当たらない。

import { z } from 'zod';
import {
  isConversationArchived,
  loadConversationArchiveView,
  type ConversationArchiveThrough,
  type ConversationArchiveView,
} from './conversation-archive.js';
import {
  readConversationLatestRow,
  writeConversationArchive,
} from './conversation-archive-apply.js';
import { describeMissingConversation } from './conversation-lookup.js';
import { readConversationPage, type ConversationCursor } from './conversation.js';
import { collapseErrorCause } from './error-cause.js';
import { hasNul, stripNulWellFormed } from './nul-guard.js';
import type { JournalEntryInput } from './schema.js';
import type { Stores } from './store.js';
import {
  describeArrayLengthViolation,
  describeBlankViolation,
  describeIntRangeViolation,
  describeStringArrayElementLengthViolation,
  describeStringLengthViolation,
  formatArrayLengthJa,
  formatIntRangeJa,
  formatStringLengthJa,
} from './tool-arg-checks.js';
import type { ToolContext, CloneToolsShared } from './clone-tools-context.js';
import { tool, text, appendJournalOrThrow } from './clone-tools-common.js';

/** 1回の呼びで渡せる会話 id の数（`conversationIds`）。日誌の1行・応答の1本に id を全部載せるので、溢れない大きさに留める。 */
export const CONVERSATION_ARCHIVE_IDS_MAX = 100;
/** `keepNewest` のときの1回の上限の最大・既定。 */
export const CONVERSATION_ARCHIVE_LIMIT_MAX = 100;

// 頁送りの1頁の大きさ（`readConversationPage` の `limit` の上限）と窓
const KEEP_NEWEST_PAGE = 200;
const KEEP_NEWEST_SCAN = 2_000;

interface ConversationArchiveInput {
  conversationIds: readonly string[] | undefined;
  keepNewest: number | undefined;
  limit: number | undefined;
  reason: string;
}

/**
 * `conversation_archive` の入力の検証。断るなら断り文を返し、通すなら `null`（断った回は何も書かない）。
 * 検査の流儀は `describeTaskStatusManyViolation` と同じ: 先に当たった違反だけを返す。
 */
export function describeConversationArchiveViolation(
  input: ConversationArchiveInput,
): string | null {
  const { conversationIds, keepNewest, limit, reason } = input;
  if ((conversationIds === undefined) === (keepNewest === undefined)) {
    return (
      (conversationIds === undefined
        ? 'conversationIds と keepNewest のどちらも渡されていない。'
        : 'conversationIds と keepNewest が両方渡されている。') +
      'どちらか**ちょうど片方**を渡すこと（id で指す／新しい N 件を残して他を対象にする）。**1件もアーカイブしていない。**'
    );
  }
  return (
    describeIntRangeViolation('keepNewest', keepNewest, { min: 0 }) ??
    describeIntRangeViolation('limit', limit, { min: 1, max: CONVERSATION_ARCHIVE_LIMIT_MAX }) ??
    describeArrayLengthViolation('conversationIds', conversationIds, {
      min: 1,
      max: CONVERSATION_ARCHIVE_IDS_MAX,
    }) ??
    describeStringArrayElementLengthViolation('conversationIds', conversationIds) ??
    describeStringLengthViolation('reason', reason, { min: 1 }) ??
    describeBlankViolation('reason', reason)
  );
}

export function describeConversationUnarchiveViolation(input: {
  conversationIds: readonly string[] | undefined;
  reason: string;
}): string | null {
  const { conversationIds, reason } = input;
  return (
    describeArrayLengthViolation('conversationIds', conversationIds, {
      min: 1,
      max: CONVERSATION_ARCHIVE_IDS_MAX,
    }) ??
    describeStringArrayElementLengthViolation('conversationIds', conversationIds) ??
    describeStringLengthViolation('reason', reason, { min: 1 }) ??
    describeBlankViolation('reason', reason)
  );
}

type Verdict =
  | { kind: 'target'; id: string; through: ConversationArchiveThrough }
  | { kind: 'already'; id: string }
  | { kind: 'missing'; id: string; message: string }
  | { kind: 'unreadable'; id: string };

// 書く前に全件を判定する: 途中まで書いてから「この id は無かった」と分かると、日誌の「アーカイブする」の一覧が嘘になる
async function judgeForArchive(
  stores: Stores,
  view: ConversationArchiveView,
  id: string,
): Promise<Verdict> {
  // NUL を含む id は会話 id ではない: 記録の鍵に使えず（ストアが断る）、日誌へ引く前に外す
  if (hasNul(id)) {
    return {
      kind: 'missing',
      id,
      message: `会話 id に NUL を含む値は使えない（会話 ${JSON.stringify(id)} は無い）。`,
    };
  }
  const latest = await readConversationLatestRow(stores.journal, id);
  if (latest.kind === 'not_found') {
    return { kind: 'missing', id, message: describeMissingConversation(id, latest.lookup) };
  }
  if (latest.kind === 'unreadable') return { kind: 'unreadable', id };
  if (isConversationArchived(view, id, latest.through.id)) return { kind: 'already', id };
  return { kind: 'target', id, through: latest.through };
}

function dedupe(ids: readonly string[]): { ids: string[]; folded: number } {
  const unique = [...new Set(ids)];
  return { ids: unique, folded: ids.length - unique.length };
}

/**
 * アーカイブ済みでない会話を新しい順に `need` 件まで集める（一覧 `GET /conversations?archived=exclude` と同じ並び）。
 * `until` は渡さない: `readConversationPage` は `until` と `archiveView` を併用できない。
 */
async function collectNewestNotArchived(
  stores: Stores,
  view: ConversationArchiveView,
  need: number,
): Promise<{ ids: string[]; stalled: boolean }> {
  const ids: string[] = [];
  let cursor: ConversationCursor | undefined;
  for (;;) {
    const page = await readConversationPage(stores.journal, {
      limit: KEEP_NEWEST_PAGE,
      scan: KEEP_NEWEST_SCAN,
      ...(cursor === undefined ? {} : { cursor }),
      archiveView: view,
      archived: 'exclude',
    });
    for (const conversation of page.conversations) ids.push(conversation.conversationId);
    if (ids.length >= need || page.next === null) return { ids, stalled: false };
    // 継続点が進まない頁は打ち切る: 同じ頁を読み続けて呼びが終わらなくなるため
    if (cursor !== undefined && page.next.id === cursor.id) return { ids, stalled: true };
    cursor = page.next;
  }
}

function idLine(label: string, ids: readonly string[], note?: string): string[] {
  return ids.length === 0
    ? []
    : [`${label}（${ids.length} 件${note === undefined ? '' : `。${note}`}）: ${ids.join(' ')}`];
}

function renderViewUnreadable(view: ConversationArchiveView): string[] {
  return view.unreadable === undefined
    ? []
    : [
        `⚠ アーカイブの記録が読めない（${view.unreadable}）。どれもアーカイブ済みでないとして扱った` +
          '（「すでにアーカイブ済み」の判定は効いていない）。',
      ];
}

function renderVerdictLines(verdicts: {
  already: readonly Verdict[];
  missing: readonly Extract<Verdict, { kind: 'missing' }>[];
  unreadable: readonly Verdict[];
}): string[] {
  return [
    ...idLine(
      'すでにアーカイブ済み',
      verdicts.already.map((v) => v.id),
      '記録は書き直していない',
    ),
    ...(verdicts.missing.length === 0
      ? []
      : [
          `会話が無い（${verdicts.missing.length} 件。何もしていない）:`,
          ...verdicts.missing.map((v) => `  ${v.id}: ${v.message}`),
        ]),
    ...idLine(
      '最新の発言が読めない',
      verdicts.unreadable.map((v) => v.id),
      '形が合わない壊れた行。記録は動かしていない',
    ),
  ];
}

function partitionVerdicts(verdicts: readonly Verdict[]) {
  return {
    targets: verdicts.filter((v): v is Extract<Verdict, { kind: 'target' }> => v.kind === 'target'),
    already: verdicts.filter((v) => v.kind === 'already'),
    missing: verdicts.filter(
      (v): v is Extract<Verdict, { kind: 'missing' }> => v.kind === 'missing',
    ),
    unreadable: verdicts.filter((v) => v.kind === 'unreadable'),
  };
}

function buildArchiveJournalEntry(args: {
  ids: readonly string[];
  reason: string;
  selector: string;
}): JournalEntryInput {
  return {
    type: 'decision',
    decision:
      `会話をアーカイブする（${args.ids.length} 件）: ${args.reason}\n` +
      `選び方: ${args.selector}\n` +
      `id: ${args.ids.join(' ')}`,
    grounds:
      '自分で conversation_archive して会話を一覧から隠した（中身は消していない。人間はこれを読んで後から否定する）',
  };
}

// 日誌は書けたのに記録が途中で落ちた回: 書けた id と書けていない id を先頭に出す（日誌には全件が「アーカイブする」として載っている）
function renderPartialStop(args: {
  verb: 'アーカイブ' | 'アーカイブの解除';
  written: readonly string[];
  unwritten: readonly string[];
  cause: unknown;
}): string[] {
  const { verb, written, unwritten, cause } = args;
  return [
    `⚠⚠ ${verb}は途中で止まった（${written.length}/${written.length + unwritten.length} 件）。日誌には全件が「${verb}する」として載っているが、実際に済んだのは下の ${written.length} 件だけ。`,
    `書けた id: ${written.length === 0 ? '（無し）' : written.join(' ')}`,
    `書けていない id: ${unwritten.join(' ')}`,
    `理由: ${collapseErrorCause(cause)}`,
    `同じ呼びをもう一度すれば続きを処理できる（済んだ分は再度書き直されても同じ）。`,
  ];
}

// 道具の本体は2つ。どちらも「判定 → 日誌 → 記録」の順（記録を書く前に日誌を書く）
export function conversationArchiveTools(_context: ToolContext, shared: CloneToolsShared) {
  const { stores } = shared;
  return [
    tool(
      'conversation_archive',
      [
        '人間の会話の一覧から会話を**隠す**（アーカイブ）。**中身は何も消さない**: 会話・日誌・conversation_read で読めるものは変わらない。',
        '新しい発言が来れば（人間でもクローンからでも）その会話は自動でアーカイブ済みでなくなり、一覧へ戻る。',
        '戻すには conversation_unarchive に同じ id を渡す。会話を**消す**道具は無い（消すのは持ち主が決める）。',
        '選び方は**ちょうど片方**: conversationIds（完全一致の id。前方一致は受けない）か、',
        'keepNewest（アーカイブ済みでない会話を新しい順に並べ、先頭の keepNewest 件を残して、その先を対象にする）。',
        'アーカイブする対象は書く前に全件を判定し、すでにアーカイブ済み・会話が無い・最新の発言が読めないものは件ごとに分けて返す（記録は書かない）。',
        '**試算（dryRun）は無い**: 中身を消さず、conversation_unarchive でまとめて戻せるため。',
        'アーカイブした id は全部日誌に残る（記録を書く前に1行）。reason は人間が読んで後から否定する。',
      ].join(''),
      {
        conversationIds: z
          .array(z.string())
          .optional()
          .describe(
            `例 {"conversationIds":["c-1"]}。配列で渡し、値は引用符で囲む。` +
              `対象の会話 id の**完全一致**（配列は${formatArrayLengthJa({ min: 1, max: CONVERSATION_ARCHIVE_IDS_MAX })}、各要素は${formatStringLengthJa({ min: 1 })}。重複は1つに畳む）。` +
              'keepNewest とはちょうど片方だけ渡す',
          ),
        keepNewest: z
          .number()
          .optional()
          .describe(
            `アーカイブ済みでない会話を新しい順に並べ、先頭のこの件数を残して、その先を対象にする（${formatIntRangeJa({ min: 0 })}。0 なら全部が対象）。` +
              'conversationIds とはちょうど片方だけ渡す',
          ),
        limit: z
          .number()
          .optional()
          .describe(
            `keepNewest のときの1回の上限（${formatIntRangeJa({ min: 1, max: CONVERSATION_ARCHIVE_LIMIT_MAX })}。省略すると ${CONVERSATION_ARCHIVE_LIMIT_MAX}）。**新しい側から**対象にする。` +
              '残りがあれば応答がそう言うので、同じ keepNewest でもう一度呼べば続きを処理できる。conversationIds のときは効かない（断らない）',
          ),
        reason: z
          .string()
          .describe(
            `なぜアーカイブしてよいと判断したか（${formatStringLengthJa({ min: 1 })}）。日誌に残り、人間はこれを読んで後から否定する`,
          ),
      },
      async ({ conversationIds, keepNewest, limit, reason: rawReason }) => {
        const violation = describeConversationArchiveViolation({
          conversationIds,
          keepNewest,
          limit,
          reason: rawReason,
        });
        if (violation !== null) return text(violation);
        // 日誌・出力で同じ文字列にするため、検証のあとで先に落とす
        const reason = stripNulWellFormed(rawReason);
        const effectiveLimit = limit ?? CONVERSATION_ARCHIVE_LIMIT_MAX;

        const view = await loadConversationArchiveView(stores.conversationArchives);

        // 1. 候補を決める
        let candidateIds: string[];
        let selector: string;
        const notes: string[] = [];
        let keepSummary: string[] = [];
        if (conversationIds !== undefined) {
          const unique = dedupe(conversationIds);
          candidateIds = unique.ids;
          selector = 'conversationIds 指定';
          if (unique.folded > 0) {
            notes.push(
              `重複した id を畳んだ（渡された ${conversationIds.length} 件 → ${unique.ids.length} 件）。`,
            );
          }
          if (limit !== undefined) {
            notes.push(`（limit=${limit} は conversationIds のときは効かない。使っていない）`);
          }
        } else {
          const keep = keepNewest ?? 0;
          const collected = await collectNewestNotArchived(stores, view, keep + effectiveLimit + 1);
          const beyond = collected.ids.slice(keep);
          candidateIds = beyond.slice(0, effectiveLimit);
          const cut = beyond.length > effectiveLimit;
          selector = `keepNewest=${keep}（limit=${effectiveLimit}）`;
          keepSummary = [
            `アーカイブ済みでない会話を新しい順に ${Math.min(keep, collected.ids.length)} 件残し、その先の ${candidateIds.length} 件を対象にした` +
              `（keepNewest=${keep}）。`,
            ...(cut
              ? [
                  `1回の上限（${effectiveLimit} 件）に当たったので、**少なくとも 1 件が残っている**（アーカイブ済みでない会話が、残した ${keep} 件のほかにまだ在る）。` +
                    `**同じ keepNewest=${keep} でもう一度呼べば続きを処理できる。**`,
                ]
              : []),
            ...(collected.stalled
              ? [
                  '⚠ 一覧の頁送りが進まなかったので、ここまでで打ち切った（対象を取りこぼしているかもしれない。もう一度呼べば続きが取れるかを見ること）。',
                ]
              : []),
          ];
        }

        // 2. 書く前に全件を判定する
        const verdicts: Verdict[] = [];
        for (const id of candidateIds) verdicts.push(await judgeForArchive(stores, view, id));
        const { targets, already, missing, unreadable } = partitionVerdicts(verdicts);
        const tail = [
          ...renderVerdictLines({ already, missing, unreadable }),
          ...keepSummary,
          ...notes,
        ];
        const unreadableView = renderViewUnreadable(view);

        if (targets.length === 0) {
          return text(
            [
              `**1 件もアーカイブしていない**（理由: ${reason}）。`,
              ...unreadableView,
              ...tail,
            ].join('\n'),
          );
        }

        // 3. 日誌（記録を書く前に1行）。落ちたら記録は1件も書かない（`act-not-performed`）
        const targetIds = targets.map((t) => t.id);
        await appendJournalOrThrow(
          'conversation_archive',
          stores.journal,
          buildArchiveJournalEntry({ ids: targetIds, reason, selector }),
          'act-not-performed',
        );

        // 4. 記録を書く
        const written: string[] = [];
        try {
          for (const target of targets) {
            await writeConversationArchive(stores.conversationArchives, target.id, target.through);
            written.push(target.id);
          }
        } catch (error) {
          return text(
            [
              ...renderPartialStop({
                verb: 'アーカイブ',
                written,
                unwritten: targetIds.slice(written.length),
                cause: error,
              }),
              ...unreadableView,
              ...tail,
            ].join('\n'),
          );
        }
        return text(
          [
            `**${written.length} 件をアーカイブした**（理由: ${reason}）。一覧から隠しただけで中身は消していない。` +
              '新しい発言が来ればその会話は自動で一覧へ戻る。戻すには conversation_unarchive に id を渡す。',
            ...unreadableView,
            ...idLine('アーカイブした', written),
            ...tail,
          ].join('\n'),
        );
      },
    ),

    tool(
      'conversation_unarchive',
      [
        '会話のアーカイブを解除して、人間の会話の一覧へ戻す。conversation_archive の逆。会話の中身には触れない。',
        'もともとアーカイブ済みでなかった会話・存在しない会話を渡しても断らない（件ごとに「もともとアーカイブ済みでなかった」と返す。冪等）。',
        '解除した id は全部日誌に残る（記録を消す前に1行）。',
      ].join(''),
      {
        conversationIds: z
          .array(z.string())
          .describe(
            `例 {"conversationIds":["c-1"]}。配列で渡し、値は引用符で囲む。` +
              `解除する会話 id の**完全一致**（配列は${formatArrayLengthJa({ min: 1, max: CONVERSATION_ARCHIVE_IDS_MAX })}、各要素は${formatStringLengthJa({ min: 1 })}。重複は1つに畳む）`,
          ),
        reason: z
          .string()
          .describe(
            `なぜ一覧へ戻すか（${formatStringLengthJa({ min: 1 })}）。日誌に残り、人間はこれを読んで後から否定する`,
          ),
      },
      async ({ conversationIds, reason: rawReason }) => {
        const violation = describeConversationUnarchiveViolation({
          conversationIds,
          reason: rawReason,
        });
        if (violation !== null) return text(violation);
        const reason = stripNulWellFormed(rawReason);
        const view = await loadConversationArchiveView(stores.conversationArchives);
        const unique = dedupe(conversationIds);

        const released: string[] = [];
        const notArchived: { id: string; message?: string }[] = [];
        for (const id of unique.ids) {
          if (hasNul(id)) {
            notArchived.push({
              id,
              message: `会話 id に NUL を含む値は使えない（会話 ${JSON.stringify(id)} は無い）。`,
            });
            continue;
          }
          const latest = await readConversationLatestRow(stores.journal, id);
          if (latest.kind === 'not_found') {
            notArchived.push({ id, message: describeMissingConversation(id, latest.lookup) });
          } else if (latest.kind === 'unreadable') {
            // 最新の発言が読めないと一致を確かめられない: 記録が在れば消す（解除は冪等で、記録が在るのは一度アーカイブした印）
            if (Object.hasOwn(view.records, id)) released.push(id);
            else notArchived.push({ id, message: '最新の発言が読めない（記録も無い）。' });
          } else if (isConversationArchived(view, id, latest.through.id)) {
            released.push(id);
          } else {
            notArchived.push({ id });
          }
        }
        const unreadableView = renderViewUnreadable(view);
        const tail = [
          ...(notArchived.length === 0
            ? []
            : [
                `もともとアーカイブ済みでなかった（${notArchived.length} 件）:`,
                ...notArchived.map(
                  (n) => `  ${n.id}${n.message === undefined ? '' : `: ${n.message}`}`,
                ),
              ]),
          ...(unique.folded > 0
            ? [
                `重複した id を畳んだ（渡された ${conversationIds.length} 件 → ${unique.ids.length} 件）。`,
              ]
            : []),
        ];

        if (released.length > 0) {
          await appendJournalOrThrow(
            'conversation_unarchive',
            stores.journal,
            {
              type: 'decision',
              decision:
                `会話のアーカイブを解除する（${released.length} 件）: ${reason}\n` +
                `id: ${released.join(' ')}`,
              grounds:
                '自分で conversation_unarchive して会話を一覧へ戻した（人間はこれを読んで後から否定する）',
            },
            'act-not-performed',
          );
        }
        // 「もともとアーカイブ済みでなかった」id には `unarchive` を呼ばない: 呼んでも害は無い（冪等）が、日誌に載せていない記録の削除を作らないため
        const written: string[] = [];
        try {
          for (const id of released) {
            await stores.conversationArchives.unarchive(id);
            written.push(id);
          }
        } catch (error) {
          return text(
            [
              ...renderPartialStop({
                verb: 'アーカイブの解除',
                written,
                unwritten: released.slice(written.length),
                cause: error,
              }),
              ...unreadableView,
              ...tail,
            ].join('\n'),
          );
        }
        return text(
          [
            written.length === 0
              ? `**1 件も解除していない**（理由: ${reason}）。どれももともとアーカイブ済みでなかった。`
              : `**${written.length} 件のアーカイブを解除した**（理由: ${reason}）。会話は一覧へ戻った。`,
            ...unreadableView,
            ...idLine('解除した', written),
            ...tail,
          ].join('\n'),
        );
      },
    ),
  ];
}
