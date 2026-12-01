import type { GoogleAccount, PushStep } from '../accounts.js';
import { GMAIL_BASE, GoogleError, PUBSUB_BASE } from '../api.js';
import type { GoogleManager } from '../manager.js';

/**
 * Real-time push of new mail (§A.6), an option that must fail safely. Gmail publishes a short
 * message to a Pub/Sub topic of the user's own Google Cloud project when the mailbox changes. The
 * harness pulls the subscription of that topic with the account's own token, and wakes the mail
 * watcher at once. The author of the program has not confirmed that Pub/Sub accepts the token of a
 * signed-in user with the pubsub scope, so every failure is shown on the page, and the watcher
 * then checks for new mail at its interval as before.
 */

/** The account of Google that publishes the changes of Gmail to a topic. */
export const GMAIL_PUSH_ACCOUNT = 'gmail-api-push@system.gserviceaccount.com';
export const PUBLISHER_ROLE = 'roles/pubsub.publisher';
/** Google asks for `watch` at least every 7 days, and advises once a day. */
export const WATCH_RENEW_MS = 24 * 60 * 60_000;

export function topicPath(a: Pick<GoogleAccount, 'push'>): string {
  return `projects/${a.push.project}/topics/${a.push.topic}`;
}

export function subscriptionPath(a: Pick<GoogleAccount, 'push'>): string {
  return `projects/${a.push.project}/subscriptions/${a.push.subscription}`;
}

const errorText = (err: unknown) => (err instanceof Error ? err.message : String(err));

/** Calls `watch` for the INBOX of the account, and stores when it worked and when it ends. */
export async function renewWatch(manager: GoogleManager, name: string, now: () => Date): Promise<PushStep> {
  const a = manager.get(name);
  if (a === undefined) return { step: 'watch', ok: false, text: 'The account does not exist.' };
  try {
    const r = (await manager.request(name, { method: 'POST', url: `${GMAIL_BASE}/watch`, json: { topicName: topicPath(a), labelIds: ['INBOX'], labelFilterBehavior: 'INCLUDE' } })) as { historyId?: string; expiration?: string };
    const exp = r.expiration !== undefined && Number.isFinite(Number(r.expiration)) ? new Date(Number(r.expiration)).toISOString() : null;
    manager.update(name, (x) => ({ ...x, push: { ...x.push, watchedAt: now().toISOString(), watchExpiration: exp } }));
    return { step: 'watch', ok: true, text: `Gmail publishes the changes of the inbox to ${topicPath(a)}${exp !== null ? ` until ${exp}` : ''}. The agent renews this once a day.` };
  } catch (err) {
    return { step: 'watch', ok: false, text: `Gmail refused watch: ${errorText(err)}` };
  }
}

/**
 * The button "Set up push": creates the topic, gives Gmail the right to publish to it, creates the
 * subscription, and calls watch. A topic or a subscription that exists already is used. With
 * names that the user made by hand, it only calls watch. It stops at the first step that fails, and
 * stores every step with its result.
 */
export async function setUpPush(manager: GoogleManager, name: string, now: () => Date): Promise<{ ok: boolean; steps: PushStep[] }> {
  const a = manager.get(name);
  if (a === undefined) return { ok: false, steps: [{ step: 'account', ok: false, text: 'The account does not exist.' }] };
  const steps: PushStep[] = [];
  const say = (step: string, ok: boolean, text: string) => {
    steps.push({ step, ok, text });
    return ok;
  };
  const exists = (err: unknown) => err instanceof GoogleError && (err.status === 409 || err.reason === 'ALREADY_EXISTS');
  const run = async (): Promise<boolean> => {
    if (!a.push.enabled) return say('settings', false, 'Real-time push is off for this account. Turn it on in Edit first.');
    if (!(a.scopes ?? []).some((s) => s.endsWith('/auth/pubsub'))) return say('scope', false, 'Google did not grant the Pub/Sub scope at the last sign-in. Sign in again with push on.');
    if (!a.push.byHand) {
      try {
        await manager.request(name, { method: 'PUT', url: `${PUBSUB_BASE}/${topicPath(a)}`, json: {} });
        say('topic', true, `Created the topic ${topicPath(a)}.`);
      } catch (err) {
        if (!exists(err)) return say('topic', false, `The topic could not be created: ${errorText(err)}`);
        say('topic', true, `The topic ${topicPath(a)} exists already. It is used.`);
      }
      try {
        const policy = (await manager.request(name, { method: 'GET', url: `${PUBSUB_BASE}/${topicPath(a)}:getIamPolicy` })) as { bindings?: { role: string; members?: string[] }[]; etag?: string; version?: number };
        const member = `serviceAccount:${GMAIL_PUSH_ACCOUNT}`;
        const bindings = (policy.bindings ?? []).map((b) => ({ ...b, members: [...(b.members ?? [])] }));
        const has = bindings.some((b) => b.role === PUBLISHER_ROLE && b.members.includes(member));
        if (has) say('grant', true, `${GMAIL_PUSH_ACCOUNT} may publish to the topic already.`);
        else {
          const binding = bindings.find((b) => b.role === PUBLISHER_ROLE);
          if (binding !== undefined) binding.members.push(member);
          else bindings.push({ role: PUBLISHER_ROLE, members: [member] });
          await manager.request(name, { method: 'POST', url: `${PUBSUB_BASE}/${topicPath(a)}:setIamPolicy`, json: { policy: { ...policy, bindings } } });
          say('grant', true, `Gave ${GMAIL_PUSH_ACCOUNT} the role ${PUBLISHER_ROLE} on the topic.`);
        }
      } catch (err) {
        return say('grant', false, `The right to publish could not be given to ${GMAIL_PUSH_ACCOUNT}: ${errorText(err)}`);
      }
      try {
        await manager.request(name, { method: 'PUT', url: `${PUBSUB_BASE}/${subscriptionPath(a)}`, json: { topic: topicPath(a), ackDeadlineSeconds: 60 } });
        say('subscription', true, `Created the subscription ${subscriptionPath(a)}.`);
      } catch (err) {
        if (!exists(err)) return say('subscription', false, `The subscription could not be created: ${errorText(err)}`);
        say('subscription', true, `The subscription ${subscriptionPath(a)} exists already. It is used.`);
      }
    } else {
      say('names', true, `Uses the topic ${topicPath(a)} and the subscription ${subscriptionPath(a)} that you made.`);
    }
    const w = await renewWatch(manager, name, now);
    steps.push(w);
    return w.ok;
  };
  const ok = await run();
  const failed = steps.find((s) => !s.ok);
  manager.update(name, (x) => ({
    ...x,
    push: {
      ...x.push,
      steps,
      setUpAt: ok ? now().toISOString() : x.push.setUpAt,
      error: failed === undefined ? null : { at: now().toISOString(), text: failed.text },
    },
  }));
  return { ok, steps };
}

/** The mail address in the data of a push message, or undefined. The data is base64 of a small JSON object. */
export function pushAddress(data: string | undefined): string | undefined {
  if (data === undefined || data === '') return undefined;
  try {
    const v = JSON.parse(Buffer.from(data, 'base64').toString('utf8')) as { emailAddress?: unknown };
    return typeof v.emailAddress === 'string' ? v.emailAddress : undefined;
  } catch {
    return undefined;
  }
}
