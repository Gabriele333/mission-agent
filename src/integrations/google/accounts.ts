import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import type { Paths } from '../../paths.js';
import { folderListProblems, type DriveFolder } from './drive/folders.js';
import { SERVICES } from './services.js';

/**
 * The Google accounts that the user connects (§A.6). Each one is a JSON file,
 * `library/integrations/google/<name>.json`, in the agent's root folder. A file holds the name, the
 * client id of the user's own sign-in app, the mail address of the account, the level of each
 * service, the scopes that Google granted, the push settings, and the folders of Google Drive that
 * the agent may reach. It never holds a secret: the
 * refresh token and the client secret are in the Keychain, and the access token is in memory only.
 * No run can read `library/`.
 */

export const GOOGLE_FORMAT = 1;
/** An account name: a letter, then letters, digits and underscores. */
export const ACCOUNT_NAME_RE = /^[a-z][a-z0-9_]{0,29}$/;
/**
 * The longest account name. The SDK names an operation `mcp__gmail_<account>__save_attachment` or
 * `mcp__calendar_<account>__list_calendars`, and a tool name of the model has at most 64
 * characters. The longest of these, with 30 characters for the account, has 60.
 */
export const MAX_ACCOUNT_NAME_CHARS = 30;
export const MAX_FILE_BYTES = 256 * 1024;
export const DEFAULT_CHECK_SECONDS = 60;
export const MIN_CHECK_SECONDS = 30;
export const MAX_CHECK_SECONDS = 3600;

const CLIENT_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{4,299}$/;
/** A Google Cloud project id, as Google writes its rule: 6 to 30 characters. */
const PROJECT_RE = /^[a-z][a-z0-9-]{4,28}[a-z0-9]$/;
/** A Pub/Sub topic or subscription name: 3 to 255 characters, starting with a letter. */
const PUBSUB_NAME_RE = /^[A-Za-z][A-Za-z0-9._~+%-]{2,254}$/;

export interface PushStep {
  step: string;
  ok: boolean;
  text: string;
}

export interface PushSettings {
  enabled: boolean;
  /** The Google Cloud project id. */
  project: string;
  /** The topic name, without `projects/<project>/topics/`. */
  topic: string;
  /** The subscription name, without `projects/<project>/subscriptions/`. */
  subscription: string;
  /** True when the user made the topic and the subscription by hand: the set-up only calls watch. */
  byHand: boolean;
  /** When the last set-up went through every step. */
  setUpAt: string | null;
  /** When `watch` last worked, and when Google stops sending if it is not called again. */
  watchedAt: string | null;
  watchExpiration: string | null;
  /** The steps of the last set-up, with their results. */
  steps: PushStep[];
  /** The last error of push, from the set-up, the pull or the renewal. Push is not used while it is set. */
  error: { at: string; text: string } | null;
}

export interface GoogleAccount {
  google_format: number;
  name: string;
  clientId: string;
  /** The mail address of the account, read from Google after the sign-in. */
  address: string | null;
  /** The level of each service, by service id, such as `{"gmail": "read"}`. */
  services: Record<string, string>;
  /** The scopes that Google granted at the last sign-in. Null before the first sign-in. */
  scopes: string[] | null;
  signedInAt: string | null;
  /** Set when Google refused to renew the access: the user must sign in again. */
  endedAt: string | null;
  /** The last error of the account, such as a renewal that failed for another reason. */
  lastError: { at: string; text: string } | null;
  /** Seconds between two checks for new mail, for calendar changes and for Drive changes. */
  checkSeconds: number;
  push: PushSettings;
  /**
   * The folders of Google Drive that the agent may reach at all (§A.6). Left out of a file written
   * before version 0.2.14, which means none.
   */
  driveFolders?: DriveFolder[];
  createdAt: string;
  changedAt: string;
}

export type Checked<T> = { ok: true; value: T } | { ok: false; problems: string[] };

export type StoredAccount = { ok: true; name: string; account: GoogleAccount } | { ok: false; name: string; problem: string };

type GooglePaths = Pick<Paths, 'googleAccountsDir' | 'googleAccountFile'>;

const isObject = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);

export function isAccountName(name: unknown): name is string {
  return typeof name === 'string' && ACCOUNT_NAME_RE.test(name);
}

/** The credential id of the refresh token of an account. */
export function refreshTokenId(name: string): string {
  return `credential:google_${name}.refresh_token`;
}

/** The credential id of the client secret of an account. */
export function clientSecretId(name: string): string {
  return `credential:google_${name}.client_secret`;
}

/** The label that the redactor writes for the access token of an account. It is never stored. */
export function accessTokenLabel(name: string): string {
  return `credential:google_${name}.access_token`;
}

export function emptyPush(): PushSettings {
  return { enabled: false, project: '', topic: '', subscription: '', byHand: false, setUpAt: null, watchedAt: null, watchExpiration: null, steps: [], error: null };
}

/** The default names of the topic and the subscription of an account. */
export function defaultPushNames(name: string): { topic: string; subscription: string } {
  return { topic: `mission-agent-gmail-${name.replace(/_/g, '-')}`, subscription: `mission-agent-gmail-${name.replace(/_/g, '-')}` };
}

/** What the user types in the form of a new account or of a change. */
export interface AccountInput {
  name?: unknown;
  clientId?: unknown;
  services?: unknown;
  checkSeconds?: unknown;
  push?: unknown;
}

/** Checks the form. Returns the parts of an account that the form sets. */
export function checkAccountInput(input: AccountInput, options: { needName: boolean }): Checked<Pick<GoogleAccount, 'clientId' | 'services' | 'checkSeconds'> & { name: string; push: Pick<PushSettings, 'enabled' | 'project' | 'topic' | 'subscription' | 'byHand'> }> {
  const problems: string[] = [];
  const name = typeof input.name === 'string' ? input.name.trim() : '';
  if (options.needName && !isAccountName(name)) {
    problems.push(`The name must be lowercase letters, digits and underscores, start with a letter, and have at most ${MAX_ACCOUNT_NAME_CHARS} characters.`);
  }
  const clientId = typeof input.clientId === 'string' ? input.clientId.trim() : '';
  if (!CLIENT_ID_RE.test(clientId)) problems.push('The client id is missing or has a character that a client id does not have. Copy it from the Google Cloud console: it ends with .apps.googleusercontent.com.');
  const services: Record<string, string> = {};
  const given = isObject(input.services) ? input.services : {};
  for (const key of Object.keys(given)) if (!SERVICES.some((s) => s.id === key)) problems.push(`${key} is not a service of a Google account here.`);
  for (const s of SERVICES) {
    const v = given[s.id] ?? 'off';
    if (typeof v !== 'string' || !s.levels.some((l) => l.id === v)) problems.push(`The level of ${s.title} must be one of ${s.levels.map((l) => l.id).join(', ')}.`);
    else services[s.id] = v;
  }
  if (Object.values(services).every((v) => v === 'off')) problems.push('Choose a level for at least one service. An account with every service off gives nothing.');
  let checkSeconds = DEFAULT_CHECK_SECONDS;
  if (input.checkSeconds !== undefined && input.checkSeconds !== null && input.checkSeconds !== '') {
    const n = Number(input.checkSeconds);
    if (!Number.isInteger(n) || n < MIN_CHECK_SECONDS || n > MAX_CHECK_SECONDS) problems.push(`The time between two checks for new mail, calendar changes and Drive changes is a whole number of seconds, from ${MIN_CHECK_SECONDS} to ${MAX_CHECK_SECONDS}.`);
    else checkSeconds = n;
  }
  const p = isObject(input.push) ? input.push : {};
  const enabled = p.enabled === true;
  const project = typeof p.project === 'string' ? p.project.trim() : '';
  const defaults = defaultPushNames(isAccountName(name) ? name : 'account');
  const topic = typeof p.topic === 'string' && p.topic.trim() !== '' ? p.topic.trim() : defaults.topic;
  const subscription = typeof p.subscription === 'string' && p.subscription.trim() !== '' ? p.subscription.trim() : defaults.subscription;
  if (enabled) {
    if (services.gmail === 'off' || services.gmail === undefined) problems.push('Real-time push is for Gmail. Choose a level for Gmail, or leave push off.');
    if (!PROJECT_RE.test(project)) problems.push('The Google Cloud project id is missing or not valid. It has 6 to 30 lowercase letters, digits and hyphens, and starts with a letter.');
    for (const [what, v] of [['topic', topic], ['subscription', subscription]] as const) {
      if (!PUBSUB_NAME_RE.test(v) || v.toLowerCase().startsWith('goog')) problems.push(`The ${what} name is not valid. It has 3 to 255 characters, starts with a letter, and does not start with "goog".`);
    }
  }
  if (problems.length > 0) return { ok: false, problems };
  return { ok: true, value: { name, clientId, services, checkSeconds, push: { enabled, project, topic, subscription, byHand: p.byHand === true } } };
}

const TOP_KEYS = ['google_format', 'name', 'clientId', 'address', 'services', 'scopes', 'signedInAt', 'endedAt', 'lastError', 'checkSeconds', 'push', 'driveFolders', 'createdAt', 'changedAt'];
const PUSH_KEYS = ['enabled', 'project', 'topic', 'subscription', 'byHand', 'setUpAt', 'watchedAt', 'watchExpiration', 'steps', 'error'];

const strOrNull = (v: unknown): v is string | null => v === null || typeof v === 'string';
const errOrNull = (v: unknown): boolean => v === null || (isObject(v) && typeof v.at === 'string' && typeof v.text === 'string');

/** Reads the text of an account file. `name` is the file name, which the account must have. */
export function parseAccount(text: string, name: string): Checked<GoogleAccount> {
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch (err) {
    return { ok: false, problems: [`It is not valid JSON: ${err instanceof Error ? err.message : String(err)}`] };
  }
  if (!isObject(data)) return { ok: false, problems: ['It must hold one JSON object.'] };
  if (data.google_format !== GOOGLE_FORMAT) return { ok: false, problems: [`It has google_format ${JSON.stringify(data.google_format)}. This program reads format ${GOOGLE_FORMAT} only.`] };
  const problems: string[] = [];
  for (const k of Object.keys(data)) if (!TOP_KEYS.includes(k)) problems.push(`"${k}" is not a field of an account file.`);
  if (data.name !== name) problems.push(`Its name must be ${name}, the name of the file.`);
  if (typeof data.clientId !== 'string' || !CLIENT_ID_RE.test(data.clientId)) problems.push('clientId is missing or not valid.');
  if (!strOrNull(data.address)) problems.push('address must be a text or null.');
  if (!isObject(data.services)) problems.push('services must be an object.');
  else {
    for (const [k, v] of Object.entries(data.services)) {
      const s = SERVICES.find((x) => x.id === k);
      if (s === undefined) problems.push(`services.${k} is not a service.`);
      else if (typeof v !== 'string' || !s.levels.some((l) => l.id === v)) problems.push(`services.${k} must be one of ${s.levels.map((l) => l.id).join(', ')}.`);
    }
  }
  if (data.scopes !== null && !(Array.isArray(data.scopes) && data.scopes.every((x) => typeof x === 'string'))) problems.push('scopes must be a list of texts or null.');
  for (const k of ['signedInAt', 'endedAt', 'createdAt', 'changedAt']) if (!strOrNull(data[k])) problems.push(`${k} must be a text or null.`);
  if (!errOrNull(data.lastError)) problems.push('lastError must be {"at", "text"} or null.');
  const cs = data.checkSeconds;
  if (typeof cs !== 'number' || !Number.isInteger(cs) || cs < MIN_CHECK_SECONDS || cs > MAX_CHECK_SECONDS) problems.push(`checkSeconds must be a whole number from ${MIN_CHECK_SECONDS} to ${MAX_CHECK_SECONDS}.`);
  const p = data.push;
  if (!isObject(p)) problems.push('push must be an object.');
  else {
    for (const k of Object.keys(p)) if (!PUSH_KEYS.includes(k)) problems.push(`"push.${k}" is not a field of an account file.`);
    if (typeof p.enabled !== 'boolean' || typeof p.byHand !== 'boolean') problems.push('push.enabled and push.byHand must be true or false.');
    for (const k of ['project', 'topic', 'subscription']) if (typeof p[k] !== 'string') problems.push(`push.${k} must be a text.`);
    for (const k of ['setUpAt', 'watchedAt', 'watchExpiration']) if (!strOrNull(p[k])) problems.push(`push.${k} must be a text or null.`);
    if (!Array.isArray(p.steps) || !p.steps.every((x) => isObject(x) && typeof x.step === 'string' && typeof x.ok === 'boolean' && typeof x.text === 'string')) problems.push('push.steps must be a list of {"step", "ok", "text"}.');
    if (!errOrNull(p.error)) problems.push('push.error must be {"at", "text"} or null.');
  }
  if (data.driveFolders !== undefined) problems.push(...folderListProblems(data.driveFolders));
  if (problems.length > 0) return { ok: false, problems };
  return { ok: true, value: data as unknown as GoogleAccount };
}

export function accountText(a: GoogleAccount): string {
  return `${JSON.stringify(a, null, 2)}\n`;
}

/** The names of the account files, sorted. */
export function accountFileNames(paths: GooglePaths): string[] {
  if (!existsSync(paths.googleAccountsDir)) return [];
  return readdirSync(paths.googleAccountsDir)
    .filter((f) => f.endsWith('.json') && !f.startsWith('.'))
    .map((f) => f.slice(0, -'.json'.length))
    .sort();
}

export function readAccount(paths: GooglePaths, name: string): StoredAccount {
  const where = `library/integrations/google/${name}.json`;
  if (!isAccountName(name)) return { ok: false, name, problem: `The file ${name}.json does not have the name of an account: lowercase letters, digits and underscores, at most ${MAX_ACCOUNT_NAME_CHARS} characters.` };
  const file = paths.googleAccountFile(name);
  let st;
  try {
    st = lstatSync(file);
  } catch {
    return { ok: false, name, problem: `There is no file ${where}.` };
  }
  if (!st.isFile()) return { ok: false, name, problem: `${where} is not a regular file.` };
  if (st.size > MAX_FILE_BYTES) return { ok: false, name, problem: `${where} is larger than ${MAX_FILE_BYTES / 1024} KB.` };
  let text: string;
  try {
    text = readFileSync(file, 'utf8');
  } catch (err) {
    return { ok: false, name, problem: `${where} cannot be read: ${err instanceof Error ? err.message : String(err)}` };
  }
  const parsed = parseAccount(text, name);
  if (!parsed.ok) return { ok: false, name, problem: `${where} is not valid: ${parsed.problems.join(' ')}` };
  return { ok: true, name, account: parsed.value };
}

/** Every account file, valid or not, in the order of their names. */
export function readAccounts(paths: GooglePaths): StoredAccount[] {
  let names: string[];
  try {
    names = accountFileNames(paths);
  } catch (err) {
    return [{ ok: false, name: 'google', problem: `The folder library/integrations/google/ cannot be read: ${err instanceof Error ? err.message : String(err)}` }];
  }
  return names.map((n) => readAccount(paths, n));
}

/** Writes one account file to a temporary name and renames it, so it is never half written. */
export function writeAccount(paths: GooglePaths, a: GoogleAccount): void {
  // The file format has no field for a secret, and the check refuses any other field.
  const checked = parseAccount(accountText(a), a.name);
  if (!checked.ok) throw new Error(`The account ${a.name} was not written: ${checked.problems.join(' ')}`);
  mkdirSync(paths.googleAccountsDir, { recursive: true });
  const file = paths.googleAccountFile(a.name);
  const tmp = `${file}.tmp-${process.pid}`;
  writeFileSync(tmp, accountText(a), { mode: 0o600 });
  renameSync(tmp, file);
}

export function removeAccountFile(paths: GooglePaths, name: string): void {
  rmSync(paths.googleAccountFile(name), { force: true });
}
