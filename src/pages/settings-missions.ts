import { existsSync, mkdtempSync, rmSync } from 'node:fs';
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
  MAX_SHARE_FILE_BYTES,
  MAX_SHARED_CONTENT_BYTES,
  MAX_SHARED_FILES,
  ownToolsOf,
  readShareFile,
  setManifestKeys,
  shareList,
  writeSharedFiles,
  type ReadShare,
  type SharedTool,
} from './mission-file.js';
import { manifestsOnDisk } from './tool-missions.js';
import YAML from 'yaml';
import { connectionNameOf } from '../tools/mcp/index.js';
import { installTool } from './tool-file.js';
import { checkDeclaration } from '../tools/own/format.js';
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
 * The body of an import is the shared file itself, which is JSON. The page sends the file the user
 * chose as it is, and the name of the new mission in the address.
 */
export const IMPORT_BODY_BYTES = MAX_SHARE_FILE_BYTES;

const STATUSES: MissionStatus[] = ['active', 'frozen', 'archived'];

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
    return {
      id: m.id,
      name: m.name,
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
    return {
      removed: [
        `The folder missions/${m.id}/, with the manifest, ${count('skills')} skill file(s), ${count('memory')} memory file(s) and ${count('data')} data file(s).`,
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
      missions: h.registry.list().map(summaryOf),
      errors: h.registry.errors(),
      catalog: catalog(),
      library: library(),
      limits: { fileBytes: MAX_SHARE_FILE_BYTES, contentBytes: MAX_SHARED_CONTENT_BYTES, files: MAX_SHARED_FILES },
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
    if (refuseSystem(m, res, 'removed')) return;
    if (bodyObject(req.body)?.name !== m.name) return fail(res, 400, `Type the name of the mission, ${m.name}, to remove it.`);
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
    const choice = { memory: body?.memory === true, data: body?.data === true, tools: body?.tools === true };
    const built = buildShareFile(h.paths, m, choice, programVersion() ?? 'unknown', now());
    if (!built.ok) return fail(res, 400, built.error);
    // Only the download of step 1 of a transfer opens step 2. A plain share removes nothing.
    const tools = choice.tools ? ownToolsOf(h.paths, m) : [];
    if (body?.transfer === true) shared.set(m.id, { at: now().getTime(), tools });
    const parts = [
      'the manifest',
      'the skills',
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
      return fail(res, 409, 'Do step 1 first: download the file for the transfer. A transfer removes the mission only after that download, in the last 30 minutes.');
    }
    if (body?.saved !== true) return fail(res, 400, 'Confirm that the shared file is saved.');
    if (body?.name !== m.name) return fail(res, 400, `Type the name of the mission, ${m.name}, to remove it here.`);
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

  function previewOf(read: ReadShare) {
    const takenId = h.registry.get(read.mission.id) !== undefined || existsSync(h.paths.missionDir(read.mission.id));
    const nameInManifest = /^name:\s*(.+)$/m.exec(read.manifestText)?.[1]?.trim().replace(/^["']|["']$/g, '') ?? read.mission.name;
    return {
      mission: read.mission,
      contains: read.contains,
      programVersion: read.programVersion,
      createdAt: read.createdAt,
      manifestText: read.manifestText,
      removedAllows: read.removedAllows,
      files: [
        { path: 'manifest.yaml', size: Buffer.byteLength(read.manifestText) },
        ...read.files.map((f) => ({ path: f.path, size: f.size })),
        ...read.tools.flatMap((t) => t.files.map((f) => ({ path: `tools/${t.name}/${f.path}`, size: f.size }))),
      ],
      tools: toolsOf(read),
      missingServers: missingServersOf(read).map((x) => ({ id: x.id, name: x.name })),
      formatVersion: read.formatVersion,
      idTaken: takenId || !isValidMissionId(read.mission.id),
      name: nameInManifest,
      nameTaken: h.registry.getByName(nameInManifest) !== undefined,
    };
  }

  const postImportPreview: RouteHandler = (req, res) => {
    const read = readShareFile(req.body);
    if (!read.ok) return fail(res, 400, read.error);
    res.json({ ok: true, preview: previewOf(read.value) });
  };

  const postImport: RouteHandler = async (req, res) => {
    const read = readShareFile(req.body);
    if (!read.ok) return fail(res, 400, read.error);
    const preview = previewOf(read.value);
    const asked = req.query.get('name')?.trim() ?? '';
    const name = asked !== '' ? asked : preview.name;
    if (h.registry.getByName(name) !== undefined) {
      return fail(res, 409, `The name ${name} is taken by another mission here. Choose another name.`, { nameTaken: true });
    }
    // A taken id is never overwritten: the mission gets a new one.
    let id = read.value.mission.id;
    if (preview.idTaken) {
      do id = generateMissionId();
      while (h.registry.get(id) !== undefined || existsSync(h.paths.missionDir(id)));
    }
    // Each own tool that is new here is code. The user types the ids of these tools to confirm (§5.2).
    const tools = preview.tools;
    const fresh = tools.filter((t) => !t.exists);
    const broken = fresh.filter((t) => t.problems.length > 0);
    if (broken.length > 0) return fail(res, 400, `The tool ${broken[0]?.id} in the file cannot be added: ${broken[0]?.problems.join(' ')}`);
    const typed = (req.query.get('confirmTools') ?? '').split(',').map((x) => x.trim()).filter((x) => x !== '');
    const want = fresh.map((t) => t.id).sort();
    if (fresh.length > 0 && JSON.stringify([...typed].sort()) !== JSON.stringify(want)) {
      return fail(res, 400, `Type the id of each new tool to confirm: ${want.join(', ')}.`, { needsTools: want });
    }
    const statusInFile = /^status:\s*(\w+)/m.exec(read.value.manifestText)?.[1];
    const text = setManifestKeys(read.value.manifestText, { id, name, version: 1, status: statusInFile === 'frozen' ? 'frozen' : 'active' });
    const written: string[] = [];
    for (const t of fresh) {
      const files = read.value.tools.find((x) => x.id === t.id)?.files ?? [];
      const done = installTool(h.paths, t.name, { files }, fingerprintOfContents(files));
      if (!done.ok) {
        for (const name of written) rmSync(h.paths.toolDir(name), { recursive: true, force: true });
        return fail(res, 400, `The tool ${t.id} could not be written, so the mission was not added: ${done.error}`);
      }
      written.push(t.name);
    }
    // A tool that is not loaded yet loads at the next start. The mission waits for it (§A.4).
    const pendingTools = [
      ...tools.filter((t) => h.catalogs.tools.get(t.id) === undefined).map((t) => ({ id: t.id, actions: t.actions })),
      // An MCP server that is not connected here: the mission loads once the user connects it (§5.2).
      ...missingServersOf(read.value).map((x) => ({ id: x.id, actions: x.actions })),
    ];
    const undoTools = () => {
      for (const name of written) rmSync(h.paths.toolDir(name), { recursive: true, force: true });
    };
    const stage = mkdtempSync(join(h.paths.stateDir, 'import-'));
    let added: Manifest;
    try {
      const head = read.value.files.filter((f) => f.path === 'README.md' || f.path.startsWith('skills/'));
      writeSharedFiles(stage, [{ path: 'manifest.yaml', content: Buffer.from(text) }, ...head]);
      try {
        added = h.registry.install(stage, { pendingTools });
      } catch (err) {
        undoTools();
        return registryFail(res, err, 'The mission');
      }
      const rest = read.value.files.filter((f) => f.path.startsWith('memory/') || f.path.startsWith('data/'));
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
    record(
      'add-from-file',
      added.id,
      `Added the mission ${added.name} from a shared file, with ${read.value.files.length + 1} file(s).` +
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
    { method: 'POST', path: '/api/settings/missions/import/preview', handler: postImportPreview, maxBodyBytes: IMPORT_BODY_BYTES },
    { method: 'POST', path: '/api/settings/missions/import', handler: postImport, maxBodyBytes: IMPORT_BODY_BYTES },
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
