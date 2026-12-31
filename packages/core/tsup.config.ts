import { defineConfig } from 'tsup';

export default defineConfig({
  // ブラウザが読む軽い口を別 entry に分ける: core 本体から値を import するとサーバ専用のドメイン層ごとブラウザバンドルへ入るため
  // clone-tool-relay-child.ts を package.json の exports に載せない: 外から import される口ではなく、runner.ts が絶対パスで spawn する実行専用の成果物のため
  entry: [
    'src/index.ts',
    'src/cli-light.ts',
    'src/usage-format.ts',
    'src/revision-format.ts',
    'src/journal-search.ts',
    'src/clone-tool-relay-child.ts',
    'src/permission-rule.ts',
    'src/permission-staleness.ts',
    'src/answered-via.ts',
    'src/report-problem.ts',
    'src/approval-state.ts',
    'src/permission-grant-consent.ts',
    'src/trace-action.ts',
    'src/mask-url.ts',
    'src/excerpt.ts',
    'src/workspace-reset.ts',
    'src/attachment-wording.ts',
    'src/attachment-usage-keys.ts',
    'src/redact.ts',
    'src/plugin-source-input.ts',
    'src/manager-activity.ts',
    'src/manager-refusal-format.ts',
    'src/cgroup-events-format.ts',
    'src/system-error-format.ts',
    'src/exit-cause-format.ts',
    'src/unpushed-work-observation-format.ts',
    'src/journal-diagnostics-format.ts',
    'src/journal-retention-format.ts',
    'src/approval-questions-format.ts',
    'src/denial-format.ts',
    'src/memory-freshness-format.ts',
    'src/github-ci-format.ts',
    'src/token-cooldown-ms.ts',
    'src/mcp-servers-schema.ts',
    // 契約の歯（`verify*Contract`）。試験だけが呼ぶので、本番の入口 index.ts から外してここに置く
    'src/contracts.ts',
    // 副作用だけの小さな入口（`UV_THREADPOOL_SIZE` を置く）。デーモンと runner が最初の import にする。何も import しない: 先に評価させるため（#4890）
    'src/threadpool-size.ts',
  ],
  format: ['esm'],
  dts: true,
  clean: true,
  sourcemap: true,
  // escape を止める: esbuild は既定で非 ASCII を `\uXXXX` へ escape し、dist を生のバイト列で照合する検査が「届いていない」と誤判定するため
  esbuildOptions(options) {
    options.charset = 'utf8';
  },
});
