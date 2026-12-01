import type { MissionId } from '../../types.js';
import { USAGE_KINDS, type Prices, type UsageKind, type XAccount } from './accounts.js';

/**
 * The spending counter of the X accounts (§A.7). X charges each read and each write. The harness
 * counts what each call used, per account, per mission and per UTC month, and keeps the counts in
 * the `state` table of the database under `x_usage|<account>|<YYYY-MM>`. The estimate in dollars
 * is the counts times the prices of the account. It is an estimate kept by this agent: the console
 * of X holds the real amount.
 *
 * X counts a post or a user once per UTC day. The counter does the same for what it reads while it
 * runs, with a memory of the ids of the day. A restart forgets that memory, so after a restart the
 * estimate can be higher than the bill, never lower for this reason.
 *
 * Before a call that costs, the tool and the triggers ask `refusal`. At the limit, they make no
 * call. The user is told once per month, not once per call.
 */

export type Counts = Record<UsageKind, number>;

/** The use of the checks of the triggers, which serve several missions at once. */
export const CHECKS_USER = 'checks';
/** The use of the sign-in, which reads the profile of the account once. */
export const SIGN_IN_USER = 'sign-in';
export type UsageUser = MissionId | typeof CHECKS_USER | typeof SIGN_IN_USER;

export interface MonthUsage {
  month: string;
  byUser: Record<string, Counts>;
  /** When the user was told that the limit of this month was reached. */
  noticeAt: string | null;
}

export interface UsageStorage {
  get(key: string): string | undefined;
  set(key: string, value: string): void;
}

export function zeroCounts(): Counts {
  return { postRead: 0, userRead: 0, ownedRead: 0, postCreate: 0, postCreateLink: 0, otherChange: 0 };
}

/** The UTC month of a time, as `YYYY-MM`. */
export function utcMonth(d: Date): string {
  return d.toISOString().slice(0, 7);
}

/** The UTC day of a time, as `YYYY-MM-DD`. */
export function utcDay(d: Date): string {
  return d.toISOString().slice(0, 10);
}

/** The cost of some counts at some prices, in dollars. */
export function costOf(counts: Partial<Counts>, prices: Prices): number {
  let sum = 0;
  for (const k of USAGE_KINDS) sum += (counts[k] ?? 0) * prices[k];
  return Math.round(sum * 1_000_000) / 1_000_000;
}

export function usageKey(account: string, month: string): string {
  return `x_usage|${account}|${month}`;
}

/** Dollars for the user: `$0.015`, with 2 to 3 decimals. */
export function usd(n: number): string {
  const r = Math.round(n * 1000) / 1000;
  return `$${r.toFixed(Math.abs(r * 100 - Math.round(r * 100)) < 1e-9 ? 2 : 3)}`;
}

export interface ReadIds {
  posts?: readonly string[];
  users?: readonly string[];
  /** Posts of the account's own data, such as its mentions and bookmarks. */
  ownedPosts?: readonly string[];
}

export interface Spending {
  /** The counts of one account in one month, by mission. */
  usage(account: string, month?: string): MonthUsage;
  /** The estimate of one account in the current month, in dollars, with the limit. */
  standing(a: XAccount): { month: string; estimateUsd: number; limitUsd: number; remainingUsd: number; reached: boolean; noticeAt: string | null };
  /**
   * Why a call that would cost `costUsd` is refused now, or undefined. A refusal tells the user
   * once per month.
   */
  refusal(a: XAccount, costUsd: number): string | undefined;
  /** How many items a read may still ask for, when each item costs at most `perItemUsd`. */
  itemsLeft(a: XAccount, perItemUsd: number): number;
  /** Counts the items that a read returned. An id read before on the same UTC day counts again only after a restart. */
  countRead(a: XAccount, who: UsageUser, ids: ReadIds): Counts;
  /** Counts a write. */
  countWrite(a: XAccount, who: UsageUser, kind: 'postCreate' | 'postCreateLink' | 'otherChange'): void;
  /**
   * Forgets the ids of the day of an account, after it was disconnected. The counts of the month
   * stay: an account connected again under the same name in the same month keeps its estimate.
   */
  forget(account: string): void;
}

export interface SpendingDeps {
  storage: UsageStorage;
  now?: () => Date;
  /** Tells the user once per month that the limit of an account was reached. Must not throw. */
  notifyUser?: (text: string) => void;
}

export function limitText(a: XAccount, estimate: number): string {
  if (a.spending.monthlyLimitUsd === 0) {
    return `The spending limit of the X account ${a.name} is 0, so no call that costs is made. No call was made. The user can set a limit on the page of the account, in Library, Integrations of the Settings page.`;
  }
  return (
    `The spending limit of the X account ${a.name} is reached: the estimate of this month is ${usd(estimate)} of ${usd(a.spending.monthlyLimitUsd)}. ` +
    'No call was made. The user can raise the limit on the page of the account, in Library, Integrations of the Settings page. The limit starts again on the first day of next month (UTC).'
  );
}

export function createSpending(deps: SpendingDeps): Spending {
  const now = deps.now ?? (() => new Date());
  /** The ids read today, by account. X counts each one once per UTC day. */
  const seen = new Map<string, { day: string; posts: Set<string>; users: Set<string> }>();

  function read(account: string, month: string): MonthUsage {
    const raw = deps.storage.get(usageKey(account, month));
    const empty: MonthUsage = { month, byUser: {}, noticeAt: null };
    if (raw === undefined) return empty;
    try {
      const v = JSON.parse(raw) as Partial<MonthUsage>;
      const byUser: Record<string, Counts> = {};
      for (const [who, c] of Object.entries(v.byUser ?? {})) {
        const counts = zeroCounts();
        for (const k of USAGE_KINDS) {
          const n = (c as Partial<Counts>)[k];
          if (typeof n === 'number' && Number.isFinite(n) && n >= 0) counts[k] = n;
        }
        byUser[who] = counts;
      }
      return { month, byUser, noticeAt: typeof v.noticeAt === 'string' ? v.noticeAt : null };
    } catch {
      return empty;
    }
  }

  function write(account: string, u: MonthUsage): void {
    deps.storage.set(usageKey(account, u.month), JSON.stringify({ byUser: u.byUser, noticeAt: u.noticeAt }));
  }

  function add(account: string, who: UsageUser, counts: Partial<Counts>): void {
    if (USAGE_KINDS.every((k) => (counts[k] ?? 0) === 0)) return;
    const u = read(account, utcMonth(now()));
    const c = u.byUser[who] ?? zeroCounts();
    for (const k of USAGE_KINDS) c[k] += counts[k] ?? 0;
    u.byUser[who] = c;
    write(account, u);
  }

  function estimate(a: XAccount, u: MonthUsage): number {
    return costOf(totalOf(u), a.spending.prices);
  }

  function standing(a: XAccount) {
    const u = read(a.name, utcMonth(now()));
    const estimateUsd = estimate(a, u);
    const limitUsd = a.spending.monthlyLimitUsd;
    const remainingUsd = Math.max(0, Math.round((limitUsd - estimateUsd) * 1_000_000) / 1_000_000);
    return { month: u.month, estimateUsd, limitUsd, remainingUsd, reached: estimateUsd >= limitUsd, noticeAt: u.noticeAt };
  }

  function refusal(a: XAccount, costUsd: number): string | undefined {
    const s = standing(a);
    // A call that costs nothing is never refused. A call that costs is refused when it would pass the limit.
    if (costUsd <= 0) return undefined;
    if (s.estimateUsd + costUsd <= s.limitUsd + 1e-9) return undefined;
    const text =
      s.reached || a.spending.monthlyLimitUsd === 0
        ? limitText(a, s.estimateUsd)
        : `This call would cost about ${usd(costUsd)} at X and pass the spending limit of the X account ${a.name}: the estimate of this month is ${usd(s.estimateUsd)} of ${usd(s.limitUsd)}. No call was made. The user can raise the limit on the page of the account, in Library, Integrations of the Settings page.`;
    const u = read(a.name, s.month);
    if (u.noticeAt === null) {
      u.noticeAt = now().toISOString();
      write(a.name, u);
      try {
        deps.notifyUser?.(text);
      } catch {
        // A notice is not essential.
      }
    }
    return text;
  }

  function itemsLeft(a: XAccount, perItemUsd: number): number {
    if (perItemUsd <= 0) return Number.MAX_SAFE_INTEGER;
    return Math.max(0, Math.floor((standing(a).remainingUsd + 1e-9) / perItemUsd));
  }

  function countRead(a: XAccount, who: UsageUser, ids: ReadIds): Counts {
    const day = utcDay(now());
    let s = seen.get(a.name);
    if (s === undefined || s.day !== day) {
      s = { day, posts: new Set(), users: new Set() };
      seen.set(a.name, s);
    }
    const fresh = (list: readonly string[] | undefined, set: Set<string>) => {
      let n = 0;
      for (const id of new Set(list ?? [])) {
        if (set.has(id)) continue;
        set.add(id);
        n++;
      }
      return n;
    };
    const counts = zeroCounts();
    // The account's own data costs less only when the account owns the developer app.
    if (a.ownsApp) counts.ownedRead = fresh(ids.ownedPosts, s.posts);
    else counts.postRead += fresh(ids.ownedPosts, s.posts);
    counts.postRead += fresh(ids.posts, s.posts);
    counts.userRead = fresh(ids.users, s.users);
    add(a.name, who, counts);
    return counts;
  }

  return {
    usage: (account, month) => read(account, month ?? utcMonth(now())),
    standing,
    refusal,
    itemsLeft,
    countRead,
    countWrite(a, who, kind) {
      add(a.name, who, { [kind]: 1 });
    },
    forget(account) {
      seen.delete(account);
    },
  };
}

/** The sum of the counts of every mission. */
export function totalOf(u: MonthUsage): Counts {
  const total = zeroCounts();
  for (const c of Object.values(u.byUser)) for (const k of USAGE_KINDS) total[k] += c[k];
  return total;
}
