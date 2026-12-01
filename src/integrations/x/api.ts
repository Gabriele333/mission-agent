/**
 * The one function that sends a request to X (§A.7). Every other part of the X integration calls
 * X through it: the sign-in, the token renewal, the revoke, the tool and the triggers. It uses
 * `fetch` and no other package. It calls one host only, `api.x.com`. The sign-in page of X, at
 * `x.com`, is only an address for the browser: no request of the harness goes there.
 *
 * The test variable MISSION_AGENT_X_API sends every request to a fake server on this computer. It
 * accepts only `http://127.0.0.1:<port>`. The fake server gets the host as the first part of the
 * path: `https://api.x.com/2/tweets` becomes `http://127.0.0.1:<port>/api.x.com/2/tweets`. A value
 * of another form is refused, and then no request leaves, so a test never reaches the real service.
 */

export const X_API_VARIABLE = 'MISSION_AGENT_X_API';

/** The only host that the harness calls. */
export const X_API_HOST = 'api.x.com';
/** The host of the sign-in page. Only the browser goes there. */
export const X_BROWSER_HOST = 'x.com';

export const X_AUTH_URL = 'https://x.com/i/oauth2/authorize';
export const X_TOKEN_URL = 'https://api.x.com/2/oauth2/token';
export const X_REVOKE_URL = 'https://api.x.com/2/oauth2/revoke';
export const X_API_BASE = 'https://api.x.com/2';

/** How long one request may take. */
export const X_REQUEST_TIMEOUT_MS = 30_000;
/** The largest answer that the harness reads, in bytes. */
export const X_MAX_ANSWER_BYTES = 8 * 1024 * 1024;

/** The address of the test variable when it is `http://127.0.0.1:<port>`, else undefined. */
export function testXApiUrl(value: string): string | undefined {
  const match = /^http:\/\/127\.0\.0\.1:(\d{1,5})$/.exec(value.trim());
  if (match === null) return undefined;
  const port = Number(match[1]);
  return port >= 1 && port <= 65535 ? `http://127.0.0.1:${port}` : undefined;
}

/** The base of the fake server, or undefined for the real service. Throws for a value of another form. */
export function xTestBase(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const given = env[X_API_VARIABLE];
  if (given === undefined || given === '') return undefined;
  const url = testXApiUrl(given);
  if (url === undefined) throw new XError(0, `${X_API_VARIABLE} must be http://127.0.0.1:<port>. No request was sent.`);
  return url;
}

/** The address that a request of the harness really goes to. Only `https://api.x.com/2/...`. */
export function xApiUrl(url: string, base: string | null | undefined = xTestBase()): string {
  const u = new URL(url);
  if (u.protocol !== 'https:' || u.hostname !== X_API_HOST || !u.pathname.startsWith('/2/')) {
    throw new XError(0, `The address ${u.protocol}//${u.hostname} is not an address of X that the harness calls.`);
  }
  // null is the real service. It is for the tests of this function.
  if (base === undefined || base === null) return u.toString();
  return `${base}/${u.hostname}${u.pathname}${u.search}`;
}

/** The address of the sign-in page for the browser: `https://x.com/i/oauth2/authorize`, or the fake server's page in a test. */
export function xBrowserUrl(url: string, base: string | null | undefined = xTestBase()): string {
  const u = new URL(url);
  if (u.protocol !== 'https:' || u.hostname !== X_BROWSER_HOST || u.pathname !== '/i/oauth2/authorize') {
    throw new XError(0, 'The sign-in address is not the one of X.');
  }
  // null is the real service. It is for the tests of this function.
  if (base === undefined || base === null) return u.toString();
  return `${base}/${u.hostname}${u.pathname}${u.search}`;
}

/** A failed request to X, with a short text in plain words. It never holds a token. */
export class XError extends Error {
  constructor(
    /** The HTTP status, or 0 when no answer came. */
    readonly status: number,
    message: string,
    /** The last part of the `type` of a problem answer, such as `rate-limit-exceeded` or `usage-capped`. */
    readonly problem?: string,
    /** The `error` of an OAuth answer, such as `invalid_grant`. */
    readonly oauthError?: string,
    /** The `detail` of the answer, cut and redacted. */
    readonly detail?: string,
    /** For an answer 429: when X accepts the next request, in ms since 1970, from `x-rate-limit-reset`. */
    readonly resetAt?: number,
  ) {
    super(message);
    this.name = 'XError';
  }
}

export type XQueryValue = string | number | boolean | readonly string[] | undefined;

export interface XRequest {
  method: 'GET' | 'POST' | 'DELETE';
  /** An address of X, such as `https://api.x.com/2/tweets`. */
  url: string;
  /** The access token, sent as `Authorization: Bearer`. */
  token?: string;
  /** The client id and secret of a confidential client, sent as `Authorization: Basic`. */
  basic?: { id: string; secret: string };
  query?: Record<string, XQueryValue>;
  json?: unknown;
  form?: Record<string, string>;
  timeoutMs?: number;
}

/** Sends one request and returns the parsed JSON answer, or an empty object for an empty answer. */
export type XCall = (req: XRequest) => Promise<unknown>;

export type FetchFn = (url: string, init?: RequestInit) => Promise<Response>;

export interface XCallOptions {
  fetchFn?: FetchFn;
  /** Replaces any stored secret value in a text from X before it reaches an error. */
  redact?: (text: string) => string;
  /** The time now, in ms. For the reset time of a rate limit without its header. */
  now?: () => number;
}

/** The address with its query. A list is joined with commas, as X expects for fields. */
export function withXQuery(url: string, query: Record<string, XQueryValue> | undefined): string {
  if (query === undefined) return url;
  const u = new URL(url);
  for (const [k, v] of Object.entries(query)) {
    if (v === undefined) continue;
    u.searchParams.set(k, Array.isArray(v) ? v.join(',') : String(v));
  }
  return u.toString();
}

/** The value of `Authorization: Basic` for a client id and secret (RFC 7617). */
export function basicAuth(id: string, secret: string): string {
  return `Basic ${Buffer.from(`${id}:${secret}`, 'utf8').toString('base64')}`;
}

/** A short text for an error answer of X. */
function errorFrom(status: number, body: unknown, headers: Headers, redact: (t: string) => string, now: number): XError {
  const b = (body !== null && typeof body === 'object' ? body : {}) as Record<string, unknown>;
  const resetHeader = Number(headers.get('x-rate-limit-reset') ?? '');
  const resetAt = status === 429 ? (Number.isFinite(resetHeader) && resetHeader > 0 ? resetHeader * 1000 : now + 15 * 60_000) : undefined;
  // The token address answers {"error": "invalid_grant", "error_description": "..."}.
  if (typeof b.error === 'string') {
    const d = typeof b.error_description === 'string' ? `: ${b.error_description}` : '';
    return new XError(status, redact(`X answered ${status}, ${b.error}${d}`).slice(0, 500), undefined, b.error, undefined, resetAt);
  }
  // The API answers a problem: {"title", "detail", "type"}, sometimes inside "errors".
  const first = Array.isArray(b.errors) && b.errors[0] !== null && typeof b.errors[0] === 'object' ? (b.errors[0] as Record<string, unknown>) : undefined;
  const type = typeof b.type === 'string' ? b.type : typeof first?.type === 'string' ? first.type : '';
  const problem = type === '' ? undefined : type.split('/').pop();
  const detailRaw = typeof b.detail === 'string' ? b.detail : typeof first?.detail === 'string' ? first.detail : typeof first?.message === 'string' ? first.message : typeof b.title === 'string' ? b.title : '';
  const detail = redact(detailRaw).slice(0, 300);
  return new XError(status, redact(`X answered ${status}${problem !== undefined ? `, ${problem}` : ''}${detail !== '' ? `: ${detail}` : ''}`).slice(0, 500), problem, undefined, detail, resetAt);
}

/** Builds the one function that calls X. */
export function createXCall(options: XCallOptions = {}): XCall {
  const fetchFn = options.fetchFn ?? fetch;
  const redact = options.redact ?? ((t: string) => t);
  const now = options.now ?? (() => Date.now());
  return async (req) => {
    const target = xApiUrl(withXQuery(req.url, req.query));
    const headers: Record<string, string> = { accept: 'application/json' };
    let body: string | undefined;
    if (req.token !== undefined) headers.authorization = `Bearer ${req.token}`;
    else if (req.basic !== undefined) headers.authorization = basicAuth(req.basic.id, req.basic.secret);
    if (req.json !== undefined) {
      headers['content-type'] = 'application/json; charset=utf-8';
      body = JSON.stringify(req.json);
    } else if (req.form !== undefined) {
      headers['content-type'] = 'application/x-www-form-urlencoded';
      body = new URLSearchParams(req.form).toString();
    }
    const timeout = AbortSignal.timeout(req.timeoutMs ?? X_REQUEST_TIMEOUT_MS);
    let res: Response;
    try {
      res = await fetchFn(target, { method: req.method, headers, ...(body !== undefined ? { body } : {}), signal: timeout, redirect: 'error' });
    } catch (err) {
      if (timeout.aborted) throw new XError(0, `X did not answer within ${Math.round((req.timeoutMs ?? X_REQUEST_TIMEOUT_MS) / 1000)} seconds.`);
      // The text of a network error never holds a token: the token is in a header.
      throw new XError(0, `X could not be reached: ${err instanceof Error ? err.message : String(err)}`);
    }
    const length = Number(res.headers.get('content-length') ?? '0');
    if (length > X_MAX_ANSWER_BYTES) {
      await res.body?.cancel().catch(() => undefined);
      throw new XError(res.status, 'The answer of X is too large.');
    }
    const text = await res.text();
    if (text.length > X_MAX_ANSWER_BYTES) throw new XError(res.status, 'The answer of X is too large.');
    let parsed: unknown = {};
    if (text.trim() !== '') {
      try {
        parsed = JSON.parse(text);
      } catch {
        if (res.ok) throw new XError(res.status, 'The answer of X is not JSON.');
        parsed = {};
      }
    }
    if (!res.ok) throw errorFrom(res.status, parsed, res.headers, redact, now());
    return parsed;
  };
}
