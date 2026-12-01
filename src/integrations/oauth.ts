import { createHash, randomBytes } from 'node:crypto';

/**
 * The parts of a sign-in with OAuth 2.0 that every integration shares (§A.6, §A.7): PKCE with
 * S256, the random `state`, the return address at the root of the Settings server, and the list of
 * sign-ins that were started and wait for the browser to come back. Google and X both use them.
 * The user's own sign-in app is used. Nothing passes through the author of the program.
 */

/** How long a sign-in that the Settings page started may be finished. */
export const SIGN_IN_WINDOW_MS = 10 * 60_000;

export interface Pkce {
  verifier: string;
  challenge: string;
}

/** A verifier of 43 characters from 32 random bytes, and its S256 challenge (RFC 7636). */
export function createPkce(bytes: (n: number) => Buffer = randomBytes): Pkce {
  const verifier = bytes(32).toString('base64url');
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  return { verifier, challenge };
}

export function createState(bytes: (n: number) => Buffer = randomBytes): string {
  return bytes(24).toString('base64url');
}

/** The return address of the sign-in: the root of the Settings server on this computer. */
export function redirectUriFor(port: number): string {
  return `http://127.0.0.1:${port}/`;
}

/** One sign-in that was started, with what its integration needs to finish it. */
export interface PendingSignIn<T> {
  account: string;
  verifier: string;
  redirectUri: string;
  createdAt: number;
  data: T;
}

export type TakenSignIn<T> =
  | { kind: 'unknown' }
  | { kind: 'expired'; entry: PendingSignIn<T> }
  | { kind: 'ok'; entry: PendingSignIn<T> };

/**
 * The sign-ins that were started and not finished yet. Each `state` can be finished once. A new
 * sign-in of an account ends the older ones of that account, and a sign-in older than
 * SIGN_IN_WINDOW_MS cannot be finished. A state that was finished is remembered for the same time,
 * so the root of the Settings server can tell which integration a reused state belongs to.
 */
export interface PendingSignIns<T> {
  /** Starts a sign-in. Returns its state and its PKCE pair. */
  begin(account: string, redirectUri: string, data: T, now: number): { state: string; pkce: Pkce };
  /** Takes a started sign-in by its state. It cannot be taken again. */
  take(state: string, now: number): TakenSignIn<T>;
  /** Whether a state was started here, and is waiting or was finished within the window. */
  knows(state: string, now: number): boolean;
  /** Ends the started sign-ins of an account, such as when it is disconnected. */
  dropAccount(account: string): void;
  /** The verifiers that wait, by account, for the redactor. */
  verifiers(): { account: string; verifier: string }[];
}

export function createPendingSignIns<T>(bytes: (n: number) => Buffer = randomBytes): PendingSignIns<T> {
  const pending = new Map<string, PendingSignIn<T>>();
  const used = new Map<string, number>();

  function prune(now: number): void {
    for (const [k, p] of pending) if (now - p.createdAt > SIGN_IN_WINDOW_MS) pending.delete(k);
    for (const [k, at] of used) if (now - at > SIGN_IN_WINDOW_MS) used.delete(k);
  }

  return {
    begin(account, redirectUri, data, now) {
      // Old sign-ins of this account end: only the newest one can be finished.
      for (const [k, p] of pending) if (p.account === account || now - p.createdAt > SIGN_IN_WINDOW_MS) pending.delete(k);
      const pkce = createPkce(bytes);
      const state = createState(bytes);
      pending.set(state, { account, verifier: pkce.verifier, redirectUri, createdAt: now, data });
      return { state, pkce };
    },
    take(state, now) {
      const p = pending.get(state);
      if (p === undefined) return { kind: 'unknown' };
      // A started sign-in can be finished once, whatever happens next.
      pending.delete(state);
      used.set(state, now);
      if (now - p.createdAt > SIGN_IN_WINDOW_MS) return { kind: 'expired', entry: p };
      return { kind: 'ok', entry: p };
    },
    knows(state, now) {
      prune(now);
      return state !== '' && (pending.has(state) || used.has(state));
    },
    dropAccount(account) {
      for (const [k, p] of pending) if (p.account === account) pending.delete(k);
    },
    verifiers: () => [...pending.values()].map((p) => ({ account: p.account, verifier: p.verifier })),
  };
}
