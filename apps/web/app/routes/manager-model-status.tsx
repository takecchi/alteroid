import { Badge } from '@alteroid/ui';
import { formatDateTime, redactError } from '@alteroid/logic';
import type { LayerModelStatus, ManagerSummary } from '@alteroid/logic';

const ORIGIN_LABELS: Record<LayerModelStatus['origin'], string> = {
  setting: '設定で指定',
  runner: 'runner の環境変数',
  delegation: '委譲ごとの指定',
};

// デーモンが先に新しい出所を返しても落ちず、名前をそのまま見せる（別デプロイで型が古い間の倒れ先）
const originLabelOf = (origin: LayerModelStatus['origin']): string =>
  (ORIGIN_LABELS as Record<string, string | undefined>)[origin] ?? origin;

// 取れない値を作らない: 指定も実際も無いときは理由だけを出し、「同じ」とも「違う」とも書かない（食い違いの判定は API の mismatch に従う）
export function LayerModelStatusView({
  status,
  layerLabel,
}: {
  status: LayerModelStatus;
  layerLabel: string;
}) {
  return (
    <div className="flex min-w-0 flex-col gap-0.5" data-testid={`model-status-${layerLabel}`}>
      <div className="flex flex-wrap items-center gap-1.5">
        <span className="font-mono text-xs break-all">
          {status.requested === undefined && status.inheritsManager === true ? (
            // 指定が無いのは「取れない」ではなく Claude Code 標準（マネージャーのモデルを継ぐ）
            <>指定なし（マネージャーのモデルを継ぐ）</>
          ) : (
            <>
              指定: {status.requested ?? '取れない'}
              <span className="text-muted-foreground">（{originLabelOf(status.origin)}）</span>
            </>
          )}
        </span>
        {status.mismatch ? <Badge tone="warn">⚠ 指定と実際が食い違っている</Badge> : null}
      </div>
      {status.reported === undefined ? (
        <span className="text-[11px] break-words text-muted-foreground">
          実際: 分からない{status.reportedNote === undefined ? '' : `（${status.reportedNote}）`}
        </span>
      ) : (
        <span className="font-mono text-[11px] break-all text-muted-foreground">
          実際（SDK の報告）: {status.reported}
        </span>
      )}
    </div>
  );
}

// 一覧用の1行: 食い違いを見落とさない最小の形（札と、指定・実際）
export function ManagerModelStatusLine({ manager }: { manager: ManagerSummary }) {
  const status = manager.modelStatus?.manager;
  if (status === undefined) return null;
  return (
    <div className="mt-0.5 flex flex-wrap items-center gap-1.5 text-[11px] text-muted-foreground">
      <span className="font-mono break-all">
        指定 {status.requested ?? '—'} / 実際 {status.reported ?? '未報告'}
      </span>
      {status.mismatch ? <Badge tone="warn">⚠ 食い違い</Badge> : null}
    </div>
  );
}

// 設定が置いた値と時刻（再開はこの値で起こす）。出さないと「いま走っているのは、どの時点の設定か」が読めない
export function ModelPlacementNote({ placement }: { placement: ManagerSummary['modelPlacement'] }) {
  if (placement === undefined) return null;
  const parts = [
    placement.manager === undefined ? undefined : `マネージャー ${placement.manager}`,
    placement.worker === undefined ? undefined : `作業者 ${placement.worker}`,
  ].filter((part): part is string => part !== undefined);
  if (parts.length === 0) return null;
  return (
    <p className="font-mono text-[11px] break-all text-muted-foreground">
      起こした時に置いた指定: {redactError(parts.join(' / '))}
      {placement.placedAt === undefined ? '' : `（${formatDateTime(placement.placedAt)}）`}
      。再開もこの値で起こす
    </p>
  );
}
