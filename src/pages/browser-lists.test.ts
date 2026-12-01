import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { pathsFor } from '../paths.js';
import { copyExampleTool } from '../tools/own/test-helpers.js';
import { SYS_GENERAL, type RunRow } from '../types.js';
import { COMMON_JS } from './assets/common.js';
import { SETTINGS_JS, SETTINGS_START_JS } from './assets/settings.js';
import { SETTINGS_MCP_JS } from './assets/settings-mcp.js';
import { SETTINGS_MEMORY_JS } from './assets/settings-memory.js';
import { SETTINGS_MISSIONS_JS } from './assets/settings-missions.js';
import { SETTINGS_RECORDS_JS } from './assets/settings-records.js';
import { SETTINGS_TOOLS_JS } from './assets/settings-tools.js';
import { infoText, pagesRig, runPageScript, until, zipContents, type FakeNode, type PagesRig, type RigOptions } from './test-helpers.js';

/**
 * The parts that every list of the Settings page shares (chapter 5): the dot of the state, the
 * shield, "+ New", the menu of a row and the dialogs. The real page scripts run in the fake DOM.
 */

let rigs: PagesRig[] = [];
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

const SETTINGS = [COMMON_JS, SETTINGS_JS, SETTINGS_MISSIONS_JS, SETTINGS_MEMORY_JS, SETTINGS_TOOLS_JS, SETTINGS_MCP_JS, SETTINGS_RECORDS_JS, SETTINGS_START_JS];
type Page = Awaited<ReturnType<typeof runPageScript>>;

function settingsPage(r: PagesRig, path: string): Promise<Page> {
  return runPageScript(r, SETTINGS, { location: { assign: () => undefined, href: '', pathname: path } });
}

function create(r: PagesRig, name: string, tools: string[] = []) {
  return r.harness.registry.create({ name, description: `The mission ${name}`, triggers: [{ use: 'trigger:chat' }], tools, context: { instructions: 'x' }, signals: [], gates: [] });
}

const menuButton = (page: Page, name: string) => {
  const b = page.find((n) => n.tagName === 'BUTTON' && n.getAttribute('aria-label') === `Actions for ${name}`);
  if (b === undefined) throw new Error(`No menu for ${name}. The page says: ${page.text().slice(0, 600)}`);
  return b;
};
const menus = (page: Page) => page.app.all().filter((n) => n.getAttribute('role') === 'menu');
const items = (menu: FakeNode) => menu.all().filter((n) => n.getAttribute('role') === 'menuitem');
const dialogs = (page: Page) => page.app.all().filter((n) => n.tagName === 'DIALOG');

async function openMenu(page: Page, name: string): Promise<FakeNode> {
  await menuButton(page, name).fire('click');
  const m = menus(page);
  expect(m.length).toBe(1);
  return m[0]!;
}

async function choose(page: Page, name: string, item: string): Promise<void> {
  const it = items(await openMenu(page, name)).find((n) => n.textContent === item);
  if (it === undefined) throw new Error(`No item ${item} for ${name}.`);
  await it.fire('click');
}

function inDialog(page: Page, label: string): FakeNode {
  const d = dialogs(page).pop();
  const b = d?.all().find((n) => n.tagName === 'BUTTON' && n.textContent === label);
  if (b === undefined) throw new Error(`No button ${label} in the dialog: ${d?.textContent ?? 'no dialog'}`);
  return b;
}

async function type(node: FakeNode, text: string): Promise<void> {
  node.value = text;
  await node.fire('input');
}

/** The rows of the first table of the page, as the text of their name cells. */
function rowNames(page: Page): string[] {
  const table = page.find((n) => n.tagName === 'TABLE');
  return (table?.all() ?? []).filter((n) => n.tagName === 'TD' && n.className === 'name-cell').map((n) => n.textContent);
}

function runRow(missionId: string, status: RunRow['status']): RunRow {
  const at = new Date().toISOString();
  return { missionId, manifestVersion: 1, startedAt: at, endedAt: at, input: 'hi', toolsCalled: [], inputTokens: 1, outputTokens: 1, costUsd: 0.25, status, finalText: 'ok' };
}

describe('the list of missions', () => {
  it('shows the system missions first with a shield, then the others by name, in four columns and a menu', async () => {
    const r = await rig();
    for (const n of ['zed', 'b10', 'b2', 'alpha']) create(r, n);
    const page = await settingsPage(r, '/settings/missions');
    await page.waitForText('All missions');
    expect(rowNames(page)).toEqual(['chat', 'agent', 'mission-admin', 'alpha', 'b2', 'b10', 'zed']);
    const heads = page.app.all().filter((n) => n.tagName === 'TH').map((n) => n.textContent);
    expect(heads).toEqual(['Name', 'Description', 'Next run', 'Cost this month', 'Actions']);
    // The last header has only a hidden label.
    expect(page.app.all().filter((n) => n.tagName === 'TH').pop()?.all().find((n) => n.className === 'sr-only')?.textContent).toBe('Actions');
    const shields = page.app.all().filter((n) => typeof n.className === 'string' && n.className === 'shield-mark');
    expect(shields.length).toBe(3);
    expect(shields[0]?.getAttribute('aria-label')).toBe('A system mission. It comes with the program.');
    expect(page.text()).not.toContain('Last run');
    expect(page.text()).not.toContain('system');
    const add = page.find((n) => n.textContent === '+ New');
    expect(add?.getAttribute('aria-label')).toBe('New mission');
  });

  it('gives each dot a text that names the state, the version and the last run', async () => {
    const r = await rig();
    const a = create(r, 'alpha');
    const f = create(r, 'frozen-one');
    r.harness.registry.setStatus(f.id, 'frozen');
    r.harness.store.insertRun(runRow(a.id, 'success'));
    const page = await settingsPage(r, '/settings/missions');
    await page.waitForText('All missions');
    const dot = (name: string) => page.find((n) => n.tagName === 'TD' && n.className === 'name-cell' && n.textContent === name)?.all().find((n) => n.getAttribute('role') === 'img' && n.getAttribute('data-state') !== null);
    expect(dot('alpha')?.getAttribute('data-state')).toBe('ok');
    expect(dot('alpha')?.getAttribute('aria-label')).toMatch(/^Active\. Version 1\. Last run .+, success\.$/);
    expect(dot('alpha')?.tabIndex).toBe(0);
    expect(dot('frozen-one')?.getAttribute('data-state')).toBe('warn');
    // A change of status makes a new version of the manifest.
    expect(dot('frozen-one')?.getAttribute('aria-label')).toBe('Frozen. Version 2. No run yet.');
    // The page draws the text on focus, and takes it away on blur.
    await dot('alpha')!.fire('focus');
    const tip = page.find((n) => n.getAttribute('role') === 'tooltip');
    expect(tip?.textContent).toBe(dot('alpha')?.getAttribute('aria-label'));
    await dot('alpha')!.fire('blur');
    expect(page.find((n) => n.getAttribute('role') === 'tooltip')).toBeUndefined();
    await dot('alpha')!.fire('mouseenter');
    expect(page.find((n) => n.getAttribute('role') === 'tooltip')).toBeDefined();
    await dot('alpha')!.fire('mouseleave');
    expect(page.find((n) => n.getAttribute('role') === 'tooltip')).toBeUndefined();

    // An archived mission shows only with the box, with a grey dot.
    r.harness.registry.setStatus(f.id, 'archived');
    const again = await settingsPage(r, '/settings/missions');
    await again.waitForText('All missions');
    expect(rowNames(again)).not.toContain('frozen-one');
    again.byId('show-archived').checked = true;
    await again.byId('show-archived').fire('change');
    await until(() => rowNames(again).includes('frozen-one'), 'the archived mission');
    const grey = again.find((n) => n.tagName === 'TD' && n.className === 'name-cell' && n.textContent === 'frozen-one')?.all().find((n) => n.getAttribute('data-state') !== null);
    expect(grey?.getAttribute('data-state')).toBe('off');
  });

  it('opens one menu at a time, moves with the arrow keys, and closes with Escape', async () => {
    const r = await rig();
    create(r, 'alpha');
    create(r, 'beta');
    const page = await settingsPage(r, '/settings/missions');
    await page.waitForText('All missions');
    const button = menuButton(page, 'alpha');
    expect(button.getAttribute('aria-haspopup')).toBe('menu');
    expect(button.getAttribute('aria-expanded')).toBe('false');
    const menu = await openMenu(page, 'alpha');
    expect(button.getAttribute('aria-expanded')).toBe('true');
    expect(menu.getAttribute('aria-label')).toBe('Actions for alpha');
    const list = items(menu);
    expect(list.map((n) => n.textContent)).toEqual(['Edit', 'Share', 'Transfer', 'Freeze', 'Archive', 'Delete']);
    // Delete is last, after a line, in the colour of danger.
    expect(list.at(-1)?.className).toContain('danger');
    const kids = menu.children;
    expect(kids[kids.length - 2]?.getAttribute('role')).toBe('separator');
    expect(page.document.activeElement).toBe(list[0]);
    await menu.fire('keydown', { key: 'ArrowDown', target: list[0] });
    expect(page.document.activeElement).toBe(list[1]);
    await menu.fire('keydown', { key: 'ArrowUp', target: list[0] });
    expect(page.document.activeElement).toBe(list.at(-1));
    await menu.fire('keydown', { key: 'Home', target: list[3] });
    expect(page.document.activeElement).toBe(list[0]);
    await menu.fire('keydown', { key: 'Escape', target: list[0] });
    expect(menus(page)).toEqual([]);
    expect(button.getAttribute('aria-expanded')).toBe('false');
    expect(page.document.activeElement).toBe(button);
    // The arrow up on the button opens the menu at its last item.
    await button.fire('keydown', { key: 'ArrowUp' });
    expect(page.document.activeElement).toBe(items(menus(page)[0]!).at(-1));
    // Opening another menu closes the first.
    await menuButton(page, 'beta').fire('click');
    expect(menus(page).length).toBe(1);
    expect(menus(page)[0]?.getAttribute('aria-label')).toBe('Actions for beta');
    expect(button.getAttribute('aria-expanded')).toBe('false');
    // A second click on its button closes it.
    await menuButton(page, 'beta').fire('click');
    expect(menus(page)).toEqual([]);
  });

  it('offers Edit only for a system mission, or Open when it cannot be edited', async () => {
    const r = await rig();
    const page = await settingsPage(r, '/settings/missions');
    await page.waitForText('All missions');
    expect(items(await openMenu(page, 'agent')).map((n) => n.textContent)).toEqual(['Edit']);
    expect(items(await openMenu(page, 'chat')).map((n) => n.textContent)).toEqual(['Open']);
    expect(r.harness.registry.get(SYS_GENERAL)).toBeDefined();
  });

  it('freezes and unfreezes in place, and archives after a dialog that starts on Cancel and closes with Escape', async () => {
    const r = await rig();
    const m = create(r, 'alpha');
    const page = await settingsPage(r, '/settings/missions');
    await page.waitForText('All missions');
    await choose(page, 'alpha', 'Freeze');
    await page.waitForText('The mission is frozen.');
    expect(r.harness.registry.get(m.id)?.status).toBe('frozen');
    expect(page.path()).toBe('/settings/missions');
    await choose(page, 'alpha', 'Unfreeze');
    await page.waitForText('The mission is active again.');
    await choose(page, 'alpha', 'Archive');
    await until(() => dialogs(page).length === 1, 'the dialog');
    const d = dialogs(page)[0]!;
    expect(d.textContent).toContain('Archive alpha?');
    expect(d.getAttribute('aria-labelledby')).toBe(d.all().find((n) => n.tagName === 'H2')?.id);
    expect(page.document.activeElement?.textContent).toBe('Cancel');
    await d.fire('keydown', { key: 'Escape' });
    expect(dialogs(page)).toEqual([]);
    expect(r.harness.registry.get(m.id)?.status).toBe('active');
    await choose(page, 'alpha', 'Archive');
    await until(() => dialogs(page).length === 1, 'the dialog');
    await inDialog(page, 'Archive').fire('click');
    await page.waitForText('The mission is archived.');
    expect(r.harness.registry.get(m.id)?.status).toBe('archived');
  });

  it('shares from the menu with the layers that the user ticks', async () => {
    const r = await rig();
    const m = create(r, 'alpha');
    const dir = join(r.root, 'missions', m.name);
    mkdirSync(join(dir, 'skills', 'write'), { recursive: true });
    writeFileSync(join(dir, 'skills', 'write', 'SKILL.md'), '# Write\n');
    writeFileSync(join(dir, 'memory', 'a.md'), 'x\n');
    const page = await settingsPage(r, '/settings/missions');
    await page.waitForText('All missions');
    await choose(page, 'alpha', 'Share');
    await until(() => dialogs(page).length === 1, 'the dialog');
    expect(page.byId('dialog-share-manifest')).toMatchObject({ checked: true, disabled: true });
    expect(page.byId('dialog-share-skills').checked).toBe(true);
    expect(page.byId('dialog-share-memory').checked).toBe(false);
    expect(page.byId('dialog-share-data').checked).toBe(false);
    // No own tool: the box of the tools cannot be ticked.
    expect(page.byId('dialog-share-tools').disabled).toBe(true);
    expect(dialogs(page)[0]?.textContent).toContain('2 file(s)');
    page.byId('dialog-share-skills').checked = false;
    await inDialog(page, 'Download').fire('click');
    await page.waitForText('The browser saves alpha.mission.zip');
    const bytes = Buffer.from(await (page.downloads[0]!.content as Blob).arrayBuffer());
    expect([...zipContents(bytes).keys()]).toEqual(['mission-agent.json', 'manifest.yaml']);
    expect(inDialog(page, 'Close')).toBeDefined();
  });

  it('transfers from the menu in two steps, and deletes with the typed name', async () => {
    const r = await rig();
    const a = create(r, 'alpha');
    const b = create(r, 'beta');
    const page = await settingsPage(r, '/settings/missions');
    await page.waitForText('All missions');
    await choose(page, 'alpha', 'Transfer');
    await until(() => dialogs(page).length === 1, 'the dialog');
    expect(page.find((n) => n.id === 'dialog-transfer-saved')).toBeUndefined();
    await inDialog(page, 'Step 1: download the file for the transfer').fire('click');
    await until(() => page.find((n) => n.id === 'dialog-transfer-saved') !== undefined, 'step 2');
    const go = inDialog(page, 'Delete the mission here');
    expect(go.disabled).toBe(true);
    page.byId('dialog-transfer-saved').checked = true;
    await page.byId('dialog-transfer-saved').fire('change');
    await type(page.byId('dialog-transfer-name'), 'alph');
    expect(go.disabled).toBe(true);
    await type(page.byId('dialog-transfer-name'), 'alpha');
    expect(go.disabled).toBe(false);
    await go.fire('click');
    await page.waitForText('The mission alpha is transferred.');
    expect(r.harness.registry.get(a.id)).toBeUndefined();
    expect(dialogs(page)).toEqual([]);
    expect(rowNames(page)).not.toContain('alpha');

    await choose(page, 'beta', 'Delete');
    await until(() => dialogs(page).length === 1, 'the dialog');
    const d = dialogs(page)[0]!;
    expect(d.textContent).toContain('Deleting the mission deletes:');
    expect(d.textContent).toContain('It keeps:');
    await type(page.byId('dialog-typed-name'), 'beta ');
    // The page trims the typed text, as the harness does.
    expect(inDialog(page, 'Delete the mission').disabled).toBe(false);
    await type(page.byId('dialog-typed-name'), 'bet');
    expect(inDialog(page, 'Delete the mission').disabled).toBe(true);
    await inDialog(page, 'Delete the mission').fire('click');
    expect(r.harness.registry.get(b.id)).toBeDefined();
    await type(page.byId('dialog-typed-name'), 'beta');
    await inDialog(page, 'Delete the mission').fire('click');
    await page.waitForText('The mission beta is deleted.');
    expect(r.harness.registry.get(b.id)).toBeUndefined();
  });

  it('shows a summary line on the page of a mission, and the Delete tab', async () => {
    const r = await rig();
    const m = create(r, 'alpha');
    r.harness.store.insertRun(runRow(m.id, 'failed'));
    const page = await settingsPage(r, `/settings/missions/${m.id}/remove`);
    await page.waitForText('Deleting the mission deletes:');
    const line = page.find((n) => n.tagName === 'P' && n.className === 'summary-line');
    expect(line?.textContent, line?.textContent).toMatch(/^Active\.Version 1\.Last run .+, failed\.Next run: no timer\.Cost this month: \$0\.2500\.$/);
    const tabs = page.app.all().filter((n) => n.tagName === 'A' && typeof n.className === 'string' && n.className.split(' ').includes('tab')).map((n) => n.textContent);
    expect(tabs).toEqual(['Edit', 'Access', 'Edit as text', 'Share and transfer', 'Delete']);
  });
});

describe('the import preview with layers', () => {
  it('shows each layer with a box, leaves out an unticked layer, and asks for a name that is free', async () => {
    const r = await rig();
    const m = create(r, 'alpha');
    const dir = join(r.root, 'missions', m.name);
    writeFileSync(join(dir, 'memory', 'MEMORY.md'), '- [a](a.md) one\n');
    writeFileSync(join(dir, 'memory', 'a.md'), 'remember\n');
    const res = await r.post(`/api/settings/missions/${m.id}/share`, { memory: true });
    const file = new Blob([Buffer.from(await res.arrayBuffer())], { type: 'application/zip' });
    const page = await settingsPage(r, '/settings/missions/new');
    await page.waitForText('From a shared file');
    expect(await infoText(page, 'About From a shared file')).toContain('.mission.zip');
    const input = page.byId('import-file');
    input.files = [file];
    await input.fire('change');
    await page.waitForText('What to add');
    expect(page.byId('import-layer-manifest')).toMatchObject({ checked: true, disabled: true });
    expect(page.byId('import-layer-memory').checked).toBe(true);
    const absent = page.app.all().filter((n) => n.tagName === 'LI' && typeof n.className === 'string' && n.className === 'absent').map((n) => n.textContent);
    // The file holds the skills layer, with no file in it, because the sharer left it ticked.
    expect(absent).toEqual(['Skills of the librarynot in this file', 'Datanot in this file', 'Own toolsnot in this file']);
    expect(page.byId('import-layer-skills').checked).toBe(true);
    expect(page.text()).toContain('The name alpha is taken by a mission here. Choose another name.');
    expect(page.text()).toContain('Read it before you add it.');
    page.byId('import-layer-memory').checked = false;
    page.byId('import-name').value = 'alpha-copy';
    await page.find((n) => n.tagName === 'BUTTON' && n.textContent === 'Add this mission')!.fire('click');
    await page.waitForText('The mission alpha-copy is added from the shared file.');
    const copy = r.harness.registry.getByName('alpha-copy')!;
    expect(existsSync(join(r.root, 'missions', copy.name, 'memory', 'a.md'))).toBe(false);
    expect(readFileSync(join(r.root, 'missions', m.name, 'memory', 'a.md'), 'utf8')).toBe('remember\n');
  });
});

describe('the other lists', () => {
  it('shows tools as an icon grid with dots, Triggers table, and own-tool actions on the item page', async () => {
    const r = await rig({ before: (root) => void copyExampleTool(pathsFor(root).toolsDir) });
    const page = await settingsPage(r, '/settings/library/tools');
    await page.waitForText('word_count');
    expect(page.find((n) => n.textContent === '+ New' && n.getAttribute('aria-label') === 'New tool')).toBeDefined();
    // The MCP servers have their own page in the Library.
    expect(page.find((n) => n.textContent === '+ New' && n.getAttribute('aria-label') === 'New MCP server')).toBeUndefined();
    const ownTile = page.find((n) => n.tagName === 'A' && n.getAttribute('href') === '/settings/library/tools/word_count');
    expect(ownTile).toBeDefined();
    expect(ownTile?.all().find((n) => n.getAttribute('data-state') !== null)?.getAttribute('data-state')).toBe('ready');
    expect(ownTile?.all().find((n) => n.getAttribute('data-state') !== null)?.getAttribute('aria-label')).toBe('Ready, no mission uses it.');
    const builtInTile = page.find((n) => n.tagName === 'A' && n.getAttribute('href') === '/settings/library/tools/web_search');
    expect(builtInTile).toBeDefined();
    expect(builtInTile?.textContent).toContain('built in');
    // Triggers card table sits on the Tools page.
    expect(page.app.all().filter((n) => n.tagName === 'TH').map((n) => n.textContent)).toEqual(['Trigger', 'Missions', 'Credentials']);

    // Built-in tool page shows the shield and only Access (no Share/Archive/Delete).
    await builtInTile!.fire('click');
    await page.waitForText('tool:web_search');
    expect(page.find((n) => n.className === 'shield-mark')?.getAttribute('aria-label')).toBe('Comes with the program');
    expect(page.find((n) => n.tagName === 'A' && n.textContent === 'Delete')).toBeUndefined();

    // Open own tool from grid: Share downloads zip, Delete asks for typed id.
    await page.find((n) => n.tagName === 'A' && n.textContent === 'Back to the tools')!.fire('click');
    await page.waitForText('word_count');
    await page.find((n) => n.tagName === 'A' && n.getAttribute('href') === '/settings/library/tools/word_count')!.fire('click');
    await page.waitForText('Share and transfer');
    await page.find((n) => n.tagName === 'A' && n.textContent === 'Share and transfer')!.fire('click');
    await page.waitForText('Download the shared file');
    await page.button('Download the shared file').fire('click');
    await page.waitForText('The browser saves word_count.tool.zip');

    await page.find((n) => n.tagName === 'A' && n.textContent === 'Delete')!.fire('click');
    await page.waitForText('Delete the tool');
    await page.button('Delete the tool').fire('click');
    await until(() => dialogs(page).length === 1, 'the dialog');
    expect(inDialog(page, 'Delete the tool').disabled).toBe(true);
    await type(page.byId('dialog-typed-name'), 'tool:word_count');
    await inDialog(page, 'Delete the tool').fire('click');
    await page.waitForText('The tool tool:word_count is deleted.');
    expect(existsSync(pathsFor(r.root).toolDir('word_count'))).toBe(false);
  });

  it('warns on the Tools page about a tool that the move to library/tools/ left in the old folder', async () => {
    const r = await rig({ before: (root) => {
      copyExampleTool(pathsFor(root).toolsDir);
      copyExampleTool(pathsFor(root).legacyToolsDir);
    } });
    const page = await settingsPage(r, '/settings/library/tools');
    await page.waitForText('Some files were not moved to library/tools/.');
    expect(page.text()).toContain('tools/word_count stays where it is, because library/tools/word_count exists already.');
  });

  it('shows an MCP server tile with a dot for its state, and opens the broken server to delete it', async () => {
    const r = await rig();
    const paths = pathsFor(r.root);
    mkdirSync(paths.mcpServersDir, { recursive: true });
    writeFileSync(paths.mcpServerFile('broken'), '{ not json');
    await r.harness.mcp.reload();
    const page = await settingsPage(r, '/settings/library/mcp');
    await page.waitForText('MCP servers');
    await until(() => page.text().includes('broken'), 'the broken server');
    expect(page.find((n) => n.textContent === '+ New' && n.getAttribute('aria-label') === 'New MCP server')).toBeDefined();
    const tile = page.find((n) => n.tagName === 'A' && n.getAttribute('href') === '/settings/library/mcp/broken');
    const dot = tile?.all().find((n) => n.getAttribute('data-state') !== null);
    expect(dot?.getAttribute('data-state')).toBe('bad');
    expect(dot?.getAttribute('aria-label')).toMatch(/^Broken:/);
    // Open the broken server page: no Enable/Disable, Delete removes the file after typing the name.
    await tile!.fire('click');
    await page.waitForText('Delete the file');
    expect(page.find((n) => n.tagName === 'BUTTON' && (n.textContent === 'Enable' || n.textContent === 'Disable'))).toBeUndefined();
    await page.button('Delete the file').fire('click');
    await until(() => dialogs(page).length === 1, 'the dialog');
    await type(page.byId('dialog-typed-name'), 'broken');
    await inDialog(page, 'Delete the server').fire('click');
    await page.waitForText('The server broken is deleted.');
    expect(existsSync(paths.mcpServerFile('broken'))).toBe(false);
  });

  it('gives each note a menu, and archived notes Restore and Delete', async () => {
    const r = await rig();
    const m = create(r, 'notes');
    create(r, 'other');
    writeFileSync(join(r.root, 'missions', m.name, 'memory', 'a.md'), 'a\n');
    const page = await settingsPage(r, `/settings/memory/${m.id}`);
    await page.waitForText('The index of notes');
    expect(page.find((n) => n.textContent === '+ New' && n.getAttribute('aria-label') === 'New note')?.tagName).toBe('BUTTON');
    expect(items(await openMenu(page, 'a.md')).map((n) => n.textContent)).toEqual(['Edit', 'Move to another mission', 'Download', 'Archive', 'Delete']);
    // A note has no dot.
    expect(page.find((n) => n.getAttribute('data-state') !== null)).toBeUndefined();
    await menus(page)[0]!.fire('keydown', { key: 'Escape', target: items(menus(page)[0]!)[0] });
    await choose(page, 'a.md', 'Archive');
    await page.waitForText('The note a.md is archived.');
    expect(items(await openMenu(page, 'a.md')).map((n) => n.textContent)).toEqual(['Restore', 'Delete']);
  });
});
