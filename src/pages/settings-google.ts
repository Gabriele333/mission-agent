import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import YAML from 'yaml';
import type { Harness } from '../harness/index.js';
import {
  checkAccountInput,
  clientSecretId,
  covers,
  emptyPush,
  GOOGLE_FORMAT,
  gmailAccountOf,
  gmailAction,
  gmailOperations,
  gmailToolId,
  GMAIL_CHANGE_OPERATIONS,
  GMAIL_TRIGGER_ID,
  isAccountName,
  MAX_ACCOUNT_NAME_CHARS,
  missingScopes,
  readAccount,
  redirectUriFor,
  removeAccountFile,
  scopeName,
  scopesFor,
  SERVICES,
  setUpPush,
  writeAccount,
  type GoogleAccount,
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
 * writes one row of the record of changes, which never holds a token or a secret.
 */

export interface GoogleRoutesOptions {
  now?: () => Date;
}

/** The path of the page of one account. */
export function accountPagePath(name: string): string {
  return `/settings/library/integrations/google/${name}`;
}

/** The operations of an account's Gmail tool, from the catalog, or from its level when the catalog does not have it. */
function opsOfAccount(h: Harness, a: GoogleAccount): ToolOperation[] {
  const id = gmailToolId(a.name);
  const fromCatalog = h.catalogs.tools.get(id)?.operations;
  if (fromCatalog !== undefined) return fromCatalog.map((o) => ({ action: o.action, effect: o.effect }));
  return gmailOperations(a.services.gmail ?? 'off').map((o) => ({ action: gmailAction(a.name, o.name), effect: o.effect }));
}

/** The missions that subscribe to the mail of an account, loaded or not. */
function subscribers(h: Harness, name: string): { id: string; name: string }[] {
  return h.registry
    .list()
    .filter((m) => m.triggers.some((t) => t.use === GMAIL_TRIGGER_ID && t.account === name))
    .map((m) => ({ id: m.id, name: displayName(m) }));
}

/** Removes the subscriptions of one account from a manifest file that does not load. */
function removeTriggersFromFile(file: string, account: string): boolean {
  const doc = YAML.parseDocument(readFileSync(file, 'utf8'));
  const triggers = YAML.isMap(doc.contents) ? doc.contents.get('triggers', true) : undefined;
  if (!YAML.isSeq(triggers)) return false;
  const before = triggers.items.length;
  triggers.items = triggers.items.filter((item) => !(YAML.isMap(item) && item.get('use') === GMAIL_TRIGGER_ID && item.get('account') === account));
  if (triggers.items.length === before) return false;
  const tmp = `${file}.tmp-${process.pid}`;
  writeFileSync(tmp, doc.toString());
  renameSync(tmp, file);
  return true;
}

/**
 * Removes the Gmail tool of an account, with the gates of its operations and the subscriptions to
 * its mail, from every manifest that has them. Returns the names of the missions that changed.
 */
async function unlistAccount(h: Harness, a: GoogleAccount): Promise<{ done: string[]; problems: string[] }> {
  const id = gmailToolId(a.name);
  const own = opsOfAccount(h, a);
  const catalog = operationsOf(h);
  const opsOf: OperationsOf = (t) => (t === id ? own : catalog(t));
  const allOff = actionsOf(own).map((action) => ({ action, state: 'off' as const }));
  const done: string[] = [];
  const problems: string[] = [];
  const loadedIds = new Set<string>();
  for (const v of h.registry.list()) {
    const listed = v.tools.includes(id);
    const subscribed = v.triggers.some((t) => t.use === GMAIL_TRIGGER_ID && t.account === a.name);
    if (!listed && !subscribed) continue;
    loadedIds.add(v.id);
    if (CODE_ONLY_SYSTEM_IDS.includes(v.id)) {
      problems.push(`${displayName(v)}: its manifest is part of the program.`);
      continue;
    }
    try {
      const base = convertLegacy(v, opsOf).manifest;
      const next = listed ? setToolAccess(base, id, opsOf, allOff) : base;
      const triggers = v.triggers.filter((t) => !(t.use === GMAIL_TRIGGER_ID && t.account === a.name));
      h.registry.edit(v.id, { tools: next.tools, gates: next.gates, triggers }, { systemFile: true });
      done.push(displayName(v));
      h.recordChange({ source: 'settings', section: 'integrations', action: 'unassign', target: v.id, summary: `Removed ${id}, the gates of its operations and the subscriptions to the mail of ${a.name} from ${displayName(v)}.` });
    } catch (err) {
      const detail = (err as { problems?: string[] }).problems;
      problems.push(`${displayName(v)}: ${detail !== undefined ? detail.join(' ') : errorText(err)}`);
    }
  }
  // A manifest that does not load is edited as a file.
  for (const m of manifestsOnDisk(h.paths)) {
    if (loadedIds.has(m.id)) continue;
    try {
      const a1 = m.tools.includes(id) ? removeToolFromFile(m.file, id, actionsOf(own), catalog) : false;
      const a2 = existsSync(m.file) ? removeTriggersFromFile(m.file, a.name) : false;
      if (a1 || a2) {
        done.push(m.name);
        h.recordChange({ source: 'settings', section: 'integrations', action: 'unassign', target: m.id, summary: `Removed ${id} and the subscriptions to the mail of ${a.name} from the file of ${m.name}.` });
      }
    } catch (err) {
      problems.push(`${m.name}: ${errorText(err)}`);
    }
  }
  h.registry.reload();
  if (done.length > 0) await h.missions.changed().catch(() => undefined);
  return { done, problems };
}

/** Sets the changing operations of an account to off in every mission, before the level drops to Read only. */
async function dropChangeAccess(h: Harness, a: GoogleAccount): Promise<{ done: string[]; problems: string[] }> {
  const id = gmailToolId(a.name);
  const own = opsOfAccount(h, a);
  const catalog = operationsOf(h);
  const opsOf: OperationsOf = (t) => (t === id ? own : catalog(t));
  const changing = GMAIL_CHANGE_OPERATIONS.map((op) => gmailAction(a.name, op)).filter((x) => own.some((o) => o.action === x));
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
      h.recordChange({ source: 'settings', section: 'integrations', action: 'access', target: v.id, summary: `Removed the access of ${displayName(v)} to the operations of ${id} that change something: Gmail of ${a.name} is now read only.` });
    } catch (err) {
      const detail = (err as { problems?: string[] }).problems;
      problems.push(`${displayName(v)}: ${detail !== undefined ? detail.join(' ') : errorText(err)}`);
    }
  }
  if (done.length > 0) await h.missions.changed().catch(() => undefined);
  return { done, problems };
}

export function googleRoutes(h: Harness, options: GoogleRoutesOptions = {}): PageRoute[] {
  const now = options.now ?? (() => new Date());
  const paths = h.paths;
  const g = () => h.google.integration.manager;
  const record = (action: string, target: string, summary: string) => h.recordChange({ source: 'settings', section: 'integrations', action, target, summary });
  /** One change of an account at a time. */
  const busy = new Set<string>();

  /** Why a name cannot be used: its tool id is taken, or the file exists. */
  function takenProblem(name: string): string | undefined {
    const id = gmailToolId(name);
    if (h.builtinToolIds().includes(id)) return `${id} is a tool that comes with the harness. Choose another name.`;
    const ownName = `gmail_${name}`;
    const folders = (dir: string) => {
      try {
        return toolFolderNames(dir);
      } catch {
        return [];
      }
    };
    if (isToolName(ownName) && (folders(paths.toolsDir).includes(ownName) || folders(paths.legacyToolsDir).includes(ownName) || folders(paths.archivedToolsDir).includes(ownName))) {
      return `An own tool has the id ${id}. Choose another name for the account.`;
    }
    if (h.catalogs.tools.get(id) !== undefined && g().get(name) === undefined) return `Another tool already has the id ${id}. Choose another name.`;
    if (existsSync(paths.googleAccountFile(name))) return `An account named ${name} exists already. Choose another name, or change that one.`;
    return undefined;
  }

  function redirectUri(): string | undefined {
    const port = h.google.port();
    return port === undefined ? undefined : redirectUriFor(port);
  }

  async function summary(a: GoogleAccount) {
    const st = g().state(a.name);
    const id = gmailToolId(a.name);
    const def = h.catalogs.tools.get(id);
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
      tool: { id, inCatalog: def !== undefined, blocked: def?.blocked ?? null, operations: opsOfAccount(h, a) },
      missions: missionsWithAccess(h, id),
      listedBy: missionsListing(h, id),
      subscribers: subscribers(h, a.name),
      watching: h.google.integration.gmailWatchers.watching().includes(a.name),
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
      else accounts.push({ name: s.name, state: 'broken', stateText: s.problem, broken: true, listedBy: isAccountName(s.name) ? missionsListing(h, gmailToolId(s.name)) : [] });
    }
    res.json({
      accounts,
      redirectUri: redirectUri() ?? null,
      maxNameChars: MAX_ACCOUNT_NAME_CHARS,
      services: SERVICES.map((s) => ({ id: s.id, title: s.title, levels: s.levels.map((l) => ({ id: l.id, title: l.label, scopes: l.scopes.map(scopeName) })) })),
    });
  };

  const getOne: RouteHandler = async (req, res) => {
    const a = current(req, res);
    if (a === undefined) return;
    const id = gmailToolId(a.name);
    res.json({ account: await summary(a), access: accessListing(h, id, opsOfAccount(h, a)), redirectUri: redirectUri() ?? null });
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
    record('google-new', gmailToolId(v.name), `Added the Google account ${v.name}, with ${SERVICES.map((s) => `${s.title} ${v.services[s.id]}`).join(', ')}${v.push.enabled ? ' and real-time push' : ''}.${secret !== '' ? ' Its client secret is in the Keychain.' : ''} It is not signed in yet.`);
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

  /** The return address of the sign-in: the root of this server. Google sends the browser here. */
  const getRoot: RouteHandler = async (req, res) => {
    const location = (to: string) => {
      res.raw.setHeader('Location', to);
      res.raw.writeHead(303, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.raw.end('See other');
    };
    if (!req.query.has('state') && !req.query.has('code') && !req.query.has('error')) return location('/settings');
    const r = await g().finishSignIn(req.query);
    if (r.account !== undefined) {
      record(r.ok ? 'google-sign-in' : 'google-sign-in-failed', gmailToolId(r.account), r.ok ? `Signed in the Google account ${r.account}.` : `The sign-in of the Google account ${r.account} failed: ${h.redact(r.text)}`);
      return location(accountPagePath(r.account));
    }
    // A sign-in that is not known here. The page of the accounts says why.
    location(`/settings/library/integrations?google=${encodeURIComponent('unknown')}`);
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
    const before = a.services.gmail ?? 'off';
    const after = v.services.gmail ?? 'off';
    const id = gmailToolId(a.name);
    // Fewer operations: the missions lose the access to the ones that go, after a confirmation.
    const losesAll = before !== 'off' && after === 'off';
    const losesChange = before === 'write' && after === 'read';
    const affected = losesAll ? missionsListing(h, id).map((m) => m.name).concat(subscribers(h, a.name).map((m) => m.name)) : losesChange ? missionsWithAccess(h, id).map((m) => m.name) : [];
    const names = [...new Set(affected)];
    if (names.length > 0 && body.confirm !== true) {
      return fail(
        res,
        409,
        losesAll
          ? `With Gmail off, these missions lose the Gmail tool of ${a.name} and their subscriptions to its mail: ${names.join(', ')}. Confirm to save.`
          : `With Read only, these missions lose the access to the operations that change something: ${names.join(', ')}. Confirm to save.`,
        { needsConfirm: true, missions: names },
      );
    }
    busy.add(a.name);
    try {
      let changed: string[] = [];
      if (losesAll) {
        const r = await unlistAccount(h, a);
        if (r.problems.length > 0) return fail(res, 409, 'Nothing was saved, because a mission could not be changed.', { problems: r.problems });
        changed = r.done;
      } else if (losesChange) {
        const r = await dropChangeAccess(h, a);
        if (r.problems.length > 0) return fail(res, 409, 'Nothing was saved, because a mission could not be changed.', { problems: r.problems });
        changed = r.done;
      }
      if (secret !== '') await h.secrets.set(clientSecretId(a.name), secret);
      if (body.clearClientSecret === true && secret === '') await h.secrets.delete(clientSecretId(a.name));
      const pushChanged = a.push.enabled !== v.push.enabled || a.push.project !== v.push.project || a.push.topic !== v.push.topic || a.push.subscription !== v.push.subscription || a.push.byHand !== v.push.byHand;
      const next: GoogleAccount = {
        ...a,
        clientId: v.clientId,
        services: v.services,
        checkSeconds: v.checkSeconds,
        push: pushChanged ? { ...emptyPush(), ...v.push } : a.push,
        changedAt: now().toISOString(),
      };
      writeAccount(paths, next);
      await h.google.reload();
      const needed = scopesFor(next.services, next.push.enabled).filter((s) => !(next.scopes ?? []).some((x) => covers(x, s)));
      const signInNote = next.signedInAt !== null && needed.length > 0 ? ` Sign in again to grant ${needed.map(scopeName).join(', ')}.` : '';
      record('google-edit', id, `Changed the Google account ${a.name}: ${SERVICES.map((s) => `${s.title} ${next.services[s.id]}`).join(', ')}, a check for new mail every ${next.checkSeconds} seconds, real-time push ${next.push.enabled ? 'on' : 'off'}.${changed.length > 0 ? ` Changed ${changed.join(', ')} first.` : ''}`);
      res.json({ ok: true, changed, note: `Saved.${signInNote}` });
    } catch (err) {
      fail(res, 500, `The account was not saved: ${h.redact(errorText(err))}`);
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
      record('google-push', gmailToolId(a.name), r.ok ? `Set up real-time push for the Google account ${a.name}.` : `The set-up of real-time push for ${a.name} failed: ${h.redact(r.steps.find((s) => !s.ok)?.text ?? '')}`);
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
    const id = gmailToolId(name);
    const using = [...new Set([...missionsListing(h, id).map((m) => m.name), ...subscribers(h, name).map((m) => m.name)])];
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
      record('google-disconnect', id, `Disconnected the Google account ${name}. ${revokeText} Its Keychain items and its file were removed.${unlisted.length > 0 ? ` Removed it from ${unlisted.join(', ')} first.` : ''}`);
      res.json({ ok: true, unlisted, revokeError: r.revokeError === null ? null : h.redact(r.revokeError) });
    } finally {
      busy.delete(name);
    }
  };

  return [
    { method: 'GET', path: '/', handler: getRoot },
    { method: 'GET', path: '/api/settings/google', handler: getList },
    { method: 'POST', path: '/api/settings/google/new', handler: postNew },
    { method: 'GET', path: '/api/settings/google/:name', handler: getOne },
    { method: 'POST', path: '/api/settings/google/:name/sign-in', handler: postSignIn },
    { method: 'POST', path: '/api/settings/google/:name/edit', handler: postEdit },
    { method: 'POST', path: '/api/settings/google/:name/push', handler: postPush },
    { method: 'POST', path: '/api/settings/google/:name/disconnect', handler: postDisconnect },
  ];
}

export { gmailAccountOf };
