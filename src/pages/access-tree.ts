import type { Harness } from '../harness/index.js';
import {
  buildToolMatrix,
  PERMISSION_LEVEL_INFO,
  PERMISSION_LEVEL_LABELS,
  type PermissionLevel,
} from '../manifest/permission-map.js';
import { convertLegacy, strictestGate, type AccessState } from '../manifest/access.js';
import {
  CALENDAR_CHANGED_TRIGGER_ID,
  CALENDAR_STARTING_TRIGGER_ID,
  DRIVE_CHANGED_TRIGGER_ID,
  GMAIL_TRIGGER_ID,
  levelOf,
  SERVICE_TOOLS,
  serviceToolOf,
  triggerAccountOf,
} from '../integrations/google/index.js';
import { X_MENTION_TRIGGER_ID, X_POST_TRIGGER_ID, X_POSTS_TOOL } from '../integrations/x/index.js';
import { connectionNameOf } from '../tools/mcp/index.js';
import { toolName } from '../tools/own/format.js';
import type { Manifest, TriggerSubscription } from '../types.js';
import { accessLocked, foldersFor, offeredTo, operationsFor, operationsOf, type AccessOperation, type FolderRow } from './tool-access.js';

export type AccessToolKind = 'builtin' | 'own' | 'mcp' | 'integration';

export interface AccessMatrixCell {
  available: boolean;
  state: AccessState | 'mixed';
  alwaysAsks: boolean;
  operations: { action: string; label: string; effect: 'read' | 'change'; available: boolean }[];
}

export interface BlockUnavailableNotice {
  text: string;
  linkText: string;
  link: string;
  missingLevels: PermissionLevel[];
}

export interface AccessMatrixRow {
  feature: string;
  cells: Partial<Record<PermissionLevel, AccessMatrixCell>>;
}

export interface AccessBlock {
  id: string;
  kind: AccessToolKind;
  product: string;
  iconKind: string;
  link: string | null;
  listed: boolean;
  locked: string | null;
  blocked: string | null;
  blockedShort: string | null;
  unavailableNotice: BlockUnavailableNotice | null;
  onCount: number;
  totalCount: number;
  levels: { id: PermissionLevel; label: string; info: string }[];
  rows: AccessMatrixRow[];
  operations: (AccessOperation & { denied: boolean })[];
  folders: FolderRow[] | null;
}

export interface AccountSubscriptionLine {
  trigger: string;
  text: string;
}

export interface AccessAccountGroup {
  key: string;
  integration: 'google' | 'x';
  name: string;
  label: string;
  link: string;
  onCount: number;
  totalCount: number;
  blocks: AccessBlock[];
  subscriptions: AccountSubscriptionLine[];
}

export interface AccessIntegrationGroup {
  key: 'google' | 'x';
  title: string;
  onCount: number;
  totalCount: number;
  accounts: AccessAccountGroup[];
}

export interface AccessTree {
  integrations: {
    onCount: number;
    totalCount: number;
    items: AccessIntegrationGroup[];
  };
  mcp: {
    onCount: number;
    totalCount: number;
    blocks: AccessBlock[];
  };
  own: {
    onCount: number;
    totalCount: number;
    blocks: AccessBlock[];
  };
  builtin: {
    onCount: number;
    totalCount: number;
    blocks: AccessBlock[];
  };
}

/** Short label for a blocked tool on a tree summary line. */
export function shortBlockedState(blocked: string | null): string | null {
  if (blocked === null || blocked === '') return null;
  if (/sign in again|sign-in .* ended|not signed in/i.test(blocked)) return 'Sign in again';
  if (/disabled/i.test(blocked)) return 'Disabled';
  if (/never read/i.test(blocked)) return 'Tools not read';
  return 'Blocked';
}

/** Plain-English text describing a trigger subscription of a Google or X account. */
export function subscriptionText(sub: TriggerSubscription, includeId: boolean): string {
  const suffix = includeId ? ` (${sub.use})` : '.';
  if (sub.use === GMAIL_TRIGGER_ID) return `Subscribes to new mail${suffix}`;
  if (sub.use === CALENDAR_CHANGED_TRIGGER_ID) return `Subscribes to calendar changes${suffix}`;
  if (sub.use === CALENDAR_STARTING_TRIGGER_ID) return `Subscribes to upcoming calendar events${suffix}`;
  if (sub.use === DRIVE_CHANGED_TRIGGER_ID) {
    const folder = typeof sub.folder === 'string' && sub.folder !== '' ? ` in ${sub.folder}` : '';
    return `Subscribes to changed files${folder}${suffix}`;
  }
  if (sub.use === X_MENTION_TRIGGER_ID) return `Subscribes to mentions${suffix}`;
  if (sub.use === X_POST_TRIGGER_ID) {
    const query = typeof sub.query === 'string' && sub.query.trim() !== '' ? ` matching "${sub.query.trim()}"` : '';
    return `Subscribes to posts${query}${suffix}`;
  }
  return `Subscribes to ${sub.use}${includeId ? '' : '.'}`;
}

/** Kind of a tool id in the Access tab. */
export function toolKindOf(h: Harness, id: string): AccessToolKind {
  if (h.builtinToolIds().includes(id)) return 'builtin';
  if (connectionNameOf(id) !== undefined) return 'mcp';
  if (serviceToolOf(id) !== undefined || X_POSTS_TOOL.accountOf(id) !== undefined) return 'integration';
  return 'own';
}

/** Library page link for a tool id. */
export function toolLinkOf(id: string, kind: AccessToolKind): string | null {
  if (kind === 'integration') {
    const xAccount = X_POSTS_TOOL.accountOf(id);
    if (xAccount !== undefined) return `/settings/library/integrations/x/${xAccount}`;
    const g = serviceToolOf(id);
    return g !== undefined ? `/settings/library/integrations/google/${g.account}` : null;
  }
  const name = kind === 'mcp' ? connectionNameOf(id) : toolName(id);
  if (name === undefined) return null;
  return kind === 'mcp' ? `/settings/library/mcp/${name}` : `/settings/library/tools/${name}`;
}

function joinLabels(labels: readonly string[]): string {
  if (labels.length === 0) return '';
  if (labels.length === 1) return labels[0] as string;
  return `${labels.slice(0, -1).join(', ')} and ${labels[labels.length - 1]}`;
}

function unavailableLevelsSentence(levels: readonly PermissionLevel[]): string {
  if (levels.length === 0) return '';
  const labels = levels.map((l) => PERMISSION_LEVEL_LABELS[l]);
  return `${joinLabels(labels)} ${labels.length === 1 ? 'is' : 'are'} not available.`;
}

function blockUnavailableNotice(h: Harness, toolId: string, missingLevels: readonly PermissionLevel[]): BlockUnavailableNotice | null {
  if (missingLevels.length === 0) return null;
  const levelsText = unavailableLevelsSentence(missingLevels);
  const g = serviceToolOf(toolId);
  if (g !== undefined) {
    const account = h.google.integration.manager.get(g.account);
    const levelLabel = levelOf(g.st.service, account?.services[g.st.service.id] ?? 'read').label;
    return {
      text: `The account gives ${g.st.service.title} at ${levelLabel}. ${levelsText}`,
      linkText: 'Raise the level on the page of the account.',
      link: `/settings/library/integrations/google/${g.account}`,
      missingLevels: [...missingLevels],
    };
  }
  const xAccount = X_POSTS_TOOL.accountOf(toolId);
  if (xAccount !== undefined) {
    const account = h.x.integration.manager.get(xAccount);
    const levelLabel = account?.level === 'off' ? 'Off' : 'Read only';
    return {
      text: `The account gives X posts at ${levelLabel}. ${levelsText}`,
      linkText: 'Raise the level on the page of the account.',
      link: `/settings/library/integrations/x/${xAccount}`,
      missingLevels: [...missingLevels],
    };
  }
  return {
    text: levelsText,
    linkText: '',
    link: '',
    missingLevels: [...missingLevels],
  };
}

function buildBlock(h: Harness, m: Manifest, converted: Manifest, id: string, kind: AccessToolKind): AccessBlock {
  const def = h.catalogs.tools.get(id);
  const ops = operationsFor(h, m, id, def?.operations ?? []).map((o) => ({
    ...o,
    denied: strictestGate(converted.gates, o.action)?.kind === 'gate:deny',
  }));
  const opByAction = new Map(ops.map((o) => [o.action, o] as const));
  const matrix = buildToolMatrix(id, def?.operations ?? [], kind);

  const rows: AccessMatrixRow[] = matrix.rows.map((r) => {
    const cells: Partial<Record<PermissionLevel, AccessMatrixCell>> = {};
    for (const level of matrix.levels) {
      const mapped = r.cells[level];
      if (mapped === undefined) continue;
      if (!mapped.available) {
        cells[level] = {
          available: false,
          state: 'off',
          alwaysAsks: false,
          operations: mapped.operations,
        };
        continue;
      }
      const availOps = mapped.operations.filter((o) => o.available);
      const states = new Set<AccessState>(availOps.map((o) => opByAction.get(o.action)?.state ?? 'off'));
      const state: AccessState | 'mixed' = states.size === 1 ? ([...states][0] as AccessState) : 'mixed';
      const alwaysAsks = availOps.length > 0 && availOps.every((o) => opByAction.get(o.action)?.alwaysAsks === true);
      cells[level] = {
        available: true,
        state,
        alwaysAsks,
        operations: mapped.operations,
      };
    }
    return { feature: r.feature, cells };
  });

  const missingLevels = matrix.levels.filter((lv) => rows.some((r) => r.cells[lv]?.available === false));
  const unavailableNotice = blockUnavailableNotice(h, id, missingLevels);

  const onCount = ops.filter((o) => o.state !== 'off').length;
  const blocked = def?.blocked ?? null;

  return {
    id,
    kind,
    product: matrix.product,
    iconKind: kind === 'mcp' ? 'mcp' : 'tool',
    link: toolLinkOf(id, kind),
    listed: m.tools.includes(id),
    locked: accessLocked(h, m, id),
    blocked,
    blockedShort: shortBlockedState(blocked),
    unavailableNotice,
    onCount,
    totalCount: ops.length,
    levels: matrix.levels.map((l) => ({ id: l, label: PERMISSION_LEVEL_LABELS[l], info: PERMISSION_LEVEL_INFO[l] })),
    rows,
    operations: ops,
    folders: foldersFor(h, m, id),
  };
}

function sumCounts(items: readonly { onCount: number; totalCount: number }[]): { onCount: number; totalCount: number } {
  let onCount = 0;
  let totalCount = 0;
  for (const it of items) {
    onCount += it.onCount;
    totalCount += it.totalCount;
  }
  return { onCount, totalCount };
}

function googleAccountLabel(h: Harness, name: string): string {
  const acct = h.google.integration.manager.get(name);
  return acct?.address ? `${name} (${acct.address})` : name;
}

function xAccountLabel(h: Harness, name: string): string {
  const acct = h.x.integration.manager.get(name);
  const handle = acct?.username ? acct.username.replace(/^@/, '') : '';
  return handle !== '' ? `${name} (@${handle})` : name;
}

function googleSubscriptions(m: Manifest, account: string): AccountSubscriptionLine[] {
  return m.triggers
    .filter((sub) => triggerAccountOf(sub) === account)
    .map((sub) => ({ trigger: sub.use, text: subscriptionText(sub, true) }));
}

function xSubscriptions(m: Manifest, account: string): AccountSubscriptionLine[] {
  return m.triggers
    .filter((sub) => X_POSTS_TOOL.triggerIds.includes(sub.use) && sub.account === account)
    .map((sub) => ({ trigger: sub.use, text: subscriptionText(sub, true) }));
}

/** Builds the hierarchical Access tab tree for one mission (chapter 5.2). */
export function buildAccessTree(h: Harness, m: Manifest): AccessTree {
  const tools = h.catalogs.tools;
  const converted = convertLegacy(m, operationsOf(h)).manifest;
  const offered = tools.toolIds().filter((id) => offeredTo(h, m, id));

  const googleAccounts = new Map<string, AccessBlock[]>();
  const xAccounts = new Map<string, AccessBlock[]>();
  const mcpBlocks: AccessBlock[] = [];
  const ownBlocks: AccessBlock[] = [];
  const builtinBlocks: AccessBlock[] = [];

  for (const id of offered) {
    const kind = toolKindOf(h, id);
    const block = buildBlock(h, m, converted, id, kind);
    if (kind === 'integration') {
      const g = serviceToolOf(id);
      if (g !== undefined) {
        const list = googleAccounts.get(g.account) ?? [];
        list.push(block);
        googleAccounts.set(g.account, list);
        continue;
      }
      const xAccount = X_POSTS_TOOL.accountOf(id);
      if (xAccount !== undefined) {
        const list = xAccounts.get(xAccount) ?? [];
        list.push(block);
        xAccounts.set(xAccount, list);
        continue;
      }
    }
    if (kind === 'mcp') mcpBlocks.push(block);
    else if (kind === 'own') ownBlocks.push(block);
    else builtinBlocks.push(block);
  }

  const byId = (a: AccessBlock, b: AccessBlock) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  const serviceIndex = (id: string) => {
    const g = serviceToolOf(id);
    return g === undefined ? 99 : SERVICE_TOOLS.findIndex((s) => s.service.id === g.st.service.id);
  };

  const integrationItems: AccessIntegrationGroup[] = [];

  if (googleAccounts.size > 0) {
    const accounts: AccessAccountGroup[] = [...googleAccounts.keys()]
      .sort()
      .map((name) => {
        const blocks = (googleAccounts.get(name) ?? []).sort((a, b) => serviceIndex(a.id) - serviceIndex(b.id) || byId(a, b));
        return {
          key: `google:${name}`,
          integration: 'google' as const,
          name,
          label: googleAccountLabel(h, name),
          link: `/settings/library/integrations/google/${name}`,
          ...sumCounts(blocks),
          blocks,
          subscriptions: googleSubscriptions(m, name),
        };
      });
    integrationItems.push({ key: 'google', title: 'Google', ...sumCounts(accounts), accounts });
  }

  if (xAccounts.size > 0) {
    const accounts: AccessAccountGroup[] = [...xAccounts.keys()]
      .sort()
      .map((name) => {
        const blocks = (xAccounts.get(name) ?? []).sort(byId);
        return {
          key: `x:${name}`,
          integration: 'x' as const,
          name,
          label: xAccountLabel(h, name),
          link: `/settings/library/integrations/x/${name}`,
          ...sumCounts(blocks),
          blocks,
          subscriptions: xSubscriptions(m, name),
        };
      });
    integrationItems.push({ key: 'x', title: 'X', ...sumCounts(accounts), accounts });
  }

  mcpBlocks.sort(byId);
  ownBlocks.sort(byId);
  builtinBlocks.sort(byId);

  return {
    integrations: { ...sumCounts(integrationItems), items: integrationItems },
    mcp: { ...sumCounts(mcpBlocks), blocks: mcpBlocks },
    own: { ...sumCounts(ownBlocks), blocks: ownBlocks },
    builtin: { ...sumCounts(builtinBlocks), blocks: builtinBlocks },
  };
}
