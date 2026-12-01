/**
 * The services that a Google account can offer to missions (§A.6). Each service has levels, and
 * each level asks Google for its scopes. Gmail, Google Calendar and Google Drive are the services
 * now. A new service adds one entry here, its own folder next to `gmail/`, `calendar/` and
 * `drive/`, and one entry in `service-tools.ts`.
 */

export const GMAIL_READONLY_SCOPE = 'https://www.googleapis.com/auth/gmail.readonly';
export const GMAIL_MODIFY_SCOPE = 'https://www.googleapis.com/auth/gmail.modify';
export const PUBSUB_SCOPE = 'https://www.googleapis.com/auth/pubsub';
/**
 * See every calendar of the account, its events and its free and busy times. Google accepts it for
 * calendarList.list and calendarList.get, events.list and events.get, and freeBusy.query.
 */
export const CALENDAR_READONLY_SCOPE = 'https://www.googleapis.com/auth/calendar.readonly';
/**
 * View and edit the events of every calendar. Google accepts it for events.insert, events.patch
 * and events.delete. It does not cover the list of calendars or free and busy times, so Read and
 * write asks for it next to calendar.readonly.
 */
export const CALENDAR_EVENTS_SCOPE = 'https://www.googleapis.com/auth/calendar.events';
/** The whole calendar, sharing included. No level asks for it, but a grant of it covers both scopes above. */
export const CALENDAR_SCOPE = 'https://www.googleapis.com/auth/calendar';
/**
 * See and download every file of the Drive. Google accepts it for files.get, files.list,
 * files.export, changes.getStartPageToken and changes.list. It covers the whole Drive: Google has no
 * scope for one folder, so the harness keeps each mission to its folders in code.
 */
export const DRIVE_READONLY_SCOPE = 'https://www.googleapis.com/auth/drive.readonly';
/**
 * See, change, share and delete every file of the Drive. Google accepts it for every method above,
 * and for files.create, files.update and permissions.create. The narrower drive.file reaches only
 * the files that the app created or that the user opened with it, so it cannot serve the folders
 * that the user already has.
 */
export const DRIVE_SCOPE = 'https://www.googleapis.com/auth/drive';

export interface ServiceLevel {
  /** `off` is always the first level, and asks for nothing. */
  id: string;
  /** The words the user sees, such as `Read only`. */
  label: string;
  scopes: string[];
}

export interface GoogleService {
  /** Lowercase, such as `gmail`. It is the first part of the tool id: `tool:gmail_<account>`. */
  id: string;
  title: string;
  levels: ServiceLevel[];
}

export const GMAIL_SERVICE: GoogleService = {
  id: 'gmail',
  title: 'Gmail',
  levels: [
    { id: 'off', label: 'Off', scopes: [] },
    { id: 'read', label: 'Read only', scopes: [GMAIL_READONLY_SCOPE] },
    { id: 'write', label: 'Read and write', scopes: [GMAIL_MODIFY_SCOPE] },
  ],
};

export const CALENDAR_SERVICE: GoogleService = {
  id: 'calendar',
  title: 'Google Calendar',
  levels: [
    { id: 'off', label: 'Off', scopes: [] },
    { id: 'read', label: 'Read only', scopes: [CALENDAR_READONLY_SCOPE] },
    { id: 'write', label: 'Read and write', scopes: [CALENDAR_READONLY_SCOPE, CALENDAR_EVENTS_SCOPE] },
  ],
};

export const DRIVE_SERVICE: GoogleService = {
  id: 'drive',
  title: 'Google Drive',
  levels: [
    { id: 'off', label: 'Off', scopes: [] },
    { id: 'read', label: 'Read only', scopes: [DRIVE_READONLY_SCOPE] },
    { id: 'write', label: 'Read and write', scopes: [DRIVE_SCOPE] },
  ],
};

export const SERVICES: readonly GoogleService[] = [GMAIL_SERVICE, CALENDAR_SERVICE, DRIVE_SERVICE];

export function serviceById(id: string): GoogleService | undefined {
  return SERVICES.find((s) => s.id === id);
}

export function levelOf(service: GoogleService, id: string | undefined): ServiceLevel {
  return service.levels.find((l) => l.id === id) ?? (service.levels[0] as ServiceLevel);
}

/** The scopes of the levels that are not off, and the Pub/Sub scope when push is on. Sorted, without repeats. */
export function scopesFor(services: Record<string, string>, push: boolean): string[] {
  const out = new Set<string>();
  for (const s of SERVICES) for (const scope of levelOf(s, services[s.id]).scopes) out.add(scope);
  if (push) out.add(PUBSUB_SCOPE);
  return [...out].sort();
}

/** The short name of a scope for the user: `gmail.readonly`. */
export function scopeName(scope: string): string {
  return scope.replace('https://www.googleapis.com/auth/', '');
}

/**
 * Scopes that give all that another scope gives: gmail.modify can read as gmail.readonly does, the
 * full calendar scope gives what calendar.readonly and calendar.events give, and drive gives what
 * drive.readonly gives.
 */
const WIDER: Record<string, string[]> = {
  [GMAIL_READONLY_SCOPE]: [GMAIL_MODIFY_SCOPE],
  [CALENDAR_READONLY_SCOPE]: [CALENDAR_SCOPE],
  [CALENDAR_EVENTS_SCOPE]: [CALENDAR_SCOPE],
  [DRIVE_READONLY_SCOPE]: [DRIVE_SCOPE],
};

/** Whether a granted scope gives what a wanted scope gives. */
export function covers(granted: string, wanted: string): boolean {
  return granted === wanted || (WIDER[wanted] ?? []).includes(granted);
}

/**
 * Whether the service can be used with the scopes that Google granted. Undefined means it can.
 * `granted` is null before the first sign-in.
 */
export function missingScopes(service: GoogleService, level: string | undefined, granted: readonly string[] | null): string[] {
  const wanted = levelOf(service, level).scopes;
  if (granted === null) return wanted;
  return wanted.filter((s) => !granted.some((g) => covers(g, s)));
}
