import type { ToolSettings } from '../../../types.js';

/**
 * The folder limits of Google Drive (§A.6). Google's access cannot be limited to a folder: the
 * token of drive.readonly or drive reaches the whole Drive. So the harness keeps each mission to
 * its folders in code, on every call.
 *
 * Two lists decide what a mission may reach:
 * - The account lists the folders that the agent may reach at all, each with a short key that the
 *   user chooses, its Drive id, its name as read from Google, and a level: `read`, or `write` for
 *   Read and write. A folder's level is never higher than the level of the service.
 * - The manifest of a mission gives it some of these folders by key, each `read` or `write`, in the
 *   settings of its Drive tool: `{use: tool:drive_work, folders: {invoices: read}}`.
 *
 * The level that a mission has on a folder is the lowest of the three: its own, the folder's on the
 * account, and the service's. A key that the account no longer has gives nothing. With no folder,
 * the Drive tool reaches nothing.
 */

export type FolderLevel = 'read' | 'write';

/** A folder key: a lowercase letter, then lowercase letters, digits and hyphens, at most 30 characters. */
export const FOLDER_KEY_RE = /^[a-z][a-z0-9-]{0,29}$/;
/** A Drive id, as Google writes it. */
export const DRIVE_ID_RE = /^[A-Za-z0-9_-]{5,200}$/;
/** The most folders that one account lists. */
export const MAX_DRIVE_FOLDERS = 50;
export const FOLDER_MIME = 'application/vnd.google-apps.folder';
export const SHORTCUT_MIME = 'application/vnd.google-apps.shortcut';

/** The words that the user sees for each level of a folder. */
export const FOLDER_LEVEL_WORDS: Record<FolderLevel | 'off', string> = { off: 'Off', read: 'Read', write: 'Read and write' };

/** A folder of the Drive that the agent may reach, as the account file lists it. */
export interface DriveFolder {
  key: string;
  /** The Drive id of the folder. */
  id: string;
  /** Its name as Google gave it when the user added it. */
  name: string;
  level: FolderLevel;
  /** The id of the shared drive that holds it, or null for a folder of My Drive. */
  driveId: string | null;
}

const isObject = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);

export function isFolderKey(v: unknown): v is string {
  return typeof v === 'string' && FOLDER_KEY_RE.test(v);
}

export function isFolderLevel(v: unknown): v is FolderLevel {
  return v === 'read' || v === 'write';
}

/** The lower of two levels. */
export function lowerLevel(a: FolderLevel, b: FolderLevel): FolderLevel {
  return a === 'read' || b === 'read' ? 'read' : 'write';
}

/** The problems of the list of folders of an account file. */
export function folderListProblems(list: unknown): string[] {
  if (!Array.isArray(list)) return ['driveFolders must be a list.'];
  const problems: string[] = [];
  if (list.length > MAX_DRIVE_FOLDERS) problems.push(`driveFolders has ${list.length} folders. An account lists at most ${MAX_DRIVE_FOLDERS}.`);
  const keys = new Set<string>();
  const ids = new Set<string>();
  list.forEach((f, i) => {
    if (!isObject(f)) {
      problems.push(`driveFolders[${i}] must be an object.`);
      return;
    }
    for (const k of Object.keys(f)) if (!['key', 'id', 'name', 'level', 'driveId'].includes(k)) problems.push(`driveFolders[${i}].${k} is not a field of a folder.`);
    if (!isFolderKey(f.key)) problems.push(`driveFolders[${i}].key must be lowercase letters, digits and hyphens, start with a letter, and have at most 30 characters.`);
    else if (keys.has(f.key)) problems.push(`driveFolders[${i}]: the key ${f.key} is used twice.`);
    else keys.add(f.key);
    if (typeof f.id !== 'string' || !DRIVE_ID_RE.test(f.id)) problems.push(`driveFolders[${i}].id is not a Drive id.`);
    else if (ids.has(f.id)) problems.push(`driveFolders[${i}]: the folder ${f.id} is listed twice.`);
    else ids.add(f.id);
    if (typeof f.name !== 'string' || f.name.length > 500) problems.push(`driveFolders[${i}].name must be a text.`);
    if (!isFolderLevel(f.level)) problems.push(`driveFolders[${i}].level must be read or write.`);
    if (f.driveId !== null && (typeof f.driveId !== 'string' || !DRIVE_ID_RE.test(f.driveId))) problems.push(`driveFolders[${i}].driveId must be a Drive id or null.`);
  });
  return problems;
}

/**
 * The Drive id of a folder from what the user pasted: a link of a folder, such as
 * `https://drive.google.com/drive/folders/<id>` or `https://drive.google.com/open?id=<id>`, or the
 * id itself. Undefined when it is neither.
 */
export function folderIdFrom(given: string): string | undefined {
  const t = given.trim();
  if (DRIVE_ID_RE.test(t)) return t;
  let u: URL;
  try {
    u = new URL(t);
  } catch {
    return undefined;
  }
  if (u.protocol !== 'https:' || !['drive.google.com', 'docs.google.com'].includes(u.hostname)) return undefined;
  const m = /\/folders\/([A-Za-z0-9_-]{5,200})(?:\/|$)/.exec(u.pathname);
  const id = m?.[1] ?? u.searchParams.get('id') ?? undefined;
  return id !== undefined && DRIVE_ID_RE.test(id) ? id : undefined;
}

// ------------------------------------------------------------ the settings of a mission

/** The folders that the settings of a Drive tool give, by key, with the mission's own level. */
export function settingsFolders(settings: ToolSettings | undefined): Map<string, FolderLevel> {
  const out = new Map<string, FolderLevel>();
  const f = settings?.folders;
  if (!isObject(f)) return out;
  for (const [k, v] of Object.entries(f)) if (isFolderKey(k) && isFolderLevel(v)) out.set(k, v);
  return out;
}

/** The settings of a Drive tool with these folders, or undefined for no folder. */
export function settingsOf(folders: ReadonlyMap<string, FolderLevel> | Record<string, FolderLevel>): ToolSettings | undefined {
  const entries = folders instanceof Map ? [...folders] : Object.entries(folders);
  if (entries.length === 0) return undefined;
  return { folders: Object.fromEntries([...entries].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) };
}

/** What the account gives that the settings check needs: its folders and the level of Drive. */
export interface FolderSource {
  account: string;
  serviceLevel: string;
  folders: readonly DriveFolder[];
}

/**
 * The problems of the settings of a Drive tool in a manifest (§A.4). The form is always checked:
 * only `folders`, a mapping of keys to `read` or `write`. For a write, each folder that is new or
 * raised must be a folder of the account, at a level that the account allows. A folder that the
 * manifest had before at the same level or higher may stay, so a mission still loads and can still
 * be changed after the user removed or lowered a folder on the account: it loses that access at once.
 */
export function checkDriveSettings(settings: ToolSettings, write: { before: ToolSettings | undefined } | undefined, source: FolderSource | undefined): string[] {
  const problems: string[] = [];
  for (const k of Object.keys(settings)) if (k !== 'folders') problems.push(`"${k}" is not a setting of a Drive tool. It takes "folders" only.`);
  const f = settings.folders;
  if (f === undefined) return problems;
  if (!isObject(f)) return [...problems, '"folders" must be a mapping of folder keys to read or write, such as {invoices: read}.'];
  for (const [k, v] of Object.entries(f)) {
    if (!isFolderKey(k)) problems.push(`"${k}" is not a folder key: lowercase letters, digits and hyphens, starting with a letter.`);
    else if (!isFolderLevel(v)) problems.push(`the folder ${k} must be read or write, not ${JSON.stringify(v)}.`);
  }
  if (problems.length > 0 || write === undefined) return problems;
  const before = settingsFolders(write.before);
  for (const [k, level] of settingsFolders(settings)) {
    const had = before.get(k);
    if (had !== undefined && (had === 'write' || level === 'read')) continue;
    if (source === undefined) {
      problems.push(`the folder ${k} cannot be given: the Google account of this tool is not connected here.`);
      continue;
    }
    const folder = source.folders.find((x) => x.key === k);
    if (folder === undefined) {
      const keys = source.folders.map((x) => x.key);
      problems.push(`the Google account ${source.account} has no folder with the key ${k}. ${keys.length === 0 ? 'It lists no folder yet.' : `Its folders are ${keys.join(', ')}.`}`);
      continue;
    }
    if (level === 'write' && (folder.level !== 'write' || source.serviceLevel !== 'write')) {
      problems.push(`the folder ${k} can be given as read only: the Google account ${source.account} allows only Read on it.`);
    }
  }
  return problems;
}

/** One folder that a mission may reach, with the level it has there now. */
export interface MissionFolder {
  key: string;
  id: string;
  name: string;
  driveId: string | null;
  /** The level that applies: the lowest of the mission's, the folder's and the service's. */
  level: FolderLevel;
  /** The level that the manifest gives. */
  missionLevel: FolderLevel;
}

/** One folder of the manifest with the level that applies now, or off and why. */
export interface FolderAccess {
  key: string;
  missionLevel: FolderLevel;
  /** The level that applies now. */
  level: FolderLevel | 'off';
  /** Why the level is lower than the manifest's, or null. */
  why: string | null;
}

/** Each folder that the settings name, with the level that applies now (§A.6). */
export function folderAccess(source: FolderSource | undefined, settings: ToolSettings | undefined): FolderAccess[] {
  const out: FolderAccess[] = [];
  for (const [key, missionLevel] of settingsFolders(settings)) {
    const folder = source?.folders.find((x) => x.key === key);
    if (source === undefined || folder === undefined || source.serviceLevel === 'off') {
      out.push({ key, missionLevel, level: 'off', why: source === undefined ? 'the account is not connected' : folder === undefined ? 'the account no longer has this folder' : 'Google Drive is off for the account' });
      continue;
    }
    const allowed: FolderLevel = source.serviceLevel === 'write' ? folder.level : 'read';
    const level = lowerLevel(missionLevel, allowed);
    out.push({ key, missionLevel, level, why: level !== missionLevel ? 'the account allows only Read on it' : null });
  }
  return out;
}

/** The folders that a mission may reach now, with their levels. A folder that gives nothing is left out. */
export function missionFolders(source: FolderSource | undefined, settings: ToolSettings | undefined): MissionFolder[] {
  const out: MissionFolder[] = [];
  for (const a of folderAccess(source, settings)) {
    if (a.level === 'off') continue;
    const folder = source?.folders.find((x) => x.key === a.key) as DriveFolder;
    out.push({ key: a.key, id: folder.id, name: folder.name, driveId: folder.driveId, level: a.level, missionLevel: a.missionLevel });
  }
  return out;
}

/** The folders of a mission in words, for the overview note and the approval texts. */
export function describeFolders(source: FolderSource | undefined, settings: ToolSettings | undefined): string {
  const list = folderAccess(source, settings);
  if (list.length === 0) return 'Folders: none, so it reaches no file.';
  const parts = list.map((a) => {
    const words = FOLDER_LEVEL_WORDS[a.missionLevel];
    if (a.level === a.missionLevel) return `${a.key} ${words}`;
    return `${a.key} ${words}, now ${FOLDER_LEVEL_WORDS[a.level]} because ${a.why}`;
  });
  return `Folders: ${parts.join('; ')}.`;
}

/** What changes in the folders of a Drive tool, one line each, such as `invoices: Off to Read`. */
export function folderChanges(before: ToolSettings | undefined, after: ToolSettings | undefined): string[] {
  const b = settingsFolders(before);
  const a = settingsFolders(after);
  const lines: string[] = [];
  for (const k of [...new Set([...b.keys(), ...a.keys()])].sort()) {
    const x = b.get(k);
    const y = a.get(k);
    if (x === y) continue;
    lines.push(`folder ${k}: ${FOLDER_LEVEL_WORDS[x ?? 'off']} to ${FOLDER_LEVEL_WORDS[y ?? 'off']}`);
  }
  return lines;
}
