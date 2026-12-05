import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { FakeGoogle } from '../../test/fixtures/google/fake-google.js';
import { clientSecretId, GOOGLE_API_VARIABLE, refreshTokenId } from '../integrations/google/index.js';
import { pathsFor } from '../paths.js';
import type { GateRule, Manifest } from '../types.js';
import { COMMON_JS } from './assets/common.js';
import { SETTINGS_JS, SETTINGS_START_JS } from './assets/settings.js';
import { SETTINGS_GOOGLE_JS } from './assets/settings-google.js';
import { SETTINGS_MCP_JS } from './assets/settings-mcp.js';
import { SETTINGS_MEMORY_JS } from './assets/settings-memory.js';
import { SETTINGS_MISSIONS_JS } from './assets/settings-missions.js';
import { SETTINGS_RECORDS_JS } from './assets/settings-records.js';
import { SETTINGS_TOOLS_JS } from './assets/settings-tools.js';
import { guideButtons, guidePanel, guideText, infoButtons, pagesRig, runPageScript, until, type PagesRig, type RigOptions } from './test-helpers.js';

/**
 * The Google accounts in the Settings page (§A.6), against a real harness and the fake Google:
 * the card, the form, the sign-in through the return address, the tool that appears and goes with
 * no restart, the access, the Tools list, the Access tab, the import, and the disconnect.
 */

type Json = Record<string, any>;
let fake: FakeGoogle;
let rigs: PagesRig[] = [];
beforeAll(async () => {
  fake = new FakeGoogle();
  process.env[GOOGLE_API_VARIABLE] = await fake.start();
});
afterAll(async () => {
  await fake.stop();
});
afterEach(async () => {
  for (const r of rigs) await r.stop();
  rigs = [];
  fake.invalidGrant = false;
  fake.revokeFails = false;
  fake.authError = undefined;
});

async function rig(options: RigOptions = {}): Promise<PagesRig> {
  const r = await pagesRig({ agentYaml: 'agent_name: Ada\nmodel_login: subscription\n', ...options });
  rigs.push(r);
  await r.harness.settle();
  return r;
}
async function post(r: PagesRig, path: string, body: unknown = {}): Promise<{ status: number; data: Json }> {
  const res = await r.post(path, body);
  return { status: res.status, data: await r.json<Json>(res) };
}
async function get(r: PagesRig, path: string): Promise<{ status: number; data: Json }> {
  const res = await r.get(path);
  return { status: res.status, data: await r.json<Json>(res) };
}
const changes = (r: PagesRig) => r.harness.store.listChanges({ limit: 1000 }).reverse();

/** A page session, as a browser gets it from the address with the token. */
async function pageCookie(r: PagesRig): Promise<string> {
  const res = await fetch(`${r.base}/settings?token=${encodeURIComponent(r.token)}`, { redirect: 'manual' });
  return (res.headers.get('set-cookie') ?? '').split(';')[0] ?? '';
}

const NEW = { name: 'work', clientId: 'client-123.apps.googleusercontent.com', clientSecret: 'client-secret-abc123', services: { gmail: 'write' } };

/** Adds the account and signs it in through the return address, as a browser does. */
async function connect(r: PagesRig, body: Json = NEW): Promise<void> {
  expect((await post(r, '/api/settings/google/new', body)).status).toBe(200);
  const start = await post(r, `/api/settings/google/${body.name}/sign-in`);
  expect(start.status).toBe(200);
  const back = await fake.approve(start.data.url);
  const done = await fetch(back, { headers: { cookie: await pageCookie(r) }, redirect: 'manual' });
  expect(done.status).toBe(303);
  expect(done.headers.get('location')).toBe(`/settings/library/integrations/google/${body.name}`);
}

function mission(r: PagesRig, name: string, tools: string[], gates: GateRule[], triggers: Manifest['triggers'] = [{ use: 'trigger:chat' }]) {
  return r.harness.registry.create({ name, description: `The mission ${name}`, triggers, tools, context: { instructions: 'x' }, signals: [], gates });
}

describe('the Google accounts of the Settings page (§A.6)', () => {
  it('lists nothing at first, and shows the return address of this agent', async () => {
    const r = await rig();
    const d = (await get(r, '/api/settings/google')).data;
    expect(d.accounts).toEqual([]);
    expect(d.redirectUri).toBe(`${r.base}/`);
    expect(d.services).toEqual([
      { id: 'gmail', title: 'Gmail', levels: [
        { id: 'off', title: 'Off', scopes: [] },
        { id: 'read', title: 'Read only', scopes: ['gmail.readonly'] },
        { id: 'write', title: 'Read and write', scopes: ['gmail.modify'] },
      ] },
      { id: 'calendar', title: 'Google Calendar', levels: [
        { id: 'off', title: 'Off', scopes: [] },
        { id: 'read', title: 'Read only', scopes: ['calendar.readonly'] },
        { id: 'write', title: 'Read and write', scopes: ['calendar.readonly', 'calendar.events'] },
      ] },
      { id: 'drive', title: 'Google Drive', levels: [
        { id: 'off', title: 'Off', scopes: [] },
        { id: 'read', title: 'Read only', scopes: ['drive.readonly'] },
        { id: 'write', title: 'Read and write', scopes: ['drive'] },
      ] },
    ]);
    expect(existsSync(pathsFor(r.root).googleAccountsDir)).toBe(false);
  });

  it('saves a new account with its client secret in the Keychain only, and refuses a bad or taken name', async () => {
    const r = await rig({ before: (root) => mkdirSync(join(root, 'library', 'tools', 'gmail_mine'), { recursive: true }) });
    expect((await post(r, '/api/settings/google/new', NEW)).data).toEqual({ ok: true, name: 'work' });
    const text = readFileSync(pathsFor(r.root).googleAccountFile('work'), 'utf8');
    expect(text).not.toContain('client-secret-abc123');
    expect(await r.secrets.get(clientSecretId('work'))).toBe('client-secret-abc123');
    expect((await post(r, '/api/settings/google/new', NEW)).status).toBe(409);
    expect((await post(r, '/api/settings/google/new', { ...NEW, name: 'Work' })).status).toBe(400);
    expect((await post(r, '/api/settings/google/new', { ...NEW, name: 'mine' })).data.error).toContain('An own tool has the id tool:gmail_mine');
    // No tool before the sign-in.
    expect(r.harness.catalogs.tools.get('tool:gmail_work')).toBeUndefined();
    const one = (await get(r, '/api/settings/google/work')).data;
    expect(one.account).toMatchObject({ name: 'work', state: 'not_signed_in', hasClientSecret: true, tools: [{ id: 'tool:gmail_work', inCatalog: false }, { id: 'tool:calendar_work', level: 'off', inCatalog: false }, { id: 'tool:drive_work', level: 'off', inCatalog: false }] });
    expect(changes(r).at(-1)).toMatchObject({ section: 'integrations', action: 'google-new' });
    expect(JSON.stringify(changes(r))).not.toContain('client-secret-abc123');
  });

  it('finishes the sign-in at the return address with the page session, and the tool appears with no restart', async () => {
    const r = await rig();
    expect((await post(r, '/api/settings/google/new', NEW)).status).toBe(200);
    const start = await post(r, '/api/settings/google/work/sign-in');
    const asked = new URL(start.data.url).searchParams;
    expect(asked.get('redirect_uri')).toBe(`${r.base}/`);
    expect(asked.get('client_id')).toBe(NEW.clientId);
    const back = await fake.approve(start.data.url);
    // Without the page session, the browser gets a page that loads the address again from this site.
    const bounce = await fetch(back, { redirect: 'manual' });
    expect(bounce.status).toBe(200);
    const body = await bounce.text();
    expect(body).toContain('http-equiv="refresh"');
    expect(body).toContain('bounce=1');
    const again = await fetch(`${back}&bounce=1`, { redirect: 'manual' });
    expect(again.status).toBe(401);
    expect(await again.text()).toContain('needs the Settings page open in this browser');
    // The sign-in is still waiting: the browser with the page session finishes it.
    const cookie = await pageCookie(r);
    const done = await fetch(`${back}&bounce=1`, { headers: { cookie }, redirect: 'manual' });
    expect(done.status).toBe(303);
    // The same answer of Google cannot be used twice.
    const reused = await fetch(back, { headers: { cookie }, redirect: 'manual' });
    expect(reused.headers.get('location')).toBe('/settings/library/integrations?google=unknown');
    const one = (await get(r, '/api/settings/google/work')).data;
    expect(one.account).toMatchObject({ state: 'ready', address: 'owner@example.com', lastSignIn: { ok: true, text: 'Signed in as owner@example.com.' } });
    expect(r.harness.catalogs.tools.get('tool:gmail_work')?.operations).toHaveLength(10);
    expect(await r.secrets.get(refreshTokenId('work'))).toMatch(/^1\/\/fake-refresh-/);
    // The Tools list has a third kind, whose row leads to the page of the account.
    const row = (await get(r, '/api/settings/tools')).data.tools.find((t: Json) => t.id === 'tool:gmail_work');
    expect(row).toMatchObject({ kind: 'integration', state: 'loaded', link: '/settings/library/integrations/google/work' });
  });

  it('reports an error answer of Google on the page of the account, and changes nothing', async () => {
    const r = await rig();
    await post(r, '/api/settings/google/new', NEW);
    fake.authError = 'access_denied';
    const start = await post(r, '/api/settings/google/work/sign-in');
    const done = await fetch(await fake.approve(start.data.url), { headers: { cookie: await pageCookie(r) }, redirect: 'manual' });
    expect(done.headers.get('location')).toBe('/settings/library/integrations/google/work');
    expect((await get(r, '/api/settings/google/work')).data.account).toMatchObject({ state: 'not_signed_in', lastSignIn: { ok: false, text: expect.stringContaining('access_denied') } });
    expect(r.harness.catalogs.tools.get('tool:gmail_work')).toBeUndefined();
  });

  it('gives access Off, Ask or Allowed per operation, asks to confirm Allowed for a change, and groups the tool under Integrations', async () => {
    const r = await rig();
    await connect(r);
    const m = mission(r, 'mail', [], []);
    const read = await post(r, `/api/settings/missions/${m.id}/access`, { toolId: 'tool:gmail_work', changes: [{ action: 'action:gmail_work.read_message', state: 'allowed' }, { action: 'action:gmail_work.send', state: 'ask' }] });
    expect(read.status).toBe(200);
    expect(r.harness.registry.get(m.id)?.tools).toEqual(['tool:gmail_work']);
    const allow = await post(r, `/api/settings/missions/${m.id}/access`, { toolId: 'tool:gmail_work', changes: [{ action: 'action:gmail_work.send', state: 'allowed' }] });
    expect(allow).toMatchObject({ status: 409, data: { needsConfirm: true, allows: ['action:gmail_work.send'] } });
    expect(changes(r).filter((c) => c.target === m.id).at(-1)).toMatchObject({ section: 'missions' });
    const page = (await get(r, '/api/settings/google/work')).data;
    expect(page.access['tool:gmail_work'].missions.find((x: Json) => x.id === m.id)?.operations.filter((o: Json) => o.state !== 'off').map((o: Json) => [o.action, o.state])).toEqual([
      ['action:gmail_work.read_message', 'allowed'],
      ['action:gmail_work.send', 'ask'],
    ]);
    const tab = (await get(r, `/api/settings/missions/${m.id}/access`)).data.access;
    const entry = tab.tools.find((t: Json) => t.id === 'tool:gmail_work');
    expect(entry).toMatchObject({ kind: 'integration', link: '/settings/library/integrations/google/work', listed: true });
  });

  it('accepts a subscription to new mail only with the tool and read_message on', async () => {
    const r = await rig();
    await connect(r);
    expect(() => mission(r, 'inbox', [], [], [{ use: 'trigger:gmail.received', account: 'work' }])).toThrow(/needs the tool tool:gmail_work/);
    const ok = mission(r, 'inbox', ['tool:gmail_work'], [{ use: 'gate:allow', for: 'action:gmail_work.read_message' }], [{ use: 'trigger:gmail.received', account: 'work', from: ['example.com'] }]);
    expect(ok.triggers).toEqual([{ use: 'trigger:gmail.received', account: 'work', from: ['example.com'] }]);
  });

  it('blocks the tool after the sign-in ended, tells the user once, and keeps the missions', async () => {
    const r = await rig();
    await connect(r);
    const m = mission(r, 'mail', ['tool:gmail_work'], [{ use: 'gate:allow', for: 'action:gmail_work.read_message' }]);
    fake.invalidGrant = true;
    fake.expireAccessTokens();
    const g = r.harness.google.integration.manager;
    await expect(g.request('work', { method: 'GET', url: 'https://gmail.googleapis.com/gmail/v1/users/me/profile' })).rejects.toThrow('Sign in again');
    await expect(g.request('work', { method: 'GET', url: 'https://gmail.googleapis.com/gmail/v1/users/me/profile' })).rejects.toThrow('Sign in again');
    expect(r.harness.catalogs.tools.get('tool:gmail_work')?.blocked).toContain('Sign in again');
    expect(r.logs.filter((l) => l.includes('has ended: Google refused to renew its access. Sign in again')).length).toBe(1);
    expect(r.harness.registry.get(m.id)).toBeDefined();
    expect((await get(r, '/api/settings/google/work')).data.account).toMatchObject({ state: 'ended', stateText: expect.stringContaining('7 days') });
  });

  it('asks to confirm a lower level, then removes the access to the operations that go', async () => {
    const r = await rig();
    await connect(r);
    const m = mission(r, 'mail', ['tool:gmail_work'], [{ use: 'gate:allow', for: 'action:gmail_work.read_message' }, { use: 'gate:require_approval', for: 'action:gmail_work.send' }]);
    const edit = { clientId: NEW.clientId, services: { gmail: 'read' } };
    expect(await post(r, '/api/settings/google/work/edit', edit)).toMatchObject({ status: 409, data: { needsConfirm: true, missions: ['mail'] } });
    const done = await post(r, '/api/settings/google/work/edit', { ...edit, confirm: true });
    expect(done).toMatchObject({ status: 200, data: { changed: ['mail'] } });
    expect(r.harness.registry.get(m.id)?.gates).toEqual([{ use: 'gate:allow', for: 'action:gmail_work.read_message' }]);
    expect(r.harness.catalogs.tools.get('tool:gmail_work')?.operations.every((o) => o.effect === 'read')).toBe(true);
  });

  it('disconnects after the typed name: names the missions first, removes the tool, its gates and the subscriptions, and reports a failed revoke', async () => {
    const r = await rig();
    await connect(r);
    const m = mission(r, 'inbox', ['tool:gmail_work'], [{ use: 'gate:allow', for: 'action:gmail_work.read_message' }], [{ use: 'trigger:chat' }, { use: 'trigger:gmail.received', account: 'work' }]);
    r.harness.store.setState('trigger_position|trigger:gmail.received|history:work', '1234');
    expect((await post(r, '/api/settings/google/work/disconnect', { name: 'wrong' })).status).toBe(400);
    expect(await post(r, '/api/settings/google/work/disconnect', { name: 'work' })).toMatchObject({ status: 409, data: { missions: ['inbox'] } });
    fake.revokeFails = true;
    const done = await post(r, '/api/settings/google/work/disconnect', { name: 'work', alsoFromMissions: true });
    expect(done).toMatchObject({ status: 200, data: { ok: true, unlisted: ['inbox'], revokeError: expect.stringContaining('503') } });
    const after = r.harness.registry.get(m.id);
    expect(after?.tools).toEqual([]);
    expect(after?.gates).toEqual([]);
    expect(after?.triggers).toEqual([{ use: 'trigger:chat' }]);
    expect(existsSync(pathsFor(r.root).googleAccountFile('work'))).toBe(false);
    expect(await r.secrets.get(refreshTokenId('work'))).toBeUndefined();
    expect(await r.secrets.get(clientSecretId('work'))).toBeUndefined();
    expect(r.harness.catalogs.tools.get('tool:gmail_work')).toBeUndefined();
    expect(r.harness.store.getState('trigger_position|trigger:gmail.received|history:work')).toBeUndefined();
    expect(changes(r).at(-1)?.summary).toContain('Google did not confirm the revoke');
  });

  it('asks which account here takes the place of each account of a shared mission, or none', async () => {
    const r = await rig();
    await connect(r);
    await connect(r, { ...NEW, name: 'mine', services: { gmail: 'read' } });
    const m = mission(
      r,
      'inbox',
      ['tool:gmail_work'],
      [{ use: 'gate:allow', for: 'action:gmail_work.read_message' }, { use: 'gate:allow', for: 'action:gmail_work.search' }, { use: 'gate:require_approval', for: 'action:gmail_work.send' }],
      [{ use: 'trigger:chat' }, { use: 'trigger:gmail.received', account: 'work', subject_contains: 'invoice' }],
    );
    const shared = await r.post(`/api/settings/missions/${m.id}/share`, {});
    const file = Buffer.from(await shared.arrayBuffer());
    const send = async (q: string) => {
      const res = await fetch(`${r.base}/api/settings/missions/import${q}`, { method: 'POST', headers: { authorization: `Bearer ${r.token}`, 'content-type': 'application/zip' }, body: new Uint8Array(file) });
      return { status: res.status, data: (await res.json()) as Json };
    };
    const preview = await fetch(`${r.base}/api/settings/missions/import/preview`, { method: 'POST', headers: { authorization: `Bearer ${r.token}`, 'content-type': 'application/zip' }, body: new Uint8Array(file) });
    const p = ((await preview.json()) as Json).preview;
    expect(p.googleAccounts.inFile).toEqual([{ name: 'work', tools: ['tool:gmail_work'], triggers: 1 }]);
    expect(p.googleAccounts.here.map((a: Json) => a.name).sort()).toEqual(['mine', 'work']);
    // The default is none: the tool and the subscription are left out.
    const none = await send('?name=copy-none&access=tool:gmail_work');
    expect(none.status).toBe(200);
    const n = r.harness.registry.get(none.data.mission.id);
    expect(n?.tools).toEqual([]);
    expect(n?.triggers).toEqual([{ use: 'trigger:chat' }]);
    expect(none.data.accounts.join(' ')).toContain('no account of this agent was picked for work');
    // Picked, and ticked: the ids are rewritten, the allowed change is lowered to Ask, and a gate that the read-only account lacks goes.
    const mapped = await send('?name=copy-mine&access=tool:gmail_work&accounts=work:mine');
    expect(mapped.status).toBe(200);
    const x = r.harness.registry.get(mapped.data.mission.id);
    expect(x?.tools).toEqual(['tool:gmail_mine']);
    expect(x?.gates).toEqual([{ use: 'gate:allow', for: 'action:gmail_mine.read_message' }, { use: 'gate:allow', for: 'action:gmail_mine.search' }]);
    expect(x?.triggers).toEqual([{ use: 'trigger:chat' }, { use: 'trigger:gmail.received', account: 'mine', subject_contains: 'invoice' }]);
    expect(mapped.data.accounts.join(' ')).toContain('does not have the operation send');
    // Picked, but not ticked: the tool is off, so the subscription is left out too.
    const unticked = await send('?name=copy-off&accounts=work:work');
    expect(unticked.status).toBe(200);
    expect(r.harness.registry.get(unticked.data.mission.id)?.triggers).toEqual([{ use: 'trigger:chat' }]);
    expect(unticked.data.accounts.join(' ')).toContain('does not get tool:gmail_work with read_message on');
    expect((await send('?name=copy-bad&accounts=work:nobody')).status).toBe(400);
  });

  it('shows one block for each service on the page of an account, with its operations and the missions that subscribe', async () => {
    const r = await rig();
    await connect(r, { ...NEW, services: { gmail: 'read', calendar: 'write' } });
    expect(new URLSearchParams(fake.lastAuthQuery).get('scope')?.split(' ').sort()).toEqual([
      'https://www.googleapis.com/auth/calendar.events',
      'https://www.googleapis.com/auth/calendar.readonly',
      'https://www.googleapis.com/auth/gmail.readonly',
    ]);
    expect(r.harness.catalogs.tools.get('tool:calendar_work')).toBeDefined();
    const m = mission(r, 'diary', ['tool:calendar_work'], [{ use: 'gate:allow', for: 'action:calendar_work.get_event' }], [{ use: 'trigger:calendar.starting', account: 'work', minutes_before: 5 }]);
    const one = (await get(r, '/api/settings/google/work')).data;
    expect(one.account.tools.map((t: Json) => [t.id, t.level, t.inCatalog, t.operations.length])).toEqual([
      ['tool:gmail_work', 'read', true, 5],
      ['tool:calendar_work', 'write', true, 8],
      ['tool:drive_work', 'off', false, 0],
    ]);
    const cal = one.account.tools[1];
    expect(cal.subscribers.map((x: Json) => x.name)).toEqual(['diary']);
    expect(cal.triggers).toEqual(['trigger:calendar.changed', 'trigger:calendar.starting']);
    expect(one.account.tools[0].subscribers).toEqual([]);
    expect(Object.keys(one.access)).toEqual(['tool:gmail_work', 'tool:calendar_work', 'tool:drive_work']);
    expect(one.access['tool:calendar_work'].missions.find((x: Json) => x.id === m.id)?.operations.find((o: Json) => o.action === 'action:calendar_work.get_event')?.state).toBe('allowed');
    // A subscription needs get_event on.
    expect(() => mission(r, 'blind', ['tool:calendar_work'], [], [{ use: 'trigger:calendar.changed', account: 'work' }])).toThrow(/get_event set to Ask or Allowed/);
  });

  it('asks for a new sign-in when Calendar is turned on for an account that is signed in, and lowers access when it is turned off', async () => {
    const r = await rig();
    await connect(r, { ...NEW, services: { gmail: 'read' } });
    expect(r.harness.catalogs.tools.get('tool:calendar_work')).toBeUndefined();
    const on = await post(r, '/api/settings/google/work/edit', { clientId: NEW.clientId, services: { gmail: 'read', calendar: 'read' } });
    expect(on.status).toBe(200);
    expect(JSON.stringify(on.data)).toContain('Sign in again to grant calendar.readonly');
    expect(r.harness.catalogs.tools.get('tool:calendar_work')?.blocked).toContain('Sign in again');
    const start = await post(r, '/api/settings/google/work/sign-in');
    expect(new URLSearchParams(new URL(start.data.url).search).get('scope')?.split(' ').sort()).toEqual([
      'https://www.googleapis.com/auth/calendar.readonly',
      'https://www.googleapis.com/auth/gmail.readonly',
    ]);
    const back = await fake.approve(start.data.url);
    await fetch(back, { headers: { cookie: await pageCookie(r) }, redirect: 'manual' });
    await until(() => r.harness.catalogs.tools.get('tool:calendar_work')?.blocked === undefined, 'the Calendar tool without a block');
    const m = mission(r, 'diary', ['tool:calendar_work'], [{ use: 'gate:allow', for: 'action:calendar_work.list_events' }]);
    const off = await post(r, '/api/settings/google/work/edit', { clientId: NEW.clientId, services: { gmail: 'read', calendar: 'off' } });
    expect(off).toMatchObject({ status: 409, data: { needsConfirm: true } });
    expect((await post(r, '/api/settings/google/work/edit', { clientId: NEW.clientId, services: { gmail: 'read', calendar: 'off' }, confirm: true })).status).toBe(200);
    expect(r.harness.registry.get(m.id)?.tools).toEqual([]);
    expect(r.harness.registry.get(m.id)?.gates).toEqual([]);
    await until(() => r.harness.catalogs.tools.get('tool:calendar_work') === undefined, 'the Calendar tool to go');
  });

  it('maps the Calendar tool and its triggers on import with the same choice as Gmail', async () => {
    const r = await rig();
    await connect(r, { ...NEW, services: { gmail: 'read', calendar: 'write' } });
    await connect(r, { ...NEW, name: 'mine', services: { gmail: 'off', calendar: 'read' } });
    const m = mission(
      r,
      'diary',
      ['tool:gmail_work', 'tool:calendar_work'],
      [{ use: 'gate:allow', for: 'action:gmail_work.read_message' }, { use: 'gate:allow', for: 'action:calendar_work.get_event' }, { use: 'gate:require_approval', for: 'action:calendar_work.create_event' }],
      [{ use: 'trigger:chat' }, { use: 'trigger:calendar.changed', account: 'work', text_contains: 'review' }, { use: 'trigger:gmail.received', account: 'work' }],
    );
    const file = Buffer.from(await (await r.post(`/api/settings/missions/${m.id}/share`, {})).arrayBuffer());
    const preview = await fetch(`${r.base}/api/settings/missions/import/preview`, { method: 'POST', headers: { authorization: `Bearer ${r.token}`, 'content-type': 'application/zip' }, body: new Uint8Array(file) });
    const p = ((await preview.json()) as Json).preview;
    expect(p.googleAccounts.inFile).toEqual([{ name: 'work', tools: ['tool:gmail_work', 'tool:calendar_work'], triggers: 2 }]);
    expect(p.googleAccounts.here.find((a: Json) => a.name === 'mine').services.map((x: Json) => [x.id, x.level])).toEqual([['calendar', 'read']]);
    const res = await fetch(`${r.base}/api/settings/missions/import?name=copy&access=tool:gmail_work,tool:calendar_work&accounts=work:mine`, { method: 'POST', headers: { authorization: `Bearer ${r.token}`, 'content-type': 'application/zip' }, body: new Uint8Array(file) });
    const data = (await res.json()) as Json;
    expect(res.status).toBe(200);
    const x = r.harness.registry.get(data.mission.id);
    // mine has Calendar at read only and Gmail off: the Calendar tool is mapped, create_event and the Gmail parts are left out.
    expect(x?.tools).toEqual(['tool:calendar_mine']);
    expect(x?.gates).toEqual([{ use: 'gate:allow', for: 'action:calendar_mine.get_event' }]);
    expect(x?.triggers).toEqual([{ use: 'trigger:chat' }, { use: 'trigger:calendar.changed', account: 'mine', text_contains: 'review' }]);
    const notes = data.accounts.join(' ');
    expect(notes).toContain('create_event');
    expect(notes).toContain('tool:gmail_work');
  });

  it('lists the Keychain items of the Google accounts in the credentials, without a value', async () => {
    const r = await rig();
    await connect(r);
    await post(r, '/api/settings/google/new', { name: 'home', clientId: NEW.clientId, services: { calendar: 'read' } });
    const st = (await get(r, '/api/setup/state')).data;
    expect(st.googleCredentials).toEqual([
      { id: refreshTokenId('home'), account: 'home', present: false },
      { id: refreshTokenId('work'), account: 'work', present: true },
      { id: clientSecretId('work'), account: 'work', present: true },
    ]);
    expect(JSON.stringify(st)).not.toContain(NEW.clientSecret);
    for (const t of fake.refreshTokens.keys()) expect(JSON.stringify(st)).not.toContain(t);
  });

  it('never writes a token into a log, a record of changes or an account file', async () => {
    const r = await rig();
    await connect(r);
    const tokens = [...fake.refreshTokens.keys(), ...fake.accessTokens.keys()];
    const texts = [r.logs.join('\n'), JSON.stringify(changes(r)), readFileSync(pathsFor(r.root).googleAccountFile('work'), 'utf8')];
    for (const t of tokens) for (const x of texts) expect(x).not.toContain(t);
    // The redactor replaces a token that a run could print.
    const access = [...fake.accessTokens.keys()].at(-1) ?? '';
    expect(r.harness.redact(`the token is ${access}`)).toBe('the token is [credential:google_work.access_token]');
  });
});

const SETTINGS = [COMMON_JS, SETTINGS_JS, SETTINGS_MISSIONS_JS, SETTINGS_MEMORY_JS, SETTINGS_TOOLS_JS, SETTINGS_MCP_JS, SETTINGS_GOOGLE_JS, SETTINGS_RECORDS_JS, SETTINGS_START_JS];
const settingsPage = (r: PagesRig, path: string) => runPageScript(r, SETTINGS, { location: { assign: () => undefined, href: '', pathname: path } });

describe('the Settings page script for Google (§A.6)', () => {
  it('draws the Integrations icon grid with dots for each account and Connect an account', async () => {
    const r = await rig();
    await connect(r);
    await post(r, '/api/settings/google/new', { ...NEW, name: 'home', services: { gmail: 'read' } });
    const page = await settingsPage(r, '/settings/library/integrations');
    await until(() => page.text().includes('owner@example.com'), 'the tile of the account');
    const connectBtn = page.find((n) => n.tagName === 'BUTTON' && n.textContent === 'Connect an account');
    expect(connectBtn).toBeDefined();
    await connectBtn!.fire('click');
    const menuItems = page.app.all().filter((n) => n.getAttribute('role') === 'menuitem').map((n) => n.textContent);
    expect(menuItems).toEqual(['Google account', 'X account']);
    const tileOf = (name: string) => page.find((n) => n.tagName === 'A' && n.getAttribute('href') === `/settings/library/integrations/google/${name}`);
    const dotOf = (name: string) => tileOf(name)?.all().find((n) => n.getAttribute('data-state') !== null);
    expect(dotOf('work')?.getAttribute('data-state')).toBe('ready');
    expect(dotOf('home')?.getAttribute('data-state')).toBe('warn');
    await tileOf('work')!.fire('click');
    await page.waitForText('Sign in again');
    expect(page.find((n) => n.tagName === 'A' && n.textContent === 'Disconnect')).toBeDefined();
  });

  it('draws the Calendar level in the form, and one block per service on the account page', async () => {
    const r = await rig();
    const form = await settingsPage(r, '/settings/library/integrations/google/new');
    await form.waitForText('Connect a Google account');
    expect(form.byId('google-level-calendar')).toBeDefined();
    expect(await guideText(form)).toContain('the Google Calendar API');
    await connect(r, { ...NEW, services: { gmail: 'read', calendar: 'write' } });
    mission(r, 'diary', ['tool:calendar_work'], [{ use: 'gate:allow', for: 'action:calendar_work.get_event' }], [{ use: 'trigger:calendar.changed', account: 'work' }]);
    const page = await settingsPage(r, '/settings/library/integrations/google/work');
    await page.waitForText('owner@example.com');
    await until(() => page.text().includes('action:calendar_work.create_event'), 'the block of Google Calendar');
    expect(page.text()).toContain('tool:gmail_work');
    expect(page.text()).toContain('action:gmail_work.read_message');
    expect(await guideText(page)).toContain('all-day events are not given');
    expect(page.text()).toContain('Missions that subscribe to its triggers: diary');
    const access = await settingsPage(r, '/settings/library/integrations/google/work/access');
    await access.waitForText('Missions with access');
    await until(() => access.text().includes('diary'), 'the access of the mission');
    expect(access.text()).toContain('Google Calendar: Read.');
    expect(access.text()).toContain('Subscribes to calendar changes.');
    const edit = await settingsPage(r, '/settings/library/integrations/google/work/edit');
    await edit.waitForText('Seconds between two checks for new mail, calendar changes and Drive changes');
    expect(edit.byId('google-edit-level-calendar').value).toBe('write');
    expect(edit.text()).toContain('needs a new sign-in');
  });

  it('has one guide at the title of each page of a Google account, and no other info control', async () => {
    const r = await rig();
    const form = await settingsPage(r, '/settings/library/integrations/google/new');
    await form.waitForText('Connect a Google account');
    expect(guideButtons(form).map((b) => b.getAttribute('aria-label'))).toEqual(['How to connect a Google account']);
    expect(infoButtons(form)).toEqual([]);
    // The rule of the name is a short visible line under its field.
    expect(form.byId('google-name-help').textContent).toBe('Lowercase letters, digits and underscores, starting with a letter.');
    const guide = await guideText(form);
    for (const part of ['Desktop app', 'access_denied', 'Test users', `Open this Settings page at ${r.base}, not at localhost.`, 'Use this client for an AI-powered agent', 'has not been confirmed with a real Google account']) expect(guide).toContain(part);
    await guideButtons(form)[0]!.fire('click');
    const consoleLink = guidePanel(form)!.all().find((n) => n.tagName === 'A' && n.textContent === 'Open the Google Cloud console')!;
    expect(consoleLink.getAttribute('href')).toBe('https://console.cloud.google.com/');
    expect(consoleLink.getAttribute('target')).toBe('_blank');
    expect(consoleLink.getAttribute('rel')).toBe('noopener noreferrer');

    await connect(r, { ...NEW, services: { gmail: 'write', drive: 'write' }, push: { enabled: true, project: 'my-project-1' } });
    const tabs: [string, string][] = [['', 'action:gmail_work.send'], ['/access', 'No mission holds access.'], ['/edit', 'Folders of Google Drive'], ['/push', 'Set up push'], ['/disconnect', 'Disconnect the account']];
    for (const [tab, wait] of tabs) {
      const page = await settingsPage(r, `/settings/library/integrations/google/work${tab}`);
      await page.waitForText(wait);
      expect(guideButtons(page).map((b) => b.getAttribute('aria-label'))).toEqual(['How to use the Google account work']);
      expect(infoButtons(page)).toEqual([]);
    }
    // The guide opens at the section of the tab that is shown.
    const edit = await settingsPage(r, '/settings/library/integrations/google/work/edit');
    await edit.waitForText('Folders of Google Drive');
    await guideButtons(edit)[0]!.fire('click');
    const panel = guidePanel(edit)!;
    expect(panel.all().find((n) => n.id === 'guide-s-levels')?.scrolled).toBe(true);
    for (const part of ['Revoke all', 'gmail-api-push@system.gserviceaccount.com', 'Start push', 'copy the address', 'Sign in again']) expect(panel.textContent).toContain(part);
  });

  it('lists the Google items in the Credentials page, with no field to type a value', async () => {
    const r = await rig();
    await connect(r);
    const page = await settingsPage(r, '/settings/library/integrations/credentials');
    await page.waitForText('Credentials');
    await until(() => page.text().includes(refreshTokenId('work')), 'the Google items');
    expect(page.text()).toContain('value present');
    const card = page.find((n) => n.id === 'part-credentials');
    expect(card?.all().filter((n) => n.tagName === 'INPUT' && (n.textContent + (n.getAttribute('aria-label') ?? '')).includes('google'))).toEqual([]);
    expect(page.text()).not.toContain(NEW.clientSecret);
  });

  it('draws the form of a new account and saves it', async () => {
    const r = await rig();
    const page = await settingsPage(r, '/settings/library/integrations/google/new');
    await page.waitForText('Connect a Google account');
    expect(page.text()).toContain(`The return address of this agent: ${r.base}/`);
    page.byId('google-name').value = 'work';
    page.byId('google-client').value = NEW.clientId;
    page.byId('google-level-gmail').value = 'read';
    await page.button('Save the account').fire('click');
    await page.waitForText('The account work is saved. Sign in now to give the agent access.');
    expect(page.path()).toBe('/settings/library/integrations/google/work');
    expect(page.text()).toContain('Not signed in yet.');
    expect(page.button('Sign in')).toBeDefined();
  });

  it('draws the page of an account with its state, its tabs and the access of the missions', async () => {
    const r = await rig();
    await connect(r);
    const m = mission(r, 'mail', ['tool:gmail_work'], [{ use: 'gate:allow', for: 'action:gmail_work.read_message' }]);
    const page = await settingsPage(r, '/settings/library/integrations/google/work/access');
    await page.waitForText('owner@example.com');
    expect(page.text()).toContain('Ready.');
    expect(page.button('Sign in again')).toBeDefined();
    for (const tab of ['Overview', 'Access', 'Edit', 'Disconnect']) expect(page.find((n) => n.tagName === 'A' && n.textContent === tab)).toBeDefined();
    await until(() => page.text().includes(m.name), 'the access of the mission');
    expect(page.text()).toContain('Gmail: Read.');
    expect(page.button('Revoke')).toBeDefined();
  });

  it('lists the Gmail tool as a tile in the Tools grid and under Integrations in the Access tab of a mission', async () => {
    const r = await rig();
    await connect(r);
    const m = mission(r, 'mail', [], []);
    const tools = await settingsPage(r, '/settings/library/tools');
    await until(() => tools.find((n) => n.tagName === 'A' && n.getAttribute('href') === '/settings/library/integrations/google/work') !== undefined, 'the tile of the Gmail tool');
    const link = tools.find((n) => n.tagName === 'A' && n.getAttribute('href') === '/settings/library/integrations/google/work');
    expect(link?.textContent).toContain('Gmail');
    expect(link?.textContent).toContain('work');
    expect(tools.text()).not.toContain('Google Calendar');
    const access = await settingsPage(r, `/settings/missions/${m.id}/access`);
    await access.waitForText('tool:gmail_work');
    const groups = access.app.all().filter((n) => typeof n.className === 'string' && n.className.split(' ').includes('access-tree-top')).map((n) => n.all().find((x) => x.className === 'access-title')?.textContent);
    expect(groups).toContain('Integrations');
  });

  it('is served, and the page loads it', async () => {
    const r = await rig();
    const res = await r.get('/pages/settings-google.js');
    expect(res.status).toBe(200);
    expect(await res.text()).toContain("window.MAS.google");
    const page = await r.get('/settings/library/integrations/google/work/access');
    expect(await page.text()).toContain('/pages/settings-google.js');
  });
});

describe('the Calendar tool in the lists of the Settings page (§A.6)', () => {
  it('lists the Calendar tool as a tile in the Tools grid and under Integrations in the Access tab of a mission', async () => {
    const r = await rig();
    await connect(r, { ...NEW, services: { gmail: 'off', calendar: 'read' } });
    const m = mission(r, 'diary', [], []);
    const tools = await settingsPage(r, '/settings/library/tools');
    await until(() => tools.find((n) => n.tagName === 'A' && n.getAttribute('href') === '/settings/library/integrations/google/work') !== undefined, 'the tile of the Calendar tool');
    const tile = tools.find((n) => n.tagName === 'A' && n.getAttribute('href') === '/settings/library/integrations/google/work');
    expect(tile?.textContent).toContain('Google Calendar');
    expect(tile?.textContent).toContain('work');
    expect(tools.text()).not.toContain('Gmail');
    const access = await settingsPage(r, `/settings/missions/${m.id}/access`);
    await access.waitForText('tool:calendar_work');
    const set = await post(r, `/api/settings/missions/${m.id}/access`, { toolId: 'tool:calendar_work', changes: [{ action: 'action:calendar_work.list_events', state: 'allowed' }] });
    expect(set.status).toBe(200);
    expect(r.harness.registry.get(m.id)?.tools).toEqual(['tool:calendar_work']);
    expect(changes(r).filter((c) => c.target === m.id).at(-1)).toMatchObject({ section: 'missions' });
  });
});
