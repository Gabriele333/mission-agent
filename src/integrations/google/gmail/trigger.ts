import { MAIL_PLACE, type OwnWrites } from '../own-writes.js';
import { operationState } from '../../../manifest/access.js';
import type { Manifest, MissionId, Subscription, TriggerContext, TriggerDefinition, TriggerEvent, TriggerInstance } from '../../../types.js';
import { isAccountName } from '../accounts.js';
import { GMAIL_BASE, GoogleError, PUBSUB_BASE } from '../api.js';
import { NotSignedInError, SignInEndedError, type GoogleManager } from '../manager.js';
import { bareAddress } from './mime.js';
import { pushAddress, renewWatch, subscriptionPath, WATCH_RENEW_MS } from './push.js';
import { header, oneLine, type GmailMessage } from './text.js';
import { gmailAction, gmailToolId } from './tool.js';

/**
 * The trigger `trigger:gmail.received` (§B.2): new mail in one Google account. One watcher runs
 * per account that at least one active mission subscribes to. It asks Gmail for the changes since
 * the last point it saw (the history id, saved in the database), reads the headers of each new
 * mail, and gives one event to each mission whose filters match. On its first start it only takes
 * the current point: old mail is never delivered. With real-time push set up, Pub/Sub wakes it when
 * mail arrives, and the check at a fixed interval becomes a check every 10 minutes.
 */

export const GMAIL_TRIGGER_ID = 'trigger:gmail.received';
/** The most new mails that one check delivers. The others are dropped, and a notice says so. */
export const MAX_MAILS_PER_CHECK = 50;
/** The most pages of history that one check reads. */
const MAX_HISTORY_PAGES = 20;
/** The check while push works. */
export const PUSH_CHECK_SECONDS = 600;
/** The wait after a pull of Pub/Sub failed, before it is tried again. */
export const PUSH_RETRY_MS = 5 * 60_000;
/** How long one pull may wait for a message. */
const PULL_TIMEOUT_MS = 90_000;

const PARAM_KEYS = ['account', 'label', 'from', 'subject_contains'];
const DOMAIN_RE = /^@?[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/i;
const ADDRESS_RE = /^[^\s@<>]+@[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/i;

/** The key under which the point of an account is saved. */
export function positionKey(account: string): string {
  return `history:${account}`;
}

export interface GmailFilter {
  account: string;
  label: string;
  from: string[];
  subjectContains: string;
}

export function filterOf(params: Record<string, unknown>): GmailFilter {
  return {
    account: String(params.account ?? ''),
    label: typeof params.label === 'string' && params.label.trim() !== '' ? params.label.trim() : 'INBOX',
    from: Array.isArray(params.from) ? params.from.filter((x): x is string => typeof x === 'string').map((x) => x.trim().toLowerCase()) : [],
    subjectContains: typeof params.subject_contains === 'string' ? params.subject_contains.trim().toLowerCase() : '',
  };
}

/** Whether a sender matches one entry of `from`: the same address, or an address of that domain. */
export function senderMatches(sender: string, entries: readonly string[]): boolean {
  if (entries.length === 0) return true;
  const addr = bareAddress(sender);
  const domain = addr.split('@')[1] ?? '';
  return entries.some((e) => {
    if (e.includes('@') && !e.startsWith('@')) return addr === e;
    const d = e.replace(/^@/, '');
    return domain === d || domain.endsWith(`.${d}`);
  });
}

export function validateGmailParams(params: Record<string, unknown>, accountExists: (name: string) => boolean): string | null {
  const unknown = Object.keys(params).filter((k) => !PARAM_KEYS.includes(k));
  if (unknown.length > 0) return `has unknown parameters: ${unknown.join(', ')}. It takes account, label, from and subject_contains.`;
  const account = params.account;
  if (account === undefined) return 'needs "account", the name of a connected Google account.';
  if (!isAccountName(account)) return '"account" must be the name of a Google account: lowercase letters, digits and underscores.';
  if (!accountExists(account)) return `"account" is ${account}, but there is no Google account with that name. Connect it in Library, Integrations of the Settings page.`;
  if (params.label !== undefined && (typeof params.label !== 'string' || params.label.trim() === '' || params.label.length > 200)) {
    return '"label" must be the name or the id of a label, such as "INBOX" or "Invoices".';
  }
  if (params.from !== undefined) {
    if (!Array.isArray(params.from) || params.from.length === 0 || params.from.length > 50) return '"from" must be a list of 1 to 50 mail addresses or domains, such as ["anna@example.com", "example.org"].';
    for (const f of params.from) {
      if (typeof f !== 'string' || !(ADDRESS_RE.test(f.trim()) || DOMAIN_RE.test(f.trim()))) return `"from" holds ${JSON.stringify(f)}, which is not a mail address or a domain.`;
    }
  }
  if (params.subject_contains !== undefined && (typeof params.subject_contains !== 'string' || params.subject_contains.trim() === '' || params.subject_contains.length > 200)) {
    return '"subject_contains" must be a text of 1 to 200 characters.';
  }
  return null;
}

/** The subscription needs the account's Gmail tool, with read_message not off (§A.6). */
export function checkGmailManifest(params: Record<string, unknown>, manifest: Pick<Manifest, 'tools' | 'gates'>): string | null {
  const account = String(params.account ?? '');
  const toolId = gmailToolId(account);
  if (!manifest.tools.includes(toolId)) return `needs the tool ${toolId} in "tools": the mission reads the new mail with it.`;
  if (operationState(manifest, toolId, gmailAction(account, 'read_message')) === 'off') {
    return `needs ${gmailAction(account, 'read_message')} set to Ask or Allowed: the mission reads the new mail with it.`;
  }
  return null;
}

export interface GmailTriggerDeps {
  manager: GoogleManager;
  now?: () => Date;
  log?: (text: string) => void;
  /** The recent writes of the Gmail tools: a mail that a mission sent or drafted itself does not start that mission. */
  ownWrites?: OwnWrites;
  /** For tests: timers that a test controls. */
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (t: unknown) => void;
}

export interface GmailWatcherControl {
  /** Checks one account now, as the timer would. Resolves when the check is done. */
  tick(account: string): Promise<void>;
  /** Wakes the watcher of an account, such as after push was set up. Does nothing when no mission subscribes. */
  wake(account: string): void;
  /** The accounts that have a watcher now. */
  watching(): string[];
}

interface Watcher {
  account: string;
  subs: Subscription[];
  timer?: unknown;
  running?: Promise<void>;
  again: boolean;
  pull?: { abort: AbortController; done: Promise<void> };
  pullRetryAt: number;
  /** The last error text reported for this account, so the same error is not reported on every check. */
  lastError?: string;
}

const errorText = (err: unknown) => (err instanceof Error ? err.message : String(err));

/** The trigger definition. `control` reaches the live watchers, for the Settings page and the tests. */
export function createGmailTrigger(deps: GmailTriggerDeps): { definition: TriggerDefinition; control: GmailWatcherControl } {
  const now = deps.now ?? (() => new Date());
  const log = deps.log ?? (() => {});
  const setTimer = deps.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
  const clearTimer = deps.clearTimer ?? ((t) => clearTimeout(t as ReturnType<typeof setTimeout>));
  let live: { watchers: Map<string, Watcher>; check: (w: Watcher) => Promise<void>; schedule: (w: Watcher) => void } | null = null;

  function create(ctx: TriggerContext): TriggerInstance {
    const m = deps.manager;
    const watchers = new Map<string, Watcher>();
    let stopped = false;
    const pos = ctx.position;
    const notify = (text: string, missions: MissionId[]) => {
      try {
        ctx.notify?.(text, missions);
      } catch {
        // A notice is not essential.
      }
    };

    /** Push is set up, and the last pull or renewal did not fail. */
    const pushWorks = (name: string) => {
      const a = m.get(name);
      return a !== undefined && a.push.enabled && a.push.setUpAt !== null && a.push.error === null;
    };
    const pushSetUp = (name: string) => {
      const a = m.get(name);
      return a !== undefined && a.push.enabled && a.push.setUpAt !== null && a.endedAt === null;
    };

    function schedule(w: Watcher): void {
      if (w.timer !== undefined) clearTimer(w.timer);
      w.timer = undefined;
      if (stopped || !watchers.has(w.account)) return;
      const a = m.get(w.account);
      const seconds = pushWorks(w.account) ? PUSH_CHECK_SECONDS : (a?.checkSeconds ?? 60);
      w.timer = setTimer(() => {
        w.timer = undefined;
        void check(w).finally(() => schedule(w));
      }, seconds * 1000);
    }

    function reportError(w: Watcher, text: string): void {
      if (w.lastError === text) return;
      w.lastError = text;
      log(`The Gmail trigger of ${w.account}: ${text}`);
      m.update(w.account, (a) => ({ ...a, lastError: { at: now().toISOString(), text: `Checking for new mail failed: ${text}` } }));
    }

    function pushFailed(name: string, text: string): void {
      log(`Real-time push of ${name} failed: ${text}`);
      m.update(name, (a) => ({ ...a, push: { ...a.push, error: { at: now().toISOString(), text } } }));
    }

    /** Pulls the subscription while push is set up. Each message wakes the watcher. */
    function startPull(w: Watcher): void {
      if (w.pull !== undefined || stopped || !pushSetUp(w.account) || now().getTime() < w.pullRetryAt) return;
      const abort = new AbortController();
      const loop = async () => {
        while (!abort.signal.aborted && !stopped && watchers.has(w.account) && pushSetUp(w.account)) {
          const a = m.get(w.account);
          if (a === undefined) return;
          try {
            const r = (await m.request(w.account, { method: 'POST', url: `${PUBSUB_BASE}/${subscriptionPath(a)}:pull`, json: { maxMessages: 10 }, timeoutMs: PULL_TIMEOUT_MS, signal: abort.signal })) as {
              receivedMessages?: { ackId: string; message?: { data?: string } }[];
            };
            const got = r.receivedMessages ?? [];
            if (got.length > 0) {
              await m.request(w.account, { method: 'POST', url: `${PUBSUB_BASE}/${subscriptionPath(a)}:acknowledge`, json: { ackIds: got.map((x) => x.ackId) }, signal: abort.signal });
              const addresses = got.map((x) => pushAddress(x.message?.data)).filter((x) => x !== undefined);
              log(`Real-time push of ${w.account}: ${got.length} message(s)${addresses.length > 0 ? ` for ${addresses[0]}` : ''}.`);
              wake(w);
            }
            if (m.get(w.account)?.push.error !== null) {
              m.update(w.account, (x) => ({ ...x, push: { ...x.push, error: null } }));
              schedule(w);
            }
          } catch (err) {
            if (abort.signal.aborted || stopped) return;
            if (err instanceof SignInEndedError || err instanceof NotSignedInError) return;
            // Any failure: the watcher checks at its own interval again, and the pull waits before it tries again.
            pushFailed(w.account, `The pull of ${subscriptionPath(a)} failed: ${errorText(err)}`);
            w.pullRetryAt = now().getTime() + PUSH_RETRY_MS;
            schedule(w);
            return;
          }
        }
      };
      const done = loop().finally(() => {
        if (w.pull?.abort === abort) w.pull = undefined;
      });
      w.pull = { abort, done };
    }

    function stopPull(w: Watcher): void {
      w.pull?.abort.abort();
      w.pull = undefined;
    }

    function wake(w: Watcher): void {
      void check(w);
    }

    async function labelIdsFor(w: Watcher, filters: GmailFilter[]): Promise<Map<string, string | null>> {
      const out = new Map<string, string | null>();
      const wanted = [...new Set(filters.map((f) => f.label))];
      if (wanted.every((l) => /^[A-Z_]+$/.test(l))) {
        for (const l of wanted) out.set(l, l);
        return out;
      }
      const r = (await m.request(w.account, { method: 'GET', url: `${GMAIL_BASE}/labels` })) as { labels?: { id: string; name: string }[] };
      const all = r.labels ?? [];
      for (const l of wanted) out.set(l, (all.find((x) => x.id === l) ?? all.find((x) => x.name.toLowerCase() === l.toLowerCase()))?.id ?? null);
      return out;
    }

    async function takeCurrentPoint(w: Watcher): Promise<void> {
      const p = (await m.request(w.account, { method: 'GET', url: `${GMAIL_BASE}/profile` })) as { historyId?: string };
      if (typeof p.historyId === 'string' && p.historyId !== '') pos?.set(positionKey(w.account), p.historyId);
    }

    async function checkOnce(w: Watcher): Promise<void> {
      const a = m.get(w.account);
      // No request for an account that does not exist, is not signed in, or whose sign-in ended.
      if (a === undefined || a.signedInAt === null || a.endedAt !== null || (a.services.gmail ?? 'off') === 'off') return;
      if (pushSetUp(w.account)) {
        startPull(w);
        const watchedAt = a.push.watchedAt === null ? 0 : Date.parse(a.push.watchedAt);
        if (now().getTime() - watchedAt >= WATCH_RENEW_MS) {
          const r = await renewWatch(m, w.account, now);
          if (!r.ok) pushFailed(w.account, r.text);
        }
      }
      const missions = w.subs.map((s) => s.missionId);
      const start = pos?.get(positionKey(w.account));
      if (start === undefined) {
        // The first start: take the current point. Mail that came before is not delivered.
        await takeCurrentPoint(w);
        return;
      }
      const added: { id: string; labelIds?: string[] }[] = [];
      let newest = start;
      let pageToken: string | undefined;
      try {
        for (let page = 0; page < MAX_HISTORY_PAGES; page++) {
          const r = (await m.request(w.account, {
            method: 'GET',
            url: `${GMAIL_BASE}/history`,
            query: { startHistoryId: start, historyTypes: 'messageAdded', maxResults: 500, ...(pageToken !== undefined ? { pageToken } : {}) },
          })) as { history?: { id?: string; messagesAdded?: { message?: { id?: string; labelIds?: string[] } }[] }[]; historyId?: string; nextPageToken?: string };
          for (const h of r.history ?? []) {
            for (const x of h.messagesAdded ?? []) {
              const id = x.message?.id;
              if (id !== undefined && !added.some((y) => y.id === id)) added.push({ id, ...(x.message?.labelIds !== undefined ? { labelIds: x.message.labelIds } : {}) });
            }
            if (h.id !== undefined && /^\d+$/.test(h.id) && BigInt(h.id) > BigInt(newest)) newest = h.id;
          }
          if (typeof r.historyId === 'string' && /^\d+$/.test(r.historyId) && BigInt(r.historyId) > BigInt(newest)) newest = r.historyId;
          pageToken = r.nextPageToken;
          if (pageToken === undefined) break;
        }
      } catch (err) {
        if (err instanceof GoogleError && err.status === 404) {
          // Gmail keeps the history for a limited time. Start again from the current point.
          await takeCurrentPoint(w);
          notify(
            `The Gmail account ${w.account} could not give the changes since the last check: Gmail no longer has that point of its history. The agent starts again from now. Mail that arrived in between may have been missed.`,
            missions,
          );
          return;
        }
        throw err;
      }
      const filters = w.subs.map((s) => ({ missionId: s.missionId, f: filterOf(s.params) }));
      let todo = added;
      if (added.length > MAX_MAILS_PER_CHECK) {
        todo = added.slice(added.length - MAX_MAILS_PER_CHECK);
        notify(
          `The Gmail account ${w.account} received ${added.length} new mails since the last check. The agent delivered the newest ${MAX_MAILS_PER_CHECK} and skipped ${added.length - MAX_MAILS_PER_CHECK} older ones.`,
          missions,
        );
      }
      const labelIds = todo.length === 0 ? new Map<string, string | null>() : await labelIdsFor(w, filters.map((x) => x.f));
      for (const x of todo) {
        // A quick filter on the labels that history gave, before reading the mail.
        if (x.labelIds !== undefined && !filters.some(({ f }) => x.labelIds?.includes(labelIds.get(f.label) ?? '\u0000'))) continue;
        let msg: GmailMessage;
        try {
          msg = (await m.request(w.account, { method: 'GET', url: `${GMAIL_BASE}/messages/${encodeURIComponent(x.id)}`, query: { format: 'metadata', metadataHeaders: ['From', 'Subject', 'Date'] } })) as GmailMessage;
        } catch (err) {
          if (err instanceof GoogleError && err.status === 404) continue; // Deleted since.
          throw err;
        }
        const labels = msg.labelIds ?? x.labelIds ?? [];
        const sender = oneLine(header(msg, 'From'));
        const subject = oneLine(header(msg, 'Subject'));
        const date = oneLine(header(msg, 'Date'), 100);
        const snippet = oneLine(msg.snippet ?? '', 400);
        // The mission that sent or drafted this mail with its own Gmail tool does not get it back.
        const writers = deps.ownWrites?.writersOf(w.account, MAIL_PLACE, { id: msg.id }) ?? new Set<MissionId>();
        for (const { missionId, f } of filters) {
          if (writers.has(missionId)) continue;
          const id = labelIds.get(f.label);
          if (id === null || id === undefined || !labels.includes(id)) continue;
          if (!senderMatches(sender, f.from)) continue;
          if (f.subjectContains !== '' && !subject.toLowerCase().includes(f.subjectContains)) continue;
          const event: TriggerEvent = {
            triggerId: GMAIL_TRIGGER_ID,
            time: now().toISOString(),
            key: `gmail:${w.account}:${msg.id}`,
            summary: `New mail from ${sender || '(unknown sender)'}: ${subject || '(no subject)'}`,
            data: { account: w.account, message_id: msg.id, thread_id: msg.threadId ?? '', sender, subject, date, snippet },
            outside: 'a mail',
          };
          ctx.emit(missionId, event);
        }
      }
      pos?.set(positionKey(w.account), newest);
    }

    async function check(w: Watcher): Promise<void> {
      if (w.running !== undefined) {
        w.again = true;
        return w.running;
      }
      const run = (async () => {
        do {
          w.again = false;
          try {
            await checkOnce(w);
            if (w.lastError !== undefined) {
              w.lastError = undefined;
              if (m.get(w.account)?.lastError?.text.startsWith('Checking for new mail failed') === true) m.update(w.account, (a) => ({ ...a, lastError: null }));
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

    live = { watchers, check, schedule };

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
            stopPull(w);
            watchers.delete(name);
          }
        }
        for (const [name, list] of byAccount) {
          const old = watchers.get(name);
          if (old !== undefined) {
            old.subs = list;
            continue;
          }
          const w: Watcher = { account: name, subs: list, again: false, pullRetryAt: 0 };
          watchers.set(name, w);
          void check(w).finally(() => schedule(w));
        }
      },
      async stop(): Promise<void> {
        stopped = true;
        for (const w of watchers.values()) {
          if (w.timer !== undefined) clearTimer(w.timer);
          stopPull(w);
        }
        await Promise.allSettled([...watchers.values()].flatMap((w) => [w.running, w.pull?.done].filter((p) => p !== undefined)));
        watchers.clear();
        if (live?.watchers === watchers) live = null;
      },
    };
  }

  const definition: TriggerDefinition = {
    id: GMAIL_TRIGGER_ID,
    credentials: [],
    validateParams: (params) => validateGmailParams(params, (name) => deps.manager.list().some((s) => s.name === name)),
    checkManifest: checkGmailManifest,
    create,
  };

  const control: GmailWatcherControl = {
    async tick(account) {
      const w = live?.watchers.get(account);
      if (w !== undefined && live !== null) await live.check(w);
    },
    wake(account) {
      const w = live?.watchers.get(account);
      if (w === undefined || live === null) return;
      w.pullRetryAt = 0;
      const l = live;
      void l.check(w).finally(() => l.schedule(w));
    },
    watching: () => [...(live?.watchers.keys() ?? [])],
  };

  return { definition, control };
}
