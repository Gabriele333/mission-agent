/**
 * The services that a Google account can offer to missions (§A.6). Each service has levels, and
 * each level asks Google for its scopes. Gmail is the first service. A new service, such as a
 * calendar, adds one entry here and its own folder next to `gmail/`.
 */

export const GMAIL_READONLY_SCOPE = 'https://www.googleapis.com/auth/gmail.readonly';
export const GMAIL_MODIFY_SCOPE = 'https://www.googleapis.com/auth/gmail.modify';
export const PUBSUB_SCOPE = 'https://www.googleapis.com/auth/pubsub';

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

export const SERVICES: readonly GoogleService[] = [GMAIL_SERVICE];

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

/** Scopes that give all that another scope gives: gmail.modify can read as gmail.readonly does. */
const WIDER: Record<string, string[]> = { [GMAIL_READONLY_SCOPE]: [GMAIL_MODIFY_SCOPE] };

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
