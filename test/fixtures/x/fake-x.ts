import { createHash, randomBytes } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';

/**
 * A fake X on 127.0.0.1 for the tests (§A.7). It answers the addresses that the harness sends when
 * MISSION_AGENT_X_API points to it: the host is the first part of the path, such as
 * `/api.x.com/2/tweets`. It has the sign-in page (`/x.com/i/oauth2/authorize`), the token address
 * for a public client (client_id in the body) and a confidential client (Basic), the renewal with
 * or without a new refresh token, invalid_grant, the revoke, and every address of the API that the
 * harness uses, with since_id, start_time, the smallest and largest max_results, the answer 429
 * with the x-rate-limit headers, and the error for a duplicate post. Every request is recorded.
 * No test reaches the real service.
 */

export interface FakeXUser {
  id: string;
  username: string;
  name: string;
  description?: string;
  created_at?: string;
  protected?: boolean;
}

export interface FakeXPost {
  id: string;
  text: string;
  author_id: string;
  created_at: string;
  conversation_id?: string;
  in_reply_to_user_id?: string;
  referenced_tweets?: { type: string; id: string }[];
  deleted?: boolean;
}

export interface FakeXRequest {
  method: string;
  host: string;
  path: string;
  query: URLSearchParams;
  body: string;
  auth: string | undefined;
}

export interface FakeXClient {
  /** Set for a confidential client (Web App, Automated App or bot). A public client has none. */
  secret?: string;
}

const FIRST_ID = 1_900_000_000_000_000_000n;

export class FakeX {
  readonly server: Server;
  base = '';
  readonly requests: FakeXRequest[] = [];
  /** The developer apps, by client id. */
  readonly clients = new Map<string, FakeXClient>();
  readonly users = new Map<string, FakeXUser>();
  readonly posts: FakeXPost[] = [];
  readonly likes = new Set<string>();
  readonly reposts = new Set<string>();
  readonly bookmarks = new Set<string>();
  /** The user of the sign-in. */
  me: FakeXUser;
  lastAuthQuery: URLSearchParams | undefined;
  /** The sign-in page answers this error instead of a code, such as `access_denied`. */
  authError: string | undefined;
  /** The scopes that the user grants for the asked ones. */
  grant: (asked: string[]) => string[] = (asked) => asked;
  /** The renewal gives a new refresh token and ends the old one. */
  rotate = true;
  /** Every renewal answers invalid_grant. */
  invalidGrant = false;
  /** The token address answers 503 for a renewal, as a passing failure. */
  renewFails = false;
  /** The revoke answers 503. */
  revokeFails = false;
  /** How long an access token lasts, in seconds. */
  expiresIn = 7200;
  /** Each answer of X waits this long, in ms, so a test can send requests at the same time. */
  delayMs = 0;
  /** Answers 429 with the type usage-capped for every API request. */
  usageCapped = false;
  private readonly codes = new Map<string, { clientId: string; redirectUri: string; challenge: string; scopes: string[]; used: boolean }>();
  private readonly accessTokens = new Map<string, { scopes: string[]; expiresAt: number; user: string }>();
  private readonly refreshTokens = new Map<string, { clientId: string; scopes: string[]; revoked: boolean }>();
  /** Rate limits that are set: a path start and the reset time in seconds since 1970. */
  private readonly limits: { method: string; pathStart: string; resetSec: number; times: number }[] = [];
  private nextId = FIRST_ID;

  constructor(options: { username?: string } = {}) {
    this.me = this.addUser(options.username ?? 'owner_account', 'The Owner');
    this.clients.set('public-client', {});
    this.clients.set('web-client', { secret: 'web-secret-value-1234567890' });
    this.server = createServer((req, res) => {
      void this.handle(req, res).catch((err: unknown) => {
        res.statusCode = 500;
        res.end(JSON.stringify({ title: 'Internal Error', detail: String(err), type: 'about:blank', status: 500 }));
      });
    });
  }

  async start(): Promise<string> {
    await new Promise<void>((resolve) => this.server.listen(0, '127.0.0.1', () => resolve()));
    const a = this.server.address();
    if (a === null || typeof a === 'string') throw new Error('no port');
    this.base = `http://127.0.0.1:${a.port}`;
    return this.base;
  }

  async stop(): Promise<void> {
    this.server.closeAllConnections();
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
  }

  newId(): string {
    this.nextId += 1000n;
    return String(this.nextId);
  }

  addUser(username: string, name = username): FakeXUser {
    const u: FakeXUser = { id: this.newId(), username, name, created_at: '2020-01-01T00:00:00.000Z' };
    this.users.set(u.id, u);
    return u;
  }

  /** A new post by a user, newest of all. */
  addPost(author: FakeXUser, text: string, extra: Partial<FakeXPost> = {}): FakeXPost {
    const id = extra.id ?? this.newId();
    const p: FakeXPost = { id, text, author_id: author.id, created_at: extra.created_at ?? new Date().toISOString(), conversation_id: id, ...extra };
    this.posts.push(p);
    return p;
  }

  /** The requests to the API whose path starts with this text, such as `/2/users/`. */
  calls(pathStart = '', method?: string): FakeXRequest[] {
    return this.requests.filter((r) => r.host === 'api.x.com' && r.path.startsWith(pathStart) && (method === undefined || r.method === method));
  }

  /** The next `times` requests whose path starts with this text answer 429, with the reset time in seconds since 1970. */
  limitNext(pathStart: string, resetSec: number, times = 1, method = 'GET'): void {
    this.limits.push({ method, pathStart, resetSec, times });
  }

  /** Ends every access token now, as if two hours passed. */
  expireAccessTokens(): void {
    for (const t of this.accessTokens.values()) t.expiresAt = 0;
  }

  /** The refresh tokens that X still accepts. */
  liveRefreshTokens(): string[] {
    return [...this.refreshTokens.entries()].filter(([, v]) => !v.revoked).map(([k]) => k);
  }

  /** The address that the sign-in page of X would send the browser back to. */
  async approve(authUrl: string): Promise<string> {
    const res = await fetch(authUrl, { redirect: 'manual' });
    const location = res.headers.get('location');
    if (location === null) throw new Error(`The fake sign-in page answered ${res.status}.`);
    return location;
  }

  private send(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
    const text = JSON.stringify(body);
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': String(Buffer.byteLength(text)), ...headers });
    res.end(text);
  }

  private problem(res: ServerResponse, status: number, title: string, detail: string, type = 'about:blank', headers: Record<string, string> = {}): void {
    this.send(res, status, { title, detail, type, status }, headers);
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const parts = url.pathname.split('/').filter((p) => p !== '');
    const host = parts[0] ?? '';
    const path = `/${parts.slice(1).join('/')}`;
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const body = Buffer.concat(chunks).toString('utf8');
    const r: FakeXRequest = { method: req.method ?? 'GET', host, path, query: url.searchParams, body, auth: req.headers.authorization };
    this.requests.push(r);
    if (this.delayMs > 0) await new Promise((resolve) => setTimeout(resolve, this.delayMs));
    if (host === 'x.com' && path === '/i/oauth2/authorize') return this.authorize(r, res);
    if (host !== 'api.x.com') return this.send(res, 404, { title: 'Not Found', detail: `unknown host ${host}` });
    if (path === '/2/oauth2/token') return this.token(r, res);
    if (path === '/2/oauth2/revoke') return this.revoke(r, res);
    return this.api(r, res);
  }

  // ------------------------------------------------------------ sign-in

  private authorize(r: FakeXRequest, res: ServerResponse): void {
    this.lastAuthQuery = r.query;
    const redirect = new URL(r.query.get('redirect_uri') ?? '');
    redirect.searchParams.set('state', r.query.get('state') ?? '');
    if (this.authError !== undefined) {
      redirect.searchParams.set('error', this.authError);
    } else {
      const code = `code-${randomBytes(8).toString('hex')}`;
      const asked = (r.query.get('scope') ?? '').split(' ').filter((x) => x !== '');
      this.codes.set(code, { clientId: r.query.get('client_id') ?? '', redirectUri: r.query.get('redirect_uri') ?? '', challenge: r.query.get('code_challenge') ?? '', scopes: this.grant(asked), used: false });
      redirect.searchParams.set('code', code);
    }
    res.writeHead(302, { location: redirect.toString() });
    res.end();
  }

  /** The client of a request to the token or revoke address, as X checks it. */
  private clientOf(r: FakeXRequest, form: URLSearchParams): { id: string } | { error: string } {
    const basic = /^Basic (.+)$/.exec(r.auth ?? '');
    if (basic !== null) {
      const [id = '', secret = ''] = Buffer.from(basic[1] ?? '', 'base64').toString('utf8').split(':');
      const c = this.clients.get(id);
      if (c === undefined || c.secret === undefined || c.secret !== secret) return { error: 'invalid_client' };
      return { id };
    }
    const id = form.get('client_id') ?? '';
    const c = this.clients.get(id);
    if (c === undefined) return { error: 'invalid_client' };
    // A confidential client must send its secret.
    if (c.secret !== undefined) return { error: 'unauthorized_client' };
    return { id };
  }

  private newTokens(clientId: string, scopes: string[]): { access: string; refresh?: string } {
    const access = `fake-x-access-${randomBytes(12).toString('hex')}`;
    this.accessTokens.set(access, { scopes, expiresAt: Date.now() + this.expiresIn * 1000, user: this.me.id });
    if (!scopes.includes('offline.access')) return { access };
    const refresh = `fake-x-refresh-${randomBytes(12).toString('hex')}`;
    this.refreshTokens.set(refresh, { clientId, scopes, revoked: false });
    return { access, refresh };
  }

  private token(r: FakeXRequest, res: ServerResponse): void {
    if (r.method !== 'POST') return this.send(res, 405, {});
    const form = new URLSearchParams(r.body);
    const client = this.clientOf(r, form);
    if ('error' in client) return this.send(res, 401, { error: client.error, error_description: 'Missing valid authorization header' });
    const grant = form.get('grant_type');
    if (grant === 'authorization_code') {
      const c = this.codes.get(form.get('code') ?? '');
      if (c === undefined || c.used) return this.send(res, 400, { error: 'invalid_request', error_description: 'Value passed for the authorization code was invalid.' });
      c.used = true;
      if (c.clientId !== client.id) return this.send(res, 400, { error: 'invalid_request', error_description: 'The client does not match.' });
      if (c.redirectUri !== form.get('redirect_uri')) return this.send(res, 400, { error: 'invalid_request', error_description: 'Value passed for the redirect uri did not match the uri of the authorization code.' });
      const challenge = createHash('sha256').update(form.get('code_verifier') ?? '').digest('base64url');
      if (challenge !== c.challenge) return this.send(res, 400, { error: 'invalid_request', error_description: 'Value passed for the code verifier did not match the code challenge.' });
      const t = this.newTokens(c.clientId, c.scopes);
      return this.send(res, 200, { token_type: 'bearer', expires_in: this.expiresIn, access_token: t.access, scope: c.scopes.join(' '), ...(t.refresh !== undefined ? { refresh_token: t.refresh } : {}) });
    }
    if (grant === 'refresh_token') {
      if (this.renewFails) return this.send(res, 503, { title: 'Service Unavailable', detail: 'Try again later.', type: 'about:blank', status: 503 });
      const old = form.get('refresh_token') ?? '';
      const rt = this.refreshTokens.get(old);
      if (this.invalidGrant || rt === undefined || rt.revoked || rt.clientId !== client.id) return this.send(res, 400, { error: 'invalid_grant', error_description: 'Value passed for the token was invalid.' });
      const access = `fake-x-access-${randomBytes(12).toString('hex')}`;
      this.accessTokens.set(access, { scopes: rt.scopes, expiresAt: Date.now() + this.expiresIn * 1000, user: this.me.id });
      let refresh: string | undefined;
      if (this.rotate) {
        rt.revoked = true;
        refresh = `fake-x-refresh-${randomBytes(12).toString('hex')}`;
        this.refreshTokens.set(refresh, { clientId: rt.clientId, scopes: rt.scopes, revoked: false });
      }
      return this.send(res, 200, { token_type: 'bearer', expires_in: this.expiresIn, access_token: access, scope: rt.scopes.join(' '), ...(refresh !== undefined ? { refresh_token: refresh } : {}) });
    }
    this.send(res, 400, { error: 'unsupported_grant_type', error_description: 'Grant type not supported.' });
  }

  private revoke(r: FakeXRequest, res: ServerResponse): void {
    if (r.method !== 'POST') return this.send(res, 405, {});
    const form = new URLSearchParams(r.body);
    const client = this.clientOf(r, form);
    if ('error' in client) return this.send(res, 401, { error: client.error, error_description: 'Missing valid authorization header' });
    if (this.revokeFails) return this.send(res, 503, { title: 'Service Unavailable', detail: 'Try again later.', type: 'about:blank', status: 503 });
    const t = form.get('token') ?? '';
    const rt = this.refreshTokens.get(t);
    if (rt !== undefined) rt.revoked = true;
    this.accessTokens.delete(t);
    this.send(res, 200, { revoked: true });
  }

  // ------------------------------------------------------------ the API

  private postJson(p: FakeXPost, fields: string[]): Record<string, unknown> {
    const out: Record<string, unknown> = { id: p.id, text: p.text, edit_history_tweet_ids: [p.id] };
    for (const f of fields) {
      if (f === 'public_metrics') out.public_metrics = { like_count: this.likes.has(p.id) ? 1 : 0, retweet_count: 0, reply_count: 0, quote_count: 0 };
      else if (f in p && f !== 'deleted') out[f] = p[f as keyof FakeXPost];
    }
    return out;
  }

  private userJson(u: FakeXUser, fields: string[]): Record<string, unknown> {
    const out: Record<string, unknown> = { id: u.id, name: u.name, username: u.username };
    for (const f of fields) {
      if (f === 'public_metrics') out.public_metrics = { followers_count: 10, following_count: 5, tweet_count: this.posts.filter((p) => p.author_id === u.id).length };
      else if (f in u) out[f] = u[f as keyof FakeXUser];
    }
    return out;
  }

  /** The includes of an answer, for the expansions that the request asked for. */
  private includes(posts: FakeXPost[], q: URLSearchParams): Record<string, unknown> | undefined {
    const expansions = (q.get('expansions') ?? '').split(',').filter((x) => x !== '');
    const userFields = (q.get('user.fields') ?? '').split(',').filter((x) => x !== '');
    const postFields = (q.get('tweet.fields') ?? '').split(',').filter((x) => x !== '');
    const users = new Map<string, FakeXUser>();
    const referenced = new Map<string, FakeXPost>();
    if (expansions.includes('referenced_tweets.id')) {
      for (const p of posts) for (const ref of p.referenced_tweets ?? []) {
        const found = this.posts.find((x) => x.id === ref.id && x.deleted !== true);
        if (found !== undefined) referenced.set(found.id, found);
      }
    }
    if (expansions.includes('author_id')) for (const p of posts) { const u = this.users.get(p.author_id); if (u !== undefined) users.set(u.id, u); }
    if (expansions.includes('referenced_tweets.id.author_id')) for (const p of referenced.values()) { const u = this.users.get(p.author_id); if (u !== undefined) users.set(u.id, u); }
    if (users.size === 0 && referenced.size === 0) return undefined;
    return {
      ...(users.size > 0 ? { users: [...users.values()].map((u) => this.userJson(u, userFields)) } : {}),
      ...(referenced.size > 0 ? { tweets: [...referenced.values()].map((p) => this.postJson(p, postFields)) } : {}),
    };
  }

  /** A page of posts, newest first, with since_id, start_time and max_results as X applies them. */
  private list(res: ServerResponse, q: URLSearchParams, all: FakeXPost[], min: number, max: number): void {
    const n = Number(q.get('max_results') ?? String(Math.max(min, 10)));
    if (!Number.isInteger(n) || n < min || n > max) {
      return this.send(res, 400, { errors: [{ parameters: { max_results: [String(q.get('max_results'))] }, message: `The \`max_results\` query parameter value [${q.get('max_results')}] is not between ${min} and ${max}` }], title: 'Invalid Request', detail: 'One or more parameters to your request was invalid.', type: 'https://api.twitter.com/2/problems/invalid-request' });
    }
    const since = q.get('since_id');
    const start = q.get('start_time');
    let posts = all.filter((p) => p.deleted !== true).sort((a, b) => (BigInt(b.id) > BigInt(a.id) ? 1 : -1));
    if (since !== null) posts = posts.filter((p) => BigInt(p.id) > BigInt(since));
    if (start !== null) posts = posts.filter((p) => Date.parse(p.created_at) >= Date.parse(start));
    const page = posts.slice(0, n);
    const fields = (q.get('tweet.fields') ?? '').split(',').filter((x) => x !== '');
    const inc = this.includes(page, q);
    const meta: Record<string, unknown> = { result_count: page.length };
    if (page.length > 0) {
      meta.newest_id = page[0]?.id;
      meta.oldest_id = page[page.length - 1]?.id;
    }
    if (posts.length > n) meta.next_token = `next-${page[page.length - 1]?.id ?? ''}`;
    this.send(res, 200, { ...(page.length > 0 ? { data: page.map((p) => this.postJson(p, fields)) } : {}), ...(inc !== undefined ? { includes: inc } : {}), meta });
  }

  private matches(p: FakeXPost, query: string): boolean {
    // Enough of the search syntax for the tests: from:name, @name, -is:retweet and plain words.
    for (const term of query.split(/\s+/).filter((t) => t !== '')) {
      if (term === '-is:retweet' || term === '-is:reply' || term.startsWith('lang:')) continue;
      const author = this.users.get(p.author_id)?.username.toLowerCase() ?? '';
      if (term.startsWith('from:')) {
        if (author !== term.slice(5).toLowerCase()) return false;
      } else if (!p.text.toLowerCase().includes(term.toLowerCase())) return false;
    }
    return true;
  }

  private api(r: FakeXRequest, res: ServerResponse): void {
    const bearer = /^Bearer (.+)$/.exec(r.auth ?? '');
    const t = bearer === null ? undefined : this.accessTokens.get(bearer[1] ?? '');
    if (t === undefined || t.expiresAt < Date.now()) return this.problem(res, 401, 'Unauthorized', 'Unauthorized', 'about:blank');
    const limit = this.limits.find((l) => l.method === r.method && r.path.startsWith(l.pathStart) && l.times > 0);
    if (limit !== undefined) {
      limit.times--;
      return this.problem(res, 429, 'Too Many Requests', 'Too Many Requests', 'about:blank', { 'x-rate-limit-limit': '300', 'x-rate-limit-remaining': '0', 'x-rate-limit-reset': String(limit.resetSec) });
    }
    if (this.usageCapped) return this.problem(res, 429, 'UsageCapExceeded', 'Usage cap exceeded: Monthly product cap', 'https://api.twitter.com/2/problems/usage-capped');
    const needs = (scope: string) => {
      if (t.scopes.includes(scope)) return false;
      this.problem(res, 403, 'Forbidden', `You are not permitted to perform this action. Missing scope ${scope}.`, 'https://api.twitter.com/2/problems/oauth2-insufficient-scope');
      return true;
    };
    const q = r.query;
    const json = (() => {
      try {
        return JSON.parse(r.body || '{}') as Record<string, unknown>;
      } catch {
        return {};
      }
    })();
    const p = r.path;
    let m: RegExpExecArray | null;
    const userFields = (q.get('user.fields') ?? '').split(',').filter((x) => x !== '');
    const notFound = (what: string, id: string) =>
      this.send(res, 200, { errors: [{ value: id, detail: `Could not find ${what} with id: [${id}].`, title: 'Not Found Error', resource_type: what, parameter: 'id', resource_id: id, type: 'https://api.twitter.com/2/problems/resource-not-found' }] });

    if (r.method === 'GET' && p === '/2/users/me') {
      if (needs('users.read')) return;
      return this.send(res, 200, { data: this.userJson(this.me, userFields) });
    }
    if (r.method === 'GET' && (m = /^\/2\/users\/by\/username\/([A-Za-z0-9_]{1,15})$/.exec(p)) !== null) {
      if (needs('users.read')) return;
      const u = [...this.users.values()].find((x) => x.username.toLowerCase() === (m?.[1] ?? '').toLowerCase());
      if (u === undefined) return this.send(res, 200, { errors: [{ value: m[1], detail: `Could not find user with username: [${m[1]}].`, title: 'Not Found Error', resource_type: 'user', parameter: 'username', type: 'https://api.twitter.com/2/problems/resource-not-found' }] });
      return this.send(res, 200, { data: this.userJson(u, userFields) });
    }
    if (r.method === 'GET' && p === '/2/tweets/search/recent') {
      if (needs('tweet.read')) return;
      const query = q.get('query') ?? '';
      if (query === '' || query.length > 512) return this.problem(res, 400, 'Invalid Request', 'The query is empty or too long.', 'https://api.twitter.com/2/problems/invalid-request');
      return this.list(res, q, this.posts.filter((x) => this.matches(x, query)), 10, 100);
    }
    if (r.method === 'GET' && (m = /^\/2\/tweets\/(\d+)$/.exec(p)) !== null) {
      if (needs('tweet.read')) return;
      const post = this.posts.find((x) => x.id === m?.[1] && x.deleted !== true);
      if (post === undefined) return notFound('tweet', m[1] ?? '');
      const fields = (q.get('tweet.fields') ?? '').split(',').filter((x) => x !== '');
      const inc = this.includes([post], q);
      return this.send(res, 200, { data: this.postJson(post, fields), ...(inc !== undefined ? { includes: inc } : {}) });
    }
    if (r.method === 'GET' && (m = /^\/2\/users\/(\d+)\/(mentions|tweets|timelines\/reverse_chronological|bookmarks)$/.exec(p)) !== null) {
      if (needs('tweet.read')) return;
      const u = this.users.get(m[1] ?? '');
      if (u === undefined) return notFound('user', m[1] ?? '');
      const kind = m[2];
      if (kind === 'mentions') return this.list(res, q, this.posts.filter((x) => x.author_id !== u.id && x.text.toLowerCase().includes(`@${u.username.toLowerCase()}`)), 5, 100);
      if (kind === 'tweets') {
        const exclude = (q.get('exclude') ?? '').split(',');
        return this.list(res, q, this.posts.filter((x) => x.author_id === u.id && !(exclude.includes('replies') && (x.referenced_tweets ?? []).some((rf) => rf.type === 'replied_to'))), 5, 100);
      }
      if (u.id !== t.user) return this.problem(res, 403, 'Forbidden', 'You can only read the timeline and bookmarks of the user of the token.');
      if (kind === 'bookmarks') {
        if (needs('bookmark.read')) return;
        return this.list(res, q, this.posts.filter((x) => this.bookmarks.has(x.id)), 1, 100);
      }
      return this.list(res, q, this.posts, 1, 100);
    }
    if (r.method === 'POST' && p === '/2/tweets') {
      if (needs('tweet.write')) return;
      const text = typeof json.text === 'string' ? json.text : '';
      if ('quote_tweet_id' in json) return this.problem(res, 403, 'Forbidden', 'Quote posts are not available to this app.');
      if (text === '') return this.problem(res, 400, 'Invalid Request', 'The text is empty.', 'https://api.twitter.com/2/problems/invalid-request');
      if (this.posts.some((x) => x.author_id === this.me.id && x.deleted !== true && x.text === text)) {
        return this.send(res, 403, { detail: 'You are not allowed to create a Tweet with duplicate content.', type: 'about:blank', title: 'Forbidden', status: 403 });
      }
      const reply = json.reply as { in_reply_to_tweet_id?: string } | undefined;
      if (reply?.in_reply_to_tweet_id !== undefined && !this.posts.some((x) => x.id === reply.in_reply_to_tweet_id && x.deleted !== true)) {
        return this.problem(res, 403, 'Forbidden', 'You attempted to reply to a Tweet that is deleted or not visible to you.');
      }
      const post = this.addPost(this.me, text, reply?.in_reply_to_tweet_id !== undefined ? { referenced_tweets: [{ type: 'replied_to', id: reply.in_reply_to_tweet_id }] } : {});
      return this.send(res, 201, { data: { id: post.id, text: post.text, edit_history_tweet_ids: [post.id] } });
    }
    if (r.method === 'DELETE' && (m = /^\/2\/tweets\/(\d+)$/.exec(p)) !== null) {
      if (needs('tweet.write')) return;
      const post = this.posts.find((x) => x.id === m?.[1] && x.deleted !== true);
      if (post === undefined) return this.problem(res, 404, 'Not Found Error', 'Could not find the post.', 'https://api.twitter.com/2/problems/resource-not-found');
      if (post.author_id !== t.user) return this.problem(res, 403, 'Forbidden', 'You are not authorized to delete this Tweet.');
      post.deleted = true;
      return this.send(res, 200, { data: { deleted: true } });
    }
    if ((m = /^\/2\/users\/(\d+)\/(likes|retweets|bookmarks)(?:\/(\d+))?$/.exec(p)) !== null && (r.method === 'POST' || r.method === 'DELETE')) {
      const [, uid, what, target] = m;
      const scope = what === 'likes' ? 'like.write' : what === 'bookmarks' ? 'bookmark.write' : 'tweet.write';
      if (needs(scope)) return;
      if (uid !== t.user) return this.problem(res, 403, 'Forbidden', 'You can only act for the user of the token.');
      const set = what === 'likes' ? this.likes : what === 'retweets' ? this.reposts : this.bookmarks;
      const word = what === 'likes' ? 'liked' : what === 'retweets' ? 'retweeted' : 'bookmarked';
      if (r.method === 'POST') {
        const id = typeof json.tweet_id === 'string' ? json.tweet_id : '';
        if (!this.posts.some((x) => x.id === id && x.deleted !== true)) return this.problem(res, 404, 'Not Found Error', `Could not find the post with id: [${id}].`, 'https://api.twitter.com/2/problems/resource-not-found');
        set.add(id);
        return this.send(res, 200, { data: { [word]: true } });
      }
      set.delete(target ?? '');
      return this.send(res, 200, { data: { [word]: false } });
    }
    this.problem(res, 404, 'Not Found', `No address ${r.method} ${p} in the fake X.`);
  }
}
