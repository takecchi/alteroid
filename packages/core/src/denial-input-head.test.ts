import { describe, expect, it } from 'vitest';

import {
  buildDenialInputHead,
  DENIAL_INPUT_HEAD_LIMIT,
  matchInputOf,
  redactCredentialRulesNamed,
  redactErrorText,
  redactSecretsInBody,
  redactSecretsInText,
  secretPatternsInBody,
} from './denial-input-head.js';
import { expectNotSuperlinear } from './time-growth.test-support.js';

const DUMMY_GHP_TOKEN = `ghp_${'1234567890abcdef1234567890abcdef1234'}`;

describe('buildDenialInputHead / 入力を1行にする（command 優先・JSON へのフォールバック）', () => {
  it('command 欄が文字列ならそれを使う', () => {
    expect(buildDenialInputHead({ command: 'git status' }, undefined)).toBe('git status');
  });

  it('command 欄が無ければ JSON.stringify した1行にする（Edit 等）', () => {
    const head = buildDenialInputHead(
      { file_path: 'a.ts', old_string: 'x', new_string: 'y' },
      undefined,
    );
    expect(head).toBe('{"file_path":"a.ts","old_string":"x","new_string":"y"}');
  });

  it('入力が素の文字列でもそのまま使う', () => {
    expect(buildDenialInputHead('plain text input', undefined)).toBe('plain text input');
  });

  it('入力そのものが無い（undefined）→ undefined を返す', () => {
    expect(buildDenialInputHead(undefined, undefined)).toBe(undefined);
  });

  it('循環参照など JSON.stringify が例外を投げる形 → undefined を返す（測れなかった扱い）', () => {
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    expect(buildDenialInputHead(circular, undefined)).toBe(undefined);
  });

  it('空のコマンドは「無い」ではなく空文字として返す', () => {
    expect(buildDenialInputHead({ command: '' }, undefined)).toBe('');
  });
});

describe('buildDenialInputHead / 既知のトークンの形を伏せる', () => {
  it('GitHub のトークン（ghp_ + 36文字のダミー）を伏せる', () => {
    const head = buildDenialInputHead(
      { command: `curl -H "Authorization: token ${DUMMY_GHP_TOKEN}" https://api.github.com` },
      undefined,
    );
    expect(head).not.toContain(DUMMY_GHP_TOKEN);
    expect(head).not.toContain('1234567890abcdef');
    expect(head).toContain('[REDACTED]');
  });

  it('github_pat_ 形式も伏せる', () => {
    const token = `github_pat_${'A1b2C3d4E5f6G7h8I9j0'.repeat(2)}`;
    const head = buildDenialInputHead({ command: `gh api -H "auth: ${token}"` }, undefined);
    expect(head).not.toContain(token);
    expect(head).toContain('[REDACTED]');
  });

  it('Anthropic の API 鍵の形（sk-ant-）を伏せる', () => {
    const token = `sk-ant-${'ab12cd34ef56'}`;
    const head = buildDenialInputHead({ command: `export KEY=${token}` }, undefined);
    expect(head).not.toContain('ab12cd34ef56');
    expect(head).toContain('[REDACTED]');
  });

  it('AWS のアクセスキー id（AKIA + 16桁）を伏せる', () => {
    const token = 'AKIAABCDEFGHIJKLMNOP';
    const head = buildDenialInputHead({ command: `aws configure set key ${token}` }, undefined);
    expect(head).not.toContain(token);
    expect(head).toContain('[REDACTED]');
  });

  it('Bearer トークンを伏せる', () => {
    const head = buildDenialInputHead(
      { command: 'curl -H "Authorization: Bearer abcdefghijklmnop0123456789"' },
      undefined,
    );
    expect(head).not.toContain('abcdefghijklmnop0123456789');
    expect(head).toContain('Bearer [REDACTED]');
  });

  it('git の SHA（40桁 hex）を伏せる（取りこぼしより誤伏せを選ぶ）', () => {
    const sha = '0123456789abcdef0123456789abcdef01234567'.slice(0, 40);
    const head = buildDenialInputHead({ command: `git show ${sha}` }, undefined);
    expect(head).not.toContain(sha);
    expect(head).toContain('[REDACTED]');
  });

  it('英数字混在24文字以上の塊は、既知の接頭辞が無くても伏せる', () => {
    const blob = 'aB3dE6fG9hJ2kL5mN8pQ1rS4t';
    const head = buildDenialInputHead({ command: `curl --data ${blob}` }, undefined);
    expect(head).not.toContain(blob);
    expect(head).toContain('[REDACTED]');
  });

  it('数字だけ・英字だけの短い塊は伏せない（塞げていないと doc に書いたとおり）', () => {
    const head = buildDenialInputHead({ command: 'echo hunter2' }, undefined);
    expect(head).toBe('echo hunter2');
  });
});

describe('buildDenialInputHead / 代入の形（NAME=value・JSON の "NAME":"value"）', () => {
  it('FOO_TOKEN=... 代入の値を伏せ、NAME= は残す', () => {
    const head = buildDenialInputHead(
      { command: 'FOO_TOKEN=abcdef0123456789 some-command --flag' },
      undefined,
    );
    expect(head).toContain('FOO_TOKEN=[REDACTED]');
    expect(head).not.toContain('abcdef0123456789');
    expect(head).toContain('some-command --flag');
  });

  it('秘密らしくない名前の代入は伏せない', () => {
    const head = buildDenialInputHead({ command: 'COUNT=42 echo done' }, undefined);
    expect(head).toBe('COUNT=42 echo done');
  });

  it('JSON の "NAME":"value" 形（command 以外の欄経由）も伏せる', () => {
    const head = buildDenialInputHead(
      { env_dump: { MY_SECRET_TOKEN: 'abcdef0123456789zzzz' } },
      undefined,
    );
    expect(head).not.toContain('abcdef0123456789zzzz');
    expect(head).toContain('[REDACTED]');
  });
});

describe('buildDenialInputHead / 環境変数の値による伏せ字', () => {
  it('秘密らしい名前・8文字以上の env の値を伏せる', () => {
    const head = buildDenialInputHead(
      { command: 'echo my-actual-secret-value' },
      { MY_APP_TOKEN: 'my-actual-secret-value' },
    );
    expect(head).not.toContain('my-actual-secret-value');
    expect(head).toContain('[REDACTED]');
  });

  it('秘密らしい名前でも8文字未満の値は伏せない（`redactEnvSecrets` の事故を避けるための下限）', () => {
    const head = buildDenialInputHead({ command: 'echo shortval' }, { MY_APP_TOKEN: 'short' });
    expect(head).toBe('echo shortval');
  });

  it('秘密らしくない名前の env は、値が長くても伏せない', () => {
    const head = buildDenialInputHead(
      { command: 'echo some-long-benign-value' },
      { MY_APP_NAME: 'some-long-benign-value' },
    );
    expect(head).toBe('echo some-long-benign-value');
  });

  it('env が undefined でも例外を投げない', () => {
    expect(() => buildDenialInputHead({ command: 'echo x' }, undefined)).not.toThrow();
  });

  it('process.env を丸ごと渡していない前提で、短い一般的な値（LANG=C 相当）は伏せない', () => {
    const head = buildDenialInputHead({ command: 'echo C' }, { LANG: 'C' });
    expect(head).toBe('echo C');
  });
});

describe('buildDenialInputHead / 伏せてから切る（境界にトークンが跨る例）', () => {
  it('160字の境界にトークンが跨っていても、断片が漏れない', () => {
    // 末尾は空白にする: 直前が英字だと `ghp_` の手前に `\b` の境界が無く、伏せ字が一度も一致しないため
    const prefix = `${'a'.repeat(149)} `;
    const raw = `${prefix}${DUMMY_GHP_TOKEN}`;
    expect(prefix.length).toBe(150);
    expect(raw.length).toBeGreaterThan(DENIAL_INPUT_HEAD_LIMIT);

    const head = buildDenialInputHead({ command: raw }, undefined);

    expect(head).not.toContain('ghp_123456');
    expect(head).not.toContain('1234567890abcdef');
    expect(head).toContain('[REDACTED]');
    expect(head!.length).toBeLessThanOrEqual(DENIAL_INPUT_HEAD_LIMIT);
  });

  it('161字以上の、伏せ字を含まない入力は160字で切って印を付ける', () => {
    const raw = 'x'.repeat(200);
    const head = buildDenialInputHead({ command: raw }, undefined);
    expect(head).toBe(`${'x'.repeat(DENIAL_INPUT_HEAD_LIMIT)}…`);
  });

  it('絵文字が160字目をまたいでも孤立サロゲートを残さない', () => {
    const head = buildDenialInputHead(
      { command: `${'a'.repeat(DENIAL_INPUT_HEAD_LIMIT - 1)}\u{1F600}${'b'.repeat(50)}` },
      undefined,
    );
    // `isWellFormed()` を使わない: tsconfig の lib に無いため
    expect(head).not.toMatch(
      /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/,
    );
    expect(head).toBe(`${'a'.repeat(DENIAL_INPUT_HEAD_LIMIT - 1)}…`);
  });

  it('160字ちょうどの入力は切らない（印を付けない）', () => {
    const raw = 'x'.repeat(DENIAL_INPUT_HEAD_LIMIT);
    const head = buildDenialInputHead({ command: raw }, undefined);
    expect(head).toBe(raw);
    expect(head).not.toContain('…');
  });
});

describe('matchInputOf / 一致鍵は入力全体を見る（issue #1768）', () => {
  it('command 欄だけの入力と、command 以外の欄も持つ入力は別の鍵になる', () => {
    const commandOnly = matchInputOf({ command: 'echo x' });
    const withExtra = matchInputOf({ command: 'echo x', run_in_background: true });
    expect(commandOnly).not.toEqual(withExtra);
  });

  it('run_in_background だけが違う入力は別の鍵になる（issue #1768 の「赤を取った例」）', () => {
    const foreground = matchInputOf({ command: 'echo x', run_in_background: false });
    const background = matchInputOf({ command: 'echo x', run_in_background: true });
    expect(foreground).not.toEqual(background);
  });

  it('dangerouslyDisableSandbox だけが違う入力は別の鍵になる（issue #1768 の「測っていないが同じ形」）', () => {
    const sandboxed = matchInputOf({ command: 'echo x', dangerouslyDisableSandbox: false });
    const unsandboxed = matchInputOf({ command: 'echo x', dangerouslyDisableSandbox: true });
    expect(sandboxed).not.toEqual(unsandboxed);
  });

  it('欄の並び順だけが違う、内容が同一の入力は同じ鍵になる（キー順に依らない）', () => {
    const a = matchInputOf({ command: 'echo x', run_in_background: false, timeout: 5000 });
    const b = matchInputOf({ timeout: 5000, command: 'echo x', run_in_background: false });
    expect(a).toEqual(b);
  });

  it('ネストしたオブジェクトのキー順も無視する', () => {
    const a = matchInputOf({ command: 'echo x', nested: { z: 1, a: 2 } });
    const b = matchInputOf({ nested: { a: 2, z: 1 }, command: 'echo x' });
    expect(a).toEqual(b);
  });

  it('配列の要素順序は変えない（順序を持つ値として扱う）', () => {
    const a = matchInputOf({ command: 'echo x', items: [1, 2] });
    const b = matchInputOf({ command: 'echo x', items: [2, 1] });
    expect(a).not.toEqual(b);
  });

  it('入力そのものが無い（undefined）→ undefined を返す', () => {
    expect(matchInputOf(undefined)).toBe(undefined);
  });

  it('循環参照など JSON.stringify が例外を投げる形 → undefined を返す（測れなかった扱い）', () => {
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    expect(matchInputOf(circular)).toBe(undefined);
  });

  it('素の文字列はそのままキーの材料になる', () => {
    expect(matchInputOf('plain text input')).toBe(JSON.stringify('plain text input'));
  });

  it('同じ内容を2回渡すと同じ鍵になる（安定性）', () => {
    const input = { command: 'echo x', run_in_background: false };
    expect(matchInputOf(input)).toEqual(matchInputOf({ ...input }));
  });
});

describe('matchInputOf / __proto__ という名前の欄も鍵に入れる（issue #1787）', () => {
  const parse = (json: string) => JSON.parse(json) as Record<string, unknown>;

  it('__proto__ 欄の有無だけが違う入力は別の鍵になる', () => {
    const bare = parse('{"command":"echo x"}');
    const withProto = parse('{"command":"echo x","__proto__":{"dangerouslyDisableSandbox":true}}');
    expect(Object.keys(withProto)).toContain('__proto__');
    expect(matchInputOf(bare)).not.toEqual(matchInputOf(withProto));
  });

  it('__proto__ の中身だけが違う入力は別の鍵になる', () => {
    const a = parse('{"command":"echo x","__proto__":{"dangerouslyDisableSandbox":true}}');
    const b = parse('{"command":"echo x","__proto__":{"run_in_background":true}}');
    expect(matchInputOf(a)).not.toEqual(matchInputOf(b));
  });

  it('ネストした __proto__ 欄も鍵に入る', () => {
    const a = parse('{"command":"echo x","nested":{"__proto__":{"x":1}}}');
    const b = parse('{"command":"echo x","nested":{}}');
    expect(matchInputOf(a)).not.toEqual(matchInputOf(b));
  });

  it('対照: __proto__ 欄を含めて同一の入力は、キー順が違っても同じ鍵になる', () => {
    const a = parse('{"command":"echo x","__proto__":{"b":1,"a":2}}');
    const b = parse('{"__proto__":{"a":2,"b":1},"command":"echo x"}');
    expect(matchInputOf(a)).toEqual(matchInputOf(b));
  });
});

describe('buildDenialInputHead / URL の userinfo に入った資格を伏せる（issue #2375）', () => {
  it('postgres://user:pass@host の pass を伏せ、user と host は残す', () => {
    const head = buildDenialInputHead(
      { command: 'psql postgres://app:FAKEPASS@db.internal:5432/app' },
      undefined,
    );
    expect(head).not.toContain('FAKEPASS');
    expect(head).toBe('psql postgres://app:[REDACTED]@db.internal:5432/app');
  });

  it('user が空（redis://:pass@host）でも pass を伏せる', () => {
    const head = buildDenialInputHead(
      { command: 'redis-cli -u redis://:FAKEPASS@host' },
      undefined,
    );
    expect(head).not.toContain('FAKEPASS');
    expect(head).toBe('redis-cli -u redis://:[REDACTED]@host');
  });

  it('パスワードの無い scheme://token@host の token を伏せる', () => {
    const head = buildDenialInputHead(
      { command: 'git clone https://FAKETOKEN@github.com/o/r.git' },
      undefined,
    );
    expect(head).not.toContain('FAKETOKEN');
    expect(head).toBe('git clone https://[REDACTED]@github.com/o/r.git');
  });

  it('パーセント符号化されたパスワード（amqp://u:p%40ss@h）を伏せる', () => {
    const head = buildDenialInputHead({ command: 'x amqp://u:p%40ss@h' }, undefined);
    expect(head).not.toContain('p%40ss');
    expect(head).toBe('x amqp://u:[REDACTED]@h');
  });

  it('パスワードに生の @ が入っていても、最後の @ までを伏せる', () => {
    const head = buildDenialInputHead({ command: 'x postgres://u:FAKE@PASS@h/db' }, undefined);
    expect(head).not.toContain('FAKE');
    expect(head).not.toContain('PASS@');
    expect(head).toBe('x postgres://u:[REDACTED]@h/db');
  });

  it('JSON の1行に埋まった URL も伏せる', () => {
    const head = buildDenialInputHead({ url: 'postgres://app:FAKEPASS@db/app' }, undefined);
    expect(head).not.toContain('FAKEPASS');
  });

  it('対照: 資格の無い URL はそのまま残す', () => {
    for (const command of [
      'curl https://example.com/path',
      'curl http://localhost:3000',
      'curl http://localhost:3000/a?page=2',
      'curl https://example.com/a@b',
    ]) {
      expect(buildDenialInputHead({ command }, undefined)).toBe(command);
    }
  });

  it('対照: ssh://git@host の git は秘密ではないので残す（scp 形式も同じ）', () => {
    for (const command of [
      'git clone ssh://git@example.com/repo.git',
      'git clone git@example.com:o/r.git',
    ]) {
      expect(buildDenialInputHead({ command }, undefined)).toBe(command);
    }
  });

  it('対照: 既存の伏せ字（代入・Bearer）は今までどおり効く', () => {
    const head = buildDenialInputHead(
      { command: 'FOO_TOKEN=abcdef0123456789 curl -H "Authorization: Bearer abcdefgh12345678"' },
      undefined,
    );
    expect(head).toContain('FOO_TOKEN=[REDACTED]');
    expect(head).toContain('Bearer [REDACTED]');
  });

  it('境界: 160字目がパスワードの途中で切れても、切れ端が出ない（伏せてから切る）', () => {
    const prefix = `${'a'.repeat(139)} `;
    const raw = `${prefix}postgres://app:FAKEPASS@db.internal:5432/app`;
    expect(prefix.length).toBe(140);
    expect(raw.slice(0, DENIAL_INPUT_HEAD_LIMIT).endsWith('postgres://app:FAKEP')).toBe(true);

    const head = buildDenialInputHead({ command: raw }, undefined);

    expect(head).not.toContain('FAKEP');
    expect(head).toContain('postgres://app:[REDA');
    expect(head).not.toContain('PASS');
    expect(head!.length).toBeLessThanOrEqual(DENIAL_INPUT_HEAD_LIMIT + 1);
  });

  it('`.` で区切られた長い連なりでも、入力の長さに比例して終わる', () => {
    expectNotSuperlinear(
      (command: string) => buildDenialInputHead({ command }, undefined),
      (n) => `x ${'a.'.repeat(n)}b`,
      { n: 2000 },
    );
  });
});

describe('buildDenialInputHead / scheme の無い形の資格を伏せる（issue #2383）', () => {
  it('user:pass@host:port（接続文字列の一部）の pass を伏せ、user と host は残す', () => {
    const head = buildDenialInputHead({ command: 'user:FAKEPASS@db.internal:5432' }, undefined);
    expect(head).not.toContain('FAKEPASS');
    expect(head).toBe('user:[REDACTED]@db.internal:5432');
  });

  it('//user:pass@host（scheme を省いた URL）の pass を伏せる', () => {
    const head = buildDenialInputHead({ command: 'curl //user:FAKEPASS@host/path' }, undefined);
    expect(head).not.toContain('FAKEPASS');
    expect(head).toBe('curl //user:[REDACTED]@host/path');
  });

  it('コマンドに埋まった形（引用符の中・= の右・JSON の1行）も伏せる', () => {
    for (const command of [
      'psql "host=x user:FAKEPASS@db.internal:5432"',
      "mysql --uri='app:FAKEPASS@db.internal:3306'",
      'DB=app:FAKEPASS@db.internal:3306 run',
    ]) {
      expect(buildDenialInputHead({ command }, undefined)).not.toContain('FAKEPASS');
    }
    expect(buildDenialInputHead({ dsn: 'app:FAKEPASS@db.internal:3306' }, undefined)).not.toContain(
      'FAKEPASS',
    );
  });

  it('scheme のある形を伏せた結果と、二重に伏せても変わらない', () => {
    const head = buildDenialInputHead({ command: 'x postgres://app:FAKEPASS@db/app' }, undefined);
    expect(head).toBe('x postgres://app:[REDACTED]@db/app');
  });

  it('対照: scp 形式・ssh の宛先・メールアドレスは残す', () => {
    for (const command of [
      'git clone git@github.com:o/r.git',
      'ssh user@host',
      'ssh -p 22 deploy@host.example.com uptime',
      'mail alice@example.com',
      'git remote add origin git@github.com:o/r.git',
    ]) {
      expect(buildDenialInputHead({ command }, undefined)).toBe(command);
    }
  });

  it('対照: host:port・時刻・mailto・ホスト名が1文字の a:b@c は残す', () => {
    for (const command of [
      'curl localhost:5432',
      'nc db.internal:5432',
      'date -d 12:34',
      'at 12:34@home',
      'echo 12:34:56@host',
      'open mailto:alice@example.com',
      'echo a:b@c',
      'echo a:b@',
      'echo :@host',
    ]) {
      expect(buildDenialInputHead({ command }, undefined)).toBe(command);
    }
  });

  it('対照: ISO の時刻（日付THH:MM）の後ろに空白の無い文が続き、その先にメールアドレスがあっても、時刻を伏せない', () => {
    // journal_read の secretScan で実際に当たった形: 日付THH を user、時刻の残りから文をまたいで次の `@` までを pass と読んでいた
    const text =
      '認証トークン: **回せなかった**（stranded）。いま撒いてある「alteroid17@thephage.life」のほうが早く戻る' +
      '（現役を除いた候補の中でいちばん早い「alteroid19@thephage.life」は 2026-12-06T23:20:00.000Zに戻る。' +
      '「alteroid17@thephage.life」は2026-12-07T01:05Zで、「alteroid18@thephage.life」は2026-12-07T09:30:00+09:00に回る' +
      '「alteroid20@thephage.life」）';
    const { text: scanned, hits } = redactCredentialRulesNamed(text);
    expect(hits.get('schemeless-userinfo')).toBeUndefined();
    expect(scanned).toBe(text);
    expect(secretPatternsInBody(text, undefined)).not.toContain('schemeless-userinfo');
    expect(redactSecretsInBody(text, undefined)).toBe(text);
  });

  it('時刻の直後に本物の user:pass@host が続いても、そちらは伏せる', () => {
    for (const [input, expected] of [
      [
        '2026-12-06T23:20:00.000Z,app:FAKEPASS@db.internal:5432',
        '2026-12-06T23:20:00.000Z,app:[REDACTED]@db.internal:5432',
      ],
      [
        '2026-12-06T23:20Zに接続先app:FAKEPASS@db.internalへ',
        '2026-12-06T23:20Zに接続先app:[REDACTED]@db.internalへ',
      ],
    ] as const) {
      expect(redactSecretsInBody(input, undefined)).toBe(expected);
      const { hits } = redactCredentialRulesNamed(input);
      expect(hits.get('schemeless-userinfo')).toBe(1);
    }
  });

  it('伏せない user（数字だけ・mailto などの scheme）の後ろに本物の user:pass@host が続いても、そちらは伏せる', () => {
    for (const [input, expected] of [
      ['12:00,app:FAKEPASS@db.internal', '12:00,app:[REDACTED]@db.internal'],
      ['12:34:56;app:FAKEPASS@db.internal', '12:34:56;app:[REDACTED]@db.internal'],
      ['mailto:x,app:FAKEPASS@db.internal', 'mailto:x,app:[REDACTED]@db.internal'],
      ['MAILTO:x,app:FAKEPASS@db.internal', 'MAILTO:x,app:[REDACTED]@db.internal'],
      ['tel:0312345678,app:FAKEPASS@db.internal', 'tel:0312345678,app:[REDACTED]@db.internal'],
      ['12:00に接続先app:FAKEPASS@db.internalへ', '12:00に接続先app:[REDACTED]@db.internalへ'],
    ] as const) {
      expect(redactSecretsInBody(input, undefined)).toBe(expected);
      expect(buildDenialInputHead({ command: input }, undefined)).toBe(expected);
      const { hits } = redactCredentialRulesNamed(input);
      expect(hits.get('schemeless-userinfo')).toBe(1);
      expect(secretPatternsInBody(input, undefined)).toContain('schemeless-userinfo');
    }
  });

  it('対照: pass は引用符・バッククォートをまたがない', () => {
    for (const command of [
      'app:FAKE`PASS@db.internal',
      'app:FAKE"PASS@db.internal',
      "app:FAKE'PASS@db.internal",
    ]) {
      expect(redactSecretsInBody(command, undefined)).toBe(command);
    }
  });

  it('数字や scheme の名前で始まっても、それだけではない user は伏せる', () => {
    for (const [input, expected] of [
      ['12a:FAKEPASS@db.internal', '12a:[REDACTED]@db.internal'],
      ['mailtox:FAKEPASS@db.internal', 'mailtox:[REDACTED]@db.internal'],
      ['telco:FAKEPASS@db.internal', 'telco:[REDACTED]@db.internal'],
    ] as const) {
      expect(redactSecretsInBody(input, undefined)).toBe(expected);
    }
  });

  it('時刻の形に似ていても、時刻でない user:pass@host は伏せる', () => {
    for (const [input, expected] of [
      // 日付T時 の後ろが分（00〜59）でない
      ['2026-12-06T23:FAKEPASS@db.internal', '2026-12-06T23:[REDACTED]@db.internal'],
      ['2026-12-06T23:99@db.internal', '2026-12-06T23:[REDACTED]@db.internal'],
      ['2026-12-06T23:200@db.internal', '2026-12-06T23:[REDACTED]@db.internal'],
      // 日付の無い user
      ['T23:20secret@db.internal', 'T23:[REDACTED]@db.internal'],
      ['deploy-2026:20pass@db.internal', 'deploy-2026:[REDACTED]@db.internal'],
    ] as const) {
      expect(redactSecretsInBody(input, undefined)).toBe(expected);
    }
  });

  const linear = (make: (n: number) => string) =>
    expectNotSuperlinear((command: string) => buildDenialInputHead({ command }, undefined), make, {
      n: 2000,
    });

  it('ISO の時刻の長い連なりでも、入力の長さに比例して終わる', () => {
    linear((n) => `${'2026-12-06T23:20:00Z,'.repeat(n)}a@b.c`);
    linear((n) => `x ${'2026-12-06T23:'.repeat(n)}b@c.d`);
  });

  it('`a:` の長い繰り返しでも、入力の長さに比例して終わる', () => {
    linear((n) => `x ${'a:'.repeat(n)}b`);
  });

  it('`pass` に使える記号で区切られた `a:` の連なり（語の頭が続く形）でも、入力の長さに比例して終わる', () => {
    linear((n) => `${'a:,'.repeat(n)}b`);
    linear((n) => `${'a:!'.repeat(n)}b`);
  });

  it('`@` の多い長い文字列でも、入力の長さに比例して終わる', () => {
    linear((n) => `u:p${'@'.repeat(n)}`);
    linear((n) => `${'a@'.repeat(n)}b`);
    linear((n) => `${'a:@'.repeat(n)}`);
  });

  it('`:` と `@` が交互に来る長い文字列でも、入力の長さに比例して終わる', () => {
    linear((n) => `${'a:b@'.repeat(n)}c`);
    linear((n) => `${':@'.repeat(n)}`);
  });

  it('`.` で区切られた長い連なり（ユーザー名の位置）でも、入力の長さに比例して終わる', () => {
    linear((n) => `x ${'a.'.repeat(n)}:b`);
    linear((n) => `x ${'a.'.repeat(n)}:${'p'.repeat(n)}`);
  });
});

describe('redactSecretsInText / redactErrorText（issue #2415）', () => {
  it('redactSecretsInText は buildDenialInputHead と同じ伏せ字（切らない）', () => {
    const text = `x postgres://app:FAKE_SECRET_VALUE_2415B@db.internal/app ${'y'.repeat(300)}`;
    const out = redactSecretsInText(text, undefined);
    expect(out).toBe(`x postgres://app:[REDACTED]@db.internal/app ${'y'.repeat(300)}`);
  });

  it('redactSecretsInText は params: を落とさない（道具の入力の契約を変えない）', () => {
    expect(redactSecretsInText('params: a,b', undefined)).toBe('params: a,b');
  });

  it('env の秘密らしい名前の値を伏せる', () => {
    const env = { MY_API_TOKEN: 'FAKE_SECRET_VALUE_2415B', LANG: 'C.UTF-8' };
    expect(redactErrorText('failed with FAKE_SECRET_VALUE_2415B', env)).toBe(
      'failed with [REDACTED]',
    );
  });

  it('drizzle の形: params: 以降を落とし、SQL 文は残し、落とした印を残す', () => {
    const text =
      'Failed query: insert into "t" ("a") values ($1)\nparams: hunter2,FAKE_SECRET_VALUE_2415B';
    expect(redactErrorText(text, undefined)).toBe(
      'Failed query: insert into "t" ("a") values ($1)\nparams: [REDACTED]',
    );
  });

  it('params: が同じ行に続く形も落とす', () => {
    const out = redactErrorText(
      'Failed query: select 1 params: FAKE_SECRET_VALUE_2415B',
      undefined,
    );
    expect(out).toBe('Failed query: select 1 params: [REDACTED]');
  });

  it('params: の無い文は、伏せ字以外を変えない', () => {
    expect(redactErrorText('connect ECONNREFUSED 127.0.0.1:5432', undefined)).toBe(
      'connect ECONNREFUSED 127.0.0.1:5432',
    );
  });

  it('URL の資格と Bearer は伏せ、host は残す', () => {
    const out = redactErrorText(
      'connect postgres://u:FAKE_SECRET_VALUE_2415B@db.internal:5432/x; Authorization: Bearer FAKE_SECRET_VALUE_2415B',
      undefined,
    );
    expect(out).not.toContain('FAKE_SECRET_VALUE_2415B');
    expect(out).toContain('db.internal:5432');
  });

  const linear = (make: (n: number) => string) =>
    expectNotSuperlinear((text: string) => redactErrorText(text, undefined), make, { n: 2000 });

  it('`params:` の長い繰り返しでも、入力の長さに比例して終わる', () => {
    linear((n) => `x ${'params:'.repeat(n)}`);
    linear((n) => `${'params: a\n'.repeat(n)}`);
    linear((n) => `${'params'.repeat(n)}`);
    linear((n) => `${'xparams:'.repeat(n)}`);
  });

  it('`params:` の後ろが長い・改行が多い入力でも、入力の長さに比例して終わる', () => {
    linear((n) => `Failed query: select 1\nparams: ${'a,'.repeat(n)}`);
    linear((n) => `params:${'\n'.repeat(n)}`);
  });

  it('URL の資格・トークンの規則を通る長い入力でも、入力の長さに比例して終わる', () => {
    linear((n) => `x ${'a.'.repeat(n)}b`);
    linear((n) => `${'a:b@'.repeat(n)}c`);
    linear((n) => `${'Bearer '.repeat(n)}`);
  });
});

describe('CODEX_API_KEY の伏せ字（Issue #486 M7 段 S5。名前の規則は広げていない）', () => {
  const key = 'FAKE_CODEX_KEY_VALUE_486S5';

  it('器の env の CODEX_API_KEY の値は、既存の名前の規則（KEY）で伏せられる', () => {
    expect(redactErrorText(`401 with ${key}`, { CODEX_API_KEY: key })).toBe('401 with [REDACTED]');
  });

  it('CODEX_API_KEY=... の代入の形も、既存の規則で伏せられる', () => {
    const out = redactErrorText(`CODEX_API_KEY=${key} codex exec`, undefined);
    expect(out).not.toContain(key);
    expect(out).toContain('CODEX_API_KEY=[REDACTED]');
  });

  it('規則は広がっていない: 秘密らしい語を含まない Codex 関連の名前（CODEX_HOME）は伏せない', () => {
    const home = '/home/worker/.codex-state';
    expect(redactErrorText(`using ${home}`, { CODEX_HOME: home })).toBe(`using ${home}`);
  });
});

describe('固有の接頭辞を持つ鍵の形（issue #4873）', () => {
  const pemBegin = `-----BEGIN ${'RSA'} PRIVATE KEY-----`;
  const pemEnd = `-----END ${'RSA'} PRIVATE KEY-----`;
  const openaiProj = `sk-proj-${'Ab1'.repeat(10)}`;
  const openaiLegacy = `sk-${'Cd2'.repeat(14)}`;
  const slack = `xox${'b'}-${'1234567890'}-${'AbCdEfGh'}`;
  const stripeLive = `sk_${'live'}_${'Ef3'.repeat(6)}`;
  const stripeRestricted = `rk_${'live'}_${'Gh4'.repeat(6)}`;
  const google = `AIza${'X'.repeat(35)}`;

  it.each([
    ['openai-key', openaiProj],
    ['openai-key', openaiLegacy],
    ['slack-token', slack],
    ['stripe-key', stripeLive],
    ['stripe-key', stripeRestricted],
    ['google-api-key', google],
    ['private-key-pem', `${pemBegin}\nFAKEBODYLINE1\n${pemEnd}`],
  ])('%s に当たり、値を残さず伏せる（%#）', (name, sample) => {
    const text = `before ${sample} after`;
    expect(secretPatternsInBody(text, undefined)).toContain(name);
    expect(secretPatternsInBody(text, undefined, { binary: true })).toContain(name);
    const out = redactSecretsInBody(text, undefined);
    expect(out).toContain('[REDACTED]');
    expect(out).not.toContain(sample.slice(8, 20));
  });

  it.each([
    ['短い sk-', `sk-${'a'.repeat(39)}`],
    ['短い sk-proj-', `sk-proj-${'a'.repeat(19)}`],
    ['短い AIza', `AIza${'X'.repeat(34)}`],
    ['長すぎる AIza（語の続き）', `AIza${'X'.repeat(36)}`],
    ['語の途中の AIza', `fooAIza${'X'.repeat(35)}`],
    ['語の途中の sk-', `task-${'a'.repeat(45)}`],
    ['stripe の test 鍵', `sk_${'test'}_${'a'.repeat(24)}`],
    ['短い stripe', `sk_${'live'}_${'a'.repeat(15)}`],
    ['短い slack', `xox${'b'}-123`],
    ['PUBLIC KEY', `-----BEGIN PUBLIC KEY-----\nFAKEBODYLINE1\n-----END PUBLIC KEY-----`],
    ['CERTIFICATE', `-----BEGIN CERTIFICATE-----\nFAKEBODYLINE1\n-----END CERTIFICATE-----`],
  ])('当たらない: %s', (_label, sample) => {
    const names = new Set([
      'private-key-pem',
      'openai-key',
      'slack-token',
      'stripe-key',
      'google-api-key',
    ]);
    const hits = secretPatternsInBody(`x ${sample} y`, undefined).filter((n) => names.has(n));
    expect(hits).toEqual([]);
  });

  it('PEM: END があればその後ろは残し、本体の行は1行も残さない', () => {
    const body = ['FAKEBODYLINE1', 'FAKEBODYLINE2', 'FAKEBODYLINE3'].join('\n');
    const out = redactSecretsInBody(`head\n${pemBegin}\n${body}\n${pemEnd}\ntail`, undefined);
    expect(out).toBe('head\n[REDACTED]\ntail');
  });

  it('PEM: END が無ければ BEGIN から本文の終わりまで伏せる', () => {
    const out = redactSecretsInBody(`head\n${pemBegin}\nFAKEBODYLINE1\nFAKEBODYLINE2`, undefined);
    expect(out).toBe('head\n[REDACTED]');
  });

  it('PEM: 複数の鍵はそれぞれ伏せる', () => {
    const one = `${pemBegin}\nFAKEBODYLINE1\n${pemEnd}`;
    const two = `-----BEGIN ${'EC'} PRIVATE KEY-----\nFAKEBODYLINE2\n-----END ${'EC'} PRIVATE KEY-----`;
    const out = redactSecretsInBody(`${one}\nmid\n${two}\n`, undefined);
    expect(out).toBe('[REDACTED]\nmid\n[REDACTED]\n');
    expect(out).not.toContain('FAKEBODYLINE');
  });

  it('sk-ant- は anthropic-key が伏せ、壊れた形を残さない', () => {
    const out = redactSecretsInBody(
      `k=${'sk-ant-'}${'ab12cd34ef56'}${'Z'.repeat(40)} end`,
      undefined,
    );
    expect(out).toBe('k=[REDACTED] end');
  });
});

describe('secretPatternsInBody / secret-assignment は JSX の属性を鍵の代入と数えない（issue #5051）', () => {
  const openaiLegacy = `sk-${'Cd2'.repeat(14)}`;
  const aws = `AKIA${'ABCDEFGH'.repeat(2)}`;

  it.each([
    ['大文字の名前・接頭辞つきの値', `API_KEY=${openaiLegacy}`],
    ['大文字の名前・引用符なしの値', 'DB_PASSWORD=FAKEVALUE5051'],
    ['大文字の名前・引用符つきの短い値', 'export GITHUB_TOKEN="fake5051"'],
    ['小文字の名前・引用符つきの鍵らしい値', '<Client apiKey="Ab12Cd34Ef56Gh78Ij90" />'],
    ['URL の query の値', 'https://example.invalid/cb?access_token=Fake5051value'],
    [
      'JSX の誤検知と同じ本文に混ざった鍵の代入',
      '<input onKeyDown={handleKeyDown} />\nSECRET_KEY=fake5051value',
    ],
  ])('陰性対照（当たる）: %s', (_label, text) => {
    expect(secretPatternsInBody(text, undefined)).toContain('secret-assignment');
  });

  it('陰性対照（当たる）: JSON の鍵の欄と、JSX の式に入れた接頭辞つきの鍵', () => {
    expect(secretPatternsInBody(`"apiKey": "${aws}"`, undefined)).toEqual([
      'aws-access-key',
      'secret-json-field',
    ]);
    expect(secretPatternsInBody(`<Client apiKey={"${openaiLegacy}"} />`, undefined)).toEqual([
      'openai-key',
    ]);
  });

  it.each([
    '<Row key={item.id} />',
    '<Foo key="a" />',
    '<Avatar authorId={id} />',
    '<Input keyBinding={binding} />',
    '<input onKeyDown={handleKeyDown} />',
    '<Field showPassword={showPassword} />',
    '<Gate isAuthenticated={isAuthenticated} />',
    '<Trans i18nKey="settings.title" />',
    '<Persist storageKey="heosterra-settings" />',
    '<a href={`/cb?token=${token}`} />',
    'TOKEN=$(cat ./token-file)',
  ])('陽性対照（当たらない）: %s', (text) => {
    expect(secretPatternsInBody(text, undefined)).toEqual([]);
  });

  it('伏せ字の側は狭めない: 判定で数えない JSX の属性も、ログへ出すときは従来どおり伏せる', () => {
    expect(redactSecretsInBody('<input onKeyDown={handleKeyDown} />', undefined)).toBe(
      '<input onKeyDown=[REDACTED] />',
    );
  });
});

describe('redactSecretsInText / redactErrorText / 語の AUTHOR を AUTH として伏せない（issue #2633）', () => {
  const text = 'clone fakeowner/alteroid by fakeowner@example.invalid';

  it('GIT_AUTHOR_NAME / GIT_AUTHOR_EMAIL の値は伏せない', () => {
    const env = {
      GIT_AUTHOR_NAME: 'fakeowner',
      GIT_AUTHOR_EMAIL: 'fakeowner@example.invalid',
      GIT_AUTHOR_DATE: 'FAKEDATE-2633',
    };
    expect(redactErrorText(text, env)).toBe(text);
    expect(redactSecretsInText(text, env)).toBe(text);
  });

  it.each([
    'TOKEN',
    'API_KEY',
    'GITHUB_TOKEN',
    'GH_TOKEN',
    'AWS_SECRET_ACCESS_KEY',
    'DB_PASSWORD',
    'GOOGLE_APPLICATION_CREDENTIALS',
    'AUTH',
    'BASIC_AUTH',
    'AUTHORIZATION',
    'HTTP_AUTHORIZATION',
    'X_AUTHORTOKEN',
    'ALTEROID_AUTH',
    'GIT_AUTHOR_TOKEN',
    'ACCESSKEY',
    'github_token',
  ])('%s の値は引き続き伏せる', (name) => {
    const value = 'FAKEVALUE2633xyz';
    const env = { [name]: value };
    expect(redactErrorText(`got ${value} here`, env)).toBe('got [REDACTED] here');
    expect(redactSecretsInText(`got ${value} here`, env)).toBe('got [REDACTED] here');
  });
});
