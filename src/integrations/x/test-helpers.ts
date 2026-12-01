import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FakeX } from '../../../test/fixtures/x/fake-x.js';
import { pathsFor, type Paths } from '../../paths.js';
import { createMemorySecretStore } from '../../secrets/index.js';
import type { SecretStore } from '../../types.js';
import { redirectUriFor } from '../oauth.js';
import { createOwnWrites, type OwnWrites } from '../own-writes.js';
import { defaultSpending, writeXAccount, xClientSecretId, X_FORMAT, type XAccount } from './accounts.js';
import { createXCall, X_API_VARIABLE } from './api.js';
import { createXIntegration, type XIntegration } from './index.js';
import { xOperationsOf } from './tool.js';

/** A fake X, a root folder and the X integration, for the tests (§A.7). No test reaches the real service. */
export interface XRig {
  fake: FakeX;
  root: string;
  paths: Paths;
  store: SecretStore;
  usage: Map<string, string>;
  x: XIntegration;
  ownWrites: OwnWrites;
  notices: string[];
  logs: string[];
  changed: number;
  clock: { now: Date };
  ops(name: string): ReturnType<typeof xOperationsOf>;
  stop(): Promise<void>;
}

export function xAccountOf(name: string, extra: Partial<XAccount> = {}): XAccount {
  const at = '2026-11-30T09:00:00.000Z';
  return {
    x_format: X_FORMAT,
    name,
    clientId: 'public-client',
    userId: null,
    username: null,
    level: 'write',
    scopes: null,
    signedInAt: null,
    endedAt: null,
    lastError: null,
    longPosts: false,
    ownsApp: true,
    spending: defaultSpending(),
    checkMinutes: 15,
    createdAt: at,
    changedAt: at,
    ...extra,
  };
}

export async function xRig(options: { username?: string } = {}): Promise<XRig> {
  const fake = new FakeX(options.username !== undefined ? { username: options.username } : {});
  const base = await fake.start();
  process.env[X_API_VARIABLE] = base;
  const root = mkdtempSync(join(tmpdir(), 'mission-agent-x-'));
  const paths = pathsFor(root);
  const store = createMemorySecretStore({});
  const clock = { now: new Date('2026-11-30T10:00:00.000Z') };
  const usage = new Map<string, string>();
  const rig = { fake, root, paths, store, usage, notices: [] as string[], logs: [] as string[], changed: 0, clock } as XRig;
  rig.x = createXIntegration({
    paths,
    secrets: store,
    usage: { get: (k) => usage.get(k), set: (k, v) => void usage.set(k, v) },
    call: createXCall(),
    now: () => clock.now,
    log: (t) => rig.logs.push(t),
    notifyUser: (t) => rig.notices.push(t),
    changed: async () => {
      rig.changed++;
    },
  });
  rig.ownWrites = createOwnWrites(() => clock.now.getTime());
  rig.ops = (name) => xOperationsOf(name, { manager: rig.x.manager, spending: rig.x.spending, ownWrites: rig.ownWrites, now: () => clock.now });
  rig.stop = async () => {
    await fake.stop();
    rmSync(root, { recursive: true, force: true });
  };
  return rig;
}

/** Writes an account and signs it in through the fake sign-in page. Returns the result of the sign-in. */
export async function xSignIn(rig: XRig, name: string, extra: Partial<XAccount> = {}, secret?: string) {
  writeXAccount(rig.paths, xAccountOf(name, extra));
  if (secret !== undefined) await rig.store.set(xClientSecretId(name), secret);
  await rig.x.manager.reload();
  const begun = rig.x.manager.beginSignIn(name, redirectUriFor(43111));
  const back = new URL(await rig.fake.approve(begun.url));
  return rig.x.manager.finishSignIn(back.searchParams);
}
