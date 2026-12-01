import { afterEach, describe, expect, it } from 'vitest';
import type { MissionId } from '../../types.js';
import { defaultSpending, DEFAULT_PRICES } from './accounts.js';
import { costOf, createSpending, usageKey, usd } from './spending.js';
import { xAccountOf, xRig, xSignIn, type XRig } from './test-helpers.js';

/** The spending counter of the X accounts (§A.7). */

let rigs: XRig[] = [];
afterEach(async () => {
  for (const r of rigs) await r.stop();
  rigs = [];
});

const M1 = 'm1' as MissionId;
const M2 = 'm2' as MissionId;

function counter(start = '2026-11-30T10:00:00.000Z') {
  const store = new Map<string, string>();
  const clock = { now: new Date(start) };
  const notices: string[] = [];
  const s = createSpending({ storage: { get: (k) => store.get(k), set: (k, v) => void store.set(k, v) }, now: () => clock.now, notifyUser: (t) => notices.push(t) });
  return { s, store, clock, notices };
}

describe('the counts and the estimate (§A.7)', () => {
  it('counts each kind per account, per mission and per UTC month, and keeps them in the state table', () => {
    const { s, store } = counter();
    const a = xAccountOf('news');
    s.countRead(a, M1, { posts: ['1', '2'], users: ['u1'] });
    s.countRead(a, M1, { ownedPosts: ['3'] });
    s.countWrite(a, M1, 'postCreate');
    s.countWrite(a, M2, 'postCreateLink');
    s.countWrite(a, M2, 'otherChange');
    const u = s.usage('news');
    expect(u.month).toBe('2026-11');
    expect(u.byUser[M1]).toEqual({ postRead: 2, userRead: 1, ownedRead: 1, postCreate: 1, postCreateLink: 0, otherChange: 0 });
    expect(u.byUser[M2]).toEqual({ postRead: 0, userRead: 0, ownedRead: 0, postCreate: 0, postCreateLink: 1, otherChange: 1 });
    expect(store.has(usageKey('news', '2026-11'))).toBe(true);
    const est = s.standing(a).estimateUsd;
    const expected = 2 * DEFAULT_PRICES.postRead + DEFAULT_PRICES.userRead + DEFAULT_PRICES.ownedRead + DEFAULT_PRICES.postCreate + DEFAULT_PRICES.postCreateLink + DEFAULT_PRICES.otherChange;
    expect(est).toBeCloseTo(expected, 9);
    expect(costOf({ postRead: 10 }, DEFAULT_PRICES)).toBeCloseTo(0.05, 9);
    expect(usd(0.2)).toBe('$0.20');
    expect(usd(0.015)).toBe('$0.015');
    expect(usd(5)).toBe('$5.00');
  });

  it('counts a post or a user read twice on the same UTC day once, and again on the next day', () => {
    const { s, clock } = counter();
    const a = xAccountOf('news');
    s.countRead(a, M1, { posts: ['1'], users: ['u1'] });
    s.countRead(a, M2, { posts: ['1'], users: ['u1'] });
    expect(s.usage('news').byUser[M2]).toBeUndefined();
    clock.now = new Date('2026-11-30T23:59:59.000Z');
    s.countRead(a, M1, { posts: ['1'] });
    expect(s.usage('news').byUser[M1]?.postRead).toBe(1);
    clock.now = new Date('2026-12-01T00:00:01.000Z');
    s.countRead(a, M1, { posts: ['1'] });
    // A new day and a new month.
    expect(s.usage('news').month).toBe('2026-12');
    expect(s.usage('news').byUser[M1]?.postRead).toBe(1);
    expect(s.usage('news', '2026-11').byUser[M1]?.postRead).toBe(1);
  });

  it('starts again at zero in a new UTC month', () => {
    const { s, clock } = counter('2026-11-30T23:00:00.000Z');
    const a = xAccountOf('news', { spending: { ...defaultSpending(), monthlyLimitUsd: 0.02 } });
    s.countWrite(a, M1, 'postCreate');
    expect(s.refusal(a, 0.015)).toBeDefined();
    clock.now = new Date('2026-12-01T00:00:00.000Z');
    expect(s.standing(a).estimateUsd).toBe(0);
    expect(s.refusal(a, 0.015)).toBeUndefined();
  });

  it('refuses a call that would pass the limit, and tells the user once per month', () => {
    const { s, notices, clock } = counter();
    const a = xAccountOf('news', { spending: { ...defaultSpending(), monthlyLimitUsd: 0.03 } });
    s.countWrite(a, M1, 'postCreate');
    expect(s.refusal(a, 0.015)).toBeUndefined();
    s.countWrite(a, M1, 'postCreate');
    const text = s.refusal(a, 0.015);
    expect(text).toContain('is reached');
    expect(text).toContain('No call was made');
    expect(s.refusal(a, 0.2)).toBeDefined();
    expect(notices.length).toBe(1);
    expect(s.standing(a).noticeAt).not.toBeNull();
    clock.now = new Date('2026-12-02T00:00:00.000Z');
    s.countWrite(a, M1, 'postCreate');
    s.countWrite(a, M1, 'postCreate');
    s.refusal(a, 0.015);
    expect(notices.length).toBe(2);
    // A call that would pass the limit, before it is reached, says so.
    const b = xAccountOf('home', { spending: { ...defaultSpending(), monthlyLimitUsd: 0.1 } });
    expect(s.refusal(b, 0.2)).toContain('would cost about $0.20');
  });

  it('a limit of 0 refuses every call that costs', () => {
    const { s } = counter();
    const a = xAccountOf('news', { spending: { ...defaultSpending(), monthlyLimitUsd: 0 } });
    expect(s.refusal(a, 0.001)).toContain('limit of the X account news is 0');
    expect(s.itemsLeft(a, 0.005)).toBe(0);
  });

  it('tells how many items a read may still ask for', () => {
    const { s } = counter();
    const a = xAccountOf('news', { spending: { ...defaultSpending(), monthlyLimitUsd: 0.1 } });
    expect(s.itemsLeft(a, 0.015)).toBe(6);
    s.countWrite(a, M1, 'postCreate');
    expect(s.itemsLeft(a, 0.015)).toBe(5);
  });
});

describe('the spending limit in the tool (§A.7)', () => {
  async function setup(limit: number) {
    const r = await xRig();
    rigs.push(r);
    await xSignIn(r, 'news', { spending: { ...defaultSpending(), monthlyLimitUsd: limit } });
    return r;
  }

  it('refuses at the limit with no call to X', async () => {
    // The sign-in used one user read, $0.01.
    const r = await setup(0.03);
    const ops = r.ops('news');
    expect((await ops.post(M1, { text: 'first' })).isError).toBeUndefined();
    const before = r.fake.requests.length;
    const refused = await ops.post(M1, { text: 'second' });
    expect(refused.isError).toBe(true);
    expect(r.fake.requests.length).toBe(before);
    expect(r.notices.length).toBe(1);
    await ops.like(M1, { post_id: '1' });
    expect(r.notices.length).toBe(1);
  });

  it('a read near the limit asks X for fewer items', async () => {
    // Each post of a search costs at most a post read and an author read: $0.015. The sign-in used one user read.
    const r = await setup(0.2);
    const anna = r.fake.addUser('anna');
    for (let i = 0; i < 30; i++) r.fake.addPost(anna, `cats ${i}`);
    const res = await r.ops('news').search(M1, { query: 'cats', max_results: 30 });
    expect(res.isError).toBeUndefined();
    expect(r.fake.calls('/2/tweets/search/recent')[0]?.query.get('max_results')).toBe('12');
    expect((res.content[0] as { text: string }).text).toContain('The spending limit allowed 12 of the 30');
  });

  it('refuses a read when fewer items are left than X gives at least', async () => {
    const r = await setup(0.1);
    const res = await r.ops('news').search(M1, { query: 'cats' });
    expect(res.isError).toBe(true);
    expect(r.fake.calls('/2/tweets/search/recent')).toEqual([]);
  });

  it('a limit of 0 makes no call that costs, and the sign-in still works', async () => {
    const r = await setup(0);
    expect(r.x.manager.state('news').state).toBe('ready');
    const res = await r.ops('news').get_user(M1, { username: 'anna' });
    expect(res.isError).toBe(true);
    expect(r.fake.calls('/2/users/by/username')).toEqual([]);
  });
});
