import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { pathsFor } from '../paths.js';
import { copyExampleTool } from '../tools/own/test-helpers.js';
import { SYS_GENERAL } from '../types.js';
import { COMMON_JS } from './assets/common.js';
import { DASHBOARD_JS } from './assets/dashboard.js';
import { SETTINGS_JS, SETTINGS_START_JS } from './assets/settings.js';
import { SETTINGS_GOOGLE_JS } from './assets/settings-google.js';
import { SETTINGS_MCP_JS } from './assets/settings-mcp.js';
import { SETTINGS_MEMORY_JS } from './assets/settings-memory.js';
import { SETTINGS_MISSIONS_JS } from './assets/settings-missions.js';
import { SETTINGS_RECORDS_JS } from './assets/settings-records.js';
import { SETTINGS_SKILLS_JS } from './assets/settings-skills.js';
import { SETTINGS_TOOLS_JS } from './assets/settings-tools.js';
import { SETTINGS_X_JS } from './assets/settings-x.js';
import { STYLE_CSS } from './assets/style.js';
import { guideText, infoText, pagesRig, runPageScript, until, type PageRun, type PagesRig, type RigOptions } from './test-helpers.js';

/**
 * Tests for Part 2 of 0.2.16: fixes to Part 1, Library icon grids, brand and fallback icons,
 * five-state status dots, moved row-menu actions, new Integrations addresses, and Dashboard icons.
 */

const SETTINGS = [
  COMMON_JS,
  SETTINGS_JS,
  SETTINGS_MISSIONS_JS,
  SETTINGS_MEMORY_JS,
  SETTINGS_TOOLS_JS,
  SETTINGS_SKILLS_JS,
  SETTINGS_MCP_JS,
  SETTINGS_GOOGLE_JS,
  SETTINGS_X_JS,
  SETTINGS_RECORDS_JS,
  SETTINGS_START_JS,
];

let rigs: PagesRig[] = [];
afterEach(async () => {
  for (const r of rigs) await r.stop();
  rigs = [];
});

async function rig(options: RigOptions = {}): Promise<PagesRig> {
  const r = await pagesRig({ agentYaml: 'agent_name: Ada\nmodel_login: subscription\n', ...options });
  rigs.push(r);
  await r.harness.settle();
  return r;
}

const settingsPage = (r: PagesRig, path: string) =>
  runPageScript(r, SETTINGS, { location: { assign: () => undefined, href: '', pathname: path } });

function tileByHref(page: PageRun, href: string) {
  return page.find((n) => n.tagName === 'A' && typeof n.className === 'string' && n.className.includes('icon-tile') && n.getAttribute('href') === href);
}

function dotOfTile(tile: ReturnType<typeof tileByHref>) {
  return tile?.all().find((n) => n.getAttribute('data-state') !== null);
}

function addSkill(root: string, name: string, valid = true): void {
  const dir = pathsFor(root).librarySkillDir(name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, 'SKILL.md'),
    valid ? `---\nname: ${name}\ndescription: Does ${name}.\n---\nSteps.\n` : 'not valid frontmatter\n',
  );
}

describe('Part 1 fixes', () => {
  it('shows toolName, note, and 600-char truncated redacted input on Audit waiting approvals', async () => {
    const r = await rig();
    const longValue = 'x'.repeat(800);
    const pending = r.harness.approvals.request({
      missionId: SYS_GENERAL,
      action: 'action:shell.run',
      toolName: 'Bash',
      note: 'Needs check before running',
      input: { command: longValue },
    });
    const page = await settingsPage(r, '/settings/audit');
    await page.waitForText('Approvals');
    await until(() => page.text().includes('action:shell.run'), 'the waiting approval');
    expect(page.text()).toContain('Bash');
    const details = page.find((n) => n.tagName === 'DETAILS' && typeof n.className === 'string' && n.className.includes('approval-details'));
    expect(details).toBeDefined();
    expect(details?.textContent).toContain('Needs check before running');
    const pre = details?.all().find((n) => n.tagName === 'PRE');
    expect(pre?.textContent).toContain('…');
    expect(pre?.textContent.length).toBeLessThanOrEqual(605);
    r.harness.approvals.cancelAll('done');
    await pending.catch(() => undefined);
  });

  it('draws the avatar ring on circle, square, and squircle (with outer clipped wrapper)', async () => {
    const r = await rig();
    const page = await runPageScript(r, [COMMON_JS, `'use strict';
      const app = document.getElementById('app');
      MA.replace(app, [
        MA.avatar({ name: 'Ada', shape: 'circle', size: 'lg' }),
        MA.avatar({ name: 'Ada', shape: 'square', size: 'md' }),
        MA.avatar({ name: 'Ada', shape: 'squircle', size: 'sm' }),
      ]);
    `]);
    const squircle = page.find((n) => typeof n.className === 'string' && n.className.includes('avatar') && n.className.includes('shape-squircle'));
    expect(squircle).toBeDefined();
    const inner = squircle?.children.find((n) => typeof n.className === 'string' && n.className.includes('avatar-inner') && n.className.includes('shape-squircle'));
    expect(inner).toBeDefined();
    expect(STYLE_CSS).toContain('.avatar.shape-squircle {');
    expect(STYLE_CSS).toContain('padding: 1px;');
    expect(STYLE_CSS).toContain('background: var(--line-strong);');
    expect(STYLE_CSS).toContain('.avatar.shape-circle { border-radius: 50%; border: 1px solid var(--line-strong); }');
    expect(STYLE_CSS).toContain('.avatar.shape-square { border-radius: 4px; border: 1px solid var(--line-strong); }');
  });

  it('closes an open MA.info panel when MA.replace removes its button, and keeps it open when reused', async () => {
    const r = await rig();
    const page = await runPageScript(r, [COMMON_JS, `'use strict';
      const app = document.getElementById('app');
      const box = MA.el('div', { id: 'box' });
      const b1 = MA.info('Temporary detail', { label: 'Temp info' });
      const b2 = MA.info('Kept detail', { label: 'Kept info' });
      MA.replace(box, [b1, b2]);
      MA.replace(app, [
        box,
        MA.el('button', { id: 'remove-b1', type: 'button', text: 'Remove', on: { click: function () { MA.replace(box, [b2]); } } }),
      ]);
    `]);
    const b1 = page.find((n) => n.getAttribute('aria-label') === 'Temp info')!;
    const b2 = page.find((n) => n.getAttribute('aria-label') === 'Kept info')!;

    await b1.fire('click');
    expect(b1.getAttribute('aria-expanded')).toBe('true');
    expect(page.text()).toContain('Temporary detail');

    // Removing b1 from the DOM closes its open panel.
    await page.byId('remove-b1').fire('click');
    expect(b1.getAttribute('aria-expanded')).toBe('false');
    expect(page.text()).not.toContain('Temporary detail');

    // Reusing b2 across MA.replace keeps its open panel alive.
    await b2.fire('click');
    expect(b2.getAttribute('aria-expanded')).toBe('true');
    await page.byId('remove-b1').fire('click');
    expect(b2.getAttribute('aria-expanded')).toBe('true');
    expect(page.text()).toContain('Kept detail');
  });

  it('applies Dashboard span-r2 only at >= 900px and moves Settings status bar note into MA.info', async () => {
    // Runs card 2-row span lives inside the 900px media query, not at top level.
    const idx900 = STYLE_CSS.indexOf('@media (min-width: 900px)');
    const idxSpanR2 = STYLE_CSS.indexOf('.span-r2');
    expect(idx900).toBeGreaterThan(-1);
    expect(idxSpanR2).toBeGreaterThan(idx900);

    const r = await rig();
    const page = await settingsPage(r, '/settings/missions');
    await page.waitForText('The agent is running.');
    expect(page.text()).not.toContain('A new value applies from the next run.');
    expect(await infoText(page, 'When changes apply')).toContain('A new value applies from the next run.');
  });
});

describe('Library icon grids, brand icons, and five-state status dots', () => {
  it('chooses brand icons by service id and line fallbacks otherwise, with aria-hidden SVGs', async () => {
    const r = await rig();
    const page = await runPageScript(r, [COMMON_JS, `'use strict';
      const app = document.getElementById('app');
      const cases = [
        ['google', 'google:work'],
        ['tool', 'tool:gmail_work'],
        ['tool', 'tool:calendar_work'],
        ['tool', 'tool:drive_work'],
        ['tool', 'tool:x_posts_news'],
        ['x', 'x:news'],
        ['telegram', 'telegram'],
        ['login', 'login'],
        ['mcp', 'mcp:notes'],
        ['credentials', 'credentials'],
        ['tool', 'tool:word_count'],
        ['skill', 'skill:tidy'],
      ];
      MA.replace(app, cases.map(function (c) {
        const key = MA.iconKey(c[0], c[1]);
        const brand = MA.isBrandIcon(c[0], c[1]);
        return MA.el('div', { id: 'case-' + c[1], attrs: { 'data-key': key, 'data-brand': String(brand) } }, MA.itemIcon(c[0], c[1]));
      }));
    `]);
    const expected: [string, string, string][] = [
      ['google:work', 'google', 'true'],
      ['tool:gmail_work', 'gmail', 'true'],
      ['tool:calendar_work', 'calendar', 'true'],
      ['tool:drive_work', 'drive', 'true'],
      ['tool:x_posts_news', 'x', 'false'],
      ['x:news', 'x', 'false'],
      ['telegram', 'telegram', 'true'],
      ['login', 'claude', 'true'],
      ['mcp:notes', 'mcp', 'false'],
      ['credentials', 'credentials', 'false'],
      ['tool:word_count', 'tool', 'false'],
      ['skill:tidy', 'skill', 'false'],
    ];
    for (const [id, key, brand] of expected) {
      const node = page.byId(`case-${id}`);
      expect(node.getAttribute('data-key'), id).toBe(key);
      expect(node.getAttribute('data-brand'), id).toBe(brand);
      const svg = node.all().find((n) => n.tagName === 'svg');
      expect(svg?.getAttribute('aria-hidden'), id).toBe('true');
    }
  });

  it('shows active and archived tool tiles, dot legend, and Triggers table on Tools', async () => {
    const r = await rig({
      before: (root) => {
        const p = pathsFor(root);
        copyExampleTool(p.toolsDir, 'word_count');
        copyExampleTool(p.archivedToolsDir, 'old_counter');
        // Write a broken own tool.
        const brokenDir = p.toolDir('bad_tool');
        mkdirSync(brokenDir, { recursive: true });
        writeFileSync(join(brokenDir, 'tool.json'), '{not json');
      },
    });
    // Give one mission access to web_search so it has green (ok), while word_count stays ready (light grey).
    r.harness.registry.create({
      name: 'researcher',
      description: 'Searches',
      triggers: [{ use: 'trigger:chat' }],
      tools: ['tool:web_search'],
      context: { instructions: 'x' },
      signals: [],
      gates: [{ use: 'gate:allow', for: 'action:web.search' }],
    });

    const page = await settingsPage(r, '/settings/library/tools');
    await page.waitForText('word_count');

    expect(dotOfTile(tileByHref(page, '/settings/library/tools/web_search'))?.getAttribute('data-state')).toBe('ok');
    expect(dotOfTile(tileByHref(page, '/settings/library/tools/word_count'))?.getAttribute('data-state')).toBe('ready');
    expect(dotOfTile(tileByHref(page, '/settings/library/tools/bad_tool'))?.getAttribute('data-state')).toBe('bad');

    // Archived tool sits under Archived heading in a muted tile with off dot.
    expect(page.text()).toContain('Archived');
    const archivedTile = tileByHref(page, '/settings/library/tools/old_counter');
    expect(archivedTile?.className).toContain('muted-tile');
    expect(dotOfTile(archivedTile)?.getAttribute('data-state')).toBe('off');

    // Card head does not repeat "Tools"; it shows the item count and dot legend info.
    const gridHead = page.byId('tools-grid').all().find((n) => n.tagName === 'H2');
    expect(gridHead?.textContent).toMatch(/^\d+ tools?, 1 archived$/);
    expect(gridHead?.textContent).not.toBe('Tools');

    // Dot legend is in the card head info control; page description stays next to h1.
    const legend = await infoText(page, 'Status dot colours');
    expect(legend.toLowerCase()).toContain('green');
    expect(legend).toContain('Light grey');
    expect(legend).toContain('Dark grey');
    expect(legend).toContain('Amber');
    expect(legend).toContain('Red');
    expect(await infoText(page, 'About Tools')).toContain('library/tools/');

    // Triggers table is present, keeps trigger ids on one line, and scrolls inside .table-wrap.
    expect(page.text()).toContain('Triggers');
    expect(page.text()).toContain('trigger:chat');
    expect(page.text()).toContain('researcher');
    const trigWrap = page.byId('tools-triggers').all().find((n) => typeof n.className === 'string' && n.className.includes('triggers-table'));
    expect(trigWrap).toBeDefined();
    expect(trigWrap?.all().some((n) => n.tagName === 'TD' && n.className === 'id-cell')).toBe(true);
    expect(STYLE_CSS).toContain('.triggers-table td:first-child');
    expect(STYLE_CSS).toContain('white-space: nowrap;');
    expect(STYLE_CSS).toContain('overflow-wrap: normal;');

    // Item head says state once with no duplicate badge.
    await tileByHref(page, '/settings/library/tools/web_search')!.fire('click');
    await page.waitForText('tool:web_search');
    const head = page.find((n) => n.className === 'item-head');
    expect(head?.all().filter((n) => typeof n.className === 'string' && n.className.includes('badge'))).toEqual([]);
    const statusLine = head?.all().find((n) => n.className === 'item-head-status');
    expect(statusLine?.textContent).toBe('Loaded. In use by 2 missions.');

    // Broken tool head does not repeat "Broken. Broken:".
    const brokenPage = await settingsPage(r, '/settings/library/tools/bad_tool');
    await brokenPage.waitForText('tool:bad_tool');
    const brokenStatus = brokenPage.find((n) => n.className === 'item-head-status')?.textContent ?? '';
    expect(brokenStatus).toMatch(/^Broken:/);
    expect(brokenStatus).not.toContain('Broken. Broken');
  });

  it('shows Skills grid with ok, ready, and bad dots and Share/Delete on the skill page', async () => {
    const r = await rig({
      before: (root) => {
        addSkill(root, 'used-skill', true);
        addSkill(root, 'idle-skill', true);
        addSkill(root, 'broken-skill', false);
      },
    });
    r.harness.registry.create({
      name: 'writer',
      description: 'Writes',
      triggers: [{ use: 'trigger:chat' }],
      tools: [],
      skills: ['used-skill'],
      context: { instructions: 'x' },
      signals: [],
      gates: [],
    });

    const page = await settingsPage(r, '/settings/library/skills');
    await page.waitForText('used-skill');
    expect(page.byId('skills-list').all().find((n) => n.tagName === 'H2')?.textContent).toBe('3 skills');
    expect(dotOfTile(tileByHref(page, '/settings/library/skills/used-skill'))?.getAttribute('data-state')).toBe('ok');
    expect(dotOfTile(tileByHref(page, '/settings/library/skills/idle-skill'))?.getAttribute('data-state')).toBe('ready');
    expect(dotOfTile(tileByHref(page, '/settings/library/skills/broken-skill'))?.getAttribute('data-state')).toBe('bad');
    expect(await infoText(page, 'Status dot colours')).toContain('Light grey');

    // Open idle-skill: Share and Delete exist on the item page.
    await tileByHref(page, '/settings/library/skills/idle-skill')!.fire('click');
    await page.waitForText('Does idle-skill.');
    await page.find((n) => n.tagName === 'A' && n.textContent === 'Share')!.fire('click');
    await page.waitForText('Download the shared file');
    await page.button('Download the shared file').fire('click');
    await page.waitForText('idle-skill.skill.zip');
    await page.find((n) => n.tagName === 'A' && n.textContent === 'Delete')!.fire('click');
    await page.waitForText('Delete the skill');
    await page.button('Delete the skill').fire('click');
    const confirmInput = page.byId('dialog-typed-name');
    confirmInput.value = 'idle-skill';
    await confirmInput.fire('input');
    const dialogBtn = page.find((n) => n.tagName === 'DIALOG')!.all().find((n) => n.tagName === 'BUTTON' && n.textContent === 'Delete the skill')!;
    await dialogBtn.fire('click');
    await page.waitForText('The skill idle-skill is deleted.');
    expect(existsSync(pathsFor(r.root).librarySkillDir('idle-skill'))).toBe(false);
  });

  it('shows MCP grid with warn (not read), off (disabled), and bad (broken) dots', async () => {
    const r = await rig();
    const p = pathsFor(r.root);
    mkdirSync(p.mcpServersDir, { recursive: true });
    const at = '2026-11-28T10:00:00.000Z';
    writeFileSync(p.mcpServerFile('unread'), JSON.stringify({ mcp_format: 1, name: 'unread', enabled: true, transport: 'address', url: 'https://example.com/a', headers: [], tools: null, tools_read_at: null, read_error: null, read_tried_at: null, created_at: at, changed_at: at }));
    writeFileSync(p.mcpServerFile('paused_srv'), JSON.stringify({ mcp_format: 1, name: 'paused_srv', enabled: false, transport: 'address', url: 'https://example.com/b', headers: [], tools: [], tools_read_at: at, read_error: null, read_tried_at: at, created_at: at, changed_at: at }));
    writeFileSync(p.mcpServerFile('bad_srv'), '{not json');
    await r.harness.mcp.reload();

    const page = await settingsPage(r, '/settings/library/mcp');
    await until(() => page.text().includes('unread'), 'MCP tiles');
    expect(page.byId('part-mcp').all().find((n) => n.tagName === 'H2')?.textContent).toBe('3 servers');
    expect(dotOfTile(tileByHref(page, '/settings/library/mcp/unread'))?.getAttribute('data-state')).toBe('warn');
    expect(dotOfTile(tileByHref(page, '/settings/library/mcp/paused_srv'))?.getAttribute('data-state')).toBe('off');
    expect(dotOfTile(tileByHref(page, '/settings/library/mcp/bad_srv'))?.getAttribute('data-state')).toBe('bad');
    expect(await infoText(page, 'Status dot colours')).toContain('Amber');
  });

  it('supports Integrations sub-routes, placeholders, and disconnecting broken Google/X account files', async () => {
    const r = await rig();
    const p = pathsFor(r.root);

    // 1. Empty state: Google and X show placeholder tiles with off dots, plus Model login, Telegram, Credentials.
    const empty = await settingsPage(r, '/settings/library/integrations');
    await empty.waitForText('Model login');
    expect(empty.byId('part-integrations').all().find((n) => n.tagName === 'H2')?.textContent).toBe('5 integrations');
    expect(await guideText(empty)).toContain('A dark grey dot means that it is not configured');
    expect(dotOfTile(tileByHref(empty, '/settings/library/integrations/login'))?.getAttribute('data-state')).toBe('ok');
    expect(dotOfTile(tileByHref(empty, '/settings/library/integrations/telegram'))?.getAttribute('data-state')).toBe('off');
    expect(dotOfTile(tileByHref(empty, '/settings/library/integrations/google/new'))?.getAttribute('data-state')).toBe('off');
    expect(dotOfTile(tileByHref(empty, '/settings/library/integrations/x/new'))?.getAttribute('data-state')).toBe('off');
    expect(dotOfTile(tileByHref(empty, '/settings/library/integrations/credentials'))?.getAttribute('data-state')).toBe('ready');

    // New sub-routes open directly with back link and breadcrumbs.
    for (const [sub, heading] of [
      ['/settings/library/integrations/login', 'Model login'],
      ['/settings/library/integrations/telegram', 'Telegram'],
      ['/settings/library/integrations/credentials', 'Credentials'],
    ] as const) {
      const subPage = await settingsPage(r, sub);
      await subPage.waitForText(heading);
      expect(subPage.find((n) => n.tagName === 'A' && n.textContent === 'Back to Integrations')).toBeDefined();
      expect(subPage.crumbs.textContent).toContain(heading);
    }

    // 2. Broken Google and X account files appear as red tiles and can be disconnected from their pages.
    mkdirSync(p.googleAccountsDir, { recursive: true });
    writeFileSync(p.googleAccountFile('bad_g'), '{not json');
    mkdirSync(p.xAccountsDir, { recursive: true });
    writeFileSync(p.xAccountFile('bad_x'), '{not json');

    const grid = await settingsPage(r, '/settings/library/integrations');
    await until(() => tileByHref(grid, '/settings/library/integrations/google/bad_g') !== undefined, 'broken Google tile');
    expect(dotOfTile(tileByHref(grid, '/settings/library/integrations/google/bad_g'))?.getAttribute('data-state')).toBe('bad');
    expect(dotOfTile(tileByHref(grid, '/settings/library/integrations/x/bad_x'))?.getAttribute('data-state')).toBe('bad');

    // Open broken Google account and disconnect it.
    await tileByHref(grid, '/settings/library/integrations/google/bad_g')!.fire('click');
    await grid.waitForText('Disconnect the account');
    await grid.button('Disconnect the account').fire('click');
    const gInput = grid.byId('dialog-typed-name');
    gInput.value = 'bad_g';
    await gInput.fire('input');
    const gConfirm = grid.find((n) => n.tagName === 'DIALOG')!.all().find((n) => n.tagName === 'BUTTON' && n.textContent === 'Disconnect the account')!;
    await gConfirm.fire('click');
    await grid.waitForText('The account bad_g is disconnected.');
    expect(existsSync(p.googleAccountFile('bad_g'))).toBe(false);

    // Open broken X account and disconnect it.
    await until(() => tileByHref(grid, '/settings/library/integrations/x/bad_x') !== undefined, 'broken X tile');
    await tileByHref(grid, '/settings/library/integrations/x/bad_x')!.fire('click');
    await grid.waitForText('Disconnect the account');
    await grid.button('Disconnect the account').fire('click');
    const xInput = grid.byId('dialog-typed-name');
    xInput.value = 'bad_x';
    await xInput.fire('input');
    const xConfirm = grid.find((n) => n.tagName === 'DIALOG')!.all().find((n) => n.tagName === 'BUTTON' && n.textContent === 'Disconnect the account')!;
    await xConfirm.fire('click');
    await grid.waitForText('The account bad_x is disconnected.');
    expect(existsSync(p.xAccountFile('bad_x'))).toBe(false);
  });

  it('uses MA.itemIcon icons in the Dashboard Library card and links trigger credentials to /integrations/credentials', async () => {
    const r = await rig();
    const dash = await runPageScript(r, [COMMON_JS, DASHBOARD_JS]);
    await dash.waitForText('Running since');
    const libCard = dash.byId('card-library');
    const svgs = libCard.all().filter((n) => n.tagName === 'svg' && String(n.getAttribute('class') ?? '').includes('item-icon'));
    // Tool, skill, MCP, accounts, Telegram icons.
    expect(svgs.length).toBeGreaterThanOrEqual(5);
    expect(svgs.every((s) => s.getAttribute('aria-hidden') === 'true')).toBe(true);
    expect(DASHBOARD_JS).toContain("return '/settings/library/integrations/credentials';");
  });
});
