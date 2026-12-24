import type { AgentPreToolDecision, AgentPreToolRecord } from './agent-hooks.js';
import { inspectBashEnvDump, resolveEffectiveBashEnvGuard } from './bash-env-guard.js';
import { reasonOf } from './dropped-record.js';

/**
 * `RunnerSession` が口として渡すもの。5 本。
 * 値で渡すのは作った後に変わらない欄（`env`。`RunnerSession` では `readonly`）だけで、呼び出しのたびに読む `profileEnv` は関数のまま渡す。
 * 関数の口は async の皮で包まずに渡す（このブロックは同期で、`await` を足すと決定が返る周回と `note` が送られる周回が動くため）。
 */
interface RunnerBashGuardPorts {
  /** `RunnerSession#env`（環境変数の門の入り切りを読む。`ALTEROID_BASH_ENV_GUARD`）。 */
  env: NodeJS.ProcessEnv;
  /** `RunnerSession#profileEnv`（呼び出しのたびに読む。プロファイルに置いた値を次の呼び出しから効かせるため）。同期。 */
  profileEnv: () => Record<string, string>;
  /** `actorOf(RunnerSession#id, record)`（note の呼び手の名札）。同期。 */
  actorOf: (record: AgentPreToolRecord) => string;
  /** `RunnerSession#note`（担当の note を出す）。同期。 */
  note: (text: string) => void;
  /** `RunnerSession#tryObservation`（観測の副作用が投げても判定を止めない。握った失敗は標準エラーへ 1 行残す）。同期。 */
  tryObservation: (label: string, fn: () => void) => void;
}

/**
 * `decide` の結果。
 * - `none` — 何も起きない（`Bash` 以外・`command` が文字列でない・弾かない形）。呼び元は続ける
 * - `decided` — ここで返す決定（`deny`、または判定が例外のときの `ask`）。呼び元はそのまま返す（1回だけの許可を見ない）
 */
export type RunnerBashGuardOutcome =
  | { readonly kind: 'none' }
  | {
      readonly kind: 'decided';
      readonly decision: Extract<AgentPreToolDecision, { kind: 'deny' | 'ask' }>;
    };

/**
 * `RunnerSession#onPreToolUse` の `Bash` ブロック（環境変数の値を出す形を deny する。判定の例外は確認へ倒す）を受け持つ側。
 *
 * 経緯（#7035）: かつてはここに release-prod の確認・形の歯・待ちの歯も在り、`ALTEROID_BASH_GUARD`（off / ask / deny）で掛け方を選べた。
 * マネージャーを人間が使う Claude Code に寄せるため、それらは外した（release-prod の確認は settings の `permissions.ask` へ移した。`RELEASE_PROD_ASK_RULES`）。
 * 環境変数の門だけが残る。値が会話の記録へ平文で残る穴で、運用の好みではないため。伏せ字が本番で効くと確かめてから、別に外す。
 * 自前の欄は無い。`decide` は同期のまま保つ（`await` を足すと、呼び元の決定が返る周回と `note` が送られる周回が動く）。
 */
export class RunnerBashGuard {
  readonly #env: RunnerBashGuardPorts['env'];
  readonly #profileEnv: RunnerBashGuardPorts['profileEnv'];
  readonly #actorOf: RunnerBashGuardPorts['actorOf'];
  readonly #note: RunnerBashGuardPorts['note'];
  readonly #tryObservation: RunnerBashGuardPorts['tryObservation'];

  constructor(ports: RunnerBashGuardPorts) {
    this.#env = ports.env;
    this.#profileEnv = ports.profileEnv;
    this.#actorOf = ports.actorOf;
    this.#note = ports.note;
    this.#tryObservation = ports.tryObservation;
  }

  // `Bash` 以外を弾かない: 他のツールまで巻き込むと「何でも弾きうる門」になり、確認が要る行為の一覧を作ることに近づくため
  // `decision: 'block'`（セッション全体を止める口）を使わない: この呼び出し1件だけを拒否する
  // `escalate` を立てない: 作業者が動けなくなったような危険の通知ではなく、ツール呼び出し1件が拒否に置き換わっただけの経過のため
  // 判定の周りの例外で deny を消さない: フックが例外で終わると CLI は「ブロックしない」として通常の許可の流れへ戻し、ガードが素通りになるため（観測の副作用は失敗しても判定を止めず、判定そのものが投げたら確認へ倒す）
  decide(record: AgentPreToolRecord): RunnerBashGuardOutcome {
    if (record.toolName !== 'Bash') return { kind: 'none' };
    const toolInput = record.toolInput as { command?: unknown } | null | undefined;
    const command = toolInput?.command;
    if (typeof command !== 'string') return { kind: 'none' };
    // 判定だけを try に入れる（note と名札はその外）: 値を出す形を見つけた後の失敗を「確認」へ弱めず、deny のまま返すため
    let envDump: ReturnType<typeof inspectBashEnvDump>;
    try {
      // `ALTEROID_BASH_ENV_GUARD` で入り切りする（プロファイルの値を優先。不正な値はここで投げ、下の catch が確認に倒す）。
      // 確認に上げてクローンが開けても、値は出力ごと会話の記録へ書かれるため、`ask` でなく deny にする
      envDump =
        resolveEffectiveBashEnvGuard(this.#env, this.#profileEnv()) === 'on'
          ? inspectBashEnvDump(command)
          : { blocked: false };
    } catch (error) {
      // 判定できなかった呼び出しを素通しにしない: 倒れる先は確認で、上がらずに止めて誰も開けられない形にしない
      const message = reasonOf(error);
      return {
        kind: 'decided',
        decision: {
          kind: 'ask',
          reason: `Bash のガードの判定が例外で終わったので、安全側で確認に上げた（${message}）。形を変えずに打ち直さず、依頼者へ報告すること。`,
        },
      };
    }
    if (!envDump.blocked) return { kind: 'none' };
    const actor = this.#actorOf(record);
    this.#tryObservation('ガードの note の送り出し', () => {
      this.#note(`Bash の呼び出しを弾いた（${actor}・形=${envDump.form}）。${envDump.reason}`);
    });
    return { kind: 'decided', decision: { kind: 'deny', reason: envDump.reason } };
  }
}
