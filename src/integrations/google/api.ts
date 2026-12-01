/**
 * The one function that sends a request to Google (§A.6). Every other part of the Google
 * integration calls Google through it: the sign-in, the token renewal, Gmail, Pub/Sub, Google
 * Calendar and Google Drive. It uses `fetch` and no other package.
 *
 * The test variable MISSION_AGENT_GOOGLE_API sends every Google host to a fake server on this
 * computer. It accepts only `http://127.0.0.1:<port>`. The fake server gets the host as the first
 * part of the path: `https://gmail.googleapis.com/gmail/v1/...` becomes
 * `http://127.0.0.1:<port>/gmail.googleapis.com/gmail/v1/...`. A value of another form is refused,
 * and then no request leaves, so a test never reaches the real service by mistake.
 */

export const GOOGLE_API_VARIABLE = 'MISSION_AGENT_GOOGLE_API';

/** The hosts of Google that the harness calls. */
/** `www.googleapis.com` serves the Calendar API, at `/calendar/v3`, and the Drive API, at `/drive/v3` and `/upload/drive/v3`. */
export const GOOGLE_HOSTS = ['accounts.google.com', 'oauth2.googleapis.com', 'gmail.googleapis.com', 'pubsub.googleapis.com', 'www.googleapis.com'] as const;

export const AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
export const TOKEN_URL = 'https://oauth2.googleapis.com/token';
export const REVOKE_URL = 'https://oauth2.googleapis.com/revoke';
export const GMAIL_BASE = 'https://gmail.googleapis.com/gmail/v1/users/me';
export const PUBSUB_BASE = 'https://pubsub.googleapis.com/v1';
export const CALENDAR_BASE = 'https://www.googleapis.com/calendar/v3';
export const DRIVE_BASE = 'https://www.googleapis.com/drive/v3';
/** Files with content are created and changed here (multipart upload). */
export const DRIVE_UPLOAD_BASE = 'https://www.googleapis.com/upload/drive/v3';
/** The only paths that the harness calls on a host that serves many APIs. */
const PATH_PREFIXES: Record<string, readonly string[]> = { 'www.googleapis.com': ['/calendar/v3/', '/drive/v3/', '/upload/drive/v3/'] };

/** How long one request may take, unless the caller says otherwise. */
export const REQUEST_TIMEOUT_MS = 30_000;
/** The largest answer that the harness reads, in bytes. An attachment of Gmail is at most about 35 MB as base64. */
export const MAX_ANSWER_BYTES = 60 * 1024 * 1024;

/** The address of the test variable when it is `http://127.0.0.1:<port>`, else undefined. */
export function testGoogleApiUrl(value: string): string | undefined {
  const match = /^http:\/\/127\.0\.0\.1:(\d{1,5})$/.exec(value.trim());
  if (match === null) return undefined;
  const port = Number(match[1]);
  return port >= 1 && port <= 65535 ? `http://127.0.0.1:${port}` : undefined;
}

/**
 * The base of the fake server, or undefined for the real service. Throws when the variable is set
 * to something other than `http://127.0.0.1:<port>`.
 */
export function googleTestBase(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const given = env[GOOGLE_API_VARIABLE];
  if (given === undefined || given === '') return undefined;
  const url = testGoogleApiUrl(given);
  if (url === undefined) throw new GoogleError(0, `${GOOGLE_API_VARIABLE} must be http://127.0.0.1:<port>. No request was sent.`);
  return url;
}

/** The address that a request really goes to: the same address, or the fake server in a test. */
export function googleUrl(url: string, base: string | undefined = googleTestBase()): string {
  const u = new URL(url);
  if (u.protocol !== 'https:' || !(GOOGLE_HOSTS as readonly string[]).includes(u.hostname)) {
    throw new GoogleError(0, `The address ${u.protocol}//${u.hostname} is not a Google address that the harness calls.`);
  }
  // www.googleapis.com serves many APIs. The harness calls only the Calendar API and the Drive API there.
  const prefix = PATH_PREFIXES[u.hostname];
  if (prefix !== undefined && !prefix.some((p) => u.pathname.startsWith(p))) {
    throw new GoogleError(0, `The address https://${u.hostname}${u.pathname.split('/').slice(0, 3).join('/')} is not a Google address that the harness calls.`);
  }
  if (base === undefined) return u.toString();
  return `${base}/${u.hostname}${u.pathname}${u.search}`;
}

/** A failed request to Google, with a short text in plain words. It never holds a token. */
export class GoogleError extends Error {
  constructor(
    /** The HTTP status, or 0 when no answer came. */
    readonly status: number,
    message: string,
    /** The `reason` of the first error of a Google API, such as `rateLimitExceeded`. */
    readonly reason?: string,
    /** The `error` of an OAuth answer, such as `invalid_grant`. */
    readonly oauthError?: string,
  ) {
    super(message);
    this.name = 'GoogleError';
  }
}

export type QueryValue = string | number | boolean | readonly string[] | undefined;

export interface GoogleRequest {
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  /** A Google address, such as `https://gmail.googleapis.com/gmail/v1/users/me/profile`. */
  url: string;
  /** The access token, sent as `Authorization: Bearer`. */
  token?: string;
  query?: Record<string, QueryValue>;
  /** A JSON body. */
  json?: unknown;
  /** A form body, `application/x-www-form-urlencoded`. */
  form?: Record<string, string>;
  /** A body of another type, such as the multipart body of an upload to Drive. */
  raw?: { contentType: string; data: Buffer };
  /**
   * `bytes` returns the answer as it is, `{bytes, contentType}`, such as the content of a file of
   * Drive. Default `json`. An error answer is read as JSON either way.
   */
  answer?: 'json' | 'bytes';
  /** The largest answer to read, in bytes. Default MAX_ANSWER_BYTES. A larger answer is refused. */
  maxBytes?: number;
  timeoutMs?: number;
  signal?: AbortSignal;
}

/** Sends one request and returns the parsed JSON answer, or an empty object for an empty answer. */
export type GoogleCall = (req: GoogleRequest) => Promise<unknown>;

export type FetchFn = (url: string, init?: RequestInit) => Promise<Response>;

export interface GoogleCallOptions {
  fetchFn?: FetchFn;
  /** Replaces any stored secret value in a text from Google before it reaches an error. */
  redact?: (text: string) => string;
}

/** The address with its query, as `URLSearchParams` writes it. A list repeats the key. */
export function withQuery(url: string, query: Record<string, QueryValue> | undefined): string {
  if (query === undefined) return url;
  const u = new URL(url);
  for (const [k, v] of Object.entries(query)) {
    if (v === undefined) continue;
    if (Array.isArray(v)) for (const x of v) u.searchParams.append(k, x);
    else u.searchParams.set(k, String(v));
  }
  return u.toString();
}

/** A short text for an error answer of Google. */
function errorFrom(status: number, body: unknown, redact: (t: string) => string): GoogleError {
  const b = (body !== null && typeof body === 'object' ? body : {}) as Record<string, unknown>;
  // OAuth endpoints answer {"error": "invalid_grant", "error_description": "..."}.
  if (typeof b.error === 'string') {
    const d = typeof b.error_description === 'string' ? `: ${b.error_description}` : '';
    return new GoogleError(status, redact(`Google answered ${status}, ${b.error}${d}`).slice(0, 500), undefined, b.error);
  }
  // The APIs answer {"error": {"code", "message", "errors": [{"reason"}], "status"}}.
  const e = (b.error !== null && typeof b.error === 'object' ? b.error : {}) as Record<string, unknown>;
  const first = Array.isArray(e.errors) ? (e.errors[0] as Record<string, unknown> | undefined) : undefined;
  const reason = typeof first?.reason === 'string' ? first.reason : typeof e.status === 'string' ? e.status : undefined;
  const message = typeof e.message === 'string' ? e.message : 'no text';
  return new GoogleError(status, redact(`Google answered ${status}${reason !== undefined ? `, ${reason}` : ''}: ${message}`).slice(0, 500), reason);
}

/** Builds the one function that calls Google. */
export function createGoogleCall(options: GoogleCallOptions = {}): GoogleCall {
  const fetchFn = options.fetchFn ?? fetch;
  const redact = options.redact ?? ((t: string) => t);
  return async (req) => {
    const target = googleUrl(withQuery(req.url, req.query));
    const headers: Record<string, string> = { accept: 'application/json' };
    let body: string | Uint8Array<ArrayBuffer> | undefined;
    if (req.token !== undefined) headers.authorization = `Bearer ${req.token}`;
    if (req.json !== undefined) {
      headers['content-type'] = 'application/json; charset=utf-8';
      body = JSON.stringify(req.json);
    } else if (req.form !== undefined) {
      headers['content-type'] = 'application/x-www-form-urlencoded';
      body = new URLSearchParams(req.form).toString();
    } else if (req.raw !== undefined) {
      headers['content-type'] = req.raw.contentType;
      body = new Uint8Array(req.raw.data);
    }
    if (req.answer === 'bytes') headers.accept = '*/*';
    const timeout = AbortSignal.timeout(req.timeoutMs ?? REQUEST_TIMEOUT_MS);
    const signal = req.signal === undefined ? timeout : AbortSignal.any([timeout, req.signal]);
    let res: Response;
    try {
      res = await fetchFn(target, { method: req.method, headers, ...(body !== undefined ? { body } : {}), signal, redirect: 'error' });
    } catch (err) {
      if (req.signal?.aborted === true) throw new GoogleError(0, 'The request to Google was stopped.');
      if (timeout.aborted) throw new GoogleError(0, `Google did not answer within ${Math.round((req.timeoutMs ?? REQUEST_TIMEOUT_MS) / 1000)} seconds.`);
      // The text of a network error never holds a token: the token is in a header.
      throw new GoogleError(0, `Google could not be reached: ${err instanceof Error ? err.message : String(err)}`);
    }
    const max = Math.min(req.maxBytes ?? MAX_ANSWER_BYTES, MAX_ANSWER_BYTES);
    const length = Number(res.headers.get('content-length') ?? '0');
    if (length > max) {
      await res.body?.cancel().catch(() => undefined);
      throw new GoogleError(res.status, 'The answer of Google is too large.', 'tooLarge');
    }
    if (req.answer === 'bytes' && res.ok) {
      const bytes = await readCapped(res, max);
      if (bytes === undefined) throw new GoogleError(res.status, 'The answer of Google is too large.', 'tooLarge');
      return { bytes, contentType: res.headers.get('content-type') ?? 'application/octet-stream' };
    }
    const text = await res.text();
    if (text.length > max) throw new GoogleError(res.status, 'The answer of Google is too large.', 'tooLarge');
    let parsed: unknown = {};
    if (text.trim() !== '') {
      try {
        parsed = JSON.parse(text);
      } catch {
        if (res.ok) throw new GoogleError(res.status, 'The answer of Google is not JSON.');
        parsed = {};
      }
    }
    if (!res.ok) throw errorFrom(res.status, parsed, redact);
    return parsed;
  };
}

/** The body of an answer, or undefined when it has more than `max` bytes. It stops reading there. */
async function readCapped(res: Response, max: number): Promise<Buffer | undefined> {
  if (res.body === null) return Buffer.alloc(0);
  const chunks: Buffer[] = [];
  let total = 0;
  const reader = res.body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > max) {
      await reader.cancel().catch(() => undefined);
      return undefined;
    }
    chunks.push(Buffer.from(value));
  }
  return Buffer.concat(chunks);
}

/** True for an error that a later try may not have, such as a rate limit or a server error. */
export function isPassing(err: unknown): boolean {
  if (!(err instanceof GoogleError)) return false;
  if (err.status === 0 || err.status === 429 || err.status >= 500) return true;
  return err.status === 403 && (err.reason === 'rateLimitExceeded' || err.reason === 'userRateLimitExceeded');
}
