import type { ToolDefinition } from '../../types.js';
import { mcpToolName } from '../ids.js';
import { launcherArgs } from './client.js';
import { actionIdsFor, credentialIdFor, credentialIdsOf, mcpServerName, mcpToolId, secretNamesOf, type McpConnection } from './format.js';

/**
 * The tool of a connected MCP server in the catalog (§A.5): the id `tool:mcp_<name>`, one
 * operation for each usable tool of the stored list, with its action id and the user's mark, and
 * the credentials of its variables or headers. The harness imports no code for it.
 */

export interface McpDefinitionOptions {
  /** The folder where a command server starts: the user's home folder. */
  home: () => string;
  /** Why an address may not be used in a run now, such as the harness's own port. */
  refuseUrl?: (url: string) => string | undefined;
}

/** Why a run cannot use the connection now, or undefined. */
export function blockedReason(c: McpConnection): string | undefined {
  if (!c.enabled) return `The MCP server ${c.name} is disabled. Enable it in Integrations, in the Settings page.`;
  if (c.tools === null) return `The tools of the MCP server ${c.name} were never read. Read them in Integrations, in the Settings page.`;
  if (operationsOf(c).length === 0) return `The MCP server ${c.name} has no tool that a mission can use. Read its tools again in Integrations, in the Settings page.`;
  return undefined;
}

/** The operations of a connection: the usable tools of the stored list. */
export function operationsOf(c: McpConnection) {
  const server = mcpServerName(c.name);
  const tools = c.tools ?? [];
  const actions = actionIdsFor(c.name, tools.map((t) => t.name));
  return tools.flatMap((t) => {
    const action = actions.get(t.name);
    return action === undefined ? [] : [{ name: t.name, sdkToolName: mcpToolName(server, t.name), action, effect: t.effect }];
  });
}

export function mcpToolDefinition(c: McpConnection, options: McpDefinitionOptions): ToolDefinition {
  const blocked = blockedReason(c);
  const server = mcpServerName(c.name);
  const names = secretNamesOf(c);
  return {
    id: mcpToolId(c.name),
    operations: operationsOf(c).map((o) => ({ sdkToolName: o.sdkToolName, action: o.action, effect: o.effect })),
    credentials: credentialIdsOf(c),
    ...(blocked !== undefined ? { blocked } : {}),
    provide(ctx) {
      if (blocked !== undefined) throw new Error(blocked);
      const values: Record<string, string> = {};
      for (const n of names) {
        const v = ctx.credentials[credentialIdFor(c.name, n)];
        if (v === undefined) throw new Error(`the credential ${credentialIdFor(c.name, n)} has no value`);
        values[n] = v;
      }
      if (c.transport === 'command') {
        return {
          processMcpServers: {
            [server]: {
              type: 'stdio',
              command: process.execPath,
              args: launcherArgs({ command: c.command as string, args: c.args ?? [] }, names, options.home()),
              // The values go to Claude Code on its standard input, with setMcpServers (§A.5).
              env: values,
              alwaysLoad: true,
            },
          },
        };
      }
      const refused = options.refuseUrl?.(c.url as string);
      if (refused !== undefined) throw new Error(refused);
      return { processMcpServers: { [server]: { type: 'http', url: c.url as string, headers: values, alwaysLoad: true } } };
    },
  };
}
