import { createHash } from 'node:crypto';
import { lstatSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * The files of a tool's folder (chapter 5.4, chapter 7.6): regular files only, within the limits.
 * The loader, the copy from a folder and the shared file of a tool all read a folder this way,
 * so the three agree on what a tool holds.
 */

/** The most files that a tool may hold. */
export const MAX_TOOL_FILES = 500;
/** The most bytes that the files of a tool may add up to: 16 MB. */
export const MAX_TOOL_BYTES = 16 * 1024 * 1024;
export const MAX_TOOL_PATH_CHARS = 300;

/** Folders and files that a copy leaves out. They belong to the tools of a developer, not to the tool. */
const LEFT_OUT_FOLDERS = new Set(['.git']);
const LEFT_OUT_FILES = new Set(['.DS_Store']);

export interface FolderFile {
  /** Relative to the tool's folder, with `/`. */
  path: string;
  size: number;
}

export type FolderRead =
  | { ok: true; files: FolderFile[]; bytes: number; leftOut: string[] }
  | { ok: false; problem: string; files: FolderFile[]; leftOut: string[] };

/**
 * Lists the regular files below a folder, sorted. A link or a file of another kind is a problem,
 * and so is a folder over the limits. The folder itself must be a real folder, not a link.
 */
export function readToolFolder(dir: string): FolderRead {
  const files: FolderFile[] = [];
  const leftOut: string[] = [];
  let top;
  try {
    top = lstatSync(dir);
  } catch {
    return { ok: false, problem: `The folder ${dir} does not exist.`, files, leftOut };
  }
  if (top.isSymbolicLink()) return { ok: false, problem: `${dir} is a link. Give the path of the folder itself.`, files, leftOut };
  if (!top.isDirectory()) return { ok: false, problem: `${dir} is not a folder.`, files, leftOut };

  let bytes = 0;
  const walk = (folder: string, prefix: string): string | undefined => {
    let names: string[];
    try {
      names = readdirSync(folder).sort();
    } catch (err) {
      return `The folder ${prefix || '.'} cannot be read: ${err instanceof Error ? err.message : String(err)}`;
    }
    for (const name of names) {
      const rel = prefix === '' ? name : `${prefix}/${name}`;
      const full = join(folder, name);
      const st = lstatSync(full);
      if (st.isSymbolicLink()) return `${rel} is a link. A tool may hold regular files only. Replace the link with the file it points to.`;
      if (st.isDirectory()) {
        if (LEFT_OUT_FOLDERS.has(name)) {
          leftOut.push(`${rel}/`);
          continue;
        }
        const problem = walk(full, rel);
        if (problem !== undefined) return problem;
        continue;
      }
      if (!st.isFile()) return `${rel} is not a regular file. A tool may hold regular files only.`;
      if (LEFT_OUT_FILES.has(name)) {
        leftOut.push(rel);
        continue;
      }
      if (rel.length > MAX_TOOL_PATH_CHARS) return `The path ${rel.slice(0, 80)}... has more than ${MAX_TOOL_PATH_CHARS} characters.`;
      if (/[\u0000-\u001f\u007f\\:]/.test(rel)) return `The path ${JSON.stringify(rel.slice(0, 80))} holds a character that a path of a tool must not hold.`;
      files.push({ path: rel, size: st.size });
      bytes += st.size;
      if (files.length > MAX_TOOL_FILES) return `The folder holds more than ${MAX_TOOL_FILES} files. A tool has at most ${MAX_TOOL_FILES}.`;
      if (bytes > MAX_TOOL_BYTES) return `The files add up to more than ${MAX_TOOL_BYTES / (1024 * 1024)} MB. A tool has at most ${MAX_TOOL_BYTES / (1024 * 1024)} MB.`;
    }
    return undefined;
  };
  const problem = walk(dir, '');
  if (problem !== undefined) return { ok: false, problem, files, leftOut };
  // Two paths that differ only in case are one file on the disk of a Mac.
  const seen = new Set<string>();
  for (const f of files) {
    const key = f.path.toLowerCase();
    if (seen.has(key)) return { ok: false, problem: `Two paths differ only in case: ${f.path}.`, files, leftOut };
    seen.add(key);
  }
  return { ok: true, files, bytes, leftOut };
}

/** A digest of the paths and the contents of the files. Two folders with the same files have the same digest. */
export function fingerprintOf(dir: string, files: readonly FolderFile[]): string {
  const hash = createHash('sha256');
  for (const f of [...files].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))) {
    const content = readFileSync(join(dir, ...f.path.split('/')));
    hash.update(`${f.path}\u0000${content.length}\u0000`);
    hash.update(content);
  }
  return hash.digest('hex');
}

/** The same digest, for files already in memory, such as those of a shared file. */
export function fingerprintOfContents(files: readonly { path: string; content: Buffer }[]): string {
  const hash = createHash('sha256');
  for (const f of [...files].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))) {
    hash.update(`${f.path}\u0000${f.content.length}\u0000`);
    hash.update(f.content);
  }
  return hash.digest('hex');
}
