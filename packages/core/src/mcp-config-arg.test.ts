import { query } from '@anthropic-ai/claude-agent-sdk';
import { PassThrough } from 'node:stream';
import { describe, expect, it } from 'vitest';

import { relocateMcpConfigArgs } from './mcp-config-arg.js';

describe('実物の SDK: mcpServers の資格は argv に載らず、子の stdin の初期化要求で渡る', () => {
  // SDK が資格を載せる口を別の形へ変えたら気づくための歯。
  // 経緯: SDK 0.3.332 までは既定で `--mcp-config <JSON>` として argv に載り、この歯は「args に資格が現れ、
  // relocateMcpConfigArgs で差し替えると消える」を測っていた。0.3.333 で `mcpServersDelivery` の既定が
  // `'initialize'`（stdin で渡す）に変わり、args に資格が現れなくなってこの歯が鳴った（PR #6902）。
  // 守りたいのは「資格が argv（同じ器の他のプロセスから `ps` で読める）に載らない」ことなので、
  // 口の変化に合わせて「args に無い」と「stdin に在る（＝資格が黙って落ちたのではない）」の両方を測る形にした。
  // `'argv'` の口へ戻ったら、args に資格が現れてここが赤になる（そのときは relocateMcpConfigArgs が効いているかを見直す）。
  it('spawnClaudeCodeProcess の args に資格が現れず、stdin へ書かれた初期化要求に資格が載る', async () => {
    let captured: string[] | undefined;
    let stdinText = '';
    let onStdinLine: () => void = () => undefined;
    const stdinLine = new Promise<void>((resolve) => {
      onStdinLine = resolve;
    });
    const q = query({
      prompt: 'x',
      options: {
        pathToClaudeCodeExecutable: '/nonexistent/claude',
        mcpServers: {
          probe: { command: 'x', env: { TOKEN: 'dummy-secret-sdk-tooth' } },
        },
        spawnClaudeCodeProcess: (spawnOptions) => {
          captured = spawnOptions.args;
          const stdin = new PassThrough();
          stdin.on('data', (chunk: Buffer) => {
            stdinText += chunk.toString('utf8');
            if (stdinText.includes('\n')) onStdinLine();
          });
          const stdout = new PassThrough();
          return {
            stdin,
            stdout,
            killed: false,
            exitCode: null,
            signalCode: null,
            kill: () => true,
            on: () => {},
            once: () => {},
            off: () => {},
          };
        },
      },
    });
    // 偽の子は初期化に応えない: 読み切るのを待たず、stdin へ最初の1行が書かれたところで閉じる
    const drained = (async () => {
      try {
        for await (const message of q) void message;
      } catch {
        // 閉じた後の失敗は見たいものではない
      }
    })();
    // 実時間で回して待たない（`wallclock-waits-baseline.json`）: 書かれた瞬間に解ける約束で待つ
    await stdinLine;
    q.close();
    await drained;
    expect(captured).toBeDefined();
    const args = captured as string[];
    expect(args.join('\n')).not.toContain('dummy-secret-sdk-tooth');
    expect(stdinText).toContain('"initialize"');
    expect(stdinText).toContain('dummy-secret-sdk-tooth');
  });
});

const SECRET_JSON = '{"mcpServers":{"x":{"env":{"TOKEN":"dummy-secret-aaa"}}}}';

function recorder(): { written: string[]; write: (json: string) => string } {
  const written: string[] = [];
  return {
    written,
    write: (json) => {
      written.push(json);
      return `/run/mcp-${String(written.length)}.json`;
    },
  };
}

describe('relocateMcpConfigArgs: --mcp-config の JSON を argv から外す', () => {
  it('2引数の形を、書き手が返したパスへ差し替える', () => {
    const r = recorder();
    const out = relocateMcpConfigArgs(
      ['--print', '--mcp-config', SECRET_JSON, '--verbose'],
      r.write,
    );
    expect(out).toEqual(['--print', '--mcp-config', '/run/mcp-1.json', '--verbose']);
    expect(r.written).toEqual([SECRET_JSON]);
    expect(out.join('\n')).not.toContain('dummy-secret-aaa');
  });

  it('`--mcp-config=` の1引数の形も差し替える', () => {
    const r = recorder();
    const out = relocateMcpConfigArgs(['a', `--mcp-config=${SECRET_JSON}`, 'b'], r.write);
    expect(out).toEqual(['a', '--mcp-config=/run/mcp-1.json', 'b']);
    expect(r.written).toEqual([SECRET_JSON]);
    expect(out.join('\n')).not.toContain('dummy-secret-aaa');
  });

  it('--mcp-config が無ければ配列をそのままの中身で返し、何も書かない', () => {
    const r = recorder();
    const args = ['--print', '--model', 'x'];
    expect(relocateMcpConfigArgs(args, r.write)).toEqual(args);
    expect(r.written).toEqual([]);
  });

  it('既にパスのものは触らない（2つの形とも）', () => {
    const r = recorder();
    const args = ['--mcp-config', '/etc/mcp.json', '--mcp-config=/etc/other.json'];
    expect(relocateMcpConfigArgs(args, r.write)).toEqual(args);
    expect(r.written).toEqual([]);
  });

  it('複数あれば全部を処理し、他の引数の順序と値は変えない', () => {
    const r = recorder();
    const second = '{"mcpServers":{"y":{"headers":{"Authorization":"dummy-secret-bbb"}}}}';
    const args = [
      '-p',
      '--mcp-config',
      SECRET_JSON,
      '--x',
      '--mcp-config',
      '/p.json',
      `--mcp-config=${second}`,
      'z',
    ];
    const out = relocateMcpConfigArgs(args, r.write);
    expect(out).toEqual([
      '-p',
      '--mcp-config',
      '/run/mcp-1.json',
      '--x',
      '--mcp-config',
      '/p.json',
      '--mcp-config=/run/mcp-2.json',
      'z',
    ]);
    expect(r.written).toEqual([SECRET_JSON, second]);
    expect(out.join('\n')).not.toContain('dummy-secret');
  });

  it('末尾の値の無い --mcp-config はそのまま残す', () => {
    const r = recorder();
    expect(relocateMcpConfigArgs(['--mcp-config'], r.write)).toEqual(['--mcp-config']);
  });

  it('書き手が投げたら握り潰さず投げる', () => {
    expect(() =>
      relocateMcpConfigArgs(['--mcp-config', SECRET_JSON], () => {
        throw new Error('disk full');
      }),
    ).toThrow('disk full');
  });
});
