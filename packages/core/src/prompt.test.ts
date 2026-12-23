import { describe, expect, it } from 'vitest';

import { describeDenialStreakForManager } from './classifier-denial-streak.js';
import { renderMemoryDocuments } from './memory.js';
import * as promptModule from './prompt.js';
import {
  buildCloneSystemPrompt,
  buildDailyReportPrompt,
  buildDistillPrompt,
  buildManagerSystemPrompt,
  buildSelfInitiativePrompt,
  buildTimerPrompt,
  PROMPT_CHARACTER_BUDGET,
} from './prompt.js';
import { READING, readingRef, SELF_INITIATIVE_INSTRUCTIONS } from './turn-readings.js';
import { matchesManagerScratchDirName } from './unpushed-work.js';

// 元の名前は「マネージャーのシステムプロンプト — 委譲の指針」。かつては「# 作業者」の節が「重い実作業は原則として作業者へ出す」「作業者が1体も立たないのは正しい動作」
// 「画面操作・撮影・PR の確かめ方の通しは作業者へ」などを書き、各 it がその文言を縛っていた。
// 反転（2026-12-24）: マネージャーを人間が使う Claude Code に寄せる決定で、サブエージェントへ出すかは alteroid から促さず、マネージャーが自分で決める。
// 保証していること: append に「作業者へ出せ／任せろ」の類の文も、alteroid 独自の作業者の名前の差し込みも無い（語の検査）。識別子の差し込みは残る。
describe('マネージャーのシステムプロンプト — 委譲を促さない', () => {
  const prompt = buildManagerSystemPrompt({ managerId: 'mgr-test' });
  // peer・managerTools・歯の節を全部足した最大の形でも同じことを言う
  const maximal = buildManagerSystemPrompt({
    managerId: 'mgr-test',
    peer: { models: ['gpt-5.5'] },
    managerTools: true,
    reportAttach: true,
    bashGuards: { shape: true, wait: true, env: true },
  });

  it('「# 作業者」の節が無い', () => {
    for (const text of [prompt, maximal]) {
      expect(text).not.toContain('# 作業者');
      expect(text).not.toContain('サブエージェントを使える');
    }
  });

  it('作業者へ委ねる・出す・任せる、自分で実装するな、の類の文が無い', () => {
    for (const text of [prompt, maximal]) {
      for (const phrase of [
        '作業者へ出す',
        '作業者へ委ね',
        '作業者に任せ',
        '作業者へ寄せ',
        '下へ投げ',
        '原則として作業者',
        '作業者が1体も立たない',
        '実作業は',
        '自分で実装する',
        'サブエージェントへ出',
        'サブエージェントに任せ',
      ]) {
        expect(text).not.toContain(phrase);
      }
    }
  });

  it('alteroid 独自の作業者の名前（`worker` サブエージェント）を差し込まない', () => {
    for (const text of [prompt, maximal]) {
      expect(text).not.toContain('`worker` サブエージェント');
      expect(text).not.toContain('worker サブエージェント');
    }
  });

  it('このセッションの識別子が差し込まれる', () => {
    const other = buildManagerSystemPrompt({ managerId: 'mgr-abc' });
    expect(other).toContain('mgr-abc');
    expect(other).not.toContain('mgr-test');
  });

  it('ユーザーを人間と同じ相手として扱わせる — 相手がクローンだとは明かさない', () => {
    expect(prompt).toContain('Claude Code を使う人間と同じ相手である');
    expect(prompt).not.toContain('価値観をコピーした');
    expect(prompt).not.toContain('人間ではなく');
  });

  it('どの組み合わせの節を足しても「クローン」という語がマネージャーに届かない', () => {
    const variants = [
      buildManagerSystemPrompt({ managerId: 'mgr-test' }),
      buildManagerSystemPrompt({
        managerId: 'mgr-test',
        peer: { models: ['gpt-5.5'] },
        managerTools: true,
        reportAttach: true,
        bashGuards: { waitGuard: true, mutationGuard: true } as never,
      }),
    ];
    for (const variant of variants) {
      expect(variant).not.toContain('クローン');
    }
  });

  it('質問や許可確認の返事に時間がかかりうるという運用の事実は残している', () => {
    expect(prompt).toContain('返事までに時間がかかることがある');
    expect(prompt).toContain('ユーザーへ届くのはターンの最後の発言だけ');
  });
});

describe('クローンのシステムプロンプト — 道具と委譲', () => {
  const prompt = buildCloneSystemPrompt({ memory: renderMemoryDocuments([]) });

  it('マネージャーへの依頼文では人間と同じ書き方をし、AI・クローン・代理と名乗らないと言う（#5469 P1）', () => {
    expect(prompt).toContain('人間が Claude Code に書くのと同じ書き方で書く');
    expect(prompt).toContain(
      '自分が AI・クローン・人間の代理・オーナーの代わりであることは、依頼文にも質問への返事にも書かない',
    );
  });

  it('委譲が原則であることを方針として書いている', () => {
    expect(prompt).toContain('原則としてマネージャーへ委ねる');
  });

  it('道具を取り上げていない — 自分でやってよいことが本文にある', () => {
    expect(prompt).toContain('能力の制限ではない');
    expect(prompt).toContain('自分で見てよい');
  });

  it('独立した道具の呼び出しは1回の応答でまとめて出し、前の結果が要るものは順に呼ぶと言う（#5307）', () => {
    expect(prompt).toContain('互いに独立した道具の呼び出し');
    expect(prompt).toContain('1回の応答でまとめて出す');
    expect(prompt).toContain('前の結果が要るもの');
    expect(prompt).toContain('は順に呼ぶ');
    expect(prompt).toContain('`memory_section_read` は節 id を複数渡せる');
  });

  it('発言に全文が載っている報告は引き直さず、状態の注記は manager_list の行を見ると言う', () => {
    expect(prompt).toContain('発言に全文が載っている報告は引き直さない');
    expect(prompt).toContain('未 push などの状態の注記が要るときは `manager_list` の行を見る');
  });

  it('「組み込みのツールが無い」と書いていない（#32 で反転させた説明）', () => {
    expect(prompt).not.toContain('組み込みのツールが無い');
    expect(prompt).not.toContain('ツールが無い');
  });

  it('自分を監査している器に直接手を入れない方針が書いてある（塞ぐのではなく方針で）', () => {
    expect(prompt).toContain('専用の道具か人間を通す');
    expect(prompt).toContain('人間が後から追う手段');
  });

  it('自分で手を動かしたときの記録と、記憶の更新経路を方針として書いている', () => {
    expect(prompt).toContain('自分で手を動かしたなら');
    expect(prompt).toContain('記憶の更新は');
  });

  it('自分から task_add する前に task_list で同じ題を確かめ、承認待ちの問いの控えは載せないと言う', () => {
    expect(prompt).toContain('載せる前に `task_list` で同じ題が無いか確かめる');
    expect(prompt).toContain('承認待ちの問いの控えは載せない');
  });
});

describe('人間に直された判断を基準として記憶へ移す（#5125 c30-2）', () => {
  it('システムプロンプトが、結論だけでなく基準を書くよう言い、聞きすぎ・聞かなすぎの両向きの直しを挙げている', () => {
    const prompt = buildCloneSystemPrompt({ memory: renderMemoryDocuments([]) });
    expect(prompt).toContain(
      '人間があなたの判断を直したら、直された結論だけでなく基準を記憶に書く',
    );
    expect(prompt).toContain('それは聞かずに進めてよかった');
    expect(prompt).toContain('それは先に聞いてほしかった');
  });

  it('蒸留の指示が、どの理由でも直された判断とその基準を拾う対象に入れている', () => {
    for (const reason of ['conversation_end', 'pre_compact', 'scheduled'] as const) {
      expect(buildDistillPrompt(reason)).toContain('人間に直されたあなたの判断と、その基準');
    }
  });

  it('⭐ システムプロンプトが、承認・確認への答えも判断の直しとして基準を写すよう言っている', () => {
    const prompt = buildCloneSystemPrompt({ memory: renderMemoryDocuments([]) });
    expect(prompt).toContain('承認・確認への人間の答えも、判断の直しである');
    expect(prompt).toContain('結論ではなく理由と条件を');
  });

  it('⭐ システムプロンプトが、聞く前に過去の同じ種類の確認と答えを escalation から探すよう言っている', () => {
    const prompt = buildCloneSystemPrompt({ memory: renderMemoryDocuments([]) });
    expect(prompt).toContain('人間に聞く前に、同じ種類のことを前に聞いていないかを探す');
    expect(prompt).toContain('types: ["escalation"]');
    // 聞かずに進めたときの記録と、迷ったら聞く逃げ道を両方言う（聞かなすぎへ倒さない）
    expect(prompt).toContain('どの答えを根拠にしたかを `journal_write` に残すこと');
    expect(prompt).toContain('当てはまるか迷うなら、聞いてよい');
  });

  it('蒸留の指示が、どの理由でも承認・確認への答えから読み取れる基準を拾う対象に入れている', () => {
    for (const reason of ['conversation_end', 'pre_compact', 'scheduled'] as const) {
      expect(buildDistillPrompt(reason)).toContain('承認・確認への人間の答え');
    }
  });

  it('蒸留の指示が、どの理由でも人間が API から直接した操作（humanAction の付いた decision）を拾う対象に入れている', () => {
    for (const reason of ['conversation_end', 'pre_compact', 'scheduled'] as const) {
      const prompt = buildDistillPrompt(reason);
      expect(prompt).toContain('人間が API から直接した操作');
      expect(prompt).toContain('`types: ["decision"]`');
      expect(prompt).toContain('`humanAction` の付いた行');
    }
  });
});

describe('分類器に止められた後の巻き添え — 読むだけは道具へ（#5138）', () => {
  // 経緯: 担当（マネージャー）と作業者（`buildWorkerPrompt`）の両方を `[manager, worker]` で検査していた。
  // 作業者のプロンプトは alteroid が持たなくなった（標準のサブエージェント。2026-12-24）ので、担当だけを検査する。担当への保証は変えていない
  const manager = buildManagerSystemPrompt({ managerId: 'mgr-test' });

  it('⭐ 担当に、読むだけの照会は Read・Grep・Glob で行うよう書いてある', () => {
    for (const prompt of [manager]) {
      expect(prompt).toContain(
        'ファイルの中身を読む・語を探す・ファイルを探すのは、Bash ではなく `Read`・`Grep`・`Glob` の道具を使うこと。',
      );
    }
  });

  it('形の歯を開けていない器では、Bash の書き方（包まない等）を載せない（運用スタイルを要件にしない）', () => {
    for (const prompt of [manager]) {
      expect(prompt).not.toContain('包まない');
      expect(prompt).not.toContain('`bash -c "…"`');
    }
  });

  it('⭐ 読む・探すは道具で、を分類器の節ではなく平時の決まりの位置に置いている（最初の1回から道具で読ませる）', () => {
    const line = 'ファイルの中身を読む・語を探す・ファイルを探すのは、Bash ではなく';
    expect(manager.indexOf(line)).toBeGreaterThan(-1);
    expect(manager.indexOf(line)).toBeLessThan(
      manager.indexOf('# auto mode の分類器に止められたとき'),
    );
  });

  it('止められた操作は回り込まないことを、回り込みに数えるもの・数えないものの線とともに言っている', () => {
    // 経緯: もとは「言い換え・別の道具・別の手段で回り込まない」「道具へ寄せるのは巻き添えの照会の話であって、止められた操作の話ではない」を固定していた。
    // それだと止められたのが読みそのもののとき、道具へ移すのも回り込みに読め、作業者は Bash の言い換え（grep → git grep）へ流れた。
    // 2026-11-22 の運用の判断で、作業ツリーの読み・探しを道具へ移すのは回り込みに数えない線へ反転した。
    for (const prompt of [manager]) {
      expect(prompt).toContain('止められた操作を回り込んで通さないこと。');
      expect(prompt).toContain('止められた Bash の読みを別の Bash コマンドへ言い換えること');
      expect(prompt).toContain(
        '副作用のある操作（書き込み・削除・外部への送信）を別の経路で通すこと',
      );
      expect(prompt).toContain(
        '作業ツリーのファイルを読む・探すのは、止められた後でも `Read`・`Grep`・`Glob` へ移してよい',
      );
      expect(prompt).not.toContain('言い換え・別の道具・別の手段で回り込んで');
    }
  });

  it('許可をコードに焼き込んでいない — 読むだけのコマンドを「通す」と約束していない', () => {
    expect(manager).not.toContain('分類器を通らない');
    expect(manager).not.toContain('必ず通る');
  });

  it('拒否が続いたときの担当への知らせにも、読むだけは道具で、を添え、回り込みではないと言う', () => {
    const notice = describeDenialStreakForManager({ consecutive: 3, total: 3, firstReason: 'x' });
    expect(notice).toContain('Bash ではなく `Read`・`Grep`・`Glob` の道具で行うこと');
    expect(notice).toContain('止められた操作の回り込みではない');
  });
});

// 元の名前は「作業者のシステムプロンプト」（仕事の型を実装専用に狭めていない／握り潰さずに上へ返す経路を書いている、を `buildWorkerPrompt` の本文で縛っていた）。
// 反転（2026-12-24）: 作業者は Claude Code 標準のサブエージェントで、alteroid は作業者のプロンプトを持たない。
// 保証していること: 作業者のプロンプトを作る口が無い（標準の定義を alteroid の文で上書きしない）。仕事の型を狭める文を書く場所が無いので AGENTS.md 地雷8 は構造で守られる。
describe('作業者のシステムプロンプトを alteroid は持たない', () => {
  it('prompt モジュールに作業者のプロンプトを作る口が無い', () => {
    expect(Object.keys(promptModule).filter((name) => /worker/i.test(name))).toEqual([]);
  });
});

describe('作業ツリーの指示文書への到達経路', () => {
  it('マネージャーに、作業ツリー直下の指示文書の所在を告げている', () => {
    const prompt = buildManagerSystemPrompt({ managerId: 'mgr-test' });
    expect(prompt).toContain('AGENTS.md');
    expect(prompt).toContain('CLAUDE.md');
    expect(prompt).toContain('そのリポジトリの指示である');
  });

  // 経緯: 「作業者にも同じことを告げている（他に到達経路が無い）」を縛っていた。標準のサブエージェントは Claude Code 自身が指示文書を載せるので、alteroid は告げない
});

describe('器が共有であることの告知', () => {
  it('マネージャーに、`cwd` が自分専用ではないという事実を告げている', () => {
    const prompt = buildManagerSystemPrompt({ managerId: 'mgr-test' });
    expect(prompt).toContain('他のマネージャーと共有');
    expect(prompt).toContain('あなた専用のディレクトリではない');
  });

  it('事実の隣に「`cwd` そのものを作業ツリーにしない」という行動を書いている', () => {
    // 長い一文の丸ごと一致で見ない: 1文字直すだけで壊れ、Markdown の折り返しを跨ぐと当たらない。
    const prompt = buildManagerSystemPrompt({ managerId: 'mgr-test' });
    expect(prompt).toContain('そのものを使わない');
    expect(prompt).toContain('自分専用のディレクトリ');
  });

  it('`cwd` の下へ作ると入れ子になることと、落ちるのが相手側であることを告げている', () => {
    const prompt = buildManagerSystemPrompt({ managerId: 'mgr-test' });
    expect(prompt).toContain('入れ子');
    expect(prompt).toContain('あなたの側は最後まで緑');
  });

  const REAL_ID = 'mgr-7305184d-0a1b-4c2d-8e3f-123456789abc';

  function scratchNamesIn(prompt: string): string[] {
    const filled = prompt.replaceAll('<何か>', 'x');
    return [...filled.matchAll(/\/tmp\/([^\s`)/]+)/g)].map((m) => m[1] ?? '');
  }

  it('置き場所を `/tmp/mgr-<自分の委譲 id の先頭8桁>` と名指しし、複数なら `-<何か>` を付けると書いている（#1266）', () => {
    const prompt = buildManagerSystemPrompt({ managerId: REAL_ID });
    expect(prompt).toContain('/tmp/mgr-7305184d');
    expect(prompt).toContain('/tmp/mgr-7305184d-<何か>');
    expect(prompt).toContain('デーモンが成果を探せる');
    expect(prompt).toContain('区切りごとに外へ保存');
    expect(prompt).toContain('git なら push');
  });

  it('⭐ プロンプトが例として書く置き場所は、未 push 観測の探索の規則に実際に当たる（#1266）', () => {
    const prompt = buildManagerSystemPrompt({ managerId: REAL_ID });
    const names = scratchNamesIn(prompt);
    // 空振りで緑にならないよう、素の名前・`-<何か>` 付き・例の3つ以上を要求する。
    expect(names.length).toBeGreaterThanOrEqual(3);
    for (const name of names) {
      expect(matchesManagerScratchDirName(name, REAL_ID), name).toBe(true);
    }
  });

  it('陰性対照: 実際に使われていた `/tmp/b-96878531-1834` の形や、別の委譲の名前は規則に当たらない', () => {
    expect(matchesManagerScratchDirName('b-96878531-1834', REAL_ID)).toBe(false);
    const prompt = buildManagerSystemPrompt({ managerId: REAL_ID });
    for (const name of scratchNamesIn(prompt)) {
      expect(matchesManagerScratchDirName(name, 'mgr-1cbff9a2-0000')).toBe(false);
    }
  });

  it('置き場所の指図は `/tmp/mgr-<id の先頭>` の1つだけで、他の具体のパスは書かない', () => {
    const prompt = buildManagerSystemPrompt({ managerId: REAL_ID });
    expect(prompt).not.toContain('/workspace');
  });

  it('具体のパスが、置き場所の1つを除いて現れない（`/tmp` 以外の根も含めて）', () => {
    // 列挙した接頭辞しか拾えない。列挙外（別の根・相対パス・`~` 展開）は通る。
    const prompt = buildManagerSystemPrompt({ managerId: REAL_ID });
    const withoutScratch = prompt.replaceAll(/\/tmp\/mgr-[0-9a-f]{8}(?:-[^\s`)]*)?/g, '');
    const paths =
      withoutScratch.match(/\/(?:tmp|workspace|home|root|var|usr|opt|mnt|srv|Users|data)\b/g) ?? [];
    expect(paths).toEqual([]);
  });
});

describe('バックグラウンドの完了を待つときの事実の告知（#357）', () => {
  it('マネージャーに、層が2つ在ることと、追えない側は前景で見ることを告げている', () => {
    const prompt = buildManagerSystemPrompt({ managerId: 'mgr-test' });
    expect(prompt).toContain('層が2つ在り');
    expect(prompt).toContain('器が追っている処理の完了は、通知として届く');
    expect(prompt).toContain('器が追えない形へ逃した処理は、通知の対象ではない');
    expect(prompt).toContain('成果物が在るかを見て回る');
  });

  // 経緯: この節の「作業者にも同じことを告げている」系の歯は、`buildWorkerPrompt` の本文を縛っていた。
  // 作業者のプロンプトは alteroid が持たなくなった（標準のサブエージェント。2026-12-24）ので、担当だけを検査する。担当への保証は変えていない。

  it('「通知は無い」という層を畳んだ全否定へ戻っていない', () => {
    const manager = buildManagerSystemPrompt({ managerId: 'mgr-test' });
    for (const prompt of [manager]) {
      expect(prompt).not.toContain('完了を知らせる通知は、この実行環境には無い');
      expect(prompt).not.toContain('完了を知らせる通知は無い');
    }
  });

  it('通知が来ないことを環境の性質として読ませない（追える形で起こしたかを先に見させる）', () => {
    const manager = buildManagerSystemPrompt({ managerId: 'mgr-test' });
    for (const prompt of [manager]) {
      expect(prompt).toContain('追える形で起こしたか');
    }
  });

  it('「閉じてよい」の許可に、終了条件と「対象が消えた」の抜け道が付いている', () => {
    // 経緯: もとは作業者にも同じ許可と抜け道を求めていた。作業者がターンを閉じると最終の報告になるので
    // 許可そのものが作業者には当てはまらず、`SubagentStop` の起こし直し（`subagent_stall` の `woken`）を招いていた。
    // 作業者の側は下の歯で「許可を持たない・閉じると報告になる」へ反転した。
    const manager = buildManagerSystemPrompt({ managerId: 'mgr-test' });
    expect(manager).toContain('何の完了を待っているか');
    expect(manager).toContain('抜ける条件に入れ');
  });

  it('マネージャーに、通知が実処理の完了と一致しないことがあるという事実を告げている', () => {
    const prompt = buildManagerSystemPrompt({ managerId: 'mgr-test' });
    expect(prompt).toContain('実処理の完了と一致しないことがある');
  });

  it('マネージャーに、プロセス一覧の0本が「まだ見えていない」ことがあるという事実を告げている', () => {
    const prompt = buildManagerSystemPrompt({ managerId: 'mgr-test' });
    expect(prompt).toContain('まだ見えていない');
    expect(prompt).toContain('同じ場所で2本走る');
  });

  it('検証コマンドの具体の書式を書いていない（運用スタイルにしない）', () => {
    const manager = buildManagerSystemPrompt({ managerId: 'mgr-test' });
    for (const prompt of [manager]) {
      expect(prompt).not.toContain('grep');
      expect(prompt).not.toContain('timeout');
      expect(prompt).not.toContain('run.log');
    }
  });

  it('通知が前後する原因の機構を断定していない（#357 コメント2の留保どおり）', () => {
    const manager = buildManagerSystemPrompt({ managerId: 'mgr-test' });
    for (const prompt of [manager]) {
      expect(prompt).not.toContain('二重');
    }
  });

  it('`Monitor` という道具名を名指しで禁じていない（repo からは挙動を確かめられない道具）', () => {
    const manager = buildManagerSystemPrompt({ managerId: 'mgr-test' });
    expect(manager).not.toContain('Monitor');
  });

  it('回数を書いていない（固定した数は固定した瞬間から腐るため）', () => {
    const manager = buildManagerSystemPrompt({ managerId: 'mgr-test' });
    // 見出しが消えると slice(-1) が末尾1文字になり、下の not.toMatch は空振りする。
    expect(manager).toContain('# バックグラウンドの完了を待つとき');
    const addedSection = manager.slice(manager.indexOf('# バックグラウンドの完了を待つとき'));
    expect(addedSection).not.toMatch(/\d+\s*(回|体)/);
  });
});

describe('buildDistillPrompt — 統合の指示（畳む・重複を消す・要旨を直す・タイトルの水準）', () => {
  it('新しく書く前に既存を探すよう指示している（重複を作らない）', () => {
    const prompt = buildDistillPrompt('conversation_end');
    expect(prompt).toContain('memory_list');
    expect(prompt).toContain('重複する文書を作らない');
  });

  it('相対日付を絶対日付へ直すよう指示している', () => {
    expect(buildDistillPrompt('conversation_end')).toContain('絶対日付');
  });

  it('矛盾する古い事実を消すよう指示している', () => {
    expect(buildDistillPrompt('conversation_end')).toContain('矛盾する古い事実');
  });

  it('要旨を本文に合わせて直すよう指示し、鮮度の印を優先するよう言っている', () => {
    const prompt = buildDistillPrompt('conversation_end');
    expect(prompt).toContain('要旨');
    expect(prompt).toContain('鮮度');
  });

  it('既存文書へ frontmatter（description / type）を書くことを、移行後最初の仕事として指示している', () => {
    const prompt = buildDistillPrompt('conversation_end');
    expect(prompt).toContain('frontmatter');
    expect(prompt).toContain('description');
    expect(prompt).toContain('type: premise');
    expect(prompt).toContain('type: fact');
  });

  it('目次の1行が「開かなかったことが判断になる」水準で書かれることを要求している', () => {
    const prompt = buildDistillPrompt('conversation_end');
    expect(prompt).toContain('欠落');
    expect(prompt).toContain('判断');
    expect(prompt).toContain('コードベースについて');
  });

  it('「畳まないもの」の一覧が、畳む指示と同じ場所（この返り値）に書いてある', () => {
    const prompt = buildDistillPrompt('conversation_end');
    expect(prompt).toContain('畳まないもの');
    expect(prompt).toContain('人間が一度でも書いた文書');
    // 「格下げ」の語は、削った経緯の文（かつての「費用のために fact へ格下げしない」）にしか無かった。区分の線の文で見る。
    expect(prompt).toContain('判断の前提そのものを削るな');
  });

  it('conversation_end / pre_compact のどちらでも統合の指示が同じ内容で載る', () => {
    const a = buildDistillPrompt('conversation_end');
    const b = buildDistillPrompt('pre_compact');
    expect(a).toContain('新しく書く前に、既存の記憶を');
    expect(b).toContain('新しく書く前に、既存の記憶を');
  });
});

describe('プロンプト全体の文字数上限（#414）', () => {
  const hugeDigest = 'あ'.repeat(PROMPT_CHARACTER_BUDGET * 2);

  it('digest が小さいときは切られない（合図も付かない）', () => {
    const prompt = buildDailyReportPrompt({ date: '2026-08-27', digest: '短い digest' });
    expect(prompt.length).toBeLessThanOrEqual(PROMPT_CHARACTER_BUDGET);
    expect(prompt).not.toContain('文字省略');
  });

  it('buildDailyReportPrompt: digest だけで予算を超えても、本体は予算ちょうどに切られ、省略の合図が本文に付く', () => {
    const prompt = buildDailyReportPrompt({ date: '2026-08-27', digest: hugeDigest });
    expect(prompt.slice(0, PROMPT_CHARACTER_BUDGET).length).toBe(PROMPT_CHARACTER_BUDGET);
    expect(prompt).toContain('文字省略');
    expect(prompt).toContain('この日の日報をまとめよ');
    expect(prompt).toContain('daily_report_write');
  });

  it('buildSelfInitiativePrompt: 同様に本体は予算ちょうどに切られ、省略の合図が付く', () => {
    const prompt = buildSelfInitiativePrompt({ reason: 'timer', digest: hugeDigest });
    expect(prompt.slice(0, PROMPT_CHARACTER_BUDGET).length).toBe(PROMPT_CHARACTER_BUDGET);
    expect(prompt).toContain('文字省略');
    // 2026-11: 固定の指示の全文は「差し込みの読み方」へ移した（以前: '次にやることがあるかを決めよ' を本文に直接）。本体が切られても参照は残る
    expect(prompt).toContain(readingRef(READING.selfInitiative));
    expect(SELF_INITIATIVE_INSTRUCTIONS).toContain('次にやることがあるかを決めよ');
  });

  it('buildTimerPrompt: 継続中の依頼の本文（digest より前）は残り、digest 側だけが削られる', () => {
    const prompt = buildTimerPrompt({
      kind: 'custom',
      request: 'この継続中の依頼の本文は絶対に残ってほしい目印',
      digest: hugeDigest,
    });
    expect(prompt.slice(0, PROMPT_CHARACTER_BUDGET).length).toBe(PROMPT_CHARACTER_BUDGET);
    expect(prompt).toContain('文字省略');
    expect(prompt).toContain('この継続中の依頼の本文は絶対に残ってほしい目印');
  });

  it('切ったときの合図には、省いた文字数と全体の文字数の両方が出る（excerpt() の形式）', () => {
    const prompt = buildDailyReportPrompt({ date: '2026-08-27', digest: hugeDigest });
    expect(prompt).toMatch(/…（[\d,]+ 文字省略。全 [\d,]+ 文字）$/);
  });
});

describe('発意 tick の結び — 「何もしないという結論でよい」の対（#1103）', () => {
  it('既存の文はそのまま残り、新しい1文がすぐ後に続く', () => {
    const prompt = buildSelfInitiativePrompt({ reason: 'timer', digest: '短い digest' });
    // 2026-11: 固定の指示の全文は「差し込みの読み方」へ移した。入力には参照が出て、全文（SELF_INITIATIVE_INSTRUCTIONS）が以前と同じ文を同じ順で持つ
    expect(prompt).toContain(readingRef(READING.selfInitiative));
    const nothing =
      '**何もしないという結論でよい。** そのときは何もせず「今回は動かない」とだけ答えよ。無理に仕事を作らないこと。';
    const but = 'ただし、動いている委譲が無い器があるなら、なぜ空いているのかを先に確かめること。';
    expect(SELF_INITIATIVE_INSTRUCTIONS).toContain(nothing);
    expect(SELF_INITIATIVE_INSTRUCTIONS).toContain(but);
    expect(SELF_INITIATIVE_INSTRUCTIONS.indexOf(but)).toBeGreaterThan(
      SELF_INITIATIVE_INSTRUCTIONS.indexOf(nothing),
    );
  });

  it('situation の本数・内訳で足りるなら manager_list / runner_list を引かない旨の1文がある', () => {
    const prompt = buildSelfInitiativePrompt({ reason: 'timer', digest: '短い digest' });
    // 2026-11: 固定の指示の全文は「差し込みの読み方」へ移した。入力には参照が出て、全文が1文を持つ
    expect(prompt).toContain(readingRef(READING.selfInitiative));
    expect(SELF_INITIATIVE_INSTRUCTIONS).toContain(
      'いまの全体（situation）の本数・内訳で足りるなら `manager_list` / `runner_list` は引かない。内訳が要るときだけ引く。',
    );
  });
});

describe('branded type — RenderedMemory を経由しない記憶は buildCloneSystemPrompt に渡せない', () => {
  it('renderMemoryDocuments を通さない生の文字列は型で拒否される', () => {
    // @ts-expect-error 生の string は RenderedMemory ではない。
    // 実行時には常に通る型レベルの歯: ブランドが外れると、この抑制が不要になり `pnpm typecheck` が落ちる。
    buildCloneSystemPrompt({ memory: '生の文字列' });

    expect(() => buildCloneSystemPrompt({ memory: renderMemoryDocuments([]) })).not.toThrow();
  });
});

describe('buildDistillPrompt — 定期の棚卸しと、引き直した2つの線', () => {
  // 節の見出しを語として探さない: 散文がその語を名指しすると、`not.toContain` は偽陽性、
  // `toContain` は偽陰性になる。tidyTargets の有無だけを変えた出力の差分と payload で測る。
  it('⭐ 的の一覧は payload ごと連続した1ブロックとして挿入され、渡さない呼び手の出力は1文字も変わらない', () => {
    const MARKER = 'TIDY-TARGET-PAYLOAD-MARKER';

    expect(buildDistillPrompt('conversation_end', {})).toBe(buildDistillPrompt('conversation_end'));

    const withoutTargets = buildDistillPrompt('scheduled');
    expect(buildDistillPrompt('scheduled', {})).toBe(withoutTargets);

    const withTargets = buildDistillPrompt('scheduled', { tidyTargets: MARKER });
    let prefix = 0;
    while (prefix < withoutTargets.length && withoutTargets[prefix] === withTargets[prefix]) {
      prefix++;
    }
    let suffix = 0;
    while (
      suffix < withoutTargets.length - prefix &&
      withoutTargets[withoutTargets.length - 1 - suffix] ===
        withTargets[withTargets.length - 1 - suffix]
    ) {
      suffix++;
    }
    const chunk = withTargets.slice(prefix, withTargets.length - suffix);

    expect(withTargets.replace(chunk, '')).toBe(withoutTargets);
    expect(chunk).toContain(MARKER);
    // payload だけの挿入なら、節の描画を丸ごと消す変異でもこの歯は赤くならない。
    expect(chunk.length).toBeGreaterThan(MARKER.length);
  });

  it('⭐ 食い違い・重複の候補は payload ごと連続した1ブロックとして挿入され、渡さない呼び手の出力は1文字も変わらない', () => {
    const MARKER = 'DUPLICATE-HEADING-PAYLOAD-MARKER';
    const base = buildDistillPrompt('scheduled', { tidyTargets: 'TIDY' });
    const withDuplicates = buildDistillPrompt('scheduled', {
      tidyTargets: 'TIDY',
      duplicateHeadings: MARKER,
    });

    let prefix = 0;
    while (prefix < base.length && base[prefix] === withDuplicates[prefix]) prefix++;
    let suffix = 0;
    while (
      suffix < base.length - prefix &&
      base[base.length - 1 - suffix] === withDuplicates[withDuplicates.length - 1 - suffix]
    ) {
      suffix++;
    }
    const chunk = withDuplicates.slice(prefix, withDuplicates.length - suffix);

    expect(withDuplicates.replace(chunk, '')).toBe(base);
    expect(chunk).toContain(MARKER);
    expect(chunk.length).toBeGreaterThan(MARKER.length);
    // 棚卸しの的の後ろに置く: 的（大きさ）を先に読ませる順序を崩さないため
    expect(withDuplicates.indexOf('TIDY')).toBeLessThan(withDuplicates.indexOf(MARKER));
  });

  it('⭐ 撤回・訂正は追記で済ませず消すか書き直す手順を、どの理由の蒸留にも出す', () => {
    for (const reason of ['conversation_end', 'pre_compact', 'scheduled'] as const) {
      const prompt = buildDistillPrompt(reason);
      expect(prompt).toContain('追記だけで済ませるな');
      expect(prompt).toContain('memory_section_delete');
      expect(prompt).toContain('追記で上書きしたつもりにしない');
    }
  });

  it('⭐ 自動で消す線は「根拠が在るもの」で、「古そう」だけでは消さないと言う', () => {
    const prompt = buildDistillPrompt('scheduled');
    expect(prompt).toContain('消してよいのは根拠が在るものだけである');
    expect(prompt).toContain('「古そう」「もう使っていなさそう」だけでは消さない');
    expect(prompt).toContain('確証が無いまま「古そう」というだけで消さない');
  });

  it('⭐ 消したら根拠を journal_write に残し、人間の文書の候補は1つの ask_human にまとめると言う', () => {
    const prompt = buildDistillPrompt('scheduled');
    expect(prompt).toContain('何を・なぜ消したかを `journal_write` に残せ');
    expect(prompt).toContain('最後に1つの `ask_human` にまとめて');
    expect(prompt).toContain('候補ごとに別々に積まない');
    expect(prompt).toContain('全文置換・削除・節の削除・frontmatter の更新ができない');
  });

  it('⭐ scheduled は「会話が終わったからではない」と名乗る（起点を取り違えさせない）', () => {
    const scheduled = buildDistillPrompt('scheduled');
    expect(scheduled).toContain('定期の棚卸しの刻みが来た');
    expect(scheduled).toContain('会話が終わったからではない');
    expect(scheduled).not.toContain('いまの会話が終わった');
  });

  it('⭐ 区分の線は「費用」ではなく「毎回の判断に要るか」になった', () => {
    const prompt = buildDistillPrompt('conversation_end');
    // 語ではなく指示の形（箇条書きの先頭）が消えたことを見る。経緯の文は載せない（prompt-distill-history.test.ts）。
    expect(prompt).not.toContain('- **判断の前提（`premise`）を、費用のために');
    expect(prompt).not.toContain('かつてここには');
    expect(prompt).toContain('毎回の判断に要るか');
    expect(prompt).toContain('判断の前提そのものを削るな');
  });

  it('⭐ 節の移動は人間が書いた文書に対しても通る、と明言する', () => {
    const prompt = buildDistillPrompt('conversation_end');
    expect(prompt).toContain(
      '`memory_section_move`（節を別の文書へ移す）は、人間が書いた文書に対しても通る',
    );
    // 節の削除（memory_section_delete）が加わり、統合の走行から断られる操作の列挙に入った。断られる側の列挙を丸ごと測る（語が増えても減っても落ちる）
    expect(prompt).toContain('全文置換・削除・節の削除・frontmatter の更新ができない');
  });

  it('⭐ 畳むもの（棚卸しの本題）が仕事として書かれている', () => {
    const prompt = buildDistillPrompt('conversation_end');
    expect(prompt).toContain('畳むもの');
    expect(prompt).toContain('付録へ移せ');
    expect(prompt).toContain('付録が育ったら、付録を割れ');
    expect(prompt).toContain('主題が2つ以上在るなら割れ');
  });
});

describe('auto-memory についての事実の告知（#1189）', () => {
  it('マネージャーに、既定で閉じていることと、開いても届かないことを告げている', () => {
    const prompt = buildManagerSystemPrompt({ managerId: 'mgr-test' });
    expect(prompt).toContain('auto-memory');
    expect(prompt).toContain('既定で閉じてある');
    // マネージャーには相手を「クローン」と呼ばない（P1 / #5469）。作業者の文言は下のとおり据え置き
    expect(prompt).toContain(
      'ここで書いた記憶はユーザーにも次の器にも届かない。学びは報告に書くこと。',
    );
  });

  // 経緯: 「作業者にも同じ事実を告げている」を `buildWorkerPrompt` の本文で縛っていた。作業者のプロンプトは alteroid が持たなくなった（2026-12-24）。
  // auto-memory は #1237 で閉じた設定（settings.autoMemoryEnabled）自体が子の CLI 全体に掛かるので、事実の告知が無くても閉じていること自体は変わらない
});

describe('peer（Codex）に頼めることの案内（#4125）', () => {
  const base = { managerId: 'mgr-test' };

  it('peer を出さないセッションのプロンプトは1文字も変わらない', () => {
    const plain = buildManagerSystemPrompt(base);
    expect(plain).not.toContain('Codex');
    expect(plain).not.toContain('peer_run');
  });

  it('peer を出したセッションでは、頼めること・探し方・作業者との違いを短く示す', () => {
    const plain = buildManagerSystemPrompt(base);
    const withPeer = buildManagerSystemPrompt({ ...base, peer: {} });
    expect(withPeer).toContain('Codex に作業を頼める');
    expect(withPeer).toContain('ToolSearch');
    expect(withPeer).toContain('peer_run');
    expect(withPeer).toContain('run_in_background');
    expect(withPeer).toContain('alteroid が知らせて');
    expect(withPeer).not.toContain('背後へ回せない');
    expect(withPeer).toContain('あなたが決める');
    const start = withPeer.indexOf('# Codex（peer）');
    const end = withPeer.indexOf('# 作業ディレクトリについて');
    expect(start).toBeGreaterThan(0);
    expect(withPeer.slice(0, start - 1) + withPeer.slice(end - 1)).toBe(plain);
    expect(end - start).toBeLessThan(600);
  });

  it('名指しできるモデルが開いていれば並べ、無ければモデルの行を出さない', () => {
    expect(
      buildManagerSystemPrompt({ ...base, peer: { models: ['gpt-5.5', 'gpt-5.5-codex'] } }),
    ).toContain('名指しできるモデル: gpt-5.5, gpt-5.5-codex');
    expect(buildManagerSystemPrompt({ ...base, peer: {} })).not.toContain('名指しできるモデル');
  });

  it('禁止・叱責の文体になっていない（読む側は次の担当であって、悪いことをした人ではない）', () => {
    const manager = buildManagerSystemPrompt({ managerId: 'mgr-test' });
    for (const prompt of [manager]) {
      // 目印が消えると slice(-1) が末尾1文字になり、下の not.toContain は空振りする。
      expect(prompt).toContain('auto-memory');
      const section = prompt.slice(prompt.indexOf('auto-memory'));
      expect(section).not.toContain('禁止');
      expect(section).not.toContain('しないこと');
      expect(section).not.toContain('書くな');
    }
  });
});

// 経緯: 「マネージャーと作業者の層だけ」だった。作業者のプロンプトは alteroid が持たなくなった（2026-12-24）ので、
// 作業者の報告の形（`buildWorkerPrompt` の本文）・作業者の Bash の絞り・マネージャーが知る「作業者の報告の形」の歯は外した。マネージャーとクローンへの保証は変えていない
describe('読み込みの節約の規則（#5323）— マネージャーの層だけ', () => {
  const manager = buildManagerSystemPrompt({ managerId: 'mgr-test' });
  const clone = buildCloneSystemPrompt({ memory: renderMemoryDocuments([]) });

  it('作業者の報告の形を append で縛らない（標準のサブエージェントの定義を alteroid の文で上書きしない）', () => {
    expect(manager).not.toContain('作業者の最終の報告は');
  });

  it('AGENTS.md と CLAUDE.md が同一なら片方だけ読む', () => {
    for (const prompt of [manager]) {
      expect(prompt).toContain('同一内容');
      expect(prompt).toContain('片方だけ読む');
    }
  });

  it('Output too large の退避ファイルは全文を読み戻さない', () => {
    for (const prompt of [manager]) {
      expect(prompt).toContain('Output too large');
      expect(prompt).toContain('全文を Read で読み戻さず');
    }
  });

  it('クローンのプロンプトには入っていない', () => {
    for (const marker of [
      '同一内容',
      'Output too large',
      '--reporter=dot',
      '3,000 字',
      '/tmp/mgr-<識別子>/',
    ]) {
      expect(clone).not.toContain(marker);
    }
  });
});
