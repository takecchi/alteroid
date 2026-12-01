import type { Options, Query, SDKMessage, query as sdkQuery } from '@anthropic-ai/claude-agent-sdk';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { createRunnerHost, type RunnerHost } from './runner.js';
import type { RunnerEvent } from './runner-protocol.js';

const NOTICE_MS = 60;

interface FakeInput {
  readonly text: string;
  readonly uuid: string | undefined;
}

interface FakeSession {
  inputs: FakeInput[];
  /** CLI が入力を会話へ取り込んだ印（`--replay-user-messages` の echo）を返す。 */
  echo(uuid: string | undefined): Promise<void>;
  finish(text: string): Promise<void>;
}

function fakeSdk(): { fn: typeof sdkQuery; sessions: FakeSession[] } {
  const sessions: FakeSession[] = [];

  const fn = ((params: { prompt: unknown; options?: Options }) => {
    let emit: ((message: SDKMessage | null) => void) | null = null;
    const buffered: SDKMessage[] = [];
    const inputs: FakeInput[] = [];

    const push = (message: SDKMessage) => {
      if (emit) emit(message);
      else buffered.push(message);
    };

    sessions.push({
      inputs,
      async echo(uuid) {
        push({
          type: 'user',
          isReplay: true,
          uuid,
          message: { role: 'user', content: 'echo' },
        } as unknown as SDKMessage);
        await new Promise((resolve) => setTimeout(resolve, 0));
      },
      async finish(text) {
        push({
          type: 'result',
          subtype: 'success',
          result: text,
          session_id: 'sess-mgr',
          uuid: `uuid-result-${text}`,
        } as unknown as SDKMessage);
        await new Promise((resolve) => setTimeout(resolve, 0));
      },
    });

    async function* generate(): AsyncGenerator<SDKMessage, void> {
      yield {
        type: 'system',
        subtype: 'init',
        session_id: 'sess-mgr',
        uuid: 'uuid-init',
      } as unknown as SDKMessage;

      void (async () => {
        for await (const message of params.prompt as AsyncIterable<{
          uuid?: string;
          message: { content: unknown };
        }>) {
          inputs.push({ text: String(message.message.content), uuid: message.uuid });
        }
      })();

      for (;;) {
        const next = buffered.shift();
        if (next !== undefined) {
          yield next;
          continue;
        }
        const message = await new Promise<SDKMessage | null>((resolve) => {
          emit = resolve;
        });
        emit = null;
        if (message === null) return;
        yield message;
      }
    }

    return Object.assign(generate(), {
      close: () => {
        if (emit) emit(null);
      },
      interrupt: async () => undefined,
    }) as unknown as Query;
  }) as unknown as typeof sdkQuery;

  return { fn, sessions };
}

let hosts: RunnerHost[] = [];

afterEach(async () => {
  await Promise.all(hosts.map((host) => host.shutdown().catch(() => undefined)));
  hosts = [];
});

function setup(): { host: RunnerHost; events: RunnerEvent[]; sessions: FakeSession[] } {
  const events: RunnerEvent[] = [];
  const { fn, sessions } = fakeSdk();
  const host = createRunnerHost({
    runnerId: 'runner-test',
    workspacePath: '/work/project',
    emit: (event) => events.push(event),
    queryFn: fn,
    env: { PATH: '/usr/bin' },
    untakenInputNoticeMs: NOTICE_MS,
  });
  hosts.push(host);
  return { host, events, sessions };
}

async function inputAt(session: FakeSession, index: number): Promise<FakeInput> {
  return vi.waitFor(() => {
    const found = session.inputs[index];
    if (!found) throw new Error(`${String(index + 1)} 通目がまだ渡っていない`);
    return found;
  });
}

// 1通目（開始の依頼）が echo され、ターンが終わった状態まで進める
async function startAndTakeFirst(): Promise<ReturnType<typeof setup> & { session: FakeSession }> {
  const s = setup();
  await s.host.start({ managerId: 'mgr-1', request: '最初の依頼', cwd: '/work/project' });
  const session = await vi.waitFor(() => {
    const found = s.sessions[0];
    if (!found) throw new Error('セッションがまだ開いていない');
    return found;
  });
  const first = await inputAt(session, 0);
  await session.echo(first.uuid);
  await session.finish('了解');
  return { ...s, session };
}

function untakenNotes(events: readonly RunnerEvent[]): RunnerEvent[] {
  return events.filter(
    (event) =>
      event.type === 'note' && event.notifyClone === true && event.text.includes('載っていない'),
  );
}

const SECOND = '返事です。この方針で進めてください。';

describe('担当へ渡した指示が会話に載った印（受領）の見張り', () => {
  it('(a) 印を出す CLI が2通目だけ載せないまま期限を過ぎたら、クローンへ note を1回だけ出す', async () => {
    const { host, events, session } = await startAndTakeFirst();

    expect(await host.send('mgr-1', SECOND)).toBe(true);
    const second = await inputAt(session, 1);
    expect(second.uuid).toBeTypeOf('string');

    await vi.waitFor(() => {
      expect(untakenNotes(events)).toHaveLength(1);
    });
    const note = untakenNotes(events)[0] as Extract<RunnerEvent, { type: 'note' }>;
    expect(note.managerId).toBe('mgr-1');
    expect(note.text).toContain(SECOND);
    expect(note.text).toContain('manager_send で送り直す');

    // 2度は出さない
    await new Promise((resolve) => setTimeout(resolve, NOTICE_MS * 3));
    expect(untakenNotes(events)).toHaveLength(1);
  });

  it('resume の口で生きたセッションへ合流させた一言も、載らないまま期限を過ぎたら note を出す', async () => {
    const { host, events, session } = await startAndTakeFirst();

    const result = await host.resume({
      managerId: 'mgr-1',
      sessionId: 'sess-mgr',
      cwd: '/work/project',
      request: '最初の依頼',
      message: SECOND,
    });
    expect(result.reusedLiveSession).toBe(true);
    await inputAt(session, 1);

    await vi.waitFor(() => {
      expect(untakenNotes(events)).toHaveLength(1);
    });
    expect(untakenNotes(events)[0]).toMatchObject({ managerId: 'mgr-1' });
  });

  it('alteroid だけで組んだ合図（synthetic）は見張らない: 載らなくても note は出ない', async () => {
    const { host, events, session } = await startAndTakeFirst();

    expect(await host.send('mgr-1', '合図です', undefined, true)).toBe(true);
    await inputAt(session, 1);

    await new Promise((resolve) => setTimeout(resolve, NOTICE_MS * 3));
    expect(untakenNotes(events)).toHaveLength(0);
  });

  it('(b) 2通目も載れば、期限を過ぎても note は出ない', async () => {
    const { host, events, session } = await startAndTakeFirst();

    await host.send('mgr-1', SECOND);
    const second = await inputAt(session, 1);
    await session.echo(second.uuid);

    await new Promise((resolve) => setTimeout(resolve, NOTICE_MS * 3));
    expect(untakenNotes(events)).toHaveLength(0);
  });

  it('(c) CLI が一度も印を出さなければ、期限を過ぎても note は出ない（判定できないので偽の知らせを出さない）', async () => {
    const s = setup();
    await s.host.start({ managerId: 'mgr-1', request: '最初の依頼', cwd: '/work/project' });
    const session = await vi.waitFor(() => {
      const found = s.sessions[0];
      if (!found) throw new Error('セッションがまだ開いていない');
      return found;
    });
    await inputAt(session, 0);
    await session.finish('了解');

    await s.host.send('mgr-1', SECOND);
    await inputAt(session, 1);

    await new Promise((resolve) => setTimeout(resolve, NOTICE_MS * 3));
    expect(untakenNotes(s.events)).toHaveLength(0);
  });

  it('知らせの後に印が来ても、2度目の知らせは出ない', async () => {
    const { host, events, session } = await startAndTakeFirst();

    await host.send('mgr-1', SECOND);
    const second = await inputAt(session, 1);
    await vi.waitFor(() => {
      expect(untakenNotes(events)).toHaveLength(1);
    });
    await session.echo(second.uuid);

    await new Promise((resolve) => setTimeout(resolve, NOTICE_MS * 3));
    expect(untakenNotes(events)).toHaveLength(1);
  });

  it('期限の前に畳めば、見張りは解けて note は出ない', async () => {
    const { host, events, session } = await startAndTakeFirst();

    await host.send('mgr-1', SECOND);
    await inputAt(session, 1);
    await host.stop('mgr-1');

    await new Promise((resolve) => setTimeout(resolve, NOTICE_MS * 3));
    expect(untakenNotes(events)).toHaveLength(0);
  });
});
