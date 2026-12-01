import type { OwnWrites } from '../own-writes.js';
import { operationState } from '../../../manifest/access.js';
import type { Manifest, MissionId, Subscription, TriggerContext, TriggerDefinition, TriggerEvent, TriggerInstance, TriggerPosition } from '../../../types.js';
import { isAccountName } from '../accounts.js';
import { CALENDAR_BASE, GoogleError } from '../api.js';
import { oneLine } from '../gmail/text.js';
import { NotSignedInError, SignInEndedError, type GoogleManager } from '../manager.js';
import { eventData, type CalendarEvent } from './text.js';
import { startText, zonedTime } from './time.js';
import { calendarAction, calendarReader, calendarToolId, InputError, type ResolvedCalendar } from './tool.js';

/**
 * The two triggers of Google Calendar (§B.2, §A.6). `trigger:calendar.changed` fires when an event
 * of a calendar is created, changed or cancelled. `trigger:calendar.starting` fires a set number of
 * minutes before an event starts. Each trigger runs one watcher for each account that at least one
 * active mission subscribes to, and none for another account. A watcher checks at the interval of
 * the account. A check that fails is tried again at the next interval, and never stops the trigger.
 */

export const CALENDAR_CHANGED_TRIGGER_ID = 'trigger:calendar.changed';
export const CALENDAR_STARTING_TRIGGER_ID = 'trigger:calendar.starting';
/** The most changed events that one check delivers for one calendar. The others are dropped, and a notice says so. */
export const MAX_CHANGES_PER_CHECK = 50;
export const DEFAULT_MINUTES_BEFORE = 10;
export const MAX_MINUTES_BEFORE = 1440;
/** The most pages that the first reading of a calendar reads, to get its sync token. */
const MAX_FULL_SYNC_PAGES = 100;
/** The most pages of changes that one check reads. */
const MAX_CHANGE_PAGES = 20;
/** The most pages of coming events that one check of calendar.starting reads. */
const MAX_COMING_PAGES = 10;
const PAGE_SIZE = 250;

const CHANGED_KEYS = ['account', 'calendar', 'text_contains'];
const STARTING_KEYS = ['account', 'calendar', 'minutes_before', 'text_contains'];

/**
 * The key under which calendar.changed saves the sync tokens of an account: one JSON object, with
 * the token of each calendar that a mission names.
 */
export function calendarPositionKey(account: string): string {
  return `sync:${account}`;
}

export interface CalendarFilter {
  account: string;
  /** As the subscription names it: an id, a name, or `primary`. */
  calendar: string;
  textContains: string;
  minutesBefore: number;
}

export function calendarFilterOf(params: Record<string, unknown>): CalendarFilter {
  return {
    account: String(params.account ?? ''),
    calendar: typeof params.calendar === 'string' && params.calendar.trim() !== '' ? params.calendar.trim() : 'primary',
    textContains: typeof params.text_contains === 'string' ? params.text_contains.trim().toLowerCase() : '',
    minutesBefore: typeof params.minutes_before === 'number' ? params.minutes_before : DEFAULT_MINUTES_BEFORE,
  };
}

function validateCommon(params: Record<string, unknown>, keys: string[], accountExists: (name: string) => boolean): string | null {
  const unknown = Object.keys(params).filter((k) => !keys.includes(k));
  if (unknown.length > 0) return `has unknown parameters: ${unknown.join(', ')}. It takes ${keys.slice(0, -1).join(', ')} and ${keys.at(-1)}.`;
  const account = params.account;
  if (account === undefined) return 'needs "account", the name of a connected Google account.';
  if (!isAccountName(account)) return '"account" must be the name of a Google account: lowercase letters, digits and underscores.';
  if (!accountExists(account)) return `"account" is ${account}, but there is no Google account with that name. Connect it in Library, Integrations of the Settings page.`;
  if (params.calendar !== undefined && (typeof params.calendar !== 'string' || params.calendar.trim() === '' || params.calendar.length > 300)) {
    return '"calendar" must be the id or the name of a calendar, such as "primary" or "Team".';
  }
  if (params.text_contains !== undefined && (typeof params.text_contains !== 'string' || params.text_contains.trim() === '' || params.text_contains.length > 200)) {
    return '"text_contains" must be a text of 1 to 200 characters.';
  }
  return null;
}

export function validateChangedParams(params: Record<string, unknown>, accountExists: (name: string) => boolean): string | null {
  return validateCommon(params, CHANGED_KEYS, accountExists);
}

export function validateStartingParams(params: Record<string, unknown>, accountExists: (name: string) => boolean): string | null {
  const common = validateCommon(params, STARTING_KEYS, accountExists);
  if (common !== null) return common;
  const m = params.minutes_before;
  if (m !== undefined && (typeof m !== 'number' || !Number.isInteger(m) || m < 0 || m > MAX_MINUTES_BEFORE)) {
    return `"minutes_before" must be a whole number of minutes, from 0 to ${MAX_MINUTES_BEFORE}.`;
  }
  return null;
}

/** A subscription needs the account's Calendar tool, with get_event not off (§A.6). */
export function checkCalendarManifest(params: Record<string, unknown>, manifest: Pick<Manifest, 'tools' | 'gates'>): string | null {
  const account = String(params.account ?? '');
  const toolId = calendarToolId(account);
  if (!manifest.tools.includes(toolId)) return `needs the tool ${toolId} in "tools": the mission reads the event with it.`;
  if (operationState(manifest, toolId, calendarAction(account, 'get_event')) === 'off') {
    return `needs ${calendarAction(account, 'get_event')} set to Ask or Allowed: the mission reads the event with it.`;
  }
  return null;
}

export interface CalendarTriggerDeps {
  manager: GoogleManager;
  now?: () => Date;
  log?: (text: string) => void;
  /** The recent writes of the Calendar tools: a change that a mission made itself does not start that mission. */
  ownWrites?: OwnWrites;
  /** For tests: timers that a test controls. */
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (t: unknown) => void;
}

export interface CalendarWatcherControl {
  /** Checks one account now, as the timer would. Resolves when the check is done. */
  tick(account: string): Promise<void>;
  /** The accounts that have a watcher now. */
  watching(): string[];
}

interface Watcher {
  account: string;
  subs: Subscription[];
  timer?: unknown;
  running?: Promise<void>;
  again: boolean;
  /** The last error text reported for this account, so the same error is not reported on every check. */
  lastError?: string;
  /** For calendar.starting: the events seen before they were due, and the ones given, by key, with their start. */
  upcoming: Map<string, number>;
  given: Map<string, number>;
}

/** What a check of one trigger needs. */
interface CheckContext {
  emit(missionId: MissionId, event: TriggerEvent): void;
  notify(text: string, missions: MissionId[]): void;
  position: TriggerPosition | undefined;
}

const errorText = (err: unknown) => (err instanceof Error ? err.message : String(err));

/** The errors that a check reports on the page of the account start with this text. */
export const CALENDAR_CHECK_ERROR = 'Checking the calendar failed';

/**
 * The watchers of one trigger: one per account that a mission subscribes to, each with its timer.
 * `checkOnce` does the work of one check.
 */
function watcherTrigger(
  deps: CalendarTriggerDeps,
  id: string,
  validate: (params: Record<string, unknown>) => string | null,
  checkOnce: (w: Watcher, ctx: CheckContext) => Promise<void>,
): { definition: TriggerDefinition; control: CalendarWatcherControl } {
  const log = deps.log ?? (() => {});
  const now = deps.now ?? (() => new Date());
  const setTimer = deps.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
  const clearTimer = deps.clearTimer ?? ((t) => clearTimeout(t as ReturnType<typeof setTimeout>));
  let live: { watchers: Map<string, Watcher>; check: (w: Watcher) => Promise<void> } | null = null;

  function create(ctx: TriggerContext): TriggerInstance {
    const m = deps.manager;
    const watchers = new Map<string, Watcher>();
    let stopped = false;
    const checkCtx: CheckContext = {
      emit: (missionId, event) => ctx.emit(missionId, event),
      notify: (text, missions) => {
        try {
          ctx.notify?.(text, missions);
        } catch {
          // A notice is not essential.
        }
      },
      position: ctx.position,
    };

    function schedule(w: Watcher): void {
      if (w.timer !== undefined) clearTimer(w.timer);
      w.timer = undefined;
      if (stopped || !watchers.has(w.account)) return;
      const seconds = m.get(w.account)?.checkSeconds ?? 60;
      w.timer = setTimer(() => {
        w.timer = undefined;
        void check(w).finally(() => schedule(w));
      }, seconds * 1000);
    }

    function reportError(w: Watcher, text: string): void {
      if (w.lastError === text) return;
      w.lastError = text;
      log(`The trigger ${id} of ${w.account}: ${text}`);
      m.update(w.account, (a) => ({ ...a, lastError: { at: now().toISOString(), text: `${CALENDAR_CHECK_ERROR}: ${text}` } }));
    }

    async function check(w: Watcher): Promise<void> {
      if (w.running !== undefined) {
        w.again = true;
        return w.running;
      }
      const run = (async () => {
        do {
          w.again = false;
          const a = m.get(w.account);
          // No request for an account that does not exist, is not signed in, or whose sign-in ended.
          if (a === undefined || a.signedInAt === null || a.endedAt !== null || (a.services.calendar ?? 'off') === 'off') return;
          try {
            await checkOnce(w, checkCtx);
            if (w.lastError !== undefined) {
              w.lastError = undefined;
              if (m.get(w.account)?.lastError?.text.startsWith(CALENDAR_CHECK_ERROR) === true) m.update(w.account, (x) => ({ ...x, lastError: null }));
            }
          } catch (err) {
            // The sign-in that ended is told to the user once, by the account.
            if (err instanceof SignInEndedError || err instanceof NotSignedInError) return;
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
        const byAccount = new Map<string, Subscription[]>();
        for (const s of subs) {
          const name = String(s.params.account ?? '');
          byAccount.set(name, [...(byAccount.get(name) ?? []), s]);
        }
        for (const [name, w] of watchers) {
          if (!byAccount.has(name)) {
            if (w.timer !== undefined) clearTimer(w.timer);
            watchers.delete(name);
          }
        }
        for (const [name, list] of byAccount) {
          const old = watchers.get(name);
          if (old !== undefined) {
            old.subs = list;
            continue;
          }
          const w: Watcher = { account: name, subs: list, again: false, upcoming: new Map(), given: new Map() };
          watchers.set(name, w);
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

  const definition: TriggerDefinition = { id, credentials: [], validateParams: validate, checkManifest: checkCalendarManifest, create };
  const control: CalendarWatcherControl = {
    async tick(account) {
      const w = live?.watchers.get(account);
      if (w !== undefined && live !== null) await live.check(w);
    },
    watching: () => [...(live?.watchers.keys() ?? [])],
  };
  return { definition, control };
}

/** The calendars that the subscriptions of a watcher name, each with its subscriptions. */
function byCalendar(subs: Subscription[]): Map<string, { missionId: MissionId; f: CalendarFilter }[]> {
  const out = new Map<string, { missionId: MissionId; f: CalendarFilter }[]>();
  for (const s of subs) {
    const f = calendarFilterOf(s.params);
    out.set(f.calendar, [...(out.get(f.calendar) ?? []), { missionId: s.missionId, f }]);
  }
  return out;
}

const titleMatches = (e: CalendarEvent, f: CalendarFilter) => f.textContains === '' || (e.summary ?? '').toLowerCase().includes(f.textContains);

export interface CalendarTriggers {
  definitions: TriggerDefinition[];
  changed: CalendarWatcherControl;
  starting: CalendarWatcherControl;
}

export function createCalendarTriggers(deps: CalendarTriggerDeps): CalendarTriggers {
  const now = deps.now ?? (() => new Date());
  const m = deps.manager;
  const exists = (name: string) => m.list().some((s) => s.name === name);

  // ------------------------------------------------------------ trigger:calendar.changed

  type Page = { items?: CalendarEvent[]; nextPageToken?: string; nextSyncToken?: string; timeZone?: string };

  /** Reads the whole calendar once, for its sync token. Delivers nothing. */
  async function currentToken(account: string, cal: ResolvedCalendar): Promise<string> {
    let pageToken: string | undefined;
    for (let page = 0; page < MAX_FULL_SYNC_PAGES; page++) {
      const r = (await m.request(account, { method: 'GET', url: `${CALENDAR_BASE}/calendars/${encodeURIComponent(cal.id)}/events`, query: { maxResults: PAGE_SIZE, ...(pageToken !== undefined ? { pageToken } : {}) } })) as Page;
      if (r.nextSyncToken !== undefined) return r.nextSyncToken;
      pageToken = r.nextPageToken;
      if (pageToken === undefined) break;
    }
    throw new Error(`Google gave no sync token for the calendar ${cal.id}, so its changes cannot be watched.`);
  }

  function readTokens(pos: TriggerPosition | undefined, account: string): Record<string, string> {
    const raw = pos?.get(calendarPositionKey(account));
    if (raw === undefined) return {};
    try {
      const v = JSON.parse(raw) as unknown;
      return v !== null && typeof v === 'object' && !Array.isArray(v) ? (Object.fromEntries(Object.entries(v).filter(([, x]) => typeof x === 'string')) as Record<string, string>) : {};
    } catch {
      return {};
    }
  }

  function saveToken(pos: TriggerPosition | undefined, account: string, calendar: string, token: string): void {
    const all = readTokens(pos, account);
    all[calendar] = token;
    pos?.set(calendarPositionKey(account), JSON.stringify(all));
  }

  const changed = watcherTrigger(deps, CALENDAR_CHANGED_TRIGGER_ID, (p) => validateChangedParams(p, exists), async (w, ctx) => {
    const reader = calendarReader((req) => m.request(w.account, req));
    const failures: string[] = [];
    for (const [calendar, subs] of byCalendar(w.subs)) {
      const missions = [...new Set(subs.map((s) => s.missionId))];
      let cal: ResolvedCalendar;
      try {
        cal = await reader.resolve(calendar);
      } catch (err) {
        if (err instanceof InputError) {
          failures.push(err.message);
          continue;
        }
        throw err;
      }
      const token = readTokens(ctx.position, w.account)[calendar];
      if (token === undefined) {
        // The first start: take the current token. Events that changed before are not delivered.
        saveToken(ctx.position, w.account, calendar, await currentToken(w.account, cal));
        continue;
      }
      const items: CalendarEvent[] = [];
      let next: string | undefined;
      let zone = cal.timeZone;
      let pageToken: string | undefined;
      try {
        for (let page = 0; page < MAX_CHANGE_PAGES; page++) {
          const r = (await m.request(w.account, {
            method: 'GET',
            url: `${CALENDAR_BASE}/calendars/${encodeURIComponent(cal.id)}/events`,
            query: { maxResults: PAGE_SIZE, syncToken: token, ...(pageToken !== undefined ? { pageToken } : {}) },
          })) as Page;
          for (const e of r.items ?? []) {
            const i = items.findIndex((x) => x.id === e.id);
            if (i !== -1) items.splice(i, 1);
            items.push(e);
          }
          if (r.timeZone !== undefined) zone = r.timeZone;
          next = r.nextSyncToken;
          pageToken = r.nextPageToken;
          if (pageToken === undefined) break;
        }
      } catch (err) {
        if (err instanceof GoogleError && err.status === 410) {
          // Google no longer accepts the token. Start again from now.
          saveToken(ctx.position, w.account, calendar, await currentToken(w.account, cal));
          ctx.notify(
            `The calendar ${cal.name} of the Google account ${w.account} could not give its changes since the last check: Google no longer accepts the saved position. The agent starts again from now. Changes made in between may have been missed.`,
            missions,
          );
          continue;
        }
        throw err;
      }
      let todo = items;
      if (items.length > MAX_CHANGES_PER_CHECK) {
        todo = items.slice(items.length - MAX_CHANGES_PER_CHECK);
        ctx.notify(
          `The calendar ${cal.name} of the Google account ${w.account} had ${items.length} changed events since the last check. The agent delivered the last ${MAX_CHANGES_PER_CHECK} and skipped ${items.length - MAX_CHANGES_PER_CHECK} others.`,
          missions,
        );
      }
      for (const e of todo) {
        const title = oneLine(e.summary ?? '');
        // The mission that made this change with its own Calendar tool does not get it back.
        const writers = deps.ownWrites?.writersOf(w.account, cal.id, e) ?? new Set<MissionId>();
        for (const { missionId, f } of subs) {
          if (writers.has(missionId)) continue;
          if (!titleMatches(e, f)) continue;
          const event: TriggerEvent = {
            triggerId: CALENDAR_CHANGED_TRIGGER_ID,
            time: now().toISOString(),
            key: `calendar:${w.account}:${cal.id}:${e.id}:${e.updated ?? e.status ?? 'changed'}`,
            summary: `Calendar event changed: ${title || '(no title)'}, ${startText(e.start, zone)}`,
            data: eventData(w.account, cal.id, e, zone),
            outside: 'a calendar event',
          };
          ctx.emit(missionId, event);
        }
      }
      if (next !== undefined) saveToken(ctx.position, w.account, calendar, next);
    }
    if (failures.length > 0) throw new Error(failures.join(' '));
  });

  // ------------------------------------------------------------ trigger:calendar.starting

  const starting = watcherTrigger(deps, CALENDAR_STARTING_TRIGGER_ID, (p) => validateStartingParams(p, exists), async (w, ctx) => {
    const reader = calendarReader((req) => m.request(w.account, req));
    const at = now().getTime();
    const interval = (m.get(w.account)?.checkSeconds ?? 60) * 1000;
    // What was given or seen more than a day ago is forgotten.
    for (const map of [w.upcoming, w.given]) for (const [k, start] of map) if (start < at - 86_400_000) map.delete(k);
    const failures: string[] = [];
    for (const [calendar, subs] of byCalendar(w.subs)) {
      let cal: ResolvedCalendar;
      try {
        cal = await reader.resolve(calendar);
      } catch (err) {
        if (err instanceof InputError) {
          failures.push(err.message);
          continue;
        }
        throw err;
      }
      const longest = Math.max(...subs.map((s) => s.f.minutesBefore));
      // The events that end after now and start before the longest wait, plus two checks.
      const until = at + longest * 60_000 + 2 * interval + 60_000;
      const items: CalendarEvent[] = [];
      let pageToken: string | undefined;
      for (let page = 0; page < MAX_COMING_PAGES; page++) {
        const r = (await m.request(w.account, {
          method: 'GET',
          url: `${CALENDAR_BASE}/calendars/${encodeURIComponent(cal.id)}/events`,
          query: { singleEvents: true, orderBy: 'startTime', timeMin: new Date(at).toISOString(), timeMax: new Date(until).toISOString(), maxResults: PAGE_SIZE, ...(pageToken !== undefined ? { pageToken } : {}) },
        })) as Page;
        items.push(...(r.items ?? []));
        pageToken = r.nextPageToken;
        if (pageToken === undefined) break;
      }
      for (const e of items) {
        // An all-day event has no start time, so it is not given.
        if (e.status === 'cancelled' || e.start?.dateTime === undefined) continue;
        const start = Date.parse(e.start.dateTime);
        if (!Number.isFinite(start)) continue;
        for (const { missionId, f } of subs) {
          if (!titleMatches(e, f)) continue;
          const key = `calendar.starting:${w.account}:${cal.id}:${e.id}:${zonedTime(start, 'UTC')}:${f.minutesBefore}`;
          const due = start - f.minutesBefore * 60_000;
          if (at < due) {
            w.upcoming.set(key, start);
            continue;
          }
          if (w.given.has(key)) continue;
          // An event that started already is given only when this watcher saw it before it was
          // due, and the start is within one interval: the check came late. After a restart it is dropped.
          if (at >= start && !(w.upcoming.has(key) && at - start <= interval + 60_000)) continue;
          w.given.set(key, start);
          w.upcoming.delete(key);
          const zone = cal.timeZone;
          const minutes = Math.max(0, Math.round((start - at) / 60_000));
          const event: TriggerEvent = {
            triggerId: CALENDAR_STARTING_TRIGGER_ID,
            time: now().toISOString(),
            key,
            summary: `Calendar event starting${minutes > 0 ? ` in ${minutes} minute(s)` : ' now'}: ${oneLine(e.summary ?? '') || '(no title)'}, ${startText(e.start, zone)}`,
            data: { ...eventData(w.account, cal.id, e, zone), minutes_before: f.minutesBefore },
            outside: 'a calendar event',
          };
          ctx.emit(missionId, event);
        }
      }
    }
    if (failures.length > 0) throw new Error(failures.join(' '));
  });

  return { definitions: [changed.definition, starting.definition], changed: changed.control, starting: starting.control };
}
