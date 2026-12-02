import { existsSync, lstatSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import YAML from 'yaml';
import type { Harness } from '../harness/index.js';
import {
  GOOGLE_TRIGGER_IDS,
  SERVICE_TOOLS,
  driveToolId,
  settingsFolders,
  type GoogleAccount,
  type ServiceTool,
} from '../integrations/google/index.js';
import { X_POSTS_TOOL, type XAccount } from '../integrations/x/index.js';
import { actionsOf, convertLegacy, setToolAccess, type OperationsOf } from '../manifest/access.js';
import { CODE_ONLY_SYSTEM_IDS, displayName } from '../manifest/ids.js';
import {
  levelOfOperation,
  PERMISSION_LEVEL_LABELS,
  PERMISSION_LEVELS,
  type ToolCategory,
} from '../manifest/permission-map.js';
import type { Paths } from '../paths.js';
import type { RouteHandler } from '../server/index.js';
import { isSkillName } from '../skills/index.js';
import { actionIdsFor, mcpToolId, type McpConnection } from '../tools/mcp/index.js';
import { checkToolFolder, isToolName, toolFolderNames } from '../tools/own/index.js';
import type { Manifest, ToolOperation, TriggerSubscription } from '../types.js';
import { subscriptionText } from './access-tree.js';
import { bodyObject, errorText, fail } from './http.js';
import type { PageRoute } from './setup-routes.js';
import { removeSkillFromFile, skillsLocked } from './skill-access.js';
import { offeredTo, operationsFor, operationsOf } from './tool-access.js';
import { removeToolFromFile, removeTriggersFromFile, toolEntryId } from './tool-missions.js';

/**
 * Shared holders listing and revoke engine for the Library pages (chapter 5.4, 5.5).
 * Also holds the shared account-unlisting logic reused by Google and X disconnect/level changes.
 */

export type HolderKind = 'google' | 'x' | 'mcp' | 'tool' | 'skill';

const HOLDER_KINDS: readonly HolderKind[] = ['google', 'x', 'mcp', 'tool', 'skill'];

export interface HolderRow {
  id: string;
  name: string;
  loaded: boolean;
  canRevoke: boolean;
  lockedReason: string | null;
  lines: string[];
  /** Plain-English items shown in the Revoke confirmation dialog. */
  revokeDetails: string[];
}

export interface HoldersResponse {
  kind: HolderKind;
  name: string;
  openParam: string;
  holders: HolderRow[];
  candidates: { id: string; name: string }[];
  canRevokeAll: boolean;
}

export interface RevokeDoneEntry {
  id: string;
  name: string;
  removed: string[];
  summary: string;
}

export interface RevokeResponse {
  ok: boolean;
  done: RevokeDoneEntry[];
  problems: string[];
}

interface DiskManifestInfo {
  id: string;
  name: string;
  file: string;
  tools: string[];
  skills: string[];
  triggers: { use: string; account?: unknown }[];
}

/** Reads every manifest.yaml on disk (valid or not) with its tools, skills and triggers. */
function diskManifests(paths: Paths): DiskManifestInfo[] {
  const out: DiskManifestInfo[] = [];
  if (!existsSync(paths.missionsDir)) return out;
  for (const dir of readdirSync(paths.missionsDir).sort()) {
    const file = join(paths.missionsDir, dir, 'manifest.yaml');
    try {
      if (!lstatSync(file).isFile()) continue;
      const data = YAML.parse(readFileSync(file, 'utf8'), { maxAliasCount: 100 }) as Record<string, unknown> | null;
      const tools = Array.isArray(data?.tools) ? (data.tools as unknown[]).flatMap((t) => toolEntryId(t) ?? []) : [];
      const skills = Array.isArray(data?.skills) ? (data.skills as unknown[]).filter((s): s is string => typeof s === 'string') : [];
      const triggers = Array.isArray(data?.triggers)
        ? (data.triggers as unknown[]).flatMap((t) => {
            if (t === null || typeof t !== 'object' || Array.isArray(t)) return [];
            const rec = t as Record<string, unknown>;
            return typeof rec.use === 'string' ? [{ use: rec.use, account: rec.account }] : [];
          })
        : [];
      const id = typeof data?.id === 'string' ? data.id : dir;
      out.push({ id, name: typeof data?.name === 'string' ? data.name : dir, file, tools, skills, triggers });
    } catch {
      continue;
    }
  }
  return out;
}

function isCodeOnly(h: Harness, m: Manifest): boolean {
  return CODE_ONLY_SYSTEM_IDS.includes(m.id) || h.registry.textOf(m.id) === undefined;
}

function levelWords(h: Harness, m: Manifest, toolId: string, ops: readonly ToolOperation[], category: ToolCategory): string[] {
  const accessOps = operationsFor(h, m, toolId, ops).filter((o) => o.state !== 'off');
  if (accessOps.length === 0) return [];
  const byLevel = new Map<string, { allowed: boolean }>();
  for (const op of accessOps) {
    const lv = levelOfOperation(toolId, op, category);
    const prev = byLevel.get(lv) ?? { allowed: false };
    if (op.state === 'allowed') prev.allowed = true;
    byLevel.set(lv, prev);
  }
  const out: string[] = [];
  for (const lv of PERMISSION_LEVELS) {
    const info = byLevel.get(lv);
    if (info === undefined) continue;
    out.push(info.allowed ? PERMISSION_LEVEL_LABELS[lv] : `${PERMISSION_LEVEL_LABELS[lv]} (asks)`);
  }
  return out;
}

function googleToolOps(h: Harness, accountName: string, st: ServiceTool): ToolOperation[] {
  const id = st.toolId(accountName);
  const fromCatalog = h.catalogs.tools.get(id)?.operations;
  if (fromCatalog !== undefined && fromCatalog.length > 0) return fromCatalog.map((o) => ({ action: o.action, effect: o.effect }));
  return st.operations('write').map((o) => ({ action: st.action(accountName, o.name), effect: o.effect }));
}

function xToolOps(h: Harness, accountName: string): ToolOperation[] {
  const id = X_POSTS_TOOL.toolId(accountName);
  const fromCatalog = h.catalogs.tools.get(id)?.operations;
  if (fromCatalog !== undefined && fromCatalog.length > 0) return fromCatalog.map((o) => ({ action: o.action, effect: o.effect }));
  return X_POSTS_TOOL.operations('write').map((o) => ({ action: X_POSTS_TOOL.action(accountName, o.name), effect: o.effect }));
}

function mcpToolOps(h: Harness, name: string, conn: McpConnection | undefined): ToolOperation[] {
  const id = mcpToolId(name);
  const fromCatalog = h.catalogs.tools.get(id)?.operations;
  if (fromCatalog !== undefined && fromCatalog.length > 0) return fromCatalog.map((o) => ({ action: o.action, effect: o.effect }));
  const tools = conn?.tools ?? [];
  const actions = actionIdsFor(name, tools.map((t) => t.name));
  return tools.flatMap((t) => {
    const action = actions.get(t.name);
    return action === undefined ? [] : [{ action, effect: t.effect }];
  });
}

function ownToolOps(h: Harness, name: string): { exists: boolean; ops: ToolOperation[] } {
  const id = `tool:${name}`;
  const state = h.ownTools();
  const loaded = state.loaded.find((t) => t.name === name);
  if (loaded !== undefined) {
    return { exists: true, ops: loaded.declaration.operations.map((o) => ({ action: o.action, effect: o.effect })) };
  }
  const broken = state.broken.find((b) => b.name === name);
  const inDir = (dir: string) => {
    try {
      return toolFolderNames(dir).includes(name);
    } catch {
      return false;
    }
  };
  if (isToolName(name) && inDir(h.paths.toolsDir)) {
    const check = checkToolFolder(h.paths.toolDir(name), name);
    return { exists: true, ops: check.ok ? check.declaration.operations.map((o) => ({ action: o.action, effect: o.effect })) : [] };
  }
  if (isToolName(name) && inDir(h.paths.archivedToolsDir)) {
    const check = checkToolFolder(join(h.paths.archivedToolsDir, name), name);
    return { exists: true, ops: check.ok ? check.declaration.operations.map((o) => ({ action: o.action, effect: o.effect })) : [] };
  }
  if (broken !== undefined) return { exists: true, ops: [] };
  const fromCatalog = h.catalogs.tools.get(id);
  if (fromCatalog !== undefined) return { exists: true, ops: fromCatalog.operations.map((o) => ({ action: o.action, effect: o.effect })) };
  return { exists: false, ops: [] };
}

function subscribesToTriggers(sub: { use: string; account?: unknown }, account: string, triggerIds: readonly string[]): boolean {
  return sub.account === account && triggerIds.includes(sub.use);
}

// ------------------------------------------------------------ shared account unlisting

export interface UnlistAccountSpec {
  account: string;
  tools: ReadonlyMap<string, readonly ToolOperation[]>;
  /** Friendly name of each tool id for summaries, e.g. 'Gmail'. */
  toolLabels?: ReadonlyMap<string, string>;
  triggerIds: readonly string[];
  section: string;
  /** 'revoke' for the Revoke action, 'unassign' for disconnect / service off. */
  recordAction: 'revoke' | 'unassign';
  /** Human label for summaries and record of changes, e.g. 'Google account work'. */
  itemLabel: string;
  /** Limit to one mission id when set. */
  missionId?: string;
}

/**
 * Shared engine that removes account tools, their gates, their toolSettings (such as Drive
 * folders) and their trigger subscriptions from loaded and unloaded mission manifests.
 * Reused by Google disconnect/lower, X disconnect, and POST /api/settings/access/revoke.
 */
export async function unlistAccountMissions(h: Harness, spec: UnlistAccountSpec): Promise<RevokeResponse> {
  const ids = [...spec.tools.keys()];
  const catalog = operationsOf(h);
  const opsOf: OperationsOf = (t) => spec.tools.get(t) ?? catalog(t);
  const done: RevokeDoneEntry[] = [];
  const problems: string[] = [];
  const loadedIds = new Set<string>();
  let touchedDisk = false;

  for (const v of h.registry.list()) {
    if (spec.missionId !== undefined && v.id !== spec.missionId) continue;
    loadedIds.add(v.id);

    const listedTools = ids.filter((id) => v.tools.includes(id));
    const folderIds = ids.filter((id) => settingsFolders(v.toolSettings?.[id]).size > 0);
    const matchingSubs = v.triggers.filter((t) => subscribesToTriggers(t, spec.account, spec.triggerIds));
    const hasGates = ids.some((id) => {
      const own = new Set(actionsOf(spec.tools.get(id) ?? []));
      return v.gates.some((g) => own.has(g.for));
    });
    if (listedTools.length === 0 && folderIds.length === 0 && matchingSubs.length === 0 && !hasGates) continue;

    const missionName = displayName(v);
    if (isCodeOnly(h, v)) {
      problems.push(`${missionName}: its manifest is part of the program.`);
      continue;
    }

    try {
      const removed: string[] = [];
      let next = convertLegacy(v, opsOf).manifest;
      for (const id of ids) {
        const ownOps = spec.tools.get(id) ?? [];
        const label = spec.toolLabels?.get(id) ?? id;
        const activeOps = v.tools.includes(id) ? operationsFor(h, v, id, ownOps).filter((o) => o.state !== 'off').length : 0;
        const folderCount = settingsFolders(v.toolSettings?.[id]).size;
        if (v.tools.includes(id)) {
          next = setToolAccess(next, id, opsOf, actionsOf(ownOps).map((action) => ({ action, state: 'off' as const })));
        }
        if (activeOps > 0 || v.tools.includes(id) || folderCount > 0) {
          const parts: string[] = [];
          if (activeOps > 0 || v.tools.includes(id)) parts.push(label);
          if (folderCount > 0) parts.push(`${folderCount} ${folderCount === 1 ? 'folder' : 'folders'}`);
          removed.push(parts.join(' and '));
        }
      }
      // Drop any lingering gates for the unlisted tools' own actions not shared with kept tools.
      const sharedActions = new Set(next.tools.flatMap((t) => actionsOf(opsOf(t) ?? [])));
      const dropActions = new Set(ids.flatMap((id) => actionsOf(spec.tools.get(id) ?? [])).filter((a) => !sharedActions.has(a)));
      const nextGates = next.gates.filter((g) => !dropActions.has(g.for));

      const nextToolSettings = { ...(v.toolSettings ?? {}) };
      for (const id of ids) delete nextToolSettings[id];

      const nextTriggers = v.triggers.filter((t) => !subscribesToTriggers(t, spec.account, spec.triggerIds));
      for (const sub of matchingSubs) {
        removed.push(subscriptionText(sub, false).replace(/\.$/, '').replace(/^Subscribes to /, 'subscription to '));
      }

      const edited = h.registry.edit(
        v.id,
        {
          tools: next.tools,
          gates: nextGates,
          toolSettings: Object.keys(nextToolSettings).length > 0 ? nextToolSettings : undefined,
          triggers: nextTriggers,
        },
        { systemFile: true },
      );

      if (edited.version !== v.version) {
        const what = removed.length > 0 ? removed.join(', ') : spec.itemLabel;
        const summary =
          spec.recordAction === 'revoke'
            ? `Revoked access of ${missionName} to ${spec.itemLabel}: removed ${what}.`
            : `Removed ${what} of ${spec.itemLabel} from ${missionName}.`;
        done.push({ id: v.id, name: missionName, removed, summary: `${missionName}: removed ${what}.` });
        h.recordChange({ source: 'settings', section: spec.section, action: spec.recordAction, target: v.id, summary });
      }
    } catch (err) {
      const detail = (err as { problems?: string[] }).problems;
      problems.push(`${missionName}: ${detail !== undefined ? detail.join(' ') : errorText(err)}`);
    }
  }

  // Unloaded manifests on disk are edited as files, keeping comments.
  for (const m of diskManifests(h.paths)) {
    if (loadedIds.has(m.id)) continue;
    if (spec.missionId !== undefined && m.id !== spec.missionId) continue;
    const hasTool = ids.some((id) => m.tools.includes(id));
    const hasSub = spec.triggerIds.length > 0 && m.triggers.some((t) => subscribesToTriggers(t, spec.account, spec.triggerIds));
    if (!hasTool && !hasSub) continue;
    try {
      const removed: string[] = [];
      let changed = false;
      for (const id of ids) {
        if (m.tools.includes(id) && removeToolFromFile(m.file, id, actionsOf(spec.tools.get(id) ?? []), catalog)) {
          changed = true;
          removed.push(spec.toolLabels?.get(id) ?? id);
        }
      }
      if (spec.triggerIds.length > 0 && existsSync(m.file) && removeTriggersFromFile(m.file, spec.account, spec.triggerIds)) {
        changed = true;
        removed.push('trigger subscriptions');
      }
      if (changed) {
        touchedDisk = true;
        const what = removed.length > 0 ? removed.join(', ') : spec.itemLabel;
        const summary =
          spec.recordAction === 'revoke'
            ? `Revoked access of ${m.name} to ${spec.itemLabel} in its manifest file: removed ${what}.`
            : `Removed ${what} of ${spec.itemLabel} from the file of ${m.name}.`;
        done.push({ id: m.id, name: m.name, removed, summary: `${m.name}: removed ${what} from its manifest file.` });
        h.recordChange({ source: 'settings', section: spec.section, action: spec.recordAction, target: m.id, summary });
      }
    } catch (err) {
      problems.push(`${m.name}: ${errorText(err)}`);
    }
  }

  if (touchedDisk) h.registry.reload();
  if (done.length > 0) await h.missions.changed().catch(() => undefined);
  return { ok: problems.length === 0, done, problems };
}

/** Shared helper for Google disconnect or turning off services in settings-google.ts. */
export async function unlistGoogleAccount(
  h: Harness,
  account: Pick<GoogleAccount, 'name'>,
  sts: readonly ServiceTool[] = SERVICE_TOOLS,
): Promise<{ done: string[]; problems: string[] }> {
  const tools = new Map<string, ToolOperation[]>(sts.map((st) => [st.toolId(account.name), googleToolOps(h, account.name, st)]));
  const toolLabels = new Map<string, string>(sts.map((st) => [st.toolId(account.name), st.service.title]));
  const r = await unlistAccountMissions(h, {
    account: account.name,
    tools,
    toolLabels,
    triggerIds: sts.flatMap((st) => st.triggerIds),
    section: 'integrations',
    recordAction: 'unassign',
    itemLabel: `Google account ${account.name}`,
  });
  return { done: r.done.map((d) => d.name), problems: r.problems };
}

/** Shared helper for X disconnect in settings-x.ts. */
export async function unlistXAccount(h: Harness, account: Pick<XAccount, 'name'>): Promise<{ done: string[]; problems: string[] }> {
  const id = X_POSTS_TOOL.toolId(account.name);
  const r = await unlistAccountMissions(h, {
    account: account.name,
    tools: new Map([[id, xToolOps(h, account.name)]]),
    toolLabels: new Map([[id, 'X posts']]),
    triggerIds: X_POSTS_TOOL.triggerIds,
    section: 'integrations',
    recordAction: 'unassign',
    itemLabel: `X account ${account.name}`,
  });
  return { done: r.done.map((d) => d.name), problems: r.problems };
}

// ------------------------------------------------------------ resolving an item

interface ResolvedItem {
  kind: HolderKind;
  name: string;
  openParam: string;
  section: string;
  itemLabel: string;
}

function resolveItem(h: Harness, kind: string, name: string): ResolvedItem | null {
  if (!HOLDER_KINDS.includes(kind as HolderKind) || name === '') return null;
  if (kind === 'google') {
    const found = h.google.integration.manager.list().find((s) => s.name === name);
    if (found === undefined) return null;
    return { kind: 'google', name, openParam: `google:${name}`, section: 'integrations', itemLabel: `Google account ${name}` };
  }
  if (kind === 'x') {
    const found = h.x.integration.manager.list().find((s) => s.name === name);
    if (found === undefined) return null;
    return { kind: 'x', name, openParam: `x:${name}`, section: 'integrations', itemLabel: `X account ${name}` };
  }
  if (kind === 'mcp') {
    const st = h.mcp.state();
    const found = st.connections.find((c) => c.name === name) ?? st.broken.find((b) => b.name === name);
    if (found === undefined) return null;
    return { kind: 'mcp', name, openParam: mcpToolId(name), section: 'integrations', itemLabel: `MCP server ${name}` };
  }
  if (kind === 'tool') {
    const id = `tool:${name}`;
    const isBuiltin = h.builtinToolIds().includes(id);
    if (!isBuiltin && !ownToolOps(h, name).exists) return null;
    return { kind: 'tool', name, openParam: id, section: 'tools', itemLabel: id };
  }
  if (kind === 'skill') {
    if (!isSkillName(name) || !existsSync(h.paths.librarySkillDir(name))) return null;
    return { kind: 'skill', name, openParam: `skill:${name}`, section: 'skills', itemLabel: `skill ${name}` };
  }
  return null;
}

// ------------------------------------------------------------ holders listing

/** Lists every mission holding access to a Library item, plus missions that may be given it. */
export function holdersOf(h: Harness, kind: string, name: string): HoldersResponse | null {
  const item = resolveItem(h, kind, name);
  if (item === null) return null;

  const holders: HolderRow[] = [];
  const loadedIds = new Set<string>();
  const loadedMissions = h.registry.list();
  const disk = diskManifests(h.paths);

  const candidates: { id: string; name: string }[] = [];

  if (item.kind === 'google') {
    const driveId = driveToolId(name);
    const serviceIds = SERVICE_TOOLS.map((st) => st.toolId(name));
    for (const m of loadedMissions) {
      loadedIds.add(m.id);
      if (!isCodeOnly(h, m)) candidates.push({ id: m.id, name: displayName(m) });

      const lines: string[] = [];
      const revokeDetails: string[] = [];
      for (const st of SERVICE_TOOLS) {
        const id = st.toolId(name);
        const ops = googleToolOps(h, name, st);
        const words = levelWords(h, m, id, ops, 'integration');
        const folderCount = id === driveId ? settingsFolders(m.toolSettings?.[id]).size : 0;
        if (words.length > 0 || folderCount > 0) {
          const parts = [...words];
          if (folderCount > 0) parts.push(`in ${folderCount} ${folderCount === 1 ? 'folder' : 'folders'}`);
          lines.push(`${st.service.title}: ${parts.join(', ')}.`);
          if (words.length > 0) revokeDetails.push(`${st.service.title} (${id})`);
          if (folderCount > 0) revokeDetails.push(`${folderCount} Google Drive ${folderCount === 1 ? 'folder' : 'folders'}`);
        }
      }
      const subs = m.triggers.filter((t) => subscribesToTriggers(t, name, GOOGLE_TRIGGER_IDS));
      for (const sub of subs) {
        lines.push(subscriptionText(sub, false));
        revokeDetails.push(subscriptionText(sub, true));
      }
      if (lines.length === 0) continue;
      const locked = isCodeOnly(h, m);
      holders.push({
        id: m.id,
        name: displayName(m),
        loaded: true,
        canRevoke: !locked,
        lockedReason: locked ? 'Its manifest is part of the program.' : null,
        lines,
        revokeDetails,
      });
    }
    for (const m of disk) {
      if (loadedIds.has(m.id)) continue;
      const listed = serviceIds.filter((id) => m.tools.includes(id));
      const hasSub = m.triggers.some((t) => subscribesToTriggers(t, name, GOOGLE_TRIGGER_IDS));
      if (listed.length === 0 && !hasSub) continue;
      const details: string[] = [];
      if (listed.length > 0) details.push(`Tools from its manifest file: ${listed.join(', ')}`);
      if (hasSub) details.push('Subscriptions to Google triggers in its manifest file');
      holders.push({
        id: m.id,
        name: m.name,
        loaded: false,
        canRevoke: true,
        lockedReason: null,
        lines: ['Its manifest does not load.'],
        revokeDetails: details,
      });
    }
  } else if (item.kind === 'x') {
    const id = X_POSTS_TOOL.toolId(name);
    const ops = xToolOps(h, name);
    for (const m of loadedMissions) {
      loadedIds.add(m.id);
      if (!isCodeOnly(h, m)) candidates.push({ id: m.id, name: displayName(m) });

      const lines: string[] = [];
      const revokeDetails: string[] = [];
      const words = levelWords(h, m, id, ops, 'integration');
      if (words.length > 0) {
        lines.push(`X posts: ${words.join(', ')}.`);
        revokeDetails.push(`X posts (${id})`);
      }
      const subs = m.triggers.filter((t) => subscribesToTriggers(t, name, X_POSTS_TOOL.triggerIds));
      for (const sub of subs) {
        lines.push(subscriptionText(sub, false));
        revokeDetails.push(subscriptionText(sub, true));
      }
      if (lines.length === 0) continue;
      const locked = isCodeOnly(h, m);
      holders.push({
        id: m.id,
        name: displayName(m),
        loaded: true,
        canRevoke: !locked,
        lockedReason: locked ? 'Its manifest is part of the program.' : null,
        lines,
        revokeDetails,
      });
    }
    for (const m of disk) {
      if (loadedIds.has(m.id)) continue;
      const hasTool = m.tools.includes(id);
      const hasSub = m.triggers.some((t) => subscribesToTriggers(t, name, X_POSTS_TOOL.triggerIds));
      if (!hasTool && !hasSub) continue;
      const details: string[] = [];
      if (hasTool) details.push(`Tool ${id} from its manifest file`);
      if (hasSub) details.push('Subscriptions to X triggers in its manifest file');
      holders.push({
        id: m.id,
        name: m.name,
        loaded: false,
        canRevoke: true,
        lockedReason: null,
        lines: ['Its manifest does not load.'],
        revokeDetails: details,
      });
    }
  } else if (item.kind === 'mcp' || item.kind === 'tool') {
    const id = item.kind === 'mcp' ? mcpToolId(name) : `tool:${name}`;
    const category: ToolCategory = item.kind === 'mcp' ? 'mcp' : h.builtinToolIds().includes(id) ? 'builtin' : 'own';
    const conn = item.kind === 'mcp' ? h.mcp.state().connections.find((c) => c.name === name) : undefined;
    const ops = item.kind === 'mcp' ? mcpToolOps(h, name, conn) : (h.catalogs.tools.get(id)?.operations.map((o) => ({ action: o.action, effect: o.effect })) ?? ownToolOps(h, name).ops);

    for (const m of loadedMissions) {
      loadedIds.add(m.id);
      if (!isCodeOnly(h, m) && offeredTo(h, m, id)) candidates.push({ id: m.id, name: displayName(m) });

      const words = levelWords(h, m, id, ops, category);
      if (words.length === 0) continue;
      const locked = isCodeOnly(h, m);
      holders.push({
        id: m.id,
        name: displayName(m),
        loaded: true,
        canRevoke: !locked,
        lockedReason: locked ? 'Its manifest is part of the program.' : null,
        lines: [`${words.join(', ')}.`],
        revokeDetails: [`All operations of ${id}`],
      });
    }
    for (const m of disk) {
      if (loadedIds.has(m.id)) continue;
      if (!m.tools.includes(id)) continue;
      holders.push({
        id: m.id,
        name: m.name,
        loaded: false,
        canRevoke: true,
        lockedReason: null,
        lines: ['Its manifest does not load.'],
        revokeDetails: [`Tool ${id} from its manifest file`],
      });
    }
  } else if (item.kind === 'skill') {
    for (const m of loadedMissions) {
      loadedIds.add(m.id);
      if (skillsLocked(h, m) === null) candidates.push({ id: m.id, name: displayName(m) });
      if (!(m.skills ?? []).includes(name)) continue;
      const locked = isCodeOnly(h, m);
      holders.push({
        id: m.id,
        name: displayName(m),
        loaded: true,
        canRevoke: !locked,
        lockedReason: locked ? 'Its manifest is part of the program.' : null,
        lines: ['On.'],
        revokeDetails: [`Skill ${name}`],
      });
    }
    for (const m of disk) {
      if (loadedIds.has(m.id)) continue;
      if (!m.skills.includes(name)) continue;
      holders.push({
        id: m.id,
        name: m.name,
        loaded: false,
        canRevoke: true,
        lockedReason: null,
        lines: ['Its manifest does not load.'],
        revokeDetails: [`Skill ${name} from its manifest file`],
      });
    }
  }

  return {
    kind: item.kind,
    name: item.name,
    openParam: item.openParam,
    holders,
    candidates,
    canRevokeAll: holders.filter((r) => r.canRevoke).length >= 2,
  };
}

// ------------------------------------------------------------ revoke

async function revokeSkill(h: Harness, skill: string, missionId: string | undefined): Promise<RevokeResponse> {
  const done: RevokeDoneEntry[] = [];
  const problems: string[] = [];
  const loadedIds = new Set<string>();
  let touchedDisk = false;

  for (const v of h.registry.list()) {
    if (missionId !== undefined && v.id !== missionId) continue;
    loadedIds.add(v.id);
    if (!(v.skills ?? []).includes(skill)) continue;
    const missionName = displayName(v);
    if (isCodeOnly(h, v)) {
      problems.push(`${missionName}: its manifest is part of the program.`);
      continue;
    }
    try {
      const after = (v.skills ?? []).filter((n) => n !== skill);
      const edited = h.registry.edit(v.id, { skills: after.length > 0 ? after : undefined }, { systemFile: true });
      if (edited.version !== v.version) {
        done.push({ id: v.id, name: missionName, removed: [`skill ${skill}`], summary: `${missionName}: removed skill ${skill}.` });
        h.recordChange({
          source: 'settings',
          section: 'skills',
          action: 'revoke',
          target: v.id,
          summary: `Revoked access of ${missionName} to skill ${skill}: removed skill ${skill}.`,
        });
      }
    } catch (err) {
      const detail = (err as { problems?: string[] }).problems;
      problems.push(`${missionName}: ${detail !== undefined ? detail.join(' ') : errorText(err)}`);
    }
  }

  for (const m of diskManifests(h.paths)) {
    if (loadedIds.has(m.id)) continue;
    if (missionId !== undefined && m.id !== missionId) continue;
    if (!m.skills.includes(skill)) continue;
    try {
      if (removeSkillFromFile(m.file, skill)) {
        touchedDisk = true;
        done.push({ id: m.id, name: m.name, removed: [`skill ${skill}`], summary: `${m.name}: removed skill ${skill} from its manifest file.` });
        h.recordChange({
          source: 'settings',
          section: 'skills',
          action: 'revoke',
          target: m.id,
          summary: `Revoked access of ${m.name} to skill ${skill} in its manifest file: removed skill ${skill}.`,
        });
      }
    } catch (err) {
      problems.push(`${m.name}: ${errorText(err)}`);
    }
  }

  if (touchedDisk) h.registry.reload();
  if (done.length > 0) await h.missions.changed().catch(() => undefined);
  return { ok: problems.length === 0, done, problems };
}

/** Revokes access of one mission (or all missions) to a Library item. Returns null when the item does not exist. */
export async function revokeAccess(
  h: Harness,
  kind: string,
  name: string,
  target: { missionId?: string; all?: boolean },
): Promise<RevokeResponse | null> {
  const item = resolveItem(h, kind, name);
  if (item === null) return null;
  const missionId = target.all === true ? undefined : target.missionId;

  if (item.kind === 'google') {
    const tools = new Map<string, ToolOperation[]>(SERVICE_TOOLS.map((st) => [st.toolId(name), googleToolOps(h, name, st)]));
    const toolLabels = new Map<string, string>(SERVICE_TOOLS.map((st) => [st.toolId(name), st.service.title]));
    return unlistAccountMissions(h, {
      account: name,
      tools,
      toolLabels,
      triggerIds: GOOGLE_TRIGGER_IDS,
      section: 'integrations',
      recordAction: 'revoke',
      itemLabel: `Google account ${name}`,
      ...(missionId !== undefined ? { missionId } : {}),
    });
  }
  if (item.kind === 'x') {
    const id = X_POSTS_TOOL.toolId(name);
    return unlistAccountMissions(h, {
      account: name,
      tools: new Map([[id, xToolOps(h, name)]]),
      toolLabels: new Map([[id, 'X posts']]),
      triggerIds: X_POSTS_TOOL.triggerIds,
      section: 'integrations',
      recordAction: 'revoke',
      itemLabel: `X account ${name}`,
      ...(missionId !== undefined ? { missionId } : {}),
    });
  }
  if (item.kind === 'mcp') {
    const id = mcpToolId(name);
    const conn = h.mcp.state().connections.find((c) => c.name === name);
    return unlistAccountMissions(h, {
      account: '',
      tools: new Map([[id, mcpToolOps(h, name, conn)]]),
      toolLabels: new Map([[id, id]]),
      triggerIds: [],
      section: 'integrations',
      recordAction: 'revoke',
      itemLabel: `MCP server ${name}`,
      ...(missionId !== undefined ? { missionId } : {}),
    });
  }
  if (item.kind === 'tool') {
    const id = `tool:${name}`;
    const ops = h.catalogs.tools.get(id)?.operations.map((o) => ({ action: o.action, effect: o.effect })) ?? ownToolOps(h, name).ops;
    return unlistAccountMissions(h, {
      account: '',
      tools: new Map([[id, ops]]),
      toolLabels: new Map([[id, id]]),
      triggerIds: [],
      section: 'tools',
      recordAction: 'revoke',
      itemLabel: id,
      ...(missionId !== undefined ? { missionId } : {}),
    });
  }
  return revokeSkill(h, name, missionId);
}

// ------------------------------------------------------------ routes

export function accessHolderRoutes(h: Harness): PageRoute[] {
  const getHolders: RouteHandler = (req, res) => {
    const kind = req.params.kind ?? '';
    const name = req.params.name ?? '';
    const data = holdersOf(h, kind, name);
    if (data === null) return fail(res, 404, `No such ${kind || 'item'} named ${name}.`);
    res.json(data);
  };

  const postRevoke: RouteHandler = async (req, res) => {
    const body = bodyObject(req.body);
    const kind = typeof body?.kind === 'string' ? body.kind : '';
    const name = typeof body?.name === 'string' ? body.name : '';
    const all = body?.all === true;
    const missionId = typeof body?.missionId === 'string' && body.missionId !== '' ? body.missionId : undefined;
    if (kind === '' || name === '') return fail(res, 400, 'The body must give "kind" and "name".');
    if (!all && missionId === undefined) return fail(res, 400, 'The body must give "missionId" or "all": true.');
    const result = await revokeAccess(h, kind, name, all ? { all: true } : { missionId });
    if (result === null) return fail(res, 404, `No such ${kind} named ${name}.`);
    res.json(result);
  };

  return [
    { method: 'GET', path: '/api/settings/access/holders/:kind/:name', handler: getHolders },
    { method: 'POST', path: '/api/settings/access/revoke', handler: postRevoke },
  ];
}
