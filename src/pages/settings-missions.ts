import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { EFFORTS } from '../config/index.js';
import type { Harness } from '../harness/index.js';
import { findLibraryMission, readLibrary } from '../library/library.js';
import {
  CODE_ONLY_SYSTEM_IDS,
  displayName,
  generateMissionId,
  isSystemMissionId,
  isValidMissionId,
  ManifestValidationError,
  MissionNotFoundError,
  parseManifest,
  SYSTEM_MISSION_IDS,
  SystemMissionError,
} from '../manifest/index.js';
import { programVersion } from '../program.js';
import type { RouteHandler, RouteRequest, RouteResponse } from '../server/index.js';
import { CHAT_TRIGGER_ID, CRON_TRIGGER_ID } from '../triggers/index.js';
import type { Manifest, ManifestDraft, MissionId, MissionStatus } from '../types.js';
import { nextTimerRun } from './dashboard-data.js';
import { bodyObject, errorText, fail } from './http.js';
import {
  buildShareFile,
  LAYERS,
  layerOf,
  MAX_SHARE_FILE_BYTES,
  MAX_SHARE_ZIP_BYTES,
  MAX_SHARED_CONTENT_BYTES,
  MAX_SHARED_FILES,
  ownToolsOf,
  readShareFile,
  setManifestKeys,
  shareList,
  writeSharedFiles,
  type Layer,
  type ReadShare,
  type SharedTool,
} from './mission-file.js';
import { manifestsOnDisk } from './tool-missions.js';
import YAML from 'yaml';
import { connectionNameOf } from '../tools/mcp/index.js';
import { installTool } from './tool-file.js';
import { checkDeclaration, toolName } from '../tools/own/format.js';
import { fingerprintOfContents } from '../tools/own/folder.js';
import type { PageRoute } from './setup-routes.js';
import { sendBuiltShare } from './share-file.js';

/**
 * The routes of the Missions section of the Settings page (§5.2). The user acts in person, behind
 * the token of the local server: no model takes part and no approval is asked. Each change uses
 * the registry functions of the mission admin, so it is checked in the same way (§4.2.1), and
 * writes one row of the record of changes (§E.2.2).
 */

export interface MissionRoutesOptions {
  /** The folder of the mission library (chapter 7.7). */
  libraryDir: string;
  /** How long a transfer may follow the download of its shared file. Default 30 minutes. */
  transferWindowMs?: number;
  now?: () => Date;
}

/**
 * The body of an import is the shared file itself: a zip file, or JSON in the older form. The page
 * sends the file the user chose as it is, and the name of the new mission and the layers in the address.
 */
export const IMPORT_BODY_BYTES = MAX_SHARE_FILE_BYTES;
/** A zip body is raw bytes, with the limit of the largest shared zip file. */
export const IMPORT_RAW_BODY = { types: ['application/zip'], maxBytes: MAX_SHARE_ZIP_BYTES } as const;

const STATUSES: MissionStatus[] = ['active', 'frozen', 'archived'];

/**
 * The order of the list (§5.2): the system missions first, in a fixed order, then the others by
 * their display name. Case does not count, and a number in a name is read as a number.
 */
export function sortMissions<T extends Pick<Manifest, 'id' | 'name'>>(list: readonly T[]): T[] {
  const byName = new Intl.Collator('en', { sensitivity: 'base', numeric: true });
  const rank = (m: T) => {
    const i = SYSTEM_MISSION_IDS.indexOf(m.id);
    return i === -1 ? SYSTEM_MISSION_IDS.length : i;
  };
  return [...list].sort((a, b) => rank(a) - rank(b) || byName.compare(displayName(a), displayName(b)) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

function startOfMonth(now: Date): Date {
  return new Date(now.getFullYear(), now.getMonth(), 1);
}

/** The actions of the `gate:allow` rules in `next` that `before` does not have. */
export function addedAllows(before: Pick<Manifest, 'gates'> | undefined, next: { gates?: unknown }): string[] {
  const had = new Set((before?.gates ?? []).filter((g) => g.use === 'gate:allow').map((g) => g.for));
  const list = Array.isArray(next.gates) ? (next.gates as { use?: unknown; for?: unknown }[]) : [];
  return list.filter((g) => g?.use === 'gate:allow' && typeof g.for === 'string' && !had.has(g.for)).map((g) => g.for as string);
}

/** The fields of a form of the page, as a draft of the registry. Null means "not set". */
function draftOf(input: Record<string, unknown>): Partial<ManifestDraft> {
  const out: Record<string, unknown> = {};
  for (const key of ['name', 'description', 'triggers', 'tools', 'gates', 'signals', 'model', 'effort', 'limits'] as const) {
    if (!(key in input)) continue;
    const v = input[key];
    out[key] = v === null || v === '' ? undefined : v;
  }
  if ('instructions' in input) out.context = { instructions: typeof input.instructions === 'string' ? input.instructions : input.instructions };
  return out as Partial<ManifestDraft>;
}

function problemsOf(err: unknown): string[] {
  if (err instanceof ManifestValidationError) return err.problems;
  return [errorText(err)];
}

export function missionRoutes(h: Harness, options: MissionRoutesOptions): PageRoute[] {
  const now = options.now ?? (() => new Date());
  const windowMs = options.transferWindowMs ?? 30 * 60_000;
  // The last download of the shared file of each mission, for the second step of a transfer.
  const shared = new Map<MissionId, { at: number; tools: { id: string; name: string }[] }>();
  const record = (action: string, target: string, summary: string) =>
    h.recordChange({ source: 'settings', section: 'missions', action, target, summary });

  /** A system mission can be edited here only when its manifest is a file: the general agent (§5.2). */
  const editable = (id: MissionId) => !CODE_ONLY_SYSTEM_IDS.includes(id) && h.registry.textOf(id) !== undefined;

  function missionOf(req: RouteRequest, res: RouteResponse): Manifest | undefined {
    const id = req.params.id ?? '';
    const m = isValidMissionId(id) || isSystemMissionId(id) ? h.registry.get(id) : undefined;
    if (m === undefined) {
      const invalid = h.registry.errors().some((e) => e.source.includes(id));
      fail(res, 404, invalid ? `The manifest of ${id} is invalid, so the mission is not loaded. Fix it with "Edit as text" or by hand.` : `There is no mission with the id ${id}.`);
      return undefined;
    }
    return m;
  }

  function refuseSystem(m: Manifest, res: RouteResponse, what: string): boolean {
    // "deleted" is the word of the page. The routes keep their names.
    if (!isSystemMissionId(m.id)) return false;
    fail(res, 409, `${displayName(m)} is a system mission. It cannot be ${what}.`);
    return true;
  }

  function registryFail(res: RouteResponse, err: unknown, what: string): void {
    if (err instanceof SystemMissionError || err instanceof MissionNotFoundError) return fail(res, 409, err.message);
    if (err instanceof ManifestValidationError) return fail(res, 400, `${what} was not saved.`, { problems: err.problems });
    fail(res, 500, `${what} failed: ${errorText(err)}`);
  }

  function summaryOf(m: Manifest) {
    const busy = new Set(h.missions.running());
    const since = startOfMonth(now()).toISOString();
    const last = h.store.listRuns({ missionId: m.id, limit: 1 })[0];
    const note = h.registry.folderNotes().find((n) => n.id === m.id);
    return {
      id: m.id,
      name: m.name,
      // The real folder of the mission, which is named after it (§A.4).
      folder: `missions/${h.paths.missionFolderName(m.id)}/`,
      folderNote: note === undefined ? null : { kind: note.kind, message: note.message },
      displayName: displayName(m),
      description: m.description,
      status: m.status,
      version: m.version,
      system: isSystemMissionId(m.id),
      editable: isSystemMissionId(m.id) ? editable(m.id) : true,
      running: busy.has(m.id),
      timers: m.triggers.filter((t) => t.use === CRON_TRIGGER_ID).map((t) => String(t.at)),
      takesChat: m.triggers.some((t) => t.use === CHAT_TRIGGER_ID),
      lastRun: last === undefined ? null : { startedAt: last.startedAt, status: last.status, error: last.error ?? null },
      nextTimerRun: nextTimerRun(m, now()),
      costThisMonth: h.store.costSince(since, m.id),
    };
  }

  function catalog() {
    const tools = h.catalogs.tools;
    return {
      tools: tools.toolIds().map((id) => ({
        id,
        actions: (tools.get(id)?.operations ?? []).map((o) => ({ action: o.action, effect: o.effect })),
        reservedFor: tools.toolReservedFor(id) ?? null,
      })),
      triggers: h.catalogs.triggers.ids(),
      actions: tools.actionIds(),
      efforts: EFFORTS,
      defaults: { model: h.config()?.config.defaultModel ?? null, effort: h.config()?.config.defaultEffort ?? null },
    };
  }

  function library(): { missions: { name: string; description: string; added: boolean }[]; problem: string | null } {
    try {
      const lib = readLibrary(options.libraryDir);
      return {
        missions: lib.missions.map((m) => ({
          name: m.folder,
          description: m.manifest.description,
          added: h.registry.get(m.manifest.id) !== undefined || h.registry.getByName(m.manifest.name) !== undefined,
        })),
        problem: null,
      };
    } catch (err) {
      return { missions: [], problem: `The mission library cannot be read: ${errorText(err)}` };
    }
  }

  /** What Remove deletes and what it keeps (§4.2.1). */
  function removal(m: Manifest) {
    const share = shareList(h.paths, m.id, { memory: true, data: true });
    const count = (root: string) => share.files.filter((f) => f.path.startsWith(`${root}/`)).length;
    const folder = h.paths.missionFolderName(m.id);
    return {
      removed: [
        `The folder missions/${folder}/, with the manifest, ${count('skills')} skill file(s), ${count('memory')} memory file(s) and ${count('data')} data file(s).`,
        ...(existsSync(h.paths.archivedMemoryDir(m.id)) ? [`The archived notes, in archive/memory/${folder}/.`] : []),
        h.store.getSession(m.id) === undefined ? 'No session is stored.' : 'The session: the conversation of the mission.',
        `${h.approvals.pending().filter((a) => a.missionId === m.id).length} waiting approval(s), and the queued events.`,
        'The command of the mission in the chat.',
      ],
      kept: [
        'The logbook rows of its runs, so the cost history stays complete.',
        'What the mission created in outside systems, such as labels, drafts or files.',
        'The tools, the triggers and the credentials of the harness.',
      ],
    };
  }

  async function changed(): Promise<string | undefined> {
    try {
      await h.missions.changed();
      return undefined;
    } catch (err) {
      return `The change is saved, but the harness could not update the chat commands: ${errorText(err)}`;
    }
  }

  // ------------------------------------------------------------ reading

  const getList: RouteHandler = (_req, res) => {
    res.json({
      missions: sortMissions(h.registry.list()).map(summaryOf),
      errors: h.registry.errors(),
      folderNotes: h.registry.folderNotes(),
      catalog: catalog(),
      library: library(),
      limits: { fileBytes: MAX_SHARE_FILE_BYTES, zipBytes: MAX_SHARE_ZIP_BYTES, contentBytes: MAX_SHARED_CONTENT_BYTES, files: MAX_SHARED_FILES },
    });
  };

  const getOne: RouteHandler = (req, res) => {
    const m = missionOf(req, res);
    if (m === undefined) return;
    const text = h.registry.textOf(m.id);
    res.json({
      mission: summaryOf(m),
      manifest: m,
      text: text ?? null,
      removal: isSystemMissionId(m.id) ? null : removal(m),
      share: shareList(h.paths, m.id, { memory: true, data: true, tools: true }, m.tools),
      ownTools: ownToolsOf(h.paths, m),
      catalog: catalog(),
    });
  };

  // ------------------------------------------------------------ add

  const postCreate: RouteHandler = async (req, res) => {
    const body = bodyObject(req.body);
    const input = bodyObject(body?.manifest);
    if (input === undefined) return fail(res, 400, 'The body must be {"manifest": {...}}.');
    const draft = draftOf(input);
    const allows = addedAllows(undefined, draft);
    if (allows.length > 0 && body?.confirmAllow !== true) {
      return fail(res, 409, 'The mission has gate:allow. Confirm it first.', { needsConfirm: true, allows });
    }
    let created: Manifest;
    try {
      created = h.registry.create({ signals: [], gates: [], tools: [], triggers: [], ...draft } as ManifestDraft);
    } catch (err) {
      return registryFail(res, err, 'The mission');
    }
    record('create', created.id, `Created the mission ${created.name}.${allows.length > 0 ? ` It has gate:allow for ${allows.join(', ')}.` : ''}`);
    const notice = await changed();
    res.json({ ok: true, mission: summaryOf(created), notice: notice ?? null });
  };

  const postLibraryAdd: RouteHandler = async (req, res) => {
    const name = bodyObject(req.body)?.name;
    if (typeof name !== 'string' || name === '') return fail(res, 400, 'The body must be {"name": "<mission of the library>"}.');
    let lib;
    try {
      lib = readLibrary(options.libraryDir);
    } catch (err) {
      return fail(res, 500, `The mission library cannot be read: ${errorText(err)}`);
    }
    const found = findLibraryMission(lib, name);
    if (found === undefined) return fail(res, 404, `The mission library has no mission "${name}".`);
    let added: Manifest;
    try {
      added = h.registry.install(found.dir);
    } catch (err) {
      return registryFail(res, err, 'The mission');
    }
    record('add-from-library', added.id, `Added the mission ${added.name} from the mission library.`);
    const notice = await changed();
    res.json({ ok: true, mission: summaryOf(added), notice: notice ?? null });
  };

  // ------------------------------------------------------------ edit

  const postEdit: RouteHandler = async (req, res) => {
    const m = missionOf(req, res);
    if (m === undefined) return;
    const body = bodyObject(req.body);
    const input = bodyObject(body?.manifest);
    if (input === undefined) return fail(res, 400, 'The body must be {"manifest": {...}}.');
    if (isSystemMissionId(m.id) && !editable(m.id)) return fail(res, 409, `${displayName(m)} is a system mission whose manifest is part of the program. It cannot be edited here.`);
    const patch = draftOf(input);
    const allows = addedAllows(m, patch);
    if (allows.length > 0 && body?.confirmAllow !== true) {
      return fail(res, 409, 'The change adds gate:allow. Confirm it first.', { needsConfirm: true, allows });
    }
    let edited: Manifest;
    try {
      edited = h.registry.edit(m.id, patch, { systemFile: true });
    } catch (err) {
      return registryFail(res, err, 'The change');
    }
    if (edited.version === m.version) return res.json({ ok: true, unchanged: true, mission: summaryOf(edited) });
    record('edit', m.id, `Edited ${edited.name} with the form. Now version ${edited.version}.${allows.length > 0 ? ` Added gate:allow for ${allows.join(', ')}.` : ''}`);
    const notice = await changed();
    res.json({ ok: true, mission: summaryOf(edited), notice: notice ?? null });
  };

  const postText: RouteHandler = async (req, res) => {
    const m = missionOf(req, res);
    if (m === undefined) return;
    const body = bodyObject(req.body);
    const text = body?.text;
    if (typeof text !== 'string') return fail(res, 400, 'The body must be {"text": "<the manifest as YAML>"}.');
    if (!editable(m.id) && isSystemMissionId(m.id)) return fail(res, 409, `${displayName(m)} is a system mission whose manifest is part of the program. It cannot be edited here.`);
    // The registry checks the whole text. The page first learns whether it adds a gate:allow.
    const parsed = parseManifest(text, 'manifest.yaml');
    if (parsed.ok) {
      const allows = addedAllows(m, parsed.manifest);
      if (allows.length > 0 && body?.confirmAllow !== true) {
        return fail(res, 409, 'The change adds gate:allow. Confirm it first.', { needsConfirm: true, allows });
      }
    }
    let edited: Manifest;
    try {
      edited = h.registry.editText(m.id, text, { systemFile: true });
    } catch (err) {
      return registryFail(res, err, 'The text');
    }
    if (edited.version === m.version) return res.json({ ok: true, unchanged: true, mission: summaryOf(edited) });
    const allows = addedAllows(m, edited);
    record('edit-text', m.id, `Edited ${edited.name} as text. Now version ${edited.version}.${allows.length > 0 ? ` Added gate:allow for ${allows.join(', ')}.` : ''}`);
    const notice = await changed();
    res.json({ ok: true, mission: summaryOf(edited), notice: notice ?? null });
  };

  // ------------------------------------------------------------ manage

  const postStatus: RouteHandler = async (req, res) => {
    const m = missionOf(req, res);
    if (m === undefined) return;
    const status = bodyObject(req.body)?.status;
    if (typeof status !== 'string' || !STATUSES.includes(status as MissionStatus)) {
      return fail(res, 400, 'The body must be {"status": "active" | "frozen" | "archived"}.');
    }
    if (refuseSystem(m, res, status === 'archived' ? 'archived' : 'frozen')) return;
    if (m.status === status) return res.json({ ok: true, unchanged: true, mission: summaryOf(m) });
    let next: Manifest;
    try {
      next = h.registry.setStatus(m.id, status as MissionStatus);
    } catch (err) {
      return registryFail(res, err, 'The status change');
    }
    // An archived mission takes no chat, so it stops being the current mission (§A.4).
    if (status === 'archived') h.missions.forget(m.id);
    const action = status === 'archived' ? 'archive' : status === 'frozen' ? 'freeze' : m.status === 'archived' ? 'restore' : 'unfreeze';
    record(action, m.id, `Set the status of ${next.name} from ${m.status} to ${status}.`);
    const notice = await changed();
    res.json({ ok: true, mission: summaryOf(next), notice: notice ?? null });
  };

  const postStop: RouteHandler = async (req, res) => {
    const m = missionOf(req, res);
    if (m === undefined) return;
    const stopped = await h.missions.stop(m.id);
    if (stopped) record('stop-run', m.id, `Stopped the run in progress of ${displayName(m)}.`);
    res.json({ ok: true, stopped });
  };

  const postNewSession: RouteHandler = (req, res) => {
    const m = missionOf(req, res);
    if (m === undefined) return;
    const r = h.missions.newSession(m.id);
    if (!r.ok) return fail(res, 409, r.reason);
    record('new-session', m.id, `Started a new session for ${displayName(m)}. Its memory and data stay.`);
    res.json({ ok: true });
  };

  async function removeMission(m: Manifest): Promise<string | undefined> {
    h.registry.remove(m.id);
    try {
      await h.missions.cleanUp(m.id);
    } catch (err) {
      return `Its folder is removed, but removing its session and waiting approvals failed: ${errorText(err)}`;
    }
    return changed();
  }

  const postRemove: RouteHandler = async (req, res) => {
    const m = missionOf(req, res);
    if (m === undefined) return;
    if (refuseSystem(m, res, 'deleted')) return;
    if (bodyObject(req.body)?.name !== m.name) return fail(res, 400, `Type the name of the mission, ${m.name}, to delete it.`);
    let notice: string | undefined;
    try {
      notice = await removeMission(m);
    } catch (err) {
      return registryFail(res, err, 'The removal');
    }
    shared.delete(m.id);
    record('remove', m.id, `Removed the mission ${m.name}. Its logbook rows are kept.`);
    res.json({ ok: true, notice: notice ?? null });
  };

  // ------------------------------------------------------------ share and transfer

  const postShare: RouteHandler = (req, res) => {
    const m = missionOf(req, res);
    if (m === undefined) return;
    if (refuseSystem(m, res, 'shared or transferred')) return;
    const body = bodyObject(req.body);
    // The manifest always goes in. The skills go in unless the page leaves them out.
    const choice = { skills: body?.skills !== false, memory: body?.memory === true, data: body?.data === true, tools: body?.tools === true };
    const built = buildShareFile(h.paths, m, choice, programVersion() ?? 'unknown', now());
    if (!built.ok) return fail(res, 400, built.error);
    // Only the download of step 1 of a transfer opens step 2. A plain share removes nothing.
    const tools = choice.tools ? ownToolsOf(h.paths, m) : [];
    if (body?.transfer === true) shared.set(m.id, { at: now().getTime(), tools });
    const parts = [
      'the manifest',
      ...(choice.skills ? ['the skills'] : []),
      ...(choice.memory ? ['the memory'] : []),
      ...(choice.data ? ['the data'] : []),
      ...(tools.length > 0 ? [`the own tools ${tools.map((t) => t.id).join(', ')}`] : []),
    ];
    record(body?.transfer === true ? 'transfer-download' : 'share', m.id, `Wrote the shared file of ${m.name}, with ${parts.join(', ')}: ${built.value.files.length} file(s).`);
    sendBuiltShare(res.raw, built.value, 'Mission');
  };

  const postTransfer: RouteHandler = async (req, res) => {
    const m = missionOf(req, res);
    if (m === undefined) return;
    if (refuseSystem(m, res, 'transferred')) return;
    const body = bodyObject(req.body);
    const step1 = shared.get(m.id);
    if (step1 === undefined || now().getTime() - step1.at > windowMs) {
      return fail(res, 409, 'Do step 1 first: download the file for the transfer. A transfer deletes the mission here only after that download, in the last 30 minutes.');
    }
    if (body?.saved !== true) return fail(res, 400, 'Confirm that the shared file is saved.');
    if (body?.name !== m.name) return fail(res, 400, `Type the name of the mission, ${m.name}, to delete it here.`);
    let notice: string | undefined;
    try {
      notice = await removeMission(m);
    } catch (err) {
      return registryFail(res, err, 'The transfer');
    }
    shared.delete(m.id);
    // An own tool that went with the file is removed here when no other mission lists it (§5.2).
    const others = manifestsOnDisk(h.paths);
    const removedTools: string[] = [];
    const keptTools: { id: string; missions: string[] }[] = [];
    for (const t of step1.tools) {
      const users = others.filter((o) => o.id !== m.id && o.tools.includes(t.id)).map((o) => o.name);
      if (users.length > 0) {
        keptTools.push({ id: t.id, missions: users });
        continue;
      }
      rmSync(h.paths.toolDir(t.name), { recursive: true, force: true });
      removedTools.push(t.id);
      h.recordChange({ source: 'settings', section: 'tools', action: 'remove', target: t.id, summary: `Removed the own tool ${t.id} with the transfer of the mission ${m.name}.` });
    }
    record(
      'transfer',
      m.id,
      `Transferred the mission ${m.name}: its file was downloaded, and the mission is removed here.` +
        (removedTools.length > 0 ? ` Removed its own tools ${removedTools.join(', ')}.` : '') +
        (keptTools.length > 0 ? ` Kept ${keptTools.map((k) => k.id).join(', ')}, which other missions list.` : ''),
    );
    res.json({ ok: true, notice: notice ?? null, removedTools, keptTools, restart: removedTools.length > 0 });
  };

  // ------------------------------------------------------------ add from a shared file

  /** What happens to each own tool of a shared mission here: new, or kept because this agent has its id. */
  function toolsOf(read: ReadShare) {
    return read.tools.map((t: SharedTool) => {
      const decl = t.files.find((f) => f.path === 'tool.json');
      let parsed: ReturnType<typeof checkDeclaration>;
      try {
        parsed = checkDeclaration(JSON.parse(decl?.content.toString('utf8') ?? 'null'));
      } catch {
        parsed = { ok: false, problems: ['tool.json is not valid JSON.'] };
      }
      const exists =
        h.builtinToolIds().includes(t.id) ||
        h.catalogs.tools.get(t.id) !== undefined ||
        existsSync(h.paths.toolDir(t.name)) ||
        existsSync(join(h.paths.archivedToolsDir, t.name));
      const problems = parsed.ok ? (parsed.declaration.id === t.id ? [] : [`Its tool.json declares ${parsed.declaration.id}.`]) : parsed.problems;
      return {
        id: t.id,
        name: t.name,
        files: t.files.map((f) => ({ path: f.path, size: f.size })),
        exists,
        problems: exists ? [] : problems,
        actions: parsed.ok ? parsed.declaration.operations.map((o) => o.action) : [],
        declarationText: decl?.content.toString('utf8') ?? null,
      };
    });
  }

  /**
   * The MCP servers that the shared mission lists and that are not connected here. A shared file
   * never carries a connection (§5.2). The mission loads once the user connects each of them.
   */
  function missingServersOf(read: ReadShare): { id: string; name: string; actions: string[] }[] {
    let plain: unknown;
    try {
      plain = YAML.parse(read.manifestText);
    } catch {
      return [];
    }
    const obj = plain !== null && typeof plain === 'object' ? (plain as Record<string, unknown>) : {};
    const tools = Array.isArray(obj.tools) ? obj.tools.filter((t): t is string => typeof t === 'string') : [];
    const gates = Array.isArray(obj.gates) ? obj.gates : [];
    const connected = new Set(h.mcp.state().connections.map((c) => c.name));
    return [...new Set(tools)].flatMap((id) => {
      const name = connectionNameOf(id);
      if (name === undefined || connected.has(name)) return [];
      const prefix = `action:mcp_${name}.`;
      const actions = gates
        .map((g) => (g !== null && typeof g === 'object' ? (g as Record<string, unknown>).for : undefined))
        .filter((a): a is string => typeof a === 'string' && a.startsWith(prefix));
      return [{ id, name, actions }];
    });
  }

  /** The tool ids that the manifest of a shared file lists. */
  function listedToolsOf(read: ReadShare): string[] {
    let plain: unknown;
    try {
      plain = YAML.parse(read.manifestText);
    } catch {
      return [];
    }
    const obj = plain !== null && typeof plain === 'object' ? (plain as Record<string, unknown>) : {};
    const listed = Array.isArray(obj.tools) ? obj.tools.filter((t): t is string => typeof t === 'string') : [];
    return [...new Set(listed)];
  }

  /**
   * The own tools that the manifest lists, that the file does not hold, and whose folder is in
   * tools/ here but is not loaded yet. The mission waits for the restart that loads them (§A.4).
   */
  function waitingToolsOf(read: ReadShare): { id: string; actions: string[] }[] {
    const inFile = new Set(read.tools.map((t) => t.id));
    return listedToolsOf(read).flatMap((id) => {
      const name = toolName(id);
      if (name === undefined || inFile.has(id) || h.catalogs.tools.get(id) !== undefined || h.builtinToolIds().includes(id)) return [];
      if (!existsSync(join(h.paths.toolDir(name), 'tool.json'))) return [];
      let actions: string[] = [];
      try {
        const parsed = checkDeclaration(JSON.parse(readFileSync(join(h.paths.toolDir(name), 'tool.json'), 'utf8')));
        if (parsed.ok) actions = parsed.declaration.operations.map((o) => o.action);
      } catch {
        actions = [];
      }
      return [{ id, actions }];
    });
  }

  /** The tools that the manifest lists, that this agent does not have and that the file does not hold. */
  function lackingToolsOf(read: ReadShare): string[] {
    const inFile = new Set(read.tools.map((t) => t.id));
    const waiting = new Set(waitingToolsOf(read).map((t) => t.id));
    return listedToolsOf(read).filter(
      (id) => h.catalogs.tools.get(id) === undefined && !h.builtinToolIds().includes(id) && connectionNameOf(id) === undefined && !inFile.has(id) && !waiting.has(id),
    );
  }

  /** Each layer of the file, with its number of files and its size. A layer that the file lacks is marked. */
  function layersOf(read: ReadShare) {
    const count = (files: { path: string; size: number }[]) => ({ files: files.length, bytes: files.reduce((n, f) => n + f.size, 0) });
    const of = (layer: Layer) => read.files.filter((f) => layerOf(f.path) === layer);
    const toolFiles = read.tools.flatMap((t) => t.files);
    return {
      manifest: count([{ path: 'manifest.yaml', size: Buffer.byteLength(read.manifestText) }, ...read.files.filter((f) => layerOf(f.path) === 'manifest')]),
      skills: { inFile: read.contains.skills, ...count(of('skills')) },
      memory: { inFile: read.contains.memory, ...count(of('memory')) },
      data: { inFile: read.contains.data, ...count(of('data')) },
      tools: { inFile: read.tools.length > 0, ...count(toolFiles) },
    };
  }

  /**
   * Whether a mission here has the name: a loaded one, or one whose manifest is on disk and does not
   * load yet, such as a mission that waits for a restart that loads its tool.
   */
  function nameTaken(name: string): boolean {
    return h.registry.getByName(name) !== undefined || manifestsOnDisk(h.paths).some((m) => m.name === name);
  }

  /** Whether a mission here has the id: a loaded one, or a folder whose manifest has it and does not load. */
  function idTaken(id: string): boolean {
    return h.registry.get(id) !== undefined || h.paths.missionFolders.get(id) !== undefined || manifestsOnDisk(h.paths).some((m) => m.id === id);
  }

  function previewOf(read: ReadShare) {
    const takenId = idTaken(read.mission.id);
    const nameInManifest = /^name:\s*(.+)$/m.exec(read.manifestText)?.[1]?.trim().replace(/^["']|["']$/g, '') ?? read.mission.name;
    const tools = toolsOf(read);
    return {
      mission: read.mission,
      contains: read.contains,
      layers: layersOf(read),
      programVersion: read.programVersion,
      createdAt: read.createdAt,
      manifestText: read.manifestText,
      removedAllows: read.removedAllows,
      files: [
        { path: 'manifest.yaml', size: Buffer.byteLength(read.manifestText) },
        ...read.files.map((f) => ({ path: f.path, size: f.size })),
        ...read.tools.flatMap((t) => t.files.map((f) => ({ path: `tools/${t.name}/${f.path}`, size: f.size }))),
      ],
      tools,
      // Without the tools layer, these tools are not written, and the mission cannot be added (§A.4).
      withoutTools: tools.filter((t) => !t.exists).map((t) => t.id),
      // The manifest lists these tools, and neither this agent nor the file has them.
      lackingTools: lackingToolsOf(read),
      missingServers: missingServersOf(read).map((x) => ({ id: x.id, name: x.name })),
      formatVersion: read.formatVersion,
      idTaken: takenId || !isValidMissionId(read.mission.id),
      name: nameInManifest,
      nameTaken: nameTaken(nameInManifest),
    };
  }

  /** The shared file of an import: the raw bytes of a zip file, or the JSON of the older form. */
  const fileOf = (req: RouteRequest): unknown => req.bytes ?? req.body;

  /** The layers to take, from the address. Without the parameter, every layer that the file holds. */
  function layersAsked(req: RouteRequest, read: ReadShare): Record<Layer, boolean> | { error: string } {
    const raw = req.query.get('layers');
    const asked = raw === null ? null : raw.split(',').map((x) => x.trim()).filter((x) => x !== '' && x !== 'manifest');
    const unknown = (asked ?? []).filter((x) => !(LAYERS as readonly string[]).includes(x));
    if (unknown.length > 0) return { error: `The layers are skills, memory, data and tools. ${unknown.join(', ')} is not one of them.` };
    const inFile: Record<Layer, boolean> = { skills: read.contains.skills, memory: read.contains.memory, data: read.contains.data, tools: read.tools.length > 0 };
    const out = {} as Record<Layer, boolean>;
    for (const l of LAYERS) out[l] = inFile[l] && (asked === null || asked.includes(l));
    return out;
  }

  const postImportPreview: RouteHandler = (req, res) => {
    const read = readShareFile(fileOf(req));
    if (!read.ok) return fail(res, 400, read.error);
    res.json({ ok: true, preview: previewOf(read.value) });
  };

  const postImport: RouteHandler = async (req, res) => {
    const read = readShareFile(fileOf(req));
    if (!read.ok) return fail(res, 400, read.error);
    const preview = previewOf(read.value);
    const layers = layersAsked(req, read.value);
    if ('error' in layers) return fail(res, 400, layers.error);
    const asked = req.query.get('name')?.trim() ?? '';
    const name = asked !== '' ? asked : preview.name;
    // An import always makes a new mission. It never replaces one.
    if (nameTaken(name)) {
      return fail(res, 409, `The name ${name} is taken by another mission here. Choose another name.`, { nameTaken: true });
    }
    if (preview.lackingTools.length > 0) {
      return fail(res, 400, `The mission lists ${preview.lackingTools.join(', ')}, which this agent does not have and the file does not hold. Add the tool in Tools first.`, { lackingTools: preview.lackingTools });
    }
    // A taken id is never overwritten: the mission gets a new one.
    let id = read.value.mission.id;
    if (preview.idTaken) {
      do id = generateMissionId();
      while (idTaken(id));
    }
    // Each own tool that is new here is code. The user types the ids of these tools to confirm (§5.2).
    // Without the tools layer, no tool is written, and a mission that needs a new one is refused.
    const tools = preview.tools;
    const fresh = layers.tools ? tools.filter((t) => !t.exists) : [];
    if (!layers.tools && preview.withoutTools.length > 0) {
      return fail(res, 400, `The mission lists ${preview.withoutTools.join(', ')}, which this agent does not have. Tick the tools to add them with the mission, or add them in Tools first.`, { withoutTools: preview.withoutTools });
    }
    const broken = fresh.filter((t) => t.problems.length > 0);
    if (broken.length > 0) return fail(res, 400, `The tool ${broken[0]?.id} in the file cannot be added: ${broken[0]?.problems.join(' ')}`);
    const typed = (req.query.get('confirmTools') ?? '').split(',').map((x) => x.trim()).filter((x) => x !== '');
    const want = fresh.map((t) => t.id).sort();
    if (fresh.length > 0 && JSON.stringify([...typed].sort()) !== JSON.stringify(want)) {
      return fail(res, 400, `Type the id of each new tool to confirm: ${want.join(', ')}.`, { needsTools: want });
    }
    const statusInFile = /^status:\s*(\w+)/m.exec(read.value.manifestText)?.[1];
    const text = setManifestKeys(read.value.manifestText, { id, name, version: 1, status: statusInFile === 'frozen' ? 'frozen' : 'active' });
    const taken = (f: { path: string }) => {
      const layer = layerOf(f.path);
      return layer === 'manifest' || (layer !== 'tools' && layers[layer]);
    };
    const files = read.value.files.filter(taken);
    const written: string[] = [];
    for (const t of fresh) {
      const toolFiles = read.value.tools.find((x) => x.id === t.id)?.files ?? [];
      const done = installTool(h.paths, t.name, { files: toolFiles }, fingerprintOfContents(toolFiles));
      if (!done.ok) {
        for (const n of written) rmSync(h.paths.toolDir(n), { recursive: true, force: true });
        return fail(res, 400, `The tool ${t.id} could not be written, so the mission was not added: ${done.error}`);
      }
      written.push(t.name);
    }
    // A tool that is not loaded yet loads at the next start. The mission waits for it (§A.4).
    const pendingTools = [
      ...tools.filter((t) => (t.exists || layers.tools) && h.catalogs.tools.get(t.id) === undefined).map((t) => ({ id: t.id, actions: t.actions })),
      // An own tool whose folder is here and waits for a restart, which the file does not hold.
      ...waitingToolsOf(read.value),
      // An MCP server that is not connected here: the mission loads once the user connects it (§5.2).
      ...missingServersOf(read.value).map((x) => ({ id: x.id, actions: x.actions })),
    ];
    const undoTools = () => {
      for (const n of written) rmSync(h.paths.toolDir(n), { recursive: true, force: true });
    };
    const stage = mkdtempSync(join(h.paths.stateDir, 'import-'));
    let added: Manifest;
    try {
      const head = files.filter((f) => f.path === 'README.md' || f.path.startsWith('skills/'));
      writeSharedFiles(stage, [{ path: 'manifest.yaml', content: Buffer.from(text) }, ...head]);
      try {
        added = h.registry.install(stage, { pendingTools });
      } catch (err) {
        undoTools();
        return registryFail(res, err, 'The mission');
      }
      const rest = files.filter((f) => f.path.startsWith('memory/') || f.path.startsWith('data/'));
      try {
        // The install wrote an empty memory index, which the shared index replaces.
        writeSharedFiles(h.paths.missionDir(added.id), rest, new Set(['memory/MEMORY.md']));
      } catch (err) {
        await removeMission(added).catch(() => undefined);
        undoTools();
        return fail(res, 400, `The memory and the data could not be written, so the mission was not added: ${errorText(err)}`);
      }
    } finally {
      rmSync(stage, { recursive: true, force: true });
    }
    const allows = read.value.removedAllows;
    const took = ['the manifest', ...LAYERS.filter((l) => layers[l]).map((l) => `the ${l}`)];
    const left = LAYERS.filter((l) => preview.layers[l].inFile && !layers[l]);
    record(
      'add-from-file',
      added.id,
      `Added the mission ${added.name} from a shared file, with ${took.join(', ')}: ${files.length + 1} file(s).` +
        (left.length > 0 ? ` Left out ${left.map((l) => `the ${l}`).join(', ')}.` : '') +
        (id !== read.value.mission.id ? ` It got the new id ${id}.` : '') +
        (allows.length > 0 ? ` Removed gate:allow for ${allows.join(', ')}.` : '') +
        (written.length > 0 ? ` Added the own tools ${fresh.map((t) => t.id).join(', ')}, which load at the next start.` : '') +
        (tools.some((t) => t.exists) ? ` Kept the tools that this agent has: ${tools.filter((t) => t.exists).map((t) => t.id).join(', ')}.` : '') +
        (preview.missingServers.length > 0 ? ` It loads once these MCP servers are connected: ${preview.missingServers.map((x) => x.name).join(', ')}.` : ''),
    );
    for (const t of fresh) {
      h.recordChange({ source: 'settings', section: 'tools', action: 'add-from-mission-file', target: t.id, summary: `Added the own tool ${t.id} with the mission ${name}. It loads at the next start.` });
    }
    const notice = await changed();
    res.json({
      ok: true,
      mission: summaryOf(added),
      layers,
      removedAllows: allows,
      newId: id !== read.value.mission.id,
      notice: notice ?? null,
      toolsAdded: fresh.map((t) => t.id),
      toolsKept: tools.filter((t) => t.exists).map((t) => t.id),
      missingServers: preview.missingServers,
      // Only an own tool waits for a restart. An MCP server loads when it is connected.
      restart: pendingTools.length > preview.missingServers.length,
    });
  };

  // Paths without a mission id come first, so "import" and "library" are never read as an id.
  return [
    { method: 'GET', path: '/api/settings/missions', handler: getList },
    { method: 'POST', path: '/api/settings/missions', handler: postCreate },
    { method: 'POST', path: '/api/settings/missions/library/add', handler: postLibraryAdd },
    { method: 'POST', path: '/api/settings/missions/import/preview', handler: postImportPreview, maxBodyBytes: IMPORT_BODY_BYTES, rawBody: IMPORT_RAW_BODY },
    { method: 'POST', path: '/api/settings/missions/import', handler: postImport, maxBodyBytes: IMPORT_BODY_BYTES, rawBody: IMPORT_RAW_BODY },
    { method: 'GET', path: '/api/settings/missions/:id', handler: getOne },
    { method: 'POST', path: '/api/settings/missions/:id/edit', handler: postEdit },
    { method: 'POST', path: '/api/settings/missions/:id/text', handler: postText },
    { method: 'POST', path: '/api/settings/missions/:id/status', handler: postStatus },
    { method: 'POST', path: '/api/settings/missions/:id/stop', handler: postStop },
    { method: 'POST', path: '/api/settings/missions/:id/new-session', handler: postNewSession },
    { method: 'POST', path: '/api/settings/missions/:id/remove', handler: postRemove },
    { method: 'POST', path: '/api/settings/missions/:id/share', handler: postShare },
    { method: 'POST', path: '/api/settings/missions/:id/transfer', handler: postTransfer },
  ];
}
