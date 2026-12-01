import { DRIVE_BASE, GoogleError, type GoogleRequest } from '../api.js';
import { FOLDER_MIME, SHORTCUT_MIME, type FolderLevel, type MissionFolder } from './folders.js';

/**
 * Where a file of Google Drive is, for the folder limits (§A.6). Every operation of the Drive tool
 * asks this module first. A file is inside a folder of the mission when one of its chains of
 * parents leads to that folder. A sub-folder of a listed folder is inside it.
 *
 * The file itself is always read fresh from Google. The folders above it are kept in a small cache
 * for FOLDER_CACHE_SECONDS, at most MAX_CACHED_FOLDERS of them for each account, so that a search
 * with many results does not read the same folders again and again. A folder that someone moved
 * out of an allowed folder can therefore still count as inside it for up to FOLDER_CACHE_SECONDS.
 * A file that was moved is seen at once, because the file is read fresh.
 */

/** How long a folder read from Google counts as current. */
export const FOLDER_CACHE_SECONDS = 60;
/** The most folders that the cache keeps for one account. The oldest go first. */
export const MAX_CACHED_FOLDERS = 2000;
/** The most folders that one look-up reads above a file. A chain that is longer counts as outside. */
export const MAX_FOLDER_LOOKUPS = 200;

/** The fields of a file that the tool reads. */
export const FILE_FIELDS =
  'id,name,mimeType,parents,driveId,trashed,size,modifiedTime,createdTime,version,owners(displayName,emailAddress),lastModifyingUser(displayName,emailAddress),shortcutDetails(targetId,targetMimeType)';
const FOLDER_FIELDS = 'id,name,mimeType,parents,driveId';

export interface DrivePerson {
  displayName?: string;
  emailAddress?: string;
}

/** The parts of a file of Drive that the tool reads. */
export interface DriveFile {
  id: string;
  name?: string;
  mimeType?: string;
  parents?: string[];
  driveId?: string;
  trashed?: boolean;
  size?: string;
  modifiedTime?: string;
  createdTime?: string;
  version?: string;
  owners?: DrivePerson[];
  lastModifyingUser?: DrivePerson;
  shortcutDetails?: { targetId?: string; targetMimeType?: string };
}

export type DriveCall = (req: Omit<GoogleRequest, 'token'>) => Promise<unknown>;

/** A folder as the cache keeps it. */
interface CachedFolder {
  name: string;
  parents: string[];
  isFolder: boolean;
  at: number;
}

/** The folders read from Google for one account, kept for a short time. */
export interface FolderCache {
  get(id: string): CachedFolder | null | undefined;
  set(id: string, folder: CachedFolder | null): void;
  /** Forgets one folder, such as one that the tool just moved or renamed. */
  forget(id: string): void;
  size(): number;
}

export function createFolderCache(now: () => number = () => Date.now(), seconds = FOLDER_CACHE_SECONDS, max = MAX_CACHED_FOLDERS): FolderCache {
  // null keeps a folder that Google does not show to this account, for the same time.
  const map = new Map<string, { folder: CachedFolder | null; at: number }>();
  return {
    get(id) {
      const e = map.get(id);
      if (e === undefined) return undefined;
      if (now() - e.at > seconds * 1000) {
        map.delete(id);
        return undefined;
      }
      return e.folder;
    },
    set(id, folder) {
      map.delete(id);
      map.set(id, { folder, at: now() });
      while (map.size > max) {
        const first = map.keys().next().value;
        if (first === undefined) break;
        map.delete(first);
      }
    },
    forget(id) {
      map.delete(id);
    },
    size: () => map.size,
  };
}

/** True for an answer of Google that means this account cannot see the file. */
export function isNotThere(err: unknown): boolean {
  return err instanceof GoogleError && (err.status === 404 || err.status === 403 || err.status === 400) && err.reason !== 'rateLimitExceeded' && err.reason !== 'userRateLimitExceeded';
}

/** Where a file is: the allowed folder that holds it, and the names of the folders between. */
export interface Location {
  folder: MissionFolder;
  /** The names of the folders from the allowed folder down to the file's folder. Empty for a file directly in it, and for the allowed folder itself. */
  between: string[];
  /** True when the file is the allowed folder itself. */
  isRoot: boolean;
}

export interface Locator {
  /** Reads a file fresh from Google. Undefined when this account cannot see it. */
  getFile(id: string): Promise<DriveFile | undefined>;
  /**
   * The best place of a file among the mission's folders: a folder with write first, then the
   * shortest path. Undefined when no chain of its parents leads to one of them.
   */
  locate(file: DriveFile, folders: readonly MissionFolder[]): Promise<Location | undefined>;
  /** Every place of a file among the mission's folders. */
  locateAll(file: DriveFile, folders: readonly MissionFolder[]): Promise<Location[]>;
  /** Forgets a folder in the cache, after the tool changed it. */
  forget(id: string): void;
}

export function createLocator(call: DriveCall, cache: FolderCache): Locator {
  async function getFile(id: string): Promise<DriveFile | undefined> {
    try {
      return (await call({ method: 'GET', url: `${DRIVE_BASE}/files/${encodeURIComponent(id)}`, query: { fields: FILE_FIELDS, supportsAllDrives: true } })) as DriveFile;
    } catch (err) {
      if (isNotThere(err)) return undefined;
      throw err;
    }
  }

  async function folder(id: string): Promise<CachedFolder | null> {
    const hit = cache.get(id);
    if (hit !== undefined) return hit;
    let f: CachedFolder | null;
    try {
      const r = (await call({ method: 'GET', url: `${DRIVE_BASE}/files/${encodeURIComponent(id)}`, query: { fields: FOLDER_FIELDS, supportsAllDrives: true } })) as DriveFile;
      f = { name: r.name ?? '', parents: r.parents ?? [], isFolder: r.mimeType === FOLDER_MIME, at: Date.now() };
    } catch (err) {
      if (!isNotThere(err)) throw err;
      // The top of My Drive, or a folder of another person that this account cannot see: the chain ends.
      f = null;
    }
    cache.set(id, f);
    return f;
  }

  async function locateAll(file: DriveFile, folders: readonly MissionFolder[]): Promise<Location[]> {
    if (folders.length === 0) return [];
    const byId = new Map<string, MissionFolder>();
    for (const f of folders) {
      const had = byId.get(f.id);
      if (had === undefined || (had.level === 'read' && f.level === 'write')) byId.set(f.id, f);
    }
    const out: Location[] = [];
    const self = byId.get(file.id);
    if (self !== undefined) out.push({ folder: self, between: [], isRoot: true });
    const seen = new Set<string>([file.id]);
    const queue: { id: string; between: string[] }[] = (file.parents ?? []).map((id) => ({ id, between: [] }));
    let lookups = 0;
    while (queue.length > 0) {
      const next = queue.shift() as { id: string; between: string[] };
      if (seen.has(next.id)) continue;
      seen.add(next.id);
      const root = byId.get(next.id);
      if (root !== undefined) out.push({ folder: root, between: next.between, isRoot: false });
      // An allowed folder may itself be inside another allowed folder, so the walk goes on above it.
      if (++lookups > MAX_FOLDER_LOOKUPS) break;
      const f = await folder(next.id);
      if (f === null) continue;
      for (const p of f.parents) if (!seen.has(p)) queue.push({ id: p, between: [f.name, ...next.between] });
    }
    return out;
  }

  async function locate(file: DriveFile, folders: readonly MissionFolder[]): Promise<Location | undefined> {
    const all = await locateAll(file, folders);
    const rank = (l: Location) => (l.folder.level === 'write' ? 0 : 1) * 1000 + l.between.length;
    return all.sort((a, b) => rank(a) - rank(b))[0];
  }

  return { getFile, locate, locateAll, forget: (id) => cache.forget(id) };
}

/** The level of a place, for the checks of the operations. */
export function levelAt(l: Location): FolderLevel {
  return l.folder.level;
}

export const isFolder = (f: Pick<DriveFile, 'mimeType'>) => f.mimeType === FOLDER_MIME;
export const isShortcut = (f: Pick<DriveFile, 'mimeType'>) => f.mimeType === SHORTCUT_MIME;
