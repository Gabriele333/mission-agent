import { createHash, randomBytes } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';

/**
 * A fake Google on 127.0.0.1 for the tests (§A.6). It answers the addresses that the harness sends
 * when MISSION_AGENT_GOOGLE_API points to it: the host is the first part of the path. It has a
 * sign-in page, the token endpoint with renewal and invalid_grant, the revoke, Gmail (profile,
 * messages, threads, labels, history, drafts, send, modify, trash, attachments, watch) and Pub/Sub
 * (topics, subscriptions, IAM policy, pull and acknowledge). No test reaches the real service.
 */

export interface FakeAttachment {
  filename: string;
  mimeType: string;
  content: Buffer;
}

export interface FakeMail {
  id: string;
  threadId: string;
  labelIds: string[];
  from: string;
  to: string;
  cc?: string;
  subject: string;
  date: string;
  messageId: string;
  references?: string;
  snippet: string;
  text?: string;
  html?: string;
  attachments: (FakeAttachment & { partId: string; attachmentId: string })[];
  historyId: number;
  /** The raw message, for a mail that the harness sent or saved as a draft. */
  raw?: string;
}

export interface RecordedRequest {
  method: string;
  host: string;
  path: string;
  query: URLSearchParams;
  body: string;
  auth: string | undefined;
}

export interface FakeGoogleOptions {
  /** The scopes that the sign-in grants. Default: every scope asked. */
  grant?: (asked: string[]) => string[];
  address?: string;
}

const LABELS = [
  { id: 'INBOX', name: 'INBOX', type: 'system' },
  { id: 'UNREAD', name: 'UNREAD', type: 'system' },
  { id: 'SENT', name: 'SENT', type: 'system' },
  { id: 'TRASH', name: 'TRASH', type: 'system' },
  { id: 'DRAFT', name: 'DRAFT', type: 'system' },
  { id: 'STARRED', name: 'STARRED', type: 'system' },
  { id: 'Label_1', name: 'Invoices', type: 'user' },
];

export class FakeGoogle {
  server: Server;
  base = '';
  address: string;
  requests: RecordedRequest[] = [];
  mails = new Map<string, FakeMail>();
  drafts: { id: string; message: FakeMail }[] = [];
  historyId = 1000;
  /** History before this id is gone: a start before it answers 404. */
  minHistoryId = 0;
  history: { id: number; messageId: string; labelIds: string[] }[] = [];
  /** Codes issued by the sign-in page, with their PKCE challenge. */
  codes = new Map<string, { clientId: string; redirectUri: string; challenge: string; scopes: string[]; used: boolean }>();
  /** Refresh tokens issued, and whether they were revoked. */
  refreshTokens = new Map<string, { clientId: string; scopes: string[]; revoked: boolean }>();
  accessTokens = new Map<string, { scopes: string[]; expiresAt: number }>();
  /** The last query of the sign-in page. */
  lastAuthQuery: URLSearchParams | undefined;
  /** Switches. */
  invalidGrant = false;
  revokeFails = false;
  pubsubRefuses = false;
  watchFails = false;
  /** Answers every Gmail request with this status, such as 429. */
  gmailStatus: number | undefined;
  /** The sign-in page answers with this error instead of a code, such as access_denied. */
  authError: string | undefined;
  /** The token exchange answers with no refresh token. */
  noRefreshToken = false;
  expiresIn = 3600;
  grant: (asked: string[]) => string[];
  topics = new Map<string, { policy: { bindings: { role: string; members: string[] }[]; etag: string } }>();
  subscriptions = new Map<string, { topic: string; queue: { ackId: string; data: string }[]; acked: string[] }>();
  watch: { topicName: string; labelIds: string[]; at: number } | undefined;
  watchCalls = 0;
  /** How long a pull waits for a message before it answers with none, in ms. */
  pullWaitMs = 200;
  private waiters: (() => void)[] = [];
  private next = 1;

  constructor(options: FakeGoogleOptions = {}) {
    this.address = options.address ?? 'owner@example.com';
    this.grant = options.grant ?? ((asked) => asked);
    this.server = createServer((req, res) => {
      void this.handle(req, res).catch((err: unknown) => {
        res.statusCode = 500;
        res.end(JSON.stringify({ error: { code: 500, message: String(err) } }));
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
    for (const w of this.waiters.splice(0)) w();
    this.server.closeAllConnections();
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
  }

  id(prefix: string): string {
    return `${prefix}${this.next++}`;
  }

  /** Requests to one host and path start. */
  calls(host: string, pathStart = ''): RecordedRequest[] {
    return this.requests.filter((r) => r.host === host && r.path.startsWith(pathStart));
  }

  /** A new mail arrives. It is added to the history, and to Pub/Sub when watch is on. */
  receive(m: Partial<FakeMail> & { from: string; subject: string }, atts: FakeAttachment[] = []): FakeMail {
    const id = m.id ?? this.id('m');
    this.historyId++;
    const mail: FakeMail = {
      id,
      threadId: m.threadId ?? this.id('t'),
      labelIds: m.labelIds ?? ['INBOX', 'UNREAD'],
      from: m.from,
      to: m.to ?? this.address,
      ...(m.cc !== undefined ? { cc: m.cc } : {}),
      subject: m.subject,
      date: m.date ?? 'Mon, 30 Nov 2026 09:00:00 +0000',
      messageId: m.messageId ?? `<${id}@mail.example.com>`,
      ...(m.references !== undefined ? { references: m.references } : {}),
      snippet: m.snippet ?? (m.text ?? '').slice(0, 100),
      ...(m.text !== undefined ? { text: m.text } : {}),
      ...(m.html !== undefined ? { html: m.html } : {}),
      attachments: atts.map((a, i) => ({ ...a, partId: String(i + (m.html !== undefined ? 2 : 1)), attachmentId: this.id('att') })),
      historyId: this.historyId,
    };
    this.mails.set(id, mail);
    this.history.push({ id: this.historyId, messageId: id, labelIds: mail.labelIds });
    if (this.watch !== undefined) this.publish(this.watch.topicName, { emailAddress: this.address, historyId: this.historyId });
    return mail;
  }

  publish(topic: string, payload: unknown): void {
    for (const s of this.subscriptions.values()) {
      if (s.topic !== topic) continue;
      s.queue.push({ ackId: this.id('ack'), data: Buffer.from(JSON.stringify(payload)).toString('base64') });
    }
    for (const w of this.waiters.splice(0)) w();
  }

  /** Ends every access token now, as if an hour passed. */
  expireAccessTokens(): void {
    for (const t of this.accessTokens.values()) t.expiresAt = 0;
  }

  private send(res: ServerResponse, status: number, body: unknown): void {
    const text = JSON.stringify(body);
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(text) });
    res.end(text);
  }

  private apiError(res: ServerResponse, code: number, message: string, reason: string, status = 'FAILED_PRECONDITION'): void {
    this.send(res, code, { error: { code, message, errors: [{ reason, message }], status } });
  }

  private tokenOf(req: RecordedRequest): { scopes: string[] } | undefined {
    const m = /^Bearer (.+)$/.exec(req.auth ?? '');
    const t = m === null ? undefined : this.accessTokens.get(m[1] ?? '');
    if (t === undefined || t.expiresAt < Date.now()) return undefined;
    return t;
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const parts = url.pathname.split('/').filter((p) => p !== '');
    const host = parts[0] ?? '';
    const path = `/${parts.slice(1).join('/')}`;
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const body = Buffer.concat(chunks).toString('utf8');
    const r: RecordedRequest = { method: req.method ?? 'GET', host, path, query: url.searchParams, body, auth: req.headers.authorization };
    this.requests.push(r);
    if (host === 'accounts.google.com') return this.auth(r, res);
    if (host === 'oauth2.googleapis.com') return this.oauth(r, res);
    if (host === 'gmail.googleapis.com') return this.gmail(r, res);
    if (host === 'pubsub.googleapis.com') return this.pubsub(r, res);
    this.send(res, 404, { error: { code: 404, message: `unknown host ${host}` } });
  }

  // ------------------------------------------------------------ sign-in

  private auth(r: RecordedRequest, res: ServerResponse): void {
    if (r.path !== '/o/oauth2/v2/auth') return this.send(res, 404, {});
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
      redirect.searchParams.set('scope', asked.join(' '));
    }
    res.writeHead(302, { location: redirect.toString() });
    res.end();
  }

  /** The address that the sign-in page of Google would send the browser back to. */
  async approve(authUrl: string): Promise<string> {
    const res = await fetch(authUrl, { redirect: 'manual' });
    const location = res.headers.get('location');
    if (location === null) throw new Error(`The fake sign-in page answered ${res.status}.`);
    return location;
  }

  private oauth(r: RecordedRequest, res: ServerResponse): void {
    const form = new URLSearchParams(r.body);
    if (r.method === 'POST' && r.path === '/revoke') {
      if (this.revokeFails) return this.send(res, 503, { error: 'temporarily_unavailable', error_description: 'Try again later.' });
      const t = form.get('token') ?? '';
      const rt = this.refreshTokens.get(t);
      if (rt !== undefined) rt.revoked = true;
      else if (this.accessTokens.has(t)) this.accessTokens.delete(t);
      else return this.send(res, 400, { error: 'invalid_token', error_description: 'Token expired or revoked' });
      return this.send(res, 200, {});
    }
    if (r.method !== 'POST' || r.path !== '/token') return this.send(res, 404, {});
    const grant = form.get('grant_type');
    if (grant === 'authorization_code') {
      const c = this.codes.get(form.get('code') ?? '');
      if (c === undefined || c.used) return this.send(res, 400, { error: 'invalid_grant', error_description: 'Malformed auth code.' });
      c.used = true;
      if (c.clientId !== form.get('client_id')) return this.send(res, 401, { error: 'invalid_client', error_description: 'The OAuth client was not found.' });
      if (c.redirectUri !== form.get('redirect_uri')) return this.send(res, 400, { error: 'redirect_uri_mismatch', error_description: 'Bad Request' });
      const challenge = createHash('sha256').update(form.get('code_verifier') ?? '').digest('base64url');
      if (challenge !== c.challenge) return this.send(res, 400, { error: 'invalid_grant', error_description: 'Missing code verifier.' });
      const access = `ya29.fake-${randomBytes(12).toString('hex')}`;
      const refresh = `1//fake-refresh-${randomBytes(12).toString('hex')}`;
      this.accessTokens.set(access, { scopes: c.scopes, expiresAt: Date.now() + this.expiresIn * 1000 });
      this.refreshTokens.set(refresh, { clientId: c.clientId, scopes: c.scopes, revoked: false });
      return this.send(res, 200, { access_token: access, expires_in: this.expiresIn, ...(this.noRefreshToken ? {} : { refresh_token: refresh }), scope: c.scopes.join(' '), token_type: 'Bearer' });
    }
    if (grant === 'refresh_token') {
      const rt = this.refreshTokens.get(form.get('refresh_token') ?? '');
      if (this.invalidGrant || rt === undefined || rt.revoked) return this.send(res, 400, { error: 'invalid_grant', error_description: 'Token has been expired or revoked.' });
      const access = `ya29.fake-${randomBytes(12).toString('hex')}`;
      this.accessTokens.set(access, { scopes: rt.scopes, expiresAt: Date.now() + this.expiresIn * 1000 });
      return this.send(res, 200, { access_token: access, expires_in: this.expiresIn, scope: rt.scopes.join(' '), token_type: 'Bearer' });
    }
    this.send(res, 400, { error: 'unsupported_grant_type' });
  }

  // ------------------------------------------------------------ Gmail

  private headersOf(m: FakeMail): { name: string; value: string }[] {
    return [
      { name: 'From', value: m.from },
      { name: 'To', value: m.to },
      ...(m.cc !== undefined ? [{ name: 'Cc', value: m.cc }] : []),
      { name: 'Subject', value: m.subject },
      { name: 'Date', value: m.date },
      { name: 'Message-ID', value: m.messageId },
      ...(m.references !== undefined ? [{ name: 'References', value: m.references }] : []),
    ];
  }

  private messageJson(m: FakeMail, format: string, wanted: string[]): unknown {
    const base = { id: m.id, threadId: m.threadId, labelIds: m.labelIds, snippet: m.snippet, historyId: String(m.historyId), internalDate: '1796029200000' };
    if (format === 'minimal') return base;
    if (format === 'metadata') {
      const headers = this.headersOf(m).filter((h) => wanted.length === 0 || wanted.some((w) => w.toLowerCase() === h.name.toLowerCase()));
      return { ...base, payload: { mimeType: 'multipart/mixed', headers } };
    }
    const parts: unknown[] = [];
    if (m.text !== undefined) parts.push({ partId: '0', mimeType: 'text/plain', filename: '', headers: [], body: { size: m.text.length, data: Buffer.from(m.text).toString('base64url') } });
    if (m.html !== undefined) parts.push({ partId: '1', mimeType: 'text/html', filename: '', headers: [], body: { size: m.html.length, data: Buffer.from(m.html).toString('base64url') } });
    for (const a of m.attachments) parts.push({ partId: a.partId, mimeType: a.mimeType, filename: a.filename, headers: [], body: { size: a.content.length, attachmentId: a.attachmentId } });
    return { ...base, payload: { partId: '', mimeType: 'multipart/mixed', filename: '', headers: this.headersOf(m), body: { size: 0 }, parts } };
  }

  /** Reads a raw message that the harness sent, enough for the tests: headers and the text part. */
  static parseRaw(raw: string): { headers: Record<string, string>; text: string; mime: string } {
    const mime = Buffer.from(raw, 'base64url').toString('utf8');
    const [head = ''] = mime.split('\r\n\r\n');
    const headers: Record<string, string> = {};
    for (const line of head.replace(/\r\n /g, ' ').split('\r\n')) {
      const i = line.indexOf(':');
      if (i > 0) headers[line.slice(0, i).toLowerCase()] = line.slice(i + 1).trim();
    }
    const textMatch = /Content-Type: text\/plain; charset="UTF-8"\r\nContent-Transfer-Encoding: base64\r\n\r\n([A-Za-z0-9+/=\r\n]+)/.exec(mime);
    const text = textMatch === null ? '' : Buffer.from((textMatch[1] ?? '').replace(/\r\n/g, ''), 'base64').toString('utf8');
    return { headers, text, mime };
  }

  private gmail(r: RecordedRequest, res: ServerResponse): void {
    const token = this.tokenOf(r);
    if (token === undefined) return this.apiError(res, 401, 'Request had invalid authentication credentials.', 'authError', 'UNAUTHENTICATED');
    if (this.gmailStatus !== undefined) {
      if (this.gmailStatus === 429) return this.apiError(res, 429, 'Too many concurrent requests for user.', 'rateLimitExceeded', 'RESOURCE_EXHAUSTED');
      return this.apiError(res, this.gmailStatus, 'Something failed.', 'backendError', 'UNAVAILABLE');
    }
    const canRead = token.scopes.some((s) => s.endsWith('gmail.readonly') || s.endsWith('gmail.modify'));
    const canChange = token.scopes.some((s) => s.endsWith('gmail.modify'));
    if (!canRead) return this.apiError(res, 403, 'Request had insufficient authentication scopes.', 'insufficientPermissions', 'PERMISSION_DENIED');
    const p = r.path.replace(/^\/gmail\/v1\/users\/me/, '');
    const json = () => (r.body === '' ? {} : (JSON.parse(r.body) as Record<string, unknown>));
    const change = () => {
      if (!canChange) {
        this.apiError(res, 403, 'Request had insufficient authentication scopes.', 'insufficientPermissions', 'PERMISSION_DENIED');
        return false;
      }
      return true;
    };
    let m: RegExpExecArray | null;
    if (r.method === 'GET' && p === '/profile') return this.send(res, 200, { emailAddress: this.address, messagesTotal: this.mails.size, threadsTotal: this.mails.size, historyId: String(this.historyId) });
    if (r.method === 'GET' && p === '/labels') return this.send(res, 200, { labels: LABELS });
    if (r.method === 'GET' && p === '/messages') {
      const q = (r.query.get('q') ?? '').toLowerCase();
      const max = Number(r.query.get('maxResults') ?? '100');
      const found = [...this.mails.values()]
        .filter((x) => !x.labelIds.includes('TRASH') && (q === '' || `${x.from} ${x.subject} ${x.snippet}`.toLowerCase().includes(q.replace(/^from:/, ''))))
        .reverse();
      return this.send(res, 200, { messages: found.slice(0, max).map((x) => ({ id: x.id, threadId: x.threadId })), resultSizeEstimate: found.length });
    }
    if (r.method === 'GET' && (m = /^\/messages\/([^/]+)$/.exec(p)) !== null) {
      const x = this.mails.get(decodeURIComponent(m[1] ?? ''));
      if (x === undefined) return this.apiError(res, 404, 'Requested entity was not found.', 'notFound', 'NOT_FOUND');
      return this.send(res, 200, this.messageJson(x, r.query.get('format') ?? 'full', r.query.getAll('metadataHeaders')));
    }
    if (r.method === 'GET' && (m = /^\/messages\/([^/]+)\/attachments\/([^/]+)$/.exec(p)) !== null) {
      const x = this.mails.get(decodeURIComponent(m[1] ?? ''));
      const a = x?.attachments.find((y) => y.attachmentId === decodeURIComponent(m?.[2] ?? ''));
      if (a === undefined) return this.apiError(res, 404, 'Requested entity was not found.', 'notFound', 'NOT_FOUND');
      return this.send(res, 200, { size: a.content.length, data: a.content.toString('base64url') });
    }
    if (r.method === 'GET' && (m = /^\/threads\/([^/]+)$/.exec(p)) !== null) {
      const id = decodeURIComponent(m[1] ?? '');
      const msgs = [...this.mails.values()].filter((x) => x.threadId === id);
      if (msgs.length === 0) return this.apiError(res, 404, 'Requested entity was not found.', 'notFound', 'NOT_FOUND');
      return this.send(res, 200, { id, historyId: String(this.historyId), messages: msgs.map((x) => this.messageJson(x, r.query.get('format') ?? 'full', r.query.getAll('metadataHeaders'))) });
    }
    if (r.method === 'GET' && p === '/history') {
      const start = Number(r.query.get('startHistoryId') ?? '0');
      if (start < this.minHistoryId) return this.apiError(res, 404, 'Requested entity was not found.', 'notFound', 'NOT_FOUND');
      const max = Number(r.query.get('maxResults') ?? '100');
      const offset = Number(r.query.get('pageToken') ?? '0');
      const after = this.history.filter((h) => h.id > start);
      const page = after.slice(offset, offset + max);
      const nextToken = offset + max < after.length ? String(offset + max) : undefined;
      return this.send(res, 200, {
        history: page.map((h) => ({ id: String(h.id), messagesAdded: [{ message: { id: h.messageId, threadId: this.mails.get(h.messageId)?.threadId, labelIds: h.labelIds } }] })),
        historyId: String(this.historyId),
        ...(nextToken !== undefined ? { nextPageToken: nextToken } : {}),
      });
    }
    if (r.method === 'POST' && p === '/messages/send') {
      if (!change()) return;
      const b = json();
      const parsed = FakeGoogle.parseRaw(String(b.raw ?? ''));
      const id = this.id('s');
      const mail: FakeMail = {
        id,
        threadId: typeof b.threadId === 'string' ? b.threadId : this.id('t'),
        labelIds: ['SENT'],
        from: parsed.headers.from ?? this.address,
        to: parsed.headers.to ?? '',
        subject: parsed.headers.subject ?? '',
        date: parsed.headers.date ?? '',
        messageId: `<${id}@mail.example.com>`,
        snippet: parsed.text.slice(0, 100),
        text: parsed.text,
        attachments: [],
        historyId: ++this.historyId,
        raw: String(b.raw ?? ''),
      };
      this.mails.set(id, mail);
      return this.send(res, 200, { id, threadId: mail.threadId, labelIds: ['SENT'] });
    }
    if (r.method === 'POST' && p === '/drafts') {
      if (!change()) return;
      const b = json();
      const message = (b.message ?? {}) as Record<string, unknown>;
      const parsed = FakeGoogle.parseRaw(String(message.raw ?? ''));
      const id = this.id('d');
      const mail: FakeMail = {
        id: this.id('dm'),
        threadId: typeof message.threadId === 'string' ? message.threadId : this.id('t'),
        labelIds: ['DRAFT'],
        from: parsed.headers.from ?? '',
        to: parsed.headers.to ?? '',
        subject: parsed.headers.subject ?? '',
        date: '',
        messageId: '',
        snippet: '',
        text: parsed.text,
        attachments: [],
        historyId: this.historyId,
        raw: String(message.raw ?? ''),
      };
      this.drafts.push({ id, message: mail });
      return this.send(res, 200, { id, message: { id: mail.id, threadId: mail.threadId, labelIds: ['DRAFT'] } });
    }
    if (r.method === 'POST' && (m = /^\/(messages|threads)\/([^/]+)\/(modify|trash|untrash)$/.exec(p)) !== null) {
      if (!change()) return;
      const id = decodeURIComponent(m[2] ?? '');
      const targets = m[1] === 'messages' ? [this.mails.get(id)].filter((x) => x !== undefined) : [...this.mails.values()].filter((x) => x.threadId === id);
      if (targets.length === 0) return this.apiError(res, 404, 'Requested entity was not found.', 'notFound', 'NOT_FOUND');
      const b = json();
      for (const x of targets) {
        if (m[3] === 'modify') {
          const add = Array.isArray(b.addLabelIds) ? (b.addLabelIds as string[]) : [];
          const remove = Array.isArray(b.removeLabelIds) ? (b.removeLabelIds as string[]) : [];
          for (const l of [...add, ...remove]) if (!LABELS.some((y) => y.id === l)) return this.apiError(res, 400, `Invalid label: ${l}`, 'invalidArgument', 'INVALID_ARGUMENT');
          x.labelIds = [...new Set([...x.labelIds.filter((l) => !remove.includes(l)), ...add])];
        }
        if (m[3] === 'trash') x.labelIds = [...new Set([...x.labelIds.filter((l) => l !== 'INBOX'), 'TRASH'])];
        if (m[3] === 'untrash') x.labelIds = x.labelIds.filter((l) => l !== 'TRASH');
      }
      const first = targets[0] as FakeMail;
      return this.send(res, 200, m[1] === 'messages' ? { id: first.id, threadId: first.threadId, labelIds: first.labelIds } : { id, messages: targets.map((x) => ({ id: x.id, labelIds: x.labelIds })) });
    }
    if (r.method === 'POST' && p === '/watch') {
      this.watchCalls++;
      if (this.watchFails) return this.apiError(res, 400, 'Invalid topicName does not match projects/*/topics/*', 'invalidArgument', 'INVALID_ARGUMENT');
      const b = json();
      const topicName = String(b.topicName ?? '');
      const topic = this.topics.get(topicName);
      if (topic === undefined) return this.apiError(res, 404, `Resource not found (resource=${topicName}).`, 'notFound', 'NOT_FOUND');
      if (!topic.policy.bindings.some((x) => x.role === 'roles/pubsub.publisher' && x.members.includes('serviceAccount:gmail-api-push@system.gserviceaccount.com'))) {
        return this.apiError(res, 403, `User not authorized to perform this action.`, 'forbidden', 'PERMISSION_DENIED');
      }
      this.watch = { topicName, labelIds: Array.isArray(b.labelIds) ? (b.labelIds as string[]) : [], at: Date.now() };
      return this.send(res, 200, { historyId: String(this.historyId), expiration: String(Date.now() + 7 * 86_400_000) });
    }
    this.apiError(res, 404, `Not found: ${r.method} ${p}`, 'notFound', 'NOT_FOUND');
  }

  // ------------------------------------------------------------ Pub/Sub

  private async pubsub(r: RecordedRequest, res: ServerResponse): Promise<void> {
    const token = this.tokenOf(r);
    if (token === undefined) return this.apiError(res, 401, 'Request had invalid authentication credentials.', 'authError', 'UNAUTHENTICATED');
    if (this.pubsubRefuses || !token.scopes.some((s) => s.endsWith('/auth/pubsub'))) {
      return this.apiError(res, 403, 'User not authorized to perform this action.', 'forbidden', 'PERMISSION_DENIED');
    }
    const p = r.path.replace(/^\/v1\//, '');
    const json = () => (r.body === '' ? {} : (JSON.parse(r.body) as Record<string, unknown>));
    let m: RegExpExecArray | null;
    if (r.method === 'PUT' && /^projects\/[^/]+\/topics\/[^/:]+$/.test(p)) {
      if (this.topics.has(p)) return this.send(res, 409, { error: { code: 409, message: 'Resource already exists in the project (resource=x).', status: 'ALREADY_EXISTS' } });
      this.topics.set(p, { policy: { bindings: [], etag: 'BwX1' } });
      return this.send(res, 200, { name: p });
    }
    if (r.method === 'GET' && (m = /^(projects\/[^/]+\/topics\/[^/:]+):getIamPolicy$/.exec(p)) !== null) {
      const t = this.topics.get(m[1] ?? '');
      if (t === undefined) return this.apiError(res, 404, 'Resource not found', 'notFound', 'NOT_FOUND');
      return this.send(res, 200, t.policy.bindings.length === 0 ? { etag: t.policy.etag } : t.policy);
    }
    if (r.method === 'POST' && (m = /^(projects\/[^/]+\/topics\/[^/:]+):setIamPolicy$/.exec(p)) !== null) {
      const t = this.topics.get(m[1] ?? '');
      if (t === undefined) return this.apiError(res, 404, 'Resource not found', 'notFound', 'NOT_FOUND');
      const policy = (json().policy ?? {}) as { bindings?: { role: string; members: string[] }[]; etag?: string };
      if (policy.etag !== t.policy.etag) return this.apiError(res, 409, 'The etag does not match.', 'aborted', 'ABORTED');
      t.policy = { bindings: policy.bindings ?? [], etag: `${t.policy.etag}x` };
      return this.send(res, 200, t.policy);
    }
    if (r.method === 'PUT' && /^projects\/[^/]+\/subscriptions\/[^/:]+$/.test(p)) {
      if (this.subscriptions.has(p)) return this.send(res, 409, { error: { code: 409, message: 'Resource already exists in the project (resource=x).', status: 'ALREADY_EXISTS' } });
      const topic = String(json().topic ?? '');
      if (!this.topics.has(topic)) return this.apiError(res, 404, 'Resource not found (resource=topic).', 'notFound', 'NOT_FOUND');
      this.subscriptions.set(p, { topic, queue: [], acked: [] });
      return this.send(res, 200, { name: p, topic, ackDeadlineSeconds: 60 });
    }
    if (r.method === 'POST' && (m = /^(projects\/[^/]+\/subscriptions\/[^/:]+):pull$/.exec(p)) !== null) {
      const s = this.subscriptions.get(m[1] ?? '');
      if (s === undefined) return this.apiError(res, 404, 'Resource not found', 'notFound', 'NOT_FOUND');
      if (s.queue.length === 0) {
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, this.pullWaitMs);
          this.waiters.push(() => {
            clearTimeout(timer);
            resolve();
          });
        });
      }
      if (this.pubsubRefuses) return this.apiError(res, 403, 'User not authorized to perform this action.', 'forbidden', 'PERMISSION_DENIED');
      const got = s.queue.splice(0, 10);
      return this.send(res, 200, got.length === 0 ? {} : { receivedMessages: got.map((x) => ({ ackId: x.ackId, message: { data: x.data, messageId: x.ackId, publishTime: new Date().toISOString() }, deliveryAttempt: 1 })) });
    }
    if (r.method === 'POST' && (m = /^(projects\/[^/]+\/subscriptions\/[^/:]+):acknowledge$/.exec(p)) !== null) {
      const s = this.subscriptions.get(m[1] ?? '');
      if (s === undefined) return this.apiError(res, 404, 'Resource not found', 'notFound', 'NOT_FOUND');
      const ids = (json().ackIds ?? []) as string[];
      s.acked.push(...ids);
      return this.send(res, 200, {});
    }
    this.apiError(res, 404, `Not found: ${r.method} ${p}`, 'notFound', 'NOT_FOUND');
  }
}
