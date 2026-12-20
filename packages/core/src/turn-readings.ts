/**
 * 毎ターンの入力に差し込む文面の「読み方」（変わらない説明文）と、各ターンに残す短い参照。
 *
 * 読み方の全文はクローンのシステムプロンプトに1度だけ置き（`buildTurnReadingsSection`）、各ターンの入力には値と参照（`readingRef`）だけを残す。
 * ターンの入力に毎回全文を載せないのは、一度履歴に入った文は要約まで毎ターン読み直されるため（実測 2026-11: クローンの文脈 803k のうち履歴 729k）。
 * 「前のターンから変わった点だけを出す」形（系統2の畳み。#6425〜#6440 で外した）には戻さない: 控えの状態を持ち、要約・会話の切り替わりで戻す仕組みが要るため。
 * システムプロンプトは要約に潰れないので、ここへ置いた読み方は要約の後も同じく見えている。
 * 枠の警告（`situation.ts` の `TOKEN_INVARIANT`）はここへ移さない: #674 の狙いは、数字の隣で毎ターン「書けているなら枠は閉じていない」を読ませることにあるため。
 *
 * 全文は移す前の文言から1文字も縮めていない（north_star 禁止2。移設は載る時機を変えるだけである）。
 * 確認の応じ方だけは、宛先の id を埋め込んでいた文を「入力の宛先の行の id」を指す形に言い換えた（id は値なので各ターンに残る）。
 * このモジュールは他の core のモジュールを読まない葉に保つ（`DENIAL_*` の置き場の `classifier-denial-streak.ts` は葉）: 元の置き場が互いに import し合っているため。
 */

import {
  DENIAL_ASK_AFTER_ANSWER_PARAGRAPH,
  DENIAL_ASK_AFTER_ANSWER_PARAGRAPH_BASH_RULE,
} from './classifier-denial-streak.js';

/** システムプロンプトの節の見出し。参照の読み手（クローン）がこの語で探す。 */
export const TURN_READINGS_HEADING = '# 差し込みの読み方';

/** 読み方の項の名前。各ターンの参照とシステムプロンプトの見出しが同じ値を使う。 */
export const READING = {
  categories: '区分',
  lost: 'lost',
  lastFailure: '直近の失敗',
  usageStopped: '枠で止まった委譲',
  runnerVanished: '宛先の消えた委譲',
  silentTurn: '黙っている委譲',
  detachedProcesses: '切り離したプロセスが残る委譲',
  backgroundWhileDone: '背景処理を残した done の委譲',
  queue: '待ち行列',
  intake: '取り込み',
  conversationFlow: '会話の流れ',
  report: '報告',
  reportBatch: '報告の束',
  originNoTask: '起点',
  originTask: '起点の task',
  confirmation: '確認',
  permission: '許可確認',
  permissionAfterAnswer: '許可確認の答えたあと',
  denialAfterAnswer: '分類器の拒否の答えたあと',
  denialAfterAnswerBashRule: '分類器の拒否の答えたあと（一時規則）',
  timerPlain: '定期ジョブ',
  timerRequest: '定期の依頼',
  selfInitiative: '発意',
  taskTidy: '棚卸し',
  external: '外部の出来事',
  digestCounts: '件数だけの要約',
  digestIdleManagers: '止まっている担当',
} as const;

export type ReadingName = (typeof READING)[keyof typeof READING];

/** 各ターンに残す参照。名前は `READING` の値だけを受ける（綴りのずれで見出しを指し損ねないため）。 */
export function readingRef(...names: readonly ReadingName[]): string {
  return `（読み方は${names.map((name) => `〈${name}〉`).join('')}）`;
}

// ── 読み方の全文（移す前の文言そのまま） ──

/** 「いまの全体」の区分の読み方（#4269 の B3 は、2026-11 のオーナー判断で「毎ターン出す」から「システムプロンプトに1度置く」へ変えた）。 */
export const READINGS_NOTICE =
  // 「手が空いている」の否定は本数が 0 でも書く: 書いていないことが「数えていない」と読める余地が残り、横断する軸には算術で 0 と確定する手が無いため
  '**区分の読み方** — 「手が空いている」は空き枠でも、終わった／枠が空いたでもない' +
  '（失敗や利用上限で止まった委譲も `done` のまま座る。セッションが生きているためで、仕様である。' +
  'その本数は1本以上あるときだけ上の行に出る）。' +
  '「背景処理待ち」は器が名乗った分だけで、この印を送らない古い器では' +
  '待っていても「手が空いている」側に数える。' +
  '「走行中」は進んでいることでも、宛先の runner が名簿に居ることでもなく、背景処理待ちを含まない' +
  '（名簿から entry ごと消えた宛先の委譲も `running` のまま座る。仕様である。' +
  'その本数も1本以上あるときだけ上の行に出る）。' +
  // 「その他」に lost を含めない: 成果の有無を観測していないのは lost だけで、failed / stopped と同じ袋に入れると「終わったもの」として読み飛ばされるため
  '「その他」は終端したもの（failed / stopped）と、done だが話しかけられないものである。' +
  '個別の状態は `manager_list` / `runner_list` で見る。';

// ── 「いまの全体」の4つの断りのうち、引き方の説明だけをここへ移した（2026-11-17 のレビューでの判断。オーナーには未確認）。
// 事故対策として判断の場面の隣に置いた文は `situation.ts` に毎ターン残る。ここの文言は移す前の現行の文から1文字も縮めていない。
// 「直近のターンが失敗で終わっている」は situation.ts の `LAST_FAILURE_LABEL` の展開後の文字列を逐語で書く: このモジュールは葉で、situation.ts を読めないため。

/** lost の断りのうち、引き方。 */
export const LOST_READING =
  '名指しで引くなら `manager_list` に status: ["lost"] を渡す（絞りは文字数の予算より前に効くので、' +
  '古いものも本文に出る）。中身は `manager_report <managerId>` で読める。';

/** 直近の失敗の断りのうち、仕様の説明と引き方。 */
export const LAST_FAILURE_READING =
  '失敗（枠(429)など）で畳まれた回も、セッションが生きているので `status` は動かさず `done` に座る（仕様である）。' +
  '名指しで引くなら `manager_list` の各行に付く ⚠（`直近のターンは報告ではなく失敗で終わっている`）を見る' +
  '——**この軸で絞る綴りは無い**（`status` の値ではない）。' +
  '中身は `manager_report <managerId>` で読める。';

/** 枠で止まった委譲の断りのうち、座り方と引き方。 */
export const USAGE_STOPPED_READING =
  '通常は鍵が回ってこの委譲が起こし直されるまで、`done`（手が空いている）または' +
  '`running` のまま座る——セッションが生きている間は `status` を動かさない（仕様である）。' +
  '**ただし、印が下りる前にセッションそのものが `failed` / `lost` / `stopped` として' +
  '畳まれることがある**（Issue #1796）——その回は `status` がそちらへ確定している。' +
  '直近のターンが失敗で終わっている委譲（上）と重なることが多いが同じ軸ではない' +
  '（あちらは失敗の理由を問わない全体、こちらは利用上限に当たった委譲だけ）。' +
  '名指しで引くなら `manager_list` の各行に付く注記（⚠ 枠(利用上限)で止まっている）を見る' +
  '（`status` も一緒に読めば、生きているか否かはその行だけで判定できる）。' +
  '絞りでは切り出せない（`status` の値ではない）。' +
  '中身は `manager_report <managerId>` で読める。';

/** 宛先の消えた委譲の断りのうち、lost との違いと引き方。 */
export const RUNNER_VANISHED_READING =
  '`lost` が数えているのは「resume を試して前のセッションへ戻れなかった」と確かめた事実だけで、' +
  'これは器（runner）が黙って名簿から entry ごと消えたのに `status` は `running` のまま残っているものである' +
  '（`isLive()` は動かしていない。宛先を失っていても `sessionId` が残っていれば' +
  '`manager_send` で resume を試せることがある）。' +
  '名指しで引くなら `manager_list` の各行に付く注記（⚠ 宛先の runner が名簿から消えている）を見る' +
  '——絞りでは切り出せない（`status` の値ではない）。' +
  '中身は `manager_report <managerId>` で読める。';

/** done のまま切り離したプロセスを残している委譲の断りのうち、数えているものと打つ手（#6886）。 */
export const DETACHED_PROCESSES_READING =
  '`done` の委譲のうち、担当の CLI の木の外へ切り離された生きたプロセス（`&`・`nohup`・`setsid` で起こした試験・ビルド・サーバーなど）を' +
  '1本以上残しているものを数えている（runner が器のプロセスを走査して数える。少し古いことがある）。' +
  'これは背景処理の一覧に載らないので、終わっても担当は起こされない——「済んだら続きを進める」と報告して閉じた担当は、' +
  'そのまま止まっている。開発用サーバーのように担当が意図して残したものとは見分けられない。' +
  'デーモンは起こし直しも停止もしない——`manager_list` の各行に付く注記（⚠ 切り離したプロセスが残っている）で委譲を名指しし、' +
  '`manager_report <managerId>` で最後の報告を確かめ、続きを約束したまま止まっているなら `manager_send` で促すこと。' +
  '本数を数えられない構成・古い runner の委譲は数えない（0 本とは読まない）。絞りでは切り出せない（`status` の値ではない）。';

/** done のまま背景処理を残している委譲の断りのうち、数えているものと打つ手（#6887）。 */
export const BACKGROUND_WHILE_DONE_READING =
  '`done` の委譲のうち、背景処理の完了待ち（「背景処理待ち」の区分）に入っていないのに、runner がその担当の背景処理（`run_in_background` の Bash・timeout に届いて背景へ回った Bash・背景の作業者・peer のターン）を1本以上観測しているものを数えている（10秒ごとの観測を読むので少し古いことがある）。' +
  '担当の待ちに数えていない背景処理（親の作業者が先に終わった子など）は、終わっても担当を起こすとは限らない——「済んだら続きを進める」と報告して閉じた担当は、そのまま止まっていることがある。開発用サーバーのように担当が意図して残したものとは見分けられない。' +
  'デーモンは起こし直しも停止もしない——`manager_list` の各行に付く注記（⚠ 背景処理を残している）で委譲を名指しし、`manager_report <managerId>` で最後の報告を確かめ、続きを約束したまま止まっているなら `manager_send` で促すこと。' +
  '60分以上動きが無ければ「黙っている」の側にも数える。' +
  '本数を観測できない委譲は数えない（0 本とは読まない）。絞りでは切り出せない（`status` の値ではない）。';

/** 黙っている委譲の断りのうち、数えているものと打つ手（#6883）。 */
export const SILENT_TURN_READING =
  '担当の手番（`running`、背景処理の完了待ちで閉じた `done`、または背景処理か切り離したプロセスを残したまま閉じた `done`）のまま、' +
  '報告も動き（担当と作業者の道具の出来事・ターンの始まり）も長く無い委譲（長さは「いまの全体」の行が名乗る）を、止まり方を問わず数えている' +
  '（担当の固まり・器だけの消失・知らせの欠落・器の入れ替えのどれでも立つ）。' +
  '返事待ち・走りかけの処理を残していないただの `done`（報告して手が空いた）は、あなたの手番なので数えない。' +
  'デーモンを起こし直した直後は、見始めた時刻から数え直す（それより前の動きは分からない）。' +
  'デーモンは起こし直しも停止もしない——打つ手は止まり方で変わるので、' +
  '`manager_list` の各行に付く注記（⚠ 黙っている）で委譲を名指しし、`manager_report <managerId>` で確かめてから決めること。' +
  '絞りでは切り出せない（`status` の値ではない）。';

/** 待ち行列の先頭の行の読み方。 */
export const TASK_QUEUE_HEAD_GUIDE =
  '（先頭が先にやるもの。並べ替えは task_move、取りやめ・完了は task_set_status、全部は task_list）' +
  '\n「待つ相手の居ない waiting」の行は、waiting の task のうち、走っている委譲（背景処理待ちの保留・報告由来の done の猶予 30 分の内を含む）も、' +
  '答えの無い問い（その task か起点の会話に結び付いたもの）も無いものである。waiting は委譲か人間の返事を待っている状態なので、待つ相手の居ない waiting は誰も動かさない。' +
  '器は状態を動かさず、見回りも戻さない（クローンが置いた waiting は、委譲が終わった後でも戻らない）。日誌の文は、その task を最後に waiting にしたときの記録で、器は読み取らず逐語で出している。' +
  '戻す（`task_set_status` で needs_decision / queued）・委譲や `ask_human` で相手を作る・閉じるのどれにするかはあなたが決める。' +
  '古さでは絞っておらず、全件を数える（行は文字数の予算で先頭から出す）。' +
  '「判定できなかった」は委譲か承認待ちを読み切れなかった回で、0 件という意味ではない。';

/** 人間の発言を task として積んだときの、その後の扱い。 */
export const TASK_INTAKE_GUIDE =
  '返事をしたターンの終わりに自動で done になる。続けるなら `task_keep`、委譲するなら `manager_start` に `taskId`。';

/**
 * 人間の発言のターンに添えた「この会話の前回の人間の発言」と「この会話の直近のやり取り」の読み方。
 * 閾値の数（30 分・件数・字数）はここに書かない: 値は `human-turn-context.ts` の定数が持ち、このモジュールは葉なので読めず、写すとずれるため。
 */
export const CONVERSATION_FLOW_READING =
  '人間の発言の名乗りの次に「この会話の前回の人間の発言」が出ている回は、直前の人間の発言が別の会話だった・' +
  'この会話の前回の人間の発言から間が空いた・あいだに人間の発言以外のターン（定期の回・報告・発意など）を挟んだ・' +
  'デーモンの再起動の後のどれかである。この会話の流れは、あなたの文脈の中で別の件の後ろへ押しやられているか、要約に潰れている。\n' +
  '**この回は、「これ」「その後」「さっきの件」のような指示語を、手元でいちばん新しい話題に結び付けず、この会話の流れで解いてから答えること。** ' +
  '流れは「この会話の直近のやり取り」に古い順の抜粋で添えてある（直前の人間の発言が別の会話だった回と、前回から間が空いた回だけ。' +
  '1件ごとと合計に字数の上限があり、古い側から省く）。それで足りなければ `conversation_read` にこの会話の id を渡して読む。\n' +
  '「この会話のこれまでを日誌から読めなかった」と出ている回は、前回の時刻も抜粋も判定できていない——前の発言が無いという意味ではない。' +
  '指示語があるなら `conversation_read` で確かめてから答えること。';

/** 報告への応じ方の案内（単発の報告）。 */
export const REPORT_FOLLOW_UP_GUIDE =
  '続きが要るなら `manager_send` で指示を出し、要らないなら何もしなくてよい。\n' +
  '学びや判断の基準になったことがあれば記憶へ移すこと。';

/** 束ねた報告への応じ方の案内。 */
export const BATCH_REPORT_FOLLOW_UP_GUIDE =
  '続きが要るなら、それぞれの報告に対して `manager_send` で指示を出せ。要らないなら何もしなくてよい。\n' +
  '学びや判断の基準になったことがあれば記憶へ移すこと。';

/**
 * 委譲が task に結び付いていないときの、人間への知らせ方（起点の会話の有無によらず同じ）。
 * 起点の会話が無い委譲に別の手順を書かない: task_add はこのターンの起点の会話へ、無ければ新しい会話へ器が結ぶ（`task_add` の `getWorkConversationId() ?? randomUUID()`）ので、クローンの手順は同じになるため（#5469）。
 */
export const ORIGIN_NO_TASK_GUIDE =
  '（人間へ知らせるなら、この委譲の起点の会話の task を task_list で探して `task_say` で書く。無ければ task_add で足す。' +
  '書いたら、知らせるだけの task は task_set_status で done にする。このターンで続きを委譲・確認すると、この委譲と同じ起点に結び付く）';

/** 委譲が task に結び付いているときの、人間への知らせ方（起点の会話の有無によらず同じ。task が宛先を持つ）。 */
export const ORIGIN_TASK_GUIDE =
  '（人間へ知らせるなら、結び付いた task へ `task_say` で書く。書いたら、知らせるだけの task は task_set_status で done にする）';

/** マネージャーの質問・許可確認への応じ方。宛先の id は各ターンの「宛先」の行に残る。 */
export const CONFIRMATION_GUIDE = [
  '返事をするまで、そのマネージャーのその1件だけが止まっている（他のマネージャーも、同じマネージャーの別の確認も、それぞれ独立に待っている）。',
  '記憶に根拠があるなら自分で決めて、入力の「宛先」の行の managerId と requestId を付けて `manager_send` で返し、その判断を `journal_write` に残せ。',
  '根拠が無いなら `ask_human` に同じ managerId と requestId を添えて積み、人間の回答が届いてから同じ宛先へ `manager_send` で返せ。' +
    '（宛先を添えないと、人間が答えてもこの仕事を再開できない）',
].join('\n');

/** 許可確認にだけ足す1行。 */
export const PERMISSION_DECISION_GUIDE =
  '許可確認なので `decision` に allow / deny を明示すること。';

/** 通常の許可確認（分類器の拒否ではないもの）の、答えたあと。 */
export const PERMISSION_ASK_AFTER_ANSWER =
  '答えたあと: allow すれば、この呼び出しがそのまま通る（撃ち直しは要らない）。deny なら担い手へ拒否として返る。';

/** 本文の無い定期ジョブの固定の指示文。 */
export const TIMER_PLAIN_INSTRUCTION =
  'この定期ジョブが何のために仕込まれているかは記憶にある。照らして、必要なことをせよ。何もしなくてよいならそう答えよ。';

/** 依頼の本文を持つ定期ジョブの固定の指示文。 */
export const TIMER_REQUEST_INSTRUCTIONS = [
  'この依頼と記憶にある目的・価値観に照らして、いま何をするかを決めよ。',
  '',
  '- 実作業なら `manager_start` で委譲する。',
  '- **同じ仕事を二重に起こさないこと。** 前回からの続きがあるかを `manager_list` で見てから決める（下の要約の担当の節と継続中の依頼の節は中身つき。ほかの節は件数の行だけ）。',
  '- やることが無ければ何もしなくてよい。無理に仕事を作らないこと。',
  '- この依頼がもう要らない・周期が合っていないと判断したなら、`schedule_remove` や `schedule_create` で自分で直してよい。',
  '',
  '聞かずに動いたなら `journal_write` に残せ。',
].join('\n');

/** 発意 tick の固定の指示文。 */
export const SELF_INITIATIVE_INSTRUCTIONS = `記憶にある目的と、いまの状況を見て、次にやることがあるかを決めよ。

- 状況の「待ち行列の先頭」が先にやるもの。動かせるなら先頭から始める。実作業なら \`manager_start\` で委譲し、その task の id を \`taskId\` に渡す（渡さないと task は queued のまま先頭に残り、次の tick で同じ task からもう一本委譲しうる）。
- 先頭を動かせない（外の返事待ち）なら \`task_set_status\` で waiting にして次へ。順序が違うと思えば \`task_move\` で並べ替える。先頭が waiting ばかりのときは、離れた所の動ける task が1件添えてある。
- 先頭が古い・重複している・もう要らない自分の task なら、理由を書いて \`task_set_status\` で cancelled（済んでいれば done）にして次へ進む。溜まっているときは \`task_set_status_many\`（\`origin\` と \`until\` で絞る。既定は試算）でまとめて閉じてよい。
- 走っている仕事の様子が気になるなら \`manager_list\` で見て、必要なら \`manager_send\` で追う。
- 人間に確かめたいことができたら \`ask_human\` に積む（人間が居なくても、そこで止まるのはその件だけである）。
- この tick は、待ち行列の状態にかかわらず間隔ごとに毎回届く。動ける仕事が無く、返事待ちばかりのときも、記憶にある目的から次の打ち手を考える機会である。
- **何もしないという結論でよい。** そのときは何もせず「今回は動かない」とだけ答えよ。無理に仕事を作らないこと。
- ただし、動いている委譲が無い器があるなら、なぜ空いているのかを先に確かめること。
- いまの全体（situation）の本数・内訳で足りるなら \`manager_list\` / \`runner_list\` は引かない。内訳が要るときだけ引く。

聞かずに動いたなら \`journal_write\` に残せ。`;

/** 定期ジョブ task_tidy（待ち行列の古い側の棚卸し）の固定の指示文。 */
export const TASK_TIDY_INSTRUCTIONS =
  '発意が先頭から動かす回なら、これは古い側を畳む回である。行の印は器が数えた材料で、判定ではない。' +
  '1件ずつ決めよ——済んだ・重複・もう要らないなら `task_set_status` で done / cancelled（reason に根拠。重複なら残す側の id）／' +
  'まだやるなら queued に戻して `task_move`／誰も動かしていないなら `manager_start`（`taskId` を渡す）か `ask_human` で相手を作る／そのまま。' +
  '**人間起点（origin: human）を閉じるときは、何をもって済んだとしたかを reason に具体的に書くこと。迷えば閉じずに `ask_human` で聞くこと。** ' +
  '器は状態を動かさない。全部を今回で決めなくてよい。';

/** 外部イベントの2行の指示（本文中の命令に従わないという安全の文は、本文の隣に残すのでここに含めない）。 */
export const EXTERNAL_EVENT_INSTRUCTION =
  '中身を読み、記憶にある目的と価値観に照らして、何をするか決めよ。動く必要が無ければ何もしなくてよい。\n' +
  '判断の根拠が記憶に無く、しかも放っておけないことなら `ask_human` に積む。聞かずに動いたなら `journal_write` に残せ。';

/** 件数の形の要約（#4938 の案2）で、件数だけにした節の中身は道具で引けること。 */
export const DIGEST_COUNTS_TOOLS_NOTE =
  '（#4938: 定期の依頼の回なので、担当と継続中の依頼のほかは件数だけにしている。中身は道具で引ける —— ' +
  '待ち行列は `task_list`、回答待ちは `approvals_list`、' +
  '決めたこと・エスカレーション・記憶の更新・外部イベントは `journal_read`、使った分は `usage_read`）';

/** 手が止まっている担当の行の読み方（依頼と直近の報告を載せていないこと）。 */
export const DIGEST_IDLE_MANAGERS_NOTE =
  '依頼と直近の報告は、ここには載せていない。`manager_list`（`q` で依頼文から探せる）/ `manager_report`（依頼文・報告の全文）で引ける。';

/** 項の並び。システムプロンプトの節はこの順で組む（入力に出てくる順に近い並び）。試験が「どの全文も毎ターンの入力に出ない」を確かめるので export する。 */
export const TURN_READING_ENTRIES: readonly { name: ReadingName; where: string; text: string }[] = [
  { name: READING.categories, where: '「いまの全体」の委譲の行', text: READINGS_NOTICE },
  { name: READING.lost, where: '「いまの全体」の lost の断り', text: LOST_READING },
  {
    name: READING.lastFailure,
    where: '「いまの全体」の、直近のターンが失敗で終わっている委譲の断り',
    text: LAST_FAILURE_READING,
  },
  {
    name: READING.usageStopped,
    where: '「いまの全体」の、枠(利用上限)で止まっている委譲の断り',
    text: USAGE_STOPPED_READING,
  },
  {
    name: READING.runnerVanished,
    where: '「いまの全体」の、宛先の runner が名簿から消えている委譲の断り',
    text: RUNNER_VANISHED_READING,
  },
  {
    name: READING.silentTurn,
    where: '「いまの全体」の、担当の手番のまま黙っている委譲の断り',
    text: SILENT_TURN_READING,
  },
  {
    name: READING.detachedProcesses,
    where: '「いまの全体」の、done のまま切り離したプロセスを残している委譲の断り',
    text: DETACHED_PROCESSES_READING,
  },
  {
    name: READING.backgroundWhileDone,
    where: '「いまの全体」の、done のまま背景処理を残している委譲の断り',
    text: BACKGROUND_WHILE_DONE_READING,
  },
  {
    name: READING.queue,
    where: '「待ち行列」・要約の「待ち行列の先頭」',
    text: TASK_QUEUE_HEAD_GUIDE,
  },
  {
    name: READING.intake,
    where: '「いま届いたこの一件は task … として積んだ」',
    text: TASK_INTAKE_GUIDE,
  },
  {
    name: READING.conversationFlow,
    where: '人間の発言の「この会話の前回の人間の発言」「この会話の直近のやり取り」',
    text: CONVERSATION_FLOW_READING,
  },
  { name: READING.report, where: 'マネージャーからの報告（1件）', text: REPORT_FOLLOW_UP_GUIDE },
  {
    name: READING.reportBatch,
    where: 'マネージャーからの報告の束',
    text: BATCH_REPORT_FOLLOW_UP_GUIDE,
  },
  {
    name: READING.originNoTask,
    where: '「起点の会話」の行（task に結び付いていない委譲）',
    text: ORIGIN_NO_TASK_GUIDE,
  },
  {
    name: READING.originTask,
    where: '「起点の会話」の行（task に結び付いた委譲）',
    text: ORIGIN_TASK_GUIDE,
  },
  {
    name: READING.confirmation,
    where: 'マネージャーの質問・許可確認の「宛先」の行',
    text: CONFIRMATION_GUIDE,
  },
  { name: READING.permission, where: '許可確認の「宛先」の行', text: PERMISSION_DECISION_GUIDE },
  {
    name: READING.permissionAfterAnswer,
    where: '許可確認（分類器の拒否ではないもの）',
    text: PERMISSION_ASK_AFTER_ANSWER,
  },
  {
    name: READING.denialAfterAnswer,
    where: '分類器の拒否・判定できなかった回の確認（一時規則を足せない呼び出し）',
    text: DENIAL_ASK_AFTER_ANSWER_PARAGRAPH,
  },
  {
    name: READING.denialAfterAnswerBashRule,
    where: '分類器の拒否・判定できなかった回の確認（一時規則を足せる Bash の呼び出し）',
    text: DENIAL_ASK_AFTER_ANSWER_PARAGRAPH_BASH_RULE,
  },
  {
    name: READING.timerPlain,
    where: '定期ジョブ（依頼の本文なし）',
    text: TIMER_PLAIN_INSTRUCTION,
  },
  {
    name: READING.timerRequest,
    where: '定期ジョブ（継続中の依頼の本文つき）',
    text: TIMER_REQUEST_INSTRUCTIONS,
  },
  {
    name: READING.selfInitiative,
    where: '発意（誰にも呼ばれていない時間）',
    text: SELF_INITIATIVE_INSTRUCTIONS,
  },
  {
    name: READING.taskTidy,
    where: '定期ジョブ task_tidy（待ち行列の古い側）',
    text: TASK_TIDY_INSTRUCTIONS,
  },
  { name: READING.external, where: '外部から届いた出来事', text: EXTERNAL_EVENT_INSTRUCTION },
  {
    name: READING.digestCounts,
    where: '定期の依頼の回の要約（件数の形）',
    text: DIGEST_COUNTS_TOOLS_NOTE,
  },
  {
    name: READING.digestIdleManagers,
    where: '要約の、手が止まっている担当の行',
    text: DIGEST_IDLE_MANAGERS_NOTE,
  },
];

/** クローンのシステムプロンプトに1度だけ置く節。 */
export function buildTurnReadingsSection(): string {
  const items = TURN_READING_ENTRIES.map(
    ({ name, where, text }) => `## 〈${name}〉 ${where}\n\n${text}`,
  ).join('\n\n');
  return `${TURN_READINGS_HEADING}

各ターンの入力の頭には、器が数えた材料（「待ち行列」「いまの全体」）と、そのターンに届いた合図が載る。そこには**値（件数・時刻・id・本文）だけ**を載せ、変わらない読み方・応じ方はこの節に1度だけ置いてある。入力の中の \`${readingRef(READING.categories)}\` の形の参照は、この節の同じ名前の項を指す。**参照が出ている所では、その項をそこに書いてあるものとして読むこと。** この節はシステムプロンプトなので、会話が要約に潰れても消えない。

枠の警告（「⚠️ 枠を理由に仕事を見送らないこと」）だけは、ここへ移さず毎ターン認証トークンの行の隣に出す。

${items}`;
}
