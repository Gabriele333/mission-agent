/**
 * Times for the Calendar tool and its triggers (§A.6). A time that goes in or out is RFC 3339 with
 * an offset, such as `2026-12-01T09:00:00+01:00`, or a date such as `2026-12-01` for an all-day
 * event. A time zone is an IANA name, such as `Europe/Rome`. Only `Intl`, no package.
 */

const TIME_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d{1,9})?)?(Z|[+-]\d{2}:\d{2})$/i;
const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const DAY_MS = 86_400_000;

/** Whether the text is a time in RFC 3339 with an offset or Z, and a real time. */
export function isTime(text: string): boolean {
  const m = TIME_RE.exec(text);
  if (m === null) return false;
  if (!isDate(`${m[1]}-${m[2]}-${m[3]}`)) return false;
  if (Number(m[4]) > 23 || Number(m[5]) > 59 || Number(m[6] ?? '0') > 59) return false;
  return Number.isFinite(Date.parse(text));
}

/** Whether the text is a date `YYYY-MM-DD` that exists. */
export function isDate(text: string): boolean {
  const m = DATE_RE.exec(text);
  if (m === null) return false;
  const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
  return d.getUTCFullYear() === Number(m[1]) && d.getUTCMonth() === Number(m[2]) - 1 && d.getUTCDate() === Number(m[3]);
}

/** Whether the text is an IANA time zone that this computer knows. */
export function isTimeZone(text: string): boolean {
  if (text.trim() === '' || text.length > 100) return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: text });
    return true;
  } catch {
    return false;
  }
}

/** The offset of a time zone at one moment, in minutes east of UTC. */
export function offsetMinutes(timeZone: string, ms: number): number {
  const part = new Intl.DateTimeFormat('en-US', { timeZone, timeZoneName: 'longOffset' }).formatToParts(new Date(ms)).find((p) => p.type === 'timeZoneName')?.value ?? 'GMT';
  const m = /GMT([+-])(\d{2}):(\d{2})/.exec(part);
  if (m === null) return 0;
  return (m[1] === '-' ? -1 : 1) * (Number(m[2]) * 60 + Number(m[3]));
}

const pad = (n: number, w = 2) => String(n).padStart(w, '0');

/** A moment as RFC 3339 in a time zone, with its offset: `2026-12-01T09:00:00+01:00`. */
export function zonedTime(ms: number, timeZone: string): string {
  const off = offsetMinutes(timeZone, ms);
  const local = new Date(ms + off * 60_000);
  const sign = off < 0 ? '-' : '+';
  const abs = Math.abs(off);
  return (
    `${pad(local.getUTCFullYear(), 4)}-${pad(local.getUTCMonth() + 1)}-${pad(local.getUTCDate())}` +
    `T${pad(local.getUTCHours())}:${pad(local.getUTCMinutes())}:${pad(local.getUTCSeconds())}` +
    `${sign}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`
  );
}

/** The moment at which a date starts in a time zone. */
export function startOfDate(date: string, timeZone: string): number {
  const m = DATE_RE.exec(date);
  if (m === null) throw new Error(`${date} is not a date.`);
  const utc = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  // Twice, for a day on which the offset changes.
  let guess = utc - offsetMinutes(timeZone, utc) * 60_000;
  guess = utc - offsetMinutes(timeZone, guess) * 60_000;
  return guess;
}

/** The date after a date: `2026-12-31` gives `2027-01-01`. */
export function addDays(date: string, days: number): string {
  const m = DATE_RE.exec(date);
  if (m === null) throw new Error(`${date} is not a date.`);
  const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])) + days * DAY_MS);
  return `${pad(d.getUTCFullYear(), 4)}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
}

/** The start or the end of an event, as Google gives it. */
export interface EventTime {
  date?: string;
  dateTime?: string;
  timeZone?: string;
}

/**
 * The time of an event in words, in one time zone: `Start: ...` and `End: ...` lines for a timed
 * event, one `All day: ...` line for an all-day event. Google's end date of an all-day event is the
 * day after the last day; the text names the last day.
 */
export function whenLines(start: EventTime | undefined, end: EventTime | undefined, timeZone: string): string[] {
  if (start?.date !== undefined) {
    const last = end?.date !== undefined ? addDays(end.date, -1) : start.date;
    return [last === start.date ? `All day: ${start.date}` : `All day: ${start.date} to ${last} (the last day included)`];
  }
  const fmt = (t: EventTime | undefined) => {
    const ms = t?.dateTime === undefined ? Number.NaN : Date.parse(t.dateTime);
    return Number.isFinite(ms) ? `${zonedTime(ms, timeZone)} (${timeZone})` : '(unknown)';
  };
  const lines = [`Start: ${fmt(start)}`, `End: ${fmt(end)}`];
  if (start?.timeZone !== undefined && start.timeZone !== timeZone) lines.push(`The event was made in the time zone ${start.timeZone}.`);
  return lines;
}

/** One short text for the start of an event: the time with its offset and zone, or the date for an all-day event. */
export function startText(start: EventTime | undefined, timeZone: string): string {
  if (start?.date !== undefined) return `${start.date} (all day)`;
  const ms = start?.dateTime === undefined ? Number.NaN : Date.parse(start.dateTime);
  return Number.isFinite(ms) ? `${zonedTime(ms, timeZone)} (${timeZone})` : '(no start)';
}
