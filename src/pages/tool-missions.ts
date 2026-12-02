import { lstatSync, readdirSync, readFileSync, renameSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import YAML from 'yaml';
import type { Harness } from '../harness/index.js';
import { actionsOf, convertLegacy, setToolAccess, type OperationsOf } from '../manifest/access.js';
import { CODE_ONLY_SYSTEM_IDS, displayName } from '../manifest/ids.js';
import type { Paths } from '../paths.js';
import type { ToolOperation } from '../types.js';
import { errorText } from './http.js';
import { accessLocked, foldersFor, offeredTo, operationsFor, operationsOf, type AccessOperation, type FolderRow } from './tool-access.js';

/**
 * The missions that have a tool, for the pages of the Library (chapter 5.4, 5.5): the page of a tool
 * and the page of a connected MCP server. Both show and change the access of the missions in the
 * same way.
 */

/**
 * The manifest files of `missions/`, valid or not, with the tools they list. The id is the one in
 * the file, because a user mission's folder is named after the mission (§A.4). A file with no
 * readable id gets the name of its folder.
 */
export function manifestsOnDisk(paths: Paths): { id: string; name: string; tools: string[]; file: string }[] {
  const out: { id: string; name: string; tools: string[]; file: string }[] = [];
  if (!existsSync(paths.missionsDir)) return out;
  for (const dir of readdirSync(paths.missionsDir).sort()) {
    const file = join(paths.missionsDir, dir, 'manifest.yaml');
    try {
      if (!lstatSync(file).isFile()) continue;
      const data = YAML.parse(readFileSync(file, 'utf8'), { maxAliasCount: 100 }) as Record<string, unknown> | null;
      const tools = Array.isArray(data?.tools) ? (data.tools as unknown[]).flatMap((t) => toolEntryId(t) ?? []) : [];
      const id = typeof data?.id === 'string' ? data.id : dir;
      out.push({ id, name: typeof data?.name === 'string' ? data.name : dir, tools, file });
    } catch {
      continue;
    }
  }
  return out;
}

/** The tool id of an entry of `tools`: a plain id, or the mapping form `{use: <id>, ...settings}` (§A.4). */
export function toolEntryId(entry: unknown): string | undefined {
  if (typeof entry === 'string') return entry;
  if (entry !== null && typeof entry === 'object' && !Array.isArray(entry)) {
    const use = (entry as Record<string, unknown>).use;
    return typeof use === 'string' ? use : undefined;
  }
  return undefined;
}

/** The tool id of an item of the `tools` list of a YAML document, in either form. */
function itemToolId(item: unknown): string | undefined {
  if (YAML.isScalar(item)) return typeof item.value === 'string' ? item.value : undefined;
  if (YAML.isMap(item)) {
    const use = item.get('use');
    return typeof use === 'string' ? use : undefined;
  }
  return undefined;
}

/**
 * Removes one tool id from the `tools` list of a manifest file, keeping its comments. An entry in
 * the mapping form goes with its settings. For a manifest
 * that the registry cannot load. The gates of `actions` go too, except a gate of an action that a
 * tool that stays in the list also declares.
 */
export function removeToolFromFile(file: string, toolId: string, actions: readonly string[] = [], operationsOf: OperationsOf = () => undefined): boolean {
  const doc = YAML.parseDocument(readFileSync(file, 'utf8'));
  const tools = YAML.isMap(doc.contents) ? doc.contents.get('tools', true) : undefined;
  if (!YAML.isSeq(tools)) return false;
  const before = tools.items.length;
  tools.items = tools.items.filter((item) => itemToolId(item) !== toolId);
  if (tools.items.length === before) return false;
  const kept = tools.items.flatMap((item) => {
    const id = itemToolId(item);
    return id === undefined ? [] : [id];
  });
  const shared = new Set(kept.flatMap((t) => (operationsOf(t) ?? []).map((o) => o.action)));
  const drop = new Set(actions.filter((a) => !shared.has(a)));
  const gates = YAML.isMap(doc.contents) ? doc.contents.get('gates', true) : undefined;
  if (drop.size > 0 && YAML.isSeq(gates)) {
    gates.items = gates.items.filter((item) => {
      const target = YAML.isMap(item) ? item.get('for') : undefined;
      return !(typeof target === 'string' && drop.has(target));
    });
  }
  const tmp = `${file}.tmp-${process.pid}`;
  // writeFileSync then rename: the file is never half written.
  writeFileSync(tmp, doc.toString());
  renameSync(tmp, file);
  return true;
}

/** Removes the subscriptions of one account to these triggers from a manifest file that does not load. */
export function removeTriggersFromFile(file: string, account: string, triggerIds: readonly string[]): boolean {
  const doc = YAML.parseDocument(readFileSync(file, 'utf8'));
  const triggers = YAML.isMap(doc.contents) ? doc.contents.get('triggers', true) : undefined;
  if (!YAML.isSeq(triggers)) return false;
  const before = triggers.items.length;
  triggers.items = triggers.items.filter((item) => !(YAML.isMap(item) && triggerIds.includes(String(item.get('use'))) && item.get('account') === account));
  if (triggers.items.length === before) return false;
  const tmp = `${file}.tmp-${process.pid}`;
  writeFileSync(tmp, doc.toString());
  renameSync(tmp, file);
  return true;
}

/** The missions whose manifest file lists a tool, loaded or not. */
export function missionsListing(h: Harness, id: string): { id: string; name: string; loaded: boolean }[] {
  const valid = new Map(h.registry.list().map((m) => [m.id, m]));
  return manifestsOnDisk(h.paths)
    .filter((m) => m.tools.includes(id))
    .map((m) => {
      const v = valid.get(m.id);
      return { id: m.id, name: v === undefined ? m.name : displayName(v), loaded: v !== undefined };
    });
}

/**
 * The missions that have access to a tool: a loaded mission with at least one operation that is not
 * off, and a mission that lists the tool but does not load, because its access is not known. The
 * lists of the Library show these (chapter 5.4).
 */
export function missionsWithAccess(h: Harness, id: string): { id: string; name: string; loaded: boolean }[] {
  const ops = h.catalogs.tools.get(id)?.operations;
  return missionsListing(h, id).filter((m) => {
    const v = m.loaded ? h.registry.get(m.id) : undefined;
    if (v === undefined || ops === undefined) return true;
    return operationsFor(h, v, id, ops).some((o) => o.state !== 'off');
  });
}

/** One mission in the Access part of the page of a tool. */
export interface AccessRow {
  id: string;
  name: string;
  /** True when the manifest lists the tool. */
  listed: boolean;
  /** Why the page cannot change this row, or null. */
  locked: string | null;
  operations: AccessOperation[];
  /** The Folders block of a Drive tool (§A.6), or null for a tool that takes no folders. */
  folders: FolderRow[] | null;
}

/**
 * The Access part of the page of a tool or an MCP server (chapter 5.4, 5.5): one row for each loaded
 * mission that may be given the tool, with the state of each operation. A tool that is reserved for
 * some missions is offered only to them. `ready` is false when the catalog has no such tool now,
 * such as an own tool that waits for a restart or a disabled server: the rows are shown with
 * `fallback`, the operations that its file declares, and nothing can be changed.
 */
export function accessListing(h: Harness, id: string, fallback: readonly ToolOperation[] = []) {
  const catalogOps = h.catalogs.tools.get(id)?.operations;
  const ready = catalogOps !== undefined;
  const ops: readonly ToolOperation[] = catalogOps ?? fallback;
  const missions: AccessRow[] = h.registry
    .list()
    .filter((m) => offeredTo(h, m, id))
    .map((m) => ({
      id: m.id,
      name: displayName(m),
      listed: m.tools.includes(id),
      locked: accessLocked(h, m, id),
      operations: operationsFor(h, m, id, ops),
      folders: foldersFor(h, m, id),
    }));
  const notLoaded = missionsListing(h, id)
    .filter((m) => !m.loaded)
    .map((m) => ({ id: m.id, name: m.name }));
  return { ready, missions, notLoaded };
}

/**
 * Removes a tool from every manifest that lists it, with the gates of its operations, so that no
 * gate is left for a tool that is gone. A gate of an action that another listed tool also declares
 * stays. `fallback` gives the operations when the catalog does not have the tool now. Returns what
 * was done and what failed.
 */
export async function unlistTool(h: Harness, id: string, section: string, fallback: readonly ToolOperation[] = []): Promise<{ done: string[]; problems: string[] }> {
  const done: string[] = [];
  const problems: string[] = [];
  const catalog = operationsOf(h);
  const own = catalog(id) ?? fallback;
  const opsOf: OperationsOf = (t) => (t === id ? own : catalog(t));
  const allOff = actionsOf(own).map((action) => ({ action, state: 'off' as const }));
  const files = new Map(manifestsOnDisk(h.paths).map((m) => [m.id, m.file]));
  for (const m of missionsListing(h, id)) {
    const v = h.registry.get(m.id);
    try {
      if (v !== undefined) {
        if (CODE_ONLY_SYSTEM_IDS.includes(v.id)) {
          problems.push(`${m.name}: its manifest is part of the program.`);
          continue;
        }
        const next = setToolAccess(convertLegacy(v, opsOf).manifest, id, opsOf, allOff);
        h.registry.edit(v.id, { tools: next.tools, gates: next.gates }, { systemFile: true });
      } else {
        // A manifest that does not load is edited as a file. The registry reads it again.
        removeToolFromFile(files.get(m.id) ?? h.paths.manifestFile(m.id), id, actionsOf(own), catalog);
      }
      done.push(m.name);
      h.recordChange({ source: 'settings', section, action: 'unassign', target: m.id, summary: `Removed ${id} from the tools of ${m.name}, with the gates of its operations.` });
    } catch (err) {
      const detail = (err as { problems?: string[] }).problems;
      problems.push(`${m.name}: ${detail !== undefined ? detail.join(' ') : errorText(err)}`);
    }
  }
  h.registry.reload();
  if (done.length > 0) await h.missions.changed().catch(() => undefined);
  return { done, problems };
}
