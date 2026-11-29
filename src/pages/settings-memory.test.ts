import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { pathsFor } from '../paths.js';
import { linksTo } from './memory-notes.js';
import { descriptorOf, pagesRig, zipContents, type PagesRig } from './test-helpers.js';

/** The routes of the Memory section of the Settings page (chapter 5.3), against a real harness with fakes. */

type Json = Record<string, any>;
let rigs: PagesRig[] = [];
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
function mission(r: PagesRig, name = 'notes') {
  return r.harness.registry.create({ name, description: 'd', triggers: [{ use: 'trigger:chat' }], tools: [], context: { instructions: 'x' }, signals: [], gates: [] });
}
const SECRET_TEXT = 'The launch date is the 12th, keep it quiet';

describe('core memory (chapter 5.3)', () => {
  it('shows core memory with its limit, saves a text within it, and refuses one past it', async () => {
    const r = await rig();
    const { data } = await get(r, '/api/settings/memory');
    expect(data.core).toMatchObject({ maxLines: 50, maxLineChars: 200 });
    const ok = await post(r, '/api/settings/memory/core', { text: 'The user is Ada.\nShe works in Berlin.\n\n\n' });
    expect(ok.data.core).toMatchObject({ text: 'The user is Ada.\nShe works in Berlin.\n', lines: 2 });
    const tooMany = await post(r, '/api/settings/memory/core', { text: Array.from({ length: 51 }, (_, i) => `fact ${i}`).join('\n') });
    expect(tooMany.status).toBe(400);
    expect(tooMany.data.error).toContain('Core memory would have 51 lines. Its limit is 50');
    const tooLong = await post(r, '/api/settings/memory/core', { text: `short\n${'x'.repeat(201)}` });
    expect(tooLong.data.error).toBe('Line 2 has 201 characters. A line of core memory has at most 200. Nothing was saved.');
    expect(readFileSync(pathsFor(r.root).coreMemoryFile, 'utf8')).toBe('The user is Ada.\nShe works in Berlin.\n');
    const rows = r.harness.store.listChanges({ limit: 10 }).filter((c) => c.section === 'memory');
    expect(rows.map((c) => c.action)).toEqual(['edit-core']);
    expect(rows[0]?.summary).not.toContain('Berlin');
  });
});

describe('the notes of a mission (chapter 5.3)', () => {
  it('adds, edits, archives, restores, moves, shares and deletes a note, and keeps the index with it', async () => {
    const r = await rig();
    const m = mission(r);
    const other = mission(r, 'other');
    const paths = pathsFor(r.root);
    const base = `/api/settings/memory/${m.id}`;

    const added = await post(r, `${base}/notes/add`, { file: 'launch.md', name: 'Launch', description: 'When the launch is', type: 'project', body: SECRET_TEXT });
    expect(added.data).toEqual({ ok: true, file: 'launch.md' });
    const text = readFileSync(join(paths.memoryDir(m.id), 'launch.md'), 'utf8');
    expect(text).toBe(`---\nname: Launch\ndescription: When the launch is\nmetadata:\n  type: project\n---\n\n${SECRET_TEXT}\n`);
    expect(readFileSync(paths.memoryIndexFile(m.id), 'utf8')).toBe('- [Launch](launch.md): When the launch is\n');

    const one = await get(r, base);
    expect(one.data.memory.notes).toEqual([expect.objectContaining({ file: 'launch.md', indexLine: '- [Launch](launch.md): When the launch is', header: { name: 'Launch', description: 'When the launch is', type: 'project' } })]);
    expect(one.data.mission).toMatchObject({ notes: 1, indexLines: 1, near: false });

    expect((await post(r, `${base}/notes/edit`, { file: 'launch.md', text: 'new text', indexLine: '- [Launch](other.md)' })).data.error).toContain('must link to the note');
    expect((await post(r, `${base}/notes/edit`, { file: 'launch.md', text: 'new text\n', indexLine: '- [Launch](launch.md): moved to the 14th' })).data).toEqual({ ok: true });
    expect(readFileSync(paths.memoryIndexFile(m.id), 'utf8')).toBe('- [Launch](launch.md): moved to the 14th\n');

    expect((await post(r, `${base}/notes/archive`, { file: 'launch.md' })).data).toEqual({ ok: true });
    expect(existsSync(join(paths.memoryDir(m.id), 'launch.md'))).toBe(false);
    expect(readFileSync(paths.memoryIndexFile(m.id), 'utf8')).toBe('');
    expect(readFileSync(join(paths.archivedMemoryDir(m.id), 'launch.md'), 'utf8')).toBe('new text\n');
    expect((await get(r, base)).data.memory.archived).toEqual([expect.objectContaining({ file: 'launch.md', indexLine: '- [Launch](launch.md): moved to the 14th' })]);
    expect((await post(r, `${base}/notes/restore`, { file: 'launch.md' })).data).toEqual({ ok: true });
    expect(readFileSync(paths.memoryIndexFile(m.id), 'utf8')).toBe('- [Launch](launch.md): moved to the 14th\n');
    expect((await get(r, base)).data.memory.archived).toEqual([]);

    const note = await r.post(`${base}/notes/share`, { file: 'launch.md' });
    expect(note.headers.get('x-memory-file-name')).toBe('launch.md');
    expect(await note.text()).toBe('new text\n');
    const all = await r.post(`${base}/share`, {});
    expect(all.headers.get('content-type')).toBe('application/zip');
    const bytes = Buffer.from(await all.arrayBuffer());
    const file = descriptorOf(bytes) as Json;
    expect(file).toMatchObject({ format: 'mission-agent.memory', format_version: 2, mission: { id: m.id } });
    expect(file.files.map((f: Json) => f.path)).toEqual(['memory/MEMORY.md', 'memory/launch.md']);
    expect(zipContents(bytes).get('memory/launch.md')?.toString('utf8')).toBe('new text\n');

    expect((await post(r, `${base}/notes/transfer`, { file: 'launch.md', to: other.id })).data).toEqual({ ok: true });
    expect(readFileSync(paths.memoryIndexFile(m.id), 'utf8')).toBe('');
    expect(readFileSync(paths.memoryIndexFile(other.id), 'utf8')).toBe('- [Launch](launch.md): moved to the 14th\n');
    expect(readFileSync(join(paths.memoryDir(other.id), 'launch.md'), 'utf8')).toBe('new text\n');

    expect((await post(r, `/api/settings/memory/${other.id}/notes/delete`, { file: 'launch.md' })).data).toEqual({ ok: true });
    expect(existsSync(join(paths.memoryDir(other.id), 'launch.md'))).toBe(false);
    expect(readFileSync(paths.memoryIndexFile(other.id), 'utf8')).toBe('');

    // The record names the note and the action, never its text.
    const rows = r.harness.store.listChanges({ limit: 50 }).filter((c) => c.section === 'memory').reverse();
    expect(rows.map((c) => `${c.action} ${c.target}`)).toEqual([
      `add-note ${m.id}/launch.md`,
      `edit-note ${m.id}/launch.md`,
      `archive-note ${m.id}/launch.md`,
      `restore-note ${m.id}/launch.md`,
      `share-note ${m.id}/launch.md`,
      `share-memory ${m.id}`,
      `transfer-note ${m.id}/launch.md`,
      `delete-note ${other.id}/launch.md`,
    ]);
    const all_text = JSON.stringify(rows);
    expect(all_text).not.toContain('12th');
    expect(all_text).not.toContain('14th');
  });

  it('refuses bad file names, a note over its limit, a full index, and a name that is taken', async () => {
    const r = await rig();
    const m = mission(r);
    const base = `/api/settings/memory/${m.id}/notes`;
    const add = (file: unknown, body = 'x') => post(r, `${base}/add`, { file, name: 'N', description: 'd', type: 'user', body });
    for (const bad of ['../escape.md', 'MEMORY.md', 'memory.md', 'a/b.md', 'note.txt', '.hidden.md', '']) {
      expect((await add(bad)).status, bad).toBe(400);
    }
    expect((await add('big.md', 'x'.repeat(4096))).data.error).toMatch(/^The note has \d+ bytes. A note has at most 4096.$/);
    expect((await post(r, `${base}/add`, { file: 'n.md', name: 'N', type: 'opinion' })).data.error).toContain('The type of a note is one of user, feedback, project, reference');
    expect((await add('one.md')).status).toBe(200);
    expect((await add('ONE.md')).data.error).toContain('exists already');
    const paths = pathsFor(r.root);
    writeFileSync(paths.memoryIndexFile(m.id), Array.from({ length: 200 }, (_, i) => `- line ${i}`).join('\n') + '\n');
    expect((await add('two.md')).data.error).toBe('The index would have 201 lines. Its limit is 200. Archive or delete a note first.');
    expect((await get(r, '/api/settings/memory')).data.missions.find((x: Json) => x.id === m.id)).toMatchObject({ near: true, indexLines: 200 });
    expect((await post(r, `${base}/delete`, { file: '../manifest.yaml' })).status).toBe(400);
    expect(existsSync(paths.manifestFile(m.id))).toBe(true);
  });

  it('never follows a link in the memory folder, and refuses a memory folder that leads outside', async () => {
    const r = await rig();
    const m = mission(r);
    const paths = pathsFor(r.root);
    writeFileSync(join(r.tmp, 'outside.md'), 'outside');
    symlinkSync(join(r.tmp, 'outside.md'), join(paths.memoryDir(m.id), 'linked.md'));
    const one = await get(r, `/api/settings/memory/${m.id}`);
    expect(one.data.memory.notes).toEqual([]);
    expect(one.data.memory.otherFiles).toEqual(['linked.md']);
    expect((await get(r, `/api/settings/memory/${m.id}/note?file=linked.md`)).status).toBe(404);
    expect((await post(r, `/api/settings/memory/${m.id}/notes/delete`, { file: 'linked.md' })).data.error).toContain('is a link');
    expect(readFileSync(join(r.tmp, 'outside.md'), 'utf8')).toBe('outside');

    const n = mission(r, 'escape');
    const { rmSync } = await import('node:fs');
    rmSync(paths.memoryDir(n.id), { recursive: true });
    mkdirSync(join(r.tmp, 'elsewhere'));
    symlinkSync(join(r.tmp, 'elsewhere'), paths.memoryDir(n.id));
    const refused = await post(r, `/api/settings/memory/${n.id}/notes/add`, { file: 'a.md', name: 'A', type: 'user', body: 'x' });
    expect(refused.data.error).toContain('leads outside the folder of the mission');
    expect(existsSync(join(r.tmp, 'elsewhere', 'a.md'))).toBe(false);
  });

  it('refuses every change while the mission has a run in progress, and clears the memory after the typed name', async () => {
    const r = await rig();
    const m = mission(r);
    const base = `/api/settings/memory/${m.id}`;
    await post(r, `${base}/notes/add`, { file: 'a.md', name: 'A', type: 'user', body: 'x' });
    const realRunning = r.harness.missions.running;
    r.harness.missions.running = () => [m.id];
    const refused = await post(r, `${base}/notes/delete`, { file: 'a.md' });
    expect(refused.status).toBe(409);
    expect(refused.data.error).toBe('notes has a run in progress, and the model may be writing its memory now. Nothing was changed. Wait until the run ends, or stop it in Missions, then try again.');
    expect((await post(r, `${base}/clear`, { name: 'notes' })).status).toBe(409);
    // Core memory is not the memory of one mission, and reading is never refused.
    expect((await post(r, '/api/settings/memory/core', { text: 'x' })).status).toBe(200);
    expect((await get(r, base)).data.mission.running).toBe(true);
    r.harness.missions.running = realRunning;

    expect((await post(r, `${base}/clear`, { name: 'wrong' })).status).toBe(400);
    await post(r, `${base}/notes/archive`, { file: 'a.md' });
    await post(r, `${base}/notes/add`, { file: 'b.md', name: 'B', type: 'user', body: 'y' });
    expect((await post(r, `${base}/clear`, { name: 'notes' })).data).toEqual({ ok: true, removed: 1 });
    const after = (await get(r, base)).data.memory;
    expect(after.notes).toEqual([]);
    expect(after.index.text).toBe('');
    expect(after.archived.map((a: Json) => a.file)).toEqual(['a.md']);
  });
});

describe('the rule of a note and its index line (§E.2.3)', () => {
  it('finds the link to the file in the forms the SDK and a person write', () => {
    expect(linksTo('- [Launch](launch.md) — when it is', 'launch.md')).toBe(true);
    expect(linksTo('- [Launch](./launch.md)', 'launch.md')).toBe(true);
    expect(linksTo('- [Two words](two%20words.md)', 'two words.md')).toBe(true);
    expect(linksTo('- [Launch](<launch.md> "title")', 'launch.md')).toBe(true);
    expect(linksTo('- launch.md is mentioned', 'launch.md')).toBe(false);
    expect(linksTo('- [Other](other-launch.md)', 'launch.md')).toBe(false);
  });
});
