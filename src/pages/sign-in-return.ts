import type { Harness } from '../harness/index.js';
import type { RouteHandler } from '../server/index.js';
import { finishGoogleSignIn } from './settings-google.js';
import { finishXSignIn } from './settings-x.js';
import type { PageRoute } from './setup-routes.js';

/**
 * The return address of every sign-in: the root of the Settings server (§A.6, §A.7). Google and X
 * send the browser back here, with the `state` that the sign-in started with. The page session
 * cookie does not travel on that navigation, so the server first answers with a small page that
 * loads the same address again from this site (`bouncePaths` in ../server/server.ts).
 *
 * The state tells which integration started the sign-in. A state that X started, or finished a
 * short time ago, goes to X. Any other state goes to Google, which answers for an unknown state as
 * it did before X existed.
 */
export function signInReturnRoutes(h: Harness): PageRoute[] {
  const getRoot: RouteHandler = async (req, res) => {
    const location = (to: string) => {
      res.raw.setHeader('Location', to);
      res.raw.writeHead(303, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.raw.end('See other');
    };
    if (!req.query.has('state') && !req.query.has('code') && !req.query.has('error')) return location('/settings');
    const state = req.query.get('state') ?? '';
    if (h.x.integration.manager.knowsState(state)) return finishXSignIn(h, req, location);
    return finishGoogleSignIn(h, req, location);
  };
  return [{ method: 'GET', path: '/', handler: getRoot }];
}
