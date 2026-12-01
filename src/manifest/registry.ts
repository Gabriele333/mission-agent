import { createHash } from 'node:crypto';
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  watch,
  writeFileSync,
  type FSWatcher,
} from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import type { Paths } from '../paths.js';
import type {
  AgentConfig,
  CodeCatalog,
  EditOptions,
  Manifest,
  ManifestDraft,
  ManifestError,
  MissionId,
  MissionRegistry,
  FolderNote,
  GateRule,
  MissionStatus,
  ToolOperation,
} from '../types.js';
import { MANIFEST_FORMAT } from '../types.js';
import { convertLegacy, isChangingAction, isLegacyManifest, type OperationsOf } from './access.js';
import { alwaysAsks } from '../safety/gate.js';
import { CODE_ONLY_SYSTEM_IDS, folderNameProblem, generateMissionId, isSystemMissionId, MISSION_ID_RE } from './ids.js';
import { isOverviewNoteOf, missionsIndexText, overviewNoteText, type IndexEntry } from './overview.js';
import { checkManifestData, parseManifestText } from './schema.js';
import { commandProblem } from '../triage/mission-commands.js';
import { validateManifest } from './validate.js';
import type { OwedSkills } from '../skills/owed.js';
import { bumpVersionText, convertManifestText, manifestToPlain, serializeManifest, toolEntries, updateManifestText } from './yaml-write.js';

export interface MissionRegistryOptions {
  paths: Paths;
  catalog: CodeCatalog;
  config: () => AgentConfig;
  /** Manifests that are part of the code, such as the mission admin's. Never read from or written to a file. */
  codeManifests: readonly Manifest[];
  /** Remembers the content hash of each manifest file between scans. */
  memory: { get(key: string): string | undefined; set(key: string, value: string): void };
  /** Wait after a file change before the registry scans again. Default 200 ms. */
  watchDebounceMs?: number;
  /**
   * False for a registry that must never move a mission's folder, such as the one of a command
   * that runs next to the harness. Default true.
   */
  moveFolders?: boolean;
  /** Decides when a folder may move. Without it, a folder moves at once. */
  folderMoves?: FolderMoves;
  /** Called after a mission's folder moved, with the real paths of the folder before and after. */
  onFolderMoved?: (id: MissionId, fromRealPath: string, toRealPath: string) => void;
  /**
   * False for a registry that must never write a manifest that it converts from a legacy manifest
   * (§D.3), such as the one of a command that runs next to the harness. It then converts in memory
   * only. Default true.
   */
  convertFiles?: boolean;
  /**
   * Called once after the registry wrote a legacy manifest converted to format 2, with the gates it
   * added. The harness writes a row of the record of changes.
   */
  onConverted?: (m: Manifest, source: string, added: GateRule[]) => void;
  /**
   * The names of the valid skills of the library (§A.3). A write that adds a skill outside this
   * list is refused. A manifest that lists a skill the library does not have still loads: the skill
   * is left out of its runs. Without it, no skill name is checked against the library.
   */
  librarySkills?: () => readonly string[];
  /**
   * The skill names that the move of version 0.2.11 owes to each manifest (§E.2.3). The registry
   * adds them when it loads the manifest, keeps its version, and tells `onSkillsGranted`.
   */
  owedSkills?: OwedSkills;
  /** Called once after the registry added owed skill names to a manifest file. The harness writes a row of the record of changes. */
  onSkillsGranted?: (m: Manifest, source: string, added: string[]) => void;
  log?: (text: string) => void;
}

/**
 * The order of a folder's move and the runs of its mission (§A.4). The harness gives the
 * dispatcher's order here: no run of a mission starts while its folder moves.
 */
export interface FolderMoves {
  /** True when the mission has no run in progress, so its folder can move now. */
  canMove(id: MissionId): boolean;
  /**
   * Called once for a mission whose folder cannot move now. Calls `move` when the run in progress
   * has ended, before the next run of the mission starts.
   */
  moveLater(id: MissionId, move: () => void): void;
}

export interface WatchingMissionRegistry extends MissionRegistry {
  /** Scans again when a file under `missions/` changes. */
  watch(): void;
  stopWatching(): void;
}

/** A manifest given to create or edit is invalid. Nothing was written. */
export class ManifestValidationError extends Error {
  readonly problems: string[];
  constructor(problems: string[]) {
    super(`The manifest is invalid:\n${problems.map((p) => `- ${p}`).join('\n')}`);
    this.name = 'ManifestValidationError';
    this.problems = problems;
  }
}

/** The operation is not allowed on a system mission (§4). */
export class SystemMissionError extends Error {
  constructor(id: MissionId, operation: string) {
    super(`${id} is a system mission and cannot be ${operation}. Only a developer changes it, in the code.`);
    this.name = 'SystemMissionError';
  }
}

export class MissionNotFoundError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MissionNotFoundError';
  }
}

const HASH_KEY_PREFIX = 'manifest_hash:';
const MANIFEST_FILE = 'manifest.yaml';

function hashOf(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

function writeAtomic(file: string, text: string): void {
  const tmp = `${file}.tmp`;
  writeFileSync(tmp, text);
  renameSync(tmp, file);
}

/** System missions first, then by name. */
function compareManifests(a: Manifest, b: Manifest): number {
  const sa = isSystemMissionId(a.id) ? 0 : 1;
  const sb = isSystemMissionId(b.id) ? 0 : 1;
  if (sa !== sb) return sa - sb;
  return a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
}

interface Candidate {
  manifest: Manifest;
  source: string;
  /** Set for a manifest read from a file: the name of its folder under `missions/`. */
  dir?: string;
  /** Set for a manifest read from a file. */
  file?: { path: string; text: string };
}

/** The id in a manifest text that does not load, so that its folder stays known. */
function looseId(text: string): string | undefined {
  const m = /^id:[ \t]*["']?(m_[0-9a-z]{12})["']?[ \t]*(#.*)?$/m.exec(text);
  return m?.[1];
}

/** True when two paths are the same entry on the disk, as on a disk that ignores case. */
function sameEntry(a: string, b: string): boolean {
  try {
    const x = statSync(a);
    const y = statSync(b);
    return x.ino === y.ino && x.dev === y.dev;
  } catch {
    return false;
  }
}

/** Renames a folder. A change of case only goes through a hidden name, for a disk that ignores case. */
function renameFolder(from: string, to: string): void {
  if (from !== to && sameEntry(from, to)) {
    const tmp = join(from, '..', `.moving-${process.pid}-${Date.now()}`);
    renameSync(from, tmp);
    renameSync(tmp, to);
    return;
  }
  renameSync(from, to);
}

/**
 * An own tool that is written to `library/tools/` but loads only at the next start (chapter 7.6). A
 * mission that lists it can be installed, and stays not loaded until that start.
 */
export interface PendingTool {
  id: string;
  actions: string[];
  /** The operations with their marks, when they are known. An action without one counts as changing. */
  operations?: readonly ToolOperation[];
}

/** Which access a mission that is added with its files gets (chapter 5.2, 7.7). See MissionRegistry.install. */
export type InstallAccess = { kind: 'keep' } | { kind: 'none' } | { kind: 'asked'; tools: readonly string[] };

export interface InstallOptions {
  pendingTools?: readonly PendingTool[];
  access?: InstallAccess;
  /**
   * The skills of the library that the mission keeps (§A.3). Without it, a mission added with
   * `access: keep` keeps the list of its file, and any other access leaves the list empty.
   */
  skills?: readonly string[];
}

/** The catalog with the ids and actions of the pending tools added. */
function withPending(catalog: CodeCatalog, pending: readonly PendingTool[]): CodeCatalog {
  return {
    ...catalog,
    toolIds: () => [...new Set([...catalog.toolIds(), ...pending.map((p) => p.id)])],
    toolOperations: (id) => catalog.toolOperations(id) ?? pendingOperations(pending, id),
    actionIds: () => [...new Set([...catalog.actionIds(), ...pending.flatMap((p) => p.actions)])],
    toolReservedFor: (id) => catalog.toolReservedFor(id),
    triggerIds: () => catalog.triggerIds(),
    validateTriggerParams: (sub) => catalog.validateTriggerParams(sub),
  };
}

/** The operations of a pending tool. An action with no known mark counts as changing. */
function pendingOperations(pending: readonly PendingTool[], id: string): ToolOperation[] | undefined {
  const p = pending.find((x) => x.id === id);
  if (p === undefined) return undefined;
  if (p.operations !== undefined) return p.operations.map((o) => ({ ...o }));
  return p.actions.map((action) => ({ action, effect: 'change' as const }));
}

export function createMissionRegistry(options: MissionRegistryOptions): WatchingMissionRegistry {
  const { paths, catalog, memory } = options;
  const debounceMs = options.watchDebounceMs ?? 200;
  const codeIds = new Set(options.codeManifests.map((m) => m.id));
  const log = options.log ?? (() => {});
  const mayMove = options.moveFolders !== false;
  const mayConvertFiles = options.convertFiles !== false;
  const operationsOf: OperationsOf = (id) => catalog.toolOperations(id);

  let valid = new Map<MissionId, Manifest>();
  let sorted: Manifest[] = [];
  let errs: ManifestError[] = [];
  let notes: FolderNote[] = [];
  let fingerprint = JSON.stringify({ sorted, errs, notes });
  const fileTexts = new Map<MissionId, string>();
  const listeners: (() => void)[] = [];
  /** The missions whose folder waits for the end of a run before it moves. */
  const waiting = new Set<MissionId>();
  /** The lines already written to the log, so a clash is logged once. */
  const logged = new Set<string>();
  let watcher: FSWatcher | undefined;
  let timer: NodeJS.Timeout | undefined;

  const ctx = () => ({ catalog, config: options.config() });
  const relSource = (dir: string) => `missions/${dir}/${MANIFEST_FILE}`;
  const folderPath = (folder: string) => join(paths.missionsDir, folder);
  const archivePath = (folder: string) => join(paths.archiveDir, 'memory', folder);

  function logOnce(text: string): void {
    if (logged.has(text)) return;
    logged.add(text);
    log(text);
  }

  /** Schema and catalog checks for a manifest object. Does not check the name against other missions. */
  function check(data: unknown, pending: readonly PendingTool[] = [], before?: Manifest | null): { manifest?: Manifest; problems: string[] } {
    const parsed = checkManifestData(data);
    if (!parsed.ok) return { problems: parsed.errors };
    const base = pending.length === 0 ? ctx() : { ...ctx(), catalog: withPending(catalog, pending) };
    const problems = validateManifest(parsed.manifest, before === undefined ? base : { ...base, before });
    return problems.length > 0 ? { problems } : { manifest: parsed.manifest, problems: [] };
  }

  function nameUser(name: string, exceptId: MissionId | undefined): Manifest | undefined {
    for (const m of valid.values()) if (m.name === name && m.id !== exceptId) return m;
    return undefined;
  }

  interface Scan {
    candidates: Candidate[];
    errors: ManifestError[];
    /** The folder of each user mission whose manifest does not load, so its folder stays known. */
    loose: Map<MissionId, string>;
  }

  function scan(): Scan {
    const candidates: Candidate[] = [];
    const errors: ManifestError[] = [];
    const loose = new Map<MissionId, string>();
    const keepLoose = (id: string | undefined, dir: string) => {
      if (id !== undefined && MISSION_ID_RE.test(id) && !loose.has(id)) loose.set(id, dir);
    };

    for (const cm of options.codeManifests) {
      const { manifest, problems } = check(manifestToPlain(convertLegacy(cm, operationsOf).manifest));
      if (manifest === undefined) for (const message of problems) errors.push({ source: cm.id, message });
      else candidates.push({ manifest, source: cm.id });
    }

    if (!existsSync(paths.missionsDir)) return { candidates, errors, loose };
    const dirs = readdirSync(paths.missionsDir, { withFileTypes: true })
      // A hidden folder, such as one of a notes app or of a move in progress, is not a mission.
      .filter((e) => e.isDirectory() && !e.name.startsWith('.'))
      .map((e) => e.name)
      .sort();
    for (const dir of dirs) {
      const source = relSource(dir);
      const file = join(paths.missionsDir, dir, MANIFEST_FILE);
      if (!existsSync(file)) {
        // The folders of the mission admin and of self-improve hold no manifest (§4).
        if (!isSystemMissionId(dir) && !codeIds.has(dir)) {
          errors.push({ source: `missions/${dir}`, message: `The folder has no ${MANIFEST_FILE}.` });
        }
        continue;
      }
      // An error in one file, of any kind, stops only that mission (§A.4, §H).
      try {
        const text = readFileSync(file, 'utf8');
        const parsed = parseManifestText(text);
        if (!parsed.ok) {
          for (const message of parsed.errors) errors.push({ source, message });
          // A folder of version 0.2.8 or earlier is named after the id, which then stays known.
          keepLoose(looseId(text) ?? (MISSION_ID_RE.test(dir) ? dir : undefined), dir);
          continue;
        }
        const m = parsed.manifest;
        const problems: string[] = [];
        // A system mission's folder is its id. A user mission's folder is named after the mission (§A.4).
        if (isSystemMissionId(m.id) && m.id !== dir) {
          problems.push(`The manifest of the system mission ${m.id} must be in missions/${m.id}/.`);
        } else if (!isSystemMissionId(m.id) && isSystemMissionId(dir)) {
          problems.push(`The folder missions/${dir}/ belongs to the system mission ${dir}. The mission ${m.id} cannot be in it.`);
        }
        if (CODE_ONLY_SYSTEM_IDS.includes(m.id) || codeIds.has(m.id)) {
          problems.push(`The manifest of ${m.id} is part of the harness code. This file is not used.`);
        }
        problems.push(...validateManifest(m, ctx()));
        if (problems.length > 0) {
          for (const message of problems) errors.push({ source, message });
          if (!isSystemMissionId(dir)) keepLoose(m.id, dir);
          continue;
        }
        candidates.push({ manifest: m, source, dir, file: { path: file, text } });
      } catch (err) {
        errors.push({ source, message: `The file could not be read: ${err instanceof Error ? err.message : String(err)}` });
      }
    }
    return { candidates, errors, loose };
  }

  /**
   * One id in two folders: the folder named after the mission is the mission, then the folder
   * named after the id, then the first by name. The others are not loaded, and nothing in them changes.
   */
  function oneFolderPerId(candidates: Candidate[], errors: ManifestError[]): Candidate[] {
    const byId = new Map<MissionId, Candidate[]>();
    for (const c of candidates) {
      if (c.dir === undefined) continue;
      byId.set(c.manifest.id, [...(byId.get(c.manifest.id) ?? []), c]);
    }
    const dropped = new Set<Candidate>();
    for (const [id, group] of byId) {
      if (group.length < 2) continue;
      const known = paths.missionFolders.get(id);
      const pick =
        group.find((c) => c.dir === c.manifest.name) ??
        group.find((c) => c.dir === known) ??
        group.find((c) => c.dir === id) ??
        (group[0] as Candidate);
      for (const c of group) {
        if (c === pick) continue;
        dropped.add(c);
        errors.push({
          source: c.source,
          message: `The manifest has the id ${id}, which the mission in missions/${pick.dir}/ has too. This folder is not loaded. Nothing in it was changed.`,
        });
      }
    }
    return candidates.filter((c) => !dropped.has(c));
  }

  /** The version rule of §A.4: a file whose content changed since the last scan gets version + 1. */
  function applyVersionRule(c: Candidate & { file: { path: string; text: string } }): void {
    const key = HASH_KEY_PREFIX + c.manifest.id;
    const previous = memory.get(key);
    let text = c.file.text;
    let hash = hashOf(text);
    if (previous !== undefined && previous !== hash) {
      const version = c.manifest.version + 1;
      const bumped = { ...c.manifest, version };
      text = bumpVersionText(text, version) ?? updateManifestText(text, bumped);
      writeAtomic(c.file.path, text);
      c.manifest = bumped;
      hash = hashOf(text);
    }
    if (previous !== hash) memory.set(key, hash);
    c.file.text = text;
  }

  /**
   * Converts a legacy manifest that loads to format 2 (§D.3). Each operation of a listed tool that
   * has no gate gets the gate of its old default, so the decision of the gate stays the same. The
   * file is written once, with its comments where the writer can keep them, and its version stays.
   * A registry that must not write converts in memory only.
   */
  function convertFile(c: Candidate & { file: { path: string; text: string } }): void {
    if (!isLegacyManifest(c.manifest)) return;
    const { manifest, added } = convertLegacy(c.manifest, operationsOf);
    c.manifest = manifest;
    if (!mayConvertFiles) return;
    try {
      const text = convertManifestText(c.file.text, manifest, added);
      writeAtomic(c.file.path, text);
      memory.set(HASH_KEY_PREFIX + manifest.id, hashOf(text));
      c.file.text = text;
    } catch (err) {
      logOnce(`The manifest ${c.source} could not be written in the format of this version, so it is converted in memory only: ${errorText(err)}`);
      return;
    }
    log(`Converted ${c.source} to the access rule of this version (format ${MANIFEST_FORMAT}), with ${added.length} gate(s) added. Every operation keeps the access it had.`);
    try {
      options.onConverted?.(manifest, c.source, added);
    } catch (err) {
      log(`After the conversion of ${c.source}: ${errorText(err)}`);
    }
  }

  /**
   * Adds the skill names that the move of version 0.2.11 owes to this manifest (§E.2.3): each one
   * that the library still has and that the manifest does not list yet. The file keeps its
   * comments and its version. A registry that must not write adds them in memory only, and the
   * names stay owed.
   */
  function grantOwedSkills(c: Candidate & { file: { path: string; text: string } }): void {
    const owed = options.owedSkills;
    if (owed === undefined || CODE_ONLY_SYSTEM_IDS.includes(c.manifest.id)) return;
    let names: string[];
    try {
      names = owed.take(c.manifest.id, c.dir);
    } catch (err) {
      logOnce(`The skills owed to ${c.source} could not be read: ${errorText(err)}`);
      return;
    }
    if (names.length === 0) return;
    // Every name that moved is added, also a skill that is not valid in the library: the run leaves
    // that one out and says why, and the mission has it again once the user corrects it.
    const listed = c.manifest.skills ?? [];
    const added = names.filter((n) => !listed.includes(n));
    if (added.length === 0) {
      if (mayConvertFiles) safeDone(c);
      return;
    }
    const manifest: Manifest = { ...structuredClone(c.manifest), skills: [...listed, ...added] };
    c.manifest = manifest;
    if (!mayConvertFiles) return;
    try {
      const text = updateManifestText(c.file.text, manifest);
      writeAtomic(c.file.path, text);
      memory.set(HASH_KEY_PREFIX + manifest.id, hashOf(text));
      c.file.text = text;
    } catch (err) {
      logOnce(`The skills that moved to the library could not be added to ${c.source}, so they are added in memory only: ${errorText(err)}`);
      return;
    }
    safeDone(c);
    log(`Added the skills ${added.join(', ')} to ${c.source}. They moved from core/skills/ to the library, and the mission keeps them.`);
    try {
      options.onSkillsGranted?.(manifest, c.source, added);
    } catch (err) {
      log(`After the skills were added to ${c.source}: ${errorText(err)}`);
    }
  }

  function safeDone(c: Candidate): void {
    try {
      options.owedSkills?.done(c.manifest.id, c.dir);
    } catch (err) {
      logOnce(`The record of the skills owed to ${c.source} could not be updated: ${errorText(err)}`);
    }
  }

  // ------------------------------------------------------------ the folder of a mission follows its name (§A.4)

  type MoveResult = { ok: true } | { ok: false; message: string };

  /**
   * Moves a mission's folder from `missions/<from>` to `missions/<to>`. The archived notes move
   * first, so that a stop at any point is finished at the next scan. Then the folder moves, the
   * old overview note goes, and the SDK's project folder follows (§3.3). Nothing is merged or deleted.
   */
  function moveFolder(m: Manifest, from: string, to: string): MoveResult {
    const src = folderPath(from);
    const dst = paths.newMissionDir(to);
    if (existsSync(dst) && !sameEntry(src, dst)) {
      return {
        ok: false,
        message:
          `The folder of the mission ${m.name} (${m.id}) cannot move from missions/${from}/ to missions/${to}/, because missions/${to}/ exists already. ` +
          `The mission keeps working from missions/${from}/. Rename or remove the other folder, and the harness moves this one.`,
      };
    }
    let fromReal: string;
    try {
      fromReal = realpathSync.native(src);
    } catch (err) {
      return { ok: false, message: `The folder missions/${from}/ of the mission ${m.name} could not be read: ${errorText(err)}` };
    }
    const aSrc = archivePath(from);
    const aDst = archivePath(to);
    let archiveMoved = false;
    if (existsSync(aSrc)) {
      if (existsSync(aDst) && !sameEntry(aSrc, aDst)) {
        logOnce(`The archived notes of the mission ${m.name} stay in archive/memory/${from}/, because archive/memory/${to}/ exists already.`);
      } else {
        try {
          renameFolder(aSrc, aDst);
          archiveMoved = true;
        } catch (err) {
          logOnce(`The archived notes of the mission ${m.name} could not move to archive/memory/${to}/: ${errorText(err)}`);
        }
      }
    }
    try {
      renameFolder(src, dst);
    } catch (err) {
      if (archiveMoved) {
        try {
          renameFolder(aDst, aSrc);
        } catch {
          // The notes stay in the new place. The next move takes them along.
        }
      }
      return { ok: false, message: `The folder of the mission ${m.name} could not move from missions/${from}/ to missions/${to}/: ${errorText(err)}` };
    }
    paths.missionFolders.set(m.id, to);
    log(`Moved the folder of the mission ${m.name} (${m.id}) from missions/${from}/ to missions/${to}/.`);
    try {
      options.onFolderMoved?.(m.id, fromReal, realpathSync.native(dst));
    } catch (err) {
      log(`After the move of the folder of ${m.name}: ${errorText(err)}`);
    }
    return { ok: true };
  }

  /** Moves each folder whose name is not its mission's name, or notes why it waits or cannot move. */
  function placeFolders(accepted: Candidate[], allowed: MissionId | undefined): FolderNote[] {
    const out: FolderNote[] = [];
    let todo = accepted.filter((c) => c.dir !== undefined && !isSystemMissionId(c.manifest.id));
    let clashed: { c: Candidate; message: string }[] = [];
    // A move can free the name that another folder needs, so the folders that could not move try again.
    for (let pass = 0; pass < 3 && todo.length > 0; pass++) {
      clashed = [];
      let moved = false;
      for (const c of todo) {
        const m = c.manifest;
        const from = paths.missionFolders.get(m.id) ?? (c.dir as string);
        if (from === m.name || !mayMove) continue;
        const free = allowed === m.id || (options.folderMoves?.canMove(m.id) ?? true);
        if (!free) {
          out.push({
            id: m.id,
            name: m.name,
            folder: from,
            kind: 'waits',
            message: `The folder of the mission ${m.name} moves from missions/${from}/ to missions/${m.name}/ when its run in progress ends.`,
          });
          if (!waiting.has(m.id)) {
            waiting.add(m.id);
            log(`The folder of the mission ${m.name} moves from missions/${from}/ to missions/${m.name}/ when its run in progress ends.`);
            options.folderMoves?.moveLater(m.id, () => {
              waiting.delete(m.id);
              try {
                reload(m.id);
              } catch (err) {
                log(`The folder of the mission ${m.name} could not move after its run: ${errorText(err)}`);
              }
            });
          }
          continue;
        }
        const r = moveFolder(m, from, m.name);
        if (r.ok) moved = true;
        else clashed.push({ c, message: r.message });
      }
      if (!moved) break;
      todo = clashed.map((x) => x.c);
    }
    for (const { c, message } of clashed) {
      logOnce(message);
      out.push({ id: c.manifest.id, name: c.manifest.name, folder: paths.missionFolderName(c.manifest.id), kind: 'clash', message });
    }
    return out;
  }

  /** The names of the skill folders of a mission. */
  function skillNames(dir: string): string[] {
    try {
      return readdirSync(join(dir, 'skills'), { withFileTypes: true })
        .filter((e) => e.isDirectory() && existsSync(join(dir, 'skills', e.name, 'SKILL.md')))
        .map((e) => e.name)
        .sort();
    } catch {
      return [];
    }
  }

  /**
   * Writes the overview note of each mission whose folder exists, only when its text changed, and
   * removes an overview note of the same mission under an older folder name (§E.2.3).
   */
  function writeOverviewNotes(list: Manifest[]): Map<MissionId, boolean> {
    const written = new Map<MissionId, boolean>();
    for (const m of list) {
      const folder = paths.missionFolderName(m.id);
      const dir = folderPath(folder);
      const file = join(dir, `${folder}.md`);
      try {
        if (!existsSync(dir) || !lstatSync(dir).isDirectory()) {
          written.set(m.id, false);
          continue;
        }
        for (const name of readdirSync(dir)) {
          if (name === `${folder}.md` || !name.endsWith('.md') || name === 'README.md') continue;
          const other = join(dir, name);
          if (!lstatSync(other).isFile()) continue;
          if (isOverviewNoteOf(readFileSync(other, 'utf8'), m.id)) rmSync(other);
        }
        const text = overviewNoteText({ manifest: m, folder, skills: skillNames(dir), operationsOf, alwaysAsks, settingsText: (t, x) => catalog.toolSettingsText?.(t, x) });
        if (existsSync(file)) {
          if (!lstatSync(file).isFile()) {
            logOnce(`The overview note missions/${folder}/${folder}.md is not a regular file, so the harness does not write it.`);
            written.set(m.id, false);
            continue;
          }
          if (readFileSync(file, 'utf8') === text) {
            written.set(m.id, true);
            continue;
          }
        }
        writeAtomic(file, text);
        written.set(m.id, true);
      } catch (err) {
        logOnce(`The overview note of the mission ${m.name} could not be written: ${errorText(err)}`);
        written.set(m.id, existsSync(file));
      }
    }
    return written;
  }

  function writeIndex(list: Manifest[], hasNote: Map<MissionId, boolean>): void {
    if (!existsSync(paths.missionsDir)) return;
    const entries: IndexEntry[] = list.map((m) => ({
      id: m.id,
      name: m.name,
      status: m.status,
      folder: paths.missionFolderName(m.id),
      hasNote: hasNote.get(m.id) === true,
    }));
    const text = missionsIndexText(entries);
    const current = existsSync(paths.missionsIndexFile) ? readFileSync(paths.missionsIndexFile, 'utf8') : undefined;
    if (current !== text) writeAtomic(paths.missionsIndexFile, text);
  }

  /**
   * Scans `missions/` again (§A.4). `allowed` is a mission whose folder may move now, because the
   * dispatcher holds its next run until this scan ends.
   */
  function reload(allowed?: MissionId): void {
    const scanned = scan();
    const errors = scanned.errors;
    const candidates = oneFolderPerId(scanned.candidates, errors);

    // A name already in use rejects the second manifest. The code manifests come first,
    // then a mission that already had this name, so a rename cannot push out the current owner.
    const rank = (c: Candidate) => (c.file === undefined ? 0 : valid.get(c.manifest.id)?.name === c.manifest.name ? 1 : 2);
    const ordered = [...candidates].sort((a, b) => rank(a) - rank(b) || (a.manifest.id < b.manifest.id ? -1 : 1));
    const byName = new Map<string, MissionId>();
    const accepted: Candidate[] = [];
    for (const c of ordered) {
      const owner = byName.get(c.manifest.name);
      if (owner !== undefined) {
        errors.push({ source: c.source, message: `name "${c.manifest.name}" is already used by mission ${owner}.` });
        if (c.dir !== undefined && !scanned.loose.has(c.manifest.id)) scanned.loose.set(c.manifest.id, c.dir);
        continue;
      }
      byName.set(c.manifest.name, c.manifest.id);
      accepted.push(c);
    }

    // The table of folders: the loaded missions, then the folders whose manifest does not load.
    // A folder whose manifest has no readable id keeps the id it had at the last scan.
    const table = new Map<MissionId, string>();
    for (const c of accepted) if (c.dir !== undefined && !isSystemMissionId(c.manifest.id)) table.set(c.manifest.id, c.dir);
    for (const [id, dir] of scanned.loose) if (!table.has(id)) table.set(id, dir);
    const used = new Set(table.values());
    for (const [id, dir] of paths.missionFolders.entries()) {
      if (table.has(id) || used.has(dir) || !existsSync(join(folderPath(dir), MANIFEST_FILE))) continue;
      table.set(id, dir);
      used.add(dir);
    }
    paths.missionFolders.replace(table);

    const next = new Map<MissionId, Manifest>();
    fileTexts.clear();
    for (const c of accepted) {
      if (c.file !== undefined) {
        applyVersionRule(c as Candidate & { file: { path: string; text: string } });
        convertFile(c as Candidate & { file: { path: string; text: string } });
        grantOwedSkills(c as Candidate & { file: { path: string; text: string } });
        fileTexts.set(c.manifest.id, c.file.text);
      }
      next.set(c.manifest.id, c.manifest);
    }

    valid = next;
    sorted = [...next.values()].sort(compareManifests);
    errs = errors;
    notes = placeFolders(accepted, allowed);
    writeIndex(sorted, writeOverviewNotes(sorted));

    const nextFingerprint = JSON.stringify({ sorted, errs, notes });
    if (nextFingerprint !== fingerprint) {
      fingerprint = nextFingerprint;
      for (const listener of listeners) listener();
    }
  }

  function guardSystem(id: MissionId, operation: string, options?: EditOptions): void {
    // The user, in the Settings page, may change a system mission whose manifest is a file (§5.2).
    if (options?.systemFile === true && !codeIds.has(id) && fileTexts.has(id)) return;
    if (isSystemMissionId(id) || id.startsWith('sys-') || codeIds.has(id)) throw new SystemMissionError(id, operation);
  }

  function requireValid(id: MissionId): Manifest {
    const m = valid.get(id);
    if (m !== undefined) return m;
    const problems = errs.filter((e) => e.source === relSource(paths.missionFolderName(id)));
    if (problems.length > 0) {
      throw new MissionNotFoundError(
        `Mission ${id} is not loaded because its manifest is invalid: ${problems.map((p) => p.message).join(' ')} Fix the file first.`,
      );
    }
    throw new MissionNotFoundError(`There is no mission with id ${id}.`);
  }

  /**
   * Validates a full manifest for a write. Throws a ManifestValidationError and writes nothing.
   * A new name must also give a chat command (§B.1) and a folder (§A.4). Loading a manifest from
   * its file does not check that, so an agent whose mission has a longer or clashing name still starts.
   */
  function checkForWrite(data: Record<string, unknown>, selfId: MissionId | undefined, newName: boolean, pending: readonly PendingTool[] = []): Manifest {
    // The settings of a tool are checked against what they may name now, such as the folders of a Drive account.
    const { manifest, problems } = check(data, pending, selfId === undefined ? null : (valid.get(selfId) ?? null));
    if (manifest === undefined) throw new ManifestValidationError(problems);
    // A skill that the manifest lists already may stay when the library lost it. A new one must be in the library.
    if (options.librarySkills !== undefined) {
      const library = new Set(options.librarySkills());
      const before = new Set(selfId === undefined ? [] : (valid.get(selfId)?.skills ?? []));
      const unknown = (manifest.skills ?? []).filter((s) => !library.has(s) && !before.has(s));
      if (unknown.length > 0) {
        throw new ManifestValidationError(
          unknown.map((s) => `skills: "${s}" is not a skill of the library. The library has ${library.size === 0 ? 'no skill' : [...library].sort().join(', ')}.`),
        );
      }
    }
    const owner = nameUser(manifest.name, selfId);
    if (owner !== undefined) {
      throw new ManifestValidationError([`name "${manifest.name}" is already used by mission ${owner.id}.`]);
    }
    if (newName && !isSystemMissionId(manifest.id)) {
      const issue = commandProblem(manifest.name) ?? folderNameProblem(manifest.name) ?? folderTaken(manifest.name, selfId);
      if (issue !== undefined) throw new ManifestValidationError([issue]);
    }
    return manifest;
  }

  /** Why the folder `missions/<name>` cannot be the folder of this mission, or undefined. */
  function folderTaken(name: string, selfId: MissionId | undefined): string | undefined {
    const dst = paths.newMissionDir(name);
    if (!existsSync(dst)) return undefined;
    if (selfId !== undefined && sameEntry(dst, paths.missionDir(selfId))) return undefined;
    return `name "${name}" needs the folder missions/${name}/, which exists already. Choose another name, or move that folder out of missions/.`;
  }

  function writeManifest(m: Manifest, text: string): void {
    writeAtomic(paths.manifestFile(m.id), text);
    memory.set(HASH_KEY_PREFIX + m.id, hashOf(text));
  }

  /** Makes the folder of a new mission, `missions/<name>/`, with its parts (§E.2.3). */
  function makeFolder(m: Manifest): void {
    mkdirSync(paths.newMissionDir(m.name), { recursive: true });
    paths.missionFolders.set(m.id, m.name);
    mkdirSync(paths.memoryDir(m.id), { recursive: true });
    mkdirSync(paths.dataDir(m.id), { recursive: true });
    mkdirSync(paths.skillsDir(m.id), { recursive: true });
    writeFileSync(paths.memoryIndexFile(m.id), '');
  }

  const idInUse = (id: MissionId) => valid.has(id) || paths.missionFolders.get(id) !== undefined;

  function create(draft: ManifestDraft): Manifest {
    reload();
    let id = generateMissionId();
    while (idInUse(id)) id = generateMissionId();
    // A new mission follows the access rule of this version (§D.3).
    // The settings of the tools go into the mapping form of `tools`, as the file holds them (§A.4).
    const { toolSettings, ...rest } = draft;
    const manifest = checkForWrite({ ...rest, tools: toolEntries(draft.tools, toolSettings), format: MANIFEST_FORMAT, id, version: 1, status: draft.status ?? 'active' }, undefined, true);
    makeFolder(manifest);
    writeManifest(manifest, serializeManifest(manifest));
    reload();
    return structuredClone(manifest);
  }

  /**
   * The access of a mission that arrives from a shared file (chapter 5.2). The tools in `kept` keep
   * the gates that the file gives them, with a `gate:allow` of a changing operation lowered to
   * `gate:require_approval`. Every other tool loses its gates, and a tool with every operation off
   * leaves the list of tools. A gate of an action that no tool declares, such as one of the message
   * tool, stays when the action exists here.
   */
  function limitAccess(m: Manifest, kept: readonly string[], ops: OperationsOf, pending: readonly PendingTool[]): Manifest {
    const keep = new Set(kept.filter((t) => m.tools.includes(t) && ops(t) !== undefined));
    const keptTools = { tools: [...keep] };
    const keptActions = new Set([...keep].flatMap((t) => (ops(t) ?? []).map((o) => o.action)));
    const toolIds = [...new Set([...catalog.toolIds(), ...pending.map((p) => p.id), ...m.tools])];
    const toolActions = new Set(toolIds.flatMap((t) => (ops(t) ?? []).map((o) => o.action)));
    const known = new Set([...catalog.actionIds(), ...pending.flatMap((p) => p.actions)]);
    const gates: GateRule[] = [];
    for (const g of m.gates) {
      if (keptActions.has(g.for)) {
        gates.push(g.use === 'gate:allow' && isChangingAction(keptTools, g.for, ops) ? { use: 'gate:require_approval', for: g.for } : { ...g });
      } else if (!toolActions.has(g.for) && known.has(g.for)) {
        gates.push({ ...g });
      }
    }
    const isOn = (t: string) => (ops(t) ?? []).some((o) => gates.some((g) => g.for === o.action && g.use !== 'gate:deny'));
    const tools = m.tools.filter((t) => keep.has(t) && isOn(t));
    // The settings of a tool, such as the folders of a Drive tool, name things of another agent: they never arrive (§A.6).
    const out: Manifest = { ...structuredClone(m), format: MANIFEST_FORMAT, tools, gates };
    delete out.toolSettings;
    return out;
  }

  function install(sourceDir: string, installOptions: InstallOptions = {}): Manifest {
    reload();
    let text: string;
    try {
      text = readFileSync(join(sourceDir, MANIFEST_FILE), 'utf8');
    } catch {
      throw new MissionNotFoundError(`${sourceDir} holds no ${MANIFEST_FILE}.`);
    }
    const parsed = parseManifestText(text);
    if (!parsed.ok) throw new ManifestValidationError(parsed.errors);
    const { id } = parsed.manifest;
    guardSystem(id, 'added');
    if (!MISSION_ID_RE.test(id)) throw new ManifestValidationError([`id "${id}" is not the id of a mission.`]);
    const present = valid.get(id);
    if (present !== undefined || idInUse(id)) {
      throw new ManifestValidationError([
        `This agent already has a mission with the id ${id}${present === undefined ? '' : `, named ${present.name}`}. Nothing was added.`,
      ]);
    }
    const pending = installOptions.pendingTools ?? [];
    const ops: OperationsOf = (tool) => catalog.toolOperations(tool) ?? pendingOperations(pending, tool);
    // A legacy manifest, such as one in a shared file of an earlier version, gets its old defaults first (§D.3).
    let m = convertLegacy(parsed.manifest, ops).manifest;
    const access = installOptions.access ?? { kind: 'keep' };
    if (access.kind === 'keep') {
      // Whoever uses a published mission decides which changing actions run without approval (chapter 7.7).
      const allows = m.gates.filter((g) => g.use === 'gate:allow' && isChangingAction(m, g.for, ops));
      if (allows.length > 0) {
        throw new ManifestValidationError([
          `A mission that is added with its files must have no gate:allow for an operation that changes something. This one has it for ${allows.map((g) => g.for).join(', ')}.`,
        ]);
      }
    } else {
      m = limitAccess(m, access.kind === 'asked' ? access.tools : [], ops, pending);
    }
    // The skills of the library: only the ones that the caller names, or the list of the file for a mission added as it is published.
    const keptSkills = installOptions.skills !== undefined ? (m.skills ?? []).filter((s) => installOptions.skills?.includes(s)) : access.kind === 'keep' ? (m.skills ?? []) : [];
    m = { ...m };
    if (keptSkills.length > 0) m.skills = keptSkills;
    else delete m.skills;
    const manifest = checkForWrite(manifestToPlain(m), undefined, true, pending);
    makeFolder(manifest);
    // The file keeps its text, with its comments, where the access did not change.
    writeManifest(manifest, isDeepStrictEqual(manifestToPlain(manifest), manifestToPlain(parsed.manifest)) ? text : updateManifestText(text, manifest));
    // A link could lead outside the mission's folder, so none is copied.
    const noLinks = (src: string) => !lstatSync(src).isSymbolicLink();
    const readme = join(sourceDir, 'README.md');
    if (existsSync(readme) && noLinks(readme)) cpSync(readme, join(paths.missionDir(id), 'README.md'));
    const skills = join(sourceDir, 'skills');
    if (existsSync(skills) && noLinks(skills)) cpSync(skills, paths.skillsDir(id), { recursive: true, filter: noLinks });
    reload();
    return structuredClone(manifest);
  }

  /**
   * Edits a manifest. A new name is written to the manifest first, and the scan after it moves the
   * folder (§A.4). A stop between the two is finished at the next scan.
   */
  function edit(id: MissionId, patch: Partial<ManifestDraft>, operation = 'edited', options?: EditOptions): Manifest {
    guardSystem(id, operation, options);
    reload();
    const current = requireValid(id);
    const data: Record<string, unknown> = manifestToPlain(current);
    for (const [key, value] of Object.entries(patch)) {
      if (key === 'id' || key === 'version' || key === 'tools' || key === 'toolSettings') continue;
      if (value === undefined) delete data[key];
      else data[key] = value;
    }
    // A list of tool ids keeps the settings of the tools that stay. `toolSettings` replaces them all (§A.4).
    if ('tools' in patch || 'toolSettings' in patch) {
      const ids = 'tools' in patch ? (patch.tools ?? []) : current.tools;
      const settings = 'toolSettings' in patch ? patch.toolSettings : current.toolSettings;
      data.tools = toolEntries(ids, settings);
    }
    const next = checkForWrite(data, id, data.name !== current.name);
    if (isDeepStrictEqual(manifestToPlain(next), manifestToPlain(current))) return structuredClone(current);
    next.version = current.version + 1;
    writeManifest(next, updateManifestText(fileTexts.get(id), next));
    reload();
    return structuredClone(next);
  }

  /**
   * Replaces the manifest of a mission with a whole text (§5.2). The id must stay the same, and
   * the registry sets the version. A text with the same values as the manifest changes nothing.
   */
  function editText(id: MissionId, text: string, options?: EditOptions): Manifest {
    guardSystem(id, 'edited', options);
    reload();
    const current = requireValid(id);
    const parsed = parseManifestText(text);
    if (!parsed.ok) throw new ManifestValidationError(parsed.errors);
    if (parsed.manifest.id !== id) {
      throw new ManifestValidationError([`id must stay ${id}: the id of a mission never changes.`]);
    }
    // A text without `format: 2` is a legacy manifest, converted as at a load (§D.3).
    const converted = convertLegacy(parsed.manifest, operationsOf);
    const data = manifestToPlain(converted.manifest);
    data.version = current.version;
    const next = checkForWrite(data, id, parsed.manifest.name !== current.name);
    if (isDeepStrictEqual(manifestToPlain(next), manifestToPlain(current))) return structuredClone(current);
    next.version = current.version + 1;
    const full = text.endsWith('\n') ? text : `${text}\n`;
    const written = converted.added.length > 0 || isLegacyManifest(parsed.manifest) ? updateManifestText(full, next) : (bumpVersionText(full, next.version) ?? serializeManifest(next));
    writeManifest(next, written);
    reload();
    return structuredClone(next);
  }

  /** Removes the mission's folder and its archived notes, which belong only to it (§4.2.1). */
  function remove(id: MissionId): void {
    guardSystem(id, 'removed');
    reload();
    const folder = paths.missionFolders.get(id);
    if (!MISSION_ID_RE.test(id) || folder === undefined || !existsSync(folderPath(folder))) {
      throw new MissionNotFoundError(`There is no mission with id ${id}.`);
    }
    rmSync(folderPath(folder), { recursive: true, force: true });
    rmSync(archivePath(folder), { recursive: true, force: true });
    paths.missionFolders.delete(id);
    reload();
  }

  function isRelevant(filename: string | null): boolean {
    if (filename === null) return true;
    const parts = filename.split(/[\\/]/);
    if (parts.length === 1) return parts[0] !== 'INDEX.md' && !filename.endsWith('.tmp');
    return parts.length === 2 && parts[1] === MANIFEST_FILE;
  }

  function scheduleReload(): void {
    if (timer !== undefined) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = undefined;
      try {
        reload();
      } catch (e) {
        errs = [...errs, { source: 'missions', message: `The scan failed: ${e instanceof Error ? e.message : String(e)}` }];
      }
    }, debounceMs);
  }

  return {
    list: () => sorted.map((m) => structuredClone(m)),
    get: (id) => {
      const m = valid.get(id);
      return m === undefined ? undefined : structuredClone(m);
    },
    getByName: (name) => {
      const m = nameUser(name, undefined);
      return m === undefined ? undefined : structuredClone(m);
    },
    errors: () => errs.map((e) => ({ ...e })),
    folderNotes: () => notes.map((n) => ({ ...n })),
    reload: () => reload(),
    onChange: (listener) => {
      listeners.push(listener);
    },
    create,
    install,
    edit: (id, patch, options) => edit(id, patch, 'edited', options),
    editText,
    textOf: (id) => fileTexts.get(id),
    setStatus: (id: MissionId, status: MissionStatus) => edit(id, { status }, status === 'active' ? 'changed' : status),
    remove,
    watch() {
      if (watcher !== undefined) return;
      mkdirSync(paths.missionsDir, { recursive: true });
      watcher = watch(paths.missionsDir, { recursive: true }, (_event, filename) => {
        if (isRelevant(filename)) scheduleReload();
      });
      watcher.on('error', () => {
        // The folder may have been removed. Stop watching; a later watch() starts again.
        watcher?.close();
        watcher = undefined;
      });
      // On macOS the watcher misses changes made in the first moments after it starts. One scan covers them.
      scheduleReload();
    },
    stopWatching() {
      if (timer !== undefined) clearTimeout(timer);
      timer = undefined;
      watcher?.close();
      watcher = undefined;
    },
  };
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
