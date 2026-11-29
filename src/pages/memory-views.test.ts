import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { pathsFor } from '../paths.js';
import { coreMemoryLines } from '../run/options.js';
import { coreAsLoaded, indexAsLoaded, SEARCH_LINE_CHARS, SEARCH_MAX_FILES, SEARCH_MAX_LINES } from './memory-views.js';
import { pagesRig, type PagesRig } from './test-helpers.js';

/** The three views of the Memory section that only read (chapter 5.3), against a real harness with fakes. */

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
async function get(r: PagesRig, path: string): Promise<{ status: number; data: Json }> {
  const res = await r.get(path);
  return { status: res.status, data: await r.json<Json>(res) };
}
function mission(r: PagesRig, name: string) {
  return r.harness.registry.create({ name, description: 'd', triggers: [{ use: 'trigger:chat' }], tools: [], context: { instructions: 'x' }, signals: [], gates: [] });
}
function note(r: PagesRig, id: string, file: string, name: string, body: string, line?: string | null): void {
  const dir = pathsFor(r.root).memoryDir(id);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, file), `---\nname: ${name}\ndescription: d\nmetadata:\n  type: project\n---\n\n${body}\n`);
  if (line !== null) {
    const index = join(dir, 'MEMORY.md');
    const before = existsSync(index) ? readFileSync(index, 'utf8') : '';
    writeFileSync(index, `${before}${line ?? `- [${name}](${file}): about ${name}`}\n`);
  }
}
const HOSTILE = '<img src=x onerror=alert(1)></script><script>alert(1)</script>';

describe('what a run loads (§C.1, §C.2)', () => {
  it('marks the lines of an index past 200 lines or past 25KB', () => {
    const lines = Array.from({ length: 205 }, (_, i) => `- [n${i}](n${i}.md): short`);
    const byLines = indexAsLoaded(lines.join('\n'));
    expect(byLines.filter((l) => l.loaded)).toHaveLength(200);
    expect(byLines.slice(200).every((l) => !l.loaded && l.past === 'lines')).toBe(true);
    // 150 lines of 199 characters and a newline are 30,000 bytes: the lines after 25,600 bytes are past.
    const long = Array.from({ length: 150 }, (_, i) => `${String(i).padStart(3, '0')}${'x'.repeat(196)}`);
    const byBytes = indexAsLoaded(long.join('\n'));
    const loaded = byBytes.filter((l) => l.loaded).length;
    expect(loaded).toBe(128);
    expect(byBytes[128]).toMatchObject({ loaded: false, past: 'bytes' });
    expect(Buffer.byteLength(long.slice(0, loaded).join('\n'))).toBeLessThanOrEqual(25 * 1024);
    expect(Buffer.byteLength(long.slice(0, loaded + 1).join('\n'))).toBeGreaterThan(25 * 1024);
  });

  it('marks core memory with the code of the options builder', () => {
    const text = Array.from({ length: 53 }, (_, i) => `fact ${i}`).join('\n') + '\n\n';
    const view = coreAsLoaded(text, 50);
    expect(view.loaded).toBe(coreMemoryLines(text, 50));
    expect(view.lines.filter((l) => l.loaded)).toHaveLength(50);
    expect(view.lines.slice(50).map((l) => l.text)).toEqual(['fact 50', 'fact 51', 'fact 52']);
    expect(view.lines.slice(50).every((l) => l.past === 'lines')).toBe(true);
    expect(coreAsLoaded('', 50).lines).toEqual([]);
  });
});

describe('the map (chapter 5.3)', () => {
  it('shows core memory with its lines, and each mission by name with its notes, sizes and limits', async () => {
    const r = await rig();
    const paths = pathsFor(r.root);
    writeFileSync(paths.coreMemoryFile, 'The user is Ada.\nShe lives in Rome.\n');
    const a = mission(r, 'inbox-curator');
    const b = mission(r, 'quiet');
    note(r, a.id, 'launch.md', 'Launch plan', 'The launch is on the 12th.');
    note(r, a.id, 'web.md', HOSTILE, HOSTILE, `- [${HOSTILE}](web.md): ${HOSTILE}`);
    note(r, a.id, 'orphan.md', 'Orphan', 'No line', null);
    const changes = r.harness.store.listChanges({ limit: 50 }).length;
    const { status, data } = await get(r, '/api/settings/memory-views/map');
    expect(status).toBe(200);
    expect(data.core).toMatchObject({ count: 2, loadedCount: 2, maxLines: 50, maxLineChars: 200 });
    expect(data.core.lines.map((l: Json) => l.text)).toEqual(['The user is Ada.', 'She lives in Rome.']);
    const ma = data.missions.find((m: Json) => m.id === a.id);
    expect(ma.name).toBe('inbox-curator');
    expect(ma.notes.map((n: Json) => n.title)).toEqual(['Launch plan', 'Orphan', HOSTILE]);
    const launch = ma.notes.find((n: Json) => n.file === 'launch.md');
    expect(launch.indexLine).toBe('- [Launch plan](launch.md): about Launch plan');
    expect(launch.size).toBeGreaterThan(0);
    expect(typeof launch.modifiedAt).toBe('string');
    expect(ma.notes.find((n: Json) => n.file === 'orphan.md').indexLine).toBeNull();
    expect(ma.indexLines).toBe(2);
    const mb = data.missions.find((m: Json) => m.id === b.id);
    expect(mb.notes).toEqual([]);
    expect(data.index).toEqual({ maxLines: 200, maxBytes: 25 * 1024 });
    // The view changes nothing.
    expect(r.harness.store.listChanges({ limit: 50 })).toHaveLength(changes);
  });

  it('marks an index near and past its limit, and creates no memory folder for a mission that has none', async () => {
    const r = await rig();
    const near = mission(r, 'near');
    const past = mission(r, 'past');
    const none = mission(r, 'none');
    const paths = pathsFor(r.root);
    writeFileSync(join(paths.memoryDir(near.id), 'MEMORY.md'), `${Array.from({ length: 185 }, (_, i) => `- line ${i}`).join('\n')}\n`);
    writeFileSync(join(paths.memoryDir(past.id), 'MEMORY.md'), `${Array.from({ length: 230 }, (_, i) => `- line ${i}`).join('\n')}\n`);
    rmSync(paths.memoryDir(none.id), { recursive: true, force: true });
    const { data } = await get(r, '/api/settings/memory-views/map');
    const by = (id: string) => data.missions.find((m: Json) => m.id === id);
    expect(by(near.id)).toMatchObject({ near: true, over: false, indexLines: 185 });
    expect(by(past.id)).toMatchObject({ near: true, over: true, indexLines: 230 });
    expect(by(none.id)).toMatchObject({ notes: [], indexLines: 0, problem: null });
    expect(existsSync(paths.memoryDir(none.id))).toBe(false);
  });
});

describe('what the model sees (chapter 5.3)', () => {
  it('shows core memory and the index as a run loads them, marks what is past a limit, and lists the notes', async () => {
    const r = await rig();
    const paths = pathsFor(r.root);
    writeFileSync(paths.coreMemoryFile, `${Array.from({ length: 52 }, (_, i) => `fact ${i}`).join('\n')}\n`);
    const m = mission(r, 'big');
    const dir = paths.memoryDir(m.id);
    const lines = Array.from({ length: 203 }, (_, i) => `- [Note ${i}](n${i}.md): line ${i}`);
    writeFileSync(join(dir, 'MEMORY.md'), `${lines.join('\n')}\n`);
    writeFileSync(join(dir, 'n0.md'), 'first');
    writeFileSync(join(dir, 'n202.md'), 'last');
    writeFileSync(join(dir, 'loose.md'), 'no line');
    const { status, data } = await get(r, `/api/settings/memory-views/model/${m.id}`);
    expect(status).toBe(200);
    expect(data.mission).toMatchObject({ id: m.id, name: 'big' });
    expect(data.core.heading).toBe('# Core memory');
    expect(data.core).toMatchObject({ count: 52, loadedCount: 50 });
    expect(data.core.lines[50]).toMatchObject({ text: 'fact 50', loaded: false, past: 'lines' });
    expect(data.index).toMatchObject({ loadedLines: 200, totalLines: 203, maxLines: 200, maxBytes: 25 * 1024 });
    expect(data.index.lines[202]).toMatchObject({ loaded: false, past: 'lines' });
    const by = (f: string) => data.notes.find((n: Json) => n.file === f);
    expect(by('n0.md')).toMatchObject({ inIndex: true, indexLoaded: true, title: 'Note 0' });
    expect(by('n202.md')).toMatchObject({ inIndex: true, indexLoaded: false });
    expect(by('loose.md')).toMatchObject({ inIndex: false, indexLoaded: false, title: 'loose' });
    expect((await get(r, '/api/settings/memory-views/model/m_nothere00000')).status).toBe(404);
  });
});

describe('the search (chapter 5.3)', () => {
  async function search(r: PagesRig, q: string, extra = ''): Promise<{ status: number; data: Json }> {
    return get(r, `/api/settings/memory-views/search?q=${encodeURIComponent(q)}${extra}`);
  }

  it('finds plain text, not case-sensitive, in core memory, the index and the notes, and marks each match', async () => {
    const r = await rig();
    const paths = pathsFor(r.root);
    writeFileSync(paths.coreMemoryFile, 'The user likes Rome.\n');
    const m = mission(r, 'travel');
    note(r, m.id, 'rome.md', 'Rome trip', 'Book ROME hotel. rome again.\nNothing here.');
    const { status, data } = await search(r, 'rome');
    expect(status).toBe(200);
    const kinds = data.hits.map((h: Json) => `${h.kind}:${h.file}`);
    expect(kinds).toEqual(['core:core/memory.md', 'index:MEMORY.md', 'note:rome.md']);
    const hit = data.hits.find((h: Json) => h.file === 'rome.md');
    expect(hit).toMatchObject({ missionId: m.id, missionName: 'travel', title: 'Rome trip', matchCount: 2 });
    const body = hit.lines.find((l: Json) => l.text.startsWith('Book'));
    expect(body.marks.map(([a, b]: [number, number]) => body.text.slice(a, b))).toEqual(['ROME', 'rome']);
    // A pattern is plain text: these characters match only themselves.
    writeFileSync(join(paths.memoryDir(m.id), 'chars.md'), 'cost is 3.5 (approx) [x]*\n');
    expect((await search(r, '3.5 (approx) [x]*')).data.hits.map((h: Json) => h.file)).toEqual(['chars.md']);
    expect((await search(r, '3x5')).data.hits).toEqual([]);
    expect((await search(r, 'a.*b')).data.hits).toEqual([]);
  });

  it('refuses a text shorter than 2 or longer than 200 characters, and an unknown mission', async () => {
    const r = await rig();
    expect((await search(r, 'a')).status).toBe(400);
    expect((await search(r, ' a ')).data.error).toBe('Type at least 2 characters to search.');
    expect((await search(r, 'x'.repeat(201))).data.error).toBe('The search text has at most 200 characters.');
    expect((await search(r, 'x'.repeat(200))).status).toBe(200);
    expect((await search(r, 'hello', '&mission=m_nothere00000')).status).toBe(400);
  });

  it('stops at 100 files and 5 lines a file, cuts a long line around its match, and filters by mission', async () => {
    const r = await rig();
    const paths = pathsFor(r.root);
    const a = mission(r, 'many');
    const b = mission(r, 'other');
    for (let i = 0; i < 110; i++) writeFileSync(join(paths.memoryDir(a.id), `n${String(i).padStart(3, '0')}.md`), 'needle\n');
    writeFileSync(join(paths.memoryDir(b.id), 'lines.md'), `${Array.from({ length: 8 }, (_, i) => `needle ${i}`).join('\n')}\n${'y'.repeat(1000)}needle${'z'.repeat(1000)}\n`);
    const all = await search(r, 'NEEDLE');
    expect(all.data.hits).toHaveLength(SEARCH_MAX_FILES);
    expect(all.data.more).toBe(true);
    const only = await search(r, 'needle', `&mission=${b.id}`);
    expect(only.data.hits).toHaveLength(1);
    const hit = only.data.hits[0];
    expect(hit.matchCount).toBe(9);
    expect(hit.lines).toHaveLength(SEARCH_MAX_LINES);
    const cut = (await search(r, 'zzzneedle', `&mission=${b.id}`)).data.hits;
    expect(cut).toEqual([]);
    writeFileSync(join(paths.memoryDir(b.id), 'long.md'), `${'y'.repeat(1000)}NEEDLE${'z'.repeat(1000)}\n`);
    const long = (await search(r, 'needle', `&mission=${b.id}`)).data.hits.find((h: Json) => h.file === 'long.md');
    const line = long.lines[0];
    expect(line.text.length).toBeLessThanOrEqual(SEARCH_LINE_CHARS + 2);
    expect(line.text.startsWith('…')).toBe(true);
    expect(line.text.endsWith('…')).toBe(true);
    expect(line.marks.map(([s, e]: [number, number]) => line.text.slice(s, e))).toEqual(['NEEDLE']);
    expect((await search(r, 'needle', '&mission=core')).data.hits).toEqual([]);
  });

  it('includes archived notes only when asked, and never reads a link or a large file', async () => {
    const r = await rig();
    const paths = pathsFor(r.root);
    const m = mission(r, 'keeper');
    const archive = paths.archivedMemoryDir(m.id);
    mkdirSync(archive, { recursive: true });
    writeFileSync(join(archive, 'old.md'), 'an archived secret word\n');
    writeFileSync(join(archive, 'archived.json'), '[]\n');
    const outside = join(r.tmp, 'outside.md');
    writeFileSync(outside, 'secret word outside\n');
    symlinkSync(outside, join(paths.memoryDir(m.id), 'link.md'));
    writeFileSync(join(paths.memoryDir(m.id), 'huge.md'), `secret word ${'x'.repeat(70 * 1024)}\n`);
    expect((await search(r, 'secret word')).data.hits).toEqual([]);
    const withArchive = await search(r, 'secret word', '&archived=1');
    expect(withArchive.data.hits.map((h: Json) => `${h.kind}:${h.file}`)).toEqual(['archived:old.md']);
    // The search writes nothing.
    expect(r.harness.store.listChanges({ section: 'memory' })).toEqual([]);
  });
});
