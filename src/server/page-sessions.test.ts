import { createServer } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { createPageSessions, MAX_SESSIONS, PAGE_SESSIONS_KEY, SESSION_IDLE_MS, sessionCookieName, type SessionStorage } from './page-sessions.js';
import { createLocalServer, type LocalServer } from './server.js';
import { rawRequest, tempPaths } from './test-helpers.js';

/**
 * The page sessions of the local server (§J.3): a page gets in once with the token, and its
 * session then survives a restart. The port stays the same from one start to the next.
 */

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn();
});

function memoryStorage(): SessionStorage & { data: Map<string, string> } {
  const data = new Map<string, string>();
  return { data, get: (k) => data.get(k), set: (k, v) => void data.set(k, v), delete: (k) => void data.delete(k) };
}

/** A server with page sessions, as the harness makes it. Start it again to see what survives. */
function agentServer(opts: { root?: string; storage?: ReturnType<typeof memoryStorage>; now?: () => Date } = {}) {
  const paths = tempPaths();
  cleanups.push(() => paths.remove());
  const storage = opts.storage ?? memoryStorage();
  const root = opts.root ?? paths.root;
  const sessions = createPageSessions({ root, storage, ...(opts.now !== undefined ? { now: opts.now } : {}) });
  let kept: number | undefined;
  const visits: string[] = [];
  const server: LocalServer = createLocalServer({
    paths,
    sessions,
    preferredPort: () => kept,
    onPageVisit: () => visits.push('visit'),
  });
  server.route('GET', '/dashboard', (_req, res) => res.text('dashboard'));
  server.route('POST', '/api/change', (_req, res) => res.json({ ok: true }));
  cleanups.push(() => server.stop());
  return {
    paths,
    storage,
    sessions,
    server,
    visits,
    async start() {
      const s = await server.start();
      if (kept === undefined) kept = s.port;
      return s;
    },
  };
}

/** Opens the page with the token in its address, as the dashboard command does. Returns the cookie. */
async function getIn(port: number, token: string): Promise<{ name: string; value: string; header: string }> {
  const res = await rawRequest(port, { path: `/dashboard?token=${token}`, headers: { host: `127.0.0.1:${port}` } });
  expect(res.status).toBe(303);
  expect(res.headers.location).toBe('/dashboard');
  const header = String(res.headers['set-cookie']);
  const m = /^([^=]+)=([^;]+);/.exec(header);
  if (m === null) throw new Error(`no cookie: ${header}`);
  return { name: m[1] as string, value: m[2] as string, header };
}

function withCookie(port: number, cookie: string, extra: Record<string, string> = {}) {
  return { host: `127.0.0.1:${port}`, cookie, ...extra };
}

describe('page sessions', () => {
  it('gives a page a session cookie for the token in its address, HttpOnly and SameSite=Strict, and stores only its hash', async () => {
    const a = agentServer();
    const { port, token } = await a.start();
    const c = await getIn(port, token);
    expect(c.name).toBe(sessionCookieName(a.paths.root));
    expect(c.name).toMatch(/^mission_agent_session_[0-9a-f]{12}$/);
    expect(c.header).toContain('HttpOnly');
    expect(c.header).toContain('SameSite=Strict');
    expect(c.header).toContain('Path=/');
    expect(c.header).toContain(`Max-Age=${SESSION_IDLE_MS / 1000}`);
    // The cookie holds no token, and the database holds no cookie value.
    expect(c.value).not.toBe(token);
    const stored = a.storage.data.get(PAGE_SESSIONS_KEY) ?? '';
    expect(stored).not.toContain(c.value);
    expect(stored).not.toContain(token);
    expect(JSON.parse(stored)).toHaveLength(1);

    const page = await rawRequest(port, { path: '/dashboard', headers: withCookie(port, `${c.name}=${c.value}`) });
    expect(page.status).toBe(200);
    expect(page.body).toBe('dashboard');
    const post = await rawRequest(port, {
      method: 'POST',
      path: '/api/change',
      headers: withCookie(port, `${c.name}=${c.value}`, { origin: `http://127.0.0.1:${port}`, 'content-type': 'application/json' }),
      body: '{}',
    });
    expect(post.status).toBe(200);
    // The exchange and the two requests each count as a page that asks for data.
    expect(a.visits.length).toBe(3);
  });

  it('survives a restart on the same port, and the token of the earlier start does not', async () => {
    const a = agentServer();
    const first = await a.start();
    const c = await getIn(first.port, first.token);
    await a.server.stop();
    const second = await a.start();
    expect(second.port).toBe(first.port);
    expect(second.token).not.toBe(first.token);
    const page = await rawRequest(second.port, { path: '/dashboard', headers: withCookie(second.port, `${c.name}=${c.value}`) });
    expect(page.status).toBe(200);
    const oldToken = await rawRequest(second.port, { path: '/dashboard', headers: { host: `127.0.0.1:${second.port}`, authorization: `Bearer ${first.token}` } });
    expect(oldToken.status).toBe(401);
    const oldLink = await rawRequest(second.port, { path: `/dashboard?token=${first.token}`, headers: { host: `127.0.0.1:${second.port}` } });
    expect(oldLink.status).toBe(401);
    // An old link from a page that has a session only loses its token.
    const oldLinkWithSession = await rawRequest(second.port, { path: `/dashboard?token=${first.token}`, headers: withCookie(second.port, `${c.name}=${c.value}`) });
    expect(oldLinkWithSession.status).toBe(303);
    expect(oldLinkWithSession.headers.location).toBe('/dashboard');
    expect(oldLinkWithSession.headers['set-cookie']).toBeUndefined();
  });

  it('takes a free port for this start only when the stored port is taken, and returns to it once free', async () => {
    const a = agentServer();
    const first = await a.start();
    await a.server.stop();
    // Another program takes the stored port while the harness is stopped.
    const other = createServer();
    await new Promise<void>((resolve) => other.listen(first.port, '127.0.0.1', resolve));
    let otherClosed = false;
    const closeOther = () =>
      otherClosed
        ? Promise.resolve()
        : new Promise<void>((resolve) => {
            otherClosed = true;
            other.close(() => resolve());
          });
    cleanups.push(closeOther);
    const second = await a.start();
    expect(second.port).not.toBe(first.port);
    expect(a.server.port).toBe(second.port);
    // Once the other program lets go of the stored port, the next start returns to it.
    await a.server.stop();
    await closeOther();
    const third = await a.start();
    expect(third.port).toBe(first.port);
    expect(a.server.port).toBe(first.port);
  });

  it('ends a session after 30 days without use, and moves the end at most once an hour', async () => {
    let at = new Date('2026-11-01T10:00:00.000Z');
    const a = agentServer({ now: () => at });
    const { port, token } = await a.start();
    const c = await getIn(port, token);
    const cookie = `${c.name}=${c.value}`;
    // Within the hour: no new cookie.
    at = new Date('2026-11-01T10:30:00.000Z');
    const soon = await rawRequest(port, { path: '/dashboard', headers: withCookie(port, cookie) });
    expect(soon.status).toBe(200);
    expect(soon.headers['set-cookie']).toBeUndefined();
    // After the hour: the end moves, and the browser gets the cookie again with a new life.
    at = new Date('2026-11-20T10:00:00.000Z');
    const later = await rawRequest(port, { path: '/dashboard', headers: withCookie(port, cookie) });
    expect(later.status).toBe(200);
    expect(String(later.headers['set-cookie'])).toContain(`${c.name}=${c.value};`);
    // 29 days after the last use it still works, 30 days after it does not.
    at = new Date('2026-12-19T09:00:00.000Z');
    expect((await rawRequest(port, { path: '/dashboard', headers: withCookie(port, cookie) })).status).toBe(200);
    at = new Date('2027-01-19T09:00:01.000Z');
    expect((await rawRequest(port, { path: '/dashboard', headers: withCookie(port, cookie) })).status).toBe(401);
    expect(a.sessions.count()).toBe(0);
  });

  it('ends every session at once', async () => {
    const a = agentServer();
    const { port, token } = await a.start();
    const one = await getIn(port, token);
    const two = await getIn(port, token);
    expect(a.sessions.count()).toBe(2);
    expect(a.sessions.endAll()).toBe(2);
    for (const c of [one, two]) {
      expect((await rawRequest(port, { path: '/dashboard', headers: withCookie(port, `${c.name}=${c.value}`) })).status).toBe(401);
    }
    // The token still lets a new page in.
    await getIn(port, token);
  });

  it('refuses a session with a wrong Host, and a change with a wrong Origin', async () => {
    const a = agentServer();
    const { port, token } = await a.start();
    const c = await getIn(port, token);
    const cookie = `${c.name}=${c.value}`;
    expect((await rawRequest(port, { path: '/dashboard', headers: { host: 'evil.example:80', cookie } })).status).toBe(403);
    expect((await rawRequest(port, { path: '/dashboard', headers: { host: `127.0.0.1:${port + 1}`, cookie } })).status).toBe(403);
    const post = await rawRequest(port, {
      method: 'POST',
      path: '/api/change',
      headers: withCookie(port, cookie, { origin: 'http://evil.example', 'content-type': 'application/json' }),
      body: '{}',
    });
    expect(post.status).toBe(403);
    const otherPort = await rawRequest(port, {
      method: 'POST',
      path: '/api/change',
      headers: withCookie(port, cookie, { origin: `http://127.0.0.1:${port + 1}`, 'content-type': 'application/json' }),
      body: '{}',
    });
    expect(otherPort.status).toBe(403);
  });

  it('accepts a session in its cookie only, never the token in a cookie, and never a token in the address of a POST', async () => {
    const a = agentServer();
    const { port, token } = await a.start();
    const c = await getIn(port, token);
    // The cookie of the versions before 0.2.7 held the token.
    expect((await rawRequest(port, { path: '/dashboard', headers: withCookie(port, `mission_agent_${port}=${token}`) })).status).toBe(401);
    expect((await rawRequest(port, { path: '/dashboard', headers: withCookie(port, `${c.name}=${token}`) })).status).toBe(401);
    // The session value is not a token.
    expect((await rawRequest(port, { path: '/dashboard', headers: { host: `127.0.0.1:${port}`, authorization: `Bearer ${c.value}` } })).status).toBe(401);
    const post = await rawRequest(port, {
      method: 'POST',
      path: `/api/change?token=${token}`,
      headers: { host: `127.0.0.1:${port}`, 'content-type': 'application/json' },
      body: '{}',
    });
    expect(post.status).toBe(401);
  });

  it('gives two agents on one computer two cookie names, so neither reads the cookie of the other', async () => {
    const a = agentServer();
    const b = agentServer();
    const sa = await a.start();
    const sb = await b.start();
    const ca = await getIn(sa.port, sa.token);
    const cb = await getIn(sb.port, sb.token);
    expect(ca.name).not.toBe(cb.name);
    // The browser sends both cookies to both ports. Each agent reads its own.
    const both = `${ca.name}=${ca.value}; ${cb.name}=${cb.value}`;
    expect((await rawRequest(sa.port, { path: '/dashboard', headers: withCookie(sa.port, both) })).status).toBe(200);
    expect((await rawRequest(sb.port, { path: '/dashboard', headers: withCookie(sb.port, both) })).status).toBe(200);
    // The cookie of one agent does not open the other, even under the other's name.
    expect((await rawRequest(sb.port, { path: '/dashboard', headers: withCookie(sb.port, `${ca.name}=${ca.value}`) })).status).toBe(401);
    expect((await rawRequest(sb.port, { path: '/dashboard', headers: withCookie(sb.port, `${cb.name}=${ca.value}`) })).status).toBe(401);
  });

  it('keeps at most 50 sessions, and drops the one used least recently', () => {
    let t = Date.parse('2026-11-01T00:00:00.000Z');
    const storage = memoryStorage();
    const s = createPageSessions({ root: '/x', storage, now: () => new Date(t) });
    const first = s.create();
    t += 1000;
    const values = [first];
    for (let i = 0; i < MAX_SESSIONS; i++) {
      values.push(s.create());
      t += 1000;
    }
    expect(s.count()).toBe(MAX_SESSIONS);
    expect(s.check(first)).toBe('bad');
    expect(s.check(values[values.length - 1] as string)).not.toBe('bad');
    expect(s.check('')).toBe('bad');
    expect(s.check('x'.repeat(500))).toBe('bad');
  });

  it('treats stored text that is not a list of sessions as no session', () => {
    const storage = memoryStorage();
    storage.data.set(PAGE_SESSIONS_KEY, 'not json');
    const s = createPageSessions({ root: '/x', storage });
    expect(s.count()).toBe(0);
    expect(s.check('anything')).toBe('bad');
    const v = s.create();
    expect(s.check(v)).toBe('ok');
  });
});
