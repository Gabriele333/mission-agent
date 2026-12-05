import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { COMMON_JS } from './assets/common.js';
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
import {
  guideButtons,
  guidePanel,
  guideText,
  infoButtons,
  pagesRig,
  runPageScript,
  until,
  type FakeNode,
  type PageRun,
  type PagesRig,
  type RigOptions,
} from './test-helpers.js';

/**
 * The guide panel of the Settings page (chapter 5): the button that opens it, the panel, how it
 * closes, and the one guide of each page of Library, Integrations. Also checks that no page text
 * points to a doc file.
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

/** A page with common.js only, and a script that draws two guide buttons. No harness answers. */
const TWO_GUIDES = `
  const app = document.getElementById('app');
  function sections(name) {
    return [
      { id: 'one', title: 'First part of ' + name, body: [MA.el('p', { text: 'Text one of ' + name + '.' })] },
      { id: 'two', title: 'Second part of ' + name, body: [MA.el('ol', null, [MA.el('li', { text: 'A step.' })])] },
    ];
  }
  app.appendChild(MA.guide({ id: 'a', label: 'How to do A', title: 'Guide A', sections: function () { return sections('A'); } }));
  app.appendChild(MA.guide({ id: 'b', label: 'How to do B', title: 'Guide B', sections: sections('B'), at: 'two' }));
`;

function byLabel(page: PageRun, label: string): FakeNode {
  const b = guideButtons(page).find((n) => n.getAttribute('aria-label') === label);
  if (b === undefined) throw new Error(`No guide button "${label}".`);
  return b;
}

function closeButton(panel: FakeNode): FakeNode {
  const b = panel.all().find((n) => n.tagName === 'BUTTON' && n.getAttribute('aria-label') === 'Close the guide');
  if (b === undefined) throw new Error('The guide has no Close button.');
  return b;
}

describe('the guide panel (MA.guide)', () => {
  it('opens on a click, with its title and a Close button, and aria-expanded follows', async () => {
    const page = await runPageScript({ base: 'http://127.0.0.1:9', token: 'none' }, [COMMON_JS, TWO_GUIDES]);
    const a = byLabel(page, 'How to do A');
    expect(a.getAttribute('aria-expanded')).toBe('false');
    expect(a.getAttribute('aria-controls')).toBe('guide-panel');
    // The button has no hover or focus listener: only a click (or Enter and Space, which a browser turns into a click) opens it.
    expect([...a.listeners.keys()].sort()).toEqual(['click', 'keydown']);
    expect(guidePanel(page)).toBeUndefined();

    await a.fire('click');
    const panel = guidePanel(page)!;
    expect(panel).toBeDefined();
    expect(panel.tagName).toBe('ASIDE');
    expect(a.getAttribute('aria-expanded')).toBe('true');
    const title = panel.all().find((n) => n.tagName === 'H2')!;
    expect(title.textContent).toBe('Guide A');
    expect(panel.getAttribute('aria-labelledby')).toBe(title.id);
    expect(page.document.activeElement).toBe(title);
    expect(closeButton(panel).textContent).toBe('Close');
    expect(panel.all().filter((n) => n.tagName === 'H3').map((n) => n.textContent)).toEqual(['First part of A', 'Second part of A']);
    expect(panel.textContent).toContain('Text one of A.');
    // The panel is not modal: no dialog, and the page outside it is unchanged.
    expect(panel.getAttribute('role')).toBeNull();
    expect(page.html.getAttribute('data-guide')).toBe('open');

    // A second click on the same button closes it.
    await a.fire('click');
    expect(guidePanel(page)).toBeUndefined();
    expect(a.getAttribute('aria-expanded')).toBe('false');
    expect(page.html.getAttribute('data-guide')).toBeNull();
  });

  it('closes on Close and on Escape, and gives the focus back to its button', async () => {
    const page = await runPageScript({ base: 'http://127.0.0.1:9', token: 'none' }, [COMMON_JS, TWO_GUIDES]);
    const a = byLabel(page, 'How to do A');

    await a.fire('click');
    await closeButton(guidePanel(page)!).fire('click');
    expect(guidePanel(page)).toBeUndefined();
    expect(a.getAttribute('aria-expanded')).toBe('false');
    expect(page.document.activeElement).toBe(a);

    await a.fire('click');
    await guidePanel(page)!.fire('keydown', { key: 'Escape' });
    expect(guidePanel(page)).toBeUndefined();
    expect(page.document.activeElement).toBe(a);

    await a.fire('click');
    await a.fire('keydown', { key: 'Escape' });
    expect(guidePanel(page)).toBeUndefined();
    expect(page.document.activeElement).toBe(a);
  });

  it('keeps one guide open at a time, and opens a guide at the section it names', async () => {
    const page = await runPageScript({ base: 'http://127.0.0.1:9', token: 'none' }, [COMMON_JS, TWO_GUIDES]);
    const a = byLabel(page, 'How to do A');
    const b = byLabel(page, 'How to do B');
    await a.fire('click');
    await b.fire('click');
    const panels = page.html.all().filter((n) => n.id === 'guide-panel');
    expect(panels).toHaveLength(1);
    expect(panels[0]!.all().find((n) => n.tagName === 'H2')?.textContent).toBe('Guide B');
    expect(a.getAttribute('aria-expanded')).toBe('false');
    expect(b.getAttribute('aria-expanded')).toBe('true');
    // Guide B opens at its section "two": the panel scrolls to it.
    const two = panels[0]!.all().find((n) => n.id === 'guide-s-two')!;
    expect(two.scrolled).toBe(true);
    expect(panels[0]!.all().find((n) => n.id === 'guide-s-one')!.scrolled).toBe(false);
  });

  it('closes when the page goes to another address', async () => {
    const r = await rig();
    const page = await settingsPage(r, '/settings/library/integrations');
    await page.waitForText('Model login');
    await guideButtons(page)[0]!.fire('click');
    expect(guidePanel(page)).toBeDefined();
    // The page draws itself again after a reload of its state: the guide stays open.
    await until(() => guideButtons(page)[0]?.getAttribute('aria-expanded') === 'true', 'the new button of the open guide');
    const tile = page.find((n) => n.tagName === 'A' && n.getAttribute('href') === '/settings/library/integrations/telegram')!;
    await tile.fire('click');
    await page.waitForText('Create the bot');
    expect(guidePanel(page)).toBeUndefined();
  });

  it('has a style for light and dark, a full height panel, and no slide when the user asks for less motion', () => {
    expect(STYLE_CSS).toContain('.guide-panel {');
    expect(STYLE_CSS).toContain('width: min(460px, 100vw);');
    expect(STYLE_CSS).toMatch(/@media \(min-width: 1100px\) \{\s*:root\[data-guide="open"\] body \{ padding-right: min\(460px, 100vw\); \}/);
    expect(STYLE_CSS).toMatch(/@media \(max-width: 599px\) \{\s*\.guide-panel \{ width: 100vw;/);
    expect(STYLE_CSS).toMatch(/@media \(prefers-reduced-motion: reduce\) \{[^}]*\}\s*\.guide-panel \{ animation: none; \}/);
    const panelRule = STYLE_CSS.slice(STYLE_CSS.indexOf('.guide-panel {'), STYLE_CSS.indexOf('}', STYLE_CSS.indexOf('.guide-panel {')));
    expect(panelRule).toContain('background: var(--surface);');
    expect(panelRule).toContain('color: var(--fg);');
  });
});

describe('the one guide of each page of Library, Integrations', () => {
  /** Opens a page, waits for its text, and checks that it has one guide button and no info control. */
  async function oneGuide(r: PagesRig, path: string, wait: string, label: string): Promise<PageRun> {
    const page = await settingsPage(r, path);
    await page.waitForText(wait);
    const guides = guideButtons(page);
    expect(guides.map((b) => b.getAttribute('aria-label'))).toEqual([label]);
    expect(infoButtons(page).map((b) => b.getAttribute('aria-label'))).toEqual([]);
    return page;
  }

  it('the grid, the model login, Telegram and the credentials', async () => {
    const r = await rig();
    const grid = await oneGuide(r, '/settings/library/integrations', 'Model login', 'How integrations work');
    // The guide button sits at the main title of the page.
    expect(guideButtons(grid)[0]!.parent?.className).toBe('page-head');
    const gridGuide = await guideText(grid);
    for (const part of ['Only you can connect', 'Access tab', 'macOS Keychain', 'A green dot', 'A light grey dot', 'A dark grey dot', 'An amber dot', 'A red dot']) expect(gridGuide).toContain(part);

    const login = await oneGuide(r, '/settings/library/integrations/login', 'My own Claude plan', 'How the model login works');
    const loginGuide = await guideText(login);
    expect(loginGuide).toContain('The agent never reads, stores or passes on your Claude login.');
    expect(loginGuide).toContain('A sign-in ends after some time.');
    expect(loginGuide).toContain('The key goes to the macOS Keychain.');

    const telegram = await oneGuide(r, '/settings/library/integrations/telegram', 'Create the bot', 'How Telegram works');
    const telegramGuide = await guideText(telegram);
    expect(telegramGuide).toContain('The bot accepts messages from the paired account only.');
    expect(telegramGuide).toContain('Stop using Telegram');
    // The stages stay on the page: they are steps the user must take.
    expect(telegram.text()).toContain('Send /newbot.');

    const credentials = await oneGuide(r, '/settings/library/integrations/credentials', 'No credential is required now.', 'How credentials work');
    const credentialsGuide = await guideText(credentials);
    expect(credentialsGuide).toContain('mission-agent secret');
    expect(credentialsGuide).toContain('the page never shows it again');
  });

  it('the first setup keeps the guides of the model login and of Telegram at its steps', async () => {
    const r = await rig({ agentYaml: 'agent_name: Ada\nmodel_login: api_key\n' });
    const page = await settingsPage(r, '/settings');
    await page.waitForText('Step 2 of 6');
    expect(guideButtons(page).map((b) => b.getAttribute('aria-label'))).toEqual(['How the model login works']);
    await guideButtons(page)[0]!.fire('click');
    expect(guidePanel(page)?.textContent).toContain('The key goes to the macOS Keychain.');
    // The next step is another page: the guide closes.
    await page.button('Back').fire('click');
    await page.waitForText('Step 1 of 6');
    expect(guidePanel(page)).toBeUndefined();
  });
});

describe('the texts of the pages', () => {
  it('never point to a doc file', async () => {
    const dir = join(import.meta.dirname, 'assets');
    const found: string[] = [];
    let scripts = 0;
    for (const file of readdirSync(dir).filter((f) => f.endsWith('.ts') && !f.endsWith('.test.ts'))) {
      const mod = (await import(join(dir, file))) as Record<string, unknown>;
      for (const [name, value] of Object.entries(mod)) {
        if (typeof value !== 'string') continue;
        scripts += 1;
        for (const m of value.matchAll(/docs\/[^\s'"`)]*\.md/g)) found.push(`${file} ${name}: ${m[0]}`);
      }
    }
    // Every script of the pages is read: common, dashboard, progress, the Settings files and the style.
    expect(scripts).toBeGreaterThanOrEqual(13);
    expect(found).toEqual([]);
  });

  it('the Tools page has the guide "How to write an own tool"', async () => {
    const r = await rig();
    const page = await settingsPage(r, '/settings/library/tools');
    await page.waitForText('Triggers');
    const button = guideButtons(page).find((b) => b.textContent === 'How to write an own tool');
    expect(button).toBeDefined();
    await button!.fire('click');
    const text = guidePanel(page)?.textContent ?? '';
    for (const part of ['tool.json', 'index.mjs', 'export async function count_words(input)', 'library/tools/', 'Restart the agent.', 'Access tab']) expect(text).toContain(part);
  });
});
