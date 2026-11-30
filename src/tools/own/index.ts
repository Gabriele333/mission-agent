import { existsSync, lstatSync } from 'node:fs';
import { join } from 'node:path';
import type { Paths } from '../../paths.js';
import type { ToolCatalog, ToolDefinition } from '../../types.js';
import { createToolCatalog } from '../catalog.js';
import { toolName } from './format.js';
import type { BrokenOwnTool, LoadedOwnTool, OwnToolsLoad } from './loader.js';

export * from './format.js';
export * from './folder.js';
export * from './loader.js';

/** What the harness loaded from `library/tools/` at its last start (chapter 7.6). */
export interface OwnToolsState extends OwnToolsLoad {
  /** When the load ended. Undefined before the first start. */
  loadedAt?: string;
}

/**
 * Builds the catalog of the tools that come with the harness and the own tools that loaded. An own
 * tool that the catalog refuses, for a reason the loader cannot see, becomes a broken tool.
 */
export function catalogWithOwnTools(
  builtin: ToolDefinition[],
  load: OwnToolsLoad,
): { catalog: ToolCatalog; loaded: LoadedOwnTool[]; broken: BrokenOwnTool[] } {
  const loaded: LoadedOwnTool[] = [];
  const broken = [...load.broken];
  let catalog = createToolCatalog(builtin);
  const defs = [...builtin];
  for (const t of load.loaded) {
    try {
      catalog = createToolCatalog([...defs, t.definition]);
      defs.push(t.definition);
      loaded.push(t);
    } catch (err) {
      broken.push({ name: t.name, id: t.id, fingerprint: t.fingerprint, reason: err instanceof Error ? err.message : String(err) });
    }
  }
  return { catalog, loaded, broken };
}

/** Why a tool id is not in the catalog, when it is an own tool that the harness knows of. */
export function ownToolProblem(paths: Pick<Paths, 'toolsDir' | 'archivedToolsDir'>, state: OwnToolsState, toolId: string): string | undefined {
  const name = toolName(toolId);
  if (name === undefined) return undefined;
  const broken = state.broken.find((b) => b.name === name || b.id === toolId);
  if (broken !== undefined) return `the tool is broken: ${broken.reason}`;
  const isFolder = (dir: string) => {
    try {
      return existsSync(dir) && lstatSync(dir).isDirectory();
    } catch {
      return false;
    }
  };
  if (isFolder(join(paths.toolsDir, name))) {
    return 'the tool was added after the harness started. It loads at the next start of the harness.';
  }
  if (isFolder(join(paths.archivedToolsDir, name))) {
    return 'the tool is archived. Restore it in the Tools section of the Settings page.';
  }
  return undefined;
}
