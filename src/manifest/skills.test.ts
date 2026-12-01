import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { defaultConfig } from '../config/defaults.js';
import { initRootFolder } from '../config/init-root.js';
import { pathsFor, type Paths } from '../paths.js';
import { oweSkillsToManifests, owedSkillsFile } from '../skills/index.js';
import type { Manifest, ManifestDraft } from '../types.js';
import { createMissionRegistry, ManifestValidationError, type MissionRegistryOptions, type WatchingMissionRegistry } from './registry.js';
import { parseManifest } from './schema.js';
import { CODE_MANIFESTS } from './system.js';
import { EXAMPLE_YAML, fakeCatalog } from './test-helpers.js';

/** The key `skills` of a manifest (§A.3, §A.4), and the names that the move of 0.2.11 owes to the manifests (§E.2.3). */

const ID = 'm_k7q3zp2xw9ha';

let tmp: string;
let paths: Paths;
let memory: Map<string, string>;
let logs: string[];
let library: string[];
let registries: WatchingMissionRegistry[];

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), 'manifest-skills-'));
  paths = pathsFor(join(tmp, 'root'));
  initRootFolder(paths);
  memory = new Map();
  logs = [];
  library = ['tidy', 'plan'];
  registries = [];
});
afterEach(() => {
  for (const r of registries) r.stopWatching();
  rmSync(tmp, { recursive: true, force: true });
});

function makeRegistry(extra: Partial<MissionRegistryOptions> = {}): WatchingMissionRegistry {
  const r = createMissionRegistry({
    paths,
    catalog: fakeCatalog(),
    config: () => defaultConfig('Ada'),
    codeManifests: CODE_MANIFESTS,
    memory: { get: (k) => memory.get(k), set: (k, v) => void memory.set(k, v) },
    log: (t) => logs.push(t),
    librarySkills: () => library,
    ...extra,
  });
  registries.push(r);
  return r;
}

function draft(over: Partial<ManifestDraft> = {}): ManifestDraft {
  return { name: 'news', description: 'News', triggers: [{ use: 'trigger:chat' }], tools: [], context: { instructions: 'x' }, signals: [], gates: [], ...over };
}

function writeMission(folder: string, text: string): string {
  const dir = join(paths.missionsDir, folder);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'manifest.yaml'), text);
  return join(dir, 'manifest.yaml');
}

const parse = (text: string): { ok: boolean; manifest?: Manifest; errors: string[] } => {
  const r = parseManifest(text, 'manifest.yaml');
  return r.ok ? { ok: true, manifest: r.manifest, errors: [] } : { ok: false, errors: r.errors };
};

describe('the key skills of a manifest', () => {
  it('is optional, holds names of skills, and an empty list is the same as none', () => {
    expect(parse(EXAMPLE_YAML).manifest?.skills).toBeUndefined();
    const withSkills = parse(EXAMPLE_YAML.replace('context:', 'skills:\n  - tidy\n  - summarise-mail\n\ncontext:'));
    expect(withSkills.ok).toBe(true);
    expect(withSkills.manifest?.skills).toEqual(['tidy', 'summarise-mail']);
    const empty = parse(EXAMPLE_YAML.replace('context:', 'skills: []\n\ncontext:'));
    expect(empty.ok).toBe(true);
    expect(empty.manifest?.skills).toBeUndefined();
  });

  it('refuses a name that is not the name of a skill, and a name listed twice', () => {
    const bad = parse(EXAMPLE_YAML.replace('context:', 'skills:\n  - Not A Name\n\ncontext:'));
    expect(bad.ok).toBe(false);
    expect(bad.errors.join(' ')).toContain('skills');
    const registry = makeRegistry();
    expect(() => registry.create(draft({ skills: ['tidy', 'tidy'] }))).toThrow(ManifestValidationError);
    try {
      registry.create(draft({ skills: ['tidy', 'tidy'] }));
    } catch (err) {
      expect((err as ManifestValidationError).problems.join(' ')).toContain('skills[1] "tidy" is listed twice.');
    }
  });

  it('refuses to add a skill that the library does not have, and keeps one that is already listed and now missing', () => {
    const registry = makeRegistry();
    expect(() => registry.create(draft({ skills: ['gone'] }))).toThrow(/"gone" is not a skill of the library\. The library has plan, tidy\./);
    const m = registry.create(draft({ skills: ['tidy'] }));
    expect(m.skills).toEqual(['tidy']);
    expect(readFileSync(paths.manifestFile(m.id), 'utf8')).toMatch(/skills:\n {2}- tidy\n/);
    // The user deletes the skill tidy from the library. The mission still loads, and an edit keeps the name.
    library = ['plan'];
    registry.reload();
    expect(registry.get(m.id)?.skills).toEqual(['tidy']);
    const edited = registry.edit(m.id, { description: 'Other' });
    expect(edited.skills).toEqual(['tidy']);
    expect(() => registry.edit(m.id, { skills: ['tidy', 'gone'] })).toThrow(/"gone" is not a skill of the library/);
    // An empty list removes the key.
    const none = registry.edit(m.id, { skills: undefined });
    expect(none.skills).toBeUndefined();
    expect(readFileSync(paths.manifestFile(m.id), 'utf8')).not.toContain('skills:');
  });

  it('installs a mission with only the skills that the caller names', () => {
    const registry = makeRegistry();
    const src = join(tmp, 'src');
    mkdirSync(src);
    writeFileSync(join(src, 'manifest.yaml'), EXAMPLE_YAML.replace('tools:\n  - tool:gmail\n  - tool:calendar\n', 'tools: []\n').replace(/^gates:[\s\S]*?\n\nmodel/m, 'gates: []\n\nmodel').replace('context:', 'skills:\n  - tidy\n  - plan\n\ncontext:'));
    const added = registry.install(src, { access: { kind: 'none' }, skills: ['plan'] });
    expect(added.skills).toEqual(['plan']);
  });
});

describe('the skills owed to the manifests after the move (§E.2.3)', () => {
  const MANIFEST = `format: 2\nid: ${ID}\nname: news   # my news mission\ndescription: News\nversion: 7\nstatus: active\n\ntriggers:\n  - use: trigger:chat\n\ntools: []\n\ncontext:\n  instructions: Read the news.\n\nsignals: []\ngates: []\n`;

  it('adds each name once, keeps the version and the comments, and calls back once', () => {
    const file = writeMission('news', MANIFEST);
    oweSkillsToManifests(paths, ['tidy', 'plan']);
    const granted: [string, string, string[]][] = [];
    const registry = makeRegistry({ owedSkills: owedSkillsFile(paths), onSkillsGranted: (m, source, added) => void granted.push([m.id, source, added]) });
    registry.reload();
    const m = registry.get(ID) as Manifest;
    expect(m.skills).toEqual(['tidy', 'plan']);
    expect(m.version).toBe(7);
    const text = readFileSync(file, 'utf8');
    // The comment stays. The YAML writer sets one space before it.
    expect(text).toContain('name: news # my news mission');
    expect(text).toMatch(/skills:\n {2}- tidy\n {2}- plan\n/);
    // The general agent has a manifest file too, so it gets the names as well.
    expect(granted.sort()).toEqual([
      [ID, expect.stringContaining('manifest.yaml'), ['tidy', 'plan']],
      ['sys-general', 'missions/sys-general/manifest.yaml', ['tidy', 'plan']],
    ]);
    // Nothing is owed any more: a second scan and a second registry add nothing.
    registry.reload();
    makeRegistry({ owedSkills: owedSkillsFile(paths), onSkillsGranted: (m2, source, added) => void granted.push([m2.id, source, added]) }).reload();
    expect(granted).toHaveLength(2);
    expect(registry.get(ID)?.version).toBe(7);
    expect(JSON.parse(readFileSync(paths.skillsOwedFile, 'utf8')).owed).toEqual({});
  });

  it('adds only the names that the manifest does not list yet', () => {
    writeMission('news', MANIFEST.replace('context:', 'skills:\n  - tidy\n\ncontext:'));
    oweSkillsToManifests(paths, ['tidy', 'plan']);
    const registry = makeRegistry({ owedSkills: owedSkillsFile(paths) });
    registry.reload();
    expect(registry.get(ID)?.skills).toEqual(['tidy', 'plan']);
  });

  it('gives the names to a manifest that does not load at the move, when it loads later', () => {
    const file = writeMission('news', MANIFEST.replace('description: News\n', ''));
    oweSkillsToManifests(paths, ['tidy']);
    const registry = makeRegistry({ owedSkills: owedSkillsFile(paths) });
    registry.reload();
    expect(registry.get(ID)).toBeUndefined();
    expect(JSON.parse(readFileSync(paths.skillsOwedFile, 'utf8')).owed).toEqual({ [ID]: ['tidy'] });
    // The user corrects the manifest. A later scan loads it with the skill.
    writeFileSync(file, MANIFEST);
    registry.reload();
    expect(registry.get(ID)?.skills).toEqual(['tidy']);
    expect(registry.get(ID)?.version).toBe(7);
    expect(JSON.parse(readFileSync(paths.skillsOwedFile, 'utf8')).owed).toEqual({});
  });

  it('gives the names to the general agent, and none to the system missions whose manifest is part of the program', () => {
    oweSkillsToManifests(paths, ['tidy']);
    const registry = makeRegistry({ owedSkills: owedSkillsFile(paths) });
    registry.reload();
    expect(registry.get('sys-general')?.skills).toEqual(['tidy']);
    expect(registry.get('sys-chat')?.skills).toBeUndefined();
    expect(registry.get('sys-mission-admin')?.skills).toBeUndefined();
  });

  it('adds the names in memory only when the registry may not write files, and keeps them owed', () => {
    writeMission('news', MANIFEST);
    oweSkillsToManifests(paths, ['tidy']);
    const registry = makeRegistry({ owedSkills: owedSkillsFile(paths), convertFiles: false });
    registry.reload();
    expect(registry.get(ID)?.skills).toEqual(['tidy']);
    expect(readFileSync(join(paths.missionsDir, 'news', 'manifest.yaml'), 'utf8')).not.toContain('skills:');
    expect(JSON.parse(readFileSync(paths.skillsOwedFile, 'utf8')).owed).toEqual({ [ID]: ['tidy'], 'sys-general': ['tidy'] });
  });
});
