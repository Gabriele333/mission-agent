import { afterEach, describe, expect, it } from 'vitest';
import { COMMON_JS } from './assets/common.js';
import { DASHBOARD_JS } from './assets/dashboard.js';
import { SETTINGS_JS, SETTINGS_START_JS } from './assets/settings.js';
import { SETTINGS_MISSIONS_JS } from './assets/settings-missions.js';
import { SETTINGS_RECORDS_JS } from './assets/settings-records.js';
import { SETTINGS_MEMORY_JS } from './assets/settings-memory.js';
import { SETTINGS_TOOLS_JS } from './assets/settings-tools.js';
import { SETTINGS_MCP_JS } from './assets/settings-mcp.js';
import { pagesRig, runPageScript, until, type PageRun, type PagesRig } from './test-helpers.js';

/**
 * What an open page does when the harness stops and starts again, and the rule of one dashboard
 * page in a browser (§J.3). The page scripts run in the small fake DOM, against a real harness.
 * A harness object cannot start again after its stop, so these tests stop and start its server:
 * the page sees the same as at a restart. The smoke test of a release restarts the real program.
 */

const SETTINGS = [COMMON_JS, SETTINGS_JS, SETTINGS_MISSIONS_JS, SETTINGS_MEMORY_JS, SETTINGS_TOOLS_JS, SETTINGS_MCP_JS, SETTINGS_RECORDS_JS, SETTINGS_START_JS];
const FAST = { pingMs: 40, retryMs: 40 };
const NOT_ANSWERING = 'The agent is not answering.';

let rigs: PagesRig[] = [];
afterEach(async () => {
  for (const r of rigs) await r.stop();
  rigs = [];
});

async function rig(): Promise<PagesRig> {
  const r = await pagesRig({ agentYaml: 'agent_name: Ada\nmodel_login: subscription\n' });
  rigs.push(r);
  await r.harness.settle();
  return r;
}

/**
 * A fetch like a browser's: it gets a page session once with the token, then sends only the
 * cookie. It records the paths it asked for.
 */
async function browserFetch(r: PagesRig): Promise<{ fetch: (path: string, init?: RequestInit) => Promise<Response>; asked: string[] }> {
  const first = await fetch(`${r.base}/dashboard?token=${r.token}`, { redirect: 'manual' });
  expect(first.status).toBe(303);
  const cookie = (first.headers.get('set-cookie') ?? '').split(';')[0] as string;
  const asked: string[] = [];
  return {
    asked,
    fetch: (path, init = {}) => {
      asked.push(path);
      return fetch(`${r.base}${path}`, { ...init, headers: { ...(init.headers as Record<string, string>), cookie } });
    },
  };
}

function bannerText(page: PageRun): string[] {
  return page.app
    .all()
    .filter((n) => typeof n.className === 'string' && n.className.split(' ').includes('banner'))
    .map((n) => n.textContent);
}

describe('an open page when the harness stops (§J.3)', () => {
  it('the dashboard says that the agent is not answering, keeps trying, and reads its data again after the restart', async () => {
    const r = await rig();
    const b = await browserFetch(r);
    const page = await runPageScript(r, [COMMON_JS, DASHBOARD_JS], { fetch: b.fetch, MA_TIMING: FAST });
    await page.waitForText('Running since');
    const port = r.harness.server.port;
    await r.harness.server.stop();
    await page.waitForText(NOT_ANSWERING);
    expect(bannerText(page).some((t) => t.startsWith(NOT_ANSWERING))).toBe(true);
    // It keeps what it showed under the line.
    expect(page.text()).toContain('Approvals');
    const pingsWhileDown = b.asked.filter((p) => p === '/api/ping').length;
    await new Promise((res) => setTimeout(res, 200));
    expect(b.asked.filter((p) => p === '/api/ping').length).toBeGreaterThan(pingsWhileDown);

    await r.harness.server.start();
    expect(r.harness.server.port).toBe(port);
    const readsBefore = b.asked.filter((p) => p === '/api/dashboard/summary').length;
    await until(() => !page.text().includes(NOT_ANSWERING), 'the line to go');
    await until(() => b.asked.filter((p) => p === '/api/dashboard/summary').length > readsBefore, 'a new read of the data');
    expect(page.text()).not.toContain('can no longer reach the agent');
  });

  it('the Settings page does the same, and keeps the form it shows', async () => {
    const r = await rig();
    const b = await browserFetch(r);
    const page = await runPageScript(r, SETTINGS, {
      fetch: b.fetch,
      MA_TIMING: FAST,
      location: { assign: () => undefined, href: '', pathname: '/settings/admin/agent' },
    });
    await page.waitForText('End every page session');
    await r.harness.server.stop();
    await page.waitForText(NOT_ANSWERING);
    expect(page.text()).toContain('End every page session');
    await r.harness.server.start();
    await until(() => !page.text().includes(NOT_ANSWERING), 'the line to go');
    expect(page.text()).toContain('End every page session');
  });

  it('stops and says so when its page session has ended', async () => {
    const r = await rig();
    const b = await browserFetch(r);
    const page = await runPageScript(r, [COMMON_JS, DASHBOARD_JS], { fetch: b.fetch, MA_TIMING: FAST });
    await page.waitForText('Running since');
    r.harness.pageSessions.endAll();
    await page.waitForText('its page session has ended');
    const asked = b.asked.length;
    await new Promise((res) => setTimeout(res, 200));
    expect(b.asked.length).toBe(asked);
    expect(page.text()).not.toContain(NOT_ANSWERING);
  });

  it('the End every page session button ends the sessions, writes one change, and stops the page', async () => {
    const r = await rig();
    const b = await browserFetch(r);
    const page = await runPageScript(r, SETTINGS, {
      fetch: b.fetch,
      MA_TIMING: FAST,
      location: { assign: () => undefined, href: '', pathname: '/settings/admin/agent' },
    });
    await page.waitForText('End every page session');
    expect(r.harness.pageSessions.count()).toBe(1);
    await page.button('End every page session').fire('click');
    await page.waitForText('Ended 1 page session');
    expect(r.harness.pageSessions.count()).toBe(0);
    const rows = r.harness.store.listChanges({ section: 'admin' });
    expect(rows[0]).toMatchObject({ action: 'end-page-sessions', source: 'settings' });
  });
});

/** A BroadcastChannel shared by the pages of one fake browser. */
function fakeBrowser() {
  const channels: Array<{ name: string; onmessage: ((ev: { data: unknown }) => void) | null }> = [];
  class Channel {
    onmessage: ((ev: { data: unknown }) => void) | null = null;
    constructor(readonly name: string) {
      channels.push(this);
    }
    postMessage(data: unknown) {
      for (const c of channels) {
        if (c === this || c.name !== this.name) continue;
        setTimeout(() => c.onmessage?.({ data: structuredClone(data) }), 0);
      }
    }
    close() {}
  }
  return { BroadcastChannel: Channel };
}

/** localStorage shared by the pages of one fake browser, with the storage event to the other pages. */
function fakeStorageBrowser() {
  const items = new Map<string, string>();
  const windows: Array<{ listeners: Array<(ev: unknown) => void> }> = [];
  return {
    window() {
      const me = { listeners: [] as Array<(ev: unknown) => void> };
      windows.push(me);
      return {
        addEventListener(type: string, fn: (ev: unknown) => void) {
          if (type === 'storage') me.listeners.push(fn);
        },
        localStorage: {
          getItem: (k: string) => items.get(k) ?? null,
          setItem(k: string, v: string) {
            items.set(k, String(v));
            for (const w of windows) if (w !== me) for (const fn of w.listeners) setTimeout(() => fn({ key: k, newValue: String(v) }), 0);
          },
        },
      };
    },
  };
}

describe('one dashboard page in a browser (§J.3)', () => {
  it('the older page stops reading data, shows one line and tries to close, with BroadcastChannel', async () => {
    const r = await rig();
    const browser = fakeBrowser();
    const closed: string[] = [];
    const a = await browserFetch(r);
    const older = await runPageScript(r, [COMMON_JS, DASHBOARD_JS], { fetch: a.fetch, MA_TIMING: FAST, ...browser, close: () => closed.push('older') });
    await older.waitForText('Running since');
    await new Promise((res) => setTimeout(res, 5));
    const b = await browserFetch(r);
    const newer = await runPageScript(r, [COMMON_JS, DASHBOARD_JS], { fetch: b.fetch, MA_TIMING: FAST, ...browser, close: () => closed.push('newer') });
    await older.waitForText('A newer dashboard page is open in this browser');
    expect(closed).toEqual(['older']);
    expect(older.document.title).toBe('Dashboard (stopped)');
    expect(bannerText(older)).toEqual(['A newer dashboard page is open in this browser, so this page stopped reading data. You can close it.']);
    const asked = a.asked.length;
    await new Promise((res) => setTimeout(res, 200));
    expect(a.asked.length).toBe(asked);
    await newer.waitForText('Running since');
    expect(newer.text()).not.toContain('A newer dashboard page');
  });

  it('does the same with the storage event when the browser has no BroadcastChannel', async () => {
    const r = await rig();
    const browser = fakeStorageBrowser();
    const closed: string[] = [];
    const older = await runPageScript(r, [COMMON_JS, DASHBOARD_JS], { MA_TIMING: FAST, ...browser.window(), close: () => closed.push('older') });
    await older.waitForText('Running since');
    await new Promise((res) => setTimeout(res, 5));
    const newer = await runPageScript(r, [COMMON_JS, DASHBOARD_JS], { MA_TIMING: FAST, ...browser.window(), close: () => closed.push('newer') });
    await older.waitForText('A newer dashboard page is open in this browser');
    expect(closed).toEqual(['older']);
    await newer.waitForText('Running since');
    expect(newer.text()).not.toContain('A newer dashboard page');
  });

  it('keeps the line when the browser refuses to close the page, and a Settings page never gives way', async () => {
    const r = await rig();
    const browser = fakeBrowser();
    const settings = await runPageScript(r, SETTINGS, { MA_TIMING: FAST, ...browser, location: { assign: () => undefined, href: '', pathname: '/settings/memory' } });
    await settings.waitForText('Core memory');
    const older = await runPageScript(r, [COMMON_JS, DASHBOARD_JS], {
      MA_TIMING: FAST,
      ...browser,
      close: () => {
        throw new Error('Scripts may close only the windows that were opened by them.');
      },
    });
    await older.waitForText('Running since');
    await new Promise((res) => setTimeout(res, 5));
    await runPageScript(r, [COMMON_JS, DASHBOARD_JS], { MA_TIMING: FAST, ...browser, close: () => undefined });
    await older.waitForText('A newer dashboard page is open in this browser');
    expect(settings.text()).not.toContain('A newer dashboard page');
  });
});
