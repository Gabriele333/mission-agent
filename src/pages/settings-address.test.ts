import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer as createTcpServer, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createHarness, STATE_KEYS, type Harness } from '../harness/index.js';
import { fakeSurface, scriptedQuery, simpleAnswers, TELEGRAM } from '../harness/test-helpers.js';
import { createMemorySecretStore } from '../secrets/index.js';
import { readServerFile } from '../server/index.js';
import { COMMON_JS } from './assets/common.js';
import { SETTINGS_JS, SETTINGS_START_JS } from './assets/settings.js';
import { SETTINGS_MISSIONS_JS } from './assets/settings-missions.js';
import { SETTINGS_RECORDS_JS } from './assets/settings-records.js';
import { SETTINGS_MEMORY_JS } from './assets/settings-memory.js';
import { SETTINGS_TOOLS_JS } from './assets/settings-tools.js';
import { SETTINGS_MCP_JS } from './assets/settings-mcp.js';
import { SETTINGS_SKILLS_JS } from './assets/settings-skills.js';
import { SETTINGS_GOOGLE_JS } from './assets/settings-google.js';
import { SETTINGS_X_JS } from './assets/settings-x.js';
import { BLOCKED_BROWSER_PORTS } from './settings-address.js';
import { pagesRig, runPageScript, until, type PageRun, type PagesRig } from './test-helpers.js';

const SETTINGS = [
  COMMON_JS,
  SETTINGS_JS,
  SETTINGS_MISSIONS_JS,
  SETTINGS_MEMORY_JS,
  SETTINGS_TOOLS_JS,
  SETTINGS_SKILLS_JS,
  SETTINGS_MCP_JS,
  SETTINGS_GOOGLE_JS,
  SETTINGS_X_JS,
  SETTINGS_RECORDS_JS,
  SETTINGS_START_JS,
];

const BLOCKED_SET = new Set<number>(BLOCKED_BROWSER_PORTS);
const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn();
});

async function freePort(avoid?: number): Promise<number> {
  for (let i = 0; i < 20; i++) {
    const s = createTcpServer();
    await new Promise<void>((resolve) => s.listen(0, '127.0.0.1', resolve));
    const p = (s.address() as AddressInfo).port;
    await new Promise<void>((resolve) => s.close(() => resolve()));
    if (p !== avoid && p >= 1024 && !BLOCKED_SET.has(p)) return p;
  }
  throw new Error('Could not find a free port.');
}

async function holdPort(port = 0): Promise<{ port: number; close: () => Promise<void> }> {
  const s = createTcpServer();
  await new Promise<void>((resolve) => s.listen(port, '127.0.0.1', resolve));
  const actual = (s.address() as AddressInfo).port;
  let closed = false;
  const close = () =>
    closed
      ? Promise.resolve()
      : new Promise<void>((resolve) => {
          closed = true;
          s.close(() => resolve());
        });
  cleanups.push(close);
  return { port: actual, close };
}

async function makeRig(): Promise<PagesRig> {
  const r = await pagesRig({ agentYaml: 'agent_name: Ada\nmodel_login: subscription\n' });
  cleanups.push(() => r.stop());
  await r.harness.settle();
  return r;
}

describe('stored port at harness start (§J.3)', () => {
  it('stores the port at first start, reuses it when free, and keeps it unchanged with one user notice when taken', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'mission-agent-port-'));
    cleanups.push(() => rmSync(tmp, { recursive: true, force: true }));
    const root = join(tmp, 'root');
    mkdirSync(root);
    writeFileSync(join(root, 'agent.yaml'), 'agent_name: Ada\nmodel_login: subscription\ntelegram_user_id: 4242\ndefault_surface: telegram\n');

    const startOne = async (tg: ReturnType<typeof fakeSurface>, logs: string[]): Promise<Harness> => {
      const { queryFn } = scriptedQuery(simpleAnswers());
      const secrets = createMemorySecretStore();
      await secrets.set('credential:telegram.bot_token', 'test-bot-token');
      const h = createHarness({
        root,
        secretStore: secrets,
        queryFn,
        log: (t) => logs.push(t),
        stopWaitMs: 2000,
        configDebounceMs: 50,
        createTelegramSurface: () => tg,
      });
      cleanups.push(() => h.stop());
      await h.start();
      return h;
    };

    // 1. First start stores its port and sends no port notice.
    const tg1 = fakeSurface(TELEGRAM, true);
    const logs1: string[] = [];
    const h1 = await startOne(tg1, logs1);
    const storedPort = h1.server.port!;
    expect(h1.store.getState(STATE_KEYS.serverPort)).toBe(String(storedPort));
    expect(h1.pagesAddress()).toEqual({ host: '127.0.0.1', port: storedPort, setPort: storedPort });
    expect(tg1.sent.some((m) => m.text.includes('was in use when the agent started'))).toBe(false);
    await h1.stop();

    // 2. Second start with the stored port free reuses it and sends no port notice.
    const tg2 = fakeSurface(TELEGRAM, true);
    const logs2: string[] = [];
    const h2 = await startOne(tg2, logs2);
    expect(h2.server.port).toBe(storedPort);
    expect(h2.store.getState(STATE_KEYS.serverPort)).toBe(String(storedPort));
    expect(tg2.sent.some((m) => m.text.includes('was in use when the agent started'))).toBe(false);
    await h2.stop();

    // 3. Third start with the stored port taken uses a temporary port, keeps storedPort, logs and notifies once.
    const blocker = await holdPort(storedPort);
    const tg3 = fakeSurface(TELEGRAM, true);
    const logs3: string[] = [];
    const h3 = await startOne(tg3, logs3);
    const tempPort = h3.server.port!;
    expect(tempPort).not.toBe(storedPort);
    expect(h3.store.getState(STATE_KEYS.serverPort)).toBe(String(storedPort));
    expect(h3.pagesAddress()).toEqual({ host: '127.0.0.1', port: tempPort, setPort: storedPort });
    const expectedNotice =
      `Port ${storedPort} was in use when the agent started. Its pages answer at http://127.0.0.1:${tempPort} until the next start. ` +
      'You can choose another port in Settings, Admin, Computer.';
    expect(logs3).toContain(expectedNotice);
    const notices = tg3.sent.filter((m) => m.text === expectedNotice);
    expect(notices).toHaveLength(1);
    await h3.stop();
    await blocker.close();
  });
});

describe('GET and POST /api/settings/admin/address (§5.8)', () => {
  it('answers all GET fields, validates bad/blocked/taken/same ports, moves on success, and records one change', async () => {
    const r = await makeRig();
    const startPort = r.harness.server.port!;

    // GET normal state.
    const initial = await r.json<Record<string, unknown>>(await r.get('/api/settings/admin/address'));
    expect(initial).toEqual({
      host: '127.0.0.1',
      port: startPort,
      setPort: startPort,
      temporary: false,
      url: `http://127.0.0.1:${startPort}`,
      min: 1024,
      max: 65535,
      xAccounts: [],
    });

    // Invalid ports -> 400.
    for (const bad of [80, 1023, 65536, 12.5, '50000', null]) {
      const res = await r.post('/api/settings/admin/address', { port: bad });
      expect(res.status).toBe(400);
      expect((await r.json<{ error: string }>(res)).error).toBe('The port must be a whole number from 1024 to 65535.');
    }

    // Blocked browser ports -> 400.
    for (const blocked of [6000, 6667, 10080]) {
      const res = await r.post('/api/settings/admin/address', { port: blocked });
      expect(res.status).toBe(400);
      expect((await r.json<{ error: string }>(res)).error).toBe(`Browsers refuse to open port ${blocked}. Choose another one.`);
    }

    // Same port when not temporary -> 200 changed: false, no change row.
    const changesBefore = r.harness.store.listChanges({ section: 'admin' }).length;
    const sameRes = await r.post('/api/settings/admin/address', { port: startPort });
    expect(sameRes.status).toBe(200);
    expect(await r.json(sameRes)).toEqual({
      ok: true,
      changed: false,
      port: startPort,
      url: `http://127.0.0.1:${startPort}`,
    });
    expect(r.harness.store.listChanges({ section: 'admin' }).length).toBe(changesBefore);

    // Taken port -> 409, nothing stored or moved.
    const blocker = await holdPort();
    const takenRes = await r.post('/api/settings/admin/address', { port: blocker.port });
    expect(takenRes.status).toBe(409);
    expect((await r.json<{ error: string }>(takenRes)).error).toBe(
      `Port ${blocker.port} is in use by another program on this computer. Choose another one.`,
    );
    expect(r.harness.server.port).toBe(startPort);
    expect(r.harness.store.getState(STATE_KEYS.serverPort)).toBe(String(startPort));
    expect(r.harness.store.listChanges({ section: 'admin' }).length).toBe(changesBefore);

    // Valid free port -> 200 changed: true, server moves, state/server & DB updated, change recorded.
    const nextPort = await freePort(startPort);
    const moveRes = await r.post('/api/settings/admin/address', { port: nextPort });
    expect(moveRes.status).toBe(200);
    expect(await r.json(moveRes)).toEqual({
      ok: true,
      changed: true,
      port: nextPort,
      url: `http://127.0.0.1:${nextPort}`,
    });
    expect(r.harness.server.port).toBe(nextPort);
    expect(r.harness.store.getState(STATE_KEYS.serverPort)).toBe(String(nextPort));
    expect(readServerFile(r.harness.paths)?.port).toBe(nextPort);
    expect(readServerFile(r.harness.paths)?.token).toBe(r.token);

    const rows = r.harness.store.listChanges({ section: 'admin' });
    expect(rows[0]).toMatchObject({
      source: 'settings',
      section: 'admin',
      action: 'pages-port',
      target: 'agent',
      summary: `Changed the port of the pages from ${startPort} to ${nextPort}.`,
    });

    // The new port answers GET /api/settings/admin/address with the same token.
    const afterRes = await fetch(`http://127.0.0.1:${nextPort}/api/settings/admin/address`, {
      headers: { authorization: `Bearer ${r.token}` },
    });
    expect(afterRes.status).toBe(200);
    expect(await afterRes.json()).toMatchObject({ port: nextPort, setPort: nextPort, temporary: false });
  });

  it('retries the stored port when running on a temporary port: 409 while taken, 200 once free', async () => {
    const r = await makeRig();
    const blocker = await holdPort();
    // Simulate a temporary port: stored port is held by blocker, server runs on another port.
    r.harness.store.setState(STATE_KEYS.serverPort, String(blocker.port));

    const getRes = await r.json<Record<string, unknown>>(await r.get('/api/settings/admin/address'));
    expect(getRes).toMatchObject({
      port: r.harness.server.port,
      setPort: blocker.port,
      temporary: true,
    });

    // Still taken -> 409.
    const failRes = await r.post('/api/settings/admin/address', { port: blocker.port });
    expect(failRes.status).toBe(409);

    // Free now -> moves back to stored port and answers 200 changed: true.
    await blocker.close();
    const okRes = await r.post('/api/settings/admin/address', { port: blocker.port });
    expect(okRes.status).toBe(200);
    expect(await r.json(okRes)).toEqual({
      ok: true,
      changed: true,
      port: blocker.port,
      url: `http://127.0.0.1:${blocker.port}`,
    });
    expect(r.harness.server.port).toBe(blocker.port);
  });
});

function dialogOf(page: PageRun) {
  const d = page.find((n) => n.tagName === 'DIALOG');
  if (d === undefined) throw new Error('No dialog is open.');
  return d;
}

function inDialog(page: PageRun, label: string) {
  const btn = dialogOf(page)
    .all()
    .find((n) => n.tagName === 'BUTTON' && n.textContent === label);
  if (btn === undefined) throw new Error(`No button "${label}" in dialog.`);
  return btn;
}

describe('Admin, Computer "Address of the pages" card in fake DOM (§5.8)', () => {
  it('shows disabled 127.0.0.1 and filled port, validates bad input, confirms with dialog, respects Cancel, and calls location.assign after yes', async () => {
    const r = await makeRig();
    const startPort = r.harness.server.port!;
    const nextPort = await freePort(startPort);
    const assigned: string[] = [];
    const posted: string[] = [];

    const page = await runPageScript(r, SETTINGS, {
      location: { assign: (u: string) => assigned.push(u), href: '', pathname: '/settings/admin/computer', search: '' },
      fetch: (path: string, init: RequestInit = {}) => {
        if ((init.method ?? 'GET').toUpperCase() === 'POST') posted.push(path);
        return fetch(`${r.base}${path}`, { ...init, headers: { ...(init.headers as Record<string, string>), authorization: `Bearer ${r.token}` } });
      },
    });
    await page.waitForText('Address of the pages');
    await page.waitForText(`The pages answer at http://127.0.0.1:${startPort} now.`);

    const hostInput = page.byId('address-host');
    expect(hostInput.disabled).toBe(true);
    expect(hostInput.value).toBe('127.0.0.1');

    const portInput = () => page.byId('address-port');
    expect(portInput().value).toBe(String(startPort));
    expect(portInput().getAttribute('inputmode')).toBe('numeric');

    // Bad number shows error and sends nothing.
    portInput().value = '80';
    await portInput().fire('input');
    await page.button('Save the port').fire('click');
    await page.waitForText('The port must be a whole number from 1024 to 65535.');
    expect(posted).toEqual([]);

    // Valid new port opens confirmDialog; Cancel leaves input as typed and sends nothing.
    portInput().value = String(nextPort);
    await portInput().fire('input');
    const pendingCancel = page.button('Save the port').fire('click');
    await until(() => page.find((n) => n.tagName === 'DIALOG') !== undefined, 'the confirm dialog');
    expect(dialogOf(page).textContent).toContain(`Change the port to ${nextPort}?`);
    expect(dialogOf(page).textContent).toContain('Every page of the agent that is open stops answering at the old address.');
    await inDialog(page, 'Cancel').fire('click');
    await pendingCancel;
    expect(posted).toEqual([]);
    expect(portInput().value).toBe(String(nextPort));

    // Confirming "Change the port" sends POST, shows moving note, and calls location.assign.
    const pendingOk = page.button('Save the port').fire('click');
    await until(() => page.find((n) => n.tagName === 'DIALOG') !== undefined, 'the confirm dialog again');
    await inDialog(page, 'Change the port').fire('click');
    await pendingOk;
    await page.waitForText(`The pages now answer at http://127.0.0.1:${nextPort}. This page moves there.`);
    expect(posted).toEqual(['/api/settings/admin/address']);
    await until(() => assigned.length === 1, 'location.assign to be called', 2000);
    expect(assigned).toEqual([`http://127.0.0.1:${nextPort}/settings/admin/computer`]);
  });

  it('shows the temporary port warning when temporary is true', async () => {
    const r = await makeRig();
    const actualPort = r.harness.server.port!;
    const wantedPort = await freePort(actualPort);
    r.harness.store.setState(STATE_KEYS.serverPort, String(wantedPort));

    const page = await runPageScript(r, SETTINGS, {
      location: { assign: () => undefined, href: '', pathname: '/settings/admin/computer', search: '' },
    });
    await page.waitForText('Address of the pages');
    await page.waitForText(
      `Port ${wantedPort} was in use when the agent started. The pages answer on port ${actualPort} until the next start. Save to try port ${wantedPort} again now, or choose another port.`,
    );
    expect(page.byId('address-port').value).toBe(String(wantedPort));
  });
});
