import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir, userInfo } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createHarness, type Harness, type HarnessOptions } from '../harness/index.js';
import { scriptedQuery, simpleAnswers } from '../harness/test-helpers.js';
import { clientSecretId, refreshTokenId, writeAccount } from '../integrations/google/accounts.js';
import { accountOf } from '../integrations/google/test-helpers.js';
import { writeXAccount, xClientSecretId, xRefreshTokenId } from '../integrations/x/accounts.js';
import { xAccountOf } from '../integrations/x/test-helpers.js';
import { pathsFor } from '../paths.js';
import { createMemorySecretStore, MODEL_API_KEY, TELEGRAM_BOT_TOKEN } from '../secrets/index.js';
import type { SecretStore } from '../types.js';
import { main, type CliIo } from './main.js';

let tmp: string;
let root: string;
let secrets: SecretStore;
let harnesses: Harness[];
/** The addresses that a command opened with the default opener of these tests. No test opens a browser. */
let opened: string[];
/** The options of each harness that a command built. */
let built: HarnessOptions[];

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), 'mission-agent-cli-'));
  root = join(tmp, 'root');
  secrets = createMemorySecretStore();
  harnesses = [];
  opened = [];
  built = [];
});

afterEach(async () => {
  for (const h of harnesses) await h.stop();
  rmSync(tmp, { recursive: true, force: true });
});

interface Run {
  code: number;
  out: string;
  err: string;
}

function capture(): { stream: PassThrough; text: () => string } {
  const stream = new PassThrough();
  let text = '';
  stream.on('data', (d: Buffer) => (text += d.toString()));
  return { stream, text: () => text };
}

function makeHarness(options: HarnessOptions): Harness {
  built.push(options);
  // A short wait for an open page, so the open at the start happens within a test.
  const h = createHarness({ openWaitMs: 150, ...options, secretStore: secrets, queryFn: scriptedQuery(simpleAnswers()).queryFn, log: () => {} });
  harnesses.push(h);
  return h;
}

async function run(args: string[], extra: Partial<CliIo> & { input?: string } = {}): Promise<Run> {
  const out = capture();
  const err = capture();
  const stdin = new PassThrough();
  if (extra.input !== undefined) stdin.end(extra.input);
  const code = await main(args, {
    stdout: out.stream,
    stderr: err.stream,
    stdin,
    secretStore: () => secrets,
    createHarness: makeHarness,
    // A test never asks the real repository for its releases.
    releaseCheck: async () => ({ ok: true, current: '0.1.0', latest: '0.1.0', newer: false }),
    // A test never opens a browser, and never depends on the screen of the computer it runs on.
    openUrl: async (url) => void opened.push(url),
    screenProblem: () => undefined,
    ...extra,
  });
  return { code, out: out.text(), err: err.text() };
}

/** Waits until the condition holds, for at most five seconds. */
async function waitUntil(condition: () => boolean): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error('The condition did not hold within five seconds.');
    await new Promise((r) => setTimeout(r, 20));
  }
}

describe('help and wrong input', () => {
  it('prints the help with exit code 0', async () => {
    const r = await run(['--help']);
    expect(r.code).toBe(0);
    expect(r.out).toContain('Usage: mission-agent <command>');
    expect(r.out).toContain('secret set <id>');
  });

  it('fails with a plain message and no stack trace for an unknown command or option', async () => {
    const a = await run(['fly']);
    expect(a.code).toBe(2);
    expect(a.err).toBe('Unknown command "fly". Run "mission-agent --help" to see the commands.\n');
    const b = await run(['status', '--color']);
    expect(b.code).toBe(2);
    expect(b.err).toContain("Unknown option '--color'");
    expect(b.err).not.toContain('    at ');
    const c = await run(['status', '--name', 'x', '--root', root]);
    expect(c.code).toBe(2);
    expect(c.err).toContain('The option --name is not used by the status command.');
  });
});

describe('init', () => {
  it('creates agent.yaml and the folders, and refuses to overwrite it', async () => {
    const r = await run(['init', '--name', 'Ada', '--root', root]);
    expect(r.code).toBe(0);
    expect(r.out).toContain(`Created ${join(root, 'agent.yaml')} for the agent "Ada".`);
    // The default model login is the user's own Claude plan.
    expect(r.out).toContain(`CLAUDE_CONFIG_DIR="${join(root, 'state', 'claude')}"`);
    expect(r.out).not.toContain(`secret set ${MODEL_API_KEY}`);
    expect(readFileSync(join(root, 'agent.yaml'), 'utf8')).toContain('agent_name: Ada');
    expect(readFileSync(join(root, 'agent.yaml'), 'utf8')).toContain('model_login: subscription');
    expect(existsSync(join(root, 'missions', 'sys-general', 'manifest.yaml'))).toBe(true);

    const again = await run(['init', '--name', 'Bob', '--root', root]);
    expect(again.code).toBe(1);
    expect(again.err).toContain('already exists. Nothing was changed.');
    expect(readFileSync(join(root, 'agent.yaml'), 'utf8')).toContain('agent_name: Ada');
  });

  it('needs the Telegram user id for the Telegram surface', async () => {
    const r = await run(['init', '--name', 'Ada', '--surface', 'telegram', '--root', root]);
    expect(r.code).toBe(2);
    expect(r.err).toContain('--telegram-user-id');
    expect(existsSync(join(root, 'agent.yaml'))).toBe(false);
    const ok = await run(['init', '--name', 'Ada', '--surface', 'telegram', '--telegram-user-id', '4242', '--login', 'subscription', '--root', root]);
    expect(ok.code).toBe(0);
    expect(ok.out).toContain(`mission-agent secret set ${TELEGRAM_BOT_TOKEN}`);
    expect(ok.out).toContain('CLAUDE_CONFIG_DIR');
  });

  it('writes the api_key login when asked, and says how to store the key', async () => {
    const r = await run(['init', '--name', 'Ada', '--login', 'api_key', '--root', root]);
    expect(r.code).toBe(0);
    expect(r.out).toContain(`mission-agent secret set ${MODEL_API_KEY} --root "${root}"`);
    expect(readFileSync(join(root, 'agent.yaml'), 'utf8')).toContain('model_login: api_key');
    const wrong = await run(['init', '--name', 'Ada', '--login', 'plan', '--root', join(root, 'other')]);
    expect(wrong.code).toBe(2);
    expect(wrong.err).toContain('--login must be subscription or api_key');
  });

  it('needs a name', async () => {
    const r = await run(['init', '--root', root]);
    expect(r.code).toBe(2);
    expect(r.err).toContain('init needs the agent name');
  });
});

describe('status', () => {
  it('works when the harness is stopped', async () => {
    await run(['init', '--name', 'Ada', '--root', root]);
    const r = await run(['status', '--root', root]);
    expect(r.code).toBe(0);
    expect(r.out).toContain('The harness is not running');
    expect(r.out).toMatch(/sys-general\s+active\s+version 1/);
  });

  it('asks the running harness', async () => {
    await run(['init', '--name', 'Ada', '--login', 'subscription', '--root', root]);
    const h = makeHarness({ root });
    await h.start();
    const r = await run(['status', '--root', root]);
    expect(r.code).toBe(0);
    expect(r.out).toContain(`The harness is running for ${root} (process ${process.pid}`);
    expect(r.out).toContain('It is not paused.');
    expect(r.out).toContain('sys-mission-admin');
  });
});

describe('secret', () => {
  it('sets, lists and deletes a value without printing it, with the harness stopped', async () => {
    await run(['init', '--name', 'Ada', '--login', 'api_key', '--root', root]);
    const set = await run(['secret', 'set', MODEL_API_KEY, '--root', root], { input: 'sk-test-value\n' });
    expect(set.code).toBe(0);
    expect(set.out).toBe(`Stored a value for ${MODEL_API_KEY}.\n`);
    expect(await secrets.get(MODEL_API_KEY)).toBe('sk-test-value');

    const list = await run(['secret', 'list', '--root', root]);
    expect(list.code).toBe(0);
    expect(list.out).toContain(MODEL_API_KEY);
    expect(list.out).not.toContain('sk-test-value');

    const del = await run(['secret', 'delete', MODEL_API_KEY, '--root', root]);
    expect(del.code).toBe(0);
    expect(await secrets.has(MODEL_API_KEY)).toBe(false);
  });

  it('tells a running harness to read the value again, and lists what it requires', async () => {
    await run(['init', '--name', 'Ada', '--login', 'api_key', '--root', root]);
    const h = makeHarness({ root });
    await h.start();
    // The api_key login has no key yet, so the harness is paused.
    expect(h.status().paused).toBe(true);
    const set = await run(['secret', 'set', MODEL_API_KEY, '--root', root], { input: 'sk-test-value\n' });
    expect(set.code).toBe(0);
    expect(set.out).toContain('The running harness has read the credential again.');
    expect(set.out).not.toContain('sk-test-value');
    const list = await run(['secret', 'list', '--root', root]);
    expect(list.out).toContain(MODEL_API_KEY);
  });

  it('lists the Keychain items of the Google accounts with whether a value is present, and never a value', async () => {
    await run(['init', '--name', 'Ada', '--login', 'api_key', '--root', root]);
    writeAccount(pathsFor(root), accountOf('work', { gmail: 'read', calendar: 'read' }));
    writeAccount(pathsFor(root), accountOf('home', { calendar: 'write' }));
    await secrets.set(refreshTokenId('work'), 'refresh-token-value-123');
    await secrets.set(clientSecretId('work'), 'client-secret-value-456');
    const list = await run(['secret', 'list', '--root', root]);
    expect(list.code).toBe(0);
    expect(list.out).toContain('The Keychain items of the Google accounts.');
    expect(list.out).toMatch(new RegExp(`${refreshTokenId('work').replace(/\./g, '\\.')} +present`));
    expect(list.out).toMatch(new RegExp(`${clientSecretId('work').replace(/\./g, '\\.')} +present`));
    expect(list.out).toMatch(new RegExp(`${refreshTokenId('home').replace(/\./g, '\\.')} +missing: sign in on the page of the account`));
    expect(list.out).not.toContain(clientSecretId('home'));
    expect(list.out).not.toContain('refresh-token-value-123');
    expect(list.out).not.toContain('client-secret-value-456');
  });

  it('lists the Keychain items of the X accounts the same way (§A.7)', async () => {
    await run(['init', '--name', 'Ada', '--login', 'api_key', '--root', root]);
    writeXAccount(pathsFor(root), xAccountOf('news'));
    writeXAccount(pathsFor(root), xAccountOf('bot', { clientId: 'web-client' }));
    await secrets.set(xRefreshTokenId('news'), 'x-refresh-token-value-123');
    await secrets.set(xClientSecretId('bot'), 'x-client-secret-value-456');
    const list = await run(['secret', 'list', '--root', root]);
    expect(list.code).toBe(0);
    expect(list.out).toContain('The Keychain items of the X accounts.');
    expect(list.out).toMatch(/credential:x_news\.refresh_token +present/);
    expect(list.out).toMatch(/credential:x_bot\.refresh_token +missing: sign in on the page of the account/);
    expect(list.out).toMatch(/credential:x_bot\.client_secret +present/);
    expect(list.out).not.toContain('x-refresh-token-value-123');
    expect(list.out).not.toContain('x-client-secret-value-456');
  });

  it('refuses a wrong id with a plain message', async () => {
    const r = await run(['secret', 'set', 'nope', '--root', root], { input: 'x\n' });
    expect(r.code).toBe(1);
    expect(r.err).not.toContain('    at ');
    expect(r.err.length).toBeGreaterThan(0);
  });
});

describe('start', () => {
  it('starts, says how to chat, and stops on the signal', async () => {
    await run(['init', '--name', 'Ada', '--login', 'subscription', '--root', root]);
    let release: (s: string) => void = () => {};
    const signal = new Promise<string>((r) => (release = r));
    const pending = run(['start', '--root', root], { waitForSignal: () => signal });
    await new Promise((r) => setTimeout(r, 200));
    expect(existsSync(join(root, 'state', 'server'))).toBe(true);
    // The harness that start runs serves the two pages.
    const info = JSON.parse(readFileSync(join(root, 'state', 'server'), 'utf8')) as { port: number; token: string };
    for (const path of ['/setup', '/dashboard']) {
      const page = await fetch(`http://127.0.0.1:${info.port}${path}`, { headers: { authorization: `Bearer ${info.token}` } });
      expect(page.status).toBe(200);
      expect(page.headers.get('content-security-policy')).toContain("script-src 'self'");
    }
    release('SIGINT');
    const r = await pending;
    expect(r.code).toBe(0);
    expect(r.out).toContain('It is not paused.');
    expect(r.out).toContain(`mission-agent chat --root "${root}"`);
    expect(r.out).toContain('The harness has stopped.');
    expect(existsSync(join(root, 'state', 'server'))).toBe(false);
  });

  it('opens the dashboard once at the start when no page is open, with the opener of the dashboard command', async () => {
    await run(['init', '--name', 'Ada', '--login', 'subscription', '--root', root]);
    let release: (s: string) => void = () => {};
    const signal = new Promise<string>((r) => (release = r));
    const pending = run(['start', '--root', root], { waitForSignal: () => signal });
    await waitUntil(() => opened.length === 1);
    const info = JSON.parse(readFileSync(join(root, 'state', 'server'), 'utf8')) as { port: number; token: string };
    expect(opened).toEqual([`http://127.0.0.1:${info.port}/dashboard?token=${info.token}`]);
    expect(built[0]?.openAtStart).toBe(true);
    release('SIGINT');
    expect((await pending).code).toBe(0);
  });

  it('opens nothing with --no-open, and opens nothing when no screen session exists', async () => {
    await run(['init', '--name', 'Ada', '--login', 'subscription', '--root', root]);
    let release: (s: string) => void = () => {};
    let signal = new Promise<string>((r) => (release = r));
    let pending = run(['start', '--no-open', '--root', root], { waitForSignal: () => signal });
    await waitUntil(() => harnesses.length === 1);
    expect(await harnesses[0]!.openAtStart()).toEqual({ outcome: 'skipped', reason: 'the start command has --no-open' });
    release('SIGINT');
    let r = await pending;
    expect(r.code).toBe(0);
    expect(opened).toEqual([]);

    signal = new Promise<string>((res) => (release = res));
    pending = run(['start', '--root', root], { waitForSignal: () => signal, screenProblem: () => 'the harness runs in an SSH session' });
    await waitUntil(() => harnesses.length === 2);
    expect(await harnesses[1]!.openAtStart()).toEqual({ outcome: 'failed', reason: 'the harness runs in an SSH session' });
    release('SIGINT');
    r = await pending;
    expect(r.code).toBe(0);
    expect(opened).toEqual([]);
  });

  it('opens nothing while a run of the maintenance program holds its lock', async () => {
    await run(['init', '--name', 'Ada', '--login', 'subscription', '--root', root]);
    const home = join(tmp, 'home');
    mkdirSync(home, { recursive: true });
    // The parent process stands for the maintenance program: it runs, and it is not this process.
    writeFileSync(join(home, 'maintenance.lock'), JSON.stringify({ pid: process.ppid, startedAt: new Date().toISOString() }));
    let release: (s: string) => void = () => {};
    const signal = new Promise<string>((r) => (release = r));
    const pending = run(['start', '--root', root], { waitForSignal: () => signal, home });
    await waitUntil(() => harnesses.length === 1);
    const r = await harnesses[0]!.openAtStart();
    expect(r.outcome).toBe('skipped');
    expect(r.outcome === 'skipped' ? r.reason : '').toContain(`a run of the maintenance program holds its lock (process ${process.ppid})`);
    release('SIGINT');
    await pending;
    expect(opened).toEqual([]);
  });

  it('refuses when another harness runs for the root', async () => {
    await run(['init', '--name', 'Ada', '--login', 'subscription', '--root', root]);
    const h = makeHarness({ root });
    await h.start();
    const r = await run(['start', '--root', root], { waitForSignal: () => Promise.resolve('SIGINT') });
    expect(r.code).toBe(1);
    expect(r.err).toContain('Another harness is already running');
  });
});

describe('end-page-sessions', () => {
  it('ends every page session through the running harness, and in the database when it is stopped', async () => {
    await run(['init', '--name', 'Ada', '--login', 'subscription', '--root', root]);
    const h = makeHarness({ root });
    await h.start();
    h.pageSessions.create();
    h.pageSessions.create();
    let r = await run(['end-page-sessions', '--root', root]);
    expect(r.code).toBe(0);
    expect(r.out).toContain('Ended 2 page sessions.');
    expect(h.pageSessions.count()).toBe(0);
    expect(h.store.listChanges({ section: 'admin' })[0]).toMatchObject({ source: 'command', action: 'end-page-sessions' });

    h.pageSessions.create();
    await h.stop();
    r = await run(['end-page-sessions', '--root', root]);
    expect(r.code).toBe(0);
    expect(r.out).toContain('Ended 1 page session.');
    const again = makeHarness({ root });
    await again.start();
    expect(again.pageSessions.count()).toBe(0);
  });
});

describe('other commands', () => {
  it('login-help shows the sign-in command with the real folder and the API key way', async () => {
    const r = await run(['login-help', '--root', root]);
    expect(r.code).toBe(0);
    expect(r.out).toContain(`CLAUDE_CONFIG_DIR="${join(root, 'state', 'claude')}"`);
    expect(r.out).toContain(`mission-agent secret set ${MODEL_API_KEY}`);
  });

  it('chat says that the harness is not running', async () => {
    const r = await run(['chat', '--root', root]);
    expect(r.code).toBe(1);
    expect(r.out).toContain('The harness is not running.');
  });
});

describe('setup and dashboard', () => {
  it('say that the harness is not running, and tell the user to start it', async () => {
    for (const cmd of ['setup', 'dashboard']) {
      const opened: string[] = [];
      const r = await run([cmd, '--root', root], { openUrl: async (u) => void opened.push(u) });
      expect(r.code).toBe(1);
      expect(r.out).toContain(`The harness is not running for ${root}`);
      expect(r.out).toContain(`mission-agent start --root "${root}"`);
      expect(opened).toEqual([]);
    }
  });

  it('open the page of the running harness with the token, or print the address with --no-open', async () => {
    const h = makeHarness({ root });
    await h.start();
    const info = JSON.parse(readFileSync(join(root, 'state', 'server'), 'utf8')) as { port: number; token: string };
    for (const [cmd, path] of [
      ['settings', '/settings'],
      // setup is the older name of settings: it opens the Settings page too.
      ['setup', '/settings'],
      ['dashboard', '/dashboard'],
    ] as const) {
      const opened: string[] = [];
      const r = await run([cmd, '--root', root], { openUrl: async (u) => void opened.push(u) });
      expect(r.code).toBe(0);
      expect(opened).toEqual([`http://127.0.0.1:${info.port}${path}?token=${info.token}`]);
      expect(r.out).not.toContain(info.token);
      const printed = await run([cmd, '--no-open', '--root', root], {
        openUrl: async () => {
          throw new Error('must not open');
        },
      });
      expect(printed.code).toBe(0);
      expect(printed.out).toContain(`http://127.0.0.1:${info.port}${path}?token=${info.token}`);
    }
    const wrong = await run(['status', '--no-open', '--root', root]);
    expect(wrong.code).toBe(2);
  });
});

describe('service', () => {
  function fakeService(calls: string[][], extra: Partial<NonNullable<CliIo['serviceOptions']>> = {}): NonNullable<CliIo['serviceOptions']> {
    const cli = join(tmp, 'dist', 'cli.js');
    mkdirSync(join(tmp, 'dist'), { recursive: true });
    writeFileSync(cli, '// built\n');
    return {
      cliPath: cli,
      uid: 501,
      envPath: '/usr/bin:/bin',
      launchAgentsDir: join(tmp, 'LaunchAgents'),
      launchctl: async (args) => {
        calls.push(args);
        return args[0] === 'print' ? { code: 113, stdout: '', stderr: 'Could not find service' } : { code: 0, stdout: '', stderr: '' };
      },
      ...extra,
    };
  }

  it('needs --root, because the root folder is never assumed', async () => {
    for (const sub of ['install', 'uninstall', 'status']) {
      const calls: string[][] = [];
      const r = await run(['service', sub], { serviceOptions: fakeService(calls) });
      expect(r.code).toBe(2);
      expect(r.err).toContain(`service ${sub} needs the agent's root folder`);
      expect(calls).toEqual([]);
    }
  });

  it('install prints what it writes before it writes it, then loads it', async () => {
    const calls: string[][] = [];
    const options = fakeService(calls);
    const r = await run(['service', 'install', '--root', root], { serviceOptions: options });
    expect(r.code).toBe(0);
    const plist = readdirSync(join(tmp, 'LaunchAgents'))[0] ?? '';
    const plistPath = join(tmp, 'LaunchAgents', plist);
    expect(r.out).toContain(`The service for the root folder ${root}:`);
    expect(r.out).toContain(`File:     ${plistPath}`);
    expect(r.out.indexOf('File:')).toBeLessThan(r.out.indexOf('The service is installed and loaded.'));
    expect(calls).toEqual([
      ['print', `gui/501/${plist.replace(/\.plist$/, '')}`],
      ['bootstrap', 'gui/501', plistPath],
      ['print', `gui/501/${plist.replace(/\.plist$/, '')}`],
      ['kickstart', `gui/501/${plist.replace(/\.plist$/, '')}`],
    ]);
    expect(readFileSync(plistPath, 'utf8')).toContain(`<string>${root}</string>`);

    const status = await run(['service', 'status', '--root', root], { serviceOptions: options });
    expect(status.out).toContain('(present)');
    expect(status.out).toContain('launchd:  not loaded');

    const removed = await run(['service', 'uninstall', '--root', root], { serviceOptions: options });
    expect(removed.code).toBe(0);
    expect(removed.out).toContain('The service is removed.');
    expect(existsSync(plistPath)).toBe(false);
  });

  it('install refuses while a harness for the root runs in the foreground, and when cli.js is missing', async () => {
    const h = makeHarness({ root });
    await h.start();
    const calls: string[][] = [];
    const r = await run(['service', 'install', '--root', root], { serviceOptions: fakeService(calls) });
    expect(r.code).toBe(1);
    expect(r.err).toContain(`A harness for ${root} runs in the foreground (process ${process.pid}). Stop it first`);
    expect(calls.some((c) => c[0] === 'bootstrap')).toBe(false);
    await h.stop();

    const missing = await run(['service', 'install', '--root', root], { serviceOptions: fakeService([], { cliPath: join(tmp, 'nope', 'cli.js') }) });
    expect(missing.code).toBe(1);
    expect(missing.err).toContain('cannot be found. Build it first with: npm run build');
  });
});

describe('--version', () => {
  it('prints the version of the program folder', async () => {
    const dir = join(tmp, 'app');
    mkdirSync(dir);
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ version: '3.4.5' }));
    expect(await run(['--version'], { programDir: dir })).toEqual({ code: 0, out: '3.4.5\n', err: '' });
    const real = await run(['--version']);
    expect(real.out).toMatch(/^\d+\.\d+\.\d+\n$/);
  });
});

describe('library', () => {
  const ID = 'm_4t8kx2n7w9qd';
  let library: string;

  beforeEach(() => {
    library = join(tmp, 'library');
    mkdirSync(join(library, 'morning-news'), { recursive: true });
    writeFileSync(
      join(library, 'morning-news', 'manifest.yaml'),
      [
        `id: ${ID}`,
        'name: morning-news',
        'description: Sends a short summary of the news every morning',
        'version: 1',
        'status: active',
        'triggers:',
        '  - use: trigger:cron',
        '    at: "0 7 * * *"',
        'tools:',
        '  - tool:web_search',
        'context:',
        '  instructions: |',
        '    You are my news editor.',
        '    Done well means: five links.',
        'signals: []',
        'gates: []',
        '',
      ].join('\n'),
    );
    writeFileSync(join(library, 'morning-news', 'README.md'), '# Morning news\n');
  });

  const lib = () => ({ libraryDir: library });

  it('lists the published missions and says which ones the agent has', async () => {
    await run(['init', '--name', 'Ada', '--root', root]);
    const before = await run(['library', 'list', '--root', root], lib());
    expect(before.code).toBe(0);
    expect(before.out).toContain('morning-news  no    Sends a short summary of the news every morning');
    expect(before.out).toContain(`Add one with: mission-agent library add <name> --root "${root}"`);
    await run(['library', 'add', 'morning-news', '--yes', '--root', root], lib());
    expect((await run(['library', 'list', '--root', root], lib())).out).toContain('morning-news  yes   Sends');
  });

  it('shows the mission, asks, and copies it only after a yes', async () => {
    await run(['init', '--name', 'Ada', '--root', root]);
    const no = await run(['library', 'add', 'morning-news', '--root', root], { ...lib(), input: 'n\n' });
    expect(no.code).toBe(0);
    expect(no.out).toContain(`Mission morning-news (${ID}): Sends a short summary of the news every morning`);
    expect(no.out).toContain('    You are my news editor.');
    expect(no.out).toContain('    Done well means: five links.');
    expect(no.out).toContain('tool:web_search');
    expect(no.err).toBe('Add this mission? [y/N] ');
    expect(no.out).toContain('Nothing was changed.');
    // Since 0.2.9 a mission's folder is named after the mission (§A.4).
    expect(no.out).toContain(`It is copied to ${join(root, 'missions', 'morning-news')}.`);
    expect(existsSync(join(root, 'missions', ID))).toBe(false);
    expect(existsSync(join(root, 'missions', 'morning-news'))).toBe(false);

    // Input that ends without an answer is a no.
    const silent = await run(['library', 'add', 'morning-news', '--root', root], { ...lib(), input: '' });
    expect(silent.out).toContain('Nothing was changed.');

    const yes = await run(['library', 'add', 'morning-news', '--root', root], { ...lib(), input: 'y\n' });
    expect(yes.code).toBe(0);
    expect(yes.out).toContain('Added the mission morning-news.');
    expect(yes.out).toContain('The harness loads it at its next start.');
    expect(readFileSync(join(root, 'missions', 'morning-news', 'manifest.yaml'), 'utf8')).toContain('name: morning-news');
    expect(existsSync(join(root, 'missions', 'morning-news', 'memory', 'MEMORY.md'))).toBe(true);
    expect(existsSync(join(root, 'missions', 'morning-news', 'README.md'))).toBe(true);
    const status = await run(['status', '--root', root]);
    expect(status.out).toContain('morning-news');
    expect(status.out).not.toContain('Manifests that are not loaded');
  });

  it('refuses a second copy, an unknown name, a root folder that is no agent, and a missing library', async () => {
    const noAgent = await run(['library', 'add', 'morning-news', '--yes', '--root', root], lib());
    expect(noAgent.code).toBe(1);
    expect(noAgent.err).toContain('is not the root folder of an agent yet');

    await run(['init', '--name', 'Ada', '--root', root]);
    expect((await run(['library', 'add', 'morning-news', '--yes', '--root', root], lib())).code).toBe(0);
    const twice = await run(['library', 'add', 'morning-news', '--yes', '--root', root], lib());
    expect(twice.code).toBe(1);
    expect(twice.err).toContain(`This agent already has a mission with the id ${ID}`);
    expect(twice.err).not.toContain('    at ');

    const unknown = await run(['library', 'add', 'nope', '--root', root], lib());
    expect(unknown.code).toBe(1);
    expect(unknown.err).toContain('The mission library has no mission "nope".');
    expect((await run(['library', 'add', '--root', root], lib())).code).toBe(2);
    expect((await run(['library', 'remove', 'x', '--root', root], lib())).code).toBe(2);

    const missing = await run(['library', 'list', '--root', root], { libraryDir: join(tmp, 'none') });
    expect(missing.code).toBe(1);
    expect(missing.err).toContain('does not exist');
  });

  it('is loaded by a running harness without a restart', async () => {
    await run(['init', '--name', 'Ada', '--login', 'subscription', '--root', root]);
    let stop: (signal: string) => void = () => {};
    const started = run(['start', '--root', root], { waitForSignal: () => new Promise((r) => (stop = r)) });
    try {
      await waitUntil(() => harnesses.length === 1 && harnesses[0]?.status().running === true);
      const added = await run(['library', 'add', 'morning-news', '--yes', '--root', root], lib());
      expect(added.out).toContain('The running harness loads it within a few seconds.');
      await waitUntil(() => harnesses[0]?.registry.get(ID) !== undefined);
    } finally {
      stop('SIGINT');
      await started;
    }
  });
});

describe('the commands of the maintenance program', () => {
  /** An installed program: `<home>/app` with its version and a built maintenance program. */
  function installedProgram(version = '0.2.0'): { home: string; dir: string } {
    const home = join(tmp, 'home', '.mission-agent');
    const dir = join(home, 'app');
    mkdirSync(join(dir, 'dist', 'maintenance'), { recursive: true });
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'mission-agent', version }));
    writeFileSync(join(dir, 'dist', 'maintenance', 'main.js'), '// the maintenance program\n');
    mkdirSync(join(home, 'bin'), { recursive: true });
    writeFileSync(join(home, 'bin', 'mission-agent'), '#!/bin/sh\nexec node app/dist/cli.js "$@"\n');
    return { home, dir };
  }

  it('refuses update, repair and uninstall in a development copy', async () => {
    for (const command of ['update', 'repair', 'uninstall']) {
      const r = await run([command, '--root', root], { home: null });
      expect(r.code, command).toBe(1);
      expect(r.err).toContain('is a development copy, not an installed program');
    }
  });

  it('forwards them with every option, after it writes the maintenance program and the command file', async () => {
    const { home, dir } = installedProgram();
    const calls: { main: string; args: string[] }[] = [];
    const r = await run(['update', '--root', root, '--yes', '--version', 'v0.3.0'], {
      programDir: dir,
      runMaintenance: async (main, args) => {
        calls.push({ main, args });
        return 3;
      },
    });
    expect(r.code).toBe(3);
    expect(calls).toEqual([
      { main: join(home, 'maintenance', 'dist', 'maintenance', 'main.js'), args: ['--home', home, 'update', '--root', root, '--yes', '--version', 'v0.3.0'] },
    ]);
    // The old command file sent everything to the program. The new one sends these commands to the maintenance program.
    expect(readFileSync(join(home, 'bin', 'mission-agent'), 'utf8')).toContain('maintenance/dist/maintenance/main.js');
    expect(JSON.parse(readFileSync(join(home, 'maintenance', 'package.json'), 'utf8')).version).toBe('0.2.0');
    expect(JSON.parse(readFileSync(join(home, 'install.json'), 'utf8')).version).toBe('0.2.0');
    expect(r.err).toContain('Wrote the maintenance program of version 0.2.0');

    const again = await run(['repair', '--yes'], { programDir: dir, runMaintenance: async (_m, args) => (calls.push({ main: '', args }), 0) });
    expect(again.code).toBe(0);
    expect(again.err).toBe('');
    expect(calls[1]?.args).toEqual(['--home', home, 'repair', '--yes']);
  });

  it('writes the maintenance program again at each start, when it is of another version', async () => {
    const { home, dir } = installedProgram('0.2.0');
    await run(['init', '--name', 'Ada', '--root', root]);
    mkdirSync(join(home, 'maintenance'), { recursive: true });
    writeFileSync(join(home, 'maintenance', 'package.json'), JSON.stringify({ version: '0.1.3' }));
    let stop: (signal: string) => void = () => {};
    const signal = new Promise<string>((r) => (stop = r));
    const started = run(['start', '--root', root], { programDir: dir, waitForSignal: () => signal });
    await waitUntil(() => existsSync(join(home, 'maintenance', 'dist', 'maintenance', 'main.js')));
    stop('SIGTERM');
    expect((await started).code).toBe(0);
    expect(JSON.parse(readFileSync(join(home, 'maintenance', 'package.json'), 'utf8')).version).toBe('0.2.0');
  });
});

describe('self-test', () => {
  it('opens a database in memory, finds the program of the SDK, and takes no argument', async () => {
    const r = await run(['self-test']);
    expect(r.err).toBe('');
    expect(r.code).toBe(0);
    expect(r.out).toMatch(/^The self-test passed: version \d+\.\d+\.\d+, Node\.js \d+/);
    expect((await run(['self-test', 'now'])).code).toBe(2);
  });
});

describe('check', () => {
  /** A fake computer: the service runs, and the system commands answer from `answers`. */
  let answers: Record<string, { code: number; stdout: string; stderr: string }>;
  let session: string;
  let opened: string[];

  beforeEach(() => {
    answers = {
      git: { code: 0, stdout: 'git version 2.50.0\n', stderr: '' },
      defaults: { code: 0, stdout: `${userInfo().username}\n`, stderr: '' },
      pmset: { code: 0, stdout: 'AC Power:\n sleep                0\n autorestart          1\n', stderr: '' },
      sysadminctl: { code: 0, stdout: '', stderr: 'screenLock delay is immediate\n' },
      fdesetup: { code: 0, stdout: 'FileVault is Off.\n', stderr: '' },
    };
    session = '\ton-demand count = 0\n';
    opened = [];
  });

  function computer(): Partial<CliIo> {
    mkdirSync(join(tmp, 'dist'), { recursive: true });
    writeFileSync(join(tmp, 'dist', 'cli.js'), '');
    mkdirSync(join(tmp, 'LaunchAgents'), { recursive: true });
    return {
      openUrl: async (url) => void opened.push(url),
      runCommand: async (program) => answers[program.split('/').pop() as string] ?? { code: 127, stdout: '', stderr: 'not found' },
      serviceOptions: {
        cliPath: join(tmp, 'dist', 'cli.js'),
        nodePath: process.execPath,
        uid: 501,
        envPath: '/usr/bin:/bin',
        launchAgentsDir: join(tmp, 'LaunchAgents'),
        findHarness: async () => undefined,
        launchctl: async (args) => {
          if (args[0] === 'print' && args[1] === 'gui/501') return { code: 0, stdout: session, stderr: '' };
          if (args[0] === 'print-disabled') return { code: 0, stdout: '', stderr: '' };
          // Once the service file exists, launchd knows the service and it runs.
          if (args[0] === 'print') {
            return readdirSync(join(tmp, 'LaunchAgents')).length > 0
              ? { code: 0, stdout: '\tstate = running\n\tpid = 4242\n', stderr: '' }
              : { code: 113, stdout: '', stderr: 'Could not find service' };
          }
          return { code: 0, stdout: '', stderr: '' };
        },
      },
    };
  }

  /** Writes the service file, as `service install` does. */
  async function installTheService(io: Partial<CliIo>): Promise<void> {
    const { servicePlan } = await import('../service/index.js');
    const plan = servicePlan({ ...io.serviceOptions, root });
    writeFileSync(plan.plistPath, plan.plistText);
  }

  it('prints every check and ends with exit code 0 when all that every agent needs is in order', async () => {
    const io = computer();
    await installTheService(io);
    answers.pmset = { code: 0, stdout: 'Battery Power:\n sleep 1\nAC Power:\n sleep                10\n', stderr: '' };
    const r = await run(['check', '--root', root], io);
    expect(r.code).toBe(0);
    expect(r.out).toContain('What every agent needs:');
    expect(r.out).toContain('  ok       Service: The service is loaded, and the agent runs as process 4242.');
    expect(r.out).toContain('  ok       Keychain: The login Keychain answers');
    expect(r.out).toContain('What a computer needs to run the agent with nobody at it:');
    // On a computer that its user sits at, sleep is a choice.
    expect(r.out).toContain('  not set  Sleep: On mains power the computer goes to sleep by itself');
    expect(r.out).toContain('           Command: sudo pmset -c sleep 0');
    expect(r.out).toContain('Everything that every agent needs is in order.');

    const strict = await run(['check', '--unattended', '--root', root], io);
    expect(strict.code).toBe(1);
    expect(strict.out).toContain('  PROBLEM  Sleep:');
    expect(strict.out).toContain('One setting is not in order: Sleep.');
  });

  it('ends with exit code 1 and says what to do when the service is missing or launchd holds back starts', async () => {
    session = '\ton-demand count = 1\n';
    const r = await run(['check', '--root', root], computer());
    expect(r.code).toBe(1);
    expect(r.out).toContain('  PROBLEM  Service: The service is not installed.');
    expect(r.out).toContain(`           Command: mission-agent service install --root ${root}`);
    expect(r.out).toContain('  PROBLEM  Restart after a crash: launchd reports "on-demand count = 1"');
    expect(r.out).toContain('2 settings are not in order: Service, Restart after a crash.');
    expect((await run(['check', 'now', '--root', root], computer())).code).toBe(2);
    expect((await run(['status', '--guide', '--root', root])).err).toContain('The option --guide is not used by the status command.');
  });

  it('with --guide, asks about each open setting, opens System Settings and checks again until it is in order', async () => {
    const io = computer();
    await installTheService(io);
    answers.pmset = { code: 0, stdout: 'AC Power:\n sleep                10\n autorestart          0\n', stderr: '' };
    // The user fixes sleep after opening System Settings, and skips the start after a power cut.
    const original = io.openUrl as (url: string) => Promise<void>;
    io.openUrl = async (url) => {
      await original(url);
      answers.pmset = { code: 0, stdout: 'AC Power:\n sleep                0\n autorestart          0\n', stderr: '' };
    };
    // Answers: yes to "nobody at it", o to open, Enter to check again, s to skip.
    const r = await run(['check', '--guide', '--root', root], { ...io, input: 'y\no\n\ns\n' });
    expect(r.err).toContain('Will this computer run the agent with nobody at it, such as a computer with no screen? [y/N] ');
    expect(opened).toEqual(['x-apple.systempreferences:com.apple.Energy-Settings.extension']);
    expect(r.out).toContain('Sleep: in order now.');
    expect(r.out).toContain('Start after a power cut: After a power cut the computer stays off');
    expect(r.out).toContain('One setting is not in order: Start after a power cut.');
    expect(r.code).toBe(1);
  });

  it('with --guide, treats the unattended settings as a choice after a no, and stops asking when the input ends', async () => {
    const io = computer();
    await installTheService(io);
    answers.pmset = { code: 0, stdout: 'AC Power:\n sleep                10\n autorestart          1\n', stderr: '' };
    const no = await run(['check', '--guide', '--root', root], { ...io, input: 'n\n' });
    expect(no.code).toBe(0);
    expect(no.out).toContain('  not set  Sleep:');
    expect(no.out).toContain('Everything that every agent needs is in order.');

    // A setting that stays as it is: the question comes again, and the end of the input ends the guide.
    const ended = await run(['check', '--guide', '--unattended', '--root', root], { ...io, input: '\n' });
    expect(ended.err).not.toContain('Will this computer');
    expect(ended.err.split('Press Enter after the change')).toHaveLength(3);
    expect(ended.code).toBe(1);
  });
});
