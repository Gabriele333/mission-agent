import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import YAML from 'yaml';
import { FakeGoogle } from '../../test/fixtures/google/fake-google.js';
import { FakeX } from '../../test/fixtures/x/fake-x.js';
import { GOOGLE_API_VARIABLE } from '../integrations/google/index.js';
import { X_API_VARIABLE } from '../integrations/x/index.js';
import { pathsFor } from '../paths.js';
import { STDIO_SERVER } from '../tools/mcp/test-helpers.js';
import { copyExampleTool } from '../tools/own/test-helpers.js';
import type { GateRule, Manifest } from '../types.js';
import { COMMON_JS } from './assets/common.js';
import { SETTINGS_JS, SETTINGS_START_JS } from './assets/settings.js';
import { SETTINGS_GOOGLE_JS } from './assets/settings-google.js';
import { SETTINGS_MCP_JS } from './assets/settings-mcp.js';
import { SETTINGS_MEMORY_JS } from './assets/settings-memory.js';
import { SETTINGS_MISSIONS_JS } from './assets/settings-missions.js';
import { SETTINGS_RECORDS_JS } from './assets/settings-records.js';
import { SETTINGS_SKILLS_JS } from './assets/settings-skills.js';
import { SETTINGS_TOOLS_JS } from './assets/settings-tools.js';
import { SETTINGS_X_JS } from './assets/settings-x.js';
import { pagesRig, runPageScript, until, type PagesRig, type RigOptions } from './test-helpers.js';

type Json = Record<string, any>;

let google: FakeGoogle;
let fakeX: FakeX;
let rigs: PagesRig[] = [];

beforeAll(async () => {
  google = new FakeGoogle();
  process.env[GOOGLE_API_VARIABLE] = await google.start();
  fakeX = new FakeX();
  process.env[X_API_VARIABLE] = await fakeX.start();
});

afterAll(async () => {
  await google.stop();
  await fakeX.stop();
});

afterEach(async () => {
  for (const r of rigs) await r.stop();
  rigs = [];
});

async function rig(options: RigOptions = {}): Promise<PagesRig> {
  const r = await pagesRig({ agentYaml: 'agent_name: Ada\nmodel_login: subscription\n', ...options });
  rigs.push(r);
  await r.harness.settle();
  return r;
}

async function get(r: PagesRig, path: string): Promise<{ status: number; data: Json }> {
  const res = await r.get(path);
  return { status: res.status, data: await r.json<Json>(res) };
}

async function post(r: PagesRig, path: string, body: unknown = {}): Promise<{ status: number; data: Json }> {
  const res = await r.post(path, body);
  return { status: res.status, data: await r.json<Json>(res) };
}

async function pageCookie(r: PagesRig): Promise<string> {
  const res = await fetch(`${r.base}/settings?token=${encodeURIComponent(r.token)}`, { redirect: 'manual' });
  return (res.headers.get('set-cookie') ?? '').split(';')[0] ?? '';
}

async function connectGoogle(r: PagesRig, name: string, services: Record<string, string>) {
  expect((await post(r, '/api/settings/google/new', { name, clientId: 'client-123.apps.googleusercontent.com', clientSecret: 'sec-123', services })).status).toBe(200);
  const start = await post(r, `/api/settings/google/${name}/sign-in`);
  const back = await google.approve(start.data.url);
  const done = await fetch(back, { headers: { cookie: await pageCookie(r) }, redirect: 'manual' });
  expect(done.status).toBe(303);
}

async function connectX(r: PagesRig, name: string, level: 'read' | 'write' = 'write') {
  expect((await post(r, '/api/settings/x/new', { name, clientId: 'public-client', level, monthlyLimitUsd: 5, checkMinutes: 15 })).status).toBe(200);
  const start = await post(r, `/api/settings/x/${name}/sign-in`);
  expect(start.status).toBe(200);
  const back = await fakeX.approve(start.data.url);
  const done = await fetch(back, { headers: { cookie: await pageCookie(r) }, redirect: 'manual' });
  expect(done.status).toBe(303);
  expect(done.headers.get('location')).toBe(`/settings/library/integrations/x/${name}`);
}

async function connectMcp(r: PagesRig, name = 'notes') {
  const dir = join(r.tmp, `mcp-${name}`);
  mkdirSync(dir, { recursive: true });
  const c = await post(r, '/api/settings/mcp/connect', {
    name,
    transport: 'command',
    command: process.execPath,
    args: [STDIO_SERVER, '--dir', dir],
    env: [],
    confirm: name,
  });
  expect(c.status).toBe(200);
  await post(r, `/api/settings/mcp/${name}/marks`, { marks: { read_note: 'read' } });
}

function addSkill(root: string, name: string) {
  const dir = join(root, 'library', 'skills', name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'SKILL.md'), `---\nname: ${name}\ndescription: Skill ${name}.\n---\nFollow ${name}.\n`);
}

function mission(r: PagesRig, name: string, tools: string[] = [], gates: GateRule[] = [], triggers: Manifest['triggers'] = [{ use: 'trigger:chat' }], skills?: string[]) {
  return r.harness.registry.create({
    name,
    description: `Mission ${name}`,
    triggers,
    tools,
    context: { instructions: 'x' },
    signals: [],
    gates,
    ...(skills !== undefined ? { skills } : {}),
  });
}

const changes = (r: PagesRig) => r.harness.store.listChanges({ limit: 1000 }).reverse();

const SETTINGS_SCRIPTS = [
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

function settingsPage(r: PagesRig, fullPath: string, extra: Record<string, unknown> = {}) {
  const q = fullPath.indexOf('?');
  const pathname = q === -1 ? fullPath : fullPath.slice(0, q);
  const search = q === -1 ? '' : fullPath.slice(q);
  return runPageScript(r, SETTINGS_SCRIPTS, {
    location: { assign: () => undefined, href: '', pathname, search },
    ...extra,
  });
}

describe('mission Access tree API (Part 2)', () => {
  it('builds the tree with Google write and read-only accounts, X, MCP, own and built-in tools, counts, mixed and unavailable cells', async () => {
    const r = await rig({
      before: (root) => {
        copyExampleTool(pathsFor(root).toolsDir);
        addSkill(root, 'tidy');
      },
    });
    await connectGoogle(r, 'work', { gmail: 'write', calendar: 'write', drive: 'write' });
    await connectGoogle(r, 'ro', { gmail: 'read' });
    await connectX(r, 'news', 'write');
    await connectMcp(r, 'notes');

    const inv = google.addDriveFolder('Invoices');
    expect((await post(r, '/api/settings/google/work/drive-folders/add', { folder: inv.id, key: 'invoices', level: 'write' })).status).toBe(200);

    const m = mission(
      r,
      'ops',
      ['tool:gmail_work', 'tool:drive_work', 'tool:x_posts_news', 'tool:mcp_notes', 'tool:word_count', 'tool:web_search'],
      [
        // Mixed Messages/Read cell: search Allowed, read_message Ask, read_thread Off.
        { use: 'gate:allow', for: 'action:gmail_work.search' },
        { use: 'gate:require_approval', for: 'action:gmail_work.read_message' },
        { use: 'gate:require_approval', for: 'action:gmail_work.send' },
        { use: 'gate:allow', for: 'action:drive_work.get_file' },
        { use: 'gate:allow', for: 'action:x_posts_news.get_post' },
        { use: 'gate:allow', for: 'action:mcp_notes.read_note' },
        { use: 'gate:allow', for: 'action:text.count' },
        { use: 'gate:allow', for: 'action:web.search' },
      ],
      [
        { use: 'trigger:chat' },
        { use: 'trigger:gmail.received', account: 'work' },
        { use: 'trigger:x.mention', account: 'news' },
      ],
      ['tidy'],
    );
    await post(r, `/api/settings/missions/${m.id}/folders`, { toolId: 'tool:drive_work', folders: { invoices: 'read' } });

    const res = await get(r, `/api/settings/missions/${m.id}/access`);
    expect(res.status).toBe(200);
    const tree = res.data.access.tree;

    // Top groups: Integrations (Google + X), MCP, Own, Built-in.
    expect(tree.integrations.items.map((i: Json) => i.title)).toEqual(['Google', 'X']);
    const g = tree.integrations.items[0];
    expect(g.accounts.map((a: Json) => a.name)).toEqual(['ro', 'work']);
    const ro = g.accounts[0];
    const work = g.accounts[1];
    expect(work.label).toBe('work (owner@example.com)');
    expect(work.blocks.map((b: Json) => b.product)).toEqual(['Gmail', 'Google Calendar', 'Google Drive']);
    expect(work.onCount).toBe(4); // 3 Gmail + 0 Calendar + 1 Drive
    expect(work.totalCount).toBe(10 + 8 + 14);
    expect(work.subscriptions).toEqual([{ trigger: 'trigger:gmail.received', text: 'Subscribes to new mail (trigger:gmail.received)' }]);

    // Mixed cell on work Gmail Messages / Read.
    const workGmail = work.blocks[0];
    expect(workGmail.unavailableNotice).toBeNull();
    expect(workGmail.levels.map((l: Json) => l.id)).toEqual(['read', 'write', 'send', 'delete']);
    const msgRow = workGmail.rows.find((row: Json) => row.feature === 'Messages');
    expect(msgRow.cells.read).toMatchObject({ available: true, state: 'mixed' });
    expect(msgRow.cells.send).toMatchObject({ available: true, state: 'ask' });

    // Read-only account ro: only 5 current ops, notice once on block, Send/Write/Delete cells marked unavailable.
    const roGmail = ro.blocks[0];
    expect(roGmail.onCount).toBe(0);
    expect(roGmail.totalCount).toBe(5);
    expect(roGmail.levels.map((l: Json) => l.id)).toEqual(['read', 'write', 'send', 'delete']);
    expect(roGmail.unavailableNotice).toEqual({
      text: 'The account gives Gmail at Read only. Write, Send and Delete are not available.',
      linkText: 'Raise the level on the page of the account.',
      link: '/settings/library/integrations/google/ro',
      missingLevels: ['write', 'send', 'delete'],
    });
    const roMsg = roGmail.rows.find((row: Json) => row.feature === 'Messages');
    expect(roMsg.cells.read.available).toBe(true);
    expect(roMsg.cells.send).toMatchObject({
      available: false,
      state: 'off',
    });

    // X account.
    const xAcct = tree.integrations.items[1].accounts[0];
    expect(xAcct.label).toBe('news (@owner_account)');
    expect(xAcct.onCount).toBe(1);
    expect(xAcct.totalCount).toBe(16);
    expect(xAcct.subscriptions).toEqual([{ trigger: 'trigger:x.mention', text: 'Subscribes to mentions (trigger:x.mention)' }]);

    // MCP server, own tool, built-in tools column filtering.
    expect(tree.mcp.blocks).toHaveLength(1);
    expect(tree.mcp.blocks[0].levels.map((l: Json) => l.id)).toEqual(['read', 'write']);
    expect(tree.mcp.onCount).toBe(1);
    expect(tree.mcp.totalCount).toBe(2);

    expect(tree.own.blocks).toHaveLength(1);
    expect(tree.own.blocks[0].levels.map((l: Json) => l.id)).toEqual(['read', 'write']);
    expect(tree.own.onCount).toBe(1);
    expect(tree.own.totalCount).toBe(2);

    const webSearch = tree.builtin.blocks.find((b: Json) => b.id === 'tool:web_search');
    const shell = tree.builtin.blocks.find((b: Json) => b.id === 'tool:shell');
    expect(webSearch.levels.map((l: Json) => l.id)).toEqual(['read']);
    expect(shell.levels.map((l: Json) => l.id)).toEqual(['write']);
    expect(shell.rows[0].cells.write.alwaysAsks).toBe(true);
    expect(tree.builtin.onCount).toBe(1);
  });
});

describe('mission Access tab page script in fake DOM (Part 2)', () => {
  it('changes a matrix cell, shows Mixed, preserves open groups and focus, handles ?open=, Ask notes and folders', async () => {
    const r = await rig({
      before: (root) => {
        copyExampleTool(pathsFor(root).toolsDir);
        addSkill(root, 'tidy');
      },
    });
    await connectGoogle(r, 'work', { gmail: 'write', drive: 'write' });
    const inv = google.addDriveFolder('Invoices');
    expect((await post(r, '/api/settings/google/work/drive-folders/add', { folder: inv.id, key: 'invoices', level: 'write' })).status).toBe(200);

    const m = mission(
      r,
      'inbox',
      ['tool:gmail_work', 'tool:drive_work'],
      [
        { use: 'gate:allow', for: 'action:gmail_work.search' },
        { use: 'gate:require_approval', for: 'action:gmail_work.send' },
        { use: 'gate:allow', for: 'action:drive_work.get_file' },
      ],
    );

    // 1. ?open=tool:gmail_work opens Integrations -> Google -> work -> Gmail, leaves Built-in closed.
    const page = await settingsPage(r, `/settings/missions/${m.id}/access?open=tool:gmail_work`);
    await page.waitForText('tool:gmail_work');
    expect(page.byId('access-group-integrations').open).toBe(true);
    expect(page.byId('access-integration-google').open).toBe(true);
    expect(page.byId('access-account-google-work').open).toBe(true);
    expect(page.byId('access-tool-tool-gmail-work').open).toBe(true);
    expect(page.byId('access-group-builtin').open).toBe(false);
    expect(page.byId('access-each-tool-gmail-work').open).toBe(false);

    // Matrix has fixed-column class and inserts <wbr> after underscores in operation names.
    const gmailTable = page.byId('access-tool-tool-gmail-work').all().find((n) => n.tagName === 'TABLE' && String(n.className).includes('access-matrix'));
    expect(String(gmailTable?.className)).toContain('access-matrix-cols-4');
    const labelsWriteOps = page.byId('matrix-tool-gmail-work-Labels-write').parent!.all().find((n) => String(n.className).includes('access-cell-ops'))!;
    expect(labelsWriteOps.textContent).toBe('modify_labels');
    expect(labelsWriteOps.children.map((c) => (c.tagName === 'WBR' ? '<wbr>' : c.textContent))).toEqual(['modify_', '<wbr>', 'labels']);
    const msgReadOps = page.byId('matrix-tool-gmail-work-Messages-read').parent!.all().find((n) => String(n.className).includes('access-cell-ops'))!;
    expect(msgReadOps.textContent).toBe('search, read_message, read_thread');
    expect(msgReadOps.children.filter((c) => c.tagName === 'WBR')).toHaveLength(2);
    const msgSendOps = page.byId('matrix-tool-gmail-work-Messages-send').parent!.all().find((n) => String(n.className).includes('access-cell-ops'))!;
    expect(msgSendOps.textContent).toBe('send');
    expect(msgSendOps.children.filter((c) => c.tagName === 'WBR')).toHaveLength(0);

    // 2. Mixed cell shows Mixed as disabled selected option; choosing Allowed sets all 3 read ops.
    const msgRead = page.byId('matrix-tool-gmail-work-Messages-read');
    expect(msgRead.value).toBe('mixed');
    const mixedOpt = msgRead.children.find((o) => o.value === 'mixed');
    expect(mixedOpt?.textContent).toBe('Mixed');
    expect(mixedOpt?.disabled).toBe(true);

    // Also open Built-in group manually before saving to verify open groups stay open after save.
    page.byId('access-group-builtin').open = true;
    msgRead.value = 'allowed';
    await msgRead.fire('change');
    await page.waitForText('Saved for tool:gmail_work');
    expect(r.harness.registry.get(m.id)?.gates).toEqual(
      expect.arrayContaining([
        { use: 'gate:allow', for: 'action:gmail_work.search' },
        { use: 'gate:allow', for: 'action:gmail_work.read_message' },
        { use: 'gate:allow', for: 'action:gmail_work.read_thread' },
      ]),
    );
    expect(page.byId('access-group-integrations').open).toBe(true);
    expect(page.byId('access-tool-tool-gmail-work').open).toBe(true);
    expect(page.byId('access-group-builtin').open).toBe(true);
    expect(page.document.activeElement?.id).toBe('matrix-tool-gmail-work-Messages-read');

    // 3. Save an Ask note under "Each operation".
    page.byId('access-each-tool-gmail-work').open = true;
    page.byId('access-note-tool-gmail-work-action-gmail-work-send').value = 'Check recipients first.';
    await page.byId('access-note-save-tool-gmail-work-action-gmail-work-send').fire('click');
    await page.waitForText('the note is now "Check recipients first."');
    expect(r.harness.registry.get(m.id)?.gates).toContainEqual({
      use: 'gate:require_approval',
      for: 'action:gmail_work.send',
      note: 'Check recipients first.',
    });
    expect(page.byId('access-each-tool-gmail-work').open).toBe(true);

    // 4. Drive folders still work.
    const folderSel = page.byId('folder-tool-drive-work-invoices');
    folderSel.value = 'write';
    await folderSel.fire('change');
    await page.waitForText('Saved the folders of tool:drive_work');
    expect(r.harness.registry.get(m.id)?.toolSettings).toEqual({ 'tool:drive_work': { folders: { invoices: 'write' } } });

    // 5. ?open=google:work opens account and all its products; ?open=skill:tidy opens Skills; unknown is ignored.
    const acctPage = await settingsPage(r, `/settings/missions/${m.id}/access?open=google:work`);
    await acctPage.waitForText('tool:gmail_work');
    expect(acctPage.byId('access-account-google-work').open).toBe(true);
    expect(acctPage.byId('access-tool-tool-gmail-work').open).toBe(true);
    expect(acctPage.byId('access-tool-tool-drive-work').open).toBe(true);

    const skillPage = await settingsPage(r, `/settings/missions/${m.id}/access?open=skill:tidy`);
    await skillPage.waitForText('tidy');
    expect(skillPage.byId('access-skills').open).toBe(true);
    expect(skillPage.byId('access-group-integrations').open).toBe(false);

    const unknownPage = await settingsPage(r, `/settings/missions/${m.id}/access?open=nothing:here`);
    await unknownPage.waitForText('tool:gmail_work');
    expect(unknownPage.byId('access-group-integrations').open).toBe(false);
    expect(unknownPage.byId('access-skills').open).toBe(false);
  });

  it('shows the unavailable level notice once above the matrix and uses the page dialog for Allowed on changing operations', async () => {
    const r = await rig();
    await connectGoogle(r, 'ro', { calendar: 'read' });
    await connectGoogle(r, 'work', { gmail: 'write' });
    const m = mission(r, 'inbox', ['tool:gmail_work'], [{ use: 'gate:require_approval', for: 'action:gmail_work.send' }]);

    const page = await settingsPage(r, `/settings/missions/${m.id}/access?open=tool:calendar_ro`);
    await page.waitForText('tool:calendar_ro');

    // Unavailable notice appears once above the Google Calendar matrix, naming Write, Send and Delete.
    const calBlock = page.byId('access-tool-tool-calendar-ro');
    const notices = calBlock.all().filter((n) => String(n.className).includes('access-level-notice'));
    expect(notices).toHaveLength(1);
    expect(notices[0]!.textContent).toBe('The account gives Google Calendar at Read only. Write, Send and Delete are not available. Raise the level on the page of the account.');
    expect(notices[0]!.all().find((n) => n.tagName === 'A')?.getAttribute('href')).toBe('/settings/library/integrations/google/ro');

    // Each unavailable cell says only "Not available" plus its operations and disabled Off select.
    const unavailableCells = calBlock.all().filter((n) => String(n.className).includes('access-matrix-unavailable'));
    expect(unavailableCells).toHaveLength(3);
    for (const cell of unavailableCells) {
      const sel = cell.all().find((n) => n.tagName === 'SELECT');
      expect(sel?.disabled).toBe(true);
      expect(sel?.value).toBe('off');
      const why = cell.all().find((n) => String(n.className).includes('access-cell-why'));
      expect(why?.textContent).toBe('Not available');
      expect(cell.textContent).not.toContain('Raise the level');
    }

    // Changing a matrix cell with a changing operation to Allowed opens the danger dialog with short name.
    const sendSel = () => page.byId('matrix-tool-gmail-work-Messages-send');
    sendSel().value = 'allowed';
    const pendingCancel = sendSel().fire('change');
    await until(() => page.find((n) => n.tagName === 'DIALOG') !== undefined, 'allow confirm dialog');
    const dlg1 = page.find((n) => n.tagName === 'DIALOG')!;
    expect(dlg1.textContent).toContain('Allow without asking?');
    expect(dlg1.textContent).toContain('Ask keeps your approval for each call. Choose Allowed only for a mission that you trust with these changes.');
    const listItems = dlg1.all().filter((n) => n.tagName === 'LI').map((n) => n.textContent);
    expect(listItems).toEqual(['send']);
    const allowBtn1 = dlg1.all().find((n) => n.tagName === 'BUTTON' && n.textContent === 'Allow');
    expect(String(allowBtn1?.className)).toContain('danger');

    // Cancel leaves the select back on Ask and makes no change.
    await dlg1.all().find((n) => n.tagName === 'BUTTON' && n.textContent === 'Cancel')!.fire('click');
    await pendingCancel;
    await until(() => sendSel().value === 'ask', 'select back to Ask after Cancel');
    expect(r.harness.registry.get(m.id)?.gates).toEqual([{ use: 'gate:require_approval', for: 'action:gmail_work.send' }]);

    // Confirming Allow saves the change.
    sendSel().value = 'allowed';
    const pendingAllow = sendSel().fire('change');
    await until(() => page.find((n) => n.tagName === 'DIALOG') !== undefined, 'allow confirm dialog again');
    const dlg2 = page.find((n) => n.tagName === 'DIALOG')!;
    await dlg2.all().find((n) => n.tagName === 'BUTTON' && n.textContent === 'Allow')!.fire('click');
    await pendingAllow;
    await page.waitForText('Saved for tool:gmail_work');
    expect(r.harness.registry.get(m.id)?.gates).toEqual([{ use: 'gate:allow', for: 'action:gmail_work.send' }]);
  });

  it('does not repeat Missions with access in the head card of tool, MCP server, or skill pages', async () => {
    const r = await rig({
      before: (root) => {
        copyExampleTool(pathsFor(root).toolsDir);
        addSkill(root, 'tidy');
      },
    });
    await connectMcp(r, 'notes');
    mission(r, 'alpha', ['tool:word_count', 'tool:web_search', 'tool:mcp_notes'], [
      { use: 'gate:allow', for: 'action:text.count' },
      { use: 'gate:allow', for: 'action:web.search' },
      { use: 'gate:allow', for: 'action:mcp_notes.read_note' },
    ], [{ use: 'trigger:chat' }], ['tidy']);

    const ownPage = await settingsPage(r, '/settings/library/tools/word_count/access');
    await ownPage.waitForText('Missions with access');
    expect(ownPage.byId('tool-facts').textContent).not.toContain('Missions with access');

    const builtinPage = await settingsPage(r, '/settings/library/tools/web_search/access');
    await builtinPage.waitForText('Missions with access');
    expect(builtinPage.byId('tool-facts').textContent).not.toContain('Missions with access');

    const mcpPage = await settingsPage(r, '/settings/library/mcp/notes/access');
    await mcpPage.waitForText('Missions with access');
    expect(mcpPage.byId('mcp-server').textContent).not.toContain('Missions with access');

    const skillPage = await settingsPage(r, '/settings/library/skills/tidy/access');
    await skillPage.waitForText('Missions with access');
    expect(skillPage.byId('skill-facts').textContent).not.toContain('Missions with access');
  });
});

describe('Library holders list, revoke and removed routes (Part 3)', () => {
  it('returns 404 for the three removed routes', async () => {
    const r = await rig({ before: (root) => addSkill(root, 'tidy') });
    const m = mission(r, 'one');
    expect((await r.post('/api/settings/tools/web_search/access', { missionId: m.id, changes: [] })).status).toBe(404);
    expect((await r.post('/api/settings/tools/drive_work/folders', { missionId: m.id, folders: {} })).status).toBe(404);
    expect((await r.post('/api/settings/skills/tidy/access', { missionId: m.id, on: true })).status).toBe(404);
  });

  it('lists holders for every kind with the (asks) rule, and answers 404 for unknown kind or name', async () => {
    const r = await rig({
      before: (root) => {
        copyExampleTool(pathsFor(root).toolsDir);
        addSkill(root, 'tidy');
      },
    });
    await connectGoogle(r, 'work', { gmail: 'write', drive: 'write' });
    await connectX(r, 'news', 'write');
    await connectMcp(r, 'notes');
    const f1 = google.addDriveFolder('Invoices');
    const f2 = google.addDriveFolder('Reports');
    expect((await post(r, '/api/settings/google/work/drive-folders/add', { folder: f1.id, key: 'invoices', level: 'write' })).status).toBe(200);
    expect((await post(r, '/api/settings/google/work/drive-folders/add', { folder: f2.id, key: 'reports', level: 'read' })).status).toBe(200);

    const m = mission(
      r,
      'alpha',
      ['tool:gmail_work', 'tool:drive_work', 'tool:x_posts_news', 'tool:mcp_notes', 'tool:word_count'],
      [
        // Read has one Allowed and one Ask -> "Read" (NOT "Read (asks)"). Send has only Ask -> "Send (asks)".
        { use: 'gate:allow', for: 'action:gmail_work.read_message' },
        { use: 'gate:require_approval', for: 'action:gmail_work.search' },
        { use: 'gate:require_approval', for: 'action:gmail_work.send' },
        { use: 'gate:allow', for: 'action:drive_work.get_file' },
        { use: 'gate:require_approval', for: 'action:x_posts_news.get_post' },
        { use: 'gate:allow', for: 'action:mcp_notes.read_note' },
        { use: 'gate:require_approval', for: 'action:mcp_notes.write_note' },
        { use: 'gate:require_approval', for: 'action:text.count' },
      ],
      [
        { use: 'trigger:chat' },
        { use: 'trigger:gmail.received', account: 'work' },
        { use: 'trigger:x.mention', account: 'news' },
      ],
      ['tidy'],
    );
    await post(r, `/api/settings/missions/${m.id}/folders`, { toolId: 'tool:drive_work', folders: { invoices: 'write', reports: 'read' } });

    const gHolders = await get(r, '/api/settings/access/holders/google/work');
    expect(gHolders.status).toBe(200);
    expect(gHolders.data.openParam).toBe('google:work');
    expect(gHolders.data.canRevokeAll).toBe(false);
    expect(gHolders.data.holders).toEqual([
      expect.objectContaining({
        id: m.id,
        name: 'alpha',
        loaded: true,
        canRevoke: true,
        lines: ['Gmail: Read, Send (asks).', 'Google Drive: Read, in 2 folders.', 'Subscribes to new mail.'],
      }),
    ]);

    const xHolders = await get(r, '/api/settings/access/holders/x/news');
    expect(xHolders.data.holders[0].lines).toEqual(['X posts: Read (asks).', 'Subscribes to mentions.']);

    const mcpHolders = await get(r, '/api/settings/access/holders/mcp/notes');
    expect(mcpHolders.data.holders[0].lines).toEqual(['Read, Write (asks).']);

    const toolHolders = await get(r, '/api/settings/access/holders/tool/word_count');
    expect(toolHolders.data.holders[0].lines).toEqual(['Read (asks).']);

    const skillHolders = await get(r, '/api/settings/access/holders/skill/tidy');
    expect(skillHolders.data.holders[0].lines).toEqual(['On.']);

    // System mission with code-only manifest is listed with reason and canRevoke: false.
    const regHolders = await get(r, '/api/settings/access/holders/tool/mission_registry');
    expect(regHolders.data.holders).toEqual([
      expect.objectContaining({
        id: 'sys-mission-admin',
        canRevoke: false,
        lockedReason: 'Its manifest is part of the program.',
      }),
    ]);
    expect(regHolders.data.candidates).toEqual([]);

    // Unknown kind and unknown name -> 404.
    expect((await get(r, '/api/settings/access/holders/unknown/work')).status).toBe(404);
    expect((await get(r, '/api/settings/access/holders/google/nobody')).status).toBe(404);
    expect((await get(r, '/api/settings/access/holders/tool/nobody')).status).toBe(404);
    expect((await get(r, '/api/settings/access/holders/skill/nobody')).status).toBe(404);
    expect((await post(r, '/api/settings/access/revoke', { kind: 'unknown', name: 'x', all: true })).status).toBe(404);
    expect((await post(r, '/api/settings/access/revoke', { kind: 'google', name: 'nobody', all: true })).status).toBe(404);
  });

  it('revokes one mission, all missions, subscription-only, folders, unloaded manifest, code-only system mission, and empty mission', async () => {
    const r = await rig({
      before: (root) => {
        addSkill(root, 'tidy');
      },
    });
    await connectGoogle(r, 'work', { gmail: 'write', drive: 'write' });
    const inv = google.addDriveFolder('Invoices');
    expect((await post(r, '/api/settings/google/work/drive-folders/add', { folder: inv.id, key: 'invoices', level: 'write' })).status).toBe(200);

    const m1 = mission(
      r,
      'one',
      ['tool:gmail_work', 'tool:drive_work'],
      [
        { use: 'gate:allow', for: 'action:gmail_work.read_message' },
        { use: 'gate:allow', for: 'action:drive_work.get_file' },
      ],
      [{ use: 'trigger:chat' }, { use: 'trigger:gmail.received', account: 'work' }],
      ['tidy'],
    );
    await post(r, `/api/settings/missions/${m1.id}/folders`, { toolId: 'tool:drive_work', folders: { invoices: 'write' } });

    const m2 = mission(r, 'two', ['tool:gmail_work'], [{ use: 'gate:allow', for: 'action:gmail_work.search' }], [{ use: 'trigger:chat' }], ['tidy']);
    const empty = mission(r, 'empty');

    // Unloaded manifest on disk that lists tool:gmail_work, trigger:gmail.received, and skill tidy, plus a comment.
    const brokenDir = join(r.root, 'missions', 'broken-mail');
    mkdirSync(brokenDir, { recursive: true });
    const brokenFile = join(brokenDir, 'manifest.yaml');
    writeFileSync(
      brokenFile,
      [
        '# keep this comment',
        'format: 2',
        'id: m_brokenmail01',
        'name: broken-mail',
        'description: Broken',
        'version: 1',
        'status: active',
        'triggers:',
        '  - use: trigger:chat',
        '  - use: trigger:gmail.received',
        '    account: work',
        'tools:',
        '  - tool:gmail_work',
        '  - tool:missing_tool',
        'skills:',
        '  - tidy',
        'gates:',
        '  - use: gate:allow',
        '    for: action:gmail_work.read_message',
        'context:',
        '  instructions: x',
        '',
      ].join('\n'),
    );
    // Unloaded manifest that holds only a subscription (no tool listed): fails validation because read_message is missing.
    const subOnlyDir = join(r.root, 'missions', 'sub-only');
    mkdirSync(subOnlyDir, { recursive: true });
    const subOnlyFile = join(subOnlyDir, 'manifest.yaml');
    writeFileSync(
      subOnlyFile,
      [
        'format: 2',
        'id: m_k7q3zp2xw9hb',
        'name: sub-only',
        'description: Subscription only',
        'version: 1',
        'status: active',
        'triggers:',
        '  - use: trigger:chat',
        '  - use: trigger:gmail.received',
        '    account: work',
        'tools: []',
        'signals: []',
        'gates: []',
        'context:',
        '  instructions: x',
        '',
      ].join('\n'),
    );
    r.harness.registry.reload();

    // Check holders includes all 4 (m1, m2, broken-mail, sub-only) and canRevokeAll is true.
    const hBefore = await get(r, '/api/settings/access/holders/google/work');
    expect(hBefore.data.canRevokeAll).toBe(true);
    expect(hBefore.data.holders.map((x: Json) => x.name).sort()).toEqual(['broken-mail', 'one', 'sub-only', 'two']);
    expect(hBefore.data.holders.find((x: Json) => x.name === 'broken-mail')).toMatchObject({ loaded: false, lines: ['Its manifest does not load.'], canRevoke: true });

    // 1. Revoke a mission that holds nothing -> not an error, empty done, no change row.
    const beforeCount = changes(r).length;
    const noop = await post(r, '/api/settings/access/revoke', { kind: 'google', name: 'work', missionId: empty.id });
    expect(noop).toMatchObject({ status: 200, data: { ok: true, done: [], problems: [] } });
    expect(changes(r).length).toBe(beforeCount);

    // 2. Revoke one mission (m1 with Gmail + Drive folders + subscription).
    const rev1 = await post(r, '/api/settings/access/revoke', { kind: 'google', name: 'work', missionId: m1.id });
    expect(rev1.status).toBe(200);
    expect(rev1.data.ok).toBe(true);
    expect(rev1.data.done).toHaveLength(1);
    expect(rev1.data.done[0].name).toBe('one');
    expect(r.harness.registry.get(m1.id)).toMatchObject({ tools: [], gates: [], triggers: [{ use: 'trigger:chat' }] });
    expect(r.harness.registry.get(m1.id)?.toolSettings).toBeUndefined();
    const m1File = YAML.parse(readFileSync(r.harness.paths.manifestFile(m1.id), 'utf8')) as Json;
    expect(m1File.tools).toEqual([]);
    expect(m1File.gates).toEqual([]);
    expect(m1File.triggers).toEqual([{ use: 'trigger:chat' }]);
    expect(changes(r).at(-1)).toMatchObject({ action: 'revoke', target: m1.id, summary: expect.stringContaining('Gmail') });

    // 3. Revoke all remaining Google holders (m2, broken-mail, sub-only).
    const revAll = await post(r, '/api/settings/access/revoke', { kind: 'google', name: 'work', all: true });
    expect(revAll.status).toBe(200);
    expect(revAll.data.ok).toBe(true);
    expect(revAll.data.done.map((d: Json) => d.name).sort()).toEqual(['broken-mail', 'sub-only', 'two']);
    expect(r.harness.registry.get(m2.id)).toMatchObject({ tools: [], gates: [] });

    // Unloaded manifest file kept its comment and dropped tool:gmail_work, its gate, and trigger:gmail.received.
    const brokenAfter = readFileSync(brokenFile, 'utf8');
    expect(brokenAfter).toContain('# keep this comment');
    expect(brokenAfter).not.toContain('tool:gmail_work');
    expect(brokenAfter).not.toContain('trigger:gmail.received');
    expect(brokenAfter).not.toContain('action:gmail_work.read_message');
    expect(brokenAfter).toContain('tool:missing_tool');

    // Subscription-only manifest had its subscription removed and now even loads cleanly!
    const subOnlyAfter = readFileSync(subOnlyFile, 'utf8');
    expect(subOnlyAfter).not.toContain('trigger:gmail.received');
    expect(r.harness.registry.get('m_k7q3zp2xw9hb')).toBeDefined();

    // Record of changes has revoke rows for each changed mission.
    const revokeRows = changes(r).filter((c) => c.action === 'revoke');
    expect(revokeRows.map((c) => c.target)).toEqual(expect.arrayContaining([m1.id, m2.id, 'm_brokenmail01', 'm_k7q3zp2xw9hb']));

    // 4. Revoke skill from all missions (m1, m2, broken-mail).
    const revSkill = await post(r, '/api/settings/access/revoke', { kind: 'skill', name: 'tidy', all: true });
    expect(revSkill.data.ok).toBe(true);
    expect(revSkill.data.done.map((d: Json) => d.name).sort()).toEqual(['broken-mail', 'one', 'two']);
    expect(r.harness.registry.get(m1.id)?.skills).toBeUndefined();
    expect(readFileSync(brokenFile, 'utf8')).not.toContain('tidy');

    // 5. System mission that is part of the program -> refused and listed in problems.
    const sysRev = await post(r, '/api/settings/access/revoke', { kind: 'tool', name: 'mission_registry', missionId: 'sys-mission-admin' });
    expect(sysRev.status).toBe(200);
    expect(sysRev.data.ok).toBe(false);
    expect(sysRev.data.done).toEqual([]);
    expect(sysRev.data.problems).toEqual([expect.stringContaining('its manifest is part of the program')]);
  });

  it('shows Revoke all and Give a mission access link in the Library Access tab UI', async () => {
    const r = await rig();
    await connectGoogle(r, 'work', { gmail: 'write' });
    const m1 = mission(r, 'one', ['tool:gmail_work'], [{ use: 'gate:allow', for: 'action:gmail_work.search' }]);
    const m2 = mission(r, 'two', ['tool:gmail_work'], [{ use: 'gate:require_approval', for: 'action:gmail_work.send' }]);

    const page = await settingsPage(r, '/settings/library/integrations/google/work/access');
    await page.waitForText('Missions with access');
    await page.waitForText('Revoke all');
    expect(page.text()).toContain('Gmail: Read.');
    expect(page.text()).toContain('Gmail: Send (asks).');

    // "Give a mission access" link button navigates to the mission's Access tab with ?open=google:work.
    page.byId('google-access-give-mission').value = m1.id;
    await page.byId('google-access-give-mission').fire('change');
    expect(page.byId('google-access-give-open').getAttribute('href')).toBe(`/settings/missions/${m1.id}/access?open=google%3Awork`);

    // Revoke all dialog lists both missions and revokes both.
    const clicking = page.byId('google-access-revoke-all').fire('click');
    await until(() => page.find((n) => n.tagName === 'DIALOG') !== undefined, 'the revoke all dialog');
    const dlg = page.find((n) => n.tagName === 'DIALOG')!;
    expect(dlg.textContent).toContain('one');
    expect(dlg.textContent).toContain('two');
    await dlg.all().find((n) => n.tagName === 'BUTTON' && n.textContent === 'Revoke all')!.fire('click');
    await clicking;
    await page.waitForText('No mission holds access.');
    expect(r.harness.registry.get(m1.id)?.tools).toEqual([]);
    expect(r.harness.registry.get(m2.id)?.tools).toEqual([]);
  });
});
