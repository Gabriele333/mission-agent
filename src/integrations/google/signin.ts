import { createHash, randomBytes } from 'node:crypto';
import { AUTH_URL, googleUrl } from './api.js';

/**
 * The parts of the sign-in with Google that hold no state (§A.6): PKCE with S256, the random
 * `state`, and the address that sends the browser to Google. The user's own sign-in app (OAuth
 * client) is used. Nothing passes through the author of the program.
 */

/** How long a sign-in that the Settings page started may be finished. */
export const SIGN_IN_WINDOW_MS = 10 * 60_000;

export interface Pkce {
  verifier: string;
  challenge: string;
}

/** A verifier of 43 characters from 32 random bytes, and its S256 challenge (RFC 7636). */
export function createPkce(bytes: (n: number) => Buffer = randomBytes): Pkce {
  const verifier = bytes(32).toString('base64url');
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  return { verifier, challenge };
}

export function createState(bytes: (n: number) => Buffer = randomBytes): string {
  return bytes(24).toString('base64url');
}

/** The return address of the sign-in: the root of the Settings server on this computer. */
export function redirectUriFor(port: number): string {
  return `http://127.0.0.1:${port}/`;
}

/**
 * The address that sends the browser to Google. It asks for offline access, so Google gives a
 * refresh token, and for the consent screen each time, so a new sign-in gives a new refresh token.
 * In a test, it is the fake server's sign-in page.
 */
export function authorizationUrl(o: { clientId: string; redirectUri: string; scopes: readonly string[]; state: string; challenge: string; loginHint?: string }): string {
  const u = new URL(AUTH_URL);
  u.searchParams.set('client_id', o.clientId);
  u.searchParams.set('redirect_uri', o.redirectUri);
  u.searchParams.set('response_type', 'code');
  u.searchParams.set('scope', o.scopes.join(' '));
  u.searchParams.set('state', o.state);
  u.searchParams.set('code_challenge', o.challenge);
  u.searchParams.set('code_challenge_method', 'S256');
  u.searchParams.set('access_type', 'offline');
  u.searchParams.set('prompt', 'consent');
  if (o.loginHint !== undefined && o.loginHint !== '') u.searchParams.set('login_hint', o.loginHint);
  return googleUrl(u.toString());
}
