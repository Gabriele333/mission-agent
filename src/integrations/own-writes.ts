import type { MissionId } from '../types.js';

/**
 * The recent writes of the tools of an integration, kept in memory (§A.6, §A.7). A mission that
 * writes with its own tool must not start itself through a trigger of the same account: each such
 * run costs money. Google and X each keep one of these, shared by their tools and triggers.
 *
 * - Google Calendar: create_event, update_event, delete_event and respond remember the calendar id,
 *   the event id and the `updated` value and `etag` of Google's answer. trigger:calendar.changed
 *   skips the change with the same `updated` value or `etag` (or, for a deletion, the change of
 *   that event to the status cancelled) for the mission that made it.
 * - Gmail: send and create_draft remember the id of the new message. trigger:gmail.received skips
 *   that message for the mission that made it, such as a mail sent to the account's own address.
 * - X: post and reply remember the id of the new post. trigger:x.mention and trigger:x.post skip
 *   that post for the mission that made it.
 *
 * Other missions still get the change: one mission's change is news for another. A later change
 * by someone else has another version, so it is delivered as usual.
 *
 * An entry ends after OWN_WRITE_INTERVALS check intervals of the account. The memory holds at most
 * MAX_OWN_WRITES entries for each account and drops the oldest first. A restart forgets it.
 */

/** An entry ends after this many check intervals of the account. */
export const OWN_WRITE_INTERVALS = 5;
/** The most entries kept for one account. */
export const MAX_OWN_WRITES = 200;

/** The place of a Gmail message in the memory: messages have no calendar. */
export const MAIL_PLACE = 'mail';
/** The place of a post on X in the memory. */
export const X_POST_PLACE = 'x_post';

export interface OwnWrite {
  /** The calendar id, MAIL_PLACE for a Gmail message, or X_POST_PLACE for a post on X. */
  place: string;
  /** The event id or the message id. */
  itemId: string;
  missionId: MissionId;
  /** The `updated` value of Google's answer, when there is one. */
  updated?: string | undefined;
  /** The `etag` of Google's answer, when there is one. */
  etag?: string | undefined;
  /** True for a deletion: it matches the change of that item to the status cancelled. */
  deleted?: boolean;
  /** True when any change of this item matches, as for a new Gmail message, which has one version. */
  anyVersion?: boolean;
}

export interface ChangeSeen {
  id: string;
  status?: string | undefined;
  updated?: string | undefined;
  etag?: string | undefined;
}

export interface OwnWrites {
  /** Remembers one write that the service accepted. `intervalSeconds` is the check interval of the account. */
  add(account: string, write: OwnWrite, intervalSeconds: number): void;
  /** The missions whose own write made this change. */
  writersOf(account: string, place: string, change: ChangeSeen): Set<MissionId>;
  /** The number of entries of an account that have not ended. */
  size(account: string): number;
}

export function createOwnWrites(now: () => number = () => Date.now()): OwnWrites {
  const byAccount = new Map<string, (OwnWrite & { endsAt: number })[]>();

  function live(account: string): (OwnWrite & { endsAt: number })[] {
    const t = now();
    const list = (byAccount.get(account) ?? []).filter((w) => w.endsAt > t);
    if (list.length === 0) byAccount.delete(account);
    else byAccount.set(account, list);
    return list;
  }

  return {
    add(account, write, intervalSeconds) {
      const list = live(account);
      list.push({ ...write, endsAt: now() + OWN_WRITE_INTERVALS * Math.max(1, intervalSeconds) * 1000 });
      while (list.length > MAX_OWN_WRITES) list.shift();
      byAccount.set(account, list);
    },
    writersOf(account, place, change) {
      const out = new Set<MissionId>();
      for (const w of live(account)) {
        if (w.place !== place || w.itemId !== change.id) continue;
        const same = w.anyVersion === true
          ? true
          : w.deleted === true
            ? change.status === 'cancelled'
            : (w.updated !== undefined && w.updated === change.updated) || (w.etag !== undefined && w.etag === change.etag);
        if (same) out.add(w.missionId);
      }
      return out;
    },
    size(account) {
      return live(account).length;
    },
  };
}
