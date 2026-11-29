import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Paths } from '../paths.js';
import { missionAreas } from '../safety/path-rules.js';
import type { MissionId } from '../types.js';
import type { Result } from './share-file.js';

/**
 * The memory of a mission as the Memory section of the Settings page changes it (chapter 5.3,
 * §E.2.3). A note is a `.md` file directly in `memory/`, other than `MEMORY.md`. Its index line is
 * the line of `MEMORY.md` with a Markdown link to the note's file name. Every change keeps the
 * note and its index line together. The text of a note is data: nothing here reads it as anything else.
 */

export interface MemoryLimitValues {
  maxNoteBytes: number;
  maxIndexLineChars: number;
  indexMaxLines: number;
  indexMaxBytes: number;
  coreMaxLines: number;
  coreMaxLineChars: number;
}

export const INDEX_FILE = 'MEMORY.md';
/** The file that keeps the index lines of the archived notes of one mission. */
export const ARCHIVE_INDEX_FILE = 'archived.json';
const NOTE_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9 _.-]{0,99}\.md$/;
/** The share of a limit at which the page says that the index is near it. */
export const NEAR_LIMIT = 0.9;
export const NOTE_TYPES = ['user', 'feedback', 'project', 'reference'] as const;

export function noteNameProblem(file: unknown): string | undefined {
  if (typeof file !== 'string' || !NOTE_NAME_RE.test(file) || file.includes('..')) {
    return 'A note has a file name of letters, digits, spaces, dots, dashes and underscores, at most 100 characters, ending in .md.';
  }
  if (file.toLowerCase() === INDEX_FILE.toLowerCase()) return 'MEMORY.md is the index, not a note.';
  return undefined;
}

/** The real `memory/` folder of a mission, or why it cannot be used. It must be a folder inside the mission's folder. */
export function memoryDirOf(paths: Paths, id: MissionId): Result<string> {
  let areas;
  try {
    areas = missionAreas(paths, id);
  } catch {
    return { ok: false, error: `The folder of the mission ${id} cannot be read.` };
  }
  if (areas.memory === undefined) return { ok: false, error: 'The memory folder of the mission leads outside the folder of the mission. Nothing was changed.' };
  if (!existsSync(areas.memory)) mkdirSync(areas.memory, { recursive: true });
  if (!lstatSync(areas.memory).isDirectory()) return { ok: false, error: 'The memory of the mission is not a folder.' };
  return { ok: true, value: areas.memory };
}

/** The file of a note in a memory folder, when it is a regular file. A link is never read or written. */
function noteFile(dir: string, file: string): Result<string> {
  const problem = noteNameProblem(file);
  if (problem !== undefined) return { ok: false, error: problem };
  const full = join(dir, file);
  if (!existsSync(full)) return { ok: false, error: `There is no note ${file}.` };
  const st = lstatSync(full);
  if (st.isSymbolicLink()) return { ok: false, error: `${file} is a link. The page does not follow links.` };
  if (!st.isFile()) return { ok: false, error: `${file} is not a regular file.` };
  return { ok: true, value: full };
}

function readIndexText(dir: string): string {
  const full = join(dir, INDEX_FILE);
  try {
    if (lstatSync(full).isSymbolicLink()) return '';
    return readFileSync(full, 'utf8');
  } catch {
    return '';
  }
}

/** The lines of an index, without the empty last line. */
export function indexLines(text: string): string[] {
  const t = text.replace(/\r\n/g, '\n').replace(/\n+$/, '');
  return t === '' ? [] : t.split('\n');
}

/** The targets of the Markdown links in one line. */
function linkTargets(line: string): string[] {
  const out: string[] = [];
  for (const m of line.matchAll(/\]\(\s*<?([^)>\s]+)>?(?:\s+"[^"]*")?\s*\)/g)) {
    let target = m[1] as string;
    try {
      target = decodeURIComponent(target);
    } catch {
      // A target that is not valid percent encoding is compared as it is.
    }
    out.push(target.replace(/^\.\//, ''));
  }
  return out;
}

/** True when the index line links to the note's file (§E.2.3). */
export function linksTo(line: string, file: string): boolean {
  return linkTargets(line).includes(file);
}

/** Why the index text breaks a limit, or undefined. The same limits as the gate and the dashboard (§C). */
export function indexProblem(text: string, limits: MemoryLimitValues): string | undefined {
  const lines = indexLines(text);
  if (lines.length > limits.indexMaxLines) return `The index would have ${lines.length} lines. Its limit is ${limits.indexMaxLines}. Archive or delete a note first.`;
  const bytes = Buffer.byteLength(text);
  if (bytes > limits.indexMaxBytes) return `The index would have ${bytes} bytes. Its limit is ${limits.indexMaxBytes}. Archive or delete a note first.`;
  for (const [i, line] of lines.entries()) {
    const chars = [...line].length;
    if (chars > limits.maxIndexLineChars) return `Line ${i + 1} of the index would have ${chars} characters. A line has at most ${limits.maxIndexLineChars}.`;
  }
  return undefined;
}

function lineProblem(line: unknown, file: string, limits: MemoryLimitValues): string | undefined {
  if (typeof line !== 'string' || line.trim() === '') return 'The index line is empty. Every note has one line in the index.';
  if (line.includes('\n') || line.includes('\r')) return 'The index line must be one line.';
  if ([...line].length > limits.maxIndexLineChars) return `The index line has ${[...line].length} characters. It has at most ${limits.maxIndexLineChars}.`;
  if (!linksTo(line, file)) return `The index line must link to the note, for example: - [Title](${file}): a short line about the note`;
  return undefined;
}

function noteProblem(text: unknown, limits: MemoryLimitValues): string | undefined {
  if (typeof text !== 'string') return 'The note has no text.';
  const bytes = Buffer.byteLength(text);
  if (bytes > limits.maxNoteBytes) return `The note has ${bytes} bytes. A note has at most ${limits.maxNoteBytes}.`;
  return undefined;
}

/** The fields of the header that the SDK writes at the top of a note. */
export interface NoteHeader {
  name: string;
  description: string;
  type: string;
}

/** Reads the header of a note, when it has one. The rest of the text is not read. */
export function headerOf(text: string): NoteHeader | null {
  const m = /^---\n([\s\S]*?)\n---\n/.exec(text.replace(/\r\n/g, '\n'));
  if (m === null) return null;
  const field = (key: string) => new RegExp(`^\\s*${key}:\\s*(.*)$`, 'm').exec(m[1] as string)?.[1]?.trim().replace(/^["']|["']$/g, '') ?? '';
  return { name: field('name'), description: field('description'), type: field('type') };
}

/** One value of the header on one line. A line break or a leading quote would change the header. */
function headerValue(v: string): string {
  const one = v.replace(/[\r\n]+/g, ' ').trim();
  return /^[\s"'>|&*!%@`#-]|: |\s#/.test(one) || one === '' ? JSON.stringify(one) : one;
}

/** The text of a new note, with the header that the SDK writes: name, description and type. */
export function noteText(header: NoteHeader, body: string): string {
  return `---\nname: ${headerValue(header.name)}\ndescription: ${headerValue(header.description)}\nmetadata:\n  type: ${header.type}\n---\n\n${body.replace(/\r\n/g, '\n').trimEnd()}\n`;
}

/** The index line that the page writes for a note. A colon, so that the page adds no dash of its own. */
export function defaultIndexLine(title: string, file: string, hook: string): string {
  const t = title.replace(/[[\]\r\n]/g, ' ').trim() || file.replace(/\.md$/, '');
  const h = hook.replace(/[\r\n]+/g, ' ').trim();
  return h === '' ? `- [${t}](${file})` : `- [${t}](${file}): ${h}`;
}

export interface NoteInfo {
  file: string;
  size: number;
  modifiedAt: string;
  header: NoteHeader | null;
  indexLine: string | null;
}

export interface ArchivedNote {
  file: string;
  indexLine: string | null;
  archivedAt: string;
  size: number;
}

export interface MemoryListing {
  notes: NoteInfo[];
  /** Index lines that link to no note of the folder. */
  otherLines: string[];
  index: { lines: number; bytes: number; text: string };
  archived: ArchivedNote[];
  /** Files in memory/ that are not notes: folders, links and other files. Shown, never changed one by one. */
  otherFiles: string[];
}

function archiveDirOf(paths: Paths, id: MissionId): string {
  return paths.archivedMemoryDir(id);
}

function readArchiveIndex(paths: Paths, id: MissionId): ArchivedNote[] {
  try {
    const data = JSON.parse(readFileSync(join(archiveDirOf(paths, id), ARCHIVE_INDEX_FILE), 'utf8')) as unknown;
    if (!Array.isArray(data)) return [];
    return data.filter((a): a is ArchivedNote => a !== null && typeof a === 'object' && typeof (a as ArchivedNote).file === 'string' && noteNameProblem((a as ArchivedNote).file) === undefined);
  } catch {
    return [];
  }
}

function writeArchiveIndex(paths: Paths, id: MissionId, list: ArchivedNote[]): void {
  const dir = archiveDirOf(paths, id);
  mkdirSync(dir, { recursive: true });
  writeAtomic(join(dir, ARCHIVE_INDEX_FILE), `${JSON.stringify(list, null, 2)}\n`);
}

function writeAtomic(file: string, text: string): void {
  const tmp = `${file}.tmp-${process.pid}`;
  writeFileSync(tmp, text, { mode: 0o600 });
  renameSync(tmp, file);
}

function writeIndex(dir: string, lines: string[]): void {
  const full = join(dir, INDEX_FILE);
  if (existsSync(full) && lstatSync(full).isSymbolicLink()) throw new Error('MEMORY.md is a link. The page does not follow links.');
  writeAtomic(full, lines.length === 0 ? '' : `${lines.join('\n')}\n`);
}

export function listMemory(paths: Paths, id: MissionId): Result<MemoryListing> {
  const d = memoryDirOf(paths, id);
  if (!d.ok) return d;
  const dir = d.value;
  const text = readIndexText(dir);
  const lines = indexLines(text);
  const notes: NoteInfo[] = [];
  const otherFiles: string[] = [];
  const used = new Set<number>();
  // Numbers in a name count as numbers, so a2.md comes before a10.md.
  for (const name of readdirSync(dir).sort(byName)) {
    if (name === INDEX_FILE) continue;
    const st = lstatSync(join(dir, name));
    if (!st.isFile() || st.isSymbolicLink() || noteNameProblem(name) !== undefined) {
      otherFiles.push(st.isDirectory() ? `${name}/` : name);
      continue;
    }
    const at = lines.findIndex((l, i) => !used.has(i) && linksTo(l, name));
    if (at !== -1) used.add(at);
    let header: NoteHeader | null = null;
    try {
      header = st.size <= 64 * 1024 ? headerOf(readFileSync(join(dir, name), 'utf8')) : null;
    } catch {
      header = null;
    }
    notes.push({ file: name, size: st.size, modifiedAt: st.mtime.toISOString(), header, indexLine: at === -1 ? null : (lines[at] as string) });
  }
  return {
    ok: true,
    value: {
      notes,
      otherLines: lines.filter((_l, i) => !used.has(i) && _l.trim() !== ''),
      index: { lines: lines.length, bytes: Buffer.byteLength(text), text },
      archived: readArchiveIndex(paths, id),
      otherFiles,
    },
  };
}

export function readNote(paths: Paths, id: MissionId, file: string): Result<{ text: string; indexLine: string | null }> {
  const d = memoryDirOf(paths, id);
  if (!d.ok) return d;
  const f = noteFile(d.value, file);
  if (!f.ok) return f;
  const line = indexLines(readIndexText(d.value)).find((l) => linksTo(l, file)) ?? null;
  return { ok: true, value: { text: readFileSync(f.value, 'utf8'), indexLine: line } };
}

export function addNote(paths: Paths, id: MissionId, input: { file: unknown; text: unknown; indexLine: unknown }, limits: MemoryLimitValues): Result<{ file: string }> {
  const d = memoryDirOf(paths, id);
  if (!d.ok) return d;
  const file = input.file;
  const nameProblem = noteNameProblem(file);
  if (nameProblem !== undefined) return { ok: false, error: nameProblem };
  const name = file as string;
  if (readdirSync(d.value).some((n) => n.toLowerCase() === name.toLowerCase())) return { ok: false, error: `A note named ${name} exists already. Choose another file name.` };
  const p = noteProblem(input.text, limits) ?? lineProblem(input.indexLine, name, limits);
  if (p !== undefined) return { ok: false, error: p };
  const lines = indexLines(readIndexText(d.value));
  const next = [...lines, input.indexLine as string];
  const ip = indexProblem(`${next.join('\n')}\n`, limits);
  if (ip !== undefined) return { ok: false, error: ip };
  writeFileSync(join(d.value, name), input.text as string, { flag: 'wx', mode: 0o600 });
  writeIndex(d.value, next);
  return { ok: true, value: { file: name } };
}

export function editNote(paths: Paths, id: MissionId, file: string, input: { text: unknown; indexLine: unknown }, limits: MemoryLimitValues): Result<{ file: string }> {
  const d = memoryDirOf(paths, id);
  if (!d.ok) return d;
  const f = noteFile(d.value, file);
  if (!f.ok) return f;
  const p = noteProblem(input.text, limits) ?? lineProblem(input.indexLine, file, limits);
  if (p !== undefined) return { ok: false, error: p };
  const lines = indexLines(readIndexText(d.value));
  const at = lines.findIndex((l) => linksTo(l, file));
  const next = at === -1 ? [...lines, input.indexLine as string] : lines.map((l, i) => (i === at ? (input.indexLine as string) : l));
  const ip = indexProblem(`${next.join('\n')}\n`, limits);
  if (ip !== undefined) return { ok: false, error: ip };
  writeAtomic(f.value, input.text as string);
  writeIndex(d.value, next);
  return { ok: true, value: { file } };
}

/** Removes the file of a note and every index line that links to it. */
export function deleteNote(paths: Paths, id: MissionId, file: string): Result<{ file: string }> {
  const d = memoryDirOf(paths, id);
  if (!d.ok) return d;
  const f = noteFile(d.value, file);
  if (!f.ok) return f;
  const lines = indexLines(readIndexText(d.value));
  writeIndex(d.value, lines.filter((l) => !linksTo(l, file)));
  rmSync(f.value);
  return { ok: true, value: { file } };
}

/** Moves a note to `archive/memory/<folder>/`, and keeps its index line there. No run can read it. */
export function archiveNote(paths: Paths, id: MissionId, file: string, now: Date): Result<{ file: string }> {
  const d = memoryDirOf(paths, id);
  if (!d.ok) return d;
  const f = noteFile(d.value, file);
  if (!f.ok) return f;
  const list = readArchiveIndex(paths, id);
  if (list.some((a) => a.file.toLowerCase() === file.toLowerCase()) || existsSync(join(archiveDirOf(paths, id), file))) {
    return { ok: false, error: `An archived note named ${file} exists already. Restore or delete it first.` };
  }
  const lines = indexLines(readIndexText(d.value));
  const line = lines.find((l) => linksTo(l, file)) ?? null;
  const size = lstatSync(f.value).size;
  mkdirSync(archiveDirOf(paths, id), { recursive: true });
  renameSync(f.value, join(archiveDirOf(paths, id), file));
  writeArchiveIndex(paths, id, [...list, { file, indexLine: line, archivedAt: now.toISOString(), size }]);
  writeIndex(d.value, lines.filter((l) => !linksTo(l, file)));
  return { ok: true, value: { file } };
}

export function restoreNote(paths: Paths, id: MissionId, file: string, limits: MemoryLimitValues): Result<{ file: string }> {
  const d = memoryDirOf(paths, id);
  if (!d.ok) return d;
  const problem = noteNameProblem(file);
  if (problem !== undefined) return { ok: false, error: problem };
  const list = readArchiveIndex(paths, id);
  const entry = list.find((a) => a.file === file);
  const from = join(archiveDirOf(paths, id), file);
  if (entry === undefined || !existsSync(from) || !lstatSync(from).isFile()) return { ok: false, error: `There is no archived note ${file}.` };
  if (readdirSync(d.value).some((n) => n.toLowerCase() === file.toLowerCase())) return { ok: false, error: `A note named ${file} exists in the memory. Rename or delete it first.` };
  const lines = indexLines(readIndexText(d.value));
  const next = entry.indexLine === null ? lines : [...lines, entry.indexLine];
  const ip = indexProblem(`${next.join('\n')}\n`, limits);
  if (ip !== undefined) return { ok: false, error: ip };
  renameSync(from, join(d.value, file));
  writeIndex(d.value, next);
  writeArchiveIndex(paths, id, list.filter((a) => a.file !== file));
  return { ok: true, value: { file } };
}

export function deleteArchivedNote(paths: Paths, id: MissionId, file: string): Result<{ file: string }> {
  const problem = noteNameProblem(file);
  if (problem !== undefined) return { ok: false, error: problem };
  const list = readArchiveIndex(paths, id);
  if (!list.some((a) => a.file === file)) return { ok: false, error: `There is no archived note ${file}.` };
  const full = join(archiveDirOf(paths, id), file);
  if (existsSync(full) && lstatSync(full).isFile()) rmSync(full);
  writeArchiveIndex(paths, id, list.filter((a) => a.file !== file));
  return { ok: true, value: { file } };
}

/** Moves a note and its index line to another mission. The target is written first, then the note is removed here. */
export function transferNote(paths: Paths, from: MissionId, to: MissionId, file: string, limits: MemoryLimitValues): Result<{ file: string }> {
  const src = memoryDirOf(paths, from);
  if (!src.ok) return src;
  const dst = memoryDirOf(paths, to);
  if (!dst.ok) return dst;
  const f = noteFile(src.value, file);
  if (!f.ok) return f;
  if (readdirSync(dst.value).some((n) => n.toLowerCase() === file.toLowerCase())) return { ok: false, error: `The other mission has a note named ${file}. Nothing was moved.` };
  const text = readFileSync(f.value, 'utf8');
  const p = noteProblem(text, limits);
  if (p !== undefined) return { ok: false, error: p };
  const srcLines = indexLines(readIndexText(src.value));
  const line = srcLines.find((l) => linksTo(l, file));
  const dstLines = indexLines(readIndexText(dst.value));
  const next = line === undefined ? dstLines : [...dstLines, line];
  const ip = indexProblem(`${next.join('\n')}\n`, limits);
  if (ip !== undefined) return { ok: false, error: `The index of the other mission: ${ip}` };
  writeFileSync(join(dst.value, file), text, { flag: 'wx', mode: 0o600 });
  writeIndex(dst.value, next);
  writeIndex(src.value, srcLines.filter((l) => !linksTo(l, file)));
  rmSync(f.value);
  return { ok: true, value: { file } };
}

/** Deletes every file in the mission's memory folder, and leaves an empty index. The archived notes stay. */
export function clearMemory(paths: Paths, id: MissionId): Result<{ removed: number }> {
  const d = memoryDirOf(paths, id);
  if (!d.ok) return d;
  let removed = 0;
  for (const name of readdirSync(d.value)) {
    if (name === INDEX_FILE) continue;
    // rmSync removes a link itself, never what it points to.
    rmSync(join(d.value, name), { recursive: true, force: true });
    removed += 1;
  }
  writeIndex(d.value, []);
  return { ok: true, value: { removed } };
}

/** Why a text for core memory breaks its limits, as the harness enforces them (§C.2), or undefined. */
export function coreProblem(text: unknown, limits: Pick<MemoryLimitValues, 'coreMaxLines' | 'coreMaxLineChars'>): string | undefined {
  if (typeof text !== 'string') return 'The body must be {"text": "<core memory>"}.';
  const lines = indexLines(text.replace(/\s+$/, ''));
  if (lines.length > limits.coreMaxLines) {
    return `Core memory would have ${lines.length} lines. Its limit is ${limits.coreMaxLines}, and the harness gives the model only the first ${limits.coreMaxLines}. Nothing was saved.`;
  }
  for (const [i, line] of lines.entries()) {
    const chars = [...line].length;
    if (chars > limits.coreMaxLineChars) return `Line ${i + 1} has ${chars} characters. A line of core memory has at most ${limits.coreMaxLineChars}. Nothing was saved.`;
  }
  return undefined;
}

/** The text of core memory as it is saved: the lines without blank lines at the end. */
export function coreText(text: string): string {
  const lines = indexLines(text.replace(/\s+$/, ''));
  return lines.length === 0 ? '' : `${lines.join('\n')}\n`;
}

/** The order of file names in every list: by text, with the numbers in a name read as numbers. */
export function byName(a: string, b: string): number {
  return a.localeCompare(b, 'en', { numeric: true });
}
