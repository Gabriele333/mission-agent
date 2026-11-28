import { describe, expect, it } from 'vitest';
import { createMemoryStore } from '../db/index.js';
import { SYS_CHAT } from '../types.js';
import { CHAT_SESSION_IDLE_MS, CHAT_SESSION_MAX_RUNS, CHAT_SESSION_STATE_KEY, chatSessionPlan, countChatRun, startFreshChatSession } from './chat-session.js';

const T0 = new Date('2026-11-25T10:00:00Z');
const later = (ms: number) => new Date(T0.getTime() + ms);

describe('the session rule of the chat mission (§C.3)', () => {
  it('has the numbers of the design', () => {
    expect(CHAT_SESSION_IDLE_MS).toBe(60 * 60_000);
    expect(CHAT_SESSION_MAX_RUNS).toBe(40);
  });

  it('keeps the session within 60 minutes of the last run, and starts a new one after', () => {
    const store = createMemoryStore();
    store.setSession(SYS_CHAT, 's1');
    countChatRun(store, 's1', T0);
    expect(startFreshChatSession(store, later(CHAT_SESSION_IDLE_MS))).toBe(false);
    expect(store.getSession(SYS_CHAT)).toBe('s1');
    expect(startFreshChatSession(store, later(CHAT_SESSION_IDLE_MS + 1))).toBe(true);
    expect(store.getSession(SYS_CHAT)).toBeUndefined();
  });

  it('starts a new session after 40 runs in one session, and counts again in the new one', () => {
    const store = createMemoryStore();
    store.setSession(SYS_CHAT, 's1');
    for (let i = 0; i < CHAT_SESSION_MAX_RUNS - 1; i++) countChatRun(store, 's1', T0);
    expect(startFreshChatSession(store, T0)).toBe(false);
    countChatRun(store, 's1', T0);
    expect(JSON.parse(store.getState(CHAT_SESSION_STATE_KEY)!)).toEqual({ sessionId: 's1', runs: 40, lastEndedAt: T0.toISOString() });
    expect(startFreshChatSession(store, T0)).toBe(true);
    store.setSession(SYS_CHAT, 's2');
    countChatRun(store, 's2', T0);
    expect(JSON.parse(store.getState(CHAT_SESSION_STATE_KEY)!).runs).toBe(1);
  });

  it('keeps a session with no record or a damaged record, and does nothing without a session', () => {
    const store = createMemoryStore();
    expect(startFreshChatSession(store, T0)).toBe(false);
    store.setSession(SYS_CHAT, 's1');
    expect(startFreshChatSession(store, later(10 * CHAT_SESSION_IDLE_MS))).toBe(false);
    store.setState(CHAT_SESSION_STATE_KEY, 'not json');
    expect(startFreshChatSession(store, later(10 * CHAT_SESSION_IDLE_MS))).toBe(false);
    countChatRun(store, undefined, T0);
    expect(store.getState(CHAT_SESSION_STATE_KEY)).toBe('not json');
  });

  it('tells which session a run would resume, and when it renews, without changing anything', () => {
    const store = createMemoryStore();
    expect(chatSessionPlan(store, T0)).toEqual({ sessionId: undefined, renew: false });
    store.setSession(SYS_CHAT, 's1');
    countChatRun(store, 's1', T0);
    expect(chatSessionPlan(store, later(1000))).toEqual({ sessionId: 's1', renew: false, renewAt: T0.getTime() + CHAT_SESSION_IDLE_MS });
    expect(chatSessionPlan(store, later(CHAT_SESSION_IDLE_MS + 1))).toEqual({ sessionId: undefined, renew: true });
    expect(store.getSession(SYS_CHAT)).toBe('s1');
  });
});
