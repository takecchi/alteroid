import { useState } from 'react';

import { useAction } from '~/lib/use-action';
import {
  Badge,
  Button,
  Card,
  CardHeader,
  ErrorNote,
  Input,
  Select,
  Spinner,
  WarnNote,
} from '@alteroid/ui';
import {
  useModelCandidates,
  useModelSettings,
  useResetModelSetting,
  useSetModelSetting,
} from '@alteroid/swr';
import { formatDateTime, redactError } from '@alteroid/logic';
import type {
  ModelCandidatesState,
  ModelSettingRefused,
  ModelSettingsLayer,
  ModelSettingsPeers,
  ModelSettingsState,
  ModelVerification,
} from '@alteroid/logic';

const SMALL_NOTE = 'text-[11px] text-muted-foreground';

const LAYER_LABELS: Record<string, string> = {
  clone: 'クローン',
  manager: 'マネージャー',
  worker: '作業者',
};

const EFFECTIVE_SOURCE_LABELS: Record<string, string> = {
  setting: 'この画面・CLI での指定',
  env: '環境変数の既定',
  builtin: '組み込みの既定',
  runner_env: 'runner の環境変数',
};

const ENV_SOURCE_LABELS: Record<string, string> = {
  env: '環境変数',
  builtin: '組み込み',
};

// 確認の結果は文言を API から借りる: 画面で言い換えると、CLI・API と言うことが食い違うため。ここは札の色と見出しだけを持つ
const VERIFICATION_TITLES: Record<
  ModelVerification['result'],
  { label: string; tone: 'ok' | 'warn' | 'danger' | 'neutral' }
> = {
  ok: { label: '確認できた', tone: 'ok' },
  not_found: { label: '見つからない・使えない', tone: 'danger' },
  limited: { label: '枠が無い', tone: 'warn' },
  unverified: { label: '試せなかった', tone: 'warn' },
  unchanged: { label: '変更なし', tone: 'neutral' },
};

// 知らない結果にも倒れ先を持つ: API が先に新しい値を返しても、画面が落ちず値をそのまま見せるため
function VerificationBadge({ result }: { result: string }) {
  const known = (VERIFICATION_TITLES as Record<string, (typeof VERIFICATION_TITLES)['ok']>)[result];
  return <Badge tone={known?.tone ?? 'neutral'}>{known?.label ?? result}</Badge>;
}

type Outcome =
  | { kind: 'saved'; verification: ModelVerification; warning: string | undefined }
  | { kind: 'refused'; model: string; refused: ModelSettingRefused }
  | { kind: 'reset' };

// 取れない値を作らない: effective.model が無いときは理由（note）だけを出し、既定の名前を推測で書かない
function EffectiveLine({ layer }: { layer: ModelSettingsLayer }) {
  const { effective } = layer;
  if (effective.model === undefined) {
    return (
      <p className={`mt-0.5 ${SMALL_NOTE} break-words`}>
        いま使われるモデル: 分からない
        {effective.note === undefined ? '' : `（${effective.note}）`}
      </p>
    );
  }
  return (
    <>
      <p className="mt-0.5 font-mono text-[11px] break-all text-muted-foreground">
        いま使われるモデル: {effective.model}（
        {EFFECTIVE_SOURCE_LABELS[effective.source] ?? effective.source}）
      </p>
      {effective.openSessionModel === undefined ? null : (
        <p className="mt-0.5 font-mono text-[11px] break-all text-muted-foreground">
          走っているセッション: {effective.openSessionModel}
        </p>
      )}
      {effective.note === undefined ? null : (
        <p className={`mt-0.5 ${SMALL_NOTE} break-words`}>{effective.note}</p>
      )}
    </>
  );
}

function EnvDefaultLine({ layer }: { layer: ModelSettingsLayer }) {
  const { envDefault } = layer;
  const reported = envDefault.reported ?? [];
  return (
    <>
      <p className="mt-0.5 font-mono text-[11px] break-all text-muted-foreground">
        環境変数の既定: {envDefault.envKey}
        {envDefault.model === undefined
          ? ' = 取れない'
          : ` = ${envDefault.model}${
              envDefault.source === undefined
                ? ''
                : `（${ENV_SOURCE_LABELS[envDefault.source] ?? envDefault.source}）`
            }`}
      </p>
      {reported.map((entry) => (
        <p
          key={`${entry.runnerId}-${entry.label}`}
          className="mt-0.5 font-mono text-[11px] break-all text-muted-foreground"
        >
          runner {entry.runnerId}（{entry.label}）の名乗り: {entry.model}
        </p>
      ))}
      {envDefault.note === undefined ? null : (
        <p className={`mt-0.5 ${SMALL_NOTE} break-words`}>{envDefault.note}</p>
      )}
    </>
  );
}

function OutcomeView({
  outcome,
  busy,
  onForce,
}: {
  outcome: Outcome;
  busy: boolean;
  onForce: (model: string) => void;
}) {
  if (outcome.kind === 'reset') {
    return <p className="mt-2 text-[11px] text-ok">指定を外した。環境変数の既定に戻る。</p>;
  }
  if (outcome.kind === 'saved') {
    const { verification } = outcome;
    return (
      <div className="mt-2 flex flex-col gap-1">
        <div className="flex flex-wrap items-center gap-1.5">
          <Badge tone="ok">保存した</Badge>
          <VerificationBadge result={verification.result} />
        </div>
        <p className="text-[11px] break-words text-muted-foreground">
          {redactError(verification.message)}
        </p>
        {verification.reason === undefined ? null : (
          <p className="text-[11px] break-words text-muted-foreground">
            {redactError(verification.reason)}
          </p>
        )}
        {outcome.warning === undefined ? null : (
          <p className="text-[11px] break-words text-warn">{redactError(outcome.warning)}</p>
        )}
      </div>
    );
  }
  const { refused, model } = outcome;
  return (
    <div className="mt-2 flex flex-col gap-1" role="alert">
      <div className="flex flex-wrap items-center gap-1.5">
        {/* 保存されなかったことを札の先頭で言う: 確認の結果の色だけだと、保存されたかが読み取れないため */}
        <Badge tone="danger">保存していない</Badge>
        <VerificationBadge result={refused.verification.result} />
        <span className="font-mono text-[11px] break-all text-muted-foreground">{model}</span>
      </div>
      <p className="text-[11px] break-words text-destructive">{redactError(refused.error)}</p>
      <p className="text-[11px] break-words text-muted-foreground">
        {redactError(refused.verification.message)}
      </p>
      {refused.verification.reason === undefined ? null : (
        <p className="text-[11px] break-words text-muted-foreground">
          {redactError(refused.verification.reason)}
        </p>
      )}
      {refused.forceable ? (
        <div className="flex flex-wrap items-center gap-2">
          <Button
            size="sm"
            variant="ghost"
            disabled={busy}
            aria-label={`${model} を確かめずに保存する`}
            onClick={() => onForce(model)}
          >
            確かめずに保存する
          </Button>
          <span className={SMALL_NOTE}>確認が通っていないまま、指定として残す。</span>
        </div>
      ) : (
        <p className="text-[11px] text-destructive">
          確かめずに保存することもできない（存在しない・使えないモデルは、強制しても保存しない）。
        </p>
      )}
    </div>
  );
}

type Listed = Extract<ModelCandidatesState, { state: 'ok' }>;
type Candidate = Listed['models'][number];
type Missing = Listed['unavailableSources'][number];

const SOURCE_LABELS: Record<string, string> = {
  sdk: 'SDK',
  models_api: 'Models API',
  usage_ledger: '利用の台帳（いま使えるとは限らない）',
  builtin: '組み込みの一覧（alteroid が持つ。使えるかは保存時に確かめる）',
};

type Candidates =
  | { kind: 'loading' }
  | { kind: 'ok'; models: Candidate[]; missing: Missing[] }
  | { kind: 'unavailable'; reason: string };

// 値を作らない: 知らない形の応答（版のずれ）も「候補なし」にせず、取れなかったに倒して手入力を残す
function candidatesOf(data: ModelCandidatesState | undefined, error: unknown): Candidates {
  if (data?.state === 'ok') {
    return { kind: 'ok', models: data.models, missing: data.unavailableSources };
  }
  if (data?.state === 'unavailable') {
    return { kind: 'unavailable', reason: redactError(data.reason) };
  }
  if (data !== undefined) return { kind: 'unavailable', reason: '応答の形が読めない' };
  if (error === undefined) return { kind: 'loading' };
  const text = error instanceof Error ? error.message : String(error);
  return { kind: 'unavailable', reason: redactError(text) };
}

const UNSET = '';
// モデルの指定に空白は使えない（API が断る）ので、空白を含む値は本物の id と衝突しない
const MANUAL = ' manual';
const UNREADABLE = ' unreadable';

function candidateLabel(candidate: Candidate): string {
  const resolved =
    candidate.resolvedModel === undefined ? '' : `（いまは ${candidate.resolvedModel}）`;
  const name = candidate.displayName === undefined ? '' : ` — ${candidate.displayName}`;
  const past = candidate.sources.every((source) => source === 'usage_ledger')
    ? '（利用の台帳から）'
    : '';
  return `${candidate.id}${resolved}${name}${past}`;
}

function ModelSelect({
  label,
  value,
  current,
  candidates,
  onChange,
}: {
  label: string;
  value: string;
  current: string;
  candidates: Candidates;
  onChange: (value: string) => void;
}) {
  const models = candidates.kind === 'ok' ? candidates.models : [];
  const currentIsListed =
    current === UNSET || current === UNREADABLE || models.some((one) => one.id === current);
  const chosen = models.find((one) => one.id === value);
  return (
    <div className="min-w-0 flex-1">
      <Select
        className="font-mono text-xs"
        aria-label={`${label}のモデルを選ぶ`}
        value={value}
        disabled={candidates.kind === 'loading'}
        onChange={(event) => onChange(event.target.value)}
      >
        {current === UNREADABLE ? (
          <option value={UNREADABLE}>（いまの指定は読めない）</option>
        ) : null}
        <option value={UNSET}>未設定（環境変数の既定に戻す）</option>
        {currentIsListed ? null : (
          <option value={current}>
            {current}
            {candidates.kind === 'ok' ? '（いまの指定。一覧に無い）' : ''}
          </option>
        )}
        {models.map((candidate) => (
          <option key={candidate.id} value={candidate.id}>
            {candidateLabel(candidate)}
          </option>
        ))}
        <option value={MANUAL}>一覧に無い id を手で入力する…</option>
      </Select>
      {chosen === undefined ? null : (
        <p className={`mt-0.5 ${SMALL_NOTE} break-words`}>
          {chosen.description === undefined ? '' : `${chosen.description} / `}
          出所: {chosen.sources.map((source) => SOURCE_LABELS[source] ?? source).join('・')}
        </p>
      )}
    </div>
  );
}

function LayerRow({
  layer,
  unreadable,
  candidates,
}: {
  layer: ModelSettingsLayer;
  unreadable: boolean;
  candidates: Candidates;
}) {
  const setModel = useSetModelSetting();
  const resetModel = useResetModelSetting();
  const [draft, setDraft] = useState('');
  // undefined は「選び直していない」: いまの指定に付いていくので、CLI など外で変わっても古い値を見せない
  const [choice, setChoice] = useState<string | undefined>(undefined);
  const [outcome, setOutcome] = useState<Outcome | undefined>(undefined);
  const { busy, failure, run } = useAction();
  const label = LAYER_LABELS[layer.layer] ?? layer.layer;
  const { setting } = layer;

  const save = (model: string, force: boolean) =>
    run(async () => {
      const result = await setModel(layer.layer, model, force);
      if (result.refused !== undefined) {
        setOutcome({ kind: 'refused', model, refused: result.refused });
        return;
      }
      setOutcome({
        kind: 'saved',
        verification: result.saved.verification,
        warning: result.saved.warning,
      });
      setDraft('');
      setChoice(undefined);
    });

  const reset = () =>
    run(async () => {
      await resetModel(layer.layer);
      setOutcome({ kind: 'reset' });
      setChoice(undefined);
    });

  const current = unreadable ? UNREADABLE : (setting?.model ?? UNSET);
  const selected = choice ?? current;
  const selectable = candidates.kind !== 'unavailable';
  const manual = !selectable || selected === MANUAL;
  const trimmed = draft.trim();
  const unchanged = manual ? trimmed === '' : selected === current;
  return (
    <li className="border-b border-border px-4 py-3 last:border-b-0" aria-label={label}>
      <div className="flex flex-wrap items-center gap-2">
        <p className="text-sm">{label}</p>
        <span className="font-mono text-[11px] text-muted-foreground">{layer.layer}</span>
      </div>
      {unreadable ? (
        // 値を作らない: 保存が読めないとき「未設定」と書くと、指定があるのに無いと読まれるため
        <p className="mt-1 text-[11px] break-words text-warn">
          この層の指定は読めなかった（未設定とは言えない）
        </p>
      ) : setting === null || setting === undefined ? (
        <p className="mt-1 font-mono text-xs break-all">
          未設定 —{' '}
          {layer.envDefault.model === undefined && layer.envDefault.inheritsManager === true
            ? '指定なし（マネージャーのモデルを継ぐ）'
            : `環境変数の既定 ${layer.envDefault.model ?? '（取れない）'}`}
        </p>
      ) : (
        <div className="mt-1">
          <p className="font-mono text-xs break-all">
            指定: <strong>{setting.model}</strong>
          </p>
          <p className="mt-0.5 font-mono text-[11px] break-all text-muted-foreground">
            最後に変えた: {formatDateTime(setting.updatedAt)} / {setting.updatedBy}
          </p>
        </div>
      )}
      <EnvDefaultLine layer={layer} />
      <EffectiveLine layer={layer} />
      <form
        className="mt-2 flex flex-wrap items-center gap-1.5"
        onSubmit={(event) => {
          event.preventDefault();
          if (busy || unchanged) return;
          if (manual) void save(trimmed, false);
          else if (selected === UNSET) void reset();
          else void save(selected, false);
        }}
      >
        {selectable ? (
          <ModelSelect
            label={label}
            value={selected}
            current={current}
            candidates={candidates}
            onChange={setChoice}
          />
        ) : null}
        {manual ? (
          <Input
            className="min-w-0 flex-1 font-mono text-xs"
            value={draft}
            aria-label={`${label}のモデル`}
            placeholder="帯の名前（opus など）でも、版まで含むモデル id でも"
            onChange={(event) => setDraft(event.target.value)}
          />
        ) : null}
        <Button size="sm" type="submit" loading={busy} disabled={unchanged}>
          保存
        </Button>
        {selectable ? null : (
          <Button
            size="sm"
            variant="ghost"
            type="button"
            disabled={busy || current === UNSET}
            aria-label={`${label}の指定を外して既定へ戻す`}
            onClick={() => void reset()}
          >
            既定へ戻す
          </Button>
        )}
      </form>
      <ErrorNote error={failure} className="mt-2" />
      {outcome === undefined ? null : (
        <OutcomeView outcome={outcome} busy={busy} onForce={(model) => void save(model, true)} />
      )}
    </li>
  );
}

// 読み取り専用で並べる: peer の許可一覧は runner の環境変数の名乗りで、この画面から変える口は無いため
function PeersView({ peers }: { peers: ModelSettingsPeers }) {
  return (
    <div className="border-t border-border px-4 py-3">
      <div className="flex flex-wrap items-center gap-2">
        <p className="text-sm">peer の Codex（読み取り専用）</p>
        <Badge>ここでは変えられない</Badge>
      </div>
      <p className={`mt-0.5 ${SMALL_NOTE} break-words`}>{peers.note}</p>
      {peers.runners.length === 0 ? (
        <p className={`mt-1 ${SMALL_NOTE}`}>名乗っている実行環境は無い</p>
      ) : (
        <ul className="mt-1 flex flex-col gap-1">
          {peers.runners.map((runner) => (
            <li key={`${runner.runnerId}-${runner.label}`}>
              <p className="font-mono text-[11px] break-all text-muted-foreground">
                {runner.runnerId}（{runner.label}）
              </p>
              {runner.managerPeers.status === 'unknown' ? (
                <p className={SMALL_NOTE}>不明（名乗りを受けていない）</p>
              ) : (
                <>
                  {runner.managerPeers.peers.map((peer) => (
                    <p
                      key={peer.provider}
                      className="font-mono text-[11px] break-all text-muted-foreground"
                    >
                      {peer.provider === 'codex' ? 'Codex' : peer.provider}:{' '}
                      {peer.models === undefined || peer.models.length === 0
                        ? '（モデルの名指しは無い。peer の既定）'
                        : peer.models.join(', ')}
                    </p>
                  ))}
                  {(runner.managerPeers.closed ?? []).map((entry) => (
                    <p key={entry.provider} className={`${SMALL_NOTE} break-words`}>
                      {entry.provider === 'codex' ? 'Codex' : entry.provider} は閉じている:{' '}
                      {entry.reason}
                    </p>
                  ))}
                </>
              )}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

function isReadableState(data: ModelSettingsState): boolean {
  return Array.isArray(data.layers);
}

export function ModelSettingsCard() {
  const { data, error, isLoading } = useModelSettings();
  const listed = useModelCandidates();
  const candidates = candidatesOf(listed.data, listed.error);

  return (
    <Card>
      <CardHeader
        title="モデル"
        subtitle="層ごとに使うモデル。帯の名前（opus など）でも、版まで含むモデル id でも指定できる"
      />
      <ErrorNote error={error} className="m-4" />
      {isLoading ? (
        <Spinner />
      ) : data === undefined ? null : !isReadableState(data) ? (
        // 値を作らない: 形が読めない応答から「未設定」を描くと、指定の有無を取り違えるため
        <WarnNote small className="m-4">
          モデルの設定の応答が読めなかった（サーバと画面の版がずれている可能性）
        </WarnNote>
      ) : (
        <>
          {/* 効き始めは常に出す。文言は API が返したものをそのまま出す（画面で書き写さない） */}
          <p className="border-b border-border px-4 py-3 text-xs text-muted-foreground">
            {data.appliesFrom}
          </p>
          {data.settingsUnreadable === undefined ? null : (
            <WarnNote small className="m-4">
              保存された指定が読めなかった: {redactError(data.settingsUnreadable.reason)}
              。指定なしとは言えない（既定へ倒れた、とも言えない）。
            </WarnNote>
          )}
          {candidates.kind === 'unavailable' ? (
            <WarnNote small className="m-4">
              選べるモデルの一覧を取れなかった（候補が無いのではない）: {candidates.reason}
              。モデル id は手で入力できる。
            </WarnNote>
          ) : null}
          {candidates.kind === 'ok' && candidates.missing.length > 0 ? (
            <WarnNote small className="m-4">
              一覧の一部を取れなかった:{' '}
              {candidates.missing
                .map(({ source, reason }) => `${SOURCE_LABELS[source] ?? source}: ${reason}`)
                .map(redactError)
                .join(' / ')}
            </WarnNote>
          ) : null}
          <ul>
            {data.layers.map((layer) => (
              <LayerRow
                key={layer.layer}
                layer={layer}
                unreadable={data.settingsUnreadable !== undefined}
                candidates={candidates}
              />
            ))}
          </ul>
          <PeersView peers={data.peers} />
        </>
      )}
    </Card>
  );
}
