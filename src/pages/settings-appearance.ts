import {
  appearanceView,
  deleteLogo,
  isLogoShape,
  isTheme,
  LOGO_MAX_BYTES,
  readAppearance,
  readLogo,
  saveLogo,
  writeAppearance,
} from '../appearance.js';
import type { Harness } from '../harness/index.js';
import type { RouteHandler } from '../server/index.js';
import { bodyObject, fail, PAGE_CSP } from './http.js';
import type { PageRoute } from './setup-routes.js';

/**
 * The appearance routes of the Settings page (chapter 5.8).
 * Reads and writes `appearance/appearance.json` and `appearance/logo.<ext>`.
 * Every change writes one row in the record of changes (§E.2.2).
 */

/** Media types accepted as raw bytes by the logo upload route. The real type is decided from the bytes. */
export const LOGO_UPLOAD_TYPES = [
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/svg+xml',
  'image/gif',
  'application/octet-stream',
] as const;

export function appearanceRoutes(h: Harness): PageRoute[] {
  const root = h.paths.root;
  const record = (action: string, target: string, summary: string) =>
    h.recordChange({ source: 'settings', section: 'admin', action, target, summary });

  const getAppearance: RouteHandler = (_req, res) => {
    res.json(appearanceView(root));
  };

  const postAppearance: RouteHandler = (req, res) => {
    const body = bodyObject(req.body);
    if (body === undefined) return fail(res, 400, 'The body must be a JSON object with theme or logoShape.');
    const keys = Object.keys(body);
    if (keys.length === 0) return fail(res, 400, 'Send theme, logoShape, or both.');
    for (const k of keys) {
      if (k !== 'theme' && k !== 'logoShape') {
        return fail(res, 400, `Unknown key "${k}". Only theme and logoShape are allowed.`);
      }
    }
    const current = readAppearance(root);
    let nextTheme = current.theme;
    let nextShape = current.logoShape;
    const parts: string[] = [];

    if ('theme' in body) {
      if (!isTheme(body.theme)) return fail(res, 400, 'theme must be system, light or dark.');
      nextTheme = body.theme;
      parts.push(`Set theme to ${nextTheme}.`);
    }
    if ('logoShape' in body) {
      if (!isLogoShape(body.logoShape)) return fail(res, 400, 'logoShape must be circle, square or squircle.');
      nextShape = body.logoShape;
      parts.push(`Set logo shape to ${nextShape}.`);
    }

    writeAppearance(root, { theme: nextTheme, logoShape: nextShape, logo: current.logo });
    record('appearance', 'appearance', parts.join(' '));
    res.json({ ok: true, ...appearanceView(root) });
  };

  const postLogo: RouteHandler = (req, res) => {
    if (req.bytes === undefined) {
      return fail(res, 400, 'Send the raw bytes of a PNG, JPEG or WebP image.');
    }
    const result = saveLogo(root, req.bytes);
    if (!result.ok) return fail(res, 400, result.error);
    record('appearance', 'logo', `Saved the agent logo (${result.ext}).`);
    res.json({ ok: true, ...appearanceView(root) });
  };

  const postLogoRemove: RouteHandler = (_req, res) => {
    const { removed } = deleteLogo(root);
    record('appearance', 'logo', removed ? 'Removed the agent logo.' : 'Removed the agent logo (none was set).');
    res.json({ ok: true, ...appearanceView(root) });
  };

  const getLogo: RouteHandler = (_req, res) => {
    const logo = readLogo(root);
    if (logo === null) {
      res.raw.writeHead(404, {
        'Content-Type': 'text/plain; charset=utf-8',
        'X-Content-Type-Options': 'nosniff',
        'Cache-Control': 'no-store',
        'Content-Security-Policy': PAGE_CSP,
      });
      res.raw.end('No logo is set.');
      return;
    }
    res.raw.writeHead(200, {
      'Content-Type': logo.mime,
      'Content-Length': logo.bytes.length,
      'X-Content-Type-Options': 'nosniff',
      'Cache-Control': 'no-store',
      'Content-Security-Policy': PAGE_CSP,
    });
    res.raw.end(logo.bytes);
  };

  return [
    { method: 'GET', path: '/api/settings/appearance', handler: getAppearance },
    { method: 'POST', path: '/api/settings/appearance', handler: postAppearance },
    {
      method: 'POST',
      path: '/api/settings/appearance/logo',
      handler: postLogo,
      maxBodyBytes: LOGO_MAX_BYTES,
      rawBody: { types: LOGO_UPLOAD_TYPES, maxBytes: LOGO_MAX_BYTES },
    },
    { method: 'POST', path: '/api/settings/appearance/logo/remove', handler: postLogoRemove },
    { method: 'GET', path: '/pages/agent-logo', handler: getLogo },
  ];
}
