import type { Paths } from '../../paths.js';
import type { ApprovalRequest, ToolDefinition } from '../../types.js';
import { createGoogleCall, type GoogleCall } from './api.js';
import { isAccountName } from './accounts.js';
import { gmailAccountOf, gmailApprovalDetails, gmailToolDefinition, gmailToolId } from './gmail/tool.js';
import { createGmailTrigger, type GmailWatcherControl } from './gmail/trigger.js';
import { createGoogleManager, signInAgainText, type GoogleManager, type GoogleSecrets } from './manager.js';
import { GMAIL_MODIFY_SCOPE, GMAIL_READONLY_SCOPE } from './services.js';

export * from './accounts.js';
export * from './api.js';
export * from './manager.js';
export * from './services.js';
export * from './signin.js';
export { gmailAccountOf, gmailAction, gmailOperations, gmailToolId, GMAIL_CHANGE_OPERATIONS, GMAIL_READ_OPERATIONS } from './gmail/tool.js';
export { GMAIL_TRIGGER_ID, positionKey } from './gmail/trigger.js';
export { setUpPush } from './gmail/push.js';

/**
 * The Google accounts of the harness, with their services (§A.6). Gmail is the first service: a
 * tool per account and the trigger `trigger:gmail.received`. A later service adds its own folder
 * next to `gmail/`, and its tools and triggers here.
 */
export interface GoogleIntegration {
  manager: GoogleManager;
  /** The trigger definitions of every service. */
  triggers: GmailTriggerParts['definition'][];
  gmailWatchers: GmailWatcherControl;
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

type GmailTriggerParts = ReturnType<typeof createGmailTrigger>;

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
  const gmail = createGmailTrigger({ manager, ...(deps.now !== undefined ? { now: deps.now } : {}), ...(deps.log !== undefined ? { log: deps.log } : {}) });
  let clashes = new Map<string, string>();
  const gmailDeps = { manager, paths: deps.paths, ...(deps.redact !== undefined ? { redact: deps.redact } : {}) };

  /** Why no run may use the Gmail tool of an account now, or undefined. */
  function blockedText(name: string): string | undefined {
    const st = manager.state(name);
    if (st.state === 'ended') return signInAgainText(name);
    if (st.state === 'not_signed_in') return `The Google account ${name} is not signed in: its sign-in is missing from the Keychain. Sign in again on the page of the account, in Library, Integrations of the Settings page.`;
    const a = manager.get(name);
    const granted = a?.scopes ?? [];
    if (!granted.includes(GMAIL_READONLY_SCOPE) && !granted.includes(GMAIL_MODIFY_SCOPE)) {
      return `Google did not grant access to Gmail for the account ${name}. Sign in again on the page of the account and allow Gmail.`;
    }
    return undefined;
  }

  function toolDefinitions(takenIds: ReadonlySet<string>): { defs: ToolDefinition[]; clashes: Map<string, string> } {
    const defs: ToolDefinition[] = [];
    clashes = new Map();
    for (const s of manager.list()) {
      if (!s.ok) continue;
      const a = s.account;
      if ((a.services.gmail ?? 'off') === 'off' || a.signedInAt === null) continue;
      const id = gmailToolId(a.name);
      if (takenIds.has(id)) {
        clashes.set(id, `Another tool already has the id ${id}. Remove that tool, or connect the account under another name.`);
        continue;
      }
      defs.push(gmailToolDefinition(a, gmailDeps, blockedText(a.name)));
    }
    return { defs, clashes };
  }

  function toolProblem(toolId: string): string | undefined {
    const name = gmailAccountOf(toolId);
    if (name === undefined || !isAccountName(name)) return undefined;
    const clash = clashes.get(toolId);
    if (clash !== undefined) return clash;
    const s = manager.list().find((x) => x.name === name);
    if (s === undefined) return `no Google account named ${name} is connected here. Connect it in Library, Integrations of the Settings page, and the mission loads.`;
    if (!s.ok) return `the Google account ${name} is broken: ${s.problem}`;
    if ((s.account.services.gmail ?? 'off') === 'off') return `Gmail is off for the Google account ${name}. Choose a level for Gmail on the page of the account.`;
    if (s.account.signedInAt === null) return `the Google account ${name} is not signed in yet. Sign in on the page of the account, and the mission loads.`;
    return undefined;
  }

  async function approvalDetails(req: ApprovalRequest): Promise<string | undefined> {
    const m = /^action:gmail_([a-z][a-z0-9_]{0,29})\.([a-z_]+)$/.exec(req.action);
    if (m === null) return undefined;
    return gmailApprovalDetails(m[1] ?? '', m[2] ?? '', req.input, gmailDeps);
  }

  return { manager, triggers: [gmail.definition], gmailWatchers: gmail.control, toolDefinitions, toolProblem, approvalDetails };
}
