import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { FakeGoogle } from '../../test/fixtures/google/fake-google.js';
import { FakeX } from '../../test/fixtures/x/fake-x.js';
import { GOOGLE_API_VARIABLE } from '../integrations/google/index.js';
import { X_API_VARIABLE, xClientSecretId, xPositionKey, xRefreshTokenId } from '../integrations/x/index.js';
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
import { SETTINGS_X_JS } from './assets/settings-x.js';
import { guideButtons, guidePanel, guideText, infoButtons, pagesRig, runPageScript, until, type PagesRig, type RigOptions } from './test-helpers.js';

/**
 * The X accounts in the Settings page (§A.7), against a real harness and the fake X: the card, the
 * form, the sign-in through the shared return address, the tool that appears with no restart, the
 * access, the Tools list, the Access tab, the import, the Cost center, the credentials and the
 * disconnect.
 */

type Json = Record<string, any>;
let fake: FakeX;
let google: FakeGoogle;
let rigs: PagesRig[] = [];
beforeAll(async () => {
  fake = new FakeX();
  process.env[X_API_VARIABLE] = await fake.start();
  google = new FakeGoogle();
  process.env[GOOGLE_API_VARIABLE] = await google.start();
});
afterAll(async () => {
  await fake.stop();
  await google.stop();
});
afterEach(async () => {
  for (const r of rigs) await r.stop();
  rigs = [];
  fake.revokeFails = false;
  fake.invalidGrant = false;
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

async function pageCookie(r: PagesRig): Promise<string> {
  const res = await fetch(`${r.base}/settings?token=${encodeURIComponent(r.token)}`, { redirect: 'manual' });
  return (res.headers.get('set-cookie') ?? '').split(';')[0] ?? '';
}

const NEW = { name: 'news', clientId: 'public-client', level: 'write', monthlyLimitUsd: 5, checkMinutes: 15 };

/** Adds the account and signs it in through the return address, as a browser does. */
async function connect(r: PagesRig, body: Json = NEW): Promise<void> {
  const made = await post(r, '/api/settings/x/new', body);
  expect(made.status, JSON.stringify(made.data)).toBe(200);
  const start = await post(r, `/api/settings/x/${body.name}/sign-in`);
  expect(start.status).toBe(200);
  const back = await fake.approve(start.data.url);
  const done = await fetch(back, { headers: { cookie: await pageCookie(r) }, redirect: 'manual' });
  expect(done.status).toBe(303);
  expect(done.headers.get('location')).toBe(`/settings/library/integrations/x/${body.name}`);
}

function mission(r: PagesRig, name: string, tools: string[], gates: GateRule[], triggers: Manifest['triggers'] = [{ use: 'trigger:chat' }]) {
  return r.harness.registry.create({ name, description: `The mission ${name}`, triggers, tools, context: { instructions: 'x' }, signals: [], gates });
}

describe('the X accounts of the Settings page (§A.7)', () => {
  it('lists nothing at first, with the return address, the levels and the default prices with their date', async () => {
    const r = await rig();
    const d = (await get(r, '/api/settings/x')).data;
    expect(d.accounts).toEqual([]);
    expect(d.redirectUri).toBe(`${r.base}/`);
    expect(d.levels).toEqual([
      { id: 'off', title: 'Off', scopes: [] },
      { id: 'read', title: 'Read only', scopes: ['tweet.read', 'users.read', 'like.read', 'bookmark.read', 'offline.access'] },
      { id: 'write', title: 'Read and write', scopes: ['tweet.read', 'users.read', 'like.read', 'bookmark.read', 'offline.access', 'tweet.write', 'like.write', 'bookmark.write'] },
    ]);
    expect(d.pricesDate).toBe('2026-11-30');
    expect(d.defaultPrices).toMatchObject({ postRead: 0.005, userRead: 0.01, postCreate: 0.015, postCreateLink: 0.2 });
    expect(d.checkMinutes).toEqual({ min: 1, max: 1440 });
    expect(existsSync(pathsFor(r.root).xAccountsDir)).toBe(false);
  });

  it('saves a new account with its client secret in the Keychain only, and refuses a bad or taken name', async () => {
    const r = await rig({ before: (root) => mkdirSync(join(root, 'library', 'tools', 'x_posts_mine'), { recursive: true }) });
    const withSecret = { ...NEW, name: 'bot', clientId: 'web-client', clientSecret: 'web-secret-value-1234567890' };
    expect((await post(r, '/api/settings/x/new', withSecret)).data).toEqual({ ok: true, name: 'bot' });
    const text = readFileSync(pathsFor(r.root).xAccountFile('bot'), 'utf8');
    expect(text).not.toContain('web-secret-value');
    expect(await r.secrets.get(xClientSecretId('bot'))).toBe('web-secret-value-1234567890');
    expect((await post(r, '/api/settings/x/new', withSecret)).status).toBe(409);
    expect((await post(r, '/api/settings/x/new', { ...NEW, name: 'News' })).status).toBe(400);
    expect((await post(r, '/api/settings/x/new', { ...NEW, name: 'mine' })).data.error).toContain('An own tool has the id tool:x_posts_mine');
    expect((await post(r, '/api/settings/x/new', { ...NEW, checkMinutes: 0 })).status).toBe(400);
    expect(r.harness.catalogs.tools.get('tool:x_posts_bot')).toBeUndefined();
    const one = (await get(r, '/api/settings/x/bot')).data;
    expect(one.account).toMatchObject({ name: 'bot', state: 'not_signed_in', hasClientSecret: true, tool: { id: 'tool:x_posts_bot', inCatalog: false } });
    expect(changes(r).at(-1)).toMatchObject({ section: 'integrations', action: 'x-new' });
    expect(JSON.stringify(changes(r))).not.toContain('web-secret-value');
  });

  it('finishes the sign-in at the return address, and the tool appears with no restart', async () => {
    const r = await rig();
    await connect(r);
    const one = (await get(r, '/api/settings/x/news')).data;
    expect(one.account).toMatchObject({ state: 'ready', username: 'owner_account', lastSignIn: { ok: true, text: 'Signed in as @owner_account.' } });
    expect(r.harness.catalogs.tools.get('tool:x_posts_news')?.operations).toHaveLength(16);
    expect(await r.secrets.get(xRefreshTokenId('news'))).toMatch(/^fake-x-refresh-/);
    const row = (await get(r, '/api/settings/tools')).data.tools.find((t: Json) => t.id === 'tool:x_posts_news');
    expect(row).toMatchObject({ kind: 'integration', state: 'loaded', link: '/settings/library/integrations/x/news' });
    expect(row.description).toContain('@owner_account');
  });

  it('serves Google and X sign-ins side by side at the root, each by its state', async () => {
    const r = await rig();
    expect((await post(r, '/api/settings/x/new', NEW)).status).toBe(200);
    expect((await post(r, '/api/settings/google/new', { name: 'work', clientId: 'client-123.apps.googleusercontent.com', services: { gmail: 'read' } })).status).toBe(200);
    const xStart = await post(r, '/api/settings/x/news/sign-in');
    const gStart = await post(r, '/api/settings/google/work/sign-in');
    const xBack = await fake.approve(xStart.data.url);
    const gBack = await google.approve(gStart.data.url);
    expect(new URL(xBack).origin + new URL(xBack).pathname).toBe(`${r.base}/`);
    expect(new URL(gBack).origin + new URL(gBack).pathname).toBe(`${r.base}/`);
    const cookie = await pageCookie(r);
    // The Google answer first, then the X one: each goes to its own account.
    const g = await fetch(gBack, { headers: { cookie }, redirect: 'manual' });
    expect(g.headers.get('location')).toBe('/settings/library/integrations/google/work');
    const x = await fetch(xBack, { headers: { cookie }, redirect: 'manual' });
    expect(x.headers.get('location')).toBe('/settings/library/integrations/x/news');
    expect(r.harness.x.integration.manager.state('news').state).toBe('ready');
    expect(r.harness.google.integration.manager.state('work').state).toBe('ready');
    // A used X state is known as one of X. A state that nobody knows goes to Google, as before.
    const again = await fetch(xBack, { headers: { cookie }, redirect: 'manual' });
    expect(again.headers.get('location')).toBe('/settings/library/integrations?x=unknown');
    const unknown = await fetch(`${r.base}/?state=nobody&code=c`, { headers: { cookie }, redirect: 'manual' });
    expect(unknown.headers.get('location')).toBe('/settings/library/integrations?google=unknown');
    // Without the page session, the bounce page comes first, for X too.
    const start2 = await post(r, '/api/settings/x/news/sign-in');
    const bounce = await fetch(await fake.approve(start2.data.url), { redirect: 'manual' });
    expect(bounce.status).toBe(200);
    expect(await bounce.text()).toContain('bounce=1');
  });

  it('gives access per operation, groups the tool under Integrations, and needs get_post for a trigger', async () => {
    const r = await rig();
    await connect(r);
    const m = mission(r, 'social', [], []);
    const read = await post(r, `/api/settings/missions/${m.id}/access`, { toolId: 'tool:x_posts_news', changes: [{ action: 'action:x_posts_news.mentions', state: 'allowed' }, { action: 'action:x_posts_news.reply', state: 'ask' }] });
    expect(read.status).toBe(200);
    expect(r.harness.registry.get(m.id)?.tools).toEqual(['tool:x_posts_news']);
    expect(changes(r).filter((c) => c.target === m.id).at(-1)).toMatchObject({ section: 'missions' });
    const page = (await get(r, '/api/settings/x/news')).data;
    expect(page.access['tool:x_posts_news'].missions.find((x: Json) => x.id === m.id)?.operations.filter((o: Json) => o.state !== 'off').map((o: Json) => [o.action, o.state])).toEqual([
      ['action:x_posts_news.mentions', 'allowed'],
      ['action:x_posts_news.reply', 'ask'],
    ]);
    const tab = (await get(r, `/api/settings/missions/${m.id}/access`)).data.access;
    expect(tab.tools.find((t: Json) => t.id === 'tool:x_posts_news')).toMatchObject({ kind: 'integration', link: '/settings/library/integrations/x/news', listed: true });
    expect(() => mission(r, 'watch', ['tool:x_posts_news'], [{ use: 'gate:allow', for: 'action:x_posts_news.search' }], [{ use: 'trigger:x.mention', account: 'news' }])).toThrow(/get_post set to Ask or Allowed/);
    const ok = mission(r, 'watch', ['tool:x_posts_news'], [{ use: 'gate:allow', for: 'action:x_posts_news.get_post' }], [{ use: 'trigger:x.post', account: 'news', query: 'from:anna' }]);
    expect(ok.triggers).toEqual([{ use: 'trigger:x.post', account: 'news', query: 'from:anna' }]);
  });

  it('blocks the tool after the sign-in ended, and tells the user once', async () => {
    const r = await rig();
    await connect(r);
    fake.invalidGrant = true;
    fake.expireAccessTokens();
    const x = r.harness.x.integration.manager;
    for (let i = 0; i < 2; i++) await expect(x.request('news', { method: 'GET', url: 'https://api.x.com/2/users/me' })).rejects.toThrow(/sign in again/i);
    expect(r.harness.catalogs.tools.get('tool:x_posts_news')?.blocked).toMatch(/sign in again/i);
    expect(r.logs.filter((l) => l.includes('The sign-in of the X account news ended')).length).toBe(1);
    expect((await get(r, '/api/settings/x/news')).data.account.state).toBe('ended');
  });

  it('asks to confirm a lower level, then removes the access to the changing operations', async () => {
    const r = await rig();
    await connect(r);
    const m = mission(r, 'social', ['tool:x_posts_news'], [{ use: 'gate:allow', for: 'action:x_posts_news.get_post' }, { use: 'gate:require_approval', for: 'action:x_posts_news.reply' }]);
    const edit = { clientId: NEW.clientId, level: 'read', monthlyLimitUsd: 2.5, checkMinutes: 30 };
    expect(await post(r, '/api/settings/x/news/edit', edit)).toMatchObject({ status: 409, data: { needsConfirm: true, missions: ['social'] } });
    const done = await post(r, '/api/settings/x/news/edit', { ...edit, confirm: true });
    expect(done).toMatchObject({ status: 200, data: { changed: ['social'] } });
    expect(r.harness.registry.get(m.id)?.gates).toEqual([{ use: 'gate:allow', for: 'action:x_posts_news.get_post' }]);
    expect(r.harness.catalogs.tools.get('tool:x_posts_news')?.operations.every((o) => o.effect === 'read')).toBe(true);
    const a = (await get(r, '/api/settings/x/news')).data.account;
    expect(a.spending.monthlyLimitUsd).toBe(2.5);
    expect(a.checkMinutes).toBe(30);
  });

  it('saves new prices with the date of the change, and the defaults with their own date', async () => {
    const r = await rig();
    await connect(r);
    const edit = { clientId: NEW.clientId, level: 'write', prices: { postRead: 0.006 } };
    expect((await post(r, '/api/settings/x/news/edit', edit)).status).toBe(200);
    const a = (await get(r, '/api/settings/x/news')).data.account;
    expect(a.spending.prices.postRead).toBe(0.006);
    expect(a.spending.pricesDate).not.toBe('2026-11-30-default');
    expect((await post(r, '/api/settings/x/news/edit', { ...edit, prices: { postRead: 0.005 } })).status).toBe(200);
    expect((await get(r, '/api/settings/x/news')).data.account.spending.pricesDate).toBe('2026-11-30');
  });

  it('disconnects after the typed name: names the missions, removes the tool, gates, subscriptions and positions, and reports a failed revoke', async () => {
    const r = await rig();
    await connect(r);
    const m = mission(r, 'social', ['tool:x_posts_news'], [{ use: 'gate:allow', for: 'action:x_posts_news.get_post' }], [{ use: 'trigger:chat' }, { use: 'trigger:x.mention', account: 'news' }, { use: 'trigger:x.post', account: 'news', query: 'cats' }]);
    r.harness.store.setState(`trigger_position|trigger:x.mention|${xPositionKey('mention', 'news')}`, '123');
    r.harness.store.setState(`trigger_position|trigger:x.post|${xPositionKey('post', 'news', 'cats')}`, '456');
    expect((await post(r, '/api/settings/x/news/disconnect', { name: 'wrong' })).status).toBe(400);
    expect(await post(r, '/api/settings/x/news/disconnect', { name: 'news' })).toMatchObject({ status: 409, data: { missions: ['social'] } });
    fake.revokeFails = true;
    const done = await post(r, '/api/settings/x/news/disconnect', { name: 'news', alsoFromMissions: true });
    expect(done).toMatchObject({ status: 200, data: { ok: true, unlisted: ['social'], revokeError: expect.stringContaining('503') } });
    const after = r.harness.registry.get(m.id);
    expect(after?.tools).toEqual([]);
    expect(after?.gates).toEqual([]);
    expect(after?.triggers).toEqual([{ use: 'trigger:chat' }]);
    expect(existsSync(pathsFor(r.root).xAccountFile('news'))).toBe(false);
    expect(await r.secrets.get(xRefreshTokenId('news'))).toBeUndefined();
    expect(r.harness.catalogs.tools.get('tool:x_posts_news')).toBeUndefined();
    expect(r.harness.store.getState(`trigger_position|trigger:x.mention|${xPositionKey('mention', 'news')}`)).toBeUndefined();
    expect(r.harness.store.getState(`trigger_position|trigger:x.post|${xPositionKey('post', 'news', 'cats')}`)).toBeUndefined();
    expect(changes(r).at(-1)?.summary).toContain('X did not confirm the revoke');
  });

  it('asks which X account here takes the place of each account of a shared mission, or none', async () => {
    const r = await rig();
    await connect(r);
    await connect(r, { ...NEW, name: 'mine', level: 'read' });
    const m = mission(
      r,
      'social',
      ['tool:x_posts_news'],
      [{ use: 'gate:allow', for: 'action:x_posts_news.get_post' }, { use: 'gate:require_approval', for: 'action:x_posts_news.reply' }],
      [{ use: 'trigger:chat' }, { use: 'trigger:x.mention', account: 'news', from: ['anna'] }],
    );
    const shared = await r.post(`/api/settings/missions/${m.id}/share`, {});
    const file = Buffer.from(await shared.arrayBuffer());
    // A shared mission never carries an account.
    expect(file.toString('latin1')).not.toContain('fake-x-refresh');
    const send = async (q: string) => {
      const res = await fetch(`${r.base}/api/settings/missions/import${q}`, { method: 'POST', headers: { authorization: `Bearer ${r.token}`, 'content-type': 'application/zip' }, body: new Uint8Array(file) });
      return { status: res.status, data: (await res.json()) as Json };
    };
    const preview = await fetch(`${r.base}/api/settings/missions/import/preview`, { method: 'POST', headers: { authorization: `Bearer ${r.token}`, 'content-type': 'application/zip' }, body: new Uint8Array(file) });
    const p = ((await preview.json()) as Json).preview;
    expect(p.xAccounts.inFile).toEqual([{ name: 'news', tools: ['tool:x_posts_news'], triggers: 1 }]);
    expect(p.xAccounts.here.map((a: Json) => a.name).sort()).toEqual(['mine', 'news']);
    expect(p.googleAccounts.inFile).toEqual([]);
    const none = await send('?name=copy-none&access=tool:x_posts_news');
    expect(none.status).toBe(200);
    expect(r.harness.registry.get(none.data.mission.id)?.tools).toEqual([]);
    expect(r.harness.registry.get(none.data.mission.id)?.triggers).toEqual([{ use: 'trigger:chat' }]);
    const mapped = await send('?name=copy-mine&access=tool:x_posts_news&xAccounts=news:mine');
    expect(mapped.status).toBe(200);
    const x = r.harness.registry.get(mapped.data.mission.id);
    expect(x?.tools).toEqual(['tool:x_posts_mine']);
    expect(x?.gates).toEqual([{ use: 'gate:allow', for: 'action:x_posts_mine.get_post' }]);
    expect(x?.triggers).toEqual([{ use: 'trigger:chat' }, { use: 'trigger:x.mention', account: 'mine', from: ['anna'] }]);
    expect(mapped.data.accounts.join(' ')).toContain('does not have the operation reply');
    expect((await send('?name=copy-bad&xAccounts=news:nobody')).status).toBe(400);
  });

  it('shows the use of the month on the account page and in the Cost center, apart from the model cost', async () => {
    const r = await rig();
    await connect(r);
    const m = mission(r, 'social', ['tool:x_posts_news'], [{ use: 'gate:allow', for: 'action:x_posts_news.post' }]);
    const xi = r.harness.x.integration;
    const a = xi.manager.get('news');
    if (a === undefined) throw new Error('no account');
    xi.spending.countRead(a, m.id, { posts: ['1', '2', '3'], users: ['9'] });
    xi.spending.countWrite(a, m.id, 'postCreateLink');
    const u = (await get(r, '/api/settings/x/news')).data.account.usage;
    expect(u.limitUsd).toBe(5);
    expect(u.total).toMatchObject({ postRead: 3, userRead: 2, postCreateLink: 1 });
    expect(u.byUser.find((b: Json) => b.id === m.id)).toMatchObject({ name: 'social' });
    expect(u.byUser.find((b: Json) => b.id === 'sign-in')).toMatchObject({ name: 'Sign-in' });
    expect(u.estimateUsd).toBeCloseTo(3 * 0.005 + 2 * 0.01 + 0.2, 9);
    const cost = (await get(r, '/api/settings/cost')).data;
    expect(cost.x).toEqual([expect.objectContaining({ account: 'news', username: 'owner_account', limitUsd: 5 })]);
    expect(cost.x[0].estimateUsd).toBeCloseTo(u.estimateUsd, 9);
    expect(cost.periodTotal).toBe(0);
  });

  it('lists the Keychain items of the X accounts in the credentials, without a value', async () => {
    const r = await rig();
    await connect(r);
    await post(r, '/api/settings/x/new', { ...NEW, name: 'bot', clientId: 'web-client', clientSecret: 'web-secret-value-1234567890' });
    const st = (await get(r, '/api/setup/state')).data;
    expect(st.xCredentials).toEqual([
      { id: xRefreshTokenId('bot'), account: 'bot', present: false },
      { id: xClientSecretId('bot'), account: 'bot', present: true },
      { id: xRefreshTokenId('news'), account: 'news', present: true },
    ]);
    expect(st.googleCredentials).toEqual([]);
    expect(JSON.stringify(st)).not.toContain('web-secret-value');
    for (const t of fake.liveRefreshTokens()) expect(JSON.stringify(st)).not.toContain(t);
  });

  it('never writes a token into a log, a record of changes or an account file, and the redactor replaces it', async () => {
    const r = await rig();
    await connect(r);
    const refresh = (await r.secrets.get(xRefreshTokenId('news'))) ?? '';
    const texts = [r.logs.join('\n'), JSON.stringify(changes(r)), readFileSync(pathsFor(r.root).xAccountFile('news'), 'utf8')];
    for (const x of texts) expect(x).not.toContain(refresh);
    expect(r.harness.redact(`the token is ${refresh}`)).toBe(`the token is [${xRefreshTokenId('news')}]`);
    const access = [...r.harness.x.integration.manager.forRedaction().entries()].find(([, id]) => id.includes('access_token'))?.[0] ?? '';
    expect(access).toMatch(/^fake-x-access-/);
    expect(r.harness.redact(`the access is ${access}`)).toBe('the access is [credential:x_news.access_token]');
  });
});

const SETTINGS = [COMMON_JS, SETTINGS_JS, SETTINGS_MISSIONS_JS, SETTINGS_MEMORY_JS, SETTINGS_TOOLS_JS, SETTINGS_MCP_JS, SETTINGS_GOOGLE_JS, SETTINGS_X_JS, SETTINGS_RECORDS_JS, SETTINGS_START_JS];
const settingsPage = (r: PagesRig, path: string) => runPageScript(r, SETTINGS, { location: { assign: () => undefined, href: '', pathname: path } });

describe('the Settings page script for X (§A.7)', () => {
  it('draws X tiles beside the Google placeholder on the Integrations grid, with dots and Connect an account', async () => {
    const r = await rig();
    await connect(r);
    await post(r, '/api/settings/x/new', { ...NEW, name: 'home', level: 'read' });
    const page = await settingsPage(r, '/settings/library/integrations');
    await until(() => page.text().includes('@owner_account'), 'the tile of the account');
    // No Google account exists: Google shows as a single placeholder tile.
    const googlePlaceholder = page.find((n) => n.tagName === 'A' && n.getAttribute('href') === '/settings/library/integrations/google/new');
    expect(googlePlaceholder?.textContent).toContain('Google');
    expect(googlePlaceholder?.all().find((n) => n.getAttribute('data-state') !== null)?.getAttribute('data-state')).toBe('off');
    const newsTile = page.find((n) => n.tagName === 'A' && n.getAttribute('href') === '/settings/library/integrations/x/news');
    const homeTile = page.find((n) => n.tagName === 'A' && n.getAttribute('href') === '/settings/library/integrations/x/home');
    expect(newsTile?.all().find((n) => n.getAttribute('data-state') !== null)?.getAttribute('data-state')).toBe('ready');
    expect(homeTile?.all().find((n) => n.getAttribute('data-state') !== null)?.getAttribute('data-state')).toBe('warn');
    await page.button('Connect an account').fire('click');
    expect(page.app.all().filter((n) => n.getAttribute('role') === 'menuitem').map((n) => n.textContent)).toEqual(['Google account', 'X account']);
    await newsTile!.fire('click');
    await page.waitForText('Sign in again');
    expect(page.text()).toContain('$5.00');
    expect(page.find((n) => n.tagName === 'A' && n.textContent === 'Disconnect')).toBeDefined();
  });

  it('draws the form of a new account with the price table and its date, and saves it', async () => {
    const r = await rig();
    const page = await settingsPage(r, '/settings/library/integrations/x/new');
    await page.waitForText('Connect an X account');
    expect(page.text()).toContain(`The return address of this agent: ${r.base}/`);
    // The date of the default prices stays visible under the table. The rest is in the guide.
    expect(page.text()).toContain('The prices of X on 2026-11-30.');
    const guide = await guideText(page);
    expect(guide).toContain('The default prices are the prices of X on 2026-11-30.');
    expect(guide).toContain('X sets these prices and can change them.');
    expect(guide).toContain('Each post that X returns costs a read');
    expect(page.byId('x-price-postCreateLink').value).toBe('0.2');
    expect(page.byId('x-limit').value).toBe('5');
    expect(page.byId('x-minutes').value).toBe('15');
    page.byId('x-name').value = 'news';
    page.byId('x-client').value = 'public-client';
    page.byId('x-level').value = 'read';
    await page.button('Save the account').fire('click');
    await page.waitForText('The account news is saved. Sign in now to give the agent access.');
    expect(page.path()).toBe('/settings/library/integrations/x/news');
    expect(page.button('Sign in')).toBeDefined();
  });

  it('has one guide at the title of each page of an X account, and no other info control', async () => {
    const r = await rig();
    const form = await settingsPage(r, '/settings/library/integrations/x/new');
    await form.waitForText('Connect an X account');
    expect(guideButtons(form).map((b) => b.getAttribute('aria-label'))).toEqual(['How to connect an X account']);
    expect(infoButtons(form)).toEqual([]);
    // The return address stays visible with its value, since the user must copy it.
    expect(form.text()).toContain(`The return address of this agent: ${r.base}/`);
    expect(form.byId('x-client-help').textContent).toBe('The OAuth 2.0 Client ID of the app, not the API key.');
    const guide = await guideText(form);
    for (const part of [`enter this return address exactly, with the slash at the end: ${r.base}/`, 'They have not been tried with a real X account', 'Not the API key.', 'Native App', '0 means no call that costs.', 'from 1 to 1440', 'no direct messages']) expect(guide).toContain(part);
    await guideButtons(form)[0]!.fire('click');
    const panel = guidePanel(form)!;
    expect(panel.all().find((n) => n.tagName === 'A' && n.textContent === 'Open the developer console of X')?.getAttribute('href')).toBe('https://developer.x.com/');
    // The link to Admin, Computer opens that page in place, and the guide closes with the change of page.
    await panel.all().find((n) => n.tagName === 'A' && n.textContent === 'Admin, Computer')!.fire('click');
    expect(form.path()).toBe('/settings/admin/computer');
    expect(guidePanel(form)).toBeUndefined();

    await connect(r);
    for (const [tab, wait] of [['', 'Estimated cost:'], ['/access', 'No mission holds access.'], ['/edit', 'This account can post long texts'], ['/disconnect', 'Disconnect the account']] as [string, string][]) {
      const page = await settingsPage(r, `/settings/library/integrations/x/news${tab}`);
      await page.waitForText(wait);
      expect(guideButtons(page).map((b) => b.getAttribute('aria-label'))).toEqual(['How to use the X account news']);
      expect(infoButtons(page)).toEqual([]);
    }
    const edit = await settingsPage(r, '/settings/library/integrations/x/news/edit');
    await edit.waitForText('This account can post long texts');
    await guideButtons(edit)[0]!.fire('click');
    const accountPanel = guidePanel(edit)!;
    expect(accountPanel.all().find((n) => n.id === 'guide-s-edit')?.scrolled).toBe(true);
    for (const part of [`${r.base}/`, 'The default prices are the prices of X on 2026-11-30', 'X sets these prices and can change them.', 'costs a read', 'trigger:x.mention', 'under connected apps']) expect(accountPanel.textContent).toContain(part);
  });

  it('draws the page of an account with its usage, its tabs and the access of the missions', async () => {
    const r = await rig();
    await connect(r);
    const m = mission(r, 'social', ['tool:x_posts_news'], [{ use: 'gate:allow', for: 'action:x_posts_news.get_post' }]);
    const overview = await settingsPage(r, '/settings/library/integrations/x/news');
    await overview.waitForText('@owner_account');
    await until(() => overview.text().includes('Use in 20'), 'the usage card');
    expect(overview.text()).toContain('Estimated cost:');
    expect(await guideText(overview)).toContain('The developer console of X shows the real amount.');
    expect(overview.text()).toContain('Sign-in');
    expect(overview.text()).toContain('action:x_posts_news.reply');
    for (const tab of ['Overview', 'Access', 'Edit', 'Disconnect']) expect(overview.find((n) => n.tagName === 'A' && n.textContent === tab)).toBeDefined();
    const access = await settingsPage(r, '/settings/library/integrations/x/news/access');
    await access.waitForText('Missions with access');
    await until(() => access.text().includes('X posts: Read.'), 'the access of the mission');
    expect(access.text()).toContain(m.name);
    const edit = await settingsPage(r, '/settings/library/integrations/x/news/edit');
    await edit.waitForText('This account can post long texts');
    expect(edit.byId('x-edit-level').value).toBe('write');
  });

  it('lists the X tool as a tile in the Tools grid and under Integrations in the Access tab of a mission', async () => {
    const r = await rig();
    await connect(r);
    const m = mission(r, 'social', [], []);
    const tools = await settingsPage(r, '/settings/library/tools');
    await until(() => tools.find((n) => n.tagName === 'A' && n.getAttribute('href') === '/settings/library/integrations/x/news') !== undefined, 'the tile of the X tool');
    const tile = tools.find((n) => n.tagName === 'A' && n.getAttribute('href') === '/settings/library/integrations/x/news');
    expect(tile?.textContent).toContain('X posts');
    expect(tile?.textContent).toContain('news');
    const access = await settingsPage(r, `/settings/missions/${m.id}/access`);
    await access.waitForText('tool:x_posts_news');
    const groups = access.app.all().filter((n) => typeof n.className === 'string' && n.className.split(' ').includes('access-tree-top')).map((n) => n.all().find((x) => x.className === 'access-title')?.textContent);
    expect(groups).toContain('Integrations');
  });

  it('lists the X items in the Credentials page, and the X part in the Cost center', async () => {
    const r = await rig();
    await connect(r);
    const page = await settingsPage(r, '/settings/library/integrations/credentials');
    await page.waitForText('Credentials');
    await until(() => page.text().includes(xRefreshTokenId('news')), 'the X items');
    expect(page.text()).toContain('value present');
    const cost = await settingsPage(r, '/settings/cost');
    await until(() => cost.text().includes('X accounts, this month (UTC)'), 'the X part of the Cost center');
    expect(cost.text()).toContain('news (@owner_account)');
  });

  it('is served, and the page loads it', async () => {
    const r = await rig();
    const res = await r.get('/pages/settings-x.js');
    expect(res.status).toBe(200);
    expect(await res.text()).toContain('window.MAS.x');
    const page = await r.get('/settings/library/integrations/x/news/access');
    expect(await page.text()).toContain('/pages/settings-x.js');
  });
});
