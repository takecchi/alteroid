import { sseRetryDelay, type TopologySnapshot } from '@alteroid/logic';
import { useEffect, useState } from 'react';

import { useApiContext } from '../api';

import type { LiveStatus } from './use-journal-live';

interface TopologyLive {
  snapshot?: TopologySnapshot;
  receivedAt?: number;
  status: LiveStatus;
  unavailable?: string;
}

export interface UseTopologyOptions {
  // 手が空いてこの時間（ミリ秒）たった委譲を地図から落とす。無ければ全部
  hideIdleAfterMs?: number;
}

// どの絞りで受け取った状態かを添えて持つ。値が変わったら前の値の snapshot は返さない: 絞りの違う地図を新しい絞りの表示の下に出さないため
interface TopologyState extends TopologyLive {
  hideIdleAfterMs: number | undefined;
}

// シェルで1本張らず、呼んだ画面が開いているあいだだけ張る: キャッシュを動かさずホームだけが使うので、
// 開きっぱなしのタブに誰も見ていない地図をデーモンへ要求し続けさせない
export function useTopology(options?: UseTopologyOptions): TopologyLive {
  const { client, baseUrl } = useApiContext();
  const hideIdleAfterMs = options?.hideIdleAfterMs;
  const [state, setState] = useState<TopologyState>({ status: 'connecting', hideIdleAfterMs });

  useEffect(() => {
    const controller = new AbortController();
    let attempt = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let stopped = false;

    // 別の絞りの状態は引き継がない（張り直しの間も `connecting` に戻す）
    const current = (previous: TopologyState): TopologyState =>
      previous.hideIdleAfterMs === hideIdleAfterMs
        ? previous
        : { status: 'connecting', hideIdleAfterMs };

    async function connect(): Promise<void> {
      setState((previous) => ({ ...current(previous), status: 'connecting' }));
      try {
        for await (const message of client.topologyStream({
          signal: controller.signal,
          ...(hideIdleAfterMs === undefined ? {} : { hideIdleAfterMs }),
        })) {
          attempt = 0;
          if (message.event === 'snapshot') {
            setState({
              snapshot: message.data,
              receivedAt: Date.now(),
              status: 'live',
              hideIdleAfterMs,
            });
          } else if (message.event === 'unavailable') {
            // 直前のスナップショットは残す: 呼び手が「古い」と言えるように
            setState((previous) => ({
              ...current(previous),
              status: 'live',
              unavailable: typeof message.data?.error === 'string' ? message.data.error : '不明',
            }));
          }
          // 知らない種別（版のずれ）は読み飛ばす: 購読は切らない
        }
      } catch {
        // 切断後の張り直しはこちらの仕事: heartbeat が塞ぐのはサーバ側の穴だけ
      }
      if (stopped || controller.signal.aborted) return;

      setState((previous) => ({ ...current(previous), status: 'offline' }));
      const wait = sseRetryDelay(attempt);
      attempt += 1;
      timer = setTimeout(() => void connect(), wait);
    }

    void connect();

    return () => {
      stopped = true;
      controller.abort();
      if (timer !== undefined) clearTimeout(timer);
    };
  }, [client, baseUrl, hideIdleAfterMs]);

  if (state.hideIdleAfterMs !== hideIdleAfterMs) return { status: 'connecting' };
  return {
    status: state.status,
    ...(state.snapshot === undefined ? {} : { snapshot: state.snapshot }),
    ...(state.receivedAt === undefined ? {} : { receivedAt: state.receivedAt }),
    ...(state.unavailable === undefined ? {} : { unavailable: state.unavailable }),
  };
}
