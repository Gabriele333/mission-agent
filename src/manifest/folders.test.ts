import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { defaultConfig } from '../config/defaults.js';
import { initRootFolder } from '../config/init-root.js';
import { pathsFor, type Paths } from '../paths.js';
import type { ManifestDraft, MissionId } from '../types.js';
import { folderNameProblem, RESERVED_MISSION_NAMES } from './ids.js';
import { OVERVIEW_LINE } from './overview.js';
import { createMissionRegistry, ManifestValidationError, type FolderMoves, type MissionRegistryOptions, type WatchingMissionRegistry } from './registry.js';
import { CODE_MANIFESTS } from './system.js';
import { EXAMPLE_YAML, fakeCatalog } from './test-helpers.js';

/** The folder of a mission follows its name (§A.4), and its overview note and INDEX.md follow the manifest (§E.2.3). */

const EXAMPLE_ID = 'm_k7q3zp2xw9ha';
const OTHER_ID = 'm_2vx8qm4rt6pc';

let root: string;
let paths: Paths;
let memory: Map<string, string>;
let logs: string[];
let moved: { id: MissionId; from: string; to: string }[];
let registries: WatchingMissionRegistry[];

function makeRegistry(extra: Partial<MissionRegistryOptions> = {}): WatchingMissionRegistry {
  const r = createMissionRegistry({
    paths,
    catalog: fakeCatalog(),
    config: () => defaultConfig('Ada'),
    codeManifests: CODE_MANIFESTS,
    memory: { get: (k) => memory.get(k), set: (k, v) => void memory.set(k, v) },
    log: (t) => logs.push(t),
    onFolderMoved: (id, from, to) => void moved.push({ id, from, to }),
    ...extra,
  });
  registries.push(r);
  return r;
}

const missions = (...parts: string[]) => join(root, 'missions', ...parts);

/** A mission folder of the layout of 0.2.8: named after the id, with its parts. */
function legacyFolder(id: string, yaml: string): void {
  mkdirSync(missions(id, 'memory'), { recursive: true });
  mkdirSync(missions(id, 'data'), { recursive: true });
  mkdirSync(missions(id, 'skills', 'write'), { recursive: true });
  writeFileSync(missions(id, 'manifest.yaml'), yaml);
  writeFileSync(missions(id, 'memory', 'MEMORY.md'), '- [Topics](topics.md): what to follow\n');
  writeFileSync(missions(id, 'memory', 'topics.md'), 'science\n');
  writeFileSync(missions(id, 'data', 'list.csv'), 'a,b\n');
  writeFileSync(missions(id, 'skills', 'write', 'SKILL.md'), '# Write\n');
}

function draft(overrides: Partial<ManifestDraft> = {}): ManifestDraft {
  return {
    name: 'news-curator',
    description: 'Curates my news every morning',
    triggers: [{ use: 'trigger:cron', at: '0 7 * * *' }, { use: 'trigger:chat' }],
    tools: ['tool:web_search'],
    context: { instructions: 'You curate my news.\nDone well means: five good links.\n' },
    signals: ['signal:message.rated'],
    gates: [
      { use: 'gate:allow', for: 'action:web.search' },
      { use: 'gate:require_approval', for: 'action:email.send', note: 'ask me first' },
    ],
    ...overrides,
  };
}

/** Every file below a folder, as relative paths with their bytes. */
function filesIn(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (rel: string) => {
    for (const e of readdirSync(join(dir, rel), { withFileTypes: true })) {
      const p = rel === '' ? e.name : `${rel}/${e.name}`;
      if (e.isDirectory()) walk(p);
      else out[p] = readFileSync(join(dir, p), 'utf8');
    }
  };
  walk('');
  return out;
}

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'mission-agent-folders-')));
  paths = pathsFor(root);
  initRootFolder(paths);
  memory = new Map();
  logs = [];
  moved = [];
  registries = [];
});
afterEach(() => {
  for (const r of registries) r.stopWatching();
  rmSync(root, { recursive: true, force: true });
});

describe('the lookup of a mission folder (§A.4)', () => {
  it('gives a system mission its id as folder, and an unknown id the folder of 0.2.8', () => {
    expect(paths.missionDir('sys-general')).toBe(missions('sys-general'));
    expect(paths.missionDir('sys-chat')).toBe(missions('sys-chat'));
    expect(paths.missionDir(EXAMPLE_ID)).toBe(missions(EXAMPLE_ID));
    expect(paths.archivedMemoryDir('sys-general')).toBe(join(root, 'archive', 'memory', 'sys-general'));
  });

  it('reads every path of a user mission through the table that the registry fills', () => {
    legacyFolder(EXAMPLE_ID, EXAMPLE_YAML);
    makeRegistry().reload();
    expect(paths.missionFolderName(EXAMPLE_ID)).toBe('inbox-curator');
    expect(paths.missionDir(EXAMPLE_ID)).toBe(missions('inbox-curator'));
    expect(paths.manifestFile(EXAMPLE_ID)).toBe(missions('inbox-curator', 'manifest.yaml'));
    expect(paths.memoryDir(EXAMPLE_ID)).toBe(missions('inbox-curator', 'memory'));
    expect(paths.memoryIndexFile(EXAMPLE_ID)).toBe(missions('inbox-curator', 'memory', 'MEMORY.md'));
    expect(paths.dataDir(EXAMPLE_ID)).toBe(missions('inbox-curator', 'data'));
    expect(paths.skillsDir(EXAMPLE_ID)).toBe(missions('inbox-curator', 'skills'));
    expect(paths.overviewNoteFile(EXAMPLE_ID)).toBe(missions('inbox-curator', 'inbox-curator.md'));
    expect(paths.archivedMemoryDir(EXAMPLE_ID)).toBe(join(root, 'archive', 'memory', 'inbox-curator'));
    expect(paths.newMissionDir('other')).toBe(missions('other'));
  });

  it('shares one table between every Paths of the same root, and with a Paths that is given the table', () => {
    legacyFolder(EXAMPLE_ID, EXAMPLE_YAML);
    makeRegistry().reload();
    expect(pathsFor(root).missionDir(EXAMPLE_ID)).toBe(missions('inbox-curator'));
    expect(pathsFor(`${root}/`).missionDir(EXAMPLE_ID)).toBe(missions('inbox-curator'));
    const other = pathsFor('/elsewhere/root', paths.missionFolders);
    expect(other.missionDir(EXAMPLE_ID)).toBe('/elsewhere/root/missions/inbox-curator');
    expect(pathsFor('/elsewhere/root2').missionDir(EXAMPLE_ID)).toBe(`/elsewhere/root2/missions/${EXAMPLE_ID}`);
  });
});

describe('the move of a folder of 0.2.8 (§A.4)', () => {
  it('moves each id folder to the name, with every file and the same bytes, and moves its archived notes', () => {
    legacyFolder(EXAMPLE_ID, EXAMPLE_YAML);
    mkdirSync(join(root, 'archive', 'memory', EXAMPLE_ID), { recursive: true });
    writeFileSync(join(root, 'archive', 'memory', EXAMPLE_ID, 'old.md'), 'old note\n');
    writeFileSync(join(root, 'archive', 'memory', EXAMPLE_ID, 'archived.json'), '[]\n');
    const before = filesIn(missions(EXAMPLE_ID));
    const realBefore = realpathSync(missions(EXAMPLE_ID));
    const registry = makeRegistry();
    registry.reload();
    expect(registry.errors()).toEqual([]);
    expect(existsSync(missions(EXAMPLE_ID))).toBe(false);
    const after = filesIn(missions('inbox-curator'));
    delete after['inbox-curator.md'];
    expect(after).toEqual(before);
    expect(existsSync(join(root, 'archive', 'memory', EXAMPLE_ID))).toBe(false);
    expect(readFileSync(join(root, 'archive', 'memory', 'inbox-curator', 'old.md'), 'utf8')).toBe('old note\n');
    expect(moved).toEqual([{ id: EXAMPLE_ID, from: realBefore, to: missions('inbox-curator') }]);
    expect(logs).toContain(`Moved the folder of the mission inbox-curator (${EXAMPLE_ID}) from missions/${EXAMPLE_ID}/ to missions/inbox-curator/.`);
    // The manifest did not change, so its version stays.
    expect(registry.get(EXAMPLE_ID)?.version).toBe(3);
    registry.reload();
    expect(moved).toHaveLength(1);
  });

  it('keeps a folder of 0.2.8 whose manifest does not load where it is, and it stays known by its id', () => {
    mkdirSync(missions(EXAMPLE_ID), { recursive: true });
    writeFileSync(missions(EXAMPLE_ID, 'manifest.yaml'), 'broken: [\n');
    const registry = makeRegistry();
    registry.reload();
    expect(existsSync(missions(EXAMPLE_ID, 'manifest.yaml'))).toBe(true);
    expect(paths.missionFolders.get(EXAMPLE_ID)).toBe(EXAMPLE_ID);
    registry.remove(EXAMPLE_ID);
    expect(existsSync(missions(EXAMPLE_ID))).toBe(false);
  });

  it('never moves a folder in a registry that may not move folders, such as the one of a command', () => {
    legacyFolder(EXAMPLE_ID, EXAMPLE_YAML);
    const registry = makeRegistry({ moveFolders: false });
    registry.reload();
    expect(registry.get(EXAMPLE_ID)?.name).toBe('inbox-curator');
    expect(existsSync(missions(EXAMPLE_ID, 'manifest.yaml'))).toBe(true);
    expect(registry.folderNotes()).toEqual([]);
    expect(paths.missionDir(EXAMPLE_ID)).toBe(missions(EXAMPLE_ID));
  });
});

describe('a new mission (§A.4)', () => {
  it('is created in missions/<name>/ directly, with its parts and its overview note', () => {
    const registry = makeRegistry();
    const m = registry.create(draft());
    expect(readdirSync(missions('news-curator')).sort()).toEqual(['data', 'manifest.yaml', 'memory', 'news-curator.md', 'skills']);
    expect(readFileSync(missions('news-curator', 'memory', 'MEMORY.md'), 'utf8')).toBe('');
    expect(paths.missionDir(m.id)).toBe(missions('news-curator'));
    expect(moved).toEqual([]);
  });

  it('is installed in missions/<name>/ directly, with its README and its skills', () => {
    const src = join(root, 'lib');
    mkdirSync(join(src, 'skills', 'write'), { recursive: true });
    writeFileSync(join(src, 'manifest.yaml'), EXAMPLE_YAML.replace(/ {2}- use: gate:allow[^\n]*\n[^\n]*\n/, ''));
    writeFileSync(join(src, 'README.md'), '# Inbox\n');
    writeFileSync(join(src, 'skills', 'write', 'SKILL.md'), '# Write\n');
    const registry = makeRegistry();
    const m = registry.install(src);
    expect(m.id).toBe(EXAMPLE_ID);
    expect(readFileSync(missions('inbox-curator', 'README.md'), 'utf8')).toBe('# Inbox\n');
    expect(readFileSync(missions('inbox-curator', 'skills', 'write', 'SKILL.md'), 'utf8')).toBe('# Write\n');
    expect(existsSync(missions(EXAMPLE_ID))).toBe(false);
  });
});

describe('a rename (§A.4)', () => {
  function seeded(registry: WatchingMissionRegistry) {
    const m = registry.create(draft());
    writeFileSync(join(paths.memoryDir(m.id), 'a.md'), 'remember\n');
    mkdirSync(paths.archivedMemoryDir(m.id), { recursive: true });
    writeFileSync(join(paths.archivedMemoryDir(m.id), 'old.md'), 'old\n');
    return m;
  }

  it('through edit writes the manifest, then moves the folder, its archived notes and its overview note', () => {
    const registry = makeRegistry();
    const m = seeded(registry);
    const renamed = registry.edit(m.id, { name: 'world-news' });
    expect(renamed.name).toBe('world-news');
    expect(existsSync(missions('news-curator'))).toBe(false);
    expect(readFileSync(missions('world-news', 'memory', 'a.md'), 'utf8')).toBe('remember\n');
    expect(readFileSync(missions('world-news', 'manifest.yaml'), 'utf8')).toContain('name: world-news');
    expect(readFileSync(join(root, 'archive', 'memory', 'world-news', 'old.md'), 'utf8')).toBe('old\n');
    expect(existsSync(join(root, 'archive', 'memory', 'news-curator'))).toBe(false);
    expect(existsSync(missions('world-news', 'news-curator.md'))).toBe(false);
    expect(readFileSync(missions('world-news', 'world-news.md'), 'utf8')).toContain('mission: "world-news"');
    expect(moved).toEqual([{ id: m.id, from: missions('news-curator'), to: missions('world-news') }]);
  });

  it('through editText moves the folder in the same way', () => {
    const registry = makeRegistry();
    const m = seeded(registry);
    const text = readFileSync(paths.manifestFile(m.id), 'utf8').replace('name: news-curator', 'name: daily-news');
    registry.editText(m.id, text);
    expect(readFileSync(missions('daily-news', 'memory', 'a.md'), 'utf8')).toBe('remember\n');
    expect(existsSync(missions('news-curator'))).toBe(false);
  });

  it('by a hand edit of manifest.yaml moves the folder at the next scan', () => {
    const registry = makeRegistry();
    const m = seeded(registry);
    writeFileSync(paths.manifestFile(m.id), readFileSync(paths.manifestFile(m.id), 'utf8').replace('name: news-curator', 'name: hand-news'));
    registry.reload();
    expect(registry.get(m.id)?.name).toBe('hand-news');
    expect(readFileSync(missions('hand-news', 'memory', 'a.md'), 'utf8')).toBe('remember\n');
    expect(existsSync(missions('news-curator'))).toBe(false);
  });

  it('is finished at the next start after a stop between the manifest write and the move', () => {
    // The first harness writes the new name and stops before the move: its runs never ended.
    const first = makeRegistry({ folderMoves: { canMove: () => false, moveLater: () => {} } });
    const m = seeded(first);
    first.edit(m.id, { name: 'late-news' });
    expect(readFileSync(missions('news-curator', 'manifest.yaml'), 'utf8')).toContain('name: late-news');
    expect(existsSync(missions('late-news'))).toBe(false);
    // The next start moves it.
    const second = makeRegistry();
    second.reload();
    expect(second.get(m.id)?.name).toBe('late-news');
    expect(readFileSync(missions('late-news', 'memory', 'a.md'), 'utf8')).toBe('remember\n');
    expect(readFileSync(join(root, 'archive', 'memory', 'late-news', 'old.md'), 'utf8')).toBe('old\n');
    expect(existsSync(missions('news-curator'))).toBe(false);
  });

  it('is finished after a stop between the move of the archived notes and the move of the folder', () => {
    const registry = makeRegistry();
    const m = seeded(registry);
    // As if the harness stopped there: the manifest and the archived notes have the new name, the folder not.
    writeFileSync(paths.manifestFile(m.id), readFileSync(paths.manifestFile(m.id), 'utf8').replace('name: news-curator', 'name: half-news'));
    renameSync(join(root, 'archive', 'memory', 'news-curator'), join(root, 'archive', 'memory', 'half-news'));
    const next = makeRegistry();
    next.reload();
    expect(readFileSync(missions('half-news', 'memory', 'a.md'), 'utf8')).toBe('remember\n');
    expect(readFileSync(join(root, 'archive', 'memory', 'half-news', 'old.md'), 'utf8')).toBe('old\n');
  });

  it('is refused for a name whose folder exists already, and for a reserved name', () => {
    const registry = makeRegistry();
    const m = registry.create(draft());
    mkdirSync(missions('taken'));
    expect(() => registry.edit(m.id, { name: 'taken' })).toThrow(ManifestValidationError);
    try {
      registry.edit(m.id, { name: 'taken' });
    } catch (err) {
      expect((err as ManifestValidationError).problems).toEqual(['name "taken" needs the folder missions/taken/, which exists already. Choose another name, or move that folder out of missions/.']);
    }
    expect(() => registry.create(draft({ name: 'taken' }))).toThrow(/needs the folder missions\/taken\//);
    for (const name of RESERVED_MISSION_NAMES) {
      expect(() => registry.edit(m.id, { name })).toThrow(/is reserved/);
    }
    expect(() => registry.create(draft({ name: 'sys-mine' }))).toThrow(/reserved for the system missions/);
    expect(() => registry.create(draft({ name: 'News' }))).toThrow(ManifestValidationError);
    expect(registry.get(m.id)?.name).toBe('news-curator');
  });
});

describe('the names that the folder rule refuses', () => {
  it('names each reserved name and accepts the others', () => {
    expect(RESERVED_MISSION_NAMES).toEqual(['index', 'readme', 'claude', 'core', 'manifest', 'memory', 'data', 'skills', 'library']);
    expect(folderNameProblem('readme')).toContain('is reserved');
    expect(folderNameProblem('index')).toContain('is reserved');
    expect(folderNameProblem('personal-trainer')).toBeUndefined();
    expect(folderNameProblem('memory-keeper')).toBeUndefined();
  });

  it('loads a mission whose hand-written name is reserved, as it loads one without a chat command', () => {
    legacyFolder(EXAMPLE_ID, EXAMPLE_YAML.replace('name: inbox-curator', 'name: readme'));
    const registry = makeRegistry();
    registry.reload();
    expect(registry.get(EXAMPLE_ID)?.name).toBe('readme');
    expect(existsSync(missions('readme', 'readme.md'))).toBe(true);
  });
});

describe('a folder that was renamed by hand (§A.4)', () => {
  it('is set back to the name of its mission', () => {
    const registry = makeRegistry();
    const m = registry.create(draft());
    renameSync(missions('news-curator'), missions('my-copy'));
    registry.reload();
    expect(existsSync(missions('my-copy'))).toBe(false);
    expect(existsSync(missions('news-curator', 'manifest.yaml'))).toBe(true);
    expect(paths.missionDir(m.id)).toBe(missions('news-curator'));
  });

  it('is set back when only the case of its name changed', () => {
    const registry = makeRegistry();
    registry.create(draft());
    renameSync(missions('news-curator'), missions('News-Curator'));
    registry.reload();
    expect(readdirSync(join(root, 'missions'))).toContain('news-curator');
    expect(readdirSync(join(root, 'missions'))).not.toContain('News-Curator');
  });
});

describe('a clash with a folder that exists (§A.4)', () => {
  it('moves nothing, keeps the mission working from its folder, and reports the clash once in the log and in the notes', () => {
    legacyFolder(EXAMPLE_ID, EXAMPLE_YAML);
    mkdirSync(missions('inbox-curator'));
    writeFileSync(missions('inbox-curator', 'mine.txt'), 'not a mission\n');
    const registry = makeRegistry();
    registry.reload();
    registry.reload();
    expect(registry.get(EXAMPLE_ID)?.name).toBe('inbox-curator');
    expect(paths.missionDir(EXAMPLE_ID)).toBe(missions(EXAMPLE_ID));
    expect(readFileSync(missions('inbox-curator', 'mine.txt'), 'utf8')).toBe('not a mission\n');
    const message =
      `The folder of the mission inbox-curator (${EXAMPLE_ID}) cannot move from missions/${EXAMPLE_ID}/ to missions/inbox-curator/, because missions/inbox-curator/ exists already. ` +
      `The mission keeps working from missions/${EXAMPLE_ID}/. Rename or remove the other folder, and the harness moves this one.`;
    expect(registry.folderNotes()).toEqual([{ id: EXAMPLE_ID, name: 'inbox-curator', folder: EXAMPLE_ID, kind: 'clash', message }]);
    expect(logs.filter((l) => l === message)).toHaveLength(1);
    // The overview note is named after the folder the mission is in.
    expect(existsSync(missions(EXAMPLE_ID, `${EXAMPLE_ID}.md`))).toBe(true);
    // Once the other folder is gone, the next scan moves the mission.
    rmSync(missions('inbox-curator'), { recursive: true });
    registry.reload();
    expect(paths.missionDir(EXAMPLE_ID)).toBe(missions('inbox-curator'));
    expect(registry.folderNotes()).toEqual([]);
    expect(existsSync(missions('inbox-curator', `${EXAMPLE_ID}.md`))).toBe(false);
    expect(existsSync(missions('inbox-curator', 'inbox-curator.md'))).toBe(true);
  });

  it('moves a folder that a move of another mission makes free', () => {
    // inbox-curator is in the folder "sell-flat", and sell-flat is in a folder named after its id.
    legacyFolder(EXAMPLE_ID, EXAMPLE_YAML);
    renameSync(missions(EXAMPLE_ID), missions('sell-flat'));
    legacyFolder(OTHER_ID, EXAMPLE_YAML.replace(EXAMPLE_ID, OTHER_ID).replace('name: inbox-curator', 'name: zz-flat'));
    renameSync(missions(OTHER_ID), missions('aa-first'));
    writeFileSync(missions('aa-first', 'manifest.yaml'), readFileSync(missions('aa-first', 'manifest.yaml'), 'utf8').replace('name: zz-flat', 'name: sell-flat'));
    const registry = makeRegistry();
    registry.reload();
    // aa-first wants sell-flat, which inbox-curator holds until it moves.
    expect(registry.folderNotes()).toEqual([]);
    expect(paths.missionDir(EXAMPLE_ID)).toBe(missions('inbox-curator'));
    expect(paths.missionDir(OTHER_ID)).toBe(missions('sell-flat'));
  });
});

describe('two folders with one id (§A.4)', () => {
  it('loads the folder named after the mission, reports the other as not loaded, and changes neither', () => {
    legacyFolder(EXAMPLE_ID, EXAMPLE_YAML);
    renameSync(missions(EXAMPLE_ID), missions('inbox-curator'));
    legacyFolder(EXAMPLE_ID, EXAMPLE_YAML);
    writeFileSync(missions(EXAMPLE_ID, 'memory', 'copy.md'), 'a copy\n');
    const copy = filesIn(missions(EXAMPLE_ID));
    const registry = makeRegistry();
    registry.reload();
    expect(paths.missionDir(EXAMPLE_ID)).toBe(missions('inbox-curator'));
    expect(registry.errors()).toEqual([
      {
        source: `missions/${EXAMPLE_ID}/manifest.yaml`,
        message: `The manifest has the id ${EXAMPLE_ID}, which the mission in missions/inbox-curator/ has too. This folder is not loaded. Nothing in it was changed.`,
      },
    ]);
    expect(filesIn(missions(EXAMPLE_ID))).toEqual(copy);
    expect(moved).toEqual([]);
  });

  it('without a folder named after the mission, takes the folder it knew, then the id folder, then the first by name', () => {
    legacyFolder(EXAMPLE_ID, EXAMPLE_YAML);
    legacyFolder('zz-copy', EXAMPLE_YAML);
    const registry = makeRegistry();
    registry.reload();
    // The folder named after the id is taken and moved. The copy is not loaded and stays as it is.
    expect(paths.missionDir(EXAMPLE_ID)).toBe(missions('inbox-curator'));
    expect(registry.errors().map((e) => e.source)).toEqual(['missions/zz-copy/manifest.yaml']);
    // Both folders get another name by hand. Neither is named after the mission, so the first by name is taken.
    renameSync(missions('inbox-curator'), missions('bb-renamed'));
    renameSync(missions('zz-copy'), missions('aa-copy'));
    registry.reload();
    expect(paths.missionDir(EXAMPLE_ID)).toBe(missions('inbox-curator'));
    expect(registry.errors().map((e) => e.source)).toEqual(['missions/bb-renamed/manifest.yaml']);
    expect(existsSync(missions('bb-renamed', 'memory', 'topics.md'))).toBe(true);
  });

  it('refuses a user mission in the folder of a system mission, and a system mission in another folder', () => {
    writeFileSync(missions('sys-chat', 'manifest.yaml'), EXAMPLE_YAML);
    mkdirSync(missions('elsewhere'));
    writeFileSync(missions('elsewhere', 'manifest.yaml'), readFileSync(missions('sys-general', 'manifest.yaml'), 'utf8'));
    const registry = makeRegistry();
    registry.reload();
    expect(registry.get(EXAMPLE_ID)).toBeUndefined();
    expect(existsSync(missions('sys-chat', 'memory'))).toBe(true);
    const messages = registry.errors().map((e) => e.message);
    expect(messages).toContain(`The folder missions/sys-chat/ belongs to the system mission sys-chat. The mission ${EXAMPLE_ID} cannot be in it.`);
    expect(messages).toContain('The manifest of the system mission sys-general must be in missions/sys-general/.');
    expect(registry.get('sys-general')).toBeDefined();
  });
});

describe('a move that waits for a run (§A.4)', () => {
  it('asks the order of the runs, notes the wait, and moves when it is called after the run', () => {
    const busy = new Set<MissionId>();
    const later: { id: MissionId; move: () => void }[] = [];
    const order: FolderMoves = { canMove: (id) => !busy.has(id), moveLater: (id, move) => void later.push({ id, move }) };
    const registry = makeRegistry({ folderMoves: order });
    const m = registry.create(draft());
    busy.add(m.id);
    registry.edit(m.id, { name: 'world-news' });
    registry.reload();
    expect(existsSync(missions('news-curator', 'manifest.yaml'))).toBe(true);
    expect(registry.folderNotes()).toEqual([
      {
        id: m.id,
        name: 'world-news',
        folder: 'news-curator',
        kind: 'waits',
        message: 'The folder of the mission world-news moves from missions/news-curator/ to missions/world-news/ when its run in progress ends.',
      },
    ]);
    // One request per wait, however often the registry scans.
    expect(later.map((l) => l.id)).toEqual([m.id]);
    // The run ends. The order of the runs still counts the mission as busy while it calls the move.
    later[0]!.move();
    expect(existsSync(missions('news-curator'))).toBe(false);
    expect(existsSync(missions('world-news', 'manifest.yaml'))).toBe(true);
    expect(registry.folderNotes()).toEqual([]);
  });
});

describe('the overview note (§E.2.3)', () => {
  it('holds the properties, the generated line and every part of the manifest, with plain links', () => {
    const registry = makeRegistry();
    const m = registry.create(draft({ model: 'claude-haiku-5-5', effort: 'low' }));
    mkdirSync(join(paths.skillsDir(m.id), 'write'));
    writeFileSync(join(paths.skillsDir(m.id), 'write', 'SKILL.md'), '# Write\n');
    registry.reload();
    const text = readFileSync(missions('news-curator', 'news-curator.md'), 'utf8');
    expect(text).toBe(
      [
        '---',
        'mission: "news-curator"',
        `id: "${m.id}"`,
        'status: "active"',
        'version: 1',
        'description: "Curates my news every morning"',
        'triggers:',
        '  - "timer 0 7 * * *"',
        '  - "chat"',
        'tools:',
        '  - "tool:web_search"',
        '---',
        '',
        OVERVIEW_LINE,
        '',
        '## Instructions',
        '',
        'You curate my news.',
        'Done well means: five good links.',
        '',
        '## Timers',
        '',
        '- `0 7 * * *`',
        '',
        '## Other triggers',
        '',
        '- Chat messages.',
        '',
        '## Tools',
        '',
        'Each tool with its operations that are on: Allowed runs with no approval, and Ask waits for the approval of the user. Every other operation is off.',
        '',
        '- `tool:web_search`: `action:web.search` Allowed.',
        '',
        '## Gates',
        '',
        '- `action:web.search` runs with no approval.',
        '- `action:email.send` asks for approval. Note: ask me first',
        '',
        '## Signals',
        '',
        '- `signal:message.rated`',
        '',
        '## Model and effort',
        '',
        '- Model: `claude-haiku-5-5`',
        '- Effort: `low`',
        '',
        '## Memory',
        '',
        'The index of the notes is [MEMORY.md](memory/MEMORY.md). The notes are in the folder `memory/`.',
        '',
        '## Skills',
        '',
        'Skills of the library that the mission may use, in `library/skills/` of the root folder:',
        '',
        'None.',
        '',
        'Its own skills, in the folder `skills/`:',
        '',
        '- `write`',
        '',
        '## Data',
        '',
        "The mission's own files are in the folder `data/`.",
        '',
        '## Archived notes',
        '',
        'The archived notes are in `archive/memory/news-curator/` in the root folder. No run can read them.',
        '',
      ].join('\n'),
    );
    expect(OVERVIEW_LINE).toBe('The harness generated this note from manifest.yaml. Edits to this note are overwritten.');
  });

  it('is written for the system missions too, named after their folder', () => {
    makeRegistry().reload();
    for (const id of ['sys-chat', 'sys-general', 'sys-mission-admin']) {
      expect(readFileSync(missions(id, `${id}.md`), 'utf8')).toContain(`id: "${id}"`);
    }
  });

  it('is written only when its bytes change, and an edit of it is overwritten at the next scan', () => {
    const registry = makeRegistry();
    const m = registry.create(draft());
    const file = missions('news-curator', 'news-curator.md');
    const first = statSync(file);
    registry.reload();
    registry.reload();
    const same = statSync(file);
    expect(same.ino).toBe(first.ino);
    expect(same.mtimeMs).toBe(first.mtimeMs);
    writeFileSync(file, 'my own text\n');
    registry.reload();
    expect(readFileSync(file, 'utf8')).toContain(OVERVIEW_LINE);
    registry.edit(m.id, { description: 'A new line' });
    expect(readFileSync(file, 'utf8')).toContain('description: "A new line"');
    expect(readFileSync(file, 'utf8')).toContain('version: 2');
  });

  it('never removes a note of the same name that the harness did not write', () => {
    const registry = makeRegistry();
    const m = registry.create(draft());
    writeFileSync(missions('news-curator', 'my-notes.md'), 'mine\n');
    registry.edit(m.id, { name: 'world-news' });
    expect(readFileSync(missions('world-news', 'my-notes.md'), 'utf8')).toBe('mine\n');
  });

  it('is not written over a folder or a link of its name', () => {
    const registry = makeRegistry();
    const m = registry.create(draft());
    rmSync(missions('news-curator', 'news-curator.md'));
    mkdirSync(missions('news-curator', 'news-curator.md'));
    registry.edit(m.id, { description: 'Changed' });
    expect(lstatSync(missions('news-curator', 'news-curator.md')).isDirectory()).toBe(true);
    expect(logs.some((l) => l.includes('is not a regular file'))).toBe(true);
  });
});

describe('missions/INDEX.md (§E.2.3)', () => {
  it('has one line per mission with a link to its overview note, its id and its status', () => {
    const registry = makeRegistry();
    const m = registry.create(draft());
    registry.setStatus(m.id, 'frozen');
    expect(readFileSync(join(root, 'missions', 'INDEX.md'), 'utf8')).toBe(
      [
        '# Missions',
        '',
        'Generated by the harness from the manifests. Do not edit.',
        '',
        '- [sys-chat](sys-chat/sys-chat.md): sys-chat, active',
        '- [sys-general](sys-general/sys-general.md): sys-general, active',
        '- [sys-mission-admin](sys-mission-admin/sys-mission-admin.md): sys-mission-admin, active',
        `- [news-curator](news-curator/news-curator.md): ${m.id}, frozen`,
        '',
      ].join('\n'),
    );
  });
});

describe('a delete (§4.2.1)', () => {
  it('removes the folder named after the mission and its archived notes', () => {
    const registry = makeRegistry();
    const m = registry.create(draft());
    mkdirSync(paths.archivedMemoryDir(m.id), { recursive: true });
    writeFileSync(join(paths.archivedMemoryDir(m.id), 'old.md'), 'old\n');
    registry.remove(m.id);
    expect(existsSync(missions('news-curator'))).toBe(false);
    expect(existsSync(join(root, 'archive', 'memory', 'news-curator'))).toBe(false);
    expect(paths.missionFolders.get(m.id)).toBeUndefined();
    // A new mission of the same name starts with no archived notes.
    const again = registry.create(draft());
    expect(existsSync(paths.archivedMemoryDir(again.id))).toBe(false);
  });
});
