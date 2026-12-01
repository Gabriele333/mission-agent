import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import YAML from 'yaml';
import { defaultConfig } from '../config/defaults.js';
import { initRootFolder } from '../config/init-root.js';
import { checkDriveSettings, describeFolders, type FolderSource } from '../integrations/google/drive/folders.js';
import { pathsFor, type Paths } from '../paths.js';
import type { CodeCatalog } from '../types.js';
import { createMissionRegistry, ManifestValidationError, type WatchingMissionRegistry } from './registry.js';
import { CODE_MANIFESTS } from './system.js';
import { EXAMPLE_YAML, fakeCatalog } from './test-helpers.js';

/**
 * The mapping form of `tools` (§A.4): `{use: <tool id>, ...settings}`. Only a tool that declares
 * settings takes them; today that is a Drive tool, with `folders`. A load checks the form; a write
 * also checks each new or raised folder against the account.
 */

const ID = 'm_k7q3zp2xw9ha';
const DRIVE = 'tool:drive_work';

let root: string;
let paths: Paths;
let registry: WatchingMissionRegistry;
let source: FolderSource;

function catalog(): CodeCatalog {
  const base = fakeCatalog();
  return {
    ...base,
    toolIds: () => [...base.toolIds(), DRIVE],
    toolOperations: (id) => (id === DRIVE ? [{ action: 'action:drive_work.get_file', effect: 'read' }] : base.toolOperations(id)),
    actionIds: () => [...base.actionIds(), 'action:drive_work.get_file'],
    toolSettingsProblems: (id, settings, write) => (id === DRIVE ? checkDriveSettings(settings, write, source) : undefined),
    toolSettingsText: (id, settings) => (id === DRIVE ? describeFolders(source, settings) : undefined),
  };
}

function text(tools: string): string {
  return EXAMPLE_YAML.replace('tools:\n  - tool:gmail\n  - tool:calendar\n', `tools:\n${tools}`);
}

function write(t: string): void {
  mkdirSync(paths.missionDir(ID), { recursive: true });
  writeFileSync(paths.manifestFile(ID), t);
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'mission-agent-settings-'));
  paths = pathsFor(root);
  initRootFolder(paths);
  source = {
    account: 'work',
    serviceLevel: 'write',
    folders: [
      { key: 'invoices', id: 'id-inv-0001', name: 'Invoices', level: 'write', driveId: null },
      { key: 'archive', id: 'id-arc-0001', name: 'Archive', level: 'read', driveId: null },
    ],
  };
  registry = createMissionRegistry({ paths, catalog: catalog(), config: () => defaultConfig('Ada'), codeManifests: CODE_MANIFESTS, memory: { get: () => undefined, set: () => {} }, watchDebounceMs: 50 });
});
afterEach(() => {
  registry.stopWatching();
  rmSync(root, { recursive: true, force: true });
});

describe('the mapping form of tools (§A.4)', () => {
  it('reads both forms in one list: the ids stay in tools, and the settings go apart', () => {
    write(text(`  - tool:gmail\n  - use: ${DRIVE}          # the Drive tool, kept to two folders\n    folders:\n      invoices: write\n      archive: read\n`));
    registry.reload();
    expect(registry.errors()).toEqual([]);
    const m = registry.get(ID);
    expect(m?.tools).toEqual(['tool:gmail', DRIVE]);
    expect(m?.toolSettings).toEqual({ [DRIVE]: { folders: { invoices: 'write', archive: 'read' } } });
    expect(m?.format).toBe(2);
    // A mapping with no settings is a plain id.
    write(text(`  - use: tool:gmail\n`));
    registry.reload();
    expect(registry.get(ID)?.tools).toEqual(['tool:gmail']);
    expect(registry.get(ID)?.toolSettings).toBeUndefined();
  });

  it('refuses settings for a tool that takes none, and a setting that a Drive tool does not know', () => {
    write(text(`  - use: tool:gmail\n    folders:\n      invoices: read\n`));
    registry.reload();
    expect(registry.errors().map((e) => e.message)).toEqual(['tools[0] "tool:gmail" takes no settings, but its entry has folders. Write the plain id.']);
    write(text(`  - use: ${DRIVE}\n    paths: [a]\n`));
    registry.reload();
    expect(registry.errors().map((e) => e.message)).toEqual([`tools[0] "${DRIVE}": "paths" is not a setting of a Drive tool. It takes "folders" only.`]);
    write(text(`  - use: ${DRIVE}\n    folders:\n      invoices: all\n`));
    registry.reload();
    expect(registry.errors().map((e) => e.message)).toEqual([`tools[0] "${DRIVE}": the folder invoices must be read or write, not "all".`]);
  });

  it('loads a mission whose folder the account no longer has, and refuses a new unknown key or a level above the account at a write', () => {
    write(text(`  - use: ${DRIVE}\n    folders:\n      gone: write\n`));
    registry.reload();
    expect(registry.errors()).toEqual([]);
    const m = registry.get(ID);
    if (m === undefined) throw new Error('not loaded');
    // An unrelated edit keeps the folder that the account lost: the tool gives nothing for it.
    expect(registry.edit(ID, { description: 'Another line' }).toolSettings).toEqual({ [DRIVE]: { folders: { gone: 'write' } } });
    const refused = (patch: Parameters<typeof registry.edit>[1]) => {
      try {
        registry.edit(ID, patch);
      } catch (err) {
        if (err instanceof ManifestValidationError) return err.problems;
        throw err;
      }
      return [];
    };
    expect(refused({ toolSettings: { [DRIVE]: { folders: { other: 'read' } } } })).toEqual([`tools[0] "${DRIVE}": the Google account work has no folder with the key other. Its folders are invoices, archive.`]);
    expect(refused({ toolSettings: { [DRIVE]: { folders: { archive: 'write' } } } })).toEqual([`tools[0] "${DRIVE}": the folder archive can be given as read only: the Google account work allows only Read on it.`]);
    expect(registry.edit(ID, { toolSettings: { [DRIVE]: { folders: { invoices: 'write', archive: 'read' } } } }).toolSettings).toEqual({ [DRIVE]: { folders: { invoices: 'write', archive: 'read' } } });
  });

  it('writes the mapping form only for a tool with settings, keeps the comments, and keeps the settings of the tools that stay', () => {
    write(text(`  - tool:gmail                 # mail\n  - use: ${DRIVE}          # files\n    folders:\n      invoices: read\n`));
    registry.reload();
    registry.edit(ID, { tools: ['tool:gmail', DRIVE, 'tool:calendar'] });
    const t = readFileSync(paths.manifestFile(ID), 'utf8');
    // The two tools that stay keep their comments.
    expect(t).toContain('  - tool:gmail # mail\n');
    expect(t).toContain('# files');
    expect(t).toContain('the access rule');
    const data = YAML.parse(t) as { tools: unknown[]; format: number };
    expect(data.format).toBe(2);
    expect(data.tools).toEqual(['tool:gmail', { use: DRIVE, folders: { invoices: 'read' } }, 'tool:calendar']);
    // Without the Drive tool, its settings go too.
    registry.edit(ID, { tools: ['tool:gmail'] });
    expect((YAML.parse(readFileSync(paths.manifestFile(ID), 'utf8')) as { tools: unknown[] }).tools).toEqual(['tool:gmail']);
    expect(registry.get(ID)?.toolSettings).toBeUndefined();
  });

  it('leaves a manifest of 0.2.13 as it is', () => {
    write(EXAMPLE_YAML);
    registry.reload();
    expect(registry.get(ID)?.tools).toEqual(['tool:gmail', 'tool:calendar']);
    expect(registry.get(ID)?.toolSettings).toBeUndefined();
    expect(readFileSync(paths.manifestFile(ID), 'utf8')).toBe(EXAMPLE_YAML);
    registry.edit(ID, { description: 'Another line' });
    const t = readFileSync(paths.manifestFile(ID), 'utf8');
    expect(t).toBe(EXAMPLE_YAML.replace('Sorts my inbox and drafts replies to mail that needs one', 'Another line').replace('version: 3 ', 'version: 4 '));
  });

  it('names the folders in the overview note of the mission', () => {
    write(text(`  - use: ${DRIVE}\n    folders:\n      invoices: write\n      archive: write\n`));
    registry.reload();
    const note = readFileSync(join(paths.missionDir(ID), `${'inbox-curator'}.md`), 'utf8');
    expect(note).toContain('- `tool:drive_work`: every operation is off. Folders: invoices Read and write; archive Read and write, now Read because the account allows only Read on it.');
  });
});
