import type { ReactNode } from 'react';

import type { ManagerStatus, ManagerSummary } from '@alteroid/logic';
import { managerRefusalOf } from '@alteroid/core/manager-refusal-format';

// 「もう続かない」と言い切らない: send() は status を見ずに resume を試みうるため
// 「セッションは生きているので」という字面を使わない: 生きている3値の文言と紛れるため
// core の値はバレルから import しない（軽い口 `@alteroid/core/…` だけ）: eslint.config.js の @alteroid/core バレル制限のため
export function terminalFailureNote(status: ManagerStatus): ReactNode | null {
  if (status === 'failed' || status === 'lost') {
    return (
      <>
        <strong className="font-medium">このマネージャーはもう終わっている</strong>
        。セッションそのものが、
        <strong className="font-medium">依頼者が望まない終わり方で既に終端している</strong>
        。続けたいなら話しかけて resume を試みるしかなく、届く保証は無い。
      </>
    );
  }
  if (status === 'stopped') {
    return (
      <>
        <strong className="font-medium">このマネージャーはもう終わっている</strong>
        。このセッションは、その後
        <strong className="font-medium">
          人間・クローンが明示的に停止させ、確かめたうえで既に終端している
        </strong>
        。続けたいなら話しかけて resume を試みるしかなく、届く保証は無い。
      </>
    );
  }
  return null;
}

// 安全分類器に止められた回は、生きていても「話しかければ続く」と言わない: SDK は新しいセッションを始めないと以後の発言も止められうると言っている。
// 判定（refusal の有無・終端済みか）は core と同じ `managerRefusalOf` を読む（クローンへの注記 `describeManagerFailure` と割れないため）。文は人間向けにここで持つ。
// 止める・後継を立てるのは人間（かクローン）の判断で、画面は案内だけする（自動では止めない）。
export function refusalFailureNote(
  failure: ManagerSummary['lastFailure'] | undefined,
  status: ManagerStatus,
): ReactNode | null {
  const refused = managerRefusalOf(failure, status);
  if (refused === null) return null;
  return (
    <>
      <strong className="font-medium">
        このターンは安全分類器（safeguards: {refused.category ?? '不明'}）に止められた
      </strong>
      。同じセッションへ続きを頼むと、続く発言も止められうる——
      <strong className="font-medium">話しかけて続きを頼まないこと</strong>。
      {refused.alreadyEnded
        ? '続けるなら、この委譲を前任（supersedes）として後継を立てる。'
        : '続けるなら、このマネージャーを停止してから、この委譲を前任（supersedes）として後継を立てる（生きているまま後継を立てようとすると断られる）。'}
      後継は前任のやりとりを覚えていないので、要る前提は依頼文に書き直すこと。
    </>
  );
}
