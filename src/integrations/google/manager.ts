import { randomBytes } from 'node:crypto';
import type { Paths } from '../../paths.js';
import {
  accessTokenLabel,
  clientSecretId,
  isAccountName,
  readAccount,
  readAccounts,
  refreshTokenId,
  writeAccount,
  type GoogleAccount,
  type StoredAccount,
} from './accounts.js';
import { CALENDAR_BASE, DRIVE_BASE, GMAIL_BASE, GoogleError, REVOKE_URL, TOKEN_URL, type GoogleCall, type GoogleRequest } from './api.js';
import { CALENDAR_READONLY_SCOPE, CALENDAR_SCOPE, DRIVE_READONLY_SCOPE, DRIVE_SCOPE, GMAIL_MODIFY_SCOPE, GMAIL_READONLY_SCOPE, missingScopes, scopeName, scopesFor, SERVICES } from './services.js';
import { authorizationUrl, createPkce, createState, SIGN_IN_WINDOW_MS } from './signin.js';

/**
 * The Google accounts of the harness while it runs (§A.6): the account files, the sign-in, the
 * access tokens and their renewal, and the removal of an account. The refresh token and the client
 * secret are in the Keychain. The access token is in memory only. Every token that this module
 * holds is given to the redactor. No model can reach any of this: only the Settings page connects,
 * changes or removes an account.
 */

export type AccountState = 'ready' | 'not_signed_in' | 'ended' | 'error' | 'broken';

/** The text that tells the user to sign in again, for the page, a notice and a blocked tool. */
export function signInAgainText(name: string): string {
  return (
    `The sign-in of the Google account ${name} has ended: Google refused to renew its access. ` +
    'Sign in again on the page of the account, in Library, Integrations of the Settings page. ' +
    'A sign-in app whose publishing status is "Testing" loses its sign-in 7 days after the consent.'
  );
}

/** The access of the account was revoked or has expired at Google. Only a new sign-in helps. */
export class SignInEndedError extends Error {
  constructor(readonly account: string) {
    super(signInAgainText(account));
    this.name = 'SignInEndedError';
  }
}

/** The account was never signed in, or its refresh token is missing. */
export class NotSignedInError extends Error {
  constructor(readonly account: string) {
    super(`The Google account ${account} is not signed in. Sign in on the page of the account, in Library, Integrations of the Settings page.`);
    this.name = 'NotSignedInError';
  }
}

export interface GoogleSecrets {
  /** Reads a value. The harness reads it through its cache, so the redactor knows it. */
  get(id: string): Promise<string | undefined>;
  set(id: string, value: string): Promise<void>;
  delete(id: string): Promise<boolean>;
}

export interface GoogleManagerDeps {
  paths: Pick<Paths, 'googleAccountsDir' | 'googleAccountFile'>;
  call: GoogleCall;
  secrets: GoogleSecrets;
  now?: () => Date;
  log?: (text: string) => void;
  /** Tells the user, such as a sign-in that ended. Must not throw. */
  notifyUser?: (text: string) => void;
  /** Called after a change that changes the tools of an account: the harness builds the catalog again. */
  changed?: () => Promise<void>;
  bytes?: (n: number) => Buffer;
}

export interface SignInResult {
  ok: boolean;
  /** The account, when the sign-in could be matched to one. */
  account?: string;
  text: string;
  at: string;
}

export interface GoogleManager {
  /** Reads the account files again, and whether each account has a refresh token. */
  reload(): Promise<void>;
  /** Every account file, valid or not, as the last reload read them. */
  list(): StoredAccount[];
  get(name: string): GoogleAccount | undefined;
  /** The state of an account, in words for the user. */
  state(name: string): { state: AccountState; text: string };
  /** Changes one account file. Reads the file again first. Returns the new account, or undefined when there is none. */
  update(name: string, change: (a: GoogleAccount) => GoogleAccount): GoogleAccount | undefined;
  /** A valid access token, renewed when it ends within a minute. Throws SignInEndedError, NotSignedInError or GoogleError. */
  accessToken(name: string): Promise<string>;
  /** Sends a request with the account's access token. After an answer 401, it renews the token once and tries again. */
  request(name: string, req: Omit<GoogleRequest, 'token'>): Promise<unknown>;
  /** Starts a sign-in: the address of Google for the browser. The return address must be the Settings server's own. */
  beginSignIn(name: string, redirectUri: string): { url: string; scopes: string[] };
  /** Finishes a sign-in from the query of the return address. Each started sign-in can be finished once. */
  finishSignIn(query: URLSearchParams): Promise<SignInResult>;
  /** The result of the last sign-in of an account, for its page. */
  lastSignIn(name: string): SignInResult | undefined;
  /** Revokes the access at Google, and deletes the Keychain items and the file. A failed revoke is reported, and the rest still happens. */
  disconnect(name: string): Promise<{ revokeError: string | null }>;
  /** Every token value that this module holds or held, by the label that the redactor writes. */
  forRedaction(): Map<string, string>;
}

interface Pending {
  account: string;
  verifier: string;
  redirectUri: string;
  scopes: string[];
  createdAt: number;
}

const errorText = (err: unknown) => (err instanceof Error ? err.message : String(err));

export function createGoogleManager(deps: GoogleManagerDeps): GoogleManager {
  const now = deps.now ?? (() => new Date());
  const log = deps.log ?? (() => {});
  const bytes = deps.bytes ?? randomBytes;
  let stored: StoredAccount[] = [];
  const refreshTokens = new Map<string, string>();
  const access = new Map<string, { token: string; expiresAt: number }>();
  /** Token values that are no longer used, kept for the redactor: a run may still print one. */
  const retired = new Map<string, string>();
  const pending = new Map<string, Pending>();
  const renewing = new Map<string, Promise<string>>();
  const results = new Map<string, SignInResult>();

  function retire(value: string | undefined, label: string): void {
    if (value !== undefined && value !== '') retired.set(value, label);
  }

  async function reload(): Promise<void> {
    stored = readAccounts(deps.paths);
    const names = new Set(stored.filter((s) => s.ok).map((s) => s.name));
    for (const name of [...refreshTokens.keys()]) if (!names.has(name)) refreshTokens.delete(name);
    for (const name of names) {
      try {
        const v = await deps.secrets.get(refreshTokenId(name));
        if (v === undefined) refreshTokens.delete(name);
        else refreshTokens.set(name, v);
      } catch (err) {
        log(`The refresh token of the Google account ${name} could not be read: ${errorText(err)}`);
      }
    }
  }

  function get(name: string): GoogleAccount | undefined {
    const s = stored.find((x) => x.name === name);
    return s?.ok === true ? s.account : undefined;
  }

  function state(name: string): { state: AccountState; text: string } {
    const s = stored.find((x) => x.name === name);
    if (s === undefined) return { state: 'broken', text: `There is no Google account named ${name}.` };
    if (!s.ok) return { state: 'broken', text: s.problem };
    const a = s.account;
    if (a.signedInAt === null || !refreshTokens.has(name)) return { state: 'not_signed_in', text: 'Not signed in yet. Sign in to give the agent access to this account.' };
    if (a.endedAt !== null) return { state: 'ended', text: signInAgainText(name) };
    if (a.lastError !== null) return { state: 'error', text: a.lastError.text };
    const missing = SERVICES.flatMap((svc) => missingScopes(svc, a.services[svc.id], a.scopes).map((x) => `${svc.title} lacks ${scopeName(x)}`));
    return { state: 'ready', text: missing.length > 0 ? `Ready. Not available: ${missing.join(', ')}. Google did not grant these scopes.` : 'Ready.' };
  }

  function update(name: string, change: (a: GoogleAccount) => GoogleAccount): GoogleAccount | undefined {
    const r = readAccount(deps.paths, name);
    if (!r.ok) return undefined;
    const next = { ...change(structuredClone(r.account)), changedAt: now().toISOString() };
    writeAccount(deps.paths, next);
    const i = stored.findIndex((x) => x.name === name);
    const entry: StoredAccount = { ok: true, name, account: next };
    if (i === -1) stored.push(entry);
    else stored[i] = entry;
    return next;
  }

  async function endSignIn(name: string): Promise<void> {
    const before = get(name);
    retire(access.get(name)?.token, accessTokenLabel(name));
    access.delete(name);
    update(name, (a) => ({ ...a, endedAt: a.endedAt ?? now().toISOString() }));
    if (before !== undefined && before.endedAt === null) {
      // One notice when the sign-in ends, not one per call.
      log(`The sign-in of the Google account ${name} ended: Google refused to renew its access.`);
      try {
        deps.notifyUser?.(signInAgainText(name));
      } catch {
        // The notice is not essential.
      }
      await deps.changed?.().catch((err: unknown) => log(`The tools were not rebuilt after the sign-in of ${name} ended: ${errorText(err)}`));
    }
  }

  async function renew(name: string): Promise<string> {
    const a = get(name);
    if (a === undefined) throw new NotSignedInError(name);
    if (a.endedAt !== null) throw new SignInEndedError(name);
    const rt = refreshTokens.get(name);
    if (rt === undefined || a.signedInAt === null) throw new NotSignedInError(name);
    const secret = await deps.secrets.get(clientSecretId(name)).catch(() => undefined);
    let body: Record<string, unknown>;
    try {
      body = (await deps.call({
        method: 'POST',
        url: TOKEN_URL,
        form: { client_id: a.clientId, grant_type: 'refresh_token', refresh_token: rt, ...(secret !== undefined ? { client_secret: secret } : {}) },
      })) as Record<string, unknown>;
    } catch (err) {
      if (err instanceof GoogleError && err.oauthError === 'invalid_grant') {
        await endSignIn(name);
        throw new SignInEndedError(name);
      }
      const text = `The access token could not be renewed: ${errorText(err)}`;
      update(name, (x) => ({ ...x, lastError: { at: now().toISOString(), text } }));
      throw err;
    }
    const token = typeof body.access_token === 'string' ? body.access_token : '';
    const expiresIn = typeof body.expires_in === 'number' ? body.expires_in : 3600;
    if (token === '') throw new GoogleError(200, 'Google gave no access token.');
    retire(access.get(name)?.token, accessTokenLabel(name));
    access.set(name, { token, expiresAt: now().getTime() + expiresIn * 1000 });
    if (get(name)?.lastError !== null) update(name, (x) => ({ ...x, lastError: null }));
    return token;
  }

  async function accessToken(name: string): Promise<string> {
    const a = get(name);
    if (a?.endedAt !== null && a?.endedAt !== undefined) throw new SignInEndedError(name);
    const held = access.get(name);
    if (held !== undefined && held.expiresAt - 60_000 > now().getTime()) return held.token;
    const running = renewing.get(name);
    if (running !== undefined) return running;
    const p = renew(name).finally(() => renewing.delete(name));
    renewing.set(name, p);
    return p;
  }

  async function request(name: string, req: Omit<GoogleRequest, 'token'>): Promise<unknown> {
    const token = await accessToken(name);
    try {
      return await deps.call({ ...req, token });
    } catch (err) {
      if (!(err instanceof GoogleError) || err.status !== 401) throw err;
      // The token may have ended early. One renewal, one more try. When another call renewed the
      // token already, the new one is kept and used.
      if (access.get(name)?.token === token) {
        retire(token, accessTokenLabel(name));
        access.delete(name);
      }
      const again = await accessToken(name);
      return deps.call({ ...req, token: again });
    }
  }

  function beginSignIn(name: string, redirectUri: string): { url: string; scopes: string[] } {
    const a = get(name);
    if (a === undefined) throw new Error(`There is no valid Google account named ${name}.`);
    const scopes = scopesFor(a.services, a.push.enabled);
    if (scopes.length === 0) throw new Error('Every service of the account is off, so there is nothing to sign in for.');
    // Old sign-ins of this account end: only the newest one can be finished.
    for (const [k, p] of pending) if (p.account === name || now().getTime() - p.createdAt > SIGN_IN_WINDOW_MS) pending.delete(k);
    const pkce = createPkce(bytes);
    const st = createState(bytes);
    pending.set(st, { account: name, verifier: pkce.verifier, redirectUri, scopes, createdAt: now().getTime() });
    const url = authorizationUrl({ clientId: a.clientId, redirectUri, scopes, state: st, challenge: pkce.challenge, ...(a.address !== null ? { loginHint: a.address } : {}) });
    return { url, scopes };
  }

  function result(account: string | undefined, ok: boolean, text: string): SignInResult {
    const r: SignInResult = { ok, text, at: now().toISOString(), ...(account !== undefined ? { account } : {}) };
    if (account !== undefined) results.set(account, r);
    return r;
  }

  async function finishSignIn(query: URLSearchParams): Promise<SignInResult> {
    const st = query.get('state') ?? '';
    const p = pending.get(st);
    if (p === undefined) {
      return result(undefined, false, 'This sign-in is not known here: it was used already, it was replaced by a newer one, or it was not started on this agent. Start the sign-in again on the page of the account.');
    }
    // A started sign-in can be finished once, whatever happens next.
    pending.delete(st);
    const name = p.account;
    if (now().getTime() - p.createdAt > SIGN_IN_WINDOW_MS) {
      return result(name, false, `The sign-in is older than ${SIGN_IN_WINDOW_MS / 60_000} minutes. Start it again.`);
    }
    const error = query.get('error');
    if (error !== null) {
      const safe = error.replace(/[^A-Za-z0-9_.-]/g, '').slice(0, 60);
      const text = safe === 'access_denied' ? 'Google answered access_denied: the sign-in was cancelled or refused. Nothing changed.' : `Google did not sign you in. Its answer: ${safe}. Nothing changed.`;
      return result(name, false, text);
    }
    const code = query.get('code');
    if (code === null || code === '') return result(name, false, 'Google sent no code back. Nothing changed. Start the sign-in again.');
    retire(code, `credential:google_${name}.sign_in_code`);
    const a = get(name);
    if (a === undefined) return result(name, false, `The account ${name} was removed during the sign-in.`);
    const secret = await deps.secrets.get(clientSecretId(name)).catch(() => undefined);
    let body: Record<string, unknown>;
    try {
      body = (await deps.call({
        method: 'POST',
        url: TOKEN_URL,
        form: {
          client_id: a.clientId,
          code,
          code_verifier: p.verifier,
          grant_type: 'authorization_code',
          redirect_uri: p.redirectUri,
          ...(secret !== undefined ? { client_secret: secret } : {}),
        },
      })) as Record<string, unknown>;
    } catch (err) {
      const hint =
        err instanceof GoogleError && (err.oauthError === 'invalid_client' || err.oauthError === 'invalid_request')
          ? ' Check the client id and the client secret. If you left the secret empty, paste it in Edit and sign in again.'
          : '';
      return result(name, false, `The code of Google could not be exchanged for tokens: ${errorText(err)}.${hint}`);
    }
    const refresh = typeof body.refresh_token === 'string' ? body.refresh_token : '';
    const token = typeof body.access_token === 'string' ? body.access_token : '';
    if (refresh === '' || token === '') {
      return result(name, false, 'Google gave no refresh token, so the agent cannot keep the access. Remove the access of the app in your Google account settings, then sign in again.');
    }
    const granted = typeof body.scope === 'string' ? body.scope.split(/\s+/).filter((x) => x !== '') : [...p.scopes];
    const expiresIn = typeof body.expires_in === 'number' ? body.expires_in : 3600;
    retire(refreshTokens.get(name), refreshTokenId(name));
    try {
      await deps.secrets.set(refreshTokenId(name), refresh);
    } catch (err) {
      return result(name, false, `The refresh token could not be stored in the Keychain: ${errorText(err)}`);
    }
    refreshTokens.set(name, refresh);
    retire(access.get(name)?.token, accessTokenLabel(name));
    access.set(name, { token, expiresAt: now().getTime() + expiresIn * 1000 });
    // The mail address of the account, read with the scope of the first service that can read it.
    let address: string | null = a.address;
    let addressNote = '';
    if (granted.includes(GMAIL_READONLY_SCOPE) || granted.includes(GMAIL_MODIFY_SCOPE)) {
      try {
        const profile = (await deps.call({ method: 'GET', url: `${GMAIL_BASE}/profile`, token })) as Record<string, unknown>;
        if (typeof profile.emailAddress === 'string') address = profile.emailAddress;
      } catch (err) {
        addressNote = ` The mail address could not be read: ${errorText(err)}`;
      }
    } else if (granted.includes(CALENDAR_READONLY_SCOPE) || granted.includes(CALENDAR_SCOPE)) {
      // Without Gmail: the id of the primary calendar is the mail address of the account.
      try {
        const primary = (await deps.call({ method: 'GET', url: `${CALENDAR_BASE}/users/me/calendarList/primary`, token })) as Record<string, unknown>;
        if (typeof primary.id === 'string' && primary.id.includes('@')) address = primary.id;
      } catch (err) {
        addressNote = ` The mail address could not be read: ${errorText(err)}`;
      }
    } else if (granted.includes(DRIVE_READONLY_SCOPE) || granted.includes(DRIVE_SCOPE)) {
      // Google Drive only: the user of about.get is the account. Google may leave out the address.
      try {
        const about = (await deps.call({ method: 'GET', url: `${DRIVE_BASE}/about`, query: { fields: 'user(emailAddress)' }, token })) as { user?: { emailAddress?: unknown } };
        if (typeof about.user?.emailAddress === 'string' && about.user.emailAddress.includes('@')) address = about.user.emailAddress;
      } catch (err) {
        addressNote = ` The mail address could not be read: ${errorText(err)}`;
      }
    }
    const at = now().toISOString();
    update(name, (x) => ({ ...x, scopes: granted, address, signedInAt: at, endedAt: null, lastError: null }));
    await deps.changed?.().catch((err: unknown) => log(`The tools were not rebuilt after the sign-in of ${name}: ${errorText(err)}`));
    const fresh = get(name);
    const missing = fresh === undefined ? [] : SERVICES.flatMap((svc) => missingScopes(svc, fresh.services[svc.id], fresh.scopes).map((x) => `${svc.title} (${scopeName(x)})`));
    const pushMissing = fresh?.push.enabled === true && !granted.some((g) => g.endsWith('/auth/pubsub'));
    return result(
      name,
      true,
      `Signed in${address !== null ? ` as ${address}` : ''}.` +
        (missing.length > 0 ? ` Google did not grant every scope, so these are not available: ${missing.join(', ')}.` : '') +
        (pushMissing ? ' Google did not grant the Pub/Sub scope, so real-time push cannot work. The agent checks for new mail at its interval.' : '') +
        addressNote,
    );
  }

  async function disconnect(name: string): Promise<{ revokeError: string | null }> {
    let revokeError: string | null = null;
    const rt = refreshTokens.get(name) ?? (await deps.secrets.get(refreshTokenId(name)).catch(() => undefined));
    const token = rt ?? access.get(name)?.token;
    if (token !== undefined) {
      try {
        // Revoking the refresh token revokes its access tokens too.
        await deps.call({ method: 'POST', url: REVOKE_URL, form: { token } });
      } catch (err) {
        revokeError = errorText(err);
      }
    }
    retire(rt, refreshTokenId(name));
    retire(access.get(name)?.token, accessTokenLabel(name));
    access.delete(name);
    refreshTokens.delete(name);
    for (const [k, p] of pending) if (p.account === name) pending.delete(k);
    results.delete(name);
    for (const id of [refreshTokenId(name), clientSecretId(name)]) {
      try {
        await deps.secrets.delete(id);
      } catch (err) {
        log(`The Keychain item ${id} could not be deleted: ${errorText(err)}`);
      }
    }
    stored = stored.filter((s) => s.name !== name);
    return { revokeError };
  }

  function forRedaction(): Map<string, string> {
    const map = new Map(retired);
    for (const [name, v] of refreshTokens) map.set(v, refreshTokenId(name));
    for (const [name, v] of access) map.set(v.token, accessTokenLabel(name));
    for (const p of pending.values()) map.set(p.verifier, `credential:google_${p.account}.sign_in_verifier`);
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
    lastSignIn: (name) => (isAccountName(name) ? results.get(name) : undefined),
    disconnect,
    forRedaction,
  };
}
