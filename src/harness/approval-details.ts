import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { findLibraryMission, readLibrary } from '../library/index.js';
import { accessLines, actionLabel, convertLegacy, toolAccess, ACCESS_WORDS, type OperationsOf } from '../manifest/access.js';
import type { Paths } from '../paths.js';
import { libraryDir as programLibraryDir } from '../program.js';
import { alwaysAsks, visibleLine } from '../safety/index.js';
import { toolEntries } from '../manifest/yaml-write.js';
import { REGISTRY_ACTION_IDS } from '../tools/index.js';
import type { ApprovalRequest, GateRule, Manifest, MissionRegistry, Store, ToolSettings, ToolSettingsSpec } from '../types.js';

/**
 * The text the harness adds to an approval request of the mission admin (§4.2, §4.2.1):
 * what an edit changes, what a deletion removes, which credentials a new mission lacks (§A.5), and
 * the access of a mission to each operation of its tools (§D.3).
 */

export interface ApprovalDetailsContext {
  registry: Pick<MissionRegistry, 'get' | 'getByName'>;
  store: Pick<Store, 'getSession' | 'peekEvents' | 'listRuns'>;
  paths: Pick<Paths, 'missionDir' | 'memoryDir' | 'dataDir' | 'skillsDir' | 'missionFolderName' | 'archivedMemoryDir'>;
  pendingApprovals(): ApprovalRequest[];
  credentialIdsOf(manifest: Pick<Manifest, 'tools' | 'triggers'>): string[];
  hasSecret(id: string): Promise<boolean>;
  /** The operations of a tool of the catalog. Without it, the access is not listed. */
  operationsOf?: OperationsOf;
  /** The folder of the mission library. Default: the one that comes with the program. */
  libraryDir?: () => string;
  /** The names of the valid skills of the skill library. Without it, the skill names are not checked. */
  librarySkills?: () => readonly string[];
  /**
   * The text of a request of a tool that is not a registry tool, such as the mail that a Gmail tool
   * would send (§A.6). Undefined when the tool adds nothing.
   */
  toolDetails?: (req: ApprovalRequest) => Promise<string | undefined>;
  /** What the settings of a tool mean, such as the folders of a Drive tool (§A.6). Without it, settings are shown as they are. */
  settingsSpec?: (toolId: string) => ToolSettingsSpec | undefined;
}

/** The tool ids and the settings of a list of tools in either form, from an input that is not validated yet (§A.4). */
function splitTools(value: unknown): { tools: string[]; settings: Record<string, ToolSettings> } {
  const tools: string[] = [];
  const settings: Record<string, ToolSettings> = {};
  for (const t of asList<unknown>(value)) {
    if (typeof t === 'string') tools.push(t);
    else if (t !== null && typeof t === 'object' && typeof (t as { use?: unknown }).use === 'string') {
      const { use, ...rest } = t as { use: string } & Record<string, unknown>;
      tools.push(use);
      if (Object.keys(rest).length > 0) settings[use] = rest;
    }
  }
  return { tools, settings };
}

/** The settings of each tool in words, such as the folders of a Drive tool. */
function settingsText(settings: Record<string, ToolSettings>, ctx: ApprovalDetailsContext): string[] {
  return Object.entries(settings).map(([toolId, x]) => {
    const words = ctx.settingsSpec?.(toolId)?.describe?.(x) ?? JSON.stringify(x);
    return `Settings of ${visibleLine(toolId)}: ${visibleLine(words)}`;
  });
}

/** What an edit changes in the settings of the tools, such as `- tool:drive_work, folder invoices: Off to Read`. */
function settingsChanges(before: Record<string, ToolSettings>, after: Record<string, ToolSettings>, ctx: ApprovalDetailsContext): string[] {
  const lines: string[] = [];
  for (const toolId of [...new Set([...Object.keys(before), ...Object.keys(after)])].sort()) {
    const b = before[toolId];
    const a = after[toolId];
    if (JSON.stringify(b ?? null) === JSON.stringify(a ?? null)) continue;
    const spec = ctx.settingsSpec?.(toolId)?.changes;
    const changed = spec !== undefined ? spec(b, a) : [`${JSON.stringify(b ?? {})} to ${JSON.stringify(a ?? {})}`];
    for (const c of changed) lines.push(`- ${visibleLine(toolId)}, ${visibleLine(c)}`);
  }
  return lines;
}

/** Undefined for a request that needs nothing beyond its input. */
export async function approvalDetails(req: ApprovalRequest, ctx: ApprovalDetailsContext): Promise<string | undefined> {
  switch (req.action) {
    case REGISTRY_ACTION_IDS.create:
      return createDetails(req.input, ctx);
    case REGISTRY_ACTION_IDS.edit:
      return editDetails(req.input, ctx);
    case REGISTRY_ACTION_IDS.freeze:
      return freezeDetails(req.input, ctx);
    case REGISTRY_ACTION_IDS.delete:
      return deleteDetails(req.input, ctx);
    default:
      return ctx.toolDetails === undefined ? undefined : ctx.toolDetails(req);
  }
}

function findMission(ref: unknown, ctx: ApprovalDetailsContext): Manifest | undefined {
  if (typeof ref !== 'string') return undefined;
  return ctx.registry.get(ref) ?? ctx.registry.getByName(ref);
}

async function missingOf(manifest: Pick<Manifest, 'tools' | 'triggers'>, ctx: ApprovalDetailsContext): Promise<string[]> {
  const missing: string[] = [];
  for (const id of ctx.credentialIdsOf(manifest)) {
    try {
      if (!(await ctx.hasSecret(id))) missing.push(id);
    } catch {
      // The Keychain could not be asked. The request is still shown.
    }
  }
  return missing;
}

function missingText(missing: string[]): string {
  if (missing.length === 0) return 'Credentials: none is missing.';
  return [
    'Credentials that have no value yet. A run of the mission does not start until each one is entered with "mission-agent secret set <id>":',
    ...missing.map((id) => `- ${id}`),
  ].join('\n');
}

function asList<T>(value: unknown): T[] {
  return Array.isArray(value) ? (value as T[]) : [];
}

/** The gates of an input that is not validated yet: only the entries with a kind and an action. */
function gatesOf(value: unknown): GateRule[] {
  return asList<unknown>(value).filter(
    (g): g is GateRule => g !== null && typeof g === 'object' && typeof (g as GateRule).use === 'string' && typeof (g as GateRule).for === 'string',
  );
}

/** The access of each listed tool, each operation with its state (§D.3). */
function accessText(m: Pick<Manifest, 'tools' | 'gates'>, ctx: ApprovalDetailsContext): string[] {
  if (ctx.operationsOf === undefined) return [];
  if (m.tools.length === 0) return ['Access: no tool, so only the message tool, the delete tool and the file tools.'];
  return ['Access of each tool. Allowed runs with no approval, Ask waits for your approval, Off never runs:', ...accessLines(m, ctx.operationsOf, alwaysAsks, { withOff: true }).map((l) => `- ${visibleLine(l)}`)];
}

/** What an edit changes in the access, such as `tool:gmail, send (action:email.send): Off to Ask` (§D.3). */
function accessChanges(before: Manifest, after: Pick<Manifest, 'tools' | 'gates'>, ops: OperationsOf): string[] {
  const lines: string[] = [];
  for (const toolId of [...new Set([...before.tools, ...after.tools])]) {
    const known = ops(toolId);
    if (known === undefined) continue;
    const now = new Map(toolAccess(before, toolId, known, alwaysAsks).map((o) => [o.action, o]));
    for (const o of toolAccess(after, toolId, known, alwaysAsks)) {
      const b = now.get(o.action);
      if (b === undefined) continue;
      const name = `${toolId}, ${actionLabel(o.action)} (${o.action})`;
      if (b.state !== o.state) lines.push(`- ${visibleLine(name)}: ${ACCESS_WORDS[b.state]} to ${ACCESS_WORDS[o.state]}`);
      else if (o.state === 'ask' && b.note !== o.note) lines.push(`- ${visibleLine(name)}: Ask, with the note ${o.note === undefined ? 'removed' : `"${visibleLine(o.note)}"`}`);
    }
  }
  return lines;
}

/** The skill names of an input that is not validated yet. */
function skillsOf(value: unknown): string[] {
  return [...new Set(asList<unknown>(value).filter((s): s is string => typeof s === 'string'))];
}

/** The names that the skill library does not have, as a line, or nothing. */
function unknownSkills(names: readonly string[], ctx: ApprovalDetailsContext, keep: readonly string[] = []): string[] {
  if (ctx.librarySkills === undefined) return [];
  const library = new Set(ctx.librarySkills());
  const unknown = names.filter((n) => !library.has(n) && !keep.includes(n));
  return unknown.length === 0 ? [] : [`Not skills of the library, so the change will fail: ${unknown.map(visibleLine).join(', ')}.`];
}

/** The skills of the library that a new mission may use (§A.3). */
function skillsText(names: readonly string[]): string {
  return names.length === 0 ? 'Skills of the library: none, so every skill of the library is off.' : `Skills of the library that it may use: ${names.map(visibleLine).join(', ')}. Every other skill of the library is off.`;
}

/** What an edit changes in the skills of the library: each skill that is switched on or off. */
function skillChanges(before: readonly string[], after: readonly string[]): string[] {
  const lines: string[] = [];
  for (const n of after) if (!before.includes(n)) lines.push(`- skill ${visibleLine(n)}: Off to On`);
  for (const n of before) if (!after.includes(n)) lines.push(`- skill ${visibleLine(n)}: On to Off`);
  return lines;
}

/**
 * A mission of the mission library is added by its name, so the input does not hold its
 * manifest. The details hold it, as JSON, so the user approves the whole manifest (§4.2).
 */
async function libraryDetails(ref: string, ctx: ApprovalDetailsContext): Promise<string> {
  const shown = visibleLine(ref);
  let found;
  try {
    found = findLibraryMission(readLibrary((ctx.libraryDir ?? programLibraryDir)()), ref);
  } catch (err) {
    return `The mission library cannot be read (${visibleLine(err instanceof Error ? err.message : String(err))}). Adding "${shown}" will fail.`;
  }
  if (found === undefined) return `The mission library has no mission "${shown}". Adding it will fail.`;
  const m = found.manifest;
  const lines = [
    `Adds the mission ${m.name} from the mission library to this agent, with the id ${m.id}.`,
    'Its manifest, as published:',
    JSON.stringify(m, null, 2),
  ];
  if (found.skills.length > 0) lines.push(`It also brings these skills: ${found.skills.join(', ')}.`);
  if (ctx.operationsOf !== undefined) lines.push(...accessText(convertLegacy(m, ctx.operationsOf).manifest, ctx));
  if (ctx.registry.get(m.id) !== undefined) lines.push('This agent already has this mission. Adding it will fail.');
  lines.push(missingText(await missingOf(m, ctx)));
  return lines.join('\n');
}

async function createDetails(input: Record<string, unknown>, ctx: ApprovalDetailsContext): Promise<string> {
  if (typeof input.library_mission === 'string') return libraryDetails(input.library_mission, ctx);
  const draft = (input.manifest ?? {}) as Record<string, unknown>;
  // The draft is not validated yet, so its name may hold a line break or a control character.
  const name = typeof draft.name === 'string' ? visibleLine(draft.name) : '(no name)';
  const { tools, settings } = splitTools(draft.tools);
  const missing = await missingOf({ tools, triggers: asList(draft.triggers) }, ctx);
  const skills = skillsOf(draft.skills);
  return [
    `Creates the mission ${name} with the manifest below.`,
    ...accessText({ tools, gates: gatesOf(draft.gates) }, ctx),
    ...settingsText(settings, ctx),
    skillsText(skills),
    ...unknownSkills(skills, ctx),
    missingText(missing),
  ].join('\n');
}

/** A value as the user reads it: a text as it is, anything else as JSON. */
function show(value: unknown): string {
  if (value === undefined || value === null) return '(not set, the default applies)';
  if (typeof value === 'string') return value;
  return JSON.stringify(value);
}

function indent(text: string): string {
  return text
    .split('\n')
    .map((l) => `    ${l}`)
    .join('\n');
}

async function editDetails(input: Record<string, unknown>, ctx: ApprovalDetailsContext): Promise<string> {
  const current = findMission(input.mission, ctx);
  if (current === undefined) return `There is no loaded mission "${visibleLine(show(input.mission))}". The edit will fail.`;
  const changes = (input.changes ?? {}) as Record<string, unknown>;
  const lines = [`Changes to the mission ${current.name} (${current.id}), now at version ${current.version}:`];
  const record = current as unknown as Record<string, unknown>;
  for (const [field, next] of Object.entries(changes)) {
    if (next === undefined) continue;
    // The tools as the manifest writes them: a tool with settings in the mapping form.
    const now = field === 'context' ? current.context.instructions : field === 'tools' ? toolEntries(current.tools, current.toolSettings) : record[field];
    const after = field === 'context' && next !== null && typeof next === 'object' ? (next as { instructions?: unknown }).instructions : next;
    if (JSON.stringify(now) === JSON.stringify(after)) {
      lines.push(`- ${visibleLine(field)}: unchanged`);
      continue;
    }
    const label = field === 'context' ? 'context.instructions' : visibleLine(field);
    lines.push(`- ${label}`, '  now:', indent(show(now)), '  new:', indent(show(after)));
  }
  const split = changes.tools !== undefined && changes.tools !== null ? splitTools(changes.tools) : undefined;
  const tools = split !== undefined ? split.tools : current.tools;
  if (ctx.operationsOf !== undefined && (changes.tools !== undefined || changes.gates !== undefined)) {
    const before = convertLegacy(current, ctx.operationsOf).manifest;
    const after = { tools, gates: changes.gates !== undefined && changes.gates !== null ? gatesOf(changes.gates) : before.gates };
    const changed = accessChanges(before, after, ctx.operationsOf);
    lines.push(changed.length > 0 ? 'What changes in the access:' : 'The access of every operation stays the same.', ...changed);
    lines.push(...accessText(after, ctx));
  }
  if (split !== undefined) {
    // A new list of tools replaces the settings: a tool given as a plain id has none.
    const changed = settingsChanges(current.toolSettings ?? {}, split.settings, ctx);
    lines.push(changed.length > 0 ? 'What changes in the settings of the tools, such as the folders of a Drive tool:' : 'The settings of the tools stay the same.', ...changed);
    lines.push(...settingsText(split.settings, ctx));
  }
  if (changes.skills !== undefined) {
    const before = current.skills ?? [];
    const after = changes.skills === null ? [] : skillsOf(changes.skills);
    const changed = skillChanges(before, after);
    lines.push(changed.length > 0 ? 'What changes in the skills of the library:' : 'The skills of the library stay the same.', ...changed);
    lines.push(...unknownSkills(after, ctx, before));
  }
  const triggers = changes.triggers !== undefined && changes.triggers !== null ? asList(changes.triggers) : current.triggers;
  lines.push(missingText(await missingOf({ tools, triggers: triggers as Manifest['triggers'] }, ctx)));
  return lines.join('\n');
}

function freezeDetails(input: Record<string, unknown>, ctx: ApprovalDetailsContext): string {
  const current = findMission(input.mission, ctx);
  const name = current?.name ?? visibleLine(show(input.mission));
  if (input.frozen === false) return `Makes the ${current?.status === 'archived' ? 'archived' : 'frozen'} mission ${name} active again.`;
  return `Freezes the mission ${name}: it no longer runs, its waiting approvals are cancelled, and its folder is kept.`;
}

function countFiles(dir: string): number {
  if (!existsSync(dir)) return 0;
  let n = 0;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) n += countFiles(join(dir, entry.name));
    else if (entry.isFile()) n += 1;
  }
  return n;
}

function countDirs(dir: string): number {
  if (!existsSync(dir)) return 0;
  return readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory()).length;
}

function plural(n: number, one: string, many: string): string {
  return `${n} ${n === 1 ? one : many}`;
}

function deleteDetails(input: Record<string, unknown>, ctx: ApprovalDetailsContext): string {
  const current = findMission(input.mission, ctx);
  if (current === undefined) return `There is no loaded mission "${visibleLine(show(input.mission))}". The deletion may fail.`;
  const id = current.id;
  // The memory index is a file of the memory folder, but not a note.
  const notes = Math.max(0, countFiles(ctx.paths.memoryDir(id)) - 1);
  const approvals = ctx.pendingApprovals().filter((r) => r.missionId === id).length;
  const events = ctx.store.peekEvents(id).length;
  const lines = [
    `Deleting the mission ${current.name} (${id}) removes everything below:`,
    `- its folder missions/${ctx.paths.missionFolderName(id)}/, with:`,
    '  - manifest.yaml, its gates included',
    `  - memory/: the index and ${plural(notes, 'note', 'notes')}`,
    `  - skills/: ${plural(countDirs(ctx.paths.skillsDir(id)), 'skill', 'skills')}`,
    `  - data/: ${plural(countFiles(ctx.paths.dataDir(id)), 'file', 'files')}`,
    ...(existsSync(ctx.paths.archivedMemoryDir(id)) ? [`- its archived notes, in archive/memory/${ctx.paths.missionFolderName(id)}/`] : []),
    `- its session: ${ctx.store.getSession(id) === undefined ? 'none yet' : 'the whole conversation'}`,
    `- its waiting approvals: ${approvals}`,
    `- its queued events: ${events}`,
    'It keeps the logbook rows of its runs, so the cost history stays complete.',
    'It removes no tool, no trigger and no credential, and leaves untouched what the mission created in outside systems.',
  ];
  return lines.join('\n');
}
