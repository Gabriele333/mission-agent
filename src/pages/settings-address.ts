import type { Harness } from '../harness/index.js';
import { PortTakenError, type RouteHandler } from '../server/index.js';
import { errorText, fail } from './http.js';
import type { PageRoute } from './setup-routes.js';

/**
 * The routes of the "Address of the pages" card in Admin, Computer (§5.8, §J.3).
 * They read the current address and stored port, and move the local server to a new port while it runs.
 */

export const MIN_PAGES_PORT = 1024;
export const MAX_PAGES_PORT = 65535;

/** Ports from 1024 up that browsers refuse to open, from the blocked ports list of the Fetch standard. */
export const BLOCKED_BROWSER_PORTS: readonly number[] = [
  1719, 1720, 1723, 2049, 3659, 4045, 4190, 5060, 5061, 6000, 6566, 6665, 6666, 6667, 6668, 6669, 6679, 6697, 10080,
];

const BLOCKED_SET = new Set<number>(BLOCKED_BROWSER_PORTS);

export function addressRoutes(h: Harness): PageRoute[] {
  const getAddress: RouteHandler = (_req, res) => {
    const { host, port, setPort } = h.pagesAddress();
    const temporary = port !== undefined && setPort !== undefined && port !== setPort;
    const xAccounts = h.x.integration.manager
      .list()
      .map((s) => s.name)
      .sort();
    res.json({
      host,
      port: port ?? null,
      setPort: setPort ?? port ?? null,
      temporary,
      url: port !== undefined ? `http://${host}:${port}` : null,
      min: MIN_PAGES_PORT,
      max: MAX_PAGES_PORT,
      xAccounts,
    });
  };

  const postAddress: RouteHandler = async (req, res) => {
    const body = req.body !== null && typeof req.body === 'object' ? (req.body as Record<string, unknown>) : {};
    const raw = body.port;
    if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < MIN_PAGES_PORT || raw > MAX_PAGES_PORT) {
      return fail(res, 400, `The port must be a whole number from ${MIN_PAGES_PORT} to ${MAX_PAGES_PORT}.`);
    }
    const nextPort = raw;
    if (BLOCKED_SET.has(nextPort)) {
      return fail(res, 400, `Browsers refuse to open port ${nextPort}. Choose another one.`);
    }

    const { host, port: currentPort, setPort } = h.pagesAddress();
    const url = `http://${host}:${nextPort}`;
    if (currentPort === nextPort && setPort === nextPort) {
      res.json({ ok: true, changed: false, port: nextPort, url });
      return;
    }

    try {
      await h.movePagesPort(nextPort);
    } catch (err) {
      if (err instanceof PortTakenError) {
        return fail(res, 409, `Port ${nextPort} is in use by another program on this computer. Choose another one.`);
      }
      return fail(res, 500, `The port could not be changed: ${h.redact(errorText(err))}`);
    }

    const fromPort = currentPort !== undefined && currentPort !== nextPort ? currentPort : setPort;
    const summary =
      fromPort !== undefined && fromPort !== nextPort
        ? `Changed the port of the pages from ${fromPort} to ${nextPort}.`
        : `Set the port of the pages to ${nextPort}.`;
    h.recordChange({ source: 'settings', section: 'admin', action: 'pages-port', target: 'agent', summary });
    res.json({ ok: true, changed: true, port: nextPort, url });
  };

  return [
    { method: 'GET', path: '/api/settings/admin/address', handler: getAddress },
    { method: 'POST', path: '/api/settings/admin/address', handler: postAddress },
  ];
}
