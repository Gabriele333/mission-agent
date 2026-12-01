import { createHash } from 'node:crypto';
import { constants, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, renameSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import type { Paths } from '../paths.js';
import type { Manifest } from '../types.js';
import { readLibrarySkill, skillFingerprint } from './library.js';
import { librarySkillPrefix } from './names.js';

/**
 * The library skills of one run (§A.3, §C). The SDK finds skills in the plugins of a run. The
 * harness does not pass `library/` itself: before each run it copies the library skills that the
 * manifest lists, and only those, to `state/run-skills/<mission id>/library/skills/`, and passes
 * that folder as one more plugin. The SDK then names each one `library:<name>`. A copy is made
 * again when a file of the skill changed, and a skill that the manifest no longer lists is removed.
 * A skill that is listed but missing or not valid is left out, and the run still starts.
 */

export interface RunSkills {
  /** The plugin folder to pass, or undefined when the run gets no library skill. */
  plugin?: string;
  /** The prefix that the SDK gives the library skills of this run: the name of the plugin folder. */
  prefix: string;
  /** The skills in the plugin folder. */
  given: string[];
  /** Listed skills that the library does not have. */
  missing: string[];
  /** Listed skills that the library has, but that are not valid, with the reason. */
  broken: { name: string; problem: string }[];
  /** A digest of the names and the files of the skills given, to tell whether a process kept ready still fits. */
  stamp: string;
}

/** Copies the files of a skill to a new folder `to`, through a folder beside it, so no half copy stays. */
function copySkill(from: string, files: readonly { path: string }[], to: string): void {
  const parent = join(to, '..');
  mkdirSync(parent, { recursive: true });
  const stage = mkdtempSync(join(parent, '.copy-'));
  try {
    for (const f of files) {
      const target = join(stage, ...f.path.split('/'));
      mkdirSync(join(target, '..'), { recursive: true });
      copyFileSync(join(from, ...f.path.split('/')), target, constants.COPYFILE_EXCL);
    }
    rmSync(to, { recursive: true, force: true });
    renameSync(stage, to);
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
}

function entries(dir: string): string[] {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
}

/**
 * Prepares the plugin folder of the library skills for a run of `manifest`. `paths` should hold
 * the real path of the root, so the SDK and the gate see the same spelling.
 */
export function prepareRunSkills(paths: Paths, manifest: Pick<Manifest, 'id' | 'skills'>): RunSkills {
  const prefix = librarySkillPrefix(paths.missionFolderName(manifest.id));
  const base = paths.runSkillsDir(manifest.id);
  const plugin = join(base, prefix);
  const skillsDir = join(plugin, 'skills');
  const listed = [...new Set(manifest.skills ?? [])];
  const missing: string[] = [];
  const broken: { name: string; problem: string }[] = [];
  const wanted: { name: string; fingerprint: string; files: { path: string }[] }[] = [];
  for (const name of listed) {
    const dir = paths.librarySkillDir(name);
    if (!existsSync(dir)) {
      missing.push(name);
      continue;
    }
    const skill = readLibrarySkill(dir, name);
    if (skill.problems.length > 0) {
      broken.push({ name, problem: skill.problems.join(' ') });
      continue;
    }
    const fingerprint = skillFingerprint(dir);
    if (fingerprint === undefined) {
      broken.push({ name, problem: 'Its files could not be read.' });
      continue;
    }
    wanted.push({ name, fingerprint, files: skill.files });
  }
  wanted.sort((a, b) => (a.name < b.name ? -1 : 1));
  const stamp = createHash('sha256')
    .update(JSON.stringify([prefix, wanted.map((w) => [w.name, w.fingerprint])]))
    .digest('hex');
  if (wanted.length === 0) {
    rmSync(base, { recursive: true, force: true });
    return { prefix, given: [], missing, broken, stamp };
  }
  // Only the plugin folder of this run stays: another prefix is left from an earlier name of the mission's folder.
  for (const name of entries(base)) if (name !== prefix) rmSync(join(base, name), { recursive: true, force: true });
  for (const name of entries(plugin)) if (name !== 'skills') rmSync(join(plugin, name), { recursive: true, force: true });
  const keep = new Set(wanted.map((w) => w.name));
  for (const name of entries(skillsDir)) if (!keep.has(name)) rmSync(join(skillsDir, name), { recursive: true, force: true });
  for (const w of wanted) {
    const copy = join(skillsDir, w.name);
    const isCopy = existsSync(copy) && !lstatSync(copy).isSymbolicLink() && skillFingerprint(copy) === w.fingerprint;
    if (!isCopy) copySkill(paths.librarySkillDir(w.name), w.files, copy);
  }
  return { plugin, prefix, given: wanted.map((w) => w.name), missing, broken, stamp };
}
