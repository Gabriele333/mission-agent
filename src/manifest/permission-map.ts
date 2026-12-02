import type { ToolOperation } from '../types.js';
import { actionLabel } from './access.js';

/**
 * Permission matrix map for known tools (chapter 5.2). Each operation of a known tool belongs to
 * one feature (row) and one level (column). Unmapped tools (own tools and MCP servers) place each
 * operation in its own row under Read or Write based on its effect.
 */

export type PermissionLevel = 'read' | 'write' | 'send' | 'delete';

export const PERMISSION_LEVELS: readonly PermissionLevel[] = ['read', 'write', 'send', 'delete'];

export const PERMISSION_LEVEL_LABELS: Record<PermissionLevel, string> = {
  read: 'Read',
  write: 'Write',
  send: 'Send',
  delete: 'Delete',
};

export const PERMISSION_LEVEL_INFO: Record<PermissionLevel, string> = {
  read: 'Reads data and changes nothing.',
  write: 'Creates or changes data.',
  send: 'It reaches other people: a mail, a share, a public post, an answer to an invitation.',
  delete: 'Deletes data or moves it to the trash.',
};

export type MappedProductId =
  | 'gmail'
  | 'calendar'
  | 'drive'
  | 'x_posts'
  | 'web_search'
  | 'web_fetch'
  | 'shell'
  | 'mission_registry'
  | 'mission_call'
  | 'harness';

export type ToolCategory = 'builtin' | 'own' | 'mcp' | 'integration';

export interface FeatureSpec {
  readonly feature: string;
  readonly cells: Partial<Record<PermissionLevel, readonly string[]>>;
}

export interface ProductMap {
  readonly product: string;
  /** 'short' matches actionLabel(action) (after last '.'); 'full' matches action without 'action:'. */
  readonly keyMode: 'short' | 'full';
  readonly rows: readonly FeatureSpec[];
}

export const PERMISSION_MAP: Record<MappedProductId, ProductMap> = {
  gmail: {
    product: 'Gmail',
    keyMode: 'short',
    rows: [
      { feature: 'Messages', cells: { read: ['search', 'read_message', 'read_thread'], write: ['untrash'], send: ['send'], delete: ['trash'] } },
      { feature: 'Drafts', cells: { write: ['create_draft'] } },
      { feature: 'Labels', cells: { read: ['list_labels'], write: ['modify_labels'] } },
      { feature: 'Attachments', cells: { read: ['save_attachment'] } },
    ],
  },
  calendar: {
    product: 'Google Calendar',
    keyMode: 'short',
    rows: [
      { feature: 'Calendars', cells: { read: ['list_calendars'] } },
      { feature: 'Events', cells: { read: ['list_events', 'get_event'], write: ['create_event', 'update_event'], delete: ['delete_event'] } },
      { feature: 'Free and busy times', cells: { read: ['free_busy'] } },
      { feature: 'Invitations', cells: { send: ['respond'] } },
    ],
  },
  drive: {
    product: 'Google Drive',
    keyMode: 'short',
    rows: [
      { feature: 'Folders', cells: { read: ['list_folders', 'list_folder'], write: ['create_folder'] } },
      { feature: 'Files', cells: { read: ['search', 'get_file', 'read_file', 'download'], write: ['create_file', 'update_file', 'rename', 'move', 'untrash'], delete: ['trash'] } },
      { feature: 'Sharing', cells: { send: ['share'] } },
    ],
  },
  x_posts: {
    product: 'X posts',
    keyMode: 'short',
    rows: [
      { feature: 'Posts', cells: { read: ['get_post', 'user_posts'], send: ['post', 'reply'], delete: ['delete_post'] } },
      { feature: 'Search', cells: { read: ['search'] } },
      { feature: 'Timeline and mentions', cells: { read: ['home_timeline', 'mentions'] } },
      { feature: 'Users', cells: { read: ['get_user'] } },
      { feature: 'Likes', cells: { write: ['like'], delete: ['unlike'] } },
      { feature: 'Reposts', cells: { send: ['repost'], delete: ['undo_repost'] } },
      { feature: 'Bookmarks', cells: { read: ['bookmarks'], write: ['bookmark'], delete: ['remove_bookmark'] } },
    ],
  },
  web_search: {
    product: 'Web search',
    keyMode: 'full',
    rows: [{ feature: 'Web pages', cells: { read: ['web.search'] } }],
  },
  web_fetch: {
    product: 'Web fetch',
    keyMode: 'full',
    rows: [{ feature: 'Web pages', cells: { read: ['web.fetch'] } }],
  },
  shell: {
    product: 'Shell',
    keyMode: 'full',
    rows: [{ feature: 'Commands', cells: { write: ['shell.run'] } }],
  },
  mission_registry: {
    product: 'Mission registry',
    keyMode: 'full',
    rows: [
      {
        feature: 'Missions',
        cells: {
          read: ['registry.list', 'registry.read', 'catalog.list', 'library.list', 'library.read'],
          write: ['registry.create', 'registry.edit', 'registry.freeze'],
          delete: ['registry.delete'],
        },
      },
    ],
  },
  mission_call: {
    product: 'Mission call',
    keyMode: 'full',
    rows: [{ feature: 'Hand over', cells: { read: ['mission.call'] } }],
  },
  harness: {
    product: 'Harness',
    keyMode: 'full',
    rows: [
      { feature: 'Messages', cells: { send: ['message.send'] } },
      { feature: 'Files', cells: { read: ['file.delete'] } },
    ],
  },
};

const BUILTIN_PRODUCTS: Readonly<Record<string, MappedProductId>> = {
  'tool:web_search': 'web_search',
  'tool:web_fetch': 'web_fetch',
  'tool:shell': 'shell',
  'tool:mission_registry': 'mission_registry',
  'tool:mission_call': 'mission_call',
};

/** Returns the mapped product key of a tool id, or undefined for own tools and MCP servers. */
export function productForTool(toolId: string | undefined, category?: ToolCategory): MappedProductId | undefined {
  if (toolId === undefined) return 'harness';
  if (category === 'own' || category === 'mcp') return undefined;
  const builtin = BUILTIN_PRODUCTS[toolId];
  if (builtin !== undefined) return builtin;
  if (category === 'builtin') return undefined;
  if (/^tool:gmail_[a-z][a-z0-9_]{0,29}$/.test(toolId)) return 'gmail';
  if (/^tool:calendar_[a-z][a-z0-9_]{0,29}$/.test(toolId)) return 'calendar';
  if (/^tool:drive_[a-z][a-z0-9_]{0,29}$/.test(toolId)) return 'drive';
  if (/^tool:x_posts_[a-z][a-z0-9_]{0,29}$/.test(toolId)) return 'x_posts';
  return undefined;
}

/** Product display name for any tool id. */
export function productTitleForTool(toolId: string, category?: ToolCategory): string {
  const mapped = productForTool(toolId, category);
  if (mapped !== undefined) return PERMISSION_MAP[mapped].product;
  if (toolId.startsWith('tool:mcp_')) return toolId.slice('tool:mcp_'.length);
  if (toolId.startsWith('tool:')) return toolId.slice('tool:'.length);
  return toolId;
}

/** Key used to match an action id against a ProductMap. */
export function operationMapKey(action: string, keyMode: 'short' | 'full'): string {
  if (keyMode === 'short') return actionLabel(action);
  return action.startsWith('action:') ? action.slice('action:'.length) : action;
}

/** Deduplicates operations by action id, preserving declaration order. */
function uniqueOps(ops: readonly ToolOperation[]): ToolOperation[] {
  const seen = new Set<string>();
  const out: ToolOperation[] = [];
  for (const op of ops) {
    if (seen.has(op.action)) continue;
    seen.add(op.action);
    out.push(op);
  }
  return out;
}

/**
 * Checks that every operation of a mapped product appears in exactly one cell, and that no key
 * appears twice in the map.
 */
export function checkProductMap(product: MappedProductId, ops: readonly ToolOperation[]): { missing: string[]; duplicates: string[]; extra: string[] } {
  const spec = PERMISSION_MAP[product];
  const counts = new Map<string, number>();
  for (const row of spec.rows) {
    for (const level of PERMISSION_LEVELS) {
      for (const key of row.cells[level] ?? []) {
        counts.set(key, (counts.get(key) ?? 0) + 1);
      }
    }
  }
  const unique = uniqueOps(ops);
  const actualKeys = new Set(unique.map((o) => operationMapKey(o.action, spec.keyMode)));
  const duplicates = [...counts.entries()].filter(([, n]) => n > 1).map(([k]) => k);
  const missing = [...actualKeys].filter((k) => !counts.has(k));
  const extra = [...counts.keys()].filter((k) => !actualKeys.has(k));
  return { missing, duplicates, extra };
}

/** Display label of an operation inside a cell. Uses domain.op when short names collide within the same tool. */
function cellLabelsFor(ops: readonly ToolOperation[]): Map<string, string> {
  const shortCounts = new Map<string, number>();
  for (const op of ops) {
    const short = actionLabel(op.action);
    shortCounts.set(short, (shortCounts.get(short) ?? 0) + 1);
  }
  const hasCollision = [...shortCounts.values()].some((n) => n > 1);
  const out = new Map<string, string>();
  for (const op of ops) {
    out.set(op.action, hasCollision ? operationMapKey(op.action, 'full') : actionLabel(op.action));
  }
  return out;
}

/** Effect-based fallback level for unmapped operations. */
export function fallbackLevel(effect: 'read' | 'change'): PermissionLevel {
  return effect === 'read' ? 'read' : 'write';
}

/** Permission level of one operation of a tool. */
export function levelOfOperation(toolId: string | undefined, op: ToolOperation, category?: ToolCategory): PermissionLevel {
  const product = productForTool(toolId, category);
  if (product !== undefined) {
    const spec = PERMISSION_MAP[product];
    const key = operationMapKey(op.action, spec.keyMode);
    for (const row of spec.rows) {
      for (const level of PERMISSION_LEVELS) {
        if ((row.cells[level] ?? []).includes(key)) return level;
      }
    }
  }
  return fallbackLevel(op.effect);
}

export interface MappedCellOperation {
  /** Full action id when available, or empty string when not in the catalog now. */
  action: string;
  /** Short name shown under the select. */
  label: string;
  effect: 'read' | 'change';
  available: boolean;
}

export interface MappedCell {
  available: boolean;
  operations: MappedCellOperation[];
}

export interface MappedRow {
  feature: string;
  cells: Partial<Record<PermissionLevel, MappedCell>>;
}

export interface ToolMatrix {
  product: string;
  levels: PermissionLevel[];
  rows: MappedRow[];
}

/**
 * Builds the feature-by-level matrix for a tool from its current catalog operations.
 * For mapped products, cells whose operations are absent from the catalog (such as Read-only
 * accounts) are kept with `available: false`. Any catalog operation missing from a product's map
 * falls back to its own row by effect so a new operation never vanishes from the page.
 */
export function buildToolMatrix(toolId: string, currentOps: readonly ToolOperation[], category?: ToolCategory): ToolMatrix {
  const unique = uniqueOps(currentOps);
  const labels = cellLabelsFor(unique);
  const product = productForTool(toolId, category);
  const rows: MappedRow[] = [];

  if (product !== undefined) {
    const spec = PERMISSION_MAP[product];
    const byKey = new Map(unique.map((op) => [operationMapKey(op.action, spec.keyMode), op] as const));
    const matched = new Set<string>();

    for (const rowSpec of spec.rows) {
      const cells: Partial<Record<PermissionLevel, MappedCell>> = {};
      for (const level of PERMISSION_LEVELS) {
        const keys = rowSpec.cells[level];
        if (keys === undefined || keys.length === 0) continue;
        const ops: MappedCellOperation[] = [];
        let anyAvailable = false;
        for (const key of keys) {
          const found = byKey.get(key);
          if (found !== undefined) {
            matched.add(key);
            anyAvailable = true;
            ops.push({
              action: found.action,
              label: labels.get(found.action) ?? actionLabel(found.action),
              effect: found.effect,
              available: true,
            });
          } else {
            ops.push({
              action: '',
              label: spec.keyMode === 'short' ? key : key,
              effect: level === 'read' ? 'read' : 'change',
              available: false,
            });
          }
        }
        cells[level] = { available: anyAvailable, operations: ops };
      }
      rows.push({ feature: rowSpec.feature, cells });
    }

    // Fallback for any operation not in the fixed map: it never vanishes from the page.
    for (const op of unique) {
      const key = operationMapKey(op.action, spec.keyMode);
      if (matched.has(key)) continue;
      const level = fallbackLevel(op.effect);
      const label = labels.get(op.action) ?? actionLabel(op.action);
      rows.push({
        feature: label,
        cells: {
          [level]: {
            available: true,
            operations: [{ action: op.action, label, effect: op.effect, available: true }],
          },
        },
      });
    }
  } else {
    // Own tools and MCP servers: one row per operation, by effect.
    for (const op of unique) {
      const level = fallbackLevel(op.effect);
      const label = labels.get(op.action) ?? actionLabel(op.action);
      rows.push({
        feature: label,
        cells: {
          [level]: {
            available: true,
            operations: [{ action: op.action, label, effect: op.effect, available: true }],
          },
        },
      });
    }
  }

  const levels = PERMISSION_LEVELS.filter((level) => rows.some((r) => r.cells[level] !== undefined));
  return {
    product: productTitleForTool(toolId, category),
    levels,
    rows,
  };
}
