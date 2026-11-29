import type { ToolCatalog, ToolDefinition } from '../../types.js';
import { createToolCatalog } from '../catalog.js';
import { mcpToolDefinition, type McpDefinitionOptions } from './definition.js';
import { connectionNameOf, mcpToolId, type McpConnection } from './format.js';
import type { StoredConnection } from './store.js';

export * from './client.js';
export * from './definition.js';
export * from './format.js';
export * from './store.js';

/** A connection that is not in the catalog, with the reason. */
export interface BrokenConnection {
  name: string;
  reason: string;
}

/**
 * Adds each valid connection to the tools that the catalog already has (§A.5). A file that is
 * not valid, or whose id another tool has, becomes a broken connection and never stops the harness.
 */
export function catalogWithConnections(
  base: ToolDefinition[],
  stored: StoredConnection[],
  options: McpDefinitionOptions,
): { catalog: ToolCatalog; connections: McpConnection[]; broken: BrokenConnection[] } {
  const defs = [...base];
  let catalog = createToolCatalog(defs);
  const connections: McpConnection[] = [];
  const broken: BrokenConnection[] = [];
  for (const s of stored) {
    if (!s.ok) {
      broken.push({ name: s.name, reason: s.problem });
      continue;
    }
    const id = mcpToolId(s.name);
    if (defs.some((d) => d.id === id)) {
      broken.push({ name: s.name, reason: `Another tool already has the id ${id}. Remove that tool, or connect the server under another name.` });
      continue;
    }
    try {
      const def = mcpToolDefinition(s.connection, options);
      catalog = createToolCatalog([...defs, def]);
      defs.push(def);
      connections.push(s.connection);
    } catch (err) {
      broken.push({ name: s.name, reason: err instanceof Error ? err.message : String(err) });
    }
  }
  return { catalog, connections, broken };
}

/** Why a tool id of a connection is not in the catalog, or undefined when it is not one. */
export function connectionProblem(broken: readonly BrokenConnection[], toolId: string): string | undefined {
  const name = connectionNameOf(toolId);
  if (name === undefined) return undefined;
  const b = broken.find((x) => x.name === name);
  if (b !== undefined) return `the MCP server ${name} is broken: ${b.reason}`;
  return `no MCP server named ${name} is connected here. Connect it in Integrations, in the Settings page, and the mission loads.`;
}
