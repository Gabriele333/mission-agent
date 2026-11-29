import { createHash } from 'node:crypto';
import { lstatSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import type { ServerResponse } from 'node:http';
import { dirname, resolve, sep } from 'node:path';

/**
 * The form that every shared file of the Settings page has (chapter 5.2, 5.3, 5.4): one JSON object
 * with a `format`, a `format_version`, some fields that name what it holds, and `files`. Each file
 * has its `path`, its `size`, its `sha256` and its `content_base64`. A shared mission, a shared tool
 * and the shared memory of a mission differ only in their kind below. The harness writes and reads
 * these files with Node.js alone, and unpacks nothing with another program.
 */

export type Result<T> = { ok: true; value: T } | { ok: false; error: string };

export interface SharedFileEntry {
  path: string;
  size: number;
  sha256: string;
  content_base64: string;
}

/** One kind of shared file. */
export interface ShareKind {
  format: string;
  /** The version that Share writes. */
  writeVersion: number;
  /** The versions that this program reads. */
  readVersions: readonly number[];
  /** For the messages: "a shared mission". */
  label: string;
  maxContentBytes: number;
  maxFileBytes: number;
  maxFiles: number;
  /** Why a path is refused for this kind and this head, or undefined. */
  pathProblem(path: string, head: Record<string, unknown>, version: number): string | undefined;
}

/** A file to put in a shared file: its path in the file, and where it is on the disk. */
export interface ShareSource {
  path: string;
  size: number;
  source: string;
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
 * Builds a shared file. Refuses when it would be over the limits of its kind. Each file is read
 * and encoded one at a time, so the memory holds the encoded file once, and one file's content.
 */
export function buildBundle(
  kind: ShareKind,
  head: Record<string, unknown>,
  files: ShareSource[],
  fileName: string,
  advice: string,
  skipped: string[] = [],
): Result<BuiltShare> {
  if (files.length > kind.maxFiles) {
    return { ok: false, error: `There are ${files.length} files to share, more than ${kind.maxFiles}. ${advice}` };
  }
  const tooMuch = (total: number): Result<BuiltShare> => ({ ok: false, error: `The files to share add up to ${against(total, kind.maxContentBytes)}. ${advice}` });
  const listed = files.reduce((n, f) => n + f.size, 0);
  if (listed > kind.maxContentBytes) return tooMuch(listed);

  const headText = JSON.stringify({ format: kind.format, format_version: kind.writeVersion, ...head });
  const parts: Buffer[] = [Buffer.from(`${headText.slice(0, -1)},"files":[`)];
  const sent: { path: string; size: number }[] = [];
  let total = 0;
  for (const [i, f] of files.entries()) {
    const content = readFileSync(f.source);
    // A file can grow between the list and the read. The limit counts what is read.
    total += content.length;
    if (total > kind.maxContentBytes) return tooMuch(total);
    const meta = JSON.stringify({ path: f.path, size: content.length, sha256: sha256(content) });
    parts.push(Buffer.from(`${i === 0 ? '' : ','}\n${meta.slice(0, -1)},"content_base64":"`));
    parts.push(Buffer.from(content.toString('base64'), 'latin1'));
    parts.push(Buffer.from('"}'));
    sent.push({ path: f.path, size: content.length });
  }
  parts.push(Buffer.from('\n]}\n'));
  const bytes = parts.reduce((n, b) => n + b.length, 0);
  if (bytes > kind.maxFileBytes) {
    return { ok: false, error: `The shared file would have ${mb(bytes)}, more than the limit of ${mb(kind.maxFileBytes)}. ${advice}` };
  }
  return { ok: true, value: { parts, bytes, fileName, files: sent, skipped } };
}

/** The text of a built shared file, for a test or a small file. */
export function shareText(built: BuiltShare): string {
  return Buffer.concat(built.parts).toString('utf8');
}

/**
 * Reads and checks a shared file of one kind: its text, or the JSON value that the server already
 * parsed from the body of a request. Nothing is written. The sizes that the file states are added
 * up first, so a file over the limit is refused before anything is decoded.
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
  if (typeof version !== 'number' || !kind.readVersions.includes(version)) {
    const known = kind.readVersions.join(' and ');
    return {
      ok: false,
      error: `The file has format version ${JSON.stringify(version)}. This program reads version ${known}. A newer program may read it.`,
    };
  }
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
    if (total > kind.maxContentBytes) {
      return { ok: false, error: `The files in it add up to more than ${mb(kind.maxContentBytes)}, the limit for ${kind.label}.` };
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
export function sendBuiltShare(r: ServerResponse, built: BuiltShare, kind: 'Mission' | 'Tool' | 'Memory'): void {
  r.statusCode = 200;
  r.setHeader('Content-Type', 'application/json; charset=utf-8');
  r.setHeader('Content-Length', built.bytes);
  r.setHeader(`X-${kind}-File-Name`, encodeURIComponent(built.fileName));
  r.setHeader(`X-${kind}-Files`, String(built.files.length));
  r.setHeader(`X-${kind}-Skipped`, encodeURIComponent(JSON.stringify(built.skipped)));
  for (const part of built.parts) r.write(part);
  r.end();
}
