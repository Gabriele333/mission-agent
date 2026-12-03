import { readAppearance } from '../appearance.js';
import { openStoreReadOnly } from '../db/index.js';
import type { Harness } from '../harness/index.js';
import type { RouteHandler } from '../server/index.js';
import { COMMON_JS } from './assets/common.js';
import { DASHBOARD_JS } from './assets/dashboard.js';
import { dashboardHtml, settingsHtml } from './assets/html.js';
import { SETTINGS_MISSIONS_JS } from './assets/settings-missions.js';
import { SETTINGS_RECORDS_JS } from './assets/settings-records.js';
import { SETTINGS_JS, SETTINGS_START_JS } from './assets/settings.js';
import { STYLE_CSS } from './assets/style.js';
import {
  approvalsView,
  codeView,
  costView,
  harnessView,
  memoryView,
  missionsView,
  runsView,
  summaryView,
  type DashboardSource,
} from './dashboard-data.js';
import { fail, sendPageFile } from './http.js';
import { appearanceRoutes } from './settings-appearance.js';
import { addressRoutes } from './settings-address.js';
import { accessHolderRoutes } from './access-holders.js';
import { missionRoutes } from './settings-missions.js';
import { recordRoutes } from './settings-records.js';
import { toolRoutes } from './settings-tools.js';
import { mcpRoutes } from './settings-mcp.js';
import { googleRoutes } from './settings-google.js';
import { SETTINGS_GOOGLE_JS } from './assets/settings-google.js';
import { xRoutes } from './settings-x.js';
import { SETTINGS_X_JS } from './assets/settings-x.js';
import { signInReturnRoutes } from './sign-in-return.js';
import { SETTINGS_MCP_JS } from './assets/settings-mcp.js';
import { memoryRoutes } from './settings-memory.js';
import { memoryViewRoutes } from './memory-views.js';
import { SETTINGS_MEMORY_JS } from './assets/settings-memory.js';
import { SETTINGS_TOOLS_JS } from './assets/settings-tools.js';
import { SETTINGS_SKILLS_JS } from './assets/settings-skills.js';
import { skillRoutes } from './settings-skills.js';
import { setupRoutes, type PageRoute, type SetupOptions } from './setup-routes.js';
import { updateRoutes, type UpdateRoutesOptions } from './update-routes.js';
import { homeOfProgram } from '../maintenance/layout.js';
import { libraryDir, programDir } from '../program.js';

/**
 * The two local pages of the harness (§J): the Settings page and the dashboard. Every route is
 * added to the harness's local server, so every request goes through its token check (§J.3). The
 * dashboard only reads, except the two buttons of its Version part (chapter 6).
 */

export { PAGE_CSP } from './http.js';
export { type PageRoute } from './setup-routes.js';
export { spawnDetached, type UpdateRoutesOptions } from './update-routes.js';

/** The address of the Settings page (chapter 5). */
export const SETTINGS_PATH = '/settings';
/** The address of the setup page of earlier versions. It leads to the Settings page. */
export const SETUP_PATH = '/setup';
export const DASHBOARD_PATH = '/dashboard';

export interface PagesOptions {
  /** How the Settings page installs the service. The root is always the harness's own. */
  service?: SetupOptions['service'];
  /** How long the Telegram pairing waits for the code. */
  pairTimeoutMs?: number;
  /** Replaces parts of the checks of the computer. For tests. */
  system?: SetupOptions['system'];
  /** Opens a place in System Settings. Default: the macOS `open` command. */
  openUrl?: SetupOptions['openUrl'];
  /** The Version part of the dashboard. Default: the program that runs, and its home folder when it is installed. */
  update?: UpdateRoutesOptions;
  /** The folder of the mission library. Default: the one of the program. */
  libraryDir?: string;
  /** Starts `launchctl` for the restart of the service (chapter 5.4). Default: the real one, in a session of its own. */
  restart?: (args: string[]) => void;
  now?: () => Date;
  log?: (text: string) => void;
}

export interface AttachedPages {
  /** Every route the pages added, with its method. */
  routes: { method: 'GET' | 'POST'; path: string; page: 'settings' | 'dashboard' | 'update' | 'file'; maxBodyBytes?: number; rawBody?: { types: readonly string[]; maxBytes: number } }[];
}

function fileRoutes(root: string): PageRoute[] {
  const file = (path: string, type: string, body: string): PageRoute => ({
    method: 'GET',
    path,
    handler: (_req, res) => sendPageFile(res, type, body),
  });
  const html = 'text/html; charset=utf-8';
  const js = 'text/javascript; charset=utf-8';
  const settingsPage = (path: string): PageRoute => ({
    method: 'GET',
    path,
    handler: (_req, res) => sendPageFile(res, html, settingsHtml(readAppearance(root).theme)),
  });
  const dashboardPage = (path: string): PageRoute => ({
    method: 'GET',
    path,
    handler: (_req, res) => sendPageFile(res, html, dashboardHtml(readAppearance(root).theme)),
  });
  return [
    // One page for every section. Its script reads the section from the address.
    settingsPage(SETTINGS_PATH),
    settingsPage(`${SETTINGS_PATH}/:section`),
    settingsPage(`${SETTINGS_PATH}/:section/:part`),
    settingsPage(`${SETTINGS_PATH}/:section/:part/:item`),
    // A part of the page of one MCP server, such as /settings/library/mcp/notes/tools (5.5).
    settingsPage(`${SETTINGS_PATH}/:section/:part/:item/:sub`),
    // A part of the page of one Google or X account, such as /settings/library/integrations/google/work/access (§A.6, §A.7).
    settingsPage(`${SETTINGS_PATH}/:section/:part/:item/:sub/:tab`),
    // The install script and the setup command of earlier versions open /setup.
    {
      method: 'GET',
      path: SETUP_PATH,
      handler: (_req, res) => {
        res.raw.setHeader('Location', SETTINGS_PATH);
        res.raw.setHeader('Cache-Control', 'no-store');
        res.raw.writeHead(303, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.raw.end('See other');
      },
    },
    dashboardPage(DASHBOARD_PATH),
    file('/pages/style.css', 'text/css; charset=utf-8', STYLE_CSS),
    file('/pages/common.js', js, COMMON_JS),
    file('/pages/settings.js', js, SETTINGS_JS),
    file('/pages/settings-missions.js', js, SETTINGS_MISSIONS_JS),
    file('/pages/settings-memory.js', js, SETTINGS_MEMORY_JS),
    file('/pages/settings-tools.js', js, SETTINGS_TOOLS_JS),
    file('/pages/settings-skills.js', js, SETTINGS_SKILLS_JS),
    file('/pages/settings-mcp.js', js, SETTINGS_MCP_JS),
    file('/pages/settings-google.js', js, SETTINGS_GOOGLE_JS),
    file('/pages/settings-x.js', js, SETTINGS_X_JS),
    file('/pages/settings-records.js', js, SETTINGS_RECORDS_JS),
    file('/pages/settings-start.js', js, SETTINGS_START_JS),
    file('/pages/dashboard.js', js, DASHBOARD_JS),
  ];
}

/** The dashboard's routes. All are GET: the dashboard only reads (§J.2). */
function dashboardRoutes(src: DashboardSource): PageRoute[] {
  const get = (path: string, handler: RouteHandler): PageRoute => ({ method: 'GET', path, handler });
  const safely =
    (fn: (req: Parameters<RouteHandler>[0]) => unknown): RouteHandler =>
    async (req, res) => {
      try {
        res.json(await fn(req));
      } catch (err) {
        fail(res, 500, `The dashboard could not read this part: ${src.harness.redact(err instanceof Error ? err.message : String(err))}`);
      }
    };
  return [
    get('/api/dashboard/harness', safely(() => harnessView(src))),
    get('/api/dashboard/missions', safely(() => missionsView(src))),
    get(
      '/api/dashboard/runs',
      safely((req) => {
        const limit = Number(req.query.get('limit') ?? '');
        const mission = req.query.get('mission');
        return runsView(src, {
          ...(Number.isFinite(limit) && limit > 0 ? { limit } : {}),
          ...(mission !== null && mission !== '' ? { missionId: mission } : {}),
        });
      }),
    ),
    get('/api/dashboard/cost', safely(() => costView(src))),
    get('/api/dashboard/approvals', safely(() => approvalsView(src))),
    get('/api/dashboard/memory', safely(() => memoryView(src))),
    get('/api/dashboard/code', safely(() => codeView(src))),
    get('/api/dashboard/summary', safely(() => summaryView(src))),
  ];
}

/** Adds the routes of both pages to the harness's local server. Call it before or after `start()`. */
export function attachPages(harness: Harness, options: PagesOptions = {}): AttachedPages {
  const log = options.log ?? (() => {});
  const now = options.now ?? (() => new Date());
  const src: DashboardSource = { harness, now, openStore: () => openStoreReadOnly(harness.paths.dbFile) };
  const setupOptions: SetupOptions = { service: options.service ?? {}, log };
  if (options.pairTimeoutMs !== undefined) setupOptions.pairTimeoutMs = options.pairTimeoutMs;
  if (options.system !== undefined) setupOptions.system = options.system;
  if (options.openUrl !== undefined) setupOptions.openUrl = options.openUrl;

  const dir = programDir();
  const update = updateRoutes(harness, options.update ?? { programDir: dir, home: homeOfProgram(dir) ?? null }, options.service ?? {});
  const groups: [AttachedPages['routes'][number]['page'], PageRoute[]][] = [
    ['file', fileRoutes(harness.paths.root)],
    ['settings', setupRoutes(harness, setupOptions)],
    ['settings', appearanceRoutes(harness)],
    ['settings', addressRoutes(harness)],
    ['settings', accessHolderRoutes(harness)],
    ['settings', missionRoutes(harness, { libraryDir: options.libraryDir ?? libraryDir(dir), now })],
    ['settings', recordRoutes(harness, { now })],
    ['settings', memoryRoutes(harness, { now })],
    // The three views of the Memory section only read (5.3).
    ['settings', memoryViewRoutes(harness)],
    ['settings', mcpRoutes(harness, { now })],
    // The Google accounts (§A.6) and the X accounts (§A.7).
    ['settings', googleRoutes(harness, { now })],
    ['settings', xRoutes(harness, { now })],
    // The return address of every sign-in, at the root. It finds the integration by the state.
    ['settings', signInReturnRoutes(harness)],
    ['settings', skillRoutes(harness, { now })],
    ['settings', toolRoutes(harness, { now, ...(options.restart !== undefined ? { restart: options.restart } : {}) }, options.service ?? {})],
    // The Version part only reads. Its two buttons are the routes of the update group.
    ['dashboard', [...dashboardRoutes(src), ...update.filter((r) => r.method === 'GET')]],
    ['update', update.filter((r) => r.method === 'POST')],
  ];
  const routes: AttachedPages['routes'] = [];
  for (const [page, list] of groups) {
    for (const r of list) {
      const limits = { ...(r.maxBodyBytes !== undefined ? { maxBodyBytes: r.maxBodyBytes } : {}), ...(r.rawBody !== undefined ? { rawBody: r.rawBody } : {}) };
      harness.server.route(r.method, r.path, r.handler, Object.keys(limits).length > 0 ? limits : undefined);
      routes.push({ method: r.method, path: r.path, page, ...limits });
    }
  }
  return { routes };
}
