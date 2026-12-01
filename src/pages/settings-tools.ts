import { spawn } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, readFileSync, renameSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, resolve, sep } from 'node:path';
import type { Harness } from '../harness/index.js';
import { displayName } from '../manifest/ids.js';
import { programVersion } from '../program.js';
import type { RouteHandler, RouteRequest, RouteResponse } from '../server/index.js';
import { serviceStatus, type ServiceOptions } from '../service/index.js';
import { checkToolFolder, isToolName, toolFolderNames, toolName, type ToolDeclaration } from '../tools/own/index.js';
import { mcpToolId } from '../tools/mcp/index.js';
import { SERVICE_TOOLS, serviceToolOf } from '../integrations/google/index.js';
import { X_POSTS_TOOL } from '../integrations/x/index.js';
import { triggersView } from './dashboard-data.js';
import { brokenSummary, connectionSummary } from './settings-mcp.js';
import { accessListing, manifestsOnDisk, missionsListing, missionsWithAccess, removeToolFromFile, unlistTool } from './tool-missions.js';
import { AccessError, applyAccess, applyFolders, foldersFor, newChangingAllows, operationsFor, parseChanges, parseFolders } from './tool-access.js';

export { manifestsOnDisk, removeToolFromFile };
import { fingerprintOf, MAX_TOOL_BYTES, MAX_TOOL_FILES, MAX_TOOL_PATH_CHARS, readToolFolder } from '../tools/own/folder.js';
import { bodyObject, errorText, fail } from './http.js';
import { sendBuiltShare } from './share-file.js';
import type { PageRoute } from './setup-routes.js';
import { buildToolFile, installTool, MAX_TOOL_SHARE_FILE_BYTES, MAX_TOOL_SHARE_ZIP_BYTES, previewFolder, readToolFile, type IdCheck } from './tool-file.js';

/**
 * The routes of the tools in the Library group of the Settings page (chapter 5.4). The user acts in
 * person, behind the token of the local server. Every change to the folder of an own tool waits for
 * the next start of the harness (chapter 7.6). A change of the access of a mission to a tool goes
 * through the registry, as in the Missions section, and applies at once. Each change writes one row
 * of the record of changes.
 */

export interface ToolRoutesOptions {
  /** How long a transfer may follow the download of its shared file. Default 30 minutes. */
  transferWindowMs?: number;
  now?: () => Date;
  /** Starts `launchctl` with these arguments in a session of its own, so it outlives this harness. */
  restart?: (args: string[]) => void;
}

/** The body of an import is the shared tool itself: JSON of the older form, or the raw bytes of a zip file. */
export const TOOL_IMPORT_BODY_BYTES = MAX_TOOL_SHARE_FILE_BYTES;
export const TOOL_IMPORT_RAW_BODY = { types: ['application/zip'], maxBytes: MAX_TOOL_SHARE_ZIP_BYTES } as const;

export type ToolState = 'loaded' | 'broken' | 'archived' | 'restart';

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

  /** Every own tool that the harness knows of: loaded, broken, in `library/tools/` or archived. */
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

  const missionsUsing = (id: string) => missionsListing(h, id);

  /** The operations that the declaration of an own tool gives, for a tool that the catalog does not have now. */
  const declaredOps = (e: OwnEntry | undefined) => (e?.declaration?.operations ?? []).map((o) => ({ action: o.action, effect: o.effect }));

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
      // The missions with access to the tool, and every mission that lists it, for the archive and the deletion.
      missions: missionsWithAccess(h, id),
      listedBy: missionsUsing(id),
    };
  }

  async function allRows() {
    const rows = [];
    for (const id of h.builtinToolIds()) rows.push(await row('builtin', id));
    for (const e of ownEntries()) rows.push(await row('own', e.id, e));
    // A connected MCP server is a tool of its own kind. Its page is under MCP servers in the Library (§5.4, §5.5).
    const st = h.mcp.state();
    for (const c of st.connections) {
      const x = await connectionSummary(h, c);
      rows.push({
        kind: 'mcp' as const,
        id: x.id,
        name: c.name,
        description: null,
        state: x.state,
        reason: x.error ?? x.blocked,
        operations: x.operations,
        credentials: x.credentials.map((cr) => ({ id: cr.id, present: cr.present })),
        reservedFor: null,
        missions: x.missions,
        listedBy: x.listedBy,
        transport: x.transport,
      });
    }
    for (const b of st.broken) {
      const x = brokenSummary(h, b);
      rows.push({ kind: 'mcp' as const, id: x.id ?? b.name, name: b.name, description: null, state: 'broken', reason: x.error, operations: [], credentials: [], reservedFor: null, missions: x.missions, listedBy: x.listedBy, transport: null });
    }
    // The tools of the Google accounts (§A.6). Their page is the page of the account, in Integrations.
    for (const s of h.google.integration.manager.list()) {
      for (const svc of SERVICE_TOOLS) {
        if (!s.ok || (s.account.services[svc.service.id] ?? 'off') === 'off') continue;
        const id = svc.toolId(s.name);
        const def = h.catalogs.tools.get(id);
        const st2 = h.google.integration.manager.state(s.name);
        const ops = def !== undefined ? def.operations.map((o) => ({ name: o.sdkToolName, action: o.action, effect: o.effect })) : svc.operations(s.account.services[svc.service.id] ?? 'off').map((o) => ({ name: o.name, action: svc.action(s.name, o.name), effect: o.effect }));
        rows.push({
          kind: 'integration' as const,
          id,
          name: id.slice('tool:'.length),
          description: `${svc.service.title} of the Google account ${s.name}${s.account.address !== null ? `, ${s.account.address}` : ''}.`,
          state: def === undefined ? 'not_signed_in' : def.blocked !== undefined ? 'blocked' : 'loaded',
          reason: def === undefined ? st2.text : def.blocked ?? null,
          operations: ops,
          credentials: [],
          reservedFor: null,
          missions: missionsWithAccess(h, id),
          listedBy: missionsListing(h, id),
          link: `/settings/library/integrations/google/${s.name}`,
        });
      }
    }
    // The tools of the X accounts (§A.7). Their page is the page of the account, in Integrations.
    for (const s of h.x.integration.manager.list()) {
      if (!s.ok || s.account.level === 'off') continue;
      const id = X_POSTS_TOOL.toolId(s.name);
      const def = h.catalogs.tools.get(id);
      const st2 = h.x.integration.manager.state(s.name);
      const ops = def !== undefined ? def.operations.map((o) => ({ name: o.sdkToolName, action: o.action, effect: o.effect })) : X_POSTS_TOOL.operations(s.account.level).map((o) => ({ name: o.name, action: X_POSTS_TOOL.action(s.name, o.name), effect: o.effect }));
      rows.push({
        kind: 'integration' as const,
        id,
        name: id.slice('tool:'.length),
        description: `Posts of the X account ${s.name}${s.account.username !== null ? `, @${s.account.username}` : ''}.`,
        state: def === undefined ? 'not_signed_in' : def.blocked !== undefined ? 'blocked' : 'loaded',
        reason: def === undefined ? st2.text : def.blocked ?? null,
        operations: ops,
        credentials: [],
        reservedFor: null,
        missions: missionsWithAccess(h, id),
        listedBy: missionsListing(h, id),
        link: `/settings/library/integrations/x/${s.name}`,
      });
    }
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
      fail(res, 409, `tool:${name} comes with the harness. It cannot be deleted, archived, shared or transferred.`);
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
      triggers: await triggersView(h),
      restart: await restartInfo(),
      limits: { files: MAX_TOOL_FILES, bytes: MAX_TOOL_BYTES, pathChars: MAX_TOOL_PATH_CHARS, fileBytes: MAX_TOOL_SHARE_FILE_BYTES },
      // What the move to library/tools/ at the start left in the old folder (§E.2.3).
      clashes: h.libraryClashes().filter((c) => c.folder === 'tools').map((c) => c.message),
    });
  };

  const getOne: RouteHandler = async (req, res) => {
    const name = req.params.name ?? '';
    const id = `tool:${name}`;
    const builtin = h.builtinToolIds().includes(id);
    const entry = builtin ? undefined : ownEntries().find((e) => e.name === name);
    if (!builtin && entry === undefined) return fail(res, 404, `There is no tool named ${name}.`);
    const access = accessListing(h, id, declaredOps(entry));
    res.json({
      tool: await row(builtin ? 'builtin' : 'own', id, entry),
      declarationText: entry?.folder === 'tools' ? readText(join(paths.toolDir(name), 'tool.json')) : entry?.folder === 'archive' ? readText(join(paths.archivedToolsDir, name, 'tool.json')) : null,
      files: entry?.folder === null || entry === undefined ? [] : listFiles(entry),
      access: { ...access, note: access.ready ? null : notReadyNote(entry) },
      restart: await restartInfo(),
    });
  };

  /** Why the access of the missions to a tool cannot be changed now. */
  function notReadyNote(e: OwnEntry | undefined): string {
    if (e?.state === 'broken') return 'The tool is broken, so no mission can be given it. Correct its files, then restart the agent.';
    if (e?.state === 'archived') return 'The tool is archived. Restore it to give it to missions.';
    return 'The tool is not loaded yet. You can give it to missions after the restart that loads it.';
  }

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
    const read = readToolFile(req.bytes ?? req.body, idCheck);
    if (!read.ok) return fail(res, 400, read.error);
    res.json({ ok: true, preview: read.value.preview });
  };

  const postImport: RouteHandler = (req, res) => {
    const read = readToolFile(req.bytes ?? req.body, idCheck);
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

  /**
   * Sets the access of one mission to one tool (chapter 5.4): Off, Ask or Allowed for each operation.
   * The first operation that is switched on adds the tool to the manifest, and the last one that is
   * switched off removes it with its gates. Allowed for an operation that changes something needs
   * "confirmAllow": the first request answers 409 with the list of those operations.
   */
  const postAccess: RouteHandler = async (req, res) => {
    const name = req.params.name ?? '';
    const id = `tool:${name}`;
    const connection = h.mcp.state().connections.find((c) => mcpToolId(c.name) === id);
    const body = bodyObject(req.body);
    if (body === undefined) return fail(res, 400, 'The body must be a JSON object.');
    if (h.catalogs.tools.get(id) === undefined) {
      if (connection !== undefined) return fail(res, 409, connection.enabled ? `The tools of the server ${connection.name} are not available now. Read them again, then set the access.` : `The server ${connection.name} is disabled. Enable it to change the access of the missions.`);
      const own = isToolName(name) ? ownEntries().find((e) => e.name === name) : undefined;
      if (own !== undefined) return fail(res, 409, notReadyNote(own));
      return fail(res, 404, `There is no tool named ${name} that missions can be given.`);
    }
    if (typeof body.missionId !== 'string') return fail(res, 400, 'The body must give "missionId", the id of a mission.');
    const m = h.registry.get(body.missionId);
    if (m === undefined) return fail(res, 404, `There is no loaded mission with the id ${body.missionId}.`);
    let changes;
    try {
      changes = parseChanges(body.changes);
    } catch (err) {
      return fail(res, 400, errorText(err));
    }
    const allows = newChangingAllows(h, m, id, changes);
    if (allows.length > 0 && body.confirmAllow !== true) {
      return fail(res, 409, `With Allowed, ${displayName(m)} runs these operations without asking you, and each one changes something: ${allows.join(', ')}. Confirm to save.`, { needsConfirm: true, allows });
    }
    try {
      const done = await applyAccess(h, m.id, id, changes, connection !== undefined || serviceToolOf(id) !== undefined || X_POSTS_TOOL.accountOf(id) !== undefined ? 'integrations' : 'tools');
      const ops = h.catalogs.tools.get(id)?.operations ?? [];
      res.json({ ok: true, changes: done.changes, added: done.added, removed: done.removed, operations: operationsFor(h, done.manifest, id, ops), folders: foldersFor(h, done.manifest, id) });
    } catch (err) {
      const detail = err instanceof AccessError ? err.problems : (err as { problems?: string[] }).problems;
      const text = err instanceof AccessError ? errorText(err) : `The access of ${displayName(m)} was not changed: ${errorText(err)}`;
      return fail(res, 400, text, { problems: detail ?? [] });
    }
  };

  /** Sets the folders of one mission for a Drive tool (§A.6), from the Access part of the page of the account. */
  const postFolders: RouteHandler = async (req, res) => {
    const id = `tool:${req.params.name ?? ''}`;
    const body = bodyObject(req.body);
    if (body === undefined) return fail(res, 400, 'The body must be a JSON object.');
    if (h.catalogs.tools.get(id) === undefined) return fail(res, 404, `There is no tool ${id} that missions can be given now.`);
    if (typeof body.missionId !== 'string') return fail(res, 400, 'The body must give "missionId", the id of a mission.');
    const m = h.registry.get(body.missionId);
    if (m === undefined) return fail(res, 404, `There is no loaded mission with the id ${body.missionId}.`);
    try {
      const done = await applyFolders(h, m.id, id, parseFolders(body.folders), 'integrations');
      res.json({ ok: true, changes: done.changes, folders: foldersFor(h, done.manifest, id) });
    } catch (err) {
      const detail = err instanceof AccessError ? err.problems : (err as { problems?: string[] }).problems;
      const text = err instanceof AccessError ? errorText(err) : `The folders of ${displayName(m)} were not changed: ${errorText(err)}`;
      return fail(res, 400, text, { problems: detail ?? [] });
    }
  };

  /** Archives an own tool. The missions that list it lose their access first, with the gates of its operations. */
  const postArchive: RouteHandler = async (req, res) => {
    const e = ownOf(req, res);
    if (e === undefined) return;
    if (e.folder !== 'tools') return fail(res, 409, `The tool ${e.id} is archived already.`);
    const using = missionsUsing(e.id);
    if (bodyObject(req.body)?.confirm !== true) {
      return fail(res, 409, 'Confirm the archive first.', { needsConfirm: true, missions: using });
    }
    const target = join(paths.archivedToolsDir, e.name);
    if (existsSync(target)) return fail(res, 409, `archive/tools/${e.name} exists already. Remove it by hand first.`);
    let unlisted: string[] = [];
    if (using.length > 0) {
      const r = await unlist(e.id, declaredOps(e));
      if (r.problems.length > 0) return fail(res, 409, 'The tool was not archived, because a mission could not be changed.', { problems: r.problems });
      unlisted = r.done;
    }
    mkdirSync(paths.archivedToolsDir, { recursive: true });
    renameSync(paths.toolDir(e.name), target);
    record('archive', e.id, `Archived the own tool ${e.id}.${unlisted.length > 0 ? ` Removed it from ${unlisted.join(', ')} first.` : ''}`);
    res.json({ ok: true, restart: true, missions: using, unlisted });
  };

  const postRestore: RouteHandler = (req, res) => {
    const e = ownOf(req, res);
    if (e === undefined) return;
    if (e.folder !== 'archive') return fail(res, 409, `The tool ${e.id} is not archived.`);
    if (existsSync(paths.toolDir(e.name))) return fail(res, 409, `library/tools/${e.name} exists already. Nothing was restored.`);
    mkdirSync(paths.toolsDir, { recursive: true });
    renameSync(join(paths.archivedToolsDir, e.name), paths.toolDir(e.name));
    record('restore', e.id, `Restored the own tool ${e.id} from the archive. It loads at the next start.`);
    res.json({ ok: true, restart: true });
  };

  const unlist = (id: string, fallback: { action: string; effect: 'read' | 'change' }[]) => unlistTool(h, id, 'tools', fallback);

  /** Removes the folder of an own tool, after the missions that list it, when the user chose that. */
  async function removeTool(e: OwnEntry, alsoFromMissions: boolean, res: RouteResponse): Promise<{ unlisted: string[] } | undefined> {
    const using = missionsUsing(e.id);
    if (using.length > 0 && !alsoFromMissions) {
      fail(res, 409, `The tool ${e.id} is listed by ${using.map((m) => m.name).join(', ')}. Choose "also remove it from these missions", or change those missions first.`, { missions: using });
      return undefined;
    }
    let unlisted: string[] = [];
    if (using.length > 0) {
      const r = await unlist(e.id, declaredOps(e));
      if (r.problems.length > 0) {
        fail(res, 409, 'The tool was not deleted, because a mission could not be changed.', { problems: r.problems });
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
    if (body?.id !== e.id) return fail(res, 400, `Type the id of the tool, ${e.id}, to delete it.`);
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
      return fail(res, 409, 'Do step 1 first: download the file for the transfer. A transfer deletes the tool here only after that download, in the last 30 minutes.');
    }
    if (body?.saved !== true) return fail(res, 400, 'Confirm that the shared file is saved.');
    if (body?.id !== e.id) return fail(res, 400, `Type the id of the tool, ${e.id}, to delete it here.`);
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
    { method: 'POST', path: '/api/settings/tools/import/preview', handler: postImportPreview, maxBodyBytes: TOOL_IMPORT_BODY_BYTES, rawBody: TOOL_IMPORT_RAW_BODY },
    { method: 'POST', path: '/api/settings/tools/import', handler: postImport, maxBodyBytes: TOOL_IMPORT_BODY_BYTES, rawBody: TOOL_IMPORT_RAW_BODY },
    { method: 'POST', path: '/api/settings/restart', handler: postRestart },
    { method: 'GET', path: '/api/settings/tools/:name', handler: getOne },
    { method: 'POST', path: '/api/settings/tools/:name/access', handler: postAccess },
    { method: 'POST', path: '/api/settings/tools/:name/folders', handler: postFolders },
    { method: 'POST', path: '/api/settings/tools/:name/archive', handler: postArchive },
    { method: 'POST', path: '/api/settings/tools/:name/restore', handler: postRestore },
    { method: 'POST', path: '/api/settings/tools/:name/remove', handler: postRemove },
    { method: 'POST', path: '/api/settings/tools/:name/share', handler: postShare },
    { method: 'POST', path: '/api/settings/tools/:name/transfer', handler: postTransfer },
  ];
}
