import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import YAML from 'yaml';
import type { Paths } from '../paths.js';
import type { Manifest } from '../types.js';

/**
 * The shared file of one mission (§5.2): one JSON file that holds the manifest, the skills and,
 * when the user ticks them, the memory and the data. It never holds a secret value, the session
 * or the logbook. The harness writes and reads it with Node.js alone and unpacks nothing with
 * another program.
 */

export const SHARE_FORMAT = 'mission-agent.mission';
export const SHARE_FORMAT_VERSION = 1;
/** The most bytes that the files in a shared file add up to: 64 MB. */
export const MAX_SHARED_CONTENT_BYTES = 64 * 1024 * 1024;
/**
 * The largest shared file, in bytes: 90 MB. Base64 makes the content a third larger, so 64 MB of
 * files take about 85.4 MB. The rest is room for the paths and the checksums.
 */
export const MAX_SHARE_FILE_BYTES = 90 * 1024 * 1024;
export const MAX_SHARED_FILES = 2000;
const MAX_PATH_CHARS = 300;

export interface ShareChoice {
  memory: boolean;
  data: boolean;
}

export interface SharedFileEntry {
  path: string;
  size: number;
  sha256: string;
  content_base64: string;
}

export interface SharedMissionFile {
  format: typeof SHARE_FORMAT;
  format_version: number;
  created_at: string;
  program_version: string;
  mission: { id: string; name: string; description: string };
  contains: { manifest: true; skills: true; memory: boolean; data: boolean };
  files: SharedFileEntry[];
}

/** What the page shows before anything is written, and what the import writes. */
export interface ReadShare {
  mission: { id: string; name: string; description: string };
  contains: SharedMissionFile['contains'];
  programVersion: string;
  createdAt: string;
  /** The manifest text after every `gate:allow` was removed. */
  manifestText: string;
  /** The action of each `gate:allow` that was removed. */
  removedAllows: string[];
  /** Every file but the manifest, with its decoded content. */
  files: { path: string; size: number; content: Buffer }[];
}

export type Result<T> = { ok: true; value: T } | { ok: false; error: string };

const sha256 = (b: Buffer) => createHash('sha256').update(b).digest('hex');

/** The first part of a path that the file may hold, and whether it is a folder. */
const ROOTS: Record<string, 'file' | 'folder'> = {
  'manifest.yaml': 'file',
  'README.md': 'file',
  skills: 'folder',
  memory: 'folder',
  data: 'folder',
};

/**
 * Why a path of the shared file is refused, or undefined. A path is relative to the mission's
 * folder, uses `/` between its parts, has no `.`, `..` or empty part, and starts at one of ROOTS.
 */
export function pathProblem(path: unknown, contains: { memory: boolean; data: boolean }): string | undefined {
  if (typeof path !== 'string') return 'A path is not a text.';
  const shown = JSON.stringify(path.slice(0, 80));
  if (path.length === 0 || path.length > MAX_PATH_CHARS) return `The path ${shown} is empty or longer than ${MAX_PATH_CHARS} characters.`;
  // Control characters, a backslash and a colon have no place in a path of this file.
  if (/[\u0000-\u001f\u007f\\:]/.test(path)) return `The path ${shown} holds a character that a path of this file must not hold.`;
  if (path.startsWith('/')) return `The path ${shown} is absolute. Every path must be relative to the mission's folder.`;
  const parts = path.split('/');
  for (const part of parts) {
    if (part === '' || part === '.' || part === '..') return `The path ${shown} has an empty part, or a "." or ".." part.`;
  }
  const root = parts[0] as string;
  const kind = ROOTS[root];
  if (kind === undefined) return `The path ${shown} is outside the parts a shared mission may hold: manifest.yaml, README.md, skills, memory and data.`;
  if (kind === 'file' && parts.length !== 1) return `The path ${shown} must be the file ${root} itself.`;
  if (kind === 'folder' && parts.length < 2) return `The path ${shown} names the folder ${root}, not a file in it.`;
  if (root === 'memory' && !contains.memory) return `The path ${shown} is in memory, but the file says that it holds no memory.`;
  if (root === 'data' && !contains.data) return `The path ${shown} is in data, but the file says that it holds no data.`;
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

/** The files of a mission's folder that a shared file would hold, with their sizes. */
export function shareList(paths: Paths, id: string, choice: ShareChoice): { files: { path: string; size: number }[]; skipped: string[] } {
  const dir = paths.missionDir(id);
  const found: string[] = [];
  const skipped: string[] = [];
  for (const name of ['manifest.yaml', 'README.md']) {
    const full = join(dir, name);
    if (!existsSync(full)) continue;
    const st = lstatSync(full);
    if (st.isFile()) found.push(name);
    else skipped.push(`${name} (${st.isSymbolicLink() ? 'a link' : 'not a regular file'})`);
  }
  const folders = ['skills', ...(choice.memory ? ['memory'] : []), ...(choice.data ? ['data'] : [])];
  for (const folder of folders) {
    const full = join(dir, folder);
    if (existsSync(full) && lstatSync(full).isSymbolicLink()) skipped.push(`${folder} (a link)`);
    else walk(full, dir, found, skipped);
  }
  return { files: found.map((p) => ({ path: p, size: lstatSync(join(dir, ...p.split('/'))).size })), skipped };
}

/** A shared file as it is sent: its parts in order, which add up to `bytes`. */
export interface BuiltShare {
  /** The parts of the file. Joined, they are the JSON text. They are sent one after the other, so no joined copy is made. */
  parts: Buffer[];
  bytes: number;
  fileName: string;
  files: { path: string; size: number }[];
  skipped: string[];
}

/**
 * Writes the shared file of a mission. Refuses when it would be over the limits. Each file is read
 * and encoded one at a time, so the memory holds the encoded file once, and one file's content.
 */
export function buildShareFile(
  paths: Paths,
  manifest: Manifest,
  choice: ShareChoice,
  programVersion: string,
  now: Date = new Date(),
): Result<BuiltShare> {
  const { files, skipped } = shareList(paths, manifest.id, choice);
  if (!files.some((f) => f.path === 'manifest.yaml')) return { ok: false, error: `The mission ${manifest.name} has no manifest file, so it cannot be shared.` };
  if (files.length > MAX_SHARED_FILES) {
    return { ok: false, error: `The mission has ${files.length} files to share, more than ${MAX_SHARED_FILES}. Leave out the data, or remove files from it.` };
  }
  const tooMuch = (total: number): Result<BuiltShare> => ({
    ok: false,
    error: `The files to share add up to ${against(total, MAX_SHARED_CONTENT_BYTES)}. Leave out the data, or remove large files from it.`,
  });
  const listed = files.reduce((n, f) => n + f.size, 0);
  if (listed > MAX_SHARED_CONTENT_BYTES) return tooMuch(listed);

  const head: Omit<SharedMissionFile, 'files'> = {
    format: SHARE_FORMAT,
    format_version: SHARE_FORMAT_VERSION,
    created_at: now.toISOString(),
    program_version: programVersion,
    mission: { id: manifest.id, name: manifest.name, description: manifest.description },
    contains: { manifest: true, skills: true, memory: choice.memory, data: choice.data },
  };
  const headText = JSON.stringify(head);
  const parts: Buffer[] = [Buffer.from(`${headText.slice(0, -1)},"files":[`)];
  const dir = paths.missionDir(manifest.id);
  const sent: { path: string; size: number }[] = [];
  let total = 0;
  for (const [i, f] of files.entries()) {
    const content = readFileSync(join(dir, ...f.path.split('/')));
    // A file can grow between the list and the read. The limit counts what is read.
    total += content.length;
    if (total > MAX_SHARED_CONTENT_BYTES) return tooMuch(total);
    const meta = JSON.stringify({ path: f.path, size: content.length, sha256: sha256(content) });
    parts.push(Buffer.from(`${i === 0 ? '' : ','}\n${meta.slice(0, -1)},"content_base64":"`));
    parts.push(Buffer.from(content.toString('base64'), 'latin1'));
    parts.push(Buffer.from('"}'));
    sent.push({ path: f.path, size: content.length });
  }
  parts.push(Buffer.from('\n]}\n'));
  const bytes = parts.reduce((n, b) => n + b.length, 0);
  if (bytes > MAX_SHARE_FILE_BYTES) {
    return { ok: false, error: `The shared file would have ${mb(bytes)}, more than the limit of ${mb(MAX_SHARE_FILE_BYTES)}. Leave out the data.` };
  }
  return { ok: true, value: { parts, bytes, fileName: `${manifest.name}.mission.json`, files: sent, skipped } };
}

/** The text of a built shared file, for a test or a small file. */
export function shareText(built: BuiltShare): string {
  return Buffer.concat(built.parts).toString('utf8');
}

function mb(n: number): string {
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

/** A size against its limit, in bytes too when the two look the same in MB. */
function against(n: number, limit: number): string {
  return mb(n) === mb(limit) ? `${n} bytes, more than the limit of ${limit} bytes (${mb(limit)})` : `${mb(n)}, more than the limit of ${mb(limit)}`;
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

/** Reads and checks a shared file. Nothing is written. */
/**
 * Reads a shared file: its text, or the JSON value that the server already parsed from the body
 * of a request. The route that takes the file limits that body to MAX_SHARE_FILE_BYTES.
 */
export function readShareFile(raw: unknown): Result<ReadShare> {
  let data: unknown = raw;
  if (typeof raw === 'string') {
    const bytes = Buffer.byteLength(raw);
    if (bytes > MAX_SHARE_FILE_BYTES) return { ok: false, error: `The file has ${mb(bytes)}. A shared mission has at most ${mb(MAX_SHARE_FILE_BYTES)}.` };
    try {
      data = JSON.parse(raw);
    } catch {
      return { ok: false, error: 'The file is not a shared mission: it is not JSON.' };
    }
  }
  const f = data as Partial<SharedMissionFile> | null;
  if (f === null || typeof f !== 'object' || Array.isArray(f) || f.format !== SHARE_FORMAT) {
    return { ok: false, error: `The file is not a shared mission: its format is not ${SHARE_FORMAT}.` };
  }
  if (f.format_version !== SHARE_FORMAT_VERSION) {
    return {
      ok: false,
      error: `The file has format version ${JSON.stringify(f.format_version)}. This program reads version ${SHARE_FORMAT_VERSION}. A newer program may read it.`,
    };
  }
  const c = f.contains;
  if (c === null || typeof c !== 'object' || typeof c.memory !== 'boolean' || typeof c.data !== 'boolean') {
    return { ok: false, error: 'The file does not say whether it holds memory and data.' };
  }
  const m = f.mission;
  if (m === null || typeof m !== 'object' || typeof m.id !== 'string' || typeof m.name !== 'string' || typeof m.description !== 'string') {
    return { ok: false, error: 'The file does not name its mission.' };
  }
  if (!Array.isArray(f.files)) return { ok: false, error: 'The file has no list of files.' };
  if (f.files.length > MAX_SHARED_FILES) return { ok: false, error: `The file holds ${f.files.length} files. A shared mission has at most ${MAX_SHARED_FILES}.` };
  // The sizes the file states are added up first, so a file over the limit is refused before any decoding.
  const declared = (f.files as unknown[]).reduce<number>((n, e) => n + (typeof (e as SharedFileEntry | null)?.size === 'number' ? (e as SharedFileEntry).size : 0), 0);
  if (declared > MAX_SHARED_CONTENT_BYTES) {
    return { ok: false, error: `The files in it add up to ${against(declared, MAX_SHARED_CONTENT_BYTES)} for a shared mission.` };
  }

  const seen = new Set<string>();
  const decoded: { path: string; size: number; content: Buffer }[] = [];
  let total = 0;
  for (const e of f.files as unknown[]) {
    const entry = e as Partial<SharedFileEntry> | null;
    if (entry === null || typeof entry !== 'object') return { ok: false, error: 'An entry of the list of files is not an object.' };
    const problem = pathProblem(entry.path, c);
    if (problem !== undefined) return { ok: false, error: problem };
    const path = entry.path as string;
    // The disk of a Mac does not tell upper and lower case apart, so two such paths would be one file.
    const key = path.toLowerCase();
    if (seen.has(key)) return { ok: false, error: `The path ${JSON.stringify(path)} is in the file twice, or differs from another path only in case.` };
    seen.add(key);
    if (typeof entry.content_base64 !== 'string' || !/^[A-Za-z0-9+/]*={0,2}$/.test(entry.content_base64) || entry.content_base64.length % 4 !== 0) {
      return { ok: false, error: `The content of ${path} is not valid base64.` };
    }
    const content = Buffer.from(entry.content_base64, 'base64');
    if (!Number.isInteger(entry.size) || entry.size !== content.length) return { ok: false, error: `The size of ${path} does not match its content.` };
    if (typeof entry.sha256 !== 'string' || entry.sha256.toLowerCase() !== sha256(content)) {
      return { ok: false, error: `The content of ${path} does not match its SHA-256. The file may be damaged.` };
    }
    total += content.length;
    if (total > MAX_SHARED_CONTENT_BYTES) {
      return { ok: false, error: `The files in it add up to more than ${mb(MAX_SHARED_CONTENT_BYTES)}, the limit for a shared mission.` };
    }
    decoded.push({ path, size: content.length, content });
  }
  // A file and a folder of the same name cannot both be written.
  for (const d of decoded) {
    const parts = d.path.toLowerCase().split('/');
    for (let i = 1; i < parts.length; i++) {
      const prefix = parts.slice(0, i).join('/');
      if (seen.has(prefix)) return { ok: false, error: `The path ${JSON.stringify(d.path)} is inside ${JSON.stringify(prefix)}, which is also a file.` };
    }
  }
  const manifest = decoded.find((d) => d.path === 'manifest.yaml');
  if (manifest === undefined) return { ok: false, error: 'The file holds no manifest.yaml.' };
  const stripped = withoutAllows(manifest.content.toString('utf8'));
  if (!stripped.ok) return stripped;
  return {
    ok: true,
    value: {
      mission: { id: m.id, name: m.name, description: m.description },
      contains: { manifest: true, skills: true, memory: c.memory, data: c.data },
      programVersion: typeof f.program_version === 'string' ? f.program_version : 'unknown',
      createdAt: typeof f.created_at === 'string' ? f.created_at : '',
      manifestText: stripped.value.text,
      removedAllows: stripped.value.removed,
      files: decoded.filter((d) => d.path !== 'manifest.yaml'),
    },
  };
}

/**
 * Writes files of a shared mission below a folder. Each file is new: an existing file is never
 * replaced, except those named in `replace`. Each path is checked again against the folder.
 */
export function writeSharedFiles(dir: string, files: { path: string; content: Buffer }[], replace: Set<string> = new Set()): void {
  const base = resolve(dir);
  for (const f of files) {
    const target = resolve(base, ...f.path.split('/'));
    if (!target.startsWith(base + sep)) throw new Error(`The path ${f.path} leads outside the mission's folder.`);
    mkdirSync(dirname(target), { recursive: true });
    // Every folder on the way must be a real folder of this mission, not a link.
    for (let p = dirname(target); p !== base; p = dirname(p)) {
      if (lstatSync(p).isSymbolicLink()) throw new Error(`The folder of ${f.path} is a link.`);
    }
    writeFileSync(target, f.content, { flag: replace.has(f.path) ? 'w' : 'wx', mode: 0o600 });
  }
}
