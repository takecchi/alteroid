// 起動の途中で1回だけ打つ VACUUM FULL の「印」と「最後の結果」の型。pg の知識（SQL・接続）は持たない（`packages/storage-pg/src/vacuum-full.ts`）。
// デーモンは pg ドライバを動的 import で遅らせて読むので、HTTP の口が使う定数と検査はドライバの外（ここ）に置く。

/** 打ってよい表の許可一覧。任意の識別子は受けない（SQL へ連結するのはここに載った名前だけ） */
export const VACUUM_FULL_TABLES = ['journal', 'archive', 'session_entries'] as const;
export type VacuumFullTable = (typeof VACUUM_FULL_TABLES)[number];

export interface VacuumFullMark {
  tables: VacuumFullTable[];
  /** 人間が入れたボリュームの空き容量（バイト）。無い印は立てさせない（空き不明のまま打たない） */
  availableBytes: number;
  requestedBy: string;
  requestedAt: string;
}

export type VacuumFullSkipReason = 'insufficient_space' | 'lock_timeout' | 'failed';

export interface VacuumFullTableOutcome {
  table: VacuumFullTable;
  /** 測れなかった（接続の失敗など）ときは `null` */
  beforeBytes: number | null;
  /** 打たなかった・打てなかったときは `null` */
  afterBytes: number | null;
  ms: number;
  state: 'vacuumed' | 'skipped';
  reason?: VacuumFullSkipReason;
  /** `failed` のときの理由文 */
  detail?: string;
}

export interface VacuumFullResult {
  at: string;
  mark: VacuumFullMark;
  outcomes: VacuumFullTableOutcome[];
}

export interface VacuumFullState {
  mark: VacuumFullMark | null;
  lastResult: VacuumFullResult | null;
}

/** HTTP の口が使う、印と結果の読み書き（PostgreSQL の構成だけが持つ） */
export interface VacuumFullControl {
  read(): Promise<VacuumFullState>;
  request(mark: VacuumFullMark): Promise<void>;
  /** 印を下ろす。印が無ければ `false` */
  cancel(): Promise<boolean>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** 保存された印を読む。形が合わない・空き容量が正の整数でない・許可していない表を含むものは `null`（打たない側に倒す） */
export function parseVacuumFullMark(value: unknown): VacuumFullMark | null {
  if (!isRecord(value)) return null;
  const { tables, availableBytes, requestedBy, requestedAt } = value;
  if (
    typeof availableBytes !== 'number' ||
    !Number.isSafeInteger(availableBytes) ||
    availableBytes <= 0
  ) {
    return null;
  }
  if (typeof requestedBy !== 'string' || typeof requestedAt !== 'string') return null;
  if (!Array.isArray(tables) || tables.length === 0) return null;
  const allowed: readonly unknown[] = VACUUM_FULL_TABLES;
  if (!tables.every((table) => allowed.includes(table))) return null;
  return {
    tables: VACUUM_FULL_TABLES.filter((table) => tables.includes(table)),
    availableBytes,
    requestedBy,
    requestedAt,
  };
}

const SKIP_REASON_LABELS: Record<VacuumFullSkipReason, string> = {
  insufficient_space: '空き不足',
  lock_timeout: 'ロック待ち切れ',
  failed: '失敗',
};

function formatBytes(bytes: number | null): string {
  return bytes === null ? '不明' : `${(bytes / 1e9).toFixed(2)} GB`;
}

/** 表1つの結果を1句にする */
export function describeVacuumFullOutcome(outcome: VacuumFullTableOutcome): string {
  const seconds = `${(outcome.ms / 1000).toFixed(1)} 秒`;
  if (outcome.state === 'vacuumed') {
    return `${outcome.table}=${formatBytes(outcome.beforeBytes)} → ${formatBytes(outcome.afterBytes)}（${seconds}）`;
  }
  const reason = outcome.reason === undefined ? '理由不明' : SKIP_REASON_LABELS[outcome.reason];
  const detail = outcome.detail === undefined ? '' : `: ${outcome.detail}`;
  return `${outcome.table}=飛ばした（${reason}${detail}。大きさ ${formatBytes(outcome.beforeBytes)}）`;
}

/** 結果を1行にする（日誌と標準出力が使う） */
export function describeVacuumFullResult(result: VacuumFullResult): string {
  return (
    `起動の途中の VACUUM FULL（${result.mark.requestedBy}が ${result.mark.requestedAt} に印を立てた。` +
    `入れられた空き ${formatBytes(result.mark.availableBytes)}）: ${result.outcomes.map(describeVacuumFullOutcome).join('; ')}`
  );
}
