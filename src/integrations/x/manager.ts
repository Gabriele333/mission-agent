import { randomBytes } from 'node:crypto';
import type { Paths } from '../../paths.js';
import { createPendingSignIns, SIGN_IN_WINDOW_MS } from '../oauth.js';
import {
  isXAccountName,
  readXAccount,
  readXAccounts,
  writeXAccount,
  xAccessTokenLabel,
  xClientSecretId,
  xRefreshTokenId,
  type StoredXAccount,
  type XAccount,
  type XLevel,
} from './accounts.js';
import { X_API_BASE, X_AUTH_URL, X_REVOKE_URL, X_TOKEN_URL, xBrowserUrl, XError, type XCall, type XRequest } from './api.js';
import { SIGN_IN_USER, type Spending } from './spending.js';

/**
 * The X accounts of the harness while it runs (§A.7): the account files, the sign-in, the access
 * tokens and their renewal, the rate limits that X reported, and the removal of an account. The
 * refresh token and the client secret are in the Keychain. The access token is in memory only.
 * Every token that this module holds is given to the redactor. No model can reach any of this:
 * only the Settings page connects, changes or removes an account.
 *
 * X may give a new refresh token at each renewal. The manager assumes it does: a new refresh token
 * is stored in the Keychain before the new access token is used, one renewal runs at a time for an
 * account, and the stored refresh token is replaced only after X answered with a new one.
 */

/** The scopes of each level. Read only can read posts, users, likes and bookmarks. Read and write can also change them. */
export const X_READ_SCOPES = ['tweet.read', 'users.read', 'like.read', 'bookmark.read', 'offline.access'] as const;
export const X_WRITE_SCOPES = [...X_READ_SCOPES, 'tweet.write', 'like.write', 'bookmark.write'] as const;

export function xScopesFor(level: XLevel): string[] {
  if (level === 'off') return [];
  return [...(level === 'write' ? X_WRITE_SCOPES : X_READ_SCOPES)];
}

/** The scopes of a level that X did not grant. */
export function missingXScopes(level: XLevel, granted: readonly string[] | null): string[] {
  const wanted = xScopesFor(level);
  if (granted === null) return wanted;
  return wanted.filter((s) => !granted.includes(s));
}

export type XAccountState = 'ready' | 'not_signed_in' | 'ended' | 'error' | 'broken';

/** The text that tells the user to sign in again, for the page, a notice and a blocked tool. */
export function xSignInAgainText(name: string): string {
  return `The sign-in of the X account ${name} has ended: X refused to renew its access. Sign in again on the page of the account, in Library, Integrations of the Settings page.`;
}

export class XSignInEndedError extends Error {
  constructor(readonly account: string) {
    super(xSignInAgainText(account));
    this.name = 'XSignInEndedError';
  }
}

export class XNotSignedInError extends Error {
  constructor(readonly account: string) {
    super(`The X account ${account} is not signed in. Sign in on the page of the account, in Library, Integrations of the Settings page.`);
    this.name = 'XNotSignedInError';
  }
}

export interface XSecrets {
  get(id: string): Promise<string | undefined>;
  set(id: string, value: string): Promise<void>;
  delete(id: string): Promise<boolean>;
}

export interface XManagerDeps {
  paths: Pick<Paths, 'xAccountsDir' | 'xAccountFile'>;
  call: XCall;
  secrets: XSecrets;
  spending: Spending;
  now?: () => Date;
  log?: (text: string) => void;
  notifyUser?: (text: string) => void;
  changed?: () => Promise<void>;
  bytes?: (n: number) => Buffer;
}

export interface XSignInResult {
  ok: boolean;
  account?: string;
  text: string;
  at: string;
}

export interface XManager {
  reload(): Promise<void>;
  list(): StoredXAccount[];
  get(name: string): XAccount | undefined;
  state(name: string): { state: XAccountState; text: string };
  update(name: string, change: (a: XAccount) => XAccount): XAccount | undefined;
  accessToken(name: string): Promise<string>;
  /** Sends a request with the account's access token. After an answer 401, it renews the token once and tries again. */
  request(name: string, req: Omit<XRequest, 'token' | 'basic'>): Promise<unknown>;
  beginSignIn(name: string, redirectUri: string): { url: string; scopes: string[] };
  finishSignIn(query: URLSearchParams): Promise<XSignInResult>;
  lastSignIn(name: string): XSignInResult | undefined;
  /** Whether a state of the return address belongs to a sign-in that this manager started. */
  knowsState(state: string): boolean;
  disconnect(name: string): Promise<{ revokeError: string | null }>;
  forRedaction(): Map<string, string>;
  /** When X accepts the next call of this kind for the account, in ms, or undefined when it does now. */
  limitedUntil(name: string, kind: string): number | undefined;
  /** Notes that X answered 429 for a kind of call, with the time when it accepts the next one. */
  noteLimit(name: string, kind: string, resetAt: number): void;
}

const errorText = (err: unknown) => (err instanceof Error ? err.message : String(err));

export function createXManager(deps: XManagerDeps): XManager {
  const now = deps.now ?? (() => new Date());
  const log = deps.log ?? (() => {});
  const bytes = deps.bytes ?? randomBytes;
  let stored: StoredXAccount[] = [];
  const refreshTokens = new Map<string, string>();
  const access = new Map<string, { token: string; expiresAt: number }>();
  const retired = new Map<string, string>();
  const pending = createPendingSignIns<{ scopes: string[] }>(bytes);
  const renewing = new Map<string, Promise<string>>();
  const results = new Map<string, XSignInResult>();
  const limits = new Map<string, number>();

  function retire(value: string | undefined, label: string): void {
    if (value !== undefined && value !== '') retired.set(value, label);
  }

  async function reload(): Promise<void> {
    stored = readXAccounts(deps.paths);
    const names = new Set(stored.filter((s) => s.ok).map((s) => s.name));
    for (const name of [...refreshTokens.keys()]) if (!names.has(name)) refreshTokens.delete(name);
    for (const name of names) {
      try {
        const v = await deps.secrets.get(xRefreshTokenId(name));
        if (v === undefined) refreshTokens.delete(name);
        else refreshTokens.set(name, v);
      } catch (err) {
        log(`The refresh token of the X account ${name} could not be read: ${errorText(err)}`);
      }
    }
  }

  function get(name: string): XAccount | undefined {
    const s = stored.find((x) => x.name === name);
    return s?.ok === true ? s.account : undefined;
  }

  function state(name: string): { state: XAccountState; text: string } {
    const s = stored.find((x) => x.name === name);
    if (s === undefined) return { state: 'broken', text: `There is no X account named ${name}.` };
    if (!s.ok) return { state: 'broken', text: s.problem };
    const a = s.account;
    if (a.signedInAt === null || !refreshTokens.has(name)) return { state: 'not_signed_in', text: 'Not signed in yet. Sign in to give the agent access to this account.' };
    if (a.endedAt !== null) return { state: 'ended', text: xSignInAgainText(name) };
    if (a.lastError !== null) return { state: 'error', text: a.lastError.text };
    const missing = missingXScopes(a.level, a.scopes);
    return { state: 'ready', text: missing.length > 0 ? `Ready. X did not grant these scopes, so some operations fail: ${missing.join(', ')}.` : 'Ready.' };
  }

  function update(name: string, change: (a: XAccount) => XAccount): XAccount | undefined {
    const r = readXAccount(deps.paths, name);
    if (!r.ok) return undefined;
    const next = { ...change(structuredClone(r.account)), changedAt: now().toISOString() };
    writeXAccount(deps.paths, next);
    const i = stored.findIndex((x) => x.name === name);
    const entry: StoredXAccount = { ok: true, name, account: next };
    if (i === -1) stored.push(entry);
    else stored[i] = entry;
    return next;
  }

  /** How the token address and the revoke address learn the client: Basic with a secret, else client_id in the body. */
  async function client(a: XAccount): Promise<{ basic?: { id: string; secret: string }; form: Record<string, string> }> {
    const secret = await deps.secrets.get(xClientSecretId(a.name)).catch(() => undefined);
    if (secret !== undefined && secret !== '') return { basic: { id: a.clientId, secret }, form: {} };
    return { form: { client_id: a.clientId } };
  }

  async function endSignIn(name: string): Promise<void> {
    const before = get(name);
    retire(access.get(name)?.token, xAccessTokenLabel(name));
    access.delete(name);
    update(name, (a) => ({ ...a, endedAt: a.endedAt ?? now().toISOString() }));
    if (before !== undefined && before.endedAt === null) {
      // One notice when the sign-in ends, not one per call.
      log(`The sign-in of the X account ${name} ended: X refused to renew its access.`);
      try {
        deps.notifyUser?.(xSignInAgainText(name));
      } catch {
        // The notice is not essential.
      }
      await deps.changed?.().catch((err: unknown) => log(`The tools were not rebuilt after the sign-in of ${name} ended: ${errorText(err)}`));
    }
  }

  async function renew(name: string): Promise<string> {
    const a = get(name);
    if (a === undefined) throw new XNotSignedInError(name);
    if (a.endedAt !== null) throw new XSignInEndedError(name);
    const rt = refreshTokens.get(name);
    if (rt === undefined || a.signedInAt === null) throw new XNotSignedInError(name);
    const c = await client(a);
    let body: Record<string, unknown>;
    try {
      body = (await deps.call({ method: 'POST', url: X_TOKEN_URL, ...(c.basic !== undefined ? { basic: c.basic } : {}), form: { ...c.form, grant_type: 'refresh_token', refresh_token: rt } })) as Record<string, unknown>;
    } catch (err) {
      if (err instanceof XError && err.oauthError === 'invalid_grant') {
        await endSignIn(name);
        throw new XSignInEndedError(name);
      }
      // The stored refresh token stays: a later renewal tries it again.
      const text = `The access token could not be renewed: ${errorText(err)}`;
      update(name, (x) => ({ ...x, lastError: { at: now().toISOString(), text } }));
      throw err;
    }
    const token = typeof body.access_token === 'string' ? body.access_token : '';
    const expiresIn = typeof body.expires_in === 'number' ? body.expires_in : 7200;
    if (token === '') throw new XError(200, 'X gave no access token.');
    const newRefresh = typeof body.refresh_token === 'string' && body.refresh_token !== '' ? body.refresh_token : undefined;
    let storeError: string | undefined;
    if (newRefresh !== undefined && newRefresh !== rt) {
      // The new refresh token goes to the Keychain before the new access token is used.
      try {
        await deps.secrets.set(xRefreshTokenId(name), newRefresh);
      } catch (err) {
        storeError = `X gave a new refresh token, and it could not be stored in the Keychain: ${errorText(err)}. The agent keeps it in memory until it stops. Sign in again after the next restart.`;
        log(`The X account ${name}: ${storeError}`);
      }
      retire(rt, xRefreshTokenId(name));
      refreshTokens.set(name, newRefresh);
    }
    retire(access.get(name)?.token, xAccessTokenLabel(name));
    access.set(name, { token, expiresAt: now().getTime() + expiresIn * 1000 });
    if (storeError !== undefined) update(name, (x) => ({ ...x, lastError: { at: now().toISOString(), text: storeError } }));
    else if (get(name)?.lastError !== null) update(name, (x) => ({ ...x, lastError: null }));
    return token;
  }

  async function accessToken(name: string): Promise<string> {
    const a = get(name);
    if (a?.endedAt !== null && a?.endedAt !== undefined) throw new XSignInEndedError(name);
    const held = access.get(name);
    if (held !== undefined && held.expiresAt - 60_000 > now().getTime()) return held.token;
    // One renewal at a time for an account: a second caller waits for the first one.
    const running = renewing.get(name);
    if (running !== undefined) return running;
    const p = renew(name).finally(() => renewing.delete(name));
    renewing.set(name, p);
    return p;
  }

  async function request(name: string, req: Omit<XRequest, 'token' | 'basic'>): Promise<unknown> {
    const token = await accessToken(name);
    try {
      return await deps.call({ ...req, token });
    } catch (err) {
      if (!(err instanceof XError) || err.status !== 401) throw err;
      if (access.get(name)?.token === token) {
        retire(token, xAccessTokenLabel(name));
        access.delete(name);
      }
      const again = await accessToken(name);
      return deps.call({ ...req, token: again });
    }
  }

  function beginSignIn(name: string, redirectUri: string): { url: string; scopes: string[] } {
    const a = get(name);
    if (a === undefined) throw new Error(`There is no valid X account named ${name}.`);
    const scopes = xScopesFor(a.level);
    if (scopes.length === 0) throw new Error('The level of the account is Off, so there is nothing to sign in for. Choose a level in Edit first.');
    const { state: st, pkce } = pending.begin(name, redirectUri, { scopes }, now().getTime());
    const u = new URL(X_AUTH_URL);
    u.searchParams.set('response_type', 'code');
    u.searchParams.set('client_id', a.clientId);
    u.searchParams.set('redirect_uri', redirectUri);
    u.searchParams.set('scope', scopes.join(' '));
    u.searchParams.set('state', st);
    u.searchParams.set('code_challenge', pkce.challenge);
    u.searchParams.set('code_challenge_method', 'S256');
    return { url: xBrowserUrl(u.toString()), scopes };
  }

  function result(account: string | undefined, ok: boolean, text: string): XSignInResult {
    const r: XSignInResult = { ok, text, at: now().toISOString(), ...(account !== undefined ? { account } : {}) };
    if (account !== undefined) results.set(account, r);
    return r;
  }

  async function finishSignIn(query: URLSearchParams): Promise<XSignInResult> {
    const taken = pending.take(query.get('state') ?? '', now().getTime());
    if (taken.kind === 'unknown') {
      return result(undefined, false, 'This sign-in is not known here: it was used already, it was replaced by a newer one, or it was not started on this agent. Start the sign-in again on the page of the account.');
    }
    const p = taken.entry;
    const name = p.account;
    if (taken.kind === 'expired') return result(name, false, `The sign-in is older than ${SIGN_IN_WINDOW_MS / 60_000} minutes. Start it again.`);
    const error = query.get('error');
    if (error !== null) {
      const safe = error.replace(/[^A-Za-z0-9_.-]/g, '').slice(0, 60);
      return result(name, false, safe === 'access_denied' ? 'X answered access_denied: the sign-in was cancelled or refused. Nothing changed.' : `X did not sign you in. Its answer: ${safe}. Nothing changed.`);
    }
    const code = query.get('code');
    if (code === null || code === '') return result(name, false, 'X sent no code back. Nothing changed. Start the sign-in again.');
    retire(code, `credential:x_${name}.sign_in_code`);
    const a = get(name);
    if (a === undefined) return result(name, false, `The account ${name} was removed during the sign-in.`);
    // The code of X is valid for 30 seconds: it is exchanged at once, before anything else.
    const c = await client(a);
    let body: Record<string, unknown>;
    try {
      body = (await deps.call({
        method: 'POST',
        url: X_TOKEN_URL,
        ...(c.basic !== undefined ? { basic: c.basic } : {}),
        form: { ...c.form, code, grant_type: 'authorization_code', redirect_uri: p.redirectUri, code_verifier: p.verifier },
      })) as Record<string, unknown>;
    } catch (err) {
      const hint =
        err instanceof XError && (err.oauthError === 'invalid_client' || err.oauthError === 'unauthorized_client' || err.status === 401)
          ? ' Check the client id and the client secret. A "Web App" or an "Automated App or bot" needs its client secret. A "Native App" has none.'
          : err instanceof XError && err.oauthError === 'invalid_request'
            ? ' Check that the return address in the settings of your app at X is exactly the one on this page, with the port and the slash at the end. The code of X is valid for 30 seconds only.'
            : '';
      return result(name, false, `The code of X could not be exchanged for tokens: ${errorText(err)}.${hint}`);
    }
    const refresh = typeof body.refresh_token === 'string' ? body.refresh_token : '';
    const token = typeof body.access_token === 'string' ? body.access_token : '';
    if (refresh === '' || token === '') {
      return result(name, false, 'X gave no refresh token, so the agent cannot keep the access. The sign-in asks for offline.access: check that your app at X allows it, then sign in again.');
    }
    const granted = typeof body.scope === 'string' ? body.scope.split(/\s+/).filter((x) => x !== '') : [...p.data.scopes];
    const expiresIn = typeof body.expires_in === 'number' ? body.expires_in : 7200;
    retire(refreshTokens.get(name), xRefreshTokenId(name));
    try {
      await deps.secrets.set(xRefreshTokenId(name), refresh);
    } catch (err) {
      return result(name, false, `The refresh token could not be stored in the Keychain: ${errorText(err)}`);
    }
    refreshTokens.set(name, refresh);
    retire(access.get(name)?.token, xAccessTokenLabel(name));
    access.set(name, { token, expiresAt: now().getTime() + expiresIn * 1000 });
    // The user id and the user name of the account. It is one user read, counted as the use of the sign-in.
    let userId = a.userId;
    let username = a.username;
    let note = '';
    try {
      const me = (await deps.call({ method: 'GET', url: `${X_API_BASE}/users/me`, token })) as { data?: { id?: unknown; username?: unknown } };
      if (typeof me.data?.id === 'string' && /^\d{1,19}$/.test(me.data.id)) userId = me.data.id;
      if (typeof me.data?.username === 'string' && /^[A-Za-z0-9_]{1,15}$/.test(me.data.username)) username = me.data.username;
      if (userId !== null) deps.spending.countRead(a, SIGN_IN_USER, { users: [userId] });
    } catch (err) {
      note = ` The user name could not be read: ${errorText(err)}`;
    }
    const at = now().toISOString();
    update(name, (x) => ({ ...x, scopes: granted, userId, username, signedInAt: at, endedAt: null, lastError: null }));
    await deps.changed?.().catch((err: unknown) => log(`The tools were not rebuilt after the sign-in of ${name}: ${errorText(err)}`));
    const missing = missingXScopes(a.level, granted).filter((s) => s !== 'offline.access');
    return result(
      name,
      true,
      `Signed in${username !== null ? ` as @${username}` : ''}.` + (missing.length > 0 ? ` X did not grant every scope, so some operations fail: ${missing.join(', ')}.` : '') + note,
    );
  }

  async function disconnect(name: string): Promise<{ revokeError: string | null }> {
    const errors: string[] = [];
    const rt = refreshTokens.get(name) ?? (await deps.secrets.get(xRefreshTokenId(name)).catch(() => undefined));
    const at = access.get(name)?.token;
    const a = get(name) ?? (() => {
      const r = readXAccount(deps.paths, name);
      return r.ok ? r.account : undefined;
    })();
    if (a !== undefined) {
      const c = await client(a);
      // The refresh token is revoked first. The access token in memory is revoked too. Its failure
      // counts only when there was no refresh token: a revoked refresh token may have ended it already.
      for (const [token, hint] of [[rt, 'refresh_token'], [at, 'access_token']] as const) {
        if (token === undefined) continue;
        try {
          await deps.call({ method: 'POST', url: X_REVOKE_URL, ...(c.basic !== undefined ? { basic: c.basic } : {}), form: { ...c.form, token, token_type_hint: hint } });
        } catch (err) {
          if (hint === 'refresh_token' || rt === undefined) errors.push(errorText(err));
          else log(`The access token of the X account ${name} was not revoked: ${errorText(err)}`);
        }
      }
    }
    retire(rt, xRefreshTokenId(name));
    retire(at, xAccessTokenLabel(name));
    access.delete(name);
    refreshTokens.delete(name);
    pending.dropAccount(name);
    results.delete(name);
    for (const k of [...limits.keys()]) if (k.startsWith(`${name}|`)) limits.delete(k);
    for (const id of [xRefreshTokenId(name), xClientSecretId(name)]) {
      try {
        await deps.secrets.delete(id);
      } catch (err) {
        log(`The Keychain item ${id} could not be deleted: ${errorText(err)}`);
      }
    }
    deps.spending.forget(name);
    stored = stored.filter((s) => s.name !== name);
    return { revokeError: errors.length > 0 ? errors[0] ?? null : null };
  }

  function forRedaction(): Map<string, string> {
    const map = new Map(retired);
    for (const [name, v] of refreshTokens) map.set(v, xRefreshTokenId(name));
    for (const [name, v] of access) map.set(v.token, xAccessTokenLabel(name));
    for (const p of pending.verifiers()) map.set(p.verifier, `credential:x_${p.account}.sign_in_verifier`);
    return map;
  }

  return {
    reload,
    list: () => [...stored],
    get,
    state,
    update,
    accessToken,
    request,
    beginSignIn,
    finishSignIn,
    lastSignIn: (name) => (isXAccountName(name) ? results.get(name) : undefined),
    knowsState: (st) => pending.knows(st, now().getTime()),
    disconnect,
    forRedaction,
    limitedUntil(name, kind) {
      const at = limits.get(`${name}|${kind}`);
      if (at === undefined) return undefined;
      if (at <= now().getTime()) {
        limits.delete(`${name}|${kind}`);
        return undefined;
      }
      return at;
    },
    noteLimit(name, kind, resetAt) {
      limits.set(`${name}|${kind}`, resetAt);
    },
  };
}
