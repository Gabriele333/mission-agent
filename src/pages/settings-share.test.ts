import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { pathsFor } from '../paths.js';
import { copyExampleTool } from '../tools/own/test-helpers.js';
import { MAX_SHARE_FILE_BYTES, MAX_SHARE_ZIP_BYTES } from './mission-file.js';
import { sortMissions } from './settings-missions.js';
import { descriptorOf, handZip, pagesRig, rezip, withDescriptor, zipContents, type PagesRig, type RigOptions } from './test-helpers.js';
import { MAX_TOOL_SHARE_ZIP_BYTES } from './tool-file.js';

/** The order of the missions, the layers of a shared mission, and the import of a zip file (chapter 5.2). */

type Json = Record<string, any>;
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

const withExample: RigOptions = { before: (root) => void copyExampleTool(join(root, 'tools')) };

async function post(r: PagesRig, path: string, body: unknown = {}): Promise<{ status: number; data: Json }> {
  const res = await r.post(path, body);
  return { status: res.status, data: await r.json<Json>(res) };
}

/** Sends a zip file as its raw bytes, as the page does. */
async function sendZip(r: PagesRig, path: string, file: Buffer): Promise<{ status: number; data: Json }> {
  const res = await fetch(`${r.base}${path}`, { method: 'POST', headers: { authorization: `Bearer ${r.token}`, 'content-type': 'application/zip' }, body: new Uint8Array(file) });
  return { status: res.status, data: await r.json<Json>(res) };
}

/** Shares a mission and returns the zip file. */
async function share(r: PagesRig, id: string, choice: Json): Promise<Buffer> {
  const res = await r.post(`/api/settings/missions/${id}/share`, choice);
  expect(res.status).toBe(200);
  expect(res.headers.get('content-type')).toBe('application/zip');
  return Buffer.from(await res.arrayBuffer());
}

function create(r: PagesRig, name: string, tools: string[] = []) {
  return r.harness.registry.create({ name, description: `The mission ${name}`, triggers: [{ use: 'trigger:chat' }], tools, context: { instructions: 'x' }, signals: [], gates: [] });
}

/** A mission with a skill, memory and data. */
function seeded(r: PagesRig, name = 'brief') {
  const m = create(r, name);
  const dir = join(r.root, 'missions', m.name);
  mkdirSync(join(dir, 'skills', 'write'), { recursive: true });
  writeFileSync(join(dir, 'skills', 'write', 'SKILL.md'), '# Write\n');
  writeFileSync(join(dir, 'memory', 'MEMORY.md'), '- [a](a.md) one\n');
  writeFileSync(join(dir, 'memory', 'a.md'), 'remember\n');
  mkdirSync(join(dir, 'data'), { recursive: true });
  writeFileSync(join(dir, 'data', 'list.csv'), 'a,b\n');
  return m;
}

/** The files of a mission folder, without the files that every new mission gets: the manifest, the index and the overview note. */
function filesOf(r: PagesRig, id: string): string[] {
  const dir = r.harness.paths.missionDir(id);
  const note = `${r.harness.paths.missionFolderName(id)}.md`;
  const out: string[] = [];
  const walk = (rel: string) => {
    for (const e of readdirSync(join(dir, rel), { withFileTypes: true })) {
      const p = rel === '' ? e.name : `${rel}/${e.name}`;
      if (e.isDirectory()) walk(p);
      else out.push(p);
    }
  };
  walk('');
  return out.filter((p) => p !== 'manifest.yaml' && p !== 'memory/MEMORY.md' && p !== note).sort();
}

const stages = (r: PagesRig) => (existsSync(join(r.root, 'state')) ? readdirSync(join(r.root, 'state')).filter((n) => n.startsWith('import-')) : []);

describe('the order of the missions', () => {
  it('puts the system missions first in their order, then the others by name, with numbers read as numbers', () => {
    const list = ['zed', 'b10', 'sys-self-improve', 'B2', 'sys-general', 'a', 'sys-mission-admin', 'sys-chat', 'b1'].map((x) => ({
      id: x.startsWith('sys-') ? x : `m_${x}`,
      name: x,
    }));
    expect(sortMissions(list).map((m) => m.name)).toEqual(['sys-chat', 'sys-general', 'sys-mission-admin', 'sys-self-improve', 'a', 'b1', 'B2', 'b10', 'zed']);
  });

  it('lists the missions in that order', async () => {
    const r = await rig();
    // A name of a mission is lower case. The unit test above checks the case.
    for (const n of ['zed', 'b10', 'b2', 'alpha']) create(r, n);
    const res = await r.get('/api/settings/missions');
    const names = ((await r.json<Json>(res)).missions as Json[]).map((m) => m.displayName);
    expect(names).toEqual(['chat', 'agent', 'mission-admin', 'alpha', 'b2', 'b10', 'zed']);
  });
});

describe('the layers of a shared mission', () => {
  it('shares the manifest alone, or with the layers that the user ticked', async () => {
    const r = await rig();
    const m = seeded(r);
    const names = async (choice: Json) => [...zipContents(await share(r, m.id, choice)).keys()].filter((n) => n !== 'mission-agent.json' && n !== 'manifest.yaml');
    expect(await names({ skills: false, memory: false, data: false, tools: false })).toEqual([]);
    // The skills go in unless the user leaves them out.
    expect(await names({})).toEqual(['skills/write/SKILL.md']);
    expect(await names({ skills: false, data: true })).toEqual(['data/list.csv']);
    expect(await names({ skills: true, memory: true, data: true })).toEqual(['skills/write/SKILL.md', 'memory/MEMORY.md', 'memory/a.md', 'data/list.csv']);
    const only = await share(r, m.id, { skills: false });
    expect(descriptorOf(only).contains).toEqual({ manifest: true, skills: false, memory: false, data: false, tools: false });
    const summaries = r.harness.store.listChanges({ limit: 10 }).map((c) => c.summary);
    expect(summaries[0]).toContain('with the manifest');
    expect(summaries[0]).not.toContain('skills');
  });

  it('shows each layer of the file in the preview, with its count and size, and a layer that it lacks', async () => {
    const r = await rig();
    const m = seeded(r);
    const file = await share(r, m.id, { memory: true, data: false });
    const p = (await sendZip(r, '/api/settings/missions/import/preview', file)).data.preview;
    expect(p.layers).toEqual({
      manifest: { files: 1, bytes: expect.any(Number) },
      skills: { inFile: true, files: 1, bytes: 8 },
      memory: { inFile: true, files: 2, bytes: 25 },
      data: { inFile: false, files: 0, bytes: 0 },
      tools: { inFile: false, files: 0, bytes: 0 },
    });
    expect(p).toMatchObject({ formatVersion: 3, name: 'brief', nameTaken: true, withoutTools: [], lackingTools: [] });
  });

  it('adds only the layers that the user ticked, for each mix of skills, memory and data', async () => {
    const r = await rig();
    const m = seeded(r);
    const file = await share(r, m.id, { memory: true, data: true });
    const all = ['data/list.csv', 'memory/a.md', 'skills/write/SKILL.md'];
    let n = 0;
    for (const skills of [false, true]) {
      for (const memory of [false, true]) {
        for (const data of [false, true]) {
          n += 1;
          const layers = [skills ? 'skills' : '', memory ? 'memory' : '', data ? 'data' : ''].filter((x) => x !== '').join(',');
          const res = await sendZip(r, `/api/settings/missions/import?name=copy-${n}&layers=${layers}`, file);
          expect(res.status, JSON.stringify(res.data)).toBe(200);
          expect(res.data.layers).toEqual({ skills, memory, data, tools: false });
          const want = all.filter((p) => (p.startsWith('skills/') && skills) || (p.startsWith('memory/') && memory) || (p.startsWith('data/') && data));
          expect(filesOf(r, res.data.mission.id), layers).toEqual(want);
          const index = readFileSync(join(r.root, 'missions', res.data.mission.name, 'memory', 'MEMORY.md'), 'utf8');
          expect(index).toBe(memory ? '- [a](a.md) one\n' : '');
        }
      }
    }
    // Without the parameter, every layer of the file is added.
    const every = await sendZip(r, '/api/settings/missions/import?name=copy-all', file);
    expect(filesOf(r, every.data.mission.id)).toEqual(all);
    const record = r.harness.store.listChanges({ limit: 1 })[0]?.summary ?? '';
    expect(record).toContain('with the manifest, the skills, the memory, the data');
    const some = await sendZip(r, '/api/settings/missions/import?name=copy-some&layers=skills', file);
    expect(some.status).toBe(200);
    expect(r.harness.store.listChanges({ limit: 1 })[0]?.summary).toContain('Left out the memory, the data.');
    expect((await sendZip(r, '/api/settings/missions/import?name=copy-x&layers=skills,secrets', file)).data.error).toContain('secrets is not one of them');
    expect(stages(r)).toEqual([]);
  });

  it('adds the tools only when the user ticks them, and says what happens without them', async () => {
    const a = await rig(withExample);
    const m = create(a, 'counter', ['tool:word_count']);
    const file = await share(a, m.id, { tools: true });
    expect(descriptorOf(file)).toMatchObject({ contains: { tools: true }, tools: [{ id: 'tool:word_count' }] });

    // On an agent without the tool: the preview says that the mission needs the tools layer.
    const b = await rig();
    const p = (await sendZip(b, '/api/settings/missions/import/preview', file)).data.preview;
    expect(p.layers.tools).toEqual({ inFile: true, files: 2, bytes: expect.any(Number) });
    expect(p.withoutTools).toEqual(['tool:word_count']);
    const without = await sendZip(b, '/api/settings/missions/import?layers=skills', file);
    expect(without.status).toBe(400);
    expect(without.data).toMatchObject({ withoutTools: ['tool:word_count'] });
    expect(without.data.error).toContain('Tick the tools');
    expect(b.harness.registry.getByName('counter')).toBeUndefined();
    expect(existsSync(pathsFor(b.root).toolsDir)).toBe(false);
    const ok = await sendZip(b, '/api/settings/missions/import?layers=tools&confirmTools=tool:word_count', file);
    expect(ok.data).toMatchObject({ ok: true, toolsAdded: ['tool:word_count'], restart: true });
    expect(existsSync(join(pathsFor(b.root).toolDir('word_count'), 'tool.json'))).toBe(true);
    // The tool now waits for a restart here. A file without the tool can then list it: the mission waits too.
    const bare = await share(a, m.id, { tools: false });
    const p2 = (await sendZip(b, '/api/settings/missions/import/preview', bare)).data.preview;
    expect(p2.lackingTools).toEqual([]);
    // The first mission does not load until the restart. Its name is still taken.
    expect(p2.nameTaken).toBe(true);
    expect((await sendZip(b, '/api/settings/missions/import', bare)).status).toBe(409);
    const second = await sendZip(b, '/api/settings/missions/import?name=counter-2', bare);
    expect(second.data).toMatchObject({ ok: true, toolsAdded: [], restart: true });

    // On an agent with the tool, the mission is added without the tools layer, and the tool stays as it is.
    const c = await rig(withExample);
    const kept = await sendZip(c, '/api/settings/missions/import?layers=', file);
    expect(kept.data).toMatchObject({ ok: true, toolsAdded: [], toolsKept: ['tool:word_count'], layers: { tools: false } });
  });

  it('refuses a mission that lists a tool that neither the agent nor the file has', async () => {
    const a = await rig(withExample);
    const m = create(a, 'counter', ['tool:word_count']);
    // Shared without its tool.
    const file = await share(a, m.id, { tools: false });
    const b = await rig();
    const p = (await sendZip(b, '/api/settings/missions/import/preview', file)).data.preview;
    expect(p.lackingTools).toEqual(['tool:word_count']);
    expect(p.layers.tools.inFile).toBe(false);
    const res = await sendZip(b, '/api/settings/missions/import', file);
    expect(res.status).toBe(400);
    expect(res.data.error).toBe('The mission lists tool:word_count, which this agent does not have and the file does not hold. Add the tool in Tools first.');
    expect(b.harness.registry.getByName('counter')).toBeUndefined();
  });
});

describe('a name that is taken', () => {
  it('asks for another name and never replaces a mission', async () => {
    const r = await rig();
    const m = seeded(r);
    const file = await share(r, m.id, { memory: true });
    const before = readFileSync(join(r.root, 'missions', m.name, 'memory', 'a.md'), 'utf8');
    const p = (await sendZip(r, '/api/settings/missions/import/preview', file)).data.preview;
    expect(p).toMatchObject({ name: 'brief', nameTaken: true, idTaken: true });
    const taken = await sendZip(r, '/api/settings/missions/import', file);
    expect(taken).toMatchObject({ status: 409, data: { nameTaken: true, error: 'The name brief is taken by another mission here. Choose another name.' } });
    // The registry checks the new name like any name.
    expect((await sendZip(r, '/api/settings/missions/import?name=Not%20a%20name!', file)).status).toBe(400);
    const ok = await sendZip(r, '/api/settings/missions/import?name=brief-2', file);
    expect(ok.data).toMatchObject({ ok: true, newId: true, mission: { name: 'brief-2' } });
    expect(ok.data.mission.id).not.toBe(m.id);
    expect((await sendZip(r, '/api/settings/missions/import?name=brief-2', file)).status).toBe(409);
    expect(readFileSync(join(r.root, 'missions', m.name, 'memory', 'a.md'), 'utf8')).toBe(before);
    expect(r.harness.registry.get(m.id)?.name).toBe('brief');
  });
});

describe('the import of a zip file', () => {
  it('takes the raw bytes of a zip file up to 70 MB, and the JSON of the older form up to 90 MB', async () => {
    const r = await rig();
    const routes = Object.fromEntries(r.pages.routes.map((x) => [`${x.method} ${x.path}`, x]));
    for (const p of ['POST /api/settings/missions/import', 'POST /api/settings/missions/import/preview']) {
      expect(routes[p]).toMatchObject({ maxBodyBytes: MAX_SHARE_FILE_BYTES, rawBody: { types: ['application/zip'], maxBytes: MAX_SHARE_ZIP_BYTES } });
    }
    for (const p of ['POST /api/settings/tools/import', 'POST /api/settings/tools/import/preview']) {
      expect(routes[p]?.rawBody).toEqual({ types: ['application/zip'], maxBytes: MAX_TOOL_SHARE_ZIP_BYTES });
    }
    expect(MAX_SHARE_ZIP_BYTES).toBe(70 * 1024 * 1024);
  });

  it('answers 413 to a zip body one byte over 70 MB, while it reads it', async () => {
    const r = await rig();
    const chunk = Buffer.alloc(1024 * 1024, 0x20);
    const answer = await new Promise<{ status: number; text: string }>((resolve, reject) => {
      const req = request(`${r.base}/api/settings/missions/import/preview`, {
        method: 'POST',
        headers: { authorization: `Bearer ${r.token}`, 'content-type': 'application/zip', 'content-length': MAX_SHARE_ZIP_BYTES + 1 },
      });
      req.on('response', (res) => {
        let text = '';
        res.setEncoding('utf8');
        res.on('data', (d: string) => (text += d));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, text }));
      });
      req.on('error', reject);
      for (let i = 0; i < MAX_SHARE_ZIP_BYTES / chunk.length; i++) req.write(chunk);
      req.end(Buffer.from('x'));
    });
    expect(answer).toEqual({ status: 413, text: 'The body is larger than 73400320 bytes (70.0 MB), the limit of this address.' });
  }, 30_000);

  it('refuses each hostile file and writes nothing', async () => {
    const r = await rig();
    const m = seeded(r);
    const good = await share(r, m.id, { memory: true, data: true });
    const missions = r.harness.registry.list().length;
    const changes = r.harness.store.listChanges({ limit: 100 }).length;
    const last = [...zipContents(good)];
    const hostile: [string, Buffer][] = [
      ['an extra entry', rezip([...zipContents(good), ['__MACOSX/._a.md', Buffer.from('x')]])],
      ['a path out of the folder', rezip([...zipContents(good), ['../../state/agent.db', Buffer.from('x')]])],
      ['a wrong SHA-256 of the last file', withDescriptor(good, (d) => void (d.files[d.files.length - 1].sha256 = '0'.repeat(64)))],
      ['a link', handZip({ entries: [{ name: 'mission-agent.json', data: last[0]![1] }, { name: 'data/x', data: Buffer.from('/etc/passwd'), mode: 0o120777 }] })],
      ['an encrypted entry', handZip({ entries: [{ name: 'mission-agent.json', data: last[0]![1], flags: 0x0801 }] })],
      ['a comment', Buffer.concat([good.subarray(0, good.length - 2), Buffer.from([4, 0]), Buffer.from('note')])],
      ['a cut file', good.subarray(0, good.length - 100)],
      ['no descriptor', rezip(last.slice(1))],
    ];
    for (const [what, file] of hostile) {
      for (const path of ['/api/settings/missions/import/preview', '/api/settings/missions/import?name=hostile']) {
        const res = await sendZip(r, path, file);
        expect(res.status, `${what}: ${JSON.stringify(res.data)}`).toBe(400);
        expect(typeof res.data.error, what).toBe('string');
      }
    }
    expect(r.harness.registry.list().length).toBe(missions);
    expect(r.harness.registry.getByName('hostile')).toBeUndefined();
    expect(r.harness.store.listChanges({ limit: 100 }).length).toBe(changes);
    expect(stages(r)).toEqual([]);
    expect(existsSync(pathsFor(r.root).toolsDir)).toBe(false);
  });

  it('shares the memory of a mission as a zip file named after it', async () => {
    const r = await rig();
    const m = seeded(r);
    const res = await r.post(`/api/settings/memory/${m.id}/share`, {});
    expect(res.headers.get('x-memory-file-name')).toBe('brief.memory.zip');
    const bytes = Buffer.from(await res.arrayBuffer());
    expect([...zipContents(bytes).keys()]).toEqual(['mission-agent.json', 'memory/MEMORY.md', 'memory/a.md']);
    expect(descriptorOf(bytes)).toMatchObject({ format: 'mission-agent.memory', format_version: 2 });
  });
});
