import { lstatSync, readdirSync, readFileSync, renameSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import YAML from 'yaml';
import type { Harness } from '../harness/index.js';
import { CODE_ONLY_SYSTEM_IDS, displayName } from '../manifest/ids.js';
import type { Paths } from '../paths.js';
import { errorText } from './http.js';

/**
 * The missions that list a tool, for the Tools section (chapter 5.4) and the page of a connected
 * MCP server (chapter 5.5). Both choose the missions of a tool in the same way.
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
      const tools = Array.isArray(data?.tools) ? (data.tools as unknown[]).filter((t): t is string => typeof t === 'string') : [];
      const id = typeof data?.id === 'string' ? data.id : dir;
      out.push({ id, name: typeof data?.name === 'string' ? data.name : dir, tools, file });
    } catch {
      continue;
    }
  }
  return out;
}

/** Removes one tool id from the `tools` list of a manifest file, keeping its comments. For a manifest that the registry cannot load. */
export function removeToolFromFile(file: string, toolId: string): boolean {
  const doc = YAML.parseDocument(readFileSync(file, 'utf8'));
  const tools = YAML.isMap(doc.contents) ? doc.contents.get('tools', true) : undefined;
  if (!YAML.isSeq(tools)) return false;
  const before = tools.items.length;
  tools.items = tools.items.filter((item) => !(YAML.isScalar(item) && item.value === toolId));
  if (tools.items.length === before) return false;
  const tmp = `${file}.tmp-${process.pid}`;
  // writeFileSync then rename: the file is never half written.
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

/** The choice of missions for a tool, as the Tools section shows it (§5.4). */
export function missionChoices(h: Harness, id: string) {
  const using = new Set(missionsListing(h, id).map((m) => m.id));
  const reserved = h.catalogs.tools.toolReservedFor(id);
  return h.registry.list().map((m) => {
    const editable = !CODE_ONLY_SYSTEM_IDS.includes(m.id) && h.registry.textOf(m.id) !== undefined;
    const allowed = reserved === undefined || reserved.includes(m.id);
    return { id: m.id, name: displayName(m), lists: using.has(m.id), editable: editable && allowed, why: !editable ? 'Its manifest is part of the program.' : !allowed ? 'The tool is reserved for another mission.' : null };
  });
}

/** Removes a tool from every manifest that lists it. Returns what was done and what failed. */
export async function unlistTool(h: Harness, id: string, section: string): Promise<{ done: string[]; problems: string[] }> {
  const done: string[] = [];
  const problems: string[] = [];
  const files = new Map(manifestsOnDisk(h.paths).map((m) => [m.id, m.file]));
  for (const m of missionsListing(h, id)) {
    const v = h.registry.get(m.id);
    try {
      if (v !== undefined) {
        if (CODE_ONLY_SYSTEM_IDS.includes(v.id)) {
          problems.push(`${m.name}: its manifest is part of the program.`);
          continue;
        }
        h.registry.edit(v.id, { tools: v.tools.filter((t) => t !== id) }, { systemFile: true });
      } else {
        // A manifest that does not load is edited as a file. The registry reads it again.
        removeToolFromFile(files.get(m.id) ?? h.paths.manifestFile(m.id), id);
      }
      done.push(m.name);
      h.recordChange({ source: 'settings', section, action: 'unassign', target: m.id, summary: `Removed ${id} from the tools of ${m.name}.` });
    } catch (err) {
      problems.push(`${m.name}: ${errorText(err)}`);
    }
  }
  h.registry.reload();
  if (done.length > 0) await h.missions.changed().catch(() => undefined);
  return { done, problems };
}

