import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openStore } from '../db/index.js';
import { initRootFolder } from '../config/index.js';
import { pathsFor } from '../paths.js';
import { createMemorySecretStore } from '../secrets/index.js';
import { readServerFile } from '../server/index.js';
import { createHarness, type Harness, type HarnessOptions } from './harness.js';
import { STATE_KEYS } from './state.js';
import { fakeSurface, scriptedQuery, simpleAnswers, TELEGRAM } from './test-helpers.js';

/**
 * The open of the dashboard at a start (§J.3). The opener is always a fake that records the
 * address: no test opens a browser.
 */

let tmp: string;
let root: string;
let logs: string[];
let started: Harness[];
let opened: string[];

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), 'mission-agent-open-'));
  root = join(tmp, 'root');
  mkdirSync(root);
  logs = [];
  started = [];
  opened = [];
});

afterEach(async () => {
  for (const h of started) await h.stop();
  rmSync(tmp, { recursive: true, force: true });
});

function agentYaml(extra = ''): void {
  writeFileSync(join(root, 'agent.yaml'), `agent_name: Ada\nmodel_login: subscription\n${extra}`);
}

function make(extra: Partial<HarnessOptions> = {}, account?: Parameters<typeof scriptedQuery>[1]): Harness {
  const { queryFn } = scriptedQuery(simpleAnswers(), account);
  const h = createHarness({
    root,
    secretStore: createMemorySecretStore(),
    queryFn,
    log: (t) => logs.push(t),
    stopWaitMs: 2000,
    configDebounceMs: 50,
    createTelegramSurface: () => fakeSurface(TELEGRAM, true),
    openPage: async (url) => void opened.push(url),
    openWaitMs: 300,
    ...extra,
  });
  started.push(h);
  return h;
}

/** Gets a page session with the address that the opener got, as a browser does. Returns the cookie. */
async function sessionFrom(url: string): Promise<string> {
  const res = await fetch(url, { redirect: 'manual' });
  expect(res.status).toBe(303);
  const cookie = res.headers.get('set-cookie') ?? '';
  return cookie.split(';')[0] as string;
}

describe('the open of the dashboard at a start', () => {
  it('opens the dashboard once, with the token, when no page asks for data during the wait', async () => {
    agentYaml();
    const h = make();
    await h.start();
    const r = await h.openAtStart();
    expect(r.outcome).toBe('opened');
    const info = readServerFile(h.paths)!;
    expect(opened).toEqual([`http://127.0.0.1:${info.port}/dashboard?token=${info.token}`]);
    expect(logs).toContain('Opened the dashboard in the browser.');
    expect(h.store.getState(STATE_KEYS.pagesOpenedAt)).toBeDefined();
  });

  it('opens nothing when a page with a session asks for data during the wait, and keeps the port', async () => {
    agentYaml();
    const first = make();
    await first.start();
    await first.openAtStart();
    const cookie = await sessionFrom(opened[0] as string);
    const port = readServerFile(first.paths)!.port;
    await first.stop();
    opened.length = 0;

    const second = make({ openWaitMs: 3000 });
    await second.start();
    expect(readServerFile(second.paths)!.port).toBe(port);
    // The open page asks for data, as its watch of the connection does.
    const ping = await fetch(`http://127.0.0.1:${port}/api/ping`, { headers: { cookie } });
    expect(ping.status).toBe(200);
    const r = await second.openAtStart();
    expect(r.outcome).toBe('page-open');
    expect(opened).toEqual([]);
    expect(logs).toContain('A page of the agent is open, so the harness opened no new one.');
  });

  it('does not count a request with the token or with a wrong cookie as an open page', async () => {
    agentYaml();
    const h = make({ openWaitMs: 800 });
    await h.start();
    const info = readServerFile(h.paths)!;
    await fetch(`http://127.0.0.1:${info.port}/api/ping`, { headers: { authorization: `Bearer ${info.token}` } });
    await fetch(`http://127.0.0.1:${info.port}/api/ping`, { headers: { cookie: `${h.pageSessions.cookieName}=wrong` } });
    expect((await h.openAtStart()).outcome).toBe('opened');
    expect(opened).toHaveLength(1);
  });

  it('opens nothing when the first setup is not done: no agent.yaml, or no model login', async () => {
    const h = make();
    await h.start();
    const r = await h.openAtStart();
    expect(r).toEqual({ outcome: 'skipped', reason: 'the first setup is not done: agent.yaml is missing or invalid' });
    await h.stop();

    agentYaml();
    const noLogin = make({}, {});
    await noLogin.start();
    const r2 = await noLogin.openAtStart();
    expect(r2).toEqual({ outcome: 'skipped', reason: 'the first setup is not done: the model login does not work' });
    expect(opened).toEqual([]);
  });

  it('opens nothing when open_dashboard_at_start is false, or with --no-open', async () => {
    agentYaml('open_dashboard_at_start: false\n');
    const h = make();
    await h.start();
    expect(await h.openAtStart()).toEqual({ outcome: 'skipped', reason: 'open_dashboard_at_start is false in agent.yaml' });
    await h.stop();

    agentYaml();
    const once = make({ openAtStart: false });
    await once.start();
    expect(await once.openAtStart()).toEqual({ outcome: 'skipped', reason: 'the start command has --no-open' });
    expect(opened).toEqual([]);
    expect(logs).toContain('The dashboard was not opened at the start: the start command has --no-open.');
  });

  it('opens nothing after a start that an update or a repair made, which holds the lock of the maintenance program', async () => {
    agentYaml();
    let asked = 0;
    const h = make({
      maintenanceBusy: () => {
        asked += 1;
        return 'a run of the maintenance program holds its lock (process 4242), such as an install, an update or a repair';
      },
    });
    await h.start();
    const r = await h.openAtStart();
    expect(r.outcome).toBe('skipped');
    expect(opened).toEqual([]);
    // It is read once, at the beginning of the start, before the update can see the harness answer.
    expect(asked).toBe(1);
  });

  it('logs one line and goes on when the open fails or no screen session exists', async () => {
    agentYaml();
    const h = make({
      openPage: async () => {
        throw new Error('the harness runs in an SSH session');
      },
    });
    await h.start();
    const r = await h.openAtStart();
    expect(r).toEqual({ outcome: 'failed', reason: 'the harness runs in an SSH session' });
    expect(h.status().running).toBe(true);
    expect(logs.filter((l) => l.startsWith('The dashboard could not be opened at the start:'))).toEqual([
      'The dashboard could not be opened at the start: the harness runs in an SSH session',
    ]);
  });

  it('opens nothing and says nothing without an opener, as a harness in a test or a script', async () => {
    agentYaml();
    const h = make({ openPage: undefined });
    await h.start();
    expect(await h.openAtStart()).toEqual({ outcome: 'skipped', reason: 'no opener was given' });
    expect(logs.some((l) => l.includes('dashboard'))).toBe(false);
  });

  it('opens no new tab at each start of a crash loop, but opens after a crash long after the last open', async () => {
    agentYaml();
    const paths = pathsFor(root);
    initRootFolder(paths);
    const crashAfter = (openedAt: Date) => {
      const store = openStore(paths.dbFile);
      // A crash leaves the mark that the harness runs.
      store.setState(STATE_KEYS.running, new Date().toISOString());
      store.setState(STATE_KEYS.pagesOpenedAt, openedAt.toISOString());
      store.close();
    };
    crashAfter(new Date(Date.now() - 60_000));
    const h = make();
    await h.start();
    const r = await h.openAtStart();
    expect(r.outcome).toBe('skipped');
    expect(opened).toEqual([]);
    await h.stop();

    crashAfter(new Date(Date.now() - 2 * 60 * 60_000));
    const later = make();
    await later.start();
    expect((await later.openAtStart()).outcome).toBe('opened');
    expect(opened).toHaveLength(1);
  });

  it('stops the wait when the harness stops, and opens nothing', async () => {
    agentYaml();
    const h = make({ openWaitMs: 10_000 });
    await h.start();
    const pending = h.openAtStart();
    await h.stop();
    expect(await pending).toEqual({ outcome: 'skipped', reason: 'the harness stopped during the wait' });
    expect(opened).toEqual([]);
  });
});
