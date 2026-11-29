import { spawn, type ChildProcess } from 'node:child_process';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

/** The fake MCP servers of the tests. They use no package and fetch nothing. */
export const FIXTURES = fileURLToPath(new URL('../../../test/fixtures/mcp/', import.meta.url));
export const STDIO_SERVER = join(FIXTURES, 'stdio-server.mjs');
export const HTTP_SERVER = join(FIXTURES, 'http-server.mjs');

/** Starts the HTTP fixture on a free port of 127.0.0.1 and returns its address. */
export async function startHttpFixture(args: string[], track: ChildProcess[]): Promise<{ url: string; child: ChildProcess }> {
  const child = spawn(process.execPath, [HTTP_SERVER, '--port', '0', ...args], { stdio: ['ignore', 'pipe', 'inherit'] });
  track.push(child);
  const port = await new Promise<number>((resolve, reject) => {
    let out = '';
    child.stdout?.setEncoding('utf8');
    child.stdout?.on('data', (d: string) => {
      out += d;
      const m = /listening (\d+)/.exec(out);
      if (m) resolve(Number(m[1]));
    });
    child.on('exit', () => reject(new Error('the fixture ended')));
  });
  return { url: `http://127.0.0.1:${port}/mcp`, child };
}

