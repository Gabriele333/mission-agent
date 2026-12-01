import { readFileSync, writeFileSync } from 'node:fs';
import { afterEach, describe, expect, it } from 'vitest';
import { createRedactor } from '../../secrets/index.js';
import { createPendingSignIns, redirectUriFor, SIGN_IN_WINDOW_MS } from '../oauth.js';
import { checkXAccountInput, readXAccount, readXAccounts, writeXAccount, xClientSecretId, xRefreshTokenId } from './accounts.js';
import { createXCall, testXApiUrl, xApiUrl, xBrowserUrl, XError, X_API_VARIABLE } from './api.js';
import { X_READ_SCOPES, X_WRITE_SCOPES, xScopesFor } from './manager.js';
import { xAccountOf, xRig, xSignIn, type XRig } from './test-helpers.js';

/** The X accounts: the one function that calls X, the sign-in, the store and the redaction (§A.7). */

let rigs: XRig[] = [];
afterEach(async () => {
  for (const r of rigs) await r.stop();
  rigs = [];
});

async function rig(options: { username?: string } = {}) {
  const r = await xRig(options);
  rigs.push(r);
  return r;
}

describe('the one function that calls X (§A.7)', () => {
  it('calls only https://api.x.com/2/ and sends the test variable to 127.0.0.1 only', () => {
    expect(xApiUrl('https://api.x.com/2/tweets', null)).toBe('https://api.x.com/2/tweets');
    expect(xApiUrl('https://api.x.com/2/tweets?a=1', 'http://127.0.0.1:5000')).toBe('http://127.0.0.1:5000/api.x.com/2/tweets?a=1');
    expect(() => xApiUrl('https://x.com/i/oauth2/authorize', null)).toThrow(XError);
    expect(() => xApiUrl('https://api.twitter.com/2/tweets', null)).toThrow(XError);
    expect(() => xApiUrl('http://api.x.com/2/tweets', null)).toThrow(XError);
    expect(() => xApiUrl('https://api.x.com/1.1/statuses', null)).toThrow(XError);
    expect(xBrowserUrl('https://x.com/i/oauth2/authorize?a=1', 'http://127.0.0.1:5000')).toBe('http://127.0.0.1:5000/x.com/i/oauth2/authorize?a=1');
    expect(() => xBrowserUrl('https://api.x.com/2/oauth2/token', null)).toThrow(XError);
    expect(testXApiUrl('http://127.0.0.1:5000')).toBe('http://127.0.0.1:5000');
    expect(testXApiUrl('http://localhost:5000')).toBeUndefined();
    expect(testXApiUrl('https://127.0.0.1:5000')).toBeUndefined();
    expect(testXApiUrl('http://127.0.0.1:5000/path')).toBeUndefined();
  });

  it('sends no request when the test variable has another form', async () => {
    const before = process.env[X_API_VARIABLE];
    process.env[X_API_VARIABLE] = 'https://api.x.com';
    let called = false;
    const call = createXCall({ fetchFn: async () => ((called = true), new Response('{}')) });
    await expect(call({ method: 'GET', url: 'https://api.x.com/2/users/me' })).rejects.toThrow(/127\.0\.0\.1/);
    expect(called).toBe(false);
    if (before === undefined) delete process.env[X_API_VARIABLE];
    else process.env[X_API_VARIABLE] = before;
  });

  it('reads the reset time of a rate limit from x-rate-limit-reset, and the type of a problem', async () => {
    const r = await rig();
    await xSignIn(r, 'news');
    const reset = Math.floor(Date.now() / 1000) + 600;
    r.fake.limitNext('/2/users/me', reset);
    const err = await r.x.manager.request('news', { method: 'GET', url: 'https://api.x.com/2/users/me' }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(XError);
    expect((err as XError).status).toBe(429);
    expect((err as XError).resetAt).toBe(reset * 1000);
  });
});

describe('the sign-in of an X account (§A.7)', () => {
  it('builds the address with PKCE S256, a state and the scopes of the level', async () => {
    const r = await rig();
    writeXAccount(r.paths, xAccountOf('news', { level: 'read' }));
    await r.x.manager.reload();
    const begun = r.x.manager.beginSignIn('news', redirectUriFor(43111));
    const u = new URL(begun.url);
    expect(u.pathname).toBe('/x.com/i/oauth2/authorize');
    expect(u.searchParams.get('response_type')).toBe('code');
    expect(u.searchParams.get('client_id')).toBe('public-client');
    expect(u.searchParams.get('redirect_uri')).toBe('http://127.0.0.1:43111/');
    expect(u.searchParams.get('code_challenge_method')).toBe('S256');
    expect(u.searchParams.get('code_challenge')).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(u.searchParams.get('state')).toMatch(/^[A-Za-z0-9_-]{20,}$/);
    expect(u.searchParams.get('scope')).toBe('tweet.read users.read like.read bookmark.read offline.access');
    expect(xScopesFor('read')).toEqual(X_READ_SCOPES);
    expect(xScopesFor('write').join(' ')).toBe('tweet.read users.read like.read bookmark.read offline.access tweet.write like.write bookmark.write');
    expect(X_WRITE_SCOPES).toContain('tweet.write');
    expect(xScopesFor('off')).toEqual([]);
    expect(r.x.manager.knowsState(u.searchParams.get('state') ?? '')).toBe(true);
    expect(r.x.manager.knowsState('other')).toBe(false);
    // The address for a real sign-in is the page of X.
    expect(xBrowserUrl('https://x.com/i/oauth2/authorize', null)).toBe('https://x.com/i/oauth2/authorize');
  });

  it('signs in a public client with client_id in the body, and stores the refresh token in the Keychain only', async () => {
    const r = await rig();
    const res = await xSignIn(r, 'news');
    expect(res.ok, res.text).toBe(true);
    expect(res.text).toContain('@owner_account');
    const token = r.fake.calls('/2/oauth2/token')[0];
    expect(token?.auth).toBeUndefined();
    expect(new URLSearchParams(token?.body).get('client_id')).toBe('public-client');
    expect(new URLSearchParams(token?.body).get('grant_type')).toBe('authorization_code');
    const stored = await r.store.get(xRefreshTokenId('news'));
    expect(stored).toMatch(/^fake-x-refresh-/);
    const file = readFileSync(r.paths.xAccountFile('news'), 'utf8');
    expect(file).not.toContain(stored ?? 'x');
    expect(file).not.toContain('fake-x-access');
    const a = r.x.manager.get('news');
    expect(a?.username).toBe('owner_account');
    expect(a?.userId).toBe(r.fake.me.id);
    expect(r.x.manager.state('news').state).toBe('ready');
    // The users/me call is one user read, counted under the sign-in.
    expect(r.x.spending.usage('news').byUser['sign-in']?.userRead).toBe(1);
    expect(r.changed).toBe(1);
  });

  it('signs in a confidential client with Basic and no client_id', async () => {
    const r = await rig();
    const res = await xSignIn(r, 'bot', { clientId: 'web-client' }, 'web-secret-value-1234567890');
    expect(res.ok, res.text).toBe(true);
    const token = r.fake.calls('/2/oauth2/token')[0];
    expect(token?.auth).toMatch(/^Basic /);
    expect(new URLSearchParams(token?.body).get('client_id')).toBeNull();
    // Without its secret, a confidential client is refused, with a hint.
    const r2 = await rig();
    const bad = await xSignIn(r2, 'bot', { clientId: 'web-client' });
    expect(bad.ok).toBe(false);
    expect(bad.text).toContain('needs its client secret');
  });

  it('takes a state once, refuses an expired one, and one that this agent never started', async () => {
    const r = await rig();
    writeXAccount(r.paths, xAccountOf('news'));
    await r.x.manager.reload();
    const begun = r.x.manager.beginSignIn('news', redirectUriFor(43111));
    const back = new URL(await r.fake.approve(begun.url));
    expect((await r.x.manager.finishSignIn(back.searchParams)).ok).toBe(true);
    const again = await r.x.manager.finishSignIn(back.searchParams);
    expect(again.ok).toBe(false);
    expect(again.account).toBeUndefined();
    expect(again.text).toContain('not known here');
    // A used state is still recognized as one of X for a while, so the root sends it here.
    expect(r.x.manager.knowsState(back.searchParams.get('state') ?? '')).toBe(true);
    const unknown = await r.x.manager.finishSignIn(new URLSearchParams({ state: 'nope', code: 'c' }));
    expect(unknown.ok).toBe(false);
    const late = r.x.manager.beginSignIn('news', redirectUriFor(43111));
    const lateBack = new URL(await r.fake.approve(late.url));
    r.clock.now = new Date(r.clock.now.getTime() + SIGN_IN_WINDOW_MS + 1000);
    const expired = await r.x.manager.finishSignIn(lateBack.searchParams);
    expect(expired.ok).toBe(false);
    expect(expired.text).toContain('older than');
  });

  it('reports access_denied and changes nothing', async () => {
    const r = await rig();
    r.fake.authError = 'access_denied';
    const res = await xSignIn(r, 'news');
    expect(res.ok).toBe(false);
    expect(res.text).toContain('access_denied');
    expect(await r.store.get(xRefreshTokenId('news'))).toBeUndefined();
  });

  it('refuses a sign-in without offline.access, because nothing could be renewed', async () => {
    const r = await rig();
    r.fake.grant = (asked) => asked.filter((s) => s !== 'offline.access');
    const res = await xSignIn(r, 'news');
    expect(res.ok).toBe(false);
    expect(res.text).toContain('offline.access');
  });
});

describe('the renewal of the access token (§A.7)', () => {
  it('stores a new refresh token before it uses the new access token', async () => {
    const r = await rig();
    await xSignIn(r, 'news');
    const first = await r.store.get(xRefreshTokenId('news'));
    const order: string[] = [];
    const set = r.store.set.bind(r.store);
    r.store.set = async (id, v) => {
      order.push(`set ${id}`);
      await set(id, v);
    };
    r.fake.expireAccessTokens();
    r.clock.now = new Date(r.clock.now.getTime() + 3 * 3600_000);
    await r.x.manager.request('news', { method: 'GET', url: 'https://api.x.com/2/users/me' });
    const second = await r.store.get(xRefreshTokenId('news'));
    expect(second).not.toBe(first);
    expect(r.fake.liveRefreshTokens()).toEqual([second]);
    expect(order).toEqual([`set ${xRefreshTokenId('news')}`]);
    // The renewal came before the second call to users/me.
    const paths = r.fake.requests.map((x) => x.path).filter((p) => p !== '/i/oauth2/authorize');
    expect(paths.slice(-2)).toEqual(['/2/oauth2/token', '/2/users/me']);
  });

  it('keeps the refresh token when X gives no new one', async () => {
    const r = await rig();
    await xSignIn(r, 'news');
    r.fake.rotate = false;
    const first = await r.store.get(xRefreshTokenId('news'));
    r.clock.now = new Date(r.clock.now.getTime() + 3 * 3600_000);
    await r.x.manager.request('news', { method: 'GET', url: 'https://api.x.com/2/users/me' });
    expect(await r.store.get(xRefreshTokenId('news'))).toBe(first);
    expect(r.fake.calls('/2/oauth2/token').length).toBe(2);
  });

  it('renews once for calls at the same time', async () => {
    const r = await rig();
    await xSignIn(r, 'news');
    r.clock.now = new Date(r.clock.now.getTime() + 3 * 3600_000);
    r.fake.delayMs = 30;
    await Promise.all([1, 2, 3, 4].map(() => r.x.manager.request('news', { method: 'GET', url: 'https://api.x.com/2/users/me' })));
    expect(r.fake.calls('/2/oauth2/token').length).toBe(2);
  });

  it('loses nothing on a failed renewal, and tries again later', async () => {
    const r = await rig();
    await xSignIn(r, 'news');
    const first = await r.store.get(xRefreshTokenId('news'));
    r.clock.now = new Date(r.clock.now.getTime() + 3 * 3600_000);
    r.fake.renewFails = true;
    await expect(r.x.manager.request('news', { method: 'GET', url: 'https://api.x.com/2/users/me' })).rejects.toThrow(XError);
    expect(await r.store.get(xRefreshTokenId('news'))).toBe(first);
    expect(r.x.manager.state('news').state).toBe('error');
    r.fake.renewFails = false;
    await r.x.manager.request('news', { method: 'GET', url: 'https://api.x.com/2/users/me' });
    expect(r.x.manager.state('news').state).toBe('ready');
  });

  it('ends the sign-in on invalid_grant, tells the user once and asks for a new sign-in', async () => {
    const r = await rig();
    await xSignIn(r, 'news');
    r.clock.now = new Date(r.clock.now.getTime() + 3 * 3600_000);
    r.fake.invalidGrant = true;
    const changedBefore = r.changed;
    for (let i = 0; i < 3; i++) await expect(r.x.manager.request('news', { method: 'GET', url: 'https://api.x.com/2/users/me' })).rejects.toThrow(/sign in again/i);
    expect(r.x.manager.state('news').state).toBe('ended');
    expect(r.notices.length).toBe(1);
    expect(r.changed).toBe(changedBefore + 1);
    // After the end, no request goes to X.
    expect(r.fake.calls('/2/oauth2/token').length).toBe(2);
  });

  it('renews once after an answer 401, then tries the call again', async () => {
    const r = await rig();
    await xSignIn(r, 'news');
    r.fake.expireAccessTokens();
    const me = (await r.x.manager.request('news', { method: 'GET', url: 'https://api.x.com/2/users/me' })) as { data: { username: string } };
    expect(me.data.username).toBe('owner_account');
    expect(r.fake.calls('/2/oauth2/token').length).toBe(2);
  });
});

describe('the disconnect (§A.7)', () => {
  it('revokes at X, deletes the Keychain items, and keeps the counts of the month', async () => {
    const r = await rig();
    await xSignIn(r, 'bot', { clientId: 'web-client' }, 'web-secret-value-1234567890');
    const result = await r.x.manager.disconnect('bot');
    expect(result.revokeError).toBeNull();
    const revokes = r.fake.calls('/2/oauth2/revoke');
    expect(revokes.map((x) => new URLSearchParams(x.body).get('token_type_hint'))).toEqual(['refresh_token', 'access_token']);
    expect(revokes[0]?.auth).toMatch(/^Basic /);
    expect(r.fake.liveRefreshTokens()).toEqual([]);
    expect(await r.store.get(xRefreshTokenId('bot'))).toBeUndefined();
    expect(await r.store.get(xClientSecretId('bot'))).toBeUndefined();
    expect(r.x.spending.usage('bot').byUser['sign-in']?.userRead).toBe(1);
  });

  it('reports a failed revoke and still removes everything here', async () => {
    const r = await rig();
    await xSignIn(r, 'news');
    r.fake.revokeFails = true;
    const result = await r.x.manager.disconnect('news');
    expect(result.revokeError).toContain('503');
    expect(await r.store.get(xRefreshTokenId('news'))).toBeUndefined();
    expect(r.x.manager.get('news')).toBeUndefined();
  });
});

describe('the store of the X accounts (§A.7)', () => {
  it('checks the name, the client id, the level, the limit, the interval and the prices', () => {
    const ok = checkXAccountInput({ name: 'news_1', clientId: 'abcDEF123', level: 'read', monthlyLimitUsd: 5, checkMinutes: 15 }, { needName: true });
    expect(ok.ok).toBe(true);
    const bad = (input: Record<string, unknown>) => {
      const c = checkXAccountInput({ name: 'news', clientId: 'abcDEF123', level: 'read', ...input }, { needName: true });
      return c.ok ? [] : c.problems.join(' ');
    };
    expect(bad({ name: 'News' })).not.toEqual([]);
    expect(bad({ name: '1news' })).not.toEqual([]);
    expect(bad({ name: 'a'.repeat(31) })).not.toEqual([]);
    expect(bad({ clientId: '' })).not.toEqual([]);
    expect(bad({ level: 'admin' })).not.toEqual([]);
    expect(bad({ monthlyLimitUsd: -1 })).not.toEqual([]);
    expect(bad({ checkMinutes: 0 })).not.toEqual([]);
    expect(bad({ checkMinutes: 1441 })).not.toEqual([]);
    expect(bad({ checkMinutes: 1440 })).toEqual([]);
    expect(bad({ monthlyLimitUsd: 0 })).toEqual([]);
    expect(bad({ prices: { postRead: -1 } })).not.toEqual([]);
  });

  it('reads a broken file as broken, and never writes a secret into the file', async () => {
    const r = await rig();
    writeXAccount(r.paths, xAccountOf('news'));
    writeFileSync(r.paths.xAccountFile('broken'), '{ not json');
    writeFileSync(r.paths.xAccountFile('extra'), JSON.stringify({ ...xAccountOf('extra'), refresh_token: 'x' }));
    const all = readXAccounts(r.paths);
    expect(all.find((s) => s.name === 'news')?.ok).toBe(true);
    expect(all.find((s) => s.name === 'broken')?.ok).toBe(false);
    // An unknown key, such as a token that someone put in the file, makes the file broken.
    expect(all.find((s) => s.name === 'extra')?.ok).toBe(false);
    await r.x.manager.reload();
    expect(r.x.manager.state('broken').state).toBe('broken');
    const one = readXAccount(r.paths, 'news');
    expect(one.ok).toBe(true);
    expect(Object.keys(JSON.parse(readFileSync(r.paths.xAccountFile('news'), 'utf8')) as object)).not.toContain('clientSecret');
  });

  it('gives the tool id tool:x_posts_<name>, and leaves out a tool whose id is taken', async () => {
    const r = await rig();
    await xSignIn(r, 'news');
    const free = r.x.toolDefinitions(new Set());
    expect(free.defs.map((d) => d.id)).toEqual(['tool:x_posts_news']);
    const taken = r.x.toolDefinitions(new Set(['tool:x_posts_news']));
    expect(taken.defs).toEqual([]);
    expect(r.x.toolProblem('tool:x_posts_news')).toContain('already has the id');
    expect(r.x.toolProblem('tool:x_posts_home')).toContain('no X account named home');
  });
});

describe('the redaction of the X tokens (§A.7)', () => {
  it('replaces the refresh token, the access token, the verifier and the code in any text', async () => {
    const r = await rig();
    writeXAccount(r.paths, xAccountOf('news'));
    await r.x.manager.reload();
    const begun = r.x.manager.beginSignIn('news', redirectUriFor(43111));
    const pendingValues = [...r.x.manager.forRedaction().keys()];
    expect(pendingValues.length).toBe(1);
    const back = new URL(await r.fake.approve(begun.url));
    await r.x.manager.finishSignIn(back.searchParams);
    const refresh = (await r.store.get(xRefreshTokenId('news'))) ?? '';
    const values = r.x.manager.forRedaction();
    const tokens = [...values.keys()];
    expect(tokens).toContain(refresh);
    expect(tokens.some((t) => t.startsWith('fake-x-access-'))).toBe(true);
    expect(tokens).toContain(back.searchParams.get('code'));
    const redactor = createRedactor(() => values);
    const text = `refresh ${refresh} and access ${tokens.find((t) => t.startsWith('fake-x-access-')) ?? ''}`;
    const out = redactor.redact(text);
    expect(out).not.toContain(refresh);
    expect(out).not.toContain('fake-x-access-');
    // An old token after a renewal is still replaced.
    r.clock.now = new Date(r.clock.now.getTime() + 3 * 3600_000);
    await r.x.manager.request('news', { method: 'GET', url: 'https://api.x.com/2/users/me' });
    expect([...r.x.manager.forRedaction().keys()]).toContain(refresh);
  });
});

describe('the pending sign-ins shared by Google and X', () => {
  it('drops an older sign-in of the same account and keeps a used state known for the window', () => {
    let n = 0;
    const p = createPendingSignIns<{ k: number }>((size) => Buffer.alloc(size, ++n));
    const a = p.begin('one', 'http://127.0.0.1:1/', { k: 1 }, 0);
    const b = p.begin('one', 'http://127.0.0.1:1/', { k: 2 }, 0);
    expect(p.take(a.state, 0).kind).toBe('unknown');
    const t = p.take(b.state, 0);
    expect(t.kind).toBe('ok');
    expect(p.knows(b.state, 1000)).toBe(true);
    expect(p.knows(b.state, SIGN_IN_WINDOW_MS + 1)).toBe(false);
  });
});
