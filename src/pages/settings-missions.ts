import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { EFFORTS } from '../config/index.js';
import type { Harness } from '../harness/index.js';
import { findLibraryMission, readLibrary } from '../library/library.js';
import {
  accessLines,
  actionLabel,
  convertLegacy,
  gateState,
  isChangingAction,
  isLegacyManifest,
  operationState,
  strictestGate,
  type AccessChange,
  type AccessState,
  type OperationsOf,
} from '../manifest/access.js';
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
import { alwaysAsks } from '../safety/index.js';
import type { Manifest, ManifestDraft, MissionId, MissionStatus, ToolOperation } from '../types.js';
import { nextTimerRun } from './dashboard-data.js';
import { bodyObject, errorText, fail } from './http.js';
import {
  buildShareFile,
  LAYER_WORDS,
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
import { manifestsOnDisk, toolEntryId } from './tool-missions.js';

/** The files of a skill of the library in a shared mission, relative to the skill's folder. */
type SharedLibrarySkillFiles = { path: string; size: number; content: Buffer }[];
import YAML from 'yaml';
import { connectionNameOf } from '../tools/mcp/index.js';
import { DRIVE_CHANGED_TRIGGER_ID, driveAccountOf, SERVICE_TOOLS, serviceActionOf, serviceToolOf, type ServiceTool } from '../integrations/google/index.js';
import { X_POSTS_TOOL } from '../integrations/x/index.js';
import { installTool } from './tool-file.js';
import { checkDeclaration, toolName } from '../tools/own/format.js';
import { fingerprintOfContents } from '../tools/own/folder.js';
import type { PageRoute } from './setup-routes.js';
import { sendBuiltShare } from './share-file.js';
import { missionSkills, ownSkillNames, setSkillAccess, SkillAccessError } from './skill-access.js';
import { checkSkillText, installSkill, isSkillName, MAX_SKILL_BYTES, MAX_SKILL_FILES, readLibrarySkill, SKILL_FILE, skillFingerprint, skillNameProblem } from '../skills/index.js';
import { AccessError, accessLocked, applyAccess, applyFolders, foldersFor, newChangingAllows, offeredTo, operationsFor, operationsOf, parseChanges, parseFolders } from './tool-access.js';
import { buildAccessTree } from './access-tree.js';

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

type ToolKind = 'builtin' | 'own' | 'mcp' | 'integration';
/** The order of the groups of the Access tab. */
const KIND_ORDER: readonly ToolKind[] = ['builtin', 'own', 'mcp', 'integration'];

/**
 * The shortcuts of the Access tab for one tool: `reads` sets every reading operation to Allowed and
 * every changing one to Off, `changes-ask` sets the reading ones to Allowed and the changing ones to
 * Ask, and `off` sets every operation to Off.
 */
export const SHORTCUTS = ['reads', 'changes-ask', 'off'] as const;
type Shortcut = (typeof SHORTCUTS)[number];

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

/**
 * The actions that `next` allows with no approval, that change something, and that `before` does not
 * allow. A legacy manifest is converted first, as the registry converts it, so an operation that only
 * reads and gets `gate:allow` from the old default is not named. An action that no listed tool
 * declares counts as changing (§D.3).
 */
export function changingAllows(before: Manifest, next: Manifest, ops: OperationsOf): string[] {
  const b = convertLegacy(before, ops).manifest;
  const n = convertLegacy(next, ops).manifest;
  const out = new Set<string>();
  for (const g of n.gates) {
    if (g.use !== 'gate:allow' || gateState(n.gates, g.for) !== 'allowed' || !isChangingAction(n, g.for, ops)) continue;
    const had = gateState(b.gates, g.for) === 'allowed' && b.tools.some((t) => (ops(t) ?? []).some((o) => o.action === g.for));
    if (!had) out.add(g.for);
  }
  return [...out];
}

/**
 * The fields of a form of the page, as a draft of the registry. Null means "not set". The form has
 * no tools and no gates: the Access tab sets them (§5.2). A form that sends them is not followed.
 */
function draftOf(input: Record<string, unknown>): Partial<ManifestDraft> {
  const out: Record<string, unknown> = {};
  for (const key of ['name', 'description', 'triggers', 'signals', 'model', 'effort', 'limits'] as const) {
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
      share: shareList(h.paths, m.id, { memory: true, data: true, tools: true, librarySkills: true }, m.tools, m.skills ?? []),
      librarySkills: m.skills ?? [],
      ownTools: ownToolsOf(h.paths, m),
      catalog: catalog(),
    });
  };

  // ------------------------------------------------------------ add

  const postCreate: RouteHandler = async (req, res) => {
    const body = bodyObject(req.body);
    const input = bodyObject(body?.manifest);
    if (input === undefined) return fail(res, 400, 'The body must be {"manifest": {...}}.');
    // A new mission starts with no tool. The user gives it access in the Access tab (§5.2).
    const draft = draftOf(input);
    let created: Manifest;
    try {
      created = h.registry.create({ signals: [], triggers: [], ...draft, tools: [], gates: [] } as ManifestDraft);
    } catch (err) {
      return registryFail(res, err, 'The mission');
    }
    record('create', created.id, `Created the mission ${created.name}. It has no tools yet.`);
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
      // A mission of the library comes as it is published. The registry refuses a gate:allow of a changing operation in it.
      added = h.registry.install(found.dir, { access: { kind: 'keep' } });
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
    // The patch has no tools and no gates, so the ones of the manifest stay as they are.
    const patch = draftOf(input);
    let edited: Manifest;
    try {
      edited = h.registry.edit(m.id, patch, { systemFile: true });
    } catch (err) {
      return registryFail(res, err, 'The change');
    }
    if (edited.version === m.version) return res.json({ ok: true, unchanged: true, mission: summaryOf(edited) });
    record('edit', m.id, `Edited ${edited.name} with the form. Now version ${edited.version}.`);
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
    // The registry checks the whole text. The page first learns whether it allows a changing operation with no approval.
    const parsed = parseManifest(text, 'manifest.yaml');
    if (parsed.ok) {
      const allows = changingAllows(m, parsed.manifest, operationsOf(h));
      if (allows.length > 0 && body?.confirmAllow !== true) {
        return fail(res, 409, 'The change allows an operation that changes something, with no approval. Confirm it first.', { needsConfirm: true, allows });
      }
    }
    let edited: Manifest;
    try {
      edited = h.registry.editText(m.id, text, { systemFile: true });
    } catch (err) {
      return registryFail(res, err, 'The text');
    }
    if (edited.version === m.version) return res.json({ ok: true, unchanged: true, mission: summaryOf(edited) });
    const allows = changingAllows(m, edited, operationsOf(h));
    record('edit-text', m.id, `Edited ${edited.name} as text. Now version ${edited.version}.${allows.length > 0 ? ` Allowed with no approval: ${allows.join(', ')}.` : ''}`);
    const notice = await changed();
    res.json({ ok: true, mission: summaryOf(edited), notice: notice ?? null });
  };

  // ------------------------------------------------------------ access

  /** The kind of a tool of the library, for the groups of the Access tab. */
  function kindOf(id: string): ToolKind {
    if (h.builtinToolIds().includes(id)) return 'builtin';
    const google = serviceToolOf(id);
    if (google !== undefined && h.google.integration.manager.list().some((s) => s.name === google.account)) return 'integration';
    const xAccount = X_POSTS_TOOL.accountOf(id);
    if (xAccount !== undefined && h.x.integration.manager.list().some((s) => s.name === xAccount)) return 'integration';
    return connectionNameOf(id) !== undefined ? 'mcp' : 'own';
  }

  /** The address of the page of a tool in the library. */
  function linkOf(id: string, kind: ToolKind): string | null {
    if (kind === 'integration') {
      const xAccount = X_POSTS_TOOL.accountOf(id);
      return xAccount !== undefined ? `/settings/library/integrations/x/${xAccount}` : `/settings/library/integrations/google/${serviceToolOf(id)?.account ?? ''}`;
    }
    const name = kind === 'mcp' ? connectionNameOf(id) : toolName(id);
    if (name === undefined) return null;
    return kind === 'mcp' ? `/settings/library/mcp/${name}` : `/settings/library/tools/${name}`;
  }

  /**
   * The access of a mission to every tool that it may be given, grouped by kind (§5.2). A tool that
   * the manifest lists and that this agent does not have now, such as an own tool that waits for a
   * restart, is named apart: every operation of it is off.
   */
  function accessOf(m: Manifest) {
    const tools = h.catalogs.tools;
    const converted = convertLegacy(m, operationsOf(h)).manifest;
    const rows = tools
      .toolIds()
      .filter((id) => offeredTo(h, m, id))
      .map((id) => {
        const def = tools.get(id);
        const kind = kindOf(id);
        return {
          id,
          kind,
          link: linkOf(id, kind),
          listed: m.tools.includes(id),
          locked: accessLocked(h, m, id),
          blocked: def?.blocked ?? null,
          folders: foldersFor(h, m, id),
          operations: operationsFor(h, m, id, def?.operations ?? []).map((o) => ({
            ...o,
            // A gate:deny written by hand shows as Off. Its note stays until the operation is switched on.
            denied: strictestGate(converted.gates, o.action)?.kind === 'gate:deny',
          })),
        };
      })
      .sort((a, b) => KIND_ORDER.indexOf(a.kind) - KIND_ORDER.indexOf(b.kind) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    const unknown = m.tools
      .filter((id) => tools.get(id) === undefined)
      .map((id) => {
        const kind = kindOf(id);
        return { id, kind, link: linkOf(id, kind) };
      });
    return {
      locked: editable(m.id) ? null : 'This system mission is part of the program. The page shows its access and changes nothing of it.',
      legacy: isLegacyManifest(m),
      tree: buildAccessTree(h, m),
      tools: rows,
      unknown,
    };
  }

  /** The changes of a shortcut of the Access tab for one tool. */
  function shortcutChanges(ops: readonly ToolOperation[], shortcut: Shortcut): AccessChange[] {
    const effects = new Map<string, 'read' | 'change'>();
    for (const o of ops) if (effects.get(o.action) !== 'change') effects.set(o.action, o.effect);
    return [...effects].map(([action, effect]) => {
      if (shortcut === 'off') return { action, state: 'off' as const };
      if (effect === 'read') return { action, state: 'allowed' as const };
      return { action, state: shortcut === 'reads' ? ('off' as const) : ('ask' as const) };
    });
  }

  const getAccess: RouteHandler = (req, res) => {
    const m = missionOf(req, res);
    if (m === undefined) return;
    res.json({ mission: summaryOf(m), access: accessOf(m), skills: missionSkills(h, m) });
  };

  /** Switches one skill of the library On or Off for the mission (§5.2). It applies at once, also to a run in progress. */
  const postSkill: RouteHandler = async (req, res) => {
    const m = missionOf(req, res);
    if (m === undefined) return;
    const body = bodyObject(req.body);
    if (typeof body?.skill !== 'string' || !isSkillName(body.skill) || typeof body.on !== 'boolean') {
      return fail(res, 400, 'The body must be {"skill": "<name of a skill of the library>", "on": true or false}.');
    }
    try {
      const done = await setSkillAccess(h, m.id, body.skill, body.on, 'missions');
      res.json({ ok: true, changed: done.changed, mission: summaryOf(done.manifest), skills: missionSkills(h, done.manifest) });
    } catch (err) {
      if (err instanceof SkillAccessError) return fail(res, 409, err.message);
      return registryFail(res, err, 'The change of the skills');
    }
  };

  /**
   * Copies one of the mission's own skills to the library, under the same name (§5.2). The name
   * must be free there. The mission keeps its own copy, and no mission gets the copy.
   */
  const postSkillCopy: RouteHandler = (req, res) => {
    const m = missionOf(req, res);
    if (m === undefined) return;
    const skill = bodyObject(req.body)?.skill;
    if (typeof skill !== 'string' || !ownSkillNames(h, m.id).includes(skill)) return fail(res, 404, `${displayName(m)} has no own skill named ${String(skill)}.`);
    const nameIssue = skillNameProblem(skill);
    if (nameIssue !== undefined) return fail(res, 400, `The skill cannot be copied under its name ${skill}. ${nameIssue} Rename its folder first.`);
    if (existsSync(h.paths.librarySkillDir(skill))) return fail(res, 409, `The library has a skill named ${skill} already. Nothing was copied.`);
    const source = join(h.paths.skillsDir(m.id), skill);
    const check = readLibrarySkill(source, skill);
    if (check.problems.length > 0) return fail(res, 400, 'The skill cannot go to the library as it is.', { problems: check.problems });
    const done = installSkill(h.paths, skill, { dir: source });
    if (!done.ok) return fail(res, 400, done.error);
    h.recordChange({
      source: 'settings',
      section: 'skills',
      action: 'copy-to-library',
      target: skill,
      summary: `Copied the skill ${skill} of ${displayName(m)} to the library, with ${done.value.files} file(s). The mission keeps its own copy, and no mission has the copy in the library yet.`,
    });
    res.json({ ok: true, name: skill, skills: missionSkills(h, m) });
  };

  const postAccess: RouteHandler = async (req, res) => {
    const m = missionOf(req, res);
    if (m === undefined) return;
    const body = bodyObject(req.body);
    const toolId = body?.toolId;
    if (typeof toolId !== 'string' || toolId === '') {
      return fail(res, 400, 'The body must be {"toolId": "tool:<name>", "changes": [{"action", "state"}]}, or {"toolId", "shortcut"}.');
    }
    const def = h.catalogs.tools.get(toolId);
    if (def === undefined || !offeredTo(h, m, toolId)) return fail(res, 404, `There is no tool ${toolId} that ${displayName(m)} can be given now.`);
    const locked = accessLocked(h, m, toolId);
    if (locked !== null) return fail(res, 409, `${displayName(m)}: ${locked} Its access cannot be changed here.`);
    let changes: AccessChange[];
    try {
      if (body?.shortcut !== undefined) {
        if (!(SHORTCUTS as readonly unknown[]).includes(body.shortcut)) throw new AccessError(`The shortcut must be one of ${SHORTCUTS.join(', ')}.`);
        changes = shortcutChanges(def.operations, body.shortcut as Shortcut);
      } else {
        changes = parseChanges(body?.changes);
      }
    } catch (err) {
      if (err instanceof AccessError) return fail(res, 400, err.message, { problems: err.problems });
      throw err;
    }
    const allows = newChangingAllows(h, m, toolId, changes);
    if (allows.length > 0 && body?.confirmAllow !== true) {
      return fail(res, 409, 'The change allows an operation that changes something, with no approval. Confirm it first.', { needsConfirm: true, allows });
    }
    let result: Awaited<ReturnType<typeof applyAccess>>;
    try {
      result = await applyAccess(h, m.id, toolId, changes, 'missions');
    } catch (err) {
      if (err instanceof AccessError) return fail(res, 400, err.message, { problems: err.problems });
      return registryFail(res, err, 'The change of access');
    }
    const after = h.registry.get(m.id) ?? result.manifest;
    res.json({
      ok: true,
      unchanged: result.manifest.version === m.version,
      changes: result.changes,
      added: result.added,
      removed: result.removed,
      mission: summaryOf(after),
      access: accessOf(after),
      skills: missionSkills(h, after),
    });
  };

  /** Sets the folders of the mission for one Drive tool (§A.6). It applies at the next call of the tool, also in a run in progress. */
  const postFolders: RouteHandler = async (req, res) => {
    const m = missionOf(req, res);
    if (m === undefined) return;
    const body = bodyObject(req.body);
    const toolId = body?.toolId;
    if (typeof toolId !== 'string' || toolId === '') return fail(res, 400, 'The body must be {"toolId": "tool:drive_<account>", "folders": {"<key>": "off" | "read" | "write"}}.');
    let result: Awaited<ReturnType<typeof applyFolders>>;
    try {
      result = await applyFolders(h, m.id, toolId, parseFolders(body?.folders), 'missions');
    } catch (err) {
      if (err instanceof AccessError) return fail(res, 400, err.message, { problems: err.problems });
      return registryFail(res, err, 'The change of the folders');
    }
    const after = h.registry.get(m.id) ?? result.manifest;
    res.json({ ok: true, unchanged: result.manifest.version === m.version, changes: result.changes, mission: summaryOf(after), access: accessOf(after), skills: missionSkills(h, after) });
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
    const choice = { skills: body?.skills !== false, librarySkills: body?.librarySkills !== false, memory: body?.memory === true, data: body?.data === true, tools: body?.tools === true };
    const built = buildShareFile(h.paths, m, choice, programVersion() ?? 'unknown', now());
    if (!built.ok) return fail(res, 400, built.error);
    // Only the download of step 1 of a transfer opens step 2. A plain share removes nothing.
    const tools = choice.tools ? ownToolsOf(h.paths, m) : [];
    if (body?.transfer === true) shared.set(m.id, { at: now().getTime(), tools });
    const parts = [
      'the manifest',
      ...(choice.skills ? ['the skills'] : []),
      ...(choice.librarySkills && (m.skills ?? []).length > 0 ? [`the skills of the library ${(m.skills ?? []).join(', ')}`] : []),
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
      const operations: ToolOperation[] = parsed.ok ? parsed.declaration.operations.map((o) => ({ action: o.action, effect: o.effect })) : [];
      return {
        id: t.id,
        name: t.name,
        files: t.files.map((f) => ({ path: f.path, size: f.size })),
        exists,
        problems: exists ? [] : problems,
        actions: operations.map((o) => o.action),
        operations,
        declarationText: decl?.content.toString('utf8') ?? null,
      };
    });
  }

  type FileTool = ReturnType<typeof toolsOf>[number];

  /** The keys of the manifest of a shared file, read loosely: the checks of the registry come at the import. */
  function plainManifestOf(read: ReadShare): Record<string, unknown> {
    try {
      const plain: unknown = YAML.parse(read.manifestText);
      return plain !== null && typeof plain === 'object' ? (plain as Record<string, unknown>) : {};
    } catch {
      return {};
    }
  }

  /**
   * The MCP servers that the shared mission lists and that are not connected here. A shared file
   * never carries a connection (§5.2). A mission that keeps such a tool loads once the user connects
   * each of them. Their actions come from the gates of the file, and count as changing.
   */
  function missingServersOf(read: ReadShare): { id: string; name: string; actions: string[] }[] {
    const obj = plainManifestOf(read);
    const tools = Array.isArray(obj.tools) ? obj.tools.flatMap((t) => toolEntryId(t) ?? []) : [];
    const gates = Array.isArray(obj.gates) ? obj.gates : [];
    const connected = new Set(h.mcp.state().connections.map((c) => c.name));
    return [...new Set(tools)].flatMap((id) => {
      const name = connectionNameOf(id);
      if (name === undefined || connected.has(name)) return [];
      const prefix = `action:mcp_${name}.`;
      const actions = gates
        .map((g) => (g !== null && typeof g === 'object' ? (g as Record<string, unknown>).for : undefined))
        .filter((a): a is string => typeof a === 'string' && a.startsWith(prefix));
      return [{ id, name, actions: [...new Set(actions)] }];
    });
  }

  /** The tool ids that the manifest of a shared file lists. */
  function listedToolsOf(read: ReadShare): string[] {
    const obj = plainManifestOf(read);
    // A tool in the mapping form counts by its id. Its settings never arrive (§A.6).
    const listed = Array.isArray(obj.tools) ? obj.tools.flatMap((t) => toolEntryId(t) ?? []) : [];
    return [...new Set(listed)];
  }

  /**
   * A family of account tools for the import of a shared mission: the services of the Google
   * accounts (§A.6) or the posts tool of the X accounts (§A.7). Each family is mapped on its own,
   * with its own field of the address: `accounts` for Google and `xAccounts` for X.
   */
  interface AccountFamily {
    /** The word for the user: `Google` or `X`. */
    word: string;
    query: string;
    tools: readonly FamilyTool[];
    actionOf(action: string): { st: FamilyTool; account: string; op: string } | undefined;
    /** The accounts of this agent that a shared mission can be given, with the tools that are in the catalog. */
    here(): { name: string; address: string | null; services: { id: string; title: string; level: string }[] }[];
  }
  type FamilyTool = Pick<ServiceTool, 'toolId' | 'accountOf' | 'action' | 'triggerIds' | 'readOperation'> & { service: { id: string; title: string } };

  const toolOfFamily = (f: AccountFamily, id: string): { st: FamilyTool; account: string } | undefined => {
    for (const st of f.tools) {
      const account = st.accountOf(id);
      if (account !== undefined) return { st, account };
    }
    return undefined;
  };
  const triggerOfFamily = (f: AccountFamily, use: string): FamilyTool | undefined => f.tools.find((st) => st.triggerIds.includes(use));

  /** The tool of a service of an account of this agent, when it is in the catalog. */
  const toolHere = (st: FamilyTool, account: string) => h.catalogs.tools.get(st.toolId(account));

  const GOOGLE_FAMILY: AccountFamily = {
    word: 'Google',
    query: 'accounts',
    tools: SERVICE_TOOLS,
    actionOf: serviceActionOf,
    here: () =>
      h.google.integration.manager.list().flatMap((s) => {
        if (!s.ok) return [];
        const services = SERVICE_TOOLS.filter((st) => (s.account.services[st.service.id] ?? 'off') !== 'off' && toolHere(st, s.name) !== undefined).map((st) => ({ id: st.service.id, title: st.service.title, level: s.account.services[st.service.id] ?? 'off' }));
        return services.length === 0 ? [] : [{ name: s.name, address: s.account.address, services }];
      }),
  };

  const X_FAMILY: AccountFamily = {
    word: 'X',
    query: 'xAccounts',
    tools: [X_POSTS_TOOL],
    actionOf: (action) => {
      const found = X_POSTS_TOOL.actionOf(action);
      return found === undefined ? undefined : { st: X_POSTS_TOOL, ...found };
    },
    here: () =>
      h.x.integration.manager.list().flatMap((s) => {
        if (!s.ok || s.account.level === 'off' || toolHere(X_POSTS_TOOL, s.name) === undefined) return [];
        return [{ name: s.name, address: s.account.username !== null ? `@${s.account.username}` : null, services: [{ id: X_POSTS_TOOL.service.id, title: X_POSTS_TOOL.service.title, level: s.account.level }] }];
      }),
  };

  const FAMILIES = [GOOGLE_FAMILY, X_FAMILY];

  /**
   * The accounts of a family that the shared mission uses, by their name in the file: from the tools
   * that it lists (such as Gmail, Google Calendar and Google Drive) and from its subscriptions to their
   * triggers (§A.6, §A.7). A shared file never carries an account. The user picks an account of this
   * agent for each one, or none, and the choice applies to every service of that account.
   */
  function fileAccountsOf(read: ReadShare, f: AccountFamily = GOOGLE_FAMILY): { name: string; tools: string[]; triggers: number }[] {
    const obj = plainManifestOf(read);
    const out = new Map<string, { name: string; tools: string[]; triggers: number }>();
    for (const id of listedToolsOf(read)) {
      const found = toolOfFamily(f, id);
      if (found === undefined) continue;
      const x = out.get(found.account) ?? { name: found.account, tools: [], triggers: 0 };
      x.tools.push(id);
      out.set(found.account, x);
    }
    const triggerIds = f.tools.flatMap((st) => st.triggerIds);
    for (const t of Array.isArray(obj.triggers) ? obj.triggers : []) {
      if (t === null || typeof t !== 'object') continue;
      const sub = t as Record<string, unknown>;
      if (typeof sub.use !== 'string' || !triggerIds.includes(sub.use) || typeof sub.account !== 'string') continue;
      const x = out.get(sub.account) ?? { name: sub.account, tools: [], triggers: 0 };
      x.triggers++;
      out.set(sub.account, x);
    }
    return [...out.values()];
  }

  /** The account picked for each account of the file, from the address: "work:mine,home:" means work to mine, home to none. None by default. */
  function accountsAsked(req: RouteRequest, read: ReadShare, f: AccountFamily = GOOGLE_FAMILY): Map<string, string | null> | { error: string } {
    const inFile = fileAccountsOf(read, f);
    const out = new Map<string, string | null>(inFile.map((a) => [a.name, null]));
    const here = new Set(f.here().map((a) => a.name));
    const raw = req.query.get(f.query) ?? '';
    for (const pair of raw.split(',').map((x) => x.trim()).filter((x) => x !== '')) {
      const [from, to] = pair.split(':');
      if (from === undefined || !out.has(from)) return { error: `The mission in the file does not use a ${f.word} account named ${from ?? ''}.` };
      if (to === undefined || to === '') continue;
      if (!here.has(to)) return { error: `There is no ${f.word} account named ${to} here that is signed in with a service on.` };
      out.set(from, to);
    }
    return out;
  }

  /**
   * Writes the accounts that the user picked into the manifest text: the tool ids of every service
   * of the family, the action ids of the gates and the parameter "account" of the subscriptions. An
   * account mapped to none loses its tools, its gates and its subscriptions. A tool of a service
   * that the account here does not have goes too, with its gates and subscriptions, and so does a
   * gate of an operation that the account here lacks, such as send on a read-only account. Returns
   * the text and what was left out.
   */
  function mapAccounts(text: string, mapping: ReadonlyMap<string, string | null>, f: AccountFamily = GOOGLE_FAMILY): { text: string; notes: string[] } {
    const notes: string[] = [];
    if (mapping.size === 0) return { text, notes };
    const doc = YAML.parseDocument(text);
    if (!YAML.isMap(doc.contents)) return { text, notes };
    const actionsHere = (st: FamilyTool, to: string) => new Set((toolHere(st, to)?.operations ?? []).map((o) => o.action));
    const tools = doc.contents.get('tools', true);
    if (YAML.isSeq(tools)) {
      tools.items = tools.items.flatMap((item) => {
        const id = YAML.isScalar(item) && typeof item.value === 'string' ? item.value : YAML.isMap(item) && typeof item.get('use') === 'string' ? String(item.get('use')) : undefined;
        const found = id !== undefined ? toolOfFamily(f, id) : undefined;
        if (found === undefined || !mapping.has(found.account)) return [item];
        const { st, account: from } = found;
        const to = mapping.get(from) ?? null;
        if (to === null) {
          notes.push(`Left out ${st.toolId(from)}: no account of this agent was picked for ${from}.`);
          return [];
        }
        if (toolHere(st, to) === undefined) {
          notes.push(`Left out ${st.toolId(from)}: the account ${to} here has no ${st.service.title} tool.`);
          return [];
        }
        return [doc.createNode(st.toolId(to))];
      });
    }
    const gates = doc.contents.get('gates', true);
    if (YAML.isSeq(gates)) {
      gates.items = gates.items.filter((item) => {
        if (!YAML.isMap(item)) return true;
        const target = item.get('for');
        const found = typeof target === 'string' ? f.actionOf(target) : undefined;
        if (found === undefined || !mapping.has(found.account)) return true;
        const to = mapping.get(found.account) ?? null;
        if (to === null) return false;
        const action = found.st.action(to, found.op);
        if (!actionsHere(found.st, to).has(action)) {
          notes.push(`Left out the gate of ${String(target)}: the ${found.st.service.title} of ${to} here does not have the operation ${found.op}.`);
          return false;
        }
        item.set('for', action);
        return true;
      });
    }
    const triggers = doc.contents.get('triggers', true);
    if (YAML.isSeq(triggers)) {
      triggers.items = triggers.items.filter((item) => {
        if (!YAML.isMap(item)) return true;
        const st = triggerOfFamily(f, String(item.get('use')));
        if (st === undefined) return true;
        const from = item.get('account');
        if (typeof from !== 'string' || !mapping.has(from)) return true;
        const to = mapping.get(from) ?? null;
        if (to === null) {
          notes.push(`Left out a subscription to ${String(item.get('use'))} of ${from}: no account of this agent was picked for it.`);
          return false;
        }
        if (toolHere(st, to) === undefined) {
          notes.push(`Left out a subscription to ${String(item.get('use'))} of ${from}: the account ${to} here has no ${st.service.title} tool.`);
          return false;
        }
        item.set('account', to);
        return true;
      });
    }
    return { text: doc.toString(), notes };
  }

  /**
   * Leaves out each subscription to a trigger of an account whose tool the mission does not get, or
   * gets with the operation that reads off (read_message for Gmail, get_event for Google Calendar,
   * get_file for Google Drive, get_post for X): the registry refuses such a subscription (§A.6, §A.7).
   * A subscription to changed files of Google Drive always goes: it names a folder, and a mission
   * arrives with no folder.
   */
  function dropUnreadyTriggers(text: string, ticked: readonly string[], ops: OperationsOf): { text: string; notes: string[] } {
    const notes: string[] = [];
    const parsed = parseManifest(text, 'manifest.yaml');
    if (!parsed.ok) return { text, notes };
    const m = convertLegacy(parsed.manifest, ops).manifest;
    const doc = YAML.parseDocument(text);
    const triggers = YAML.isMap(doc.contents) ? doc.contents.get('triggers', true) : undefined;
    if (!YAML.isSeq(triggers)) return { text, notes };
    const before = triggers.items.length;
    triggers.items = triggers.items.filter((item) => {
      if (!YAML.isMap(item)) return true;
      const use = String(item.get('use'));
      const st = FAMILIES.map((f) => triggerOfFamily(f, use)).find((x) => x !== undefined);
      if (st === undefined) return true;
      const account = String(item.get('account') ?? '');
      const toolId = st.toolId(account);
      if (use === DRIVE_CHANGED_TRIGGER_ID) {
        notes.push(`Left out the subscription to ${use} of ${account}${item.get('folder') !== undefined ? ` for the folder ${String(item.get('folder'))}` : ''}: a mission arrives with no folder of Google Drive. Give it folders in its Access tab, then subscribe again in the manifest.`);
        return false;
      }
      if (ticked.includes(toolId) && operationState(m, toolId, st.action(account, st.readOperation)) !== 'off') return true;
      notes.push(`Left out the subscription to ${use} of ${account}: the mission does not get ${toolId} with ${st.readOperation} on. Tick the tool, then subscribe again in the manifest.`);
      return false;
    });
    return triggers.items.length === before ? { text, notes } : { text: doc.toString(), notes };
  }

  /**
   * The own tools that the manifest lists, that the file does not hold, and whose folder is in
   * library/tools/ here but is not loaded yet. A mission that keeps one waits for the restart that loads it (§A.4).
   */
  function waitingToolsOf(read: ReadShare): { id: string; actions: string[]; operations: ToolOperation[] }[] {
    const inFile = new Set(read.tools.map((t) => t.id));
    return listedToolsOf(read).flatMap((id) => {
      const name = toolName(id);
      if (name === undefined || connectionNameOf(id) !== undefined || inFile.has(id) || h.catalogs.tools.get(id) !== undefined || h.builtinToolIds().includes(id)) return [];
      if (!existsSync(join(h.paths.toolDir(name), 'tool.json'))) return [];
      let operations: ToolOperation[] = [];
      try {
        const parsed = checkDeclaration(JSON.parse(readFileSync(join(h.paths.toolDir(name), 'tool.json'), 'utf8')));
        if (parsed.ok) operations = parsed.declaration.operations.map((o) => ({ action: o.action, effect: o.effect }));
      } catch {
        operations = [];
      }
      return [{ id, actions: operations.map((o) => o.action), operations }];
    });
  }

  /**
   * The operations of each tool for an import: the ones known here, then the ones of the own tools in
   * the file, of the own tools that wait for a restart, and of the MCP servers that are not connected.
   */
  function importOperations(read: ReadShare, tools: readonly FileTool[]): OperationsOf {
    const here = operationsOf(h);
    const waiting = waitingToolsOf(read);
    const servers = missingServersOf(read);
    return (id) => {
      const known = here(id);
      if (known !== undefined) return known;
      const inFile = tools.find((t) => t.id === id);
      if (inFile !== undefined && inFile.operations.length > 0) return inFile.operations;
      const w = waiting.find((x) => x.id === id);
      if (w !== undefined) return w.operations;
      const s = servers.find((x) => x.id === id);
      if (s !== undefined) return s.actions.map((action) => ({ action, effect: 'change' as const }));
      return undefined;
    };
  }

  /** Where a tool that the shared mission lists comes from. */
  function sourceOf(read: ReadShare, tools: readonly FileTool[], id: string): 'here' | 'in-file' | 'waiting' | 'not-connected' | 'missing' {
    if (h.catalogs.tools.get(id) !== undefined) return 'here';
    const inFile = tools.find((t) => t.id === id);
    if (inFile !== undefined) return inFile.exists ? 'waiting' : 'in-file';
    if (waitingToolsOf(read).some((x) => x.id === id)) return 'waiting';
    if (missingServersOf(read).some((x) => x.id === id)) return 'not-connected';
    return 'missing';
  }

  /**
   * The access that the shared mission asks for: each tool it lists, with the state of each operation
   * in the file and the state it gets here when the user ticks the tool. A legacy manifest gets its old
   * defaults first (§D.3). Nothing is given without a tick: the mission arrives with every operation off.
   */
  function askedAccessOf(read: ReadShare, tools: readonly FileTool[]) {
    const parsed = parseManifest(read.manifestText, 'manifest.yaml');
    if (!parsed.ok) return { legacy: false, problems: parsed.errors, tools: [] };
    const ops = importOperations(read, tools);
    const m = convertLegacy(parsed.manifest, ops).manifest;
    return {
      legacy: isLegacyManifest(parsed.manifest),
      problems: [] as string[],
      tools: m.tools.map((id) => {
        const declared = ops(id);
        const seen = new Set<string>();
        const operations = (declared ?? []).flatMap((o) => {
          if (seen.has(o.action)) return [];
          seen.add(o.action);
          const inFile: AccessState = operationState(m, id, o.action, alwaysAsks(o.action));
          // A gate:allow of a changing operation is lowered to Ask: the user decides it here (§5.2).
          const whenTicked: AccessState = inFile === 'allowed' && o.effect === 'change' ? 'ask' : inFile;
          const gate = strictestGate(m.gates, o.action);
          return [{ action: o.action, label: actionLabel(o.action), effect: o.effect, inFile, whenTicked, note: gate?.kind === 'gate:require_approval' ? (gate.note ?? null) : null }];
        });
        return { id, kind: kindOf(id), source: sourceOf(read, tools, id), known: declared !== undefined, operations };
      }),
    };
  }

  /** Each layer of the file, with its number of files and its size. A layer that the file lacks is marked. */
  function layersOf(read: ReadShare) {
    const count = (files: { path: string; size: number }[]) => ({ files: files.length, bytes: files.reduce((n, f) => n + f.size, 0) });
    const of = (layer: Layer) => read.files.filter((f) => layerOf(f.path) === layer);
    const toolFiles = read.tools.flatMap((t) => t.files);
    return {
      manifest: count([{ path: 'manifest.yaml', size: Buffer.byteLength(read.manifestText) }, ...read.files.filter((f) => layerOf(f.path) === 'manifest')]),
      skills: { inFile: read.contains.skills, ...count(of('skills')) },
      'library-skills': { inFile: read.librarySkills.length > 0, ...count(read.librarySkills.flatMap((x) => x.files)) },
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
      files: [
        { path: 'manifest.yaml', size: Buffer.byteLength(read.manifestText) },
        ...read.files.map((f) => ({ path: f.path, size: f.size })),
        ...read.tools.flatMap((t) => t.files.map((f) => ({ path: `tools/${t.name}/${f.path}`, size: f.size }))),
      ],
      tools,
      access: askedAccessOf(read, tools),
      librarySkills: librarySkillsOf(read),
      missingServers: missingServersOf(read).map((x) => ({ id: x.id, name: x.name })),
      // The Google accounts that the mission uses, and the ones of this agent that can take their place (§A.6).
      googleAccounts: { inFile: fileAccountsOf(read), here: GOOGLE_FAMILY.here() },
      // The X accounts, the same way (§A.7).
      xAccounts: { inFile: fileAccountsOf(read, X_FAMILY), here: X_FAMILY.here() },
      // A Drive tool arrives with no folder, and a subscription to changed files does not arrive (§A.6).
      driveNote: listedToolsOf(read).some((id) => driveAccountOf(id) !== undefined)
        ? 'The mission lists a Google Drive tool. It arrives with no folder, so the tool reaches no file until you give it folders in the Access tab of the mission. A subscription to changed files of Drive does not arrive: add it in the manifest after that.'
        : null,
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
    if (unknown.length > 0) return { error: `The layers are ${LAYERS.join(', ')}. ${unknown.join(', ')} is not one of them.` };
    const inFile: Record<Layer, boolean> = {
      skills: read.contains.skills,
      'library-skills': read.librarySkills.length > 0,
      memory: read.contains.memory,
      data: read.contains.data,
      tools: read.tools.length > 0,
    };
    const out = {} as Record<Layer, boolean>;
    for (const l of LAYERS) out[l] = inFile[l] && (asked === null || asked.includes(l));
    return out;
  }

  /**
   * The skills of the library that the manifest in the file lists (§5.2). Each one is in the file
   * (version 5), here, or both. A skill that this agent has is used as it is here, and the file
   * never replaces it: `differs` says when the two are not the same. A skill that only the file
   * holds is added to the library when the user ticks it. A skill that is in neither cannot be given.
   */
  function librarySkillsOf(read: ReadShare) {
    const listed = plainManifestOf(read).skills;
    const names = [...new Set([...(Array.isArray(listed) ? listed.filter((x): x is string => typeof x === 'string') : []), ...read.librarySkills.map((x) => x.name)])];
    return names.map((name) => {
      const inFile = read.librarySkills.find((x) => x.name === name);
      const dir = h.paths.librarySkillDir(name);
      const local = isSkillName(name) && existsSync(dir) ? readLibrarySkill(dir, name) : undefined;
      const problems: string[] = [];
      let description: string | null = local?.problems.length === 0 ? local.description : null;
      if (inFile !== undefined) {
        const main = inFile.files.find((f) => f.path === SKILL_FILE);
        const bytes = inFile.files.reduce((n, f) => n + f.size, 0);
        if (main === undefined) problems.push(`The skill in the file has no ${SKILL_FILE}.`);
        else {
          const check = checkSkillText(main.content.toString('utf8'), name);
          if (check.ok) description = description ?? check.front.description;
          else problems.push(...check.problems);
        }
        if (inFile.files.length > MAX_SKILL_FILES) problems.push(`The skill in the file has ${inFile.files.length} files. A skill has at most ${MAX_SKILL_FILES}.`);
        if (bytes > MAX_SKILL_BYTES) problems.push(`The files of the skill in the file add up to more than ${MAX_SKILL_BYTES / (1024 * 1024)} MB.`);
      }
      const here = local !== undefined && local.problems.length === 0;
      return {
        name,
        description,
        inFile: inFile !== undefined,
        here,
        // Here and in the file, with other files: the one here is used.
        differs: here && inFile !== undefined && skillFingerprint(dir) !== fingerprintOfContents(inFile.files),
        problems: here ? [] : problems,
        canGive: isSkillName(name) && (here || (inFile !== undefined && problems.length === 0 && local === undefined)),
        note: here
          ? null
          : local !== undefined
            ? `This agent has a skill named ${name}, and it is not valid: ${local.problems.join(' ')} It is not replaced.`
            : inFile === undefined
              ? 'Neither the file nor this agent has this skill, so it cannot be given.'
              : null,
      };
    });
  }

  /** The skills of the library that the user ticked to give the mission, from the address. None by default. */
  function skillsAsked(req: RouteRequest, read: ReadShare, layers: Record<Layer, boolean>) {
    const raw = req.query.get('skills') ?? '';
    const asked = [...new Set(raw.split(',').map((x) => x.trim()).filter((x) => x !== ''))];
    const offered = librarySkillsOf(read);
    const out: { name: string; add: SharedLibrarySkillFiles | null }[] = [];
    for (const name of asked) {
      const s = offered.find((x) => x.name === name);
      if (s === undefined) return { error: `The mission in the file does not list the skill ${name}, so it cannot be given it.` };
      if (!s.canGive) return { error: `The skill ${name} cannot be given: ${s.note ?? s.problems.join(' ')}` };
      if (s.here) out.push({ name, add: null });
      else if (!layers['library-skills']) return { error: `The skill ${name} is only in the file. Tick "Skills of the library" to add it, or leave the skill off.` };
      else out.push({ name, add: read.librarySkills.find((x) => x.name === name)?.files ?? [] });
    }
    return out;
  }

  /** The tools that the user ticked to give the mission access, from the address. None by default. */
  function accessAsked(req: RouteRequest, listed: readonly string[]): string[] | { error: string } {
    const raw = req.query.get('access') ?? '';
    const asked = [...new Set(raw.split(',').map((x) => x.trim()).filter((x) => x !== ''))];
    const unknown = asked.filter((x) => !listed.includes(x));
    if (unknown.length > 0) return { error: `The mission in the file does not list ${unknown.join(', ')}, so it cannot be given access to it.` };
    return asked;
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
    const tickedInFile = accessAsked(req, listedToolsOf(read.value));
    if ('error' in tickedInFile) return fail(res, 400, tickedInFile.error);
    // The Google accounts: the file names its own, and the user picked one of this agent or none (§A.6).
    const accounts = accountsAsked(req, read.value);
    if ('error' in accounts) return fail(res, 400, accounts.error);
    // The X accounts, the same way, with their own field of the address (§A.7).
    const xAccounts = accountsAsked(req, read.value, X_FAMILY);
    if ('error' in xAccounts) return fail(res, 400, xAccounts.error);
    const googleMapped = mapAccounts(read.value.manifestText, accounts);
    const xMapped = mapAccounts(googleMapped.text, xAccounts, X_FAMILY);
    const mappedText = { text: xMapped.text, notes: [...googleMapped.notes, ...xMapped.notes] };
    const ticked = tickedInFile.flatMap((id) => {
      for (const [f, chosen] of [[GOOGLE_FAMILY, accounts], [X_FAMILY, xAccounts]] as const) {
        const found = toolOfFamily(f, id);
        if (found === undefined || !chosen.has(found.account)) continue;
        const to = chosen.get(found.account) ?? null;
        return to === null ? [] : [found.st.toolId(to)];
      }
      return [id];
    });
    const readyText = dropUnreadyTriggers(mappedText.text, ticked, importOperations({ ...read.value, manifestText: mappedText.text }, toolsOf(read.value)));
    read.value.manifestText = readyText.text;
    const accountNotes = [...mappedText.notes, ...readyText.notes];
    const skillsTicked = skillsAsked(req, read.value, layers);
    if ('error' in skillsTicked) return fail(res, 400, skillsTicked.error);
    const asked = req.query.get('name')?.trim() ?? '';
    const name = asked !== '' ? asked : preview.name;
    // An import always makes a new mission. It never replaces one.
    if (nameTaken(name)) {
      return fail(res, 409, `The name ${name} is taken by another mission here. Choose another name.`, { nameTaken: true });
    }
    // A taken id is never overwritten: the mission gets a new one.
    let id = read.value.mission.id;
    if (preview.idTaken) {
      do id = generateMissionId();
      while (idTaken(id));
    }
    // Each own tool that is new here is code. The user types the ids of these tools to confirm (§5.2).
    // Without the tools layer, no tool is written, and a tool that this agent lacks stays off.
    const tools = preview.tools;
    const fresh = layers.tools ? tools.filter((t) => !t.exists) : [];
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
    // A tool that is not loaded yet loads at the next start. A mission that keeps it waits for it (§A.4).
    const servers = missingServersOf(read.value).filter((x) => ticked.includes(x.id));
    const pendingTools = [
      ...tools.filter((t) => (t.exists || layers.tools) && h.catalogs.tools.get(t.id) === undefined).map((t) => ({ id: t.id, actions: t.actions, operations: t.operations })),
      // An own tool whose folder is here and waits for a restart, which the file does not hold.
      ...waitingToolsOf(read.value),
      // An MCP server that is not connected here, and that the user ticked: the mission loads once the user connects it (§5.2).
      ...servers.map((x) => ({ id: x.id, actions: x.actions })),
    ];
    // The ticked skills of the library that only the file holds are added to the library first, so the registry finds them.
    const skillsWritten: string[] = [];
    const undoSkills = () => {
      for (const n of skillsWritten) rmSync(h.paths.librarySkillDir(n), { recursive: true, force: true });
    };
    for (const s of skillsTicked) {
      if (s.add === null) continue;
      const done = installSkill(h.paths, s.name, { files: s.add });
      if (!done.ok) {
        undoSkills();
        for (const n of written) rmSync(h.paths.toolDir(n), { recursive: true, force: true });
        return fail(res, 400, `The skill ${s.name} could not be added to the library, so the mission was not added: ${done.error}`);
      }
      skillsWritten.push(s.name);
    }
    const undoTools = () => {
      undoSkills();
      for (const n of written) rmSync(h.paths.toolDir(n), { recursive: true, force: true });
    };
    const stage = mkdtempSync(join(h.paths.stateDir, 'import-'));
    let added: Manifest;
    try {
      const head = files.filter((f) => f.path === 'README.md' || f.path.startsWith('skills/'));
      writeSharedFiles(stage, [{ path: 'manifest.yaml', content: Buffer.from(text) }, ...head]);
      try {
        // Nothing is given without a tick. A ticked tool keeps the access of the file, with a gate:allow of a changing operation lowered to Ask.
        added = h.registry.install(stage, {
          pendingTools,
          access: ticked.length === 0 ? { kind: 'none' } : { kind: 'asked', tools: ticked },
          // Only the skills of the library that the user ticked. The others are off.
          skills: skillsTicked.map((s) => s.name),
        });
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
    const access = accessLines(added, importOperations(read.value, tools), alwaysAsks);
    const waitingServers = servers.filter((x) => added.tools.includes(x.id)).map((x) => ({ id: x.id, name: x.name }));
    const waitingOwn = pendingTools.filter((p) => connectionNameOf(p.id) === undefined).map((p) => p.id);
    const took = ['the manifest', ...LAYERS.filter((l) => layers[l]).map((l) => LAYER_WORDS[l])];
    const left = LAYERS.filter((l) => preview.layers[l].inFile && !layers[l]);
    const skillsGiven = added.skills ?? [];
    const skillsKept = skillsTicked.filter((s) => s.add === null).map((s) => s.name);
    record(
      'add-from-file',
      added.id,
      `Added the mission ${added.name} from a shared file, with ${took.join(', ')}: ${files.length + 1} file(s).` +
        (left.length > 0 ? ` Left out ${left.map((l) => LAYER_WORDS[l]).join(', ')}.` : '') +
        (skillsGiven.length > 0 ? ` Skills of the library given: ${skillsGiven.join(', ')}.` : ' It was given no skill of the library.') +
        (skillsWritten.length > 0 ? ` Added the skills ${skillsWritten.join(', ')} to the library from the file.` : '') +
        (skillsKept.length > 0 ? ` Used the skills that this agent has: ${skillsKept.join(', ')}.` : '') +
        (id !== read.value.mission.id ? ` It got the new id ${id}.` : '') +
        (access.length > 0 ? ` Access given: ${access.join('; ')}.` : ' It was given no access: every operation is off.') +
        (written.length > 0 ? ` Added the own tools ${fresh.map((t) => t.id).join(', ')}, which load at the next start.` : '') +
        (tools.some((t) => t.exists) ? ` Kept the tools that this agent has: ${tools.filter((t) => t.exists).map((t) => t.id).join(', ')}.` : '') +
        (waitingServers.length > 0 ? ` It loads once these MCP servers are connected: ${waitingServers.map((x) => x.name).join(', ')}.` : '') +
        ([...accounts].some(([, to]) => to !== null) ? ` Google accounts: ${[...accounts].map(([from, to]) => `${from} to ${to ?? 'none'}`).join(', ')}.` : '') +
        (accountNotes.length > 0 ? ` ${accountNotes.join(' ')}` : ''),
    );
    for (const n of skillsWritten) {
      h.recordChange({ source: 'settings', section: 'skills', action: 'add-from-mission-file', target: n, summary: `Added the skill ${n} to the library with the mission ${name}.` });
    }
    for (const t of fresh) {
      h.recordChange({ source: 'settings', section: 'tools', action: 'add-from-mission-file', target: t.id, summary: `Added the own tool ${t.id} with the mission ${name}. It loads at the next start.` });
    }
    const notice = await changed();
    res.json({
      ok: true,
      mission: summaryOf(added),
      layers,
      access,
      accessGiven: added.tools,
      newId: id !== read.value.mission.id,
      notice: notice ?? null,
      toolsAdded: fresh.map((t) => t.id),
      skillsGiven,
      skillsAdded: skillsWritten,
      skillsKept,
      toolsKept: tools.filter((t) => t.exists).map((t) => t.id),
      missingServers: waitingServers,
      accounts: accountNotes,
      // An own tool that was written loads at the next start, and so does one that the mission keeps and that waits. An MCP server loads when it is connected.
      restart: written.length > 0 || added.tools.some((t) => waitingOwn.includes(t)),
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
    { method: 'GET', path: '/api/settings/missions/:id/access', handler: getAccess },
    { method: 'POST', path: '/api/settings/missions/:id/access', handler: postAccess },
    { method: 'POST', path: '/api/settings/missions/:id/folders', handler: postFolders },
    { method: 'POST', path: '/api/settings/missions/:id/skills', handler: postSkill },
    { method: 'POST', path: '/api/settings/missions/:id/skills/copy', handler: postSkillCopy },
    { method: 'POST', path: '/api/settings/missions/:id/status', handler: postStatus },
    { method: 'POST', path: '/api/settings/missions/:id/stop', handler: postStop },
    { method: 'POST', path: '/api/settings/missions/:id/new-session', handler: postNewSession },
    { method: 'POST', path: '/api/settings/missions/:id/remove', handler: postRemove },
    { method: 'POST', path: '/api/settings/missions/:id/share', handler: postShare },
    { method: 'POST', path: '/api/settings/missions/:id/transfer', handler: postTransfer },
  ];
}
