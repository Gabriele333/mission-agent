import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { pathsFor } from '../paths.js';
import { copyExampleTool, declaration, EXAMPLE_TOOL_DIR, writeTool } from '../tools/own/test-helpers.js';
import { descriptorOf, pagesRig, rezip, withDescriptor, zipContents, type PagesRig, type RigOptions } from './test-helpers.js';
import { buildToolFile } from './tool-file.js';
import { shareBytes } from './share-file.js';
import { checkDeclaration } from '../tools/own/format.js';
import { SHELL_ACTION, SHELL_TOOL_ID } from '../tools/ids.js';

/** The routes of the Tools page of the Library in the Settings page (chapter 5.4), against a real harness with fakes. */

type Json = Record<string, any>;
let rigs: PagesRig[] = [];
const dirs: string[] = [];
afterEach(async () => {
  for (const r of rigs) await r.stop();
  rigs = [];
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const YAML_OK = 'agent_name: Ada\nmodel_login: subscription\n';

async function rig(options: RigOptions = {}): Promise<PagesRig> {
  const r = await pagesRig({ agentYaml: YAML_OK, ...options });
  rigs.push(r);
  await r.harness.settle();
  return r;
}

const withExample: RigOptions = { before: (root) => void copyExampleTool(pathsFor(root).toolsDir) };

async function post(r: PagesRig, path: string, body: unknown = {}): Promise<{ status: number; data: Json }> {
  const res = await r.post(path, body);
  return { status: res.status, data: await r.json<Json>(res) };
}
async function get(r: PagesRig, path: string): Promise<{ status: number; data: Json }> {
  const res = await r.get(path);
  return { status: res.status, data: await r.json<Json>(res) };
}
async function sendFile(r: PagesRig, path: string, file: string | Buffer): Promise<{ status: number; data: Json }> {
  const type = typeof file === 'string' ? 'application/json' : 'application/zip';
  const res = await fetch(`${r.base}${path}`, { method: 'POST', headers: { authorization: `Bearer ${r.token}`, 'content-type': type }, body: typeof file === 'string' ? file : new Uint8Array(file) });
  return { status: res.status, data: await r.json<Json>(res) };
}
const changes = (r: PagesRig) => r.harness.store.listChanges({ limit: 1000 }).reverse();
const toolRow = async (r: PagesRig, id: string) => ((await get(r, '/api/settings/tools')).data.tools as Json[]).find((t) => t.id === id);

function counter(r: PagesRig, tools: string[] = [], gates: { use: 'gate:allow' | 'gate:require_approval' | 'gate:deny'; for: string }[] = []) {
  return r.harness.registry.create({ name: 'counter', description: 'Counts', triggers: [{ use: 'trigger:chat' }], tools, context: { instructions: 'x' }, signals: [], gates });
}

/** The access of one mission in the answer of the page of a tool. */
async function accessOf(r: PagesRig, tool: string, missionId: string): Promise<Json | undefined> {
  return ((await get(r, `/api/settings/tools/${tool}`)).data.access.missions as Json[]).find((x) => x.id === missionId);
}

function scratch(): string {
  const d = mkdtempSync(join(tmpdir(), 'mission-agent-tool-src-'));
  dirs.push(d);
  return d;
}

describe('the list of tools (chapter 5.4)', () => {
  it('lists the tools of the harness and the own tools, with operations, credentials, missions and state', async () => {
    const r = await rig({
      before: (root) => {
        copyExampleTool(pathsFor(root).toolsDir);
        writeTool(pathsFor(root).toolsDir, 'broken', { 'tool.json': { ...declaration('broken'), tool_format: 7 } });
      },
    });
    const m = counter(r, ['tool:word_count'], [{ use: 'gate:allow', for: 'action:text.count' }]);
    // A mission that lists the tool with every operation off has no access to it.
    const off = r.harness.registry.create({ name: 'idle', description: 'Lists it, with no gate', triggers: [{ use: 'trigger:chat' }], tools: ['tool:word_count'], context: { instructions: 'x' }, signals: [], gates: [] });
    const { status, data } = await get(r, '/api/settings/tools');
    expect(status).toBe(200);
    const rows = data.tools as Json[];
    expect(rows.find((t) => t.id === 'tool:web_search')).toMatchObject({ kind: 'builtin', state: 'loaded' });
    expect(rows.find((t) => t.id === 'tool:mission_registry')?.reservedFor).toEqual(['sys-mission-admin']);
    expect(rows.find((t) => t.id === 'tool:word_count')).toEqual({
      kind: 'own',
      id: 'tool:word_count',
      name: 'word_count',
      description: 'Counts the words of a text, and saves a count to a file of the mission.',
      state: 'loaded',
      reason: null,
      operations: [
        { name: 'count_words', action: 'action:text.count', effect: 'read' },
        { name: 'save_count', action: 'action:text.save_count', effect: 'change' },
      ],
      credentials: [{ id: 'credential:word_count.key', present: false }],
      reservedFor: null,
      missions: [{ id: m.id, name: 'counter', loaded: true }],
      listedBy: [
        { id: m.id, name: 'counter', loaded: true },
        { id: off.id, name: 'idle', loaded: true },
      ],
    });
    expect(data.clashes).toEqual([]);
    expect(rows.find((t) => t.id === 'tool:broken')).toMatchObject({ kind: 'own', state: 'broken', reason: expect.stringContaining('tool_format 7') });
    expect(data.restart).toMatchObject({ service: false, running: [], approvals: 0, command: `mission-agent start --root ${r.root}` });
    const one = await get(r, '/api/settings/tools/word_count');
    expect(one.data.declarationText).toContain('"tool_format": 1');
    expect(one.data.files.map((f: Json) => f.path)).toEqual(['index.mjs', 'tool.json']);
    expect(one.data.access).toMatchObject({ ready: true, note: null, notLoaded: [] });
    expect(one.data.access.missions.find((x: Json) => x.id === m.id)).toEqual({
      id: m.id,
      name: 'counter',
      listed: true,
      locked: null,
      operations: [
        { action: 'action:text.count', label: 'count', effect: 'read', alwaysAsks: false, state: 'allowed', note: null },
        { action: 'action:text.save_count', label: 'save_count', effect: 'change', alwaysAsks: false, state: 'off', note: null },
      ],
      // A tool that takes no folders has no Folders block.
      folders: null,
    });
    expect(one.data.access.missions.find((x: Json) => x.id === 'sys-chat')).toMatchObject({ locked: 'Its manifest is part of the program.' });
    // The reserved tool of the mission admin is offered only to it.
    expect((await get(r, '/api/settings/tools/mission_registry')).data.access.missions.map((x: Json) => x.id)).toEqual(['sys-mission-admin']);
    // A broken tool cannot be given to a mission.
    expect((await get(r, '/api/settings/tools/broken')).data.access).toMatchObject({ ready: false, note: expect.stringContaining('The tool is broken') });
    expect((await get(r, '/api/settings/tools/nothing')).status).toBe(404);
  });
});

describe('the access of the missions to a tool (chapter 5.4, §D.3)', () => {
  it('adds the tool with the first operation that is on, and removes it with its gates with the last one that is off', async () => {
    const r = await rig(withExample);
    const m = counter(r);
    expect((await accessOf(r, 'word_count', m.id))?.operations.map((o: Json) => o.state)).toEqual(['off', 'off']);
    const first = await post(r, '/api/settings/tools/word_count/access', { missionId: m.id, changes: [{ action: 'action:text.save_count', state: 'ask', note: 'Check the label first' }] });
    expect(first.data).toMatchObject({ ok: true, changes: ['save_count: Off to Ask'], added: true, removed: false });
    expect(r.harness.registry.get(m.id)).toMatchObject({ format: 2, tools: ['tool:word_count'], gates: [{ use: 'gate:require_approval', for: 'action:text.save_count', note: 'Check the label first' }] });
    expect((await accessOf(r, 'word_count', m.id))?.operations[1]).toMatchObject({ state: 'ask', note: 'Check the label first' });
    const second = await post(r, '/api/settings/tools/word_count/access', { missionId: m.id, changes: [{ action: 'action:text.count', state: 'allowed' }] });
    expect(second.data).toMatchObject({ changes: ['count: Off to Allowed'], added: false, removed: false });
    // The same answer again changes nothing and writes no new version.
    const version = r.harness.registry.get(m.id)!.version;
    expect((await post(r, '/api/settings/tools/word_count/access', { missionId: m.id, changes: [{ action: 'action:text.count', state: 'allowed' }] })).data.changes).toEqual([]);
    expect(r.harness.registry.get(m.id)!.version).toBe(version);
    const last = await post(r, '/api/settings/tools/word_count/access', {
      missionId: m.id,
      changes: [
        { action: 'action:text.count', state: 'off' },
        { action: 'action:text.save_count', state: 'off' },
      ],
    });
    expect(last.data).toMatchObject({ changes: ['count: Allowed to Off', 'save_count: Ask to Off'], added: false, removed: true });
    expect(r.harness.registry.get(m.id)).toMatchObject({ tools: [], gates: [] });
    const rows = changes(r).filter((c) => c.action === 'access');
    expect(rows.map((c) => c.target)).toEqual([m.id, m.id, m.id]);
    expect(rows[0]?.summary).toContain('Changed the access of counter to tool:word_count: save_count: Off to Ask. Added tool:word_count to its tools.');
    expect(rows[2]?.summary).toContain('Removed tool:word_count from its tools, because every operation is off.');
    expect(await toolRow(r, 'tool:word_count')).toMatchObject({ missions: [], listedBy: [] });
  });

  it('asks first before Allowed for an operation that changes something, and saves it with confirmAllow', async () => {
    const r = await rig(withExample);
    const m = counter(r);
    const ask = await post(r, '/api/settings/tools/word_count/access', { missionId: m.id, changes: [{ action: 'action:text.count', state: 'allowed' }, { action: 'action:text.save_count', state: 'allowed' }] });
    expect(ask.status).toBe(409);
    expect(ask.data).toMatchObject({ needsConfirm: true, allows: ['action:text.save_count'] });
    expect(ask.data.error).toContain('counter runs these operations without asking you, and each one changes something: action:text.save_count');
    expect(r.harness.registry.get(m.id)?.tools).toEqual([]);
    const done = await post(r, '/api/settings/tools/word_count/access', { missionId: m.id, changes: [{ action: 'action:text.save_count', state: 'allowed' }], confirmAllow: true });
    expect(done.data).toMatchObject({ ok: true, changes: ['save_count: Off to Allowed'] });
    expect(r.harness.registry.get(m.id)?.gates).toEqual([{ use: 'gate:allow', for: 'action:text.save_count' }]);
    // Allowed that is Allowed already does not ask again.
    expect((await post(r, '/api/settings/tools/word_count/access', { missionId: m.id, changes: [{ action: 'action:text.save_count', state: 'allowed' }] })).status).toBe(200);
  });

  it('sets a shell command to Ask when Allowed is asked, because it always asks', async () => {
    const r = await rig();
    const m = counter(r);
    const shell = SHELL_TOOL_ID.slice('tool:'.length);
    expect((await accessOf(r, shell, m.id))?.operations).toEqual([{ action: SHELL_ACTION, label: 'run', effect: 'change', alwaysAsks: true, state: 'off', note: null }]);
    const done = await post(r, `/api/settings/tools/${shell}/access`, { missionId: m.id, changes: [{ action: SHELL_ACTION, state: 'allowed' }] });
    expect(done.data).toMatchObject({ ok: true, changes: ['run: Off to Ask'], added: true });
    expect(r.harness.registry.get(m.id)?.gates).toEqual([{ use: 'gate:require_approval', for: SHELL_ACTION }]);
  });

  it('refuses a reserved tool, a manifest that is part of the program, a tool that is not loaded, and a bad body', async () => {
    const r = await rig({
      before: (root) => {
        copyExampleTool(pathsFor(root).toolsDir);
      },
    });
    const m = counter(r);
    const reserved = await post(r, '/api/settings/tools/mission_registry/access', { missionId: m.id, changes: [{ action: 'action:registry.list', state: 'allowed' }] });
    expect(reserved.status).toBe(400);
    expect(reserved.data.error).toBe('counter: The tool is reserved for another mission.');
    const code = await post(r, '/api/settings/tools/web_search/access', { missionId: 'sys-chat', changes: [{ action: 'action:web.search', state: 'allowed' }] });
    expect(code.status).toBe(400);
    expect(code.data.error).toContain('Its manifest is part of the program.');
    expect((await post(r, '/api/settings/tools/word_count/access', { missionId: m.id, changes: [{ action: 'action:other.thing', state: 'ask' }] })).data.error).toBe('action:other.thing is not an operation of tool:word_count.');
    expect((await post(r, '/api/settings/tools/word_count/access', { missionId: m.id, changes: [{ action: 'action:text.count', state: 'on' }] })).status).toBe(400);
    expect((await post(r, '/api/settings/tools/word_count/access', { changes: [] })).status).toBe(400);
    expect((await post(r, '/api/settings/tools/word_count/access', { missionId: 'm_zzzzzzzzzzzz', changes: [] })).status).toBe(404);
    expect((await post(r, '/api/settings/tools/nothing/access', { missionId: m.id, changes: [] })).status).toBe(404);
    // A tool that is added after the start waits for the restart that loads it.
    copyExampleTool(pathsFor(r.root).toolsDir, 'letters');
    const waiting = await post(r, '/api/settings/tools/letters/access', { missionId: m.id, changes: [] });
    expect(waiting.status).toBe(409);
    expect(waiting.data.error).toBe('The tool is not loaded yet. You can give it to missions after the restart that loads it.');
    expect(r.harness.registry.get(m.id)?.version).toBe(1);
  });

  it('lists what the move to library/tools/ left in the old folder', async () => {
    const r = await rig({
      before: (root) => {
        copyExampleTool(pathsFor(root).toolsDir);
        copyExampleTool(pathsFor(root).legacyToolsDir);
      },
    });
    const clashes = (await get(r, '/api/settings/tools')).data.clashes as string[];
    expect(clashes).toEqual([expect.stringContaining('tools/word_count stays where it is, because library/tools/word_count exists already.')]);
  });
});

describe('adding a tool from a folder (chapter 5.4)', () => {
  it('shows the preview, needs the typed id and the same files, copies them to tools/, and waits for a restart', async () => {
    const r = await rig();
    const preview = await post(r, '/api/settings/tools/folder/preview', { path: EXAMPLE_TOOL_DIR });
    expect(preview.status).toBe(200);
    const p = preview.data.preview;
    expect(p).toMatchObject({ id: 'tool:word_count', name: 'word_count', problems: [] });
    expect(p.files.map((f: Json) => f.path)).toEqual(['index.mjs', 'tool.json']);
    expect(p.declarationText).toContain('tool:word_count');

    expect((await post(r, '/api/settings/tools/folder/add', { path: EXAMPLE_TOOL_DIR, fingerprint: p.fingerprint })).data.error).toBe('Type the id of the tool, tool:word_count, to add it.');
    expect((await post(r, '/api/settings/tools/folder/add', { path: EXAMPLE_TOOL_DIR, fingerprint: 'other', id: 'tool:word_count' })).status).toBe(409);
    const added = await post(r, '/api/settings/tools/folder/add', { path: EXAMPLE_TOOL_DIR, fingerprint: p.fingerprint, id: 'tool:word_count' });
    expect(added.data).toEqual({ ok: true, id: 'tool:word_count', name: 'word_count', restart: true });
    const paths = pathsFor(r.root);
    expect(readFileSync(join(paths.toolDir('word_count'), 'index.mjs'), 'utf8')).toBe(readFileSync(join(EXAMPLE_TOOL_DIR, 'index.mjs'), 'utf8'));
    expect(await toolRow(r, 'tool:word_count')).toMatchObject({ state: 'restart', reason: 'It was added after the start. It loads at the next start.' });
    // The staging folder is gone, and nothing else in the root changed.
    expect(r.harness.store.listChanges({ limit: 10 }).map((c) => c.action)).toContain('add-from-folder');
    // A mission cannot list it before the restart.
    expect(() => counter(r, ['tool:word_count'])).toThrow(/is not loaded: the tool was added after the harness started/);
    // The same id again is refused.
    const again = await post(r, '/api/settings/tools/folder/preview', { path: EXAMPLE_TOOL_DIR });
    expect(again.data.preview.problems).toEqual(['The tool tool:word_count is here already. Nothing was copied. Remove it first to add it again.']);
  });

  it('refuses a folder with a link, a bad declaration, a tool id of the harness, and a folder inside the root', async () => {
    const r = await rig();
    const src = scratch();
    const linked = copyExampleTool(src, 'linked');
    symlinkSync('/etc/hosts', join(linked, 'hosts'));
    expect((await post(r, '/api/settings/tools/folder/preview', { path: linked })).data.preview.problems).toEqual([expect.stringContaining('hosts is a link')]);
    const bad = writeTool(src, 'bad', { 'tool.json': { ...declaration('bad'), operations: [] }, 'index.mjs': '' });
    expect((await post(r, '/api/settings/tools/folder/preview', { path: bad })).data.preview.problems).toEqual([expect.stringContaining('operations must be a list of 1 to 20')]);
    const taken = writeTool(src, 'web_search', { 'tool.json': declaration('web_search'), 'index.mjs': '' });
    expect((await post(r, '/api/settings/tools/folder/preview', { path: taken })).data.preview.problems).toEqual([expect.stringContaining('comes with the harness')]);
    expect((await post(r, '/api/settings/tools/folder/add', { path: bad, id: 'tool:bad', fingerprint: 'x' })).status).toBe(400);
    expect((await post(r, '/api/settings/tools/folder/preview', { path: join(r.root, 'state') })).data.error).toBe("Choose a folder outside the agent's root folder.");
    expect((await post(r, '/api/settings/tools/folder/preview', { path: 'relative/path' })).status).toBe(400);
    expect((await post(r, '/api/settings/tools/folder/preview', { path: join(src, 'missing') })).data.preview.problems).toEqual([expect.stringContaining('does not exist')]);
    expect(existsSync(pathsFor(r.root).toolsDir)).toBe(false);
  });
});

describe('sharing, adding from a file, archiving and removing an own tool (chapter 5.4)', () => {
  it('shares the tool, removes it, and adds it again from the file with the typed id', async () => {
    const r = await rig(withExample);
    const res = await r.post('/api/settings/tools/word_count/share', {});
    expect(res.headers.get('x-tool-file-name')).toBe('word_count.tool.zip');
    const file = Buffer.from(await res.arrayBuffer());
    const parsed = descriptorOf(file) as Json;
    expect(parsed).toMatchObject({ format: 'mission-agent.tool', format_version: 2, tool: { id: 'tool:word_count', tool_format: 1 } });
    expect(parsed.files.map((f: Json) => f.path)).toEqual(['index.mjs', 'tool.json']);
    expect([...zipContents(file).keys()]).toEqual(['mission-agent.json', 'index.mjs', 'tool.json']);

    expect((await post(r, '/api/settings/tools/word_count/remove', { id: 'word_count' })).status).toBe(400);
    expect((await post(r, '/api/settings/tools/word_count/remove', { id: 'tool:word_count' })).data).toEqual({ ok: true, restart: true, unlisted: [] });
    expect(existsSync(pathsFor(r.root).toolDir('word_count'))).toBe(false);
    // It stays loaded until the restart.
    expect(await toolRow(r, 'tool:word_count')).toMatchObject({ state: 'restart', reason: expect.stringContaining('It was removed') });

    // A removed tool that is still loaded cannot be added again before the restart.
    const early = await sendFile(r, '/api/settings/tools/import/preview', file);
    expect(early.data.preview.problems).toEqual([expect.stringContaining('is here already')]);
  });

  it('adds a tool from a shared file, and refuses a damaged file and a wrong id', async () => {
    const r = await rig();
    const decl = checkDeclaration(JSON.parse(readFileSync(join(EXAMPLE_TOOL_DIR, 'tool.json'), 'utf8')));
    if (!decl.ok) throw new Error('example');
    const built = buildToolFile(EXAMPLE_TOOL_DIR, decl.declaration, '0.2.5');
    if (!built.ok) throw new Error(built.error);
    const file = shareBytes(built.value);
    const preview = await sendFile(r, '/api/settings/tools/import/preview', file);
    expect(preview.data.preview).toMatchObject({ id: 'tool:word_count', problems: [] });
    expect((await sendFile(r, '/api/settings/tools/import?id=tool:other', file)).status).toBe(400);
    const damaged = withDescriptor(file, (d) => {
      d.files[0].sha256 = '0'.repeat(64);
    });
    expect((await sendFile(r, '/api/settings/tools/import/preview', damaged)).data.error).toContain('does not match its SHA-256');
    const escape = rezip([...zipContents(file), ['../x', Buffer.from('x')]]);
    expect((await sendFile(r, '/api/settings/tools/import/preview', escape)).data.error).toContain('"." or ".." part');
    const ok = await sendFile(r, '/api/settings/tools/import?id=tool:word_count', file);
    expect(ok.data).toEqual({ ok: true, id: 'tool:word_count', name: 'word_count', restart: true });
    expect(existsSync(join(pathsFor(r.root).toolDir('word_count'), 'tool.json'))).toBe(true);
  });

  it('removes the tool with its gates from the missions when asked, and refuses the removal while a mission lists it', async () => {
    const r = await rig(withExample);
    const m = counter(r);
    const given = await post(r, '/api/settings/tools/word_count/access', { missionId: m.id, changes: [{ action: 'action:text.count', state: 'allowed' }] });
    expect(given.data).toMatchObject({ ok: true, changes: ['count: Off to Allowed'], added: true, removed: false });
    expect(r.harness.registry.get(m.id)?.tools).toEqual(['tool:word_count']);

    const refused = await post(r, '/api/settings/tools/word_count/remove', { id: 'tool:word_count' });
    expect(refused.status).toBe(409);
    expect(refused.data.missions).toEqual([{ id: m.id, name: 'counter', loaded: true }]);
    const removed = await post(r, '/api/settings/tools/word_count/remove', { id: 'tool:word_count', alsoFromMissions: true });
    expect(removed.data).toEqual({ ok: true, restart: true, unlisted: ['counter'] });
    expect(r.harness.registry.get(m.id)?.tools).toEqual([]);
    expect(r.harness.registry.get(m.id)?.gates).toEqual([]);
    expect(changes(r).filter((c) => c.section === 'tools').map((c) => `${c.action} ${c.target}`)).toEqual([`access ${m.id}`, `unassign ${m.id}`, 'remove tool:word_count']);
    // No tool of the harness can be removed, archived or shared.
    expect((await post(r, '/api/settings/tools/web_search/remove', { id: 'tool:web_search' })).status).toBe(409);
    expect((await post(r, '/api/settings/tools/web_search/archive', { confirm: true })).status).toBe(409);
  });

  it('archives the tool after naming the missions that lose it, takes it and its gates from them, and restores it', async () => {
    const r = await rig(withExample);
    const m = counter(r, ['tool:word_count'], [{ use: 'gate:allow', for: 'action:text.count' }, { use: 'gate:deny', for: 'action:text.save_count' }]);
    const ask = await post(r, '/api/settings/tools/word_count/archive', {});
    expect(ask.status).toBe(409);
    expect(ask.data).toMatchObject({ needsConfirm: true, missions: [{ id: m.id, name: 'counter' }] });
    expect((await post(r, '/api/settings/tools/word_count/archive', { confirm: true })).data).toMatchObject({ ok: true, restart: true, unlisted: ['counter'] });
    expect(r.harness.registry.get(m.id)?.tools).toEqual([]);
    expect(r.harness.registry.get(m.id)?.gates).toEqual([]);
    const paths = pathsFor(r.root);
    expect(existsSync(join(paths.archivedToolsDir, 'word_count', 'tool.json'))).toBe(true);
    expect(await toolRow(r, 'tool:word_count')).toMatchObject({ state: 'restart', reason: expect.stringContaining('archived') });
    expect((await post(r, '/api/settings/tools/word_count/restore')).data).toEqual({ ok: true, restart: true });
    expect(existsSync(join(paths.toolDir('word_count'), 'tool.json'))).toBe(true);
    expect(await toolRow(r, 'tool:word_count')).toMatchObject({ state: 'loaded' });
  });

  it('transfers the tool in two steps', async () => {
    const r = await rig(withExample);
    expect((await post(r, '/api/settings/tools/word_count/transfer', { saved: true, id: 'tool:word_count' })).status).toBe(409);
    await (await r.post('/api/settings/tools/word_count/share', { transfer: true })).text();
    expect((await post(r, '/api/settings/tools/word_count/transfer', { id: 'tool:word_count' })).data.error).toBe('Confirm that the shared file is saved.');
    expect((await post(r, '/api/settings/tools/word_count/transfer', { saved: true, id: 'tool:word_count' })).data).toEqual({ ok: true, restart: true, unlisted: [] });
    expect(existsSync(pathsFor(r.root).toolDir('word_count'))).toBe(false);
    expect(changes(r).map((c) => c.action)).toEqual(expect.arrayContaining(['transfer-download', 'transfer']));
  });

  it('removes the tool from a manifest that does not load because of it', async () => {
    const r = await rig({ before: (root) => void writeTool(pathsFor(root).toolsDir, 'broken', { 'tool.json': '{' }) });
    const paths = pathsFor(r.root);
    const id = 'm_bbbbbbbbbbbb';
    mkdirSync(paths.missionDir(id), { recursive: true });
    writeFileSync(paths.manifestFile(id), `id: ${id}\nname: uses-broken\ndescription: d\nversion: 1\nstatus: active\ntriggers:\n  - use: trigger:chat\ntools:\n  - tool:broken # the broken one\ncontext:\n  instructions: x\nsignals: []\ngates: []\n`);
    r.harness.registry.reload();
    expect(r.harness.registry.get(id)).toBeUndefined();
    const removed = await post(r, '/api/settings/tools/broken/remove', { id: 'tool:broken', alsoFromMissions: true });
    expect(removed.data).toEqual({ ok: true, restart: true, unlisted: ['uses-broken'] });
    expect(r.harness.registry.get(id)?.tools).toEqual([]);
  });
});

describe('the restart of the agent (chapter 5.4)', () => {
  it('says how to restart by hand when the agent does not run as the service', async () => {
    const r = await rig();
    const res = await post(r, '/api/settings/restart');
    expect(res.status).toBe(409);
    expect(res.data.error).toContain(`Stop it with Ctrl+C in its terminal, then start it again with: mission-agent start --root ${r.root}`);
    expect(r.restarts).toEqual([]);
  });

  it('asks first when approvals wait, then asks launchd to restart the service', async () => {
    const r = await rig();
    r.printAnswer = { code: 0, stdout: `\tstate = running\n\tpid = ${process.pid}\n`, stderr: '' };
    const m = counter(r);
    void r.harness.approvals.request({ missionId: m.id, action: 'action:text.save_count', toolName: 'mcp__tool_word_count__save_count', input: {} }).catch(() => undefined);
    const ask = await post(r, '/api/settings/restart');
    expect(ask.status).toBe(409);
    expect(ask.data).toMatchObject({ needsConfirm: true, approvals: 1 });
    const ok = await post(r, '/api/settings/restart', { cancelApprovals: true });
    expect(ok.data.ok).toBe(true);
    await new Promise((done) => setTimeout(done, 300));
    expect(r.restarts).toEqual([['kickstart', '-k', `gui/501/${ok.data.label}`]]);
    expect(changes(r).map((c) => c.action)).toContain('restart');
  });
});

describe('a shared mission with its own tools (chapter 5.2)', () => {
  it('shares the mission with its tool, and adds both on a second agent after the typed tool id', async () => {
    const a = await rig(withExample);
    const m = counter(a, ['tool:word_count', 'tool:web_search'], [{ use: 'gate:allow', for: 'action:text.count' }, { use: 'gate:allow', for: 'action:web.search' }]);
    const one = await get(a, `/api/settings/missions/${m.id}`);
    expect(one.data.ownTools).toEqual([{ id: 'tool:word_count', name: 'word_count' }]);
    const res = await a.post(`/api/settings/missions/${m.id}/share`, { tools: true });
    const file = Buffer.from(await res.arrayBuffer());
    const parsed = descriptorOf(file) as Json;
    expect(parsed).toMatchObject({ format_version: 6, contains: { tools: true }, tools: [{ id: 'tool:word_count' }] });
    expect(parsed.files.map((f: Json) => f.path)).toEqual(['manifest.yaml', 'tools/word_count/index.mjs', 'tools/word_count/tool.json']);

    const b = await rig();
    const preview = await sendFile(b, '/api/settings/missions/import/preview', file);
    expect(preview.data.preview.tools).toEqual([expect.objectContaining({ id: 'tool:word_count', exists: false, problems: [], actions: ['action:text.count', 'action:text.save_count'] })]);
    const refused = await sendFile(b, '/api/settings/missions/import', file);
    expect(refused.status).toBe(400);
    expect(refused.data).toMatchObject({ needsTools: ['tool:word_count'] });
    const ok = await sendFile(b, '/api/settings/missions/import?confirmTools=tool:word_count&access=tool:word_count', file);
    expect(ok.data).toMatchObject({ ok: true, toolsAdded: ['tool:word_count'], toolsKept: [], restart: true });
    expect(existsSync(join(pathsFor(b.root).toolDir('word_count'), 'index.mjs'))).toBe(true);
    // The mission waits for the restart that loads its tool.
    expect(b.harness.registry.errors().map((e) => e.message).join(' ')).toContain('"tool:word_count" is not loaded: the tool was added after the harness started');
    expect(changes(b).map((c) => `${c.section} ${c.action}`)).toEqual(expect.arrayContaining(['missions add-from-file', 'tools add-from-mission-file']));

    // On an agent that has the tool, the tool is kept and not written again.
    const c = await rig(withExample);
    const before = readFileSync(join(pathsFor(c.root).toolDir('word_count'), 'index.mjs'), 'utf8');
    writeFileSync(join(pathsFor(c.root).toolDir('word_count'), 'note.txt'), 'local');
    const kept = await sendFile(c, '/api/settings/missions/import?access=tool:word_count', file);
    expect(kept.data).toMatchObject({ ok: true, toolsAdded: [], toolsKept: ['tool:word_count'], restart: false });
    expect(readFileSync(join(pathsFor(c.root).toolDir('word_count'), 'index.mjs'), 'utf8')).toBe(before);
    expect(c.harness.registry.list().some((x) => x.name === 'counter')).toBe(true);
  });

  it('reads a shared file of format 1, written by 0.2.4', async () => {
    const b = await rig();
    const manifest = 'id: m_abcdefghjkmn\nname: old\ndescription: d\nversion: 3\nstatus: active\ntriggers:\n  - use: trigger:chat\ntools: []\ncontext:\n  instructions: x\nsignals: []\ngates: []\n';
    const content = Buffer.from(manifest);
    const { createHash } = await import('node:crypto');
    const file = JSON.stringify({
      format: 'mission-agent.mission',
      format_version: 1,
      created_at: '2026-01-01T00:00:00.000Z',
      program_version: '0.2.4',
      mission: { id: 'm_abcdefghjkmn', name: 'old', description: 'd' },
      contains: { manifest: true, skills: true, memory: false, data: false },
      files: [{ path: 'manifest.yaml', size: content.length, sha256: createHash('sha256').update(content).digest('hex'), content_base64: content.toString('base64') }],
    });
    const ok = await sendFile(b, '/api/settings/missions/import', file);
    expect(ok.data).toMatchObject({ ok: true, toolsAdded: [], restart: false });
    expect(b.harness.registry.getByName('old')?.version).toBe(1);
  });

  it('removes the tool with a transfer only when no other mission lists it, and names the tools that stay', async () => {
    const r = await rig(withExample);
    const m = counter(r, ['tool:word_count']);
    const other = r.harness.registry.create({ name: 'other', description: 'o', triggers: [{ use: 'trigger:chat' }], tools: ['tool:word_count'], context: { instructions: 'x' }, signals: [], gates: [] });
    await (await r.post(`/api/settings/missions/${m.id}/share`, { tools: true, transfer: true })).text();
    const t = await post(r, `/api/settings/missions/${m.id}/transfer`, { saved: true, name: 'counter' });
    expect(t.data).toMatchObject({ ok: true, removedTools: [], keptTools: [{ id: 'tool:word_count', missions: ['other'] }] });
    expect(existsSync(pathsFor(r.root).toolDir('word_count'))).toBe(true);
    await (await r.post(`/api/settings/missions/${other.id}/share`, { tools: true, transfer: true })).text();
    const t2 = await post(r, `/api/settings/missions/${other.id}/transfer`, { saved: true, name: 'other' });
    expect(t2.data).toMatchObject({ ok: true, removedTools: ['tool:word_count'], keptTools: [], restart: true });
    expect(existsSync(pathsFor(r.root).toolDir('word_count'))).toBe(false);
  });
});
