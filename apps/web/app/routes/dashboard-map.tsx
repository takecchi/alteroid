import { useMemo, useState } from 'react';
import { Link } from 'react-router';

import { Button, HOME_LINK_CLASS, LiveMapCard } from '@alteroid/ui';
import { useTopology } from '@alteroid/swr';
import {
  TOPOLOGY_IDLE_HIDE_AFTER_HOURS,
  TOPOLOGY_IDLE_HIDE_AFTER_MS,
  topologySceneFromSnapshot,
} from '@alteroid/logic';

import { formatEpochMs } from '~/lib/format-epoch-ms';
import { useNowMs } from '~/lib/use-now';

import { UnreadableJobNote } from './managers';

// 刻みを細かくも粗くもしない: 細かすぎると再描画が増え、粗いと光の消えが遅れるため
const TICK_MS = 1000;

// 基準をブラウザの時計にしない: スナップショットの observedAt（デーモンの時計）に受け取ってからの経過を足す。時計がずれると光が出っぱなしや出ないままになるため
export function LiveMap() {
  // 既定は隠す。「全部出す」は引数なしへ張り直す（デーモンが予算の前に落とすので、画面だけで隠すと隠す行が予算を食う）
  const [showAll, setShowAll] = useState(false);
  const topology = useTopology(
    showAll ? undefined : { hideIdleAfterMs: TOPOLOGY_IDLE_HIDE_AFTER_MS },
  );
  const { snapshot, receivedAt } = topology;
  const nowTick = useNowMs(TICK_MS, snapshot !== undefined);

  const scene = useMemo(() => {
    if (snapshot === undefined || receivedAt === undefined) return undefined;
    // Math.max で下限を取る: 時計が巻き戻っても、受け取った時刻より前に戻さないため
    const elapsed = Math.max(0, nowTick - receivedAt);
    return topologySceneFromSnapshot(snapshot, Date.parse(snapshot.observedAt) + elapsed);
  }, [snapshot, receivedAt, nowTick]);

  const omitted = snapshot?.managersOmitted ?? 0;
  const hidden = snapshot?.managersHidden ?? 0;
  const unreadable = snapshot?.unreadable ?? [];
  const idleLabel = `仕事なしになって ${TOPOLOGY_IDLE_HIDE_AFTER_HOURS} 時間たったマネージャー`;
  const omittedNote =
    omitted > 0 || hidden > 0 || (showAll && snapshot !== undefined) ? (
      <>
        {omitted > 0 && (
          <span className="block">
            {`ほか ${omitted} 本のマネージャーは地図に載せていない（全件はマネージャー一覧）`}
          </span>
        )}
        {showAll ? (
          <span className="flex flex-wrap items-center gap-x-2">
            {`${idleLabel}も出しています`}
            <Button variant="ghost" size="sm" onClick={() => setShowAll(false)}>
              隠す
            </Button>
          </span>
        ) : (
          hidden > 0 && (
            <span className="flex flex-wrap items-center gap-x-2">
              {`ほか ${hidden} 本を隠しています（${idleLabel}）`}
              <Button variant="ghost" size="sm" onClick={() => setShowAll(true)}>
                全部出す
              </Button>
            </span>
          )
        )}
      </>
    ) : undefined;

  return (
    <div className="flex min-w-0 flex-col gap-3">
      <LiveMapCard
        scene={scene}
        connection={topology.status}
        unavailable={topology.unavailable}
        staleAt={receivedAt === undefined ? undefined : formatEpochMs(receivedAt)}
        omittedNote={omittedNote}
        action={
          <Link to="/managers" className={HOME_LINK_CLASS}>
            マネージャー一覧
          </Link>
        }
      />
      <UnreadableJobNote unreadable={unreadable} />
    </div>
  );
}
