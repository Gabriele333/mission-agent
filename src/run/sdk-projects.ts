import { existsSync, mkdirSync, renameSync } from 'node:fs';
import { dirname, join } from 'node:path';

/**
 * The SDK keeps the conversation of a run in `<config folder>/projects/<name>/<session id>.jsonl`,
 * where `<name>` comes from the real path of the run's working directory (§3.3). A mission's
 * working directory is its folder, so when the folder moves, the harness renames this folder too.
 * The rule below is the one of the pinned SDK, version 0.3.325, in its file `sdk.mjs`.
 */

/** The longest name the SDK keeps whole. A longer one is cut and gets a hash. */
export const SDK_PROJECT_NAME_MAX = 200;

/** The SDK's hash of a text: a 32-bit sum over its UTF-16 units, as a positive number in base 36. */
function sdkHash(text: string): string {
  let h = 0;
  for (let i = 0; i < text.length; i++) h = ((h << 5) - h + text.charCodeAt(i)) | 0;
  return Math.abs(h).toString(36);
}

/**
 * The name of the SDK's project folder for a working directory. Each UTF-16 unit outside
 * `[a-zA-Z0-9]` becomes `-`. A name longer than 200 characters is cut to 200, and gets `-` and
 * the hash of the whole path.
 */
export function sdkProjectName(realPath: string): string {
  const name = realPath.replace(/[^a-zA-Z0-9]/g, '-');
  if (name.length <= SDK_PROJECT_NAME_MAX) return name;
  return `${name.slice(0, SDK_PROJECT_NAME_MAX)}-${sdkHash(realPath)}`;
}

/** `none` when the old path has no project folder, so there is nothing to rename. */
export type ProjectMove = { moved: true; from: string; to: string } | { moved: false; none: boolean; reason: string };

/**
 * Renames the SDK's project folder of a working directory that moved. It renames only when the
 * folder of the old path exists and the folder of the new path does not. It never throws: when the
 * rename is not possible, the conversation still resumes from the old folder.
 */
export function moveSdkProject(configDir: string, fromRealPath: string, toRealPath: string): ProjectMove {
  try {
    const projects = join(configDir, 'projects');
    const from = join(projects, sdkProjectName(fromRealPath));
    const to = join(projects, sdkProjectName(toRealPath));
    if (from === to) return { moved: false, none: true, reason: 'the old and the new path give the same folder name' };
    if (!existsSync(from)) return { moved: false, none: true, reason: 'the mission has no conversation folder yet' };
    if (existsSync(to)) return { moved: false, none: false, reason: `the folder ${to} exists already` };
    mkdirSync(dirname(to), { recursive: true });
    renameSync(from, to);
    return { moved: true, from, to };
  } catch (err) {
    return { moved: false, none: false, reason: err instanceof Error ? err.message : String(err) };
  }
}
