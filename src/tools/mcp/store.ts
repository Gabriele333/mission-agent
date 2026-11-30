import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import type { Paths } from '../../paths.js';
import { connectionText, isConnectionName, MAX_FILE_BYTES, parseConnection, type McpConnection } from './format.js';

/**
 * The files of `library/mcp-servers/` (§A.5). The harness and the Settings page read and write them here
 * only. A file is written to a temporary name and then renamed, so it is never half written.
 */

export type StoredConnection =
  | { ok: true; name: string; connection: McpConnection }
  | { ok: false; name: string; problem: string };

type McpPaths = Pick<Paths, 'mcpServersDir' | 'mcpServerFile'>;

/** The names of the connection files, sorted. A file whose name is not a connection name is listed as a problem. */
export function connectionFileNames(paths: McpPaths): string[] {
  if (!existsSync(paths.mcpServersDir)) return [];
  return readdirSync(paths.mcpServersDir)
    .filter((f) => f.endsWith('.json') && !f.startsWith('.'))
    .map((f) => f.slice(0, -'.json'.length))
    .sort();
}

/** Reads one connection file. */
export function readConnection(paths: McpPaths, name: string): StoredConnection {
  if (!isConnectionName(name)) return { ok: false, name, problem: `The file ${name}.json does not have the name of a connection: lowercase letters, digits and underscores.` };
  const file = paths.mcpServerFile(name);
  let st;
  try {
    st = lstatSync(file);
  } catch {
    return { ok: false, name, problem: `There is no file library/mcp-servers/${name}.json.` };
  }
  if (!st.isFile()) return { ok: false, name, problem: `library/mcp-servers/${name}.json is not a regular file.` };
  if (st.size > MAX_FILE_BYTES) return { ok: false, name, problem: `library/mcp-servers/${name}.json is larger than ${MAX_FILE_BYTES / (1024 * 1024)} MB.` };
  let text: string;
  try {
    text = readFileSync(file, 'utf8');
  } catch (err) {
    return { ok: false, name, problem: `library/mcp-servers/${name}.json cannot be read: ${err instanceof Error ? err.message : String(err)}` };
  }
  const parsed = parseConnection(text, name);
  if (!parsed.ok) return { ok: false, name, problem: `library/mcp-servers/${name}.json is not valid: ${parsed.problems.join(' ')}` };
  return { ok: true, name, connection: parsed.value };
}

/** Every connection file, valid or not, in the order of their names. */
export function readConnections(paths: McpPaths): StoredConnection[] {
  let names: string[];
  try {
    names = connectionFileNames(paths);
  } catch (err) {
    return [{ ok: false, name: 'mcp-servers', problem: `The folder library/mcp-servers/ cannot be read: ${err instanceof Error ? err.message : String(err)}` }];
  }
  return names.map((n) => readConnection(paths, n));
}

/** Writes one connection file. Creates `library/mcp-servers/` for the first connection. */
export function writeConnection(paths: McpPaths, c: McpConnection): void {
  mkdirSync(paths.mcpServersDir, { recursive: true });
  const file = paths.mcpServerFile(c.name);
  const tmp = `${file}.tmp-${process.pid}`;
  writeFileSync(tmp, connectionText(c), { mode: 0o600 });
  renameSync(tmp, file);
}

export function removeConnection(paths: McpPaths, name: string): void {
  rmSync(paths.mcpServerFile(name), { force: true });
}
