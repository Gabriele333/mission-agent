import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import {
  createServer,
  type IncomingHttpHeaders,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Paths } from '../paths.js';
import type { PageSessions } from './page-sessions.js';
import { removeServerFile, writeServerFile } from './server-file.js';

/**
 * The local HTTP server of the harness (§J.3). It listens on 127.0.0.1 only. Every request must
 * carry the token that it creates at each start, or a page session in a cookie. The terminal chat
 * and the commands send the token. A page gets in once with the token in its address, and then
 * uses its page session, which survives a restart. A server without page sessions, such as the
 * progress page of the maintenance program, keeps the token itself in the cookie.
 */

export const MAX_BODY_BYTES = 1024 * 1024;
const HEARTBEAT_MS = 15_000;
const TOKEN_BYTES = 32;
const OLD_LISTENER_CLOSE_MS = 1000;

/** Thrown by `LocalServer.moveTo` when another program holds the target port. */
export class PortTakenError extends Error {
  constructor(readonly port: number) {
    super(`Port ${port} is already in use.`);
    this.name = 'PortTakenError';
  }
}

export type HttpMethod = 'GET' | 'HEAD' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';

export interface LocalServerOptions {
  paths: Pick<Paths, 'stateDir' | 'serverFile'>;
  /** 0, the default, lets the operating system choose a free port. */
  port?: number;
  /**
   * The stored port to ask for first (§J.3). When another program holds it, the server takes a free
   * port that the system chooses for this start. `port` comes first when set.
   */
  preferredPort?: () => number | undefined;
  /** The page sessions. Without them, the cookie holds the token of this start, as before 0.2.7. */
  sessions?: PageSessions;
  /** Called when a page uses a page session, or gets in with the token in its address. */
  onPageVisit?: () => void;
  /** Called with the error of a handler, which the client never sees. */
  onError?: (err: unknown, where: string) => void;
  /** Default 1 MB. */
  maxBodyBytes?: number;
  /** Time between two keep-alive lines on an event stream. Default 15 seconds. */
  heartbeatMs?: number;
  /**
   * Paths that a page from another site sends the browser back to, such as the return address of a
   * sign-in with Google (§A.6). The page session cookie is `SameSite=Strict`, so the browser does
   * not send it on that navigation. A GET of such a path without a valid page session gets a small
   * page that loads the same address once more, from this site, with `bounce=1`. That load carries
   * the cookie. Without a session even then, the answer is 401 with a text that says what to do.
   */
  bouncePaths?: readonly string[];
}

export interface RouteRequest {
  method: string;
  /** The path of the request, without the query. */
  path: string;
  /** The values of the `:name` parts of the route, decoded. */
  params: Record<string, string>;
  query: URLSearchParams;
  headers: IncomingHttpHeaders;
  /** The parsed JSON body. Undefined for GET and HEAD, for an empty body, and for raw bytes. */
  body: unknown;
  /** The raw bytes of the body, when the route takes raw bytes of this type, such as a zip file. */
  bytes?: Buffer;
  raw: IncomingMessage;
}

export interface RouteResponse {
  json(value: unknown, status?: number): void;
  text(text: string, status?: number): void;
  html(html: string, status?: number): void;
  /** Starts a server-sent event stream. The response stays open until one side closes it. */
  stream(): EventStream;
  raw: ServerResponse;
}

export interface EventStream {
  /** Sends one event with JSON data. Returns false when the stream is closed. */
  send(event: string, data: unknown): boolean;
  close(): void;
  /** Called once, when the client goes away or the stream is closed. */
  onClose(listener: () => void): void;
  readonly closed: boolean;
}

export type RouteHandler = (req: RouteRequest, res: RouteResponse) => void | Promise<void>;

export interface LocalServer {
  /** Adds a route. A path part `:name` matches one part of the request path. Can be called at any time. */
  /**
   * `maxBodyBytes` raises or lowers the body limit of this one route, such as the import of a shared
   * mission. `rawBody` lets the route take the raw bytes of a body of these types too, with its own limit.
   */
  route(method: HttpMethod, path: string, handler: RouteHandler, options?: RouteOptions): void;
  /** Listens, creates the token and writes `state/server`. */
  start(): Promise<{ port: number; token: string }>;
  /** Moves the server to another port on 127.0.0.1 while it runs, keeping the same token. */
  moveTo(port: number): Promise<void>;
  /** Closes the event streams and the connections, and removes `state/server`. */
  stop(): Promise<void>;
  /** Undefined before start and after stop. */
  readonly port: number | undefined;
}

/** A body that a route takes as raw bytes: its content types and its largest size. */
export interface RawBody {
  types: readonly string[];
  maxBytes: number;
}

export interface RouteOptions {
  maxBodyBytes?: number;
  rawBody?: RawBody;
}

interface Route {
  method: string;
  parts: string[];
  handler: RouteHandler;
  maxBodyBytes?: number;
  rawBody?: RawBody;
}

class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

export function createLocalServer(options: LocalServerOptions): LocalServer {
  const maxBody = options.maxBodyBytes ?? MAX_BODY_BYTES;
  const heartbeatMs = options.heartbeatMs ?? HEARTBEAT_MS;
  const routes: Route[] = [];
  const streams = new Map<EventStream, Server>();
  const draining = new Map<Server, ReturnType<typeof setTimeout>>();
  let server: Server | undefined;
  let port: number | undefined;
  let token: string | undefined;
  let startedAt: string | undefined;

  function route(method: HttpMethod, path: string, handler: RouteHandler, opts?: RouteOptions): void {
    if (!path.startsWith('/')) throw new Error(`A route path must start with "/": ${path}`);
    routes.push({
      method,
      parts: splitPath(path),
      handler,
      ...(opts?.maxBodyBytes !== undefined ? { maxBodyBytes: opts.maxBodyBytes } : {}),
      ...(opts?.rawBody !== undefined ? { rawBody: opts.rawBody } : {}),
    });
  }

  route('GET', '/api/ping', (_req, res) => res.json({ ok: true, pid: process.pid }));

  function notePageVisit(): void {
    try {
      options.onPageVisit?.();
    } catch (err) {
      reportError(err, 'page visit listener');
    }
  }

  function reportError(err: unknown, where: string): void {
    try {
      options.onError?.(err, where);
    } catch {
      // A failing error listener must not break the server.
    }
  }

  async function handle(req: IncomingMessage, res: ServerResponse, listener: Server): Promise<void> {
    setCommonHeaders(res);
    const currentToken = token;
    const socketPort = req.socket.localPort;
    if (port === undefined || currentToken === undefined || socketPort === undefined) {
      return sendText(res, 503, 'Service unavailable');
    }

    // A page from another site can reach 127.0.0.1 through DNS rebinding. Its Host header then
    // names the other site, so only our own two host names on this socket's port are accepted.
    const hostHeader = req.headers.host;
    if (hostHeader !== `127.0.0.1:${socketPort}` && hostHeader !== `localhost:${socketPort}`) {
      return sendText(res, 403, 'Forbidden');
    }

    const method = (req.method ?? 'GET').toUpperCase();
    const changes = method !== 'GET' && method !== 'HEAD';
    const origin = req.headers.origin;
    if (
      changes &&
      origin !== undefined &&
      origin !== `http://127.0.0.1:${socketPort}` &&
      origin !== `http://localhost:${socketPort}`
    ) {
      return sendText(res, 403, 'Forbidden');
    }

    const url = new URL(req.url ?? '/', `http://127.0.0.1:${socketPort}`);
    const sessions = options.sessions;
    const auth = req.headers.authorization;
    if (auth !== undefined) {
      // The terminal chat and the commands: the token of this start, in the header.
      const match = /^Bearer\s+(\S+)\s*$/i.exec(auth);
      if (!sameToken(match?.[1] ?? '', currentToken)) return sendText(res, 401, 'Unauthorized');
    } else if (sessions === undefined) {
      const cookieName = `mission_agent_${socketPort}`;
      const presented = cookieValue(req, cookieName);
      if (presented !== undefined) {
        if (!sameToken(presented, currentToken)) return sendText(res, 401, 'Unauthorized');
      } else {
        const fromQuery = url.searchParams.get('token');
        if (fromQuery === null || changes || !sameToken(fromQuery, currentToken)) {
          return sendText(res, 401, 'Unauthorized');
        }
        // A page opened with the token in its address: set the cookie, then load the same path
        // without the token, so it does not stay in the address bar and the history.
        res.setHeader('Set-Cookie', `${cookieName}=${currentToken}; HttpOnly; SameSite=Strict; Path=/`);
        return redirectWithoutToken(res, url);
      }
    } else {
      const fromCookie = cookieValue(req, sessions.cookieName);
      const check = fromCookie === undefined ? 'bad' : sessions.check(fromCookie);
      const fromQuery = url.searchParams.get('token');
      if (fromQuery !== null && !changes) {
        // A page opened with the token in its address gets a new page session. The token never
        // stays in the address bar and the history: the page loads the same path without it.
        if (sameToken(fromQuery, currentToken)) {
          res.setHeader('Set-Cookie', sessionCookie(sessions, sessions.create()));
          notePageVisit();
          return redirectWithoutToken(res, url);
        }
        // An old address with the token of an earlier start, from a page that has a session.
        if (check !== 'bad') return redirectWithoutToken(res, url);
        return sendText(res, 401, 'Unauthorized');
      }
      if (check === 'bad' && method === 'GET' && (options.bouncePaths ?? []).includes(url.pathname)) {
        if (url.searchParams.get('bounce') !== '1') return bounce(res, url);
        return sendText(
          res,
          401,
          'This address needs the Settings page open in this browser, at the address that starts with http://127.0.0.1. ' +
            'Open the Settings page with "mission-agent settings", then start the sign-in again.',
        );
      }
      if (check === 'bad') return sendText(res, 401, 'Unauthorized');
      // A use moved the end of the session: the browser gets the cookie again, with a new life.
      if (check === 'ok-touched' && fromCookie !== undefined) res.setHeader('Set-Cookie', sessionCookie(sessions, fromCookie));
      notePageVisit();
    }

    const found = findRoute(routes, method, url.pathname);
    if (found === 'no-path') return sendText(res, 404, 'Not found');
    if (found === 'bad-path') return sendText(res, 400, 'Bad request');
    if (typeof found === 'string') {
      res.setHeader('Allow', found);
      return sendText(res, 405, 'Method not allowed');
    }

    let body: unknown;
    let bytes: Buffer | undefined;
    if (changes) {
      // A route that takes raw bytes of this type reads them with its own limit. Every other body is JSON.
      const type = contentTypeOf(req);
      const raw = found.route.rawBody !== undefined && found.route.rawBody.types.includes(type) ? found.route.rawBody : undefined;
      const limit = raw !== undefined ? raw.maxBytes : (found.route.maxBodyBytes ?? maxBody);
      try {
        if (raw !== undefined) bytes = await readBody(req, limit);
        else body = await readJsonBody(req, limit);
      } catch (err) {
        if (err instanceof HttpError) {
          if (err.status === 413) return refuseLargeBody(req, res, err.message, limit);
          return sendText(res, err.status, err.message);
        }
        throw err;
      }
    }

    const routeReq: RouteRequest = {
      method,
      path: url.pathname,
      params: found.params,
      query: url.searchParams,
      headers: req.headers,
      body,
      ...(bytes !== undefined ? { bytes } : {}),
      raw: req,
    };
    await found.route.handler(routeReq, makeResponse(req, res, listener));
  }

  function makeResponse(req: IncomingMessage, res: ServerResponse, listener: Server): RouteResponse {
    return {
      raw: res,
      json: (value, status = 200) => send(res, status, 'application/json; charset=utf-8', JSON.stringify(value)),
      text: (text, status = 200) => sendText(res, status, text),
      html: (html, status = 200) => send(res, status, 'text/html; charset=utf-8', html),
      stream: () => openStream(req, res, listener),
    };
  }

  function openStream(req: IncomingMessage, res: ServerResponse, listener: Server): EventStream {
    let closed = false;
    const listeners: Array<() => void> = [];
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-store',
      Connection: 'keep-alive',
    });
    req.socket.setNoDelay(true);
    res.write(': connected\n\n');
    const timer = setInterval(() => {
      if (!closed) res.write(': ping\n\n');
    }, heartbeatMs);
    timer.unref();

    const stream: EventStream = {
      get closed() {
        return closed;
      },
      send(event, data) {
        if (closed) return false;
        if (!/^[A-Za-z0-9_.-]+$/.test(event)) throw new Error(`Invalid event name: ${event}`);
        // JSON.stringify escapes newlines, so the data is one line.
        res.write(`event: ${event}\ndata: ${JSON.stringify(data) ?? 'null'}\n\n`);
        return true;
      },
      close() {
        if (!closed) res.end();
        finish();
      },
      onClose(listener) {
        if (closed) listener();
        else listeners.push(listener);
      },
    };

    function finish(): void {
      if (closed) return;
      closed = true;
      clearInterval(timer);
      streams.delete(stream);
      for (const listener of listeners.splice(0)) {
        try {
          listener();
        } catch (err) {
          reportError(err, 'event stream close listener');
        }
      }
    }

    res.on('close', finish);
    streams.set(stream, listener);
    return stream;
  }

  function makeHttpServer(): Server {
    const s = createServer((req, res) => {
      handle(req, res, s).catch((err: unknown) => {
        reportError(err, `${req.method ?? ''} ${req.url ?? ''}`);
        if (!res.headersSent) sendText(res, 500, 'Internal server error');
        else res.destroy();
      });
    });
    return s;
  }

  function retireListener(oldServer: Server): void {
    for (const [stream, owner] of [...streams]) {
      if (owner === oldServer) stream.close();
    }
    // Stop taking new connections at once, then close open ones about a second later so an
    // in-flight response (such as the answer to the move request) still reaches the client.
    oldServer.close();
    const timer = setTimeout(() => {
      draining.delete(oldServer);
      oldServer.closeAllConnections();
    }, OLD_LISTENER_CLOSE_MS);
    timer.unref();
    draining.set(oldServer, timer);
    oldServer.once('close', () => {
      const pending = draining.get(oldServer);
      if (pending !== undefined) {
        clearTimeout(pending);
        draining.delete(oldServer);
      }
    });
  }

  async function start(): Promise<{ port: number; token: string }> {
    if (server) throw new Error('The local server is already started.');
    const s = makeHttpServer();
    server = s;
    try {
      const preferred = options.port === undefined ? validPort(options.preferredPort?.()) : undefined;
      try {
        await listen(s, options.port ?? preferred ?? 0);
      } catch (err) {
        // The stored port is taken, such as by another program: take a free one for this start.
        if (preferred === undefined || !isPortTaken(err)) throw err;
        await listen(s, 0);
      }
      const listening = (s.address() as AddressInfo).port;
      const newToken = randomBytes(TOKEN_BYTES).toString('base64url');
      const nowIso = new Date().toISOString();
      writeServerFile(options.paths, {
        port: listening,
        token: newToken,
        pid: process.pid,
        startedAt: nowIso,
      });
      port = listening;
      token = newToken;
      startedAt = nowIso;
      return { port: listening, token: newToken };
    } catch (err) {
      server = undefined;
      await closeServer(s);
      throw err;
    }
  }

  async function moveTo(nextPort: number): Promise<void> {
    if (server === undefined || port === undefined || token === undefined || startedAt === undefined) {
      throw new Error('The local server is not started.');
    }
    if (validPort(nextPort) === undefined) {
      throw new Error('The port must be a whole number from 1024 to 65535.');
    }
    if (nextPort === port) return;

    const nextServer = makeHttpServer();
    try {
      await listen(nextServer, nextPort);
    } catch (err) {
      await closeServer(nextServer);
      if (isPortTaken(err)) throw new PortTakenError(nextPort);
      throw err;
    }

    try {
      writeServerFile(options.paths, {
        port: nextPort,
        token,
        pid: process.pid,
        startedAt,
      });
    } catch (err) {
      await closeServer(nextServer);
      throw err;
    }

    const oldServer = server;
    server = nextServer;
    port = nextPort;
    retireListener(oldServer);
  }

  async function stop(): Promise<void> {
    const s = server;
    const oldToken = token;
    server = undefined;
    port = undefined;
    token = undefined;
    startedAt = undefined;
    for (const stream of [...streams.keys()]) stream.close();
    const toClose: Server[] = [];
    if (s !== undefined) toClose.push(s);
    for (const [old, timer] of [...draining]) {
      clearTimeout(timer);
      draining.delete(old);
      toClose.push(old);
    }
    if (oldToken !== undefined) removeServerFile(options.paths, oldToken);
    await Promise.all(toClose.map(closeServer));
  }

  return {
    route,
    start,
    moveTo,
    stop,
    get port() {
      return port;
    },
  };
}

function listen(s: Server, port: number): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const onError = (err: Error) => reject(err);
    s.once('error', onError);
    s.listen(port, '127.0.0.1', () => {
      s.off('error', onError);
      resolve();
    });
  });
}

function validPort(port: number | undefined): number | undefined {
  return port !== undefined && Number.isInteger(port) && port >= 1024 && port <= 65535 ? port : undefined;
}

function isPortTaken(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException | undefined)?.code;
  return code === 'EADDRINUSE' || code === 'EACCES';
}

/** The cookie of a page session. It ends in the browser when the session would end without use. */
function sessionCookie(sessions: PageSessions, value: string): string {
  return `${sessions.cookieName}=${value}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${sessions.maxAgeSeconds}`;
}

/** A page that loads the same address again from this site, so the browser sends the page session cookie. */
function bounce(res: ServerResponse, url: URL): void {
  url.searchParams.set('bounce', '1');
  const target = `/${url.pathname.replace(/^\/+/, '')}${url.search}`.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');
  send(
    res,
    200,
    'text/html; charset=utf-8',
    `<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="refresh" content="0;url=${target}"><title>mission-agent</title></head>` +
      `<body><p>Going back to the Settings page. If nothing happens, <a href="${target}">continue</a>.</p></body></html>`,
  );
}

/** Answers with a redirect to the same path and query, without the token. */
function redirectWithoutToken(res: ServerResponse, url: URL): void {
  url.searchParams.delete('token');
  res.setHeader('Location', `/${url.pathname.replace(/^\/+/, '')}${url.search}`);
  sendText(res, 303, 'See other');
}

function closeServer(s: Server): Promise<void> {
  return new Promise((resolve) => {
    s.close(() => resolve());
    s.closeAllConnections();
  });
}

function setCommonHeaders(res: ServerResponse): void {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Content-Security-Policy', "frame-ancestors 'none'");
  res.setHeader('Referrer-Policy', 'no-referrer');
}

function send(res: ServerResponse, status: number, contentType: string, body: string): void {
  res.statusCode = status;
  res.setHeader('Content-Type', contentType);
  res.setHeader('Content-Length', Buffer.byteLength(body));
  res.end(body);
}

function sendText(res: ServerResponse, status: number, text: string): void {
  send(res, status, 'text/plain; charset=utf-8', text);
}

/** How much of a refused body is read and dropped, as a multiple of the limit, and for how long. */
const DRAIN_FACTOR = 8;
const DRAIN_MS = 10_000;

/**
 * Answers 413 and closes the connection. The client may still be sending the body. If the server
 * closed the connection while unread data arrives, the system would reset the connection, and the
 * client would get a write error instead of the answer. So the rest of the body is read and dropped
 * first, up to a limit. A body beyond that limit, or one that takes too long, gets no answer.
 */
function refuseLargeBody(req: IncomingMessage, res: ServerResponse, message: string, limit: number): void {
  res.setHeader('Connection', 'close');
  const declared = Number(req.headers['content-length']);
  const drainLimit = limit * DRAIN_FACTOR;
  if (req.complete || (Number.isFinite(declared) && declared > drainLimit)) {
    sendText(res, 413, message);
    return;
  }
  let dropped = 0;
  const timer = setTimeout(() => req.socket.destroy(), DRAIN_MS);
  timer.unref();
  const answer = () => {
    clearTimeout(timer);
    if (!res.headersSent && !res.destroyed) sendText(res, 413, message);
  };
  req.on('data', (chunk: Buffer) => {
    dropped += chunk.length;
    if (dropped > drainLimit) {
      clearTimeout(timer);
      req.socket.destroy();
    }
  });
  req.once('end', answer);
  req.once('error', () => clearTimeout(timer));
  req.once('close', () => clearTimeout(timer));
  req.resume();
}

/** The value of one cookie of the request. */
function cookieValue(req: IncomingMessage, cookieName: string): string | undefined {
  const cookie = req.headers.cookie;
  if (cookie === undefined) return undefined;
  for (const part of cookie.split(';')) {
    const eq = part.indexOf('=');
    if (eq !== -1 && part.slice(0, eq).trim() === cookieName) return part.slice(eq + 1).trim();
  }
  return undefined;
}

/** Compares the SHA-256 of both values, so the time depends on neither the content nor the length. */
function sameToken(a: string, b: string): boolean {
  const ha = createHash('sha256').update(a).digest();
  const hb = createHash('sha256').update(b).digest();
  return timingSafeEqual(ha, hb);
}

function splitPath(path: string): string[] {
  return path.split('/').filter((p) => p !== '');
}

/**
 * Returns the route and its parameters, `no-path` when no route has this path, `bad-path` when
 * a parameter cannot be decoded, or the allowed methods when the path exists with other methods.
 */
function findRoute(
  routes: Route[],
  method: string,
  pathname: string,
): { route: Route; params: Record<string, string> } | 'no-path' | 'bad-path' | string {
  const parts = splitPath(pathname);
  const allowed = new Set<string>();
  let fallback: { route: Route; params: Record<string, string> } | undefined;
  for (const r of routes) {
    const params = matchParts(r.parts, parts);
    if (params === undefined) continue;
    if (params === null) return 'bad-path';
    if (r.method === method) return { route: r, params };
    // HEAD is answered by a GET route. Node sends the headers without the body.
    if (method === 'HEAD' && r.method === 'GET' && fallback === undefined) fallback = { route: r, params };
    allowed.add(r.method);
  }
  if (fallback) return fallback;
  return allowed.size === 0 ? 'no-path' : [...allowed].join(', ');
}

/** Undefined when the path does not match, null when a parameter cannot be decoded. */
function matchParts(pattern: string[], parts: string[]): Record<string, string> | undefined | null {
  if (pattern.length !== parts.length) return undefined;
  const params: Record<string, string> = {};
  for (let i = 0; i < pattern.length; i++) {
    const p = pattern[i] as string;
    const value = parts[i] as string;
    if (p.startsWith(':')) {
      try {
        params[p.slice(1)] = decodeURIComponent(value);
      } catch {
        return null;
      }
    } else if (p !== value) {
      return undefined;
    }
  }
  return params;
}

function contentTypeOf(req: IncomingMessage): string {
  return (req.headers['content-type'] ?? '').split(';')[0]?.trim().toLowerCase() ?? '';
}

/** Reads the body up to the limit and parses it as JSON. An empty body gives undefined. */
async function readJsonBody(req: IncomingMessage, limit: number): Promise<unknown> {
  const raw = await readBody(req, limit);
  if (raw.length === 0) return undefined;

  // Requiring JSON also means that a plain HTML form from another site cannot post here.
  if (contentTypeOf(req) !== 'application/json') throw new HttpError(415, 'The body must be JSON (Content-Type: application/json).');
  try {
    return JSON.parse(raw.toString('utf8'));
  } catch {
    throw new HttpError(400, 'The body is not valid JSON.');
  }
}

/**
 * Reads the body up to the limit. The limit is checked against the stated length first, and again
 * as each piece arrives, so a body over it is never held whole.
 */
async function readBody(req: IncomingMessage, limit: number): Promise<Buffer> {
  const tooLarge = () => new HttpError(413, `The body is larger than ${limit} bytes (${(limit / (1024 * 1024)).toFixed(1)} MB), the limit of this address.`);
  const declared = Number(req.headers['content-length']);
  if (Number.isFinite(declared) && declared > limit) throw tooLarge();

  // With a stated length, each piece is copied into one buffer as it arrives, so a large body,
  // such as a shared mission, is held once and not twice.
  const known = Number.isFinite(declared) && declared >= 0 ? Buffer.allocUnsafe(declared) : undefined;
  const raw = await new Promise<Buffer>((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    const onData = (chunk: Buffer) => {
      if (size + chunk.length > limit || (known !== undefined && size + chunk.length > known.length)) {
        req.off('data', onData);
        reject(tooLarge());
        return;
      }
      if (known !== undefined) chunk.copy(known, size);
      else chunks.push(chunk);
      size += chunk.length;
    };
    req.on('data', onData);
    req.once('end', () => resolve(known !== undefined ? known.subarray(0, size) : Buffer.concat(chunks)));
    req.once('error', reject);
  });
  return raw;
}
