/**
 * The launcher of an MCP server that runs as a command (§A.5). Claude Code starts it in a run,
 * and the harness starts it when it reads the tools of the server. It keeps only PATH, HOME and
 * USER and the variables that the connection names, starts the command in the user's home
 * folder, and passes on its input, its output and its signals.
 *
 *   node launch.js --keep NAME1,NAME2 --cwd <folder> -- <command> <arguments>...
 *
 * The values of the variables come in its own environment, never on its command line. This file
 * imports only the builtins of Node.js and uses only syntax that Node.js can run from the source.
 */
import { spawn } from 'node:child_process';
import { homedir } from 'node:os';

const BASE = ['PATH', 'HOME', 'USER'];
const SIGNALS = ['SIGTERM', 'SIGINT', 'SIGHUP'] as const;

function fail(text: string): never {
  process.stderr.write(`mission-agent launcher: ${text}\n`);
  process.exit(127);
}

const argv = process.argv.slice(2);
const end = argv.indexOf('--');
if (end === -1 || end === argv.length - 1) fail('the command is missing.');
const own = argv.slice(0, end);
const command = argv[end + 1] as string;
const args = argv.slice(end + 2);
let keep: string[] = [];
let cwd = process.env.HOME || homedir();
for (let i = 0; i < own.length; i++) {
  if (own[i] === '--keep') keep = String(own[++i] ?? '').split(',').filter((n) => n !== '');
  else if (own[i] === '--cwd') cwd = String(own[++i] ?? cwd);
  else fail(`the option ${own[i]} is not known.`);
}

const env: Record<string, string> = {};
for (const name of [...BASE, ...keep]) {
  const value = process.env[name];
  if (value !== undefined) env[name] = value;
}

const child = spawn(command, args, { cwd, env, stdio: 'inherit' });
child.on('error', (err) => fail(`the command could not start: ${err.message}`));
for (const s of SIGNALS) {
  process.on(s, () => {
    child.kill(s);
  });
}
child.on('exit', (code, signal) => {
  if (signal !== null) {
    for (const s of SIGNALS) process.removeAllListeners(s);
    process.kill(process.pid, signal);
    return;
  }
  process.exit(code ?? 1);
});
