import type { Paths } from '../../paths.js';
import type { ApprovalRequest, MissionId, ToolDefinition, ToolSettings, TriggerDefinition } from '../../types.js';
import { createGoogleCall, type GoogleCall } from './api.js';
import { isAccountName } from './accounts.js';
import { gmailApprovalDetails, gmailToolDefinition } from './gmail/tool.js';
import { createGmailTrigger, type GmailWatcherControl } from './gmail/trigger.js';
import { calendarApprovalDetails, calendarToolDefinition } from './calendar/tool.js';
import { createCalendarTriggers, type CalendarTriggers } from './calendar/trigger.js';
import { createOwnWrites } from './own-writes.js';
import { createFolderCache, type FolderCache } from './drive/locate.js';
import { driveApprovalDetails, driveToolDefinition, driveToolId, limitsOf, type DriveDeps } from './drive/tool.js';
import { createDriveTrigger, type DriveWatcherControl } from './drive/trigger.js';
import { createGoogleManager, signInAgainText, type GoogleManager, type GoogleSecrets } from './manager.js';
import { CALENDAR_EVENTS_SCOPE, CALENDAR_READONLY_SCOPE, CALENDAR_SCOPE, DRIVE_READONLY_SCOPE, DRIVE_SCOPE, GMAIL_MODIFY_SCOPE, GMAIL_READONLY_SCOPE, type GoogleService, CALENDAR_SERVICE, DRIVE_SERVICE, GMAIL_SERVICE } from './services.js';
import { SERVICE_TOOLS, serviceToolOf } from './service-tools.js';

export * from './accounts.js';
export * from './api.js';
export * from './manager.js';
export * from './services.js';
export * from './signin.js';
export { createOwnWrites, MAIL_PLACE, MAX_OWN_WRITES, OWN_WRITE_INTERVALS, type OwnWrites } from './own-writes.js';
export { gmailAccountOf, gmailAction, gmailOperations, gmailToolId, GMAIL_CHANGE_OPERATIONS, GMAIL_READ_OPERATIONS } from './gmail/tool.js';
export { GMAIL_TRIGGER_ID, positionKey } from './gmail/trigger.js';
export { setUpPush } from './gmail/push.js';
export { calendarAccountOf, calendarAction, calendarOperations, calendarToolId, CALENDAR_CHANGE_OPERATIONS, CALENDAR_READ_OPERATIONS } from './calendar/tool.js';
export { calendarPositionKey, CALENDAR_CHANGED_TRIGGER_ID, CALENDAR_STARTING_TRIGGER_ID } from './calendar/trigger.js';
export * from './service-tools.js';
export { driveAccountOf, driveAction, driveOperations, driveToolId, DRIVE_CHANGE_OPERATIONS, DRIVE_READ_OPERATIONS, limitsOf, folderSourceOf } from './drive/tool.js';
export { DRIVE_CHANGED_TRIGGER_ID, drivePositionKey } from './drive/trigger.js';
export * from './drive/folders.js';
export { FOLDER_CACHE_SECONDS } from './drive/locate.js';

/**
 * The Google accounts of the harness, with their services (§A.6). Gmail has a tool per account and
 * the trigger `trigger:gmail.received`. Google Calendar has a tool per account and the triggers
 * `trigger:calendar.changed` and `trigger:calendar.starting`. Google Drive has a tool per account,
 * kept to the folders that the user gives, and the trigger `trigger:drive.changed`. A later service
 * adds its own folder next to `gmail/`, `calendar/` and `drive/`, and its tools and triggers here.
 */
export interface GoogleIntegration {
  manager: GoogleManager;
  /** The trigger definitions of every service. */
  triggers: TriggerDefinition[];
  gmailWatchers: GmailWatcherControl;
  calendarWatchers: Pick<CalendarTriggers, 'changed' | 'starting'>;
  driveWatchers: DriveWatcherControl;
  /** Forgets the folders of an account read from Google, such as after the user changed its folders. */
  forgetFolders(account: string): void;
  /**
   * The tool definitions of the accounts, without the ones whose id another tool has. The ids that
   * clash are returned, with the reason.
   */
  toolDefinitions(takenIds: ReadonlySet<string>): { defs: ToolDefinition[]; clashes: Map<string, string> };
  /** Why a Google tool id is not in the catalog, or undefined when it is not a Google tool id. */
  toolProblem(toolId: string): string | undefined;
  /** The readable text of an approval request of a Google tool, or undefined. */
  approvalDetails(req: ApprovalRequest): Promise<string | undefined>;
}

export interface GoogleIntegrationDeps {
  paths: Paths;
  secrets: GoogleSecrets;
  call?: GoogleCall;
  now?: () => Date;
  log?: (text: string) => void;
  notifyUser?: (text: string) => void;
  /** Called after a change of the tools of an account, such as a sign-in. */
  changed?: () => Promise<void>;
  redact?: (text: string) => string;
  /**
   * The settings of a tool in the current manifest of a mission, such as the folders of a Drive
   * tool. The Drive trigger and the approval texts read them. Without it, no mission has a folder.
   */
  settingsOf?: (missionId: MissionId, toolId: string) => ToolSettings | undefined;
}

export function createGoogleIntegration(deps: GoogleIntegrationDeps): GoogleIntegration {
  const call = deps.call ?? createGoogleCall(deps.redact !== undefined ? { redact: deps.redact } : {});
  const manager = createGoogleManager({
    paths: deps.paths,
    call,
    secrets: deps.secrets,
    ...(deps.now !== undefined ? { now: deps.now } : {}),
    ...(deps.log !== undefined ? { log: deps.log } : {}),
    ...(deps.notifyUser !== undefined ? { notifyUser: deps.notifyUser } : {}),
    ...(deps.changed !== undefined ? { changed: deps.changed } : {}),
  });
  // The recent writes of the Google tools, shared by the tools and the triggers of the same account.
  const ownWrites = createOwnWrites(() => (deps.now ?? (() => new Date()))().getTime());
  const gmail = createGmailTrigger({ manager, ownWrites, ...(deps.now !== undefined ? { now: deps.now } : {}), ...(deps.log !== undefined ? { log: deps.log } : {}) });
  // The folders of Drive read from Google, for each account, kept for a short time (drive/locate.ts).
  const caches = new Map<string, FolderCache>();
  const cacheOf = (account: string): FolderCache => {
    let c = caches.get(account);
    if (c === undefined) {
      c = createFolderCache(() => (deps.now ?? (() => new Date()))().getTime());
      caches.set(account, c);
    }
    return c;
  };
  const settingsOf = deps.settingsOf ?? (() => undefined);
  const drive = createDriveTrigger({ manager, ownWrites, cacheOf, settingsOf, ...(deps.now !== undefined ? { now: deps.now } : {}), ...(deps.log !== undefined ? { log: deps.log } : {}) });
  const calendar = createCalendarTriggers({ manager, ownWrites, ...(deps.now !== undefined ? { now: deps.now } : {}), ...(deps.log !== undefined ? { log: deps.log } : {}) });
  let clashes = new Map<string, string>();
  const gmailDeps = { manager, paths: deps.paths, ownWrites, ...(deps.redact !== undefined ? { redact: deps.redact } : {}) };
  const driveDeps: DriveDeps = { manager, paths: deps.paths, ownWrites, cacheOf, ...(deps.redact !== undefined ? { redact: deps.redact } : {}) };
  const calendarDeps = { manager, ownWrites, ...(deps.redact !== undefined ? { redact: deps.redact } : {}), ...(deps.now !== undefined ? { now: deps.now } : {}) };

  /** The scopes that let a service read: any one of them is enough for the tool to be usable. */
  const READ_SCOPES: Record<string, string[]> = {
    gmail: [GMAIL_READONLY_SCOPE, GMAIL_MODIFY_SCOPE],
    calendar: [CALENDAR_READONLY_SCOPE, CALENDAR_SCOPE, CALENDAR_EVENTS_SCOPE],
    drive: [DRIVE_READONLY_SCOPE, DRIVE_SCOPE],
  };

  /**
   * Why no run may use the tool of a service of an account now, or undefined. A sign-in that ended
   * blocks every tool of the account with the same text; the user is told once, by the account.
   */
  function blockedText(name: string, service: GoogleService): string | undefined {
    const st = manager.state(name);
    if (st.state === 'ended') return signInAgainText(name);
    if (st.state === 'not_signed_in') return `The Google account ${name} is not signed in: its sign-in is missing from the Keychain. Sign in again on the page of the account, in Library, Integrations of the Settings page.`;
    const granted = manager.get(name)?.scopes ?? [];
    if (!(READ_SCOPES[service.id] ?? []).some((x) => granted.includes(x))) {
      return `Google did not grant access to ${service.title} for the account ${name}. Sign in again on the page of the account and allow ${service.title}.`;
    }
    return undefined;
  }

  function toolDefinitions(takenIds: ReadonlySet<string>): { defs: ToolDefinition[]; clashes: Map<string, string> } {
    const defs: ToolDefinition[] = [];
    clashes = new Map();
    for (const s of manager.list()) {
      if (!s.ok) continue;
      const a = s.account;
      if (a.signedInAt === null) continue;
      for (const st of SERVICE_TOOLS) {
        if ((a.services[st.service.id] ?? 'off') === 'off') continue;
        const id = st.toolId(a.name);
        if (takenIds.has(id)) {
          clashes.set(id, `Another tool already has the id ${id}. Remove that tool, or connect the account under another name.`);
          continue;
        }
        const blocked = blockedText(a.name, st.service);
        if (st.service.id === GMAIL_SERVICE.id) defs.push(gmailToolDefinition(a, gmailDeps, blocked));
        if (st.service.id === CALENDAR_SERVICE.id) defs.push(calendarToolDefinition(a, calendarDeps, blocked));
        if (st.service.id === DRIVE_SERVICE.id) defs.push(driveToolDefinition(a, driveDeps, () => manager.get(a.name), blocked));
      }
    }
    return { defs, clashes };
  }

  function toolProblem(toolId: string): string | undefined {
    const found = serviceToolOf(toolId);
    if (found === undefined || !isAccountName(found.account)) return undefined;
    const { st, account: name } = found;
    const clash = clashes.get(toolId);
    if (clash !== undefined) return clash;
    const s = manager.list().find((x) => x.name === name);
    if (s === undefined) return `no Google account named ${name} is connected here. Connect it in Library, Integrations of the Settings page, and the mission loads.`;
    if (!s.ok) return `the Google account ${name} is broken: ${s.problem}`;
    const title = st.service.title;
    if ((s.account.services[st.service.id] ?? 'off') === 'off') return `${title} is off for the Google account ${name}. Choose a level for ${title} on the page of the account.`;
    if (s.account.signedInAt === null) return `the Google account ${name} is not signed in yet. Sign in on the page of the account, and the mission loads.`;
    return undefined;
  }

  async function approvalDetails(req: ApprovalRequest): Promise<string | undefined> {
    const m = /^action:(gmail|calendar|drive)_([a-z][a-z0-9_]{0,29})\.([a-z_]+)$/.exec(req.action);
    if (m === null) return undefined;
    if (m[1] === 'drive') {
      const account = m[2] ?? '';
      return driveApprovalDetails(account, m[3] ?? '', req.input, driveDeps, req.missionId, () => limitsOf(manager.get(account), settingsOf(req.missionId, driveToolId(account))));
    }
    if (m[1] === 'calendar') return calendarApprovalDetails(m[2] ?? '', m[3] ?? '', req.input, calendarDeps);
    return gmailApprovalDetails(m[2] ?? '', m[3] ?? '', req.input, gmailDeps);
  }

  return {
    manager,
    triggers: [gmail.definition, ...calendar.definitions, drive.definition],
    gmailWatchers: gmail.control,
    calendarWatchers: { changed: calendar.changed, starting: calendar.starting },
    driveWatchers: drive.control,
    forgetFolders: (account) => caches.delete(account),
    toolDefinitions,
    toolProblem,
    approvalDetails,
  };
}
