// jsdom の試験で virtua の代わりに置く偽物（`vitest.config.ts` の setupFiles の `apps/web/app/virtua-test-double.setup.ts` が差し替える）。
// 本物を jsdom で動かさない: jsdom はレイアウトを持たず、virtua は表示域の高さが測れるまで1行も描かないので、発言の文言で画面を引く試験が全部空振りするため。
// 寸法を捏造して本物を動かす形にもしない: 本物は offsetParent が null の要素を測らず、捏造した寸法の上で動く virtua の判断は実物の判断ではないため（`test-support.tsx` の ResizeObserver の注記と同じ理由）。
// ⟹ この偽物は「全行をそのまま並べる」と「画面が virtua へ何を頼んだかを残す」だけを持つ。実寸での振る舞い（本当に最下部へ着くか・位置が飛ばないか）は jsdom では測れない
import {
  Children,
  isValidElement,
  useEffect,
  useImperativeHandle,
  type ReactNode,
  type Ref,
} from 'react';
import type {
  CustomContainerComponent,
  CustomItemComponent,
  ScrollToIndexOpts,
  VirtualizerHandle,
  VirtualizerProps,
} from 'virtua';

export type VirtuaRequest =
  | { kind: 'scrollToIndex'; index: number; opts: ScrollToIndexOpts | undefined }
  | { kind: 'scrollTo'; offset: number }
  | { kind: 'scrollBy'; offset: number };

export interface VirtuaRender {
  count: number;
  shift: boolean;
  keepMounted: readonly number[] | undefined;
  firstKey: string | undefined;
}

const requests: VirtuaRequest[] = [];
const renders: VirtuaRender[] = [];
const resizeListeners = new Set<() => void>();

export function virtuaRequests(): readonly VirtuaRequest[] {
  return requests;
}

export function virtuaRenders(): readonly VirtuaRender[] {
  return renders;
}

// 本物の virtua が行や表示域の寸法の変化を知らせる口（onResize）を、試験から叩く
export function fireVirtuaResize(): void {
  for (const listener of resizeListeners) listener();
}

export function resetVirtuaDouble(): void {
  requests.length = 0;
  renders.length = 0;
}

// 本物が寸法を測る前に使う見積もりと同じ値: findItemIndex を「測っていないときの本物」に寄せるため
const UNMEASURED_ITEM_SIZE = 40;

function keyOf(node: ReactNode, index: number): string {
  return isValidElement(node) && node.key !== null ? node.key : `_${index}`;
}

export function Virtualizer<T>({
  children,
  data,
  as: Container = 'div',
  item: Item = 'div',
  scrollRef,
  shift = false,
  keepMounted,
  onScroll,
  onResize,
  ref,
}: VirtualizerProps<T> & { ref?: Ref<VirtualizerHandle> }) {
  const nodes: ReactNode[] =
    typeof children === 'function'
      ? Array.from(data ?? [], (entry, index) => children(entry, index))
      : Children.toArray(children);
  const firstNode = nodes[0];
  renders.push({
    count: nodes.length,
    shift,
    keepMounted,
    firstKey: firstNode === undefined ? undefined : keyOf(firstNode, 0),
  });

  useImperativeHandle(
    ref,
    () => ({
      get cache(): never {
        throw new Error('virtua-test-double: cache は埋めていない');
      },
      get scrollOffset() {
        return scrollRef?.current?.scrollTop ?? 0;
      },
      get scrollSize() {
        return scrollRef?.current?.scrollHeight ?? 0;
      },
      get viewportSize() {
        return scrollRef?.current?.clientHeight ?? 0;
      },
      findItemIndex: (offset) =>
        Math.min(
          Math.max(Math.floor(offset / UNMEASURED_ITEM_SIZE), 0),
          Math.max(nodes.length - 1, 0),
        ),
      getItemOffset: (index) => index * UNMEASURED_ITEM_SIZE,
      getItemSize: () => UNMEASURED_ITEM_SIZE,
      scrollToIndex: (index, opts) => {
        requests.push({ kind: 'scrollToIndex', index, opts });
      },
      scrollTo: (offset) => {
        requests.push({ kind: 'scrollTo', offset });
      },
      scrollBy: (offset) => {
        requests.push({ kind: 'scrollBy', offset });
      },
    }),
    [scrollRef, nodes.length],
  );

  useEffect(() => {
    const element = scrollRef?.current;
    if (element === null || element === undefined || onScroll === undefined) return;
    const listener = () => onScroll(element.scrollTop);
    element.addEventListener('scroll', listener);
    return () => element.removeEventListener('scroll', listener);
  }, [scrollRef, onScroll]);

  useEffect(() => {
    if (onResize === undefined) return;
    resizeListeners.add(onResize);
    return () => {
      resizeListeners.delete(onResize);
    };
  }, [onResize]);

  const ContainerElement = Container as CustomContainerComponent;
  const ItemElement = Item as CustomItemComponent;
  return (
    <ContainerElement style={{}}>
      {nodes.map((node, index) =>
        typeof Item === 'string' ? (
          <Item key={keyOf(node, index)} style={{}}>
            {node}
          </Item>
        ) : (
          <ItemElement key={keyOf(node, index)} index={index} style={{}}>
            {node}
          </ItemElement>
        ),
      )}
    </ContainerElement>
  );
}
