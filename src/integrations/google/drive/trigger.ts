import { operationState } from '../../../manifest/access.js';
import type { ManifestAccess, MissionId, Subscription, ToolSettings, TriggerContext, TriggerDefinition, TriggerEvent, TriggerInstance } from '../../../types.js';
import { isAccountName } from '../accounts.js';
import { DRIVE_BASE, GoogleError, isPassing } from '../api.js';
import { oneLine } from '../gmail/text.js';
import { NotSignedInError, SignInEndedError, type GoogleManager } from '../manager.js';
import type { OwnWrites } from '../own-writes.js';
import { isFolderKey, settingsFolders, type MissionFolder } from './folders.js';
import { createLocator, type DriveFile, type FolderCache } from './locate.js';
import { personText, typeText } from './text.js';
import { driveAction, driveToolId, DRIVE_PLACE, limitsOf } from './tool.js';

/**
 * The trigger of Google Drive (§B.2, §A.6). `trigger:drive.changed` starts a run when a file inside
 * one folder of the account is added, changed, renamed, moved in, or put in the trash. It runs one
 * watcher for each account that at least one active mission subscribes to, and none for another
 * account. At the check interval of the account, the watcher asks Google for the changes since a
 * saved position (changes.list with a page token), keeps the files that are inside the folder of a
 * subscription, and gives one event for each. The first check takes the current position and gives
 * nothing old. A position that Google no longer accepts is replaced by the current one, with a
 * notice. A check that fails is tried again at the next interval.
 */

export const DRIVE_CHANGED_TRIGGER_ID = 'trigger:drive.changed';
/** The most events that one check gives for one account. The others are dropped, and a notice says so. */
export const MAX_DRIVE_EVENTS_PER_CHECK = 50;
/** The most pages of changes that one check reads. The rest waits for the next check. */
export const MAX_DRIVE_CHANGE_PAGES = 10;
const PAGE_SIZE = 1000;
const KEYS = ['account', 'folder', 'name_contains'];
const CHANGE_FIELDS =
  'nextPageToken,newStartPageToken,changes(fileId,removed,time,changeType,file(id,name,mimeType,parents,driveId,trashed,modifiedTime,version,lastModifyingUser(displayName,emailAddress)))';

/** The key under which the trigger saves the position of an account. */
export function drivePositionKey(account: string): string {
  return `changes:${account}`;
}

export function validateDriveParams(params: Record<string, unknown>, accountExists: (name: string) => boolean): string | null {
  const unknown = Object.keys(params).filter((k) => !KEYS.includes(k));
  if (unknown.length > 0) return `has unknown parameters: ${unknown.join(', ')}. It takes account, folder and name_contains.`;
  const account = params.account;
  if (account === undefined) return 'needs "account", the name of a connected Google account.';
  if (!isAccountName(account)) return '"account" must be the name of a Google account: lowercase letters, digits and underscores.';
  if (!accountExists(account)) return `"account" is ${account}, but there is no Google account with that name. Connect it in Library, Integrations of the Settings page.`;
  if (params.folder === undefined) return 'needs "folder", the key of a folder of the account, such as "invoices".';
  if (!isFolderKey(params.folder)) return '"folder" must be the key of a folder of the account: lowercase letters, digits and hyphens.';
  if (params.name_contains !== undefined && (typeof params.name_contains !== 'string' || params.name_contains.trim() === '' || params.name_contains.length > 200)) {
    return '"name_contains" must be a text of 1 to 200 characters.';
  }
  return null;
}

/** A subscription needs the account's Drive tool, with get_file not off, and the folder among the folders of that tool (§A.6). */
export function checkDriveManifest(params: Record<string, unknown>, manifest: ManifestAccess): string | null {
  const account = String(params.account ?? '');
  const folder = String(params.folder ?? '');
  const toolId = driveToolId(account);
  if (!manifest.tools.includes(toolId)) return `needs the tool ${toolId} in "tools": the mission reads the file with it.`;
  if (operationState(manifest, toolId, driveAction(account, 'get_file')) === 'off') return `needs ${driveAction(account, 'get_file')} set to Ask or Allowed: the mission reads the file with it.`;
  if (!settingsFolders(manifest.toolSettings?.[toolId]).has(folder)) return `needs the folder ${folder} among the folders of ${toolId}: the mission reads the file in that folder.`;
  return null;
}

export interface DriveTriggerDeps {
  manager: GoogleManager;
  cacheOf: (account: string) => FolderCache;
  /** The settings of the Drive tool of an account in the current manifest of a mission. */
  settingsOf: (missionId: MissionId, toolId: string) => ToolSettings | undefined;
  ownWrites?: OwnWrites;
  now?: () => Date;
  log?: (text: string) => void;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (t: unknown) => void;
}

export interface DriveWatcherControl {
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
  lastError?: string;
}

interface Change {
  fileId?: string;
  removed?: boolean;
  time?: string;
  changeType?: string;
  file?: DriveFile;
}

/** The errors that a check reports on the page of the account start with this text. */
export const DRIVE_CHECK_ERROR = 'Checking Google Drive failed';
const errorText = (err: unknown) => (err instanceof Error ? err.message : String(err));

export function createDriveTrigger(deps: DriveTriggerDeps): { definition: TriggerDefinition; control: DriveWatcherControl } {
  const m = deps.manager;
  const log = deps.log ?? (() => {});
  const now = deps.now ?? (() => new Date());
  const setTimer = deps.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
  const clearTimer = deps.clearTimer ?? ((t) => clearTimeout(t as ReturnType<typeof setTimeout>));
  const exists = (name: string) => m.list().some((s) => s.name === name);
  let live: { watchers: Map<string, Watcher>; check: (w: Watcher) => Promise<void> } | null = null;

  async function startToken(account: string): Promise<string> {
    const r = (await m.request(account, { method: 'GET', url: `${DRIVE_BASE}/changes/startPageToken`, query: { supportsAllDrives: true } })) as { startPageToken?: string };
    if (typeof r.startPageToken !== 'string' || r.startPageToken === '') throw new Error('Google gave no start position for the changes of the Drive.');
    return r.startPageToken;
  }

  async function checkOnce(w: Watcher, ctx: TriggerContext): Promise<void> {
    const key = drivePositionKey(w.account);
    const missions = [...new Set(w.subs.map((s) => s.missionId))];
    const saved = ctx.position?.get(key);
    if (saved === undefined) {
      // The first start: take the current position. Files that changed before are not given.
      ctx.position?.set(key, await startToken(w.account));
      return;
    }
    const changes = new Map<string, Change>();
    let token = saved;
    let next: string | undefined;
    try {
      for (let page = 0; page < MAX_DRIVE_CHANGE_PAGES; page++) {
        const r = (await m.request(w.account, {
          method: 'GET',
          url: `${DRIVE_BASE}/changes`,
          query: { pageToken: token, pageSize: PAGE_SIZE, includeItemsFromAllDrives: true, supportsAllDrives: true, spaces: 'drive', fields: CHANGE_FIELDS },
        })) as { changes?: Change[]; nextPageToken?: string; newStartPageToken?: string };
        for (const c of r.changes ?? []) {
          if (c.fileId === undefined) continue;
          changes.delete(c.fileId);
          changes.set(c.fileId, c);
        }
        if (r.newStartPageToken !== undefined) {
          next = r.newStartPageToken;
          break;
        }
        if (r.nextPageToken === undefined) break;
        // The position of the next page: a check that stops at the page limit goes on from here next time.
        token = r.nextPageToken;
        next = token;
      }
    } catch (err) {
      if (err instanceof GoogleError && !isPassing(err) && (err.status === 400 || err.status === 404 || err.status === 410)) {
        // Google no longer accepts the saved position. Start again from now.
        ctx.position?.set(key, await startToken(w.account));
        safeNotify(ctx, `The changes of Google Drive of the account ${w.account} since the last check could not be read: Google no longer accepts the saved position. The agent starts again from now. Files changed in between may have been missed.`, missions);
        return;
      }
      throw err;
    }

    const account = m.get(w.account);
    // The folders of the subscriptions, for one look-up of each changed file.
    const roots = new Map<string, MissionFolder>();
    for (const f of account?.driveFolders ?? []) {
      if (w.subs.some((s) => s.params.folder === f.key)) roots.set(f.id, { key: f.key, id: f.id, name: f.name, driveId: f.driveId, level: 'read', missionLevel: 'read' });
    }
    const locator = createLocator((req) => m.request(w.account, req), deps.cacheOf(w.account));
    const events: { missionId: MissionId; event: TriggerEvent }[] = [];
    for (const c of changes.values()) {
      const file = c.file;
      if (c.removed === true || file === undefined || (c.changeType !== undefined && c.changeType !== 'file')) continue;
      const inside = new Set((await locator.locateAll(file, [...roots.values()])).filter((l) => !l.isRoot).map((l) => l.folder.key));
      if (inside.size === 0) continue;
      // The mission that made this change with its own Drive tool does not get it back.
      const writers = deps.ownWrites?.writersOf(w.account, DRIVE_PLACE, { id: file.id, updated: file.version }) ?? new Set<MissionId>();
      for (const s of w.subs) {
        const folder = String(s.params.folder ?? '');
        if (!inside.has(folder) || writers.has(s.missionId)) continue;
        // The mission must still have this folder, at a level that is not off: its manifest and the account decide it now.
        if (!limitsOf(account, deps.settingsOf(s.missionId, driveToolId(w.account))).folders.some((f) => f.key === folder)) continue;
        const contains = typeof s.params.name_contains === 'string' ? s.params.name_contains.trim().toLowerCase() : '';
        if (contains !== '' && !(file.name ?? '').toLowerCase().includes(contains)) continue;
        const name = oneLine(file.name ?? '') || '(no name)';
        const changedAt = c.time ?? file.modifiedTime ?? now().toISOString();
        events.push({
          missionId: s.missionId,
          event: {
            triggerId: DRIVE_CHANGED_TRIGGER_ID,
            time: now().toISOString(),
            key: `drive:${w.account}:${file.id}:${changedAt}`,
            summary: `File changed in ${folder}: ${name}`,
            data: {
              account: w.account,
              folder,
              file_id: file.id,
              name,
              type: typeText(file.mimeType),
              changed_time: oneLine(changedAt, 40),
              changed_by: file.lastModifyingUser === undefined ? '' : personText(file.lastModifyingUser),
              in_trash: file.trashed === true,
            },
            outside: 'a file of Google Drive',
          },
        });
      }
    }
    let todo = events;
    if (events.length > MAX_DRIVE_EVENTS_PER_CHECK) {
      todo = events.slice(events.length - MAX_DRIVE_EVENTS_PER_CHECK);
      safeNotify(ctx, `Google Drive of the account ${w.account} had ${events.length} changed files for the subscribed missions since the last check. The agent gave the last ${MAX_DRIVE_EVENTS_PER_CHECK} and skipped ${events.length - MAX_DRIVE_EVENTS_PER_CHECK} others.`, missions);
    }
    for (const e of todo) ctx.emit(e.missionId, e.event);
    if (next !== undefined) ctx.position?.set(key, next);
  }

  function safeNotify(ctx: TriggerContext, text: string, missions: MissionId[]): void {
    try {
      ctx.notify?.(text, missions);
    } catch {
      // A notice is not essential.
    }
  }

  function create(ctx: TriggerContext): TriggerInstance {
    const watchers = new Map<string, Watcher>();
    let stopped = false;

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
      log(`The trigger ${DRIVE_CHANGED_TRIGGER_ID} of ${w.account}: ${text}`);
      m.update(w.account, (a) => ({ ...a, lastError: { at: now().toISOString(), text: `${DRIVE_CHECK_ERROR}: ${text}` } }));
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
          if (a === undefined || a.signedInAt === null || a.endedAt !== null || (a.services.drive ?? 'off') === 'off') return;
          try {
            await checkOnce(w, ctx);
            if (w.lastError !== undefined) {
              w.lastError = undefined;
              if (m.get(w.account)?.lastError?.text.startsWith(DRIVE_CHECK_ERROR) === true) m.update(w.account, (x) => ({ ...x, lastError: null }));
            }
          } catch (err) {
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
          const w: Watcher = { account: name, subs: list, again: false };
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

  const definition: TriggerDefinition = {
    id: DRIVE_CHANGED_TRIGGER_ID,
    credentials: [],
    validateParams: (p) => validateDriveParams(p, exists),
    checkManifest: checkDriveManifest,
    create,
  };
  const control: DriveWatcherControl = {
    async tick(account) {
      const w = live?.watchers.get(account);
      if (w !== undefined && live !== null) await live.check(w);
    },
    watching: () => [...(live?.watchers.keys() ?? [])],
  };
  return { definition, control };
}

