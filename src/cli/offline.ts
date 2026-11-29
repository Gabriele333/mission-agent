import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { defaultConfig } from '../config/index.js';
import { requiredCredentialIds, type CredentialSources } from '../harness/index.js';
import { CODE_MANIFESTS, isSystemMissionId, parseManifest } from '../manifest/index.js';
import type { Paths } from '../paths.js';
import { builtinTools, createCodeCatalog, createToolCatalog } from '../tools/index.js';
import { declaredOwnTools } from '../tools/own/index.js';
import { catalogWithConnections, readConnections } from '../tools/mcp/index.js';
import { homedir } from 'node:os';
import { chatTrigger, createTriggerCatalog, cronTrigger } from '../triggers/index.js';
import type { AgentConfig, CodeCatalog, Manifest, ToolCatalog } from '../types.js';

/**
 * What the command line program reads from the files when the harness is not running.
 * It only reads: no manifest version is raised and no index is written.
 */

export interface FileMissions {
  manifests: Manifest[];
  /** One line per manifest that could not be read. */
  problems: string[];
}

export function readMissionsFromFiles(paths: Pick<Paths, 'missionsDir'>): FileMissions {
  const manifests: Manifest[] = [...CODE_MANIFESTS];
  const problems: string[] = [];
  if (!existsSync(paths.missionsDir)) return { manifests, problems };
  const dirs = readdirSync(paths.missionsDir, { withFileTypes: true })
    .filter((e) => e.isDirectory())
    .map((e) => e.name)
    .sort();
  for (const dir of dirs) {
    const file = join(paths.missionsDir, dir, 'manifest.yaml');
    if (!existsSync(file)) {
      if (!isSystemMissionId(dir)) problems.push(`missions/${dir} has no manifest.yaml.`);
      continue;
    }
    const parsed = parseManifest(readFileSync(file, 'utf8'), `missions/${dir}/manifest.yaml`);
    if (parsed.ok) manifests.push(parsed.manifest);
    else problems.push(...parsed.errors);
  }
  return { manifests, problems };
}

function buildCatalogs(paths: Paths, config: AgentConfig) {
  const triggers = [cronTrigger, chatTrigger];
  const builtin = builtinTools({
    paths,
    config: () => config,
    catalog: () => tools,
    triggers: () => triggers,
  });
  const builtinIds = builtin.flatMap((t) => (t.id === undefined ? [] : [t.id]));
  // The own tools are read from their declarations only. No code of them is imported here (chapter 7.6).
  let tools: ToolCatalog;
  let base: typeof builtin;
  try {
    base = [...builtin, ...declaredOwnTools(paths, builtinIds)];
    tools = createToolCatalog(base);
  } catch {
    base = builtin;
    tools = createToolCatalog(builtin);
  }
  // The MCP servers that the user connected are files, read the same way as in the harness (§A.5).
  try {
    tools = catalogWithConnections(base, readConnections(paths), { home: () => process.env.HOME || homedir() }).catalog;
  } catch {
    // The catalog without them.
  }
  return { tools, triggers: createTriggerCatalog(triggers) };
}

/** The tool and trigger declarations, built the same way as in the harness. */
export function codeSources(paths: Paths, config: AgentConfig = defaultConfig('mission-agent')): CredentialSources {
  return buildCatalogs(paths, config);
}

/** The ids that a manifest can refer to, built the same way as in the harness. */
export function codeCatalog(paths: Paths, config: AgentConfig): CodeCatalog {
  const { tools, triggers } = buildCatalogs(paths, config);
  return createCodeCatalog(tools, triggers);
}

/** The required credentials, computed from agent.yaml and the manifest files (§A.5). */
export function requiredFromFiles(paths: Paths, config: AgentConfig): string[] {
  const { manifests } = readMissionsFromFiles(paths);
  return requiredCredentialIds(config, manifests, codeSources(paths, config));
}
