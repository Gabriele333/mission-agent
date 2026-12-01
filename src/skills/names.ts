/**
 * The names of the skills of the library (§A.3, chapter 5.4). This file imports nothing, so the
 * schema of the manifest and the gate can use it.
 */

/**
 * The name of a skill of the library: lowercase letters and digits, words joined by single
 * hyphens, at most 64 characters, such as `summarise-mail`. It is the rule of the SKILL.md format
 * that the SDK reads, and the name of the skill's folder in `library/skills/`.
 */
export const SKILL_NAME_RE = /^[a-z0-9]+(-[a-z0-9]+)*$/;
export const MAX_SKILL_NAME_CHARS = 64;

export function isSkillName(name: unknown): name is string {
  return typeof name === 'string' && name.length <= MAX_SKILL_NAME_CHARS && SKILL_NAME_RE.test(name);
}

/**
 * The SDK names a skill after the folder of its plugin: `<plugin folder>:<skill>`. The plugin that
 * holds the library skills of a run is a folder named `library`, so a library skill is
 * `library:<name>` in a run. A new mission cannot be named `library` (§A.4). A mission whose folder
 * already has that name gets the plugin folder `library-skills` instead, so its own skills and the
 * library skills never have the same name.
 */
export const LIBRARY_SKILL_PREFIX = 'library';
export const LIBRARY_SKILL_PREFIX_ALT = 'library-skills';

/** The name of the plugin folder of the library skills for a run of the mission in `missions/<missionFolder>/`. */
export function librarySkillPrefix(missionFolder: string): string {
  return missionFolder === LIBRARY_SKILL_PREFIX ? LIBRARY_SKILL_PREFIX_ALT : LIBRARY_SKILL_PREFIX;
}

/** The prefix of the core skills of version 0.2.10 and earlier. They moved to the library in version 0.2.11. */
export const CORE_SKILL_PREFIX = 'core';
