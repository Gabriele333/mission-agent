import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import type { MissionId } from './types.js';

/** The default root folder of the agent (§J.3). */
export const DEFAULT_ROOT = join(homedir(), 'mission-agent');

/**
 * The folder of each user mission under `missions/`, by mission id (§A.4). A user mission's folder
 * is named after the mission, so only the mission registry knows where it is. The registry fills
 * this table at each scan, and every path of a mission is read through it.
 */
export interface MissionFolders {
  /** The name of the mission's folder under `missions/`, or undefined when the registry does not know the id. */
  get(id: MissionId): string | undefined;
  set(id: MissionId, folder: string): void;
  delete(id: MissionId): void;
  /** Replaces every entry. */
  replace(entries: Iterable<readonly [MissionId, string]>): void;
  entries(): [MissionId, string][];
}

function createMissionFolders(): MissionFolders {
  const table = new Map<MissionId, string>();
  return {
    get: (id) => table.get(id),
    set: (id, folder) => void table.set(id, folder),
    delete: (id) => void table.delete(id),
    replace(entries) {
      table.clear();
      for (const [id, folder] of entries) table.set(id, folder);
    },
    entries: () => [...table.entries()],
  };
}

/**
 * One table per root folder in this process. A part of the program that builds its own Paths for
 * the same root, such as a command or a test, sees the folders that the registry found.
 */
const tables = new Map<string, MissionFolders>();

function foldersOfRoot(root: string): MissionFolders {
  let t = tables.get(root);
  if (t === undefined) {
    t = createMissionFolders();
    tables.set(root, t);
  }
  return t;
}

/** Every path inside the agent's root folder (§E.2.3). Paths are absolute. */
export interface Paths {
  root: string;
  agentYaml: string;
  corePromptFile: string;
  noteParagraphFile: string;
  coreDir: string;
  coreMemoryFile: string;
  /**
   * Where the skills that every mission got were before version 0.2.11: `core/skills/`. The
   * harness moves them to `library/skills/` at its start (§E.2.3).
   */
  legacyCoreSkillsDir: string;
  missionsDir: string;
  missionsIndexFile: string;
  backupsDir: string;
  stateDir: string;
  dbFile: string;
  /** The appearance folder: `appearance/`. Holds `appearance.json` and the logo file. No run can read it. */
  appearanceDir: string;
  /** The appearance settings file: `appearance/appearance.json`. */
  appearanceFile: string;
  /** The file of the agent's logo: `appearance/logo.<ext>`. */
  appearanceLogoFile(ext: string): string;
  /** The SDK's configuration folder, which holds the sessions (§3.3). */
  sdkConfigDir: string;
  /** The port and the token of the local connection (§J.3). */
  serverFile: string;
  /**
   * What the agent owns and missions can be given: `library/` (§E.2.3). It holds `tools/`,
   * `mcp-servers/` and `skills/`. No run can read it.
   */
  libraryDir: string;
  /** The skills of the library, one folder per skill: `library/skills/` (§A.3). It may not exist. */
  librarySkillsDir: string;
  /** The folder of one skill of the library: `library/skills/<name>`. */
  librarySkillDir(name: string): string;
  /**
   * The copies of the library skills that one mission may use, which the harness passes to its run
   * as a plugin: `state/run-skills/<mission id>/` (§C). A run can read them and nothing else of `state/`.
   */
  runSkillsDir(id: MissionId): string;
  /** The skill names that the move of version 0.2.11 still has to add to manifests: `state/skills-owed.json`. */
  skillsOwedFile: string;
  /** The user's own tools, one folder per tool: `library/tools/` (chapter 7.6). It may not exist. */
  toolsDir: string;
  /** Where the own tools were before version 0.2.10: `tools/`. The harness moves it at its start. */
  legacyToolsDir: string;
  /** What the user archived in the Settings page. No run can read it (§E.2.3). */
  archiveDir: string;
  /** Archived own tools, which the harness does not load (chapter 5.4). */
  archivedToolsDir: string;
  /** The folder of one own tool: `library/tools/<name>`. */
  toolDir(name: string): string;
  /** The MCP servers that the user connected, one file each: `library/mcp-servers/` (§A.5). It may not exist. */
  mcpServersDir: string;
  /** Where the connected MCP servers were before version 0.2.10: `mcp-servers/`. The harness moves it at its start. */
  legacyMcpServersDir: string;
  /** The file of one connected MCP server: `library/mcp-servers/<name>.json`. */
  mcpServerFile(name: string): string;
  /** The Google accounts that the user connected, one file each: `library/integrations/google/` (§A.6). It may not exist. */
  googleAccountsDir: string;
  /** The file of one Google account: `library/integrations/google/<name>.json`. It holds no secret. */
  googleAccountFile(name: string): string;
  /** The X accounts that the user connected, one file each: `library/integrations/x/` (§A.7). It may not exist. */
  xAccountsDir: string;
  /** The file of one X account: `library/integrations/x/<name>.json`. It holds no secret. */
  xAccountFile(name: string): string;
  /** Where each user mission's folder is, by id. The mission registry fills it (§A.4). */
  missionFolders: MissionFolders;
  /**
   * The name of a mission's folder under `missions/`. A system mission's folder is its id. A user
   * mission's folder is the one the registry found, which is named after the mission. For an id
   * that the registry does not know, it is the id: the folder of version 0.2.8 and earlier.
   */
  missionFolderName(id: MissionId): string;
  /** The folder that a new mission with this name gets: `missions/<name>` (§A.4). */
  newMissionDir(name: string): string;
  /** The archived notes of one mission, with their index lines: `archive/memory/<folder>` (chapter 5.3). */
  archivedMemoryDir(id: MissionId): string;
  missionDir(id: MissionId): string;
  /** The generated overview note at the top of a mission's folder: `<folder>/<folder>.md` (§E.2.3). */
  overviewNoteFile(id: MissionId): string;
  manifestFile(id: MissionId): string;
  memoryDir(id: MissionId): string;
  memoryIndexFile(id: MissionId): string;
  dataDir(id: MissionId): string;
  skillsDir(id: MissionId): string;
}

/**
 * The paths of one root folder. `folders` is given when a second Paths of the same agent is built
 * from another spelling of the root, such as its real path, so that both read the same table.
 */
export function pathsFor(root: string, folders?: MissionFolders): Paths {
  const r = resolve(root);
  const missionFolders = folders ?? foldersOfRoot(r);
  const missionsDir = join(r, 'missions');
  const stateDir = join(r, 'state');
  const coreDir = join(r, 'core');
  // A system mission's id starts with `sys-`, and its folder never moves (§4).
  const folderName = (id: MissionId) => (id.startsWith('sys-') ? id : (missionFolders.get(id) ?? id));
  const missionDir = (id: MissionId) => join(missionsDir, folderName(id));
  const libraryDir = join(r, 'library');
  const toolsDir = join(libraryDir, 'tools');
  const mcpServersDir = join(libraryDir, 'mcp-servers');
  const archiveDir = join(r, 'archive');
  const appearanceDir = join(r, 'appearance');
  return {
    root: r,
    agentYaml: join(r, 'agent.yaml'),
    corePromptFile: join(r, 'core-prompt.md'),
    noteParagraphFile: join(r, 'note-paragraph.md'),
    coreDir,
    coreMemoryFile: join(coreDir, 'memory.md'),
    legacyCoreSkillsDir: join(coreDir, 'skills'),
    missionsDir,
    missionsIndexFile: join(missionsDir, 'INDEX.md'),
    backupsDir: join(r, 'backups'),
    stateDir,
    dbFile: join(stateDir, 'agent.db'),
    appearanceDir,
    appearanceFile: join(appearanceDir, 'appearance.json'),
    appearanceLogoFile: (ext) => join(appearanceDir, `logo.${ext}`),
    sdkConfigDir: join(stateDir, 'claude'),
    serverFile: join(stateDir, 'server'),
    libraryDir,
    librarySkillsDir: join(libraryDir, 'skills'),
    librarySkillDir: (name) => join(libraryDir, 'skills', name),
    runSkillsDir: (id) => join(stateDir, 'run-skills', id),
    skillsOwedFile: join(stateDir, 'skills-owed.json'),
    toolsDir,
    legacyToolsDir: join(r, 'tools'),
    archiveDir,
    archivedToolsDir: join(archiveDir, 'tools'),
    toolDir: (name) => join(toolsDir, name),
    mcpServersDir,
    legacyMcpServersDir: join(r, 'mcp-servers'),
    mcpServerFile: (name) => join(mcpServersDir, `${name}.json`),
    googleAccountsDir: join(libraryDir, 'integrations', 'google'),
    googleAccountFile: (name) => join(libraryDir, 'integrations', 'google', `${name}.json`),
    xAccountsDir: join(libraryDir, 'integrations', 'x'),
    xAccountFile: (name) => join(libraryDir, 'integrations', 'x', `${name}.json`),
    missionFolders,
    missionFolderName: folderName,
    newMissionDir: (name) => join(missionsDir, name),
    archivedMemoryDir: (id) => join(archiveDir, 'memory', folderName(id)),
    missionDir,
    overviewNoteFile: (id) => join(missionDir(id), `${folderName(id)}.md`),
    manifestFile: (id) => join(missionDir(id), 'manifest.yaml'),
    memoryDir: (id) => join(missionDir(id), 'memory'),
    memoryIndexFile: (id) => join(missionDir(id), 'memory', 'MEMORY.md'),
    dataDir: (id) => join(missionDir(id), 'data'),
    skillsDir: (id) => join(missionDir(id), 'skills'),
  };
}
