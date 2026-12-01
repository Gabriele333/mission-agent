import type { Paths } from '../../paths.js';
import type { ApprovalRequest, ToolDefinition, TriggerDefinition } from '../../types.js';
import { createOwnWrites } from '../own-writes.js';
import { isXAccountName } from './accounts.js';
import { createXCall, type XCall } from './api.js';
import { createXManager, xSignInAgainText, type XManager, type XSecrets } from './manager.js';
import { createSpending, type Spending, type UsageStorage } from './spending.js';
import { xApprovalDetails, xPostsAccountOf, xPostsAction, xPostsActionOf, xPostsOperations, xPostsToolDefinition, xPostsToolId, X_CHANGE_OPERATIONS } from './tool.js';
import { createXTriggers, X_TRIGGER_IDS, type XWatcherControl } from './trigger.js';

export * from './accounts.js';
export * from './api.js';
export * from './manager.js';
export * from './spending.js';
export { hasLink, postLength, postTextProblem, xBlock, MAX_POST_CHARS } from './text.js';
export { xApprovalDetails, xErrorText, xOperationsOf, xPostsAccountOf, xPostsAction, xPostsActionOf, xPostsOperations, xPostsToolId, X_CHANGE_OPERATIONS, X_READ_OPERATIONS } from './tool.js';
export { checkXManifest, validateXParams, xPositionKey, xTriggerAccountOf, MAX_POSTS_PER_CHECK, MAX_QUERY_CHARS, X_MENTION_TRIGGER_ID, X_POST_TRIGGER_ID, X_TRIGGER_IDS } from './trigger.js';

/**
 * The tool of an X account, described the same way as the tool of a service of a Google account,
 * so that the pages, the import of a shared mission and the disconnect treat it the same way.
 */
export const X_POSTS_TOOL = {
  service: { id: 'x_posts', title: 'X posts' },
  toolId: xPostsToolId,
  accountOf: xPostsAccountOf,
  action: xPostsAction,
  actionOf: xPostsActionOf,
  operations: xPostsOperations,
  changeOperations: X_CHANGE_OPERATIONS as readonly string[],
  triggerIds: X_TRIGGER_IDS as readonly string[],
  readOperation: 'get_post',
  triggerWords: 'posts',
} as const;

/**
 * The X (Twitter) accounts of the harness (§A.7). Each signed-in account with a level other than
 * Off gives one tool, `tool:x_posts_<account>`. The triggers `trigger:x.mention` and
 * `trigger:x.post` start runs for new posts. Every call that costs at X goes through the spending
 * counter of the account.
 */
export interface XIntegration {
  manager: XManager;
  spending: Spending;
  triggers: TriggerDefinition[];
  watchers: { mention: XWatcherControl; post: XWatcherControl };
  toolDefinitions(takenIds: ReadonlySet<string>): { defs: ToolDefinition[]; clashes: Map<string, string> };
  toolProblem(toolId: string): string | undefined;
  approvalDetails(req: ApprovalRequest): Promise<string | undefined>;
}

export interface XIntegrationDeps {
  paths: Paths;
  secrets: XSecrets;
  /** Where the counts of the spending counter are kept: the `state` table of the database. */
  usage: UsageStorage;
  call?: XCall;
  now?: () => Date;
  log?: (text: string) => void;
  notifyUser?: (text: string) => void;
  changed?: () => Promise<void>;
  redact?: (text: string) => string;
}

export function createXIntegration(deps: XIntegrationDeps): XIntegration {
  const call = deps.call ?? createXCall(deps.redact !== undefined ? { redact: deps.redact } : {});
  const optional = {
    ...(deps.now !== undefined ? { now: deps.now } : {}),
    ...(deps.log !== undefined ? { log: deps.log } : {}),
  };
  const spending = createSpending({ storage: deps.usage, ...(deps.now !== undefined ? { now: deps.now } : {}), ...(deps.notifyUser !== undefined ? { notifyUser: deps.notifyUser } : {}) });
  const manager = createXManager({
    paths: deps.paths,
    call,
    secrets: deps.secrets,
    spending,
    ...optional,
    ...(deps.notifyUser !== undefined ? { notifyUser: deps.notifyUser } : {}),
    ...(deps.changed !== undefined ? { changed: deps.changed } : {}),
  });
  const ownWrites = createOwnWrites(() => (deps.now ?? (() => new Date()))().getTime());
  const toolDeps = { manager, spending, ownWrites, ...(deps.redact !== undefined ? { redact: deps.redact } : {}), ...(deps.now !== undefined ? { now: deps.now } : {}) };
  const triggers = createXTriggers({ manager, spending, ownWrites, ...optional });
  let clashes = new Map<string, string>();

  function blockedText(name: string): string | undefined {
    const st = manager.state(name);
    if (st.state === 'ended') return xSignInAgainText(name);
    if (st.state === 'not_signed_in') return `The X account ${name} is not signed in: its sign-in is missing from the Keychain. Sign in again on the page of the account, in Library, Integrations of the Settings page.`;
    const a = manager.get(name);
    if (a !== undefined && !(a.scopes ?? []).includes('tweet.read')) return `X did not grant tweet.read for the account ${name}. Sign in again on the page of the account and allow it.`;
    return undefined;
  }

  function toolDefinitions(takenIds: ReadonlySet<string>): { defs: ToolDefinition[]; clashes: Map<string, string> } {
    const defs: ToolDefinition[] = [];
    clashes = new Map();
    for (const s of manager.list()) {
      if (!s.ok) continue;
      const a = s.account;
      if (a.signedInAt === null || a.level === 'off') continue;
      const id = xPostsToolId(a.name);
      if (takenIds.has(id)) {
        clashes.set(id, `Another tool already has the id ${id}. Remove that tool, or connect the account under another name.`);
        continue;
      }
      defs.push(xPostsToolDefinition(a, toolDeps, blockedText(a.name)));
    }
    return { defs, clashes };
  }

  function toolProblem(toolId: string): string | undefined {
    const name = xPostsAccountOf(toolId);
    if (name === undefined || !isXAccountName(name)) return undefined;
    const clash = clashes.get(toolId);
    if (clash !== undefined) return clash;
    const s = manager.list().find((x) => x.name === name);
    if (s === undefined) return `no X account named ${name} is connected here. Connect it in Library, Integrations of the Settings page, and the mission loads.`;
    if (!s.ok) return `the X account ${name} is broken: ${s.problem}`;
    if (s.account.level === 'off') return `the level of the X account ${name} is Off. Choose a level on the page of the account.`;
    if (s.account.signedInAt === null) return `the X account ${name} is not signed in yet. Sign in on the page of the account, and the mission loads.`;
    return undefined;
  }

  async function approvalDetails(req: ApprovalRequest): Promise<string | undefined> {
    const found = xPostsActionOf(req.action);
    if (found === undefined) return undefined;
    return xApprovalDetails(found.account, found.op, req.input, toolDeps, req.missionId);
  }

  return {
    manager,
    spending,
    triggers: triggers.definitions,
    watchers: { mention: triggers.mention, post: triggers.post },
    toolDefinitions,
    toolProblem,
    approvalDetails,
  };
}
