import { createSdkMcpServer, tool } from '@anthropic-ai/claude-agent-sdk';
import { z } from 'zod';
import { mcpToolName } from '../../tools/ids.js';
import { errorResult, okResult, type ToolResult } from '../../tools/results.js';
import type { MissionId, OperationDeclaration, ToolDefinition } from '../../types.js';
import { X_POST_PLACE, type OwnWrites } from '../own-writes.js';
import type { XAccount, XLevel } from './accounts.js';
import { X_API_BASE, XError } from './api.js';
import { XNotSignedInError, XSignInEndedError, type XManager } from './manager.js';
import { costOf, usd, type Spending, type UsageUser } from './spending.js';
import {
  capText,
  hasLink,
  includedPosts,
  MAX_LONG_POST_CHARS,
  MAX_POST_CHARS,
  MAX_X_RESULT_CHARS,
  oneLine,
  POST_FIELDS,
  postLength,
  postLines,
  postTextProblem,
  repliedTo,
  USER_FIELDS,
  userLabel,
  userLines,
  xBlock,
  type XListAnswer,
  type XOneAnswer,
  type XPost,
  type XUser,
} from './text.js';

/**
 * The posts tool of one X account (§A.7): `tool:x_posts_<account>`, with the action ids
 * `action:x_posts_<account>.<operation>`. It runs inside the harness as an SDK server. The reading
 * operations are always declared. The changing ones are declared only with the level Read and
 * write. Each operation is off for every mission until the user gives access (§D.3).
 *
 * Each call that costs is checked against the spending limit of the account first, and counted
 * after X answered (spending.ts). After X answered 429 for a kind of call, the tool refuses that
 * kind until the reset time that X gave, without calling X.
 */

export const X_READ_OPERATIONS = ['search', 'get_post', 'get_user', 'user_posts', 'mentions', 'home_timeline', 'bookmarks'] as const;
export const X_CHANGE_OPERATIONS = ['post', 'reply', 'delete_post', 'like', 'unlike', 'repost', 'undo_repost', 'bookmark', 'remove_bookmark'] as const;
export type XOperation = (typeof X_READ_OPERATIONS)[number] | (typeof X_CHANGE_OPERATIONS)[number];

/** The most posts that one read asks for. X gives at most 100 per request. */
export const MAX_READ_RESULTS = 100;

export function xPostsToolId(account: string): string {
  return `tool:x_posts_${account}`;
}

export function xPostsServerName(account: string): string {
  return `x_posts_${account}`;
}

export function xPostsAction(account: string, op: string): string {
  return `action:x_posts_${account}.${op}`;
}

/** The account of an X posts tool id, or undefined. */
export function xPostsAccountOf(toolId: string): string | undefined {
  return /^tool:x_posts_([a-z][a-z0-9_]{0,29})$/.exec(toolId)?.[1];
}

/** The account and the operation of an X posts action id, or undefined. */
export function xPostsActionOf(action: string): { account: string; op: string } | undefined {
  const m = /^action:x_posts_([a-z][a-z0-9_]{0,29})\.([a-z_]+)$/.exec(action);
  return m === null ? undefined : { account: m[1] ?? '', op: m[2] ?? '' };
}

/** The operations that a level declares. */
export function xPostsOperations(level: string): { name: XOperation; effect: 'read' | 'change' }[] {
  if (level === 'off') return [];
  const read = X_READ_OPERATIONS.map((name) => ({ name, effect: 'read' as const }));
  if (level !== 'write') return read;
  return [...read, ...X_CHANGE_OPERATIONS.map((name) => ({ name, effect: 'change' as const }))];
}

export function xPostsDeclarations(account: string, level: XLevel): OperationDeclaration[] {
  const server = xPostsServerName(account);
  return xPostsOperations(level).map((o) => ({ sdkToolName: mcpToolName(server, o.name), action: xPostsAction(account, o.name), effect: o.effect }));
}

export interface XToolDeps {
  manager: Pick<XManager, 'request' | 'get' | 'limitedUntil' | 'noteLimit'>;
  spending: Spending;
  ownWrites?: OwnWrites;
  redact?: (text: string) => string;
  now?: () => Date;
}

/** The time of a reset in words: `14:05 UTC, in about 12 minutes`. */
export function resetText(resetAt: number, now: number): string {
  const minutes = Math.max(1, Math.ceil((resetAt - now) / 60_000));
  return `${new Date(resetAt).toISOString().slice(11, 16)} UTC, in about ${minutes} minute${minutes === 1 ? '' : 's'}`;
}

/** A short text in plain words for an error, for the model. */
export function xErrorText(err: unknown, now: number): string {
  if (err instanceof XSignInEndedError || err instanceof XNotSignedInError) return err.message;
  if (err instanceof XError) {
    const detail = err.detail !== undefined && err.detail !== '' ? ` X says: ${err.detail}` : '';
    if (err.problem === 'usage-capped' || err.status === 402) {
      return `X refused the call: the developer app of this account has reached its usage cap, or has no credits left. The user can buy credits in the developer console of X.${detail}`;
    }
    if (err.status === 429) return `X allows no more calls of this kind for now. Try again after ${resetText(err.resetAt ?? now + 15 * 60_000, now)}.`;
    if (err.status === 404) return `X found no such post or user. Check the id or the user name: use one that a search or a read gave.${detail}`;
    if (err.status === 403 && /duplicate/i.test(err.detail ?? err.message)) {
      return 'X refused the post: it has the same text as a recent post of this account. Change the text.';
    }
    if (err.status === 403) {
      return `X refused the operation: the access that X granted to this account does not allow it, or the post or the user is protected. The user can change the level on the page of the account and sign in again.${detail}`;
    }
    if (err.status === 401) return 'X refused the access of this account. The user may need to sign in again on the page of the account.';
    if (err.status === 400) return `X refused the request as it is.${detail || ` ${err.message}`}`;
    if (err.status === 0) return `X could not be reached: ${err.message}`;
    return `X answered with an error: ${err.message}`;
  }
  return `The operation failed: ${err instanceof Error ? err.message : String(err)}`;
}

/** What a read of a list of posts costs at most for each post: the post and its author. */
function perPost(a: XAccount, owned: boolean): number {
  return (owned && a.ownsApp ? a.spending.prices.ownedRead : a.spending.prices.postRead) + a.spending.prices.userRead;
}

/** The ids of the posts and of the users of an answer, for the spending counter. */
function idsOf(answer: { data?: XPost[] | XPost; includes?: { users?: XUser[]; tweets?: XPost[]; posts?: XPost[] } }): { posts: string[]; users: string[] } {
  const data = answer.data === undefined ? [] : Array.isArray(answer.data) ? answer.data : [answer.data];
  return { posts: [...data, ...includedPosts(answer)].map((p) => p.id), users: (answer.includes?.users ?? []).map((u) => u.id) };
}

/** The operations of one account, as plain functions. The SDK server and the tests call them. */
export function xOperationsOf(accountName: string, deps: XToolDeps) {
  const redact = deps.redact ?? ((t: string) => t);
  const now = () => (deps.now ?? (() => new Date()))().getTime();
  const done = (text: string): ToolResult => okResult(redact(capText(text, MAX_X_RESULT_CHARS)));
  const failed = (text: string): ToolResult => errorResult(redact(text));

  function account(): XAccount | { error: string } {
    const a = deps.manager.get(accountName);
    if (a === undefined) return { error: `There is no X account named ${accountName} now.` };
    return a;
  }

  function me(a: XAccount): string | { error: string } {
    if (a.userId === null) return { error: `The user id of the X account ${a.name} is not known. The user can sign in again on the page of the account.` };
    return a.userId;
  }

  /** Calls X for one kind of call, with the rate limit that X reported for that kind. */
  async function call(kind: string, req: Parameters<XToolDeps['manager']['request']>[1]): Promise<unknown> {
    const until = deps.manager.limitedUntil(accountName, kind);
    if (until !== undefined) throw new XError(429, 'rate limited', 'rate-limit-exceeded', undefined, undefined, until);
    try {
      return await deps.manager.request(accountName, req);
    } catch (err) {
      if (err instanceof XError && err.status === 429 && err.problem !== 'usage-capped') deps.manager.noteLimit(accountName, kind, err.resetAt ?? now() + 15 * 60_000);
      throw err;
    }
  }

  const fail = (err: unknown) => failed(xErrorText(err, now()));

  /** A read of a list of posts, kept to what the spending limit still allows. */
  async function readList(
    missionId: UsageUser,
    o: { kind: string; url: string; query?: Record<string, string | number | readonly string[] | undefined>; min: number; wanted: number; owned: boolean; what: string },
  ): Promise<ToolResult> {
    const a = account();
    if ('error' in a) return failed(a.error);
    const per = perPost(a, o.owned);
    const left = deps.spending.itemsLeft(a, per);
    if (left < o.min) {
      const text = deps.spending.refusal(a, per * o.min) ?? `The spending limit of the X account ${a.name} leaves room for ${left} post(s), fewer than the ${o.min} that X gives at least. No call was made.`;
      return failed(text);
    }
    const max = Math.max(o.min, Math.min(o.wanted, left, MAX_READ_RESULTS));
    let r: XListAnswer;
    try {
      r = (await call(o.kind, { method: 'GET', url: o.url, query: { ...(o.query ?? {}), max_results: max, 'tweet.fields': POST_FIELDS, expansions: ['author_id'], 'user.fields': USER_FIELDS } })) as XListAnswer;
    } catch (err) {
      return fail(err);
    }
    const ids = idsOf(r);
    deps.spending.countRead(a, missionId, o.owned ? { ownedPosts: ids.posts, users: ids.users } : ids);
    const posts = r.data ?? [];
    const users = r.includes?.users ?? [];
    const cut = max < o.wanted ? ` The spending limit allowed ${max} of the ${o.wanted} asked for.` : '';
    if (posts.length === 0) return done(`No posts: ${o.what}.${cut}`);
    const more = r.meta?.next_token !== undefined ? ' X has more posts than these.' : '';
    return done(`${posts.length} post(s): ${o.what}. Newest first.${cut}${more}\n${xBlock(posts.map((p, i) => postLines(p, users, i + 1)).join('\n\n'))}`);
  }

  /** Reads one post with its author, before a change, for a check or a text. */
  async function readPost(a: XAccount, who: UsageUser, id: string, withAuthor: boolean): Promise<{ post: XPost; author: XUser | undefined } | { error: string }> {
    const cost = a.spending.prices.postRead + (withAuthor ? a.spending.prices.userRead : 0);
    const refused = deps.spending.refusal(a, cost);
    if (refused !== undefined) return { error: refused };
    try {
      const r = (await call('get_post', { method: 'GET', url: `${X_API_BASE}/tweets/${id}`, query: { 'tweet.fields': POST_FIELDS, ...(withAuthor ? { expansions: ['author_id'], 'user.fields': USER_FIELDS } : {}) } })) as XOneAnswer;
      deps.spending.countRead(a, who, idsOf(r));
      if (r.data === undefined) return { error: 'X found no such post.' };
      return { post: r.data, author: r.includes?.users?.find((u) => u.id === r.data?.author_id) };
    } catch (err) {
      return { error: xErrorText(err, now()) };
    }
  }

  /** A post or a reply, after the checks of the text and of the spending limit. */
  async function create(missionId: MissionId, text: string, replyTo: string | undefined): Promise<ToolResult> {
    const a = account();
    if ('error' in a) return failed(a.error);
    const problem = postTextProblem(text, a.longPosts);
    if (problem !== undefined) return failed(problem);
    const link = hasLink(text);
    const cost = link ? a.spending.prices.postCreateLink : a.spending.prices.postCreate;
    const refused = deps.spending.refusal(a, cost);
    if (refused !== undefined) return failed(refused);
    let r: { data?: { id?: string; text?: string } };
    try {
      r = (await call('create_post', { method: 'POST', url: `${X_API_BASE}/tweets`, json: { text, ...(replyTo !== undefined ? { reply: { in_reply_to_tweet_id: replyTo } } : {}) } })) as typeof r;
    } catch (err) {
      return fail(err);
    }
    deps.spending.countWrite(a, missionId, link ? 'postCreateLink' : 'postCreate');
    const id = r.data?.id ?? '';
    // The triggers of this account do not start this mission with its own post.
    if (id !== '') deps.ownWrites?.add(accountName, { place: X_POST_PLACE, itemId: id, missionId, anyVersion: true }, a.checkMinutes * 60);
    return done(`${replyTo !== undefined ? `Posted the reply to the post ${replyTo}` : 'Posted'} from @${a.username ?? a.name}. Post id: ${id}. It is public now. Estimated cost: ${usd(cost)}.`);
  }

  /** A change of the account's relation to a post: like, repost, bookmark, and undoing them. */
  async function relation(missionId: MissionId, kind: string, method: 'POST' | 'DELETE', path: (me: string, post: string) => string, postId: string, words: string): Promise<ToolResult> {
    const a = account();
    if ('error' in a) return failed(a.error);
    const id = me(a);
    if (typeof id !== 'string') return failed(id.error);
    const refused = deps.spending.refusal(a, a.spending.prices.otherChange);
    if (refused !== undefined) return failed(refused);
    try {
      await call(kind, { method, url: `${X_API_BASE}${path(id, postId)}`, ...(method === 'POST' ? { json: { tweet_id: postId } } : {}) });
    } catch (err) {
      return fail(err);
    }
    deps.spending.countWrite(a, missionId, 'otherChange');
    return done(`${words} the post ${postId} with @${a.username ?? a.name}.`);
  }

  return {
    async search(missionId: MissionId, args: { query: string; max_results?: number | undefined }): Promise<ToolResult> {
      return readList(missionId, { kind: 'search', url: `${X_API_BASE}/tweets/search/recent`, query: { query: args.query }, min: 10, wanted: args.max_results ?? 10, owned: false, what: `recent posts of the last 7 days for the query ${JSON.stringify(args.query)}` });
    },

    async get_post(missionId: MissionId, args: { post_id: string; with_replied_to?: boolean | undefined }): Promise<ToolResult> {
      const a = account();
      if ('error' in a) return failed(a.error);
      const p = a.spending.prices;
      const cost = (p.postRead + p.userRead) * (args.with_replied_to === true ? 2 : 1);
      const refused = deps.spending.refusal(a, cost);
      if (refused !== undefined) return failed(refused);
      try {
        const expansions = args.with_replied_to === true ? ['author_id', 'referenced_tweets.id', 'referenced_tweets.id.author_id'] : ['author_id'];
        const r = (await call('get_post', { method: 'GET', url: `${X_API_BASE}/tweets/${args.post_id}`, query: { 'tweet.fields': POST_FIELDS, expansions, 'user.fields': USER_FIELDS } })) as XOneAnswer;
        deps.spending.countRead(a, missionId, idsOf(r));
        if (r.data === undefined) return failed('X found no such post.');
        const users = r.includes?.users ?? [];
        const parts = [postLines(r.data, users)];
        const parentId = repliedTo(r.data);
        if (args.with_replied_to === true && parentId !== undefined) {
          const parent = includedPosts(r).find((x) => x.id === parentId);
          parts.push(parent === undefined ? `The post ${parentId} that it replies to could not be read.` : `The post that it replies to:\n${postLines(parent, users)}`);
        }
        return done(`The post ${r.data.id}.\n${xBlock(parts.join('\n\n'))}`);
      } catch (err) {
        return fail(err);
      }
    },

    async get_user(missionId: MissionId, args: { username: string }): Promise<ToolResult> {
      const a = account();
      if ('error' in a) return failed(a.error);
      const refused = deps.spending.refusal(a, a.spending.prices.userRead);
      if (refused !== undefined) return failed(refused);
      try {
        const r = (await call('get_user', { method: 'GET', url: `${X_API_BASE}/users/by/username/${args.username.replace(/^@/, '')}`, query: { 'user.fields': USER_FIELDS } })) as { data?: XUser };
        if (r.data === undefined) return failed('X found no such user.');
        deps.spending.countRead(a, missionId, { users: [r.data.id] });
        return done(`The profile of @${oneLine(r.data.username ?? '', 20)}.\n${xBlock(userLines(r.data))}`);
      } catch (err) {
        return fail(err);
      }
    },

    async user_posts(missionId: MissionId, args: { username: string; max_results?: number | undefined; include_replies?: boolean | undefined }): Promise<ToolResult> {
      const a = account();
      if ('error' in a) return failed(a.error);
      const name = args.username.replace(/^@/, '');
      let userId: string;
      if (a.username !== null && name.toLowerCase() === a.username.toLowerCase() && a.userId !== null) userId = a.userId;
      else {
        const refused = deps.spending.refusal(a, a.spending.prices.userRead);
        if (refused !== undefined) return failed(refused);
        try {
          const r = (await call('get_user', { method: 'GET', url: `${X_API_BASE}/users/by/username/${name}` })) as { data?: XUser };
          if (r.data === undefined) return failed('X found no such user.');
          deps.spending.countRead(a, missionId, { users: [r.data.id] });
          userId = r.data.id;
        } catch (err) {
          return fail(err);
        }
      }
      return readList(missionId, {
        kind: 'user_posts',
        url: `${X_API_BASE}/users/${userId}/tweets`,
        query: { exclude: args.include_replies === true ? ['retweets'] : ['retweets', 'replies'] },
        min: 5,
        wanted: args.max_results ?? 10,
        owned: userId === a.userId,
        what: `recent posts of @${name}`,
      });
    },

    async mentions(missionId: MissionId, args: { max_results?: number | undefined }): Promise<ToolResult> {
      const a = account();
      if ('error' in a) return failed(a.error);
      const id = me(a);
      if (typeof id !== 'string') return failed(id.error);
      return readList(missionId, { kind: 'mentions', url: `${X_API_BASE}/users/${id}/mentions`, min: 5, wanted: args.max_results ?? 10, owned: true, what: `recent posts that mention @${a.username ?? a.name}` });
    },

    async home_timeline(missionId: MissionId, args: { max_results?: number | undefined }): Promise<ToolResult> {
      const a = account();
      if ('error' in a) return failed(a.error);
      const id = me(a);
      if (typeof id !== 'string') return failed(id.error);
      return readList(missionId, { kind: 'home_timeline', url: `${X_API_BASE}/users/${id}/timelines/reverse_chronological`, min: 1, wanted: args.max_results ?? 10, owned: false, what: `the home timeline of @${a.username ?? a.name}` });
    },

    async bookmarks(missionId: MissionId, args: { max_results?: number | undefined }): Promise<ToolResult> {
      const a = account();
      if ('error' in a) return failed(a.error);
      const id = me(a);
      if (typeof id !== 'string') return failed(id.error);
      return readList(missionId, { kind: 'bookmarks', url: `${X_API_BASE}/users/${id}/bookmarks`, min: 1, wanted: args.max_results ?? 10, owned: true, what: `the bookmarks of @${a.username ?? a.name}` });
    },

    post: (missionId: MissionId, args: { text: string }) => create(missionId, args.text, undefined),

    reply: (missionId: MissionId, args: { post_id: string; text: string }) => create(missionId, args.text, args.post_id),

    async delete_post(missionId: MissionId, args: { post_id: string }): Promise<ToolResult> {
      const a = account();
      if ('error' in a) return failed(a.error);
      const id = me(a);
      if (typeof id !== 'string') return failed(id.error);
      const refused = deps.spending.refusal(a, a.spending.prices.postRead + a.spending.prices.otherChange);
      if (refused !== undefined) return failed(refused);
      // Only a post of this account: the author is read first.
      const found = await readPost(a, missionId, args.post_id, false);
      if ('error' in found) return failed(found.error);
      if (found.post.author_id !== id) return failed(`The post ${args.post_id} is not a post of @${a.username ?? a.name}. delete_post deletes only a post of this account.`);
      try {
        await call('delete_post', { method: 'DELETE', url: `${X_API_BASE}/tweets/${args.post_id}` });
      } catch (err) {
        return fail(err);
      }
      deps.spending.countWrite(a, missionId, 'otherChange');
      return done(`Deleted the post ${args.post_id} of @${a.username ?? a.name}. People who saw it may have kept a copy.`);
    },

    like: (missionId: MissionId, args: { post_id: string }) => relation(missionId, 'like', 'POST', (u) => `/users/${u}/likes`, args.post_id, 'Liked'),
    unlike: (missionId: MissionId, args: { post_id: string }) => relation(missionId, 'unlike', 'DELETE', (u, p) => `/users/${u}/likes/${p}`, args.post_id, 'Removed the like of'),
    repost: (missionId: MissionId, args: { post_id: string }) => relation(missionId, 'repost', 'POST', (u) => `/users/${u}/retweets`, args.post_id, 'Reposted'),
    undo_repost: (missionId: MissionId, args: { post_id: string }) => relation(missionId, 'undo_repost', 'DELETE', (u, p) => `/users/${u}/retweets/${p}`, args.post_id, 'Undid the repost of'),
    bookmark: (missionId: MissionId, args: { post_id: string }) => relation(missionId, 'bookmark', 'POST', (u) => `/users/${u}/bookmarks`, args.post_id, 'Bookmarked'),
    remove_bookmark: (missionId: MissionId, args: { post_id: string }) => relation(missionId, 'remove_bookmark', 'DELETE', (u, p) => `/users/${u}/bookmarks/${p}`, args.post_id, 'Removed the bookmark of'),

    /** Reads a post for an approval text. */
    readPost,
  };
}

const postId = z.string().regex(/^\d{1,19}$/).describe('The id of a post: digits only, as a search or a read gave it.');
const howMany = (min: number, def: number) => z.number().int().min(1).max(MAX_READ_RESULTS).optional().describe(`How many posts to give, from ${min} to ${MAX_READ_RESULTS}. Default ${def}. Each post costs money at X: ask for few.`);
const username = z.string().regex(/^@?[A-Za-z0-9_]{1,15}$/).describe('A user name of X, such as "xdevelopers", with or without @.');

function sdkTools(account: XAccount, missionId: MissionId, deps: XToolDeps) {
  const ops = xOperationsOf(account.name, deps);
  const who = account.username !== null ? `the X account @${account.username}` : `the X account ${account.name}`;
  const longNote = account.longPosts ? `This account may post up to ${MAX_LONG_POST_CHARS} characters.` : `At most ${MAX_POST_CHARS} characters, as X counts them: a link counts 23.`;
  const all = {
    search: tool('search', `Searches the recent posts of the last 7 days on X, as ${who}. The query uses the operators of X, such as "from:name", "to:name", "@name", "-is:retweet", "lang:en". At most 512 characters. X gives at least 10 posts. Each post costs money at X.`, { query: z.string().min(1).max(512).describe('The search query.'), max_results: howMany(10, 10) }, (x) => ops.search(missionId, x)),
    get_post: tool('get_post', 'Reads one post on X with its author. With with_replied_to, it also reads the post that it replies to.', { post_id: postId, with_replied_to: z.boolean().optional().describe('Also read the post that this post replies to.') }, (x) => ops.get_post(missionId, x)),
    get_user: tool('get_user', 'Reads the profile of a user of X by the user name.', { username }, (x) => ops.get_user(missionId, x)),
    user_posts: tool('user_posts', 'Reads the recent posts of one user of X, newest first. Reposts are left out. X gives at least 5 posts.', { username, max_results: howMany(5, 10), include_replies: z.boolean().optional().describe('Also give the replies of the user. Default false.') }, (x) => ops.user_posts(missionId, x)),
    mentions: tool('mentions', `Reads the recent posts that mention ${who}, newest first. X gives at least 5 posts.`, { max_results: howMany(5, 10) }, (x) => ops.mentions(missionId, x)),
    home_timeline: tool('home_timeline', `Reads the home timeline of ${who}: the recent posts of the accounts it follows and its own, newest first.`, { max_results: howMany(1, 10) }, (x) => ops.home_timeline(missionId, x)),
    bookmarks: tool('bookmarks', `Reads the bookmarks of ${who}.`, { max_results: howMany(1, 10) }, (x) => ops.bookmarks(missionId, x)),
    post: tool('post', `Posts a new public post from ${who}. It is public at once and cannot be taken back from people who saw it. ${longNote} A post with a link costs much more at X.`, { text: z.string().min(1).max(MAX_LONG_POST_CHARS).describe('The text of the post.') }, (x) => ops.post(missionId, x)),
    reply: tool('reply', `Posts a public reply from ${who} to a post. It is public at once. ${longNote}`, { post_id: postId, text: z.string().min(1).max(MAX_LONG_POST_CHARS).describe('The text of the reply.') }, (x) => ops.reply(missionId, x)),
    delete_post: tool('delete_post', `Deletes a post of ${who}. Only a post of this account.`, { post_id: postId }, (x) => ops.delete_post(missionId, x)),
    like: tool('like', `Likes a post with ${who}.`, { post_id: postId }, (x) => ops.like(missionId, x)),
    unlike: tool('unlike', `Removes the like of ${who} from a post.`, { post_id: postId }, (x) => ops.unlike(missionId, x)),
    repost: tool('repost', `Reposts a post with ${who}. Quoting is not available.`, { post_id: postId }, (x) => ops.repost(missionId, x)),
    undo_repost: tool('undo_repost', `Undoes a repost of ${who}.`, { post_id: postId }, (x) => ops.undo_repost(missionId, x)),
    bookmark: tool('bookmark', `Bookmarks a post for ${who}.`, { post_id: postId }, (x) => ops.bookmark(missionId, x)),
    remove_bookmark: tool('remove_bookmark', `Removes a bookmark of ${who}.`, { post_id: postId }, (x) => ops.remove_bookmark(missionId, x)),
  };
  return xPostsOperations(account.level).map((o) => all[o.name]);
}

/**
 * The tool definition of one account. `blocked` is set when no run may use it now, such as after
 * the sign-in ended: the gate refuses each call with that text.
 */
export function xPostsToolDefinition(account: XAccount, deps: XToolDeps, blocked?: string): ToolDefinition {
  const server = xPostsServerName(account.name);
  return {
    id: xPostsToolId(account.name),
    operations: xPostsDeclarations(account.name, account.level),
    credentials: [],
    ...(blocked !== undefined ? { blocked } : {}),
    provide(ctx) {
      // The account is read again for each run, so a change of its settings applies to the next run.
      const a = deps.manager.get(account.name) ?? account;
      return { mcpServers: { [server]: createSdkMcpServer({ name: server, version: '1.0.0', tools: sdkTools(a, ctx.missionId, deps) }) } };
    },
  };
}

/**
 * The readable text of an approval request of a changing operation (§G): the account, the whole
 * text and its length, the post it replies to, and the estimated cost; or the text and the author
 * of the post that a like, a repost, a bookmark or a deletion is about.
 */
export async function xApprovalDetails(accountName: string, op: string, input: Record<string, unknown>, deps: XToolDeps, missionId: MissionId): Promise<string | undefined> {
  const a = deps.manager.get(accountName);
  if (a === undefined) return undefined;
  const ops = xOperationsOf(accountName, deps);
  const handle = a.username !== null ? `@${a.username}` : `the account ${a.name}`;
  const str = (v: unknown) => (typeof v === 'string' ? v : '');
  const id = str(input.post_id).trim();
  async function postText(label: string): Promise<string[]> {
    if (!/^\d{1,19}$/.test(id)) return [`${label}: the post ${id || '(no id)'}.`];
    const found = await ops.readPost(a as XAccount, missionId, id, true);
    if ('error' in found) return [`${label}: the post ${id}. It could not be read: ${found.error}`];
    return [`${label}: the post ${id} by ${userLabel(found.author, found.post.author_id)}:`, oneLine(found.post.text ?? '', 2000)];
  }
  if (op === 'post' || op === 'reply') {
    const text = str(input.text);
    const link = hasLink(text);
    const cost = costOf({ [link ? 'postCreateLink' : 'postCreate']: 1 }, a.spending.prices);
    const limit = a.longPosts ? MAX_LONG_POST_CHARS : MAX_POST_CHARS;
    return [
      op === 'post' ? `Post this on X from ${handle}. It is public at once and cannot be taken back from people who saw it.` : `Post this reply on X from ${handle}. It is public at once and cannot be taken back from people who saw it.`,
      ...(op === 'reply' ? await postText('It replies to') : []),
      `Characters: about ${postLength(text)} of ${limit}, as X counts them (a link counts 23).`,
      `Estimated cost: ${usd(cost)}.`,
      link ? `This post contains a link. X charges ${usd(a.spending.prices.postCreateLink)} for it instead of ${usd(a.spending.prices.postCreate)}.` : null,
      'The whole text:',
      text,
    ]
      .filter((l): l is string => l !== null)
      .join('\n');
  }
  const verbs: Record<string, string> = {
    delete_post: `Delete this post of ${handle}`,
    like: `Like this post with ${handle}`,
    unlike: `Remove the like of ${handle} from this post`,
    repost: `Repost this post with ${handle}. A repost is public at once`,
    undo_repost: `Undo the repost of this post by ${handle}`,
    bookmark: `Bookmark this post for ${handle}`,
    remove_bookmark: `Remove this post from the bookmarks of ${handle}`,
  };
  const verb = verbs[op];
  if (verb === undefined) return undefined;
  const cost = op === 'delete_post' ? a.spending.prices.postRead + a.spending.prices.otherChange : a.spending.prices.otherChange;
  return [...(await postText(verb)), `Estimated cost: ${usd(cost)}.`].join('\n');
}
