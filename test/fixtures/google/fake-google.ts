import { createHash, randomBytes } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';

/**
 * A fake Google on 127.0.0.1 for the tests (§A.6). It answers the addresses that the harness sends
 * when MISSION_AGENT_GOOGLE_API points to it: the host is the first part of the path. It has a
 * sign-in page, the token endpoint with renewal and invalid_grant, the revoke, Gmail (profile,
 * messages, threads, labels, history, drafts, send, modify, trash, attachments, watch), Pub/Sub
 * (topics, subscriptions, IAM policy, pull and acknowledge) and Google Calendar (the list of
 * calendars, events with sync tokens and the answer 410 for a token that is no longer valid, single
 * events of recurring ones in a time range, get, insert, patch, delete, and free and busy times)
 * and Google Drive (files get, list with a query, export, download, create and update with
 * content, permissions, the changes with a page token that can stop being valid, shared drives,
 * shortcuts, files that this account cannot see, and a file with two parents).
 * No test reaches the real service.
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

export interface FakeEventTime {
  date?: string;
  dateTime?: string;
  timeZone?: string;
}

export interface FakeCalendarPerson {
  email: string;
  displayName?: string;
  self?: boolean;
  organizer?: boolean;
  responseStatus?: string;
  optional?: boolean;
}

export interface FakeEvent {
  id: string;
  calendarId: string;
  status: 'confirmed' | 'tentative' | 'cancelled';
  summary?: string;
  description?: string;
  location?: string;
  start: FakeEventTime;
  end: FakeEventTime;
  attendees?: FakeCalendarPerson[];
  organizer?: { email: string; displayName?: string; self?: boolean };
  /** Only `RRULE:FREQ=DAILY;COUNT=<n>` and `RRULE:FREQ=WEEKLY;COUNT=<n>`, for a timed event. */
  recurrence?: string[];
  transparency?: 'opaque' | 'transparent';
  updated: string;
  /** The change number of the last change, for the sync tokens. */
  seq: number;
}

export interface FakeCalendar {
  id: string;
  summary: string;
  summaryOverride?: string;
  timeZone: string;
  primary?: boolean;
  accessRole: string;
}

export interface RecordedRequest {
  method: string;
  host: string;
  path: string;
  query: URLSearchParams;
  body: string;
  /** The body as it came, for an upload with content. */
  raw: Buffer;
  contentType: string;
  auth: string | undefined;
}

export interface FakeDriveFile {
  id: string;
  name: string;
  mimeType: string;
  parents: string[];
  /** Set for a file of a shared drive. */
  driveId?: string;
  trashed: boolean;
  content: Buffer;
  createdTime: string;
  modifiedTime: string;
  version: number;
  owners: { displayName: string; emailAddress: string }[];
  lastModifyingUser?: { displayName: string; emailAddress: string };
  shortcutDetails?: { targetId: string; targetMimeType: string };
  permissions: { type: string; role: string; emailAddress: string }[];
}

export const FAKE_FOLDER = 'application/vnd.google-apps.folder';
export const FAKE_DOC = 'application/vnd.google-apps.document';
export const FAKE_SHEET = 'application/vnd.google-apps.spreadsheet';
export const FAKE_SHORTCUT = 'application/vnd.google-apps.shortcut';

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
  /** The calendars of the account. The primary one has the address of the account as its id. */
  calendars: FakeCalendar[] = [];
  /** The events, by `<calendar id>|<event id>`. */
  events = new Map<string, FakeEvent>();
  /** The number of the last change of any event. A sync token is `sync-<number>`. */
  calendarSeq = 100;
  /** A sync token with a number below this one answers 410, as Google does for a token that is no longer valid. */
  minSyncSeq = 0;
  /** Answers every Calendar request with this status, such as 429. */
  calendarStatus: number | undefined;
  /** The files of Drive, by id. My Drive has the root folder `mydrive-root`. */
  driveFiles = new Map<string, FakeDriveFile>();
  /** Files that this account cannot see: Drive answers 404 for them, as for a folder of another person. */
  driveHidden = new Set<string>();
  /** The changes of Drive, in order. A page token is the number of the first change to give. */
  driveChanges: { seq: number; fileId: string; time: string; removed?: boolean }[] = [];
  driveSeq = 1;
  /** A page token below this number answers 400, as Google does for a position it no longer accepts. */
  minDriveSeq = 0;
  /** Answers every Drive request with this status, such as 429. */
  driveStatus: number | undefined;
  private waiters: (() => void)[] = [];
  private next = 1;

  constructor(options: FakeGoogleOptions = {}) {
    this.address = options.address ?? 'owner@example.com';
    this.grant = options.grant ?? ((asked) => asked);
    this.driveFiles.set('mydrive-root', this.newDriveFile({ id: 'mydrive-root', name: 'My Drive', mimeType: FAKE_FOLDER, parents: [] }));
    this.calendars = [
      { id: this.address, summary: this.address, timeZone: 'Europe/Rome', primary: true, accessRole: 'owner' },
      { id: 'team123@group.calendar.google.com', summary: 'Team', timeZone: 'America/New_York', accessRole: 'writer' },
    ];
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
    const raw = Buffer.concat(chunks);
    const body = raw.toString('utf8');
    const r: RecordedRequest = { method: req.method ?? 'GET', host, path, query: url.searchParams, body, raw, contentType: String(req.headers['content-type'] ?? ''), auth: req.headers.authorization };
    this.requests.push(r);
    if (host === 'accounts.google.com') return this.auth(r, res);
    if (host === 'oauth2.googleapis.com') return this.oauth(r, res);
    if (host === 'gmail.googleapis.com') return this.gmail(r, res);
    if (host === 'pubsub.googleapis.com') return this.pubsub(r, res);
    if (host === 'www.googleapis.com' && path.startsWith('/calendar/v3/')) return this.calendar(r, res);
    if (host === 'www.googleapis.com' && (path.startsWith('/drive/v3/') || path.startsWith('/upload/drive/v3/'))) return this.drive(r, res);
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
      // A mail to the account's own address also arrives in its inbox, as in Gmail.
      const toSelf = `${parsed.headers.to ?? ''} ${parsed.headers.cc ?? ''}`.toLowerCase().includes(this.address.toLowerCase());
      const mail: FakeMail = {
        id,
        threadId: typeof b.threadId === 'string' ? b.threadId : this.id('t'),
        labelIds: toSelf ? ['SENT', 'INBOX', 'UNREAD'] : ['SENT'],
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
      // Gmail records a sent mail as an added message in the history.
      this.history.push({ id: mail.historyId, messageId: id, labelIds: mail.labelIds });
      return this.send(res, 200, { id, threadId: mail.threadId, labelIds: mail.labelIds });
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
        historyId: ++this.historyId,
        raw: String(message.raw ?? ''),
      };
      this.drafts.push({ id, message: mail });
      // Gmail records the message of a new draft as an added message in the history, with the label DRAFT.
      this.history.push({ id: mail.historyId, messageId: mail.id, labelIds: mail.labelIds });
      this.mails.set(mail.id, mail);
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

  // ------------------------------------------------------------ Google Calendar

  private updatedAt(seq: number): string {
    return new Date(Date.UTC(2026, 10, 30, 8, 0, 0) + seq * 1000).toISOString();
  }

  /** Adds an event, as if someone made it in the calendar. The primary calendar by default. */
  addEvent(e: Partial<FakeEvent> & { start: FakeEventTime; end: FakeEventTime }): FakeEvent {
    const seq = ++this.calendarSeq;
    const ev: FakeEvent = {
      id: e.id ?? this.id('ev'),
      calendarId: e.calendarId ?? this.address,
      status: e.status ?? 'confirmed',
      ...(e.summary !== undefined ? { summary: e.summary } : {}),
      ...(e.description !== undefined ? { description: e.description } : {}),
      ...(e.location !== undefined ? { location: e.location } : {}),
      start: e.start,
      end: e.end,
      ...(e.attendees !== undefined ? { attendees: e.attendees } : {}),
      organizer: e.organizer ?? { email: this.address, self: true },
      ...(e.recurrence !== undefined ? { recurrence: e.recurrence } : {}),
      ...(e.transparency !== undefined ? { transparency: e.transparency } : {}),
      updated: this.updatedAt(seq),
      seq,
    };
    this.events.set(`${ev.calendarId}|${ev.id}`, ev);
    return ev;
  }

  /** Changes an event, as if someone changed it. */
  changeEvent(calendarId: string, id: string, change: Partial<FakeEvent>): FakeEvent {
    const ev = this.events.get(`${calendarId}|${id}`);
    if (ev === undefined) throw new Error(`no event ${id}`);
    const seq = ++this.calendarSeq;
    Object.assign(ev, change, { seq, updated: this.updatedAt(seq) });
    return ev;
  }

  /** The event of one calendar, by id. */
  event(id: string, calendarId = this.address): FakeEvent | undefined {
    return this.events.get(`${calendarId}|${id}`);
  }

  private calendarOf(id: string): FakeCalendar | undefined {
    const wanted = decodeURIComponent(id);
    return wanted === 'primary' ? this.calendars.find((c) => c.primary === true) : this.calendars.find((c) => c.id === wanted);
  }

  private static ms(t: FakeEventTime | undefined): number {
    if (t?.dateTime !== undefined) return Date.parse(t.dateTime);
    if (t?.date !== undefined) return Date.parse(`${t.date}T00:00:00Z`);
    return Number.NaN;
  }

  private static stamp(ms: number): string {
    return new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z');
  }

  /** The single events of an event: itself, or each time of a recurring one. */
  private expand(ev: FakeEvent): (FakeEvent & { recurringEventId?: string; originalStartTime?: FakeEventTime })[] {
    const rule = (ev.recurrence ?? []).map((x) => /^RRULE:FREQ=(DAILY|WEEKLY);COUNT=(\d+)$/.exec(x)).find((x) => x !== null);
    if (rule === undefined || ev.start.dateTime === undefined || ev.end.dateTime === undefined) return [ev];
    const step = rule[1] === 'DAILY' ? 86_400_000 : 7 * 86_400_000;
    const s = Date.parse(ev.start.dateTime);
    const length = Date.parse(ev.end.dateTime) - s;
    return Array.from({ length: Number(rule[2]) }, (_, k) => {
      const at = s + k * step;
      const { recurrence: _r, ...rest } = ev;
      const startTime = { dateTime: FakeGoogle.stamp(at), ...(ev.start.timeZone !== undefined ? { timeZone: ev.start.timeZone } : {}) };
      return { ...rest, id: `${ev.id}_${FakeGoogle.stamp(at).replace(/[-:]/g, '')}`, start: startTime, end: { dateTime: FakeGoogle.stamp(at + length), ...(ev.end.timeZone !== undefined ? { timeZone: ev.end.timeZone } : {}) }, recurringEventId: ev.id, originalStartTime: startTime };
    });
  }

  private eventJson(ev: FakeEvent & { recurringEventId?: string; originalStartTime?: FakeEventTime }): unknown {
    const { seq: _seq, calendarId: _c, ...rest } = ev;
    const attendees = rest.attendees?.map((a) => (a.email.toLowerCase() === this.address.toLowerCase() ? { ...a, self: true } : a));
    return { kind: 'calendar#event', ...rest, ...(attendees !== undefined ? { attendees } : {}), htmlLink: `https://calendar.google.com/calendar/event?eid=${ev.id}` };
  }

  private calendar(r: RecordedRequest, res: ServerResponse): void {
    const token = this.tokenOf(r);
    if (token === undefined) return this.apiError(res, 401, 'Request had invalid authentication credentials.', 'authError', 'UNAUTHENTICATED');
    if (this.calendarStatus !== undefined) {
      if (this.calendarStatus === 429) return this.apiError(res, 429, 'Rate Limit Exceeded', 'rateLimitExceeded', 'RESOURCE_EXHAUSTED');
      return this.apiError(res, this.calendarStatus, 'Backend Error', 'backendError', 'UNAVAILABLE');
    }
    const has = (...ends: string[]) => token.scopes.some((s) => ends.some((e) => s.endsWith(`/auth/${e}`)));
    const insufficient = () => this.apiError(res, 403, 'Request had insufficient authentication scopes.', 'insufficientPermissions', 'PERMISSION_DENIED');
    const p = r.path.replace(/^\/calendar\/v3/, '');
    const json = () => (r.body === '' ? {} : (JSON.parse(r.body) as Record<string, unknown>));
    const notFound = () => this.apiError(res, 404, 'Not Found', 'notFound', 'NOT_FOUND');
    let m: RegExpExecArray | null;

    if (r.method === 'GET' && p === '/users/me/calendarList') {
      if (!has('calendar.readonly', 'calendar')) return insufficient();
      return this.send(res, 200, { kind: 'calendar#calendarList', items: this.calendars.map((c) => ({ kind: 'calendar#calendarListEntry', ...c })) });
    }
    if (r.method === 'GET' && (m = /^\/users\/me\/calendarList\/([^/]+)$/.exec(p)) !== null) {
      if (!has('calendar.readonly', 'calendar')) return insufficient();
      const c = this.calendarOf(m[1] ?? '');
      return c === undefined ? notFound() : this.send(res, 200, { kind: 'calendar#calendarListEntry', ...c });
    }
    if (r.method === 'POST' && p === '/freeBusy') {
      if (!has('calendar.readonly', 'calendar')) return insufficient();
      const b = json();
      const min = Date.parse(String(b.timeMin ?? ''));
      const max = Date.parse(String(b.timeMax ?? ''));
      if (!Number.isFinite(min) || !Number.isFinite(max) || max <= min) return this.apiError(res, 400, 'The specified time range is empty.', 'timeRangeEmpty', 'INVALID_ARGUMENT');
      const calendars: Record<string, unknown> = {};
      for (const item of (b.items ?? []) as { id: string }[]) {
        const c = this.calendarOf(item.id);
        if (c === undefined) {
          calendars[item.id] = { errors: [{ domain: 'global', reason: 'notFound' }], busy: [] };
          continue;
        }
        const busy = [...this.events.values()]
          .filter((e) => e.calendarId === c.id && e.status !== 'cancelled' && e.transparency !== 'transparent')
          .flatMap((e) => this.expand(e))
          .filter((e) => FakeGoogle.ms(e.start) < max && FakeGoogle.ms(e.end) > min)
          .sort((x, y) => FakeGoogle.ms(x.start) - FakeGoogle.ms(y.start))
          .map((e) => ({ start: FakeGoogle.stamp(Math.max(min, FakeGoogle.ms(e.start))), end: FakeGoogle.stamp(Math.min(max, FakeGoogle.ms(e.end))) }));
        calendars[item.id] = { busy };
      }
      return this.send(res, 200, { kind: 'calendar#freeBusy', timeMin: b.timeMin, timeMax: b.timeMax, calendars });
    }
    if ((m = /^\/calendars\/([^/]+)\/events$/.exec(p)) !== null) {
      const c = this.calendarOf(m[1] ?? '');
      if (c === undefined) return notFound();
      if (r.method === 'GET') {
        if (!has('calendar.readonly', 'calendar', 'calendar.events')) return insufficient();
        const q = r.query;
        const max = Math.min(2500, Number(q.get('maxResults') ?? '250'));
        const offset = Number(q.get('pageToken') ?? '0');
        let list: (FakeEvent & { recurringEventId?: string })[];
        const sync = q.get('syncToken');
        if (sync !== null) {
          for (const k of ['q', 'timeMin', 'timeMax', 'orderBy', 'updatedMin', 'iCalUID']) {
            if (q.has(k)) return this.apiError(res, 400, `syncToken cannot be used with ${k}.`, 'invalid', 'INVALID_ARGUMENT');
          }
          const n = /^sync-(\d+)$/.exec(sync);
          if (n === null || Number(n[1]) < this.minSyncSeq) return this.apiError(res, 410, 'Sync token is no longer valid, a full sync is required.', 'fullSyncRequired', 'GONE');
          list = [...this.events.values()].filter((e) => e.calendarId === c.id && e.seq > Number(n[1])).sort((x, y) => x.seq - y.seq);
          // A cancelled event comes with its id and status only, as Google gives it in a sync.
          list = list.map((e) => (e.status === 'cancelled' ? ({ id: e.id, calendarId: e.calendarId, status: 'cancelled', start: {}, end: {}, updated: e.updated, seq: e.seq } as FakeEvent) : e));
        } else {
          const single = q.get('singleEvents') === 'true';
          if (q.get('orderBy') === 'startTime' && !single) return this.apiError(res, 400, 'The requested ordering is not available for the particular query.', 'invalid', 'INVALID_ARGUMENT');
          const min = q.has('timeMin') ? Date.parse(q.get('timeMin') ?? '') : -Infinity;
          const maxT = q.has('timeMax') ? Date.parse(q.get('timeMax') ?? '') : Infinity;
          const words = (q.get('q') ?? '').toLowerCase();
          list = [...this.events.values()]
            .filter((e) => e.calendarId === c.id && (q.get('showDeleted') === 'true' || e.status !== 'cancelled'))
            .flatMap((e) => (single ? this.expand(e) : [e]))
            .filter((e) => FakeGoogle.ms(e.end) > min && FakeGoogle.ms(e.start) < maxT)
            .filter((e) => words === '' || `${e.summary ?? ''} ${e.description ?? ''} ${e.location ?? ''}`.toLowerCase().includes(words));
          if (q.get('orderBy') === 'startTime') list.sort((x, y) => FakeGoogle.ms(x.start) - FakeGoogle.ms(y.start));
        }
        const page = list.slice(offset, offset + max);
        const more = offset + max < list.length;
        const syncable = !q.has('q') && !q.has('timeMin') && !q.has('timeMax') && !q.has('orderBy');
        return this.send(res, 200, {
          kind: 'calendar#events',
          summary: c.summary,
          timeZone: c.timeZone,
          accessRole: c.accessRole,
          items: page.map((e) => this.eventJson(e)),
          ...(more ? { nextPageToken: String(offset + max) } : syncable ? { nextSyncToken: `sync-${this.calendarSeq}` } : {}),
        });
      }
      if (r.method === 'POST') {
        if (!has('calendar', 'calendar.events')) return insufficient();
        const b = json() as Partial<FakeEvent>;
        if (b.start === undefined || b.end === undefined) return this.apiError(res, 400, 'Missing end time.', 'required', 'INVALID_ARGUMENT');
        const ev = this.addEvent({ ...b, start: b.start, end: b.end, calendarId: c.id, organizer: { email: this.address, self: true } });
        return this.send(res, 200, this.eventJson(ev));
      }
    }
    if ((m = /^\/calendars\/([^/]+)\/events\/([^/]+)$/.exec(p)) !== null) {
      const c = this.calendarOf(m[1] ?? '');
      if (c === undefined) return notFound();
      const id = decodeURIComponent(m[2] ?? '');
      const base = this.events.get(`${c.id}|${id}`);
      const instance = base === undefined ? [...this.events.values()].filter((e) => e.calendarId === c.id).flatMap((e) => this.expand(e)).find((e) => e.id === id) : undefined;
      if (base === undefined && instance === undefined) return notFound();
      if (r.method === 'GET') {
        if (!has('calendar.readonly', 'calendar', 'calendar.events')) return insufficient();
        return this.send(res, 200, this.eventJson(base ?? (instance as FakeEvent)));
      }
      if (!has('calendar', 'calendar.events')) return insufficient();
      if (base === undefined) return this.apiError(res, 400, 'The fake changes only events that are not one time of a recurring event.', 'invalid', 'INVALID_ARGUMENT');
      if (r.method === 'PATCH') {
        const b = json() as Partial<FakeEvent>;
        if (base.organizer?.self !== true && (b.summary !== undefined || b.start !== undefined || b.end !== undefined)) {
          return this.apiError(res, 403, 'Shared properties can only be changed by the organizer of the event.', 'forbiddenForNonOrganizer', 'PERMISSION_DENIED');
        }
        const ev = this.changeEvent(c.id, id, b);
        return this.send(res, 200, this.eventJson(ev));
      }
      if (r.method === 'DELETE') {
        if (base.status === 'cancelled') return this.apiError(res, 410, 'Resource has been deleted', 'deleted', 'GONE');
        this.changeEvent(c.id, id, { status: 'cancelled' });
        res.writeHead(204);
        res.end();
        return;
      }
    }
    this.apiError(res, 404, `Not found: ${r.method} ${p}`, 'notFound', 'NOT_FOUND');
  }

  // ------------------------------------------------------------ Google Drive

  private driveTime(seq: number): string {
    return new Date(Date.UTC(2026, 10, 30, 9, 0, 0) + seq * 1000).toISOString();
  }

  private newDriveFile(f: Partial<FakeDriveFile> & { name: string }): FakeDriveFile {
    const seq = this.driveSeq;
    return {
      id: f.id ?? this.id('drivefile'),
      name: f.name,
      mimeType: f.mimeType ?? 'text/plain',
      parents: f.parents ?? ['mydrive-root'],
      ...(f.driveId !== undefined ? { driveId: f.driveId } : {}),
      trashed: f.trashed ?? false,
      content: f.content ?? Buffer.alloc(0),
      createdTime: f.createdTime ?? this.driveTime(seq),
      modifiedTime: f.modifiedTime ?? this.driveTime(seq),
      version: f.version ?? 1,
      owners: f.owners ?? [{ displayName: 'Owner', emailAddress: this.address }],
      ...(f.lastModifyingUser !== undefined ? { lastModifyingUser: f.lastModifyingUser } : {}),
      ...(f.shortcutDetails !== undefined ? { shortcutDetails: f.shortcutDetails } : {}),
      permissions: f.permissions ?? [],
    };
  }

  private logDriveChange(fileId: string, removed = false): void {
    const seq = this.driveSeq++;
    this.driveChanges.push({ seq, fileId, time: this.driveTime(seq), ...(removed ? { removed } : {}) });
  }

  /** Adds a file or a folder, as if someone made it in Drive. In My Drive by default. */
  addDriveFile(f: Partial<FakeDriveFile> & { name: string; text?: string }): FakeDriveFile {
    const file = this.newDriveFile({ ...f, ...(f.text !== undefined ? { content: Buffer.from(f.text) } : {}) });
    this.driveFiles.set(file.id, file);
    this.logDriveChange(file.id);
    return file;
  }

  addDriveFolder(name: string, parents: string[] = ['mydrive-root'], extra: Partial<FakeDriveFile> = {}): FakeDriveFile {
    return this.addDriveFile({ ...extra, name, parents, mimeType: FAKE_FOLDER });
  }

  /** Adds a shared drive. Its root folder has the id of the drive. */
  addSharedDrive(id: string, name: string): FakeDriveFile {
    return this.addDriveFile({ id, name, mimeType: FAKE_FOLDER, parents: [], driveId: id });
  }

  /** Changes a file, as someone does in Drive: its version goes up and the change is logged. */
  changeDriveFile(id: string, patch: Partial<FakeDriveFile> & { text?: string }): FakeDriveFile {
    const f = this.driveFiles.get(id);
    if (f === undefined) throw new Error(`no file ${id}`);
    const { text, ...rest } = patch;
    Object.assign(f, rest);
    if (text !== undefined) f.content = Buffer.from(text);
    f.version++;
    if (patch.modifiedTime === undefined) f.modifiedTime = this.driveTime(this.driveSeq);
    this.logDriveChange(id);
    return f;
  }

  private driveJson(f: FakeDriveFile): Record<string, unknown> {
    const isGoogle = f.mimeType.startsWith('application/vnd.google-apps.');
    return {
      kind: 'drive#file',
      id: f.id,
      name: f.name,
      mimeType: f.mimeType,
      parents: f.parents,
      ...(f.driveId !== undefined ? { driveId: f.driveId } : {}),
      trashed: f.trashed,
      ...(isGoogle ? {} : { size: String(f.content.length) }),
      createdTime: f.createdTime,
      modifiedTime: f.modifiedTime,
      version: String(f.version),
      ...(f.driveId === undefined ? { owners: f.owners } : {}),
      ...(f.lastModifyingUser !== undefined ? { lastModifyingUser: f.lastModifyingUser } : {}),
      ...(f.shortcutDetails !== undefined ? { shortcutDetails: f.shortcutDetails } : {}),
    };
  }

  /** Reads a query of files.list: terms joined by "and". Enough for the tests. */
  static driveQuery(q: string): ((f: FakeDriveFile) => boolean) | undefined {
    const terms: string[] = [];
    let cur = '';
    let quoted = false;
    for (let i = 0; i < q.length; i++) {
      const ch = q[i] ?? '';
      if (ch === '\\' && quoted) {
        cur += ch + (q[i + 1] ?? '');
        i++;
        continue;
      }
      if (ch === "'") quoted = !quoted;
      if (!quoted && q.slice(i, i + 5) === ' and ') {
        terms.push(cur.trim());
        cur = '';
        i += 4;
        continue;
      }
      cur += ch;
    }
    if (quoted) return undefined;
    if (cur.trim() !== '') terms.push(cur.trim());
    const str = (t: string) => t.slice(1, -1).replace(/\\(.)/g, '$1');
    const tests: ((f: FakeDriveFile) => boolean)[] = [];
    for (const t of terms) {
      let m: RegExpExecArray | null;
      if ((m = /^('(?:[^'\\]|\\.)*') in parents$/.exec(t)) !== null) {
        const id = str(m[1] ?? "''");
        tests.push((f) => f.parents.includes(id));
      } else if ((m = /^name contains ('(?:[^'\\]|\\.)*')$/.exec(t)) !== null) {
        const w = str(m[1] ?? "''").toLowerCase();
        tests.push((f) => f.name.toLowerCase().includes(w));
      } else if ((m = /^fullText contains ('(?:[^'\\]|\\.)*')$/.exec(t)) !== null) {
        const w = str(m[1] ?? "''").toLowerCase();
        tests.push((f) => `${f.name} ${f.content.toString('utf8')}`.toLowerCase().includes(w));
      } else if ((m = /^trashed = (true|false)$/.exec(t)) !== null) {
        const want = m[1] === 'true';
        tests.push((f) => f.trashed === want);
      } else if ((m = /^mimeType (=|!=) ('(?:[^'\\]|\\.)*')$/.exec(t)) !== null) {
        const v = str(m[2] ?? "''");
        const eq = m[1] === '=';
        tests.push((f) => (f.mimeType === v) === eq);
      } else return undefined;
    }
    return (f) => tests.every((x) => x(f));
  }

  /** The parts of a multipart/related body: the metadata and the content. */
  static multipart(r: RecordedRequest): { meta: Record<string, unknown>; content: Buffer; mime: string } | undefined {
    const b = /boundary=([^;]+)/.exec(r.contentType)?.[1];
    if (b === undefined) return undefined;
    const text = r.raw.toString('latin1');
    const parts = text.split(`--${b}`).slice(1, -1);
    if (parts.length !== 2) return undefined;
    const split = (p: string) => {
      const at = p.indexOf('\r\n\r\n');
      return { head: p.slice(0, at), body: p.slice(at + 4, p.length - 2) };
    };
    const meta = split(parts[0] ?? '');
    const media = split(parts[1] ?? '');
    const mime = /Content-Type: ([^\r\n]+)/i.exec(media.head)?.[1] ?? 'application/octet-stream';
    return { meta: JSON.parse(Buffer.from(meta.body, 'latin1').toString('utf8')) as Record<string, unknown>, content: Buffer.from(media.body, 'latin1'), mime };
  }

  private drive(r: RecordedRequest, res: ServerResponse): void {
    const token = this.tokenOf(r);
    if (token === undefined) return this.apiError(res, 401, 'Request had invalid authentication credentials.', 'authError', 'UNAUTHENTICATED');
    if (this.driveStatus !== undefined) {
      if (this.driveStatus === 429) return this.apiError(res, 429, 'User rate limit exceeded.', 'userRateLimitExceeded', 'RESOURCE_EXHAUSTED');
      return this.apiError(res, this.driveStatus, 'Something failed.', 'backendError', 'UNAVAILABLE');
    }
    const has = (...scopes: string[]) => token.scopes.some((s) => scopes.some((x) => s.endsWith(`/auth/${x}`)));
    const insufficient = () => this.apiError(res, 403, 'Request had insufficient authentication scopes.', 'insufficientPermissions', 'PERMISSION_DENIED');
    if (!has('drive.readonly', 'drive')) return insufficient();
    const q = r.query;
    const allDrives = q.get('supportsAllDrives') === 'true';
    const notFound = (id: string) => this.apiError(res, 404, `File not found: ${id}.`, 'notFound', 'NOT_FOUND');
    /** A file that this account sees with this request. A file of a shared drive needs supportsAllDrives. */
    const visible = (id: string): FakeDriveFile | undefined => {
      const f = this.driveFiles.get(id);
      if (f === undefined || this.driveHidden.has(id)) return undefined;
      if (f.driveId !== undefined && !allDrives) return undefined;
      return f;
    };
    const upload = r.path.startsWith('/upload/');
    const p = r.path.replace(/^\/(upload\/)?drive\/v3/, '');
    const json = () => (r.body === '' ? {} : (JSON.parse(r.body) as Record<string, unknown>));
    const change = () => {
      if (!has('drive')) {
        insufficient();
        return false;
      }
      return true;
    };
    let m: RegExpExecArray | null;
    if (r.method === 'GET' && p === '/about') {
      if (q.get('fields') === null) return this.apiError(res, 400, 'The fields parameter is required for this method.', 'required', 'INVALID_ARGUMENT');
      return this.send(res, 200, { user: { emailAddress: this.address } });
    }
    if (r.method === 'GET' && p === '/changes/startPageToken') return this.send(res, 200, { kind: 'drive#startPageToken', startPageToken: String(this.driveSeq) });
    if (r.method === 'GET' && p === '/changes') {
      const start = Number(q.get('pageToken') ?? 'x');
      if (!Number.isInteger(start) || start < this.minDriveSeq || start > this.driveSeq) return this.apiError(res, 400, 'Invalid Value', 'invalid', 'INVALID_ARGUMENT');
      const size = Math.min(1000, Number(q.get('pageSize') ?? '100'));
      const list = this.driveChanges.filter((c) => c.seq >= start).slice(0, size);
      const last = list.at(-1);
      const more = last !== undefined && this.driveChanges.some((c) => c.seq > last.seq);
      const changes = list.map((c) => {
        const f = this.driveFiles.get(c.fileId);
        const seen = f !== undefined && !this.driveHidden.has(c.fileId) && (f.driveId === undefined || (allDrives && q.get('includeItemsFromAllDrives') === 'true'));
        return { kind: 'drive#change', changeType: 'file', fileId: c.fileId, time: c.time, removed: c.removed === true || !seen, ...(seen && c.removed !== true ? { file: this.driveJson(f) } : {}) };
      });
      return this.send(res, 200, { kind: 'drive#changeList', changes, ...(more ? { nextPageToken: String((last?.seq ?? 0) + 1) } : { newStartPageToken: String(this.driveSeq) }) });
    }
    if (r.method === 'GET' && p === '/files') {
      const test = FakeGoogle.driveQuery(q.get('q') ?? '');
      if (test === undefined) return this.apiError(res, 400, 'Invalid Value', 'invalid', 'INVALID_ARGUMENT');
      const corpora = q.get('corpora') ?? 'user';
      const withDrives = allDrives && q.get('includeItemsFromAllDrives') === 'true';
      const found = [...this.driveFiles.values()].filter((f) => {
        if (this.driveHidden.has(f.id) || f.id === 'mydrive-root') return false;
        if (f.driveId !== undefined && (!withDrives || corpora === 'user')) return false;
        if (corpora === 'drive' && f.driveId !== q.get('driveId')) return false;
        return test(f);
      });
      if (q.get('orderBy') === 'folder,name') found.sort((a, b) => Number(b.mimeType === FAKE_FOLDER) - Number(a.mimeType === FAKE_FOLDER) || a.name.localeCompare(b.name));
      const size = Math.min(1000, Number(q.get('pageSize') ?? '100'));
      const offset = Number(q.get('pageToken') ?? '0');
      const page = found.slice(offset, offset + size);
      return this.send(res, 200, { kind: 'drive#fileList', files: page.map((f) => this.driveJson(f)), ...(offset + size < found.length ? { nextPageToken: String(offset + size) } : {}) });
    }
    if (r.method === 'POST' && p === '/files') {
      if (!change()) return;
      let meta: Record<string, unknown>;
      let content: Buffer = Buffer.alloc(0);
      let mime: string | undefined;
      if (upload) {
        if (q.get('uploadType') !== 'multipart') return this.apiError(res, 400, 'The fake takes uploadType=multipart.', 'invalid', 'INVALID_ARGUMENT');
        const parts = FakeGoogle.multipart(r);
        if (parts === undefined) return this.apiError(res, 400, 'Malformed multipart body.', 'badContent', 'INVALID_ARGUMENT');
        ({ meta, content } = parts);
        mime = parts.mime.split(';')[0];
      } else meta = json();
      const parents = (meta.parents as string[] | undefined) ?? ['mydrive-root'];
      const parent = parents[0] === undefined ? undefined : visible(parents[0]);
      if (parent === undefined) return notFound(parents[0] ?? '');
      const f = this.addDriveFile({ name: String(meta.name ?? 'Untitled'), mimeType: String(meta.mimeType ?? mime ?? 'application/octet-stream'), parents, content, ...(parent.driveId !== undefined ? { driveId: parent.driveId } : {}), lastModifyingUser: { displayName: 'Owner', emailAddress: this.address } });
      return this.send(res, 200, this.driveJson(f));
    }
    if ((m = /^\/files\/([^/]+)\/export$/.exec(p)) !== null && r.method === 'GET') {
      const f = visible(decodeURIComponent(m[1] ?? ''));
      if (f === undefined) return notFound(m[1] ?? '');
      const want = q.get('mimeType') ?? '';
      if (!f.mimeType.startsWith('application/vnd.google-apps.') || f.mimeType === FAKE_FOLDER) return this.apiError(res, 403, 'Export only supports Docs Editors files.', 'fileNotExportable', 'PERMISSION_DENIED');
      const body = want === 'text/plain' || want === 'text/csv' || want === 'text/markdown' ? f.content : Buffer.from(`%FAKE ${want} of ${f.name}`);
      res.writeHead(200, { 'content-type': want, 'content-length': body.length });
      res.end(body);
      return;
    }
    if ((m = /^\/files\/([^/]+)\/permissions$/.exec(p)) !== null && r.method === 'POST') {
      const f = visible(decodeURIComponent(m[1] ?? ''));
      if (f === undefined) return notFound(m[1] ?? '');
      if (!change()) return;
      const b = json() as { type: string; role: string; emailAddress: string };
      f.permissions.push({ type: b.type, role: b.role, emailAddress: b.emailAddress });
      this.changeDriveFile(f.id, {});
      return this.send(res, 200, { kind: 'drive#permission', id: this.id('perm'), type: b.type, role: b.role, emailAddress: b.emailAddress });
    }
    if ((m = /^\/files\/([^/]+)$/.exec(p)) !== null) {
      const id = decodeURIComponent(m[1] ?? '');
      const f = visible(id);
      if (f === undefined) return notFound(id);
      if (r.method === 'GET') {
        if (q.get('alt') === 'media') {
          if (f.mimeType.startsWith('application/vnd.google-apps.')) return this.apiError(res, 403, 'Only files with binary content can be downloaded. Use Export with Docs Editors files.', 'fileNotDownloadable', 'PERMISSION_DENIED');
          res.writeHead(200, { 'content-type': f.mimeType, 'content-length': f.content.length });
          res.end(f.content);
          return;
        }
        return this.send(res, 200, this.driveJson(f));
      }
      if (r.method === 'PATCH') {
        if (!change()) return;
        if (upload) {
          if (q.get('uploadType') !== 'media') return this.apiError(res, 400, 'The fake takes uploadType=media for an update.', 'invalid', 'INVALID_ARGUMENT');
          this.changeDriveFile(id, { content: r.raw, lastModifyingUser: { displayName: 'Owner', emailAddress: this.address } });
          return this.send(res, 200, this.driveJson(f));
        }
        const b = json();
        const patch: Partial<FakeDriveFile> = { lastModifyingUser: { displayName: 'Owner', emailAddress: this.address } };
        if (typeof b.name === 'string') patch.name = b.name;
        if (typeof b.trashed === 'boolean') patch.trashed = b.trashed;
        const add = (q.get('addParents') ?? '').split(',').filter((x) => x !== '');
        const remove = (q.get('removeParents') ?? '').split(',').filter((x) => x !== '');
        if (add.length > 0 || remove.length > 0) {
          for (const x of add) if (visible(x) === undefined) return notFound(x);
          patch.parents = [...f.parents.filter((x) => !remove.includes(x)), ...add.filter((x) => !f.parents.includes(x))];
        }
        this.changeDriveFile(id, patch);
        return this.send(res, 200, this.driveJson(f));
      }
    }
    this.apiError(res, 404, `Not found: ${r.method} ${p}`, 'notFound', 'NOT_FOUND');
  }
}
