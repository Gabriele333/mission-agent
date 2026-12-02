import { describe, expect, it } from 'vitest';
import { defaultConfig } from '../config/index.js';
import { calendarAction, calendarOperations } from '../integrations/google/calendar/tool.js';
import { driveAction, driveOperations } from '../integrations/google/drive/tool.js';
import { gmailAction, gmailOperations } from '../integrations/google/gmail/tool.js';
import { xPostsAction, xPostsOperations } from '../integrations/x/tool.js';
import { pathsFor } from '../paths.js';
import { builtinTools } from '../tools/builtin.js';
import { createToolCatalog } from '../tools/catalog.js';
import {
  buildToolMatrix,
  checkProductMap,
  levelOfOperation,
  PERMISSION_LEVELS,
  productForTool,
  type MappedProductId,
} from './permission-map.js';

function builtInDefs() {
  const paths = pathsFor('/tmp/perm-map-test');
  let catalog = createToolCatalog([]);
  const defs = builtinTools({
    paths,
    config: () => defaultConfig('Test'),
    catalog: () => catalog,
    triggers: () => [],
  });
  catalog = createToolCatalog(defs);
  return defs;
}

describe('permission-map', () => {
  it('maps every operation of Gmail, Google Calendar, Google Drive and X posts to exactly one cell', () => {
    const cases: [MappedProductId, { action: string; effect: 'read' | 'change' }[]][] = [
      ['gmail', gmailOperations('write').map((o) => ({ action: gmailAction('work', o.name), effect: o.effect }))],
      ['calendar', calendarOperations('write').map((o) => ({ action: calendarAction('work', o.name), effect: o.effect }))],
      ['drive', driveOperations('write').map((o) => ({ action: driveAction('work', o.name), effect: o.effect }))],
      ['x_posts', xPostsOperations('write').map((o) => ({ action: xPostsAction('news', o.name), effect: o.effect }))],
    ];
    for (const [product, ops] of cases) {
      expect(checkProductMap(product, ops), product).toEqual({ missing: [], duplicates: [], extra: [] });
    }
  });

  it('maps every operation of every built-in tool to exactly one cell', () => {
    const defs = builtInDefs();
    expect(defs.length).toBeGreaterThanOrEqual(6);
    for (const def of defs) {
      const product = productForTool(def.id, 'builtin');
      expect(product, `builtin tool ${def.id ?? '(always-on)'} must have a product map`).toBeDefined();
      const ops = def.operations.map((o) => ({ action: o.action, effect: o.effect }));
      expect(checkProductMap(product as MappedProductId, ops), def.id ?? 'harness').toEqual({
        missing: [],
        duplicates: [],
        extra: [],
      });
    }
  });

  it('puts message.send in Send, registry.delete in Delete, and other built-in ops by effect', () => {
    expect(levelOfOperation(undefined, { action: 'action:message.send', effect: 'read' })).toBe('send');
    expect(levelOfOperation('tool:mission_registry', { action: 'action:registry.delete', effect: 'change' })).toBe('delete');
    expect(levelOfOperation('tool:mission_registry', { action: 'action:registry.list', effect: 'read' })).toBe('read');
    expect(levelOfOperation('tool:mission_registry', { action: 'action:registry.create', effect: 'change' })).toBe('write');
    expect(levelOfOperation('tool:shell', { action: 'action:shell.run', effect: 'change' })).toBe('write');
    expect(levelOfOperation('tool:web_search', { action: 'action:web.search', effect: 'read' })).toBe('read');
    expect(levelOfOperation('tool:web_fetch', { action: 'action:web.fetch', effect: 'read' })).toBe('read');
    expect(levelOfOperation('tool:mission_call', { action: 'action:mission.call', effect: 'read' })).toBe('read');
  });

  it('falls back to its own row by effect when an unknown operation appears on a mapped tool', () => {
    const gmailOps = [
      ...gmailOperations('write').map((o) => ({ action: gmailAction('work', o.name), effect: o.effect })),
      { action: gmailAction('work', 'brand_new_op'), effect: 'change' as const },
    ];
    expect(checkProductMap('gmail', gmailOps).missing).toEqual(['brand_new_op']);
    const matrix = buildToolMatrix('tool:gmail_work', gmailOps, 'integration');
    const extraRow = matrix.rows.find((r) => r.feature === 'brand_new_op');
    expect(extraRow).toBeDefined();
    expect(extraRow?.cells.write?.available).toBe(true);
    expect(extraRow?.cells.write?.operations).toEqual([
      { action: 'action:gmail_work.brand_new_op', label: 'brand_new_op', effect: 'change', available: true },
    ]);
  });

  it('marks missing cells unavailable for a Read-only account while keeping the product columns in order', () => {
    const readOps = gmailOperations('read').map((o) => ({ action: gmailAction('work', o.name), effect: o.effect }));
    const matrix = buildToolMatrix('tool:gmail_work', readOps, 'integration');
    expect(matrix.product).toBe('Gmail');
    expect(matrix.levels).toEqual(PERMISSION_LEVELS);
    const messages = matrix.rows.find((r) => r.feature === 'Messages');
    expect(messages?.cells.read?.available).toBe(true);
    expect(messages?.cells.write?.available).toBe(false);
    expect(messages?.cells.send?.available).toBe(false);
    expect(messages?.cells.delete?.available).toBe(false);
    const drafts = matrix.rows.find((r) => r.feature === 'Drafts');
    expect(drafts?.cells.write?.available).toBe(false);
  });

  it('shows only columns that the product has, in fixed order', () => {
    const web = buildToolMatrix('tool:web_search', [{ action: 'action:web.search', effect: 'read' }], 'builtin');
    expect(web.levels).toEqual(['read']);
    const shell = buildToolMatrix('tool:shell', [{ action: 'action:shell.run', effect: 'change' }], 'builtin');
    expect(shell.levels).toEqual(['write']);
    const reg = buildToolMatrix(
      'tool:mission_registry',
      [
        { action: 'action:registry.list', effect: 'read' },
        { action: 'action:registry.create', effect: 'change' },
        { action: 'action:registry.delete', effect: 'change' },
      ],
      'builtin',
    );
    expect(reg.levels).toEqual(['read', 'write', 'delete']);
  });

  it('maps unmapped own tools and MCP servers as one row per operation by effect', () => {
    const own = buildToolMatrix(
      'tool:word_count',
      [
        { action: 'action:text.count', effect: 'read' },
        { action: 'action:text.save_count', effect: 'change' },
      ],
      'own',
    );
    expect(own.product).toBe('word_count');
    expect(own.levels).toEqual(['read', 'write']);
    expect(own.rows.map((r) => [r.feature, Object.keys(r.cells)])).toEqual([
      ['count', ['read']],
      ['save_count', ['write']],
    ]);

    const mcp = buildToolMatrix(
      'tool:mcp_notes',
      [{ action: 'action:mcp_notes.find', effect: 'read' }],
      'mcp',
    );
    expect(mcp.product).toBe('notes');
    expect(mcp.levels).toEqual(['read']);
    expect(mcp.rows).toHaveLength(1);
    expect(mcp.rows[0]?.feature).toBe('find');
  });
});
