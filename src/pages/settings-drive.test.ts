import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import YAML from 'yaml';
import { FakeGoogle, FAKE_SHORTCUT } from '../../test/fixtures/google/fake-google.js';
import { defaultConfig } from '../config/defaults.js';
import { approvalDetails } from '../harness/approval-details.js';
import { GOOGLE_API_VARIABLE } from '../integrations/google/index.js';
import { pathsFor } from '../paths.js';
import { createMission, editMission, listCatalog } from '../tools/mission-registry.js';
import type { GateRule, Manifest, ToolContext } from '../types.js';
import { COMMON_JS } from './assets/common.js';
import { SETTINGS_JS, SETTINGS_START_JS } from './assets/settings.js';
import { SETTINGS_GOOGLE_JS } from './assets/settings-google.js';
import { SETTINGS_MCP_JS } from './assets/settings-mcp.js';
import { SETTINGS_MEMORY_JS } from './assets/settings-memory.js';
import { SETTINGS_MISSIONS_JS } from './assets/settings-missions.js';
import { SETTINGS_RECORDS_JS } from './assets/settings-records.js';
import { SETTINGS_TOOLS_JS } from './assets/settings-tools.js';
import { readShareFile } from './mission-file.js';
import { infoText, pagesRig, runPageScript, until, type PagesRig } from './test-helpers.js';

/**
 * Google Drive in the Settings page (§A.6): the folder list of an account, the Folders block of
 * both Access tabs, a lower or removed folder, the overview note, the share and the import, and the
 * mission admin. Against a real harness and the fake Google. No test reaches the real service.
 */

type Json = Record<string, any>;
let fake: FakeGoogle;
let rigs: PagesRig[] = [];
beforeAll(async () => {
  fake = new FakeGoogle();
  process.env[GOOGLE_API_VARIABLE] = await fake.start();
});
afterAll(async () => {
  await fake.stop();
});
afterEach(async () => {
  for (const r of rigs) await r.stop();
  rigs = [];
});

async function rig(): Promise<PagesRig> {
  const r = await pagesRig({ agentYaml: 'agent_name: Ada\nmodel_login: subscription\n' });
  rigs.push(r);
  await r.harness.settle();
  return r;
}
async function post(r: PagesRig, path: string, body: unknown = {}): Promise<{ status: number; data: Json }> {
  const res = await r.post(path, body);
  return { status: res.status, data: await r.json<Json>(res) };
}
async function get(r: PagesRig, path: string): Promise<{ status: number; data: Json }> {
  const res = await r.get(path);
  return { status: res.status, data: await r.json<Json>(res) };
}
async function pageCookie(r: PagesRig): Promise<string> {
  const res = await fetch(`${r.base}/settings?token=${encodeURIComponent(r.token)}`, { redirect: 'manual' });
  return (res.headers.get('set-cookie') ?? '').split(';')[0] ?? '';
}
const changes = (r: PagesRig) => r.harness.store.listChanges({ limit: 1000 }).reverse();

async function connect(r: PagesRig, name = 'work', services: Json = { drive: 'write' }): Promise<void> {
  expect((await post(r, '/api/settings/google/new', { name, clientId: 'client-123.apps.googleusercontent.com', services })).status).toBe(200);
  const start = await post(r, `/api/settings/google/${name}/sign-in`);
  const back = await fake.approve(start.data.url);
  const done = await fetch(back, { headers: { cookie: await pageCookie(r) }, redirect: 'manual' });
  expect(done.status).toBe(303);
}

function mission(r: PagesRig, name: string, tools: string[], gates: GateRule[], triggers: Manifest['triggers'] = [{ use: 'trigger:chat' }]) {
  return r.harness.registry.create({ name, description: `The mission ${name}`, triggers, tools, context: { instructions: 'x' }, signals: [], gates });
}

/** Two folders of My Drive and one of a shared drive, plus a file and a shortcut. */
function drive() {
  const invoices = fake.addDriveFolder('Invoices');
  const reports = fake.addDriveFolder('Reports');
  const sd = fake.addSharedDrive(`sd-${fake.driveSeq}-team`, 'Team drive');
  const team = fake.addDriveFolder('Team', [sd.id], { driveId: sd.id });
  const file = fake.addDriveFile({ name: 'a.txt', parents: [invoices.id], text: 'a' });
  const link = fake.addDriveFile({ name: 'link', parents: [invoices.id], mimeType: FAKE_SHORTCUT, shortcutDetails: { targetId: reports.id, targetMimeType: 'application/vnd.google-apps.folder' } });
  return { invoices, reports, team, sd, file, link };
}

async function withFolders(r: PagesRig) {
  const d = drive();
  expect((await post(r, '/api/settings/google/work/drive-folders/add', { folder: `https://drive.google.com/drive/folders/${d.invoices.id}?usp=sharing`, key: 'invoices', level: 'write' })).status).toBe(200);
  expect((await post(r, '/api/settings/google/work/drive-folders/add', { folder: d.reports.id, key: 'reports', level: 'read' })).status).toBe(200);
  return d;
}

const GET_FILE: GateRule = { use: 'gate:allow', for: 'action:drive_work.get_file' };

describe('the folders of Google Drive of an account (§A.6)', () => {
  it('adds a folder by link or id with the name of Google, a shared drive folder too, and refuses a file, a shortcut and an unknown id', async () => {
    const r = await rig();
    await connect(r);
    const d = drive();
    const added = await post(r, '/api/settings/google/work/drive-folders/add', { folder: `https://drive.google.com/drive/folders/${d.invoices.id}`, key: 'invoices', level: 'write' });
    expect(added.data).toEqual({ ok: true, folder: { key: 'invoices', id: d.invoices.id, name: 'Invoices', level: 'write', driveId: null } });
    const team = await post(r, '/api/settings/google/work/drive-folders/add', { folder: d.team.id, key: 'team', level: 'read' });
    expect(team.data.folder).toEqual({ key: 'team', id: d.team.id, name: 'Team', level: 'read', driveId: d.sd.id });
    expect((await post(r, '/api/settings/google/work/drive-folders/add', { folder: d.file.id, key: 'afile', level: 'read' })).data.error).toBe('This is a file, not a folder. Give the link of a folder.');
    expect((await post(r, '/api/settings/google/work/drive-folders/add', { folder: d.link.id, key: 'alink', level: 'read' })).data.error).toBe('This is a shortcut. Add the folder that it leads to.');
    const unknown = await post(r, '/api/settings/google/work/drive-folders/add', { folder: 'no-such-folder-1', key: 'none', level: 'read' });
    expect(unknown.status).toBe(404);
    expect((await post(r, '/api/settings/google/work/drive-folders/add', { folder: d.reports.id, key: 'invoices', level: 'read' })).data.error).toContain('has a folder with the key invoices already');
    expect((await post(r, '/api/settings/google/work/drive-folders/add', { folder: d.invoices.id, key: 'other', level: 'read' })).data.error).toContain('in the list already, with the key invoices');
    expect((await post(r, '/api/settings/google/work/drive-folders/add', { folder: 'https://example.com/folders/abcdef', key: 'x', level: 'read' })).status).toBe(400);
    const file = JSON.parse(readFileSync(pathsFor(r.root).googleAccountFile('work'), 'utf8')) as Json;
    expect(file.driveFolders.map((f: Json) => f.key)).toEqual(['invoices', 'team']);
    expect(changes(r).at(-1)).toMatchObject({ action: 'google-folder', summary: 'Added the folder team of Google Drive to the account work, with the level Read, in a shared drive. No mission has it yet.' });
    const one = (await get(r, '/api/settings/google/work')).data.account;
    expect(one.driveFolders.map((f: Json) => [f.key, f.applies])).toEqual([['invoices', 'write'], ['team', 'read']]);
  });

  it('offers only Read on a read-only Drive, and asks for a sign-in first', async () => {
    const r = await rig();
    await connect(r, 'work', { drive: 'read' });
    const d = drive();
    expect((await post(r, '/api/settings/google/work/drive-folders/add', { folder: d.invoices.id, key: 'invoices', level: 'write' })).data.error).toContain('so a folder can only be Read');
    expect((await post(r, '/api/settings/google/new', { name: 'later', clientId: 'client-123.apps.googleusercontent.com', services: { drive: 'read' } })).status).toBe(200);
    expect((await post(r, '/api/settings/google/later/drive-folders/add', { folder: d.invoices.id, key: 'invoices', level: 'read' })).data.error).toContain('Sign in the account first');
  });
});

describe('the Folders block of the Access tabs (§A.6)', () => {
  it('gives a mission folders through the registry, with the mapping form in its manifest, from both tabs', async () => {
    const r = await rig();
    await connect(r);
    await withFolders(r);
    const m = mission(r, 'filer', ['tool:drive_work'], [GET_FILE]);
    const set = await post(r, `/api/settings/missions/${m.id}/folders`, { toolId: 'tool:drive_work', folders: { invoices: 'write' } });
    expect(set.status).toBe(200);
    expect(set.data.changes).toEqual(['folder invoices: Off to Read and write']);
    const text = readFileSync(pathsFor(r.root).manifestFile(m.id), 'utf8');
    expect((YAML.parse(text) as Json).tools).toEqual([{ use: 'tool:drive_work', folders: { invoices: 'write' } }]);
    const row = set.data.access.tools.find((t: Json) => t.id === 'tool:drive_work');
    expect(row.folders).toEqual([
      { key: 'invoices', name: 'Invoices', allowed: 'write', mission: 'write', applies: 'write', why: null },
      { key: 'reports', name: 'Reports', allowed: 'read', mission: 'off', applies: 'off', why: null },
    ]);
    // From the Access tab of the account.
    const other = await post(r, '/api/settings/tools/drive_work/folders', { missionId: m.id, folders: { reports: 'read', invoices: 'off' } });
    expect(other.data.changes).toEqual(['folder invoices: Read and write to Off', 'folder reports: Off to Read']);
    expect(r.harness.registry.get(m.id)?.toolSettings).toEqual({ 'tool:drive_work': { folders: { reports: 'read' } } });
    expect(changes(r).at(-1)).toMatchObject({ section: 'integrations', action: 'access', target: m.id });
    // Refused: a level above the account, a key the account lacks, a mission without the tool.
    const high = await post(r, `/api/settings/missions/${m.id}/folders`, { toolId: 'tool:drive_work', folders: { reports: 'write' } });
    expect(high.status).toBe(400);
    expect(JSON.stringify(high.data)).toContain('the folder reports can be given as read only');
    const unknown = await post(r, `/api/settings/missions/${m.id}/folders`, { toolId: 'tool:drive_work', folders: { nothing: 'read' } });
    expect(JSON.stringify(unknown.data)).toContain('has no folder with the key nothing');
    const bare = mission(r, 'bare', [], []);
    expect((await post(r, `/api/settings/missions/${bare.id}/folders`, { toolId: 'tool:drive_work', folders: { reports: 'read' } })).data.error).toContain('Switch on one of its operations first');
    // The account page lists the folders of each mission.
    const acc = (await get(r, '/api/settings/google/work')).data;
    expect(acc.access['tool:drive_work'].missions.find((x: Json) => x.id === m.id).folders[1]).toMatchObject({ key: 'reports', mission: 'read' });
    expect(acc.account.driveFolders.find((f: Json) => f.key === 'reports').missions).toEqual([{ name: 'filer', level: 'read', subscribes: false }]);
  });

  it('names the folders in the overview note, and keeps a mission without the tool when every operation is switched off', async () => {
    const r = await rig();
    await connect(r);
    await withFolders(r);
    const m = mission(r, 'filer', ['tool:drive_work'], [GET_FILE]);
    await post(r, `/api/settings/missions/${m.id}/folders`, { toolId: 'tool:drive_work', folders: { invoices: 'read' } });
    const note = readFileSync(join(pathsFor(r.root).missionDir(m.id), 'filer.md'), 'utf8');
    expect(note).toContain('Folders: invoices Read.');
    await post(r, '/api/settings/tools/drive_work/access', { missionId: m.id, changes: [{ action: 'action:drive_work.get_file', state: 'off' }] });
    expect(r.harness.registry.get(m.id)?.tools).toEqual([]);
    expect(r.harness.registry.get(m.id)?.toolSettings).toBeUndefined();
  });

  it('lowers or removes a folder of the account in every mission after a confirmation, with its subscriptions', async () => {
    const r = await rig();
    await connect(r);
    await withFolders(r);
    const m = mission(r, 'filer', ['tool:drive_work'], [GET_FILE]);
    await post(r, `/api/settings/missions/${m.id}/folders`, { toolId: 'tool:drive_work', folders: { invoices: 'write', reports: 'read' } });
    r.harness.registry.edit(m.id, { triggers: [{ use: 'trigger:chat' }, { use: 'trigger:drive.changed', account: 'work', folder: 'invoices' }] });
    const ask = await post(r, '/api/settings/google/work/drive-folders/set', { key: 'invoices', level: 'read' });
    expect(ask.status).toBe(409);
    expect(ask.data).toMatchObject({ needsConfirm: true, missions: ['filer'] });
    expect((await post(r, '/api/settings/google/work/drive-folders/set', { key: 'invoices', level: 'read', confirm: true })).data).toEqual({ ok: true, changed: ['filer'] });
    expect(r.harness.registry.get(m.id)?.toolSettings).toEqual({ 'tool:drive_work': { folders: { invoices: 'read', reports: 'read' } } });
    const remove = await post(r, '/api/settings/google/work/drive-folders/set', { key: 'invoices', level: 'off' });
    expect(remove.data.error).toContain('These missions lose the folder invoices, and their subscriptions to changes in it: filer.');
    await post(r, '/api/settings/google/work/drive-folders/set', { key: 'invoices', level: 'off', confirm: true });
    const after = r.harness.registry.get(m.id);
    expect(after?.toolSettings).toEqual({ 'tool:drive_work': { folders: { reports: 'read' } } });
    expect(after?.triggers).toEqual([{ use: 'trigger:chat' }]);
    expect(r.harness.google.integration.manager.get('work')?.driveFolders?.map((f) => f.key)).toEqual(['reports']);
  });

  it('makes every folder read only when Drive becomes read only', async () => {
    const r = await rig();
    await connect(r);
    await withFolders(r);
    const m = mission(r, 'filer', ['tool:drive_work'], [GET_FILE]);
    await post(r, `/api/settings/missions/${m.id}/folders`, { toolId: 'tool:drive_work', folders: { invoices: 'write' } });
    await post(r, '/api/settings/google/work/edit', { clientId: 'client-123.apps.googleusercontent.com', services: { drive: 'read' }, checkSeconds: 60, confirm: true });
    expect(r.harness.google.integration.manager.get('work')?.driveFolders?.map((f) => [f.key, f.level])).toEqual([['invoices', 'read'], ['reports', 'read']]);
    expect(r.harness.registry.get(m.id)?.toolSettings).toEqual({ 'tool:drive_work': { folders: { invoices: 'read' } } });
  });

  it('refuses a subscription to changed files without the folder among the folders of the mission', async () => {
    const r = await rig();
    await connect(r);
    await withFolders(r);
    const m = mission(r, 'filer', ['tool:drive_work'], [GET_FILE]);
    expect(() => r.harness.registry.edit(m.id, { triggers: [{ use: 'trigger:drive.changed', account: 'work', folder: 'invoices' }] })).toThrow('needs the folder invoices among the folders of tool:drive_work');
    await post(r, `/api/settings/missions/${m.id}/folders`, { toolId: 'tool:drive_work', folders: { invoices: 'read' } });
    expect(r.harness.registry.edit(m.id, { triggers: [{ use: 'trigger:drive.changed', account: 'work', folder: 'invoices' }] }).triggers).toHaveLength(1);
  });
});

describe('a shared mission with a Drive tool (§5.2, §A.6)', () => {
  it('shares no folder and no subscription to changed files, and the copy arrives with no folder', async () => {
    const r = await rig();
    await connect(r);
    await withFolders(r);
    const m = mission(r, 'filer', ['tool:drive_work'], [GET_FILE]);
    await post(r, `/api/settings/missions/${m.id}/folders`, { toolId: 'tool:drive_work', folders: { invoices: 'write' } });
    r.harness.registry.edit(m.id, { triggers: [{ use: 'trigger:chat' }, { use: 'trigger:drive.changed', account: 'work', folder: 'invoices' }] });
    const file = Buffer.from(await (await r.post(`/api/settings/missions/${m.id}/share`, {})).arrayBuffer());
    const read = readShareFile(file);
    if (!read.ok) throw new Error(read.error);
    expect(read.value.formatVersion).toBe(6);
    const shared = YAML.parse(read.value.manifestText) as Json;
    expect(shared.tools).toEqual(['tool:drive_work']);
    expect(shared.triggers).toEqual([{ use: 'trigger:chat' }]);
    expect(read.value.manifestText).not.toContain('invoices');
    const preview = await fetch(`${r.base}/api/settings/missions/import/preview`, { method: 'POST', headers: { authorization: `Bearer ${r.token}`, 'content-type': 'application/zip' }, body: new Uint8Array(file) });
    const p = ((await preview.json()) as Json).preview;
    expect(p.googleAccounts.inFile).toEqual([{ name: 'work', tools: ['tool:drive_work'], triggers: 0 }]);
    expect(p.driveNote).toContain('It arrives with no folder');
    const res = await fetch(`${r.base}/api/settings/missions/import?name=copy&access=tool:drive_work&accounts=work:work`, { method: 'POST', headers: { authorization: `Bearer ${r.token}`, 'content-type': 'application/zip' }, body: new Uint8Array(file) });
    const data = (await res.json()) as Json;
    expect(res.status).toBe(200);
    const x = r.harness.registry.get(data.mission.id);
    expect(x?.tools).toEqual(['tool:drive_work']);
    expect(x?.toolSettings).toBeUndefined();
  });
});

describe('the mission admin and a Drive tool (§4.2, §A.6)', () => {
  it('shows the folder keys and levels in list_catalog, sets folders in the mapping form, and lists the change in the approval text', async () => {
    const r = await rig();
    await connect(r);
    const d = await withFolders(r);
    const m = mission(r, 'filer', ['tool:drive_work'], [GET_FILE]);
    const catalog = JSON.parse((listCatalog({ config: () => defaultConfig('Ada'), catalog: () => r.harness.catalogs.tools, triggers: () => [] }).content[0] as { text: string }).text) as Json;
    const tool = catalog.tools.find((t: Json) => t.id === 'tool:drive_work');
    expect(tool.settings.folders).toEqual([
      { key: 'invoices', highestLevel: 'write' },
      { key: 'reports', highestLevel: 'read' },
    ]);
    expect(JSON.stringify(catalog)).not.toContain(d.invoices.id);
    const input = { mission: m.id, changes: { tools: [{ use: 'tool:drive_work', folders: { invoices: 'read' } }] } };
    const text = await approvalDetails({ id: 'a1', missionId: 'sys-mission-admin', action: 'action:registry.edit', input, createdAt: '' } as never, {
      registry: r.harness.registry,
      store: r.harness.store,
      paths: pathsFor(r.root),
      pendingApprovals: () => [],
      credentialIdsOf: () => [],
      hasSecret: async () => true,
      operationsOf: (id) => r.harness.catalogs.tools.get(id)?.operations,
      settingsSpec: (id) => r.harness.catalogs.tools.get(id)?.settings,
    });
    expect(text).toContain('What changes in the settings of the tools, such as the folders of a Drive tool:\n- tool:drive_work, folder invoices: Off to Read');
    expect(text).toContain('Settings of tool:drive_work: Folders: invoices Read.');
    const ctx = { missionId: 'sys-mission-admin', root: r.root, credentials: {}, host: { registry: r.harness.registry, missionChanged: async () => undefined, recordChange: () => undefined } } as unknown as ToolContext;
    const done = await editMission(ctx, input as never);
    expect(done.isError).toBeUndefined();
    expect(r.harness.registry.get(m.id)?.toolSettings).toEqual({ 'tool:drive_work': { folders: { invoices: 'read' } } });
    const refused = await editMission(ctx, { mission: m.id, changes: { tools: [{ use: 'tool:drive_work', folders: { reports: 'write' } }] } } as never);
    expect(refused.isError).toBe(true);
    // A new mission in the mapping form.
    const made = await createMission(ctx, { manifest: { name: 'reader', description: 'Reads reports', triggers: [{ use: 'trigger:chat' }], tools: [{ use: 'tool:drive_work', folders: { reports: 'read' } }], context: { instructions: 'x' }, gates: [GET_FILE] } } as never);
    expect(made.isError).toBeUndefined();
    expect(r.harness.registry.getByName('reader')?.toolSettings).toEqual({ 'tool:drive_work': { folders: { reports: 'read' } } });
  });
});

const SETTINGS = [COMMON_JS, SETTINGS_JS, SETTINGS_MISSIONS_JS, SETTINGS_MEMORY_JS, SETTINGS_TOOLS_JS, SETTINGS_MCP_JS, SETTINGS_GOOGLE_JS, SETTINGS_RECORDS_JS, SETTINGS_START_JS];
const settingsPage = (r: PagesRig, path: string) => runPageScript(r, SETTINGS, { location: { assign: () => undefined, href: '', pathname: path } });

describe('the Settings page script for Google Drive (§A.6)', () => {
  it('draws the folder list in Edit, the folders on the Overview, and the Folders block in both Access tabs', async () => {
    const r = await rig();
    await connect(r);
    await withFolders(r);
    const m = mission(r, 'filer', ['tool:drive_work'], [GET_FILE]);
    await post(r, `/api/settings/missions/${m.id}/folders`, { toolId: 'tool:drive_work', folders: { invoices: 'write' } });
    const edit = await settingsPage(r, '/settings/library/integrations/google/work/edit');
    await edit.waitForText('Folders of Google Drive');
    expect(await infoText(edit, 'About Folders of Google Drive')).toContain('This limit is kept by the agent, not by Google.');
    expect(edit.byId('google-folder-link')).toBeDefined();
    expect(edit.byId('google-folder-level-0').value).toBe('write');
    expect(await infoText(edit, 'About Google Drive')).toContain('Turn on the Google Drive API in your Google Cloud project first.');
    const overview = await settingsPage(r, '/settings/library/integrations/google/work');
    await until(() => overview.text().includes('filer Read and write'), 'the folders on the Overview');
    const access = await settingsPage(r, '/settings/library/integrations/google/work/access');
    await access.waitForText('Google Drive: tool:drive_work');
    await until(() => access.find((n) => n.id === 'google-access-drive-0-folder-0') !== undefined, 'the Folders block');
    expect(await infoText(access, 'About Google Drive: tool:drive_work')).toContain('this limit is kept by this agent, on every call, not by Google');
    expect(access.byId('google-access-drive-0-folder-0')).toBeDefined();
    const tab = await settingsPage(r, `/settings/missions/${m.id}/access`);
    await tab.waitForText('tool:drive_work');
    await until(() => tab.byId('folder-tool-drive-work-invoices') !== undefined, 'the Folders block of the mission');
    expect(tab.byId('folder-tool-drive-work-invoices').value).toBe('write');
    // Reports is read only on the account: Read and write is not offered.
    const reports = tab.byId('folder-tool-drive-work-reports');
    expect(reports.all().filter((n) => n.tagName === 'OPTION').map((n) => n.value)).toEqual(['off', 'read']);
  });
});
