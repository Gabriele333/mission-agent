import { existsSync, lstatSync, readdirSync, readFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import YAML from 'yaml';
import type { Paths } from '../paths.js';
import { isToolName, toolName } from '../tools/own/format.js';
import { readToolFolder } from '../tools/own/folder.js';
import type { Manifest } from '../types.js';
import { isSkillName } from '../skills/names.js';
import { readLibrarySkill } from '../skills/library.js';
import {
  buildZipBundle,
  plainPathParts,
  readShared,
  shareBytes,
  writeSharedFiles,
  type BuiltShare,
  type DecodedFile,
  type Result,
  type ShareKind,
  type ShareSource,
  type SharedFileEntry,
} from './share-file.js';

export { shareBytes, writeSharedFiles, type BuiltShare, type Result, type SharedFileEntry };

/**
 * The shared file of one mission (§5.2): one zip file that holds the manifest and, when the user
 * ticks them, the skills, the skills of the library that the manifest lists, the memory, the data
 * and the own tools that the mission lists. It never
 * holds a secret value, the session or the logbook. It has the form of every shared file of the
 * Settings page (share-file.ts). The older JSON form, versions 1 and 2, is still read.
 */

export const SHARE_FORMAT = 'mission-agent.mission';
/**
 * Version 6 (0.2.14) never holds the settings of a tool, such as the folders of a Drive tool, nor a
 * subscription to `trigger:drive.changed`: both name folders of an account of this agent. Its
 * manifest has the same form as version 5 otherwise.
 * Version 5 (0.2.11) can hold the skills of the library that the manifest lists, in
 * `library-skills/<name>/`, and names them in `library_skills`.
 * Version 4 (0.2.10) is a zip file whose manifest may have `format: 2`, the access rule of §D.3.
 * Version 3 is the same zip file from 0.2.8 and 0.2.9, with a legacy manifest. Version 2 can hold
 * own tools (0.2.5), and version 1 holds none. Both are JSON. Versions 1 to 4 are still read, and
 * the import converts their manifest first. They hold no skill of the library.
 */
export const SHARE_FORMAT_VERSION = 6;
/** The older versions of the zip form that are still read. */
export const OLDER_SHARE_ZIP_VERSIONS = [3, 4, 5] as const;
/** The most bytes that the files in a shared file add up to: 64 MB. */
export const MAX_SHARED_CONTENT_BYTES = 64 * 1024 * 1024;
/**
 * The largest shared file of the older JSON form, in bytes: 90 MB. Base64 makes the content a
 * third larger, so 64 MB of files take about 85.4 MB. The rest is room for the paths and the checksums.
 */
export const MAX_SHARE_FILE_BYTES = 90 * 1024 * 1024;
/** The largest shared zip file: 70 MB. 64 MB of files that do not compress fit, with their headers and the descriptor. */
export const MAX_SHARE_ZIP_BYTES = 70 * 1024 * 1024;
export const MAX_SHARED_FILES = 2000;

/** The parts of a mission that a shared file can hold. The manifest always goes in. */
export const LAYERS = ['skills', 'library-skills', 'memory', 'data', 'tools'] as const;
export type Layer = (typeof LAYERS)[number];
/** The words of each layer, for the messages and the record of changes. */
export const LAYER_WORDS: Record<Layer, string> = {
  skills: 'the skills',
  'library-skills': 'the skills of the library',
  memory: 'the memory',
  data: 'the data',
  tools: 'the own tools',
};
/** The folder of a shared mission that holds the skills of the library that its manifest lists (version 5). */
export const LIBRARY_SKILLS_ROOT = 'library-skills';

export interface ShareChoice {
  /** The skills. Default: in. */
  skills?: boolean;
  /** The skills of the library that the manifest lists. Default: in. */
  librarySkills?: boolean;
  memory: boolean;
  data: boolean;
  /** The own tools that the mission lists (chapter 7.6). */
  tools?: boolean;
}

export interface SharedMissionFile {
  format: typeof SHARE_FORMAT;
  format_version: number;
  created_at: string;
  program_version: string;
  mission: { id: string; name: string; description: string };
  contains: { manifest: true; skills: boolean; memory: boolean; data: boolean; tools?: boolean };
  /** Version 2 and later: the own tools in the file. */
  tools?: { id: string }[];
  files: SharedFileEntry[];
}

/** One own tool in a shared mission, with its files relative to the tool's folder. */
export interface SharedTool {
  id: string;
  name: string;
  files: DecodedFile[];
}

/** What the page shows before anything is written, and what the import writes. */
export interface ReadShare {
  mission: { id: string; name: string; description: string };
  contains: { manifest: true; skills: boolean; librarySkills: boolean; memory: boolean; data: boolean; tools: boolean };
  formatVersion: number;
  programVersion: string;
  createdAt: string;
  /** The manifest text as the file holds it. The import decides the access (§5.2). */
  manifestText: string;
  /** Every file of the mission's folder but the manifest and the tools, with its decoded content. */
  files: DecodedFile[];
  /** The own tools in the file. */
  tools: SharedTool[];
  /** The skills of the library in the file (version 5), with their files relative to the skill's folder. */
  librarySkills: SharedLibrarySkill[];
}

/** One skill of the library in a shared mission. */
export interface SharedLibrarySkill {
  name: string;
  files: DecodedFile[];
}

/** The first part of a path that the file may hold, and whether it is a folder. */
const ROOTS: Record<string, 'file' | 'folder'> = {
  'manifest.yaml': 'file',
  'README.md': 'file',
  skills: 'folder',
  memory: 'folder',
  data: 'folder',
  tools: 'folder',
  [LIBRARY_SKILLS_ROOT]: 'folder',
};

/**
 * Why a path of the shared file is refused, or undefined. A path is relative to the mission's
 * folder, uses `/` between its parts, has no `.`, `..` or empty part, and starts at one of ROOTS.
 * A path below `tools/` names a tool that the file lists.
 */
export function pathProblem(
  path: unknown,
  contains: { skills?: boolean; memory: boolean; data: boolean; tools?: boolean; librarySkills?: boolean },
  toolNames: readonly string[] = [],
  librarySkillNames: readonly string[] = [],
): string | undefined {
  const plain = plainPathParts(path, "the mission's folder");
  if ('problem' in plain) return plain.problem;
  const { parts } = plain;
  const shown = JSON.stringify((path as string).slice(0, 80));
  const root = parts[0] as string;
  const kind = ROOTS[root];
  if (kind === undefined) return `The path ${shown} is outside the parts a shared mission may hold: manifest.yaml, README.md, skills, memory, data, tools and library-skills.`;
  if (kind === 'file' && parts.length !== 1) return `The path ${shown} must be the file ${root} itself.`;
  if (kind === 'folder' && parts.length < 2) return `The path ${shown} names the folder ${root}, not a file in it.`;
  if (root === 'skills' && contains.skills === false) return `The path ${shown} is in skills, but the file says that it holds no skills.`;
  if (root === 'memory' && !contains.memory) return `The path ${shown} is in memory, but the file says that it holds no memory.`;
  if (root === 'data' && !contains.data) return `The path ${shown} is in data, but the file says that it holds no data.`;
  if (root === 'tools') {
    if (contains.tools !== true) return `The path ${shown} is in tools, but the file says that it holds no tools.`;
    if (parts.length < 3) return `The path ${shown} must be a file in the folder of a tool.`;
    if (!toolNames.includes(parts[1] as string)) return `The path ${shown} is in the folder of a tool that the file does not list.`;
  }
  if (root === LIBRARY_SKILLS_ROOT) {
    if (contains.librarySkills !== true) return `The path ${shown} is in library-skills, but the file says that it holds no skills of the library.`;
    if (parts.length < 3) return `The path ${shown} must be a file in the folder of a skill.`;
    if (!librarySkillNames.includes(parts[1] as string)) return `The path ${shown} is in the folder of a skill that the file does not list.`;
    if (parts.includes('.git')) return `The path ${shown} is inside a .git folder, which a shared skill does not hold.`;
  }
  return undefined;
}

/** Every regular file below a folder, as paths relative to `base` with `/`. Links and other kinds are skipped and named. */
function walk(dir: string, base: string, out: string[], skipped: string[]): void {
  if (!existsSync(dir)) return;
  for (const name of readdirSync(dir).sort()) {
    const full = join(dir, name);
    const rel = relative(base, full).split(sep).join('/');
    const st = lstatSync(full);
    if (st.isSymbolicLink()) skipped.push(`${rel} (a link)`);
    else if (st.isDirectory()) walk(full, base, out, skipped);
    else if (st.isFile()) out.push(rel);
    else skipped.push(`${rel} (not a regular file)`);
  }
}

/** The own tools of a manifest whose folder is in `library/tools/`: the ones a shared mission can carry. */
export function ownToolsOf(paths: Paths, manifest: Pick<Manifest, 'tools'>): { id: string; name: string }[] {
  const out: { id: string; name: string }[] = [];
  for (const id of manifest.tools) {
    const name = toolName(id);
    if (name === undefined) continue;
    const dir = paths.toolDir(name);
    if (existsSync(dir) && lstatSync(dir).isDirectory()) out.push({ id, name });
  }
  return out;
}

/** The trigger of changed files of Google Drive (drive/trigger.ts). Named here so that this file needs nothing of the Google integration. */
const DRIVE_CHANGED_TRIGGER_ID = 'trigger:drive.changed';

/**
 * The manifest text as a shared file holds it (§5.2, §A.6), or undefined when it is shared as it is.
 * Each tool in the mapping form becomes its plain id: its settings, such as the folders of a Drive
 * tool, name folders of an account of this agent. A subscription to `trigger:drive.changed` goes for
 * the same reason. The comments stay.
 */
export function sharedManifestText(text: string): Buffer | undefined {
  let doc;
  try {
    doc = YAML.parseDocument(text);
  } catch {
    return undefined;
  }
  if (doc.errors.length > 0 || !YAML.isMap(doc.contents)) return undefined;
  let changed = false;
  const tools = doc.contents.get('tools', true);
  if (YAML.isSeq(tools)) {
    tools.items = tools.items.map((item) => {
      if (!YAML.isMap(item)) return item;
      const use = item.get('use');
      if (typeof use !== 'string') return item;
      changed = true;
      const plain = doc.createNode(use);
      plain.commentBefore = item.commentBefore;
      plain.comment = item.comment;
      return plain;
    });
  }
  const triggers = doc.contents.get('triggers', true);
  if (YAML.isSeq(triggers)) {
    const before = triggers.items.length;
    triggers.items = triggers.items.filter((item) => !(YAML.isMap(item) && item.get('use') === DRIVE_CHANGED_TRIGGER_ID));
    if (triggers.items.length !== before) changed = true;
  }
  return changed ? Buffer.from(doc.toString()) : undefined;
}

/** The files of a mission that a shared file would hold, with their sizes and where they are. */
export function shareSources(
  paths: Paths,
  manifest: Pick<Manifest, 'id' | 'tools'> & Partial<Pick<Manifest, 'skills'>>,
  choice: ShareChoice,
): Result<{ files: ShareSource[]; skipped: string[]; tools: { id: string; name: string }[]; librarySkills: string[] }> {
  const dir = paths.missionDir(manifest.id);
  const found: string[] = [];
  const skipped: string[] = [];
  for (const name of ['manifest.yaml', 'README.md']) {
    const full = join(dir, name);
    if (!existsSync(full)) continue;
    const st = lstatSync(full);
    if (st.isFile()) found.push(name);
    else skipped.push(`${name} (${st.isSymbolicLink() ? 'a link' : 'not a regular file'})`);
  }
  const folders = [...(choice.skills !== false ? ['skills'] : []), ...(choice.memory ? ['memory'] : []), ...(choice.data ? ['data'] : [])];
  for (const folder of folders) {
    const full = join(dir, folder);
    if (existsSync(full) && lstatSync(full).isSymbolicLink()) skipped.push(`${folder} (a link)`);
    else walk(full, dir, found, skipped);
  }
  const files: ShareSource[] = found.map((p) => {
    const source = join(dir, ...p.split('/'));
    if (p === 'manifest.yaml') {
      const content = sharedManifestText(readFileSync(source, 'utf8'));
      if (content !== undefined) return { path: p, size: content.length, source, content };
    }
    return { path: p, size: lstatSync(source).size, source };
  });
  const tools = choice.tools === true ? ownToolsOf(paths, manifest) : [];
  for (const t of tools) {
    // A tool is shared whole or not at all: a tool with a link in it is refused, as Add refuses it (§5.4).
    const read = readToolFolder(paths.toolDir(t.name));
    if (!read.ok) return { ok: false, error: `The own tool ${t.id} cannot be shared: ${read.problem}` };
    for (const f of read.files) files.push({ path: `tools/${t.name}/${f.path}`, size: f.size, source: join(paths.toolDir(t.name), ...f.path.split('/')) });
  }
  // The skills of the library that the manifest lists. One that is missing or not valid here is left out and named.
  const librarySkills: string[] = [];
  if (choice.librarySkills !== false) {
    for (const name of [...new Set(manifest.skills ?? [])]) {
      if (!isSkillName(name)) continue;
      const dir = paths.librarySkillDir(name);
      const skill = readLibrarySkill(dir, name);
      if (!existsSync(dir) || skill.problems.length > 0) {
        skipped.push(`${LIBRARY_SKILLS_ROOT}/${name} (${existsSync(dir) ? 'not a valid skill' : 'not in the library'})`);
        continue;
      }
      librarySkills.push(name);
      for (const f of skill.files) files.push({ path: `${LIBRARY_SKILLS_ROOT}/${name}/${f.path}`, size: f.size, source: join(dir, ...f.path.split('/')) });
    }
  }
  return { ok: true, value: { files, skipped, tools, librarySkills } };
}

/** The files of a mission's folder that a shared file would hold, with their sizes. */
export function shareList(
  paths: Paths,
  id: string,
  choice: ShareChoice,
  tools: readonly string[] = [],
  skills: readonly string[] = [],
): { files: { path: string; size: number }[]; skipped: string[] } {
  const r = shareSources(paths, { id, tools: [...tools], skills: [...skills] }, choice);
  if (!r.ok) return { files: [], skipped: [r.error] };
  return { files: r.value.files.map((f) => ({ path: f.path, size: f.size })), skipped: r.value.skipped };
}

const MISSION_KIND: ShareKind = {
  format: SHARE_FORMAT,
  zipVersion: SHARE_FORMAT_VERSION,
  olderZipVersions: OLDER_SHARE_ZIP_VERSIONS,
  jsonVersions: [1, 2],
  label: 'a shared mission',
  maxContentBytes: MAX_SHARED_CONTENT_BYTES,
  maxFileBytes: MAX_SHARE_FILE_BYTES,
  maxZipBytes: MAX_SHARE_ZIP_BYTES,
  maxFiles: MAX_SHARED_FILES,
  pathProblem(path, head, version) {
    // The overview note of the mission is generated, so a file may hold it. The import ignores it (§E.2.3).
    if (typeof path === 'string' && path === overviewNotePath(head)) return undefined;
    const c = head.contains as { skills?: boolean; memory: boolean; data: boolean; tools?: boolean; library_skills?: boolean };
    const names = version >= 2 ? sharedToolNames(head) : [];
    // Versions 1 and 2 always hold the skills. Only version 5 and later hold skills of the library.
    return pathProblem(
      path,
      { skills: version < 3 || c.skills === true, memory: c.memory, data: c.data, tools: version >= 2 && c.tools === true, librarySkills: version >= 5 && c.library_skills === true },
      names,
      version >= 5 ? sharedLibrarySkillNames(head) : [],
    );
  },
  headProblem: (head, version) => headProblem(head, version),
};

/** The path of the overview note of the shared mission, `<name>.md`, or undefined when the file names no mission. */
function overviewNotePath(head: Record<string, unknown>): string | undefined {
  const name = (head.mission as { name?: unknown } | null | undefined)?.name;
  return typeof name === 'string' && /^[a-z][a-z0-9-]*$/.test(name) ? `${name}.md` : undefined;
}

function sharedLibrarySkillNames(head: Record<string, unknown>): string[] {
  const list = head.library_skills;
  if (!Array.isArray(list)) return [];
  return list.flatMap((t) => {
    const name = (t as { name?: unknown } | null)?.name;
    return isSkillName(name) ? [name] : [];
  });
}

function sharedToolNames(head: Record<string, unknown>): string[] {
  const list = head.tools;
  if (!Array.isArray(list)) return [];
  return list.flatMap((t) => {
    const id = (t as { id?: unknown } | null)?.id;
    const name = typeof id === 'string' ? toolName(id) : undefined;
    return name === undefined ? [] : [name];
  });
}

/**
 * Writes the shared zip file of a mission. Refuses when it would be over the limits. Each file is
 * read and compressed one at a time, so the memory holds the compressed file once, and one file's content.
 */
export function buildShareFile(
  paths: Paths,
  manifest: Manifest,
  choice: ShareChoice,
  programVersion: string,
  now: Date = new Date(),
): Result<BuiltShare> {
  const sources = shareSources(paths, manifest, choice);
  if (!sources.ok) return sources;
  const { files, skipped, tools, librarySkills } = sources.value;
  if (!files.some((f) => f.path === 'manifest.yaml')) return { ok: false, error: `The mission ${manifest.name} has no manifest file, so it cannot be shared.` };
  const withTools = choice.tools === true;
  const head: Record<string, unknown> = {
    created_at: now.toISOString(),
    program_version: programVersion,
    mission: { id: manifest.id, name: manifest.name, description: manifest.description },
    contains: { manifest: true, skills: choice.skills !== false, memory: choice.memory, data: choice.data, tools: withTools, library_skills: librarySkills.length > 0 },
    tools: tools.map((t) => ({ id: t.id })),
    library_skills: librarySkills.map((name) => ({ name })),
  };
  return buildZipBundle(MISSION_KIND, head, files, `${manifest.name}.mission.zip`, 'Leave out the data, or remove large files from it.', skipped, now);
}

/** Sets top-level keys of a manifest text, keeping its comments. */
export function setManifestKeys(text: string, values: Record<string, string | number>): string {
  const doc = YAML.parseDocument(text);
  if (!YAML.isMap(doc.contents)) return text;
  for (const [k, v] of Object.entries(values)) doc.set(k, v);
  return doc.toString();
}

/**
 * Reads a shared mission: the bytes of a zip file, or the text or the parsed value of the older
 * JSON form. The route that takes the file limits its body. Nothing is written. Versions 1 and 2
 * of the JSON form and versions 3 to 5, the zip file, are read.
 */
export function readShareFile(input: unknown): Result<ReadShare> {
  if (typeof input === 'string' && Buffer.byteLength(input) <= MAX_SHARE_FILE_BYTES) {
    // A text that is not JSON gets the message of a shared mission, not of a zip file.
    try {
      JSON.parse(input);
    } catch {
      return { ok: false, error: 'The file is not a shared mission: it is not JSON.' };
    }
  }
  const r = readShared(MISSION_KIND, input);
  if (!r.ok) return r;
  const { head, version, files } = r.value;
  const c = head.contains as { skills?: boolean; memory: boolean; data: boolean; tools?: boolean };
  const m = head.mission as { id: string; name: string; description: string };
  const withTools = version >= 2 && c.tools === true;
  const toolIds = withTools ? (head.tools as { id: string }[]).map((t) => t.id) : [];
  const tools: SharedTool[] = toolIds.map((id) => {
    const name = toolName(id) as string;
    const prefix = `tools/${name}/`;
    return { id, name, files: files.filter((f) => f.path.startsWith(prefix)).map((f) => ({ ...f, path: f.path.slice(prefix.length) })) };
  });
  for (const t of tools) if (!t.files.some((f) => f.path === 'tool.json')) return { ok: false, error: `The tool ${t.id} in the file has no tool.json.` };
  const withLibrarySkills = version >= 5 && (c as { library_skills?: boolean }).library_skills === true;
  const librarySkills: SharedLibrarySkill[] = (withLibrarySkills ? sharedLibrarySkillNames(head) : []).map((name) => {
    const prefix = `${LIBRARY_SKILLS_ROOT}/${name}/`;
    return { name, files: files.filter((f) => f.path.startsWith(prefix)).map((f) => ({ ...f, path: f.path.slice(prefix.length) })) };
  });
  const manifest = files.find((d) => d.path === 'manifest.yaml');
  if (manifest === undefined) return { ok: false, error: 'The file holds no manifest.yaml.' };
  const manifestText = manifest.content.toString('utf8');
  const doc = YAML.parseDocument(manifestText);
  if (doc.errors.length > 0) return { ok: false, error: `The manifest in the file is not valid YAML: ${doc.errors[0]?.message.split('\n')[0] ?? ''}` };
  if (!YAML.isMap(doc.contents)) return { ok: false, error: 'The manifest in the file is not a mapping of keys to values.' };
  return {
    ok: true,
    value: {
      mission: { id: m.id, name: m.name, description: m.description },
      contains: { manifest: true, skills: version < 3 || c.skills === true, librarySkills: withLibrarySkills, memory: c.memory, data: c.data, tools: withTools },
      formatVersion: version,
      programVersion: typeof head.program_version === 'string' ? head.program_version : 'unknown',
      createdAt: typeof head.created_at === 'string' ? head.created_at : '',
      manifestText,
      // The overview note is not added: the harness writes the note of the new mission itself.
      files: files.filter((d) => d.path !== 'manifest.yaml' && !d.path.startsWith('tools/') && !d.path.startsWith(`${LIBRARY_SKILLS_ROOT}/`) && d.path !== overviewNotePath(head)),
      tools,
      librarySkills,
    },
  };
}

/** The layer of a path of a mission's folder: README.md goes with the manifest. */
export function layerOf(path: string): Layer | 'manifest' {
  const root = path.split('/')[0];
  return root === 'skills' || root === 'memory' || root === 'data' || root === 'tools' || root === LIBRARY_SKILLS_ROOT ? root : 'manifest';
}

/** The checks of the fields that name the mission and what the file holds. */
function headProblem(f: Record<string, unknown>, version: number): string | undefined {
  const c = f.contains as Record<string, unknown> | null | undefined;
  if (c === null || typeof c !== 'object' || typeof c.memory !== 'boolean' || typeof c.data !== 'boolean') {
    return 'The file does not say whether it holds memory and data.';
  }
  if (version >= 3 && (c.manifest !== true || typeof c.skills !== 'boolean' || typeof c.tools !== 'boolean')) {
    return 'The file does not say whether it holds the manifest, the skills and the tools.';
  }
  if (version >= 5) {
    if (typeof c.library_skills !== 'boolean') return 'The file does not say whether it holds skills of the library.';
    if (c.library_skills === true) {
      const list = f.library_skills;
      if (!Array.isArray(list) || list.length > 100) return 'The file does not list its skills of the library.';
      const seen = new Set<string>();
      for (const t of list) {
        const name = (t as { name?: unknown } | null)?.name;
        if (!isSkillName(name)) return `The file lists a skill of the library whose name is not valid: ${JSON.stringify(name).slice(0, 60)}.`;
        if (seen.has(name)) return `The file lists the skill ${name} twice.`;
        seen.add(name);
      }
    }
  }
  const m = f.mission as Record<string, unknown> | null | undefined;
  if (m === null || typeof m !== 'object' || typeof m.id !== 'string' || typeof m.name !== 'string' || typeof m.description !== 'string') {
    return 'The file does not name its mission.';
  }
  if (version >= 2 && c.tools === true) {
    const list = f.tools;
    if (!Array.isArray(list) || list.length > 50) return 'The file does not list its tools.';
    const seen = new Set<string>();
    for (const t of list) {
      const id = (t as { id?: unknown } | null)?.id;
      const name = typeof id === 'string' ? toolName(id) : undefined;
      if (name === undefined || !isToolName(name)) return `The file lists a tool whose id is not valid: ${JSON.stringify(id).slice(0, 60)}.`;
      if (seen.has(id as string)) return `The file lists the tool ${String(id)} twice.`;
      seen.add(id as string);
    }
  }
  return undefined;
}
