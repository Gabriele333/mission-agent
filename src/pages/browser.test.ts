import type { AccountInfo } from '@anthropic-ai/claude-agent-sdk';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathsFor } from '../paths.js';
import { afterEach, describe, expect, it } from 'vitest';
import { terminalClaudeCommand } from '../run/index.js';
import { MODEL_API_KEY, TELEGRAM_BOT_TOKEN } from '../secrets/index.js';
import { textUpdate, USER } from '../surfaces/telegram/test-helpers.js';
import { SYS_GENERAL } from '../types.js';
import { COMMON_JS } from './assets/common.js';
import { DASHBOARD_JS } from './assets/dashboard.js';
import { SETTINGS_JS, SETTINGS_START_JS } from './assets/settings.js';
import { SETTINGS_MISSIONS_JS } from './assets/settings-missions.js';
import { SETTINGS_RECORDS_JS } from './assets/settings-records.js';
import { SETTINGS_MEMORY_JS } from './assets/settings-memory.js';
import { SETTINGS_TOOLS_JS } from './assets/settings-tools.js';
import { SETTINGS_MCP_JS } from './assets/settings-mcp.js';
import { copyExampleTool, EXAMPLE_TOOL_DIR } from '../tools/own/test-helpers.js';
import { qrEncode } from './qr.js';
import { STDIO_SERVER } from '../tools/mcp/test-helpers.js';
import { infoText, pagesRig, runPageScript, until, zipContents, type FakeNode, type PagesRig, type RigOptions } from './test-helpers.js';

/**
 * Runs the real page scripts against a real harness, in a small fake DOM. There is no browser here:
 * this checks that the scripts run, call the right routes and show the answers as text.
 */

let rigs: PagesRig[] = [];
afterEach(async () => {
  for (const r of rigs) await r.stop();
  rigs = [];
});

async function rig(options: RigOptions = {}): Promise<PagesRig> {
  const r = await pagesRig(options);
  rigs.push(r);
  return r;
}

const API_KEY = 'sk-ant-api03-browser-test-value-42';
const BOT_TOKEN = '123456789:fake-bot-token-for-tests-only-000000';
/** Waits for a step of the first setup: its caption and its title. */
async function waitForStep(page: Awaited<ReturnType<typeof runPageScript>>, n: number, title: string): Promise<void> {
  await page.waitForText(`Step ${n} of 6`);
  expect(page.find((x) => x.tagName === 'H2' && x.textContent === title), title).toBeDefined();
}

/** The texts of the banners on the page. */
function banners(page: Awaited<ReturnType<typeof runPageScript>>): string[] {
  return page.app
    .all()
    .filter((n) => typeof n.className === 'string' && n.className.split(' ').includes('banner'))
    .map((n) => n.textContent);
}

/** A link of the page by its text. */
function link(page: Awaited<ReturnType<typeof runPageScript>>, text: string) {
  const n = page.find((x) => x.tagName === 'A' && x.textContent === text);
  if (n === undefined) throw new Error(`No link "${text}". The page says: ${page.text().slice(0, 800)}`);
  return n;
}

/** Every attribute value and text on the page, to check that a secret is in none of them. */
function everything(page: Awaited<ReturnType<typeof runPageScript>>): string {
  return page.app
    .all()
    .flatMap((n) => [n.textContent, ...n.attributes.values(), typeof n.value === 'string' ? n.value : ''])
    .join('\n');
}

/** The scripts of the Settings page, in the order of its HTML file. */
const SETTINGS = [COMMON_JS, SETTINGS_JS, SETTINGS_MISSIONS_JS, SETTINGS_MEMORY_JS, SETTINGS_TOOLS_JS, SETTINGS_MCP_JS, SETTINGS_RECORDS_JS, SETTINGS_START_JS];

/** Opens the Settings page at an address. */
function settingsPage(r: PagesRig, path = '/settings', extra: Record<string, unknown> = {}) {
  return runPageScript(r, SETTINGS, { location: { assign: () => undefined, href: '', pathname: path }, ...extra });
}

type Page = Awaited<ReturnType<typeof runPageScript>>;

/** The dialog that is open. */
function dialogOf(page: Page): FakeNode {
  const d = page.app.all().filter((n) => n.tagName === 'DIALOG').pop();
  if (d === undefined) throw new Error(`No dialog is open. The page says: ${page.text().slice(0, 800)}`);
  return d;
}

/** A button of the open dialog by its text. */
function inDialog(page: Page, label: string): FakeNode {
  const b = dialogOf(page).all().find((n) => n.tagName === 'BUTTON' && n.textContent === label);
  if (b === undefined) throw new Error(`No button "${label}" in the dialog. It says: ${dialogOf(page).textContent.slice(0, 800)}`);
  return b;
}

/** Opens the menu of the row of name, and clicks its item. */
async function menuAction(page: Page, name: string, item: string): Promise<void> {
  const button = page.find((n) => n.tagName === 'BUTTON' && n.getAttribute('aria-label') === `Actions for ${name}`);
  if (button === undefined) throw new Error(`No menu for ${name}. The page says: ${page.text().slice(0, 800)}`);
  await button.fire('click');
  const menu = page.app.all().find((n) => n.getAttribute('role') === 'menu');
  const it = menu?.all().find((n) => n.getAttribute('role') === 'menuitem' && n.textContent === item);
  if (it === undefined) throw new Error(`No item "${item}" in the menu of ${name}: ${menu?.textContent}`);
  await it.fire('click');
}

/** The "+ New" link or button of a list, by its label. */
function newOf(page: Page, label: string): FakeNode {
  const n = page.find((x) => x.textContent === '+ New' && x.getAttribute('aria-label') === label);
  if (n === undefined) throw new Error(`No "+ New" with the label ${label}. The page says: ${page.text().slice(0, 800)}`);
  return n;
}

/** Types a text in a field and sends the input event, as a person does. */
async function type(node: FakeNode, text: string): Promise<void> {
  node.value = text;
  await node.fire('input');
}

const HOSTILE = '<img src=x onerror=alert(1)></script><script>alert(1)</script> "q" \'s\'';

describe('the Settings page script: first setup and Admin', () => {
  it('shows the checks of the computer, opens System Settings, and checks again', async () => {
    const r = await rig({ agentYaml: 'agent_name: Ada\nmodel_login: subscription\n' });
    r.commandAnswers.defaults = { code: 1, stdout: '', stderr: 'The domain/default pair of (x, autoLoginUser) does not exist' };
    r.commandAnswers.pmset = { code: 0, stdout: 'AC Power:\n sleep                10\n autorestart          1\n', stderr: '' };
    const page = await settingsPage(r, '/settings/admin/computer');
    await page.waitForText('What every agent needs');

    // The service is not installed, which every agent needs: the top of the page says so.
    expect(page.text()).toContain('This computer needs a change. Not in order: Service.');
    const service = page.byId('check-service').textContent;
    expect(service).toContain('problem');
    expect(service).toContain(`mission-agent service install --root ${r.root}`);
    // A setting for a computer with nobody at it is shown as a choice, not as a fault.
    const login = page.byId('check-auto-login').textContent;
    expect(login).toContain('not set');
    expect(login).not.toContain('problem');
    expect(page.byId('check-keychain').textContent).toContain('in order');
    expect(await infoText(page, 'About What a computer needs to run the agent with nobody at it')).toContain('On a computer that you sit at, they are your choice.');

    const sleep = page.byId('check-sleep');
    expect(sleep.textContent).toContain('sudo pmset -c sleep 0');
    const open = sleep.all().find((n) => n.tagName === 'BUTTON' && n.textContent === 'Open System Settings there');
    await open?.fire('click');
    expect(r.opened).toEqual(['x-apple.systempreferences:com.apple.Energy-Settings.extension']);

    // The user changes the setting, and the page reads it again.
    r.commandAnswers.pmset = { code: 0, stdout: 'AC Power:\n sleep                0\n autorestart          1\n', stderr: '' };
    await page.button('Check the computer again').fire('click');
    await until(() => page.byId('check-sleep').textContent.includes('in order'), 'the sleep check to be in order');
    expect(page.byId('check-sleep').textContent).not.toContain('sudo pmset');
  });

  it('goes through the six steps of the first setup', async () => {
    const r = await rig({ account: { apiKeySource: 'ANTHROPIC_API_KEY' } as AccountInfo });
    const page = await settingsPage(r, '/settings');
    await waitForStep(page, 1, 'The agent name');
    expect(page.text()).toContain('The agent is paused.');

    page.byId('f-agent-name').value = 'Ada';
    await page.byId('f-agent-name').parent?.parent?.fire('submit');
    await waitForStep(page, 2, 'The model login');
    expect(r.harness.config()?.config.agentName).toBe('Ada');

    // The plan is the default choice. The user chooses the API key card instead.
    expect(page.byId('login-subscription').checked).toBe(true);
    expect(page.byId('login-subscription').type).toBe('radio');
    page.byId('login-api-key').checked = true;
    await page.byId('login-api-key').fire('change');
    await until(() => page.find((n) => n.id === 'secret-credential-model-api-key') !== undefined, 'the API key field');
    expect(r.harness.config()?.config.modelLogin).toBe('api_key');
    expect(r.signIns).toHaveLength(0);

    const key = page.byId('secret-credential-model-api-key');
    key.value = API_KEY;
    await key.parent?.fire('submit');
    await page.waitForText('The login is ready.');
    expect(await r.secrets.get(MODEL_API_KEY)).toBe(API_KEY);
    expect(page.text()).not.toContain(API_KEY);
    expect(page.byId('secret-credential-model-api-key').value).toBe('');
    expect(page.text()).toContain('The agent is running.');

    await page.button('Continue').fire('click');
    await waitForStep(page, 3, 'Telegram');
    await page.button('Skip for now').fire('click');
    await waitForStep(page, 4, 'The limits and the models');
    page.byId('f-run-limits-max-steps').value = '20';
    await page.byId('f-run-limits-max-steps').parent?.parent?.fire('submit');
    await waitForStep(page, 5, 'The service');
    expect(r.harness.config()?.config.runLimits.maxSteps).toBe(20);
    await page.waitForText('What the install writes');
    expect(page.text()).toContain(r.launchAgentsDir);

    // The last step shows the checks of the computer. Sleep is a choice until the user says nobody sits at it.
    r.commandAnswers.pmset = { code: 0, stdout: 'AC Power:\n sleep                10\n autorestart          1\n', stderr: '' };
    await page.button('Continue').fire('click');
    await waitForStep(page, 6, 'The computer');
    await page.button('Check the computer again').fire('click');
    await until(() => page.byId('check-sleep').textContent.includes('not set'), 'the sleep check to be not set');
    expect(page.byId('check-service').textContent).toContain('problem');
    expect(page.byId('check-sleep').textContent).not.toContain('problem');
    expect(page.text()).toContain('Still open: Service.');

    const box = page.byId('unattended');
    expect(box.checked).toBe(false);
    box.checked = true;
    await box.fire('change');
    expect(page.byId('check-sleep').textContent).toContain('problem');
    expect(page.text()).toContain('Still open: Service, Sleep.');

    // The user changes the setting, and the page reads it again. The choice of the box stays.
    r.commandAnswers.pmset = { code: 0, stdout: 'AC Power:\n sleep                0\n autorestart          1\n', stderr: '' };
    await page.button('Check the computer again').fire('click');
    await until(() => page.byId('check-sleep').textContent.includes('in order'), 'the sleep check to be in order');
    expect(page.byId('unattended').checked).toBe(true);
    expect(page.text()).toContain('Still open: Service.');

    // The user can finish with a problem still open.
    await page.button('Finish').fire('click');
    await page.waitForText('The first setup is done.');
    // The first setup ends in the Missions section, and the side bar opens the other sections.
    expect(page.path()).toBe('/settings/missions');
    expect(page.find((n) => n.tagName === 'H1' && n.textContent === 'Missions')).toBeDefined();
    expect(page.text()).toContain('This computer needs a change. Not in order: Service.');
    // The Missions section holds only missions. How to reach the agent is under Admin, Agent.
    expect(page.find((n) => n.tagName === 'H2' && n.textContent === 'Reach the agent')).toBeUndefined();
    const h2 = () => page.app.all().filter((n) => n.tagName === 'H2').map((n) => n.textContent);
    await link(page, 'Admin').fire('click');
    expect(page.path()).toBe('/settings/admin/agent');
    expect(h2()).toEqual(['Appearance', 'Agent', 'Reach the agent', 'Pause', 'Pages']);
    const pages: [string, string, string[]][] = [
      ['Agent', '/settings/admin/agent', ['Appearance', 'Agent', 'Reach the agent', 'Pause', 'Pages']],
      ['Models and limits', '/settings/admin/models', ['Models', 'Limits']],
      ['Computer', '/settings/admin/computer', ['Service', 'Computer']],
      ['Version', '/settings/admin/version', ['Version']],
    ];
    for (const [text, path, parts] of pages) {
      await link(page, text).fire('click');
      expect(page.path()).toBe(path);
      expect(h2()).toEqual(parts);
    }
    await link(page, 'Agent').fire('click');
    expect(page.text()).toContain('mission-agent chat --root');
    await link(page, 'Integrations').fire('click');
    await page.waitForText('Model login');
    for (const [part, href] of [
      ['Model login', '/settings/library/integrations/login'],
      ['Telegram', '/settings/library/integrations/telegram'],
      ['Credentials', '/settings/library/integrations/credentials'],
    ] as const) {
      expect(page.find((n) => n.tagName === 'A' && n.getAttribute('href') === href && n.textContent.includes(part)), part).toBeDefined();
    }
  });

  it('opens Agent at /settings/admin, shows Admin tabs and side bar, and links the computer banner to Admin, Computer', async () => {
    const r = await rig({ agentYaml: 'agent_name: Ada\nmodel_login: subscription\n' });
    const page = await settingsPage(r, '/settings/admin');
    await page.waitForText('Reach the agent');
    expect(page.find((n) => n.tagName === 'H1' && n.textContent === 'Admin')).toBeDefined();
    const current = page.find((n) => n.tagName === 'A' && n.getAttribute('aria-current') === 'page');
    expect(current?.textContent).toBe('Admin');
    expect(current?.getAttribute('href')).toBe('/settings/admin/agent');
    // The side bar: Operate and Library groups, and one Admin item at the bottom.
    expect(page.app.all().filter((n) => n.tagName === 'P' && n.className === 'nav-label').map((n) => n.textContent)).toEqual(['Operate', 'Library']);
    // Admin tabs at the top of the Admin page.
    const tabs = page.app.all().filter((n) => n.tagName === 'A' && typeof n.className === 'string' && n.className.split(' ').includes('tab'));
    expect(tabs.map((t) => t.textContent)).toEqual(['Agent', 'Models and limits', 'Computer', 'Version']);
    expect(tabs[0]?.className).toContain('current');
    await link(page, 'Admin, Computer').fire('click');
    expect(page.path()).toBe('/settings/admin/computer');
    // Admin item in the side bar stays current across all four Admin tabs.
    const currentAfter = page.find((n) => n.tagName === 'A' && n.getAttribute('aria-current') === 'page');
    expect(currentAfter?.textContent).toBe('Admin');
  });

  it('keeps the side bar closed during the first setup, and opens the first setup on a new agent at any address', async () => {
    const r = await rig({ account: { apiKeySource: 'ANTHROPIC_API_KEY' } as AccountInfo });
    const page = await settingsPage(r, '/settings/cost');
    await waitForStep(page, 1, 'The agent name');
    // The items of the side bar are not links while the first setup is open.
    expect(page.find((n) => n.tagName === 'A' && n.textContent === 'Cost center')).toBeUndefined();
    expect(page.find((n) => n.tagName === 'SPAN' && n.getAttribute('aria-disabled') === 'true')).toBeDefined();
    expect(page.text()).toContain('The sections open after the first setup.');
  });

  it('shows the errors of the configuration module next to the field', async () => {
    const r = await rig({ agentYaml: 'agent_name: Ada\nmodel_login: subscription\n' });
    const page = await settingsPage(r, '/settings/admin/models');
    await page.waitForText('Save limits');
    const field = page.byId('f-triage-switch-confidence');
    field.value = '3';
    await field.parent?.parent?.fire('submit');
    await until(() => page.byId('f-triage-switch-confidence-error').textContent !== '', 'the error');
    expect(page.byId('f-triage-switch-confidence-error').textContent).toBe('triage_switch_confidence must be at most 1.');
    expect(page.byId('f-triage-switch-confidence').getAttribute('aria-invalid')).toBe('true');
  });

  it('shows the error of an invalid agent.yaml, and the sign-in command for a Claude plan', async () => {
    // No sign-in exists yet, so the page offers the sign-in and the terminal command.
    const r = await rig({ agentYaml: 'agent_name: Ada\nmodel_login: subscription\n', account: {} });
    writeFileSync(join(r.root, 'agent.yaml'), 'agent_name: Ada\nmodel_login: subscription\nmax_steps_typo: 3\n');
    await until(() => r.harness.configError() !== undefined, 'the harness to see the invalid file');
    const page = await settingsPage(r, '/settings/integrations');
    await page.waitForText('agent.yaml is invalid.');
    expect(page.text()).toContain('Unknown key "max_steps_typo".');
    expect(page.text()).toContain('The harness keeps the last valid values');
    await page.find((n) => n.tagName === 'A' && n.getAttribute('href') === '/settings/library/integrations/login')!.fire('click');
    await page.waitForText('Model login');
    expect(page.text()).toContain(`CLAUDE_CONFIG_DIR=${join(r.root, 'state', 'claude')} ${terminalClaudeCommand()} auth login`);
  });

  it('starts the sign-in when the user chooses the plan, shows that it waits, and moves on when it ends well', async () => {
    const account: AccountInfo = {};
    const r = await rig({ agentYaml: 'agent_name: Ada\nmodel_login: api_key\n', account });
    const page = await settingsPage(r, '/settings');
    await waitForStep(page, 2, 'The model login');
    expect(page.byId('login-api-key').checked).toBe(true);

    page.byId('login-subscription').checked = true;
    await page.byId('login-subscription').fire('change');
    await page.waitForText('Waiting for you to sign in');
    expect(r.harness.config()?.config.modelLogin).toBe('subscription');
    expect(r.signIns).toHaveLength(1);
    expect(page.text()).toContain("Anthropic's sign-in page opened in the browser of this computer. Approve the sign-in there.");
    expect(page.find((n) => n.tagName === 'SUMMARY' && n.textContent === 'Sign in from a terminal instead')).toBeDefined();
    expect(page.button('Stop waiting')).toBeDefined();
    expect(page.button('Continue').disabled).toBe(true);

    // The user approves on Anthropic's page. The program ends well, and the page moves to the next step.
    account.email = 'user@example.com';
    account.subscriptionType = 'pro';
    r.signIns[0]!.exit(0);
    await waitForStep(page, 3, 'Telegram');
    expect(r.harness.status().paused).toBe(false);
    expect(page.text()).not.toContain('secret-oauth-value');
    // Step 3 says in one small line that the sign-in worked. No banner of step 2 shows on it.
    const line = page.find((n) => n.className === 'carried');
    expect(line?.textContent).toContain('Step 2 is done. You are signed in with your Claude plan.');
    expect(banners(page)).toEqual([]);
    expect(page.text()).not.toContain('The login is ready.');

    // The line belongs to step 3 only.
    await page.button('Skip for now').fire('click');
    await waitForStep(page, 4, 'The limits and the models');
    expect(page.text()).not.toContain('Step 2 is done');
    expect(banners(page)).toEqual([]);
  });

  it('starts the sign-in with its button, and stops waiting when asked', async () => {
    const r = await rig({ agentYaml: 'agent_name: Ada\n', account: {} });
    const page = await settingsPage(r, '/settings');
    await waitForStep(page, 2, 'The model login');
    // The plan is already chosen, so arriving at the step starts nothing.
    expect(r.signIns).toHaveLength(0);
    expect(page.text()).toContain("You sign in on Anthropic's own page, in the browser of this computer. The agent never sees your login.");

    await page.button('Sign in with my Claude plan').fire('click');
    await page.waitForText('Waiting for you to sign in');
    expect(r.signIns).toHaveLength(1);
    await page.button('Stop waiting').fire('click');
    await page.waitForText('The sign-in was stopped.', 6000);
    expect(r.signIns[0]!.signals).toEqual(['SIGTERM']);
    expect(page.button('Sign in with my Claude plan')).toBeDefined();
  });

  it('does not start the sign-in when the user chooses the plan and the login is already ready', async () => {
    // Claude Code already holds a sign-in with a plan, but agent.yaml asks for an API key that has no value.
    const r = await rig({ agentYaml: 'agent_name: Ada\nmodel_login: api_key\n', account: { email: 'user@example.com', subscriptionType: 'pro' } });
    const page = await settingsPage(r, '/settings');
    await waitForStep(page, 2, 'The model login');
    page.byId('login-subscription').checked = true;
    await page.byId('login-subscription').fire('change');
    await page.waitForText('The login is ready.');
    expect(r.signIns).toHaveLength(0);
  });
});

describe('the Telegram part of the Settings page script', () => {
  it('stores the token, checks the bot by itself, opens the bot with the code, and reports the pairing', async () => {
    const r = await rig({ agentYaml: 'agent_name: Ada\nmodel_login: subscription\n' });
    const page = await settingsPage(r, '/settings/library/integrations/telegram');
    await page.waitForText('Create the bot');

    // Stage 1: BotFather, in a new tab, and what to send to it.
    const botFather = link(page, 'Open BotFather in Telegram');
    expect(botFather.getAttribute('href')).toBe('https://t.me/BotFather');
    expect(botFather.getAttribute('target')).toBe('_blank');
    expect(botFather.getAttribute('rel')).toBe('noopener noreferrer');
    expect(page.text()).toContain('In Telegram, search for @BotFather and open the chat with the blue check mark.');
    expect(page.text()).toContain('Send /newbot.');
    expect(page.text()).toContain('Send a user name that ends in bot');
    // The list ends with the token. The agent writes in one chat, so the bot needs no Threaded Mode.
    expect(page.text()).toContain('BotFather answers with a token. Copy it.');
    expect(page.text()).not.toContain('Threaded Mode');
    const steps = page.find((n) => n.tagName === 'OL' && n.className === 'send-list');
    expect(steps?.children.filter((n) => n.tagName === 'LI')).toHaveLength(5);
    expect(steps?.children.at(-1)?.textContent).toBe('BotFather answers with a token. Copy it.');
    expect(page.find((n) => n.id === 'secret-credential-telegram-bot-token')).toBeUndefined();
    expect(page.text()).not.toContain('Connect your account'.concat('Telegram opens'));

    // Stage 2: one field, with no credential id and no badge.
    await page.button('I have the token').fire('click');
    const token = page.byId('secret-credential-telegram-bot-token');
    expect(token.type).toBe('password');
    expect(page.text()).not.toContain('credential:telegram.bot_token');
    expect(page.text()).not.toContain('no value');
    expect(await infoText(page, 'About Bot token')).toContain('The token is stored in the macOS Keychain. The page never shows it again.');
    expect(page.find((n) => n.tagName === 'A' && n.textContent === 'Open BotFather in Telegram')).toBeUndefined();
    token.value = BOT_TOKEN;
    await token.parent?.fire('submit');
    // Saving the token checks the bot with no other click.
    await page.waitForText('Bot @ada_bot connected');
    expect(r.telegram.calls('getMe')).toHaveLength(1);
    expect(await r.secrets.get(TELEGRAM_BOT_TOKEN)).toBe(BOT_TOKEN);
    expect(page.text()).not.toContain('Threaded Mode');

    // Stage 3: the pairing starts by itself, and the link opens the bot with the code.
    await page.waitForText('Waiting for you to press Start in Telegram');
    const code = page.find((n) => n.className === 'pair-code')?.textContent ?? '';
    expect(code).toMatch(/^\d{6}$/);
    const open = link(page, 'Open your bot in Telegram');
    expect(open.getAttribute('href')).toBe(`https://t.me/ada_bot?start=${code}`);
    expect(open.getAttribute('target')).toBe('_blank');
    expect(open.getAttribute('rel')).toBe('noopener noreferrer');
    expect(page.text()).toContain(`Or send this code to @ada_bot: ${code}`);
    expect(page.text()).toContain('Scan it with the camera of your phone, then press Start in Telegram.');

    // The QR code holds the same link: the page draws the matrix of the harness, with a quiet zone.
    const svg = page.find((n) => n.tagName === 'svg' && n.getAttribute('class') === 'qr');
    const expected = qrEncode(`https://t.me/ada_bot?start=${code}`).rows;
    expect(svg?.getAttribute('viewBox')).toBe(`0 0 ${expected.length + 8} ${expected.length + 8}`);
    expect(svg?.getAttribute('role')).toBe('img');
    expect(svg?.getAttribute('aria-label')).toContain('The button "Open your bot in Telegram" does the same.');
    const dark = svg?.children.find((n) => n.tagName === 'path')?.getAttribute('d') ?? '';
    expect(dark.split('M').length - 1).toBe(expected.join('').split('').filter((c) => c === '1').length);
    expect(dark.startsWith(`M${expected[0]!.indexOf('1') + 4} 4h1v1h-1z`)).toBe(true);
    expect(everything(page)).not.toContain(BOT_TOKEN);

    // In Telegram the user presses Start, which sends /start and the code.
    await until(() => r.telegram.calls('getUpdates').length > 0, 'the pairing to poll');
    r.telegram.push(textUpdate(r.telegram, `/start ${code}`));
    await page.waitForText('Your Telegram account is paired.', 6000);
    expect(page.text()).toContain(`Paired with the account ${USER}`);
    expect(page.button('Pair another account')).toBeDefined();
    expect(page.button('Stop using Telegram')).toBeDefined();
    expect(everything(page)).not.toContain(BOT_TOKEN);
  });

  it('pairs at once, whether or not Threaded Mode is on for the bot', async () => {
    const r = await rig({ agentYaml: 'agent_name: Ada\nmodel_login: subscription\n', secrets: { [TELEGRAM_BOT_TOKEN]: BOT_TOKEN } });
    r.telegram.script('getMe', () => ({ ok: true, result: { id: 1, is_bot: true, first_name: 'A', username: 'ada_bot', has_topics_enabled: false } }));
    const page = await settingsPage(r, '/settings/library/integrations/telegram');
    // The token is stored already, so the page checks the bot by itself and the pairing starts by itself.
    await page.waitForText('Waiting for you to press Start in Telegram');
    expect(page.text()).toContain('Bot @ada_bot connected');
    expect(page.text()).not.toContain('Threaded Mode');
    expect(page.find((n) => typeof n.className === 'string' && n.className.includes('topic-note'))).toBeUndefined();
    expect(r.telegram.calls('getMe')).toHaveLength(1);
  });

  it('shows an error of Telegram in plain words, and keeps the token stage open', async () => {
    const r = await rig({ agentYaml: 'agent_name: Ada\nmodel_login: subscription\n' });
    r.telegram.script('getMe', () => ({ ok: false, error_code: 401, description: 'Unauthorized' }));
    const page = await settingsPage(r, '/settings/library/integrations/telegram');
    await page.waitForText('Create the bot');
    await page.button('I have the token').fire('click');
    const token = page.byId('secret-credential-telegram-bot-token');
    token.value = BOT_TOKEN;
    await token.parent?.fire('submit');
    await page.waitForText('Telegram refused the bot token. Copy the token from BotFather again.');
    expect(page.byId('secret-credential-telegram-bot-token').value).toBe('');
    expect(page.byId('part-telegram').textContent).not.toContain('connected');
    expect(r.telegram.calls('getUpdates')).toHaveLength(0);
  });

  it('in the first setup, pairs the account and moves on to the next step by itself', async () => {
    const account: AccountInfo = {};
    const r = await rig({ agentYaml: 'agent_name: Ada\nmodel_login: subscription\n', account });
    const page = await settingsPage(r, '/settings');
    await waitForStep(page, 2, 'The model login');
    await page.button('Sign in with my Claude plan').fire('click');
    await page.waitForText('Waiting for you to sign in');
    account.email = 'user@example.com';
    account.subscriptionType = 'pro';
    r.signIns[0]!.exit(0);
    await waitForStep(page, 3, 'Telegram');
    expect(page.text()).toContain('Chat with your agent from your phone, in Telegram. This is optional.');
    const infoBtn = page.find((n) => n.tagName === 'BUTTON' && n.getAttribute('aria-label') === 'About Telegram');
    expect(infoBtn).toBeDefined();
    await infoBtn?.fire('focus');
    expect(page.text()).toContain('Without Telegram, you chat with the agent in a terminal on this computer.');
    await infoBtn?.fire('blur');
    expect(page.button('Skip for now')).toBeDefined();
    expect(page.text()).not.toContain('default surface');

    await page.button('I have the token').fire('click');
    const token = page.byId('secret-credential-telegram-bot-token');
    token.value = BOT_TOKEN;
    await token.parent?.fire('submit');
    await page.waitForText('Waiting for you to press Start in Telegram');
    // Stage 1 and 2 are one line each now.
    expect(page.text()).toContain('Done: Bot created in BotFather');
    expect(page.text()).toContain('Done: Bot @ada_bot connected');
    expect(page.find((n) => n.id === 'secret-credential-telegram-bot-token')).toBeUndefined();
    const code = page.find((n) => n.className === 'pair-code')?.textContent ?? '';
    await until(() => r.telegram.calls('getUpdates').length > 0, 'the pairing to poll');
    r.telegram.push(textUpdate(r.telegram, `/start ${code}`));

    await waitForStep(page, 4, 'The limits and the models');
    expect(page.find((n) => n.className === 'carried')?.textContent).toContain('Step 3 is done. Your Telegram account is paired with @ada_bot.');
    expect(banners(page)).toEqual([]);
    expect(r.harness.config()?.config.telegramUserId).toBe(USER);
  });
});

describe('the dashboard script', () => {
  it('shows the main card, Needs attention and all summary cards, with text from outside as text', async () => {
    const r = await rig({ agentYaml: `agent_name: ${JSON.stringify(HOSTILE)}\nmodel_login: subscription\n` });
    const now = new Date().toISOString();
    r.harness.store.insertRun({
      missionId: HOSTILE,
      manifestVersion: 1,
      startedAt: now,
      endedAt: now,
      input: HOSTILE,
      toolsCalled: [HOSTILE],
      inputTokens: 1,
      outputTokens: 2,
      costUsd: 0.5,
      status: 'failed',
      error: HOSTILE,
      finalText: '',
    });
    void r.harness.approvals.request({ missionId: SYS_GENERAL, action: 'action:email.send', toolName: HOSTILE, input: {}, note: HOSTILE });
    const page = await runPageScript(r, [COMMON_JS, DASHBOARD_JS]);
    await page.waitForText('Running since');
    // Main card h1 is the agent name, status pill is Running, logo links to Admin, Agent.
    expect(page.find((n) => n.tagName === 'H1')?.textContent).toBe(HOSTILE);
    const logoLink = page.find((n) => n.tagName === 'A' && n.getAttribute('aria-label') === 'Customise the agent');
    expect(logoLink?.getAttribute('href')).toBe('/settings/admin/agent');
    expect(page.text()).toContain('Running');
    // Needs attention card appears because one approval waits.
    expect(page.byId('card-attention').textContent).toContain('1 approval waits. Answer in the chat.');
    // All 6 summary cards are whole links to their Settings sections with no nested links or buttons.
    const expectedCards: [string, string][] = [
      ['card-approvals', '/settings/audit'],
      ['card-missions', '/settings/missions'],
      ['card-cost', '/settings/cost'],
      ['card-runs', '/settings/audit'],
      ['card-memory', '/settings/memory'],
      ['card-library', '/settings/library/tools'],
    ];
    for (const [id, href] of expectedCards) {
      const card = page.byId(id);
      expect(card.tagName, id).toBe('A');
      expect(card.getAttribute('href'), id).toBe(href);
      expect(card.all().some((n) => n.tagName === 'A' || n.tagName === 'BUTTON'), id).toBe(false);
    }
    expect(page.byId('card-runs').textContent).toContain('1 failed today');
    expect(page.byId('card-cost').textContent).toContain('$0.5000');
    // Hostile text is in text nodes, and no element came from it.
    const holders = page.app.all().filter((n) => n.nodeType === 3 && n.textContent.includes('<img src=x onerror=alert(1)>'));
    expect(holders.length).toBeGreaterThanOrEqual(2);
    expect(page.tags.has('img')).toBe(false);
    expect(page.tags.has('script')).toBe(false);
    expect(page.document.title).toBe('Dashboard · ' + HOSTILE);
    // "Updated at" is behind the info control in the main card.
    const infoBtn = page.find((n) => n.tagName === 'BUTTON' && n.getAttribute('aria-label') === 'Dashboard update details');
    expect(infoBtn).toBeDefined();
    await infoBtn?.fire('focus');
    expect(page.text()).toContain('Updated at');
    expect(page.text()).toContain('The page updates every 5 seconds.');
    await infoBtn?.fire('blur');
    r.harness.approvals.cancelAll('test');
  });
});

describe('the Missions section script (§5.2)', () => {
  it('adds a mission, edits it as text, freezes, archives, restores, shares, adds the copy and removes it', async () => {
    const r = await rig({ agentYaml: 'agent_name: Ada\nmodel_login: subscription\n' });
    await r.harness.settle();
    const page = await settingsPage(r, '/settings/missions');
    await page.waitForText('All missions');
    expect(page.text()).toContain('mission-admin');

    await newOf(page, 'New mission').fire('click');
    expect(page.path()).toBe('/settings/missions/new');
    await page.waitForText('From an empty form');
    expect(page.text()).toContain('morning-news');
    page.byId('m-name').value = 'daily-brief';
    page.byId('m-description').value = HOSTILE;
    page.byId('m-instructions').value = 'Write the brief.';
    // The form has no tools: a new mission starts with none, and the page opens its Access tab.
    expect(page.find((n) => String(n.id ?? '').startsWith('m-tool-'))).toBeUndefined();
    await page.button('Create the mission').fire('click');
    await page.waitForText('The mission daily-brief is created. It has no tools yet');
    const m = r.harness.registry.getByName('daily-brief');
    expect(m?.tools).toEqual([]);
    expect(page.path()).toBe(`/settings/missions/${m?.id}/access`);
    await until(() => page.find((n) => n.id === 'access-tool-web-search-action-web-search') !== undefined, 'the Access tab');
    expect(page.byId('access-tool-web-search-action-web-search').value).toBe('off');
    await page.find((n) => n.tagName === 'BUTTON' && n.getAttribute('aria-label') === 'All reads on for tool:web_search')!.fire('click');
    await page.waitForText('Saved for tool:web_search: search: Off to Allowed.');
    expect(r.harness.registry.get(m!.id)?.tools).toEqual(['tool:web_search']);
    expect(page.byId('access-tool-web-search-action-web-search').value).toBe('allowed');
    // The hostile description is text, and no element came from it.
    expect(page.text()).toContain('<img src=x onerror=alert(1)>');
    expect(page.tags.has('img')).toBe(false);
    expect(page.tags.has('script')).toBe(false);

    await link(page, 'Edit as text').fire('click');
    await until(() => page.find((n) => n.id === 'manifest-text') !== undefined, 'the text of the manifest');
    const area = page.byId('manifest-text');
    area.value = area.value.replace(/^description: .*$/m, 'description: Edited as text');
    await page.button('Check and save').fire('click');
    // Version 2 was the change of access above.
    await page.waitForText('Saved. The mission is now version 3.');
    expect(r.harness.registry.get(m!.id)?.description).toBe('Edited as text');

    await page.button('Freeze').fire('click');
    await page.waitForText('The mission is frozen.');
    // Archive asks first, in a dialog of the page.
    await page.button('Archive').fire('click');
    expect(dialogOf(page).textContent).toContain('Archive daily-brief?');
    await inDialog(page, 'Archive').fire('click');
    await page.waitForText('The mission is archived.');
    expect(r.harness.registry.get(m!.id)?.status).toBe('archived');
    await page.button('Restore').fire('click');
    await page.waitForText('The mission is restored.');

    writeFileSync(join(r.root, 'missions', m!.name, 'memory', 'a.md'), 'remember\n');
    await link(page, 'Share and transfer').fire('click');
    await page.waitForText('Download the shared file');
    expect(page.byId('share-manifest')).toMatchObject({ checked: true, disabled: true });
    expect(page.byId('share-skills').checked).toBe(true);
    expect(page.byId('share-memory').checked).toBe(false);
    page.byId('share-memory').checked = true;
    await page.button('Download the shared file').fire('click');
    await page.waitForText('The browser saves daily-brief.mission.zip');
    expect(page.downloads.map((d) => d.name)).toEqual(['daily-brief.mission.zip']);
    const blob = page.downloads[0]!.content as Blob;
    expect(blob).toBeInstanceOf(Blob);
    const shared = Buffer.from(await blob.arrayBuffer());
    expect([...zipContents(shared).keys()]).toContain('memory/a.md');

    // The copy is added under another name. The page shows what is in the file first.
    await link(page, 'Back to the missions').fire('click');
    await page.waitForText('All missions');
    await newOf(page, 'New mission').fire('click');
    await page.waitForText('From a shared file');
    const input = page.byId('import-file');
    // The page sends the chosen file as it is.
    input.files = [new Blob([shared], { type: 'application/zip' })];
    await input.fire('change');
    await page.waitForText('Read it before you add it.');
    expect(page.text()).toContain('The name daily-brief is taken by a mission here.');
    expect(page.text()).toContain('memory/a.md');
    expect(page.byId('import-layer-memory').checked).toBe(true);
    // Each tool of the file has a box for its access, which is not ticked.
    expect(page.byId('import-access-0')).toMatchObject({ checked: false, disabled: false });
    expect(page.byId('import-access').textContent).toContain('search (reads): Allowed in the file.');
    expect(page.find((n) => n.tagName === 'LI' && n.textContent.startsWith('Data'))?.textContent).toContain('not in this file');
    page.byId('import-name').value = 'daily-copy';
    await page.button('Add this mission').fire('click');
    await page.waitForText('The mission daily-copy is added from the shared file. Its id was taken here, so it got a new id. It has no access to any tool');
    const copy = r.harness.registry.getByName('daily-copy');
    expect(copy?.tools).toEqual([]);
    expect(readFileSync(join(r.root, 'missions', copy!.name, 'memory', 'a.md'), 'utf8')).toBe('remember\n');

    await link(page, 'Delete').fire('click');
    await page.waitForText('Deleting the mission deletes:');
    await page.button('Delete the mission').fire('click');
    await until(() => page.find((n) => n.tagName === 'DIALOG') !== undefined, 'the dialog');
    // The button stays disabled until the typed text is the name.
    await type(page.byId('dialog-typed-name'), 'wrong');
    expect(inDialog(page, 'Delete the mission').disabled).toBe(true);
    await type(page.byId('dialog-typed-name'), 'daily-copy');
    expect(inDialog(page, 'Delete the mission').disabled).toBe(false);
    await inDialog(page, 'Delete the mission').fire('click');
    await page.waitForText('The mission daily-copy is deleted.');
    expect(page.path()).toBe('/settings/missions');
    expect(r.harness.registry.getByName('daily-copy')).toBeUndefined();
  });

  it('sets the access of a mission in the Access tab: asks before Allowed for a changing operation, saves a note and applies a shortcut', async () => {
    const r = await rig({ agentYaml: 'agent_name: Ada\nmodel_login: subscription\n', before: (root) => void copyExampleTool(join(root, 'library', 'tools')) });
    await r.harness.settle();
    const m = r.harness.registry.create({ name: 'runner', description: 'Runs things', triggers: [{ use: 'trigger:chat' }], tools: [], context: { instructions: 'x' }, signals: [], gates: [] });
    let asked = '';
    let answer = false;
    const page = await settingsPage(r, `/settings/missions/${m.id}/access`, {
      confirm: (text: string) => {
        asked = text;
        return answer;
      },
    });
    await page.waitForText('Own tools');
    expect(page.text()).toContain('Built-in tools');
    // The name of a tool leads to its page in the library.
    expect(link(page, 'tool:word_count').getAttribute('href')).toBe('/settings/library/tools/word_count');
    // A command always asks, so its control has no Allowed.
    const shellStates = page.byId('access-tool-shell-action-shell-run').all().filter((n) => n.tagName === 'OPTION').map((n) => n.textContent);
    expect(shellStates).toEqual(['Off', 'Ask']);

    const save = () => page.byId('access-tool-word-count-action-text-save-count');
    save().value = 'allowed';
    await save().fire('change');
    await until(() => asked !== '', 'the question');
    expect(asked).toContain('This change lets action:text.save_count run with no approval.');
    expect(r.harness.registry.get(m.id)?.tools).toEqual([]);
    await until(() => save().value === 'off', 'the control back to Off');

    asked = '';
    answer = true;
    save().value = 'allowed';
    await save().fire('change');
    await page.waitForText('Saved for tool:word_count: save_count: Off to Allowed. The tool is now in the list of tools of the mission. action:text.save_count now runs with no approval.');
    expect(r.harness.registry.get(m.id)?.gates).toEqual([{ use: 'gate:allow', for: 'action:text.save_count' }]);

    save().value = 'ask';
    await save().fire('change');
    await page.waitForText('save_count: Allowed to Ask');
    page.byId('access-note-tool-word-count-action-text-save-count').value = 'Show me the count first.';
    await page.button('Save the note').fire('click');
    await page.waitForText('the note is now "Show me the count first."');
    expect(r.harness.registry.get(m.id)?.gates).toEqual([{ use: 'gate:require_approval', for: 'action:text.save_count', note: 'Show me the count first.' }]);

    await page.find((n) => n.tagName === 'BUTTON' && n.getAttribute('aria-label') === 'All off for tool:word_count')!.fire('click');
    await page.waitForText('Every operation is off, so the tool left the list of tools of the mission.');
    expect(r.harness.registry.get(m.id)).toMatchObject({ tools: [], gates: [] });
  });

  it('shows the access of a system mission whose manifest is code, and offers no control to change it', async () => {
    const r = await rig({ agentYaml: 'agent_name: Ada\nmodel_login: subscription\n' });
    await r.harness.settle();
    const page = await settingsPage(r, '/settings/missions/sys-chat');
    await page.waitForText('This system mission is part of the program. The page shows its access and changes nothing of it.');
    expect(page.find((n) => n.tagName === 'A' && String(n.className).includes('tab'))?.textContent).toBe('Access');
    const selects = page.app.all().filter((n) => n.tagName === 'SELECT' && String(n.id).startsWith('access-'));
    expect(selects.length).toBeGreaterThan(0);
    expect(selects.every((n) => n.disabled)).toBe(true);
    expect(page.find((n) => n.tagName === 'BUTTON' && (n.getAttribute('aria-label') ?? '').startsWith('All off for'))).toBeUndefined();
  });
});

describe('the Cost center and Audit scripts (§5.6, §5.7)', () => {
  it('shows the totals, the bars and the runs, says what is left out, and gives the CSV file', async () => {
    const r = await rig({ agentYaml: 'agent_name: Ada\nmodel_login: subscription\n' });
    const now = new Date().toISOString();
    const row = { missionId: SYS_GENERAL, manifestVersion: 1, startedAt: now, endedAt: now, toolsCalled: [], inputTokens: 1000, outputTokens: 200, status: 'success' as const, finalText: 'ok' };
    r.harness.store.insertRun({ ...row, input: HOSTILE, costUsd: 0.75, model: 'claude-a' });
    r.harness.store.insertRun({ ...row, input: 'old', costUsd: 0.25 });
    const page = await settingsPage(r, '/settings/cost');
    await page.waitForText('Most expensive runs');
    expect(page.text()).toContain('These are estimates, not charges.');
    expect(page.byId('cost-totals').textContent).toContain('$1.00');
    expect(page.byId('cost-models').textContent).toContain('claude-a');
    expect(page.byId('cost-models').textContent).toContain('model not recorded');
    expect(page.text()).toContain('A model call that ends before its result arrives has no cost from the SDK, so it counts as 0.');
    expect(page.text()).toContain('1 run(s) of this period were written before version 0.2.4.');
    expect(page.tags.has('rect')).toBe(true);
    await page.button('Download the runs as CSV').fire('click');
    await page.waitForText('with 2 run(s).');
    expect(page.downloads[0]?.name).toMatch(/^runs-\d{4}-\d{2}-\d{2}-to-\d{4}-\d{2}-\d{2}\.csv$/);
    expect(page.downloads[0]?.content).toContain('claude-a');
    expect(page.tags.has('img')).toBe(false);
  });

  it('shows the log, a run with its detail, the record of changes and the observability part', async () => {
    const r = await rig({ agentYaml: 'agent_name: Ada\nmodel_login: subscription\n' });
    const now = new Date().toISOString();
    const id = r.harness.store.insertRun({
      missionId: SYS_GENERAL,
      manifestVersion: 1,
      startedAt: now,
      endedAt: now,
      input: 'what is new',
      toolsCalled: ['WebSearch'],
      inputTokens: 1,
      outputTokens: 2,
      costUsd: 0.5,
      status: 'failed',
      error: HOSTILE,
      finalText: '',
      resultMs: 1200,
      answerMs: 1500,
    });
    r.harness.recordChange({ source: 'settings', section: 'admin', action: 'configure', target: 'agent_name', summary: 'Set agent_name to "Eve".' });
    const page = await settingsPage(r, '/settings/audit');
    await page.waitForText('Set agent_name to "Eve".');
    expect(page.byId('audit-runs').textContent).toContain('what is new');
    expect(page.byId('audit-approvals').textContent).toContain('No action waits for your answer.');
    expect(page.byId('audit-logfile').textContent).toContain('There is no log file.');

    await link(page, MA_TIME(page, now)).fire('click');
    expect(page.path()).toBe(`/settings/audit/run/${id}`);
    await page.waitForText(`Run ${id} of agent`);
    expect(page.text()).toContain('WebSearch');
    expect(page.text()).toContain('<img src=x onerror=alert(1)>');
    expect(page.tags.has('img')).toBe(false);

    await link(page, 'Back to the log').fire('click');
    await page.waitForText('Log of the harness');
    await link(page, 'Observability').fire('click');
    await page.waitForText('Answer times and failures, last 30 days');
    expect(page.byId('health-missions').textContent).toContain('1500 ms');
    expect(page.byId('health-errors').textContent).toContain('<img src=x');
  });
});

/** The text that MA.time shows for a time, read from the first link of the runs table. */
function MA_TIME(page: Awaited<ReturnType<typeof runPageScript>>, _iso: string): string {
  const a = page.byId('audit-runs').all().find((n) => n.tagName === 'A');
  if (a === undefined) throw new Error('No run link.');
  return a.textContent;
}

/** The select of one operation of one mission in the Access part of a tool or a server. */
function accessSelect(page: Page, mission: string, label: string): FakeNode {
  const n = page.find((x) => x.tagName === 'SELECT' && x.getAttribute('aria-label') === `Access of ${mission} to ${label}`);
  if (n === undefined) throw new Error(`No access select for ${mission} and ${label}. The page says: ${page.text().slice(0, 600)}`);
  return n;
}

/** A shortcut button of one mission in the Access part. */
function shortcut(page: Page, text: string, mission: string): FakeNode {
  const n = page.find((x) => x.tagName === 'BUTTON' && x.getAttribute('aria-label') === `${text} for ${mission}`);
  if (n === undefined) throw new Error(`No shortcut ${text} for ${mission}.`);
  return n;
}

describe('the Tools page of the Library (§5.4)', () => {
  it('lists the tools, adds the example from a folder after the typed id, sets its access, sets its credential, shares, archives and removes it', async () => {
    const r = await rig({ agentYaml: 'agent_name: Ada\nmodel_login: subscription\n', before: (root) => void copyExampleTool(pathsFor(root).toolsDir, 'word_count') });
    await r.harness.settle();
    const m = r.harness.registry.create({ name: 'counter', description: 'Counts', triggers: [{ use: 'trigger:chat' }], tools: [], context: { instructions: 'x' }, signals: [], gates: [] });
    const page = await settingsPage(r, '/settings/library/tools');
    await page.waitForText('word_count');
    expect(page.find((n) => n.tagName === 'A' && n.getAttribute('href') === '/settings/library/tools/word_count')).toBeDefined();
    expect(page.text()).toContain('web_search');
    expect(page.text()).toContain('built in');
    expect(page.text()).toContain('Triggers');
    expect(page.text()).toContain('The agent does not run as the service, so this page cannot restart it.');
    // The side bar: Missions, Memory, Cost center and Audit, then the Library group, then Admin.
    const nav = page.app.all().filter((n) => n.tagName === 'A' && typeof n.className === 'string' && n.className.includes('nav-item')).map((n) => n.textContent);
    expect(nav.slice(0, 7)).toEqual(['Missions', 'Memory', 'Cost center', 'Audit', 'Tools', 'MCP servers', 'Integrations']);
    expect(page.find((n) => n.tagName === 'A' && n.getAttribute('aria-current') === 'page')?.getAttribute('href')).toBe('/settings/library/tools');
    // The MCP servers have their own page now: the list of tools has no card for them.
    expect(page.find((n) => n.tagName === 'SECTION' && n.id === 'tools-mcp')).toBeUndefined();

    // Add a copy of the example under another name from a folder: the page shows the warning and the files first.
    const src = join(r.tmp, 'src', 'letters');
    const { cpSync } = await import('node:fs');
    cpSync(EXAMPLE_TOOL_DIR, src, { recursive: true });
    writeFileSync(join(src, 'tool.json'), readFileSync(join(src, 'tool.json'), 'utf8').replace('tool:word_count', 'tool:letters').replace('credential:word_count.key', 'credential:letters.key'));
    expect(newOf(page, 'New tool').tagName).toBe('A');
    await newOf(page, 'New tool').fire('click');
    await page.waitForText('From a folder on this computer');
    expect(page.path()).toBe('/settings/library/tools/new');
    page.byId('tool-folder').value = src;
    await page.button('Show what will be copied').fire('click');
    await page.waitForText('This is code.');
    expect(page.text()).toContain('with the same access as the agent');
    expect(page.text()).toContain('index.mjs');
    expect(page.text()).toContain('library/tools/letters');
    page.byId('tool-confirm-id').value = 'tool:wrong';
    await page.button('Add this tool').fire('click');
    await page.waitForText('Type the id of the tool, tool:letters, to add it.');
    page.byId('tool-confirm-id').value = 'tool:letters';
    await page.button('Add this tool').fire('click');
    await page.waitForText('The tool tool:letters is added to library/tools/letters.');
    expect(page.path()).toBe('/settings/library/tools/letters');
    expect(page.text()).toContain('Waits for a restart.');
    // A tool that is not loaded yet cannot be given to a mission.
    await page.waitForText('The tool is not loaded yet. You can give it to missions after the restart that loads it.');
    expect(accessSelect(page, 'counter', 'count').disabled).toBe(true);
    expect(page.find((n) => n.tagName === 'BUTTON' && n.textContent === 'Save the access')).toBeUndefined();

    // The loaded example: every operation starts Off. A shortcut sets the selects, and Save writes the manifest.
    await link(page, 'Back to the tools').fire('click');
    await page.waitForText('word_count');
    await page.find((n) => n.tagName === 'A' && n.getAttribute('href') === '/settings/library/tools/word_count')!.fire('click');
    await page.waitForText('Missions with access');
    expect(page.text()).toContain('action:text.save_count');
    expect(page.path()).toBe('/settings/library/tools/word_count');
    expect(accessSelect(page, 'counter', 'count').value).toBe('off');
    expect(accessSelect(page, 'counter', 'save_count').value).toBe('off');
    // The choices are Off, Ask and Allowed.
    expect(accessSelect(page, 'counter', 'save_count').all().filter((n) => n.tagName === 'OPTION').map((n) => n.textContent)).toEqual(['Off', 'Ask', 'Allowed']);
    await shortcut(page, 'All on, changes ask', 'counter').fire('click');
    expect(accessSelect(page, 'counter', 'count').value).toBe('allowed');
    expect(accessSelect(page, 'counter', 'save_count').value).toBe('ask');
    await page.button('Save the access').fire('click');
    await page.waitForText('The access is saved.');
    expect(page.text()).toContain('counter: count: Off to Allowed, save_count: Off to Ask');
    const given = r.harness.registry.get(m.id)!;
    expect(given.tools).toEqual(['tool:word_count']);
    expect(given.gates).toEqual([{ use: 'gate:allow', for: 'action:text.count' }, { use: 'gate:require_approval', for: 'action:text.save_count' }]);

    // Allowed for an operation that changes something asks first. No keeps the manifest.
    // The click waits for the dialog, so the test answers the dialog before it waits for the click.
    accessSelect(page, 'counter', 'save_count').value = 'allowed';
    let saving = page.button('Save the access').fire('click');
    await until(() => page.find((n) => n.tagName === 'DIALOG') !== undefined, 'the dialog');
    expect(dialogOf(page).textContent).toContain('runs these operations without asking you, and each one changes something: action:text.save_count');
    await inDialog(page, 'Cancel').fire('click');
    await saving;
    await page.waitForText('counter: not saved.');
    expect(r.harness.registry.get(m.id)?.version).toBe(given.version);
    saving = page.button('Save the access').fire('click');
    await until(() => page.find((n) => n.tagName === 'DIALOG') !== undefined, 'the dialog');
    await inDialog(page, 'Allow').fire('click');
    await saving;
    await page.waitForText('counter: save_count: Ask to Allowed');
    expect(r.harness.registry.get(m.id)?.gates).toContainEqual({ use: 'gate:allow', for: 'action:text.save_count' });

    // All off removes the tool and its gates. All reads on gives it again, with the change off.
    await shortcut(page, 'All off', 'counter').fire('click');
    await page.button('Save the access').fire('click');
    await page.waitForText('counter: count: Allowed to Off, save_count: Allowed to Off');
    expect(r.harness.registry.get(m.id)?.tools).toEqual([]);
    expect(r.harness.registry.get(m.id)?.gates).toEqual([]);
    await shortcut(page, 'All reads on', 'counter').fire('click');
    await page.button('Save the access').fire('click');
    await page.waitForText('counter: count: Off to Allowed');
    expect(r.harness.registry.get(m.id)?.tools).toEqual(['tool:word_count']);
    expect(r.harness.registry.get(m.id)?.gates).toEqual([{ use: 'gate:allow', for: 'action:text.count' }]);

    await link(page, 'Credentials').fire('click');
    await until(() => page.find((n) => n.id === 'tool-cred-0') !== undefined, 'the credential field');
    expect(await infoText(page, 'About Credentials')).toContain('The values go to the macOS Keychain.');
    page.byId('tool-cred-0').value = 'word-count-browser-test-value';
    await page.button('Save the value').fire('click');
    await page.waitForText('The value of credential:word_count.key is stored in the Keychain.');
    expect(await r.secrets.get('credential:word_count.key')).toBe('word-count-browser-test-value');
    expect(everything(page)).not.toContain('word-count-browser-test-value');

    await link(page, 'Share and transfer').fire('click');
    await page.waitForText('Moves the tool to another agent in two steps.');
    await page.button('Download the shared file').fire('click');
    await page.waitForText('The browser saves word_count.tool.zip');
    expect(page.downloads.map((d) => d.name)).toEqual(['word_count.tool.zip']);

    // The archive takes the tool and its gates from the missions first.
    await link(page, 'Archive').fire('click');
    await page.waitForText('These missions lose their access to the tool, and its gates go from their manifests: counter.');
    await page.button('Archive the tool').fire('click');
    await inDialog(page, 'Archive').fire('click');
    await page.waitForText('The tool tool:word_count is archived. It was removed from counter first.');
    expect(r.harness.registry.get(m.id)?.tools).toEqual([]);
    expect(r.harness.registry.get(m.id)?.gates).toEqual([]);
    await link(page, 'Restore').fire('click');
    await page.waitForText('Restore the tool');
    expect(await infoText(page, 'About Restore')).toContain('Restore moves the folder back');
    await page.button('Restore the tool').fire('click');
    await page.waitForText('The tool tool:word_count is back in library/tools/.');

    // Give it to the mission again, then delete it: the page asks to remove it from the mission first.
    await link(page, 'Access').fire('click');
    await page.waitForText('Save the access');
    expect(await infoText(page, 'About Access')).toContain('Every operation of a new tool starts Off.');
    await shortcut(page, 'All reads on', 'counter').fire('click');
    await page.button('Save the access').fire('click');
    await page.waitForText('counter: count: Off to Allowed');
    await link(page, 'Delete').fire('click');
    await page.waitForText('These missions list the tool: counter.');
    await page.button('Delete the tool').fire('click');
    await type(page.byId('dialog-typed-name'), 'tool:word_count');
    await inDialog(page, 'Delete the tool').fire('click');
    await until(() => dialogOf(page).textContent.includes('is listed by counter'), 'the refusal in the dialog');
    page.byId('dialog-tool-also').checked = true;
    await inDialog(page, 'Delete the tool').fire('click');
    await page.waitForText('The tool tool:word_count is deleted. It was removed from counter first.');
    expect(page.find((n) => n.tagName === 'DIALOG')).toBeUndefined();
    expect(r.harness.registry.get(m.id)?.tools).toEqual([]);
    expect(r.harness.registry.get(m.id)?.gates).toEqual([]);
  });

  it('opens the pages of the Library at the addresses of earlier versions, and writes the new address', async () => {
    const r = await rig({ agentYaml: 'agent_name: Ada\nmodel_login: subscription\n', before: (root) => void copyExampleTool(pathsFor(root).toolsDir, 'word_count') });
    await r.harness.settle();
    const cases: [string, string, string][] = [
      ['/settings/tools', 'word_count', '/settings/library/tools'],
      ['/settings/tools/word_count/missions', 'Missions with access', '/settings/library/tools/word_count/missions'],
      ['/settings/library', 'word_count', '/settings/library/tools'],
      ['/settings/integrations', 'Model login', '/settings/library/integrations'],
      ['/settings/integrations/mcp', 'Connect an MCP server', '/settings/library/mcp/new'],
      ['/settings/library/mcp', 'No server is connected.', '/settings/library/mcp'],
    ];
    for (const [from, text, to] of cases) {
      const replaced: string[] = [];
      const page = await settingsPage(r, from, { history: { pushState: () => undefined, replaceState: (_s: unknown, _t: string, path: string) => void replaced.push(path) } });
      await page.waitForText(text);
      expect(replaced.length === 0 ? from : replaced[replaced.length - 1], from).toBe(to);
    }
  });
});

/** A tab of a page by its text. */
function tab(page: Awaited<ReturnType<typeof runPageScript>>, text: string) {
  const n = page.find((x) => x.tagName === 'A' && x.textContent === text && typeof x.className === 'string' && x.className.split(' ').includes('tab'));
  if (n === undefined) throw new Error(`No tab "${text}".`);
  return n;
}

describe('the MCP servers page of the Library (§5.5)', () => {
  it('connects a command server after the warnings and the typed name, reads its tools, marks one, sets a credential, gives it to a mission and removes it', async () => {
    const r = await rig({ agentYaml: 'agent_name: Ada\nmodel_login: subscription\n' });
    await r.harness.settle();
    const m = r.harness.registry.create({ name: 'keeper', description: 'Keeps notes', triggers: [{ use: 'trigger:chat' }], tools: [], context: { instructions: 'x' }, signals: [], gates: [] });
    const dir = join(r.tmp, 'notes');
    const { mkdirSync } = await import('node:fs');
    mkdirSync(dir);
    const page = await settingsPage(r, '/settings/library/mcp');
    await page.waitForText('No server is connected.');
    await newOf(page, 'New MCP server').fire('click');
    await page.waitForText('Connect an MCP server');
    expect(page.path()).toBe('/settings/library/mcp/new');
    // The three warnings and the note about a sign-in.
    expect(page.text()).toContain('runs on this computer with the access of your own account');
    expect(page.text()).toContain('can write them to mislead the model');
    expect(await infoText(page, 'About Connect an MCP server')).toContain('(OAuth) is not supported');
    page.byId('mcp-kind-address').checked = true;
    await page.byId('mcp-kind-address').fire('change');
    await page.waitForText('receives everything that the model sends to its tools');
    page.byId('mcp-kind-command').checked = true;
    await page.byId('mcp-kind-command').fire('change');
    await until(() => page.find((n) => n.id === 'mcp-command') !== undefined, 'the command field');

    page.byId('mcp-name').value = 'notes';
    page.byId('mcp-command').value = process.execPath;
    page.byId('mcp-args').value = [STDIO_SERVER, '--dir', dir].join('\n');
    page.byId('mcp-env').value = 'NOTES_KEY';
    await page.button('Connect the server').fire('click');
    await page.waitForText('Type the name of the connection, notes, to connect it.');
    page.byId('mcp-confirm').value = 'notes';
    await page.button('Connect the server').fire('click');
    await page.waitForText('The server notes is connected. Enter the values of its credentials, then read its tools.');
    expect(page.path()).toBe('/settings/library/mcp/notes/credentials');
    page.byId('mcp-cred-0').value = 'notes-browser-test-value-1234';
    await page.button('Save the value').fire('click');
    await page.waitForText('The value of NOTES_KEY is stored in the Keychain.');
    expect(await r.secrets.get('credential:mcp_notes.notes_key')).toBe('notes-browser-test-value-1234');
    expect(everything(page)).not.toContain('notes-browser-test-value-1234');

    await page.button('Read the tools again').fire('click');
    await page.waitForText('The agent read 2 tool(s).');
    await tab(page, 'Tools').fire('click');
    await page.waitForText('The server says it only reads.');
    expect(page.text()).toContain('action:mcp_notes.write_note');
    page.byId('mcp-mark-0').value = 'read';
    await page.button('Save the marks').fire('click');
    await page.waitForText('Saved: read_note as read.');
    expect(r.harness.catalogs.tools.findOperation('mcp__mcp_notes__read_note')?.operation.effect).toBe('read');

    // A mark is a label: it does not let a call run without asking.
    expect(await infoText(page, 'About Tools')).toContain('It is a label: it does not let a call run without asking.');

    // Access: every tool starts Off. All reads on uses the marks: read_note is Allowed, write_note stays Off.
    await tab(page, 'Access').fire('click');
    await page.waitForText('Save the access');
    expect(await infoText(page, 'About Access')).toContain('Every operation of a new tool starts Off.');
    expect(accessSelect(page, 'keeper', 'read_note').value).toBe('off');
    await shortcut(page, 'All reads on', 'keeper').fire('click');
    expect(accessSelect(page, 'keeper', 'read_note').value).toBe('allowed');
    expect(accessSelect(page, 'keeper', 'write_note').value).toBe('off');
    accessSelect(page, 'keeper', 'write_note').value = 'ask';
    await page.button('Save the access').fire('click');
    await page.waitForText('The access is saved.');
    expect(page.text()).toContain('keeper: read_note: Off to Allowed, write_note: Off to Ask');
    expect(r.harness.registry.get(m.id)?.tools).toEqual(['tool:mcp_notes']);
    expect(r.harness.registry.get(m.id)?.gates).toEqual([
      { use: 'gate:allow', for: 'action:mcp_notes.read_note' },
      { use: 'gate:require_approval', for: 'action:mcp_notes.write_note' },
    ]);
    expect(page.text()).toContain('Missions with access: keeper');

    // A server that a mission lists: the page asks first, in a dialog.
    await page.button('Disable').fire('click');
    expect(dialogOf(page).textContent).toContain('These missions do not start a run until you enable it: keeper.');
    await inDialog(page, 'Disable').fire('click');
    await page.waitForText('The server notes is disabled.');
    await page.button('Enable').fire('click');
    await page.waitForText('The server notes is enabled.');

    // The grid of servers shows the kind and links to the page. The grid of tools has no tile for it.
    await link(page, 'Back to the MCP servers').fire('click');
    await page.waitForText('1 connected');
    const notesTile = page.find((n) => n.tagName === 'A' && n.getAttribute('href') === '/settings/library/mcp/notes');
    expect(notesTile?.textContent).toContain('command');
    const tools = await settingsPage(r, '/settings/library/tools');
    await tools.waitForText('web_search');
    expect(tools.text()).not.toContain('mcp_notes');

    await notesTile!.fire('click');
    await page.waitForText('Missions with access: keeper');
    await tab(page, 'Delete').fire('click');
    await page.waitForText('These missions list the server: keeper.');
    await page.button('Delete the server').fire('click');
    await type(page.byId('dialog-typed-name'), 'notes');
    await inDialog(page, 'Delete the server').fire('click');
    await until(() => dialogOf(page).textContent.includes('Choose "also remove it from these missions"'), 'the refusal in the dialog');
    page.byId('dialog-mcp-also').checked = true;
    await inDialog(page, 'Delete the server').fire('click');
    await page.waitForText('The server notes is deleted. It was removed from keeper first.');
    expect(page.path()).toBe('/settings/library/mcp');
    // The tool and its gates are gone from the mission.
    expect(r.harness.registry.get(m.id)?.tools).toEqual([]);
    expect(r.harness.registry.get(m.id)?.gates).toEqual([]);
  });

  it('shows the names and descriptions of a server as text', async () => {
    const r = await rig({ agentYaml: 'agent_name: Ada\nmodel_login: subscription\n' });
    await r.harness.settle();
    const { mkdirSync } = await import('node:fs');
    const paths = r.harness.paths;
    mkdirSync(paths.mcpServersDir, { recursive: true });
    const at = '2026-11-28T10:00:00.000Z';
    writeFileSync(paths.mcpServerFile('hostile'), JSON.stringify({
      mcp_format: 1, name: 'hostile', enabled: true, transport: 'address', url: 'https://example.com/mcp', headers: [],
      tools: [{ name: 'x_tool', description: HOSTILE, input_schema: { title: HOSTILE }, read_only_hint: false, effect: 'change' }],
      tools_read_at: at, read_error: HOSTILE, read_tried_at: '2026-11-28T11:00:00.000Z', created_at: at, changed_at: at,
    }));
    await r.harness.mcp.reload();
    const page = await settingsPage(r, '/settings/library/mcp/hostile/tools');
    await page.waitForText('x_tool');
    expect(page.text()).toContain(HOSTILE);
    expect(page.tags.has('img')).toBe(false);
    expect(page.tags.has('script')).toBe(false);
  });
});

describe('the Memory section script (§5.3)', () => {
  it('edits core memory, adds a hostile note that stays text, edits, archives, restores, moves and deletes it, and clears the memory', async () => {
    const r = await rig({ agentYaml: 'agent_name: Ada\nmodel_login: subscription\n' });
    await r.harness.settle();
    const m = r.harness.registry.create({ name: 'notes', description: 'd', triggers: [{ use: 'trigger:chat' }], tools: [], context: { instructions: 'x' }, signals: [], gates: [] });
    r.harness.registry.create({ name: 'other', description: 'd', triggers: [{ use: 'trigger:chat' }], tools: [], context: { instructions: 'x' }, signals: [], gates: [] });
    const page = await settingsPage(r, '/settings/memory/edit');
    await page.waitForText('Save core memory');
    page.byId('core-text').value = Array.from({ length: 51 }, (_, i) => 'fact ' + i).join('\n');
    await page.byId('core-text').fire('input');
    expect(page.text()).toContain('51 of 50 lines.');
    await page.button('Save core memory').fire('click');
    await page.waitForText('Core memory would have 51 lines.');
    page.byId('core-text').value = 'The user is Ada.';
    await page.button('Save core memory').fire('click');
    await page.waitForText('Core memory is saved.');

    await link(page, 'notes').fire('click');
    await page.waitForText('The index of notes');
    await newOf(page, 'New note').fire('click');
    page.byId('note-file').value = 'web.md';
    page.byId('note-name').value = 'From the web';
    page.byId('note-description').value = 'A page it read';
    page.byId('note-type').value = 'reference';
    page.byId('note-body').value = HOSTILE;
    await page.button('Add the note').fire('click');
    await page.waitForText('The note web.md is added, with its line in the index.');
    expect(page.text()).toContain('- [From the web](web.md): A page it read');
    await menuAction(page, 'web.md', 'Edit');
    await until(() => page.find((n) => n.id === 'note-text') !== undefined, 'the editor');
    expect(page.byId('note-text').value).toContain(HOSTILE);
    expect(page.tags.has('img')).toBe(false);
    expect(page.tags.has('script')).toBe(false);
    page.byId('note-line').value = '- [From the web](web.md): checked by hand';
    await page.button('Save the note').fire('click');
    await page.waitForText('The note web.md and its index line are saved.');

    await menuAction(page, 'web.md', 'Archive');
    await page.waitForText('The note web.md is archived.');
    expect(page.text()).toContain('Archived notes');
    await menuAction(page, 'web.md', 'Restore');
    await page.waitForText('The note web.md is restored, with its index line.');
    await menuAction(page, 'web.md', 'Download');
    await until(() => page.downloads.length === 1, 'the download');
    expect(page.downloads[0]?.name).toBe('web.md');

    const other = r.harness.registry.getByName('other')!;
    writeFileSync(join(r.root, 'missions', m.name, 'memory', 'gone.md'), 'old\n');
    await menuAction(page, 'web.md', 'Move to another mission');
    page.byId('dialog-move-to').value = other.id;
    await inDialog(page, 'Move').fire('click');
    await page.waitForText('The note web.md is moved with its index line.');
    expect(page.find((n) => n.tagName === 'DIALOG')).toBeUndefined();

    // Delete asks first, in a dialog. Cancel keeps the note.
    await menuAction(page, 'gone.md', 'Delete');
    expect(dialogOf(page).textContent).toContain('Delete gone.md?');
    await inDialog(page, 'Cancel').fire('click');
    expect(readFileSync(join(r.root, 'missions', m.name, 'memory', 'gone.md'), 'utf8')).toBe('old\n');
    await menuAction(page, 'gone.md', 'Delete');
    await inDialog(page, 'Delete').fire('click');
    await page.waitForText('The note gone.md is deleted, with its index line.');
    expect(readFileSync(join(r.root, 'missions', other.name, 'memory', 'MEMORY.md'), 'utf8')).toBe('- [From the web](web.md): checked by hand\n');

    writeFileSync(join(r.root, 'missions', m.name, 'memory', 'left.md'), 'x');
    await page.button('Clear the memory').fire('click');
    await page.waitForText('Type the name of the mission, notes, to clear its memory.');
    page.byId('clear-name').value = 'notes';
    await page.button('Clear the memory').fire('click');
    await page.waitForText('The memory is cleared: 1 file(s) removed.');
  });
});
