import {
  AttachmentRejectedError,
  attachmentBatchItemOf,
  isAttachmentBound,
  validateAttachmentBatch,
  type AttachmentLimits,
  type AttachmentMeta,
  type AttachmentStore,
} from './attachment.js';
import { reasonOf } from './dropped-record.js';
import type { AttachmentRef } from './schema.js';

// 宛先の検査を掛けない: クローンは全部読める主体なので、別の会話・外部イベントへ結ばれた添付は結び直さず控えで指す。

export type OutboundAttachmentResult =
  | {
      readonly ok: true;
      readonly refs: AttachmentRef[];
      readonly newlyBound: string[];
    }
  | {
      readonly ok: false;
      readonly message: string;
      /** 結ぶ間の競合のあと、戻し（unbind）が失敗して結び付けが残ったとき */
      readonly leftBound?: {
        readonly ids: readonly string[];
        readonly conversationId: string;
        readonly reason: string;
        /** 断りの先頭の競合の文（「添付が結ぶ間に…: x」） */
        readonly conflict: string;
      };
    };

interface OutboundAttachmentOptions {
  readonly conversationId: string;
  readonly limits: AttachmentLimits;
  readonly alreadyAttached?: readonly AttachmentRef[];
}

const tails = new Map<string, Promise<unknown>>();

/** 会話へ結ぶ呼びの直列化の鍵。人間の発言（daemon）とクローンの発言（core）で同じ形にする: 形が違うと同じ会話でも同じ列に並ばないため（#5676） */
export function conversationBindingKey(conversationId: string): string {
  return `conversation:${conversationId}`;
}

/**
 * 宛先ごとに直列化する: 呼び A が新しく結んだ x を A が戻す前に呼び B が「結び済み」として通ると、A の戻しが B の添付を外すため。
 * 列は1プロセスに1つだけ持つ: 人間の発言（daemon の `checkAndBindAttachments`）とクローンの発言（ここ）が別々の列を持つと、
 * 経路をまたぐ呼びが互いを待たず、上の筋が防げないため（#5676。クローンも daemon のプロセスの中で動く）
 */
export async function serializeAttachmentBinding<T>(
  key: string,
  run: () => Promise<T>,
): Promise<T> {
  const previous = tails.get(key) ?? Promise.resolve();
  const result = previous.then(run, run);
  const tail = result.catch(() => undefined);
  tails.set(key, tail);
  try {
    return await result;
  } finally {
    if (tails.get(key) === tail) tails.delete(key);
  }
}

function refOf(meta: AttachmentMeta): AttachmentRef {
  return {
    id: meta.id,
    name: meta.name,
    mediaType: meta.mediaType,
    size: meta.size,
    sha256: meta.sha256,
  };
}

function isUnbound(meta: AttachmentMeta): boolean {
  // 報告（`managerReportId`）へ結ばれたものも、別の宛先に結ばれたものとして結び直さない
  return !isAttachmentBound(meta);
}

type MetasRead =
  | { readonly ok: true; readonly metas: AttachmentMeta[] }
  | { readonly ok: false; readonly message: string };

// 存在 → 個数・合計の順に見る。会話へ結ぶ口（checkAndBind）と、結ぶ先の無い口（checkOutboundAttachmentsWithoutConversation）が同じ基準で断るため、検査はここ1か所に置く
async function readAndValidateMetas(
  stores: { readonly attachments: AttachmentStore },
  fresh: readonly string[],
  already: readonly AttachmentRef[],
  limits: AttachmentLimits,
): Promise<MetasRead> {
  const metas: AttachmentMeta[] = [];
  const missing: string[] = [];
  for (const id of fresh) {
    let meta;
    try {
      meta = await stores.attachments.getMeta(id);
    } catch (error) {
      return { ok: false, message: `添付 ${id} の控えを読めなかった: ${reasonOf(error)}` };
    }
    if (meta === undefined) missing.push(id);
    else metas.push(meta);
  }
  if (missing.length > 0) {
    return {
      ok: false,
      message: `添付が見つからない（保持期限が過ぎて消えた、または id の誤り。file_put の応答の id を確かめる）: ${missing.join(', ')}`,
    };
  }

  try {
    validateAttachmentBatch([...already, ...metas].map(attachmentBatchItemOf), limits);
  } catch (error) {
    if (error instanceof AttachmentRejectedError) {
      const detail = metas.map((meta) => `${meta.id}（${meta.name}, ${meta.size} バイト）`);
      const earlier =
        already.length === 0
          ? ''
          : `このターンですでに添えた ${already.length} 個と合わせて数える。`;
      return {
        ok: false,
        message: `${reasonOf(error)}。${earlier}今回の対象: ${detail.join(', ')}`,
      };
    }
    throw error;
  }
  return { ok: true, metas };
}

/**
 * 結ぶ先の会話が無いときの検査（何も結ばない）。結ばれていない・保存の印も無い添付は1時間で消え、承認待ちが開かれる前に
 * 中身が無くなるので、そういう id が1つでもあれば断る。すでにどこかへ結ばれたもの・保存の印付きのものは通す。
 */
export async function checkOutboundAttachmentsWithoutConversation(
  stores: { readonly attachments: AttachmentStore },
  ids: readonly string[],
  options: { readonly limits: AttachmentLimits },
): Promise<OutboundAttachmentResult> {
  const unique = [...new Set(ids)];
  const refuse = (message: string): OutboundAttachmentResult => ({ ok: false, message });
  if (unique.length === 0) return { ok: true, refs: [], newlyBound: [] };
  const read = await readAndValidateMetas(stores, unique, [], options.limits);
  if (!read.ok) return refuse(`${read.message}。`);
  const perishable = read.metas.filter(
    (meta) => !isAttachmentBound(meta) && meta.keptAt === undefined,
  );
  if (perishable.length > 0) {
    return refuse(
      `結ぶ先の会話が無く、どこにも結ばれておらず保存の印も無い添付は1時間で消える: ${perishable.map((meta) => meta.id).join(', ')}。` +
        'file_keep で保存の印を付けてから渡す。',
    );
  }
  return { ok: true, refs: read.metas.map(refOf), newlyBound: [] };
}

export async function checkAndBindOutboundAttachments(
  stores: { readonly attachments: AttachmentStore },
  ids: readonly string[],
  options: OutboundAttachmentOptions,
): Promise<OutboundAttachmentResult> {
  return serializeAttachmentBinding(conversationBindingKey(options.conversationId), () =>
    checkAndBind(stores, ids, options),
  );
}

async function checkAndBind(
  stores: { readonly attachments: AttachmentStore },
  ids: readonly string[],
  options: OutboundAttachmentOptions,
): Promise<OutboundAttachmentResult> {
  const already = options.alreadyAttached ?? [];
  const alreadyIds = new Set(already.map((ref) => ref.id));
  const fresh = [...new Set(ids)].filter((id) => !alreadyIds.has(id));
  const refuse = (message: string): OutboundAttachmentResult => ({
    ok: false,
    message: `${message}。何も添えていない。`,
  });
  if (fresh.length === 0) return { ok: true, refs: [], newlyBound: [] };

  const read = await readAndValidateMetas(stores, fresh, already, options.limits);
  if (!read.ok) return refuse(read.message);
  const metas = read.metas;

  const unbound = metas.filter(isUnbound).map((meta) => meta.id);
  let newlyBound: string[] = [];
  if (unbound.length > 0) {
    let bound;
    try {
      bound = await stores.attachments.bind(unbound, options.conversationId);
    } catch (error) {
      return refuse(`添付を会話へ結べなかった: ${reasonOf(error)}`);
    }
    if (bound.missing.length > 0 || bound.conflicts.length > 0) {
      // 戻すのは `bind` が「この呼びで新しく結んだ」と返した id だけ: すでに同じ宛先へ結んであった id まで戻すと、通った発言の添付が外れるため
      const conflict =
        bound.missing.length > 0
          ? `添付が結ぶ間に見つからなくなった（保持期限）: ${bound.missing.join(', ')}`
          : `添付が結ぶ間に別の宛先へ結ばれた: ${bound.conflicts.join(', ')}`;
      if (bound.newlyBound.length > 0) {
        try {
          await stores.attachments.unbind(bound.newlyBound, {
            conversationId: options.conversationId,
          });
        } catch (error) {
          // 戻せなかった結び付けは握りつぶさず、断りの文と `leftBound` で呼んだ側へ知らせる
          const reason = reasonOf(error);
          return {
            ok: false,
            message: `${conflict}。何も添えていないが、戻せなかったので添付の結び付けが会話 ${options.conversationId} に残った: ${bound.newlyBound.join(', ')}（${reason}）。`,
            leftBound: {
              ids: [...bound.newlyBound],
              conversationId: options.conversationId,
              reason,
              conflict,
            },
          };
        }
      }
      return refuse(conflict);
    }
    newlyBound = bound.newlyBound;
  }
  return { ok: true, refs: metas.map(refOf), newlyBound };
}

export async function releaseOutboundAttachments(
  stores: { readonly attachments: AttachmentStore },
  newlyBound: readonly string[],
  conversationId: string,
): Promise<void> {
  if (newlyBound.length === 0) return;
  await stores.attachments.unbind(newlyBound, { conversationId });
}
