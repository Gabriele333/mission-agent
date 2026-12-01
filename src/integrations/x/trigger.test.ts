import { afterEach, describe, expect, it } from 'vitest';
import type { MissionId, Subscription, TriggerEvent, TriggerInstance } from '../../types.js';
import { X_POST_PLACE } from '../own-writes.js';
import { defaultSpending } from './accounts.js';
import { xRig, xSignIn, type XRig } from './test-helpers.js';
import { checkXManifest, createXTriggers, MAX_POSTS_PER_CHECK, validateXParams, X_MENTION_TRIGGER_ID, X_POST_TRIGGER_ID } from './trigger.js';

/** The triggers trigger:x.mention and trigger:x.post, against the fake X (§A.7, §B.2). */

let rigs: XRig[] = [];
let instances: TriggerInstance[] = [];
afterEach(async () => {
  for (const i of instances) await i.stop();
  instances = [];
  for (const r of rigs) await r.stop();
  rigs = [];
});

const M1 = 'm1' as MissionId;
const M2 = 'm2' as MissionId;

async function setup(extra: Parameters<typeof xSignIn>[2] = {}) {
  const r = await xRig();
  rigs.push(r);
  const res = await xSignIn(r, 'news', extra);
  if (!res.ok) throw new Error(res.text);
  const events: { missionId: MissionId; event: TriggerEvent }[] = [];
  const notices: { text: string; missions: MissionId[] }[] = [];
  const saved = new Map<string, Map<string, string>>();
  const timers: number[] = [];
  const t = createXTriggers({ manager: r.x.manager, spending: r.x.spending, ownWrites: r.ownWrites, now: () => r.clock.now, log: (x) => r.logs.push(x), setTimer: (_fn, ms) => timers.push(ms), clearTimer: () => {} });
  const start = async (kind: 'mention' | 'post', subs: Subscription[]) => {
    const def = t.definitions.find((d) => d.id === (kind === 'mention' ? X_MENTION_TRIGGER_ID : X_POST_TRIGGER_ID));
    const own = saved.get(kind) ?? new Map<string, string>();
    saved.set(kind, own);
    const inst = def?.create({
      emit: (missionId, event) => events.push({ missionId, event }),
      credentials: {},
      position: { get: (k) => own.get(k), set: (k, v) => void own.set(k, v), delete: (k) => void own.delete(k) },
      notify: (text, missions) => notices.push({ text, missions }),
    });
    if (inst === null || inst === undefined) throw new Error('no instance');
    instances.push(inst);
    await inst.setSubscriptions(subs);
    await (kind === 'mention' ? t.mention : t.post).tick('news');
    return inst;
  };
  /** A new post, a minute later. */
  const later = () => {
    r.clock.now = new Date(r.clock.now.getTime() + 60_000);
    return r.clock.now.toISOString();
  };
  return { r, t, events, notices, saved, timers, start, later };
}

const mentionSub = (missionId: MissionId, params: Record<string, unknown> = {}): Subscription => ({ missionId, params: { account: 'news', ...params } });
const postSub = (missionId: MissionId, query: string, params: Record<string, unknown> = {}): Subscription => ({ missionId, params: { account: 'news', query, ...params } });

describe('the parameters of the X triggers (§B.2)', () => {
  it('checks the account, the query, the senders and the text', () => {
    const exists = (n: string) => n === 'news';
    expect(validateXParams('mention', { account: 'news' }, exists)).toBeNull();
    expect(validateXParams('mention', { account: 'news', from: ['anna', '@bob'], text_contains: 'help' }, exists)).toBeNull();
    expect(validateXParams('mention', {}, exists)).toContain('needs "account"');
    expect(validateXParams('mention', { account: 'home' }, exists)).toContain('no X account with that name');
    expect(validateXParams('mention', { account: 'news', from: ['not a name!'] }, exists)).toContain('not a user name');
    expect(validateXParams('mention', { account: 'news', query: 'x' }, exists)).toContain('unknown parameters: query');
    expect(validateXParams('post', { account: 'news' }, exists)).toContain('needs "query"');
    expect(validateXParams('post', { account: 'news', query: 'x'.repeat(513) }, exists)).toContain('512');
    expect(validateXParams('post', { account: 'news', query: 'from:anna' }, exists)).toBeNull();
    expect(validateXParams('post', { account: 'news', query: 'a', from: ['anna'] }, exists)).toContain('unknown parameters: from');
  });

  it("needs the account's posts tool with get_post not Off", () => {
    expect(checkXManifest({ account: 'news' }, { tools: [], gates: [] })).toContain('needs the tool tool:x_posts_news');
    expect(checkXManifest({ account: 'news' }, { tools: ['tool:x_posts_news'], gates: [{ use: 'gate:allow', for: 'action:x_posts_news.search' }] })).toContain('get_post set to Ask or Allowed');
    expect(checkXManifest({ account: 'news' }, { tools: ['tool:x_posts_news'], gates: [{ use: 'gate:require_approval', for: 'action:x_posts_news.get_post' }] })).toBeNull();
  });
});

describe('the checks for new posts (§A.7, §B.2)', () => {
  it('delivers nothing old at the first start and makes no call, then one event for each new mention', async () => {
    const { r, t, events, start, later } = await setup();
    const anna = r.fake.addUser('anna', 'Anna');
    r.fake.addPost(anna, '@owner_account an old mention', { created_at: '2026-11-29T10:00:00.000Z' });
    await start('mention', [mentionSub(M1)]);
    expect(events).toEqual([]);
    expect(r.fake.calls(`/2/users/${r.fake.me.id}/mentions`)).toEqual([]);
    const p = r.fake.addPost(anna, '@owner_account can you help\nwith this?', { created_at: later() });
    await t.mention.tick('news');
    expect(events.length).toBe(1);
    const e = events[0]?.event;
    expect(events[0]?.missionId).toBe(M1);
    expect(e?.key).toBe(`x:news:${p.id}:${X_MENTION_TRIGGER_ID}`);
    expect(e?.summary).toBe('New mention from @anna: @owner_account can you help with this?');
    expect(e?.outside).toBe('a post on X');
    expect(e?.data).toMatchObject({ post_id: p.id, author_username: 'anna', author_id: anna.id, text: '@owner_account can you help\nwith this?', in_reply_to_post_id: '' });
    const q = r.fake.calls(`/2/users/${r.fake.me.id}/mentions`)[0]?.query;
    expect(q?.get('start_time')).toBe('2026-11-30T10:00:00Z');
    // The next check asks for what is newer than the last post.
    await t.mention.tick('news');
    expect(r.fake.calls(`/2/users/${r.fake.me.id}/mentions`)[1]?.query.get('since_id')).toBe(p.id);
    expect(events.length).toBe(1);
    // Each returned post is an owned read, counted under the checks.
    expect(r.x.spending.usage('news').byUser.checks?.ownedRead).toBe(1);
  });

  it('applies the filters from and text_contains for each mission', async () => {
    const { r, t, events, start, later } = await setup();
    const anna = r.fake.addUser('anna');
    const bob = r.fake.addUser('bob');
    await start('mention', [mentionSub(M1, { from: ['@Anna'] }), mentionSub(M2, { text_contains: 'URGENT' })]);
    r.fake.addPost(anna, '@owner_account hello', { created_at: later() });
    r.fake.addPost(bob, '@owner_account this is urgent', { created_at: later() });
    await t.mention.tick('news');
    expect(events.map((e) => [e.missionId, e.event.data.author_username])).toEqual([
      [M1, 'anna'],
      [M2, 'bob'],
    ]);
  });

  it('keeps its position across a restart', async () => {
    const { r, t, events, start, later } = await setup();
    const anna = r.fake.addUser('anna');
    const first = await start('post', [postSub(M1, 'cats')]);
    const p1 = r.fake.addPost(anna, 'cats one', { created_at: later() });
    await t.post.tick('news');
    expect(events.length).toBe(1);
    await first.stop();
    instances = instances.filter((i) => i !== first);
    const p2 = r.fake.addPost(anna, 'cats two', { created_at: later() });
    await start('post', [postSub(M1, 'cats')]);
    expect(events.map((e) => e.event.data.post_id)).toEqual([p1.id, p2.id]);
    // The first check after the restart asks for what is newer than the post seen before it.
    const calls = r.fake.calls('/2/tweets/search/recent');
    expect(calls[1]?.query.get('since_id')).toBe(p1.id);
    expect(calls[1]?.query.get('start_time')).toBeNull();
  });

  it('takes at most a fixed number of posts in one check, and says so', async () => {
    const { r, t, events, notices, start, later } = await setup();
    const anna = r.fake.addUser('anna');
    await start('post', [postSub(M1, 'cats')]);
    const at = later();
    for (let i = 0; i < MAX_POSTS_PER_CHECK + 5; i++) r.fake.addPost(anna, `cats ${i}`, { created_at: at });
    await t.post.tick('news');
    expect(events.length).toBe(MAX_POSTS_PER_CHECK);
    expect(r.fake.calls('/2/tweets/search/recent')[0]?.query.get('max_results')).toBe(String(MAX_POSTS_PER_CHECK));
    expect(notices.length).toBe(1);
    expect(notices[0]?.text).toContain('skipped the older ones');
    expect(notices[0]?.missions).toEqual([M1]);
    // Oldest first, so the runs follow the order of the posts.
    expect(events[0]?.event.data.text).toBe('cats 5');
  });

  it('shares one check between subscriptions with the same query', async () => {
    const { r, t, events, start, later } = await setup();
    const anna = r.fake.addUser('anna');
    await start('post', [postSub(M1, 'cats'), postSub(M2, ' cats '), postSub(M2, 'dogs')]);
    expect(t.post.checks()).toBe(2);
    r.fake.addPost(anna, 'cats and dogs', { created_at: later() });
    await t.post.tick('news');
    expect(r.fake.calls('/2/tweets/search/recent').map((x) => x.query.get('query')).sort()).toEqual(['cats', 'dogs']);
    expect(events.filter((e) => e.event.triggerId === X_POST_TRIGGER_ID).map((e) => e.missionId).sort()).toEqual([M1, M2, M2]);
    expect(events[0]?.event.summary).toContain('New post from @anna');
  });

  it('does not start a mission with its own post, and other missions still get it', async () => {
    const { r, t, events, start, later } = await setup();
    await start('post', [postSub(M1, 'launch'), postSub(M2, 'launch')]);
    later();
    const posted = await r.ops('news').post(M1, { text: 'launch day' });
    const id = /Post id: (\d+)/.exec((posted.content[0] as { text: string }).text)?.[1] ?? '';
    expect(r.ownWrites.writersOf('news', X_POST_PLACE, { id }).has(M1)).toBe(true);
    await t.post.tick('news');
    expect(events.map((e) => e.missionId)).toEqual([M2]);
  });

  it('makes no check call at the spending limit', async () => {
    const { r, t, events, start, later } = await setup({ spending: { ...defaultSpending(), monthlyLimitUsd: 0 } });
    const anna = r.fake.addUser('anna');
    await start('mention', [mentionSub(M1)]);
    r.fake.addPost(anna, '@owner_account hi', { created_at: later() });
    await t.mention.tick('news');
    expect(events).toEqual([]);
    expect(r.fake.calls(`/2/users/${r.fake.me.id}/mentions`)).toEqual([]);
    expect(r.notices.length).toBe(1);
  });

  it('after a rate limit, waits until the reset before the next check', async () => {
    const { r, t, events, timers, start, later } = await setup();
    const anna = r.fake.addUser('anna');
    await start('mention', [mentionSub(M1)]);
    const reset = Math.floor(r.clock.now.getTime() / 1000) + 3600;
    r.fake.limitNext(`/2/users/${r.fake.me.id}/mentions`, reset);
    r.fake.addPost(anna, '@owner_account hi', { created_at: later() });
    await t.mention.tick('news');
    expect(events).toEqual([]);
    await t.mention.tick('news');
    expect(r.fake.calls(`/2/users/${r.fake.me.id}/mentions`).length).toBe(1);
    // The first timer was the interval of 15 minutes. A timer set after the limit waits about an hour.
    expect(timers[0]).toBe(15 * 60_000);
    r.clock.now = new Date((reset + 1) * 1000);
    await t.mention.tick('news');
    expect(events.length).toBe(1);
  });

  it('makes no call after the sign-in ended', async () => {
    const { r, t, events, start, later } = await setup();
    await start('mention', [mentionSub(M1)]);
    r.x.manager.update('news', (a) => ({ ...a, endedAt: r.clock.now.toISOString() }));
    later();
    await t.mention.tick('news');
    expect(events).toEqual([]);
    expect(r.fake.calls(`/2/users/${r.fake.me.id}/mentions`)).toEqual([]);
  });
});
