import { constants, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import YAML from 'yaml';
import type { Paths } from '../paths.js';
import { fingerprintOf, fingerprintOfContents } from '../tools/own/folder.js';
import { isSkillName, MAX_SKILL_NAME_CHARS } from './names.js';

/**
 * The skills of the library (§A.3, chapter 5.4): one folder per skill in `library/skills/`, with a
 * `SKILL.md` and optionally other files. The Settings page, the run and the mission admin read
 * them here, so all agree on what a skill holds and when it is valid.
 */

export const SKILL_FILE = 'SKILL.md';
/** The most files that a skill of the library may hold, its SKILL.md included. */
export const MAX_SKILL_FILES = 200;
/** The most bytes that the files of a skill may add up to: 8 MB. */
export const MAX_SKILL_BYTES = 8 * 1024 * 1024;
/** The largest SKILL.md: 100 KB. The model reads all of it when it uses the skill. */
export const MAX_SKILL_TEXT_BYTES = 100 * 1024;
export const MAX_SKILL_DESCRIPTION_CHARS = 1024;
export const MAX_SKILL_PATH_CHARS = 300;

/**
 * The keys that the front matter of a library skill may have. The SDK reads more keys, such as
 * `hooks`, which runs commands outside the gate, and `allowed-tools`. A skill of the library
 * comes from outside the agent, so these keys are refused.
 */
export const SKILL_FRONT_KEYS: readonly string[] = ['name', 'description', 'license', 'compatibility', 'metadata', 'version'];

const LEFT_OUT_FOLDERS = new Set(['.git']);
const LEFT_OUT_FILES = new Set(['.DS_Store']);

export interface SkillFile {
  /** Relative to the skill's folder, with `/`. */
  path: string;
  size: number;
}

export interface SkillFront {
  name?: string;
  description: string;
}

export type SkillTextCheck = { ok: true; front: SkillFront } | { ok: false; problems: string[] };

/**
 * Checks the text of a SKILL.md for the skill `name`: at most 100 KB, front matter between two
 * lines of `---` at the top, a one-line `description`, a `name` that is the folder name when it is
 * given, and no key outside SKILL_FRONT_KEYS.
 */
export function checkSkillText(text: string, name: string): SkillTextCheck {
  const problems: string[] = [];
  const bytes = Buffer.byteLength(text);
  if (bytes > MAX_SKILL_TEXT_BYTES) return { ok: false, problems: [`${SKILL_FILE} has ${bytes} bytes. A skill has at most ${MAX_SKILL_TEXT_BYTES} bytes in its ${SKILL_FILE}.`] };
  const src = text.replace(/^﻿/, '').replace(/\r\n/g, '\n');
  if (!src.startsWith('---\n')) return { ok: false, problems: [`${SKILL_FILE} must start with front matter: a line "---", the lines "name: ${name}" and "description: ...", and a line "---".`] };
  const end = src.indexOf('\n---', 4);
  const after = end === -1 ? '' : src.slice(end + 4, end + 5);
  if (end === -1 || (after !== '' && after !== '\n')) return { ok: false, problems: [`The front matter of ${SKILL_FILE} has no closing line "---".`] };
  let data: unknown;
  try {
    const doc = YAML.parseDocument(src.slice(4, end + 1));
    if (doc.errors.length > 0) return { ok: false, problems: [`The front matter of ${SKILL_FILE} is not valid YAML: ${doc.errors[0]?.message.split('\n')[0] ?? ''}`] };
    data = doc.toJS({ maxAliasCount: 10 });
  } catch (err) {
    return { ok: false, problems: [`The front matter of ${SKILL_FILE} could not be read: ${err instanceof Error ? err.message.split('\n')[0] : String(err)}`] };
  }
  if (data === null || typeof data !== 'object' || Array.isArray(data)) return { ok: false, problems: [`The front matter of ${SKILL_FILE} must be keys with values, such as "description: ...".`] };
  const f = data as Record<string, unknown>;
  for (const key of Object.keys(f)) {
    if (!SKILL_FRONT_KEYS.includes(key)) problems.push(`The front matter of ${SKILL_FILE} has the key "${key.slice(0, 40)}". A skill of the library may have only these keys: ${SKILL_FRONT_KEYS.join(', ')}.`);
  }
  const d = f.description;
  if (typeof d !== 'string' || d.trim() === '') problems.push(`The front matter of ${SKILL_FILE} needs a description: one line that says what the skill does and when to use it.`);
  else if (d.includes('\n')) problems.push('The description must be one line.');
  else if (d.length > MAX_SKILL_DESCRIPTION_CHARS) problems.push(`The description has ${d.length} characters. The limit is ${MAX_SKILL_DESCRIPTION_CHARS}.`);
  if (f.name !== undefined && f.name !== name) problems.push(`The front matter of ${SKILL_FILE} gives the name ${JSON.stringify(String(f.name).slice(0, 70))}. The name must be the name of the skill's folder, ${name}.`);
  if (problems.length > 0) return { ok: false, problems };
  return { ok: true, front: { ...(typeof f.name === 'string' ? { name: f.name } : {}), description: (d as string).trim() } };
}

/** Why a name cannot be the name of a skill of the library, or undefined. */
export function skillNameProblem(name: unknown): string | undefined {
  if (isSkillName(name)) return undefined;
  return `The name of a skill uses lowercase letters and digits, with words joined by single hyphens, such as "summarise-mail", and has at most ${MAX_SKILL_NAME_CHARS} characters.`;
}

/** The text of a new SKILL.md, with its front matter. */
export function newSkillText(name: string, description: string, body: string): string {
  const desc = YAML.stringify(description.trim(), { lineWidth: 0 }).trimEnd();
  const text = body.replace(/\r\n/g, '\n').trim();
  return `---\nname: ${name}\ndescription: ${desc}\n---\n\n${text}\n`;
}

export type SkillFolderRead = { ok: true; files: SkillFile[]; bytes: number; leftOut: string[] } | { ok: false; problem: string; files: SkillFile[] };

/**
 * Lists the regular files below the folder of a skill, sorted, within the limits. A link or a file
 * of another kind is a problem. The folder itself must be a real folder.
 */
export function readSkillFolder(dir: string): SkillFolderRead {
  const files: SkillFile[] = [];
  const leftOut: string[] = [];
  let top;
  try {
    top = lstatSync(dir);
  } catch {
    return { ok: false, problem: 'The folder of the skill does not exist.', files };
  }
  if (top.isSymbolicLink() || !top.isDirectory()) return { ok: false, problem: 'The skill is not a folder: it is a link or a file.', files };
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
      if (st.isSymbolicLink()) return `${rel} is a link. A skill may hold regular files only.`;
      if (st.isDirectory()) {
        if (LEFT_OUT_FOLDERS.has(name)) {
          leftOut.push(`${rel}/`);
          continue;
        }
        const problem = walk(full, rel);
        if (problem !== undefined) return problem;
        continue;
      }
      if (!st.isFile()) return `${rel} is not a regular file. A skill may hold regular files only.`;
      if (LEFT_OUT_FILES.has(name)) {
        leftOut.push(rel);
        continue;
      }
      if (rel.length > MAX_SKILL_PATH_CHARS) return `The path ${rel.slice(0, 80)}... has more than ${MAX_SKILL_PATH_CHARS} characters.`;
      if (/[\u0000-\u001f\u007f\\:]/.test(rel)) return `The path ${JSON.stringify(rel.slice(0, 80))} holds a character that a path of a skill must not hold.`;
      files.push({ path: rel, size: st.size });
      bytes += st.size;
      if (files.length > MAX_SKILL_FILES) return `The skill holds more than ${MAX_SKILL_FILES} files. A skill has at most ${MAX_SKILL_FILES}.`;
      if (bytes > MAX_SKILL_BYTES) return `The files of the skill add up to more than ${MAX_SKILL_BYTES / (1024 * 1024)} MB. A skill has at most ${MAX_SKILL_BYTES / (1024 * 1024)} MB.`;
    }
    return undefined;
  };
  const problem = walk(dir, '');
  if (problem !== undefined) return { ok: false, problem, files };
  const seen = new Set<string>();
  for (const f of files) {
    const key = f.path.toLowerCase();
    if (seen.has(key)) return { ok: false, problem: `Two paths differ only in case: ${f.path}.`, files };
    seen.add(key);
  }
  return { ok: true, files, bytes, leftOut };
}

/** One skill of the library, as the pages, the run and the mission admin see it. */
export interface LibrarySkill {
  name: string;
  /** From the front matter of SKILL.md, or null when it cannot be read. */
  description: string | null;
  files: SkillFile[];
  bytes: number;
  /** Why the skill cannot be given to a run. Empty when it is valid. */
  problems: string[];
}

/** Reads one folder of the library as a skill. The folder may hold anything: each problem is named. */
export function readLibrarySkill(dir: string, name: string): LibrarySkill {
  const problems: string[] = [];
  const nameIssue = skillNameProblem(name);
  if (nameIssue !== undefined) problems.push(`The folder name ${JSON.stringify(name.slice(0, 70))} is not the name of a skill. ${nameIssue}`);
  const read = readSkillFolder(dir);
  if (!read.ok) return { name, description: null, files: read.files, bytes: 0, problems: [...problems, read.problem] };
  if (!read.files.some((f) => f.path === SKILL_FILE)) return { name, description: null, files: read.files, bytes: read.bytes, problems: [...problems, `The skill has no ${SKILL_FILE}.`] };
  const text = readFileSync(join(dir, SKILL_FILE), 'utf8');
  const check = checkSkillText(text, name);
  if (!check.ok) return { name, description: null, files: read.files, bytes: read.bytes, problems: [...problems, ...check.problems] };
  return { name, description: check.front.description, files: read.files, bytes: read.bytes, problems };
}

/** The names of the entries of `library/skills/` that are folders, sorted. Hidden entries are left out. */
export function librarySkillFolders(paths: Pick<Paths, 'librarySkillsDir'>): string[] {
  try {
    return readdirSync(paths.librarySkillsDir, { withFileTypes: true })
      .filter((e) => !e.name.startsWith('.') && (e.isDirectory() || e.isSymbolicLink()))
      .map((e) => e.name)
      .sort();
  } catch {
    return [];
  }
}

/** Every skill of the library, valid or not, sorted by name. */
export function listLibrarySkills(paths: Pick<Paths, 'librarySkillsDir' | 'librarySkillDir'>): LibrarySkill[] {
  return librarySkillFolders(paths).map((name) => readLibrarySkill(paths.librarySkillDir(name), name));
}

/** The names of the valid skills of the library. */
export function validLibrarySkillNames(paths: Pick<Paths, 'librarySkillsDir' | 'librarySkillDir'>): string[] {
  return listLibrarySkills(paths)
    .filter((s) => s.problems.length === 0)
    .map((s) => s.name);
}

/** The digest of the files of a skill folder, or undefined when the folder is not a valid skill folder. */
export function skillFingerprint(dir: string): string | undefined {
  const read = readSkillFolder(dir);
  return read.ok ? fingerprintOf(dir, read.files) : undefined;
}

export type Done<T> = { ok: true; value: T } | { ok: false; error: string };

/**
 * Writes a new skill folder `library/skills/<name>`: first into a new folder in `state/`, then
 * moved there in one step, so a failed write leaves no half folder. Never replaces a folder.
 * The source is a folder on the disk or files in memory, such as those of a shared file.
 */
export function installSkill(
  paths: Pick<Paths, 'stateDir' | 'librarySkillsDir' | 'librarySkillDir'>,
  name: string,
  source: { dir: string; fingerprint?: string } | { files: readonly { path: string; content: Buffer }[]; fingerprint?: string },
): Done<{ files: number }> {
  const nameIssue = skillNameProblem(name);
  if (nameIssue !== undefined) return { ok: false, error: nameIssue };
  const target = paths.librarySkillDir(name);
  if (existsSync(target) || isLink(target)) return { ok: false, error: `The library has a skill named ${name} already. Nothing was written.` };
  mkdirSync(paths.stateDir, { recursive: true });
  const stage = mkdtempSync(join(paths.stateDir, 'skill-'));
  const staged = join(stage, name);
  try {
    mkdirSync(staged);
    if ('dir' in source) {
      const read = readSkillFolder(source.dir);
      if (!read.ok) return { ok: false, error: read.problem };
      if (source.fingerprint !== undefined && fingerprintOf(source.dir, read.files) !== source.fingerprint) {
        return { ok: false, error: 'The files of the skill changed after the preview. Look at the preview again.' };
      }
      for (const f of read.files) {
        const to = join(staged, ...f.path.split('/'));
        mkdirSync(join(to, '..'), { recursive: true });
        copyFileSync(join(source.dir, ...f.path.split('/')), to, constants.COPYFILE_EXCL);
      }
    } else {
      if (source.fingerprint !== undefined && fingerprintOfContents(source.files) !== source.fingerprint) {
        return { ok: false, error: 'The shared file is not the one that the preview showed.' };
      }
      for (const f of source.files) {
        const to = join(staged, ...f.path.split('/'));
        if (!to.startsWith(staged + '/')) return { ok: false, error: `The path ${f.path} leads outside the folder of the skill.` };
        mkdirSync(join(to, '..'), { recursive: true });
        writeFileSync(to, f.content, { flag: 'wx', mode: 0o600 });
      }
    }
    // The copy is checked as a skill of the library, so a file that changed in between is refused here.
    const again = readLibrarySkill(staged, name);
    if (again.problems.length > 0) return { ok: false, error: again.problems.join(' ') };
    mkdirSync(paths.librarySkillsDir, { recursive: true });
    if (existsSync(target)) return { ok: false, error: `The library has a skill named ${name} already. Nothing was written.` };
    renameSync(staged, target);
    return { ok: true, value: { files: again.files.length } };
  } catch (err) {
    return { ok: false, error: `The skill could not be written: ${err instanceof Error ? err.message : String(err)}` };
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
}

/** Replaces the SKILL.md of a skill of the library, after the checks of checkSkillText. */
export function saveSkillText(paths: Pick<Paths, 'librarySkillDir'>, name: string, text: string): Done<{ bytes: number }> {
  const dir = paths.librarySkillDir(name);
  if (!existsSync(dir) || isLink(dir) || !lstatSync(dir).isDirectory()) return { ok: false, error: `There is no skill named ${name} in the library.` };
  const file = join(dir, SKILL_FILE);
  if (isLink(file)) return { ok: false, error: `${SKILL_FILE} of ${name} is a link. Replace it with a regular file first.` };
  const check = checkSkillText(text, name);
  if (!check.ok) return { ok: false, error: check.problems.join(' ') };
  const tmp = `${file}.tmp-${process.pid}`;
  writeFileSync(tmp, text);
  renameSync(tmp, file);
  return { ok: true, value: { bytes: Buffer.byteLength(text) } };
}

function isLink(path: string): boolean {
  try {
    return lstatSync(path).isSymbolicLink();
  } catch {
    return false;
  }
}
