import { calendarAccountOf, calendarAction, calendarOperations, calendarToolId, CALENDAR_CHANGE_OPERATIONS } from './calendar/tool.js';
import { CALENDAR_CHANGED_TRIGGER_ID, CALENDAR_STARTING_TRIGGER_ID } from './calendar/trigger.js';
import { driveAccountOf, driveAction, driveOperations, driveToolId, DRIVE_CHANGE_OPERATIONS } from './drive/tool.js';
import { DRIVE_CHANGED_TRIGGER_ID } from './drive/trigger.js';
import { gmailAccountOf, gmailAction, gmailOperations, gmailToolId, GMAIL_CHANGE_OPERATIONS } from './gmail/tool.js';
import { GMAIL_TRIGGER_ID } from './gmail/trigger.js';
import { CALENDAR_SERVICE, DRIVE_SERVICE, GMAIL_SERVICE, type GoogleService } from './services.js';

/**
 * The tool and the triggers of each service of a Google account (§A.6), in one list, so that the
 * pages, the import of a shared mission and the disconnect treat every service the same way. A new
 * service adds one entry here.
 */
export interface ServiceTool {
  service: GoogleService;
  /** `tool:gmail_<account>`. */
  toolId(account: string): string;
  /** The account of a tool id of this service, or undefined. */
  accountOf(toolId: string): string | undefined;
  action(account: string, op: string): string;
  operations(level: string): { name: string; effect: 'read' | 'change' }[];
  changeOperations: readonly string[];
  /** The triggers of the service. Each has the parameter `account`. */
  triggerIds: readonly string[];
  /** The operation that a subscription to a trigger of the service needs not Off. */
  readOperation: string;
  /** What a subscription to its triggers is about, for the user: `new mail`. */
  triggerWords: string;
}

export const SERVICE_TOOLS: readonly ServiceTool[] = [
  {
    service: GMAIL_SERVICE,
    toolId: gmailToolId,
    accountOf: gmailAccountOf,
    action: gmailAction,
    operations: gmailOperations,
    changeOperations: GMAIL_CHANGE_OPERATIONS,
    triggerIds: [GMAIL_TRIGGER_ID],
    readOperation: 'read_message',
    triggerWords: 'new mail',
  },
  {
    service: CALENDAR_SERVICE,
    toolId: calendarToolId,
    accountOf: calendarAccountOf,
    action: calendarAction,
    operations: calendarOperations,
    changeOperations: CALENDAR_CHANGE_OPERATIONS,
    triggerIds: [CALENDAR_CHANGED_TRIGGER_ID, CALENDAR_STARTING_TRIGGER_ID],
    readOperation: 'get_event',
    triggerWords: 'calendar events',
  },
  {
    service: DRIVE_SERVICE,
    toolId: driveToolId,
    accountOf: driveAccountOf,
    action: driveAction,
    operations: driveOperations,
    changeOperations: DRIVE_CHANGE_OPERATIONS,
    triggerIds: [DRIVE_CHANGED_TRIGGER_ID],
    readOperation: 'get_file',
    triggerWords: 'changed files',
  },
];

/** The ids of every trigger of a Google service. */
export const GOOGLE_TRIGGER_IDS: readonly string[] = SERVICE_TOOLS.flatMap((s) => s.triggerIds);

/** The service and the account of a Google tool id, or undefined. */
export function serviceToolOf(toolId: string): { st: ServiceTool; account: string } | undefined {
  for (const st of SERVICE_TOOLS) {
    const account = st.accountOf(toolId);
    if (account !== undefined) return { st, account };
  }
  return undefined;
}

/** The service, the account and the operation of a Google action id, or undefined. */
export function serviceActionOf(action: string): { st: ServiceTool; account: string; op: string } | undefined {
  const m = /^action:([a-z]+)_([a-z][a-z0-9_]{0,29})\.([a-z_]+)$/.exec(action);
  if (m === null) return undefined;
  const st = SERVICE_TOOLS.find((s) => s.service.id === m[1]);
  return st === undefined ? undefined : { st, account: m[2] ?? '', op: m[3] ?? '' };
}

/** The service of a Google trigger id, or undefined. */
export function serviceOfTrigger(triggerId: string): ServiceTool | undefined {
  return SERVICE_TOOLS.find((s) => s.triggerIds.includes(triggerId));
}

/** The account of a manifest's subscription when it is to a trigger of a Google service, or undefined. */
export function triggerAccountOf(sub: { use: string; [k: string]: unknown }): string | undefined {
  return GOOGLE_TRIGGER_IDS.includes(sub.use) && typeof sub.account === 'string' ? sub.account : undefined;
}
