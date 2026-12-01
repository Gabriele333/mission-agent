import { existsSync, lstatSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import YAML from 'yaml';
import type { Harness } from '../harness/index.js';
import { CODE_ONLY_SYSTEM_IDS, displayName } from '../manifest/ids.js';
import { listLibrarySkills, readLibrarySkill, type LibrarySkill } from '../skills/library.js';
import type { Manifest, MissionId } from '../types.js';
import { errorText } from './http.js';

/**
 * The access of the missions to the skills of the library (§A.3, chapter 5.4). A mission may use a
 * skill of the library only when its manifest lists the name in `skills`. The page of a skill and
 * the Access tab of a mission change that list here, through the registry, so the checks of the
 * mission form apply, the version goes up and one row of the record of changes is written.
 */

export class SkillAccessError extends Error {}

/** Why the page cannot change the skills of a mission, or null. */
export function skillsLocked(h: Harness, m: Manifest): string | null {
  if (CODE_ONLY_SYSTEM_IDS.includes(m.id) || h.registry.textOf(m.id) === undefined) return 'Its manifest is part of the program, so it cannot be given skills of the library.';
  return null;
}

/** The manifest files of `missions/`, loaded or not, with the skills of the library that they list. */
export function skillListsOnDisk(h: Harness): { id: string; name: string; skills: string[]; file: string }[] {
  const out: { id: string; name: string; skills: string[]; file: string }[] = [];
  const dir = h.paths.missionsDir;
  if (!existsSync(dir)) return out;
  for (const folder of readdirSync(dir).sort()) {
    const file = join(dir, folder, 'manifest.yaml');
    try {
      if (!lstatSync(file).isFile()) continue;
      const data = YAML.parse(readFileSync(file, 'utf8'), { maxAliasCount: 100 }) as Record<string, unknown> | null;
      const skills = Array.isArray(data?.skills) ? (data.skills as unknown[]).filter((s): s is string => typeof s === 'string') : [];
      out.push({ id: typeof data?.id === 'string' ? data.id : folder, name: typeof data?.name === 'string' ? data.name : folder, skills, file });
    } catch {
      continue;
    }
  }
  return out;
}

/** The missions whose manifest lists a skill of the library: loaded ones with their display name, and the ones that do not load. */
export function missionsWithSkill(h: Harness, name: string): { id: string; name: string; loaded: boolean }[] {
  const loaded = new Map(h.registry.list().map((m) => [m.id, m]));
  return skillListsOnDisk(h)
    .filter((m) => m.skills.includes(name))
    .map((m) => {
      const v = loaded.get(m.id);
      return { id: m.id, name: v === undefined ? m.name : displayName(v), loaded: v !== undefined };
    });
}

/** One row of the Access part of the page of a skill: a loaded mission, On or Off. */
export interface SkillAccessRow {
  id: string;
  name: string;
  on: boolean;
  locked: string | null;
}

export function skillAccessRows(h: Harness, name: string): SkillAccessRow[] {
  return h.registry.list().map((m) => ({ id: m.id, name: displayName(m), on: (m.skills ?? []).includes(name), locked: skillsLocked(h, m) }));
}

/**
 * Switches one skill of the library On or Off for one mission. On needs a valid skill. Off is
 * always possible, also for a skill that is gone. Returns the manifest after the change, and
 * whether it changed. Throws a SkillAccessError, or the error of the registry.
 */
export async function setSkillAccess(h: Harness, missionId: MissionId, skill: string, on: boolean, section: string): Promise<{ manifest: Manifest; changed: boolean }> {
  const m = h.registry.get(missionId);
  if (m === undefined) throw new SkillAccessError(`There is no loaded mission with the id ${missionId}.`);
  const locked = skillsLocked(h, m);
  if (locked !== null) throw new SkillAccessError(`${displayName(m)}: ${locked}`);
  const before = m.skills ?? [];
  if (on && !before.includes(skill)) {
    const s = readLibrarySkill(h.paths.librarySkillDir(skill), skill);
    if (!existsSync(h.paths.librarySkillDir(skill))) throw new SkillAccessError(`The library has no skill named ${skill}.`);
    if (s.problems.length > 0) throw new SkillAccessError(`The skill ${skill} is not valid, so no mission can be given it: ${s.problems.join(' ')}`);
  }
  const after = on ? [...new Set([...before, skill])] : before.filter((n) => n !== skill);
  if (after.length === before.length && after.every((n, i) => n === before[i])) return { manifest: m, changed: false };
  const edited = h.registry.edit(m.id, { skills: after.length > 0 ? after : undefined }, { systemFile: true });
  const changed = edited.version !== m.version;
  if (changed) {
    h.recordChange({
      source: 'settings',
      section,
      action: 'skill-access',
      target: m.id,
      summary: `Switched the skill ${skill} of the library ${on ? 'on' : 'off'} for ${displayName(edited)}. Now version ${edited.version}.`,
    });
    await h.missions.changed().catch(() => undefined);
  }
  return { manifest: edited, changed };
}

/** Removes a skill name from the `skills` list of a manifest file, keeping its comments. For a manifest that the registry cannot load. */
export function removeSkillFromFile(file: string, skill: string): boolean {
  const doc = YAML.parseDocument(readFileSync(file, 'utf8'));
  const list = YAML.isMap(doc.contents) ? doc.contents.get('skills', true) : undefined;
  if (!YAML.isSeq(list)) return false;
  const before = list.items.length;
  list.items = list.items.filter((item) => !(YAML.isScalar(item) && item.value === skill));
  if (list.items.length === before) return false;
  if (list.items.length === 0 && YAML.isMap(doc.contents)) doc.contents.delete('skills');
  const tmp = `${file}.tmp-${process.pid}`;
  writeFileSync(tmp, doc.toString());
  renameSync(tmp, file);
  return true;
}

/**
 * Removes a skill from every manifest that lists it, before the skill is deleted. A loaded mission
 * changes through the registry. A manifest that does not load is edited as a file. Returns the
 * missions that were changed and the problems.
 */
export async function unlistSkill(h: Harness, skill: string, section: string): Promise<{ done: string[]; problems: string[] }> {
  const done: string[] = [];
  const problems: string[] = [];
  const files = new Map(skillListsOnDisk(h).map((m) => [m.id, m.file]));
  for (const m of missionsWithSkill(h, skill)) {
    try {
      const v = h.registry.get(m.id);
      if (v !== undefined) {
        const after = (v.skills ?? []).filter((n) => n !== skill);
        h.registry.edit(v.id, { skills: after.length > 0 ? after : undefined }, { systemFile: true });
      } else {
        removeSkillFromFile(files.get(m.id) ?? h.paths.manifestFile(m.id), skill);
      }
      done.push(m.name);
      h.recordChange({ source: 'settings', section, action: 'skill-access', target: m.id, summary: `Removed the skill ${skill} of the library from ${m.name}, because the skill is deleted.` });
    } catch (err) {
      const detail = (err as { problems?: string[] }).problems;
      problems.push(`${m.name}: ${detail !== undefined ? detail.join(' ') : errorText(err)}`);
    }
  }
  h.registry.reload();
  if (done.length > 0) await h.missions.changed().catch(() => undefined);
  return { done, problems };
}

/** The Skills group of the Access tab of a mission (§5.2): every skill of the library, On or Off, and the mission's own skills. */
export function missionSkills(h: Harness, m: Manifest) {
  const listed = m.skills ?? [];
  const library: LibrarySkill[] = listLibrarySkills(h.paths);
  const names = new Set(library.map((s) => s.name));
  return {
    locked: skillsLocked(h, m),
    library: library.map((s) => ({ name: s.name, description: s.description, on: listed.includes(s.name), problems: s.problems })),
    // Listed, but the library does not have it: the run goes on without it.
    missing: listed.filter((n) => !names.has(n)),
    own: ownSkillNames(h, m.id),
  };
}

/** The names of the folders in `skills/` of a mission: its own skills. */
export function ownSkillNames(h: Harness, id: MissionId): string[] {
  try {
    return readdirSync(h.paths.skillsDir(id), { withFileTypes: true })
      .filter((e) => e.isDirectory() && !e.name.startsWith('.'))
      .map((e) => e.name)
      .sort();
  } catch {
    return [];
  }
}
