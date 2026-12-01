import { AUTH_URL, googleUrl } from './api.js';

/**
 * The parts of the sign-in with Google that hold no state (§A.6). PKCE with S256, the random
 * `state` and the return address are shared with the other integrations (../oauth.ts). The user's
 * own sign-in app (OAuth client) is used. Nothing passes through the author of the program.
 */

export { createPkce, createState, redirectUriFor, SIGN_IN_WINDOW_MS, type Pkce } from '../oauth.js';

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
