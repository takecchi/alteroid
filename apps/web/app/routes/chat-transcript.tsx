import type { CustomContainerComponentProps, CustomItemComponentProps } from 'virtua';

// 仮想化した「やりとり」の一覧の外枠。<ul> と名前は仮想化の前の一覧（ChatMessageList）と同じ: 読み上げと試験が一覧として引くため
export function TranscriptList({ style, children, ref }: CustomContainerComponentProps) {
  return (
    <ul ref={ref} aria-label="やりとり" style={style}>
      {children}
    </ul>
  );
}

// 行の間は外枠の下の余白で空ける: 仮想化した行は絶対配置で、一覧の flex の gap が効かないため（余白も行の高さとして測られる）
export function TranscriptRow({ style, children, ref }: CustomItemComponentProps) {
  return (
    <li ref={ref} style={style} className="pb-3">
      {children}
    </li>
  );
}
