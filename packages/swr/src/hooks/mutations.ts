// 楽観更新はしない: 拒否された操作が成功したように見える瞬間ができるため。
// 例外は useRecordOwnMessage だけ: POST /chat は拒否が無く、SSE の往復を待つと送信のたびに一覧の反映が遅れる
import { useCallback } from 'react';
import { type Arguments, useSWRConfig } from 'swr';

import { clipWithEllipsis } from '@alteroid/core/excerpt';

import { ApiError, expectOk, unwrap, uploadAttachment, useApi } from '../api';
import type {
  AccessTokenInput,
  AccessTokenIssued,
  AgentTokenView,
  AttachmentList,
  ApprovalSelection,
  ConversationArchiveResult,
  ConversationDeleteResult,
  ConversationSummary,
  ConversationUnarchiveResult,
  EnvVarScope,
  InboxEventType,
  InboxRemoveManyResult,
  IntegrationKeyInput,
  IntegrationKeyIssued,
  McpServers,
  MemoryDocument,
  McpServersState,
  McpServersUpdateResult,
  ModelSettingRefused,
  ModelSettingSaved,
  ModelSettingsState,
  PluginInstallResult,
  PluginPreview,
  PluginPreviewRequest,
  PluginRemoveResult,
  PluginScope,
  Practice,
  ProfileScope,
  ProfileUpdateResult,
  ScheduleEntry,
  ScheduleSpec,
  Task,
  TaskPlacementInput,
  TokenRotationSettings,
  WorkspaceResetSummary,
} from '@alteroid/logic';
import { saveChatDraft, saveChatDraftMark } from '@alteroid/logic';

import {
  forgetOwnDeletedConversation,
  isConversationKeyOf,
  isKeyOfType,
  KEY,
  rememberOwnDeletedConversation,
} from './queries';
import { writeThenRefresh } from './write-then-refresh';
import {
  answerWithin,
  APPROVAL_ANSWER_TIMEOUT_MS,
  APPROVALS_ANSWER_TIMEOUT_MS,
  APPROVALS_REFRESH_WAIT_MS,
  refreshWithin,
} from './approval-answer-deadline';

export function useRecordOwnMessage() {
  const { mutate } = useSWRConfig();
  return useCallback(
    (conversationId: string, text: string) => {
      const now = new Date().toISOString();
      const shortened = roughPreview(text);
      // アーカイブ済みだけの一覧には足さない: 新しい発言が来た会話はアーカイブから外れるので、そちらからは外す（下）
      void mutate(
        (key) => isKeyOfType(key, 'conversations') && !isArchivedOnlyKey(key),
        (
          current:
            | {
                conversations: ConversationSummary[];
                scanned: number;
                reachedStart: boolean;
                hiddenByLimit: number;
              }
            | undefined,
        ) => {
          // まだ一度も取得していないキャッシュに勝手に値を作らない。
          if (current === undefined) return current;

          const index = current.conversations.findIndex(
            (conversation) => conversation.conversationId === conversationId,
          );

          if (index === -1) {
            const inserted: ConversationSummary = {
              conversationId,
              startedAt: now,
              updatedAt: now,
              messages: 1,
              preview: shortened,
              unreadCount: 0,
              readThrough: now,
              archived: false,
            };
            return { ...current, conversations: [inserted, ...current.conversations] };
          }

          const existing = current.conversations[index];
          if (existing === undefined) return current;
          const updated: ConversationSummary = {
            ...existing,
            updatedAt: now,
            preview: shortened,
            messages: existing.messages + 1,
          };
          const rest = current.conversations.filter((_, i) => i !== index);
          return { ...current, conversations: [updated, ...rest] };
        },
        { revalidate: false },
      );
      void mutate(
        (key) => isKeyOfType(key, 'conversations') && isArchivedOnlyKey(key),
        (current: { conversations: ConversationSummary[] } | undefined) =>
          current === undefined
            ? current
            : {
                ...current,
                conversations: current.conversations.filter(
                  (conversation) => conversation.conversationId !== conversationId,
                ),
              },
        { revalidate: false },
      );
      // サーバの値（アーカイブ済みの判定は最新行 id の一致）が正本: 新しい発言が積まれるとサーバ側でアーカイブが外れるので、
      // 開いている会話の詳細（ヘッダーの archived）を取り直す。推測だけだと、アーカイブ済みの会話へ送ってもヘッダーが「アーカイブを解除」のまま残る。
      // 一覧は取り直さない: 上の書き換えが即座の見た目を持ち、日誌の購読が exchange で取り直す。ここで取り直すと、書き換えた抜粋を応答がまだ追いついていない一覧で上書きしうる（chat.test.tsx の「送ると、会話一覧にその抜粋が即座に現れる」）
      void mutate((key) => isConversationKeyOf(key, conversationId));
    },
    [mutate],
  );
}

function isArchivedOnlyKey(key: unknown): boolean {
  return (key as { archived?: unknown }).archived === 'only';
}

// サーバの `preview()`（`packages/core/src/conversation.ts`）の写し: 切り方がずれると、反映された瞬間に抜粋の見た目が飛ぶ
function roughPreview(text: string): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  return clipWithEllipsis(flat, 80);
}

export class MemoryConflictError extends ApiError {
  readonly current: { document: MemoryDocument; version: string } | null;

  constructor(message: string, current: { document: MemoryDocument; version: string } | null) {
    super(409, message);
    this.name = 'MemoryConflictError';
    this.current = current;
  }
}

// 版の衝突（記憶・やり方の 409）は、一覧を取り直してから `current` ごと投げる。4か所に同じ形を書くと、取り直す鍵や文言のどれかだけがずれる
async function throwIfVersionConflict<Current>(
  result: { response: Response; error?: unknown },
  refresh: () => Promise<unknown>,
  fallbackMessage: string,
  toError: (message: string, current: Current | null) => ApiError,
): Promise<void> {
  if (result.response.status !== 409 || result.error === undefined) return;
  await refresh();
  const body = result.error as { error?: string; current?: Current | null };
  throw toError(body.error ?? fallbackMessage, body.current ?? null);
}

export function useSaveMemory() {
  const api = useApi();
  const { mutate } = useSWRConfig();
  return useCallback(
    async (slug: string, content: string, ifMatch?: string | null) => {
      const result = await api.api.PUT('/memory/{slug}', {
        params: { path: { slug } },
        body: ifMatch === undefined ? { content } : { content, ifMatch },
      });
      await throwIfVersionConflict(
        result,
        () => Promise.all([mutate(KEY.memory), mutate(KEY.memoryDoc(slug))]),
        '記憶が読んだ後に変わっている',
        (message, current: { document: MemoryDocument; version: string } | null) =>
          new MemoryConflictError(message, current),
      );
      const saved = unwrap(result);
      await Promise.all([mutate(KEY.memory), mutate(KEY.memoryDoc(slug))]);
      return { document: saved.document, version: saved.version };
    },
    [api, mutate],
  );
}

export function useDeleteMemory() {
  const api = useApi();
  const { mutate } = useSWRConfig();
  return useCallback(
    async (slug: string, ifMatch?: string) => {
      const result = await api.api.DELETE('/memory/{slug}', {
        params: { path: { slug }, query: ifMatch === undefined ? {} : { ifMatch } },
      });
      await throwIfVersionConflict(
        result,
        () => Promise.all([mutate(KEY.memory), mutate(KEY.memoryDoc(slug))]),
        '記憶が読んだ後に変わっている',
        (message, current: { document: MemoryDocument; version: string } | null) =>
          new MemoryConflictError(message, current),
      );
      unwrap(result);
      await mutate(KEY.memory);
    },
    [api, mutate],
  );
}

export class PracticeConflictError extends ApiError {
  readonly current: { practice: Practice; version: string } | null;

  constructor(message: string, current: { practice: Practice; version: string } | null) {
    super(409, message);
    this.name = 'PracticeConflictError';
    this.current = current;
  }
}

export function useSavePractice() {
  const api = useApi();
  const { mutate } = useSWRConfig();
  return useCallback(
    async (slug: string, kind: string, title: string, content: string, ifMatch?: string | null) => {
      const result = await api.api.PUT('/practices/{slug}', {
        params: { path: { slug } },
        body: ifMatch === undefined ? { kind, title, content } : { kind, title, content, ifMatch },
      });
      await throwIfVersionConflict(
        result,
        () => Promise.all([mutate(KEY.practices), mutate(KEY.practice(slug))]),
        'やり方が読んだ後に変わっている',
        (message, current: { practice: Practice; version: string } | null) =>
          new PracticeConflictError(message, current),
      );
      const saved = unwrap(result);
      await Promise.all([
        mutate(KEY.practices),
        mutate(KEY.practice(slug)),
        mutate(KEY.practiceVersions(slug)),
      ]);
      return { practice: saved.practice, version: saved.version };
    },
    [api, mutate],
  );
}

export function useDeletePractice() {
  const api = useApi();
  const { mutate } = useSWRConfig();
  return useCallback(
    async (slug: string, ifMatch?: string) => {
      const result = await api.api.DELETE('/practices/{slug}', {
        params: { path: { slug }, query: ifMatch === undefined ? {} : { ifMatch } },
      });
      await throwIfVersionConflict(
        result,
        () => Promise.all([mutate(KEY.practices), mutate(KEY.practice(slug))]),
        'やり方が読んだ後に変わっている',
        (message, current: { practice: Practice; version: string } | null) =>
          new PracticeConflictError(message, current),
      );
      unwrap(result);
      await Promise.all([mutate(KEY.practices), mutate(KEY.practiceVersions(slug))]);
    },
    [api, mutate],
  );
}

function useRefreshApprovals() {
  const { mutate } = useSWRConfig();
  return useCallback(
    () => refreshWithin(mutate(KEY.approvals), APPROVALS_REFRESH_WAIT_MS),
    [mutate],
  );
}

export function useAnswerApproval() {
  const api = useApi();
  const refreshApprovals = useRefreshApprovals();
  return useCallback(
    async (id: string, answer: string | undefined, selections?: ApprovalSelection[]) => {
      // 失敗しても取り直す（409 に限らない）: 裏で先に片付いていると、例外で抜けた分カードが未回答の見た目で残るため
      await writeThenRefresh(async () => {
        await answerWithin(APPROVAL_ANSWER_TIMEOUT_MS, (signal) =>
          api.api
            .POST('/approvals/{id}/answer', {
              params: { path: { id } },
              body: {
                ...(answer === undefined ? {} : { answer }),
                ...(selections === undefined ? {} : { selections }),
              },
              signal,
            })
            .then(unwrap),
        );
      }, refreshApprovals);
    },
    [api, refreshApprovals],
  );
}

export function useAnswerApprovals() {
  const api = useApi();
  const refreshApprovals = useRefreshApprovals();
  return useCallback(
    async (answers: { id: string; answer?: string; selections?: ApprovalSelection[] }[]) => {
      // 失敗しても取り直す: 届いて応答だけ失われた書き込みは、取り直さないとカードが未回答のまま残り、送り直しが 409 になるため
      const post = () =>
        answerWithin(APPROVALS_ANSWER_TIMEOUT_MS, (signal) =>
          api.api.POST('/approvals/answer', { body: { answers }, signal }).then(unwrap),
        );
      let results: Awaited<ReturnType<typeof post>>['results'] = [];
      await writeThenRefresh(async () => {
        ({ results } = await post());
      }, refreshApprovals);
      return results;
    },
    [api, refreshApprovals],
  );
}

// task の束（一覧の2つの表示と詳細）を丸ごと取り直す: 閉じる・動かす・開き直すは一覧の見え方（どの欄に居るか・並び）を変え、詳細の状態も変えるため
function useRefreshTasks() {
  const { mutate } = useSWRConfig();
  return useCallback(() => mutate((key) => isKeyOfType(key, 'tasks')), [mutate]);
}

export type TaskPlacement = TaskPlacementInput;

/** 積んだ行の id を返す。閉じる・動かすの宛先になる。 */
export function usePushTask() {
  const api = useApi();
  const refresh = useRefreshTasks();
  return useCallback(
    async (input: { title: string; body: string; placement?: TaskPlacement }) => {
      let id = '';
      await writeThenRefresh(async () => {
        const result = await api.api.POST('/tasks', { body: input });
        id = unwrap(result).id;
      }, refresh);
      return id;
    },
    [api, refresh],
  );
}

export function useCloseTask() {
  const api = useApi();
  const refresh = useRefreshTasks();
  return useCallback(
    async (id: string, status: 'done' | 'cancelled', reason: string) => {
      await writeThenRefresh(async () => {
        expectOk(
          await api.api.POST('/tasks/{id}/close', {
            params: { path: { id } },
            body: { status, reason },
          }),
        );
      }, refresh);
    },
    [api, refresh],
  );
}

export function useReopenTask() {
  const api = useApi();
  const refresh = useRefreshTasks();
  return useCallback(
    async (id: string, reason: string) => {
      await writeThenRefresh(async () => {
        expectOk(
          await api.api.POST('/tasks/{id}/reopen', {
            params: { path: { id } },
            body: { reason },
          }),
        );
      }, refresh);
    },
    [api, refresh],
  );
}

export function useMoveTask() {
  const api = useApi();
  const refresh = useRefreshTasks();
  return useCallback(
    async (id: string, placement: TaskPlacement) => {
      await writeThenRefresh(async () => {
        expectOk(
          await api.api.POST('/tasks/{id}/move', {
            params: { path: { id } },
            body: { placement },
          }),
        );
      }, refresh);
    },
    [api, refresh],
  );
}

// 可否をここで先回りして弾かない: サーバの規則（human 起点の開いた行だけ）を写すと、サーバ側の線が変わった日に画面だけがずれるため
/** 読んだ版（`editedAt ?? createdAt`）と違うと断られた。`current` はいまの行。 */
export class TaskConflictError extends ApiError {
  readonly current: Task;

  constructor(message: string, current: Task) {
    super(409, message);
    this.name = 'TaskConflictError';
    this.current = current;
  }
}

// 版の衝突は本文に `current` の鍵があるかで見分ける: 閉じ済み・読めない行の 409 は `{ error }` だけで、混ぜると「下書きを新しい版に載せ直す」を勧めてしまう。
// `ifMatch` を送らない呼び出しは後勝ち
export function useEditTask() {
  const api = useApi();
  const refresh = useRefreshTasks();
  return useCallback(
    async (id: string, change: { title?: string; body?: string }, ifMatch?: string) => {
      await writeThenRefresh(async () => {
        const result = await api.api.PATCH('/tasks/{id}', {
          params: { path: { id } },
          body: ifMatch === undefined ? change : { ...change, ifMatch },
        });
        if (result.response.status === 409 && typeof result.error === 'object') {
          const conflict = result.error as { error?: string; current?: Task } | null;
          if (conflict !== null && conflict.current !== undefined && conflict.current !== null) {
            throw new TaskConflictError(
              conflict.error ?? '読んだ後に変わっている',
              conflict.current,
            );
          }
        }
        expectOk(result);
      }, refresh);
    },
    [api, refresh],
  );
}

export function useSendManagerMessage() {
  const api = useApi();
  const { mutate } = useSWRConfig();
  return useCallback(
    async (
      id: string,
      body: {
        text: string;
        requestId?: string;
        decision?: 'allow' | 'deny';
        // 確認への回答（requestId / decision あり）には添えない（デーモンが 400 を返す）
        attachments?: string[];
      },
    ) => {
      const result = await api.api
        .POST('/managers/{id}/messages', { params: { path: { id } }, body })
        .then(unwrap);
      await Promise.all([mutate((key) => isKeyOfType(key, 'managers')), mutate(KEY.manager(id))]);
      return result;
    },
    [api, mutate],
  );
}

// 理由が無くても本文 `{}` を送る: DELETE だがサーバ側に json バリデータが付いており、無いと 400 になるため
export function useAbortManager() {
  const api = useApi();
  const { mutate } = useSWRConfig();
  return useCallback(
    async (id: string, reason?: string) => {
      const result = await api.api
        .DELETE('/managers/{id}', {
          params: { path: { id } },
          body: reason === undefined || reason === '' ? {} : { reason },
        })
        .then(unwrap);
      await Promise.all([mutate((key) => isKeyOfType(key, 'managers')), mutate(KEY.manager(id))]);
      return result;
    },
    [api, mutate],
  );
}

export function useRunSchedule() {
  const api = useApi();
  const { mutate } = useSWRConfig();
  return useCallback(
    async (kind: string) => {
      // `body: {}` を送る: これがあると openapi-fetch が `content-type: application/json` を付け、デーモンの門番（`deliberateClient`）を通る
      await api.api
        .POST('/schedule/{kind}/run', { params: { path: { kind } }, body: {} })
        .then(unwrap);
      await mutate(KEY.schedule);
    },
    [api, mutate],
  );
}

export interface ScheduleCurrent {
  request: string;
  spec: ScheduleSpec;
  updatedAt: string;
}

// 周期の形は API の型のまま受ける: 画面で daily / every / cron を組み直すと、値が増えたときにここだけ古くなる
export function useCreateSchedule() {
  const api = useApi();
  const { mutate } = useSWRConfig();
  return useCallback(
    async (
      body: {
        kind: string;
        request: string;
        spec:
          | { type: 'daily'; at: string }
          | { type: 'every'; minutes: number }
          | { type: 'cron'; expression: string };
      },
      ifMatch?: string | null,
    ) => {
      // ifMatch を分岐せず常に渡す: undefined は JSON に載らず、省略（後勝ち）のままになるため
      const result = await api.api.POST('/schedule', { body: { ...body, ifMatch } });
      const failed = result.error as { current?: ScheduleCurrent | null } | undefined;
      // `current` の鍵が在るものだけを版の衝突にする: 予約名・読めない形の予定の 409 は `{ error }` だけで、同じ扱いにすると別の失敗を「読んだ後に変わった」と案内するため
      if (result.response.status === 409 && failed !== undefined && 'current' in failed) {
        await mutate(KEY.schedule);
        // 例外にせず値で返す: 衝突は下書きを残して続きの操作を促す通常の分岐で、失敗の表示に流れないようにするため
        return { conflict: { current: failed.current ?? null } };
      }
      unwrap(result);
      // 応答には版が無いので読み直した一覧から取る: 保存後に打ち足した分の次の保存が、自分の保存と衝突しないようにするため
      const fresh = await mutate<{ entries: ScheduleEntry[] }>(KEY.schedule);
      return { updatedAt: fresh?.entries.find((entry) => entry.kind === body.kind)?.updatedAt };
    },
    [api, mutate],
  );
}

/** `DELETE /schedule/{kind}` が 409 を返した（見た後に、その依頼がほかで書き換えられた。外していない）。投げる前に一覧を取り直してある。 */
class ScheduleRemoveConflictError extends ApiError {
  constructor() {
    super(
      409,
      '見た後に、この予定はほかで書き換えられたので、外していない（一覧を読み直した）。いまの内容を確かめてから、もう一度外す',
    );
    this.name = 'ScheduleRemoveConflictError';
  }
}

// 既定の定期ジョブの名前をここへ書き写さない: 数え上げを持つのは `RESERVED_SCHEDULE_KINDS` だけにするため
// `ifMatch` は一覧で見た `updatedAt`（#4599）。読めない行を外すときは版が無いので省く
export function useRemoveSchedule() {
  const api = useApi();
  const { mutate } = useSWRConfig();
  return useCallback(
    async (kind: string, ifMatch?: string) => {
      // `body` を必ず送る: 門番（`deliberateClient`）が `content-type: application/json` を要求し、本文が無いと付かないため
      const result = await api.api.DELETE('/schedule/{kind}', {
        params: { path: { kind } },
        body: ifMatch === undefined ? {} : { ifMatch },
      });
      if (result.response.status === 409) {
        await mutate(KEY.schedule);
        throw new ScheduleRemoveConflictError();
      }
      unwrap(result);
      await mutate(KEY.schedule);
    },
    [api, mutate],
  );
}

export function usePostEvent() {
  const api = useApi();
  return useCallback(
    async (source: string, payload: unknown) => {
      return api.api.POST('/events', { body: { source, payload } }).then(unwrap);
    },
    [api],
  );
}

export type { WorkspaceResetSummary };

// 全キャッシュを引き直す: 種類を選んで落とすと、選び漏れが「消えたのに画面には残る」になるため
export function useResetWorkspace() {
  const api = useApi();
  const { mutate } = useSWRConfig();
  return useCallback(async (): Promise<WorkspaceResetSummary> => {
    const result = await api.api.POST('/reset', { body: { confirm: true } }).then(unwrap);
    await mutate(() => true);
    return result.cleared;
  }, [api, mutate]);
}

// 呼んだ後にキャッシュを引き直さない: デーモンが止まるので、応答する相手がいなくなるため
export function useShutdownDaemon() {
  const api = useApi();
  return useCallback(async () => {
    await api.api.POST('/shutdown', { body: {} }).then(unwrap);
  }, [api]);
}

/** Codex の ChatGPT ログインを始める。確認用 URL とコードが返る。 */
export function useStartCodexLogin() {
  const api = useApi();
  return useCallback(async () => api.api.POST('/codex/login').then(unwrap), [api]);
}

export function useCancelCodexLogin() {
  const api = useApi();
  const { mutate } = useSWRConfig();
  return useCallback(
    async (id: string) => {
      const result = await api.api
        .DELETE('/codex/login/{id}', { params: { path: { id } } })
        .then(unwrap);
      await mutate(KEY.codexLogin(id), result, { revalidate: false });
      return result;
    },
    [api, mutate],
  );
}

/** ログアウト（正本から消し、全 runner から外す）。 */
export function useCodexLogout() {
  const api = useApi();
  const { mutate } = useSWRConfig();
  return useCallback(async () => {
    const result = await api.api.DELETE('/codex/auth').then(unwrap);
    await mutate(KEY.codexAuth);
    return result;
  }, [api, mutate]);
}

export function useSetEnvVar() {
  const api = useApi();
  const { mutate } = useSWRConfig();
  return useCallback(
    async (entry: { name: string; value: string; scope?: EnvVarScope; secret?: boolean }) => {
      const result = await api.api
        .PUT('/credentials', { body: { credentials: [entry] } })
        .then(unwrap);
      await mutate(KEY.credentials);
      return result;
    },
    [api, mutate],
  );
}

// 別の型にして `detail` を落とさない: 共有の `unwrap` は `error` だけを文言にするが、プロファイルの 400 は行番号込みの `detail` でしか直せない
export class ProfileRejectedError extends ApiError {
  readonly detail: string;

  constructor(error: string, detail: string) {
    super(400, error);
    this.name = 'ProfileRejectedError';
    this.detail = detail;
  }
}

/**
 * `PUT` / `DELETE /profile/{name}` が 409 を返した（読んだ後に、その行がほかで変わった・作られた・消された。何も変えていない）。
 * 投げる前に一覧を取り直してある。`current` はいまの行（本文は載らない。無ければ `null`、古い応答で欄が無ければ `undefined`）。
 */
export class ProfileChangedError extends ApiError {
  readonly current: { name: string; version?: string } | null | undefined;

  constructor(current: { name: string; version?: string } | null | undefined) {
    super(
      409,
      '読んだ後に、プロファイルの行がほかで変わったので、変えていない（一覧を読み直した）',
    );
    this.name = 'ProfileChangedError';
    this.current = current;
  }
}

async function throwIfProfileChanged(
  result: { response: Response; error?: unknown },
  refresh: () => Promise<unknown>,
): Promise<void> {
  if (result.response.status !== 409) return;
  await refresh();
  const body = result.error as { current?: { name: string; version?: string } | null } | undefined;
  throw new ProfileChangedError(body?.current);
}

/**
 * `ifMatch` は読んだときの行の版（#4592）。`string` はその版の行が在ること、`null` は行が無いこと（無いときだけ作る）。
 * 省けば比べない（版を持っていない呼び手）。
 */
export function useSetProfileEntry() {
  const api = useApi();
  const { mutate } = useSWRConfig();
  return useCallback(
    async (
      name: string,
      script: string,
      scope?: ProfileScope,
      ifMatch?: string | null,
    ): Promise<ProfileUpdateResult> => {
      const result = await api.api.PUT('/profile/{name}', {
        params: { path: { name } },
        body: {
          script,
          ...(scope === undefined ? {} : { scope }),
          ...(ifMatch === undefined ? {} : { ifMatch }),
        },
      });
      throwIfProfileRejected(result);
      await throwIfProfileChanged(result, () => mutate(KEY.profile));
      const updated = unwrap(result);
      await mutate(KEY.profile);
      return updated;
    },
    [api, mutate],
  );
}

export function useRemoveProfileEntry() {
  const api = useApi();
  const { mutate } = useSWRConfig();
  return useCallback(
    async (name: string, ifMatch?: string): Promise<ProfileUpdateResult> => {
      const result = await api.api.DELETE('/profile/{name}', {
        params: { path: { name }, ...(ifMatch === undefined ? {} : { query: { ifMatch } }) },
      });
      throwIfProfileRejected(result);
      await throwIfProfileChanged(result, () => mutate(KEY.profile));
      // 404（行が無い）でも取り直してから投げる: 既に外されていると、行が一覧に残り続け、開いている編集欄から蘇るため
      if (result.response.status === 404) await mutate(KEY.profile);
      const updated = unwrap(result);
      await mutate(KEY.profile);
      return updated;
    },
    [api, mutate],
  );
}

function throwIfProfileRejected(result: { response: Response; error?: unknown }): void {
  if (result.response.status !== 400) return;
  const body = result.error as { error?: unknown; detail?: unknown } | undefined;
  if (typeof body?.error === 'string') {
    throw new ProfileRejectedError(body.error, typeof body.detail === 'string' ? body.detail : '');
  }
}

export function useRemoveEnvVar() {
  const api = useApi();
  const { mutate } = useSWRConfig();
  return useCallback(
    async (name: string) => {
      const result = await api.api
        .PUT('/credentials', { body: { credentials: [{ name, value: '' }] } })
        .then(unwrap);
      await mutate(KEY.credentials);
      return result;
    },
    [api, mutate],
  );
}

// 全置換は直列に流す: 続けて押すと2つの書き込みが同じ古い一覧を土台にし、後から着いた PUT が先の変更を巻き戻すため
// 列は大域に1本ではなく API クライアントごとに持つ: 接続先やテストどうしで無関係な書き込みが互いを待つため
const tokenWriteTails = new WeakMap<object, Promise<unknown>>();

/**
 * `PUT /tokens` が 409 を返した（取り直してから送るまでの間に、ほかでプールが変わった。何も変えていない）。
 * 投げる前に一覧を取り直してある。呼び出し側は書きかけを消さずに、確かめてからもう一度押すよう知らせる。
 */
export class TokenPoolChangedError extends ApiError {
  constructor() {
    super(
      409,
      '読んだ後に、トークンのプールがほかで変わったので、変えていない（一覧を読み直した）',
    );
    this.name = 'TokenPoolChangedError';
  }
}

// 送る版は、押した時点で取り直した版（画面に出ている版ではない）: 書き込みは毎回取り直した一覧を土台に組むので、
// 画面を開いた後にほかで足された行は消えない。守るのは取り直しから PUT までの間で、画面の版を送ると無関係な変更でも断ることになる（#4591）
async function putTokensIfUnchanged(
  api: ReturnType<typeof useApi>,
  version: string | undefined,
  tokens: { id?: string; label: string; value?: string; order?: number; disabled?: boolean }[],
  refresh: () => Promise<unknown>,
) {
  const result = await api.api.PUT('/tokens', {
    body: { tokens, ...(version === undefined ? {} : { ifMatch: version }) },
  });
  if (result.response.status === 409) {
    await refresh();
    throw new TokenPoolChangedError();
  }
  return unwrap(result);
}

function serializeTokenWrite<T>(client: object, run: () => Promise<T>): Promise<T> {
  const tail = tokenWriteTails.get(client) ?? Promise.resolve();
  const next = tail.then(run, run);
  tokenWriteTails.set(
    client,
    next.then(
      () => undefined,
      () => undefined,
    ),
  );
  return next;
}

// キャッシュではなく都度取り直す: タブが複数開いていても、直前の実際の状態を土台にするため
export function useAddToken() {
  const api = useApi();
  const { mutate } = useSWRConfig();
  return useCallback(
    (label: string, value: string) =>
      serializeTokenWrite(api, async () => {
        const current = await api.api.GET('/tokens').then(unwrap);
        const inputs = current.tokens.map(toTokenInput);
        const result = await putTokensIfUnchanged(
          api,
          current.version,
          [...inputs, { label, value }],
          () => mutate(KEY.tokens),
        );
        await mutate(KEY.tokens);
        return result;
      }),
    [api, mutate],
  );
}

// 「読めない行を消す」4本の共通の形。経路ごとに応答の型が違うので、POST は呼び手が型付きで書く（openapi-fetch は経路の文字列から型を引く）。
// フックを返す工場にしているのは、post と key をモジュールの定数に閉じ込めて、返す関数の同一性を保つため（useCallback の依存は [api, mutate] のまま）
function removeUnreadableHook<T>(
  key: Arguments,
  post: (
    client: ReturnType<typeof useApi>['api'],
    body: { ids: string[] },
  ) => Promise<{ data?: T; error?: unknown; response: Response }>,
) {
  return function useRemoveUnreadable() {
    const api = useApi();
    const { mutate } = useSWRConfig();
    return useCallback(
      async (ids: readonly string[]) => {
        const result = await post(api.api, { ids: [...ids] }).then(unwrap);
        await mutate(key);
        return result;
      },
      [api, mutate],
    );
  };
}

export const useRemoveUnreadableTokens = removeUnreadableHook(KEY.tokens, (client, body) =>
  client.POST('/tokens/unreadable/remove', { body }),
);

export class TokenNotFoundError extends ApiError {
  readonly tokenId: string;

  constructor(id: string) {
    super(
      404,
      `id ${id} のトークンは見つかりません（既に無い。別の画面か CLI で消された。一覧を取り直した）`,
    );
    this.name = 'TokenNotFoundError';
    this.tokenId = id;
  }
}

async function assertTokenPresent(
  tokens: readonly AgentTokenView[],
  id: string,
  refresh: () => Promise<unknown>,
): Promise<void> {
  if (tokens.some((token) => token.id === id)) return;
  await refresh();
  throw new TokenNotFoundError(id);
}

export function useRemoveToken() {
  const api = useApi();
  const { mutate } = useSWRConfig();
  return useCallback(
    (id: string) =>
      serializeTokenWrite(api, async () => {
        const current = await api.api.GET('/tokens').then(unwrap);
        await assertTokenPresent(current.tokens, id, () => mutate(KEY.tokens));
        const inputs = current.tokens.filter((token) => token.id !== id).map(toTokenInput);
        const result = await putTokensIfUnchanged(api, current.version, inputs, () =>
          mutate(KEY.tokens),
        );
        await mutate(KEY.tokens);
        return result;
      }),
    [api, mutate],
  );
}

export function useSetTokenDisabled() {
  const api = useApi();
  const { mutate } = useSWRConfig();
  return useCallback(
    (id: string, disabled: boolean) =>
      serializeTokenWrite(api, async () => {
        const current = await api.api.GET('/tokens').then(unwrap);
        await assertTokenPresent(current.tokens, id, () => mutate(KEY.tokens));
        const inputs = current.tokens.map((token) =>
          token.id === id ? { ...toTokenInput(token), disabled } : toTokenInput(token),
        );
        const result = await putTokensIfUnchanged(api, current.version, inputs, () =>
          mutate(KEY.tokens),
        );
        await mutate(KEY.tokens);
        return result;
      }),
    [api, mutate],
  );
}

function toTokenInput(token: AgentTokenView): { id: string; label: string; order: number } {
  return { id: token.id, label: token.label, order: token.order };
}

// 欠けた項目を補わず、値の妥当性もここで判定しない: サーバ側の規則が変わった日に画面だけがずれるため
export function useSetTokenPolicy() {
  const api = useApi();
  const { mutate } = useSWRConfig();
  return useCallback(
    async (
      patch: Partial<Pick<TokenRotationSettings, 'rotateOn' | 'cooldownMs' | 'distribution'>>,
    ) => {
      const result = await api.api.PUT('/tokens/policy', { body: patch }).then(unwrap);
      await mutate(KEY.tokens);
      return result;
    },
    [api, mutate],
  );
}

// 409（試せない鍵）と 429（間隔内）は投げずに本文を返す: どちらも「試さなかった」という結果そのもので、本文に原因と待ち秒数が載るため。それ以外の失敗は投げる。
// 冷却が解けたかもしれないので、結果を問わず一覧を取り直す。`serializeTokenWrite` に載せない: 一覧を書き換える口ではなく、試しは数十秒かかって書き込みを待たせるため
export function useTryToken() {
  const api = useApi();
  const { mutate } = useSWRConfig();
  return useCallback(
    async (id: string) => {
      const result = await api.api.POST('/tokens/{id}/try', { params: { path: { id } } });
      await mutate(KEY.tokens);
      if (
        (result.response.status === 409 || result.response.status === 429) &&
        result.error !== undefined &&
        'result' in result.error
      ) {
        return result.error;
      }
      return unwrap(result);
    },
    [api, mutate],
  );
}

export function useEndConversation() {
  const api = useApi();
  const { mutate } = useSWRConfig();
  return useCallback(
    async (conversationId: string) => {
      await api.api
        .POST('/chat/{conversationId}/end', { params: { path: { conversationId } }, body: {} })
        .then(unwrap);
      await mutate(KEY.memory);
    },
    [api, mutate],
  );
}

// 論理削除。結果（件数・`incomplete`・`remainsIn`）は呼び出し側が人間へ見せるので、そのまま返す。
// 下書きもここで消す: 消した会話の id で残る本文は、どこからも開けないのに端末に平文で残るだけになるため
export function useDeleteConversation() {
  const api = useApi();
  const { mutate } = useSWRConfig();
  return useCallback(
    async (conversationId: string): Promise<ConversationDeleteResult> => {
      rememberOwnDeletedConversation(conversationId);
      const result = await api.api
        .DELETE('/conversations/{id}', { params: { path: { id: conversationId } } })
        .then(unwrap)
        .catch((caught: unknown) => {
          forgetOwnDeletedConversation(conversationId);
          throw caught;
        });
      saveChatDraft(conversationId, '');
      saveChatDraftMark(conversationId, undefined);
      // 一覧・未読数・本文を捨てる。`use-journal-live.ts` の `conversation_deleted` と同じ束（墓標の SSE を待たずに揃える）
      await Promise.all([
        mutate((key) => isKeyOfType(key, 'conversations')),
        mutate((key) => isKeyOfType(key, 'conversationUnreadCount')),
        // 消した会話の本文は読み直さず捨てる: 画面が開いたままだと読み直しが 404 になるため（#5905）。ほかの会話の本文は読み直す
        mutate((key) => isConversationKeyOf(key, conversationId), undefined, { revalidate: false }),
        mutate(
          (key) => isKeyOfType(key, 'conversation') && !isConversationKeyOf(key, conversationId),
        ),
      ]);
      return result;
    },
    [api, mutate],
  );
}

// アーカイブ（一覧から隠すだけ。中身は消えない）。楽観更新はしない（先頭の方針）: 成功してから、会話の一覧（既定・アーカイブ済みだけの両方）とその会話の詳細を取り直す。
// 他の会話の詳細は取り直さない: アーカイブは他の会話の中身を何も変えない
async function refreshAfterArchiveChange(
  mutate: ReturnType<typeof useSWRConfig>['mutate'],
  conversationId: string,
): Promise<void> {
  await Promise.all([
    mutate((key) => isKeyOfType(key, 'conversations')),
    mutate((key) => isConversationKeyOf(key, conversationId)),
  ]);
}

export function useArchiveConversation() {
  const api = useApi();
  const { mutate } = useSWRConfig();
  return useCallback(
    async (conversationId: string): Promise<ConversationArchiveResult> => {
      const result = await api.api
        .POST('/conversations/{id}/archive', { params: { path: { id: conversationId } } })
        .then(unwrap);
      await refreshAfterArchiveChange(mutate, conversationId);
      return result;
    },
    [api, mutate],
  );
}

export function useUnarchiveConversation() {
  const api = useApi();
  const { mutate } = useSWRConfig();
  return useCallback(
    async (conversationId: string): Promise<ConversationUnarchiveResult> => {
      const result = await api.api
        .DELETE('/conversations/{id}/archive', { params: { path: { id: conversationId } } })
        .then(unwrap);
      await refreshAfterArchiveChange(mutate, conversationId);
      return result;
    },
    [api, mutate],
  );
}

// キャッシュは引き直さない: 止めてもセッションと受信箱は残り、どの一覧の中身も変わらないため
// 対象（会話 id と `POST /chat` の clientMessageId）は2つとも渡すか2つとも省く。省くと種類を問わず走っているターンを止める
export function useInterruptClone() {
  const api = useApi();
  return useCallback(
    async (target?: { conversationId: string; clientMessageId: string }) => {
      const result = await api.api.POST('/clone/interrupt', { body: target ?? {} }).then(unwrap);
      return result.outcome;
    },
    [api],
  );
}

interface ReopenCloneSessionResult {
  outcome: 'now' | 'deferred' | 'unsupported';
  previousSessionId?: string | null | undefined;
  runningManagers?: number | undefined;
}

// `confirm: true` はここで付ける: 確認は呼び出し側の画面が済ませてから呼ぶ前提のため
// キャッシュは引き直さない: 開き直しは走っているターンの境界で起きる（deferred）ので、呼んだ時点では何の一覧も変わらないため
// distill は省かず常に送る（既定 false）。reason は空なら送らない
export function useReopenCloneSession() {
  const api = useApi();
  return useCallback(
    async (options: { distill?: boolean; reason?: string }): Promise<ReopenCloneSessionResult> => {
      const reason = options.reason?.trim();
      return api.api
        .POST('/clone/session/reopen', {
          body: {
            confirm: true,
            distill: options.distill ?? false,
            ...(reason === undefined || reason === '' ? {} : { reason }),
          },
        })
        .then(unwrap);
    },
    [api],
  );
}

// 409 をここで握り潰さない: 呼び出し側が理由の入力欄を出し、`overrideReason` 付きでもう一度呼ぶため
export function useRemoveArchive() {
  const api = useApi();
  const { mutate } = useSWRConfig();
  return useCallback(
    async (id: string, overrideReason?: string) => {
      const result = await api.api
        .DELETE('/archive/{id}', {
          params: {
            path: { id },
            query: overrideReason === undefined ? {} : { overrideReason },
          },
        })
        .then(unwrap);
      await Promise.all([
        mutate(KEY.archive),
        mutate(KEY.archiveSessions),
        mutate((key) => isKeyOfType(key, 'archiveBody')),
      ]);
      return result;
    },
    [api, mutate],
  );
}

interface InboxRemoveManyInput {
  types: readonly InboxEventType[];
  sources?: readonly string[];
  before?: string;
  reason: string;
  limit?: number;
  dryRun: boolean;
}

// `dryRun` の既定を持たない: 「既定は試算」は呼び出し側が守る
// 入力の妥当性をここで判定しない: 複製すると、サーバ側の文言や条件が変わったときここだけ古いまま残る
export function useInboxRemoveMany() {
  const api = useApi();
  const { mutate } = useSWRConfig();
  return useCallback(
    async (input: InboxRemoveManyInput): Promise<InboxRemoveManyResult> => {
      const result = await api.api
        .POST('/inbox/remove', {
          body: {
            types: [...input.types],
            ...(input.sources === undefined ? {} : { sources: [...input.sources] }),
            ...(input.before === undefined ? {} : { before: input.before }),
            reason: input.reason,
            dryRun: input.dryRun,
            ...(input.limit === undefined ? {} : { limit: input.limit }),
          },
        })
        .then(unwrap);
      if (!input.dryRun) await mutate(KEY.inbox);
      return result;
    },
    [api, mutate],
  );
}

export function useGrantAccess() {
  const api = useApi();
  const { mutate } = useSWRConfig();
  return useCallback(
    async (accountId: string) => {
      const result = await api.api
        .POST('/access/{accountId}/grant', { params: { path: { accountId } }, body: {} })
        .then(unwrap);
      await mutate(KEY.access);
      return result;
    },
    [api, mutate],
  );
}

export function useRevokeAccess() {
  const api = useApi();
  const { mutate } = useSWRConfig();
  return useCallback(
    async (accountId: string) => {
      const result = await api.api
        .POST('/access/{accountId}/revoke', { params: { path: { accountId } }, body: {} })
        .then(unwrap);
      await mutate(KEY.access);
      return result;
    },
    [api, mutate],
  );
}

export function useRevokePermissionGrant() {
  const api = useApi();
  const { mutate } = useSWRConfig();
  return useCallback(
    async (id: string) => {
      const result = await api.api
        .POST('/permission-grants/{id}/revoke', { params: { path: { id } }, body: {} })
        .then(unwrap);
      await mutate(KEY.permissionGrants);
      return result;
    },
    [api, mutate],
  );
}

export function useVacateRunner() {
  const api = useApi();
  const { mutate } = useSWRConfig();
  return useCallback(
    async (runnerId: string) => {
      const result = await api.api.POST('/runners/vacate', { body: { runnerId } }).then(unwrap);
      await mutate(KEY.runners);
      return result;
    },
    [api, mutate],
  );
}

// 422（確認が通らず保存していない）は例外にせず値で返す: 失敗の表示に流さず、確認の結果と「確かめずに保存する」の出し直しを画面が出すため
// 層・値の検査をここでしない: 3層以外・空の値は API が 400 で返し、文言は共有の `unwrap` がそのまま見せる
// 成功時も引き直す: 応答は保存後の一覧と同じ形だが、他の画面・CLI からの変更と合わせて読み直すため
export function useSetModelSetting() {
  const api = useApi();
  const { mutate } = useSWRConfig();
  return useCallback(
    async (
      layer: string,
      model: string,
      force?: boolean,
    ): Promise<
      | { saved: ModelSettingSaved; refused?: undefined }
      | { refused: ModelSettingRefused; saved?: undefined }
    > => {
      const result = await api.api.PUT('/model-settings/{layer}', {
        params: { path: { layer } },
        body: { model, ...(force === true ? { force: true } : {}) },
      });
      if (result.response.status === 422 && result.error !== undefined) {
        return { refused: result.error as ModelSettingRefused };
      }
      const saved = unwrap(result);
      await mutate(KEY.modelSettings);
      return { saved };
    },
    [api, mutate],
  );
}

export function useResetModelSetting() {
  const api = useApi();
  const { mutate } = useSWRConfig();
  return useCallback(
    async (layer: string): Promise<ModelSettingsState> => {
      const result = await api.api
        .DELETE('/model-settings/{layer}', { params: { path: { layer } } })
        .then(unwrap);
      await mutate(KEY.modelSettings);
      return result;
    },
    [api, mutate],
  );
}

// 形の検査をここでしない: `parseMcpServers`（デーモン）が正本で、400 の文言は共有の `unwrap` がそのまま見せるため
export function useSetMcpServers() {
  const api = useApi();
  const { mutate } = useSWRConfig();
  return useCallback(
    async (
      mcpServers: McpServers,
      ifMatch?: string,
    ): Promise<
      | { update: McpServersUpdateResult; conflict?: undefined }
      | { conflict: McpServersState; update?: undefined }
    > => {
      const result = await api.api.PUT('/mcp-servers', { body: { mcpServers, ifMatch } });
      // 409 を版の衝突だけとして読む: この口に他の 409 は無いため
      if (result.response.status === 409 && result.error !== undefined) {
        await mutate(KEY.mcpServers);
        // 例外にせず値で返す: 下書きを残して続きの操作を促す通常の分岐で、失敗の表示に流れないようにするため
        return { conflict: (result.error as { current: McpServersState }).current };
      }
      const update = unwrap(result);
      await mutate(KEY.mcpServers);
      return { update };
    },
    [api, mutate],
  );
}

// 取り元の検査をここでしない: 画面の parsePluginSource とデーモンの schema が持ち、400 の文言は共有の `unwrap` がそのまま見せるため
export function usePreviewPlugin() {
  const api = useApi();
  return useCallback(
    async (body: PluginPreviewRequest): Promise<PluginPreview> =>
      unwrap(await api.api.POST('/plugins/preview', { body })),
    [api],
  );
}

// 404（預かりの期限切れ）・409（名前の衝突）は ApiError の status で画面が分ける
export function useInstallPlugin() {
  const api = useApi();
  const { mutate } = useSWRConfig();
  return useCallback(
    async (body: {
      previewId: string;
      scope: PluginScope;
      enableHooks: boolean;
      enableMcp: boolean;
    }): Promise<PluginInstallResult> => {
      const result = unwrap(await api.api.POST('/plugins', { body }));
      await mutate(KEY.plugins);
      return result;
    },
    [api, mutate],
  );
}

export function useRemovePlugin() {
  const api = useApi();
  const { mutate } = useSWRConfig();
  return useCallback(
    async (name: string): Promise<PluginRemoveResult> => {
      const result = unwrap(
        await api.api.DELETE('/plugins/{name}', { params: { path: { name } } }),
      );
      await mutate(KEY.plugins);
      return result;
    },
    [api, mutate],
  );
}

// 取り直しの失敗を発行の失敗にしない: 発行は済んでおり、投げると画面が「失敗した」と言って、人間が値を受け取れないまま作り直すことになる
export function useIssueIntegrationKey() {
  const api = useApi();
  const { mutate } = useSWRConfig();
  return useCallback(
    async (input: IntegrationKeyInput): Promise<IntegrationKeyIssued> => {
      const issued = await api.api.POST('/integration-keys', { body: input }).then(unwrap);
      await mutate(KEY.integrationKeys).catch(() => undefined);
      return issued;
    },
    [api, mutate],
  );
}

export function useRevokeIntegrationKey() {
  const api = useApi();
  const { mutate } = useSWRConfig();
  return useCallback(
    async (id: string) => {
      const result = await api.api
        .POST('/integration-keys/{id}/revoke', { params: { path: { id } }, body: {} })
        .then(unwrap);
      await mutate(KEY.integrationKeys).catch(() => undefined);
      return result;
    },
    [api, mutate],
  );
}

// 取り直しの失敗を発行の失敗にしない: 発行は済んでおり、投げると画面が「失敗した」と言って、人間が値を受け取れないまま作り直すことになる
export function useIssueAccessToken() {
  const api = useApi();
  const { mutate } = useSWRConfig();
  return useCallback(
    async (input: AccessTokenInput): Promise<AccessTokenIssued> => {
      const issued = await api.api.POST('/access-tokens', { body: input }).then(unwrap);
      await mutate(KEY.accessTokens).catch(() => undefined);
      return issued;
    },
    [api, mutate],
  );
}

export function useRevokeAccessToken() {
  const api = useApi();
  const { mutate } = useSWRConfig();
  return useCallback(
    async (id: string) => {
      const result = await api.api
        .POST('/access-tokens/{id}/revoke', { params: { path: { id } }, body: {} })
        .then(unwrap);
      await mutate(KEY.accessTokens).catch(() => undefined);
      return result;
    },
    [api, mutate],
  );
}

export const useRemoveUnreadableIntegrationKeys = removeUnreadableHook(
  KEY.integrationKeys,
  (client, body) => client.POST('/integration-keys/unreadable/remove', { body }),
);

export const useRemoveUnreadablePermissionGrants = removeUnreadableHook(
  KEY.permissionGrants,
  (client, body) => client.POST('/permission-grants/unreadable/remove', { body }),
);

export const useRemoveUnreadableAccounts = removeUnreadableHook(KEY.access, (client, body) =>
  client.POST('/access/unreadable/remove', { body }),
);

// 保存の付け外しは楽観更新しない: 応答（更新後の控え）で、キャッシュ中の同じ id の行だけを差し替える。
// 一覧を取り直さない（使用量も並びも変わらず、絞り込み中の行が応答の前に消えないため）。404（期限切れ・削除済み）は ApiError のまま投げ、一覧は取り直す
export function useSetAttachmentKept() {
  const api = useApi();
  const { mutate } = useSWRConfig();
  return useCallback(
    async (id: string, kept: boolean) => {
      const response = await api.api.PATCH('/attachments/{id}', {
        params: { path: { id } },
        body: { kept },
      });
      if (response.response.status === 404) {
        await mutate((key) => isKeyOfType(key, 'attachments'));
      }
      const updated = unwrap(response);
      await mutate(
        (key) => isKeyOfType(key, 'attachments'),
        (current: AttachmentList | undefined) =>
          current === undefined
            ? current
            : {
                ...current,
                items: current.items.map((item) => (item.id === updated.id ? updated : item)),
              },
        { revalidate: false },
      );
      return updated;
    },
    [api, mutate],
  );
}

// 消したあとは一覧と使用量を取り直す（行を手で外さない）。404 でも取り直してから投げる: 期限切れで先に消えた行を一覧から外すため
export function useDeleteAttachment() {
  const api = useApi();
  const { mutate } = useSWRConfig();
  return useCallback(
    async (id: string) => {
      const result = await api.api.DELETE('/attachments/{id}', { params: { path: { id } } });
      if (result.response.status === 404) {
        await mutate((key) => isKeyOfType(key, 'attachments'));
      }
      expectOk(result);
      await mutate((key) => isKeyOfType(key, 'attachments'));
    },
    [api, mutate],
  );
}

// 「ファイル」画面から上げたものは保存の印つき（`keep=1`）。上げたら一覧と使用量を取り直す
export function useUploadKeptAttachment() {
  const api = useApi();
  const { mutate } = useSWRConfig();
  return useCallback(
    async (file: File, mediaType: string) => {
      const meta = await uploadAttachment(
        api,
        file,
        { name: file.name, type: mediaType },
        { keep: true },
      );
      await mutate((key) => isKeyOfType(key, 'attachments'));
      return meta;
    },
    [api, mutate],
  );
}
