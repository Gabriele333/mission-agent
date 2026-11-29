import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { descriptorOf, pagesRig, rezip, zipContents, type PagesRig, type RigOptions } from './test-helpers.js';

/** The Settings routes of the missions and of their memory, with folders named after the missions (§A.4, chapters 5.2 and 5.3). */

type Json = Record<string, any>;
let rigs: PagesRig[] = [];
afterEach(async () => {
  for (const r of rigs) await r.stop();
  rigs = [];
});

const ID = 'm_x3v8vkj1wvnz';

async function rig(options: RigOptions = {}): Promise<PagesRig> {
  const r = await pagesRig({ agentYaml: 'agent_name: Ada\nmodel_login: subscription\n', ...options });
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
async function sendZip(r: PagesRig, path: string, file: Buffer): Promise<{ status: number; data: Json }> {
  const res = await fetch(`${r.base}${path}`, { method: 'POST', headers: { authorization: `Bearer ${r.token}`, 'content-type': 'application/zip' }, body: new Uint8Array(file) });
  return { status: res.status, data: await r.json<Json>(res) };
}

/** A mission of version 0.2.8, in a folder named after its id, with a memory note, a data file and an archived note. */
const legacy: RigOptions = {
  before: (root) => {
    const dir = join(root, 'missions', ID);
    mkdirSync(join(dir, 'memory'), { recursive: true });
    mkdirSync(join(dir, 'data'), { recursive: true });
    writeFileSync(
      join(dir, 'manifest.yaml'),
      `id: ${ID}\nname: trainer\ndescription: The trainer\nversion: 1\nstatus: active\ntriggers:\n  - use: trigger:chat\ntools: []\ncontext:\n  instructions: Train me.\n`,
    );
    writeFileSync(join(dir, 'memory', 'MEMORY.md'), '- [Plan](plan.md): the plan\n');
    writeFileSync(join(dir, 'memory', 'plan.md'), '---\nname: Plan\ndescription: the plan\n---\n\nRun on Monday.\n');
    writeFileSync(join(dir, 'data', 'log.csv'), 'day,km\n');
    mkdirSync(join(root, 'archive', 'memory', ID), { recursive: true });
    writeFileSync(join(root, 'archive', 'memory', ID, 'old.md'), 'old\n');
    writeFileSync(join(root, 'archive', 'memory', ID, 'archived.json'), '[{"file":"old.md","indexLine":"- [Old](old.md): old","archivedAt":"2026-11-01T00:00:00.000Z","size":4}]\n');
  },
};

const missions = (r: PagesRig, ...parts: string[]) => join(r.root, 'missions', ...parts);

describe('the Missions section with named folders (chapter 5.2)', () => {
  it('shows the real folder of each mission, and moves it on a rename with the form', async () => {
    const r = await rig(legacy);
    const list = await get(r, '/api/settings/missions');
    const trainer = list.data.missions.find((m: Json) => m.id === ID);
    expect(trainer).toMatchObject({ name: 'trainer', folder: 'missions/trainer/', folderNote: null });
    expect(list.data.folderNotes).toEqual([]);
    expect(list.data.missions.find((m: Json) => m.id === 'sys-general').folder).toBe('missions/sys-general/');

    const edited = await post(r, `/api/settings/missions/${ID}/edit`, { manifest: { name: 'coach' } });
    expect(edited.status, JSON.stringify(edited.data)).toBe(200);
    expect(edited.data.mission).toMatchObject({ name: 'coach', folder: 'missions/coach/' });
    expect(readFileSync(missions(r, 'coach', 'memory', 'plan.md'), 'utf8')).toContain('Run on Monday.');
    expect(existsSync(missions(r, 'trainer'))).toBe(false);
    expect(readFileSync(join(r.root, 'archive', 'memory', 'coach', 'old.md'), 'utf8')).toBe('old\n');
  });

  it('moves the folder on a rename with the text editor, and refuses a name whose folder exists', async () => {
    const r = await rig(legacy);
    mkdirSync(missions(r, 'taken'));
    const text = readFileSync(missions(r, 'trainer', 'manifest.yaml'), 'utf8');
    const refused = await post(r, `/api/settings/missions/${ID}/text`, { text: text.replace('name: trainer', 'name: taken') });
    expect(refused.status).toBe(400);
    expect(JSON.stringify(refused.data)).toContain('needs the folder missions/taken/, which exists already');
    const ok = await post(r, `/api/settings/missions/${ID}/text`, { text: text.replace('name: trainer', 'name: runner') });
    expect(ok.status, JSON.stringify(ok.data)).toBe(200);
    expect(existsSync(missions(r, 'runner', 'data', 'log.csv'))).toBe(true);
  });

  it('shows a clash in the list and on the mission', async () => {
    const r = await rig({
      before: (root) => {
        legacy.before!(root);
        mkdirSync(join(root, 'missions', 'trainer'));
        writeFileSync(join(root, 'missions', 'trainer', 'mine.txt'), 'mine\n');
      },
    });
    const list = await get(r, '/api/settings/missions');
    expect(list.data.folderNotes).toEqual([expect.objectContaining({ id: ID, kind: 'clash', folder: ID })]);
    const trainer = list.data.missions.find((m: Json) => m.id === ID);
    expect(trainer.folder).toBe(`missions/${ID}/`);
    expect(trainer.folderNote).toMatchObject({ kind: 'clash' });
    expect(trainer.folderNote.message).toContain('because missions/trainer/ exists already');
  });

  it('names the real folder and the archived notes in the delete dialog, and deletes both', async () => {
    const r = await rig(legacy);
    const one = await get(r, `/api/settings/missions/${ID}`);
    expect(one.data.removal.removed[0]).toBe('The folder missions/trainer/, with the manifest, 0 skill file(s), 2 memory file(s) and 1 data file(s).');
    expect(one.data.removal.removed[1]).toBe('The archived notes, in archive/memory/trainer/.');
    expect((await post(r, `/api/settings/missions/${ID}/remove`, { name: 'trainer' })).data.ok).toBe(true);
    expect(existsSync(missions(r, 'trainer'))).toBe(false);
    expect(existsSync(join(r.root, 'archive', 'memory', 'trainer'))).toBe(false);
  });

  it('shares a mission without its overview note, and an import ignores one in the file and writes its own', async () => {
    const r = await rig(legacy);
    const res = await r.post(`/api/settings/missions/${ID}/share`, { memory: true, data: true });
    const bytes = Buffer.from(await res.arrayBuffer());
    expect([...zipContents(bytes).keys()].sort()).toEqual(['data/log.csv', 'manifest.yaml', 'memory/MEMORY.md', 'memory/plan.md', 'mission-agent.json']);
    expect(descriptorOf(bytes)).toMatchObject({ format: 'mission-agent.mission' });

    // A file from another harness that has an overview note in it.
    // The note is in its list of files, so the file is whole. An entry missing from the list is still refused.
    const note = Buffer.from('a note from elsewhere\n');
    const entries = zipContents(bytes);
    const d = JSON.parse(entries.get('mission-agent.json')!.toString('utf8')) as Json;
    d.files.push({ path: 'trainer.md', size: note.length, sha256: createHash('sha256').update(note).digest('hex') });
    entries.set('mission-agent.json', Buffer.from(JSON.stringify(d)));
    entries.set('trainer.md', note);
    const withNote = rezip(entries);
    const unlisted = zipContents(bytes);
    unlisted.set('trainer.md', note);
    expect((await sendZip(r, '/api/settings/missions/import/preview', rezip(unlisted))).data.error).toContain('which its list of files does not name');
    const preview = await sendZip(r, '/api/settings/missions/import/preview', withNote);
    expect(preview.status, JSON.stringify(preview.data)).toBe(200);
    const added = await sendZip(r, '/api/settings/missions/import?name=trainer-2', withNote);
    expect(added.status, JSON.stringify(added.data)).toBe(200);
    expect(existsSync(missions(r, 'trainer-2', 'trainer.md'))).toBe(false);
    expect(readFileSync(missions(r, 'trainer-2', 'trainer-2.md'), 'utf8')).toContain('mission: "trainer-2"');
    expect(readFileSync(missions(r, 'trainer-2', 'memory', 'plan.md'), 'utf8')).toContain('Run on Monday.');
  });

  it('transfers a mission in a named folder and removes that folder', async () => {
    const r = await rig(legacy);
    const res = await r.post(`/api/settings/missions/${ID}/share`, { transfer: true });
    expect(res.status).toBe(200);
    await res.arrayBuffer();
    const done = await post(r, `/api/settings/missions/${ID}/transfer`, { saved: true, name: 'trainer' });
    expect(done.status, JSON.stringify(done.data)).toBe(200);
    expect(existsSync(missions(r, 'trainer'))).toBe(false);
    expect(existsSync(join(r.root, 'archive', 'memory', 'trainer'))).toBe(false);
  });
});

describe('the Memory section with named folders (chapter 5.3)', () => {
  it('reads, adds, archives and restores notes in the folder named after the mission', async () => {
    const r = await rig(legacy);
    const base = `/api/settings/memory/${ID}`;
    const one = await get(r, base);
    expect(one.status).toBe(200);
    expect(one.data.memory.notes.map((n: Json) => n.file)).toEqual(['plan.md']);
    expect((await post(r, `${base}/notes/add`, { file: 'goal.md', name: 'Goal', description: 'the goal', type: 'project', body: 'Ten km.' })).data).toEqual({ ok: true, file: 'goal.md' });
    expect(readFileSync(missions(r, 'trainer', 'memory', 'goal.md'), 'utf8')).toContain('Ten km.');
    expect((await post(r, `${base}/notes/archive`, { file: 'goal.md' })).data).toEqual({ ok: true });
    expect(existsSync(join(r.root, 'archive', 'memory', 'trainer', 'goal.md'))).toBe(true);
    const archived = (await get(r, base)).data.memory.archived.map((n: Json) => n.file).sort();
    expect(archived).toEqual(['goal.md', 'old.md']);
    expect((await post(r, `${base}/notes/restore`, { file: 'old.md' })).data).toEqual({ ok: true });
    expect(readFileSync(missions(r, 'trainer', 'memory', 'old.md'), 'utf8')).toBe('old\n');
    expect(existsSync(missions(r, ID))).toBe(false);
  });
});
