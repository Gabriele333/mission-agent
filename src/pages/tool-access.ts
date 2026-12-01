import type { Harness } from '../harness/index.js';
import {
  actionLabel,
  convertLegacy,
  setToolAccess,
  toolAccess,
  ACCESS_WORDS,
  type AccessChange,
  type AccessState,
  type OperationsOf,
} from '../manifest/access.js';
import { CODE_ONLY_SYSTEM_IDS, displayName } from '../manifest/ids.js';
import { alwaysAsks } from '../safety/index.js';
import type { Manifest, MissionId, ToolOperation } from '../types.js';
import { driveAccountOf, folderAccess, folderChanges, folderSourceOf, isFolderKey, settingsFolders, settingsOf, type FolderLevel } from '../integrations/google/index.js';

/**
 * The access of the missions to the tools of the library, for the Settings page (§D.3, chapter
 * 5.2 and 5.4). The page of a tool and the Access tab of a mission both read and change it here.
 * Every change goes through the registry, with the checks of the mission form, and writes one row
 * of the record of changes.
 */

/** One operation of a tool, as the page shows it. */
export interface AccessOperation {
  action: string;
  /** The short name, such as `send` for `action:email.send`. */
  label: string;
  effect: 'read' | 'change';
  /** True for a shell command and a registry action: it asks whenever it is on, so Allowed is not offered. */
  alwaysAsks: boolean;
  state: AccessState;
  note: string | null;
}

/** The operations of a tool of the catalog by its id. */
export function operationsOf(h: Harness): OperationsOf {
  return (id) => h.catalogs.tools.get(id)?.operations.map((o) => ({ action: o.action, effect: o.effect }));
}

/** The manifest as the gate reads it: a legacy manifest with its old defaults (§D.3). */
function current(h: Harness, m: Manifest): Manifest {
  return convertLegacy(m, operationsOf(h)).manifest;
}

/** The state of each operation of one tool for one mission. */
export function operationsFor(h: Harness, m: Manifest, toolId: string, ops: readonly ToolOperation[]): AccessOperation[] {
  return toolAccess(current(h, m), toolId, ops, alwaysAsks).map((o) => ({
    action: o.action,
    label: actionLabel(o.action),
    effect: o.effect,
    alwaysAsks: alwaysAsks(o.action),
    state: o.state,
    note: o.note ?? null,
  }));
}

/** Why the page cannot change the access of a mission to a tool, or null. */
export function accessLocked(h: Harness, m: Manifest, toolId: string): string | null {
  if (CODE_ONLY_SYSTEM_IDS.includes(m.id) || h.registry.textOf(m.id) === undefined) return 'Its manifest is part of the program.';
  const reserved = h.catalogs.tools.toolReservedFor(toolId);
  if (reserved !== undefined && !reserved.includes(m.id)) return 'The tool is reserved for another mission.';
  return null;
}

/** True when a mission may be offered the tool at all: a reserved tool is offered only to its missions. */
export function offeredTo(h: Harness, m: Manifest, toolId: string): boolean {
  const reserved = h.catalogs.tools.toolReservedFor(toolId);
  return reserved === undefined || reserved.includes(m.id);
}

/** The changing operations that a change sets to Allowed and that are not Allowed now. The page warns before it saves them. */
export function newChangingAllows(h: Harness, m: Manifest, toolId: string, changes: readonly AccessChange[]): string[] {
  const ops = h.catalogs.tools.get(toolId)?.operations ?? [];
  const before = new Map(operationsFor(h, m, toolId, ops).map((o) => [o.action, o.state]));
  return changes
    .filter((c) => c.state === 'allowed' && !alwaysAsks(c.action) && before.get(c.action) !== 'allowed')
    .filter((c) => ops.some((o) => o.action === c.action && o.effect === 'change'))
    .map((c) => c.action);
}

export class AccessError extends Error {
  readonly problems: string[];
  constructor(message: string, problems: string[] = []) {
    super(message);
    this.name = 'AccessError';
    this.problems = problems;
  }
}

/** Checks the changes of one tool, as the body of a request gives them. */
export function parseChanges(raw: unknown): AccessChange[] {
  if (!Array.isArray(raw)) throw new AccessError('The body must give "changes": a list of {"action", "state"}.');
  return raw.map((x) => {
    const o = (x !== null && typeof x === 'object' ? x : {}) as Record<string, unknown>;
    if (typeof o.action !== 'string' || !['off', 'ask', 'allowed'].includes(o.state as string)) {
      throw new AccessError('Each change needs an "action" and a "state" of off, ask or allowed.');
    }
    if (o.note !== undefined && typeof o.note !== 'string') throw new AccessError('The note of a change must be a text.');
    const change: AccessChange = { action: o.action, state: o.state as AccessState };
    if (typeof o.note === 'string') change.note = o.note;
    return change;
  });
}

export interface AccessResult {
  manifest: Manifest;
  /** What changed, such as `send: Off to Ask`. Empty when nothing changed. */
  changes: string[];
  added: boolean;
  removed: boolean;
}

/**
 * Sets the access of one mission to one tool. A shell command and a registry action that are set to
 * Allowed are set to Ask, because they always ask. Throws an AccessError, or the error of the
 * registry, and changes nothing then.
 */
export async function applyAccess(h: Harness, missionId: MissionId, toolId: string, raw: readonly AccessChange[], section: string): Promise<AccessResult> {
  const m = h.registry.get(missionId);
  if (m === undefined) throw new AccessError(`There is no loaded mission with the id ${missionId}.`);
  const ops = h.catalogs.tools.get(toolId)?.operations;
  if (ops === undefined) throw new AccessError(`There is no tool ${toolId} that missions can be given now.`);
  const locked = accessLocked(h, m, toolId);
  if (locked !== null) throw new AccessError(`${displayName(m)}: ${locked}`);
  const changes = raw.map((c) => (c.state === 'allowed' && alwaysAsks(c.action) ? { ...c, state: 'ask' as const } : c));
  const before = new Map(operationsFor(h, m, toolId, ops).map((o) => [o.action, o]));
  let next: Manifest;
  try {
    next = setToolAccess(current(h, m), toolId, operationsOf(h), changes);
  } catch (err) {
    throw new AccessError(err instanceof Error ? err.message : String(err));
  }
  const edited = h.registry.edit(m.id, { tools: next.tools, gates: next.gates }, { systemFile: true });
  const after = new Map(operationsFor(h, edited, toolId, ops).map((o) => [o.action, o]));
  const lines: string[] = [];
  for (const [action, a] of after) {
    const b = before.get(action);
    if (b === undefined) continue;
    if (b.state !== a.state) lines.push(`${a.label}: ${ACCESS_WORDS[b.state]} to ${ACCESS_WORDS[a.state]}`);
    else if (a.state === 'ask' && b.note !== a.note) lines.push(`${a.label}: the note is now ${a.note === null ? 'empty' : `"${a.note}"`}`);
  }
  const added = !m.tools.includes(toolId) && edited.tools.includes(toolId);
  const removed = m.tools.includes(toolId) && !edited.tools.includes(toolId);
  if (edited.version !== m.version) {
    h.recordChange({
      source: 'settings',
      section,
      action: 'access',
      target: m.id,
      summary:
        `Changed the access of ${displayName(edited)} to ${toolId}: ${lines.length > 0 ? lines.join(', ') : 'no operation changed state'}.` +
        (added ? ` Added ${toolId} to its tools.` : '') +
        (removed ? ` Removed ${toolId} from its tools, because every operation is off.` : '') +
        ` Now version ${edited.version}.`,
    });
    await h.missions.changed().catch(() => undefined);
  }
  return { manifest: edited, changes: lines, added, removed };
}

// ------------------------------------------------------------ the folders of a Drive tool

/** One folder in the Folders block of a Drive tool (§A.6): the mission's level, and the level that applies now. */
export interface FolderRow {
  key: string;
  /** The name of the folder in Drive, as Google gave it when the user added it. Empty for a folder the account no longer has. */
  name: string;
  /** The highest level that the account allows on this folder now: off when the account no longer has it. */
  allowed: FolderLevel | 'off';
  /** The level that the manifest gives. */
  mission: FolderLevel | 'off';
  /** The level that applies now: the lower of the two. */
  applies: FolderLevel | 'off';
  why: string | null;
}

/**
 * The Folders block of a Drive tool for one mission: one row for each folder of the account, and one
 * for each folder that the manifest names and the account no longer has. Null for a tool that takes
 * no folders.
 */
export function foldersFor(h: Harness, m: Manifest, toolId: string): FolderRow[] | null {
  const account = driveAccountOf(toolId);
  if (account === undefined) return null;
  const a = h.google.integration.manager.get(account);
  const source = folderSourceOf(a);
  const settings = m.toolSettings?.[toolId];
  const access = new Map(folderAccess(source, settings).map((x) => [x.key, x]));
  const rows: FolderRow[] = (source?.folders ?? []).map((f) => {
    const x = access.get(f.key);
    const allowed: FolderLevel | 'off' = source?.serviceLevel === 'off' ? 'off' : source?.serviceLevel === 'write' ? f.level : 'read';
    return { key: f.key, name: f.name, allowed, mission: x?.missionLevel ?? 'off', applies: x?.level ?? 'off', why: x?.why ?? null };
  });
  for (const [key, x] of access) {
    if (rows.some((r) => r.key === key)) continue;
    rows.push({ key, name: '', allowed: 'off', mission: x.missionLevel, applies: 'off', why: x.why });
  }
  return rows;
}

/** Checks the folders of a request: a mapping of folder keys to off, read or write. */
export function parseFolders(raw: unknown): Record<string, FolderLevel | 'off'> {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) throw new AccessError('The body must give "folders": a mapping of folder keys to off, read or write.');
  const out: Record<string, FolderLevel | 'off'> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (!isFolderKey(k)) throw new AccessError(`"${k}" is not a folder key.`);
    if (v !== 'off' && v !== 'read' && v !== 'write') throw new AccessError(`The folder ${k} must be off, read or write.`);
    out[k] = v;
  }
  return out;
}

/**
 * Sets the folders of one mission for one Drive tool (§A.6). Only the keys given change. A folder
 * set to off leaves the manifest. The registry checks that each new or raised folder is one of the
 * account, at a level that the account allows. The change applies at the next call of the tool,
 * also in a run in progress. Throws an AccessError, or the error of the registry, and changes
 * nothing then.
 */
export async function applyFolders(h: Harness, missionId: MissionId, toolId: string, wanted: Readonly<Record<string, FolderLevel | 'off'>>, section: string): Promise<{ manifest: Manifest; changes: string[] }> {
  const m = h.registry.get(missionId);
  if (m === undefined) throw new AccessError(`There is no loaded mission with the id ${missionId}.`);
  if (driveAccountOf(toolId) === undefined) throw new AccessError(`${toolId} takes no folders.`);
  const locked = accessLocked(h, m, toolId);
  if (locked !== null) throw new AccessError(`${displayName(m)}: ${locked}`);
  if (!m.tools.includes(toolId)) throw new AccessError(`${displayName(m)} does not have ${toolId}. Switch on one of its operations first, then give it folders.`);
  const before = m.toolSettings?.[toolId];
  const folders = settingsFolders(before);
  for (const [k, v] of Object.entries(wanted)) {
    if (v === 'off') folders.delete(k);
    else folders.set(k, v);
  }
  const after = settingsOf(folders);
  const toolSettings = { ...(m.toolSettings ?? {}) };
  if (after === undefined) delete toolSettings[toolId];
  else toolSettings[toolId] = after;
  const edited = h.registry.edit(m.id, { toolSettings }, { systemFile: true });
  const changes = folderChanges(before, edited.toolSettings?.[toolId]);
  if (edited.version !== m.version) {
    h.recordChange({
      source: 'settings',
      section,
      action: 'access',
      target: m.id,
      summary: `Changed the folders of ${displayName(edited)} for ${toolId}: ${changes.join(', ')}. Now version ${edited.version}.`,
    });
    await h.missions.changed().catch(() => undefined);
  }
  return { manifest: edited, changes };
}
