import { createHash } from 'node:crypto';
import { operationState } from '../../manifest/access.js';
import type { ManifestAccess, MissionId, Subscription, TriggerContext, TriggerDefinition, TriggerEvent, TriggerInstance } from '../../types.js';
import { X_POST_PLACE, type OwnWrites } from '../own-writes.js';
import { isXAccountName } from './accounts.js';
import { X_API_BASE, XError } from './api.js';
import { XNotSignedInError, XSignInEndedError, type XManager } from './manager.js';
import { CHECKS_USER, type Spending } from './spending.js';
import { firstWords, oneLine, POST_FIELDS, repliedTo, USER_FIELDS, type XListAnswer } from './text.js';
import { xPostsAction, xPostsToolId } from './tool.js';

/**
 * The triggers of the X accounts (§B.2, §A.7):
 *
 * - `trigger:x.mention` starts a run for each new post that mentions the account.
 * - `trigger:x.post` starts a run for each new post that matches a recent-search query.
 *
 * One check runs per account for the mentions, and one per account and query for the posts: two
 * subscriptions with the same query share one check. At the interval of the account, a check asks X
 * for what is new since the last post id it saw, which the harness keeps in the database. At its
 * first start a check makes no call: it saves the time, and the next check asks only for posts
 * after that time. Old posts are never delivered. Each post that a check returns costs a read at X,
 * so a check asks for no more posts than the spending limit allows, and makes no call at the limit.
 * After X answered 429, the next check waits until the reset time that X gave.
 */

export const X_MENTION_TRIGGER_ID = 'trigger:x.mention';
export const X_POST_TRIGGER_ID = 'trigger:x.post';
export const X_TRIGGER_IDS = [X_MENTION_TRIGGER_ID, X_POST_TRIGGER_ID] as const;
/** The most new posts that one check delivers. */
export const MAX_POSTS_PER_CHECK = 50;
/** The longest query of a recent search on the pay-per-use plan of X. */
export const MAX_QUERY_CHARS = 512;
/** Recent search reaches back 7 days. A saved time is kept a little inside that. */
const SEARCH_REACH_MS = 7 * 24 * 3600_000 - 10 * 60_000;

type Kind = 'mention' | 'post';

const USERNAME_RE = /^@?[A-Za-z0-9_]{1,15}$/;

/** The key under which the position of a check is saved. */
export function xPositionKey(kind: Kind, account: string, query?: string): string {
  if (kind === 'mention') return `mention:${account}`;
  return `search:${account}:${createHash('sha256').update(query ?? '').digest('hex').slice(0, 16)}`;
}

export interface XFilter {
  account: string;
  query: string;
  from: string[];
  textContains: string;
}

export function xFilterOf(params: Record<string, unknown>): XFilter {
  return {
    account: String(params.account ?? ''),
    query: typeof params.query === 'string' ? params.query.trim() : '',
    from: Array.isArray(params.from) ? params.from.filter((x): x is string => typeof x === 'string').map((x) => x.trim().replace(/^@/, '').toLowerCase()) : [],
    textContains: typeof params.text_contains === 'string' ? params.text_contains.trim().toLowerCase() : '',
  };
}

export function validateXParams(kind: Kind, params: Record<string, unknown>, accountExists: (name: string) => boolean): string | null {
  const keys = kind === 'mention' ? ['account', 'from', 'text_contains'] : ['account', 'query', 'text_contains'];
  const unknown = Object.keys(params).filter((k) => !keys.includes(k));
  if (unknown.length > 0) return `has unknown parameters: ${unknown.join(', ')}. It takes ${keys.join(', ')}.`;
  const account = params.account;
  if (account === undefined) return 'needs "account", the name of a connected X account.';
  if (!isXAccountName(account)) return '"account" must be the name of an X account: lowercase letters, digits and underscores.';
  if (!accountExists(account)) return `"account" is ${account}, but there is no X account with that name. Connect it in Library, Integrations of the Settings page.`;
  if (kind === 'post') {
    if (typeof params.query !== 'string' || params.query.trim() === '') return 'needs "query", a recent-search query of X, such as "from:somebody -is:retweet".';
    if (params.query.trim().length > MAX_QUERY_CHARS) return `"query" has more than ${MAX_QUERY_CHARS} characters, the most that X takes.`;
  }
  if (params.from !== undefined) {
    if (!Array.isArray(params.from) || params.from.length === 0 || params.from.length > 50) return '"from" must be a list of 1 to 50 user names of X, such as ["somebody", "@other"].';
    for (const f of params.from) if (typeof f !== 'string' || !USERNAME_RE.test(f.trim())) return `"from" holds ${JSON.stringify(f)}, which is not a user name of X.`;
  }
  if (params.text_contains !== undefined && (typeof params.text_contains !== 'string' || params.text_contains.trim() === '' || params.text_contains.length > 200)) {
    return '"text_contains" must be a text of 1 to 200 characters.';
  }
  return null;
}

/** The subscription needs the account's posts tool, with get_post not off (§A.7). */
export function checkXManifest(params: Record<string, unknown>, manifest: ManifestAccess): string | null {
  const account = String(params.account ?? '');
  const toolId = xPostsToolId(account);
  if (!manifest.tools.includes(toolId)) return `needs the tool ${toolId} in "tools": the mission reads the new posts with it.`;
  if (operationState(manifest, toolId, xPostsAction(account, 'get_post')) === 'off') return `needs ${xPostsAction(account, 'get_post')} set to Ask or Allowed: the mission reads the new posts with it.`;
  return null;
}

export interface XTriggerDeps {
  manager: Pick<XManager, 'get' | 'request' | 'limitedUntil' | 'noteLimit'>;
  spending: Spending;
  ownWrites?: OwnWrites;
  now?: () => Date;
  log?: (text: string) => void;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (t: unknown) => void;
}

export interface XWatcherControl {
  /** Runs the checks of an account now, as the timer would. Resolves when they are done. */
  tick(account: string): Promise<void>;
  /** The accounts that have a check now. */
  watching(): string[];
  /** The number of checks now: one per account for the mentions, one per account and query for the posts. */
  checks(): number;
}

interface Watcher {
  key: string;
  account: string;
  query: string;
  subs: Subscription[];
  timer?: unknown;
  running?: Promise<void>;
  again: boolean;
  lastError?: string;
}

const errorText = (err: unknown) => (err instanceof Error ? err.message : String(err));

function createOne(kind: Kind, deps: XTriggerDeps): { definition: TriggerDefinition; control: XWatcherControl } {
  const now = deps.now ?? (() => new Date());
  const log = deps.log ?? (() => {});
  const setTimer = deps.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
  const clearTimer = deps.clearTimer ?? ((t) => clearTimeout(t as ReturnType<typeof setTimeout>));
  const triggerId = kind === 'mention' ? X_MENTION_TRIGGER_ID : X_POST_TRIGGER_ID;
  const rateKind = kind === 'mention' ? 'mentions' : 'search';
  let live: { watchers: Map<string, Watcher>; check: (w: Watcher) => Promise<void> } | null = null;

  function create(ctx: TriggerContext): TriggerInstance {
    const m = deps.manager;
    const watchers = new Map<string, Watcher>();
    let stopped = false;
    const pos = ctx.position;
    const notify = (text: string, missions: MissionId[]) => {
      try {
        ctx.notify?.(text, missions);
      } catch {
        // A notice is not essential.
      }
    };

    function schedule(w: Watcher): void {
      if (w.timer !== undefined) clearTimer(w.timer);
      w.timer = undefined;
      if (stopped || watchers.get(w.key) !== w) return;
      const a = m.get(w.account);
      let ms = (a?.checkMinutes ?? 15) * 60_000;
      // After a rate limit, the next check waits until the reset time that X gave.
      const until = m.limitedUntil(w.account, rateKind);
      if (until !== undefined) ms = Math.max(ms, until - now().getTime() + 1000);
      w.timer = setTimer(() => {
        w.timer = undefined;
        void check(w).finally(() => schedule(w));
      }, ms);
    }

    function reportError(w: Watcher, text: string): void {
      if (w.lastError === text) return;
      w.lastError = text;
      log(`The ${triggerId} check of ${w.account}: ${text}`);
    }

    async function checkOnce(w: Watcher): Promise<void> {
      const a = m.get(w.account);
      // No request for an account that does not exist, is not signed in, or whose sign-in ended.
      if (a === undefined || a.signedInAt === null || a.endedAt !== null || a.level === 'off' || a.userId === null) return;
      if (m.limitedUntil(w.account, rateKind) !== undefined) return;
      const key = xPositionKey(kind, w.account, w.query);
      const saved = pos?.get(key);
      if (saved === undefined) {
        // The first start: no call. The next check asks only for posts after this time.
        pos?.set(key, `time:${now().toISOString()}`);
        return;
      }
      const missions = w.subs.map((s) => s.missionId);
      const owned = kind === 'mention';
      const per = (owned && a.ownsApp ? a.spending.prices.ownedRead : a.spending.prices.postRead) + a.spending.prices.userRead;
      const min = kind === 'mention' ? 5 : 10;
      const left = deps.spending.itemsLeft(a, per);
      if (left < min) {
        // At the limit: no call. The user is told once per month, by the spending counter.
        deps.spending.refusal(a, per * min);
        return;
      }
      const max = Math.max(min, Math.min(MAX_POSTS_PER_CHECK, left));
      const since = /^\d{1,19}$/.test(saved) ? { since_id: saved } : { start_time: startTime(saved) };
      const url = kind === 'mention' ? `${X_API_BASE}/users/${a.userId}/mentions` : `${X_API_BASE}/tweets/search/recent`;
      let r: XListAnswer;
      try {
        r = (await m.request(w.account, {
          method: 'GET',
          url,
          query: { ...(kind === 'post' ? { query: w.query } : {}), ...since, max_results: max, 'tweet.fields': POST_FIELDS, expansions: ['author_id'], 'user.fields': USER_FIELDS },
        })) as XListAnswer;
      } catch (err) {
        if (err instanceof XError && err.status === 429 && err.problem !== 'usage-capped') {
          m.noteLimit(w.account, rateKind, err.resetAt ?? now().getTime() + 15 * 60_000);
          log(`The ${triggerId} check of ${w.account} waits: X allows no more calls until ${new Date(err.resetAt ?? 0).toISOString()}.`);
          return;
        }
        throw err;
      }
      const posts = r.data ?? [];
      const users = r.includes?.users ?? [];
      deps.spending.countRead(a, CHECKS_USER, owned ? { ownedPosts: posts.map((p) => p.id), users: users.map((u) => u.id) } : { posts: posts.map((p) => p.id), users: users.map((u) => u.id) });
      if (posts.length === 0) return;
      if (r.meta?.next_token !== undefined) {
        notify(
          `The ${kind === 'mention' ? 'mentions' : `posts for the query ${JSON.stringify(w.query)}`} of the X account ${w.account}: there were more new posts than the ${max} that one check takes. The agent delivered the newest ${posts.length} and skipped the older ones.`,
          missions,
        );
      }
      const newest = r.meta?.newest_id ?? posts.map((p) => p.id).reduce((x, y) => (BigInt(y) > BigInt(x) ? y : x));
      const filters = w.subs.map((s) => ({ missionId: s.missionId, f: xFilterOf(s.params) }));
      // Oldest first, so the runs follow the order of the posts.
      for (const p of [...posts].reverse()) {
        const author = users.find((u) => u.id === p.author_id);
        const name = author?.username ?? '';
        const text = p.text ?? '';
        // The mission that posted this with its own tool does not get it back. Other missions do.
        const writers = deps.ownWrites?.writersOf(w.account, X_POST_PLACE, { id: p.id }) ?? new Set<MissionId>();
        for (const { missionId, f } of filters) {
          if (writers.has(missionId)) continue;
          if (f.from.length > 0 && !f.from.includes(name.toLowerCase())) continue;
          if (f.textContains !== '' && !text.toLowerCase().includes(f.textContains)) continue;
          const reply = repliedTo(p);
          const event: TriggerEvent = {
            triggerId,
            time: now().toISOString(),
            key: `x:${w.account}:${p.id}:${triggerId}`,
            summary: `${kind === 'mention' ? 'New mention' : 'New post'} from @${oneLine(name, 20) || 'unknown'}: ${firstWords(text)}`,
            data: {
              account: w.account,
              post_id: p.id,
              author_username: oneLine(name, 20),
              author_id: p.author_id ?? '',
              text: text.slice(0, 2000),
              created_at: p.created_at ?? '',
              in_reply_to_post_id: reply ?? '',
              ...(kind === 'post' ? { query: w.query } : {}),
            },
            outside: 'a post on X',
          };
          ctx.emit(missionId, event);
        }
      }
      pos?.set(key, newest);
    }

    /** The saved time of a first start, kept inside the 7 days that a recent search reaches. */
    function startTime(saved: string): string {
      const t = Date.parse(saved.replace(/^time:/, ''));
      const earliest = now().getTime() - SEARCH_REACH_MS;
      const at = Number.isFinite(t) ? Math.max(t, earliest) : earliest;
      return new Date(Math.floor(at / 1000) * 1000).toISOString().replace(/\.\d{3}Z$/, 'Z');
    }

    async function check(w: Watcher): Promise<void> {
      if (w.running !== undefined) {
        w.again = true;
        return w.running;
      }
      const run = (async () => {
        do {
          w.again = false;
          try {
            await checkOnce(w);
            w.lastError = undefined;
          } catch (err) {
            if (err instanceof XSignInEndedError || err instanceof XNotSignedInError) return;
            reportError(w, errorText(err));
          }
        } while (w.again && !stopped);
      })();
      w.running = run.finally(() => {
        w.running = undefined;
      });
      return w.running;
    }

    live = { watchers, check };

    return {
      async setSubscriptions(subs: Subscription[]): Promise<void> {
        const byKey = new Map<string, { account: string; query: string; subs: Subscription[] }>();
        for (const s of subs) {
          const f = xFilterOf(s.params);
          const k = kind === 'mention' ? f.account : `${f.account}\u0000${f.query}`;
          const entry = byKey.get(k) ?? { account: f.account, query: f.query, subs: [] };
          entry.subs.push(s);
          byKey.set(k, entry);
        }
        for (const [k, w] of watchers) {
          if (!byKey.has(k)) {
            if (w.timer !== undefined) clearTimer(w.timer);
            watchers.delete(k);
          }
        }
        for (const [k, e] of byKey) {
          const old = watchers.get(k);
          if (old !== undefined) {
            old.subs = e.subs;
            continue;
          }
          const w: Watcher = { key: k, account: e.account, query: e.query, subs: e.subs, again: false };
          watchers.set(k, w);
          void check(w).finally(() => schedule(w));
        }
      },
      async stop(): Promise<void> {
        stopped = true;
        for (const w of watchers.values()) if (w.timer !== undefined) clearTimer(w.timer);
        await Promise.allSettled([...watchers.values()].flatMap((w) => (w.running !== undefined ? [w.running] : [])));
        watchers.clear();
        if (live?.watchers === watchers) live = null;
      },
    };
  }

  const definition: TriggerDefinition = {
    id: triggerId,
    credentials: [],
    validateParams: (params) => validateXParams(kind, params, (name) => deps.manager.get(name) !== undefined),
    checkManifest: checkXManifest,
    create,
  };

  const control: XWatcherControl = {
    async tick(account) {
      if (live === null) return;
      const l = live;
      await Promise.all([...l.watchers.values()].filter((w) => w.account === account).map((w) => l.check(w)));
    },
    watching: () => [...new Set([...(live?.watchers.values() ?? [])].map((w) => w.account))],
    checks: () => live?.watchers.size ?? 0,
  };
  return { definition, control };
}

export interface XTriggers {
  definitions: TriggerDefinition[];
  mention: XWatcherControl;
  post: XWatcherControl;
}

export function createXTriggers(deps: XTriggerDeps): XTriggers {
  const mention = createOne('mention', deps);
  const post = createOne('post', deps);
  return { definitions: [mention.definition, post.definition], mention: mention.control, post: post.control };
}

/** The account that a subscription is about, when it is to an X trigger. */
export function xTriggerAccountOf(sub: { use: string; [k: string]: unknown }): string | undefined {
  return (X_TRIGGER_IDS as readonly string[]).includes(sub.use) && typeof sub.account === 'string' ? sub.account : undefined;
}

