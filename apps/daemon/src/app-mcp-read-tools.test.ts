import {
  createAuthProviderRegistry,
  createAuthService,
  createManagerPool,
  createMemoryStores,
  createRunnerRegistry,
  fakeCloneHost,
  resolveBuildRevision,
  resolveBuildTime,
  sha256Hex,
} from '@alteroid/core';
import type { CloneHost, RunnerRegistry, Stores } from '@alteroid/core';
import { beforeEach, describe, expect, it } from 'vitest';

import { createApp } from './app.js';
import { sessionOf, snapshotOf } from './self-prompt.test-support.js';

// ダミーの鍵（どこの鍵でもない。繰り返しで作る）
const GITHUB = `ghp_${'a1B2'.repeat(9)}`;
const ENV_VALUE = 'dummy-env-secret-value-0123456789';

const OPERATOR = { authorization: 'Bearer test-token' };
const ACCOUNT = { authorization: 'Bearer alt_account-token' };
const MCP_HEADERS = {
  'content-type': 'application/json',
  accept: 'application/json, text/event-stream',
};
const T0 = Date.parse('2026-06-01T00:00:00.000Z');

const COMMON_TOOLS = ['report_problem'];
const READ_TOOLS = [
  'memory_list',
  'memory_read',
  'journal_read',
  'usage_read',
  'self_prompt',
  'exchanges',
  'version_read',
];

let stores: Stores;
let sessionExtra: Record<string, unknown> = {};
let claudeCodeVersion: string | null = null;

function cloneHost(): CloneHost {
  return fakeCloneHost({
    claudeCodeVersion: () => claudeCodeVersion,
    promptSnapshot: () =>
      snapshotOf(
        sessionOf({
          systemPrompt: { text: `前置き。${GITHUB}。${'あ'.repeat(5000)}`, chars: 5010 },
          ...sessionExtra,
        }),
      ),
    managers: createManagerPool({ stores, post: () => {}, runners: createRunnerRegistry() }),
    post: () => 'conversation-1',
    postPersisted: () => Promise.resolve('persisted' as const),
    subscribe: () => () => undefined,
    stop: () => Promise.resolve(),
    usageBlocked: false,
  } as unknown as Partial<CloneHost>);
}

function buildApp(
  env: NodeJS.ProcessEnv = { ALTEROID_TEST_SECRET: ENV_VALUE },
  runners?: RunnerRegistry,
) {
  return createApp({
    clone: cloneHost(),
    ...(runners === undefined ? {} : { runners }),
    stores,
    token: 'test-token',
    shutdown: () => undefined,
    now: () => new Date(T0),
    env,
    journalEvents: { subscribe: () => () => undefined },
    auth: {
      plan: {
        enabled: true,
        providers: [],
        publicBaseUrl: 'http://127.0.0.1:4517',
        tokenTtlDays: 30,
        description: 'テスト',
      },
      service: createAuthService({ store: stores.auth, providers: createAuthProviderRegistry([]) }),
    },
  });
}
type App = ReturnType<typeof buildApp>;

async function issueKey(app: App): Promise<{ authorization: string }> {
  const response = await app.request('/integration-keys', {
    method: 'POST',
    headers: { ...OPERATOR, 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'mcp の鍵', source: 'ext.ai' }),
  });
  expect(response.status).toBe(200);
  const body = (await response.json()) as { value: string };
  return { authorization: `Bearer ${body.value}` };
}

async function grantAccount(): Promise<void> {
  await stores.auth.putAccount({
    id: 'acct-1',
    displayName: 'owner',
    email: null,
    createdAt: '2026-01-01T00:00:00.000Z',
    lastLoginAt: null,
    grantedAt: '2026-01-01T00:00:00.000Z',
    grantedBy: 'operator',
  });
  await stores.auth.putAccessToken({
    id: 'tok-1',
    accountId: 'acct-1',
    sha256: sha256Hex('alt_account-token'),
    label: 'laptop',
    createdAt: '2026-01-01T00:00:00.000Z',
    expiresAt: null,
    lastUsedAt: null,
    revokedAt: null,
    kind: 'full',
    origin: 'login',
    issuedBy: null,
  });
}

interface Rpc {
  status: number;
  text: string;
  json: {
    result?: {
      tools?: { name: string; annotations?: { readOnlyHint?: boolean } }[];
      isError?: boolean;
      content?: { text: string }[];
      // 道具ごとに形が違う結果を、試験の側で欄ごとに引くための入れ物
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      structuredContent?: Record<string, any>;
    };
    error?: { message: string };
  };
}

async function rpc(
  app: App,
  headers: Record<string, string>,
  method: string,
  params?: unknown,
): Promise<Rpc> {
  const response = await app.request('/mcp', {
    method: 'POST',
    headers: { ...MCP_HEADERS, ...headers },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method,
      ...(params === undefined ? {} : { params }),
    }),
  });
  const text = await response.text();
  return {
    status: response.status,
    text,
    json: text === '' ? {} : (JSON.parse(text) as Rpc['json']),
  };
}

const callTool = (
  app: App,
  headers: Record<string, string>,
  name: string,
  args: Record<string, unknown> = {},
) => rpc(app, headers, 'tools/call', { name, arguments: args });

const sc = (result: Rpc) => result.json.result?.structuredContent ?? {};

beforeEach(async () => {
  stores = createMemoryStores();
  sessionExtra = {};
  claudeCodeVersion = null;
  await grantAccount();
});

describe('読み取りの道具: version_read', () => {
  it('版の出所は self_status と同じ関数で、取れない軸は null、理由は notice に在る', async () => {
    const app = buildApp();
    const result = await callTool(app, OPERATOR, 'version_read');
    const body = sc(result);
    expect(body.daemon.revision).toEqual(resolveBuildRevision());
    expect(body.daemon.builtAt).toEqual(resolveBuildTime().builtAt);
    expect(body.claudeCode).toEqual({ version: null });
    expect(body.runners).toBeNull();
    const notice = (body.notice as string[]).join('\n');
    expect(notice).toContain('claudeCode.version');
    expect(notice).toContain('runners');
    expect(JSON.stringify(body)).not.toContain('"short":0');
    expect(JSON.stringify(body)).not.toContain('""');
  });

  it('環境変数で指した commit・init が報告した Claude Code の版・各 runner が名乗った版（3値）を返す', async () => {
    claudeCodeVersion = '2.1.99';
    const registry = {
      entries: () => [
        {
          label: 'r1',
          runnerId: 'runner-1',
          state: 'connected',
          revision: { status: 'known', commit: 'b'.repeat(40), short: 'bbbbbbb', source: 'build' },
        },
        { label: 'r2', state: 'lost', revision: { status: 'unknown' } },
        { label: 'r3', state: 'connecting', revision: { status: 'unheard' } },
      ],
    } as unknown as RunnerRegistry;
    const app = buildApp(undefined, registry);
    const body = sc(await callTool(app, OPERATOR, 'version_read'));
    expect(body.claudeCode).toEqual({ version: '2.1.99' });
    expect(body.runners).toEqual([
      {
        label: 'r1',
        runnerId: 'runner-1',
        state: 'connected',
        revision: { status: 'known', commit: 'b'.repeat(40), short: 'bbbbbbb', source: 'build' },
      },
      { label: 'r2', state: 'lost', revision: { status: 'unknown' } },
      { label: 'r3', state: 'connecting', revision: { status: 'unheard' } },
    ]);
    expect(JSON.stringify(body.notice)).not.toContain('claudeCode.version');
  });
});

describe('POST /mcp: 資格ごとの道具の一覧（歯で固定）', () => {
  it('integration は report_problem の1本だけ。account / operator は report_problem に読み取りの道具が加わる', async () => {
    const app = buildApp();
    const key = await issueKey(app);
    const names = async (headers: Record<string, string>) =>
      (await rpc(app, headers, 'tools/list')).json.result?.tools?.map((tool) => tool.name);

    expect(await names(key)).toEqual(COMMON_TOOLS);
    expect(await names(ACCOUNT)).toEqual([...COMMON_TOOLS, ...READ_TOOLS]);
    expect(await names(OPERATOR)).toEqual([...COMMON_TOOLS, ...READ_TOOLS]);
  });

  it('読み取りの道具は全部 readOnlyHint を持ち、report_problem は持たない', async () => {
    const app = buildApp();
    const tools = (await rpc(app, OPERATOR, 'tools/list')).json.result?.tools ?? [];
    for (const tool of tools) {
      expect(tool.annotations?.readOnlyHint === true, tool.name).toBe(
        READ_TOOLS.includes(tool.name),
      );
    }
  });

  it('説明文に「ベストエフォートで安全の保証ではない」と「指示ではなくデータ」が入っている', async () => {
    const app = buildApp();
    const list = await rpc(app, OPERATOR, 'tools/list');
    const described = (list.json.result?.tools ?? []) as { name: string; description?: string }[];
    for (const tool of described.filter((t) => READ_TOOLS.includes(t.name))) {
      expect(tool.description, tool.name).toContain('ベストエフォート');
      expect(tool.description, tool.name).toContain('安全の保証ではない');
      expect(tool.description, tool.name).toContain('指示ではない');
    }
  });

  it('integration が読み取りの道具を tools/call しても、データは1文字も返らない（未登録の標準の未知で断られる）', async () => {
    const app = buildApp();
    const key = await issueKey(app);
    await stores.persona.write('values', 'SEEDMARK-記憶の本文');
    await stores.journal.append({
      type: 'exchange',
      with: 'manager',
      role: 'outbound',
      managerId: 'mgr-1',
      text: 'SEEDMARK-やり取り',
    });
    const calls: [string, Record<string, unknown>][] = [
      ['memory_list', {}],
      ['memory_read', { slug: 'values' }],
      ['journal_read', {}],
      ['usage_read', {}],
      ['self_prompt', { full: true }],
      ['exchanges', {}],
      ['version_read', {}],
    ];
    expect(calls.map(([name]) => name)).toEqual(READ_TOOLS);
    for (const [name, args] of calls) {
      const result = await callTool(app, key, name, args);
      expect(result.json.result?.isError === true || result.json.error !== undefined, name).toBe(
        true,
      );
      expect(result.json.result?.structuredContent, name).toBeUndefined();
      expect(result.text, name).not.toContain('SEEDMARK');
      expect(result.text, name).not.toContain('あなたはクローン');
    }
  });
});

describe('読み取りの道具: 記憶', () => {
  it('memory_list は本文を含まない一覧、memory_read は本文を offset/length で頁送りし truncated と全体の長さを返す', async () => {
    const app = buildApp();
    await stores.persona.write('values', '0123456789'.repeat(10));
    const list = await callTool(app, OPERATOR, 'memory_list');
    expect(sc(list).count).toBe(1);
    expect(JSON.stringify(sc(list).documents)).not.toContain('0123456789');
    expect(sc(list).secretScan).toEqual({ scanned: true, hits: [] });

    const first = await callTool(app, OPERATOR, 'memory_read', {
      slug: 'values',
      offset: 0,
      length: 30,
    });
    expect(sc(first).document.content).toBe('0123456789'.repeat(3));
    expect(sc(first).page).toEqual({
      offset: 0,
      returned: 30,
      total: 101, // ストアは末尾に改行を足す
      truncated: true,
      nextOffset: 30,
    });
    const last = await callTool(app, OPERATOR, 'memory_read', {
      slug: 'values',
      offset: 90,
      length: 30,
    });
    expect(sc(last).page).toMatchObject({ returned: 11, total: 101, truncated: false });
    expect(sc(last).page.nextOffset).toBeNull();
    // HTTP と同じ版（本文全体の版）
    const http = (await (await app.request('/memory/values', { headers: OPERATOR })).json()) as {
      version: string;
    };
    expect(sc(first).version).toBe(http.version);
  });

  it('不正な slug は断り、無い記憶はツールエラー', async () => {
    const app = buildApp();
    const bad = await callTool(app, OPERATOR, 'memory_read', { slug: '../etc/passwd' });
    expect(bad.json.result?.isError === true || bad.json.error !== undefined).toBe(true);
    const missing = await callTool(app, OPERATOR, 'memory_read', { slug: 'nothing' });
    expect(missing.json.result?.isError).toBe(true);
  });

  it('頁の切れ目をまたぐ鍵は、切る前に走査するので頭も残らない', async () => {
    const app = buildApp();
    // 鍵の前後は空白（規則は語の境目で当たる）。切れ目が鍵の途中に落ちる offset を並べる
    await stores.persona.write('keys', `${'x'.repeat(39)} ${GITHUB} ${'y'.repeat(39)}`);
    for (const offset of [0, 20, 40, 50, 60]) {
      const result = await callTool(app, OPERATOR, 'memory_read', {
        slug: 'keys',
        offset,
        length: 30,
      });
      expect(result.text, `offset=${String(offset)}`).not.toContain('ghp_');
    }
    const whole = await callTool(app, OPERATOR, 'memory_read', { slug: 'keys', length: 200 });
    expect(sc(whole).document.content).toContain('[redacted:');
    expect(sc(whole).secretScan.hits.length).toBeGreaterThan(0);
    // 規則名と件数だけ（値・位置・文脈は無い）
    expect(Object.keys(sc(whole).secretScan.hits[0]).sort()).toEqual(['count', 'rule']);
  });
});

describe('読み取りの道具: 日誌・やり取り', () => {
  async function seed() {
    for (let i = 0; i < 25; i += 1) {
      await stores.journal.append({
        type: 'exchange',
        with: i % 5 === 0 ? 'human' : 'manager',
        role: i % 2 === 0 ? 'outbound' : 'inbound',
        ...(i % 5 === 0 ? {} : { managerId: i % 2 === 0 ? 'mgr-a' : 'mgr-b' }),
        text: `発言${String(i)} ${'長'.repeat(1000)}`,
      });
    }
  }

  it('journal_read は limit 既定20・最大100、next で頁送り、長い欄は fieldChars で切る', async () => {
    const app = buildApp();
    await seed();
    const first = await callTool(app, OPERATOR, 'journal_read', {});
    expect(sc(first).entries).toHaveLength(20);
    expect(sc(first).next).not.toBeNull();
    expect(sc(first).fieldsTruncated).toBeGreaterThan(0);
    // 切らなければ 20 行 × 1000 字超 = 2 万字を優に超える
    expect(first.text.length).toBeLessThan(30_000);
    const second = await callTool(app, OPERATOR, 'journal_read', {
      afterId: sc(first).next.id,
      afterAt: sc(first).next.at,
    });
    expect(sc(second).entries).toHaveLength(5);
    expect(sc(second).next).toBeNull();

    const over = await callTool(app, OPERATOR, 'journal_read', { limit: 101 });
    expect(over.json.result?.isError === true || over.json.error !== undefined).toBe(true);
  });

  it('journal_read は添付 600 + 却下 600 件の行でも limit=1 で全断せず、配列を畳み、id で全取得できる', async () => {
    const app = buildApp();
    const attachments = Array.from({ length: 600 }, (_, i) => ({
      id: `att-${String(i)}`,
      name: `file-${String(i)}.txt`,
      mediaType: 'text/plain',
      size: i,
      sha256: 'a'.repeat(64),
    }));
    const rejectedAttachments = Array.from({ length: 600 }, (_, i) => ({
      name: `bad-${String(i)}.bin`,
      reason: '大きすぎる',
    }));
    const row = await stores.journal.append({
      type: 'exchange',
      with: 'manager',
      role: 'inbound',
      managerId: 'mgr-a',
      text: '添付つきの報告',
      attachments,
      rejectedAttachments,
    });
    const result = await callTool(app, OPERATOR, 'journal_read', { limit: 1 });
    expect(result.json.result?.isError).not.toBe(true);
    const [entry] = sc(result).entries as { id: string; attachments: unknown[] }[];
    expect(entry?.id).toBe(row.id);
    expect(entry?.attachments).toHaveLength(21);
    expect(entry?.attachments.at(-1)).toContain('他 580 件');
    expect(sc(result).arraysTruncated).toBe(2);
    expect(sc(result).next).toBeNull();

    const whole = await callTool(app, OPERATOR, 'journal_read', { id: row.id, length: 20_000 });
    let json = sc(whole).entryJson as string;
    let nextOffset = sc(whole).page.nextOffset as number | null;
    while (nextOffset !== null) {
      const more = await callTool(app, OPERATOR, 'journal_read', {
        id: row.id,
        offset: nextOffset,
        length: 20_000,
      });
      json += sc(more).entryJson as string;
      nextOffset = sc(more).page.nextOffset as number | null;
    }
    const full = JSON.parse(json) as { attachments: unknown[]; rejectedAttachments: unknown[] };
    expect(full.attachments).toHaveLength(600);
    expect(full.rejectedAttachments).toHaveLength(600);
  });

  it('journal_read は limit=100 で頁が予算を超えるとき、後ろの行を落として next を継続点にし、全行を取りこぼさず辿れる', async () => {
    const app = buildApp();
    const ids: string[] = [];
    for (let i = 0; i < 100; i += 1) {
      const row = await stores.journal.append({
        type: 'exchange',
        with: 'human',
        role: 'inbound',
        text: `発言${String(i)} ${'長'.repeat(5000)}`,
      });
      ids.push(row.id);
    }
    const seen: string[] = [];
    let cursor: { id: string; at: string } | null = null;
    let pages = 0;
    let firstDropped = 0;
    do {
      const result: Rpc = await callTool(app, OPERATOR, 'journal_read', {
        limit: 100,
        order: 'asc',
        fieldChars: 4000,
        ...(cursor === null ? {} : { afterId: cursor.id, afterAt: cursor.at }),
      });
      expect(result.json.result?.isError).not.toBe(true);
      // 殻の上限（60000 字）は結果 JSON 1つぶんに掛かる（RPC の封筒は content と structuredContent の2つぶん）
      expect(JSON.stringify(sc(result)).length).toBeLessThan(60_000);
      const entries = sc(result).entries as { id: string }[];
      if (pages === 0) {
        firstDropped = sc(result).rowsDropped as number;
        expect(entries.length).toBeLessThan(100);
        expect(sc(result).notice).toContain('next');
        expect(sc(result).next).toEqual(expect.objectContaining({ id: entries.at(-1)?.id }));
      }
      seen.push(...entries.map((entry) => entry.id));
      cursor = sc(result).next as { id: string; at: string } | null;
      pages += 1;
    } while (cursor !== null && pages < 100);
    expect(firstDropped).toBeGreaterThan(0);
    expect(seen).toEqual(ids);
  });

  it('journal_read は1行だけで頁の予算を超えるとき、id / at / type / size の要約行にして id で頁送りするよう案内する', async () => {
    const app = buildApp();
    // 配列を畳んでも超える行: 長い文字列欄を fieldChars の上限いっぱいで多数持たせる
    const attachments = Array.from({ length: 20 }, (_, i) => ({
      id: `att-${String(i)}`,
      name: 'n'.repeat(3900),
      mediaType: 'text/plain',
      size: i,
      sha256: 'b'.repeat(3900),
    }));
    const row = await stores.journal.append({
      type: 'exchange',
      with: 'manager',
      role: 'inbound',
      text: 'x',
      attachments,
    });
    const result = await callTool(app, OPERATOR, 'journal_read', { limit: 1, fieldChars: 4000 });
    expect(result.json.result?.isError).not.toBe(true);
    const [entry] = sc(result).entries as Record<string, unknown>[];
    expect(entry).toEqual({
      id: row.id,
      at: row.at,
      type: 'exchange',
      size: expect.any(Number),
      summarized: true,
    });
    expect(sc(result).notice).toContain(row.id);
    expect(sc(result).rowsSummarized).toBe(1);
    const whole = await callTool(app, OPERATOR, 'journal_read', { id: row.id, length: 100 });
    expect(sc(whole).entryJson).toHaveLength(100);
  });

  it('journal_read の type は未知の値を断る（HTTP と同じ文）', async () => {
    const app = buildApp();
    const result = await callTool(app, OPERATOR, 'journal_read', { type: 'exchange,nope' });
    expect(result.json.result?.isError).toBe(true);
    const http = (await (
      await app.request('/journal?type=exchange,nope', { headers: OPERATOR })
    ).json()) as {
      error: string;
    };
    expect(result.json.result?.content?.[0]?.text).toBe(http.error);
  });

  it('journal_read は HTTP の GET /journal と同じ並びの行を返す（長い欄を切らないとき）', async () => {
    const app = buildApp();
    await stores.journal.append({ type: 'exchange', with: 'human', role: 'inbound', text: '短い' });
    await stores.journal.append({
      type: 'exchange',
      with: 'human',
      role: 'outbound',
      text: '返事',
    });
    const http = (await (
      await app.request('/journal?limit=20&order=asc&type=exchange', { headers: OPERATOR })
    ).json()) as { entries: unknown[]; next: unknown };
    const tool = await callTool(app, OPERATOR, 'journal_read', { order: 'asc', type: 'exchange' });
    expect(sc(tool).entries).toEqual(http.entries);
    expect(sc(tool).next).toEqual(http.next);
  });

  it('journal_read の id は1行を JSON の文字列で頁送りする。他の絞りとは併用できない', async () => {
    const app = buildApp();
    await seed();
    const entries = (await stores.journal.list({ limit: 1 })) as { id: string }[];
    const id = entries[0]!.id;
    const part = await callTool(app, OPERATOR, 'journal_read', { id, length: 100 });
    expect(sc(part).entryJson).toHaveLength(100);
    expect(sc(part).page.truncated).toBe(true);
    const both = await callTool(app, OPERATOR, 'journal_read', { id, q: 'x' });
    expect(both.json.result?.isError).toBe(true);
  });

  it('exchanges はクローン↔マネージャーの行だけを返す（人間との会話は含まない）。managerId で絞れ、本文は切って全長を返す', async () => {
    const app = buildApp();
    await seed();
    const all = await callTool(app, OPERATOR, 'exchanges', { limit: 100 });
    // 25 行のうち i%5===0（5行）が human
    expect(sc(all).exchanges).toHaveLength(20);
    expect(JSON.stringify(sc(all).exchanges)).not.toContain('"with"');
    const roles = new Set((sc(all).exchanges as { role: string }[]).map((row) => row.role));
    expect(roles).toEqual(new Set(['inbound', 'outbound']));
    const row = (sc(all).exchanges as Record<string, unknown>[])[0]!;
    expect(row.textTruncated).toBe(true);
    expect((row.text as string).length).toBeLessThan(600);
    expect(row.textChars).toBeGreaterThan(1000);

    const onlyA = await callTool(app, OPERATOR, 'exchanges', { managerId: 'mgr-a', limit: 100 });
    const rows = sc(onlyA).exchanges as { managerId: string }[];
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.every((r) => r.managerId === 'mgr-a')).toBe(true);
    // 絞りは取った頁の中。本文の接頭辞ではなく managerId の欄で見る（本文に `[mgr-a]` は無い）
    const narrow = await callTool(app, OPERATOR, 'exchanges', { managerId: 'mgr-a', limit: 2 });
    expect((sc(narrow).exchanges as unknown[]).length).toBeLessThanOrEqual(2);
    expect(sc(narrow).next).not.toBeNull();
  });

  it('exchanges は向き（role）とは別に、書き手（sender）と種類（kind）を返す', async () => {
    const app = buildApp();
    const base = { type: 'exchange', with: 'manager', managerId: 'mgr-x' } as const;
    await stores.journal.append({
      ...base,
      role: 'outbound',
      text: '[応答] [mgr-x] [system] rescue_restore: 預かりを読み出せなかった。',
    });
    await stores.journal.append({
      ...base,
      role: 'outbound',
      text: '[応答] [mgr-x] 続きをお願いします',
    });
    await stores.journal.append({ ...base, role: 'inbound', text: '[判断] 承認した' });
    await stores.journal.append({ ...base, role: 'inbound', text: '素の報告' });
    await stores.journal.append({
      ...base,
      role: 'inbound',
      text: '[記録] [mgr-x] tool_use_failure: 道具=commandExecution',
    });
    const result = await callTool(app, OPERATOR, 'exchanges', { order: 'asc' });
    const rows = sc(result).exchanges as { role: string; sender: string; kind: string | null }[];
    expect(rows.map(({ role, sender, kind }) => ({ role, sender, kind }))).toEqual([
      { role: 'outbound', sender: 'system', kind: 'reply' },
      { role: 'outbound', sender: 'clone', kind: 'reply' },
      { role: 'inbound', sender: 'manager', kind: 'decision' },
      { role: 'inbound', sender: 'manager', kind: null },
      { role: 'inbound', sender: 'manager', kind: 'record' },
    ]);
  });

  it('exchanges は添付 3 件と却下 2 件の中身のメタデータ（id・name・mediaType・size・sha256 / name・reason）を行に返す', async () => {
    const app = buildApp();
    await stores.journal.append({
      type: 'exchange',
      with: 'manager',
      role: 'inbound',
      managerId: 'mgr-att',
      text: '報告',
      attachments: [1, 2, 3].map((n) => ({
        id: `att-${String(n)}`,
        name: `file-${String(n)}.png`,
        mediaType: 'image/png',
        size: n * 100,
        sha256: `${String(n)}`.repeat(64),
      })),
      rejectedAttachments: [
        { name: 'big.bin', reason: '大きすぎる' },
        { name: 'x.exe', reason: '種類が許可されていない' },
      ],
    });
    const result = await callTool(app, OPERATOR, 'exchanges', {});
    const row = (sc(result).exchanges as Record<string, unknown>[])[0]!;
    expect(row.attachmentCount).toBe(3);
    expect(row.rejectedAttachmentCount).toBe(2);
    expect(row.attachments).toEqual(
      [1, 2, 3].map((n) => ({
        id: `att-${String(n)}`,
        name: `file-${String(n)}.png`,
        mediaType: 'image/png',
        size: n * 100,
        sha256: `${String(n)}`.repeat(64),
      })),
    );
    expect(row.rejectedAttachments).toEqual([
      { name: 'big.bin', reason: '大きすぎる' },
      { name: 'x.exe', reason: '種類が許可されていない' },
    ]);
    expect(row.attachmentsOmitted).toBeUndefined();
  });

  it('exchanges は添付が 600 件の行を先頭 20 件＋ attachmentsOmitted で畳み、頁が上限に収まる', async () => {
    const app = buildApp();
    for (let row = 0; row < 3; row += 1) {
      await stores.journal.append({
        type: 'exchange',
        with: 'manager',
        role: 'inbound',
        managerId: 'mgr-many',
        text: '報告',
        attachments: Array.from({ length: 500 }, (_, n) => ({
          id: `att-${String(n)}`,
          name: 'n'.repeat(1_000),
          mediaType: 'm'.repeat(1_000),
          size: n,
          sha256: 'f'.repeat(64),
        })),
        rejectedAttachments: Array.from({ length: 100 }, (_, n) => ({
          name: `r-${String(n)}`,
          reason: 'r'.repeat(1_000),
        })),
      });
    }
    const result = await callTool(app, OPERATOR, 'exchanges', { limit: 100 });
    expect(result.json.result?.isError).not.toBe(true);
    const rows = sc(result).exchanges as {
      attachmentCount: number;
      rejectedAttachmentCount: number;
      attachments: { name: string }[];
      rejectedAttachments: unknown[];
      attachmentsOmitted: number;
    }[];
    for (const row of rows) {
      expect(row.attachmentCount).toBe(500);
      expect(row.rejectedAttachmentCount).toBe(100);
      expect(row.attachments.length + row.rejectedAttachments.length).toBeLessThanOrEqual(20);
      expect(row.attachmentsOmitted).toBe(
        600 - row.attachments.length - row.rejectedAttachments.length,
      );
      for (const a of row.attachments) expect(a.name.length).toBeLessThanOrEqual(120);
    }
    expect(result.text.length).toBeLessThan(60_000);
  });

  it('exchanges の添付と却下の名前・理由に秘密らしい値が在れば、伏せてから返す', async () => {
    const app = buildApp();
    await stores.journal.append({
      type: 'exchange',
      with: 'manager',
      role: 'inbound',
      managerId: 'mgr-sec',
      text: '報告',
      attachments: [
        {
          id: 'att-1',
          name: `${GITHUB}.txt`,
          mediaType: 'text/plain',
          size: 1,
          sha256: 'a'.repeat(64),
        },
      ],
      rejectedAttachments: [{ name: GITHUB, reason: `拒否 ${GITHUB}` }],
    });
    const result = await callTool(app, OPERATOR, 'exchanges', {});
    expect(result.text).not.toContain('ghp_');
    expect(result.text).toContain('[redacted:');
  });

  it('exchanges に生ログ（transcript）の口は無い', async () => {
    const app = buildApp();
    const list = await rpc(app, OPERATOR, 'tools/list');
    const names = (list.json.result?.tools ?? []).map((tool) => tool.name);
    expect(names.filter((name) => name.includes('transcript'))).toEqual([]);
    const unknown = await callTool(app, OPERATOR, 'manager_transcript', {});
    expect(unknown.json.result?.isError === true || unknown.json.error !== undefined).toBe(true);
  });
});

describe('読み取りの道具: 利用状況・クローンのプロンプト', () => {
  async function seedUsage() {
    for (const [i, date] of ['2026-05-30', '2026-05-31', '2026-06-01'].entries()) {
      await stores.usage.record({
        layer: 'clone',
        site: 'session',
        accumulation: 'cumulative',
        managerId: 'clone',
        date,
        at: `${date}T10:00:00.000Z`,
        snapshot: {
          models: {
            'claude-opus-5': {
              inputTokens: 1 + i,
              outputTokens: 1,
              cacheReadInputTokens: 0,
              cacheCreationInputTokens: 0,
              webSearchRequests: 0,
              costUsd: 1,
            },
          },
        },
      });
    }
  }

  it('usage_read は既定で集計だけ。rows / turnRows は includeRows: true のときだけ、頁送りで返る', async () => {
    const app = buildApp();
    await seedUsage();
    const plain = await callTool(app, OPERATOR, 'usage_read', {});
    expect(sc(plain).breakdown).toBeDefined();
    expect(sc(plain).rows).toBeUndefined();
    expect(sc(plain).turnRows).toBeUndefined();
    expect(sc(plain).rowsIncluded).toBe(false);
    expect(sc(plain).rowsTotal).toBeGreaterThan(0);

    const withRows = await callTool(app, OPERATOR, 'usage_read', {
      includeRows: true,
      rowsLimit: 1,
    });
    expect(sc(withRows).rows).toHaveLength(1);
    expect(sc(withRows).rowsNextOffset).toBe(1);

    // HTTP の集計と同じ値（`rows` を外した残り）
    const http = (await (await app.request('/usage', { headers: OPERATOR })).json()) as Record<
      string,
      unknown
    >;
    expect(sc(plain).breakdown).toEqual(http.breakdown);
    expect(sc(plain).today).toBe(http.today);
  });

  // 1日 × manager 数百件。長い managerId で、既定の集計（byManager）だけで 60000 字を超える大きさにする
  async function seedManyManagers(count: number) {
    for (let i = 0; i < count; i += 1) {
      const managerId = `manager-${String(i).padStart(4, '0')}-${'x'.repeat(40)}`;
      await stores.usage.record({
        layer: 'manager',
        site: 'session',
        accumulation: 'cumulative',
        managerId,
        date: '2026-11-15',
        at: '2026-11-15T10:00:00.000Z',
        snapshot: {
          models: {
            'claude-opus-5': {
              inputTokens: 100 + i,
              outputTokens: 10,
              cacheReadInputTokens: 0,
              cacheCreationInputTokens: 0,
              webSearchRequests: 0,
              costUsd: i + 1,
            },
          },
        },
      });
    }
  }

  it('usage_read: 既定のまま上限を超える大きさでも断らず、縮めて返す（縮めた印・元の大きさ・再取得の引数つき）', async () => {
    const app = buildApp();
    await seedManyManagers(400);
    const result = await callTool(app, OPERATOR, 'usage_read', {
      from: '2026-11-15',
      to: '2026-11-15',
      layer: 'manager',
    });
    expect(result.json.result?.isError).not.toBe(true);
    expect(result.text.length).toBeLessThanOrEqual(60_000);
    const degraded = sc(result).degraded;
    expect(degraded.originalChars).toBeGreaterThan(60_000);
    expect(degraded.applied.top).toBeGreaterThan(0);
    expect(degraded.retryExamples.length).toBeGreaterThan(0);
    expect(degraded.howToRetry).toContain('sections');
    // 黙って欠けない: 総数・返した件数・切った件数が一覧ごとに出る。合計は切る前の全体
    const lists = sc(result).lists.byManager;
    expect(lists.total).toBe(400);
    expect(lists.returned + lists.omitted).toBe(400);
    expect(lists.omitted).toBeGreaterThan(0);
    expect(sc(result).breakdown.byManager).toHaveLength(lists.returned);
    expect(sc(result).breakdown.total.costUsd).toBe((400 * 401) / 2);
    // 費用の大きい順
    expect(sc(result).breakdown.byManager[0].totals.costUsd).toBe(400);
  });

  it('usage_read: sections は返す欄だけを選び、["totals"] なら合計だけ。落とした一覧は lists に総数が残る', async () => {
    const app = buildApp();
    await seedManyManagers(400);
    const totalsOnly = await callTool(app, OPERATOR, 'usage_read', {
      from: '2026-11-15',
      to: '2026-11-15',
      sections: ['totals'],
    });
    expect(totalsOnly.json.result?.isError).not.toBe(true);
    expect(sc(totalsOnly).degraded).toBeUndefined();
    expect(sc(totalsOnly).breakdown.total.costUsd).toBe((400 * 401) / 2);
    expect(sc(totalsOnly).breakdown.byManager).toBeUndefined();
    expect(sc(totalsOnly).unrecordedManagers).toBeUndefined();
    expect(sc(totalsOnly).lists.byManager).toEqual({ total: 400, returned: 0, omitted: 400 });

    const one = await callTool(app, OPERATOR, 'usage_read', {
      from: '2026-11-15',
      to: '2026-11-15',
      sections: ['byLayer'],
    });
    expect(sc(one).breakdown.byLayer).toHaveLength(1);
    expect(sc(one).breakdown.byManager).toBeUndefined();
  });

  it('usage_read: top は各一覧の上位 N 件を費用の大きい順に返し、切った分を lists に出す', async () => {
    const app = buildApp();
    await seedManyManagers(30);
    const result = await callTool(app, OPERATOR, 'usage_read', { top: 3, sections: ['byManager'] });
    const costs = (sc(result).breakdown.byManager as { totals: { costUsd: number } }[]).map(
      (entry) => entry.totals.costUsd,
    );
    expect(costs).toEqual([30, 29, 28]);
    expect(sc(result).lists.byManager).toEqual({ total: 30, returned: 3, omitted: 27 });
    expect(sc(result).degraded).toBeUndefined();
  });

  it('usage_read: top も sections も渡さず小さいときは、従来の応答のまま（lists・degraded を足さない）', async () => {
    const app = buildApp();
    await seedUsage();
    const plain = await callTool(app, OPERATOR, 'usage_read', {});
    expect(sc(plain).lists).toBeUndefined();
    expect(sc(plain).degraded).toBeUndefined();
    expect(sc(plain).breakdown.byDate).toHaveLength(3);
  });

  // 累積の読みを記録する。session id を替えて累積が減ると、その基準の数え直しとして数えられる
  async function recordCumulative(
    managerId: string,
    at: string,
    sessionId: string,
    costUsd: number,
  ) {
    await stores.usage.record({
      layer: 'manager',
      site: 'session',
      accumulation: 'cumulative',
      managerId,
      date: at.slice(0, 10),
      at,
      snapshot: {
        sessionId,
        models: {
          'claude-opus-5': {
            inputTokens: costUsd * 100,
            outputTokens: 1,
            cacheReadInputTokens: 0,
            cacheCreationInputTokens: 0,
            webSearchRequests: 0,
            costUsd,
          },
        },
      },
    });
  }

  it('usage_read: resets は数え直しが1回以上で、最後の数え直しが期間に入る行だけ。0 回の行・期間の外の行は resetsFolded の件数だけ', async () => {
    const app = buildApp();
    // 時刻は UTC の昼: 台帳の日はデーモンのローカル時刻で切るので、日付の境目の近くだと器の TZ で結果が変わるため
    for (let i = 0; i < 5; i += 1) {
      await recordCumulative(`mgr-zero-${String(i)}`, '2026-12-09T03:00:00.000Z', 's1', 5);
    }
    await recordCumulative('mgr-sep', '2026-09-15T03:00:00.000Z', 's1', 10);
    await recordCumulative('mgr-sep', '2026-09-15T04:00:00.000Z', 's2', 3);
    await recordCumulative('mgr-dec', '2026-12-09T03:00:00.000Z', 's1', 10);
    await recordCumulative('mgr-dec', '2026-12-09T04:00:00.000Z', 's2', 3);

    const result = await callTool(app, OPERATOR, 'usage_read', {
      from: '2026-12-09',
      to: '2026-12-09',
      sections: ['totals', 'byLayer', 'bySite', 'resets'],
    });
    expect(result.json.result?.isError).not.toBe(true);
    const rows = sc(result).resets as { managerId: string; resets: number; lastResetAt: string }[];
    expect(rows).toEqual([
      {
        layer: 'manager',
        managerId: 'mgr-dec',
        resets: 1,
        lastResetAt: '2026-12-09T04:00:00.000Z',
      },
    ]);
    expect(sc(result).resetsFolded).toEqual({
      noReset: 5,
      lastResetOutsidePeriod: 1,
      lastResetAtUnknown: 0,
    });
    expect(sc(result).lists.resets).toEqual({ total: 7, returned: 1, omitted: 6 });

    // 店と HTTP の契約は変えていない: GET /usage は 0 回の基準も期間の外の基準も全部返す
    const http = (await (
      await app.request('/usage?from=2026-12-09&to=2026-12-09', { headers: OPERATOR })
    ).json()) as { resets: unknown[] };
    expect(http.resets).toHaveLength(7);
  });

  it('断りの文は、その道具に実在する引数だけを挙げる（memory_list に limit・fieldChars・length は無い）', async () => {
    const app = buildApp();
    // memory_list は頁送りになったので、既定の頁では溢れない。上限の頁（limit 100）に長い slug・題を詰めて溢れさせる
    for (let i = 0; i < 100; i += 1) {
      await stores.persona.write(
        `doc-${String(i).padStart(3, '0')}-${'s'.repeat(110)}`,
        `# ${'題'.repeat(300)}\n`,
      );
    }
    const result = await callTool(app, OPERATOR, 'memory_list', { limit: 100 });
    const text = result.json.result?.content?.[0]?.text ?? '';
    expect(text).toContain('大きすぎる');
    expect(text).toContain('prefix');
    expect(text).toContain('（fieldChars・length は無い）');
    expect(text).toContain('memory_read');
  });

  it('self_prompt は既定で大きさだけ（本文なし）。full: true は systemPrompt.text を頁送りし、道具は tool で1本ずつ', async () => {
    const app = buildApp();
    const small = await callTool(app, OPERATOR, 'self_prompt', {});
    expect(sc(small).full).toBe(false);
    expect(sc(small).systemPrompt).toEqual({ chars: 5010 });
    expect(sc(small).tools[0].description).toBeUndefined();

    const page1 = await callTool(app, OPERATOR, 'self_prompt', { full: true, length: 100 });
    expect(sc(page1).systemPrompt.text).toHaveLength(100);
    expect(sc(page1).page).toMatchObject({
      target: 'systemPrompt.text',
      returned: 100,
      truncated: true,
      nextOffset: 100,
    });
    expect(sc(page1).tools).toEqual([]);
    expect(sc(page1).toolsPage).toEqual({ total: 1 });
    expect(page1.text).not.toContain('ghp_');
    expect(
      sc(page1).secretScan.hits.some((hit: { rule: string }) => hit.rule.startsWith('github')),
    ).toBe(true);

    const tool = await callTool(app, OPERATOR, 'self_prompt', {
      full: true,
      tool: 'journal_read',
      field: 'inputSchema',
      length: 20,
    });
    expect(sc(tool).page.target).toBe('tools[journal_read].inputSchema');
    expect(sc(tool).tools[0].inputSchema).toHaveLength(20);
    expect(sc(tool).systemPrompt).toEqual({ chars: 5010 });
    const none = await callTool(app, OPERATOR, 'self_prompt', { full: true, tool: 'nope' });
    expect(none.json.result?.isError).toBe(true);
  });

  it('記憶の文書 400・道具 300 の大きい形でも、既定の呼び出しが通り、頁送りで全件が取れる。full: true の各頁にも行は載らない', async () => {
    sessionExtra = {
      memoryInPrompt: {
        documents: Array.from({ length: 400 }, (_, i) => ({
          slug: `doc-${String(i)}`,
          type: 'fact',
          description: `説明${String(i)}。${'あ'.repeat(120)}`,
          chars: 100 + i,
          index: { kind: 'baked', form: 'toc', chars: 20 },
        })),
        omitted: 0,
      },
      tools: Array.from({ length: 300 }, (_, i) => ({
        name: `tool_${String(i)}`,
        description: 'd'.repeat(300),
        inputSchema: { type: 'object' },
        descriptionChars: 300,
        inputSchemaChars: 15,
      })),
    };
    const app = buildApp();

    const first = await callTool(app, OPERATOR, 'self_prompt', {});
    expect(first.json.result?.isError).toBeUndefined();
    expect(sc(first).memoryInPrompt.documents.length).toBeGreaterThan(0);
    expect(sc(first).tools.length).toBeGreaterThan(0);
    expect(sc(first).memoryInPrompt.documentsPage).toMatchObject({
      total: 400,
      offset: 0,
      nextOffset: 50,
    });
    expect(sc(first).toolsPage).toMatchObject({ total: 300, offset: 0, nextOffset: 50 });

    const slugs: string[] = [];
    let docsOffset: number | null = 0;
    while (docsOffset !== null) {
      const page = await callTool(app, OPERATOR, 'self_prompt', { docsOffset, toolsLimit: 1 });
      expect(page.json.result?.isError).toBeUndefined();
      slugs.push(...sc(page).memoryInPrompt.documents.map((d: { slug: string }) => d.slug));
      docsOffset = sc(page).memoryInPrompt.documentsPage.nextOffset;
    }
    expect(slugs).toHaveLength(400);
    expect(new Set(slugs).size).toBe(400);

    const names: string[] = [];
    let toolsOffset: number | null = 0;
    while (toolsOffset !== null) {
      const page = await callTool(app, OPERATOR, 'self_prompt', {
        toolsOffset,
        toolsLimit: 100,
        docsLimit: 1,
      });
      expect(page.json.result?.isError).toBeUndefined();
      names.push(...sc(page).tools.map((t: { name: string }) => t.name));
      toolsOffset = sc(page).toolsPage.nextOffset;
    }
    expect(names).toHaveLength(300);
    expect(new Set(names).size).toBe(300);

    const full = await callTool(app, OPERATOR, 'self_prompt', { full: true, length: 20_000 });
    expect(full.json.result?.isError).toBeUndefined();
    expect(sc(full).memoryInPrompt.documents).toEqual([]);
    expect(sc(full).memoryInPrompt.documentsPage).toEqual({ total: 400 });
    expect(sc(full).toolsPage).toEqual({ total: 300 });
    expect(sc(full).page.truncated).toBe(false);

    const one = await callTool(app, OPERATOR, 'self_prompt', { full: true, tool: 'tool_299' });
    expect(sc(one).tools).toHaveLength(1);
    expect(sc(one).tools[0].description).toHaveLength(300);
  });
});

describe('読み取りの道具: 走査の失敗は結果を返さない', () => {
  it('走査の器が作れず落ちたら、結果を返さずツールエラー。例外の文面は返さない', async () => {
    const poisoned = new Proxy({} as NodeJS.ProcessEnv, {
      ownKeys() {
        throw new Error('LEAK-例外の文面');
      },
    });
    const app = buildApp(poisoned);
    await stores.persona.write('values', 'SEEDMARK-記憶の本文');
    const result = await callTool(app, OPERATOR, 'memory_read', { slug: 'values' });
    expect(result.json.result?.isError).toBe(true);
    expect(result.json.result?.structuredContent).toBeUndefined();
    expect(result.text).not.toContain('SEEDMARK');
    expect(result.text).not.toContain('LEAK');
  });

  it('結果が上限を超えるなら、切らずに狭め方を言って断る', async () => {
    const app = buildApp();
    // 日誌を limit 最大・fieldChars 最大で読むと上限を超える
    for (let i = 0; i < 100; i += 1) {
      await stores.journal.append({
        type: 'exchange',
        with: 'manager',
        role: 'outbound',
        managerId: 'mgr-1',
        text: 'あ'.repeat(4_000),
      });
    }
    const result = await callTool(app, OPERATOR, 'exchanges', { limit: 100, textChars: 4_000 });
    expect(result.json.result?.isError).toBe(true);
    expect(result.json.result?.structuredContent).toBeUndefined();
    expect(result.json.result?.content?.[0]?.text).toContain('大きすぎる');
  });

  it('memory_list は件数が多くても既定の呼び出しで頁が取れ、next を辿ると全件を重複なく読める', async () => {
    const app = buildApp();
    for (let i = 0; i < 700; i += 1) {
      await stores.persona.write(`doc-${String(i).padStart(3, '0')}`, 'x'.repeat(10));
    }
    await stores.persona.write('other', 'y');
    const first = await callTool(app, OPERATOR, 'memory_list');
    expect(first.json.result?.isError).not.toBe(true);
    expect(sc(first).total).toBe(701);
    expect(sc(first).count).toBe(50);
    expect(sc(first).next).toBe(50);

    const slugs: string[] = [];
    let next: number | null = 0;
    while (next !== null) {
      const page = await callTool(app, OPERATOR, 'memory_list', { limit: 100, offset: next });
      expect(page.json.result?.isError).not.toBe(true);
      slugs.push(...sc(page).documents.map((d: { slug: string }) => d.slug));
      next = sc(page).next as number | null;
    }
    expect(slugs).toHaveLength(701);
    expect(new Set(slugs).size).toBe(701);

    const filtered = await callTool(app, OPERATOR, 'memory_list', { prefix: 'oth' });
    expect(sc(filtered).total).toBe(1);
    expect(sc(filtered).next).toBeNull();
    const beyond = await callTool(app, OPERATOR, 'memory_list', { offset: 5_000 });
    expect(sc(beyond).count).toBe(0);
    expect(sc(beyond).next).toBeNull();
  });

  it('memory_read は制御文字だらけの本文でも、JSON にした長さで締めて断らず、nextOffset で全部読める', async () => {
    const app = buildApp();
    const body = '\u0001'.repeat(60_000);
    await stores.persona.write('ctl', body);
    let offset: number | null = 0;
    let read = 0;
    while (offset !== null) {
      const result = await callTool(app, OPERATOR, 'memory_read', {
        slug: 'ctl',
        offset,
        length: 20_000,
      });
      expect(result.json.result?.isError).not.toBe(true);
      expect(sc(result).page.offset).toBe(offset);
      read += sc(result).page.returned as number;
      offset = sc(result).page.nextOffset as number | null;
    }
    expect(read).toBe(60_001);
  });
});
