import { existsSync, mkdirSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mkdtempSync, rmSync } from 'node:fs';
import { afterEach, describe, expect, it } from 'vitest';
import { LOGO_MAX_BYTES, readAppearance, writeAppearance } from '../appearance.js';
import { layoutFor } from '../maintenance/layout.js';
import { startProgressServer, type ProgressServer } from '../maintenance/serve.js';
import { pathsFor } from '../paths.js';
import { COMMON_JS } from './assets/common.js';
import { DASHBOARD_JS } from './assets/dashboard.js';
import { dashboardHtml, progressHtml } from './assets/html.js';
import { SETTINGS_GOOGLE_JS } from './assets/settings-google.js';
import { SETTINGS_MCP_JS } from './assets/settings-mcp.js';
import { SETTINGS_MEMORY_JS } from './assets/settings-memory.js';
import { SETTINGS_MISSIONS_JS } from './assets/settings-missions.js';
import { SETTINGS_RECORDS_JS } from './assets/settings-records.js';
import { SETTINGS_SKILLS_JS } from './assets/settings-skills.js';
import { SETTINGS_TOOLS_JS } from './assets/settings-tools.js';
import { SETTINGS_X_JS } from './assets/settings-x.js';
import { SETTINGS_JS, SETTINGS_START_JS } from './assets/settings.js';
import { pagesRig, runPageScript, until, type PagesRig, type RigOptions } from './test-helpers.js';

let rigs: PagesRig[] = [];
let progressServers: ProgressServer[] = [];
let temps: string[] = [];

afterEach(async () => {
  for (const s of progressServers) await s.stop();
  progressServers = [];
  for (const r of rigs) await r.stop();
  rigs = [];
  for (const d of temps) rmSync(d, { recursive: true, force: true });
  temps = [];
});

async function rig(options: RigOptions = { agentYaml: 'agent_name: Ada\nmodel_login: subscription\n' }): Promise<PagesRig> {
  const r = await pagesRig(options);
  rigs.push(r);
  return r;
}

const PNG_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]);
const JPEG_BYTES = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46]);
const WEBP_BYTES = Buffer.from([0x52, 0x49, 0x46, 0x46, 0x24, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50, 0x56, 0x50, 0x38, 0x20]);
const GIF_BYTES = Buffer.from('GIF89a\x01\x00\x01\x00', 'binary');
const SVG_BYTES = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>', 'utf8');
const HOSTILE = '<img src=x onerror=alert(1)><script>alert(1)</script>';

const ALL_SETTINGS = [
  COMMON_JS,
  SETTINGS_JS,
  SETTINGS_MISSIONS_JS,
  SETTINGS_MEMORY_JS,
  SETTINGS_TOOLS_JS,
  SETTINGS_SKILLS_JS,
  SETTINGS_MCP_JS,
  SETTINGS_GOOGLE_JS,
  SETTINGS_X_JS,
  SETTINGS_RECORDS_JS,
  SETTINGS_START_JS,
];

function settingsPage(r: PagesRig, path: string) {
  return runPageScript(r, ALL_SETTINGS, { location: { assign: () => undefined, href: '', pathname: path } });
}

function crumbItems(page: Awaited<ReturnType<typeof runPageScript>>) {
  return page.crumbs.children.map((li) => {
    const a = li.children.find((c) => c.tagName === 'A');
    return {
      text: li.textContent,
      href: a?.getAttribute('href') ?? null,
      current: li.getAttribute('aria-current'),
    };
  });
}

describe('appearance storage, routes, theme HTML and logo', () => {
  it('defaults cleanly when appearance.json is missing or broken, and writes mode 0600', async () => {
    const r = await rig();
    const res = await r.get('/api/settings/appearance');
    expect(res.status).toBe(200);
    expect(await r.json(res)).toEqual({ theme: 'system', logoShape: 'circle', logo: null, logoUrl: null });

    // Corrupt appearance.json falls back to defaults.
    mkdirSync(r.harness.paths.appearanceDir, { recursive: true });
    writeFileSync(r.harness.paths.appearanceFile, '{not json');
    expect(readAppearance(r.root)).toEqual({ theme: 'system', logoShape: 'circle', logo: null });

    // Save theme and logoShape.
    const save = await r.post('/api/settings/appearance', { theme: 'dark', logoShape: 'squircle' });
    expect(save.status).toBe(200);
    expect(await r.json(save)).toEqual({ ok: true, theme: 'dark', logoShape: 'squircle', logo: null, logoUrl: null });
    expect(statSync(r.harness.paths.appearanceFile).mode & 0o777).toBe(0o600);
    // Change recorded in the audit log.
    const changes = r.harness.store.listChanges({ section: 'admin' });
    expect(changes.some((c) => c.action === 'appearance' && c.summary.includes('dark') && c.summary.includes('squircle'))).toBe(true);
  });

  it('refuses invalid values and unknown keys on POST /api/settings/appearance', async () => {
    const r = await rig();
    for (const body of [
      {},
      { theme: 'neon' },
      { logoShape: 'triangle' },
      { theme: 'light', extra: true },
      { theme: 123 },
    ]) {
      const res = await r.post('/api/settings/appearance', body);
      expect(res.status, JSON.stringify(body)).toBe(400);
      const data = await r.json<{ ok: boolean; error: string }>(res);
      expect(data.ok).toBe(false);
      expect(typeof data.error).toBe('string');
    }
  });

  it('decides logo type from magic bytes, refuses SVG/wrong types/oversized files, and serves logo headers', async () => {
    const r = await rig();
    const upload = (bytes: Buffer, contentType: string) =>
      fetch(`${r.base}/api/settings/appearance/logo`, {
        method: 'POST',
        headers: { authorization: `Bearer ${r.token}`, 'content-type': contentType },
        body: new Uint8Array(bytes),
      });

    // 404 when no logo exists.
    const emptyGet = await r.get('/pages/agent-logo');
    expect(emptyGet.status).toBe(404);

    // Refuses SVG even when header claims image/png.
    const svgDirect = await upload(SVG_BYTES, 'image/svg+xml');
    expect(svgDirect.status).toBe(400);
    expect((await r.json<{ error: string }>(svgDirect)).error).toContain('SVG');

    const svgSpoofed = await upload(SVG_BYTES, 'image/png');
    expect(svgSpoofed.status).toBe(400);

    // Refuses GIF even when header claims image/png.
    const gifSpoofed = await upload(GIF_BYTES, 'image/png');
    expect(gifSpoofed.status).toBe(400);

    // Refuses empty body.
    const emptyUpload = await upload(Buffer.alloc(0), 'image/png');
    expect(emptyUpload.status).toBe(400);

    // Refuses file larger than 2 MB.
    const tooBig = Buffer.concat([PNG_BYTES, Buffer.alloc(LOGO_MAX_BYTES + 1)]);
    const bigRes = await upload(tooBig, 'image/png');
    expect(bigRes.status).toBe(413);

    // Accepts PNG sent as application/octet-stream (decided from bytes).
    const pngRes = await upload(PNG_BYTES, 'application/octet-stream');
    expect(pngRes.status).toBe(200);
    expect(await r.json(pngRes)).toMatchObject({ ok: true, logo: 'logo.png', logoUrl: '/pages/agent-logo' });
    expect(existsSync(r.harness.paths.appearanceLogoFile('png'))).toBe(true);

    const servedPng = await r.get('/pages/agent-logo');
    expect(servedPng.status).toBe(200);
    expect(servedPng.headers.get('content-type')).toBe('image/png');
    expect(servedPng.headers.get('x-content-type-options')).toBe('nosniff');
    expect(servedPng.headers.get('cache-control')).toBe('no-store');
    expect(Buffer.from(await servedPng.arrayBuffer())).toEqual(PNG_BYTES);

    // Uploading JPEG deletes the earlier logo.png.
    const jpgRes = await upload(JPEG_BYTES, 'image/jpeg');
    expect(jpgRes.status).toBe(200);
    expect(existsSync(r.harness.paths.appearanceLogoFile('png'))).toBe(false);
    expect(existsSync(r.harness.paths.appearanceLogoFile('jpg'))).toBe(true);
    expect((await r.get('/pages/agent-logo')).headers.get('content-type')).toBe('image/jpeg');

    // Uploading WebP deletes logo.jpg.
    const webpRes = await upload(WEBP_BYTES, 'image/webp');
    expect(webpRes.status).toBe(200);
    expect(existsSync(r.harness.paths.appearanceLogoFile('jpg'))).toBe(false);
    expect(existsSync(r.harness.paths.appearanceLogoFile('webp'))).toBe(true);
    expect((await r.get('/pages/agent-logo')).headers.get('content-type')).toBe('image/webp');

    // Removing the logo deletes the file and returns 404.
    const rm = await r.post('/api/settings/appearance/logo/remove', {});
    expect(rm.status).toBe(200);
    expect(await r.json(rm)).toMatchObject({ ok: true, logo: null, logoUrl: null });
    expect(existsSync(r.harness.paths.appearanceLogoFile('webp'))).toBe(false);
    expect((await r.get('/pages/agent-logo')).status).toBe(404);
  });

  it('sets the theme attribute in served HTML for system, light and dark on Settings, Dashboard and Update', async () => {
    const r = await rig();
    const tmp = mkdtempSync(join(tmpdir(), 'mission-agent-theme-'));
    temps.push(tmp);
    const server = await startProgressServer(layoutFor(join(tmp, '.mission-agent')), { root: r.root });
    progressServers.push(server);
    const progUrl = new URL(server.url);
    const progToken = progUrl.searchParams.get('token') as string;
    const getProgressHtml = () => fetch(`${progUrl.origin}/`, { headers: { authorization: `Bearer ${progToken}` } }).then((x) => x.text());

    // System: no data-theme attribute.
    for (const html of [
      await (await r.get('/settings')).text(),
      await (await r.get('/dashboard')).text(),
      await getProgressHtml(),
    ]) {
      expect(html).toContain('<html lang="en">');
      expect(html).not.toContain('data-theme=');
    }

    // Light: data-theme="light".
    writeAppearance(r.root, { theme: 'light', logoShape: 'circle', logo: null });
    for (const html of [
      await (await r.get('/settings')).text(),
      await (await r.get('/dashboard')).text(),
      await getProgressHtml(),
    ]) {
      expect(html).toContain('<html lang="en" data-theme="light">');
    }

    // Dark: data-theme="dark".
    writeAppearance(r.root, { theme: 'dark', logoShape: 'circle', logo: null });
    for (const html of [
      await (await r.get('/settings')).text(),
      await (await r.get('/dashboard')).text(),
      await getProgressHtml(),
    ]) {
      expect(html).toContain('<html lang="en" data-theme="dark">');
    }
  });
});

describe('breadcrumbs, Admin tabs, Appearance card and Needs attention', () => {
  it('draws the exact breadcrumb trails for Settings addresses, Dashboard, Update and first setup', async () => {
    // Static shells for Dashboard and Update progress page.
    expect(dashboardHtml('system')).toContain('<ol id="crumbs"><li aria-current="page">Dashboard</li></ol>');
    expect(progressHtml('system')).toContain('<ol id="crumbs"><li aria-current="page">Update</li></ol>');

    // First setup trail.
    const fresh = await rig({ agentYaml: undefined });
    const setup = await settingsPage(fresh, '/settings');
    await setup.waitForText('Step 1 of 6');
    expect(crumbItems(setup)).toEqual([
      { text: 'Dashboard', href: '/dashboard', current: null },
      { text: 'Settings', href: '/settings', current: null },
      { text: 'First setup', href: null, current: 'page' },
    ]);

    // Configured agent with a Google account named "work".
    const r = await rig({ agentYaml: 'agent_name: Ada\nmodel_login: subscription\n' });
    const added = await r.post('/api/settings/google/new', {
      name: 'work',
      clientId: 'client-123.apps.googleusercontent.com',
      clientSecret: 'client-secret-abc123',
      services: { gmail: 'write' },
    });
    expect(added.status).toBe(200);

    const pMissions = await settingsPage(r, '/settings/missions');
    await pMissions.waitForText('All missions');
    expect(crumbItems(pMissions)).toEqual([
      { text: 'Dashboard', href: '/dashboard', current: null },
      { text: 'Settings', href: '/settings', current: null },
      { text: 'Missions', href: null, current: 'page' },
    ]);

    const pModels = await settingsPage(r, '/settings/admin/models');
    await pModels.waitForText('Save limits');
    expect(crumbItems(pModels)).toEqual([
      { text: 'Dashboard', href: '/dashboard', current: null },
      { text: 'Settings', href: '/settings', current: null },
      { text: 'Admin', href: '/settings/admin/agent', current: null },
      { text: 'Models and limits', href: null, current: 'page' },
    ]);

    const pTool = await settingsPage(r, '/settings/library/tools/web_search');
    await pTool.waitForText('tool:web_search');
    expect(crumbItems(pTool)).toEqual([
      { text: 'Dashboard', href: '/dashboard', current: null },
      { text: 'Settings', href: '/settings', current: null },
      { text: 'Library', href: '/settings/library/tools', current: null },
      { text: 'Tools', href: '/settings/library/tools', current: null },
      { text: 'web_search', href: null, current: 'page' },
    ]);

    const pGoogle = await settingsPage(r, '/settings/library/integrations/google/work/access');
    await until(() => crumbItems(pGoogle).some((c) => c.text === 'Access'), 'Google account Access breadcrumb');
    expect(crumbItems(pGoogle)).toEqual([
      { text: 'Dashboard', href: '/dashboard', current: null },
      { text: 'Settings', href: '/settings', current: null },
      { text: 'Library', href: '/settings/library/tools', current: null },
      { text: 'Integrations', href: '/settings/library/integrations', current: null },
      { text: 'Google', href: '/settings/library/integrations', current: null },
      { text: 'work', href: '/settings/library/integrations/google/work', current: null },
      { text: 'Access', href: null, current: 'page' },
    ]);
  });

  it('marks the Admin side bar item current on all four Admin tabs and applies theme live from the Appearance card', async () => {
    const r = await rig();
    const page = await settingsPage(r, '/settings/admin/agent');
    await page.waitForText('Appearance');

    // Theme switch applies immediately on documentElement and persists.
    const darkRadio = page.byId('theme-dark');
    darkRadio.checked = true;
    await darkRadio.fire('change');
    expect(page.html.getAttribute('data-theme')).toBe('dark');
    await until(() => readAppearance(r.root).theme === 'dark', 'dark theme persisted');

    // Shape switch persists.
    const squircleRadio = page.byId('shape-squircle');
    squircleRadio.checked = true;
    await squircleRadio.fire('change');
    await until(() => readAppearance(r.root).logoShape === 'squircle', 'squircle shape persisted');

    // Admin item in side bar stays current across all four tabs.
    for (const [tabLabel, path] of [
      ['Models and limits', '/settings/admin/models'],
      ['Computer', '/settings/admin/computer'],
      ['Version', '/settings/admin/version'],
      ['Agent', '/settings/admin/agent'],
    ] as const) {
      const tab = page.find((n) => n.tagName === 'A' && n.textContent === tabLabel && String(n.className).includes('tab'));
      expect(tab, tabLabel).toBeDefined();
      await tab?.fire('click');
      expect(page.path()).toBe(path);
      const navCurrent = page.find((n) => n.tagName === 'A' && n.getAttribute('aria-current') === 'page');
      expect(navCurrent?.textContent).toBe('Admin');
    }
  });

  it('omits Needs attention when healthy, and shows it when an attention item exists', async () => {
    // Healthy agent: no Needs attention card.
    const clean = await rig();
    const cleanPage = await runPageScript(clean, [COMMON_JS, DASHBOARD_JS]);
    await cleanPage.waitForText('Running since');
    expect(cleanPage.find((n) => n.id === 'card-attention')).toBeUndefined();
    expect(cleanPage.byId('card-approvals').textContent).toContain('None waits');

    // Agent with a broken manifest and a waiting approval: Needs attention card appears with links.
    const broken = await rig({
      agentYaml: 'agent_name: Ada\nmodel_login: subscription\n',
      before: (root) => {
        const p = pathsFor(root);
        mkdirSync(join(p.missionsDir, 'broken-one'), { recursive: true });
        writeFileSync(join(p.missionsDir, 'broken-one', 'manifest.yaml'), 'not: valid: yaml: [');
      },
    });
    void broken.harness.approvals.request({ missionId: 'sys-general', action: 'action:shell.run', toolName: 'Bash', input: { command: 'ls' } });
    const brokenPage = await runPageScript(broken, [COMMON_JS, DASHBOARD_JS]);
    await brokenPage.waitForText('Needs attention');
    const att = brokenPage.byId('card-attention');
    expect(att.textContent).toContain('Manifest not loaded');
    expect(att.textContent).toContain('1 approval waits. Answer in the chat.');
    const links = att.all().filter((n) => n.tagName === 'A').map((a) => a.getAttribute('href'));
    expect(links).toContain('/settings/missions');
    expect(links).toContain('/settings/audit');
    broken.harness.approvals.cancelAll('test');
  });
});

describe('MA.info control', () => {
  it('opens on focus, closes on Escape, keeps only one panel open, and renders text as text', async () => {
    const r = await rig();
    const testScript = `'use strict';
      const app = document.getElementById('app');
      const a = MA.info(${JSON.stringify(HOSTILE)}, { label: 'First info' });
      const b = MA.info('Second details', { label: 'Second info' });
      MA.replace(app, [a, b]);
    `;
    const page = await runPageScript(r, [COMMON_JS, testScript]);
    const first = page.find((n) => n.tagName === 'BUTTON' && n.getAttribute('aria-label') === 'First info')!;
    const second = page.find((n) => n.tagName === 'BUTTON' && n.getAttribute('aria-label') === 'Second info')!;
    expect(first.getAttribute('aria-expanded')).toBe('false');
    expect(first.getAttribute('aria-describedby')).toBeNull();

    // Opens on focus and shows hostile text as plain text.
    await first.fire('focus');
    expect(first.getAttribute('aria-expanded')).toBe('true');
    const panelId = first.getAttribute('aria-describedby');
    expect(panelId).toBeTruthy();
    const panel = page.byId(panelId!);
    expect(panel.getAttribute('role')).toBe('tooltip');
    expect(panel.textContent).toBe(HOSTILE);
    expect(page.tags.has('img')).toBe(false);
    expect(page.tags.has('script')).toBe(false);

    // Closes on Escape.
    await first.fire('keydown', { key: 'Escape' });
    expect(first.getAttribute('aria-expanded')).toBe('false');
    expect(first.getAttribute('aria-describedby')).toBeNull();
    expect(page.find((n) => n.id === panelId)).toBeUndefined();

    // Click pins open, opening second closes first, Escape on document closes second.
    await first.fire('click');
    expect(first.getAttribute('aria-expanded')).toBe('true');
    await second.fire('click');
    expect(first.getAttribute('aria-expanded')).toBe('false');
    expect(second.getAttribute('aria-expanded')).toBe('true');
    expect(page.text()).toContain('Second details');
    await page.fireDocument('keydown', { key: 'Escape' });
    expect(second.getAttribute('aria-expanded')).toBe('false');
  });
});
