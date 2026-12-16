import { stdout } from './terminal-out.js';

import {
  describeVacuumFullOutcome,
  VACUUM_FULL_TABLES,
  type VacuumFullTable,
} from '@alteroid/core';

import { createClient } from './client.js';
import { describeFailedResponse } from './format.js';
import { resolveTarget } from './target.js';

export interface DbVacuumFullOptions {
  availableGb?: string;
  tables?: string;
  status?: boolean;
  cancel?: boolean;
}

// 10^9 バイトを 1 GB とする（Railway の画面は 10 進）。1024 進で数えると、画面の値より多い空きを見込んで打ってしまう
const BYTES_PER_GB = 1e9;

export function parseAvailableGb(raw: string): number {
  const gb = Number(raw);
  const bytes = Math.floor(gb * BYTES_PER_GB);
  if (raw.trim() === '' || !Number.isFinite(gb) || !Number.isSafeInteger(bytes) || bytes < 1) {
    throw new Error(
      `--available-gb は 0 より大きい数（GB）で指定してください（受け取った値: ${raw}）。` +
        'ボリュームの空き容量は Railway の volume の画面で見られます。',
    );
  }
  return bytes;
}

export function parseVacuumFullTables(raw: string): VacuumFullTable[] {
  const names = raw
    .split(',')
    .map((name) => name.trim())
    .filter((name) => name !== '');
  const allowed: readonly string[] = VACUUM_FULL_TABLES;
  const unknown = names.filter((name) => !allowed.includes(name));
  if (names.length === 0 || unknown.length > 0) {
    throw new Error(
      `--tables は ${VACUUM_FULL_TABLES.join('・')} からカンマ区切りで選んでください` +
        (unknown.length === 0 ? '' : `（許可していない表: ${unknown.join(', ')}）`) +
        '。',
    );
  }
  return VACUUM_FULL_TABLES.filter((table) => names.includes(table));
}

// 空き容量を口で必ず要求する: 空き不明のまま印を立てると、打つ側が表の大きさと比べられない
export async function dbVacuumFullCommand(options: DbVacuumFullOptions): Promise<void> {
  const modes = [
    options.availableGb !== undefined,
    options.status === true,
    options.cancel === true,
  ].filter(Boolean).length;
  if (modes !== 1) {
    throw new Error(
      '--available-gb <GB>（次の起動で縮める印を立てる）・--status（印と最後の結果を見る）・' +
        '--cancel（印を下ろす）のうち、ちょうど1つを指定してください。',
    );
  }
  if (options.tables !== undefined && options.availableGb === undefined) {
    throw new Error(
      '--tables は --available-gb と一緒に指定してください（印を立てるときの対象）。',
    );
  }
  // デーモンを叩く前に形を検査する（印を立てない失敗を、ネットワークの前に返す）
  const request =
    options.availableGb === undefined
      ? undefined
      : {
          availableBytes: parseAvailableGb(options.availableGb),
          ...(options.tables === undefined
            ? {}
            : { tables: parseVacuumFullTables(options.tables) }),
        };

  const target = await resolveTarget();
  // 未ログインで何もせず 0 で返さない: 「印を立てた」と誤読されるため
  if (target.note !== null) throw new Error(target.note);
  const client = createClient(target.baseUrl, target.headers);
  const route = client.maintenance['vacuum-full'];

  if (request !== undefined) {
    const response = await route.$post({ json: request });
    if (!response.ok) {
      throw new Error(
        await describeFailedResponse(
          `VACUUM FULL の印を立てられませんでした（HTTP ${String(response.status)}）`,
          response,
          target,
        ),
      );
    }
    const { mark } = await response.json();
    stdout.write(
      `次の起動の途中で VACUUM FULL を1回打つ印を立てました。\n` +
        `  表: ${mark.tables.join(', ')}\n` +
        `  入れた空き容量: ${(mark.availableBytes / BYTES_PER_GB).toFixed(2)} GB（表ごとに、今の大きさがこれ以下のときだけ打ち、足りない表は飛ばします）\n` +
        '  いまは打ちません。デーモンを再起動（デプロイ）すると、受け付けを始める前に打たれます。\n' +
        '  打っている間、その表は読み書きとも止まります。印は打つ前に下りるので、繰り返しません。\n' +
        '  やめるには --cancel、結果は --status で見られます。\n',
    );
    return;
  }

  if (options.cancel === true) {
    const response = await route.$delete();
    if (!response.ok) {
      throw new Error(
        await describeFailedResponse(
          `VACUUM FULL の印を下ろせませんでした（HTTP ${String(response.status)}）`,
          response,
          target,
        ),
      );
    }
    const { cancelled } = await response.json();
    stdout.write(
      cancelled ? 'VACUUM FULL の印を下ろしました。\n' : '下ろす印は立っていませんでした。\n',
    );
    return;
  }

  const response = await route.$get();
  if (!response.ok) {
    throw new Error(
      await describeFailedResponse(
        `VACUUM FULL の状態を読めませんでした（HTTP ${String(response.status)}）`,
        response,
        target,
      ),
    );
  }
  const { mark, lastResult } = await response.json();
  stdout.write(
    mark === null
      ? '次の起動で打つ印: 立っていません\n'
      : `次の起動で打つ印: 立っています（表: ${mark.tables.join(', ')}、入れた空き ${(mark.availableBytes / BYTES_PER_GB).toFixed(2)} GB、` +
          `${mark.requestedBy}、${mark.requestedAt}）\n`,
  );
  if (lastResult === null) {
    stdout.write('最後に打った結果: まだ打っていません\n');
    return;
  }
  stdout.write(`最後に打った結果（${lastResult.at}）:\n`);
  for (const outcome of lastResult.outcomes) {
    stdout.write(`  ${describeVacuumFullOutcome(outcome)}\n`);
  }
}
