import { existsSync } from 'node:fs';
import type { Harness } from '../harness/index.js';
import {
  checkXAccountInput,
  costOf,
  defaultSpending,
  DEFAULT_PRICES,
  DEFAULT_PRICES_DATE,
  isXAccountName,
  MAX_CHECK_MINUTES,
  MAX_X_ACCOUNT_NAME_CHARS,
  MIN_CHECK_MINUTES,
  missingXScopes,
  readXAccount,
  removeXAccountFile,
  totalOf,
  USAGE_KINDS,
  USAGE_WORDS,
  writeXAccount,
  xClientSecretId,
  xScopesFor,
  X_FORMAT,
  X_LEVELS,
  X_POSTS_TOOL,
  X_POST_TRIGGER_ID,
  CHECKS_USER,
  SIGN_IN_USER,
  type Counts,
  type XAccount,
} from '../integrations/x/index.js';
import { redirectUriFor } from '../integrations/oauth.js';
import { actionsOf, convertLegacy, setToolAccess, type OperationsOf } from '../manifest/access.js';
import { CODE_ONLY_SYSTEM_IDS, displayName } from '../manifest/ids.js';
import type { RouteHandler, RouteRequest, RouteResponse } from '../server/index.js';
import { isToolName, toolFolderNames } from '../tools/own/index.js';
import type { ToolOperation } from '../types.js';
import { bodyObject, errorText, fail } from './http.js';
import { removeTriggersFromFile } from './settings-google.js';
import type { PageRoute } from './setup-routes.js';
import { operationsOf } from './tool-access.js';
import { accessListing, manifestsOnDisk, missionsListing, missionsWithAccess, removeToolFromFile } from './tool-missions.js';

/**
 * The routes of the X (Twitter) accounts in Library, Integrations of the Settings page (§A.7). The
 * user acts in person, behind the page session of the local server. No model takes part, and no
 * tool of a run can reach these routes. A change takes effect at once, with no restart. Each change
 * writes one row of the record of changes, which never holds a token or a secret.
 */

export interface XRoutesOptions {
  now?: () => Date;
}

export function xAccountPagePath(name: string): string {
  return `/settings/library/integrations/x/${name}`;
}

function accountTarget(name: string): string {
  return `x:${name}`;
}

/** The operations of the account's tool, from the catalog, or from its level when the catalog does not have it. */
function opsOfTool(h: Harness, a: XAccount): ToolOperation[] {
  const id = X_POSTS_TOOL.toolId(a.name);
  const fromCatalog = h.catalogs.tools.get(id)?.operations;
  if (fromCatalog !== undefined) return fromCatalog.map((o) => ({ action: o.action, effect: o.effect }));
  return X_POSTS_TOOL.operations(a.level).map((o) => ({ action: X_POSTS_TOOL.action(a.name, o.name), effect: o.effect }));
}

function subscribesTo(t: { use: string; account?: unknown }, account: string): boolean {
  return t.account === account && X_POSTS_TOOL.triggerIds.includes(t.use);
}

/** The missions that subscribe to a trigger of an account, with the trigger. */
function subscribers(h: Harness, name: string): { id: string; name: string; triggers: string[] }[] {
  return h.registry
    .list()
    .filter((m) => m.triggers.some((t) => subscribesTo(t, name)))
    .map((m) => ({ id: m.id, name: displayName(m), triggers: m.triggers.filter((t) => subscribesTo(t, name)).map((t) => (t.use === X_POST_TRIGGER_ID ? `${t.use} (${String(t.query ?? '')})` : t.use)) }));
}

/** The queries of the post subscriptions of an account, in every loaded mission. */
function queriesOf(h: Harness, name: string): string[] {
  return [...new Set(h.registry.list().flatMap((m) => m.triggers.filter((t) => t.use === X_POST_TRIGGER_ID && t.account === name).map((t) => String(t.query ?? '').trim())))];
}

/**
 * Removes the tool of an account, the gates of its operations and the subscriptions to its triggers
 * from every manifest that has them. With `onlyChanging`, only the gates of the changing operations go.
 */
async function unlistAccount(h: Harness, a: XAccount, onlyChanging = false): Promise<{ done: string[]; problems: string[] }> {
  const id = X_POSTS_TOOL.toolId(a.name);
  const own = opsOfTool(h, a);
  const catalog = operationsOf(h);
  const opsOf: OperationsOf = (t) => (t === id ? own : catalog(t));
  const changing = X_POSTS_TOOL.changeOperations.map((op) => X_POSTS_TOOL.action(a.name, op));
  const done: string[] = [];
  const problems: string[] = [];
  const loadedIds = new Set<string>();
  for (const v of h.registry.list()) {
    const listed = v.tools.includes(id);
    const subscribed = v.triggers.some((t) => subscribesTo(t, a.name));
    if (onlyChanging ? !(listed && v.gates.some((g) => changing.includes(g.for))) : !listed && !subscribed) continue;
    loadedIds.add(v.id);
    if (CODE_ONLY_SYSTEM_IDS.includes(v.id)) {
      problems.push(`${displayName(v)}: its manifest is part of the program.`);
      continue;
    }
    try {
      const base = convertLegacy(v, opsOf).manifest;
      if (onlyChanging) {
        const next = setToolAccess(base, id, opsOf, changing.filter((x) => own.some((o) => o.action === x)).map((action) => ({ action, state: 'off' as const })));
        h.registry.edit(v.id, { tools: next.tools, gates: next.gates.filter((g) => !changing.includes(g.for)) }, { systemFile: true });
        h.recordChange({ source: 'settings', section: 'integrations', action: 'access', target: v.id, summary: `Removed the access of ${displayName(v)} to the operations of ${id} that change something: the X account ${a.name} is now read only.` });
      } else {
        const next = listed ? setToolAccess(base, id, opsOf, actionsOf(own).map((action) => ({ action, state: 'off' as const }))) : base;
        h.registry.edit(v.id, { tools: next.tools, gates: next.gates, triggers: v.triggers.filter((t) => !subscribesTo(t, a.name)) }, { systemFile: true });
        h.recordChange({ source: 'settings', section: 'integrations', action: 'unassign', target: v.id, summary: `Removed ${listed ? id : 'no tool'}, the gates of its operations and the subscriptions to the X triggers of ${a.name} from ${displayName(v)}.` });
      }
      done.push(displayName(v));
    } catch (err) {
      const detail = (err as { problems?: string[] }).problems;
      problems.push(`${displayName(v)}: ${detail !== undefined ? detail.join(' ') : errorText(err)}`);
    }
  }
  if (!onlyChanging) {
    // A manifest that does not load is edited as a file.
    for (const m of manifestsOnDisk(h.paths)) {
      if (loadedIds.has(m.id)) continue;
      try {
        let changed = false;
        if (m.tools.includes(id) && removeToolFromFile(m.file, id, actionsOf(own), catalog)) changed = true;
        if (existsSync(m.file) && removeTriggersFromFile(m.file, a.name, X_POSTS_TOOL.triggerIds)) changed = true;
        if (changed) {
          done.push(m.name);
          h.recordChange({ source: 'settings', section: 'integrations', action: 'unassign', target: m.id, summary: `Removed the X tool of ${a.name} and the subscriptions to its triggers from the file of ${m.name}.` });
        }
      } catch (err) {
        problems.push(`${m.name}: ${errorText(err)}`);
      }
    }
    h.registry.reload();
  }
  if (done.length > 0) await h.missions.changed().catch(() => undefined);
  return { done, problems };
}

/** The use of an account in the current UTC month, for the page and the Cost center. */
export function xUsageSummary(h: Harness, a: XAccount) {
  const sp = h.x.integration.spending;
  const st = sp.standing(a);
  const u = sp.usage(a.name);
  const nameOf = (who: string) => {
    if (who === CHECKS_USER) return 'Checks of the triggers';
    if (who === SIGN_IN_USER) return 'Sign-in';
    const m = h.registry.get(who);
    return m === undefined ? `${who} (not loaded)` : displayName(m);
  };
  const rows = Object.entries(u.byUser)
    .map(([who, counts]: [string, Counts]) => ({ id: who, name: nameOf(who), counts, usd: costOf(counts, a.spending.prices) }))
    .sort((x, y) => y.usd - x.usd);
  return {
    month: st.month,
    limitUsd: st.limitUsd,
    estimateUsd: st.estimateUsd,
    remainingUsd: st.remainingUsd,
    reached: st.reached,
    noticeAt: st.noticeAt,
    total: totalOf(u),
    byUser: rows,
  };
}

export async function finishXSignIn(h: Harness, req: RouteRequest, location: (to: string) => void): Promise<void> {
  const r = await h.x.integration.manager.finishSignIn(req.query);
  if (r.account !== undefined) {
    h.recordChange({
      source: 'settings',
      section: 'integrations',
      action: r.ok ? 'x-sign-in' : 'x-sign-in-failed',
      target: accountTarget(r.account),
      summary: r.ok ? `Signed in the X account ${r.account}.` : `The sign-in of the X account ${r.account} failed: ${h.redact(r.text)}`,
    });
    return location(xAccountPagePath(r.account));
  }
  location(`/settings/library/integrations?x=${encodeURIComponent('unknown')}`);
}

export function xRoutes(h: Harness, options: XRoutesOptions = {}): PageRoute[] {
  const now = options.now ?? (() => new Date());
  const paths = h.paths;
  const x = () => h.x.integration.manager;
  const record = (action: string, target: string, summary: string) => h.recordChange({ source: 'settings', section: 'integrations', action, target, summary });
  const busy = new Set<string>();

  function takenProblem(name: string): string | undefined {
    const folders = (dir: string) => {
      try {
        return toolFolderNames(dir);
      } catch {
        return [];
      }
    };
    const id = X_POSTS_TOOL.toolId(name);
    if (h.builtinToolIds().includes(id)) return `${id} is a tool that comes with the harness. Choose another name.`;
    const ownName = id.slice('tool:'.length);
    if (isToolName(ownName) && (folders(paths.toolsDir).includes(ownName) || folders(paths.legacyToolsDir).includes(ownName) || folders(paths.archivedToolsDir).includes(ownName))) {
      return `An own tool has the id ${id}. Choose another name for the account.`;
    }
    if (h.catalogs.tools.get(id) !== undefined && x().get(name) === undefined) return `Another tool already has the id ${id}. Choose another name.`;
    if (existsSync(paths.xAccountFile(name))) return `An X account named ${name} exists already. Choose another name, or change that one.`;
    return undefined;
  }

  function redirectUri(): string | undefined {
    const port = h.x.port();
    return port === undefined ? undefined : redirectUriFor(port);
  }

  async function summary(a: XAccount) {
    const st = x().state(a.name);
    const id = X_POSTS_TOOL.toolId(a.name);
    const def = h.catalogs.tools.get(id);
    return {
      name: a.name,
      clientId: a.clientId,
      hasClientSecret: await h.secrets.has(xClientSecretId(a.name)).catch(() => false),
      userId: a.userId,
      username: a.username,
      level: a.level,
      levelTitle: X_LEVELS.find((l) => l.id === a.level)?.label ?? a.level,
      scopes: a.scopes,
      wantedScopes: xScopesFor(a.level),
      missingScopes: a.scopes === null ? [] : missingXScopes(a.level, a.scopes),
      signedInAt: a.signedInAt,
      endedAt: a.endedAt,
      lastError: a.lastError,
      state: st.state,
      stateText: st.text,
      longPosts: a.longPosts,
      ownsApp: a.ownsApp,
      checkMinutes: a.checkMinutes,
      spending: a.spending,
      usage: xUsageSummary(h, a),
      tool: {
        id,
        inCatalog: def !== undefined,
        blocked: def?.blocked ?? null,
        operations: opsOfTool(h, a),
        triggers: X_POSTS_TOOL.triggerIds,
        readOperation: X_POSTS_TOOL.readOperation,
      },
      missions: missionsWithAccess(h, id),
      listedBy: missionsListing(h, id),
      subscribers: subscribers(h, a.name),
      watching: h.x.integration.watchers.mention.watching().includes(a.name) || h.x.integration.watchers.post.watching().includes(a.name),
      lastSignIn: x().lastSignIn(a.name) ?? null,
    };
  }

  function current(req: RouteRequest, res: RouteResponse): XAccount | undefined {
    const name = req.params.name ?? '';
    if (!isXAccountName(name)) {
      fail(res, 404, 'There is no X account with this name.');
      return undefined;
    }
    const stored = readXAccount(paths, name);
    if (!stored.ok) {
      fail(res, stored.problem.startsWith('There is no file') ? 404 : 409, stored.problem);
      return undefined;
    }
    return stored.account;
  }

  const checkSecret = (body: Record<string, unknown>): string | { error: string } => {
    const secret = typeof body.clientSecret === 'string' ? body.clientSecret.trim() : '';
    if (secret !== '' && (secret.length > 500 || /\s/.test(secret))) return { error: 'The client secret has a space or is too long. Copy it again from the "Keys and tokens" page of your app at X.' };
    return secret;
  };

  const getList: RouteHandler = async (_req, res) => {
    await x().reload();
    const accounts = [];
    for (const s of x().list()) {
      if (s.ok) accounts.push(await summary(s.account));
      else accounts.push({ name: s.name, state: 'broken', stateText: s.problem, broken: true, listedBy: isXAccountName(s.name) ? missionsListing(h, X_POSTS_TOOL.toolId(s.name)) : [] });
    }
    res.json({
      accounts,
      redirectUri: redirectUri() ?? null,
      maxNameChars: MAX_X_ACCOUNT_NAME_CHARS,
      levels: X_LEVELS.map((l) => ({ id: l.id, title: l.label, scopes: xScopesFor(l.id) })),
      defaultPrices: DEFAULT_PRICES,
      pricesDate: DEFAULT_PRICES_DATE,
      usageKinds: USAGE_KINDS.map((k) => ({ id: k, title: USAGE_WORDS[k] })),
      checkMinutes: { min: MIN_CHECK_MINUTES, max: MAX_CHECK_MINUTES },
    });
  };

  const getOne: RouteHandler = async (req, res) => {
    const name = req.params.name ?? '';
    if (!isXAccountName(name)) return fail(res, 404, 'There is no X account with this name.');
    const stored = readXAccount(paths, name);
    if (!stored.ok) {
      if (stored.problem.startsWith('There is no file')) return fail(res, 404, stored.problem);
      return res.json({
        broken: {
          name,
          state: 'broken',
          stateText: stored.problem,
          broken: true,
          listedBy: missionsListing(h, X_POSTS_TOOL.toolId(name)),
          subscribers: subscribers(h, name),
        },
      });
    }
    const a = stored.account;
    const id = X_POSTS_TOOL.toolId(a.name);
    res.json({ account: await summary(a), access: { [id]: accessListing(h, id, opsOfTool(h, a)) }, redirectUri: redirectUri() ?? null, usageKinds: USAGE_KINDS.map((k) => ({ id: k, title: USAGE_WORDS[k] })) });
  };

  const postNew: RouteHandler = async (req, res) => {
    const body = bodyObject(req.body);
    if (body === undefined) return fail(res, 400, 'The body must be a JSON object.');
    const checked = checkXAccountInput(body, { needName: true });
    if (!checked.ok) return fail(res, 400, checked.problems.join(' '), { problems: checked.problems });
    const v = checked.value;
    const taken = takenProblem(v.name);
    if (taken !== undefined) return fail(res, 409, taken);
    const secret = checkSecret(body);
    if (typeof secret !== 'string') return fail(res, 400, secret.error);
    const at = now().toISOString();
    const spending = defaultSpending();
    const account: XAccount = {
      x_format: X_FORMAT,
      name: v.name,
      clientId: v.clientId,
      userId: null,
      username: null,
      level: v.level,
      scopes: null,
      signedInAt: null,
      endedAt: null,
      lastError: null,
      longPosts: v.longPosts,
      ownsApp: v.ownsApp,
      spending: { ...spending, monthlyLimitUsd: v.monthlyLimitUsd, ...(v.prices !== undefined ? { prices: v.prices, pricesDate: now().toISOString().slice(0, 10) } : {}) },
      checkMinutes: v.checkMinutes,
      createdAt: at,
      changedAt: at,
    };
    if (v.prices !== undefined && JSON.stringify(v.prices) === JSON.stringify(DEFAULT_PRICES)) account.spending.pricesDate = DEFAULT_PRICES_DATE;
    try {
      if (secret !== '') await h.secrets.set(xClientSecretId(v.name), secret);
      writeXAccount(paths, account);
    } catch (err) {
      return fail(res, 500, `The account was not saved: ${h.redact(errorText(err))}`);
    }
    await h.x.reload();
    record('x-new', accountTarget(v.name), `Added the X account ${v.name}, ${X_LEVELS.find((l) => l.id === v.level)?.label ?? v.level}, with a spending limit of $${account.spending.monthlyLimitUsd} a month.${secret !== '' ? ' Its client secret is in the Keychain.' : ''} It is not signed in yet.`);
    res.json({ ok: true, name: v.name });
  };

  const postSignIn: RouteHandler = async (req, res) => {
    const a = current(req, res);
    if (a === undefined) return;
    const uri = redirectUri();
    if (uri === undefined) return fail(res, 503, 'The local server has no port yet.');
    try {
      const r = x().beginSignIn(a.name, uri);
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
    const checked = checkXAccountInput({ ...body, name: a.name }, { needName: false });
    if (!checked.ok) return fail(res, 400, checked.problems.join(' '), { problems: checked.problems });
    const v = checked.value;
    const secret = checkSecret(body);
    if (typeof secret !== 'string') return fail(res, 400, secret.error);
    const id = X_POSTS_TOOL.toolId(a.name);
    const turnedOff = a.level !== 'off' && v.level === 'off';
    const lowered = a.level === 'write' && v.level === 'read';
    let names: string[] = [];
    let text = '';
    if (turnedOff) {
      names = [...new Set([...missionsListing(h, id).map((m) => m.name), ...subscribers(h, a.name).map((m) => m.name)])];
      text = `With the level Off, these missions lose the X tool of ${a.name} and their subscriptions to its posts: ${names.join(', ')}.`;
    } else if (lowered) {
      names = missionsWithAccess(h, id).map((m) => m.name);
      text = `With Read only, these missions lose the access to the operations that change something: ${names.join(', ')}.`;
    }
    if (names.length > 0 && body.confirm !== true) return fail(res, 409, `${text} Confirm to save.`, { needsConfirm: true, missions: names });
    busy.add(a.name);
    try {
      let changed: string[] = [];
      if (turnedOff || lowered) {
        const r = await unlistAccount(h, a, lowered);
        if (r.problems.length > 0) return fail(res, 409, 'Nothing was saved, because a mission could not be changed.', { problems: r.problems });
        changed = r.done;
      }
      if (secret !== '') await h.secrets.set(xClientSecretId(a.name), secret);
      if (body.clearClientSecret === true && secret === '') await h.secrets.delete(xClientSecretId(a.name));
      const pricesChanged = v.prices !== undefined && JSON.stringify(v.prices) !== JSON.stringify(a.spending.prices);
      const next: XAccount = {
        ...a,
        clientId: v.clientId,
        level: v.level,
        longPosts: v.longPosts,
        ownsApp: v.ownsApp,
        checkMinutes: v.checkMinutes,
        spending: {
          monthlyLimitUsd: v.monthlyLimitUsd,
          prices: v.prices ?? a.spending.prices,
          pricesDate: pricesChanged ? (JSON.stringify(v.prices) === JSON.stringify(DEFAULT_PRICES) ? DEFAULT_PRICES_DATE : now().toISOString().slice(0, 10)) : a.spending.pricesDate,
        },
        changedAt: now().toISOString(),
      };
      writeXAccount(paths, next);
      await h.x.reload();
      const needed = missingXScopes(next.level, next.scopes ?? []);
      const signInNote = next.signedInAt !== null && next.level !== 'off' && needed.length > 0 ? ` Sign in again to grant ${needed.join(', ')}: until then, the new level does not work.` : '';
      record(
        'x-edit',
        accountTarget(a.name),
        `Changed the X account ${a.name}: ${X_LEVELS.find((l) => l.id === next.level)?.label}, a spending limit of $${next.spending.monthlyLimitUsd} a month${pricesChanged ? ', new prices' : ''}, a check every ${next.checkMinutes} minutes, long texts ${next.longPosts ? 'on' : 'off'}.${changed.length > 0 ? ` Changed ${changed.join(', ')} first.` : ''}`,
      );
      res.json({ ok: true, changed, note: `Saved.${signInNote}` });
    } catch (err) {
      fail(res, 500, `The account was not saved: ${h.redact(errorText(err))}`);
    } finally {
      busy.delete(a.name);
    }
  };

  const postDisconnect: RouteHandler = async (req, res) => {
    const name = req.params.name ?? '';
    if (!isXAccountName(name) || !existsSync(paths.xAccountFile(name))) return fail(res, 404, `There is no X account named ${name}.`);
    const body = bodyObject(req.body);
    if (body?.name !== name) return fail(res, 400, `Type the name of the account, ${name}, to disconnect it.`);
    if (busy.has(name)) return fail(res, 409, `The account ${name} is being changed now. Wait until it ends.`);
    const stored = readXAccount(paths, name);
    const using = [...new Set([...missionsListing(h, X_POSTS_TOOL.toolId(name)).map((m) => m.name), ...subscribers(h, name).map((m) => m.name)])];
    if (using.length > 0 && body.alsoFromMissions !== true) {
      return fail(res, 409, `The account ${name} is used by ${using.join(', ')}. Choose "also remove it from these missions", or change those missions first.`, { missions: using });
    }
    busy.add(name);
    try {
      const queries = queriesOf(h, name);
      let unlisted: string[] = [];
      if (using.length > 0 && stored.ok) {
        const r = await unlistAccount(h, stored.account);
        if (r.problems.length > 0) return fail(res, 409, 'The account was not disconnected, because a mission could not be changed.', { problems: r.problems });
        unlisted = r.done;
      }
      const r = await x().disconnect(name);
      removeXAccountFile(paths, name);
      h.x.forget(name, queries);
      await h.x.reload();
      const revokeText = r.revokeError === null ? 'X revoked its access.' : `X did not confirm the revoke: ${h.redact(r.revokeError)}. Remove the access of the app in the settings of your X account, under connected apps.`;
      record('x-disconnect', accountTarget(name), `Disconnected the X account ${name}. ${revokeText} Its Keychain items and its file were removed.${unlisted.length > 0 ? ` Removed it from ${unlisted.join(', ')} first.` : ''}`);
      res.json({ ok: true, unlisted, revokeError: r.revokeError === null ? null : h.redact(r.revokeError) });
    } finally {
      busy.delete(name);
    }
  };

  return [
    { method: 'GET', path: '/api/settings/x', handler: getList },
    { method: 'POST', path: '/api/settings/x/new', handler: postNew },
    { method: 'GET', path: '/api/settings/x/:name', handler: getOne },
    { method: 'POST', path: '/api/settings/x/:name/sign-in', handler: postSignIn },
    { method: 'POST', path: '/api/settings/x/:name/edit', handler: postEdit },
    { method: 'POST', path: '/api/settings/x/:name/disconnect', handler: postDisconnect },
  ];
}
