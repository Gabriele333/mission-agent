import { existsSync, lstatSync, mkdirSync, readdirSync, renameSync, rmdirSync } from 'node:fs';
import { join } from 'node:path';
import type { Paths } from '../paths.js';

/**
 * The move of version 0.2.10 (§E.2.3): the own tools go from `tools/` to `library/tools/`, and the
 * connected MCP servers from `mcp-servers/` to `library/mcp-servers/`. The harness runs it at its
 * start, before it loads the own tools and reads the connections. When the new folder does not
 * exist, the old folder is renamed. When both exist, each entry whose name is free in the new
 * folder moves, and an entry whose name is taken stays where it is. Nothing is overwritten and
 * nothing is deleted. An old folder is removed only when it is empty.
 */

export interface LibraryClash {
  /** `tools` or `mcp-servers`, the old folder. */
  folder: 'tools' | 'mcp-servers';
  /** The name of the entry that stays in the old folder. */
  name: string;
  message: string;
}

export interface LibraryMove {
  /** One line for each thing that moved, for the log. */
  moved: string[];
  /** The entries that could not move, because the new folder has one with the same name, or the move failed. */
  clashes: LibraryClash[];
}

function isFolder(path: string): boolean {
  try {
    return lstatSync(path).isDirectory();
  } catch {
    return false;
  }
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export function moveToLibrary(paths: Pick<Paths, 'libraryDir' | 'toolsDir' | 'legacyToolsDir' | 'mcpServersDir' | 'legacyMcpServersDir'>): LibraryMove {
  const out: LibraryMove = { moved: [], clashes: [] };
  const pairs: [LibraryClash['folder'], string, string][] = [
    ['tools', paths.legacyToolsDir, paths.toolsDir],
    ['mcp-servers', paths.legacyMcpServersDir, paths.mcpServersDir],
  ];
  for (const [folder, from, to] of pairs) {
    if (!existsSync(from) && !isLink(from)) continue;
    if (!isFolder(from)) {
      out.clashes.push({ folder, name: '', message: `${folder} in the root folder is not a folder, so the harness does not move it to library/${folder}/. Move or remove it by hand.` });
      continue;
    }
    try {
      mkdirSync(paths.libraryDir, { recursive: true });
    } catch (err) {
      out.clashes.push({ folder, name: '', message: `The folder library/ could not be made, so ${folder}/ stays where it is: ${errorText(err)}` });
      continue;
    }
    if (!existsSync(to) && !isLink(to)) {
      try {
        renameSync(from, to);
        out.moved.push(`Moved ${folder}/ to library/${folder}/.`);
      } catch (err) {
        out.clashes.push({ folder, name: '', message: `${folder}/ could not move to library/${folder}/: ${errorText(err)}` });
      }
      continue;
    }
    if (!isFolder(to)) {
      out.clashes.push({ folder, name: '', message: `library/${folder} is not a folder, so ${folder}/ stays where it is. Move or remove library/${folder} by hand.` });
      continue;
    }
    for (const name of readdirSync(from).sort()) {
      const target = join(to, name);
      if (existsSync(target) || isLink(target)) {
        // A file that macOS writes in a folder is no clash for the user.
        if (name.startsWith('.')) continue;
        out.clashes.push({
          folder,
          name,
          message:
            `${folder}/${name} stays where it is, because library/${folder}/${name} exists already. The harness uses the one in library/${folder}/. ` +
            `Compare the two, then remove or rename ${folder}/${name}.`,
        });
        continue;
      }
      try {
        renameSync(join(from, name), target);
        out.moved.push(`Moved ${folder}/${name} to library/${folder}/${name}.`);
      } catch (err) {
        out.clashes.push({ folder, name, message: `${folder}/${name} could not move to library/${folder}/: ${errorText(err)}` });
      }
    }
    try {
      if (readdirSync(from).length === 0) {
        rmdirSync(from);
        out.moved.push(`Removed the empty folder ${folder}/.`);
      }
    } catch {
      // The folder stays. The next start tries again.
    }
  }
  return out;
}

function isLink(path: string): boolean {
  try {
    return lstatSync(path).isSymbolicLink();
  } catch {
    return false;
  }
}
