import { spawn } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, resolve, sep } from 'node:path';
import YAML from 'yaml';
import type { Harness } from '../harness/index.js';
import { CODE_ONLY_SYSTEM_IDS, displayName } from '../manifest/ids.js';
import type { Paths } from '../paths.js';
import { programVersion } from '../program.js';
import type { RouteHandler, RouteRequest, RouteResponse } from '../server/index.js';
import { serviceStatus, type ServiceOptions } from '../service/index.js';
import { checkToolFolder, isToolName, toolFolderNames, toolName, type ToolDeclaration } from '../tools/own/index.js';
import { fingerprintOf, MAX_TOOL_BYTES, MAX_TOOL_FILES, MAX_TOOL_PATH_CHARS, readToolFolder } from '../tools/own/folder.js';
import { bodyObject, errorText, fail } from './http.js';
import { sendBuiltShare } from './share-file.js';
import type { PageRoute } from './setup-routes.js';
import { buildToolFile, installTool, MAX_TOOL_SHARE_FILE_BYTES, previewFolder, readToolFile, type IdCheck } from './tool-file.js';

/**
 * The routes of the Tools section of the Settings page (chapter 5.4). The user acts in person,
 * behind the token of the local server. Every change to the folder of an own tool waits for the
 * next start of the harness (chapter 7.6). A change of the missions that list a tool goes through
 * the registry, as in the Missions section. Each change writes one row of the record of changes.
 */

export interface ToolRoutesOptions {
  /** How long a transfer may follow the download of its shared file. Default 30 minutes. */
  transferWindowMs?: number;
  now?: () => Date;
  /** Starts `launchctl` with these arguments in a session of its own, so it outlives this harness. */
  restart?: (args: string[]) => void;
}

/** The body of an import is the shared tool itself. */
export const TOOL_IMPORT_BODY_BYTES = MAX_TOOL_SHARE_FILE_BYTES;

export type ToolState = 'loaded' | 'broken' | 'archived' | 'restart';

/** The manifest files of `missions/`, valid or not, with the tools they list. */
export function manifestsOnDisk(paths: Paths): { id: string; name: string; tools: string[] }[] {
  const out: { id: string; name: string; tools: string[] }[] = [];
  if (!existsSync(paths.missionsDir)) return out;
  for (const dir of readdirSync(paths.missionsDir).sort()) {
    const file = paths.manifestFile(dir);
    try {
      if (!lstatSync(file).isFile()) continue;
      const data = YAML.parse(readFileSync(file, 'utf8'), { maxAliasCount: 100 }) as Record<string, unknown> | null;
      const tools = Array.isArray(data?.tools) ? (data.tools as unknown[]).filter((t): t is string => typeof t === 'string') : [];
      out.push({ id: dir, name: typeof data?.name === 'string' ? data.name : dir, tools });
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

/** Starts `launchctl` detached. Its output is not kept: the new harness writes its own log. */
function spawnLaunchctl(args: string[]): void {
  const child = spawn('/bin/launchctl', args, { detached: true, stdio: 'ignore' });
  child.on('error', () => undefined);
  child.unref();
}

export function toolRoutes(h: Harness, options: ToolRoutesOptions, service: Omit<ServiceOptions, 'root'>): PageRoute[] {
  const now = options.now ?? (() => new Date());
  const windowMs = options.transferWindowMs ?? 30 * 60_000;
  const restart = options.restart ?? spawnLaunchctl;
  const shared = new Map<string, number>();
  const paths = h.paths;
  const record = (action: string, target: string, summary: string) => h.recordChange({ source: 'settings', section: 'tools', action, target, summary });
  const serviceOptions = (): ServiceOptions => ({ ...service, root: paths.root });

  // ------------------------------------------------------------ what the harness has

  interface OwnEntry {
    name: string;
    id: string;
    state: ToolState;
    /** Why the tool is broken, or what waits for a restart. */
    reason: string | null;
    declaration: ToolDeclaration | null;
    folder: 'tools' | 'archive' | null;
  }

  /** Every own tool that the harness knows of: loaded, broken, in `tools/` or archived. */
  function ownEntries(): OwnEntry[] {
    const state = h.ownTools();
    const out = new Map<string, OwnEntry>();
    const inTools = new Set(safeNames(paths.toolsDir));
    for (const t of state.loaded) {
      let s: ToolState = 'loaded';
      let reason: string | null = null;
      if (!inTools.has(t.name)) {
        s = 'restart';
        reason = existsSync(join(paths.archivedToolsDir, t.name))
          ? 'It was archived. It stays loaded until the harness restarts.'
          : 'It was removed. It stays loaded until the harness restarts.';
      } else if (currentFingerprint(paths.toolDir(t.name)) !== t.fingerprint) {
        s = 'restart';
        reason = 'Its files changed after the start. The harness still uses the files it loaded.';
      }
      const folder = inTools.has(t.name) ? 'tools' : existsSync(join(paths.archivedToolsDir, t.name)) ? 'archive' : null;
      out.set(t.name, { name: t.name, id: t.id, state: s, reason, declaration: t.declaration, folder });
    }
    for (const b of state.broken) {
      if (out.has(b.name)) continue;
      // A broken tool that the user archived or removed since the start is listed as it is now.
      if (!inTools.has(b.name)) continue;
      const check = inTools.has(b.name) && isToolName(b.name) ? checkToolFolder(paths.toolDir(b.name), b.name) : undefined;
      const changed = check !== undefined && check.ok && check.fingerprint !== b.fingerprint;
      out.set(b.name, {
        name: b.name,
        id: b.id ?? `tool:${b.name}`,
        state: changed ? 'restart' : 'broken',
        reason: changed ? `Its files changed after the start, when it was refused: ${b.reason}` : b.reason,
        declaration: check?.ok === true ? check.declaration : null,
        folder: inTools.has(b.name) ? 'tools' : null,
      });
    }
    for (const name of inTools) {
      if (out.has(name)) continue;
      const check = isToolName(name) ? checkToolFolder(paths.toolDir(name), name) : undefined;
      out.set(name, {
        name,
        id: check?.ok === true ? check.declaration.id : `tool:${name}`,
        state: 'restart',
        reason: check === undefined ? 'The folder name is not the name of a tool.' : check.ok ? 'It was added after the start. It loads at the next start.' : `It was added after the start, and will be refused: ${check.reason}`,
        declaration: check?.ok === true ? check.declaration : null,
        folder: 'tools',
      });
    }
    for (const name of safeNames(paths.archivedToolsDir)) {
      if (out.has(name) || !isToolName(name)) continue;
      const check = checkToolFolder(join(paths.archivedToolsDir, name), name);
      out.set(name, { name, id: `tool:${name}`, state: 'archived', reason: null, declaration: check.ok ? check.declaration : null, folder: 'archive' });
    }
    return [...out.values()].sort((a, b) => (a.name < b.name ? -1 : 1));
  }

  function safeNames(dir: string): string[] {
    try {
      return toolFolderNames(dir);
    } catch {
      return [];
    }
  }

  function currentFingerprint(dir: string): string | undefined {
    const read = readToolFolder(dir);
    return read.ok ? fingerprintOf(dir, read.files) : undefined;
  }

  /** Every id that this agent has in any state. A new tool cannot take one. */
  const idCheck: IdCheck = (id, name) => {
    if (h.builtinToolIds().includes(id)) return `${id} is a tool that comes with the harness. Choose another id.`;
    const own = ownEntries().find((e) => e.id === id || e.name === name);
    if (own !== undefined) {
      const where = own.state === 'archived' ? 'is archived here' : own.state === 'broken' ? 'is here, and is broken' : 'is here already';
      return `The tool ${id} ${where}. Nothing was copied. Remove it first to add it again.`;
    }
    if (existsSync(paths.toolDir(name)) || existsSync(join(paths.archivedToolsDir, name))) return `The folder of ${name} exists already. Nothing was copied.`;
    return undefined;
  };

  function missionsUsing(id: string) {
    const valid = new Map(h.registry.list().map((m) => [m.id, m]));
    return manifestsOnDisk(paths)
      .filter((m) => m.tools.includes(id))
      .map((m) => {
        const v = valid.get(m.id);
        return { id: m.id, name: v === undefined ? m.name : displayName(v), loaded: v !== undefined };
      });
  }

  async function credentialsOf(ids: readonly string[]) {
    const out: { id: string; present: boolean }[] = [];
    for (const id of ids) out.push({ id, present: await h.secrets.has(id).catch(() => false) });
    return out;
  }

  async function row(kind: 'builtin' | 'own', id: string, entry?: OwnEntry) {
    const def = h.catalogs.tools.get(id);
    const ops =
      entry?.declaration !== null && entry?.declaration !== undefined
        ? entry.declaration.operations.map((o) => ({ name: o.name, action: o.action, effect: o.effect }))
        : (def?.operations ?? []).map((o) => ({ name: o.sdkToolName, action: o.action, effect: o.effect }));
    const creds = entry?.declaration?.credentials ?? def?.credentials ?? [];
    return {
      kind,
      id,
      name: entry?.name ?? toolName(id) ?? id,
      description: entry?.declaration?.description ?? null,
      state: entry?.state ?? 'loaded',
      reason: entry?.reason ?? null,
      operations: ops,
      credentials: await credentialsOf(creds),
      reservedFor: h.catalogs.tools.toolReservedFor(id) ?? null,
      missions: missionsUsing(id),
    };
  }

  async function allRows() {
    const rows = [];
    for (const id of h.builtinToolIds()) rows.push(await row('builtin', id));
    for (const e of ownEntries()) rows.push(await row('own', e.id, e));
    return rows;
  }

  async function restartInfo() {
    let service = false;
    try {
      service = (await serviceStatus(serviceOptions())).pid === process.pid;
    } catch {
      service = false;
    }
    const running = [...new Set([...h.missions.running(), ...h.dispatcher.busy()])];
    return {
      service,
      running: running.map((id) => {
        const m = h.registry.get(id);
        return m === undefined ? id : displayName(m);
      }),
      approvals: h.approvals.pending().length,
      command: `mission-agent start --root ${paths.root}`,
      startedAt: h.ownTools().loadedAt ?? null,
    };
  }

  function ownOf(req: RouteRequest, res: RouteResponse): OwnEntry | undefined {
    const name = req.params.name ?? '';
    if (h.builtinToolIds().includes(`tool:${name}`)) {
      fail(res, 409, `tool:${name} comes with the harness. It cannot be removed, archived, shared or transferred.`);
      return undefined;
    }
    const e = isToolName(name) ? ownEntries().find((x) => x.name === name) : undefined;
    if (e === undefined) fail(res, 404, `There is no own tool named ${name}.`);
    return e;
  }

  // ------------------------------------------------------------ reading

  const getList: RouteHandler = async (_req, res) => {
    res.json({
      tools: await allRows(),
      restart: await restartInfo(),
      limits: { files: MAX_TOOL_FILES, bytes: MAX_TOOL_BYTES, pathChars: MAX_TOOL_PATH_CHARS, fileBytes: MAX_TOOL_SHARE_FILE_BYTES },
    });
  };

  const getOne: RouteHandler = async (req, res) => {
    const name = req.params.name ?? '';
    const id = `tool:${name}`;
    const builtin = h.builtinToolIds().includes(id);
    const entry = builtin ? undefined : ownEntries().find((e) => e.name === name);
    if (!builtin && entry === undefined) return fail(res, 404, `There is no tool named ${name}.`);
    const using = new Set(missionsUsing(id).map((m) => m.id));
    const reserved = h.catalogs.tools.toolReservedFor(id);
    const missions = h.registry.list().map((m) => {
      const editable = !CODE_ONLY_SYSTEM_IDS.includes(m.id) && h.registry.textOf(m.id) !== undefined;
      const allowed = reserved === undefined || reserved.includes(m.id);
      return { id: m.id, name: displayName(m), lists: using.has(m.id), editable: editable && allowed, why: !editable ? 'Its manifest is part of the program.' : !allowed ? 'The tool is reserved for another mission.' : null };
    });
    res.json({
      tool: await row(builtin ? 'builtin' : 'own', id, entry),
      declarationText: entry?.folder === 'tools' ? readText(join(paths.toolDir(name), 'tool.json')) : entry?.folder === 'archive' ? readText(join(paths.archivedToolsDir, name, 'tool.json')) : null,
      files: entry?.folder === null || entry === undefined ? [] : listFiles(entry),
      missions,
      restart: await restartInfo(),
    });
  };

  function readText(file: string): string | null {
    try {
      return lstatSync(file).isFile() && lstatSync(file).size <= 64 * 1024 ? readFileSync(file, 'utf8') : null;
    } catch {
      return null;
    }
  }

  function listFiles(e: OwnEntry) {
    const dir = e.folder === 'archive' ? join(paths.archivedToolsDir, e.name) : paths.toolDir(e.name);
    const read = readToolFolder(dir);
    return read.files;
  }

  // ------------------------------------------------------------ add from a folder or a file

  /** The path that the user typed, made absolute. A folder inside the agent's root folder is refused. */
  function folderOf(input: unknown): { dir: string } | { error: string } {
    if (typeof input !== 'string' || input.trim() === '') return { error: 'Type the path of a folder on this computer.' };
    let p = input.trim();
    if (p === '~' || p.startsWith('~/')) p = join(homedir(), p.slice(1));
    if (!isAbsolute(p)) return { error: 'Type the whole path of the folder, starting with / or ~/.' };
    const dir = resolve(p);
    const root = resolve(paths.root);
    if (dir === root || dir.startsWith(root + sep)) return { error: "Choose a folder outside the agent's root folder." };
    return { dir };
  }

  const postFolderPreview: RouteHandler = (req, res) => {
    const where = folderOf(bodyObject(req.body)?.path);
    if ('error' in where) return fail(res, 400, where.error);
    res.json({ ok: true, preview: previewFolder(where.dir, idCheck) });
  };

  const postFolderAdd: RouteHandler = (req, res) => {
    const body = bodyObject(req.body);
    const where = folderOf(body?.path);
    if ('error' in where) return fail(res, 400, where.error);
    const preview = previewFolder(where.dir, idCheck);
    if (preview.problems.length > 0 || preview.name === null || preview.id === null || preview.fingerprint === null) {
      return fail(res, 400, 'The tool cannot be added.', { problems: preview.problems });
    }
    if (body?.id !== preview.id) return fail(res, 400, `Type the id of the tool, ${preview.id}, to add it.`);
    if (body?.fingerprint !== preview.fingerprint) return fail(res, 409, 'The files of the folder changed after the preview. Look at the preview again, then add the tool.');
    const done = installTool(paths, preview.name, { dir: where.dir }, preview.fingerprint);
    if (!done.ok) return fail(res, 400, done.error);
    record('add-from-folder', preview.id, `Added the own tool ${preview.id} from a folder, with ${done.value.files} file(s). It loads at the next start.`);
    res.json({ ok: true, id: preview.id, name: preview.name, restart: true });
  };

  const postImportPreview: RouteHandler = (req, res) => {
    const read = readToolFile(req.body, idCheck);
    if (!read.ok) return fail(res, 400, read.error);
    res.json({ ok: true, preview: read.value.preview });
  };

  const postImport: RouteHandler = (req, res) => {
    const read = readToolFile(req.body, idCheck);
    if (!read.ok) return fail(res, 400, read.error);
    const { preview, files } = read.value;
    if (preview.problems.length > 0 || preview.name === null || preview.id === null || preview.fingerprint === null) {
      return fail(res, 400, 'The tool cannot be added.', { problems: preview.problems });
    }
    if (req.query.get('id') !== preview.id) return fail(res, 400, `Type the id of the tool, ${preview.id}, to add it.`);
    const done = installTool(paths, preview.name, { files }, preview.fingerprint);
    if (!done.ok) return fail(res, 400, done.error);
    record('add-from-file', preview.id, `Added the own tool ${preview.id} from a shared file, with ${done.value.files} file(s). It loads at the next start.`);
    res.json({ ok: true, id: preview.id, name: preview.name, restart: true });
  };

  // ------------------------------------------------------------ manage

  const postMissions: RouteHandler = async (req, res) => {
    const name = req.params.name ?? '';
    const id = `tool:${name}`;
    const builtin = h.builtinToolIds().includes(id);
    if (!builtin && !ownEntries().some((e) => e.name === name && e.state !== 'archived')) return fail(res, 404, `There is no tool named ${name} that missions can list.`);
    const list = bodyObject(req.body)?.missions;
    if (!Array.isArray(list) || !list.every((x) => typeof x === 'string')) return fail(res, 400, 'The body must be {"missions": ["<mission id>", ...]}.');
    const wanted = new Set(list as string[]);
    const changes: string[] = [];
    const problems: string[] = [];
    for (const m of h.registry.list()) {
      const has = m.tools.includes(id);
      const want = wanted.has(m.id);
      if (has === want) continue;
      if (CODE_ONLY_SYSTEM_IDS.includes(m.id) || h.registry.textOf(m.id) === undefined) {
        problems.push(`${displayName(m)}: its manifest is part of the program.`);
        continue;
      }
      try {
        const next = h.registry.edit(m.id, { tools: want ? [...m.tools, id] : m.tools.filter((t) => t !== id) }, { systemFile: true });
        changes.push(`${want ? 'added to' : 'removed from'} ${displayName(next)}`);
        h.recordChange({ source: 'settings', section: 'tools', action: want ? 'assign' : 'unassign', target: m.id, summary: `${want ? 'Added' : 'Removed'} ${id} ${want ? 'to' : 'from'} the tools of ${displayName(next)}. Now version ${next.version}.` });
      } catch (err) {
        const detail = (err as { problems?: string[] }).problems;
        problems.push(`${displayName(m)}: ${detail !== undefined ? detail.join(' ') : errorText(err)}`);
      }
    }
    for (const want of wanted) if (!h.registry.get(want)) problems.push(`${want}: there is no mission with this id that is loaded.`);
    if (changes.length > 0) await h.missions.changed().catch(() => undefined);
    if (problems.length > 0) return fail(res, 400, changes.length > 0 ? 'Some missions were changed, and some were not.' : 'No mission was changed.', { problems, changes });
    res.json({ ok: true, changes });
  };

  const postArchive: RouteHandler = (req, res) => {
    const e = ownOf(req, res);
    if (e === undefined) return;
    if (e.folder !== 'tools') return fail(res, 409, `The tool ${e.id} is archived already.`);
    const using = missionsUsing(e.id);
    if (bodyObject(req.body)?.confirm !== true) {
      return fail(res, 409, 'Confirm the archive first.', { needsConfirm: true, missions: using });
    }
    mkdirSync(paths.archivedToolsDir, { recursive: true });
    const target = join(paths.archivedToolsDir, e.name);
    if (existsSync(target)) return fail(res, 409, `archive/tools/${e.name} exists already. Remove it by hand first.`);
    renameSync(paths.toolDir(e.name), target);
    record('archive', e.id, `Archived the own tool ${e.id}. ${using.length} mission(s) list it and stop loading after the next start.`);
    res.json({ ok: true, restart: true, missions: using });
  };

  const postRestore: RouteHandler = (req, res) => {
    const e = ownOf(req, res);
    if (e === undefined) return;
    if (e.folder !== 'archive') return fail(res, 409, `The tool ${e.id} is not archived.`);
    if (existsSync(paths.toolDir(e.name))) return fail(res, 409, `tools/${e.name} exists already. Nothing was restored.`);
    mkdirSync(paths.toolsDir, { recursive: true });
    renameSync(join(paths.archivedToolsDir, e.name), paths.toolDir(e.name));
    record('restore', e.id, `Restored the own tool ${e.id} from the archive. It loads at the next start.`);
    res.json({ ok: true, restart: true });
  };

  /** Removes the tool from every manifest that lists it. Returns what was done and what failed. */
  async function unlist(id: string): Promise<{ done: string[]; problems: string[] }> {
    const done: string[] = [];
    const problems: string[] = [];
    for (const m of missionsUsing(id)) {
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
          removeToolFromFile(paths.manifestFile(m.id), id);
        }
        done.push(m.name);
        h.recordChange({ source: 'settings', section: 'tools', action: 'unassign', target: m.id, summary: `Removed ${id} from the tools of ${m.name}.` });
      } catch (err) {
        problems.push(`${m.name}: ${errorText(err)}`);
      }
    }
    h.registry.reload();
    if (done.length > 0) await h.missions.changed().catch(() => undefined);
    return { done, problems };
  }

  /** Removes the folder of an own tool, after the missions that list it, when the user chose that. */
  async function removeTool(e: OwnEntry, alsoFromMissions: boolean, res: RouteResponse): Promise<{ unlisted: string[] } | undefined> {
    const using = missionsUsing(e.id);
    if (using.length > 0 && !alsoFromMissions) {
      fail(res, 409, `The tool ${e.id} is listed by ${using.map((m) => m.name).join(', ')}. Choose "also remove it from these missions", or change those missions first.`, { missions: using });
      return undefined;
    }
    let unlisted: string[] = [];
    if (using.length > 0) {
      const r = await unlist(e.id);
      if (r.problems.length > 0) {
        fail(res, 409, 'The tool was not removed, because a mission could not be changed.', { problems: r.problems });
        return undefined;
      }
      unlisted = r.done;
    }
    const dir = e.folder === 'archive' ? join(paths.archivedToolsDir, e.name) : paths.toolDir(e.name);
    rmSync(dir, { recursive: true, force: true });
    return { unlisted };
  }

  const postRemove: RouteHandler = async (req, res) => {
    const e = ownOf(req, res);
    if (e === undefined) return;
    const body = bodyObject(req.body);
    if (body?.id !== e.id) return fail(res, 400, `Type the id of the tool, ${e.id}, to remove it.`);
    if (e.folder === null) return fail(res, 409, `The folder of ${e.id} is gone already. It stays loaded until the next start.`);
    const done = await removeTool(e, body?.alsoFromMissions === true, res);
    if (done === undefined) return;
    shared.delete(e.name);
    record('remove', e.id, `Removed the own tool ${e.id}.${done.unlisted.length > 0 ? ` Removed it from ${done.unlisted.join(', ')} first.` : ''} Its credentials stay in the Keychain.`);
    res.json({ ok: true, restart: true, unlisted: done.unlisted });
  };

  const postShare: RouteHandler = (req, res) => {
    const e = ownOf(req, res);
    if (e === undefined) return;
    if (e.folder === null || e.declaration === null) return fail(res, 409, `The tool ${e.id} has no valid folder to share.`);
    const dir = e.folder === 'archive' ? join(paths.archivedToolsDir, e.name) : paths.toolDir(e.name);
    const built = buildToolFile(dir, e.declaration, programVersion() ?? 'unknown', now());
    if (!built.ok) return fail(res, 400, built.error);
    const transfer = bodyObject(req.body)?.transfer === true;
    if (transfer) shared.set(e.name, now().getTime());
    record(transfer ? 'transfer-download' : 'share', e.id, `Wrote the shared file of ${e.id}: ${built.value.files.length} file(s).`);
    sendBuiltShare(res.raw, built.value, 'Tool');
  };

  const postTransfer: RouteHandler = async (req, res) => {
    const e = ownOf(req, res);
    if (e === undefined) return;
    const body = bodyObject(req.body);
    const at = shared.get(e.name);
    if (at === undefined || now().getTime() - at > windowMs) {
      return fail(res, 409, 'Do step 1 first: download the file for the transfer. A transfer removes the tool only after that download, in the last 30 minutes.');
    }
    if (body?.saved !== true) return fail(res, 400, 'Confirm that the shared file is saved.');
    if (body?.id !== e.id) return fail(res, 400, `Type the id of the tool, ${e.id}, to remove it here.`);
    if (e.folder === null) return fail(res, 409, `The folder of ${e.id} is gone already.`);
    const done = await removeTool(e, body?.alsoFromMissions === true, res);
    if (done === undefined) return;
    shared.delete(e.name);
    record('transfer', e.id, `Transferred the own tool ${e.id}: its file was downloaded, and the tool is removed here.`);
    res.json({ ok: true, restart: true, unlisted: done.unlisted });
  };

  // ------------------------------------------------------------ restart

  const postRestart: RouteHandler = async (req, res) => {
    const info = await restartInfo();
    if (!info.service) {
      return fail(res, 409, `The agent does not run as the service, so the page cannot restart it. Stop it with Ctrl+C in its terminal, then start it again with: ${info.command}`);
    }
    if (info.running.length > 0) {
      return fail(res, 409, `A run is in progress for ${info.running.join(', ')}. Wait until it ends, or stop it in Missions, then restart.`, { running: info.running });
    }
    if (info.approvals > 0 && bodyObject(req.body)?.cancelApprovals !== true) {
      return fail(res, 409, `${info.approvals} approval(s) wait for an answer. A restart cancels them. Confirm to restart anyway.`, { needsConfirm: true, approvals: info.approvals });
    }
    const uid = service.uid ?? process.getuid?.();
    const st = await serviceStatus(serviceOptions());
    record('restart', 'harness', 'Restarted the agent from the Settings page, so that the changes to own tools take effect.');
    res.json({ ok: true, label: st.label });
    // The answer goes out first. launchd then stops this harness, as a stop of the service does.
    setTimeout(() => restart(['kickstart', '-k', `gui/${uid}/${st.label}`]), 200).unref();
  };

  // Paths without a tool name come first, so "folder" and "import" are never read as a name.
  return [
    { method: 'GET', path: '/api/settings/tools', handler: getList },
    { method: 'POST', path: '/api/settings/tools/folder/preview', handler: postFolderPreview },
    { method: 'POST', path: '/api/settings/tools/folder/add', handler: postFolderAdd },
    { method: 'POST', path: '/api/settings/tools/import/preview', handler: postImportPreview, maxBodyBytes: TOOL_IMPORT_BODY_BYTES },
    { method: 'POST', path: '/api/settings/tools/import', handler: postImport, maxBodyBytes: TOOL_IMPORT_BODY_BYTES },
    { method: 'POST', path: '/api/settings/restart', handler: postRestart },
    { method: 'GET', path: '/api/settings/tools/:name', handler: getOne },
    { method: 'POST', path: '/api/settings/tools/:name/missions', handler: postMissions },
    { method: 'POST', path: '/api/settings/tools/:name/archive', handler: postArchive },
    { method: 'POST', path: '/api/settings/tools/:name/restore', handler: postRestore },
    { method: 'POST', path: '/api/settings/tools/:name/remove', handler: postRemove },
    { method: 'POST', path: '/api/settings/tools/:name/share', handler: postShare },
    { method: 'POST', path: '/api/settings/tools/:name/transfer', handler: postTransfer },
  ];
}
