// @vitest-environment jsdom
// 実ブラウザの保存開始前に URL が失効しないことは保証しない: jsdom はダウンロードを持たず、固定できるのは revoke の順序までのため
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { MessageAttachment } from '@alteroid/logic';

import { holdRequests, Providers, stubFetch, storeTestBaseUrl } from '~/test-support';

import MessageAttachments from './message-attachments';

const ATTACHMENT: MessageAttachment = {
  id: 'att-1',
  name: 'report.pdf',
  mediaType: 'application/pdf',
  size: 3,
  sha256: 'x',
};

let originalFetch: typeof fetch;
let createObjectURL: ReturnType<typeof vi.fn>;
let revokeObjectURL: ReturnType<typeof vi.fn>;
let originalCreate: typeof URL.createObjectURL | undefined;
let originalRevoke: typeof URL.revokeObjectURL | undefined;
let clickSpy: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  originalFetch = globalThis.fetch;
  originalCreate = URL.createObjectURL;
  originalRevoke = URL.revokeObjectURL;
  localStorage.clear();
  storeTestBaseUrl();
  createObjectURL = vi.fn(() => 'blob:test-url');
  revokeObjectURL = vi.fn();
  URL.createObjectURL = createObjectURL as unknown as typeof URL.createObjectURL;
  URL.revokeObjectURL = revokeObjectURL as unknown as typeof URL.revokeObjectURL;
  clickSpy = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
  stubFetch(() => new Response(new Uint8Array([1, 2, 3])));
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  clickSpy.mockRestore();
  globalThis.fetch = originalFetch;
  URL.createObjectURL = originalCreate as typeof URL.createObjectURL;
  URL.revokeObjectURL = originalRevoke as typeof URL.revokeObjectURL;
});

async function clickDownload() {
  const view = render(
    <Providers>
      <MessageAttachments attachments={[ATTACHMENT]} />
    </Providers>,
  );
  fireEvent.click(screen.getByRole('button', { name: 'report.pdf をダウンロード' }));
  await act(async () => {
    await vi.waitFor(() => expect(clickSpy).toHaveBeenCalledTimes(1));
  });
  return view;
}

describe('ダウンロードの失敗の文', () => {
  async function downloadAndReadAlert() {
    render(
      <Providers>
        <MessageAttachments attachments={[ATTACHMENT]} />
      </Providers>,
    );
    fireEvent.click(screen.getByRole('button', { name: 'report.pdf をダウンロード' }));
    return (await screen.findByRole('alert')).textContent;
  }

  it('404 は接頭辞なしの固定文で出す', async () => {
    stubFetch(() => new Response('{}', { status: 404 }));
    expect(await downloadAndReadAlert()).toBe('取り出せない（期限切れの可能性）');
  });

  it('それ以外の失敗は「取り出せなかった: 」を付けて、サーバの文を出す', async () => {
    stubFetch(
      () =>
        new Response(JSON.stringify({ error: 'boom' }), {
          status: 500,
          headers: { 'content-type': 'application/json' },
        }),
    );
    expect(await downloadAndReadAlert()).toBe('取り出せなかった: boom');
  });
});

describe('画像の添付のプレビュー', () => {
  const IMAGE: MessageAttachment = {
    id: 'img-1',
    name: 'shot.png',
    mediaType: 'image/png',
    size: 3,
    sha256: 'y',
  };

  function renderImage() {
    return render(
      <Providers>
        <MessageAttachments attachments={[IMAGE]} />
      </Providers>,
    );
  }

  it('取り出した中身を blob: URL にして出し、画面から外れたら解放する', async () => {
    const view = renderImage();
    const image = await screen.findByAltText('shot.png');
    expect(image.getAttribute('src')).toBe('blob:test-url');
    expect(createObjectURL).toHaveBeenCalledTimes(1);
    expect(revokeObjectURL).not.toHaveBeenCalled();

    view.unmount();
    expect(revokeObjectURL).toHaveBeenCalledTimes(1);
    expect(revokeObjectURL).toHaveBeenCalledWith('blob:test-url');
  });

  it('取り出せなかったら、失敗の文を出し、URL は作らない', async () => {
    stubFetch(() => new Response('{}', { status: 404 }));
    renderImage();
    expect((await screen.findByRole('alert')).textContent).toBe(
      'shot.png: 取り出せない（期限切れの可能性）',
    );
    expect(createObjectURL).not.toHaveBeenCalled();
  });

  it('外れたあとに届いた中身では URL を作らない（作ると誰も解放しない）', async () => {
    const hold = holdRequests(({ url }) => url.includes('/attachments/img-1'));
    const view = renderImage();
    await act(async () => {
      await vi.waitFor(() => expect(hold.held()).toBe(1));
    });

    view.unmount();
    await act(async () => {
      hold.open();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    expect(createObjectURL).not.toHaveBeenCalled();
    expect(revokeObjectURL).not.toHaveBeenCalled();
  });
});

describe('画像と動画を窓で開いて送る', () => {
  const media = (id: string, name: string, mediaType: string, size = 3): MessageAttachment => ({
    id,
    name,
    mediaType,
    size,
    sha256: id,
  });
  const BIG = 5 * 1024 * 1024 + 1;
  const FIRST = media('img-1', 'first.png', 'image/png');
  const SECOND = media('img-2', 'second.jpg', 'image/jpeg');
  const CLIP = media('vid-1', 'clip.webm', 'video/webm');
  const PDF = media('doc-1', 'notes.pdf', 'application/pdf');

  let fetched: string[];
  beforeEach(() => {
    let made = 0;
    createObjectURL.mockImplementation(() => `blob:url-${++made}`);
    fetched = stubFetch(() => new Response(new Uint8Array([1, 2, 3]))).calls;
  });

  function renderAll(attachments: MessageAttachment[]) {
    return render(
      <Providers>
        <MessageAttachments attachments={attachments} />
      </Providers>,
    );
  }

  const fetchesOf = (id: string) => fetched.filter((url) => url.endsWith(`/attachments/${id}`));
  const shown = (dialog: HTMLElement) =>
    within(dialog).queryByRole('img')?.getAttribute('alt') ??
    within(dialog)
      .getByLabelText(/\.webm$/)
      .getAttribute('aria-label');

  async function open(name: string) {
    fireEvent.click(await screen.findByRole('button', { name }));
    return screen.findByRole('dialog');
  }

  it('複数枚なら、何枚目かを出し、前後のボタンで送る（端では反対の端へ回る）', async () => {
    renderAll([FIRST, SECOND]);
    await screen.findByAltText('second.jpg');
    const dialog = await open('first.png');

    expect(shown(dialog)).toBe('first.png');
    expect(within(dialog).getByText('1 / 2')).toBeTruthy();

    fireEvent.click(within(dialog).getByRole('button', { name: '次の添付' }));
    expect(shown(dialog)).toBe('second.jpg');
    expect(within(dialog).getByText('2 / 2')).toBeTruthy();

    fireEvent.click(within(dialog).getByRole('button', { name: '次の添付' }));
    expect(shown(dialog)).toBe('first.png');

    fireEvent.click(within(dialog).getByRole('button', { name: '前の添付' }));
    expect(shown(dialog)).toBe('second.jpg');
  });

  it('← → のキーでも送る', async () => {
    renderAll([FIRST, SECOND]);
    await screen.findByAltText('second.jpg');
    const dialog = await open('second.jpg');
    expect(shown(dialog)).toBe('second.jpg');

    fireEvent.keyDown(dialog, { key: 'ArrowLeft' });
    expect(shown(dialog)).toBe('first.png');
    fireEvent.keyDown(dialog, { key: 'ArrowRight' });
    expect(shown(dialog)).toBe('second.jpg');
  });

  it('1枚だけなら、送るボタンも何枚目かも出さない', async () => {
    renderAll([FIRST]);
    const dialog = await open('first.png');

    expect(shown(dialog)).toBe('first.png');
    expect(within(dialog).queryByRole('button', { name: '次の添付' })).toBeNull();
    expect(within(dialog).queryByRole('button', { name: '前の添付' })).toBeNull();
    expect(within(dialog).queryByText(/\d+ \/ \d+/)).toBeNull();
  });

  it('窓で開いても画像を取り直さない（縮小表示が取った中身を使う）', async () => {
    renderAll([FIRST]);
    const dialog = await open('first.png');

    expect(within(dialog).getByRole('img').getAttribute('src')).toBe(
      screen.getAllByAltText('first.png')[0]?.getAttribute('src'),
    );
    expect(fetchesOf('img-1')).toHaveLength(1);
  });

  it('動画は窓でその場で再生できる形で出し、ダウンロードの口も残す', async () => {
    renderAll([CLIP]);
    const tile = await screen.findByRole('button', { name: 'clip.webm を再生' });

    fireEvent.click(tile);
    const dialog = await screen.findByRole('dialog');
    const video = await within(dialog).findByLabelText('clip.webm');

    expect(video.tagName).toBe('VIDEO');
    expect(video.hasAttribute('controls')).toBe(true);
    expect(video.getAttribute('src')).toMatch(/^blob:/);
    const download = within(dialog).getByRole('link', { name: /ダウンロード/ });
    expect(download.getAttribute('download')).toBe('clip.webm');
    expect(download.getAttribute('href')).toBe(video.getAttribute('src'));
    expect(fetchesOf('vid-1')).toHaveLength(1);
  });

  it('画像と動画が混ざっていれば、同じ窓で続けて送れる（ファイルは送る先に入れない）', async () => {
    renderAll([FIRST, PDF, CLIP]);
    const dialog = await open('first.png');
    expect(within(dialog).getByText('1 / 2')).toBeTruthy();

    fireEvent.click(within(dialog).getByRole('button', { name: '次の添付' }));
    expect((await within(dialog).findByLabelText('clip.webm')).tagName).toBe('VIDEO');
    expect(within(dialog).getByText('2 / 2')).toBeTruthy();
  });

  it('動画の上の ← → は窓を送らない（動画のシークに譲る）', async () => {
    renderAll([CLIP, FIRST]);
    fireEvent.click(await screen.findByRole('button', { name: 'clip.webm を再生' }));
    const dialog = await screen.findByRole('dialog');
    const video = await within(dialog).findByLabelText('clip.webm');

    fireEvent.keyDown(video, { key: 'ArrowRight' });
    expect(within(dialog).getByText('1 / 2')).toBeTruthy();
    expect(within(dialog).getByLabelText('clip.webm')).toBe(video);
  });

  it('閉じたら、開くときに押した縮小表示へフォーカスを戻す（送った後でも）', async () => {
    renderAll([FIRST, CLIP]);
    const tile = await screen.findByRole('button', { name: 'clip.webm を再生' });
    fireEvent.click(tile);
    const dialog = await screen.findByRole('dialog');
    fireEvent.click(within(dialog).getByRole('button', { name: '次の添付' }));

    fireEvent.keyDown(dialog, { key: 'Escape' });
    await vi.waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    // Radix は閉じた後のフォーカスを setTimeout で戻すので、戻るまで待つ
    await vi.waitFor(() => expect(document.activeElement).toBe(tile));
  });

  it('窓で取った動画（サムネを持たない大きな動画）から離れたら、その URL を解放する', async () => {
    renderAll([media('vid-big', 'big.webm', 'video/webm', BIG), FIRST]);
    fireEvent.click(await screen.findByRole('button', { name: 'big.webm を再生' }));
    const dialog = await screen.findByRole('dialog');
    const src = (await within(dialog).findByLabelText('big.webm')).getAttribute('src');

    fireEvent.click(within(dialog).getByRole('button', { name: '次の添付' }));
    expect(revokeObjectURL).toHaveBeenCalledWith(src);
  });

  describe('一覧の動画のサムネ', () => {
    let reveal: () => void;
    beforeEach(() => {
      const observed: ((entries: { isIntersecting: boolean }[]) => void)[] = [];
      class FakeObserver {
        constructor(private readonly callback: (entries: { isIntersecting: boolean }[]) => void) {}
        observe() {
          observed.push(this.callback);
        }
        disconnect() {}
        unobserve() {}
      }
      vi.stubGlobal('IntersectionObserver', FakeObserver);
      reveal = () =>
        act(() => observed.forEach((callback) => callback([{ isIntersecting: true }])));
    });
    afterEach(() => {
      vi.unstubAllGlobals();
    });

    const thumbnailOf = (name: string) =>
      screen.getByRole('button', { name: `${name} を再生` }).querySelector('video');

    it('画面に入るまで取らず、入ったら取って最初のフレームを出す（再生はしない）', async () => {
      renderAll([CLIP]);
      await screen.findByRole('button', { name: 'clip.webm を再生' });
      expect(fetchesOf('vid-1')).toHaveLength(0);
      expect(thumbnailOf('clip.webm')).toBeNull();

      reveal();
      await vi.waitFor(() => expect(thumbnailOf('clip.webm')).not.toBeNull());
      const video = thumbnailOf('clip.webm') as HTMLVideoElement;
      expect(video.getAttribute('src')).toMatch(/^blob:/);
      expect(video.getAttribute('preload')).toBe('metadata');
      expect(video.muted).toBe(true);
      expect(video.hasAttribute('autoplay')).toBe(false);
      expect(video.hasAttribute('controls')).toBe(false);
      expect(fetchesOf('vid-1')).toHaveLength(1);
    });

    it('5 MiB を超える動画は、画面に入っても取らずにタイルのまま', async () => {
      renderAll([media('vid-big', 'big.webm', 'video/webm', BIG)]);
      await screen.findByRole('button', { name: 'big.webm を再生' });

      reveal();
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
      expect(fetchesOf('vid-big')).toHaveLength(0);
      expect(thumbnailOf('big.webm')).toBeNull();
      expect(screen.getByText('big.webm')).toBeTruthy();
    });

    it('ちょうど 5 MiB の動画はサムネにする', async () => {
      renderAll([media('vid-5', 'five.webm', 'video/webm', BIG - 1)]);
      await screen.findByRole('button', { name: 'five.webm を再生' });

      reveal();
      await vi.waitFor(() => expect(thumbnailOf('five.webm')).not.toBeNull());
    });

    it('取れなかったら、名前と大きさのタイルに戻す', async () => {
      stubFetch(() => new Response('{}', { status: 404 }));
      renderAll([CLIP]);
      await screen.findByRole('button', { name: 'clip.webm を再生' });

      reveal();
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
      expect(thumbnailOf('clip.webm')).toBeNull();
      expect(screen.getByText('clip.webm')).toBeTruthy();
    });

    it('最初のフレームを出せなかったら、名前と大きさのタイルに戻す', async () => {
      renderAll([CLIP]);
      reveal();
      await vi.waitFor(() => expect(thumbnailOf('clip.webm')).not.toBeNull());

      fireEvent.error(thumbnailOf('clip.webm') as HTMLVideoElement);
      expect(thumbnailOf('clip.webm')).toBeNull();
      expect(screen.getByText('clip.webm')).toBeTruthy();
    });

    it('窓で開いたら、一覧で取った中身を使い回して取り直さない', async () => {
      renderAll([CLIP]);
      reveal();
      await vi.waitFor(() => expect(thumbnailOf('clip.webm')).not.toBeNull());
      const src = thumbnailOf('clip.webm')?.getAttribute('src');

      fireEvent.click(screen.getByRole('button', { name: 'clip.webm を再生' }));
      const dialog = await screen.findByRole('dialog');
      const video = await within(dialog).findByLabelText('clip.webm');

      expect(video.getAttribute('src')).toBe(src);
      expect(fetchesOf('vid-1')).toHaveLength(1);
    });
  });

  it('ブラウザがその場で再生できない動画（mov）は、今までどおりダウンロードにする', async () => {
    renderAll([media('vid-2', 'clip.mov', 'video/quicktime')]);

    expect(await screen.findByRole('button', { name: 'clip.mov をダウンロード' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'clip.mov を再生' })).toBeNull();
  });
});

describe('ダウンロードの URL の取り消し', () => {
  it('click の時点では取り消さず、猶予のあとに取り消す', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    await clickDownload();

    expect(createObjectURL).toHaveBeenCalledTimes(1);
    expect(revokeObjectURL).not.toHaveBeenCalled();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000);
    });
    expect(revokeObjectURL).toHaveBeenCalledTimes(1);
    expect(revokeObjectURL).toHaveBeenCalledWith('blob:test-url');
  });

  it('画面から外れても、猶予のあとに取り消す（漏らさない）', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const view = await clickDownload();

    view.unmount();
    expect(revokeObjectURL).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(60_000);
    expect(revokeObjectURL).toHaveBeenCalledTimes(1);
    expect(revokeObjectURL).toHaveBeenCalledWith('blob:test-url');
  });
});
