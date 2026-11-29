import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { launcherArgs, readAddressTools, readCommandTools, toolsOf } from './client.js';
import { startHttpFixture as startFixture, STDIO_SERVER } from './test-helpers.js';

const HOST = { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: tmpdir(), USER: 'tester' };

function folder(): string {
  return mkdtempSync(join(tmpdir(), 'mcp-client-'));
}

function reportOf(file: string): Record<string, unknown>[] {
  if (!existsSync(file)) return [];
  return readFileSync(file, 'utf8')
    .split('\n')
    .filter((l) => l.trim() !== '')
    .map((l) => JSON.parse(l) as Record<string, unknown>);
}

const children: ChildProcess[] = [];
afterEach(() => {
  for (const c of children.splice(0)) c.kill('SIGKILL');
});

function startHttpFixture(args: string[]) {
  return startFixture(args, children);
}

describe('the MCP client of the harness, over standard input and output', () => {
  it('reads the tools of the fixture through the launcher, with only the variables it needs', async () => {
    const dir = folder();
    const report = join(dir, 'report.jsonl');
    const r = await readCommandTools(
      { transport: 'command', command: process.execPath, args: [STDIO_SERVER, '--dir', dir, '--report', report], env: { NOTES_KEY: 'value-of-twenty-chars' } },
      { hostEnv: HOST, cwd: dir },
    );
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.tools.map((t) => t.name)).toEqual(['read_note', 'write_note']);
    expect(r.tools[0]?.readOnlyHint).toBe(true);
    expect(r.tools[1]?.readOnlyHint).toBe(false);
    expect(r.tools[0]?.inputSchema).toMatchObject({ type: 'object', required: ['file'] });
    expect(r.tools[1]?.description).toContain('Writes one note');
    expect(r.serverInfo).toEqual({ name: 'fake-notes', version: '1.0.0' });
    const start = reportOf(report).find((e) => e.event === 'start') as { env: Record<string, number>; cwd: string };
    // The launcher keeps PATH, HOME, USER and the named variable. Node.js may add a few of its own.
    expect(start.env.NOTES_KEY).toBe('value-of-twenty-chars'.length);
    expect(Object.keys(start.env).filter((k) => !['PATH', 'HOME', 'USER', 'NOTES_KEY'].includes(k) && !k.startsWith('__CF'))).toEqual([]);
    expect(start.cwd.endsWith(dir.split('/').pop() as string)).toBe(true);
    // No value is ever on the command line of the launcher.
    expect(launcherArgs({ command: 'x', args: [] }, ['NOTES_KEY'], dir).join(' ')).not.toContain('value-of');
  });

  it('reports a command that does not exist', async () => {
    const r = await readCommandTools({ transport: 'command', command: '/no/such/program', args: [], env: {} }, { hostEnv: HOST, timeoutMs: 5000 });
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.error).toMatch(/ended with the code 127/);
    expect(r.error).toContain('/no/such/program');
  });

  it('reports a server that ends at once, with what it wrote', async () => {
    const r = await readCommandTools({ transport: 'command', command: process.execPath, args: [STDIO_SERVER, '--mode', 'exit'], env: {} }, { hostEnv: HOST, timeoutMs: 5000 });
    expect(r).toEqual({ ok: false, error: expect.stringMatching(/ended with the code 3 before it answered\. It wrote: fake server: it cannot start/) });
  });

  it('reports a server that answers nonsense', async () => {
    const r = await readCommandTools({ transport: 'command', command: process.execPath, args: [STDIO_SERVER, '--mode', 'nonsense'], env: {} }, { hostEnv: HOST, timeoutMs: 5000 });
    expect(r).toEqual({ ok: false, error: expect.stringContaining('a line that is not an MCP message: this is not json at all') });
  });

  it('stops a server that never answers, after the time limit', async () => {
    const started = Date.now();
    const r = await readCommandTools({ transport: 'command', command: process.execPath, args: [STDIO_SERVER, '--mode', 'hang'], env: {} }, { hostEnv: HOST, timeoutMs: 800 });
    expect(r).toEqual({ ok: false, error: 'The server did not answer within 1 second(s).' });
    expect(Date.now() - started).toBeLessThan(6000);
  });

  it('never repeats a value in an error', async () => {
    const r = await readCommandTools(
      { transport: 'command', command: '/no/such/secret-value-12345', args: [], env: { K: 'secret-value-12345' } },
      { hostEnv: HOST, timeoutMs: 5000 },
    );
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.error).not.toContain('secret-value-12345');
    expect(r.error).toContain('[a credential value]');
  });
});

describe('the MCP client of the harness, over HTTP', () => {
  it('reads the tools of the fixture with JSON answers, and sends the headers', async () => {
    const dir = folder();
    const report = join(dir, 'report.jsonl');
    const { url } = await startHttpFixture(['--dir', dir, '--report', report, '--require-header', 'authorization']);
    const r = await readAddressTools({ transport: 'address', url, headers: { Authorization: 'Bearer abcdefghij' } }, { hostEnv: HOST });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.tools.map((t) => t.name)).toEqual(['read_note', 'write_note']);
    const requests = reportOf(report).filter((e) => e.event === 'request') as { method: string; headers: Record<string, number> }[];
    expect(requests.map((x) => x.method)).toEqual(['POST', 'POST', 'POST', 'DELETE']);
    expect(requests.every((x) => x.headers.authorization === 'Bearer abcdefghij'.length)).toBe(true);
    // The session of the server and the protocol version go with every request after the first.
    expect(requests[1]?.headers['mcp-session-id']).toBeGreaterThan(0);
    expect(requests[2]?.headers['mcp-protocol-version']).toBe('2025-06-18'.length);
  });

  it('reads answers that come as server-sent events', async () => {
    const { url } = await startHttpFixture(['--dir', folder(), '--sse']);
    const r = await readAddressTools({ transport: 'address', url, headers: {} }, { hostEnv: HOST });
    expect(r.ok && r.tools.length).toBe(2);
  });

  it('reports a refused header without the value, and says that a sign-in is not supported', async () => {
    const { url } = await startHttpFixture(['--dir', folder(), '--require-header', 'x-api-key']);
    const r = await readAddressTools({ transport: 'address', url, headers: { Authorization: 'Bearer abcdefghij' } }, { hostEnv: HOST });
    expect(r).toEqual({ ok: false, error: expect.stringMatching(/status 401\. A header may be missing or wrong\. A server that needs a sign-in in a browser is not supported/) });
  });

  it('reports an address where nothing listens', async () => {
    const r = await readAddressTools({ transport: 'address', url: 'http://127.0.0.1:9/mcp', headers: {} }, { hostEnv: HOST, timeoutMs: 3000 });
    expect(r).toEqual({ ok: false, error: expect.stringContaining('The address cannot be reached') });
  });

  it('reports an answer that is not MCP, and a server that hangs', async () => {
    const page = async () => new Response('<html>hello</html>', { status: 200, headers: { 'content-type': 'text/html' } });
    const r = await readAddressTools({ transport: 'address', url: 'https://example.test/mcp', headers: {} }, { hostEnv: HOST, fetchFn: page as typeof fetch });
    expect(r).toEqual({ ok: false, error: expect.stringContaining('the type text/html, which is not an MCP answer') });
    const hang = (_u: unknown, init?: RequestInit) =>
      new Promise<Response>((_, reject) => init?.signal?.addEventListener('abort', () => reject(new Error('aborted'))));
    const h = await readAddressTools({ transport: 'address', url: 'https://example.test/mcp', headers: {} }, { hostEnv: HOST, fetchFn: hang as typeof fetch, timeoutMs: 300 });
    expect(h).toEqual({ ok: false, error: 'The server did not answer within 1 second(s).' });
  });
});

describe('the limits on a list of tools', () => {
  it('keeps 100 tools, cuts a long description, drops a large input shape and skips a repeated name', () => {
    const many = Array.from({ length: 105 }, (_, i) => ({ name: `t${i}`, description: i === 0 ? 'x'.repeat(2500) : 'd', inputSchema: i === 1 ? { big: 'y'.repeat(20000) } : { type: 'object' } }));
    const r = toolsOf([{ tools: [...many, { name: 't0' }] }]);
    expect(r.tools).toHaveLength(100);
    expect(r.tools[0]?.description).toHaveLength(2000);
    expect(r.tools[1]?.inputSchema).toBeNull();
    expect(r.notes.join(' ')).toMatch(/was cut to 2000 characters.*larger than 16 KB.*has 105 tools/);
  });

  it('refuses a list without names', () => {
    expect(() => toolsOf([{ tools: [{ description: 'no name' }] }])).toThrow(/without a valid name/);
    expect(() => toolsOf([{ nothing: true }])).toThrow(/no list of tools/);
  });
});

describe('the launcher', () => {
  it('passes on the exit code and keeps only the named variables', async () => {
    const dir = folder();
    const out = join(dir, 'env.json');
    writeFileSync(join(dir, 'print.mjs'), `import { writeFileSync } from 'node:fs'; writeFileSync(${JSON.stringify(out)}, JSON.stringify({ env: Object.keys(process.env).sort(), cwd: process.cwd() })); process.exit(5);`);
    const child = spawn(process.execPath, launcherArgs({ command: process.execPath, args: [join(dir, 'print.mjs')] }, ['KEEP_ME'], dir), {
      env: { PATH: HOST.PATH, HOME: dir, USER: 'tester', KEEP_ME: 'a', DROP_ME: 'b', CLAUDE_CODE_MESSAGING_TOKEN: 'c' },
      stdio: 'ignore',
    });
    const code = await new Promise<number | null>((resolve) => child.on('exit', (c) => resolve(c)));
    expect(code).toBe(5);
    const seen = JSON.parse(readFileSync(out, 'utf8')) as { env: string[]; cwd: string };
    expect(seen.env.filter((k) => !k.startsWith('__CF'))).toEqual(['HOME', 'KEEP_ME', 'PATH', 'USER']);
    expect(seen.cwd.endsWith(dir.split('/').pop() as string)).toBe(true);
  });
});
