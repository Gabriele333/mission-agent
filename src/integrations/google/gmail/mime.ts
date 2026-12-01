import { randomBytes } from 'node:crypto';
import { extname } from 'node:path';

/**
 * The mail that the Gmail tool sends or saves as a draft, as one MIME message (RFC 5322, RFC 2045
 * to 2047, RFC 2231): UTF-8 text, encoded words for a subject or a name that is not plain ASCII,
 * base64 parts, and the whole message in base64url for the `raw` field of the Gmail API. A header
 * value with a line break is refused, so a value cannot add a header of its own.
 */

export class MimeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MimeError';
  }
}

export interface MailAttachment {
  filename: string;
  content: Buffer;
  /** Guessed from the extension when not given. */
  mimeType?: string;
}

export interface MailDraft {
  from?: string;
  to: readonly string[];
  cc?: readonly string[];
  bcc?: readonly string[];
  subject: string;
  text: string;
  inReplyTo?: string;
  references?: string;
  attachments?: readonly MailAttachment[];
  /** A draft may have no recipient yet. */
  allowNoRecipient?: boolean;
  /** For tests: the boundary and the date. */
  boundary?: string;
  date?: Date;
}

const TYPES: Record<string, string> = {
  '.txt': 'text/plain',
  '.md': 'text/markdown',
  '.csv': 'text/csv',
  '.html': 'text/html',
  '.json': 'application/json',
  '.pdf': 'application/pdf',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.zip': 'application/zip',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  '.ics': 'text/calendar',
};

export function mimeTypeOf(filename: string): string {
  return TYPES[extname(filename).toLowerCase()] ?? 'application/octet-stream';
}

/** Refuses a value with a line break or another control character, which could start a header of its own. */
export function checkHeaderValue(field: string, value: string): void {
  // eslint-disable-next-line no-control-regex
  if (/[\r\n\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(value)) {
    throw new MimeError(`The ${field} has a line break or another control character, which a mail header may not hold. Nothing was sent.`);
  }
}

const isAscii = (s: string) => /^[\x20-\x7e]*$/.test(s);

/**
 * Encoded words (RFC 2047) in base64, each at most 75 characters, cut between characters so no
 * UTF-8 character is split. Plain ASCII is returned as it is.
 */
export function encodeWord(text: string): string {
  if (isAscii(text)) return text;
  const words: string[] = [];
  let chunk = '';
  // 45 bytes of UTF-8 give 60 characters of base64, and "=?UTF-8?B?" plus "?=" is 12: 72 in all.
  for (const ch of text) {
    if (Buffer.byteLength(chunk + ch) > 45) {
      words.push(chunk);
      chunk = '';
    }
    chunk += ch;
  }
  if (chunk !== '') words.push(chunk);
  return words.map((w) => `=?UTF-8?B?${Buffer.from(w, 'utf8').toString('base64')}?=`).join('\r\n ');
}

const ADDRESS_RE = /^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)+$/;

/** One address, as `name@example.com` or `Name <name@example.com>`, written for a header. */
export function formatAddress(raw: string): string {
  const value = raw.trim();
  checkHeaderValue('address', value);
  const m = /^(.*)<([^<>]+)>$/.exec(value);
  const name = m === null ? '' : (m[1] ?? '').trim().replace(/^"(.*)"$/, '$1');
  const addr = (m === null ? value : (m[2] ?? '')).trim();
  if (!ADDRESS_RE.test(addr)) throw new MimeError(`"${value.slice(0, 100)}" is not a mail address that the tool can send to. Write name@example.com, or Name <name@example.com>.`);
  if (name === '') return addr;
  if (isAscii(name)) return `"${name.replace(/["\\]/g, '\\$&')}" <${addr}>`;
  return `${encodeWord(name)} <${addr}>`;
}

/** The bare address of `Name <name@example.com>`, lowercase. */
export function bareAddress(raw: string): string {
  const m = /<([^<>]+)>/.exec(raw);
  return (m === null ? raw : (m[1] ?? '')).trim().toLowerCase();
}

/** Base64 in lines of 76 characters, as RFC 2045 asks. */
function base64Lines(content: Buffer): string {
  const b = content.toString('base64');
  const lines: string[] = [];
  for (let i = 0; i < b.length; i += 76) lines.push(b.slice(i, i + 76));
  return lines.join('\r\n');
}

/** A file name for the Content-Disposition header: an ASCII name, and RFC 2231 for any other. */
function filenameParams(filename: string): string {
  checkHeaderValue('file name', filename);
  const ascii = filename.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_');
  if (isAscii(filename) && !/["\\]/.test(filename)) return `filename="${filename}"`;
  return `filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(filename).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)}`;
}

/** The whole message as text, with CRLF line ends. */
export function buildMime(d: MailDraft): string {
  checkHeaderValue('subject', d.subject);
  if (d.inReplyTo !== undefined) checkHeaderValue('In-Reply-To', d.inReplyTo);
  if (d.references !== undefined) checkHeaderValue('References', d.references);
  if (d.allowNoRecipient !== true && d.to.length + (d.cc?.length ?? 0) + (d.bcc?.length ?? 0) === 0) throw new MimeError('The mail has no recipient. Give at least one address in to, cc or bcc.');
  const headers: string[] = [];
  if (d.from !== undefined && d.from !== '') headers.push(`From: ${formatAddress(d.from)}`);
  if (d.to.length > 0) headers.push(`To: ${d.to.map(formatAddress).join(', ')}`);
  if (d.cc !== undefined && d.cc.length > 0) headers.push(`Cc: ${d.cc.map(formatAddress).join(', ')}`);
  // Gmail sends to the Bcc addresses and removes the header from the copies it delivers.
  if (d.bcc !== undefined && d.bcc.length > 0) headers.push(`Bcc: ${d.bcc.map(formatAddress).join(', ')}`);
  headers.push(`Subject: ${encodeWord(d.subject)}`);
  headers.push(`Date: ${(d.date ?? new Date()).toUTCString().replace('GMT', '+0000')}`);
  if (d.inReplyTo !== undefined && d.inReplyTo !== '') headers.push(`In-Reply-To: ${d.inReplyTo}`);
  if (d.references !== undefined && d.references !== '') headers.push(`References: ${d.references}`);
  headers.push('MIME-Version: 1.0');
  const text = d.text.replace(/\r?\n/g, '\r\n');
  const textPart = ['Content-Type: text/plain; charset="UTF-8"', 'Content-Transfer-Encoding: base64', '', base64Lines(Buffer.from(text, 'utf8'))].join('\r\n');
  const attachments = d.attachments ?? [];
  if (attachments.length === 0) return `${headers.join('\r\n')}\r\n${textPart}\r\n`;
  const boundary = d.boundary ?? `mission-agent-${randomBytes(12).toString('hex')}`;
  const parts = [textPart];
  for (const a of attachments) {
    const type = a.mimeType ?? mimeTypeOf(a.filename);
    checkHeaderValue('content type', type);
    parts.push([`Content-Type: ${type}`, 'Content-Transfer-Encoding: base64', `Content-Disposition: attachment; ${filenameParams(a.filename)}`, '', base64Lines(a.content)].join('\r\n'));
  }
  return [
    headers.join('\r\n'),
    `Content-Type: multipart/mixed; boundary="${boundary}"`,
    '',
    ...parts.map((p) => `--${boundary}\r\n${p}`),
    `--${boundary}--`,
    '',
  ].join('\r\n');
}

/** The message in base64url, for the `raw` field of the Gmail API. */
export function rawMessage(d: MailDraft): string {
  return Buffer.from(buildMime(d), 'utf8').toString('base64url');
}
