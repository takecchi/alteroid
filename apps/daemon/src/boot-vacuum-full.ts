import {
  describeVacuumFullResult,
  reasonOf,
  type Stores,
  type VacuumFullResult,
} from '@alteroid/core';

interface VacuumFullReporter {
  /** 日誌が使えるようになったら渡す。それより前に結果が来ていれば、渡したときに書く */
  attach(journal: Pick<Stores['journal'], 'append'>): void;
  note(result: VacuumFullResult): void;
}

/**
 * 起動の途中で打った VACUUM FULL の結果を、標準出力と日誌の両方に残す（`createDeferredIndexesReporter` と同じ作法）。
 * 結果が出るのは日誌が使えるようになる前（ストアを作る途中）なので、渡すまで預かる。
 * `decision` で書く: 1度きりの人間の操作の結果で、日誌の保持の対象（自己診断の `external_event`）に混ぜない。
 */
export function createVacuumFullReporter(
  writeLine: (text: string) => void = (text) => {
    process.stdout.write(text);
  },
  writeError: (text: string) => void = (text) => {
    process.stderr.write(text);
  },
): VacuumFullReporter {
  let journal: Pick<Stores['journal'], 'append'> | undefined;
  let pending: VacuumFullResult | undefined;
  const write = (target: Pick<Stores['journal'], 'append'>, result: VacuumFullResult) => {
    void target
      .append({
        type: 'decision',
        decision: '人間が立てた印に従って、起動の途中で VACUUM FULL を打った',
        grounds: describeVacuumFullResult(result),
      })
      .catch((error: unknown) => {
        writeError(`alteroidd: VACUUM FULL の結果を日誌へ残せませんでした: ${reasonOf(error)}\n`);
      });
  };
  return {
    attach(target) {
      journal = target;
      if (pending !== undefined) {
        const result = pending;
        pending = undefined;
        write(target, result);
      }
    },
    note(result) {
      writeLine(`alteroidd: ${describeVacuumFullResult(result)}\n`);
      if (journal === undefined) {
        pending = result;
        return;
      }
      write(journal, result);
    },
  };
}
