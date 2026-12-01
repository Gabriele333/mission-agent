import { join } from 'node:path';
import type { Paths } from '../paths.js';
import { checkSkillText, MAX_SKILL_BYTES, MAX_SKILL_FILES, MAX_SKILL_PATH_CHARS, readLibrarySkill, SKILL_FILE, skillNameProblem } from '../skills/library.js';
import { fingerprintOfContents } from '../tools/own/folder.js';
import { buildZipBundle, plainPathParts, readShared, type BuiltShare, type DecodedFile, type Result, type ShareKind } from './share-file.js';
import { isZip } from './zip.js';

/**
 * The shared file of one skill of the library (chapter 5.4): `<name>.skill.zip`, with the
 * descriptor `mission-agent.json` of format `mission-agent.skill`, version 1, and the files of
 * the skill at their paths. The page shows what is in it first, and adds it only under a name that
 * the library does not have. Nothing is ever replaced.
 */

export const SKILL_SHARE_FORMAT = 'mission-agent.skill';
export const SKILL_SHARE_FORMAT_VERSION = 1;
/** The largest shared skill as a zip file: 10 MB. 8 MB of files that do not compress fit, with their headers. */
export const MAX_SKILL_SHARE_ZIP_BYTES = 10 * 1024 * 1024;

export const SKILL_KIND: ShareKind = {
  format: SKILL_SHARE_FORMAT,
  zipVersion: SKILL_SHARE_FORMAT_VERSION,
  jsonVersions: [],
  label: 'a shared skill',
  maxContentBytes: MAX_SKILL_BYTES,
  maxFileBytes: MAX_SKILL_SHARE_ZIP_BYTES,
  maxZipBytes: MAX_SKILL_SHARE_ZIP_BYTES,
  maxFiles: MAX_SKILL_FILES,
  pathProblem(path) {
    const plain = plainPathParts(path, "the skill's folder");
    if ('problem' in plain) return plain.problem;
    if (path.length > MAX_SKILL_PATH_CHARS) return `The path ${JSON.stringify(path.slice(0, 80))} has more than ${MAX_SKILL_PATH_CHARS} characters.`;
    if (plain.parts.some((p) => p === '.git')) return `The path ${JSON.stringify(path.slice(0, 80))} is inside a .git folder, which a shared skill does not hold.`;
    return undefined;
  },
  headProblem(head) {
    const skill = head.skill as { name?: unknown } | undefined;
    if (skill === null || typeof skill !== 'object') return 'The file does not say which skill it holds.';
    const issue = skillNameProblem(skill.name);
    if (issue !== undefined) return `The file names a skill ${JSON.stringify(String(skill.name).slice(0, 70))}. ${issue}`;
    return undefined;
  },
};

/** What the page shows before a skill is added from a file. */
export interface SkillPreview {
  name: string;
  description: string | null;
  /** The whole SKILL.md, shown as text. */
  text: string | null;
  files: { path: string; size: number }[];
  bytes: number;
  /** True when the library has a skill of this name. */
  taken: boolean;
  /** What keeps the skill from being added. Empty when it can be added. */
  problems: string[];
  fingerprint: string;
}

/** Reads a shared skill: the bytes of a zip file. Nothing is written. */
export function readSkillFile(raw: unknown, taken: (name: string) => boolean): Result<{ preview: SkillPreview; files: DecodedFile[] }> {
  if (!Buffer.isBuffer(raw) || !isZip(raw)) return { ok: false, error: 'The file is not a shared skill: it is not a zip file. A shared skill has a name that ends in .skill.zip.' };
  const r = readShared(SKILL_KIND, raw);
  if (!r.ok) return r;
  const { files, head } = r.value;
  const name = String((head.skill as { name: string }).name);
  const problems: string[] = [];
  const main = files.find((f) => f.path === SKILL_FILE);
  const text = main === undefined ? null : main.content.toString('utf8');
  let description: string | null = null;
  if (text === null) problems.push(`The shared skill has no ${SKILL_FILE}.`);
  else {
    const check = checkSkillText(text, name);
    if (check.ok) description = check.front.description;
    else problems.push(...check.problems);
  }
  const isTaken = taken(name);
  if (isTaken) problems.push(`The library has a skill named ${name} already. Nothing is replaced: delete or rename the skill here first.`);
  return {
    ok: true,
    value: {
      preview: {
        name,
        description,
        text,
        files: files.map((f) => ({ path: f.path, size: f.size })),
        bytes: files.reduce((n, f) => n + f.size, 0),
        taken: isTaken,
        problems,
        fingerprint: fingerprintOfContents(files),
      },
      files,
    },
  };
}

/** Builds the shared zip file of the skill `library/skills/<name>`. */
export function buildSkillFile(paths: Pick<Paths, 'librarySkillDir'>, name: string, programVersion: string, now: Date = new Date()): Result<BuiltShare> {
  const dir = paths.librarySkillDir(name);
  const skill = readLibrarySkill(dir, name);
  if (skill.problems.length > 0) return { ok: false, error: `The skill ${name} cannot be shared: ${skill.problems.join(' ')}` };
  const head = { created_at: now.toISOString(), program_version: programVersion, skill: { name, description: skill.description ?? '' } };
  const files = skill.files.map((f) => ({ path: f.path, size: f.size, source: join(dir, ...f.path.split('/')) }));
  return buildZipBundle(SKILL_KIND, head, files, `${name}.skill.zip`, 'Remove large files from the skill.', [], now);
}
