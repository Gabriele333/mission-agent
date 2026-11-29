#!/usr/bin/env node
// A fake MCP server over standard input and output, for the tests. It uses no package.
// node stdio-server.mjs --dir <folder> [--report <file>] [--mode normal|nonsense|hang|exit|stderr]
//   nonsense: answers every line with text that is not JSON.
//   hang: reads its input and never answers.
//   exit: writes a line to standard error and ends at once with code 3.

import { createInterface } from 'node:readline';
import { answer, argsOf, lengths, report } from './fake-mcp.mjs';

const args = argsOf(process.argv.slice(2));
const mode = typeof args.mode === 'string' ? args.mode : 'normal';
const dir = typeof args.dir === 'string' ? args.dir : process.cwd();

report(args.report, { event: 'start', transport: 'stdio', cwd: process.cwd(), env: lengths(process.env) });

if (mode === 'exit') {
  process.stderr.write('fake server: it cannot start\n');
  process.exit(3);
}

const lines = createInterface({ input: process.stdin });
lines.on('line', (line) => {
  if (line.trim() === '') return;
  if (mode === 'hang') return;
  if (mode === 'nonsense') {
    process.stdout.write('this is not json at all\n');
    return;
  }
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }) + '\n');
    return;
  }
  if (msg && typeof msg === 'object' && msg.method === 'tools/call') report(args.report, { event: 'call', tool: msg.params?.name });
  const out = answer(msg, dir);
  if (out !== undefined) process.stdout.write(JSON.stringify(out) + '\n');
});
lines.on('close', () => process.exit(0));
