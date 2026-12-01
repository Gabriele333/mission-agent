import { createHash } from 'node:crypto';
import { lstatSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import type { ServerResponse } from 'node:http';
import { dirname, resolve, sep } from 'node:path';
import { isZip, listZip, nameKey, readZipEntry, zipWriter } from './zip.js';

/**
 * The form of every shared file of the Settings page (chapter 5.2, 5.3, 5.4). Share writes a zip
 * file. Its first entry is `mission-agent.json`, the descriptor: a `format`, a `format_version`,
 * some fields that name what the file holds, and `files`, with the `path`, the `size` and the
 * `sha256` of every other entry. The other entries are the plain files at their paths, so a person
 * who unzips the file sees readable folders.
 *
 * Before version 0.2.8, a shared file was one JSON object, with the content of each file in
 * `content_base64`. That form is still read. A shared mission, a shared tool and the shared memory
 * of a mission differ only in their kind below. The harness writes and reads these files with
 * Node.js alone, and unpacks nothing with another program.
 */

export type Result<T> = { ok: true; value: T } | { ok: false; error: string };

export interface SharedFileEntry {
  path: string;
  size: number;
  sha256: string;
  content_base64: string;
}

/** The name of the descriptor, the first entry of a shared zip file. */
export const DESCRIPTOR_NAME = 'mission-agent.json';
/** The largest descriptor. 2,000 paths of 300 characters with their checksums fit well below it. */
export const MAX_DESCRIPTOR_BYTES = 2 * 1024 * 1024;

/** One kind of shared file. */
export interface ShareKind {
  format: string;
  /** The version of the zip form, which Share writes. */
  zipVersion: number;
  /** Older versions of the zip form that this program still reads. */
  olderZipVersions?: readonly number[];
  /** The versions of the older JSON form that this program reads. */
  jsonVersions: readonly number[];
  /** For the messages: "a shared mission". */
  label: string;
  maxContentBytes: number;
  /** The largest file of the older JSON form. */
  maxFileBytes: number;
  /** The largest zip file. */
  maxZipBytes: number;
  maxFiles: number;
  /** Why a path is refused for this kind and this head, or undefined. */
  pathProblem(path: string, head: Record<string, unknown>, version: number): string | undefined;
  /** Why the fields that name what the file holds are refused, or undefined. Checked before any path. */
  headProblem?(head: Record<string, unknown>, version: number): string | undefined;
}

/** A file to put in a shared file: its path in the file, and where it is on the disk. */
export interface ShareSource {
  path: string;
  size: number;
  source: string;
  /** The content to share instead of the file at `source`, such as a manifest without the settings of its tools. */
  content?: Buffer;
}

/** A shared file as it is sent: its parts in order, which add up to `bytes`. */
export interface BuiltShare {
  /** The parts of the zip file. They are sent one after the other, so no joined copy is made. */
  parts: Buffer[];
  bytes: number;
  fileName: string;
  files: { path: string; size: number }[];
  skipped: string[];
}

export interface DecodedFile {
  path: string;
  size: number;
  content: Buffer;
}

export interface ReadBundle {
  version: number;
  /** Every field but `files`. */
  head: Record<string, unknown>;
  files: DecodedFile[];
}

const MAX_PATH_CHARS = 300;

export const sha256 = (b: Buffer) => createHash('sha256').update(b).digest('hex');

export function mb(n: number): string {
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

/** A size against its limit, in bytes too when the two look the same in MB. */
export function against(n: number, limit: number): string {
  return mb(n) === mb(limit) ? `${n} bytes, more than the limit of ${limit} bytes (${mb(limit)})` : `${mb(n)}, more than the limit of ${mb(limit)}`;
}

/**
 * The checks that every path of a shared file passes: a relative path of at most 300 characters,
 * with `/` between its parts, no `.`, `..` or empty part, and no control character, backslash or colon.
 * Returns the parts, or the problem.
 */
export function plainPathParts(path: unknown, base: string): { parts: string[] } | { problem: string } {
  if (typeof path !== 'string') return { problem: 'A path is not a text.' };
  const shown = JSON.stringify(path.slice(0, 80));
  if (path.length === 0 || path.length > MAX_PATH_CHARS) return { problem: `The path ${shown} is empty or longer than ${MAX_PATH_CHARS} characters.` };
  if (/[\u0000-\u001f\u007f\\:]/.test(path)) return { problem: `The path ${shown} holds a character that a path of this file must not hold.` };
  if (path.startsWith('/')) return { problem: `The path ${shown} is absolute. Every path must be relative to ${base}.` };
  const parts = path.split('/');
  for (const part of parts) {
    if (part === '' || part === '.' || part === '..') return { problem: `The path ${shown} has an empty part, or a "." or ".." part.` };
  }
  return { parts };
}

/**
 * Builds a shared zip file. Refuses when it would be over the limits of its kind. Each file is
 * read and compressed one at a time, so the memory holds the compressed file once, and the plain
 * content of one file. The descriptor goes first. It lists every other entry.
 */
export function buildZipBundle(
  kind: ShareKind,
  head: Record<string, unknown>,
  files: ShareSource[],
  fileName: string,
  advice: string,
  skipped: string[] = [],
  now: Date = new Date(),
): Result<BuiltShare> {
  if (files.length > kind.maxFiles) {
    return { ok: false, error: `There are ${files.length} files to share, more than ${kind.maxFiles}. ${advice}` };
  }
  const tooMuch = (total: number): Result<BuiltShare> => ({ ok: false, error: `The files to share add up to ${against(total, kind.maxContentBytes)}. ${advice}` });
  const listed = files.reduce((n, f) => n + f.size, 0);
  if (listed > kind.maxContentBytes) return tooMuch(listed);

  const zip = zipWriter(now);
  const sent: { path: string; size: number; sha256: string }[] = [];
  let total = 0;
  for (const f of files) {
    const content = f.content ?? readFileSync(f.source);
    // A file can grow between the list and the read. The limit counts what is read.
    total += content.length;
    if (total > kind.maxContentBytes) return tooMuch(total);
    zip.add(f.path, content);
    sent.push({ path: f.path, size: content.length, sha256: sha256(content) });
  }
  const descriptor = { format: kind.format, format_version: kind.zipVersion, ...head, files: sent };
  zip.add(DESCRIPTOR_NAME, Buffer.from(`${JSON.stringify(descriptor, null, 2)}\n`), true);
  const parts = zip.finish();
  const bytes = parts.reduce((n, b) => n + b.length, 0);
  if (bytes > kind.maxZipBytes) {
    return { ok: false, error: `The shared file would have ${mb(bytes)}, more than the limit of ${mb(kind.maxZipBytes)}. ${advice}` };
  }
  return { ok: true, value: { parts, bytes, fileName, files: sent.map((x) => ({ path: x.path, size: x.size })), skipped } };
}

/** The bytes of a built shared file, for a test or a small file. */
export function shareBytes(built: BuiltShare): Buffer {
  return Buffer.concat(built.parts);
}

const CHANGED = 'The file was changed after it was shared.';

/**
 * Reads and checks a shared zip file of one kind. Nothing is written. The structure is checked
 * first, then the descriptor. The sizes that the central directory states are added up before
 * anything but the descriptor is inflated. Every entry must be in the descriptor with the same
 * size, and every file in the descriptor must be an entry. Each entry is checked against its
 * CRC-32 and its SHA-256.
 */
export function readZipBundle(kind: ShareKind, bytes: Buffer): Result<ReadBundle> {
  if (bytes.length > kind.maxZipBytes) return { ok: false, error: `The file has ${mb(bytes.length)}. ${capital(kind.label)} has at most ${mb(kind.maxZipBytes)}.` };
  const listed = listZip(bytes, { maxBytes: kind.maxZipBytes, maxEntries: kind.maxFiles + 1 });
  if (!listed.ok) return listed;
  const entries = listed.value;
  const first = entries[0];
  if (first === undefined || first.name !== DESCRIPTOR_NAME) {
    return { ok: false, error: `The file is not ${kind.label}: its first entry is not ${DESCRIPTOR_NAME}.` };
  }
  if (first.size > MAX_DESCRIPTOR_BYTES) return { ok: false, error: `${DESCRIPTOR_NAME} has ${first.size} bytes, more than the limit of ${MAX_DESCRIPTOR_BYTES}.` };
  const rest = entries.slice(1);
  if (rest.length > kind.maxFiles) return { ok: false, error: `The file holds ${rest.length} files. ${capital(kind.label)} has at most ${kind.maxFiles}.` };
  // Every name is a plain relative path, before anything else is read.
  for (const e of rest) {
    const plain = plainPathParts(e.name, 'the folder of the file');
    if ('problem' in plain) return { ok: false, error: plain.problem };
  }
  const declared = rest.reduce((n, e) => n + e.size, 0);
  if (declared > kind.maxContentBytes) return { ok: false, error: `The files in it add up to ${against(declared, kind.maxContentBytes)} for ${kind.label}.` };

  const raw = readZipEntry(bytes, first);
  if (!raw.ok) return raw;
  let data: unknown;
  try {
    data = JSON.parse(raw.value.toString('utf8'));
  } catch {
    return { ok: false, error: `The file is not ${kind.label}: ${DESCRIPTOR_NAME} is not JSON.` };
  }
  if (data === null || typeof data !== 'object' || Array.isArray(data)) return { ok: false, error: `The file is not ${kind.label}: its format is not ${kind.format}.` };
  const f = data as Record<string, unknown>;
  if (f.format !== kind.format) return { ok: false, error: `The file is not ${kind.label}: its format is not ${kind.format}.` };
  const version = f.format_version;
  if (typeof version !== 'number' || !zipVersions(kind).includes(version)) {
    return {
      ok: false,
      error: `The file has format version ${JSON.stringify(version)}. This program reads version ${versionWords(zipVersions(kind))} as a zip file. A newer program may read it.`,
    };
  }
  const head: Record<string, unknown> = { ...f };
  delete head.files;
  const headIssue = kind.headProblem?.(head, version);
  if (headIssue !== undefined) return { ok: false, error: headIssue };

  const list = f.files;
  if (!Array.isArray(list)) return { ok: false, error: `${DESCRIPTOR_NAME} has no list of files.` };
  const wanted = new Map<string, { path: string; size: number; sha256: string }>();
  for (const e of list as unknown[]) {
    const x = e as { path?: unknown; size?: unknown; sha256?: unknown } | null;
    if (x === null || typeof x !== 'object' || typeof x.path !== 'string' || !Number.isInteger(x.size) || typeof x.sha256 !== 'string' || !/^[0-9a-f]{64}$/i.test(x.sha256)) {
      return { ok: false, error: `An entry of the list of files in ${DESCRIPTOR_NAME} is not a path with its size and its SHA-256.` };
    }
    const key = nameKey(x.path);
    if (wanted.has(key)) return { ok: false, error: `The path ${JSON.stringify(x.path)} is in the list of files twice, or differs from another path only in case or in its Unicode form.` };
    wanted.set(key, { path: x.path, size: x.size as number, sha256: x.sha256.toLowerCase() });
  }
  // The entries and the list must be the same files. Anything else, such as __MACOSX/ or .DS_Store, was added later.
  const present = new Set<string>();
  for (const e of rest) {
    const w = wanted.get(nameKey(e.name));
    if (w === undefined || w.path !== e.name) return { ok: false, error: `The file holds ${JSON.stringify(e.name.slice(0, 80))}, which its list of files does not name. ${CHANGED}` };
    if (w.size !== e.size) return { ok: false, error: `The size of ${e.name} is not the size in the list of files. ${CHANGED}` };
    present.add(nameKey(e.name));
  }
  for (const [key, w] of wanted) {
    if (!present.has(key)) return { ok: false, error: `The list of files names ${JSON.stringify(w.path.slice(0, 80))}, which the file does not hold. ${CHANGED}` };
  }
  for (const e of rest) {
    const problem = kind.pathProblem(e.name, head, version);
    if (problem !== undefined) return { ok: false, error: problem };
  }
  const prefix = folderClash(rest.map((e) => e.name));
  if (prefix !== undefined) return { ok: false, error: prefix };

  const decoded: DecodedFile[] = [];
  for (const e of rest) {
    const content = readZipEntry(bytes, e);
    if (!content.ok) return content;
    if (sha256(content.value) !== wanted.get(nameKey(e.name))?.sha256) {
      return { ok: false, error: `The content of ${e.name} does not match its SHA-256. The file may be damaged. ${CHANGED}` };
    }
    // The content is copied out of the file, so the file itself can be freed.
    decoded.push({ path: e.name, size: content.value.length, content: Buffer.from(content.value) });
  }
  return { ok: true, value: { version, head, files: decoded } };
}

/** The versions of the zip form that this program reads, oldest first. */
function zipVersions(kind: ShareKind): number[] {
  return [...(kind.olderZipVersions ?? []), kind.zipVersion];
}

/** A list of versions in words: "3", "3 and 4", "3, 4 and 5". */
function versionWords(list: readonly number[]): string {
  if (list.length <= 1) return list.join('');
  return `${list.slice(0, -1).join(', ')} and ${list[list.length - 1]}`;
}

/** Why a path is inside another path that is a file, or undefined. A file and a folder of the same name cannot both be written. */
function folderClash(paths: string[]): string | undefined {
  const keys = new Set(paths.map(nameKey));
  for (const p of paths) {
    const parts = nameKey(p).split('/');
    for (let i = 1; i < parts.length; i++) {
      const prefix = parts.slice(0, i).join('/');
      if (keys.has(prefix)) return `The path ${JSON.stringify(p)} is inside ${JSON.stringify(prefix)}, which is also a file.`;
    }
  }
  return undefined;
}

/**
 * Reads a shared file of one kind, in either form: the bytes of a zip file, the text of the older
 * JSON form, or the JSON value that the server already parsed from the body of a request.
 */
export function readShared(kind: ShareKind, input: unknown): Result<ReadBundle> {
  if (Buffer.isBuffer(input)) {
    if (isZip(input)) return readZipBundle(kind, input);
    const start = input.subarray(0, 64).toString('utf8').trimStart();
    if (start.startsWith('{')) {
      if (input.length > kind.maxFileBytes) return { ok: false, error: `The file has ${mb(input.length)}. ${capital(kind.label)} has at most ${mb(kind.maxFileBytes)}.` };
      return readBundle(kind, input.toString('utf8'));
    }
    return { ok: false, error: `The file is not ${kind.label}: it is neither a zip file nor JSON.` };
  }
  return readBundle(kind, input);
}

/**
 * Reads and checks a shared file of the older JSON form: its text, or the JSON value that the
 * server already parsed from the body of a request. Nothing is written. The sizes that the file
 * states are added up first, so a file over the limit is refused before anything is decoded.
 */
export function readBundle(kind: ShareKind, raw: unknown): Result<ReadBundle> {
  let data: unknown = raw;
  if (typeof raw === 'string') {
    const bytes = Buffer.byteLength(raw);
    if (bytes > kind.maxFileBytes) return { ok: false, error: `The file has ${mb(bytes)}. ${capital(kind.label)} has at most ${mb(kind.maxFileBytes)}.` };
    try {
      data = JSON.parse(raw);
    } catch {
      return { ok: false, error: `The file is not ${kind.label}: it is not JSON.` };
    }
  }
  if (data === null || typeof data !== 'object' || Array.isArray(data)) return { ok: false, error: `The file is not ${kind.label}: its format is not ${kind.format}.` };
  const f = data as Record<string, unknown>;
  if (f.format !== kind.format) return { ok: false, error: `The file is not ${kind.label}: its format is not ${kind.format}.` };
  const version = f.format_version;
  if (typeof version !== 'number' || !kind.jsonVersions.includes(version)) {
    const known = versionWords(kind.jsonVersions);
    return {
      ok: false,
      error: `The file has format version ${JSON.stringify(version)}. This program reads ${known === '' ? 'no version' : `version ${known}`} of the JSON form, and version ${versionWords(zipVersions(kind))} as a zip file. A newer program may read it.`,
    };
  }
  const early: Record<string, unknown> = { ...f };
  delete early.files;
  const headIssue = kind.headProblem?.(early, version);
  if (headIssue !== undefined) return { ok: false, error: headIssue };
  const list = f.files;
  if (!Array.isArray(list)) return { ok: false, error: 'The file has no list of files.' };
  if (list.length > kind.maxFiles) return { ok: false, error: `The file holds ${list.length} files. ${capital(kind.label)} has at most ${kind.maxFiles}.` };
  const declared = (list as unknown[]).reduce<number>((n, e) => n + (typeof (e as SharedFileEntry | null)?.size === 'number' ? (e as SharedFileEntry).size : 0), 0);
  if (declared > kind.maxContentBytes) {
    return { ok: false, error: `The files in it add up to ${against(declared, kind.maxContentBytes)} for ${kind.label}.` };
  }
  const head: Record<string, unknown> = { ...f };
  delete head.files;

  const seen = new Set<string>();
  const decoded: DecodedFile[] = [];
  let total = 0;
  for (const e of list as unknown[]) {
    const entry = e as Partial<SharedFileEntry> | null;
    if (entry === null || typeof entry !== 'object') return { ok: false, error: 'An entry of the list of files is not an object.' };
    const problem = kind.pathProblem(entry.path as string, head, version);
    if (problem !== undefined) return { ok: false, error: problem };
    const path = entry.path as string;
    // The disk of a Mac does not tell upper and lower case apart, so two such paths would be one file.
    const key = nameKey(path);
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
    if (total > kind.maxContentBytes) {
      return { ok: false, error: `The files in it add up to more than ${mb(kind.maxContentBytes)}, the limit for ${kind.label}.` };
    }
    decoded.push({ path, size: content.length, content });
  }
  // A file and a folder of the same name cannot both be written.
  const clash = folderClash(decoded.map((d) => d.path));
  if (clash !== undefined) return { ok: false, error: clash };
  return { ok: true, value: { version, head, files: decoded } };
}

function capital(s: string): string {
  return s.charAt(0).toUpperCase() + s.slice(1);
}

/**
 * Writes files of a shared file below a folder. Each file is new: an existing file is never
 * replaced, except those named in `replace`. Each path is checked again against the folder.
 */
export function writeSharedFiles(dir: string, files: { path: string; content: Buffer }[], replace: Set<string> = new Set()): void {
  const base = resolve(dir);
  for (const f of files) {
    const target = resolve(base, ...f.path.split('/'));
    if (!target.startsWith(base + sep)) throw new Error(`The path ${f.path} leads outside the folder.`);
    mkdirSync(dirname(target), { recursive: true });
    // Every folder on the way must be a real folder, not a link.
    for (let p = dirname(target); p !== base; p = dirname(p)) {
      if (lstatSync(p).isSymbolicLink()) throw new Error(`The folder of ${f.path} is a link.`);
    }
    writeFileSync(target, f.content, { flag: replace.has(f.path) ? 'w' : 'wx', mode: 0o600 });
  }
}

/**
 * Sends a built shared file as the answer. Its parts are sent one after the other, so no second
 * copy is made. The headers name the file and say what is in it. They hold ASCII only.
 */
export function sendBuiltShare(r: ServerResponse, built: BuiltShare, kind: 'Mission' | 'Tool' | 'Memory' | 'Skill'): void {
  r.statusCode = 200;
  r.setHeader('Content-Type', 'application/zip');
  r.setHeader('Content-Length', built.bytes);
  r.setHeader(`X-${kind}-File-Name`, encodeURIComponent(built.fileName));
  r.setHeader(`X-${kind}-Files`, String(built.files.length));
  r.setHeader(`X-${kind}-Skipped`, encodeURIComponent(JSON.stringify(built.skipped)));
  for (const part of built.parts) r.write(part);
  r.end();
}
