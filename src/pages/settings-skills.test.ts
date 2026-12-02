import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { pathsFor } from '../paths.js';
import { COMMON_JS } from './assets/common.js';
import { SETTINGS_JS, SETTINGS_START_JS } from './assets/settings.js';
import { SETTINGS_MCP_JS } from './assets/settings-mcp.js';
import { SETTINGS_MEMORY_JS } from './assets/settings-memory.js';
import { SETTINGS_MISSIONS_JS } from './assets/settings-missions.js';
import { SETTINGS_RECORDS_JS } from './assets/settings-records.js';
import { SETTINGS_SKILLS_JS } from './assets/settings-skills.js';
import { SETTINGS_TOOLS_JS } from './assets/settings-tools.js';
import { MAX_SKILL_SHARE_ZIP_BYTES } from './skill-file.js';
import { descriptorOf, handZip, pagesRig, rezip, runPageScript, withDescriptor, zipContents, type PagesRig, type RigOptions } from './test-helpers.js';

/** The Skills page of the Library (chapter 5.4), the Skills group of the Access tab of a mission (5.2), and the skills of the library in a shared mission. */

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

function skillText(name: string, description = `Does ${name}.`): string {
  return `---\nname: ${name}\ndescription: ${description}\n---\n\nSteps for ${name}.\n`;
}

function librarySkill(root: string, name: string, extra: Record<string, string> = {}, text = skillText(name)): void {
  const dir = join(root, 'library', 'skills', name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'SKILL.md'), text);
  for (const [p, c] of Object.entries(extra)) {
    mkdirSync(join(dir, p, '..'), { recursive: true });
    writeFileSync(join(dir, p), c);
  }
}

function create(r: PagesRig, name: string, skills?: string[]) {
  return r.harness.registry.create({ name, description: `The mission ${name}`, triggers: [{ use: 'trigger:chat' }], tools: [], ...(skills ? { skills } : {}), context: { instructions: 'x' }, signals: [], gates: [] });
}

async function shareSkill(r: PagesRig, name: string): Promise<Buffer> {
  const res = await r.post(`/api/settings/skills/${name}/share`, {});
  expect(res.status).toBe(200);
  expect(decodeURIComponent(res.headers.get('x-skill-file-name') ?? '')).toBe(`${name}.skill.zip`);
  return Buffer.from(await res.arrayBuffer());
}

const changes = (r: PagesRig) => r.harness.store.listChanges({ limit: 20 });

describe('the Skills page of the Library (chapter 5.4)', () => {
  it('lists each skill with its description, its problems and the missions with access', async () => {
    const r = await rig({ before: (root) => {
      librarySkill(root, 'tidy');
      librarySkill(root, 'broken', {}, 'no front matter');
    } });
    create(r, 'news', ['tidy']);
    const list = await get(r, '/api/settings/skills');
    expect(list.status).toBe(200);
    expect(list.data.skills.map((s: Json) => [s.name, s.description, s.problems.length, s.missions.map((m: Json) => m.name)])).toEqual([
      ['broken', null, 1, []],
      ['tidy', 'Does tidy.', 0, ['news']],
    ]);
    expect(list.data.limits).toMatchObject({ files: 200, bytes: 8 * 1024 * 1024 });
    expect(list.data.clashes).toEqual([]);
  });

  it('writes a new skill from the form, refuses a bad or taken name, and gives it to no mission', async () => {
    const r = await rig();
    create(r, 'news');
    const done = await post(r, '/api/settings/skills/new', { name: 'summarise-mail', description: 'Summarises a mail.', text: 'Read the mail.\nWrite three lines.' });
    expect(done).toMatchObject({ status: 200, data: { ok: true, name: 'summarise-mail' } });
    const text = readFileSync(join(r.root, 'library', 'skills', 'summarise-mail', 'SKILL.md'), 'utf8');
    expect(text).toBe('---\nname: summarise-mail\ndescription: Summarises a mail.\n---\n\nRead the mail.\nWrite three lines.\n');
    expect(r.harness.registry.getByName('news')?.skills).toBeUndefined();
    expect((await post(r, '/api/settings/skills/new', { name: 'summarise-mail', description: 'x' })).status).toBe(409);
    expect((await post(r, '/api/settings/skills/new', { name: 'Bad Name', description: 'x' })).data.error).toContain('lowercase letters and digits');
    expect((await post(r, '/api/settings/skills/new', { name: 'other', description: '' })).data.error).toContain('Write a description');
    expect((await post(r, '/api/settings/skills/new', { name: 'other', description: 'a\nb' })).data.error).toContain('one line');
    expect(changes(r)[0]).toMatchObject({ section: 'skills', action: 'add', target: 'summarise-mail' });
  });

  it('edits the SKILL.md after checking its front matter and its size', async () => {
    const r = await rig({ before: (root) => librarySkill(root, 'tidy', { 'ref/notes.md': 'notes' }) });
    const one = await get(r, '/api/settings/skills/tidy');
    expect(one.data.text).toBe(skillText('tidy'));
    expect(one.data.fileList.map((f: Json) => f.path)).toEqual(['SKILL.md', 'ref/notes.md']);
    expect((await post(r, '/api/settings/skills/tidy/text', { text: 'no front matter' })).status).toBe(400);
    expect((await post(r, '/api/settings/skills/tidy/text', { text: '---\nname: other\ndescription: x\n---\n' })).data.error).toContain('must be the name of the skill');
    expect((await post(r, '/api/settings/skills/tidy/text', { text: `---\ndescription: x\n---\n${'b'.repeat(101 * 1024)}` })).data.error).toContain('at most 102400 bytes');
    expect((await post(r, '/api/settings/skills/tidy/text', { text: skillText('tidy', 'New words.') })).status).toBe(200);
    expect((await get(r, '/api/settings/skills/tidy')).data.skill.description).toBe('New words.');
    expect((await get(r, '/api/settings/skills/gone')).status).toBe(404);
    expect((await get(r, '/api/settings/skills/..%2Fcore')).status).toBe(404);
  });

  it('switches a skill on and off for a mission through the registry, and not for a system mission whose manifest is part of the program', async () => {
    const r = await rig({ before: (root) => {
      librarySkill(root, 'tidy');
      librarySkill(root, 'broken', {}, 'no front matter');
    } });
    const m = create(r, 'news');
    const rows = (await get(r, '/api/settings/skills/tidy')).data.access as Json[];
    expect(rows.find((x) => x.id === 'sys-chat')).toMatchObject({ on: false, locked: expect.stringContaining('part of the program') });
    expect(rows.find((x) => x.id === m.id)).toMatchObject({ on: false, locked: null });
    const on = await post(r, `/api/settings/missions/${m.id}/skills`, { skill: 'tidy', on: true });
    expect(on).toMatchObject({ status: 200, data: { changed: true, mission: { version: 2 } } });
    expect(r.harness.registry.get(m.id)?.skills).toEqual(['tidy']);
    expect(changes(r)[0]).toMatchObject({ section: 'missions', action: 'skill-access', target: m.id, summary: expect.stringContaining('Switched the skill tidy of the library on for news. Now version 2.') });
    expect((await post(r, `/api/settings/missions/${m.id}/skills`, { skill: 'tidy', on: true })).data.changed).toBe(false);
    expect((await post(r, '/api/settings/missions/sys-chat/skills', { skill: 'tidy', on: true })).status).toBe(409);
    expect((await post(r, `/api/settings/missions/${m.id}/skills`, { skill: 'broken', on: true })).data.error).toContain('is not valid');
    const off = await post(r, `/api/settings/missions/${m.id}/skills`, { skill: 'tidy', on: false });
    expect(off.data.changed).toBe(true);
    expect(r.harness.registry.get(m.id)?.skills).toBeUndefined();
    expect(readFileSync(r.harness.paths.manifestFile(m.id), 'utf8')).not.toContain('skills:');
  });

  it('deletes a skill after its typed name, and removes it from the manifests that list it first', async () => {
    const r = await rig({ before: (root) => librarySkill(root, 'tidy') });
    const m = create(r, 'news', ['tidy']);
    const other = create(r, 'other');
    expect((await post(r, '/api/settings/skills/tidy/delete', { name: 'tid' })).status).toBe(400);
    const done = await post(r, '/api/settings/skills/tidy/delete', { name: 'tidy' });
    expect(done).toMatchObject({ status: 200, data: { ok: true, unlisted: ['news'] } });
    expect(existsSync(join(r.root, 'library', 'skills', 'tidy'))).toBe(false);
    expect(r.harness.registry.get(m.id)?.skills).toBeUndefined();
    expect(r.harness.registry.get(other.id)?.version).toBe(1);
    expect(changes(r)[0]).toMatchObject({ action: 'delete', summary: 'Deleted the skill tidy from the library. Removed it from news first.' });
  });

  it('shares a skill as a zip file of format mission-agent.skill, and adds it on another agent after the preview', async () => {
    const a = await rig({ before: (root) => librarySkill(root, 'tidy', { 'scripts/run.sh': 'echo hi\n' }) });
    const file = await shareSkill(a, 'tidy');
    expect(descriptorOf(file)).toMatchObject({ format: 'mission-agent.skill', format_version: 1, skill: { name: 'tidy', description: 'Does tidy.' } });
    expect([...zipContents(file).keys()]).toEqual(['mission-agent.json', 'SKILL.md', 'scripts/run.sh']);
    const b = await rig();
    const preview = await sendZip(b, '/api/settings/skills/import/preview', file);
    expect(preview.data.preview).toMatchObject({ name: 'tidy', description: 'Does tidy.', text: skillText('tidy'), taken: false, problems: [] });
    expect(preview.data.preview.files.map((f: Json) => f.path)).toEqual(['SKILL.md', 'scripts/run.sh']);
    expect(existsSync(join(b.root, 'library', 'skills', 'tidy'))).toBe(false);
    expect((await sendZip(b, '/api/settings/skills/import?name=other', file)).status).toBe(400);
    const added = await sendZip(b, '/api/settings/skills/import?name=tidy', file);
    expect(added).toMatchObject({ status: 200, data: { ok: true, name: 'tidy' } });
    expect(readFileSync(join(b.root, 'library', 'skills', 'tidy', 'scripts', 'run.sh'), 'utf8')).toBe('echo hi\n');
    // The name is taken now: the preview says so, and nothing is replaced.
    const again = await sendZip(b, '/api/settings/skills/import/preview', file);
    expect(again.data.preview).toMatchObject({ taken: true, problems: [expect.stringContaining('has a skill named tidy already')] });
    expect((await sendZip(b, '/api/settings/skills/import?name=tidy', file)).status).toBe(400);
    expect(readdirSync(join(b.root, 'state')).filter((n) => n.startsWith('skill-'))).toEqual([]);
  });

  it('refuses a file that is not a shared skill, is too large, or holds a hostile entry', async () => {
    const a = await rig({ before: (root) => librarySkill(root, 'tidy') });
    const file = await shareSkill(a, 'tidy');
    const refuse = async (bytes: Buffer) => (await sendZip(a, '/api/settings/skills/import/preview', bytes)).data.error as string;
    expect(await refuse(Buffer.from('hello'))).toContain('not a zip file');
    expect(await refuse(withDescriptor(file, (d) => void (d.format = 'mission-agent.tool')))).toContain('not a shared skill');
    expect(await refuse(withDescriptor(file, (d) => void (d.format_version = 2)))).toContain('format version 2');
    expect(await refuse(withDescriptor(file, (d) => void (d.skill = { name: '../core' })))).toContain('lowercase letters and digits');
    const entries = [...zipContents(file)];
    const hostile = (name: string) => {
      const bytes = rezip([...entries, [name, Buffer.from('x')]]);
      return withDescriptor(bytes, (d) => d.files.push({ path: name, size: 1, sha256: '2d711642b726b04401627ca9fbac32f5c8530fb1903cc4db02258717921a4881' }));
    };
    expect(await refuse(hostile('../escape.txt'))).toContain('"." or ".." part');
    expect(await refuse(hostile('/etc/passwd'))).toContain('absolute');
    expect(await refuse(hostile('.git/config'))).toContain('.git');
    expect(await refuse(handZip({ entries: [{ name: 'mission-agent.json', data: Buffer.from('{'), mode: 0o120777 }] }))).toContain('link');
    const big = Buffer.alloc(MAX_SKILL_SHARE_ZIP_BYTES + 1);
    const res = await fetch(`${a.base}/api/settings/skills/import/preview`, { method: 'POST', headers: { authorization: `Bearer ${a.token}`, 'content-type': 'application/zip' }, body: new Uint8Array(big) });
    expect(res.status).toBe(413);
    // A skill with more files than the limit.
    const extra: [string, Buffer][] = [];
    for (let i = 0; i < 200; i++) extra.push([`f/${i}`, Buffer.from('x')]);
    const many = withDescriptor(rezip([...entries, ...extra]), (d) => {
      for (const [path] of extra) d.files.push({ path, size: 1, sha256: '2d711642b726b04401627ca9fbac32f5c8530fb1903cc4db02258717921a4881' });
    });
    expect(await refuse(many)).toContain('202 entries, more than the limit of 201');
    // A front matter key that acts outside the gate.
    const hooks = Buffer.from('---\nname: tidy\ndescription: x\nhooks: {}\n---\n');
    const withHooks = withDescriptor(rezip([entries[0]!, ['SKILL.md', hooks]]), (d) => {
      d.files = [{ path: 'SKILL.md', size: hooks.length, sha256: createHash('sha256').update(hooks).digest('hex') }];
    });
    const p = await sendZip(a, '/api/settings/skills/import/preview', withHooks);
    expect(p.data.preview.problems.join(' ')).toContain('"hooks"');
  });
});

describe('the Skills group of the Access tab of a mission (chapter 5.2)', () => {
  it('lists every skill of the library with On or Off, and the own skills of the mission', async () => {
    const r = await rig({ before: (root) => {
      librarySkill(root, 'tidy');
      librarySkill(root, 'plan');
    } });
    const m = create(r, 'news', ['tidy']);
    mkdirSync(join(r.harness.paths.skillsDir(m.id), 'write'), { recursive: true });
    writeFileSync(join(r.harness.paths.skillsDir(m.id), 'write', 'SKILL.md'), skillText('write'));
    const access = await get(r, `/api/settings/missions/${m.id}/access`);
    expect(access.data.skills).toEqual({
      locked: null,
      library: [
        { name: 'plan', description: 'Does plan.', on: false, problems: [] },
        { name: 'tidy', description: 'Does tidy.', on: true, problems: [] },
      ],
      missing: [],
      own: ['write'],
    });
    const on = await post(r, `/api/settings/missions/${m.id}/skills`, { skill: 'plan', on: true });
    expect(on.data.skills.library.map((s: Json) => s.on)).toEqual([true, true]);
    expect(r.harness.registry.get(m.id)?.skills).toEqual(['tidy', 'plan']);
    expect((await post(r, `/api/settings/missions/${m.id}/skills`, { skill: 'gone', on: true })).data.error).toContain('no skill named gone');
    expect((await get(r, '/api/settings/missions/sys-chat/access')).data.skills.locked).toContain('part of the program');
  });

  it('copies an own skill to the library under a free name, gives it to no mission, and keeps the own copy', async () => {
    const r = await rig({ before: (root) => librarySkill(root, 'taken') });
    const m = create(r, 'news');
    for (const name of ['write', 'taken']) {
      mkdirSync(join(r.harness.paths.skillsDir(m.id), name), { recursive: true });
      writeFileSync(join(r.harness.paths.skillsDir(m.id), name, 'SKILL.md'), skillText(name));
    }
    const done = await post(r, `/api/settings/missions/${m.id}/skills/copy`, { skill: 'write' });
    expect(done).toMatchObject({ status: 200, data: { ok: true, name: 'write' } });
    expect(readFileSync(join(r.root, 'library', 'skills', 'write', 'SKILL.md'), 'utf8')).toBe(skillText('write'));
    expect(existsSync(join(r.harness.paths.skillsDir(m.id), 'write', 'SKILL.md'))).toBe(true);
    expect(r.harness.registry.get(m.id)?.skills).toBeUndefined();
    expect((await post(r, `/api/settings/missions/${m.id}/skills/copy`, { skill: 'taken' })).status).toBe(409);
    expect((await post(r, `/api/settings/missions/${m.id}/skills/copy`, { skill: 'gone' })).status).toBe(404);
    expect(changes(r)[0]).toMatchObject({ action: 'copy-to-library', target: 'write' });
  });
});

describe('the skills of the library in a shared mission (chapter 5.2)', () => {
  async function shareMission(r: PagesRig, id: string, choice: Json = {}): Promise<Buffer> {
    const res = await r.post(`/api/settings/missions/${id}/share`, choice);
    expect(res.status).toBe(200);
    return Buffer.from(await res.arrayBuffer());
  }

  it('puts the listed skills in library-skills/ with format version 6, unless the user leaves them out', async () => {
    const a = await rig({ before: (root) => {
      librarySkill(root, 'tidy', { 'ref/a.md': 'A' });
      librarySkill(root, 'plan');
    } });
    const m = create(a, 'news', ['tidy']);
    const file = await shareMission(a, m.id);
    expect(descriptorOf(file)).toMatchObject({ format_version: 6, contains: { library_skills: true }, library_skills: [{ name: 'tidy' }] });
    expect([...zipContents(file).keys()].filter((n) => n.startsWith('library-skills/'))).toEqual(['library-skills/tidy/SKILL.md', 'library-skills/tidy/ref/a.md']);
    const without = await shareMission(a, m.id, { librarySkills: false });
    expect(descriptorOf(without)).toMatchObject({ contains: { library_skills: false }, library_skills: [] });
    expect([...zipContents(without).keys()].some((n) => n.startsWith('library-skills/'))).toBe(false);
  });

  it('gives no skill without a tick, adds a ticked skill that is free here, and uses the one here when the name exists', async () => {
    const a = await rig({ before: (root) => {
      librarySkill(root, 'tidy');
      librarySkill(root, 'plan');
    } });
    const m = create(a, 'news', ['tidy', 'plan']);
    const file = await shareMission(a, m.id);
    // The second agent has a plan of its own, with other words.
    const b = await rig({ before: (root) => librarySkill(root, 'plan', {}, skillText('plan', 'Plans in another way.')) });
    const p = (await sendZip(b, '/api/settings/missions/import/preview', file)).data.preview;
    expect(p.layers['library-skills']).toMatchObject({ inFile: true, files: 2 });
    expect(p.librarySkills).toEqual([
      { name: 'tidy', description: 'Does tidy.', inFile: true, here: false, differs: false, problems: [], canGive: true, note: null },
      { name: 'plan', description: 'Plans in another way.', inFile: true, here: true, differs: true, problems: [], canGive: true, note: null },
    ]);
    const none = await sendZip(b, '/api/settings/missions/import?name=none', file);
    expect(none.status).toBe(200);
    expect(none.data.skillsGiven).toEqual([]);
    expect(b.harness.registry.get(none.data.mission.id)?.skills).toBeUndefined();
    expect(existsSync(join(b.root, 'library', 'skills', 'tidy'))).toBe(false);
    const both = await sendZip(b, '/api/settings/missions/import?name=both&skills=tidy,plan', file);
    expect(both.data).toMatchObject({ skillsGiven: ['tidy', 'plan'], skillsAdded: ['tidy'], skillsKept: ['plan'] });
    expect(b.harness.registry.get(both.data.mission.id)?.skills).toEqual(['tidy', 'plan']);
    expect(readFileSync(join(b.root, 'library', 'skills', 'plan', 'SKILL.md'), 'utf8')).toContain('Plans in another way.');
    expect(readFileSync(join(b.root, 'library', 'skills', 'tidy', 'SKILL.md'), 'utf8')).toBe(skillText('tidy'));
    // A skill that only the file holds needs its layer.
    expect((await sendZip(b, '/api/settings/missions/import?name=c&skills=tidy&layers=skills', file)).status).toBe(200);
    const c = await rig();
    expect((await sendZip(c, '/api/settings/missions/import?name=c&skills=tidy&layers=skills', file)).data.error).toContain('Tick "Skills of the library"');
    expect((await sendZip(c, '/api/settings/missions/import?name=c&skills=other', file)).data.error).toContain('does not list the skill other');
  });

  it('reads a file of version 4, which holds no skill of the library, and refuses library-skills/ in it', async () => {
    const a = await rig();
    const m = create(a, 'news');
    const file = await shareMission(a, m.id);
    const v4 = withDescriptor(file, (d) => {
      d.format_version = 4;
      delete d.library_skills;
      delete d.contains.library_skills;
    });
    const p = await sendZip(a, '/api/settings/missions/import/preview', v4);
    expect(p.status).toBe(200);
    expect(p.data.preview).toMatchObject({ formatVersion: 4, librarySkills: [], layers: { 'library-skills': { inFile: false } } });
    const sneaky = withDescriptor(rezip([...zipContents(v4), ['library-skills/x/SKILL.md', Buffer.from('x')]]), (d) => {
      d.files.push({ path: 'library-skills/x/SKILL.md', size: 1, sha256: '2d711642b726b04401627ca9fbac32f5c8530fb1903cc4db02258717921a4881' });
    });
    expect((await sendZip(a, '/api/settings/missions/import/preview', sneaky)).data.error).toContain('holds no skills of the library');
  });
});

describe('the move of core/skills/ at the start of version 0.2.11 (§E.2.3)', () => {
  it('moves the core skills to the library, and every mission with a manifest file keeps them', async () => {
    const r = await rig({ before: (root) => {
      const dir = join(root, 'core', 'skills', 'tidy');
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, 'SKILL.md'), skillText('tidy'));
      mkdirSync(join(root, 'missions', 'news'), { recursive: true });
      writeFileSync(
        join(root, 'missions', 'news', 'manifest.yaml'),
        'format: 2\nid: m_k7q3zp2xw9ha\nname: news\ndescription: News   # kept\nversion: 3\nstatus: active\n\ntriggers:\n  - use: trigger:chat\n\ntools: []\n\ncontext:\n  instructions: x\n\nsignals: []\ngates: []\n',
      );
    } });
    const paths = pathsFor(r.root);
    expect(existsSync(paths.legacyCoreSkillsDir)).toBe(false);
    expect(existsSync(join(paths.librarySkillDir('tidy'), 'SKILL.md'))).toBe(true);
    const news = r.harness.registry.get('m_k7q3zp2xw9ha');
    expect(news).toMatchObject({ version: 3, skills: ['tidy'] });
    expect(readFileSync(paths.manifestFile('m_k7q3zp2xw9ha'), 'utf8')).toContain('description: News # kept');
    expect(r.harness.registry.get('sys-general')?.skills).toEqual(['tidy']);
    expect(r.harness.registry.get('sys-chat')?.skills).toBeUndefined();
    const rows = changes(r).filter((c) => c.action === 'skills-moved');
    expect(rows.map((c) => c.target).sort()).toEqual(['m_k7q3zp2xw9ha', 'sys-general']);
    expect(r.logs.some((l) => l.includes('The skills tidy moved to library/skills/.'))).toBe(true);
  });
});

describe('the Skills page in the browser (chapter 5.4)', () => {
  const SETTINGS = [COMMON_JS, SETTINGS_JS, SETTINGS_MISSIONS_JS, SETTINGS_MEMORY_JS, SETTINGS_TOOLS_JS, SETTINGS_SKILLS_JS, SETTINGS_MCP_JS, SETTINGS_RECORDS_JS, SETTINGS_START_JS];
  const page = (r: PagesRig, path: string) => runPageScript(r, SETTINGS, { location: { assign: () => undefined, href: '', pathname: path } });

  it('shows the list in the Library group, and switches a skill on in the Access tab of a mission', async () => {
    const r = await rig({ before: (root) => librarySkill(root, 'tidy') });
    const m = create(r, 'news');
    const list = await page(r, '/settings/library/skills');
    await list.waitForText('tidy');
    expect(list.text()).toContain('+ New');
    const tile = list.find((n) => n.tagName === 'A' && n.getAttribute('href') === '/settings/library/skills/tidy');
    expect(tile).toBeDefined();
    await tile!.fire('click');
    await list.waitForText('Does tidy.');
    const access = await page(r, `/settings/missions/${m.id}/access`);
    await access.waitForText('Its own skills');
    const select = access.byId('access-skill-0');
    select.value = 'on';
    await select.fire('change');
    await access.waitForText('The skill tidy is on.');
    expect(r.harness.registry.get(m.id)?.skills).toEqual(['tidy']);
  });

  it('shows the whole SKILL.md and the trust warning before it adds a skill from a file', async () => {
    const a = await rig({ before: (root) => librarySkill(root, 'tidy') });
    const file = await shareSkill(a, 'tidy');
    const b = await rig();
    const p = await page(b, '/settings/library/skills/new');
    await p.waitForText('Add from a file');
    const input = p.byId('skill-file');
    input.files = [new Blob([new Uint8Array(file)], { type: 'application/zip' })];
    await input.fire('change');
    await p.waitForText('Read it before you add it.');
    expect(p.text()).toContain('its files may hold scripts');
    expect(p.text()).toContain('Steps for tidy.');
    await p.find((n) => n.tagName === 'BUTTON' && n.textContent === 'Add this skill')!.fire('click');
    await p.waitForText('is added from the shared file');
    expect(existsSync(join(b.root, 'library', 'skills', 'tidy', 'SKILL.md'))).toBe(true);
  });
});
