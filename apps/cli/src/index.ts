#!/usr/bin/env node
import { realpathSync } from 'node:fs';
import { stderr, stdout } from './terminal-out.js';
import { pathToFileURL } from 'node:url';

import { REMOVE_MANY_LIMIT_DEFAULT, REMOVE_MANY_LIMIT_MAX } from '@alteroid/core/cli-light';
import { Command } from 'commander';

import {
  accessGrantCommand,
  accessListCommand,
  accessRemoveUnreadableCommand,
  accessRevokeCommand,
} from './access.js';
import { localizeCommander } from './commander-ja.js';
import {
  conversationsArchiveCommand,
  conversationsDeleteCommand,
  conversationsListCommand,
  conversationsReadCommand,
  conversationsShowCommand,
  conversationsUnarchiveCommand,
} from './conversations.js';
import * as daemon from './daemon.js';
import { droppedCommand } from './dropped.js';
import { formatElapsedAgo } from './format.js';
import { describeSessionRefusalLine } from './session-refusal.js';
import { REMOTE_URL_ENV } from './target.js';
import { TOKEN_FILE_ENV } from './token-file.js';
import { loginCommand, logoutCommand, whoamiCommand } from './login.js';
import {
  memoryEditCommand,
  memoryListCommand,
  memoryRemoveCommand,
  memorySetCommand,
  memoryShowCommand,
} from './memory.js';
import {
  practiceEditCommand,
  practiceHistoryCommand,
  practiceListCommand,
  practiceRemoveCommand,
  practiceSetCommand,
  practiceShowCommand,
} from './practice.js';
import {
  profileClearCommand,
  profileEditCommand,
  profileListCommand,
  profileRemoveCommand,
  profileSetCommand,
  profileShowCommand,
  profileStatusCommand,
} from './profile.js';
import {
  integrationCreateCommand,
  integrationListCommand,
  integrationRemoveUnreadableCommand,
  integrationRevokeCommand,
} from './integration.js';
import {
  accessTokenCreateCommand,
  accessTokenListCommand,
  accessTokenRevokeCommand,
} from './access-token.js';
import {
  mcpClearCommand,
  mcpEditCommand,
  mcpListCommand,
  mcpSetCommand,
  mcpShowCommand,
} from './mcp.js';
import { alteroidRoot } from './paths.js';
import { pluginAddCommand, pluginListCommand, pluginRemoveCommand } from './plugin.js';
import {
  permissionListCommand,
  permissionRemoveUnreadableCommand,
  permissionRevokeCommand,
} from './permission.js';
import { resetCommand } from './reset.js';
import { interruptCommand } from './interrupt.js';
import { reopenCommand } from './reopen.js';
import { runnersCommand, runnersVacateCommand } from './runners.js';
import { topologyCommand } from './topology.js';
import {
  credentialListCommand,
  credentialRemoveCommand,
  credentialSetCommand,
} from './credential.js';
import { codexLoginCommand, codexLogoutCommand, codexStatusCommand } from './codex.js';
import {
  tokenAddCommand,
  tokenDisableCommand,
  tokenEnableCommand,
  tokenListCommand,
  tokenPolicyCommand,
  tokenRemoveCommand,
  tokenRemoveUnreadableCommand,
  tokenTryCommand,
} from './token.js';
import { progressCommand } from './progress.js';
import {
  tasksAddCommand,
  tasksCloseCommand,
  tasksCommand,
  tasksEditCommand,
  tasksMoveCommand,
  tasksReopenCommand,
  tasksShowCommand,
} from './tasks.js';
import type {
  TaskPlacementOptions,
  TasksAddOptions,
  TasksCloseOptions,
  TasksEditOptions,
  TasksReopenOptions,
} from './tasks.js';
import type { AttachmentsListOptions } from './attachments.js';
import type { DbVacuumFullOptions } from './db.js';
import { HELP_EXAMPLES } from './help-examples.js';
import { describeCliVersion } from './version.js';
import { describeCliFailure } from './failure-message.js';

// core を CLI に埋めない: chat のたびにクローンが分岐するため（init だけはデーモン起動前に動く必要があり、ストレージ層に直接触る）
export async function initCommand(): Promise<void> {
  const { paths, created } = await (await import('@alteroid/storage-fs')).initWorkspace();
  stdout.write(`${paths.root} を初期化しました\n`);
  for (const path of created) stdout.write(`  作成: ${path}\n`);
  if (created.length === 0)
    stdout.write('  （既に初期化済み。既存のファイルには触れていません）\n');
  stdout.write('\n次: alteroid chat\n');
}

export async function daemonStartCommand(options: { force?: boolean } = {}): Promise<void> {
  if (!options.force) {
    const { kind, info } = await daemon.start();
    // 「起動しました」と言わない: 既に動いていたデーモンを起こし直したように読めるため
    stdout.write(
      kind === 'already-present'
        ? `alteroidd は既に動いています (pid ${info.pid}, port ${info.port})\n`
        : `alteroidd を起動しました (pid ${info.pid}, port ${info.port})\n`,
    );
    return;
  }

  const outcome = await daemon.startWithRecovery();
  switch (outcome.kind) {
    case 'already-present':
      // `--force` でも二重に起こさない: 本人確認できているデーモンが既に居るため
      stdout.write(
        `alteroidd は既に動いています (pid ${outcome.info.pid}, port ${outcome.info.port})。` +
          ' 本人確認できたので --force は使いませんでした（退避も再起動もしていません）。\n',
      );
      return;
    case 'started':
      stdout.write(
        `alteroidd を起動しました (pid ${outcome.info.pid}, port ${outcome.info.port})\n`,
      );
      return;
    case 'recovered':
      stdout.write(`確かめられなかった状態ファイルを退避しました: ${outcome.quarantinedTo}\n`);
      if (outcome.previousPidAlive === true) {
        stdout.write(
          `前のデーモン (pid ${outcome.previousPid}) はまだ生きているように見えます。` +
            ' 二重起動になっている可能性があります。自分で確認してください。\n',
        );
      } else if (outcome.previousPidAlive === false) {
        stdout.write(`前のデーモン (pid ${outcome.previousPid}) は既に居ないようです。\n`);
      } else {
        stdout.write(`前のデーモン (pid ${outcome.previousPid}) の生死は確認できませんでした。\n`);
      }
      stdout.write(
        'これは二重起動の危険を引き受ける操作です。データの不整合が無いか自分で確認してください。\n',
      );
      stdout.write(
        `alteroidd を起動しました (pid ${outcome.info.pid}, port ${outcome.info.port})\n`,
      );
      return;
  }
}

export async function daemonStopCommand(): Promise<void> {
  const outcome = await daemon.stop({
    onCleanupWait: () =>
      stdout.write(
        'alteroidd の待ち受けは閉じました。後始末（別れの蒸留・記憶の書き出し）が終わるのを待っています…（最大 1 分ほど）\n',
      ),
  });
  switch (outcome) {
    case 'stopped':
      stdout.write('alteroidd を停止しました\n');
      return;
    case 'cleanup-pending':
      // 「停止しました」と言わない: 直後の `daemon start` が、後始末中の古い daemon と同じ記憶ストアを扱う2本目になりうるため
      stdout.write(
        'alteroidd の待ち受けは閉じましたが、後始末が終わっていません（プロセスがまだ残っています）。\n' +
          '終わる前に `alteroid daemon start` を打つと、2本が同じ記憶ストアを扱うおそれがあります。' +
          'しばらくしてからやり直すか、ログを確認してください。\n',
      );
      // 非 0 にする: `stop && start` と繋いだスクリプトが、後始末の途中で start に進まないように
      process.exitCode = 1;
      return;
    case 'not-running':
      stdout.write('alteroidd は動いていません\n');
      return;
    case 'stale':
      // 本人確認できない PID にシグナルを送らない: 別プロセスを殺しうるため
      stdout.write(
        'alteroidd は応答しません。古い状態ファイルを片付けました。\n' +
          'プロセスが残っている場合は手で確認して終了してください。\n',
      );
      return;
    case 'unresponsive':
      stdout.write('alteroidd が停止要求に応じません。ログを確認してください。\n');
      // 非 0 にする: スクリプトから成功と見分けが付くように
      process.exitCode = 1;
      return;
    case 'unknown':
      // 「停止しました」「片付けました」と言わない: 実際には生きているかもしれない本物のデーモンを見捨てることになるため
      stdout.write(
        'alteroidd の生死を確認できませんでした（応答が無いかタイムアウトしました）。\n' +
          '状態ファイルは残したままにしました。ネットワークや負荷を確認してから、' +
          '`alteroid daemon status` で様子を見てください。\n',
      );
      process.exitCode = 1;
      return;
  }
}

export async function daemonStatusCommand(now: number = Date.now()): Promise<void> {
  const { presence, info } = await daemon.status();
  if (presence === 'present' && info) {
    stdout.write(`稼働中: pid ${info.pid}, http://127.0.0.1:${info.port}\n`);
    stdout.write(`  起動: ${info.startedAt}（${formatElapsedAgo(info.startedAt, now)}）\n`);
  } else if (presence === 'unknown') {
    // 「停止中」と言い切らない: 応答が無かっただけで、生きているデーモンを見落とした誤報になるため
    stdout.write(
      '確認できません（応答が無いかタイムアウトしました。状態ファイルは残っています）\n',
    );
  } else {
    stdout.write('停止中\n');
  }
  // 聞けなかったときにローカルのパスへ落とさない: クラウド構成では PostgreSQL にあり、人間が器を取り違えるため
  if (presence === 'present') {
    const { storage, sessionRefusal } = await daemon.statusDetailsOf(info);
    stdout.write(
      `  記憶: ${storage ?? '取得できません（デーモンが答えない、または資格が通らない）'}\n`,
    );
    // 弾かれているときだけ1行（無い・聞けないときは何も出さない）
    if (sessionRefusal !== null) stdout.write(describeSessionRefusalLine(sessionRefusal));
  } else {
    stdout.write(`  記憶: ${alteroidRoot()}\n`);
  }
}

// `program` を export する: 登録漏れは関数側のテストでは1本も赤くならず、入口が在ることを測れるのはここだけのため
export const program = new Command();

// `.command()` を足す前に掛ける: サブコマンドは作った時点の親の設定を引き継ぐため
localizeCommander(program);

program
  .name('alteroid')
  .description('クローンと会話し、クローンに仕事を任せる')
  .version(describeCliVersion(), '-V, --version', 'バージョンを出す');

// ルートの `-V, --version` はサブコマンド名より前でだけ読む: 後ろに置いた `--version <n>` を先に食い、CLI のバージョンを出して 0 で終わるため
program.enablePositionalOptions();

program
  .command('init')
  .description('人格データディレクトリ（~/.alteroid）を初期化する')
  .action(async () => {
    await initCommand();
  });

program
  .command('chat')
  .description('クローンと会話する（デーモンが居なければ起こす）')
  .action(async () => {
    await (await import('./chat.js')).chatCommand();
  });

const conversationsCommand = program
  .command('conversations')
  .description('会話（chat の履歴）を読む（器を替えても続きから話せるための口）');

conversationsCommand
  .command('list')
  .description('会話の一覧（新しい順）')
  .option('--limit <n>', '返す最大件数（デーモンの既定 20、最大 200）')
  .option('--scan <n>', '日誌をどこまで遡って集計するか（デーモンの既定 2000、最大 10000）')
  .option(
    '--cursor <cursor>',
    '続きの頁（前の一覧の最後に出た「続きを読むには」の値。上限 200 件や --scan の窓の外へも辿れる）',
  )
  .option(
    '--archived',
    'アーカイブ済みの会話だけを出す（既定ではアーカイブ済みは一覧から隠れている）',
  )
  .action(
    async (options: { limit?: string; scan?: string; cursor?: string; archived?: boolean }) => {
      await conversationsListCommand(options);
    },
  );

conversationsCommand
  .command('show <id>')
  .addHelpText('after', HELP_EXAMPLES.conversationsShow)
  .description('1つの会話の中身（古い順）')
  .option('--scan <n>', '日誌をどこまで遡って探すか（デーモンの既定 2000、最大 10000）')
  .option(
    '--include-superseded',
    'チャットの編集で既定ビューから畳まれた旧発言・その応答も含めて読む（既定は含めない）',
  )
  .action(async (id: string, options: { scan?: string; includeSuperseded?: boolean }) => {
    await conversationsShowCommand(id, options);
  });

conversationsCommand
  .command('read <id>')
  .description('会話を、いちばん新しい発言まで既読にする（既読は Web の画面と共通）')
  .action(async (id: string) => {
    await conversationsReadCommand(id);
  });

conversationsCommand
  .command('archive <id>')
  .description(
    '会話をアーカイブする（一覧から隠すだけ。中身は消えない。新しい発言が来ると一覧へ戻る）',
  )
  .action(async (id: string) => {
    await conversationsArchiveCommand(id);
  });

conversationsCommand
  .command('unarchive <id>')
  .description('会話のアーカイブを解除する（一覧へ戻す）')
  .action(async (id: string) => {
    await conversationsUnarchiveCommand(id);
  });

conversationsCommand
  .command('delete <id>')
  .addHelpText('after', HELP_EXAMPLES.conversationsDelete)
  .description(
    '会話を削除する（どの画面・クローンからも読めなくなる。元に戻せない。実行前に確認する）',
  )
  .option('--yes', '確認を飛ばす（スクリプト・CI 向け。端末でなければ必須）')
  .action(async (id: string, options: { yes?: boolean }) => {
    await conversationsDeleteCommand(id, options);
  });

program
  .command('usage')
  .addHelpText('after', HELP_EXAMPLES.usage)
  .description('alteroid が使った分（トークンと費用）を見る')
  .option('--from <date>', 'この日から（YYYY-MM-DD）')
  .option('--to <date>', 'この日まで（YYYY-MM-DD）')
  .option('--manager <id>', 'このマネージャーの分だけ')
  .option('--layer <layer>', '誰が（clone / manager）')
  .option('--site <site>', 'どこで（session / distill / peer）')
  .option('--token <id>', 'どの認証トークンで（alteroid token list の id）')
  .option(
    '--json',
    '整形せず、デーモンの応答を JSON で出す（resets と、台帳の date の時間帯が取れないことの明示つき）',
  )
  .action(
    async (options: {
      from?: string;
      to?: string;
      manager?: string;
      layer?: string;
      site?: string;
      token?: string;
      json?: boolean;
    }) => {
      await (await import('./usage.js')).usageCommand(options);
    },
  );

const diagnosticsCommand = program
  .command('diagnostics')
  .description('別の alteroid の診断の材料（日誌の診断行）を機械可読に書き出す・集計する');

diagnosticsCommand
  .command('analyze')
  .addHelpText('after', HELP_EXAMPLES.diagnosticsAnalyze)
  .description(
    '`diagnostics export` / `diagnostics pull` の出力（と任意で `usage --json` の出力・マネージャーとの会話）を読み、キャッシュ・起点・プロンプトの大きさ・数え直し・ターンの入力の重さ・クローンとマネージャーの会話の大きさなどの事実を並べる（ファイルを読むだけ。通信しない。原因は断定しない）',
  )
  .option('--journal <file>', '`diagnostics export` の出力（JSONL）。--dir があれば省ける')
  .option('--usage <file>', '`usage --json` の出力（任意。日誌が主で、台帳は従）')
  .option(
    '--exchanges <file>',
    '`diagnostics pull` の exchanges.jsonl（任意。クローンとマネージャーの会話の分析を出す。無ければその節は「入力が無い」）',
  )
  .option(
    '--prompt <file>',
    '`diagnostics pull` の prompt.json（任意。クローンが毎ターン払っているプロンプトの大きさの分析を出す。無い・読めないときはその節に理由を書く）',
  )
  .option(
    '--dir <dir>',
    '`diagnostics pull` の出力ディレクトリ（任意。journal.jsonl・usage.json・exchanges.jsonl・manifest.json・prompt.json を既定の名前で読む。個別の旗が優先）',
  )
  .option(
    '--ledger-tz <iana>',
    '台帳の date の時間帯（IANA 名。台帳が申告していないときだけ使う。無ければ日別を並べない）',
  )
  .option('--top <n>', '上位に出す件数（委譲・MCP サーバ。既定 10）')
  .option('--json', '整形せず JSON で（機械が読む）')
  .action(
    async (options: {
      journal?: string;
      usage?: string;
      exchanges?: string;
      prompt?: string;
      dir?: string;
      ledgerTz?: string;
      top?: string;
      json?: boolean;
    }) => {
      await (await import('./diagnostics-analyze.js')).diagnosticsAnalyzeCommand(options);
    },
  );

diagnosticsCommand
  .command('export')
  .addHelpText('after', HELP_EXAMPLES.diagnosticsExport)
  .description(
    '日誌の診断行（turn_timing / turn_usage / context_usage / turn_input / http_timing）を1行1JSONで標準出力へ書き出す（頁の進行と総数は標準エラー。時刻は UTC）',
  )
  .option(
    '--type <types>',
    '診断の型だけ（カンマ区切り。既定 turn_timing,turn_usage,context_usage,turn_input）',
  )
  .option('--since <iso>', '窓の始点（ISO 8601。省略すると終点の 1 日前）')
  .option('--until <iso>', '窓の終点（ISO 8601。省略すると今、--since だけなら 1 日後）')
  .option('--page-size <n>', '1 頁に読む行数（1〜1000。既定 500）')
  .action(async (options: { type?: string; since?: string; until?: string; pageSize?: string }) => {
    await (await import('./diagnostics.js')).diagnosticsExportCommand(options);
  });

diagnosticsCommand
  .command('pull')
  .addHelpText('after', HELP_EXAMPLES.diagnosticsPull)
  .description(
    '別の alteroid から、消費の分析に要るもの（台帳・日誌の診断行・焼いたプロンプト・記憶の本文・マネージャーとの会話）をディレクトリへ取ってくる。' +
      '鍵らしい値は伏せて書く。出力は `diagnostics analyze --dir <出力先>` にそのまま渡せる（会話の分析も出る）',
  )
  .option(
    '--url <origin>',
    `向こうの origin（${REMOTE_URL_ENV} でも指定できる。どちらも無ければ断る）`,
  )
  .option(
    '--out <dir>',
    '出力先（既定 ./diagnostics-pull-<host>-<UTC 時刻>。空でなければ断る。上書きしない）',
  )
  .option('--since <iso>', '窓の始点（ISO 8601 か相対。省略すると終点の 1 日前）')
  .option(
    '--until <iso>',
    '窓の終点（ISO 8601。省略すると今、--since だけなら 1 日後。窓は最大 7 日）',
  )
  .option('--no-memory', '記憶の本文を取らない')
  .option('--no-exchanges', 'マネージャーとの会話（exchange）を取らない')
  .option(
    '--token-file <path>',
    `向こうのアクセストークンを書いたファイルのパス（値を引数で渡さない。${TOKEN_FILE_ENV} にもパスだけ置ける。chmod 600）`,
  )
  .option('--page-size <n>', '1 頁に読む行数（1〜1000。既定 500）')
  .option('--json', '取得の記録（manifest）を JSON で標準出力へ出す')
  .action(
    async (options: {
      url?: string;
      out?: string;
      since?: string;
      until?: string;
      memory?: boolean;
      exchanges?: boolean;
      tokenFile?: string;
      pageSize?: string;
      json?: boolean;
    }) => {
      await (await import('./diagnostics-pull.js')).diagnosticsPullCommand(options);
    },
  );

const runnersProgram = program
  .command('runners')
  .description('委譲先の器と、デーモン / runner がいま走っている版を見る')
  .action(async () => {
    await runnersCommand();
  });

runnersProgram
  .command('vacate')
  .description('その runner を意図して空ける（載っている委譲を他の runner へ移す）')
  .argument('<runnerId>', '空ける runner の id（alteroid runners で見える）')
  .action(async (runnerId: string) => {
    await runnersVacateCommand(runnerId);
  });

program
  .command('topology')
  .description('稼働の地図（各層の状態と、指示・報告が最後にいつ流れたか）を見る')
  .option('--json', '整形せず、デーモンが返した JSON をそのまま出す')
  .option('--watch', '変化を追って描き直す（Ctrl-C で終わる。--json なら1行1スナップショット）')
  .option(
    '--hide-idle',
    '仕事なしになって 1 時間たったマネージャーを隠す（隠した本数は1行で出る。既定は隠さない）',
  )
  .action(async (options: { json?: boolean; watch?: boolean; hideIdle?: boolean }) => {
    await topologyCommand(options);
  });

program
  .command('interrupt')
  .description('いま走っているクローンのターンを止める（会話の続きと受信箱は残る）')
  .action(async () => {
    await interruptCommand();
  });

program
  .command('reopen')
  .description(
    'クローンのセッションを resume せずに新しく開き直す（安全分類器に弾かれ続けるときの抜け道。生ログは退避され、消えない）',
  )
  .option('--distill', '古いセッションの末尾を記憶へ蒸留する（既定は蒸留しない）')
  .option('--reason <文>', '開き直す理由（日誌とクローンへの断りに載る。500 字まで）')
  .option('--yes', '確認を飛ばす（スクリプト・CI 向け。端末でなければ必須）')
  .action(async (options: { distill?: boolean; reason?: string; yes?: boolean }) => {
    await reopenCommand(options);
  });

program
  .command('journal')
  .description(
    '日誌を見る道具（いまは保持期間の `journal retention` だけ。日誌そのものは diagnostics export）',
  )
  .command('retention')
  .addHelpText('after', HELP_EXAMPLES.journalRetention)
  .description(
    '日誌の保持期間の設定と、最後の走行の結果を見る（読むだけ。値は環境変数 ALTEROID_JOURNAL_RETENTION* で変える）',
  )
  .option('--json', '整形せず、デーモンの応答を JSON で出す')
  .action(async (options: { json?: boolean }) => {
    await (await import('./journal-retention.js')).journalRetentionCommand(options);
  });

program
  .command('db')
  .description('記憶の器（PostgreSQL）の保守')
  .command('vacuum-full')
  .addHelpText('after', HELP_EXAMPLES.dbVacuumFull)
  .description(
    '次の起動の途中で VACUUM FULL を1回打つ印を立てる・見る・下ろす（過去に大量に消した表の空きを OS へ返す。打つ間その表は止まる。自動では打たない）',
  )
  .option(
    '--available-gb <GB>',
    'ボリュームの空き容量（GB。10^9 バイト。Railway の volume の画面で見る）。印を立てるとき必須',
  )
  .option(
    '--tables <表>',
    '打つ表（カンマ区切り。journal,archive,session_entries から選ぶ。省略すれば全部）。--available-gb と一緒に',
  )
  .option('--status', '立っている印と、最後に打った結果を見る')
  .option('--cancel', '立てた印を下ろす')
  .action(async (options: DbVacuumFullOptions) => {
    await (await import('./db.js')).dbVacuumFullCommand(options);
  });

program
  .command('dropped')
  .description('握り潰しの跡（記録・読み出しの失敗の跡。本文は含まない）を見る')
  .action(async () => {
    await droppedCommand();
  });

program
  .command('progress')
  .addHelpText('after', HELP_EXAMPLES.progress)
  .description('作業の進捗（積み上がり・実施中・窓の中の消化・見込み）を見る')
  .option('--window-hours <n>', '消化と見込みを数える窓の長さ（時間。既定は daemon が決める）')
  .action(async (options: { windowHours?: string }) => {
    await progressCommand(options);
  });

const tasksProgram = program
  .command('tasks')
  .addHelpText('after', HELP_EXAMPLES.tasks)
  .description(
    'task（順序と状態を持つ待ち行列）を、並び順に見る。書くのは show / add / close / reopen / move / edit',
  )
  .option('--all', '閉じた task（done / cancelled）も後ろに足す')
  .action(async (options: { all?: boolean }) => {
    await tasksCommand(options);
  });

// 人間が task を書く口（#5469 P7c-1）。HTTP の口と1対1
const placementOption = (command: Command): Command =>
  command
    .option('--front', '先頭へ（先にやるもの）')
    .option('--back', '最後へ')
    .option('--before <id>', '開いている別の task の直前へ')
    .option('--after <id>', '開いている別の task の直後へ');

tasksProgram
  .command('show <id>')
  .addHelpText('after', HELP_EXAMPLES.tasksShow)
  .description('task を1件、全文で見る（閉じた行も。編集の --if-match に使う版も出す）')
  .action(async (id: string) => {
    await tasksShowCommand(id);
  });

placementOption(
  tasksProgram
    .command('add')
    .addHelpText('after', HELP_EXAMPLES.tasksAdd)
    .description('task を積む（積むだけで、クローンのターンは起こさない）')
    .requiredOption('--title <text>', '題（一行・200字まで）')
    .requiredOption('--body <text>', '本文')
    .option('--source <conversationId>', '起点の会話の id'),
).action(async (options: TasksAddOptions) => {
  await tasksAddCommand(options);
});

tasksProgram
  .command('close <id>')
  .addHelpText('after', HELP_EXAMPLES.tasksClose)
  .description('task を閉じる（done か cancelled。理由は必須。行は消えない）')
  .requiredOption('--status <status>', 'done（終わった）か cancelled（取りやめた）')
  .requiredOption('--reason <text>', '閉じる理由')
  .action(async (id: string, options: TasksCloseOptions) => {
    await tasksCloseCommand(id, options);
  });

tasksProgram
  .command('reopen <id>')
  .addHelpText('after', HELP_EXAMPLES.tasksReopen)
  .description('閉じた task を queued へ開き直す（理由は必須）')
  .requiredOption('--reason <text>', '開き直す理由')
  .action(async (id: string, options: TasksReopenOptions) => {
    await tasksReopenCommand(id, options);
  });

placementOption(
  tasksProgram
    .command('move <id>')
    .addHelpText('after', HELP_EXAMPLES.tasksMove)
    .description('開いている task の並びを変える（置き場所を1つ指定する）'),
).action(async (id: string, options: TaskPlacementOptions) => {
  await tasksMoveCommand(id, options);
});

tasksProgram
  .command('edit <id>')
  .addHelpText('after', HELP_EXAMPLES.tasksEdit)
  .description('human 起点で開いている task の題・本文を直す（編集前の本文は日誌に残る）')
  .option('--title <text>', '新しい題')
  .option('--body <text>', '新しい本文')
  .option('--if-match <version>', '`tasks show` で読んだ版。違えば書かずに断る')
  .action(async (id: string, options: TasksEditOptions) => {
    await tasksEditCommand(id, options);
  });

const inboxCommand = program
  .command('inbox')
  .description('受信箱（クローンの未処理の合図をためておく場所）');

inboxCommand
  .command('show')
  .description('受信箱の滞留の内訳を読む（読み取り専用。何も変更しない）')
  .action(async () => {
    await (await import('./inbox.js')).inboxShowCommand();
  });

inboxCommand
  .command('remove')
  .addHelpText('after', HELP_EXAMPLES.inboxRemove)
  .description(
    '受信箱の未読を、絞り込んでまとめて畳む（消す）。既定は試算で1件も消さない（実際に消すのは --execute）',
  )
  .requiredOption(
    '--types <種類>',
    '消す対象の種類（カンマ区切り。human_message,human_answer,distill,timer,external,' +
      'self_initiative,manager_message から選ぶ。在る7種類全部を並べた呼びは断られる）',
  )
  .option('--sources <送信元>', '送信元での絞り込み（完全一致、カンマ区切り）')
  .option(
    '--before <ISO8601>',
    'この時刻より古い行だけを対象にする（時差が必須。例 2026-10-06T00:00:00Z / 2026-10-06T09:00:00+09:00。時差の無い値は断られる）',
  )
  .requiredOption('--reason <理由>', '日誌に残す理由')
  .option('--execute', '試算ではなく実際に消す（既定は試算）')
  // 数を書き写さない: 腐るので `@alteroid/core` の定数を参照する
  .option(
    '--limit <N>',
    `1回で消す上限（デーモンの既定 ${REMOVE_MANY_LIMIT_DEFAULT}、最大 ${REMOVE_MANY_LIMIT_MAX}）`,
  )
  .action(
    async (options: {
      types: string;
      sources?: string;
      before?: string;
      reason: string;
      execute?: boolean;
      limit?: string;
    }) => {
      await (await import('./inbox.js')).inboxRemoveCommand(options);
    },
  );

program
  .command('login')
  .description('ブラウザでログインして、この端末用のアクセストークンを貰う')
  .option('--provider <id>', 'ログイン手段（既定はデーモンが持つ最初のもの）')
  .action(async (options: { provider?: string }) => {
    await loginCommand(options);
  });

program
  .command('logout')
  .description('サーバ側のアクセストークンを失効させ、この端末の資格も消す')
  .option(
    '--local-only',
    'サーバ側を失効させず、手元の資格だけを消す（トークンは期限か access revoke まで有効）',
  )
  .action(async (options: { localOnly?: boolean }) => {
    await logoutCommand(options);
  });

program
  .command('whoami')
  .description('いま自分がどの資格で繋いでいるかを見る')
  .action(async () => {
    await whoamiCommand();
  });

// 行為ごとのスコープを作らない: 「確認が要る行為の一覧」になり、PRD「権限境界」が禁じる形のため
const accessCommand = program
  .command('access')
  .description(
    '誰が alteroid を使えるかを決める（実行環境の持ち主、または alteroid を使う許可を得たアカウント）',
  );

accessCommand
  .command('list')
  .description('ログインしたアカウントと許可の状態を見る')
  .action(async () => {
    await accessListCommand();
  });

accessCommand
  .command('grant <accountId>')
  .addHelpText('after', HELP_EXAMPLES.accessGrant)
  .description('alteroid を使う許可を与える')
  .action(async (accountId: string) => {
    await accessGrantCommand(accountId);
  });

accessCommand
  .command('revoke <accountId>')
  .addHelpText('after', HELP_EXAMPLES.accessRevoke)
  .description('alteroid を使う許可を取り消す（取り消せない。既定は対話で確認する）')
  .option('--yes', '確認を飛ばす（スクリプト・CI 向け。端末でなければ必須）')
  .action(async (accountId: string, options: { yes?: boolean }) => {
    await accessRevokeCommand(accountId, options);
  });

accessCommand
  .command('remove-unreadable <ids...>')
  .description(
    '読めないアカウントの行を id を指して消す（id は alteroid access list の「読めないアカウントの行」に出る。' +
      'access revoke は読めない行に触れない。id が取れない行はこの口では消せない）',
  )
  .option('--yes', '確認を飛ばす（スクリプト・CI 向け。端末でなければ必須）')
  .action(async (ids: string[], options: { yes?: boolean }) => {
    await accessRemoveUnreadableCommand(ids, options);
  });

const permissionCommand = program
  .command('permission')
  .description(
    '人間が承認した Bash 許可を棚卸しする（一覧・取り消し。許可の記録そのものは、クローンが承認を受けて残す）',
  );

permissionCommand
  .command('list')
  .description('承認済みの許可を一覧する（既定は有効なものだけ）')
  .option('--all', '取り消し済みも含めて全部見る')
  .action(async (options: { all?: boolean }) => {
    await permissionListCommand(options);
  });

permissionCommand
  .command('remove-unreadable <ids...>')
  .description(
    '読めない許可の行を id を指して消す（id は alteroid permission list の「読めない許可の行」に出る。' +
      'permission revoke は読めない行に触れない。id が取れない行はこの口では消せない）',
  )
  .option('--yes', '確認を飛ばす（スクリプト・CI 向け。端末でなければ必須）')
  .action(async (ids: string[], options: { yes?: boolean }) => {
    await permissionRemoveUnreadableCommand(ids, options);
  });

permissionCommand
  .command('revoke <id>')
  .description('許可を取り消す（次の Bash 呼び出しから効く。取り消せない。既定は対話で確認する）')
  .option('--yes', '確認を飛ばす（スクリプト・CI 向け。端末でなければ必須）')
  .action(async (id: string, options: { yes?: boolean }) => {
    await permissionRevokeCommand(id, options);
  });

const attachmentsCommand = program
  .command('attachments')
  .description('添付ファイルを上げる・取り出す・控えを見る');

attachmentsCommand
  .command('put <path>')
  .description(
    'ファイルを上げて id を出す（発言に添えないと 1 時間で掃除される。--keep なら保存して期限なし）',
  )
  .option('--keep', '保存の印を付けて上げる（期限も 1 時間の掃除も無い。消すのは rm）')
  .addHelpText('after', HELP_EXAMPLES.attachmentsPut)
  .action(async (path: string, options: { keep?: boolean }) => {
    await (await import('./attachments.js')).attachmentsPutCommand(path, options);
  });

attachmentsCommand
  .command('ls')
  .description('預かっている添付を新しい順に一覧する（使用量つき。期限切れは含まない）')
  .option('--kept', '保存中のものだけ')
  .option('--not-kept', '保存していないものだけ')
  .option('--from <出所>', '出所で絞る（human / clone / manager / integration / unknown）')
  .option('--conversation <id>', '結び付いた会話で絞る')
  .option('--query <文字列>', '名前の部分一致（大文字小文字を問わない）')
  .option('--limit <n>', '1 回に取る件数（1〜200。既定 50）')
  .option('--cursor <cursor>', '前の続き（前回の出力に案内がある）')
  .option('--all', '続きを全部辿る')
  .option('--json', '整形せず、デーモンが返した JSON（items と usage）を出す')
  .addHelpText('after', HELP_EXAMPLES.attachmentsLs)
  .action(async (options: AttachmentsListOptions) => {
    await (await import('./attachments.js')).attachmentsListCommand(options);
  });

attachmentsCommand
  .command('keep <id>')
  .description('保存の印を付ける（期限も 1 時間の掃除も無くなる）')
  .action(async (id: string) => {
    await (await import('./attachments.js')).attachmentsKeepCommand(id, true);
  });

attachmentsCommand
  .command('unkeep <id>')
  .description('保存の印を外す（外した時刻から保持日数後に消える）')
  .action(async (id: string) => {
    await (await import('./attachments.js')).attachmentsKeepCommand(id, false);
  });

attachmentsCommand
  .command('rm <id>')
  .description('添付を消す（保存中のものも。取り消せない。既定は対話で確認する）')
  .option('--yes', '確認を飛ばす（スクリプト・CI 向け。端末でなければ必須）')
  .action(async (id: string, options: { yes?: boolean }) => {
    await (await import('./attachments.js')).attachmentsRemoveCommand(id, options);
  });

attachmentsCommand
  .command('get <id>')
  .description('添付の中身を保存する（既定は控えの名前でカレントへ。既存のファイルは上書きしない）')
  .option('-o, --output <file>', '保存先（- なら標準出力）')
  .addHelpText('after', HELP_EXAMPLES.attachmentsGet)
  .action(async (id: string, options: { output?: string }) => {
    await (await import('./attachments.js')).attachmentsGetCommand(id, options);
  });

attachmentsCommand
  .command('meta <id>')
  .description('添付の控え（名前・種類・大きさ・sha256・期限）を出す。中身は読まない')
  .action(async (id: string) => {
    await (await import('./attachments.js')).attachmentsMetaCommand(id);
  });

const memoryCommand = program.command('memory').description('記憶（人格）を読む・書き換える・消す');

memoryCommand
  .command('list')
  .description('記憶の一覧（slug と題）')
  .action(async () => {
    await memoryListCommand();
  });

memoryCommand
  .command('show <slug>')
  .description('記憶の本文を出す')
  .action(async (slug: string) => {
    await memoryShowCommand(slug);
  });

memoryCommand
  .command('edit <slug>')
  .description('$EDITOR で開いて書き換える（無い slug なら新しく作る）')
  .action(async (slug: string) => {
    await memoryEditCommand(slug);
  });

memoryCommand
  .command('set <slug>')
  .addHelpText('after', HELP_EXAMPLES.memorySet)
  .description('ファイル（または標準入力）の内容で丸ごと置き換える')
  .option('-f, --file <path>', '読み込むファイル（省略か - で標準入力）')
  .option('--yes', '確認を飛ばす（スクリプト・CI 向け。端末でなければ必須）')
  .option('--allow-empty', '本文が空でも置き換える（既定では空の本文は断る。空にしたいときだけ）')
  .action(async (slug: string, options: { file?: string; yes?: boolean; allowEmpty?: boolean }) => {
    await memorySetCommand(slug, options);
  });

memoryCommand
  .command('remove <slug>')
  .description('記憶を1つ消す（消した事実は日誌に残るが、本文は戻らない。既定は対話で確認する）')
  .option(
    '--if-match <version>',
    '読んだ版（memory show が stderr に出す版）。いまの版と違えば消さずに失敗する。省略すると消す直前に読んだ版で照合する',
  )
  .option('--yes', '確認を飛ばす（スクリプト・CI 向け。端末でなければ必須）')
  .action(async (slug: string, options: { ifMatch?: string; yes?: boolean }) => {
    await memoryRemoveCommand(slug, options);
  });

// `--kind` に選択肢を置かない: `kind` は列挙ではない自由文字列のため
const practiceCommand = program
  .command('practice')
  .description('仕事のやり方を読む・書き換える・消す');

practiceCommand
  .command('list')
  .description('やり方の一覧（種類と slug と題）')
  .action(async () => {
    await practiceListCommand();
  });

practiceCommand
  .command('show <slug>')
  .addHelpText('after', HELP_EXAMPLES.practiceShow)
  .description('やり方の本文を出す（--version で過去の版を読む）')
  .option('--version <version>', '省略時はいまの本文。指定すると過去の版を読む')
  .action(async (slug: string, options: { version?: string }) => {
    // 打った文字列のまま渡す: 数に直すと、成立しない値のエラー文が NaN になるため
    await practiceShowCommand(slug, { version: options.version });
  });

practiceCommand
  .command('history <slug>')
  .description('やり方の版の履歴を出す（メタだけ。本文は show --version で）')
  .action(async (slug: string) => {
    await practiceHistoryCommand(slug);
  });

practiceCommand
  .command('edit <slug>')
  .description('$EDITOR で開いて書き換える（無い slug なら新しく作る）')
  .option('--kind <kind>', '仕事の種類（省略すると現在の値。新しいやり方では必須）')
  .option('--title <title>', '題（省略すると現在の値。新しいやり方では必須）')
  .action(async (slug: string, options: { kind?: string; title?: string }) => {
    await practiceEditCommand(slug, options);
  });

practiceCommand
  .command('set <slug>')
  .addHelpText('after', HELP_EXAMPLES.practiceSet)
  .description('ファイル（または標準入力）の内容で丸ごと置き換える')
  .option('-f, --file <path>', '読み込むファイル（省略か - で標準入力）')
  .option('--kind <kind>', '仕事の種類（省略すると現在の値。新しいやり方では必須）')
  .option('--title <title>', '題（省略すると現在の値。新しいやり方では必須）')
  .option('--allow-empty', '本文が空でも置き換える（既定では空の本文は断る。空にしたいときだけ）')
  .action(
    async (
      slug: string,
      options: { file?: string; kind?: string; title?: string; allowEmpty?: boolean },
    ) => {
      await practiceSetCommand(slug, options);
    },
  );

practiceCommand
  .command('remove <slug>')
  .description('やり方を1つ消す（消した事実は日誌に残る）')
  .option(
    '--if-match <version>',
    '読んだ版（practice show が stderr に出す版）。いまの版と違えば消さずに失敗する。省略すると消す直前に読んだ版で照合する',
  )
  .action(async (slug: string, options: { ifMatch?: string }) => {
    await practiceRemoveCommand(slug, options);
  });

const profileCommand = program
  .command('profile')
  .description('実行環境プロファイル（~/.zprofile に当たるもの）を見る・書き換える');

profileCommand
  .command('list')
  .description('置かれている行の名前・撒く先・バイト数・更新時刻を並べる（本文は出さない）')
  .action(async () => {
    await profileListCommand();
  });

profileCommand
  .command('show [名前]')
  .description('1行の本文を出す（名前を省くと default。標準出力は本文だけ）')
  .action(async (name: string | undefined) => {
    await profileShowCommand(name);
  });

profileCommand
  .command('status')
  .description('プロファイルが各層へ届いているかを見る（本文は出さない）')
  .action(async () => {
    await profileStatusCommand();
  });

profileCommand
  .command('edit [名前]')
  .description('1行を $EDITOR で開いて書き換える（閉じたら反映。名前を省くと default）')
  .option(
    '--scope <all|app|runner>',
    '撒く先。all=共通(既定) / app=clone だけ / runner=manager だけ。' +
      '省略すると今の撒く先を引き継ぐ（置かれていなければ all）',
  )
  .action(async (name: string | undefined, options: { scope?: string }) => {
    await profileEditCommand(name, options);
  });

profileCommand
  .command('set [名前]')
  .addHelpText('after', HELP_EXAMPLES.profileSet)
  .description('ファイル（または標準入力）の内容で1行を丸ごと置き換える（名前を省くと default）')
  .option('-f, --file <path>', '読み込むファイル（省略か - で標準入力）')
  .option(
    '--scope <all|app|runner>',
    '撒く先。all=共通(既定) / app=clone だけ / runner=manager だけ。' +
      '省略すると今の撒く先を引き継ぐ（置かれていなければ all）',
  )
  .option('--yes', '確認を飛ばす（スクリプト・CI 向け。端末でなければ必須）')
  .action(
    async (name: string | undefined, options: { file?: string; scope?: string; yes?: boolean }) => {
      await profileSetCommand(name, options);
    },
  );

profileCommand
  .command('rm <名前>')
  .description('1行を外す（他の行は変えない。取り消せない。既定は対話で確認する）')
  .option('--yes', '確認を飛ばす（スクリプト・CI 向け。端末でなければ必須）')
  .action(async (name: string, options: { yes?: boolean }) => {
    await profileRemoveCommand(name, options);
  });

profileCommand
  .command('clear')
  .description('全行を外す（取り消せない。既定は対話で確認する）')
  .option('--yes', '確認を飛ばす（スクリプト・CI 向け。端末でなければ必須）')
  .action(async (options: { yes?: boolean }) => {
    await profileClearCommand(options);
  });

const mcpCommand = program
  .command('mcp')
  .description('MCP サーバの登録（.mcp.json に当たるもの）を見る・書き換える');

mcpCommand
  .command('list')
  .description('登録の名前・種類・宛先を並べる（値は出さない）')
  .action(async () => {
    await mcpListCommand();
  });

mcpCommand
  .command('show')
  .description('登録を JSON で出す（値は --reveal を付けたときだけ）')
  .option('--reveal', 'env / headers / args の値と URL をそのまま出す')
  .action(async (options: { reveal?: boolean }) => {
    await mcpShowCommand(options);
  });

mcpCommand
  .command('edit')
  .description('$EDITOR で開いて書き換える（閉じたら反映）')
  .action(async () => {
    await mcpEditCommand();
  });

mcpCommand
  .command('set')
  .addHelpText('after', HELP_EXAMPLES.mcpSet)
  .description(
    '.mcp.json（{ "mcpServers": { … } }）の内容で丸ごと置き換える（足すのではない。ファイルに無い登録は消える）',
  )
  .argument('<file>', '読み込むファイル（- で標準入力）')
  .option('--yes', '確認を飛ばす（スクリプト・CI 向け。端末でなければ必須）')
  .action(async (file: string, options: { yes?: boolean }) => {
    await mcpSetCommand(file, options);
  });

mcpCommand
  .command('clear')
  .description('登録を全部外す（取り消せない。既定は対話で確認する）')
  .option('--yes', '確認を飛ばす（スクリプト・CI 向け。端末でなければ必須）')
  .action(async (options: { yes?: boolean }) => {
    await mcpClearCommand(options);
  });

const pluginCommand = program
  .command('plugin')
  .description('plugin（skills・agents・commands）を入れる・外す');

pluginCommand
  .command('list')
  .description('入れてある plugin を並べる')
  .action(async () => {
    await pluginListCommand();
  });

pluginCommand
  .command('add')
  .addHelpText('after', HELP_EXAMPLES.pluginAdd)
  .description('plugin を入れる（中身と取り元を見せ、確認してから確定する）')
  .argument('<source>', 'https の Git URL、または公式 marketplace の plugin 名')
  .option('--path <dir>', 'リポジトリの中の plugin のディレクトリ（URL のとき）')
  .option(
    '--sha <commit>',
    '固定する commit SHA（40桁。URL のとき。省くと取得時に解決して固定する）',
  )
  .option('--ref <name>', 'ブランチ・タグ名（URL のとき。取得時に一度だけ SHA へ解決して固定する）')
  .option(
    '--scope <all|app|runner>',
    '撒く先。all=共通(既定) / app=clone だけ / runner=manager だけ',
  )
  .option('--enable-hooks', 'hooks を有効にする（いまは展開器が hooks を出さない）')
  .option('--enable-mcp', '.mcp.json を有効にする')
  .option('--yes', '確認を飛ばす（スクリプト・CI 向け。端末でなければ必須）')
  .action(
    async (
      source: string,
      options: {
        path?: string;
        sha?: string;
        ref?: string;
        scope?: string;
        enableHooks?: boolean;
        enableMcp?: boolean;
        yes?: boolean;
      },
    ) => {
      await pluginAddCommand(source, options);
    },
  );

pluginCommand
  .command('remove')
  .description('plugin を外す')
  .argument('<name>', '外す plugin の名前')
  .action(async (name: string) => {
    await pluginRemoveCommand(name);
  });

const credentialCommand = program
  .command('credential')
  .description('マネージャーへ降ろす環境変数（GH_TOKEN / GIT_AUTHOR_NAME など）を見る・置く');

credentialCommand
  .command('list')
  .description('正本に置かれた名前と指紋を一覧する（値は出さない）')
  .action(async () => {
    await credentialListCommand();
  });

credentialCommand
  .command('set <名前>')
  .description('1つ置く（英大文字・数字・_ の名前。既に在れば入れ替える）')
  .option('-f, --file <path>', '値を読むファイル（省略か - で標準入力）')
  .option(
    '--scope <all|app|runner>',
    '撒く先。all=共通(既定) / app=clone だけ / runner=manager だけ。' +
      '既存行の更新では省略すると前回の値を引き継ぐ',
  )
  .option(
    '--secret',
    '値をシークレット扱いにする（既定。新規行にのみ効く。API/CLI/Web UI で値を返さない）',
  )
  .option(
    '--no-secret',
    '値を非シークレット扱いにする（新規行にのみ効く。API/CLI/Web UI でそのまま見える）',
  )
  .option('--yes', '確認を飛ばす（スクリプト・CI 向け。端末でなければ必須）')
  .addHelpText(
    'after',
    '\n値はコマンドライン引数では受け取りません（argv は同じ器の他のプロセスから' +
      '見えるため）。ファイルか標準入力から渡してください:\n' +
      '  alteroid credential set GH_TOKEN -f ./pat.txt\n' +
      '  echo -n "$GH_TOKEN" | alteroid credential set GH_TOKEN\n' +
      '\n非シークレットな設定値の例（TZ 等）:\n' +
      '  echo -n "Asia/Tokyo" | alteroid credential set TZ --scope app --no-secret\n' +
      '\n⚠ シークレット可否は作成時に決まり、後から変更できません。\n' +
      '\nCLAUDE_CODE_OAUTH_TOKEN はここへは置けません（正本はプールの側です）:\n' +
      '  alteroid token add --label <名前> -f <path>\n',
  )
  .action(
    async (
      name: string,
      options: { file?: string; scope?: string; secret?: boolean; yes?: boolean },
    ) => {
      await credentialSetCommand(name, options);
    },
  );

credentialCommand
  .command('remove <名前>')
  .description('1つ外す（runner の器からも消す。取り消せない。既定は対話で確認する）')
  .option('--yes', '確認を飛ばす（スクリプト・CI 向け。端末でなければ必須）')
  .action(async (name: string, options: { yes?: boolean }) => {
    await credentialRemoveCommand(name, options);
  });

const codexCommand = program
  .command('codex')
  .description(
    'Codex を ChatGPT のサブスクリプション（ChatGPT ログイン）で動かすための資格を見る・置く・消す',
  );

codexCommand
  .command('login')
  .description(
    'デバイスコードでログインする（表示された URL を開いてコードを入力する。正本に置き、runner へ降ろす）',
  )
  .action(async () => {
    await codexLoginCommand();
  });

codexCommand
  .command('status')
  .description('ログイン済みか・アカウント・プラン・最終更新・切れていないかを見る（値は出さない）')
  .action(async () => {
    await codexStatusCommand();
  });

codexCommand
  .command('logout')
  .description('正本から消し、全 runner から外す（取り消せない。既定は対話で確認する）')
  .option('--yes', '確認を飛ばす（スクリプト・CI 向け。端末でなければ必須）')
  .action(async (options: { yes?: boolean }) => {
    await codexLogoutCommand(options);
  });

const tokenCommand = program
  .command('token')
  .description('認証トークンのプール（枠に当たったときに回す候補）を見る・書き換える');

tokenCommand
  .command('list')
  .description('登録済みのトークンを一覧する（label・指紋・状態。値は出さない）')
  .action(async () => {
    await tokenListCommand();
  });

tokenCommand
  .command('add')
  .description('トークンを1本足す')
  .requiredOption('-l, --label <名前>', '人間が読む名前（秘密ではない）')
  .option('-f, --file <path>', '値を読むファイル（省略か - で標準入力）')
  .addHelpText(
    'after',
    '\n値はコマンドライン引数では受け取りません（argv は同じ器の他のプロセスから' +
      '見えるため）。ファイルか標準入力から渡してください:\n' +
      '  alteroid token add --label work -f ./token.txt\n' +
      '  echo -n "$TOKEN" | alteroid token add --label work\n',
  )
  .action(async (options: { label: string; file?: string }) => {
    await tokenAddCommand(options);
  });

tokenCommand
  .command('remove <id>')
  .description('トークンを1本消す（取り消せない。既定は対話で確認する）')
  .option('--yes', '確認を飛ばす（スクリプト・CI 向け。端末でなければ必須）')
  .action(async (id: string, options: { yes?: boolean }) => {
    await tokenRemoveCommand(id, options);
  });

tokenCommand
  .command('disable <id>')
  .description('トークンを人間の判断で外す（戻すには enable）')
  .action(async (id: string) => {
    await tokenDisableCommand(id);
  });

tokenCommand
  .command('enable <id>')
  .description('外したトークンを戻す')
  .action(async (id: string) => {
    await tokenEnableCommand(id);
  });

tokenCommand
  .command('try <id>')
  .description(
    'この鍵をいま試す（本物の1ターン。通れば冷却を解く。確かめられるのは cloneModel の枠だけで、モデル別の枠では通っても層は通らないことがある。鍵ごとに5分の間隔）',
  )
  .addHelpText('after', HELP_EXAMPLES.tokenTry)
  .action(async (id: string) => {
    await tokenTryCommand(id);
  });

tokenCommand
  .command('remove-unreadable <ids...>')
  .description(
    '読めないトークンの行を id を指して消す（token list の「読めない行」の id。' +
      'add / remove などの書き換えは、読めない行を持ち越す）',
  )
  .option('--yes', '確認を飛ばす（スクリプト・CI 向け。端末でなければ必須）')
  .action(async (ids: string[], options: { yes?: boolean }) => {
    await tokenRemoveUnreadableCommand(ids, options);
  });

tokenCommand
  .command('policy [rotateOn]')
  .addHelpText('after', HELP_EXAMPLES.tokenPolicy)
  .description(
    '回す契機・冷却の既定を見る（引数無し）／変える（free_exhausted|overage_exhausted|off）',
  )
  .option('--cooldown-ms <N>', '枠が戻る時刻が取れないときの冷却の既定（ミリ秒）')
  .option(
    '--distribution <failover|balanced>',
    '鍵の配り方。balanced は同じコンテナ（runner・クローン）に同じ鍵を使い続け、混み具合が 90% を超えたら新しい作業から空いている鍵へ移す（未設定なら balanced）',
  )
  .action(
    async (
      rotateOn: string | undefined,
      options: { cooldownMs?: string; distribution?: string },
    ) => {
      await tokenPolicyCommand(rotateOn, options);
    },
  );

const modelCommand = program
  .command('model')
  .description(
    'レイヤー（clone / manager / worker）ごとのモデルの指定を見る・変える（帯の名前でも、版まで含むモデル id でも）',
  );

modelCommand
  .command('show')
  .alias('list')
  .description(
    'レイヤーごとの指定・環境変数の既定・いま起こすと何で起きるか・最後に変えた人と時刻、peer の Codex（読み取り専用）、いつから効くか',
  )
  .option('--json', '整形せず JSON で（機械が読む）')
  .addHelpText('after', HELP_EXAMPLES.model)
  .action(async (options: { json?: boolean }) => {
    await (await import('./model.js')).modelShowCommand(options);
  });

modelCommand
  .command('models')
  .description('選べるモデル id の一覧（SDK が報告したもの。取れなければ理由を出して非0で終わる）')
  .option('--json', '整形せず JSON で（機械が読む）')
  .addHelpText('after', HELP_EXAMPLES.model)
  .action(async (options: { json?: boolean }) => {
    await (await import('./model.js')).modelModelsCommand(options);
  });

modelCommand
  .command('set <layer> <model>')
  .description(
    'レイヤーのモデルを指定する。保存の前に本物の1ターンで確かめる（存在しない id は保存しない。' +
      '枠が無い・試せないときは理由を出して止まり、--force で確かめずに保存できる）。再起動は要らない',
  )
  .option(
    '--force',
    '枠が無い・試せなかったときも確かめずに保存する（存在しない id は --force でも保存しない）',
  )
  .option('--json', '整形せず JSON で（機械が読む）')
  .addHelpText('after', HELP_EXAMPLES.model)
  .action(async (layer: string, model: string, options: { force?: boolean; json?: boolean }) => {
    await (await import('./model.js')).modelSetCommand(layer, model, options);
  });

modelCommand
  .command('unset <layer>')
  .description('レイヤーのモデルの指定を外し、環境変数の既定へ戻す')
  .option('--json', '整形せず JSON で（機械が読む）')
  .action(async (layer: string, options: { json?: boolean }) => {
    await (await import('./model.js')).modelUnsetCommand(layer, options);
  });

const daemonCommand = program.command('daemon').description('常駐デーモンの操作');

daemonCommand
  .command('start')
  .description('デーモンを起こす')
  .option(
    '--force',
    '本人確認できない（unknown）状態ファイルを退避してから起こし直す（二重起動の危険を引き受ける）',
  )
  .action(async (options: { force?: boolean }) => {
    await daemonStartCommand(options);
  });

daemonCommand
  .command('stop')
  .description('デーモンを止める')
  .action(async () => {
    await daemonStopCommand();
  });

daemonCommand
  .command('status')
  .description('デーモンの状態を見る')
  .action(async () => {
    await daemonStatusCommand();
  });

const integrationCommand = program
  .command('integration')
  .description(
    '連携の鍵（外のサービスが外部イベントを送るための鍵）を一覧・発行・失効する（読めない行は remove-unreadable で消す）',
  );

integrationCommand
  .command('list')
  .description('連携の鍵を並べる（名前・source・状態・期限・最終使用。値は出ない）')
  .action(async () => {
    await integrationListCommand();
  });

integrationCommand
  .command('create')
  .addHelpText('after', HELP_EXAMPLES.integrationCreate)
  .description('連携の鍵を発行する（値はこの1回だけ表示される）')
  .requiredOption('--name <名前>', '見分けるための名前')
  .requiredOption('--source <source>', '送れる唯一の source（^[a-z0-9._-]{1,64}$）')
  .option('--expires <日時か期間>', '期限（例: 2027-01-01T00:00:00Z / 30d / 12h）。省略は無期限')
  .option('--max-body-bytes <N>', '本文の上限バイト（既定 1048576）')
  .option('--rate-per-minute <N>', '1分あたりの回数の上限（既定 60）')
  .option(
    '--json',
    '整形せず、デーモンが返した JSON（key と value）だけを標準出力へ出す。警告は標準エラーへ（値はログに残さないこと）',
  )
  .action(
    async (options: {
      name: string;
      source: string;
      expires?: string;
      maxBodyBytes?: string;
      ratePerMinute?: string;
      json?: boolean;
    }) => {
      await integrationCreateCommand(options);
    },
  );

integrationCommand
  .command('revoke')
  .description('連携の鍵を失効させる（取り消せない。既定で確認する）')
  .argument('<id>', '鍵の id（alteroid integration list で見る）')
  .option('--yes', '確認を飛ばす（スクリプト・CI 向け。端末でなければ必須）')
  .action(async (id: string, options: { yes?: boolean }) => {
    await integrationRevokeCommand(id, options);
  });

integrationCommand
  .command('remove-unreadable <ids...>')
  .description(
    '読めない連携の鍵の行を id を指して消す（id は alteroid integration list の「読めない連携の鍵の行」に出る。' +
      'integration revoke は読めない行に触れない。id が取れない行はこの口では消せない）',
  )
  .option('--yes', '確認を飛ばす（スクリプト・CI 向け。端末でなければ必須）')
  .action(async (ids: string[], options: { yes?: boolean }) => {
    await integrationRemoveUnreadableCommand(ids, options);
  });

const accessTokenCommand = program
  .command('access-token')
  .description(
    '別の環境へ渡すアクセストークン（read / full。API と MCP で使える）を一覧・発行・失効する（alteroid token は認証トークンのプールで別物）',
  );

accessTokenCommand
  .command('list')
  .description(
    'アクセストークンを並べる（名前・種類・発行元・状態・期限・最終使用・指紋。値は出ない）',
  )
  .option('--account <id>', '対象のアカウント（実行環境の持ち主の資格では必須）')
  .action(async (options: { account?: string }) => {
    await accessTokenListCommand(options);
  });

accessTokenCommand
  .command('create')
  .addHelpText('after', HELP_EXAMPLES.accessTokenCreate)
  .description('アクセストークンを発行する（値はこの1回だけ表示される）')
  .requiredOption('--name <名前>', '見分けるための名前')
  .option('--kind <read|full>', '種類（read: 読むだけ / full: ログインと同じ強さ）', 'read')
  .option(
    '--expires <日時か期間>',
    '期限（例: 2027-01-01T00:00:00Z / 30d / 12h / never）。省略は 30 日。never は無期限',
  )
  .option('--account <id>', '発行先のアカウント（実行環境の持ち主の資格では必須）')
  .option(
    '--json',
    '整形せず、デーモンが返した JSON（token と value）に MCP の JSON（mcp）を足して標準出力へ出す。警告は標準エラーへ（値はログに残さないこと）',
  )
  .action(
    async (options: {
      name: string;
      kind?: string;
      expires?: string;
      account?: string;
      json?: boolean;
    }) => {
      await accessTokenCreateCommand(options);
    },
  );

accessTokenCommand
  .command('revoke')
  .description(
    'アクセストークンを失効させる（取り消せない。既定で確認する。失効済みなら何もしない）',
  )
  .argument('<id>', 'トークンの id（alteroid access-token list で見る）')
  .option('--account <id>', '対象のアカウント（実行環境の持ち主の資格では必須）')
  .option('--yes', '確認を飛ばす（スクリプト・CI 向け。端末でなければ必須）')
  .action(async (id: string, options: { account?: string; yes?: boolean }) => {
    await accessTokenRevokeCommand(id, options);
  });

program
  .command('reset')
  .description('ワークスペースをリセットする（トークン情報以外を全部消す。取り消せない）')
  .option('--yes', '確認を飛ばす（スクリプト・CI 向け。端末でなければ必須）')
  .action(async (options: { yes?: boolean }) => {
    await resetCommand(options);
  });

export function reportCliFailure(error: unknown): number {
  stderr.write(`alteroid: ${describeCliFailure(error)}\n`);
  return 1;
}

// import しただけで parseAsync を走らせない: vitest の argv を commander が解釈してテストが壊れるため
// `argv[1]` を素の文字列と比べない: `import.meta.url` は realpath 済み・エンコード済みで、空白入りパスや symlink で誤判定するため
function invokedDirectly(): boolean {
  const entry = process.argv[1];
  if (entry === undefined) return false;
  try {
    return import.meta.url === pathToFileURL(realpathSync(entry)).href;
  } catch {
    return false;
  }
}

if (invokedDirectly()) {
  program.parseAsync(process.argv).catch((error: unknown) => {
    process.exit(reportCliFailure(error));
  });
}
