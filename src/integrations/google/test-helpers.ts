import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FakeGoogle } from '../../../test/fixtures/google/fake-google.js';
import { pathsFor, type Paths } from '../../paths.js';
import { createMemorySecretStore } from '../../secrets/index.js';
import type { SecretStore } from '../../types.js';
import { emptyPush, GOOGLE_FORMAT, writeAccount, type GoogleAccount } from './accounts.js';
import { createGoogleCall, GOOGLE_API_VARIABLE } from './api.js';
import { createGoogleManager, type GoogleManager } from './manager.js';
import { redirectUriFor } from './signin.js';

/** A fake Google, a root folder and a manager, for the tests of the Google integration. No test reaches the real service. */
export interface GoogleRig {
  fake: FakeGoogle;
  root: string;
  paths: Paths;
  store: SecretStore;
  manager: GoogleManager;
  notices: string[];
  logs: string[];
  changed: number;
  clock: { now: Date };
  stop(): Promise<void>;
}

export function accountOf(name: string, services: Record<string, string>, extra: Partial<GoogleAccount> = {}): GoogleAccount {
  const at = '2026-11-30T09:00:00.000Z';
  return {
    google_format: GOOGLE_FORMAT,
    name,
    clientId: 'client-123.apps.googleusercontent.com',
    address: null,
    services,
    scopes: null,
    signedInAt: null,
    endedAt: null,
    lastError: null,
    checkSeconds: 60,
    push: emptyPush(),
    createdAt: at,
    changedAt: at,
    ...extra,
  };
}

export async function googleRig(options: { grant?: (asked: string[]) => string[] } = {}): Promise<GoogleRig> {
  const fake = new FakeGoogle(options.grant !== undefined ? { grant: options.grant } : {});
  const base = await fake.start();
  process.env[GOOGLE_API_VARIABLE] = base;
  const root = mkdtempSync(join(tmpdir(), 'mission-agent-google-'));
  const paths = pathsFor(root);
  const store = createMemorySecretStore({});
  const clock = { now: new Date() };
  const rig = {
    fake,
    root,
    paths,
    store,
    notices: [] as string[],
    logs: [] as string[],
    changed: 0,
    clock,
  } as GoogleRig;
  rig.manager = createGoogleManager({
    paths,
    call: createGoogleCall(),
    secrets: store,
    now: () => clock.now,
    log: (t) => rig.logs.push(t),
    notifyUser: (t) => rig.notices.push(t),
    changed: async () => {
      rig.changed++;
    },
  });
  rig.stop = async () => {
    await fake.stop();
    rmSync(root, { recursive: true, force: true });
  };
  return rig;
}

/** Writes an account and signs it in through the fake sign-in page. Returns the result of the sign-in. */
export async function signIn(rig: GoogleRig, name: string, services: Record<string, string>, extra: Partial<GoogleAccount> = {}) {
  writeAccount(rig.paths, accountOf(name, services, extra));
  await rig.manager.reload();
  const begun = rig.manager.beginSignIn(name, redirectUriFor(43111));
  const back = new URL(await rig.fake.approve(begun.url));
  return rig.manager.finishSignIn(back.searchParams);
}
