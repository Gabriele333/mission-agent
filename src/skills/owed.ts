import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Paths } from '../paths.js';
import type { MissionId } from '../types.js';
import { CODE_ONLY_SYSTEM_IDS, isValidMissionId } from '../manifest/ids.js';
import { isSkillName } from './names.js';

/**
 * The skill names that the move of version 0.2.11 owes to the manifests (§E.2.3). Before that
 * version every mission got the skills of `core/skills/`. When such a skill moves to the library,
 * its name is added to the `skills` list of every mission whose manifest is a file, so the mission
 * keeps the skill. A manifest that does not load at that start gets the names when it loads later.
 *
 * The harness keeps what is owed in `state/skills-owed.json`, one list of names for each manifest
 * file that existed at the move. A manifest is known by its id, or by the name of its folder when
 * its id cannot be read. The registry takes the names when it loads the manifest, writes them to
 * the file, and removes the entry. The state folder is the place of the harness's own records, so
 * the list survives a restart and does not depend on the database.
 */

interface OwedData {
  version: 1;
  /** The names owed, by mission id, or by `folder:<folder name>` for a manifest whose id cannot be read. */
  owed: Record<string, string[]>;
}

const FOLDER_KEY = 'folder:';

function read(paths: Pick<Paths, 'skillsOwedFile'>): OwedData {
  try {
    const data = JSON.parse(readFileSync(paths.skillsOwedFile, 'utf8')) as Partial<OwedData> | null;
    if (data === null || typeof data !== 'object' || data.owed === null || typeof data.owed !== 'object') return { version: 1, owed: {} };
    const owed: Record<string, string[]> = {};
    for (const [key, names] of Object.entries(data.owed)) {
      if (Array.isArray(names)) owed[key] = names.filter((n): n is string => isSkillName(n));
    }
    return { version: 1, owed };
  } catch {
    return { version: 1, owed: {} };
  }
}

function write(paths: Pick<Paths, 'skillsOwedFile' | 'stateDir'>, data: OwedData): void {
  mkdirSync(paths.stateDir, { recursive: true });
  const tmp = `${paths.skillsOwedFile}.tmp-${process.pid}`;
  writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`);
  renameSync(tmp, paths.skillsOwedFile);
}

/** The id in a manifest text, read loosely, so a manifest that does not load is still known by it. */
function idInText(text: string): string | undefined {
  const m = /^id:[ \t]*["']?([a-z0-9_-]+)["']?[ \t]*(#.*)?$/m.exec(text);
  return m?.[1];
}

/**
 * Records that every manifest file under `missions/` is owed these skill names. A system mission
 * whose manifest is part of the program has no file and owes nothing. Returns how many manifests
 * are owed names. A name that is not a valid skill name is left out.
 */
export function oweSkillsToManifests(paths: Pick<Paths, 'missionsDir' | 'skillsOwedFile' | 'stateDir'>, names: readonly string[]): number {
  const valid = names.filter((n) => isSkillName(n));
  if (valid.length === 0 || !existsSync(paths.missionsDir)) return 0;
  const data = read(paths);
  let count = 0;
  for (const dir of readdirSync(paths.missionsDir).sort()) {
    if (dir.startsWith('.')) continue;
    const file = join(paths.missionsDir, dir, 'manifest.yaml');
    let text: string;
    try {
      if (!lstatSync(file).isFile()) continue;
      text = readFileSync(file, 'utf8');
    } catch {
      continue;
    }
    const id = idInText(text);
    if (id !== undefined && CODE_ONLY_SYSTEM_IDS.includes(id)) continue;
    const key = id !== undefined && isValidMissionId(id) ? id : `${FOLDER_KEY}${dir}`;
    const before = data.owed[key] ?? [];
    data.owed[key] = [...new Set([...before, ...valid])];
    count += 1;
  }
  if (count > 0) write(paths, data);
  return count;
}

export interface OwedSkills {
  /** The names owed to the manifest of this mission in this folder. Empty when none. */
  take(id: MissionId, folder: string | undefined): string[];
  /** The manifest got its names, or needs none: its entry goes. */
  done(id: MissionId, folder: string | undefined): void;
}

/** What is owed, read from `state/skills-owed.json` at each call. */
export function owedSkillsFile(paths: Pick<Paths, 'skillsOwedFile' | 'stateDir'>): OwedSkills {
  const keys = (id: MissionId, folder: string | undefined) => [id, ...(folder === undefined ? [] : [`${FOLDER_KEY}${folder}`])];
  return {
    take(id, folder) {
      if (!existsSync(paths.skillsOwedFile)) return [];
      const data = read(paths);
      return [...new Set(keys(id, folder).flatMap((k) => data.owed[k] ?? []))];
    },
    done(id, folder) {
      if (!existsSync(paths.skillsOwedFile)) return;
      const data = read(paths);
      let changed = false;
      for (const k of keys(id, folder)) {
        if (k in data.owed) {
          delete data.owed[k];
          changed = true;
        }
      }
      if (changed) write(paths, data);
    },
  };
}
