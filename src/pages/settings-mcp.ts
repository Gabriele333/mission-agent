import { existsSync } from 'node:fs';
import { join } from 'node:path';
import type { Harness } from '../harness/index.js';
import type { RouteHandler, RouteRequest, RouteResponse } from '../server/index.js';
import {
  actionIdsFor,
  blockedReason,
  checkConnectionInput,
  credentialIdFor,
  isConnectionName,
  isUsableToolName,
  MCP_FORMAT,
  mcpToolId,
  readConnection,
  removeConnection,
  secretNamesOf,
  serverChanged,
  writeConnection,
  type McpConnection,
  type McpSettings,
  type McpToolEntry,
  type ServerTool,
} from '../tools/mcp/index.js';
import { isToolName, toolFolderNames } from '../tools/own/index.js';
import { bodyObject, fail } from './http.js';
import type { PageRoute } from './setup-routes.js';
import { accessListing, missionsListing, missionsWithAccess, unlistTool } from './tool-missions.js';

/**
 * The routes of the MCP servers in the Library group of the Settings page (chapter 5.5).
 * The user acts in person, behind the token of the local server. No model takes part. A change
 * takes effect at once, with no restart (§A.5). Each change writes one row of the record of
 * changes, which names the connection and the names of its variables or headers, never a value.
 * Every name and description that a server gave is text from outside.
 */

export interface McpRoutesOptions {
  now?: () => Date;
}

export type ConnectionState = 'ready' | 'error' | 'not_read' | 'disabled' | 'broken';

/** The state of a connection that the page shows (§5.5). */
export function connectionState(h: Harness, c: McpConnection): { state: ConnectionState; error: string | null } {
  if (!c.enabled) return { state: 'disabled', error: null };
  const run = h.mcp.runError(c.name);
  const runIsNewer = run !== undefined && (c.toolsReadAt === null || run.at > c.toolsReadAt);
  if (c.readError !== null && (c.readTriedAt ?? '') >= (c.toolsReadAt ?? '')) return { state: 'error', error: c.readError };
  if (runIsNewer) return { state: 'error', error: `In a run of ${run.missionId}: ${run.error}` };
  if (c.tools === null) return { state: 'not_read', error: null };
  return { state: 'ready', error: null };
}

async function credentialsOf(h: Harness, c: Pick<McpConnection, 'name' | 'transport' | 'env' | 'headers'>) {
  const out: { name: string; id: string; present: boolean }[] = [];
  for (const n of secretNamesOf(c)) {
    const id = credentialIdFor(c.name, n);
    out.push({ name: n, id, present: await h.secrets.has(id).catch(() => false) });
  }
  return out;
}

/** The operations of a connection as its file declares them, for a server that the catalog does not have now. */
export function declaredOperations(c: Pick<McpConnection, 'name' | 'tools'>): { action: string; effect: 'read' | 'change' }[] {
  const tools = c.tools ?? [];
  const actions = actionIdsFor(c.name, tools.map((t) => t.name));
  return tools.flatMap((t) => {
    const action = actions.get(t.name);
    return action === undefined ? [] : [{ action, effect: t.effect }];
  });
}

/** One connection in a list: the list of MCP servers and the list of tools. It holds no value. */
export async function connectionSummary(h: Harness, c: McpConnection) {
  const st = connectionState(h, c);
  const tools = c.tools ?? [];
  const actions = actionIdsFor(c.name, tools.map((t) => t.name));
  return {
    name: c.name,
    id: mcpToolId(c.name),
    transport: c.transport,
    where: c.transport === 'command' ? c.command ?? '' : c.url ?? '',
    enabled: c.enabled,
    state: st.state,
    error: st.error,
    blocked: blockedReason(c) ?? null,
    toolsReadAt: c.toolsReadAt,
    toolCount: c.tools === null ? null : tools.length,
    operations: tools.flatMap((t) => {
      const action = actions.get(t.name);
      return action === undefined ? [] : [{ name: t.name, action, effect: t.effect }];
    }),
    credentials: await credentialsOf(h, c),
    // The missions with access to the server, and every mission that lists it, for the deletion.
    missions: missionsWithAccess(h, mcpToolId(c.name)),
    listedBy: missionsListing(h, mcpToolId(c.name)),
  };
}

/** A broken file in a list. */
export function brokenSummary(h: Harness, b: { name: string; reason: string }) {
  return {
    name: b.name,
    id: isConnectionName(b.name) ? mcpToolId(b.name) : null,
    state: 'broken' as const,
    error: b.reason,
    missions: isConnectionName(b.name) ? missionsListing(h, mcpToolId(b.name)) : [],
    listedBy: isConnectionName(b.name) ? missionsListing(h, mcpToolId(b.name)) : [],
  };
}

/** The new list of tools, with the marks of the old list kept where a tool did not change (§A.5). */
export function mergeTools(old: McpToolEntry[] | null, read: ServerTool[], keepMarks: boolean): { tools: McpToolEntry[]; reset: string[] } {
  const reset: string[] = [];
  const tools = read.map((t) => {
    const before = old?.find((o) => o.name === t.name);
    const same = before !== undefined && before.description === t.description && JSON.stringify(before.inputSchema) === JSON.stringify(t.inputSchema);
    const effect = keepMarks && same ? before.effect : 'change';
    if (before !== undefined && before.effect === 'read' && effect === 'change') reset.push(t.name);
    return { name: t.name, description: t.description, inputSchema: t.inputSchema, readOnlyHint: t.readOnlyHint, effect } as McpToolEntry;
  });
  return { tools, reset };
}

function settingsOf(c: McpConnection): McpSettings {
  return c.transport === 'command'
    ? { name: c.name, transport: 'command', command: c.command as string, args: c.args ?? [], env: c.env ?? [] }
    : { name: c.name, transport: 'address', url: c.url as string, headers: c.headers ?? [] };
}

export function mcpRoutes(h: Harness, options: McpRoutesOptions = {}): PageRoute[] {
  const now = options.now ?? (() => new Date());
  const paths = h.paths;
  const reading = new Set<string>();
  const record = (action: string, target: string, summary: string) => h.recordChange({ source: 'settings', section: 'integrations', action, target, summary });

  /** Why a name cannot be connected: its tool id or its file is taken. */
  function takenProblem(name: string): string | undefined {
    const id = mcpToolId(name);
    if (h.builtinToolIds().includes(id)) return `${id} is a tool that comes with the harness. Choose another name.`;
    if (h.catalogs.tools.get(id) !== undefined && !h.mcp.state().connections.some((c) => c.name === name)) return `Another tool already has the id ${id}. Choose another name.`;
    const ownName = `mcp_${name}`;
    const ownFolders = (dir: string) => {
      try {
        return toolFolderNames(dir);
      } catch {
        return [];
      }
    };
    if (isToolName(ownName) && (ownFolders(paths.toolsDir).includes(ownName) || ownFolders(paths.legacyToolsDir).includes(ownName) || ownFolders(paths.archivedToolsDir).includes(ownName))) {
      return `An own tool has the id ${id}. Choose another name.`;
    }
    if (existsSync(paths.mcpServerFile(name))) return `A server named ${name} is connected already. Choose another name, or change that one.`;
    return undefined;
  }

  /** Reads the tools of a connection and stores what came back. Never throws. */
  async function readAndStore(c: McpConnection, keepMarks: boolean): Promise<{ connection: McpConnection; ok: boolean; count: number; error: string | null; notes: string[]; reset: string[]; missing: string[] }> {
    const result = await h.mcp.readTools(settingsOf(c));
    const at = now().toISOString();
    let next: McpConnection;
    if (result.ok) {
      const merged = mergeTools(c.tools, result.tools, keepMarks);
      next = { ...c, tools: merged.tools, toolsReadAt: at, readError: null, readTriedAt: at, changedAt: at };
      writeConnection(paths, next);
      h.mcp.clearRunError(c.name);
      return { connection: next, ok: true, count: merged.tools.length, error: null, notes: result.notes, reset: merged.reset, missing: [] };
    }
    next = { ...c, readError: result.error, readTriedAt: at, changedAt: at };
    writeConnection(paths, next);
    return { connection: next, ok: false, count: c.tools?.length ?? 0, error: result.error, notes: [], reset: [], missing: result.missing ?? [] };
  }

  function current(req: RouteRequest, res: RouteResponse): McpConnection | undefined {
    const name = req.params.name ?? '';
    if (!isConnectionName(name)) {
      fail(res, 404, 'There is no MCP server with this name.');
      return undefined;
    }
    const stored = readConnection(paths, name);
    if (!stored.ok) {
      fail(res, stored.problem.startsWith('There is no file') ? 404 : 409, stored.problem);
      return undefined;
    }
    return stored.connection;
  }

  function readText(r: { ok: boolean; count: number; error: string | null; reset: string[] }): string {
    if (!r.ok) return `The read of the tools failed: ${(r.error ?? '').slice(0, 200)}`;
    return `Read ${r.count} tool(s).${r.reset.length > 0 ? ` ${r.reset.length} mark(s) went back to change.` : ''}`;
  }

  /** Why the access of the missions to a server cannot be changed now. */
  function notReadyNote(c: McpConnection): string {
    if (!c.enabled) return 'The server is disabled. Enable it to change the access of the missions.';
    if (c.tools === null) return 'The tools of the server were never read. Read them, then set the access of each mission.';
    return 'The tools of the server are not available now, so the access cannot be changed. Read the tools again.';
  }

  // ------------------------------------------------------------ reading

  const getList: RouteHandler = async (_req, res) => {
    const st = h.mcp.state();
    const servers = [];
    for (const c of st.connections) servers.push(await connectionSummary(h, c));
    res.json({
      servers,
      broken: st.broken.map((b) => brokenSummary(h, b)),
      // What the move to library/mcp-servers/ at the start left in the old folder (§E.2.3).
      clashes: h.libraryClashes().filter((x) => x.folder === 'mcp-servers').map((x) => x.message),
    });
  };

  const getOne: RouteHandler = async (req, res) => {
    const name = req.params.name ?? '';
    if (!isConnectionName(name)) return fail(res, 404, 'There is no MCP server with this name.');
    const broken = h.mcp.state().broken.find((b) => b.name === name);
    const stored = readConnection(paths, name);
    if (!stored.ok) {
      if (broken === undefined && stored.problem.startsWith('There is no file')) return fail(res, 404, `There is no MCP server named ${name}.`);
      return res.json({ broken: brokenSummary(h, broken ?? { name, reason: stored.problem }) });
    }
    if (broken !== undefined) return res.json({ broken: brokenSummary(h, broken) });
    const c = stored.connection;
    const actions = actionIdsFor(c.name, (c.tools ?? []).map((t) => t.name));
    const access = accessListing(h, mcpToolId(c.name), declaredOperations(c));
    res.json({
      server: {
        ...(await connectionSummary(h, c)),
        command: c.command ?? null,
        args: c.args ?? [],
        env: c.env ?? [],
        url: c.url ?? null,
        headers: c.headers ?? [],
        readError: c.readError,
        readTriedAt: c.readTriedAt,
        runError: h.mcp.runError(c.name) ?? null,
        createdAt: c.createdAt,
        tools: (c.tools ?? []).map((t) => ({
          name: t.name,
          description: t.description,
          inputSchema: t.inputSchema,
          readOnlyHint: t.readOnlyHint,
          effect: t.effect,
          action: actions.get(t.name) ?? null,
          usable: isUsableToolName(t.name),
        })),
      },
      access: { ...access, note: access.ready ? null : notReadyNote(c) },
      reading: reading.has(c.name),
    });
  };

  // ------------------------------------------------------------ connect

  const postConnect: RouteHandler = async (req, res) => {
    const body = bodyObject(req.body);
    if (body === undefined) return fail(res, 400, 'The body must be a JSON object.');
    const checked = checkConnectionInput({
      name: body.name,
      transport: body.transport,
      command: body.command,
      args: body.args,
      env: body.env,
      url: body.url,
      headers: body.headers,
    });
    if (!checked.ok) return fail(res, 400, 'The server was not connected.', { problems: checked.problems });
    const s = checked.value;
    const taken = takenProblem(s.name);
    if (taken !== undefined) return fail(res, 409, taken);
    if (s.transport === 'address') {
      const refused = h.mcp.refuseUrl(s.url as string);
      if (refused !== undefined) return fail(res, 400, refused);
    }
    // A command is a program that runs with the user's own access. The user types its name (§5.5).
    if (s.transport === 'command' && body.confirm !== s.name) {
      return fail(res, 400, `A command server is a program that runs with the access of your account. Type the name of the connection, ${s.name}, to connect it.`, { needsConfirm: true });
    }
    const at = now().toISOString();
    const c: McpConnection = { mcp_format: MCP_FORMAT, ...s, enabled: true, tools: null, toolsReadAt: null, readError: null, readTriedAt: null, createdAt: at, changedAt: at };
    writeConnection(paths, c);
    const secrets = secretNamesOf(c);
    const kind = c.transport === 'command' ? 'a command' : 'an address';
    let read: Awaited<ReturnType<typeof readAndStore>> | undefined;
    const missing = (await credentialsOf(h, c)).filter((x) => !x.present).map((x) => x.id);
    if (missing.length === 0) {
      reading.add(c.name);
      try {
        read = await readAndStore(c, false);
      } finally {
        reading.delete(c.name);
      }
    }
    await h.mcp.reload();
    record(
      'mcp-connect',
      mcpToolId(c.name),
      `Connected the MCP server ${c.name}, by ${kind}${secrets.length > 0 ? `, with the ${c.transport === 'command' ? 'variables' : 'headers'} ${secrets.join(', ')}` : ''}. ` +
        (read === undefined ? 'Its tools were not read yet, because a credential has no value.' : readText(read)),
    );
    res.json({
      ok: true,
      name: c.name,
      id: mcpToolId(c.name),
      read: read === undefined ? null : { ok: read.ok, count: read.count, error: read.error, notes: read.notes },
      missing,
    });
  };

  // ------------------------------------------------------------ manage

  const postRead: RouteHandler = async (req, res) => {
    const c = current(req, res);
    if (c === undefined) return;
    if (!c.enabled) return fail(res, 409, `The server ${c.name} is disabled. Enable it first, then read its tools.`);
    if (reading.has(c.name)) return fail(res, 409, `The tools of ${c.name} are being read now. Wait until it ends.`);
    reading.add(c.name);
    let r: Awaited<ReturnType<typeof readAndStore>>;
    try {
      r = await readAndStore(c, true);
    } finally {
      reading.delete(c.name);
    }
    await h.mcp.reload();
    record('mcp-read-tools', mcpToolId(c.name), `Read the tools of the MCP server ${c.name} again. ${readText(r)}`);
    if (!r.ok) return fail(res, 502, r.error ?? 'The read of the tools failed.', { missing: r.missing });
    res.json({ ok: true, count: r.count, notes: r.notes, reset: r.reset });
  };

  const postMarks: RouteHandler = async (req, res) => {
    const c = current(req, res);
    if (c === undefined) return;
    const marks = bodyObject(bodyObject(req.body)?.marks);
    if (marks === undefined) return fail(res, 400, 'The body must be {"marks": {"<tool name>": "read" or "change"}}.');
    if (c.tools === null) return fail(res, 409, `The tools of ${c.name} were never read. Read them first.`);
    const tools = c.tools.map((t) => ({ ...t }));
    const changes: string[] = [];
    for (const [tool, effect] of Object.entries(marks)) {
      const t = tools.find((x) => x.name === tool);
      if (t === undefined) return fail(res, 400, `The stored list of ${c.name} has no tool with this name.`);
      if (effect !== 'read' && effect !== 'change') return fail(res, 400, 'A mark is read or change.');
      if (!isUsableToolName(t.name)) return fail(res, 400, 'This tool cannot be used, because its name has a character that the gate cannot recognise. Its mark does not matter.');
      if (t.effect !== effect) {
        t.effect = effect;
        changes.push(`${t.name} as ${effect}`);
      }
    }
    if (changes.length === 0) return res.json({ ok: true, changes });
    const next = { ...c, tools, changedAt: now().toISOString() };
    writeConnection(paths, next);
    await h.mcp.reload();
    record('mcp-mark', mcpToolId(c.name), `Marked ${changes.join(', ')} in the MCP server ${c.name}.`);
    res.json({ ok: true, changes });
  };

  const postEdit: RouteHandler = async (req, res) => {
    const c = current(req, res);
    if (c === undefined) return;
    const body = bodyObject(req.body) ?? {};
    const checked = checkConnectionInput({
      name: c.name,
      transport: c.transport,
      command: body.command,
      args: body.args,
      env: body.env,
      url: body.url,
      headers: body.headers,
    });
    if (!checked.ok) return fail(res, 400, 'The change was not saved.', { problems: checked.problems });
    const s = checked.value;
    if (s.transport === 'address') {
      const refused = h.mcp.refuseUrl(s.url as string);
      if (refused !== undefined) return fail(res, 400, refused);
    }
    if (s.transport === 'command' && body.confirm !== c.name) {
      return fail(res, 400, `A command server is a program that runs with the access of your account. Type the name of the connection, ${c.name}, to save the change.`, { needsConfirm: true });
    }
    if (reading.has(c.name)) return fail(res, 409, `The tools of ${c.name} are being read now. Wait until it ends.`);
    const other = serverChanged(settingsOf(c), s);
    const at = now().toISOString();
    // Another program or another address may be another server, so every mark goes back to change (§A.5).
    const tools = other && c.tools !== null ? c.tools.map((t) => ({ ...t, effect: 'change' as const })) : c.tools;
    const base: McpConnection = { ...c, ...s, tools, changedAt: at };
    if (s.transport === 'command') {
      delete base.url;
      delete base.headers;
    } else {
      delete base.command;
      delete base.args;
      delete base.env;
    }
    writeConnection(paths, base);
    const missing = (await credentialsOf(h, base)).filter((x) => !x.present).map((x) => x.id);
    let read: Awaited<ReturnType<typeof readAndStore>> | undefined;
    if (missing.length === 0) {
      reading.add(c.name);
      try {
        read = await readAndStore(base, !other);
      } finally {
        reading.delete(c.name);
      }
    }
    await h.mcp.reload();
    const secrets = secretNamesOf(base);
    record(
      'mcp-edit',
      mcpToolId(c.name),
      `Changed the MCP server ${c.name}.${other ? ' Its command or its address changed, so every mark went back to change.' : ''}` +
        ` Its ${c.transport === 'command' ? 'variables' : 'headers'}: ${secrets.length > 0 ? secrets.join(', ') : 'none'}. ` +
        (read === undefined ? 'Its tools were not read, because a credential has no value.' : readText(read)),
    );
    res.json({ ok: true, marksReset: other, read: read === undefined ? null : { ok: read.ok, count: read.count, error: read.error }, missing });
  };

  const postEnabled: RouteHandler = async (req, res) => {
    const c = current(req, res);
    if (c === undefined) return;
    const enabled = bodyObject(req.body)?.enabled;
    if (typeof enabled !== 'boolean') return fail(res, 400, 'The body must be {"enabled": true} or {"enabled": false}.');
    if (c.enabled === enabled) return res.json({ ok: true, enabled });
    writeConnection(paths, { ...c, enabled, changedAt: now().toISOString() });
    await h.mcp.reload();
    record(enabled ? 'mcp-enable' : 'mcp-disable', mcpToolId(c.name), enabled ? `Enabled the MCP server ${c.name}.` : `Disabled the MCP server ${c.name}. A mission that lists it does not start a run until it is enabled.`);
    res.json({ ok: true, enabled });
  };

  const postRemove: RouteHandler = async (req, res) => {
    const name = req.params.name ?? '';
    if (!isConnectionName(name) || !existsSync(paths.mcpServerFile(name))) return fail(res, 404, `There is no MCP server named ${name}.`);
    const body = bodyObject(req.body);
    if (body?.name !== name) return fail(res, 400, `Type the name of the server, ${name}, to delete it.`);
    if (reading.has(name)) return fail(res, 409, `The tools of ${name} are being read now. Wait until it ends.`);
    const id = mcpToolId(name);
    const using = missionsListing(h, id);
    const stored = readConnection(paths, name);
    const fallback = stored.ok ? declaredOperations(stored.connection) : [];
    if (using.length > 0 && body.alsoFromMissions !== true) {
      return fail(res, 409, `The server ${name} is listed by ${using.map((m) => m.name).join(', ')}. Choose "also remove it from these missions", or change those missions first.`, { missions: using });
    }
    let unlisted: string[] = [];
    if (using.length > 0) {
      const r = await unlistTool(h, id, 'integrations', fallback);
      if (r.problems.length > 0) return fail(res, 409, 'The server was not deleted, because a mission could not be changed.', { problems: r.problems });
      unlisted = r.done;
    }
    removeConnection(paths, name);
    h.mcp.clearRunError(name);
    await h.mcp.reload();
    record('mcp-remove', id, `Removed the MCP server ${name}.${unlisted.length > 0 ? ` Removed it from ${unlisted.join(', ')} first.` : ''} Its credentials stay in the Keychain.`);
    res.json({ ok: true, unlisted });
  };

  return [
    { method: 'GET', path: '/api/settings/mcp', handler: getList },
    { method: 'POST', path: '/api/settings/mcp/connect', handler: postConnect },
    { method: 'GET', path: '/api/settings/mcp/:name', handler: getOne },
    { method: 'POST', path: '/api/settings/mcp/:name/read', handler: postRead },
    { method: 'POST', path: '/api/settings/mcp/:name/marks', handler: postMarks },
    { method: 'POST', path: '/api/settings/mcp/:name/edit', handler: postEdit },
    { method: 'POST', path: '/api/settings/mcp/:name/enabled', handler: postEnabled },
    { method: 'POST', path: '/api/settings/mcp/:name/remove', handler: postRemove },
  ];
}

/** The file of a connection, for a test or a smoke script. */
export function connectionFile(root: string, name: string): string {
  return join(root, 'library', 'mcp-servers', `${name}.json`);
}
