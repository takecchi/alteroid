import { stderr, stdout } from './terminal-out.js';

import { describeJournalRetentionLines } from '@alteroid/core';

import { createClient } from './client.js';
import { describeFailedResponse } from './format.js';
import { resolveTarget } from './target.js';

export interface JournalRetentionOptions {
  // 整形せず、デーモンの応答をそのまま JSON で標準出力へ出す（機械が読む口）
  json?: boolean;
}

// 読むだけ。値を変える口・手で走らせる口は HTTP にも無いので、ここにも作らない（環境変数だけで変える）
export async function journalRetentionCommand(options: JournalRetentionOptions): Promise<void> {
  const target = await resolveTarget();
  if (target.note !== null) {
    // `--json` の案内を標準出力へ出さない: `| jq` へ渡せなくなるため
    if (options.json === true) stderr.write(`${target.note}\n`);
    else stdout.write(`${target.note}\n`);
    return;
  }
  const client = createClient(target.baseUrl, target.headers);
  const response = await client.journal.retention.$get();
  if (!response.ok) {
    throw new Error(
      await describeFailedResponse(
        `日誌の保持期間を読めませんでした（HTTP ${String(response.status)}）`,
        response,
        target,
      ),
    );
  }
  const readout = await response.json();
  if (options.json === true) {
    // `writeRaw`: 端末向けの掃除は JSON の中身を変えるため（`usage --json` と同じ）
    stdout.writeRaw(`${JSON.stringify(readout)}\n`);
    return;
  }
  stdout.write(`${describeJournalRetentionLines(readout).join('\n')}\n`);
}
