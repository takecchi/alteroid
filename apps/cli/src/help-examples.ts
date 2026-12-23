function examples(...lines: string[]): string {
  return `\n例:\n${lines.map((line) => `  ${line}`).join('\n')}\n`;
}

export const HELP_EXAMPLES = {
  conversationsShow: examples(
    'alteroid conversations list              # id を見つける',
    'alteroid conversations show <id>         # その会話の中身を古い順に',
  ),
  conversationsDelete: examples(
    'alteroid conversations list              # id を見つける',
    'alteroid conversations delete <id>       # 確認してから消す',
    'alteroid conversations delete <id> --yes # 確認を省く（端末でないときはこちら）',
  ),
  usage: examples(
    'alteroid usage                                      # 全期間',
    'alteroid usage --from 2026-09-01 --to 2026-09-30    # 日付の範囲',
    'alteroid usage --layer clone --site session         # クローンの会話の分だけ',
    'alteroid usage --json                               # 整形せず JSON で（機械が読む）',
  ),
  model: examples(
    'alteroid model show                                # 層ごとの指定・既定・いま起こすと何で起きるか',
    'alteroid model models                              # 選べるモデル id の一覧（SDK に聞く）',
    'alteroid model set manager <版つきのモデル id>          # 版まで名指しする（保存の前に本物の1ターンで確かめる）',
    'alteroid model set worker sonnet                        # 帯の名前でもよい',
    'alteroid model set clone <版つきのモデル id> --force    # 枠が無い・試せないときに、確かめずに保存する',
    'alteroid model unset manager                            # 指定を外して環境変数の既定へ戻す',
  ),
  journalRetention: examples(
    'alteroid journal retention          # 保持期間の設定と、区分ごとの最後の走行の結果',
    'alteroid journal retention --json   # 整形せず JSON で（機械が読む）',
  ),
  dbVacuumFull: examples(
    'alteroid db vacuum-full --available-gb 20                 # 空きが 20 GB のとき、次の起動で縮める印を立てる',
    'alteroid db vacuum-full --available-gb 20 --tables journal   # 表を選ぶ',
    'alteroid db vacuum-full --status                          # 印と、最後に打った結果',
    'alteroid db vacuum-full --cancel                          # 印を下ろす',
  ),
  diagnosticsExport: examples(
    'alteroid diagnostics export > diag.jsonl                        # 直近 1 日の診断行',
    'alteroid diagnostics export --since 2026-11-01T00:00:00Z --until 2026-11-03T00:00:00Z',
    'alteroid diagnostics export --type turn_usage,http_timing       # 型を選ぶ（診断の型だけ）',
  ),
  diagnosticsPull: examples(
    'alteroid diagnostics pull --url https://alteroid.example.com --token-file ~/.alteroid-token   # 直近 1 日を取る',
    'alteroid diagnostics pull --url https://alteroid.example.com --out ./pull --since 2026-11-10T00:00:00Z',
    'alteroid diagnostics pull --url https://alteroid.example.com --no-memory --no-exchanges     # 台帳・診断行・プロンプトだけ',
    'alteroid diagnostics analyze --dir ./pull                                                  # 取ったものを集計（会話の分析も出る）',
  ),
  diagnosticsAnalyze: examples(
    'alteroid diagnostics analyze --journal diag.jsonl                         # 日誌だけで集計',
    'alteroid diagnostics analyze --journal diag.jsonl --usage usage.json      # 台帳も読む（日誌が主）',
    'alteroid diagnostics analyze --journal diag.jsonl --usage usage.json --ledger-tz Asia/Tokyo',
    'alteroid diagnostics analyze --journal diag.jsonl --json                  # 機械可読',
    'alteroid diagnostics analyze --dir ./pull                                 # pull の出力をまとめて読む（会話の分析も出る）',
    'alteroid diagnostics analyze --journal diag.jsonl --exchanges ./pull/exchanges.jsonl --top 20   # 会話の上位 20 件',
    'alteroid diagnostics analyze --journal diag.jsonl --prompt ./pull/prompt.json   # クローンが毎ターン払っているプロンプトの大きさ（--dir なら prompt.json も読む）',
  ),
  inboxRemove: examples(
    'alteroid inbox show                                          # まず内訳を見る',
    'alteroid inbox remove --types timer --reason "古い定期の合図"            # 試算（消さない）',
    'alteroid inbox remove --types timer --reason "古い定期の合図" --execute  # 実際に消す',
  ),
  accessGrant: examples(
    'alteroid access list                    # アカウントの id を見つける',
    'alteroid access grant <accountId>       # その id に許可を与える',
  ),
  accessRevoke: examples(
    'alteroid access list                    # アカウントの id を見つける',
    'alteroid access revoke <accountId>      # その id の許可を取り消す（対話で確認。省くなら --yes）',
  ),
  progress: examples(
    'alteroid progress                       # 既定の窓で',
    'alteroid progress --window-hours 24     # 直近24時間の消化で見込みを出す',
  ),
  tasks: examples(
    'alteroid tasks                          # 開いている task を、先にやる順に',
    'alteroid tasks --all                    # 閉じた task も後ろに足す',
  ),
  tasksShow: examples(
    'alteroid tasks show <id>                # 全文と、編集の --if-match に使う版を見る（閉じた行も）',
  ),
  tasksAdd: examples(
    'alteroid tasks add --title 直す --body "手順は…"                 # 既定の置き場所に積む（human 起点。クローンは起こさない）',
    'alteroid tasks add --title 急ぎ --body "…" --front               # 先頭へ',
    'alteroid tasks add --title 次 --body "…" --after <id>            # 開いている task の直後へ',
  ),
  tasksClose: examples(
    'alteroid tasks close <id> --status done --reason "直した"        # 終わった',
    'alteroid tasks close <id> --status cancelled --reason "不要に"   # 取りやめた',
  ),
  tasksReopen: examples(
    'alteroid tasks reopen <id> --reason "まだ残っていた"             # 閉じた task を queued へ戻す',
  ),
  tasksMove: examples(
    'alteroid tasks move <id> --front        # 先頭へ',
    'alteroid tasks move <id> --before <id2> # 開いている別の task の直前へ',
  ),
  tasksEdit: examples(
    'alteroid tasks edit <id> --title 新しい題                        # 題だけ直す',
    'alteroid tasks edit <id> --body "…" --if-match <版>              # show で読んだ版が変わっていれば書かずに断る',
  ),
  attachmentsPut: examples(
    'alteroid attachments put ./run.log           # 上げて id を出す（1 時間以内に発言へ添える）',
    'alteroid attachments put ./run.log --keep    # 保存して上げる（期限なし。消すのは rm）',
  ),
  attachmentsLs: examples(
    'alteroid attachments ls                          # 新しい順に 50 件と使用量',
    'alteroid attachments ls --kept --from human      # 人間が上げて保存中のもの',
    'alteroid attachments ls --query log --all        # 名前に log を含むものを全部',
    'alteroid attachments ls --all --json | jq ".items[].id"',
    'alteroid attachments keep <id>                   # 保存の印を付ける（unkeep で外す）',
    'alteroid attachments rm <id>                     # 消す（取り消せない。対話で確認。省くなら --yes）',
  ),
  attachmentsGet: examples(
    'alteroid attachments meta <id>              # 名前・種類・大きさを見る',
    'alteroid attachments get <id>               # 控えの名前でカレントに保存',
    'alteroid attachments get <id> -o out.log    # 保存先を指定',
    'alteroid attachments get <id> -o -          # 標準出力へ',
  ),
  memorySet: examples(
    'alteroid memory set values -f ./values.md            # ファイルの中身で置き換える',
    'cat ./values.md | alteroid memory set values --yes   # 標準入力から（端末ではないので、置き換えの確認は --yes で省く）',
    'alteroid memory edit values                          # エディタで開く（VISUAL か EDITOR）',
  ),
  practiceShow: examples(
    'alteroid practice show release-checklist               # いまの本文',
    'alteroid practice history release-checklist            # 版の一覧',
    'alteroid practice show release-checklist --version 2   # 版 2 の本文',
  ),
  practiceSet: examples(
    'alteroid practice set release-checklist -f ./p.md --kind <種類> --title "リリース手順"',
    '  （新しいやり方は --kind と --title が両方要る。置いてあるものの書き換えでは省ける）',
    'alteroid practice list                                  # いまある slug と種類を見る',
  ),
  profileSet: examples(
    'alteroid profile set -f ./setup.sh                       # 名前を省くと default',
    'alteroid profile set gh-login -f ./gh.sh --scope runner  # manager だけに撒く',
    'alteroid profile list                                    # いま置いてあるもの',
  ),
  mcpSet: examples(
    'alteroid mcp set ./.mcp.json            # ファイルの内容で丸ごと置き換える（足すのではない）',
    'alteroid mcp show --reveal > ./.mcp.json   # 足したいときは、先にいまの登録をこの形で控えて書き足してから set する',
    'cat ./.mcp.json | alteroid mcp set - --yes    # 標準入力から（- を付ける。端末ではないので確認は --yes で省く）',
    'alteroid mcp edit                       # エディタで開く（VISUAL か EDITOR）',
  ),
  pluginAdd: examples(
    'alteroid plugin add https://github.com/owner/repo.git --path plugins/foo --ref v1.0.0   # URL。中身を見て確認してから入れる',
    'alteroid plugin add some-plugin                          # 公式 marketplace の plugin 名',
    'alteroid plugin add some-plugin --scope runner --enable-mcp --yes   # 非対話（確認を省く）',
  ),
  integrationCreate: examples(
    'alteroid integration create --name "CI" --source ci.main              # 無期限・既定の上限',
    'alteroid integration create --name "CI" --source ci.main --expires 90d --rate-per-minute 10',
    'alteroid integration create --name "Claude Code の報告" --source alteroid-report --rate-per-minute 10   # 外の AI が MCP（POST /mcp）で不具合を報告する鍵。10 回/分に絞る',
    'alteroid integration create --name "CI" --source ci.main --json     # 値は標準出力の JSON（value）。警告は標準エラー。値をログに残さない',
    'alteroid integration list                                             # 状態・最終使用を見る',
  ),
  accessTokenCreate: examples(
    'alteroid access-token create --name "別環境のクローン"                       # read・30 日（既定）',
    'alteroid access-token create --name "別環境のクローン" --kind full --expires 90d',
    'alteroid access-token create --name "CI" --expires never                   # 無期限は never と明示したときだけ',
    'alteroid access-token create --name "CI" --account <id>                    # 実行環境の持ち主の資格で発行するときは --account が要る',
    'alteroid access-token create --name "CI" --json                            # 値は標準出力の JSON（value）。警告は標準エラー。値をログに残さない',
    'alteroid access-token list                                                 # 状態・最終使用を見る',
    'alteroid access-token revoke <id>                                          # 確認してから失効（--yes で省く）',
  ),
  tokenTry: examples(
    'alteroid token list                                    # id を確かめる',
    'alteroid token try <id>                                # いま試す。冷却中の鍵が通れば冷却を解く',
  ),
  tokenPolicy: examples(
    'alteroid token policy                                  # いまの設定を見る',
    'alteroid token policy free_exhausted                   # 無料枠が尽きたら回す',
    'alteroid token policy off --cooldown-ms 18000000       # 回さない。冷却の既定は5時間',
    'alteroid token policy --distribution balanced          # 同じコンテナには同じ鍵、混んだら空いている鍵へ',
  ),
} as const;
