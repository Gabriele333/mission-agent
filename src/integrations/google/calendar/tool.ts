import { createSdkMcpServer, tool } from '@anthropic-ai/claude-agent-sdk';
import { z } from 'zod';
import { mcpToolName } from '../../../tools/ids.js';
import { errorResult, okResult, type ToolResult } from '../../../tools/results.js';
import type { OperationDeclaration, ToolDefinition } from '../../../types.js';
import type { GoogleAccount } from '../accounts.js';
import { CALENDAR_BASE, GoogleError } from '../api.js';
import { cap, oneLine } from '../gmail/text.js';
import { NotSignedInError, SignInEndedError, type GoogleManager } from '../manager.js';
import { calendarBlock, calendarName, descriptionText, eventLines, MAX_RESULT_CHARS, personText, type CalendarEntry, type CalendarEvent } from './text.js';
import type { MissionId } from '../../../types.js';
import type { OwnWrites } from '../own-writes.js';
import { addDays, isDate, isTime, isTimeZone, startOfDate, whenLines, zonedTime } from './time.js';

/**
 * The Calendar tool of one Google account (§A.6): `tool:calendar_<account>`, with the action ids
 * `action:calendar_<account>.<operation>`. It runs inside the harness as an SDK server, like the
 * Gmail tool. The reading operations are always declared. The changing ones are declared only when
 * Google Calendar has the level Read and write. Each operation is off for every mission until the
 * user gives access (§D.3). A time is RFC 3339 with an offset, or a date for an all-day event, and
 * every time in an answer names its time zone. The default time zone is the calendar's own.
 */

export const CALENDAR_READ_OPERATIONS = ['list_calendars', 'list_events', 'get_event', 'free_busy'] as const;
export const CALENDAR_CHANGE_OPERATIONS = ['create_event', 'update_event', 'delete_event', 'respond'] as const;
export type CalendarOperation = (typeof CALENDAR_READ_OPERATIONS)[number] | (typeof CALENDAR_CHANGE_OPERATIONS)[number];

export const MAX_EVENT_RESULTS = 100;
export const DEFAULT_EVENT_RESULTS = 25;
/** The longest time range of list_events and free_busy. */
export const MAX_RANGE_DAYS = 92;
export const MAX_FREE_BUSY_CALENDARS = 20;
const MAX_CALENDAR_PAGES = 5;

export function calendarToolId(account: string): string {
  return `tool:calendar_${account}`;
}

export function calendarServerName(account: string): string {
  return `calendar_${account}`;
}

export function calendarAction(account: string, op: string): string {
  return `action:calendar_${account}.${op}`;
}

/** The account of a Calendar tool id, or undefined. */
export function calendarAccountOf(toolId: string): string | undefined {
  const m = /^tool:calendar_([a-z][a-z0-9_]{0,29})$/.exec(toolId);
  return m?.[1];
}

/** The operations that a level of Google Calendar declares. */
export function calendarOperations(level: string): { name: CalendarOperation; effect: 'read' | 'change' }[] {
  if (level === 'off') return [];
  const read = CALENDAR_READ_OPERATIONS.map((name) => ({ name, effect: 'read' as const }));
  if (level !== 'write') return read;
  return [...read, ...CALENDAR_CHANGE_OPERATIONS.map((name) => ({ name, effect: 'change' as const }))];
}

export function calendarDeclarations(account: string, level: string): OperationDeclaration[] {
  const server = calendarServerName(account);
  return calendarOperations(level).map((o) => ({ sdkToolName: mcpToolName(server, o.name), action: calendarAction(account, o.name), effect: o.effect }));
}

export interface CalendarDeps {
  manager: Pick<GoogleManager, 'request' | 'get'>;
  /** Replaces any stored secret value in a text that goes to the model. */
  redact?: (text: string) => string;
  now?: () => Date;
  /** The recent writes of the tools, shared with trigger:calendar.changed, so a mission does not start itself. */
  ownWrites?: OwnWrites;
}

/** A short text in plain words for an error, for the model. */
export function calendarErrorText(err: unknown): string {
  if (err instanceof SignInEndedError || err instanceof NotSignedInError) return err.message;
  if (err instanceof GoogleError) {
    if (err.status === 404) return 'Google Calendar found no such calendar or event. Check the id: use an id that list_calendars or list_events gave.';
    if (err.status === 410) return 'Google Calendar says that this event was deleted.';
    if (err.status === 429 || (err.status === 403 && (err.reason === 'rateLimitExceeded' || err.reason === 'userRateLimitExceeded'))) {
      return 'Google Calendar says that too many requests were made. Wait a minute, then try again.';
    }
    if (err.status === 403 && err.reason === 'forbiddenForNonOrganizer') {
      return 'Google Calendar refused the change: only the organizer of the event can change this. The account can still answer the invitation with respond.';
    }
    if (err.status === 403 && err.reason === 'quotaExceeded') return 'Google Calendar refused the operation: a usage limit of Google Calendar was reached. Try again later.';
    if (err.status === 403) {
      return 'Google Calendar refused the operation: the access that Google granted to this account, or the access of the account to this calendar, does not allow it. The user can change the level of Google Calendar on the page of the account and sign in again.';
    }
    if (err.status === 401) return 'Google refused the access of this account. The user may need to sign in again on the page of the account.';
    if (err.status === 400) return `Google Calendar refused the request as it is: ${err.message}`;
    if (err.status === 0) return `Google Calendar could not be reached: ${err.message}`;
    return `Google Calendar answered with an error: ${err.message}`;
  }
  return `The operation failed: ${err instanceof Error ? err.message : String(err)}`;
}

/** A wrong value given by the model. Its text says what to give. */
export class InputError extends Error {}

/** A calendar that a call names, with its time zone. */
export interface ResolvedCalendar {
  id: string;
  name: string;
  timeZone: string;
  accessRole: string;
  primary: boolean;
}

const calPath = (id: string) => `${CALENDAR_BASE}/calendars/${encodeURIComponent(id)}`;

/**
 * Functions that read calendars with the access of one account: the list of calendars, and one
 * calendar by its id or its name. The tool, the approval texts and the triggers use them.
 */
export function calendarReader(call: (req: Parameters<GoogleManager['request']>[1]) => Promise<unknown>) {
  async function listCalendars(): Promise<CalendarEntry[]> {
    const out: CalendarEntry[] = [];
    let pageToken: string | undefined;
    for (let page = 0; page < MAX_CALENDAR_PAGES; page++) {
      const r = (await call({ method: 'GET', url: `${CALENDAR_BASE}/users/me/calendarList`, query: { maxResults: 250, ...(pageToken !== undefined ? { pageToken } : {}) } })) as { items?: CalendarEntry[]; nextPageToken?: string };
      out.push(...(r.items ?? []));
      pageToken = r.nextPageToken;
      if (pageToken === undefined) break;
    }
    return out;
  }

  const of = (c: CalendarEntry): ResolvedCalendar => ({ id: c.id, name: calendarName(c), timeZone: c.timeZone !== undefined && isTimeZone(c.timeZone) ? c.timeZone : 'UTC', accessRole: c.accessRole ?? 'reader', primary: c.primary === true });

  /**
   * One calendar of the account, by its id, by `primary`, or by its name in any case. A name that
   * several calendars have is refused with their ids.
   */
  async function resolve(given: string | undefined): Promise<ResolvedCalendar> {
    const wanted = given === undefined || given.trim() === '' ? 'primary' : given.trim();
    try {
      return of((await call({ method: 'GET', url: `${CALENDAR_BASE}/users/me/calendarList/${encodeURIComponent(wanted)}` })) as CalendarEntry);
    } catch (err) {
      if (!(err instanceof GoogleError) || (err.status !== 404 && err.status !== 400)) throw err;
    }
    const all = await listCalendars();
    const lower = wanted.toLowerCase();
    const found = all.filter((c) => c.id.toLowerCase() === lower || calendarName(c).toLowerCase() === lower || (c.summary ?? '').toLowerCase() === lower);
    if (found.length === 1) return of(found[0] as CalendarEntry);
    if (found.length > 1) throw new InputError(`Several calendars are named ${JSON.stringify(wanted)}: ${found.map((c) => c.id).join(', ')}. Give the id of one.`);
    throw new InputError(`The account has no calendar with the id or the name ${JSON.stringify(wanted)}. list_calendars gives the calendars.`);
  }

  async function getEvent(calendarId: string, eventId: string): Promise<CalendarEvent> {
    return (await call({ method: 'GET', url: `${calPath(calendarId)}/events/${encodeURIComponent(eventId)}` })) as CalendarEvent;
  }

  return { listCalendars, resolve, getEvent };
}

/** A time zone given by the model, or the calendar's own. */
function zoneOf(given: string | undefined, cal: ResolvedCalendar): string {
  if (given === undefined || given.trim() === '') return cal.timeZone;
  if (!isTimeZone(given.trim())) throw new InputError(`${JSON.stringify(given)} is not a time zone. Give an IANA name, such as "Europe/Rome" or "America/New_York".`);
  return given.trim();
}

/** A moment from a time with an offset, or from a date, which means the start of that day in the time zone. */
function momentOf(given: string, zone: string, what: string): number {
  const t = given.trim();
  if (isTime(t)) return Date.parse(t);
  if (isDate(t)) return startOfDate(t, zone);
  throw new InputError(`${what} must be a time in RFC 3339 with an offset, such as "2026-12-01T09:00:00+01:00", or a date such as "2026-12-01". It was ${JSON.stringify(given)}.`);
}

/** The new times of an event, as Google takes them, from the fields that a call gives. */
interface TimeFields {
  start?: string | undefined;
  end?: string | undefined;
  start_date?: string | undefined;
  end_date?: string | undefined;
  time_zone?: string | undefined;
}

function timesOf(args: TimeFields, cal: ResolvedCalendar, required: boolean): { start: Record<string, string>; end: Record<string, string>; zone: string } | undefined {
  const timed = args.start !== undefined || args.end !== undefined;
  const allDay = args.start_date !== undefined || args.end_date !== undefined;
  if (timed && allDay) throw new InputError('Give either start and end, for an event with times, or start_date and end_date, for an all-day event. Not both.');
  if (!timed && !allDay) {
    if (args.time_zone !== undefined) throw new InputError('Give time_zone together with start and end.');
    if (required) throw new InputError('Give start and end, or start_date for an all-day event.');
    return undefined;
  }
  if (timed) {
    if (args.start === undefined || args.end === undefined) throw new InputError('Give both start and end.');
    for (const [what, v] of [['start', args.start], ['end', args.end]] as const) {
      if (!isTime(v.trim())) throw new InputError(`${what} must be a time in RFC 3339 with an offset, such as "2026-12-01T09:00:00+01:00". For an all-day event, give start_date and end_date instead.`);
    }
    const zone = zoneOf(args.time_zone, cal);
    const s = Date.parse(args.start.trim());
    const e = Date.parse(args.end.trim());
    if (e <= s) throw new InputError('end must be later than start.');
    // Google keeps the time zone of the event, for a later change and for a recurring event.
    return { start: { dateTime: zonedTime(s, zone), timeZone: zone }, end: { dateTime: zonedTime(e, zone), timeZone: zone }, zone };
  }
  if (args.time_zone !== undefined) throw new InputError('An all-day event has no time zone. Leave time_zone out with start_date.');
  const first = args.start_date?.trim() ?? '';
  const last = args.end_date?.trim() ?? first;
  if (!isDate(first) || !isDate(last)) throw new InputError('start_date and end_date must be dates, such as "2026-12-01".');
  if (last < first) throw new InputError('end_date must be the same day as start_date or later.');
  // Google's end date is the day after the last day.
  return { start: { date: first }, end: { date: addDays(last, 1) }, zone: cal.timeZone };
}

const sendUpdatesOf = (send: boolean | undefined) => (send === true ? 'all' : 'none');

/** A bare mail address, as Google takes it for an attendee. */
const ADDRESS_RE = /^[^\s@<>,;]+@[^\s@<>,;]+\.[^\s@<>,;]+$/;

function addressesOf(given: readonly string[]): string[] {
  const out = given.map((a) => a.trim()).filter((a) => a !== '');
  const bad = out.filter((a) => !ADDRESS_RE.test(a));
  if (bad.length > 0) throw new InputError(`These are not bare mail addresses: ${bad.join(', ')}. Give each attendee as anna@example.com.`);
  return out;
}

/** The operations of one account, as plain functions. The SDK server and the tests call them. */
export function calendarOperationsOf(accountName: string, deps: CalendarDeps, missionId?: MissionId) {
  const redact = deps.redact ?? ((t: string) => t);
  const now = deps.now ?? (() => new Date());
  const call = (req: Parameters<CalendarDeps['manager']['request']>[1]) => deps.manager.request(accountName, req);
  const reader = calendarReader(call);
  /** Remembers a write that Google accepted, for the mission that made it (see ../own-writes.ts). */
  const remember = (calendarId: string, eventId: string, e: CalendarEvent | undefined, deleted = false) => {
    if (deps.ownWrites === undefined || missionId === undefined) return;
    const interval = deps.manager.get(accountName)?.checkSeconds ?? 60;
    deps.ownWrites.add(accountName, { place: calendarId, itemId: eventId, missionId, updated: e?.updated, etag: e?.etag, ...(deleted ? { deleted } : {}) }, interval);
  };
  const done = (text: string): ToolResult => okResult(redact(cap(text, MAX_RESULT_CHARS, 'answer').text));
  const failed = (err: unknown): ToolResult => errorResult(redact(err instanceof InputError ? err.message : calendarErrorText(err)));
  const head = (cal: ResolvedCalendar, zone: string) => `Calendar: ${cal.id}. Times are in the time zone ${zone}${zone === cal.timeZone ? ', the time zone of the calendar' : ''}.`;

  function rangeOf(args: { time_min?: string | undefined; time_max?: string | undefined }, zone: string): { min: number; max: number } {
    const min = args.time_min === undefined ? now().getTime() : momentOf(args.time_min, zone, 'time_min');
    // A date as time_max means up to the end of that day.
    const max =
      args.time_max === undefined ? min + 7 * 86_400_000 : isDate(args.time_max.trim()) ? startOfDate(addDays(args.time_max.trim(), 1), zone) : momentOf(args.time_max, zone, 'time_max');
    if (max <= min) throw new InputError('time_max must be later than time_min.');
    if (max - min > MAX_RANGE_DAYS * 86_400_000) throw new InputError(`The time range is longer than ${MAX_RANGE_DAYS} days. Ask for a shorter range.`);
    return { min, max };
  }

  async function eventUpdate(cal: ResolvedCalendar, eventId: string, body: Record<string, unknown>, sendUpdates: boolean | undefined): Promise<CalendarEvent> {
    return (await call({ method: 'PATCH', url: `${calPath(cal.id)}/events/${encodeURIComponent(eventId)}`, query: { sendUpdates: sendUpdatesOf(sendUpdates) }, json: body })) as CalendarEvent;
  }

  return {
    async list_calendars(): Promise<ToolResult> {
      try {
        const all = await reader.listCalendars();
        if (all.length === 0) return done('The account has no calendar.');
        const rows = all.map((c) =>
          [
            `Calendar id: ${c.id}${c.primary === true ? ' (the primary calendar)' : ''}`,
            `Name: ${calendarName(c)}`,
            `Access of this account: ${oneLine(c.accessRole ?? 'reader', 40)}`,
            `Time zone: ${c.timeZone ?? 'not given'}`,
          ].join('\n'),
        );
        return done(`The calendars of the account, ${all.length} in all. A calendar is named by its id or its name in the other operations.\n${calendarBlock(rows.join('\n\n'))}`);
      } catch (err) {
        return failed(err);
      }
    },

    async list_events(args: { calendar?: string | undefined; time_min?: string | undefined; time_max?: string | undefined; query?: string | undefined; max_results?: number | undefined; time_zone?: string | undefined }): Promise<ToolResult> {
      try {
        const cal = await reader.resolve(args.calendar);
        const zone = zoneOf(args.time_zone, cal);
        const { min, max } = rangeOf(args, zone);
        const count = Math.max(1, Math.min(MAX_EVENT_RESULTS, args.max_results ?? DEFAULT_EVENT_RESULTS));
        const r = (await call({
          method: 'GET',
          url: `${calPath(cal.id)}/events`,
          query: {
            singleEvents: true,
            orderBy: 'startTime',
            timeMin: new Date(min).toISOString(),
            timeMax: new Date(max).toISOString(),
            maxResults: count,
            ...(args.query !== undefined && args.query.trim() !== '' ? { q: args.query.trim() } : {}),
          },
        })) as { items?: CalendarEvent[]; nextPageToken?: string };
        const items = (r.items ?? []).filter((e) => e.status !== 'cancelled');
        const range = `from ${zonedTime(min, zone)} to ${zonedTime(max, zone)}`;
        if (items.length === 0) return done(`${head(cal, zone)}\nNo event ${range}${args.query !== undefined && args.query.trim() !== '' ? ` matches ${JSON.stringify(args.query.trim())}` : ''}.`);
        const rows = items.map((e, i) => [`${i + 1}.`, ...eventLines(e, zone, false)].join('\n'));
        const more = r.nextPageToken !== undefined ? `\nMore events match. Ask for a shorter range, or for up to ${MAX_EVENT_RESULTS} events with max_results.` : '';
        return done(`${head(cal, zone)}\n${items.length} event(s) ${range}, in the order of their start. A recurring event is given as each of its times.${more}\n${calendarBlock(rows.join('\n\n'))}`);
      } catch (err) {
        return failed(err);
      }
    },

    async get_event(args: { calendar?: string | undefined; event_id: string; time_zone?: string | undefined }): Promise<ToolResult> {
      try {
        const cal = await reader.resolve(args.calendar);
        const zone = zoneOf(args.time_zone, cal);
        const e = await reader.getEvent(cal.id, args.event_id.trim());
        return done(`${head(cal, zone)}\n${calendarBlock(eventLines(e, zone, true).join('\n'))}`);
      } catch (err) {
        return failed(err);
      }
    },

    async free_busy(args: { calendars?: string[] | undefined; time_min: string; time_max: string; time_zone?: string | undefined }): Promise<ToolResult> {
      try {
        const primary = await reader.resolve('primary');
        const zone = zoneOf(args.time_zone, primary);
        const { min, max } = rangeOf(args, zone);
        const given = args.calendars === undefined || args.calendars.length === 0 ? ['primary'] : args.calendars;
        // A name is looked up in the list of the account. An address of another person is asked as it is.
        const ids: string[] = [];
        for (const g of given) {
          try {
            ids.push((await reader.resolve(g)).id);
          } catch (err) {
            if (err instanceof InputError && g.includes('@')) ids.push(g.trim());
            else throw err;
          }
        }
        const r = (await call({ method: 'POST', url: `${CALENDAR_BASE}/freeBusy`, json: { timeMin: new Date(min).toISOString(), timeMax: new Date(max).toISOString(), timeZone: zone, items: ids.map((id) => ({ id })) } })) as {
          calendars?: Record<string, { busy?: { start: string; end: string }[]; errors?: { reason?: string }[] }>;
        };
        const parts = ids.map((id) => {
          const c = r.calendars?.[id];
          if (c === undefined) return `${id}: Google gave no answer for this calendar.`;
          if ((c.errors ?? []).length > 0) return `${id}: Google could not tell: ${(c.errors ?? []).map((e) => oneLine(e.reason ?? 'error', 60)).join(', ')}.`;
          const busy = c.busy ?? [];
          if (busy.length === 0) return `${id}: free for the whole range.`;
          return `${id}: busy ${busy.length} time(s):\n${busy.map((b) => `- from ${zonedTime(Date.parse(b.start), zone)} to ${zonedTime(Date.parse(b.end), zone)}`).join('\n')}`;
        });
        return done(`Free and busy times from ${zonedTime(min, zone)} to ${zonedTime(max, zone)}, in the time zone ${zone}. Only the busy times are known, not what the events are.\n${parts.join('\n\n')}`);
      } catch (err) {
        return failed(err);
      }
    },

    async create_event(args: TimeFields & { calendar?: string | undefined; title: string; description?: string | undefined; location?: string | undefined; attendees?: string[] | undefined; send_invitations?: boolean | undefined }): Promise<ToolResult> {
      try {
        const cal = await reader.resolve(args.calendar);
        const times = timesOf(args, cal, true);
        if (times === undefined) throw new InputError('Give start and end, or start_date for an all-day event.');
        const attendees = addressesOf(args.attendees ?? []);
        const body = {
          summary: args.title,
          start: times.start,
          end: times.end,
          ...(args.description !== undefined ? { description: args.description } : {}),
          ...(args.location !== undefined ? { location: args.location } : {}),
          ...(attendees.length > 0 ? { attendees: attendees.map((email) => ({ email })) } : {}),
        };
        const e = (await call({ method: 'POST', url: `${calPath(cal.id)}/events`, query: { sendUpdates: sendUpdatesOf(args.send_invitations) }, json: body })) as CalendarEvent;
        remember(cal.id, e.id, e);
        const mail = attendees.length === 0 ? 'It has no attendees.' : args.send_invitations === true ? 'Google sent an invitation by mail to each attendee.' : 'Google sent no mail to the attendees.';
        return done(`Created the event in the calendar ${cal.id}. Event id: ${e.id}. ${mail}\n${[...whenLines(e.start ?? times.start, e.end ?? times.end, times.zone)].join('\n')}`);
      } catch (err) {
        return failed(err);
      }
    },

    async update_event(args: TimeFields & { calendar?: string | undefined; event_id: string; title?: string | undefined; description?: string | undefined; location?: string | undefined; attendees?: string[] | undefined; send_updates?: boolean | undefined }): Promise<ToolResult> {
      try {
        const cal = await reader.resolve(args.calendar);
        const times = timesOf(args, cal, false);
        const body: Record<string, unknown> = {};
        if (args.title !== undefined) body.summary = args.title;
        if (args.description !== undefined) body.description = args.description;
        if (args.location !== undefined) body.location = args.location;
        if (times !== undefined) {
          body.start = times.start;
          body.end = times.end;
        }
        if (args.attendees !== undefined) {
          // The list replaces the whole list of Google. The answers of the people who stay are kept.
          const current = await reader.getEvent(cal.id, args.event_id.trim());
          const old = current.attendees ?? [];
          body.attendees = addressesOf(args.attendees).map((email) => old.find((o) => (o.email ?? '').toLowerCase() === email.toLowerCase()) ?? { email });
        }
        if (Object.keys(body).length === 0) throw new InputError('Give at least one field to change: title, start and end, start_date, description, location or attendees.');
        const e = await eventUpdate(cal, args.event_id.trim(), body, args.send_updates);
        remember(cal.id, e.id, e);
        const zone = times?.zone ?? cal.timeZone;
        return done(`Changed the event ${e.id} in the calendar ${cal.id}: ${Object.keys(body).map((k) => (k === 'summary' ? 'title' : k)).join(', ')}. ${args.send_updates === true ? 'Google sent mail about the change to the attendees.' : 'Google sent no mail to the attendees.'}\n${whenLines(e.start, e.end, zone).join('\n')}`);
      } catch (err) {
        return failed(err);
      }
    },

    async delete_event(args: { calendar?: string | undefined; event_id: string; send_updates?: boolean | undefined }): Promise<ToolResult> {
      try {
        const cal = await reader.resolve(args.calendar);
        await call({ method: 'DELETE', url: `${calPath(cal.id)}/events/${encodeURIComponent(args.event_id.trim())}`, query: { sendUpdates: sendUpdatesOf(args.send_updates) } });
        remember(cal.id, args.event_id.trim(), undefined, true);
        return done(`Deleted the event ${args.event_id.trim()} from the calendar ${cal.id}. ${args.send_updates === true ? 'Google sent mail about it to the attendees.' : 'Google sent no mail to the attendees.'}`);
      } catch (err) {
        return failed(err);
      }
    },

    async respond(args: { calendar?: string | undefined; event_id: string; answer: 'accepted' | 'declined' | 'tentative'; send_updates?: boolean | undefined }): Promise<ToolResult> {
      try {
        const cal = await reader.resolve(args.calendar);
        const e = await reader.getEvent(cal.id, args.event_id.trim());
        const address = (deps.manager.get(accountName)?.address ?? '').toLowerCase();
        const attendees = e.attendees ?? [];
        const i = attendees.findIndex((a) => a.self === true || (address !== '' && (a.email ?? '').toLowerCase() === address));
        if (i === -1) throw new InputError('This account is not an attendee of the event, so it has no invitation to answer.');
        const next = attendees.map((a, j) => (j === i ? { ...a, responseStatus: args.answer } : a));
        const answered = await eventUpdate(cal, e.id, { attendees: next }, args.send_updates);
        remember(cal.id, answered.id ?? e.id, answered);
        const word = args.answer === 'accepted' ? 'Accepted' : args.answer === 'declined' ? 'Declined' : 'Answered maybe to';
        return done(`${word} the event ${e.id} for this account. ${args.send_updates === true ? 'Google sent mail about the answer.' : 'Google sent no mail about the answer; the organizer sees it in the event.'}`);
      } catch (err) {
        return failed(err);
      }
    },
  };
}

const calendarField = z.string().min(1).max(300).optional().describe('The calendar: its id, its name, or "primary". Default: the primary calendar of the account.');
const eventIdField = z.string().min(1).max(1100).describe('The id of the event, as list_events gave it. One time of a recurring event has its own id.');
const zoneField = z.string().min(1).max(100).optional().describe('An IANA time zone, such as "Europe/Rome". Default: the time zone of the calendar.');
const timeText = (what: string) => z.string().min(10).max(40).describe(what);
const timeShape = {
  start: timeText('The start, in RFC 3339 with an offset, such as "2026-12-01T09:00:00+01:00".').optional(),
  end: timeText('The end, in RFC 3339 with an offset. Later than start.').optional(),
  start_date: z.string().length(10).optional().describe('For an all-day event instead of start and end: the first day, such as "2026-12-01".'),
  end_date: z.string().length(10).optional().describe('For an all-day event: the last day, included. Default: start_date.'),
  time_zone: zoneField.describe('The time zone of the event, an IANA name such as "Europe/Rome". Default: the time zone of the calendar. Not for an all-day event.'),
};
const attendeesField = (what: string) => z.array(z.string().max(320).regex(ADDRESS_RE, 'Give a bare mail address, such as anna@example.com.')).max(100).optional().describe(what);

/** The SDK tools of the operations that the level declares. */
function sdkTools(account: GoogleAccount, level: string, deps: CalendarDeps, missionId: MissionId) {
  const ops = calendarOperationsOf(account.name, deps, missionId);
  const who = account.address !== null ? `the Google account ${account.address}` : `the Google account ${account.name}`;
  const all = {
    list_calendars: tool('list_calendars', `Lists the calendars of ${who}: the id, the name, the access of the account and the time zone of each one.`, {}, () => ops.list_calendars()),
    list_events: tool(
      'list_events',
      `Lists the events of one calendar of ${who} in a time range, in the order of their start. A recurring event is given as each of its times. Gives for each event its id, title, times with their time zone, location, organizer, attendees and the start of its description.`,
      {
        calendar: calendarField,
        time_min: z.string().min(10).max(40).optional().describe('The start of the range: a time in RFC 3339 with an offset, or a date, which means the start of that day. Default: now.'),
        time_max: z.string().min(10).max(40).optional().describe(`The end of the range: a time in RFC 3339 with an offset, or a date, which means the end of that day. Default: 7 days after time_min. At most ${MAX_RANGE_DAYS} days after time_min.`),
        query: z.string().min(1).max(500).optional().describe('Words to search for in the title, description, location and people of the events.'),
        max_results: z.number().int().min(1).max(MAX_EVENT_RESULTS).optional().describe(`How many events to give, from 1 to ${MAX_EVENT_RESULTS}. Default ${DEFAULT_EVENT_RESULTS}.`),
        time_zone: zoneField,
      },
      (a) => ops.list_events(a),
    ),
    get_event: tool('get_event', `Reads one event of ${who}: its title, times, location, organizer, every attendee with their answer, the answer of this account, and the whole description.`, { calendar: calendarField, event_id: eventIdField, time_zone: zoneField }, (a) => ops.get_event(a)),
    free_busy: tool(
      'free_busy',
      `Gives the busy times of one or more calendars in a time range, with the access of ${who}. A calendar of another person can be given by their mail address, when they share their free and busy times.`,
      {
        calendars: z.array(z.string().min(1).max(300)).min(1).max(MAX_FREE_BUSY_CALENDARS).optional().describe('Calendar ids, names or mail addresses. Default: the primary calendar.'),
        time_min: z.string().min(10).max(40).describe('The start of the range: a time in RFC 3339 with an offset, or a date.'),
        time_max: z.string().min(10).max(40).describe('The end of the range: a time in RFC 3339 with an offset, or a date, which means the end of that day.'),
        time_zone: zoneField,
      },
      (a) => ops.free_busy(a),
    ),
    create_event: tool(
      'create_event',
      `Creates an event in a calendar of ${who}. With attendees and send_invitations true, Google sends each attendee an invitation by mail from the account.`,
      {
        calendar: calendarField,
        title: z.string().min(1).max(1000).describe('The title of the event.'),
        ...timeShape,
        description: z.string().max(8000).optional().describe('The description, as plain text.'),
        location: z.string().max(1000).optional().describe('The place, as free text.'),
        attendees: attendeesField('The mail addresses of the people to invite.'),
        send_invitations: z.boolean().optional().describe('True: Google sends an invitation by mail to each attendee. Default false: no mail.'),
      },
      (a) => ops.create_event(a),
    ),
    update_event: tool(
      'update_event',
      `Changes an event of ${who}. Only the fields that are given change.`,
      {
        calendar: calendarField,
        event_id: eventIdField,
        title: z.string().min(1).max(1000).optional().describe('The new title.'),
        ...timeShape,
        description: z.string().max(8000).optional().describe('The new description.'),
        location: z.string().max(1000).optional().describe('The new place.'),
        attendees: attendeesField('The whole new list of attendees: it replaces the current list.'),
        send_updates: z.boolean().optional().describe('True: Google sends mail about the change to the attendees. Default false: no mail.'),
      },
      (a) => ops.update_event(a),
    ),
    delete_event: tool(
      'delete_event',
      `Deletes an event from a calendar of ${who}.`,
      { calendar: calendarField, event_id: eventIdField, send_updates: z.boolean().optional().describe('True: Google sends mail about the deletion to the attendees. Default false: no mail.') },
      (a) => ops.delete_event(a),
    ),
    respond: tool(
      'respond',
      `Answers an invitation for ${who}: accepted, declined or tentative. It changes only the answer of this account.`,
      {
        calendar: calendarField,
        event_id: eventIdField,
        answer: z.enum(['accepted', 'declined', 'tentative']).describe('The answer.'),
        send_updates: z.boolean().optional().describe('True: Google sends mail about the answer. Default false: no mail; the organizer sees the answer in the event.'),
      },
      (a) => ops.respond(a),
    ),
  };
  return calendarOperations(level).map((o) => all[o.name]);
}

/**
 * The tool definition of the Google Calendar service of one account. `blocked` is set when no run
 * may use it now, such as after the sign-in ended: the gate refuses each call with that text.
 */
export function calendarToolDefinition(account: GoogleAccount, deps: CalendarDeps, blocked?: string): ToolDefinition {
  const level = account.services.calendar ?? 'off';
  const server = calendarServerName(account.name);
  return {
    id: calendarToolId(account.name),
    operations: calendarDeclarations(account.name, level),
    credentials: [],
    ...(blocked !== undefined ? { blocked } : {}),
    provide(ctx) {
      const tools = sdkTools(account, level, deps, ctx.missionId);
      return { mcpServers: { [server]: createSdkMcpServer({ name: server, version: '1.0.0', tools }) } };
    },
  };
}

/** The line about mail, for an approval text. */
function mailLine(send: boolean, attendees: number, from: string, what: 'create' | 'change' | 'delete' | 'respond'): string {
  if (what === 'create') {
    if (attendees === 0) return 'There are no attendees, so Google sends no invitation.';
    return send ? `Google will send an invitation by mail from ${from} to each attendee.` : 'Google will not send mail to the attendees.';
  }
  if (what === 'respond') return send ? `Google will send mail about this answer from ${from}.` : 'Google will not send mail about this answer. The organizer sees it in the event.';
  if (attendees === 0) return 'The event has no attendees, so Google sends no mail.';
  return send ? `Google will send mail about this ${what === 'delete' ? 'deletion' : 'change'} from ${from} to the attendees.` : 'Google will not send mail to the attendees.';
}

/**
 * The readable text of an approval request of a changing operation (§G): the account, the
 * calendar, the title, the start and end with the time zone, the attendees, and whether Google will
 * send mail. For a change, a deletion or an answer, it also gives the current title and time of
 * the event, read from Google.
 */
export async function calendarApprovalDetails(accountName: string, op: string, input: Record<string, unknown>, deps: CalendarDeps): Promise<string | undefined> {
  if (!(CALENDAR_CHANGE_OPERATIONS as readonly string[]).includes(op)) return undefined;
  const a = deps.manager.get(accountName);
  const from = a?.address ?? `the account ${accountName}`;
  const str = (v: unknown) => (typeof v === 'string' ? v : undefined);
  const list = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : undefined);
  const reader = calendarReader((req) => deps.manager.request(accountName, req));
  let cal: ResolvedCalendar | undefined;
  try {
    cal = await reader.resolve(str(input.calendar));
  } catch {
    cal = undefined;
  }
  const calLine = cal !== undefined ? `the calendar ${cal.name} (${cal.id}) of ${from}` : `the calendar ${str(input.calendar) ?? 'primary'} of ${from} (its name could not be read)`;
  const zoneGiven = str(input.time_zone);
  const zone = zoneGiven !== undefined && isTimeZone(zoneGiven) ? zoneGiven : (cal?.timeZone ?? 'UTC');
  /** The new times, in words, or undefined when the call gives none. */
  const newTimes = (): string[] | undefined => {
    const s = str(input.start);
    const e = str(input.end);
    const sd = str(input.start_date);
    if (s !== undefined || e !== undefined) {
      const t = (v: string | undefined) => (v !== undefined && isTime(v.trim()) ? `${zonedTime(Date.parse(v.trim()), zone)} (${zone})` : `${v ?? '(none)'} (not a valid time)`);
      return [`Start: ${t(s)}`, `End: ${t(e)}`];
    }
    if (sd !== undefined) {
      const ed = str(input.end_date) ?? sd;
      return [ed === sd ? `All day: ${sd}` : `All day: ${sd} to ${ed} (the last day included)`];
    }
    return undefined;
  };
  const people = (v: string[] | undefined) => (v === undefined || v.length === 0 ? 'none' : v.join(', '));
  const eventId = str(input.event_id)?.trim() ?? '';
  let current: CalendarEvent | undefined;
  if (op !== 'create_event' && cal !== undefined && eventId !== '') {
    try {
      current = await reader.getEvent(cal.id, eventId);
    } catch {
      current = undefined;
    }
  }
  const nowLines = (): string[] =>
    current === undefined
      ? [`The event ${eventId}. Its title and time could not be read.`]
      : [`The event ${eventId}, now:`, `Title: ${oneLine(current.summary ?? '') || '(no title)'}`, ...whenLines(current.start, current.end, zone), `Attendees: ${people((current.attendees ?? []).map((p) => personText(p)))}`];
  const currentAttendees = current?.attendees?.length ?? 0;

  if (op === 'create_event') {
    const attendees = list(input.attendees) ?? [];
    const description = descriptionText(str(input.description), 4000);
    return [
      `Create this event in ${calLine}:`,
      `Title: ${str(input.title) ?? '(none)'}`,
      ...(newTimes() ?? ['Start: (none)', 'End: (none)']),
      `Location: ${str(input.location) ?? 'none'}`,
      `Attendees: ${people(attendees)}`,
      mailLine(input.send_invitations === true, attendees.length, from, 'create'),
      ...(description !== '' ? ['Description:', description] : []),
    ].join('\n');
  }
  if (op === 'update_event') {
    const attendees = list(input.attendees);
    const changes = [
      str(input.title) !== undefined ? `Title: ${str(input.title)}` : null,
      ...(newTimes() ?? []),
      str(input.location) !== undefined ? `Location: ${str(input.location)}` : null,
      attendees !== undefined ? `Attendees, the whole new list: ${people(attendees)}` : null,
      str(input.description) !== undefined ? `Description:\n${descriptionText(str(input.description), 4000) || '(empty)'}` : null,
    ].filter((l): l is string => l !== null);
    return [
      `Change an event in ${calLine}.`,
      ...nowLines(),
      'The changes:',
      ...(changes.length > 0 ? changes : ['(none)']),
      mailLine(input.send_updates === true, Math.max(currentAttendees, attendees?.length ?? 0), from, 'change'),
    ].join('\n');
  }
  if (op === 'delete_event') {
    return [`Delete an event from ${calLine}.`, ...nowLines(), mailLine(input.send_updates === true, currentAttendees, from, 'delete')].join('\n');
  }
  const answer = str(input.answer);
  const word = answer === 'accepted' ? 'Accept' : answer === 'declined' ? 'Decline' : answer === 'tentative' ? 'Answer maybe (tentative) to' : `Answer ${answer ?? '(none)'} to`;
  return [
    `${word} an invitation for ${from}, in ${calLine}.`,
    ...nowLines(),
    ...(current?.organizer !== undefined ? [`Organizer: ${personText(current.organizer)}`] : []),
    mailLine(input.send_updates === true, currentAttendees, from, 'respond'),
  ].join('\n');
}
