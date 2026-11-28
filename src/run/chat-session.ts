import { SYS_CHAT, type Store } from '../types.js';

/**
 * The session rule of the chat mission (§C.3). It keeps one SDK session, resumed, like every
 * mission. It starts a new one when its last run ended long ago, or after many runs, so its
 * context stays small and fast.
 */

/** A new session starts when the last run ended more than this long ago. */
export const CHAT_SESSION_IDLE_MS = 60 * 60_000;
/** A new session starts after this many runs in one session. */
export const CHAT_SESSION_MAX_RUNS = 40;

/** The state key of `{"sessionId": ..., "runs": <number>, "lastEndedAt": <ISO time>}`. */
export const CHAT_SESSION_STATE_KEY = 'chat.session';

interface ChatSessionRecord {
  sessionId: string;
  runs: number;
  lastEndedAt: string;
}

function read(store: Pick<Store, 'getState'>): ChatSessionRecord | undefined {
  try {
    const raw = store.getState(CHAT_SESSION_STATE_KEY);
    if (raw === undefined) return undefined;
    const r = JSON.parse(raw) as Partial<ChatSessionRecord>;
    if (typeof r.sessionId !== 'string' || typeof r.runs !== 'number' || typeof r.lastEndedAt !== 'string') return undefined;
    return r as ChatSessionRecord;
  } catch {
    return undefined;
  }
}

/**
 * Before a run of the chat mission: forgets its session when the rule says that a new one
 * starts. Returns true when it did. A session with no record is kept.
 */
export function startFreshChatSession(store: Pick<Store, 'getState' | 'getSession' | 'deleteSession'>, now: Date): boolean {
  const session = store.getSession(SYS_CHAT);
  if (session === undefined) return false;
  const r = read(store);
  if (r === undefined || r.sessionId !== session) return false;
  const idle = now.getTime() - Date.parse(r.lastEndedAt);
  if (r.runs >= CHAT_SESSION_MAX_RUNS || !(idle <= CHAT_SESSION_IDLE_MS)) {
    store.deleteSession(SYS_CHAT);
    return true;
  }
  return false;
}

/** After a run of the chat mission: counts the run in its session. */
export function countChatRun(store: Pick<Store, 'getState' | 'setState'>, sessionId: string | undefined, endedAt: Date): void {
  if (sessionId === undefined) return;
  const r = read(store);
  const runs = r !== undefined && r.sessionId === sessionId ? r.runs + 1 : 1;
  store.setState(CHAT_SESSION_STATE_KEY, JSON.stringify({ sessionId, runs, lastEndedAt: endedAt.toISOString() }));
}
