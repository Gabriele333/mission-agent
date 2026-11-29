import { existsSync, lstatSync, readdirSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import YAML from 'yaml';
import type { Paths } from '../paths.js';
import { isToolName, toolName } from '../tools/own/format.js';
import { readToolFolder } from '../tools/own/folder.js';
import type { Manifest } from '../types.js';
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
 * ticks them, the skills, the memory, the data and the own tools that the mission lists. It never
 * holds a secret value, the session or the logbook. It has the form of every shared file of the
 * Settings page (share-file.ts). The older JSON form, versions 1 and 2, is still read.
 */

export const SHARE_FORMAT = 'mission-agent.mission';
/** Version 3 is a zip file (0.2.8). Version 2 can hold own tools (0.2.5). Version 1 holds none. Both are JSON, and are still read. */
export const SHARE_FORMAT_VERSION = 3;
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
export const LAYERS = ['skills', 'memory', 'data', 'tools'] as const;
export type Layer = (typeof LAYERS)[number];

export interface ShareChoice {
  /** The skills. Default: in. */
  skills?: boolean;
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
  contains: { manifest: true; skills: boolean; memory: boolean; data: boolean; tools: boolean };
  formatVersion: number;
  programVersion: string;
  createdAt: string;
  /** The manifest text after every `gate:allow` was removed. */
  manifestText: string;
  /** The action of each `gate:allow` that was removed. */
  removedAllows: string[];
  /** Every file of the mission's folder but the manifest and the tools, with its decoded content. */
  files: DecodedFile[];
  /** The own tools in the file. */
  tools: SharedTool[];
}

/** The first part of a path that the file may hold, and whether it is a folder. */
const ROOTS: Record<string, 'file' | 'folder'> = {
  'manifest.yaml': 'file',
  'README.md': 'file',
  skills: 'folder',
  memory: 'folder',
  data: 'folder',
  tools: 'folder',
};

/**
 * Why a path of the shared file is refused, or undefined. A path is relative to the mission's
 * folder, uses `/` between its parts, has no `.`, `..` or empty part, and starts at one of ROOTS.
 * A path below `tools/` names a tool that the file lists.
 */
export function pathProblem(
  path: unknown,
  contains: { skills?: boolean; memory: boolean; data: boolean; tools?: boolean },
  toolNames: readonly string[] = [],
): string | undefined {
  const plain = plainPathParts(path, "the mission's folder");
  if ('problem' in plain) return plain.problem;
  const { parts } = plain;
  const shown = JSON.stringify((path as string).slice(0, 80));
  const root = parts[0] as string;
  const kind = ROOTS[root];
  if (kind === undefined) return `The path ${shown} is outside the parts a shared mission may hold: manifest.yaml, README.md, skills, memory, data and tools.`;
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

/** The own tools of a manifest whose folder is in `tools/`: the ones a shared mission can carry. */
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

/** The files of a mission that a shared file would hold, with their sizes and where they are. */
export function shareSources(
  paths: Paths,
  manifest: Pick<Manifest, 'id' | 'tools'>,
  choice: ShareChoice,
): Result<{ files: ShareSource[]; skipped: string[]; tools: { id: string; name: string }[] }> {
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
    return { path: p, size: lstatSync(source).size, source };
  });
  const tools = choice.tools === true ? ownToolsOf(paths, manifest) : [];
  for (const t of tools) {
    // A tool is shared whole or not at all: a tool with a link in it is refused, as Add refuses it (§5.4).
    const read = readToolFolder(paths.toolDir(t.name));
    if (!read.ok) return { ok: false, error: `The own tool ${t.id} cannot be shared: ${read.problem}` };
    for (const f of read.files) files.push({ path: `tools/${t.name}/${f.path}`, size: f.size, source: join(paths.toolDir(t.name), ...f.path.split('/')) });
  }
  return { ok: true, value: { files, skipped, tools } };
}

/** The files of a mission's folder that a shared file would hold, with their sizes. */
export function shareList(paths: Paths, id: string, choice: ShareChoice, tools: readonly string[] = []): { files: { path: string; size: number }[]; skipped: string[] } {
  const r = shareSources(paths, { id, tools: [...tools] }, choice);
  if (!r.ok) return { files: [], skipped: [r.error] };
  return { files: r.value.files.map((f) => ({ path: f.path, size: f.size })), skipped: r.value.skipped };
}

const MISSION_KIND: ShareKind = {
  format: SHARE_FORMAT,
  zipVersion: SHARE_FORMAT_VERSION,
  jsonVersions: [1, 2],
  label: 'a shared mission',
  maxContentBytes: MAX_SHARED_CONTENT_BYTES,
  maxFileBytes: MAX_SHARE_FILE_BYTES,
  maxZipBytes: MAX_SHARE_ZIP_BYTES,
  maxFiles: MAX_SHARED_FILES,
  pathProblem(path, head, version) {
    // The overview note of the mission is generated, so a file may hold it. The import ignores it (§E.2.3).
    if (typeof path === 'string' && path === overviewNotePath(head)) return undefined;
    const c = head.contains as { skills?: boolean; memory: boolean; data: boolean; tools?: boolean };
    const names = version >= 2 ? sharedToolNames(head) : [];
    // Versions 1 and 2 always hold the skills.
    return pathProblem(path, { skills: version < 3 || c.skills === true, memory: c.memory, data: c.data, tools: version >= 2 && c.tools === true }, names);
  },
  headProblem: (head, version) => headProblem(head, version),
};

/** The path of the overview note of the shared mission, `<name>.md`, or undefined when the file names no mission. */
function overviewNotePath(head: Record<string, unknown>): string | undefined {
  const name = (head.mission as { name?: unknown } | null | undefined)?.name;
  return typeof name === 'string' && /^[a-z][a-z0-9-]*$/.test(name) ? `${name}.md` : undefined;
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
  const { files, skipped, tools } = sources.value;
  if (!files.some((f) => f.path === 'manifest.yaml')) return { ok: false, error: `The mission ${manifest.name} has no manifest file, so it cannot be shared.` };
  const withTools = choice.tools === true;
  const head: Record<string, unknown> = {
    created_at: now.toISOString(),
    program_version: programVersion,
    mission: { id: manifest.id, name: manifest.name, description: manifest.description },
    contains: { manifest: true, skills: choice.skills !== false, memory: choice.memory, data: choice.data, tools: withTools },
    tools: tools.map((t) => ({ id: t.id })),
  };
  return buildZipBundle(MISSION_KIND, head, files, `${manifest.name}.mission.zip`, 'Leave out the data, or remove large files from it.', skipped, now);
}

/** Removes every `gate:allow` of a manifest text. Returns the new text and the actions it named. */
export function withoutAllows(text: string): Result<{ text: string; removed: string[] }> {
  const doc = YAML.parseDocument(text);
  if (doc.errors.length > 0) return { ok: false, error: `The manifest in the file is not valid YAML: ${doc.errors[0]?.message.split('\n')[0] ?? ''}` };
  if (!YAML.isMap(doc.contents)) return { ok: false, error: 'The manifest in the file is not a mapping of keys to values.' };
  const gates = doc.contents.get('gates', true);
  const removed: string[] = [];
  if (YAML.isSeq(gates)) {
    gates.items = gates.items.filter((item) => {
      const rule = YAML.isMap(item) ? (item.toJSON() as Record<string, unknown>) : undefined;
      if (rule?.use !== 'gate:allow') return true;
      removed.push(typeof rule.for === 'string' ? rule.for : '(no action)');
      return false;
    });
  }
  return { ok: true, value: { text: removed.length > 0 ? doc.toString() : text, removed } };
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
 * of the JSON form and version 3, the zip file, are read.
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
  const manifest = files.find((d) => d.path === 'manifest.yaml');
  if (manifest === undefined) return { ok: false, error: 'The file holds no manifest.yaml.' };
  const stripped = withoutAllows(manifest.content.toString('utf8'));
  if (!stripped.ok) return stripped;
  return {
    ok: true,
    value: {
      mission: { id: m.id, name: m.name, description: m.description },
      contains: { manifest: true, skills: version < 3 || c.skills === true, memory: c.memory, data: c.data, tools: withTools },
      formatVersion: version,
      programVersion: typeof head.program_version === 'string' ? head.program_version : 'unknown',
      createdAt: typeof head.created_at === 'string' ? head.created_at : '',
      manifestText: stripped.value.text,
      removedAllows: stripped.value.removed,
      // The overview note is not added: the harness writes the note of the new mission itself.
      files: files.filter((d) => d.path !== 'manifest.yaml' && !d.path.startsWith('tools/') && d.path !== overviewNotePath(head)),
      tools,
    },
  };
}

/** The layer of a path of a mission's folder: README.md goes with the manifest. */
export function layerOf(path: string): Layer | 'manifest' {
  const root = path.split('/')[0];
  return root === 'skills' || root === 'memory' || root === 'data' || root === 'tools' ? root : 'manifest';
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
