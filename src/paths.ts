import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import type { MissionId } from './types.js';

/** The default root folder of the agent (§J.3). */
export const DEFAULT_ROOT = join(homedir(), 'mission-agent');

/** Every path inside the agent's root folder (§E.2.3). Paths are absolute. */
export interface Paths {
  root: string;
  agentYaml: string;
  corePromptFile: string;
  noteParagraphFile: string;
  coreDir: string;
  coreMemoryFile: string;
  coreSkillsDir: string;
  missionsDir: string;
  missionsIndexFile: string;
  backupsDir: string;
  stateDir: string;
  dbFile: string;
  /** The SDK's configuration folder, which holds the sessions (§3.3). */
  sdkConfigDir: string;
  /** The port and the token of the local connection (§J.3). */
  serverFile: string;
  /** The user's own tools, one folder per tool (chapter 7.6). It may not exist. */
  toolsDir: string;
  /** What the user archived in the Settings page. No run can read it (§E.2.3). */
  archiveDir: string;
  /** Archived own tools, which the harness does not load (chapter 5.4). */
  archivedToolsDir: string;
  /** The folder of one own tool: `tools/<name>`. */
  toolDir(name: string): string;
  /** The MCP servers that the user connected, one file each (§A.5). It may not exist. */
  mcpServersDir: string;
  /** The file of one connected MCP server: `mcp-servers/<name>.json`. */
  mcpServerFile(name: string): string;
  /** The archived notes of one mission, with their index lines (chapter 5.3). */
  archivedMemoryDir(id: MissionId): string;
  missionDir(id: MissionId): string;
  manifestFile(id: MissionId): string;
  memoryDir(id: MissionId): string;
  memoryIndexFile(id: MissionId): string;
  dataDir(id: MissionId): string;
  skillsDir(id: MissionId): string;
}

export function pathsFor(root: string): Paths {
  const r = resolve(root);
  const missionsDir = join(r, 'missions');
  const stateDir = join(r, 'state');
  const coreDir = join(r, 'core');
  const missionDir = (id: MissionId) => join(missionsDir, id);
  const toolsDir = join(r, 'tools');
  const archiveDir = join(r, 'archive');
  return {
    root: r,
    agentYaml: join(r, 'agent.yaml'),
    corePromptFile: join(r, 'core-prompt.md'),
    noteParagraphFile: join(r, 'note-paragraph.md'),
    coreDir,
    coreMemoryFile: join(coreDir, 'memory.md'),
    coreSkillsDir: join(coreDir, 'skills'),
    missionsDir,
    missionsIndexFile: join(missionsDir, 'INDEX.md'),
    backupsDir: join(r, 'backups'),
    stateDir,
    dbFile: join(stateDir, 'agent.db'),
    sdkConfigDir: join(stateDir, 'claude'),
    serverFile: join(stateDir, 'server'),
    toolsDir,
    archiveDir,
    archivedToolsDir: join(archiveDir, 'tools'),
    toolDir: (name) => join(toolsDir, name),
    mcpServersDir: join(r, 'mcp-servers'),
    mcpServerFile: (name) => join(r, 'mcp-servers', `${name}.json`),
    archivedMemoryDir: (id) => join(archiveDir, 'memory', id),
    missionDir,
    manifestFile: (id) => join(missionDir(id), 'manifest.yaml'),
    memoryDir: (id) => join(missionDir(id), 'memory'),
    memoryIndexFile: (id) => join(missionDir(id), 'memory', 'MEMORY.md'),
    dataDir: (id) => join(missionDir(id), 'data'),
    skillsDir: (id) => join(missionDir(id), 'skills'),
  };
}
