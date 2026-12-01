import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import YAML from 'yaml';
import type { Harness } from '../harness/index.js';
import {
  checkAccountInput,
  clientSecretId,
  covers,
  DRIVE_BASE,
  DRIVE_CHANGED_TRIGGER_ID,
  driveToolId,
  FOLDER_LEVEL_WORDS,
  FOLDER_MIME,
  folderIdFrom,
  GoogleError,
  isFolderKey,
  isFolderLevel,
  MAX_DRIVE_FOLDERS,
  settingsFolders,
  settingsOf,
  SHORTCUT_MIME,
  type DriveFolder,
  type FolderLevel,
  emptyPush,
  GOOGLE_FORMAT,
  gmailAccountOf,
  isAccountName,
  MAX_ACCOUNT_NAME_CHARS,
  missingScopes,
  readAccount,
  redirectUriFor,
  removeAccountFile,
  scopeName,
  scopesFor,
  SERVICE_TOOLS,
  SERVICES,
  setUpPush,
  writeAccount,
  type GoogleAccount,
  type ServiceTool,
} from '../integrations/google/index.js';
import { actionsOf, convertLegacy, setToolAccess, type OperationsOf } from '../manifest/access.js';
import { CODE_ONLY_SYSTEM_IDS, displayName } from '../manifest/ids.js';
import type { RouteHandler, RouteRequest, RouteResponse } from '../server/index.js';
import { isToolName, toolFolderNames } from '../tools/own/index.js';
import type { Manifest, ToolOperation } from '../types.js';
import { bodyObject, errorText, fail } from './http.js';
import type { PageRoute } from './setup-routes.js';
import { operationsOf } from './tool-access.js';
import { accessListing, manifestsOnDisk, missionsListing, missionsWithAccess, removeToolFromFile } from './tool-missions.js';

/**
 * The routes of the Google accounts in Library, Integrations of the Settings page (§A.6). The user
 * acts in person, behind the page session of the local server. No model takes part, and no tool
 * of a run can reach these routes. A change takes effect at once, with no restart. Each change
 * writes one row of the record of changes, which never holds a token or a secret. Every service of
 * an account (Gmail, Google Calendar, Google Drive) is handled the same way, through `SERVICE_TOOLS`.
 * Google Drive also has the list of folders of the account: the harness keeps its tool to them,
 * because Google's token reaches the whole Drive.
 */

export interface GoogleRoutesOptions {
  now?: () => Date;
}

/** The path of the page of one account. */
export function accountPagePath(name: string): string {
  return `/settings/library/integrations/google/${name}`;
}

/** The target of a row of the record of changes about a whole account. */
function accountTarget(name: string): string {
  return `google:${name}`;
}

/** The operations of an account's tool of one service, from the catalog, or from its level when the catalog does not have it. */
function opsOfTool(h: Harness, a: GoogleAccount, st: ServiceTool): ToolOperation[] {
  const id = st.toolId(a.name);
  const fromCatalog = h.catalogs.tools.get(id)?.operations;
  if (fromCatalog !== undefined) return fromCatalog.map((o) => ({ action: o.action, effect: o.effect }));
  return st.operations(a.services[st.service.id] ?? 'off').map((o) => ({ action: st.action(a.name, o.name), effect: o.effect }));
}

/** Whether a subscription is to a trigger of these services for this account. */
function subscribesTo(t: { use: string; account?: unknown }, account: string, sts: readonly ServiceTool[]): boolean {
  return t.account === account && sts.some((st) => st.triggerIds.includes(t.use));
}

/** The missions that subscribe to a trigger of these services of an account, loaded or not. */
function subscribers(h: Harness, name: string, sts: readonly ServiceTool[] = SERVICE_TOOLS): { id: string; name: string }[] {
  return h.registry
    .list()
    .filter((m) => m.triggers.some((t) => subscribesTo(t, name, sts)))
    .map((m) => ({ id: m.id, name: displayName(m) }));
}

/** Removes the subscriptions of one account to these triggers from a manifest file that does not load. */
export function removeTriggersFromFile(file: string, account: string, triggerIds: readonly string[]): boolean {
  const doc = YAML.parseDocument(readFileSync(file, 'utf8'));
  const triggers = YAML.isMap(doc.contents) ? doc.contents.get('triggers', true) : undefined;
  if (!YAML.isSeq(triggers)) return false;
  const before = triggers.items.length;
  triggers.items = triggers.items.filter((item) => !(YAML.isMap(item) && triggerIds.includes(String(item.get('use'))) && item.get('account') === account));
  if (triggers.items.length === before) return false;
  const tmp = `${file}.tmp-${process.pid}`;
  writeFileSync(tmp, doc.toString());
  renameSync(tmp, file);
  return true;
}

/**
 * Removes the tools of some services of an account, with the gates of their operations and the
 * subscriptions to their triggers, from every manifest that has them. Returns the names of the
 * missions that changed.
 */
async function unlistAccount(h: Harness, a: GoogleAccount, sts: readonly ServiceTool[] = SERVICE_TOOLS): Promise<{ done: string[]; problems: string[] }> {
  const own = new Map(sts.map((st) => [st.toolId(a.name), opsOfTool(h, a, st)] as const));
  const ids = [...own.keys()];
  const triggerIds = sts.flatMap((st) => st.triggerIds);
  const catalog = operationsOf(h);
  const opsOf: OperationsOf = (t) => own.get(t) ?? catalog(t);
  const what = sts.map((st) => st.service.title).join(' and ');
  const done: string[] = [];
  const problems: string[] = [];
  const loadedIds = new Set<string>();
  for (const v of h.registry.list()) {
    const listed = ids.filter((id) => v.tools.includes(id));
    const subscribed = v.triggers.some((t) => subscribesTo(t, a.name, sts));
    if (listed.length === 0 && !subscribed) continue;
    loadedIds.add(v.id);
    if (CODE_ONLY_SYSTEM_IDS.includes(v.id)) {
      problems.push(`${displayName(v)}: its manifest is part of the program.`);
      continue;
    }
    try {
      let next = convertLegacy(v, opsOf).manifest;
      for (const id of listed) next = setToolAccess(next, id, opsOf, actionsOf(own.get(id) ?? []).map((action) => ({ action, state: 'off' as const })));
      const triggers = v.triggers.filter((t) => !subscribesTo(t, a.name, sts));
      h.registry.edit(v.id, { tools: next.tools, gates: next.gates, triggers }, { systemFile: true });
      done.push(displayName(v));
      h.recordChange({ source: 'settings', section: 'integrations', action: 'unassign', target: v.id, summary: `Removed ${listed.length > 0 ? listed.join(', ') : 'no tool'}, the gates of its operations and the subscriptions to the ${what} triggers of ${a.name} from ${displayName(v)}.` });
    } catch (err) {
      const detail = (err as { problems?: string[] }).problems;
      problems.push(`${displayName(v)}: ${detail !== undefined ? detail.join(' ') : errorText(err)}`);
    }
  }
  // A manifest that does not load is edited as a file.
  for (const m of manifestsOnDisk(h.paths)) {
    if (loadedIds.has(m.id)) continue;
    try {
      let changed = false;
      for (const id of ids) if (m.tools.includes(id) && removeToolFromFile(m.file, id, actionsOf(own.get(id) ?? []), catalog)) changed = true;
      if (existsSync(m.file) && removeTriggersFromFile(m.file, a.name, triggerIds)) changed = true;
      if (changed) {
        done.push(m.name);
        h.recordChange({ source: 'settings', section: 'integrations', action: 'unassign', target: m.id, summary: `Removed the ${what} tools of ${a.name} and the subscriptions to their triggers from the file of ${m.name}.` });
      }
    } catch (err) {
      problems.push(`${m.name}: ${errorText(err)}`);
    }
  }
  h.registry.reload();
  if (done.length > 0) await h.missions.changed().catch(() => undefined);
  return { done, problems };
}

/**
 * Lowers or removes folders of an account's Drive in every loaded mission that names them (§A.6), and
 * removes the subscriptions of `trigger:drive.changed` to a removed folder. A key that the account
 * drops leaves the manifests, so that a folder added later under the same key gives no access by
 * itself. `levels` maps each key to its new level, or to off for a removed folder.
 */
async function changeMissionFolders(h: Harness, account: string, levels: ReadonlyMap<string, FolderLevel | 'off'>, why: string): Promise<{ done: string[]; problems: string[] }> {
  const toolId = driveToolId(account);
  const done: string[] = [];
  const problems: string[] = [];
  for (const v of h.registry.list()) {
    const before = settingsFolders(v.toolSettings?.[toolId]);
    const after = new Map(before);
    for (const [k, level] of levels) {
      const had = before.get(k);
      if (had === undefined) continue;
      if (level === 'off') after.delete(k);
      else if (had === 'write' && level === 'read') after.set(k, 'read');
    }
    const dropped = [...levels].filter(([, l]) => l === 'off').map(([k]) => k);
    const triggers = v.triggers.filter((t) => !(t.use === DRIVE_CHANGED_TRIGGER_ID && t.account === account && dropped.includes(String(t.folder ?? ''))));
    const foldersChanged = [...before].some(([k, l]) => after.get(k) !== l);
    if (!foldersChanged && triggers.length === v.triggers.length) continue;
    if (CODE_ONLY_SYSTEM_IDS.includes(v.id)) {
      problems.push(`${displayName(v)}: its manifest is part of the program.`);
      continue;
    }
    try {
      const toolSettings = { ...(v.toolSettings ?? {}) };
      const next = settingsOf(after);
      if (next === undefined) delete toolSettings[toolId];
      else toolSettings[toolId] = next;
      h.registry.edit(v.id, { toolSettings, triggers }, { systemFile: true });
      done.push(displayName(v));
      h.recordChange({ source: 'settings', section: 'integrations', action: 'access', target: v.id, summary: `Changed the folders of ${displayName(v)} for ${toolId}: ${why}` });
    } catch (err) {
      const detail = (err as { problems?: string[] }).problems;
      problems.push(`${displayName(v)}: ${detail !== undefined ? detail.join(' ') : errorText(err)}`);
    }
  }
  if (done.length > 0) await h.missions.changed().catch(() => undefined);
  return { done, problems };
}

/** The loaded missions that name a folder of an account's Drive, with their level, or subscribe to changes in it. */
function folderUsers(h: Harness, account: string, key: string): { name: string; level: FolderLevel | null; subscribes: boolean }[] {
  const toolId = driveToolId(account);
  return h.registry
    .list()
    .map((v) => ({
      name: displayName(v),
      level: settingsFolders(v.toolSettings?.[toolId]).get(key) ?? null,
      subscribes: v.triggers.some((t) => t.use === DRIVE_CHANGED_TRIGGER_ID && t.account === account && t.folder === key),
    }))
    .filter((x) => x.level !== null || x.subscribes);
}

/** Sets the changing operations of one service of an account to off in every mission, before its level drops to Read only. */
async function dropChangeAccess(h: Harness, a: GoogleAccount, st: ServiceTool): Promise<{ done: string[]; problems: string[] }> {
  const id = st.toolId(a.name);
  const own = opsOfTool(h, a, st);
  const catalog = operationsOf(h);
  const opsOf: OperationsOf = (t) => (t === id ? own : catalog(t));
  const changing = st.changeOperations.map((op) => st.action(a.name, op)).filter((x) => own.some((o) => o.action === x));
  const done: string[] = [];
  const problems: string[] = [];
  for (const v of h.registry.list()) {
    if (!v.tools.includes(id) || !v.gates.some((g) => changing.includes(g.for))) continue;
    try {
      const base = convertLegacy(v, opsOf).manifest;
      // Every gate of a changing operation goes, a gate:deny too: the operation no longer exists.
      const next: Manifest = setToolAccess(base, id, opsOf, changing.map((action) => ({ action, state: 'off' as const })));
      const gates = next.gates.filter((g) => !changing.includes(g.for));
      h.registry.edit(v.id, { tools: next.tools, gates }, { systemFile: true });
      done.push(displayName(v));
      h.recordChange({ source: 'settings', section: 'integrations', action: 'access', target: v.id, summary: `Removed the access of ${displayName(v)} to the operations of ${id} that change something: ${st.service.title} of ${a.name} is now read only.` });
    } catch (err) {
      const detail = (err as { problems?: string[] }).problems;
      problems.push(`${displayName(v)}: ${detail !== undefined ? detail.join(' ') : errorText(err)}`);
    }
  }
  if (done.length > 0) await h.missions.changed().catch(() => undefined);
  return { done, problems };
}

/**
 * Finishes a sign-in with Google that came back to the root of this server (§A.6). The shared
 * route at the root (sign-in-return.ts) calls it for a state that no other integration knows.
 */
export async function finishGoogleSignIn(h: Harness, req: RouteRequest, location: (to: string) => void): Promise<void> {
  const r = await h.google.integration.manager.finishSignIn(req.query);
  if (r.account !== undefined) {
    h.recordChange({
      source: 'settings',
      section: 'integrations',
      action: r.ok ? 'google-sign-in' : 'google-sign-in-failed',
      target: accountTarget(r.account),
      summary: r.ok ? `Signed in the Google account ${r.account}.` : `The sign-in of the Google account ${r.account} failed: ${h.redact(r.text)}`,
    });
    return location(accountPagePath(r.account));
  }
  // A sign-in that is not known here. The page of the accounts says why.
  location(`/settings/library/integrations?google=${encodeURIComponent('unknown')}`);
}

export function googleRoutes(h: Harness, options: GoogleRoutesOptions = {}): PageRoute[] {
  const now = options.now ?? (() => new Date());
  const paths = h.paths;
  const g = () => h.google.integration.manager;
  const record = (action: string, target: string, summary: string) => h.recordChange({ source: 'settings', section: 'integrations', action, target, summary });
  /** One change of an account at a time. */
  const busy = new Set<string>();

  /** Why a name cannot be used: the tool id of one of its services is taken, or the file exists. */
  function takenProblem(name: string): string | undefined {
    const folders = (dir: string) => {
      try {
        return toolFolderNames(dir);
      } catch {
        return [];
      }
    };
    for (const st of SERVICE_TOOLS) {
      const id = st.toolId(name);
      if (h.builtinToolIds().includes(id)) return `${id} is a tool that comes with the harness. Choose another name.`;
      const ownName = id.slice('tool:'.length);
      if (isToolName(ownName) && (folders(paths.toolsDir).includes(ownName) || folders(paths.legacyToolsDir).includes(ownName) || folders(paths.archivedToolsDir).includes(ownName))) {
        return `An own tool has the id ${id}. Choose another name for the account.`;
      }
      if (h.catalogs.tools.get(id) !== undefined && g().get(name) === undefined) return `Another tool already has the id ${id}. Choose another name.`;
    }
    if (existsSync(paths.googleAccountFile(name))) return `An account named ${name} exists already. Choose another name, or change that one.`;
    return undefined;
  }

  function redirectUri(): string | undefined {
    const port = h.google.port();
    return port === undefined ? undefined : redirectUriFor(port);
  }

  /** The tool of each service of an account, with the missions that use it and subscribe to its triggers. */
  function toolsOf(a: GoogleAccount) {
    return SERVICE_TOOLS.map((st) => {
      const id = st.toolId(a.name);
      const def = h.catalogs.tools.get(id);
      const level = a.services[st.service.id] ?? 'off';
      return {
        service: st.service.id,
        title: st.service.title,
        level,
        id,
        inCatalog: def !== undefined,
        blocked: def?.blocked ?? null,
        operations: opsOfTool(h, a, st),
        triggers: st.triggerIds,
        readOperation: st.readOperation,
        missions: missionsWithAccess(h, id),
        listedBy: missionsListing(h, id),
        subscribers: subscribers(h, a.name, [st]),
      };
    });
  }

  /** Each item once, by id. */
  const unique = <T extends { id: string }>(items: T[]): T[] => items.filter((x, i) => items.findIndex((y) => y.id === x.id) === i);

  async function summary(a: GoogleAccount) {
    const st = g().state(a.name);
    const tools = toolsOf(a);
    return {
      name: a.name,
      clientId: a.clientId,
      hasClientSecret: await h.secrets.has(clientSecretId(a.name)).catch(() => false),
      address: a.address,
      services: SERVICES.map((s) => {
        const level = a.services[s.id] ?? 'off';
        const missing = missingScopes(s, level, a.scopes).map(scopeName);
        return { id: s.id, title: s.title, level, levelTitle: s.levels.find((l) => l.id === level)?.label ?? level, missing };
      }),
      scopes: a.scopes,
      wantedScopes: scopesFor(a.services, a.push.enabled),
      signedInAt: a.signedInAt,
      endedAt: a.endedAt,
      lastError: a.lastError,
      state: st.state,
      stateText: st.text,
      checkSeconds: a.checkSeconds,
      push: { ...a.push, unconfirmed: true },
      driveFolders: (a.driveFolders ?? []).map((f) => ({
        ...f,
        levelTitle: FOLDER_LEVEL_WORDS[f.level],
        // The level that applies: Read only on the service makes every folder read only.
        applies: (a.services.drive ?? 'off') === 'off' ? 'off' : a.services.drive === 'write' ? f.level : 'read',
        missions: folderUsers(h, a.name, f.key),
      })),
      maxDriveFolders: MAX_DRIVE_FOLDERS,
      tools,
      missions: unique(tools.flatMap((t) => t.missions)),
      listedBy: unique(tools.flatMap((t) => t.listedBy)),
      subscribers: subscribers(h, a.name),
      watching: h.google.integration.gmailWatchers.watching().includes(a.name),
      watchingCalendar: h.google.integration.calendarWatchers.changed.watching().includes(a.name) || h.google.integration.calendarWatchers.starting.watching().includes(a.name),
      watchingDrive: h.google.integration.driveWatchers.watching().includes(a.name),
      lastSignIn: g().lastSignIn(a.name) ?? null,
    };
  }

  function current(req: RouteRequest, res: RouteResponse): GoogleAccount | undefined {
    const name = req.params.name ?? '';
    if (!isAccountName(name)) {
      fail(res, 404, 'There is no Google account with this name.');
      return undefined;
    }
    const stored = readAccount(paths, name);
    if (!stored.ok) {
      fail(res, stored.problem.startsWith('There is no file') ? 404 : 409, stored.problem);
      return undefined;
    }
    return stored.account;
  }

  // ------------------------------------------------------------ reading

  const getList: RouteHandler = async (_req, res) => {
    await g().reload();
    const accounts = [];
    for (const s of g().list()) {
      if (s.ok) accounts.push(await summary(s.account));
      else accounts.push({ name: s.name, state: 'broken', stateText: s.problem, broken: true, listedBy: isAccountName(s.name) ? unique(SERVICE_TOOLS.flatMap((st) => missionsListing(h, st.toolId(s.name)))) : [] });
    }
    res.json({
      accounts,
      redirectUri: redirectUri() ?? null,
      maxNameChars: MAX_ACCOUNT_NAME_CHARS,
      services: SERVICES.map((s) => ({ id: s.id, title: s.title, levels: s.levels.map((l) => ({ id: l.id, title: l.label, scopes: l.scopes.map(scopeName) })) })),
    });
  };

  const getOne: RouteHandler = async (req, res) => {
    const name = req.params.name ?? '';
    if (!isAccountName(name)) return fail(res, 404, 'There is no Google account with this name.');
    const stored = readAccount(paths, name);
    if (!stored.ok) {
      if (stored.problem.startsWith('There is no file')) return fail(res, 404, stored.problem);
      return res.json({
        broken: {
          name,
          state: 'broken',
          stateText: stored.problem,
          broken: true,
          listedBy: unique(SERVICE_TOOLS.flatMap((st) => missionsListing(h, st.toolId(name)))),
          subscribers: subscribers(h, name),
        },
      });
    }
    const a = stored.account;
    // The access of the missions to the tool of each service, by tool id.
    const access = Object.fromEntries(SERVICE_TOOLS.map((st) => [st.toolId(a.name), accessListing(h, st.toolId(a.name), opsOfTool(h, a, st))]));
    res.json({ account: await summary(a), access, redirectUri: redirectUri() ?? null });
  };

  // ------------------------------------------------------------ changing

  const postNew: RouteHandler = async (req, res) => {
    const body = bodyObject(req.body);
    if (body === undefined) return fail(res, 400, 'The body must be a JSON object.');
    const checked = checkAccountInput(body, { needName: true });
    if (!checked.ok) return fail(res, 400, checked.problems.join(' '), { problems: checked.problems });
    const v = checked.value;
    const taken = takenProblem(v.name);
    if (taken !== undefined) return fail(res, 409, taken);
    const secret = typeof body.clientSecret === 'string' ? body.clientSecret.trim() : '';
    if (secret !== '' && (secret.length > 500 || /\s/.test(secret))) return fail(res, 400, 'The client secret has a space or is too long. Copy it again from the Google Cloud console.');
    const at = now().toISOString();
    const account: GoogleAccount = {
      google_format: GOOGLE_FORMAT,
      name: v.name,
      clientId: v.clientId,
      address: null,
      services: v.services,
      scopes: null,
      signedInAt: null,
      endedAt: null,
      lastError: null,
      checkSeconds: v.checkSeconds,
      push: { ...emptyPush(), ...v.push },
      createdAt: at,
      changedAt: at,
    };
    try {
      if (secret !== '') await h.secrets.set(clientSecretId(v.name), secret);
      writeAccount(paths, account);
    } catch (err) {
      return fail(res, 500, `The account was not saved: ${h.redact(errorText(err))}`);
    }
    await h.google.reload();
    record('google-new', accountTarget(v.name), `Added the Google account ${v.name}, with ${SERVICES.map((s) => `${s.title} ${v.services[s.id]}`).join(', ')}${v.push.enabled ? ' and real-time push' : ''}.${secret !== '' ? ' Its client secret is in the Keychain.' : ''} It is not signed in yet.`);
    res.json({ ok: true, name: v.name });
  };

  const postSignIn: RouteHandler = async (req, res) => {
    const a = current(req, res);
    if (a === undefined) return;
    const uri = redirectUri();
    if (uri === undefined) return fail(res, 503, 'The local server has no port yet.');
    try {
      const r = g().beginSignIn(a.name, uri);
      res.json({ ok: true, url: r.url, redirectUri: uri, scopes: r.scopes });
    } catch (err) {
      fail(res, 409, errorText(err));
    }
  };

  const postEdit: RouteHandler = async (req, res) => {
    const a = current(req, res);
    if (a === undefined) return;
    const body = bodyObject(req.body);
    if (body === undefined) return fail(res, 400, 'The body must be a JSON object.');
    if (busy.has(a.name)) return fail(res, 409, `The account ${a.name} is being changed now. Wait until it ends.`);
    const checked = checkAccountInput({ ...body, name: a.name }, { needName: false });
    if (!checked.ok) return fail(res, 400, checked.problems.join(' '), { problems: checked.problems });
    const v = checked.value;
    const secret = typeof body.clientSecret === 'string' ? body.clientSecret.trim() : '';
    if (secret !== '' && (secret.length > 500 || /\s/.test(secret))) return fail(res, 400, 'The client secret has a space or is too long. Copy it again from the Google Cloud console.');
    // Fewer operations: the missions lose the access to the ones that go, after a confirmation.
    const turnedOff = SERVICE_TOOLS.filter((st) => (a.services[st.service.id] ?? 'off') !== 'off' && (v.services[st.service.id] ?? 'off') === 'off');
    const lowered = SERVICE_TOOLS.filter((st) => a.services[st.service.id] === 'write' && v.services[st.service.id] === 'read');
    const texts: string[] = [];
    const affected: string[] = [];
    for (const st of turnedOff) {
      const names = [...new Set([...missionsListing(h, st.toolId(a.name)).map((m) => m.name), ...subscribers(h, a.name, [st]).map((m) => m.name)])];
      if (names.length === 0) continue;
      affected.push(...names);
      texts.push(`With ${st.service.title} off, these missions lose the ${st.service.title} tool of ${a.name} and their subscriptions to its ${st.triggerWords}: ${names.join(', ')}.`);
    }
    for (const st of lowered) {
      const names = missionsWithAccess(h, st.toolId(a.name)).map((m) => m.name);
      if (names.length === 0) continue;
      affected.push(...names);
      texts.push(`With ${st.service.title} read only, these missions lose the access to its operations that change something: ${names.join(', ')}.`);
    }
    const names = [...new Set(affected)];
    if (names.length > 0 && body.confirm !== true) {
      return fail(res, 409, `${texts.join(' ')} Confirm to save.`, { needsConfirm: true, missions: names });
    }
    busy.add(a.name);
    try {
      let changed: string[] = [];
      if (turnedOff.length > 0) {
        const r = await unlistAccount(h, a, turnedOff);
        if (r.problems.length > 0) return fail(res, 409, 'Nothing was saved, because a mission could not be changed.', { problems: r.problems });
        changed.push(...r.done);
      }
      for (const st of lowered) {
        const r = await dropChangeAccess(h, a, st);
        if (r.problems.length > 0) return fail(res, 409, 'Nothing was saved, because a mission could not be changed.', { problems: r.problems });
        changed.push(...r.done);
      }
      // Drive read only: every folder of the account becomes read only, and so does each mission's level on it.
      const driveLowered = lowered.some((st) => st.service.id === 'drive');
      if (driveLowered) {
        const levels = new Map((a.driveFolders ?? []).map((f) => [f.key, 'read' as const]));
        const r = await changeMissionFolders(h, a.name, levels, 'Google Drive of the account is now read only, so every folder is Read.');
        if (r.problems.length > 0) return fail(res, 409, 'Nothing was saved, because a mission could not be changed.', { problems: r.problems });
        changed.push(...r.done);
      }
      changed = [...new Set(changed)];
      if (secret !== '') await h.secrets.set(clientSecretId(a.name), secret);
      if (body.clearClientSecret === true && secret === '') await h.secrets.delete(clientSecretId(a.name));
      const pushChanged = a.push.enabled !== v.push.enabled || a.push.project !== v.push.project || a.push.topic !== v.push.topic || a.push.subscription !== v.push.subscription || a.push.byHand !== v.push.byHand;
      const next: GoogleAccount = {
        ...a,
        clientId: v.clientId,
        services: v.services,
        checkSeconds: v.checkSeconds,
        push: pushChanged ? { ...emptyPush(), ...v.push } : a.push,
        ...(a.driveFolders !== undefined ? { driveFolders: driveLowered ? a.driveFolders.map((f) => ({ ...f, level: 'read' as const })) : a.driveFolders } : {}),
        changedAt: now().toISOString(),
      };
      writeAccount(paths, next);
      h.google.integration.forgetFolders(a.name);
      await h.google.reload();
      const needed = scopesFor(next.services, next.push.enabled).filter((s) => !(next.scopes ?? []).some((x) => covers(x, s)));
      const signInNote = next.signedInAt !== null && needed.length > 0 ? ` Sign in again to grant ${needed.map(scopeName).join(', ')}: until then, the new level does not work.` : '';
      record('google-edit', accountTarget(a.name), `Changed the Google account ${a.name}: ${SERVICES.map((s) => `${s.title} ${next.services[s.id]}`).join(', ')}, a check for new mail, calendar changes and Drive changes every ${next.checkSeconds} seconds, real-time push ${next.push.enabled ? 'on' : 'off'}.${changed.length > 0 ? ` Changed ${changed.join(', ')} first.` : ''}`);
      res.json({ ok: true, changed, note: `Saved.${signInNote}` });
    } catch (err) {
      fail(res, 500, `The account was not saved: ${h.redact(errorText(err))}`);
    } finally {
      busy.delete(a.name);
    }
  };

  // ------------------------------------------------------------ the folders of Google Drive

  /** Saves a new list of folders of an account, and forgets the folders read from Google. */
  async function saveFolders(a: GoogleAccount, folders: DriveFolder[]): Promise<void> {
    const next: GoogleAccount = { ...a, driveFolders: folders, changedAt: now().toISOString() };
    if (folders.length === 0) delete next.driveFolders;
    writeAccount(paths, next);
    h.google.integration.forgetFolders(a.name);
    await h.google.reload();
  }

  /**
   * Adds a folder to the list of an account (§A.6), by a link to it or its id. The harness reads the
   * folder from Google with the account: it must exist, the account must see it, and it must be a
   * folder. A folder of a shared drive works the same way. Its name is the one that Google gives.
   */
  const postFolderAdd: RouteHandler = async (req, res) => {
    const a = current(req, res);
    if (a === undefined) return;
    const body = bodyObject(req.body);
    if (body === undefined) return fail(res, 400, 'The body must be {"folder": "<link or id>", "key": "<key>", "level": "read" | "write"}.');
    const level = a.services.drive ?? 'off';
    if (level === 'off') return fail(res, 409, 'Google Drive is off for this account. Set its level first, then add folders.');
    if (a.signedInAt === null || a.endedAt !== null) return fail(res, 409, 'Sign in the account first: the agent reads the folder from Google to check it.');
    const key = typeof body.key === 'string' ? body.key.trim() : '';
    if (!isFolderKey(key)) return fail(res, 400, 'The key must be 1 to 30 lowercase letters, digits and hyphens, starting with a letter, such as "invoices".');
    if (!isFolderLevel(body.level)) return fail(res, 400, 'The level must be read or write.');
    if (body.level === 'write' && level !== 'write') return fail(res, 400, 'Google Drive of this account is read only, so a folder can only be Read. Set Drive to Read and write first.');
    const id = typeof body.folder === 'string' ? folderIdFrom(body.folder) : undefined;
    if (id === undefined) return fail(res, 400, 'Give the link of the folder, copied from Google Drive, or its id.');
    const list = a.driveFolders ?? [];
    if (list.length >= MAX_DRIVE_FOLDERS) return fail(res, 409, `The account has ${MAX_DRIVE_FOLDERS} folders, the most it can have.`);
    if (list.some((f) => f.key === key)) return fail(res, 409, `The account has a folder with the key ${key} already. Choose another key.`);
    const same = list.find((f) => f.id === id);
    if (same !== undefined) return fail(res, 409, `This folder is in the list already, with the key ${same.key}.`);
    if (busy.has(a.name)) return fail(res, 409, `The account ${a.name} is being changed now. Wait until it ends.`);
    busy.add(a.name);
    try {
      let f: { id?: string; name?: string; mimeType?: string; driveId?: string; trashed?: boolean };
      try {
        f = (await g().request(a.name, { method: 'GET', url: `${DRIVE_BASE}/files/${encodeURIComponent(id)}`, query: { supportsAllDrives: true, fields: 'id,name,mimeType,driveId,trashed' } })) as typeof f;
      } catch (err) {
        if (err instanceof GoogleError && (err.status === 404 || err.status === 400)) return fail(res, 404, 'Google Drive has no folder with this id that the account can see. Check the link, and that the folder is shared with the account.');
        return fail(res, 502, `The folder could not be read from Google: ${h.redact(errorText(err))}`);
      }
      if (f.mimeType === SHORTCUT_MIME) return fail(res, 400, 'This is a shortcut. Add the folder that it leads to.');
      if (f.mimeType !== FOLDER_MIME) return fail(res, 400, 'This is a file, not a folder. Give the link of a folder.');
      if (f.trashed === true) return fail(res, 400, 'This folder is in the trash of Google Drive.');
      const folder: DriveFolder = { key, id: f.id ?? id, name: (f.name ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').slice(0, 300), level: body.level, driveId: f.driveId ?? null };
      await saveFolders(a, [...list, folder]);
      record('google-folder', accountTarget(a.name), `Added the folder ${key} of Google Drive to the account ${a.name}, with the level ${FOLDER_LEVEL_WORDS[folder.level]}${folder.driveId !== null ? ', in a shared drive' : ''}. No mission has it yet.`);
      res.json({ ok: true, folder });
    } finally {
      busy.delete(a.name);
    }
  };

  /**
   * Changes the level of a folder of an account, or removes it (§A.6). A lower level or a removal
   * applies at once to every mission: a mission keeps at most the new level, and a removed key
   * leaves the manifests with the subscriptions to changes in that folder. When missions are
   * affected, the page confirms first.
   */
  const postFolderSet: RouteHandler = async (req, res) => {
    const a = current(req, res);
    if (a === undefined) return;
    const body = bodyObject(req.body);
    const key = typeof body?.key === 'string' ? body.key : '';
    const list = a.driveFolders ?? [];
    const folder = list.find((f) => f.key === key);
    if (body === undefined || folder === undefined) return fail(res, 404, `The account ${a.name} has no folder with the key ${key}.`);
    const wanted = body.level;
    if (wanted !== 'off' && !isFolderLevel(wanted)) return fail(res, 400, 'The level must be off (remove the folder), read or write.');
    if (wanted === folder.level) return res.json({ ok: true, unchanged: true });
    if (wanted === 'write' && a.services.drive !== 'write') return fail(res, 400, 'Google Drive of this account is read only, so a folder can only be Read. Set Drive to Read and write first.');
    const users = folderUsers(h, a.name, key).filter((u) => wanted === 'off' || u.level === 'write');
    if (users.length > 0 && body.confirm !== true) {
      const text =
        wanted === 'off'
          ? `These missions lose the folder ${key}, and their subscriptions to changes in it: ${users.map((u) => u.name).join(', ')}.`
          : `These missions can only read the folder ${key} from now on: ${users.map((u) => u.name).join(', ')}.`;
      return fail(res, 409, `${text} Confirm to save.`, { needsConfirm: true, missions: users.map((u) => u.name) });
    }
    if (busy.has(a.name)) return fail(res, 409, `The account ${a.name} is being changed now. Wait until it ends.`);
    busy.add(a.name);
    try {
      let changed: string[] = [];
      if (users.length > 0) {
        const why = wanted === 'off' ? `the account ${a.name} no longer has the folder ${key}.` : `the account ${a.name} allows only Read on the folder ${key} now.`;
        const r = await changeMissionFolders(h, a.name, new Map([[key, wanted]]), why);
        if (r.problems.length > 0) return fail(res, 409, 'Nothing was saved, because a mission could not be changed.', { problems: r.problems });
        changed = r.done;
      }
      const next = wanted === 'off' ? list.filter((f) => f.key !== key) : list.map((f) => (f.key === key ? { ...f, level: wanted } : f));
      await saveFolders(a, next);
      record(
        'google-folder',
        accountTarget(a.name),
        wanted === 'off'
          ? `Removed the folder ${key} of Google Drive from the account ${a.name}.${changed.length > 0 ? ` Removed it from ${changed.join(', ')} first.` : ''}`
          : `Set the folder ${key} of Google Drive of the account ${a.name} to ${FOLDER_LEVEL_WORDS[wanted]}.${changed.length > 0 ? ` Lowered it in ${changed.join(', ')} first.` : ''}`,
      );
      res.json({ ok: true, changed });
    } finally {
      busy.delete(a.name);
    }
  };

  const postPush: RouteHandler = async (req, res) => {
    const a = current(req, res);
    if (a === undefined) return;
    if (busy.has(a.name)) return fail(res, 409, `The account ${a.name} is being changed now. Wait until it ends.`);
    busy.add(a.name);
    try {
      const r = await setUpPush(g(), a.name, now);
      record('google-push', accountTarget(a.name), r.ok ? `Set up real-time push for the Google account ${a.name}.` : `The set-up of real-time push for ${a.name} failed: ${h.redact(r.steps.find((s) => !s.ok)?.text ?? '')}`);
      h.google.integration.gmailWatchers.wake(a.name);
      res.json({ ok: r.ok, steps: r.steps.map((s) => ({ ...s, text: h.redact(s.text) })) });
    } finally {
      busy.delete(a.name);
    }
  };

  const postDisconnect: RouteHandler = async (req, res) => {
    const name = req.params.name ?? '';
    if (!isAccountName(name) || !existsSync(paths.googleAccountFile(name))) return fail(res, 404, `There is no Google account named ${name}.`);
    const body = bodyObject(req.body);
    if (body?.name !== name) return fail(res, 400, `Type the name of the account, ${name}, to disconnect it.`);
    if (busy.has(name)) return fail(res, 409, `The account ${name} is being changed now. Wait until it ends.`);
    const stored = readAccount(paths, name);
    const using = [...new Set([...SERVICE_TOOLS.flatMap((st) => missionsListing(h, st.toolId(name))).map((m) => m.name), ...subscribers(h, name).map((m) => m.name)])];
    if (using.length > 0 && body.alsoFromMissions !== true) {
      return fail(res, 409, `The account ${name} is used by ${using.join(', ')}. Choose "also remove it from these missions", or change those missions first.`, { missions: using });
    }
    busy.add(name);
    try {
      let unlisted: string[] = [];
      if (using.length > 0 && stored.ok) {
        const r = await unlistAccount(h, stored.account);
        if (r.problems.length > 0) return fail(res, 409, 'The account was not disconnected, because a mission could not be changed.', { problems: r.problems });
        unlisted = r.done;
      }
      const r = await g().disconnect(name);
      removeAccountFile(paths, name);
      h.google.forget(name);
      await h.google.reload();
      const revokeText = r.revokeError === null ? 'Google revoked its access.' : `Google did not confirm the revoke: ${h.redact(r.revokeError)}. Remove the access of the app in your Google account settings.`;
      record('google-disconnect', accountTarget(name), `Disconnected the Google account ${name}. ${revokeText} Its Keychain items and its file were removed.${unlisted.length > 0 ? ` Removed it from ${unlisted.join(', ')} first.` : ''}`);
      res.json({ ok: true, unlisted, revokeError: r.revokeError === null ? null : h.redact(r.revokeError) });
    } finally {
      busy.delete(name);
    }
  };

  return [
    { method: 'GET', path: '/api/settings/google', handler: getList },
    { method: 'POST', path: '/api/settings/google/new', handler: postNew },
    { method: 'GET', path: '/api/settings/google/:name', handler: getOne },
    { method: 'POST', path: '/api/settings/google/:name/sign-in', handler: postSignIn },
    { method: 'POST', path: '/api/settings/google/:name/edit', handler: postEdit },
    { method: 'POST', path: '/api/settings/google/:name/push', handler: postPush },
    { method: 'POST', path: '/api/settings/google/:name/drive-folders/add', handler: postFolderAdd },
    { method: 'POST', path: '/api/settings/google/:name/drive-folders/set', handler: postFolderSet },
    { method: 'POST', path: '/api/settings/google/:name/disconnect', handler: postDisconnect },
  ];
}

export { gmailAccountOf };
