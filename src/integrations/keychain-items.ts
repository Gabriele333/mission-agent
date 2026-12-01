import type { Paths } from '../paths.js';
import { clientSecretId, readAccounts, refreshTokenId } from './google/accounts.js';
import { readXAccounts, xClientSecretId, xRefreshTokenId } from './x/accounts.js';

/**
 * The Keychain items of the connected accounts (§A.6, §A.7), for `mission-agent secret list` and
 * the Credentials card of the Settings page. The sign-in writes these items, so no field takes
 * them. Each account has its sign-in (the refresh token), which must be present, and a client
 * secret when its app has one. This file names the items and never reads a value.
 */

export interface KeychainItem {
  id: string;
  account: string;
  present: boolean;
}

export interface KeychainGroup {
  integration: 'google' | 'x';
  title: string;
  items: KeychainItem[];
}

export async function integrationKeychainItems(paths: Paths, has: (id: string) => Promise<boolean>): Promise<KeychainGroup[]> {
  const safeHas = (id: string) => has(id).catch(() => false);
  const sources: { integration: 'google' | 'x'; title: string; names: string[]; refresh: (n: string) => string; secret: (n: string) => string }[] = [
    { integration: 'google', title: 'Google accounts', names: readAccounts(paths).flatMap((a) => (a.ok ? [a.name] : [])), refresh: refreshTokenId, secret: clientSecretId },
    { integration: 'x', title: 'X accounts', names: readXAccounts(paths).flatMap((a) => (a.ok ? [a.name] : [])), refresh: xRefreshTokenId, secret: xClientSecretId },
  ];
  const out: KeychainGroup[] = [];
  for (const s of sources) {
    const items: KeychainItem[] = [];
    for (const name of s.names) {
      items.push({ id: s.refresh(name), account: name, present: await safeHas(s.refresh(name)) });
      if (await safeHas(s.secret(name))) items.push({ id: s.secret(name), account: name, present: true });
    }
    out.push({ integration: s.integration, title: s.title, items });
  }
  return out;
}
