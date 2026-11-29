import { createHash, randomBytes } from 'node:crypto';

/**
 * The page sessions of the local server (§J.3). A page gets in once with the token of the start,
 * and gets a page session in a cookie. The session survives a restart of the harness: its hash is
 * kept in the database, never its value. A session ends after a time without use.
 */

/** A page session ends after this time without use. */
export const SESSION_IDLE_MS = 30 * 24 * 60 * 60_000;
/** A use moves the end of a session at most this often, so a page that polls writes little. */
export const SESSION_TOUCH_MS = 60 * 60_000;
/** The most sessions kept. A new one beyond this drops the one used least recently. */
export const MAX_SESSIONS = 50;
const SESSION_BYTES = 32;

/** Where the sessions are kept: the `state` table of the database, under one key. */
export const PAGE_SESSIONS_KEY = 'pages.sessions';

export interface SessionStorage {
  get(key: string): string | undefined;
  set(key: string, value: string): void;
  delete(key: string): void;
}

interface StoredSession {
  /** SHA-256 of the value, in hex. */
  hash: string;
  createdAt: string;
  usedAt: string;
}

export type SessionCheck = 'ok' | 'ok-touched' | 'bad';

export interface PageSessions {
  /** The name of the cookie. It names the root folder by a hash, so two agents never share it. */
  readonly cookieName: string;
  /** The life of the cookie in the browser, in seconds. */
  readonly maxAgeSeconds: number;
  /** Checks a value from the cookie. `ok-touched` means its end moved, so the cookie is sent again. */
  check(value: string): SessionCheck;
  /** Creates a session and returns its value, for the cookie. The value is not kept. */
  create(): string;
  /** Ends every session. Returns how many there were. */
  endAll(): number;
  /** How many sessions are valid now. */
  count(): number;
}

/** The name of the cookie of the page sessions of a root folder. */
export function sessionCookieName(root: string): string {
  return `mission_agent_session_${createHash('sha256').update(root).digest('hex').slice(0, 12)}`;
}

function hashOf(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function read(storage: SessionStorage): StoredSession[] {
  const raw = storage.get(PAGE_SESSIONS_KEY);
  if (raw === undefined) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (s): s is StoredSession =>
        s !== null &&
        typeof s === 'object' &&
        typeof (s as StoredSession).hash === 'string' &&
        /^[0-9a-f]{64}$/.test((s as StoredSession).hash) &&
        typeof (s as StoredSession).usedAt === 'string' &&
        typeof (s as StoredSession).createdAt === 'string',
    );
  } catch {
    return [];
  }
}

function write(storage: SessionStorage, list: StoredSession[]): void {
  if (list.length === 0) storage.delete(PAGE_SESSIONS_KEY);
  else storage.set(PAGE_SESSIONS_KEY, JSON.stringify(list));
}

export function createPageSessions(options: {
  root: string;
  storage: SessionStorage;
  now?: () => Date;
  idleMs?: number;
}): PageSessions {
  const now = options.now ?? (() => new Date());
  const idleMs = options.idleMs ?? SESSION_IDLE_MS;
  const storage = options.storage;
  const alive = (s: StoredSession, at: number) => {
    const used = Date.parse(s.usedAt);
    return Number.isFinite(used) && at - used < idleMs;
  };

  return {
    cookieName: sessionCookieName(options.root),
    maxAgeSeconds: Math.floor(idleMs / 1000),
    check(value) {
      if (value === '' || value.length > 200) return 'bad';
      const at = now().getTime();
      const hash = hashOf(value);
      const list = read(storage);
      const found = list.find((s) => s.hash === hash);
      if (found === undefined) return 'bad';
      if (!alive(found, at)) {
        write(storage, list.filter((s) => alive(s, at)));
        return 'bad';
      }
      if (at - Date.parse(found.usedAt) < SESSION_TOUCH_MS) return 'ok';
      found.usedAt = new Date(at).toISOString();
      write(storage, list.filter((s) => alive(s, at)));
      return 'ok-touched';
    },
    create() {
      const value = randomBytes(SESSION_BYTES).toString('base64url');
      const at = now();
      const list = read(storage).filter((s) => alive(s, at.getTime()));
      list.push({ hash: hashOf(value), createdAt: at.toISOString(), usedAt: at.toISOString() });
      list.sort((a, b) => Date.parse(b.usedAt) - Date.parse(a.usedAt));
      write(storage, list.slice(0, MAX_SESSIONS));
      return value;
    },
    endAll() {
      const n = read(storage).length;
      storage.delete(PAGE_SESSIONS_KEY);
      return n;
    },
    count() {
      const at = now().getTime();
      return read(storage).filter((s) => alive(s, at)).length;
    },
  };
}
