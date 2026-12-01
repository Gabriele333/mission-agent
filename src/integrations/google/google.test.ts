import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { afterEach, describe, expect, it } from 'vitest';
import {
  accountText,
  checkAccountInput,
  clientSecretId,
  isAccountName,
  readAccount,
  readAccounts,
  refreshTokenId,
  writeAccount,
} from './accounts.js';
import { createGoogleCall, GOOGLE_API_VARIABLE, googleUrl, GoogleError } from './api.js';
import { SignInEndedError } from './manager.js';
import { CALENDAR_EVENTS_SCOPE, CALENDAR_READONLY_SCOPE, CALENDAR_SCOPE, GMAIL_MODIFY_SCOPE, GMAIL_READONLY_SCOPE, missingScopes, PUBSUB_SCOPE, scopesFor, CALENDAR_SERVICE, SERVICES } from './services.js';
import { createGoogleIntegration } from './index.js';
import { redirectUriFor } from './signin.js';
import { accountOf, googleRig, signIn, type GoogleRig } from './test-helpers.js';

/** The accounts, the sign-in, the tokens and the disconnect of the Google integration (§A.6), against the fake Google. */

let rigs: GoogleRig[] = [];
afterEach(async () => {
  for (const r of rigs) await r.stop();
  rigs = [];
});
async function rig(options: Parameters<typeof googleRig>[0] = {}) {
  const r = await googleRig(options);
  rigs.push(r);
  return r;
}

describe('the one function that calls Google', () => {
  it('sends every Google host to the fake server, and refuses a test variable of another form', async () => {
    expect(googleUrl('https://gmail.googleapis.com/gmail/v1/users/me/profile?x=1', 'http://127.0.0.1:9')).toBe('http://127.0.0.1:9/gmail.googleapis.com/gmail/v1/users/me/profile?x=1');
    expect(() => googleUrl('https://example.com/x', undefined)).toThrow(GoogleError);
    expect(() => googleUrl('http://gmail.googleapis.com/x', undefined)).toThrow(GoogleError);
    // www.googleapis.com serves many APIs: only the Calendar API and the Drive API are called there.
    expect(googleUrl('https://www.googleapis.com/calendar/v3/users/me/calendarList', 'http://127.0.0.1:9')).toBe('http://127.0.0.1:9/www.googleapis.com/calendar/v3/users/me/calendarList');
    expect(googleUrl('https://www.googleapis.com/drive/v3/files', 'http://127.0.0.1:9')).toBe('http://127.0.0.1:9/www.googleapis.com/drive/v3/files');
    expect(googleUrl('https://www.googleapis.com/upload/drive/v3/files', 'http://127.0.0.1:9')).toBe('http://127.0.0.1:9/www.googleapis.com/upload/drive/v3/files');
    expect(() => googleUrl('https://www.googleapis.com/gmail/v1/x', undefined)).toThrow('is not a Google address that the harness calls');
    expect(() => googleUrl('https://www.googleapis.com/drive/v2/files', undefined)).toThrow('is not a Google address that the harness calls');
    expect(() => googleUrl('https://www.googleapis.com/calendar/v2/x', undefined)).toThrow(GoogleError);
    const before = process.env[GOOGLE_API_VARIABLE];
    let sent = 0;
    try {
      process.env[GOOGLE_API_VARIABLE] = 'https://evil.example.com';
      const call = createGoogleCall({ fetchFn: async () => { sent++; return new Response('{}'); } });
      await expect(call({ method: 'GET', url: 'https://gmail.googleapis.com/gmail/v1/users/me/profile' })).rejects.toThrow('must be http://127.0.0.1:<port>');
      expect(sent).toBe(0);
    } finally {
      if (before === undefined) delete process.env[GOOGLE_API_VARIABLE];
      else process.env[GOOGLE_API_VARIABLE] = before;
    }
  });
});

describe('the account files (§A.6)', () => {
  it('accepts only short lowercase names, so the tool name of each operation stays within 64 characters', () => {
    expect(isAccountName('work')).toBe(true);
    expect(isAccountName('work_2')).toBe(true);
    expect(isAccountName('Work')).toBe(false);
    expect(isAccountName('2work')).toBe(false);
    expect(isAccountName('a'.repeat(30))).toBe(true);
    expect(isAccountName('a'.repeat(31))).toBe(false);
    expect(`mcp__gmail_${'a'.repeat(30)}__save_attachment`.length).toBeLessThanOrEqual(64);
    expect(`mcp__calendar_${'a'.repeat(30)}__list_calendars`.length).toBeLessThanOrEqual(64);
  });

  it('checks the form: a client id, a level for at least one service, and a project for push', () => {
    const none = checkAccountInput({ name: 'work', clientId: 'client-123.apps.googleusercontent.com', services: { gmail: 'off' } }, { needName: true });
    expect(none.ok).toBe(false);
    const bad = checkAccountInput({ name: 'Work', clientId: 'x y', services: { gmail: 'all' }, push: { enabled: true, project: 'P' } }, { needName: true });
    expect(bad.ok ? [] : bad.problems.length).toBeGreaterThanOrEqual(4);
    const good = checkAccountInput({ name: 'work', clientId: 'client-123.apps.googleusercontent.com', services: { gmail: 'read' }, push: { enabled: true, project: 'my-project-1' } }, { needName: true });
    expect(good).toMatchObject({ ok: true, value: { services: { gmail: 'read' }, push: { enabled: true, topic: 'mission-agent-gmail-work', subscription: 'mission-agent-gmail-work' } } });
  });

  it('refuses to write a field that the format does not have, such as a token, and reads a broken file as broken', async () => {
    const r = await rig();
    const withToken = { ...accountOf('work', { gmail: 'read' }), refreshToken: 'x' } as never;
    expect(() => writeAccount(r.paths, withToken)).toThrow('"refreshToken" is not a field');
    mkdirSync(r.paths.googleAccountsDir, { recursive: true });
    writeFileSync(r.paths.googleAccountFile('bad'), '{ not json');
    writeFileSync(r.paths.googleAccountFile('other'), accountText(accountOf('home', { gmail: 'read' })));
    const all = readAccounts(r.paths);
    expect(all.map((a) => [a.name, a.ok])).toEqual([['bad', false], ['other', false]]);
    expect(all[0]).toMatchObject({ problem: expect.stringContaining('is not valid JSON') });
    expect(all[1]).toMatchObject({ problem: expect.stringContaining('Its name must be other') });
  });
});

describe('the sign-in (§A.6)', () => {
  it('sends the browser to Google with PKCE S256, a random state, offline access, consent, and only the scopes of the services that are on', async () => {
    const r = await rig();
    writeAccount(r.paths, accountOf('work', { gmail: 'read' }));
    await r.manager.reload();
    const a = r.manager.beginSignIn('work', redirectUriFor(43111));
    const u = new URL(a.url);
    expect(`${u.protocol}//${u.host}`).toBe(r.fake.base);
    expect(u.pathname).toBe('/accounts.google.com/o/oauth2/v2/auth');
    const q = u.searchParams;
    expect(q.get('client_id')).toBe('client-123.apps.googleusercontent.com');
    expect(q.get('redirect_uri')).toBe('http://127.0.0.1:43111/');
    expect(q.get('response_type')).toBe('code');
    expect(q.get('scope')).toBe(GMAIL_READONLY_SCOPE);
    expect(q.get('code_challenge_method')).toBe('S256');
    expect(q.get('code_challenge')).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(q.get('access_type')).toBe('offline');
    expect(q.get('prompt')).toBe('consent');
    expect(q.get('state')).toMatch(/^[A-Za-z0-9_-]{32}$/);
    // The verifier is held for the redactor while the sign-in waits, and its challenge is S256.
    const verifier = [...r.manager.forRedaction()].find(([, id]) => id.endsWith('.sign_in_verifier'))?.[0] ?? '';
    expect(createHash('sha256').update(verifier).digest('base64url')).toBe(q.get('code_challenge'));
    // A second sign-in gets another state.
    expect(new URL(r.manager.beginSignIn('work', redirectUriFor(43111)).url).searchParams.get('state')).not.toBe(q.get('state'));
    expect(scopesFor({ gmail: 'write' }, true)).toEqual([GMAIL_MODIFY_SCOPE, PUBSUB_SCOPE].sort());
  });

  it('stores the refresh token in the Keychain only, reads the address and the scopes, and writes no token to the file', async () => {
    const r = await rig();
    const res = await signIn(r, 'work', { gmail: 'write' });
    expect(res).toMatchObject({ ok: true, account: 'work', text: 'Signed in as owner@example.com.' });
    const stored = await r.store.get(refreshTokenId('work'));
    expect(stored).toMatch(/^1\/\/fake-refresh-/);
    const file = readFileSync(r.paths.googleAccountFile('work'), 'utf8');
    expect(file).not.toContain(stored ?? 'x');
    expect(file).not.toContain('ya29.');
    const a = readAccount(r.paths, 'work');
    expect(a).toMatchObject({ ok: true, account: { address: 'owner@example.com', scopes: [GMAIL_MODIFY_SCOPE], endedAt: null } });
    expect(r.manager.state('work')).toEqual({ state: 'ready', text: 'Ready.' });
    expect(r.changed).toBe(1);
    // The token exchange sent the verifier, the code and the same return address.
    const exchange = new URLSearchParams(r.fake.calls('oauth2.googleapis.com', '/token')[0]?.body ?? '');
    expect(exchange.get('grant_type')).toBe('authorization_code');
    expect(exchange.get('redirect_uri')).toBe('http://127.0.0.1:43111/');
    expect(exchange.get('code_verifier')).toMatch(/^[A-Za-z0-9_-]{43}$/);
    // The redactor knows the refresh token, the access token and the used code.
    const known = [...r.manager.forRedaction().values()];
    expect(known).toEqual(expect.arrayContaining([refreshTokenId('work'), 'credential:google_work.access_token', 'credential:google_work.sign_in_code']));
  });

  it('refuses a wrong state, a state used once already, a state older than ten minutes, and an error answer of Google', async () => {
    const r = await rig();
    writeAccount(r.paths, accountOf('work', { gmail: 'read' }));
    await r.manager.reload();
    expect(await r.manager.finishSignIn(new URLSearchParams({ state: 'nope', code: 'x' }))).toMatchObject({ ok: false, text: expect.stringContaining('not known here') });

    const back = new URL(await r.fake.approve(r.manager.beginSignIn('work', redirectUriFor(43111)).url));
    expect((await r.manager.finishSignIn(back.searchParams)).ok).toBe(true);
    expect(await r.manager.finishSignIn(back.searchParams)).toMatchObject({ ok: false, text: expect.stringContaining('used already') });

    const late = new URL(await r.fake.approve(r.manager.beginSignIn('work', redirectUriFor(43111)).url));
    r.clock.now = new Date(r.clock.now.getTime() + 11 * 60_000);
    expect(await r.manager.finishSignIn(late.searchParams)).toMatchObject({ ok: false, account: 'work', text: expect.stringContaining('older than 10 minutes') });

    r.fake.authError = 'access_denied';
    const denied = new URL(await r.fake.approve(r.manager.beginSignIn('work', redirectUriFor(43111)).url));
    expect(await r.manager.finishSignIn(denied.searchParams)).toMatchObject({ ok: false, text: expect.stringContaining('access_denied') });
    // Only the one good sign-in exchanged a code.
    expect(r.fake.calls('oauth2.googleapis.com', '/token').length).toBe(1);
  });

  it('says which services are not available when Google grants fewer scopes', async () => {
    const r = await rig({ grant: () => [GMAIL_READONLY_SCOPE] });
    const res = await signIn(r, 'work', { gmail: 'write' }, { push: { enabled: true, project: 'my-project-1', topic: 't-work', subscription: 's-work', byHand: false, setUpAt: null, watchedAt: null, watchExpiration: null, steps: [], error: null } });
    expect(res.ok).toBe(true);
    expect(res.text).toContain('Gmail (gmail.modify)');
    expect(res.text).toContain('Google did not grant the Pub/Sub scope');
    expect(r.manager.state('work')).toMatchObject({ state: 'ready', text: expect.stringContaining('Gmail lacks gmail.modify') });
  });

  it('refuses a token answer without a refresh token', async () => {
    const r = await rig();
    r.fake.noRefreshToken = true;
    expect(await signIn(r, 'work', { gmail: 'read' })).toMatchObject({ ok: false, text: expect.stringContaining('no refresh token') });
    expect(await r.store.get(refreshTokenId('work'))).toBeUndefined();
  });
});

describe('the access token (§A.6)', () => {
  it('is renewed with the refresh token when Google refuses it, once for many calls', async () => {
    const r = await rig();
    await signIn(r, 'work', { gmail: 'read' });
    r.fake.expireAccessTokens();
    const answers = await Promise.all([1, 2, 3].map(() => r.manager.request('work', { method: 'GET', url: 'https://gmail.googleapis.com/gmail/v1/users/me/profile' })));
    expect(answers.every((a) => (a as { emailAddress: string }).emailAddress === 'owner@example.com')).toBe(true);
    const renewals = r.fake.calls('oauth2.googleapis.com', '/token').filter((c) => new URLSearchParams(c.body).get('grant_type') === 'refresh_token');
    expect(renewals.length).toBe(1);
  });

  it('marks the sign-in as ended on invalid_grant, tells the user once, and sends no more requests', async () => {
    const r = await rig();
    await signIn(r, 'work', { gmail: 'read' });
    r.fake.invalidGrant = true;
    r.fake.expireAccessTokens();
    r.clock.now = new Date(r.clock.now.getTime() + 2 * 3600_000);
    await expect(r.manager.request('work', { method: 'GET', url: 'https://gmail.googleapis.com/gmail/v1/users/me/profile' })).rejects.toBeInstanceOf(SignInEndedError);
    const sent = r.fake.requests.length;
    await expect(r.manager.accessToken('work')).rejects.toThrow('Sign in again');
    expect(r.fake.requests.length).toBe(sent);
    expect(r.notices).toHaveLength(1);
    expect(r.notices[0]).toContain('7 days');
    expect(r.manager.state('work').state).toBe('ended');
    expect(readAccount(r.paths, 'work')).toMatchObject({ ok: true, account: { endedAt: expect.any(String) } });
    // A new sign-in keeps the rest and ends the ended state.
    r.fake.invalidGrant = false;
    expect((await signIn(r, 'work', { gmail: 'read' })).ok).toBe(true);
    expect(r.manager.state('work').state).toBe('ready');
  });
});

describe('the disconnect (§A.6)', () => {
  it('revokes at Google and removes the Keychain items', async () => {
    const r = await rig();
    await r.store.set(clientSecretId('work'), 'client-secret-value-123');
    await signIn(r, 'work', { gmail: 'read' });
    const rt = (await r.store.get(refreshTokenId('work'))) ?? '';
    expect(await r.manager.disconnect('work')).toEqual({ revokeError: null });
    expect(new URLSearchParams(r.fake.calls('oauth2.googleapis.com', '/revoke')[0]?.body ?? '').get('token')).toBe(rt);
    expect(r.fake.refreshTokens.get(rt)?.revoked).toBe(true);
    expect(await r.store.get(refreshTokenId('work'))).toBeUndefined();
    expect(await r.store.get(clientSecretId('work'))).toBeUndefined();
    // The old values stay known to the redactor.
    expect([...r.manager.forRedaction().keys()]).toContain(rt);
  });

  it('reports a failed revoke and still removes the Keychain items', async () => {
    const r = await rig();
    await signIn(r, 'work', { gmail: 'read' });
    r.fake.revokeFails = true;
    const res = await r.manager.disconnect('work');
    expect(res.revokeError).toContain('503');
    expect(await r.store.get(refreshTokenId('work'))).toBeUndefined();
  });
});

describe('Google Calendar, the second service (§A.6)', () => {
  it('has the levels Off, Read only and Read and write, with the narrowest scopes that cover its operations', () => {
    expect(SERVICES.map((s) => s.id)).toEqual(['gmail', 'calendar', 'drive']);
    expect(CALENDAR_SERVICE.levels.map((l) => [l.id, l.label, l.scopes])).toEqual([
      ['off', 'Off', []],
      ['read', 'Read only', [CALENDAR_READONLY_SCOPE]],
      ['write', 'Read and write', [CALENDAR_READONLY_SCOPE, CALENDAR_EVENTS_SCOPE]],
    ]);
    expect(scopesFor({ calendar: 'read' }, false)).toEqual([CALENDAR_READONLY_SCOPE]);
    expect(scopesFor({ gmail: 'read', calendar: 'write' }, false)).toEqual([CALENDAR_READONLY_SCOPE, CALENDAR_EVENTS_SCOPE, GMAIL_READONLY_SCOPE].sort());
    expect(scopesFor({ gmail: 'off', calendar: 'off' }, false)).toEqual([]);
    // The full calendar scope, when Google grants it, covers both.
    expect(missingScopes(CALENDAR_SERVICE, 'write', [CALENDAR_SCOPE])).toEqual([]);
    expect(missingScopes(CALENDAR_SERVICE, 'write', [CALENDAR_READONLY_SCOPE])).toEqual([CALENDAR_EVENTS_SCOPE]);
    expect(checkAccountInput({ name: 'work', clientId: 'client-123.apps.googleusercontent.com', services: { calendar: 'write' } }, { needName: true })).toMatchObject({ ok: true, value: { services: { gmail: 'off', calendar: 'write' } } });
    expect(checkAccountInput({ name: 'work', clientId: 'client-123.apps.googleusercontent.com', services: { calendar: 'all' } }, { needName: true }).ok).toBe(false);
  });

  it('asks for the scopes of Gmail and Calendar in one sign-in, and reads the address from the primary calendar without Gmail', async () => {
    const r = await rig();
    writeAccount(r.paths, accountOf('both', { gmail: 'read', calendar: 'write' }));
    await r.manager.reload();
    expect(r.manager.beginSignIn('both', redirectUriFor(43111)).scopes).toEqual([CALENDAR_READONLY_SCOPE, CALENDAR_EVENTS_SCOPE, GMAIL_READONLY_SCOPE].sort());
    const res = await signIn(r, 'cal', { calendar: 'read' });
    expect(res).toMatchObject({ ok: true, text: 'Signed in as owner@example.com.' });
    expect(new URLSearchParams(r.fake.lastAuthQuery).get('scope')).toBe(CALENDAR_READONLY_SCOPE);
    expect(r.fake.calls('www.googleapis.com', '/calendar/v3/users/me/calendarList/primary')).toHaveLength(1);
    expect(r.fake.calls('gmail.googleapis.com')).toHaveLength(0);
  });

  it('needs a new sign-in when Calendar is turned on for an account that is signed in, and its tool is blocked until then', async () => {
    const r = await rig();
    await signIn(r, 'work', { gmail: 'read' });
    r.manager.update('work', (a) => ({ ...a, services: { gmail: 'read', calendar: 'read' } }));
    expect(r.manager.state('work')).toMatchObject({ state: 'ready', text: expect.stringContaining('Google Calendar lacks calendar.readonly') });
    const integration = createGoogleIntegration({ paths: r.paths, secrets: r.store, call: createGoogleCall() });
    await integration.manager.reload();
    const before = integration.toolDefinitions(new Set()).defs;
    expect(before.find((d) => d.id === 'tool:calendar_work')?.blocked).toContain('Google did not grant access to Google Calendar for the account work. Sign in again');
    expect(before.find((d) => d.id === 'tool:gmail_work')?.blocked).toBeUndefined();
    const again = await signIn(r, 'work', { gmail: 'read', calendar: 'read' });
    expect(again.ok).toBe(true);
    expect(new URLSearchParams(r.fake.lastAuthQuery).get('scope')?.split(' ').sort()).toEqual([CALENDAR_READONLY_SCOPE, GMAIL_READONLY_SCOPE].sort());
    await integration.manager.reload();
    expect(integration.toolDefinitions(new Set()).defs.find((d) => d.id === 'tool:calendar_work')?.blocked).toBeUndefined();
  });

  it('builds the approval text of a Calendar operation through the integration, and none for another tool', async () => {
    const r = await rig();
    await signIn(r, 'work', { calendar: 'write' });
    const integration = createGoogleIntegration({ paths: r.paths, secrets: r.store, call: createGoogleCall() });
    await integration.manager.reload();
    const req = (action: string, input: Record<string, unknown>) => ({ id: 'a1', missionId: 'm', runId: 'r', action, input, createdAt: '' }) as unknown as Parameters<typeof integration.approvalDetails>[0];
    const text = await integration.approvalDetails(req('action:calendar_work.create_event', { title: 'Call', start: '2026-12-03T14:00:00Z', end: '2026-12-03T14:30:00Z' }));
    expect(text?.split('\n')[0]).toBe('Create this event in the calendar owner@example.com (owner@example.com) of owner@example.com:');
    expect(text).toContain('Start: 2026-12-03T15:00:00+01:00 (Europe/Rome)');
    expect(await integration.approvalDetails(req('action:mission_registry.create', {}))).toBeUndefined();
  });

  it("passes the mission of the run to the Calendar tool, so the trigger of the integration skips that mission's own change", async () => {
    const r = await rig();
    await signIn(r, 'work', { calendar: 'write' });
    const integration = createGoogleIntegration({ paths: r.paths, secrets: r.store, call: createGoogleCall() });
    await integration.manager.reload();
    const events: string[] = [];
    const def = integration.triggers.find((d) => d.id === 'trigger:calendar.changed');
    const inst = def?.create({ emit: (missionId, e) => events.push(`${missionId}:${String(e.data.title)}`), credentials: {}, position: (() => { const m = new Map<string, string>(); return { get: (k: string) => m.get(k), set: (k: string, v: string) => void m.set(k, v), delete: (k: string) => void m.delete(k) }; })(), notify: () => {} });
    if (inst === null || inst === undefined) throw new Error('no instance');
    try {
      await inst.setSubscriptions([{ missionId: 'self', params: { account: 'work' } }, { missionId: 'other', params: { account: 'work' } }]);
      await integration.calendarWatchers.changed.tick('work');
      const tool = integration.toolDefinitions(new Set()).defs.find((d) => d.id === 'tool:calendar_work');
      const provided = tool?.provide({ missionId: 'self', root: r.paths.root, credentials: {}, host: {} as never });
      const server = (provided?.mcpServers ?? {})['calendar_work'] as { instance: { _registeredTools: Record<string, { handler: (args: unknown, extra: unknown) => Promise<unknown> }> } };
      await server.instance._registeredTools['create_event']?.handler({ title: 'Mine', start: '2026-12-02T09:00:00+01:00', end: '2026-12-02T10:00:00+01:00' }, {});
      await integration.calendarWatchers.changed.tick('work');
      expect(events).toEqual(['other:Mine']);
    } finally {
      await inst.stop();
    }
  });

  it('tells the user once for the account when its sign-in ends, not once per service, and blocks both tools', async () => {
    const r = await rig();
    await signIn(r, 'work', { gmail: 'read', calendar: 'read' });
    r.fake.invalidGrant = true;
    r.fake.expireAccessTokens();
    r.clock.now = new Date(r.clock.now.getTime() + 2 * 3600_000);
    await expect(r.manager.request('work', { method: 'GET', url: 'https://gmail.googleapis.com/gmail/v1/users/me/profile' })).rejects.toBeInstanceOf(SignInEndedError);
    await expect(r.manager.request('work', { method: 'GET', url: 'https://www.googleapis.com/calendar/v3/users/me/calendarList' })).rejects.toBeInstanceOf(SignInEndedError);
    expect(r.notices).toHaveLength(1);
    const integration = createGoogleIntegration({ paths: r.paths, secrets: r.store, call: createGoogleCall() });
    await integration.manager.reload();
    const defs = integration.toolDefinitions(new Set()).defs;
    expect(defs.map((d) => [d.id, d.blocked?.includes('Sign in again')])).toEqual([['tool:gmail_work', true], ['tool:calendar_work', true]]);
  });
});
