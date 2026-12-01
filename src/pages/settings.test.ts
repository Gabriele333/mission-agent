import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { serviceLogPaths } from '../service/index.js';
import { MODEL_API_KEY } from '../secrets/index.js';
import { copyExampleTool } from '../tools/own/test-helpers.js';
import { SYS_CHAT, SYS_GENERAL, type RunRow } from '../types.js';
import { MAX_SHARE_FILE_BYTES, MAX_SHARED_CONTENT_BYTES } from './mission-file.js';
import { changingAllows } from './settings-missions.js';
import { csvCell, localDay } from './settings-records.js';
import { descriptorOf, pagesRig, type PagesRig, type RigOptions } from './test-helpers.js';

/** The routes of the Settings page (chapter 5), against a real harness with fakes. */

let rigs: PagesRig[] = [];
afterEach(async () => {
  for (const r of rigs) await r.stop();
  rigs = [];
});

async function rig(options: RigOptions = { agentYaml: 'agent_name: Ada\nmodel_login: subscription\n' }): Promise<PagesRig> {
  const r = await pagesRig(options);
  rigs.push(r);
  await r.harness.settle();
  return r;
}

type Json = Record<string, any>;

async function post(r: PagesRig, path: string, body: unknown): Promise<{ status: number; data: Json }> {
  const res = await r.post(path, body);
  return { status: res.status, data: await r.json<Json>(res) };
}

async function get(r: PagesRig, path: string): Promise<{ status: number; data: Json }> {
  const res = await r.get(path);
  return { status: res.status, data: await r.json<Json>(res) };
}

const FORM = {
  name: 'daily-brief',
  description: 'Writes a short brief every morning',
  instructions: 'Write the brief.',
  triggers: [{ use: 'trigger:chat' }, { use: 'trigger:cron', at: '0 7 * * *' }],
  tools: ['tool:web_search'],
  gates: [],
  signals: [],
  model: null,
  effort: null,
};

async function created(r: PagesRig, form: Json = FORM): Promise<Json> {
  const res = await post(r, '/api/settings/missions', { manifest: form });
  expect(res.status, JSON.stringify(res.data)).toBe(200);
  return res.data.mission;
}

/** Posts a shared file as the body, as the page does: a zip file as its bytes, the older form as JSON. */
async function sendFile(r: PagesRig, path: string, file: string | Buffer): Promise<{ status: number; data: Json }> {
  const type = typeof file === 'string' ? 'application/json' : 'application/zip';
  const res = await fetch(`${r.base}${path}`, { method: 'POST', headers: { authorization: `Bearer ${r.token}`, 'content-type': type }, body: typeof file === 'string' ? file : new Uint8Array(file) });
  return { status: res.status, data: await r.json<Json>(res) };
}

function actions(r: PagesRig): string[] {
  return r.harness.store.listChanges({ limit: 1000 }).map((c) => `${c.source} ${c.section} ${c.action}`).reverse();
}

describe('the Missions section (§5.2)', () => {
  it('lists the missions with the system missions, and which of these can be edited', async () => {
    const r = await rig();
    const { data } = await get(r, '/api/settings/missions');
    const sys = Object.fromEntries((data.missions as Json[]).map((m) => [m.id, m.editable]));
    expect(sys).toEqual({ [SYS_CHAT]: false, [SYS_GENERAL]: true, 'sys-mission-admin': false });
    expect(data.limits).toEqual({ fileBytes: 90 * 1024 * 1024, zipBytes: 70 * 1024 * 1024, contentBytes: 64 * 1024 * 1024, files: 2000 });
    expect(data.library.missions.length).toBeGreaterThan(0);
  });

  it('creates a mission from the form with no tools, and does not follow tools or gates that a form sends', async () => {
    const r = await rig();
    const m = await created(r);
    expect(m).toMatchObject({ name: 'daily-brief', status: 'active', version: 1, system: false, timers: ['0 7 * * *'] });
    const made = r.harness.registry.get(m.id);
    expect(made?.context.instructions).toBe('Write the brief.');
    // FORM still names tool:web_search: the form has no tools, so a new mission starts with none.
    expect(made).toMatchObject({ format: 2, tools: [], gates: [] });

    const allow = { ...FORM, name: 'shell-runner', tools: ['tool:shell'], gates: [{ use: 'gate:allow', for: 'action:shell.run' }] };
    const plain = await post(r, '/api/settings/missions', { manifest: allow });
    expect(plain.status).toBe(200);
    expect(r.harness.registry.getByName('shell-runner')).toMatchObject({ tools: [], gates: [] });
    expect(r.harness.store.listChanges({ limit: 1 })[0]?.summary).toBe('Created the mission shell-runner. It has no tools yet.');

    const bad = await post(r, '/api/settings/missions', { manifest: { ...FORM, name: 'Bad Name' } });
    expect(bad.status).toBe(400);
    expect(bad.data.problems.join(' ')).toContain('name');
  });

  it('edits by form and as text, raises the version, and keeps the version when nothing changed', async () => {
    const r = await rig();
    const m = await created(r);
    const edited = await post(r, `/api/settings/missions/${m.id}/edit`, { manifest: { ...FORM, description: 'A new line' } });
    expect(edited.data.mission).toMatchObject({ version: 2, description: 'A new line' });
    const same = await post(r, `/api/settings/missions/${m.id}/edit`, { manifest: { ...FORM, description: 'A new line' } });
    expect(same.data).toMatchObject({ ok: true, unchanged: true });

    const one = await get(r, `/api/settings/missions/${m.id}`);
    const text = (one.data.text as string).replace('A new line', 'Edited as text');
    const saved = await post(r, `/api/settings/missions/${m.id}/text`, { text });
    expect(saved.status).toBe(200);
    expect(saved.data.mission).toMatchObject({ version: 3, description: 'Edited as text' });
    expect(readFileSync(join(r.root, 'missions', m.name, 'manifest.yaml'), 'utf8')).toContain('version: 3');

    const invalid = await post(r, `/api/settings/missions/${m.id}/text`, { text: text.replace(/^description: .*$/m, 'description: 42') });
    expect(invalid.status).toBe(400);
    expect(invalid.data.problems.length).toBeGreaterThan(0);
    const otherId = await post(r, `/api/settings/missions/${m.id}/text`, { text: text.replace(m.id, 'm_zzzzzzzzzzzy') });
    expect(otherId.status).toBe(400);
    // Edit as text asks first only for a gate:allow of an operation that changes something.
    const shell = text.replace('tools: []', 'tools:\n  - tool:shell').replace('gates: []', 'gates:\n  - use: gate:allow\n    for: action:shell.run');
    const asked = await post(r, `/api/settings/missions/${m.id}/text`, { text: shell });
    expect(asked.status).toBe(409);
    expect(asked.data).toMatchObject({ needsConfirm: true, allows: ['action:shell.run'] });
    const reads = text.replace('tools: []', 'tools:\n  - tool:web_search').replace('gates: []', 'gates:\n  - use: gate:allow\n    for: action:web.search');
    const readSaved = await post(r, `/api/settings/missions/${m.id}/text`, { text: reads });
    expect(readSaved.status, JSON.stringify(readSaved.data)).toBe(200);
    expect(r.harness.registry.get(m.id)).toMatchObject({ tools: ['tool:web_search'], gates: [{ use: 'gate:allow', for: 'action:web.search' }] });
    expect(actions(r)).toEqual(['settings missions create', 'settings missions edit', 'settings missions edit-text', 'settings missions edit-text']);
  });

  it('names a gate:allow of a changing operation only, and converts a legacy text first', () => {
    const ops = (id: string) =>
      ({ 'tool:web_search': [{ action: 'action:web.search', effect: 'read' as const }], 'tool:shell': [{ action: 'action:shell.run', effect: 'change' as const }] })[id];
    const base = { id: 'm_abcdefghjkmn', name: 'x', description: 'x', version: 1, status: 'active' as const, triggers: [], context: { instructions: 'x' }, signals: [] };
    const before = { ...base, format: 2 as const, tools: [], gates: [] };
    // A legacy text gets gate:allow for its reading operations from the old default. That is no change of the user.
    expect(changingAllows(before, { ...base, tools: ['tool:web_search'], gates: [] }, ops)).toEqual([]);
    expect(changingAllows(before, { ...base, tools: ['tool:shell'], gates: [{ use: 'gate:allow', for: 'action:shell.run' }] }, ops)).toEqual(['action:shell.run']);
    // An action that no listed tool declares counts as changing.
    expect(changingAllows(before, { ...before, gates: [{ use: 'gate:allow', for: 'action:other.do' }] }, ops)).toEqual(['action:other.do']);
    const had = { ...before, tools: ['tool:shell'], gates: [{ use: 'gate:allow' as const, for: 'action:shell.run' }] };
    expect(changingAllows(had, had, ops)).toEqual([]);
  });

  it('keeps the tools and the gates of the manifest when the Edit form is saved, since the form sends neither', async () => {
    const r = await rig();
    const m = await created(r);
    const given = await post(r, `/api/settings/missions/${m.id}/access`, { toolId: 'tool:web_search', shortcut: 'reads' });
    expect(given.status, JSON.stringify(given.data)).toBe(200);
    const { tools: _t, gates: _g, ...form } = FORM;
    const edited = await post(r, `/api/settings/missions/${m.id}/edit`, { manifest: { ...form, description: 'Without tools in the form' } });
    expect(edited.status).toBe(200);
    expect(r.harness.registry.get(m.id)).toMatchObject({ description: 'Without tools in the form', tools: ['tool:web_search'], gates: [{ use: 'gate:allow', for: 'action:web.search' }] });
    // An old page that still sends tools and gates changes neither.
    await post(r, `/api/settings/missions/${m.id}/edit`, { manifest: { ...FORM, description: 'Old page', tools: [], gates: [] } });
    expect(r.harness.registry.get(m.id)).toMatchObject({ description: 'Old page', tools: ['tool:web_search'], gates: [{ use: 'gate:allow', for: 'action:web.search' }] });
  });

  it('edits the general agent, whose manifest is a file, and refuses the missions whose manifest is code', async () => {
    const r = await rig();
    const general = await get(r, `/api/settings/missions/${SYS_GENERAL}`);
    const text = (general.data.text as string).replace(/^description: .*$/m, 'description: My general agent');
    const saved = await post(r, `/api/settings/missions/${SYS_GENERAL}/text`, { text });
    expect(saved.status, JSON.stringify(saved.data)).toBe(200);
    expect(r.harness.registry.get(SYS_GENERAL)?.description).toBe('My general agent');
    const chat = await post(r, `/api/settings/missions/${SYS_CHAT}/edit`, { manifest: FORM });
    expect(chat.status).toBe(409);
    for (const [path, body] of [
      ['status', { status: 'archived' }],
      ['remove', { name: SYS_GENERAL }],
      ['share', {}],
      ['transfer', { saved: true, name: SYS_GENERAL }],
    ] as const) {
      const res = await post(r, `/api/settings/missions/${SYS_GENERAL}/${path}`, body);
      expect(res.status, path).toBe(409);
    }
    expect(r.harness.registry.get(SYS_GENERAL)?.status).toBe('active');
  });

  it('freezes, archives and restores, and an archived mission has no command and runs no timer', async () => {
    const r = await rig();
    const m = await created(r);
    const status = async (s: string) => (await post(r, `/api/settings/missions/${m.id}/status`, { status: s })).data.mission;
    expect((await status('frozen')).status).toBe('frozen');
    expect((await status('archived')).status).toBe('archived');
    const listed = (await get(r, '/api/settings/missions')).data.missions as Json[];
    expect(listed.find((x) => x.id === m.id)).toMatchObject({ status: 'archived', nextTimerRun: null });
    expect(readFileSync(join(r.root, 'missions', m.name, 'manifest.yaml'), 'utf8')).toContain('status: archived');
    expect((await status('active')).status).toBe('active');
    expect(actions(r)).toEqual(['settings missions create', 'settings missions freeze', 'settings missions archive', 'settings missions restore']);
    const wrong = await post(r, `/api/settings/missions/${m.id}/status`, { status: 'paused' });
    expect(wrong.status).toBe(400);
  });

  it('starts a new session, and says when there is no run to stop', async () => {
    const r = await rig();
    const m = await created(r);
    r.harness.store.setSession(m.id, 'sess-1');
    expect((await post(r, `/api/settings/missions/${m.id}/new-session`, {})).status).toBe(200);
    expect(r.harness.store.getSession(m.id)).toBeUndefined();
    expect((await post(r, `/api/settings/missions/${m.id}/stop`, {})).data).toEqual({ ok: true, stopped: false });
  });

  it('removes a mission only with its name typed, and keeps its logbook rows', async () => {
    const r = await rig();
    const m = await created(r);
    r.harness.store.insertRun(runRow({ missionId: m.id }));
    const wrong = await post(r, `/api/settings/missions/${m.id}/remove`, { name: 'daily' });
    expect(wrong.status).toBe(400);
    expect(existsSync(join(r.root, 'missions', m.name))).toBe(true);
    expect((await post(r, `/api/settings/missions/${m.id}/remove`, { name: 'daily-brief' })).status).toBe(200);
    expect(existsSync(join(r.root, 'missions', m.name))).toBe(false);
    expect(r.harness.store.listRuns({ missionId: m.id })).toHaveLength(1);
    expect((await get(r, `/api/settings/missions/${m.id}`)).status).toBe(404);
  });

  it('shares a mission with memory and data, and adds it again under another name with a new id', async () => {
    const r = await rig();
    const m = await created(r);
    expect((await post(r, `/api/settings/missions/${m.id}/access`, { toolId: 'tool:shell', changes: [{ action: 'action:shell.run', state: 'ask' }] })).status).toBe(200);
    expect((await post(r, `/api/settings/missions/${m.id}/access`, { toolId: 'tool:web_search', shortcut: 'reads' })).status).toBe(200);
    const dir = join(r.root, 'missions', m.name);
    writeFileSync(join(dir, 'memory', 'MEMORY.md'), '- [a](a.md) one\n');
    writeFileSync(join(dir, 'memory', 'a.md'), 'remember this\n');
    mkdirSync(join(dir, 'data'), { recursive: true });
    writeFileSync(join(dir, 'data', 'list.csv'), 'a,b\n');

    // The answer is the shared file itself. The headers name it and count its files.
    const shared = await r.post(`/api/settings/missions/${m.id}/share`, { memory: true, data: true });
    expect(shared.status).toBe(200);
    expect(shared.headers.get('content-type')).toBe('application/zip');
    expect(shared.headers.get('x-mission-file-name')).toBe('daily-brief.mission.zip');
    expect(shared.headers.get('x-mission-files')).toBe('4');
    const file = Buffer.from(await shared.arrayBuffer());
    expect(Number(shared.headers.get('content-length'))).toBe(file.length);
    expect(descriptorOf(file)).toMatchObject({ format: 'mission-agent.mission', format_version: 5 });

    // The page sends the file as the body, and the name in the address.
    const preview = await sendFile(r, '/api/settings/missions/import/preview', file);
    expect(preview.data.preview).toMatchObject({ idTaken: true, nameTaken: true, name: 'daily-brief', formatVersion: 5 });
    expect(preview.data.preview.access).toMatchObject({
      legacy: false,
      problems: [],
      tools: [
        { id: 'tool:shell', kind: 'builtin', source: 'here', known: true, operations: [{ action: 'action:shell.run', effect: 'change', inFile: 'ask', whenTicked: 'ask' }] },
        { id: 'tool:web_search', kind: 'builtin', source: 'here', known: true, operations: [{ action: 'action:web.search', effect: 'read', inFile: 'allowed', whenTicked: 'allowed' }] },
      ],
    });
    const taken = await sendFile(r, '/api/settings/missions/import', file);
    expect(taken.status).toBe(409);
    expect(taken.data.nameTaken).toBe(true);

    // Without a tick, the copy arrives with every operation off.
    const added = await sendFile(r, '/api/settings/missions/import?name=daily-copy', file);
    expect(added.status, JSON.stringify(added.data)).toBe(200);
    expect(added.data).toMatchObject({ newId: true, access: [], accessGiven: [] });
    expect(added.data).not.toHaveProperty('removedAllows');
    const copy = r.harness.registry.get(added.data.mission.id);
    expect(copy).toMatchObject({ name: 'daily-copy', version: 1, status: 'active', format: 2, tools: [], gates: [] });
    const copyDir = join(r.root, 'missions', added.data.mission.name);
    expect(readFileSync(join(copyDir, 'memory', 'a.md'), 'utf8')).toBe('remember this\n');
    expect(readFileSync(join(copyDir, 'memory', 'MEMORY.md'), 'utf8')).toBe('- [a](a.md) one\n');
    expect(readFileSync(join(copyDir, 'data', 'list.csv'), 'utf8')).toBe('a,b\n');
    // The stage folder of the import is gone.
    expect(readdir(join(r.root, 'state')).filter((n) => n.startsWith('import-'))).toEqual([]);
    expect(r.harness.store.listChanges({ limit: 1 })[0]?.summary).toContain('It was given no access: every operation is off.');

    // A tick per tool gives the access of the file to that tool only.
    const ticked = await sendFile(r, '/api/settings/missions/import?name=daily-web&access=tool:web_search', file);
    expect(ticked.status, JSON.stringify(ticked.data)).toBe(200);
    expect(ticked.data).toMatchObject({ access: ['tool:web_search: action:web.search Allowed'], accessGiven: ['tool:web_search'] });
    expect(r.harness.registry.get(ticked.data.mission.id)).toMatchObject({ tools: ['tool:web_search'], gates: [{ use: 'gate:allow', for: 'action:web.search' }] });
    expect(r.harness.store.listChanges({ limit: 1 })[0]?.summary).toContain('Access given: tool:web_search: action:web.search Allowed.');
    const notListed = await sendFile(r, '/api/settings/missions/import?name=daily-x&access=tool:web_fetch', file);
    expect(notListed.status).toBe(400);
    expect(notListed.data.error).toBe('The mission in the file does not list tool:web_fetch, so it cannot be given access to it.');
  });

  it('refuses a shared file over the limit, with a bad path, or that is not a shared file', async () => {
    const r = await rig();
    // The body of an import may be as large as the largest shared file, and no larger.
    const routes = Object.fromEntries(r.pages.routes.map((x) => [`${x.method} ${x.path}`, x.maxBodyBytes]));
    expect(routes['POST /api/settings/missions/import']).toBe(MAX_SHARE_FILE_BYTES);
    expect(routes['POST /api/settings/missions/import/preview']).toBe(MAX_SHARE_FILE_BYTES);
    // A file that states more content than the limit is refused before anything is decoded.
    const over = JSON.stringify({
      format: 'mission-agent.mission',
      format_version: 1,
      mission: { id: 'm_abcdefghjkmn', name: 'x', description: 'x' },
      contains: { manifest: true, skills: true, memory: false, data: true },
      files: [{ path: 'data/big.bin', size: MAX_SHARED_CONTENT_BYTES + 1, sha256: '', content_base64: '' }],
    });
    const big = await sendFile(r, '/api/settings/missions/import/preview', over);
    expect(big.status).toBe(400);
    expect(big.data.error).toBe('The files in it add up to 67108865 bytes, more than the limit of 67108864 bytes (64.0 MB) for a shared mission.');
    const bad = JSON.stringify({
      format: 'mission-agent.mission',
      format_version: 1,
      mission: { id: 'm_abcdefghjkmn', name: 'x', description: 'x' },
      contains: { manifest: true, skills: true, memory: false, data: false },
      files: [{ path: '../../state/agent.db', size: 0, sha256: '', content_base64: '' }],
    });
    const badPath = await sendFile(r, '/api/settings/missions/import', bad);
    expect(badPath.status).toBe(400);
    expect(badPath.data.error).toMatch(/path/);
    expect((await sendFile(r, '/api/settings/missions/import', '{}')).status).toBe(400);
    expect((await sendFile(r, '/api/settings/missions/import', '[1]')).status).toBe(400);
    expect(r.harness.store.listChanges({ limit: 10 })).toEqual([]);
  });

  it('answers 413 with the limit in MB to an import body one byte over 90 MB', async () => {
    const r = await rig();
    // The body is streamed from one buffer of 1 MB, so the test holds no copy of it.
    const chunk = Buffer.alloc(1024 * 1024, 0x20);
    const answer = await new Promise<{ status: number; text: string }>((resolve, reject) => {
      const req = request(`${r.base}/api/settings/missions/import/preview`, {
        method: 'POST',
        headers: { authorization: `Bearer ${r.token}`, 'content-type': 'application/json', 'content-length': MAX_SHARE_FILE_BYTES + 1 },
      });
      req.on('response', (res) => {
        let text = '';
        res.setEncoding('utf8');
        res.on('data', (d: string) => (text += d));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, text }));
      });
      req.on('error', reject);
      for (let i = 0; i < MAX_SHARE_FILE_BYTES / chunk.length; i++) req.write(chunk);
      req.end(Buffer.from('x'));
    });
    expect(answer).toEqual({ status: 413, text: 'The body is larger than 94371840 bytes (90.0 MB), the limit of this address.' });
  }, 30_000);

  it('transfers a mission in two steps: the download first, then the removal', async () => {
    const r = await rig();
    const m = await created(r);
    const early = await post(r, `/api/settings/missions/${m.id}/transfer`, { saved: true, name: 'daily-brief' });
    expect(early.status).toBe(409);
    // A plain share is not step 1 of a transfer. The answer of a share is the zip file itself.
    expect((await r.post(`/api/settings/missions/${m.id}/share`, { memory: false, data: false })).status).toBe(200);
    expect((await post(r, `/api/settings/missions/${m.id}/transfer`, { saved: true, name: 'daily-brief' })).status).toBe(409);
    expect((await r.post(`/api/settings/missions/${m.id}/share`, { memory: false, data: false, transfer: true })).status).toBe(200);
    expect((await post(r, `/api/settings/missions/${m.id}/transfer`, { saved: false, name: 'daily-brief' })).status).toBe(400);
    expect((await post(r, `/api/settings/missions/${m.id}/transfer`, { saved: true, name: 'daily-brief' })).status).toBe(200);
    expect(r.harness.registry.get(m.id)).toBeUndefined();
    expect(actions(r)).toEqual(['settings missions create', 'settings missions share', 'settings missions transfer-download', 'settings missions transfer']);
  });
});

function readdir(dir: string): string[] {
  return existsSync(dir) ? readdirSync(dir) : [];
}

function runRow(fields: Partial<RunRow>): RunRow {
  const now = new Date().toISOString();
  return {
    missionId: SYS_GENERAL,
    manifestVersion: 1,
    startedAt: now,
    endedAt: now,
    input: 'hello',
    toolsCalled: [],
    inputTokens: 10,
    outputTokens: 20,
    costUsd: 0.01,
    status: 'success',
    finalText: 'done',
    ...fields,
  };
}

describe('the Access tab of a mission (§5.2)', () => {
  /** A rig with the example own tool word_count, which reads with action:text.count and changes with action:text.save_count. */
  const withWordCount = (): Promise<PagesRig> =>
    rig({
      agentYaml: 'agent_name: Ada\nmodel_login: subscription\n',
      before: (root) => {
        mkdirSync(join(root, 'library', 'tools'), { recursive: true });
        copyExampleTool(join(root, 'library', 'tools'));
      },
    });

  const access = (r: PagesRig, id: string, body: Json) => post(r, `/api/settings/missions/${id}/access`, body);
  const toolOf = (data: Json, id: string): Json => (data.access.tools as Json[]).find((t) => t.id === id)!;
  const statesOf = (data: Json, id: string): Record<string, string> => Object.fromEntries((toolOf(data, id).operations as Json[]).map((o) => [o.label, o.state]));

  it('lists the tools that the mission may be given, grouped by kind, with a link to the page of each, every operation off for a new mission', async () => {
    const r = await withWordCount();
    const m = await created(r);
    const { status, data } = await get(r, `/api/settings/missions/${m.id}/access`);
    expect(status).toBe(200);
    expect(data.access).toMatchObject({ locked: null, legacy: false, unknown: [] });
    const tools = data.access.tools as Json[];
    // The built-in tools come first, then the own tools. A tool reserved for another mission is not offered.
    expect(tools.map((t) => `${t.kind} ${t.id}`)).toEqual(['builtin tool:shell', 'builtin tool:web_fetch', 'builtin tool:web_search', 'own tool:word_count']);
    expect(toolOf(data, 'tool:word_count')).toMatchObject({
      link: '/settings/library/tools/word_count',
      listed: false,
      locked: null,
      operations: [
        { action: 'action:text.count', label: 'count', effect: 'read', alwaysAsks: false, state: 'off', note: null, denied: false },
        { action: 'action:text.save_count', label: 'save_count', effect: 'change', alwaysAsks: false, state: 'off', note: null, denied: false },
      ],
    });
    expect(toolOf(data, 'tool:shell')).toMatchObject({ link: '/settings/library/tools/shell', operations: [{ effect: 'change', alwaysAsks: true, state: 'off' }] });
    expect((await get(r, '/api/settings/missions/m_zzzzzzzzzzzy/access')).status).toBe(404);
  });

  it('adds the tool with the first operation switched on, edits the note of an ask gate, and removes the tool with the last one switched off', async () => {
    const r = await withWordCount();
    const m = await created(r);
    const on = await access(r, m.id, { toolId: 'tool:word_count', changes: [{ action: 'action:text.save_count', state: 'ask' }] });
    expect(on.status, JSON.stringify(on.data)).toBe(200);
    expect(on.data).toMatchObject({ unchanged: false, added: true, removed: false, changes: ['save_count: Off to Ask'] });
    expect(statesOf(on.data, 'tool:word_count')).toEqual({ count: 'off', save_count: 'ask' });
    expect(r.harness.registry.get(m.id)).toMatchObject({ version: 2, tools: ['tool:word_count'], gates: [{ use: 'gate:require_approval', for: 'action:text.save_count' }] });
    const row = r.harness.store.listChanges({ limit: 1 })[0];
    expect(row).toMatchObject({ source: 'settings', section: 'missions', action: 'access', target: m.id });
    expect(row?.summary).toBe('Changed the access of daily-brief to tool:word_count: save_count: Off to Ask. Added tool:word_count to its tools. Now version 2.');

    const noted = await access(r, m.id, { toolId: 'tool:word_count', changes: [{ action: 'action:text.save_count', state: 'ask', note: 'Show me the count first.' }] });
    expect(noted.data.changes).toEqual(['save_count: the note is now "Show me the count first."']);
    expect(toolOf(noted.data, 'tool:word_count').operations[1]).toMatchObject({ state: 'ask', note: 'Show me the count first.' });
    expect(r.harness.registry.get(m.id)?.gates).toEqual([{ use: 'gate:require_approval', for: 'action:text.save_count', note: 'Show me the count first.' }]);
    // A change without a note keeps the note.
    await access(r, m.id, { toolId: 'tool:word_count', changes: [{ action: 'action:text.count', state: 'allowed' }] });
    expect(r.harness.registry.get(m.id)?.gates).toEqual([
      { use: 'gate:require_approval', for: 'action:text.save_count', note: 'Show me the count first.' },
      { use: 'gate:allow', for: 'action:text.count' },
    ]);
    const same = await access(r, m.id, { toolId: 'tool:word_count', changes: [{ action: 'action:text.count', state: 'allowed' }] });
    expect(same.data).toMatchObject({ unchanged: true, changes: [] });

    await access(r, m.id, { toolId: 'tool:word_count', changes: [{ action: 'action:text.count', state: 'off' }] });
    expect(r.harness.registry.get(m.id)?.tools).toEqual(['tool:word_count']);
    const off = await access(r, m.id, { toolId: 'tool:word_count', changes: [{ action: 'action:text.save_count', state: 'off' }] });
    expect(off.data).toMatchObject({ removed: true, added: false, changes: ['save_count: Ask to Off'] });
    expect(toolOf(off.data, 'tool:word_count').listed).toBe(false);
    expect(r.harness.registry.get(m.id)).toMatchObject({ tools: [], gates: [] });
    expect(r.harness.store.listChanges({ limit: 1 })[0]?.summary).toContain('Removed tool:word_count from its tools, because every operation is off.');
  });

  it('asks first before Allowed for an operation that changes something, and sets a command that is Allowed to Ask', async () => {
    const r = await withWordCount();
    const m = await created(r);
    const asked = await access(r, m.id, { toolId: 'tool:word_count', changes: [{ action: 'action:text.save_count', state: 'allowed' }] });
    expect(asked.status).toBe(409);
    expect(asked.data).toMatchObject({ needsConfirm: true, allows: ['action:text.save_count'] });
    expect(r.harness.registry.get(m.id)?.tools).toEqual([]);
    const confirmed = await access(r, m.id, { toolId: 'tool:word_count', changes: [{ action: 'action:text.save_count', state: 'allowed' }], confirmAllow: true });
    expect(confirmed.status).toBe(200);
    expect(r.harness.registry.get(m.id)?.gates).toEqual([{ use: 'gate:allow', for: 'action:text.save_count' }]);
    // An operation that only reads is set to Allowed with no question.
    expect((await access(r, m.id, { toolId: 'tool:word_count', changes: [{ action: 'action:text.count', state: 'allowed' }] })).status).toBe(200);
    // A shell command always asks when it is on, so Allowed becomes Ask, and there is nothing to confirm.
    const shell = await access(r, m.id, { toolId: 'tool:shell', changes: [{ action: 'action:shell.run', state: 'allowed' }] });
    expect(shell.status, JSON.stringify(shell.data)).toBe(200);
    expect(statesOf(shell.data, 'tool:shell')).toEqual({ run: 'ask' });
    expect(r.harness.registry.get(m.id)?.gates).toContainEqual({ use: 'gate:require_approval', for: 'action:shell.run' });
  });

  it('applies the three shortcuts of a tool', async () => {
    const r = await withWordCount();
    const m = await created(r);
    const reads = await access(r, m.id, { toolId: 'tool:word_count', shortcut: 'reads' });
    expect(statesOf(reads.data, 'tool:word_count')).toEqual({ count: 'allowed', save_count: 'off' });
    const ask = await access(r, m.id, { toolId: 'tool:word_count', shortcut: 'changes-ask' });
    expect(ask.status, JSON.stringify(ask.data)).toBe(200);
    expect(statesOf(ask.data, 'tool:word_count')).toEqual({ count: 'allowed', save_count: 'ask' });
    expect(r.harness.registry.get(m.id)).toMatchObject({ tools: ['tool:word_count'] });
    const off = await access(r, m.id, { toolId: 'tool:word_count', shortcut: 'off' });
    expect(statesOf(off.data, 'tool:word_count')).toEqual({ count: 'off', save_count: 'off' });
    expect(r.harness.registry.get(m.id)).toMatchObject({ tools: [], gates: [] });
    const bad = await access(r, m.id, { toolId: 'tool:word_count', shortcut: 'all' });
    expect(bad.status).toBe(400);
    expect(bad.data.error).toBe('The shortcut must be one of reads, changes-ask, off.');
    expect((await access(r, m.id, { toolId: 'tool:word_count', changes: [{ action: 'action:other.do', state: 'ask' }] })).status).toBe(400);
    expect((await access(r, m.id, { toolId: 'tool:word_count', changes: [{ action: 'action:text.count', state: 'on' }] })).status).toBe(400);
    expect((await access(r, m.id, { toolId: 'tool:not_here', shortcut: 'off' })).status).toBe(404);
    expect((await access(r, m.id, { toolId: 'tool:mission_registry', shortcut: 'reads' })).status).toBe(404);
  });

  it('shows a system mission whose manifest is code and changes nothing of it, and changes the general agent', async () => {
    const r = await rig();
    const chat = await get(r, `/api/settings/missions/${SYS_CHAT}/access`);
    expect(chat.status).toBe(200);
    expect(chat.data.access.locked).toBe('This system mission is part of the program. The page shows its access and changes nothing of it.');
    expect(toolOf(chat.data, 'tool:web_search').locked).toBe('Its manifest is part of the program.');
    const refused = await access(r, SYS_CHAT, { toolId: 'tool:web_search', shortcut: 'reads' });
    expect(refused.status).toBe(409);
    expect(refused.data.error).toBe('chat: Its manifest is part of the program. Its access cannot be changed here.');

    const general = await get(r, `/api/settings/missions/${SYS_GENERAL}/access`);
    expect(general.data.access.locked).toBeNull();
    expect(statesOf(general.data, 'tool:web_fetch')).toEqual({ fetch: 'allowed' });
    const changed = await access(r, SYS_GENERAL, { toolId: 'tool:web_fetch', shortcut: 'off' });
    expect(changed.status, JSON.stringify(changed.data)).toBe(200);
    expect(r.harness.registry.get(SYS_GENERAL)?.tools).not.toContain('tool:web_fetch');
  });

  it('shows an operation with a gate:deny written by hand as Off, and switches it on', async () => {
    const r = await withWordCount();
    const m = await created(r);
    const text = (await get(r, `/api/settings/missions/${m.id}`)).data.text as string;
    const denied = text
      .replace('tools: []', 'tools:\n  - tool:word_count')
      .replace('gates: []', 'gates:\n  - use: gate:allow\n    for: action:text.count\n  - use: gate:deny\n    for: action:text.save_count\n    note: Not for this mission.');
    expect((await post(r, `/api/settings/missions/${m.id}/text`, { text: denied })).status).toBe(200);
    const shown = await get(r, `/api/settings/missions/${m.id}/access`);
    expect(toolOf(shown.data, 'tool:word_count')).toMatchObject({ listed: true, operations: [{ state: 'allowed', denied: false }, { state: 'off', denied: true }] });
    // Off keeps the gate:deny and its note while another operation of the tool is on.
    const off = await access(r, m.id, { toolId: 'tool:word_count', changes: [{ action: 'action:text.save_count', state: 'off' }] });
    expect(off.data.unchanged).toBe(true);
    expect(r.harness.registry.get(m.id)?.gates).toContainEqual({ use: 'gate:deny', for: 'action:text.save_count', note: 'Not for this mission.' });
    const on = await access(r, m.id, { toolId: 'tool:word_count', changes: [{ action: 'action:text.save_count', state: 'ask' }] });
    expect(toolOf(on.data, 'tool:word_count').operations[1]).toMatchObject({ state: 'ask', denied: false });
    expect(r.harness.registry.get(m.id)?.gates).toEqual([
      { use: 'gate:allow', for: 'action:text.count' },
      { use: 'gate:require_approval', for: 'action:text.save_count' },
    ]);
  });
});

describe('the Cost center (§5.6)', () => {
  it('adds up the runs and the scope checks by mission, model and day, and gives them as CSV', async () => {
    const r = await rig();
    const s = r.harness.store;
    const now = new Date();
    const at = (daysAgo: number) => new Date(now.getFullYear(), now.getMonth(), now.getDate() - daysAgo, 12).toISOString();
    s.insertRun(runRow({ startedAt: at(0), endedAt: at(0), costUsd: 0.5, model: 'claude-a', inputTokens: 100, outputTokens: 10 }));
    s.insertRun(runRow({ startedAt: at(1), endedAt: at(1), costUsd: 0.25, model: 'claude-b', status: 'failed', input: '=HYPERLINK("x")' }));
    // A row of an earlier version has no model.
    s.insertRun(runRow({ startedAt: at(2), endedAt: at(2), costUsd: 0.125 }));
    s.insertModelCall({ at: at(0), purpose: 'scope check', model: 'claude-c', inputTokens: 5, outputTokens: 1, costUsd: 0.0625, durationMs: 300, outcome: 'success' });

    const from = localDay(new Date(now.getFullYear(), now.getMonth(), now.getDate() - 2));
    const to = localDay(now);
    const { data } = await get(r, `/api/settings/cost?from=${from}&to=${to}`);
    expect(data.totals.today).toBeCloseTo(0.5625);
    expect(data.periodTotal).toBeCloseTo(0.9375);
    expect(data.runs).toBe(3);
    expect(data.byMission).toEqual([expect.objectContaining({ id: SYS_GENERAL, runs: 3, costUsd: 0.875 })]);
    expect(Object.fromEntries((data.byModel as Json[]).map((x) => [x.model, x.costUsd]))).toEqual({
      'claude-a': 0.5,
      'claude-b': 0.25,
      'model not recorded': 0.125,
      'claude-c': 0.0625,
    });
    expect(data.byDay.map((d: Json) => d.costUsd)).toEqual([0.125, 0.25, 0.5625]);
    expect(data.scopeChecks).toMatchObject({ calls: 1, costUsd: 0.0625 });
    expect(data.topRuns[0]).toMatchObject({ costUsd: 0.5, model: 'claude-a' });
    expect(data.oldRows).toBe(1);
    expect(data.modelLogin).toBe('subscription');

    const csv = await get(r, `/api/settings/cost/export?from=${from}&to=${to}`);
    expect(csv.data.rows).toBe(3);
    expect(csv.data.fileName).toBe(`runs-${from}-to-${to}.csv`);
    expect(csv.data.csv.split('\r\n')[0]).toBe('run_id,mission_id,mission_name,manifest_version,started_at,ended_at,status,model,trigger,input_tokens,output_tokens,cost_usd');
    expect(csvCell('=SUM(A1)')).toBe("'=SUM(A1)");
    expect(csvCell('a,"b"')).toBe('"a,""b"""');

    expect((await get(r, '/api/settings/cost?from=2026-02-30&to=x')).status).toBe(400);
    expect((await get(r, '/api/settings/cost?from=2024-01-01&to=2026-01-01')).status).toBe(400);
  });

  it('counts the scope checks in the cost per day limit', async () => {
    const r = await rig();
    r.harness.store.insertModelCall({ at: new Date().toISOString(), purpose: 'scope check', model: 'm', inputTokens: 1, outputTokens: 1, costUsd: 2, durationMs: 1, outcome: 'success' });
    expect(r.harness.store.costSince(new Date(Date.now() - 60_000).toISOString())).toBe(2);
    expect(r.harness.store.costSince(new Date(Date.now() - 60_000).toISOString(), SYS_GENERAL)).toBe(0);
  });
});

describe('the Audit section (§5.7)', () => {
  it('filters the runs, shows one with its timing, and lists the approvals and the record of changes', async () => {
    const r = await rig();
    const s = r.harness.store;
    s.insertRun(runRow({ input: 'first', status: 'success', readyMs: 100, firstOutputMs: 400, resultMs: 900 }));
    const failed = s.insertRun(runRow({ input: 'second one', status: 'failed', error: 'boom' }));
    const all = await get(r, '/api/settings/audit/runs');
    expect(all.data.runs).toHaveLength(2);
    const onlyFailed = await get(r, '/api/settings/audit/runs?status=failed');
    expect(onlyFailed.data.runs.map((x: Json) => x.input)).toEqual(['second one']);
    const text = await get(r, '/api/settings/audit/runs?text=first');
    expect(text.data.runs).toHaveLength(1);
    const like = await get(r, '/api/settings/audit/runs?text=%25');
    expect(like.data.runs).toHaveLength(0);
    expect((await get(r, '/api/settings/audit/runs?status=nope')).status).toBe(400);
    const limited = await get(r, '/api/settings/audit/runs?limit=1');
    expect(limited.data).toMatchObject({ more: true });

    const one = await get(r, `/api/settings/audit/runs/${failed}`);
    expect(one.data.run).toMatchObject({ status: 'failed', error: 'boom', finalText: 'done' });
    const timed = await get(r, `/api/settings/audit/runs/${all.data.runs[1].id}`);
    expect(timed.data.run.timing).toEqual({ readyMs: 100, firstOutputMs: 400, resultMs: 900, answerMs: null });
    expect((await get(r, '/api/settings/audit/runs/999')).status).toBe(404);

    s.logApproval({ id: 'a1', missionId: SYS_GENERAL, action: 'action:shell.run', createdAt: new Date().toISOString(), endedAt: new Date().toISOString(), answer: 'rejected', reason: 'no' });
    const approvals = await get(r, '/api/settings/audit/approvals');
    expect(approvals.data.waiting).toEqual([]);
    expect(approvals.data.past).toEqual([expect.objectContaining({ id: 'a1', answer: 'rejected', reason: 'no', missionName: 'agent' })]);

    await post(r, '/api/setup/config', { values: { agent_name: 'Eve' } });
    const changes = await get(r, '/api/settings/audit/changes');
    expect(changes.data.changes[0]).toMatchObject({ source: 'settings', section: 'admin', action: 'configure', target: 'agent_name' });
    expect(changes.data.changes[0].summary).toContain('agent_name');
  });

  it('shows the last lines of the log, with secret values replaced', async () => {
    const r = await rig({ agentYaml: 'agent_name: Ada\nmodel_login: api_key\n', secrets: { [MODEL_API_KEY]: 'sk-ant-api03-log-test-secret-1234567890' } });
    const files = serviceLogPaths(r.root);
    mkdirSync(join(files.stderr, '..'), { recursive: true });
    writeFileSync(files.stderr, ['line one', 'the key is sk-ant-api03-log-test-secret-1234567890', ...Array.from({ length: 300 }, (_, i) => `l${i}`)].join('\n'));
    const { data } = await get(r, '/api/settings/audit/log');
    const err = (data.logs as Json[]).find((l) => l.file === files.stderr);
    expect(err?.lines).toHaveLength(200);
    expect(err?.lines.at(-1)).toBe('l299');
    expect(JSON.stringify(data)).not.toContain('sk-ant-api03-log-test-secret-1234567890');
    writeFileSync(files.stderr, 'the key is sk-ant-api03-log-test-secret-1234567890\n');
    const short = await get(r, '/api/settings/audit/log');
    expect(JSON.stringify(short.data)).not.toContain('sk-ant-api03-log-test-secret-1234567890');
    expect(JSON.stringify(short.data)).toContain('the key is');
  });

  it('reports the state, the answer times and failures by mission, and the recent errors', async () => {
    const r = await rig();
    const s = r.harness.store;
    s.insertRun(runRow({ answerMs: 1000, resultMs: 800 }));
    s.insertRun(runRow({ answerMs: 3000, resultMs: 2000 }));
    s.insertRun(runRow({ status: 'failed', error: 'boom' }));
    const { data } = await get(r, '/api/settings/audit/health');
    expect(data.state).toMatchObject({ paused: false, modelLogin: 'subscription' });
    expect(data.missions[0]).toMatchObject({ id: SYS_GENERAL, runs: 3, failed: 1, answers: 2, medianAnswerMs: 2000, slowestAnswerMs: 3000, medianResultMs: 1400 });
    expect(data.recentErrors.map((x: Json) => x.error)).toEqual(['boom']);
  });
});

describe('the Admin section (§5.8)', () => {
  it('pauses and resumes the agent as the commands do, and records both', async () => {
    const r = await rig();
    const paused = await post(r, '/api/settings/admin/pause', {});
    expect(paused.data.paused).toBe(true);
    expect(r.harness.status().paused).toBe(true);
    const resumed = await post(r, '/api/settings/admin/resume', {});
    expect(resumed.data).toMatchObject({ ok: true, paused: false });
    expect(actions(r)).toEqual(['settings admin pause', 'settings admin resume']);
  });

  it('saves keep_chat_process_ready, and records a credential by its id only', async () => {
    const r = await rig();
    const res = await post(r, '/api/setup/config', { values: { keep_chat_process_ready: false } });
    expect(res.status, JSON.stringify(res.data)).toBe(200);
    expect(r.harness.config()?.config.keepChatProcessReady).toBe(false);
    const value = 'sk-ant-api03-record-test-value-0987654321';
    expect((await post(r, '/api/setup/secret', { id: MODEL_API_KEY, value })).status).toBe(200);
    expect(await r.secrets.get(MODEL_API_KEY)).toBe(value);
    expect((await post(r, '/api/setup/secret/delete', { id: MODEL_API_KEY })).status).toBe(200);
    expect(await r.secrets.has(MODEL_API_KEY)).toBe(false);
    const rows = r.harness.store.listChanges({ limit: 10 });
    expect(rows.map((c) => c.action).reverse()).toEqual(['configure', 'set-credential', 'delete-credential']);
    expect(JSON.stringify(rows)).not.toContain(value);
    expect(rows.find((c) => c.action === 'set-credential')?.target).toBe(MODEL_API_KEY);
  });
});
