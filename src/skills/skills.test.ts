import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { pathsFor, type Paths } from '../paths.js';
import {
  checkSkillText,
  installSkill,
  isSkillName,
  librarySkillPrefix,
  listLibrarySkills,
  MAX_SKILL_FILES,
  newSkillText,
  oweSkillsToManifests,
  owedSkillsFile,
  prepareRunSkills,
  readLibrarySkill,
  saveSkillText,
  validLibrarySkillNames,
} from './index.js';

/** The skills of the library (§A.3): the names, the checks, the copy for a run and the names owed after the move. */

let tmp: string;
let paths: Paths;
const ID = 'm_k7q3zp2xw9ha';

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), 'skills-'));
  paths = pathsFor(join(tmp, 'root'));
  mkdirSync(paths.librarySkillsDir, { recursive: true });
});
afterEach(() => rmSync(tmp, { recursive: true, force: true }));

function skill(name: string, text = `---\nname: ${name}\ndescription: Does ${name}.\n---\n\nSteps for ${name}.\n`, extra: Record<string, string> = {}): string {
  const dir = paths.librarySkillDir(name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'SKILL.md'), text);
  for (const [path, content] of Object.entries(extra)) {
    mkdirSync(join(dir, path, '..'), { recursive: true });
    writeFileSync(join(dir, path), content);
  }
  return dir;
}

describe('the name of a skill', () => {
  it('is lowercase letters and digits with single hyphens, at most 64 characters', () => {
    for (const ok of ['tidy', 'summarise-mail', 'a1-b2', 'x'.repeat(64)]) expect(isSkillName(ok), ok).toBe(true);
    for (const bad of ['', 'Tidy', 'two--hyphens', '-start', 'end-', 'with space', 'dot.name', 'x'.repeat(65), '../up', 42]) expect(isSkillName(bad), String(bad)).toBe(false);
  });

  it('gives the library skills of a mission named library another plugin folder', () => {
    expect(librarySkillPrefix('news')).toBe('library');
    expect(librarySkillPrefix('library')).toBe('library-skills');
  });
});

describe('the SKILL.md of a library skill', () => {
  it('needs front matter with a one-line description, and a name equal to the folder', () => {
    expect(checkSkillText('---\nname: tidy\ndescription: Tidies.\n---\nBody\n', 'tidy')).toEqual({ ok: true, front: { name: 'tidy', description: 'Tidies.' } });
    expect(checkSkillText('---\ndescription: Tidies.\n---\n', 'tidy').ok).toBe(true);
    expect(checkSkillText('No front matter', 'tidy')).toMatchObject({ ok: false, problems: [expect.stringContaining('must start with front matter')] });
    expect(checkSkillText('---\ndescription: x\n', 'tidy')).toMatchObject({ ok: false, problems: [expect.stringContaining('no closing line')] });
    expect(checkSkillText('---\nname: other\ndescription: x\n---\n', 'tidy')).toMatchObject({ ok: false, problems: [expect.stringContaining('must be the name of the skill')] });
    expect(checkSkillText('---\nname: tidy\n---\n', 'tidy')).toMatchObject({ ok: false, problems: [expect.stringContaining('needs a description')] });
    expect(checkSkillText(`---\ndescription: ${'d'.repeat(1025)}\n---\n`, 'tidy')).toMatchObject({ ok: false, problems: [expect.stringContaining('1024')] });
    expect(checkSkillText(`---\ndescription: x\n---\n${'b'.repeat(100 * 1024)}`, 'tidy')).toMatchObject({ ok: false, problems: [expect.stringContaining('at most 102400 bytes')] });
  });

  it('refuses the keys that would act outside the gate, such as hooks and allowed-tools', () => {
    const hooks = checkSkillText('---\nname: tidy\ndescription: x\nhooks:\n  PreToolUse: []\nallowed-tools: Bash\n---\n', 'tidy');
    expect(hooks.ok).toBe(false);
    if (!hooks.ok) expect(hooks.problems.join(' ')).toMatch(/"hooks".*"allowed-tools"/);
  });

  it('writes a new text with its front matter, which passes the check', () => {
    const text = newSkillText('tidy', 'Tidies: the inbox, "now".', 'Step one.\r\nStep two.');
    expect(text.startsWith('---\nname: tidy\ndescription: ')).toBe(true);
    expect(checkSkillText(text, 'tidy')).toEqual({ ok: true, front: { name: 'tidy', description: 'Tidies: the inbox, "now".' } });
  });
});

describe('the skills of the library', () => {
  it('lists every folder, valid or not, with its problems', () => {
    skill('tidy');
    skill('broken', 'no front matter');
    mkdirSync(paths.librarySkillDir('empty'));
    mkdirSync(join(paths.librarySkillsDir, 'Bad Name'));
    const list = listLibrarySkills(paths);
    expect(list.map((s) => [s.name, s.problems.length === 0])).toEqual([
      ['Bad Name', false],
      ['broken', false],
      ['empty', false],
      ['tidy', true],
    ]);
    expect(validLibrarySkillNames(paths)).toEqual(['tidy']);
    expect(list.find((s) => s.name === 'tidy')).toMatchObject({ description: 'Does tidy.', files: [{ path: 'SKILL.md' }] });
  });

  it('refuses a link and more files than the limit', () => {
    const dir = skill('linked');
    symlinkSync('/etc/hosts', join(dir, 'hosts'));
    expect(readLibrarySkill(dir, 'linked').problems.join(' ')).toContain('is a link');
    const many: Record<string, string> = {};
    for (let i = 0; i <= MAX_SKILL_FILES; i++) many[`f/${i}.txt`] = 'x';
    expect(readLibrarySkill(skill('many', undefined, many), 'many').problems.join(' ')).toContain(`more than ${MAX_SKILL_FILES} files`);
  });

  it('installs a skill through a staging folder, and never replaces one', () => {
    const done = installSkill(paths, 'tidy', { files: [{ path: 'SKILL.md', content: Buffer.from(newSkillText('tidy', 'Tidies.', 'x')) }, { path: 'ref/a.md', content: Buffer.from('A') }] });
    expect(done).toEqual({ ok: true, value: { files: 2 } });
    expect(readFileSync(join(paths.librarySkillDir('tidy'), 'ref', 'a.md'), 'utf8')).toBe('A');
    expect(installSkill(paths, 'tidy', { files: [{ path: 'SKILL.md', content: Buffer.from('x') }] })).toMatchObject({ ok: false, error: expect.stringContaining('already') });
    expect(installSkill(paths, 'bad', { files: [{ path: 'SKILL.md', content: Buffer.from('no front') }] })).toMatchObject({ ok: false });
    expect(existsSync(paths.librarySkillDir('bad'))).toBe(false);
    expect(readdirSync(paths.stateDir).filter((n) => n.startsWith('skill-'))).toEqual([]);
  });

  it('saves a new SKILL.md only after the check', () => {
    skill('tidy');
    expect(saveSkillText(paths, 'tidy', 'no front matter')).toMatchObject({ ok: false });
    expect(readFileSync(join(paths.librarySkillDir('tidy'), 'SKILL.md'), 'utf8')).toContain('Does tidy.');
    expect(saveSkillText(paths, 'tidy', '---\nname: tidy\ndescription: New.\n---\nNew steps.\n')).toMatchObject({ ok: true });
    expect(readLibrarySkill(paths.librarySkillDir('tidy'), 'tidy').description).toBe('New.');
    expect(saveSkillText(paths, 'gone', '---\ndescription: x\n---\n')).toMatchObject({ ok: false, error: expect.stringContaining('no skill named gone') });
  });
});

describe('the library skills of a run (§A.3, §C)', () => {
  const pluginSkills = (prefix = 'library') => readdirSync(join(paths.runSkillsDir(ID), prefix, 'skills')).sort();

  it('copies exactly the skills that the manifest lists, as one plugin named library', () => {
    skill('tidy', undefined, { 'ref/notes.md': 'notes' });
    skill('plan');
    skill('other');
    const r = prepareRunSkills(paths, { id: ID, skills: ['tidy', 'plan'] });
    expect(r.plugin).toBe(join(paths.runSkillsDir(ID), 'library'));
    expect(r.prefix).toBe('library');
    expect(r.given).toEqual(['plan', 'tidy']);
    expect(pluginSkills()).toEqual(['plan', 'tidy']);
    expect(readFileSync(join(r.plugin as string, 'skills', 'tidy', 'ref', 'notes.md'), 'utf8')).toBe('notes');
  });

  it('copies a skill again when its files change, removes one that is no longer listed, and changes the stamp', () => {
    skill('tidy');
    skill('plan');
    const first = prepareRunSkills(paths, { id: ID, skills: ['tidy', 'plan'] });
    const same = prepareRunSkills(paths, { id: ID, skills: ['plan', 'tidy'] });
    expect(same.stamp).toBe(first.stamp);
    writeFileSync(join(paths.librarySkillDir('tidy'), 'SKILL.md'), '---\nname: tidy\ndescription: Changed.\n---\nNew.\n');
    const changed = prepareRunSkills(paths, { id: ID, skills: ['tidy', 'plan'] });
    expect(changed.stamp).not.toBe(first.stamp);
    expect(readFileSync(join(changed.plugin as string, 'skills', 'tidy', 'SKILL.md'), 'utf8')).toContain('Changed.');
    const fewer = prepareRunSkills(paths, { id: ID, skills: ['plan'] });
    expect(pluginSkills()).toEqual(['plan']);
    expect(fewer.stamp).not.toBe(changed.stamp);
  });

  it('gives no plugin and removes the folder when the manifest lists none', () => {
    skill('tidy');
    prepareRunSkills(paths, { id: ID, skills: ['tidy'] });
    const none = prepareRunSkills(paths, { id: ID });
    expect(none.plugin).toBeUndefined();
    expect(none.given).toEqual([]);
    expect(existsSync(paths.runSkillsDir(ID))).toBe(false);
  });

  it('leaves out a listed skill that is missing or not valid, and says which', () => {
    skill('tidy');
    skill('broken', '---\nname: broken\ndescription: x\nhooks: {}\n---\n');
    const r = prepareRunSkills(paths, { id: ID, skills: ['tidy', 'gone', 'broken'] });
    expect(r.given).toEqual(['tidy']);
    expect(r.missing).toEqual(['gone']);
    expect(r.broken).toEqual([{ name: 'broken', problem: expect.stringContaining('"hooks"') }]);
    expect(pluginSkills()).toEqual(['tidy']);
  });

  it('uses the plugin folder library-skills for a mission whose folder is named library, and removes the other folder', () => {
    skill('tidy');
    prepareRunSkills(paths, { id: ID, skills: ['tidy'] });
    paths.missionFolders.set(ID, 'library');
    try {
      const r = prepareRunSkills(paths, { id: ID, skills: ['tidy'] });
      expect(r.prefix).toBe('library-skills');
      expect(readdirSync(paths.runSkillsDir(ID))).toEqual(['library-skills']);
      expect(pluginSkills('library-skills')).toEqual(['tidy']);
    } finally {
      paths.missionFolders.delete(ID);
    }
  });
});

describe('the skill names owed to the manifests after the move (§E.2.3)', () => {
  function manifestFile(folder: string, text: string): void {
    mkdirSync(join(paths.missionsDir, folder), { recursive: true });
    writeFileSync(join(paths.missionsDir, folder, 'manifest.yaml'), text);
  }

  it('owes the names to every manifest file, by id or by folder, and not to a system mission whose manifest is part of the program', () => {
    manifestFile('news', 'id: m_aaaaaaaaaaaa\nname: news\n');
    manifestFile('sys-general', 'id: sys-general\nname: sys-general\n');
    manifestFile('sys-chat', 'id: sys-chat\n');
    manifestFile('broken', 'name: [not closed\n');
    mkdirSync(join(paths.missionsDir, 'no-manifest'));
    expect(oweSkillsToManifests(paths, ['tidy', 'Bad Name', 'plan'])).toBe(3);
    const owed = owedSkillsFile(paths);
    expect(owed.take('m_aaaaaaaaaaaa', 'news')).toEqual(['tidy', 'plan']);
    expect(owed.take('sys-general', 'sys-general')).toEqual(['tidy', 'plan']);
    expect(owed.take('sys-chat', 'sys-chat')).toEqual([]);
    // A manifest whose id cannot be read is known by its folder.
    expect(owed.take('m_bbbbbbbbbbbb', 'broken')).toEqual(['tidy', 'plan']);
    owed.done('m_aaaaaaaaaaaa', 'news');
    expect(owed.take('m_aaaaaaaaaaaa', 'news')).toEqual([]);
    expect(JSON.parse(readFileSync(paths.skillsOwedFile, 'utf8')).owed).toEqual({ 'sys-general': ['tidy', 'plan'], 'folder:broken': ['tidy', 'plan'] });
    // A second move adds its names once.
    oweSkillsToManifests(paths, ['tidy', 'extra']);
    expect(owed.take('sys-general', 'sys-general')).toEqual(['tidy', 'plan', 'extra']);
  });
});
