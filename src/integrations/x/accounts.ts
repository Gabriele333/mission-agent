import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import type { Paths } from '../../paths.js';
import { ACCOUNT_NAME_RE, MAX_ACCOUNT_NAME_CHARS } from '../google/accounts.js';

/**
 * The X (Twitter) accounts that the user connects (§A.7). Each one is a JSON file,
 * `library/integrations/x/<name>.json`, in the agent's root folder. A file holds the name, the
 * client id of the user's own developer app at X, the user id and the user name of the account read
 * after the sign-in, the level, the scopes that X granted, the spending settings and the check
 * interval. It never holds a secret: the refresh token and the client secret are in the Keychain,
 * and the access token is in memory only. No run can read `library/`.
 */

export const X_FORMAT = 1;
/** An account name follows the rule of a Google account name. */
export { ACCOUNT_NAME_RE as X_ACCOUNT_NAME_RE, MAX_ACCOUNT_NAME_CHARS as MAX_X_ACCOUNT_NAME_CHARS };
export const MAX_X_FILE_BYTES = 256 * 1024;
export const DEFAULT_CHECK_MINUTES = 15;
export const MIN_CHECK_MINUTES = 1;
export const MAX_CHECK_MINUTES = 1440;
export const DEFAULT_MONTHLY_LIMIT_USD = 5;
export const MAX_MONTHLY_LIMIT_USD = 100_000;

export type XLevel = 'off' | 'read' | 'write';
export const X_LEVELS: readonly { id: XLevel; label: string }[] = [
  { id: 'off', label: 'Off' },
  { id: 'read', label: 'Read only' },
  { id: 'write', label: 'Read and write' },
];

/** The kinds of use that the harness counts, each with its price. */
export const USAGE_KINDS = ['postRead', 'userRead', 'ownedRead', 'postCreate', 'postCreateLink', 'otherChange'] as const;
export type UsageKind = (typeof USAGE_KINDS)[number];
export type Prices = Record<UsageKind, number>;

/** The words of each kind for the user. */
export const USAGE_WORDS: Record<UsageKind, string> = {
  postRead: 'Posts read',
  userRead: 'Users read',
  ownedRead: "Items of the account's own data read",
  postCreate: 'Posts created',
  postCreateLink: 'Posts created with a link',
  otherChange: 'Other changes (like, repost, bookmark, delete, and undoing them)',
};

/**
 * The prices of the pay-per-use plan of X, in dollars, as the pricing page of X gave them on
 * DEFAULT_PRICES_DATE. X sets the prices and can change them. The user can change each one.
 * otherChange is not a price of X: X lists several prices for actions (from $0.005 to $0.015) and
 * does not say which action has which, so the highest one is used.
 */
export const DEFAULT_PRICES: Prices = {
  postRead: 0.005,
  userRead: 0.01,
  ownedRead: 0.001,
  postCreate: 0.015,
  postCreateLink: 0.2,
  otherChange: 0.015,
};
export const DEFAULT_PRICES_DATE = '2026-11-30';

export interface XSpending {
  /** The most that the estimate of one UTC month may reach, in dollars. 0 means no call that costs is made. */
  monthlyLimitUsd: number;
  prices: Prices;
  /** The day the prices were taken from X, or changed by the user. */
  pricesDate: string;
}

export interface XAccount {
  x_format: number;
  name: string;
  clientId: string;
  /** The user id at X, read after the sign-in. */
  userId: string | null;
  /** The user name at X, without @, read after the sign-in. */
  username: string | null;
  level: XLevel;
  /** The scopes that X granted at the last sign-in. Null before the first sign-in. */
  scopes: string[] | null;
  signedInAt: string | null;
  /** Set when X refused to renew the access: the user must sign in again. */
  endedAt: string | null;
  lastError: { at: string; text: string } | null;
  /** True when the account has X Premium and may post more than 280 characters. */
  longPosts: boolean;
  /** True when this account owns the developer app: X then counts its own data at the price of own data. */
  ownsApp: boolean;
  spending: XSpending;
  /** Minutes between two checks of the triggers. */
  checkMinutes: number;
  createdAt: string;
  changedAt: string;
}

export type XChecked<T> = { ok: true; value: T } | { ok: false; problems: string[] };
export type StoredXAccount = { ok: true; name: string; account: XAccount } | { ok: false; name: string; problem: string };

type XPaths = Pick<Paths, 'xAccountsDir' | 'xAccountFile'>;

const isObject = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);
const CLIENT_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._~:-]{4,299}$/;
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;

export function isXAccountName(name: unknown): name is string {
  return typeof name === 'string' && ACCOUNT_NAME_RE.test(name);
}

/** The credential id of the refresh token of an account. */
export function xRefreshTokenId(name: string): string {
  return `credential:x_${name}.refresh_token`;
}

/** The credential id of the client secret of an account. */
export function xClientSecretId(name: string): string {
  return `credential:x_${name}.client_secret`;
}

/** The label that the redactor writes for the access token of an account. It is never stored. */
export function xAccessTokenLabel(name: string): string {
  return `credential:x_${name}.access_token`;
}

export function defaultSpending(): XSpending {
  return { monthlyLimitUsd: DEFAULT_MONTHLY_LIMIT_USD, prices: { ...DEFAULT_PRICES }, pricesDate: DEFAULT_PRICES_DATE };
}

/** A price or a limit in dollars: a number from 0, with at most 4 decimals. */
function dollars(v: unknown, max: number): number | undefined {
  const n = typeof v === 'string' && v.trim() !== '' ? Number(v) : v;
  if (typeof n !== 'number' || !Number.isFinite(n) || n < 0 || n > max) return undefined;
  return Math.round(n * 10_000) / 10_000;
}

export interface XAccountInput {
  name?: unknown;
  clientId?: unknown;
  level?: unknown;
  longPosts?: unknown;
  ownsApp?: unknown;
  checkMinutes?: unknown;
  monthlyLimitUsd?: unknown;
  prices?: unknown;
}

export type XFormValues = Pick<XAccount, 'clientId' | 'level' | 'longPosts' | 'ownsApp' | 'checkMinutes'> & { name: string; monthlyLimitUsd: number; prices: Prices | undefined };

/** Checks the form. Returns the parts of an account that the form sets. Prices left out keep their value. */
export function checkXAccountInput(input: XAccountInput, options: { needName: boolean }): XChecked<XFormValues> {
  const problems: string[] = [];
  const name = typeof input.name === 'string' ? input.name.trim() : '';
  if (options.needName && !isXAccountName(name)) {
    problems.push(`The name must be lowercase letters, digits and underscores, start with a letter, and have at most ${MAX_ACCOUNT_NAME_CHARS} characters.`);
  }
  const clientId = typeof input.clientId === 'string' ? input.clientId.trim() : '';
  if (!CLIENT_ID_RE.test(clientId)) problems.push('The client id is missing or has a character that a client id does not have. Copy the OAuth 2.0 Client ID from the "Keys and tokens" page of your app at X.');
  const level = input.level ?? 'read';
  if (typeof level !== 'string' || !X_LEVELS.some((l) => l.id === level)) problems.push('The level must be one of off, read, write.');
  let checkMinutes = DEFAULT_CHECK_MINUTES;
  if (input.checkMinutes !== undefined && input.checkMinutes !== null && input.checkMinutes !== '') {
    const n = Number(input.checkMinutes);
    if (!Number.isInteger(n) || n < MIN_CHECK_MINUTES || n > MAX_CHECK_MINUTES) problems.push(`The time between two checks is a whole number of minutes, from ${MIN_CHECK_MINUTES} to ${MAX_CHECK_MINUTES}.`);
    else checkMinutes = n;
  }
  let monthlyLimitUsd = DEFAULT_MONTHLY_LIMIT_USD;
  if (input.monthlyLimitUsd !== undefined && input.monthlyLimitUsd !== null && input.monthlyLimitUsd !== '') {
    const n = dollars(input.monthlyLimitUsd, MAX_MONTHLY_LIMIT_USD);
    if (n === undefined) problems.push(`The spending limit is an amount in dollars, from 0 to ${MAX_MONTHLY_LIMIT_USD}. 0 means that no call that costs is made.`);
    else monthlyLimitUsd = n;
  }
  let prices: Prices | undefined;
  if (input.prices !== undefined && input.prices !== null) {
    if (!isObject(input.prices)) problems.push('The prices must be an object.');
    else {
      const out = { ...DEFAULT_PRICES };
      for (const k of Object.keys(input.prices)) if (!(USAGE_KINDS as readonly string[]).includes(k)) problems.push(`${k} is not a kind of use that has a price.`);
      for (const k of USAGE_KINDS) {
        if (input.prices[k] === undefined) continue;
        const n = dollars(input.prices[k], 100);
        if (n === undefined) problems.push(`The price of "${USAGE_WORDS[k]}" is an amount in dollars, from 0 to 100.`);
        else out[k] = n;
      }
      prices = out;
    }
  }
  if (problems.length > 0) return { ok: false, problems };
  return { ok: true, value: { name, clientId, level: level as XLevel, longPosts: input.longPosts === true, ownsApp: input.ownsApp !== false, checkMinutes, monthlyLimitUsd, prices } };
}

const TOP_KEYS = ['x_format', 'name', 'clientId', 'userId', 'username', 'level', 'scopes', 'signedInAt', 'endedAt', 'lastError', 'longPosts', 'ownsApp', 'spending', 'checkMinutes', 'createdAt', 'changedAt'];
const strOrNull = (v: unknown): v is string | null => v === null || typeof v === 'string';
const errOrNull = (v: unknown): boolean => v === null || (isObject(v) && typeof v.at === 'string' && typeof v.text === 'string');

/** Reads the text of an account file. `name` is the file name, which the account must have. */
export function parseXAccount(text: string, name: string): XChecked<XAccount> {
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch (err) {
    return { ok: false, problems: [`It is not valid JSON: ${err instanceof Error ? err.message : String(err)}`] };
  }
  if (!isObject(data)) return { ok: false, problems: ['It must hold one JSON object.'] };
  if (data.x_format !== X_FORMAT) return { ok: false, problems: [`It has x_format ${JSON.stringify(data.x_format)}. This program reads format ${X_FORMAT} only.`] };
  const problems: string[] = [];
  for (const k of Object.keys(data)) if (!TOP_KEYS.includes(k)) problems.push(`"${k}" is not a field of an account file.`);
  if (data.name !== name) problems.push(`Its name must be ${name}, the name of the file.`);
  if (typeof data.clientId !== 'string' || !CLIENT_ID_RE.test(data.clientId)) problems.push('clientId is missing or not valid.');
  if (!strOrNull(data.userId) || (typeof data.userId === 'string' && !/^\d{1,19}$/.test(data.userId))) problems.push('userId must be the digits of a user id, or null.');
  if (!strOrNull(data.username) || (typeof data.username === 'string' && !/^[A-Za-z0-9_]{1,15}$/.test(data.username))) problems.push('username must be a user name of X, or null.');
  if (typeof data.level !== 'string' || !X_LEVELS.some((l) => l.id === data.level)) problems.push('level must be one of off, read, write.');
  if (data.scopes !== null && !(Array.isArray(data.scopes) && data.scopes.every((x) => typeof x === 'string'))) problems.push('scopes must be a list of texts or null.');
  for (const k of ['signedInAt', 'endedAt', 'createdAt', 'changedAt']) if (!strOrNull(data[k])) problems.push(`${k} must be a text or null.`);
  if (!errOrNull(data.lastError)) problems.push('lastError must be {"at", "text"} or null.');
  if (typeof data.longPosts !== 'boolean' || typeof data.ownsApp !== 'boolean') problems.push('longPosts and ownsApp must be true or false.');
  const cm = data.checkMinutes;
  if (typeof cm !== 'number' || !Number.isInteger(cm) || cm < MIN_CHECK_MINUTES || cm > MAX_CHECK_MINUTES) problems.push(`checkMinutes must be a whole number from ${MIN_CHECK_MINUTES} to ${MAX_CHECK_MINUTES}.`);
  const sp = data.spending;
  if (!isObject(sp)) problems.push('spending must be an object.');
  else {
    for (const k of Object.keys(sp)) if (!['monthlyLimitUsd', 'prices', 'pricesDate'].includes(k)) problems.push(`"spending.${k}" is not a field of an account file.`);
    if (dollars(sp.monthlyLimitUsd, MAX_MONTHLY_LIMIT_USD) === undefined || typeof sp.monthlyLimitUsd !== 'number') problems.push(`spending.monthlyLimitUsd must be a number from 0 to ${MAX_MONTHLY_LIMIT_USD}.`);
    if (typeof sp.pricesDate !== 'string' || !DAY_RE.test(sp.pricesDate)) problems.push('spending.pricesDate must be a day, YYYY-MM-DD.');
    if (!isObject(sp.prices)) problems.push('spending.prices must be an object.');
    else {
      for (const k of Object.keys(sp.prices)) if (!(USAGE_KINDS as readonly string[]).includes(k)) problems.push(`"spending.prices.${k}" is not a kind of use.`);
      for (const k of USAGE_KINDS) if (typeof sp.prices[k] !== 'number' || dollars(sp.prices[k], 100) === undefined) problems.push(`spending.prices.${k} must be a number from 0 to 100.`);
    }
  }
  if (problems.length > 0) return { ok: false, problems };
  return { ok: true, value: data as unknown as XAccount };
}

export function xAccountText(a: XAccount): string {
  return `${JSON.stringify(a, null, 2)}\n`;
}

export function xAccountFileNames(paths: XPaths): string[] {
  if (!existsSync(paths.xAccountsDir)) return [];
  return readdirSync(paths.xAccountsDir)
    .filter((f) => f.endsWith('.json') && !f.startsWith('.'))
    .map((f) => f.slice(0, -'.json'.length))
    .sort();
}

export function readXAccount(paths: XPaths, name: string): StoredXAccount {
  const where = `library/integrations/x/${name}.json`;
  if (!isXAccountName(name)) return { ok: false, name, problem: `The file ${name}.json does not have the name of an account: lowercase letters, digits and underscores, at most ${MAX_ACCOUNT_NAME_CHARS} characters.` };
  const file = paths.xAccountFile(name);
  let st;
  try {
    st = lstatSync(file);
  } catch {
    return { ok: false, name, problem: `There is no file ${where}.` };
  }
  if (!st.isFile()) return { ok: false, name, problem: `${where} is not a regular file.` };
  if (st.size > MAX_X_FILE_BYTES) return { ok: false, name, problem: `${where} is larger than ${MAX_X_FILE_BYTES / 1024} KB.` };
  let text: string;
  try {
    text = readFileSync(file, 'utf8');
  } catch (err) {
    return { ok: false, name, problem: `${where} cannot be read: ${err instanceof Error ? err.message : String(err)}` };
  }
  const parsed = parseXAccount(text, name);
  if (!parsed.ok) return { ok: false, name, problem: `${where} is not valid: ${parsed.problems.join(' ')}` };
  return { ok: true, name, account: parsed.value };
}

/** Every account file, valid or not, in the order of their names. */
export function readXAccounts(paths: XPaths): StoredXAccount[] {
  let names: string[];
  try {
    names = xAccountFileNames(paths);
  } catch (err) {
    return [{ ok: false, name: 'x', problem: `The folder library/integrations/x/ cannot be read: ${err instanceof Error ? err.message : String(err)}` }];
  }
  return names.map((n) => readXAccount(paths, n));
}

/** Writes one account file to a temporary name and renames it, so it is never half written. */
export function writeXAccount(paths: XPaths, a: XAccount): void {
  // The file format has no field for a secret, and the check refuses any other field.
  const checked = parseXAccount(xAccountText(a), a.name);
  if (!checked.ok) throw new Error(`The account ${a.name} was not written: ${checked.problems.join(' ')}`);
  mkdirSync(paths.xAccountsDir, { recursive: true });
  const file = paths.xAccountFile(a.name);
  const tmp = `${file}.tmp-${process.pid}`;
  writeFileSync(tmp, xAccountText(a), { mode: 0o600 });
  renameSync(tmp, file);
}

export function removeXAccountFile(paths: XPaths, name: string): void {
  rmSync(paths.xAccountFile(name), { force: true });
}
