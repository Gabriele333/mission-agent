import { execFile, spawn } from 'node:child_process';
import { existsSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { parseArgs } from 'node:util';
import { ConfigError, defaultConfig, initRootFolder, loadConfig, writeConfig } from '../config/index.js';
import { createMemoryStore, openStore, openStoreReadOnly } from '../db/index.js';
import {
  createHarness,
  END_PAGE_SESSIONS_PATH,
  HarnessAlreadyRunningError,
  pauseReason,
  readPause,
  SECRETS_REFRESH_PATH,
  SECRETS_REQUIRED_PATH,
  STATUS_PATH,
  type Harness,
  type HarnessOptions,
  type HarnessStatus,
} from '../harness/index.js';
import { findLibraryMission, LibraryMissingError, readLibrary } from '../library/index.js';
import {
  accessLines,
  convertLegacy,
  createMissionRegistry,
  ManifestValidationError,
  CODE_MANIFESTS,
  MissionNotFoundError,
  SystemMissionError,
} from '../manifest/index.js';
import { alwaysAsks } from '../safety/index.js';
import { attachPages, DASHBOARD_PATH, SETTINGS_PATH } from '../pages/index.js';
import { DEFAULT_ROOT, pathsFor, type Paths } from '../paths.js';
import { libraryDir, programDir, programVersion } from '../program.js';
import { loginHelp, shippedClaudeBinary } from '../run/index.js';
import { INSTALL_COMMAND } from '../maintenance/files.js';
import { selfHeal } from '../maintenance/heal.js';
import { lockHolder } from '../maintenance/journal.js';
import { homeOfProgram, layoutFor } from '../maintenance/layout.js';
import {
  createKeychainStore,
  InvalidCredentialIdError,
  KeychainUnavailableError,
  MODEL_API_KEY,
  secretDelete,
  secretList,
  secretSet,
  TELEGRAM_BOT_TOKEN,
  terminalIo,
  type TerminalInput,
} from '../secrets/index.js';
import { createPageSessions, isServerAlive, pageUrl, readServerFile, serverUrl, type ServerInfo } from '../server/index.js';
import {
  installService,
  ServiceError,
  servicePlan,
  serviceStatus,
  uninstallService,
  type ServiceOptions,
  type ServicePlan,
} from '../service/index.js';
import { shellQuote } from '../shell.js';
import { GROUP_TITLES, openChecks, runSystemChecks, type CheckGroup, type SystemCheck } from '../system/index.js';
import { ChatClientError, runChatClient } from '../surfaces/terminal/index.js';
import type { AgentConfig, SecretStore } from '../types.js';
import { checkForRelease, type CommandRunner, type ReleaseCheck } from '../update/index.js';
import { codeCatalog, librarySkillsFromFiles, readMissionsFromFiles, requiredFromFiles } from './offline.js';
import { clientSecretId, readAccounts, refreshTokenId } from '../integrations/google/accounts.js';

/** The `mission-agent` program (§A.5, §J.3). `main` returns the exit code. */

export interface CliIo {
  stdout: NodeJS.WritableStream;
  stderr: NodeJS.WritableStream;
  stdin?: TerminalInput;
  /** Default: the Keychain store. */
  secretStore?: () => SecretStore;
  /** Default: `createHarness`. */
  createHarness?: (options: HarnessOptions) => Harness;
  /** Resolves with the name of the signal that ends `start`. Default: SIGINT or SIGTERM. */
  waitForSignal?: () => Promise<string>;
  /** Opens an address in the browser. Default: the macOS `open` command. */
  openUrl?: (url: string) => Promise<void>;
  /**
   * Why no browser can open on a screen now, such as an SSH session, or undefined. Default: reads
   * the environment and the owner of /dev/console. For tests.
   */
  screenProblem?: () => string | undefined;
  /** Replaces parts of the service options, such as the launchctl runner. For tests. */
  serviceOptions?: Omit<ServiceOptions, 'root'>;
  /** The folder of the installed program. Default: the one that holds this module. */
  programDir?: string;
  /** The folder of the mission library. Default: `mission-library/` in the program folder. */
  libraryDir?: string;
  /** Runs `git`, `npm` and `node` for the release check and the update. Default: the real programs. */
  runCommand?: CommandRunner;
  /** Looks for a newer release once a day while `start` runs. Default: `checkForRelease`. */
  releaseCheck?: () => Promise<ReleaseCheck>;
  /**
   * The home folder of the installed program. Default: the parent of the program folder, when
   * that is `<home>/app`. Null: the program is a development copy.
   */
  home?: string | null;
  /** Runs the maintenance program with this terminal and returns its exit code. For tests. */
  runMaintenance?: (mainPath: string, args: string[]) => Promise<number>;
}

/** An expected error: its message is printed without a stack trace. */
class CliError extends Error {
  constructor(
    message: string,
    readonly exitCode = 1,
  ) {
    super(message);
    this.name = 'CliError';
  }
}

const USAGE = `Usage: mission-agent <command> [options]

Commands:
  start [--no-open]           Run the harness in the foreground until Ctrl+C. When the agent is set up
                              and no page of it is open, it opens the dashboard once. With --no-open,
                              it opens nothing at this start.
  init --name <agent name>    Create the root folder and a first agent.yaml.
       [--surface terminal|telegram] [--telegram-user-id <id>] [--login subscription|api_key]
                              --login is the model login. Default: subscription, your own Claude plan.
  chat                        Chat with the running harness in this terminal.
  status                      Show whether the harness runs, whether it is paused, and the missions.
  secret set <id>             Store a credential. The value is asked with hidden input.
  secret delete <id>          Remove a credential.
  secret list                 Show each required credential and whether it has a value.
  login-help                  Show how to sign in with a Claude plan, or how to use an API key.
  settings [--no-open]        Open the Settings page of the running harness in the browser.
  setup [--no-open]           The older name of settings.
  dashboard [--no-open]       Open the dashboard of the running harness in the browser.
                              With --no-open, print the address instead.
  end-page-sessions           End every page session. Each open page must then be opened again with
                              settings or dashboard. It works when the harness is stopped too.
  service install             Install the harness as a macOS service (a LaunchAgent) that starts
                              at login. Needs --root. It shows what it writes before it writes it.
  service uninstall           Stop and remove the service. Needs --root.
  service status              Show whether the service is installed and running. Needs --root.
  check [--unattended] [--guide]
                              Check the settings of this computer that the agent depends on, such as
                              the service, the Keychain and sleep. It only reads. With --unattended,
                              a setting that a computer with nobody at it needs counts as a problem.
                              With --guide, it goes through each problem with you and checks again.
  library list                Show the missions of the mission library that comes with the program.
  library add <name> [--yes]  Copy one mission of the library into this agent. It shows the mission
                              and asks before it copies. With --yes, it does not ask.
  self-test                   Check that the program can run: its modules load, its database opens,
                              and the Claude Code program of the SDK is present. It needs no network.

The commands of the maintenance program. It is installed beside the program, so it runs when the
program is broken. Run "mission-agent repair --help" to see their options.
  update [--yes] [--version <vX.Y.Z>]
                              Install a newer release. Needs --root. It builds and tests the release
                              before it stops the harness, and goes back when a step fails.
  repair [--yes]              Find what is wrong with the installed program and fix it.
  uninstall [--wipe-data]     Remove the program and its services. The agent's data is kept.

Options:
  --root <path>   The agent's root folder. Default: ~/mission-agent. The service commands need it.
  --version       Show the version of the program.
  -h, --help      Show this help.`;

const OPTIONS = {
  root: { type: 'string' },
  name: { type: 'string' },
  surface: { type: 'string' },
  login: { type: 'string' },
  'telegram-user-id': { type: 'string' },
  'no-open': { type: 'boolean' },
  yes: { type: 'boolean' },
  unattended: { type: 'boolean' },
  guide: { type: 'boolean' },
  version: { type: 'boolean' },
  help: { type: 'boolean', short: 'h' },
} as const;

type Values = {
  root?: string | undefined;
  name?: string | undefined;
  surface?: string | undefined;
  login?: string | undefined;
  'telegram-user-id'?: string | undefined;
  'no-open'?: boolean | undefined;
  yes?: boolean | undefined;
  unattended?: boolean | undefined;
  guide?: boolean | undefined;
  version?: boolean | undefined;
  help?: boolean | undefined;
};

/** The options each command accepts, besides --root and --help. */
const COMMAND_OPTIONS: Record<string, (keyof Values)[]> = {
  start: ['no-open'],
  'end-page-sessions': [],
  init: ['name', 'surface', 'login', 'telegram-user-id'],
  chat: [],
  status: [],
  secret: [],
  'login-help': [],
  settings: ['no-open'],
  setup: ['no-open'],
  dashboard: ['no-open'],
  service: [],
  library: ['yes'],
  check: ['unattended', 'guide'],
  'self-test': [],
};

/** The commands of the maintenance program, which the program forwards to it (chapter 7.5). */
const MAINTENANCE_COMMANDS = ['update', 'repair', 'uninstall', 'install'];

function expandRoot(raw: string | undefined): string {
  if (raw === undefined || raw === '') return DEFAULT_ROOT;
  if (raw === '~') return homedir();
  if (raw.startsWith('~/')) return join(homedir(), raw.slice(2));
  return resolve(raw);
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export async function main(argv: string[], io: CliIo): Promise<number> {
  const out = (line: string) => io.stdout.write(`${line}\n`);
  const err = (line: string) => io.stderr.write(`${line}\n`);

  // The maintenance commands take options that the program does not know, so they are forwarded
  // before the options are read.
  const lenient = parseArgs({ args: argv, options: OPTIONS, allowPositionals: true, strict: false });
  const first = lenient.positionals[0];
  if (first !== undefined && MAINTENANCE_COMMANDS.includes(first)) {
    try {
      return await forwardToMaintenance(argv, io, err);
    } catch (e) {
      err(`The maintenance program could not be started: ${errorText(e)}`);
      return 1;
    }
  }

  let values: Values;
  let positionals: string[];
  try {
    const parsed = parseArgs({ args: argv, options: OPTIONS, allowPositionals: true, strict: true });
    values = parsed.values;
    positionals = parsed.positionals;
  } catch (e) {
    err(`${errorText(e)}`);
    err('Run "mission-agent --help" to see the commands and options.');
    return 2;
  }

  const command = positionals[0];
  if (values.version === true && values.help !== true) {
    out(programVersion(io.programDir ?? programDir()) ?? 'unknown');
    return 0;
  }
  if (values.help === true || command === undefined || command === 'help') {
    out(USAGE);
    return command === undefined && values.help !== true ? 2 : 0;
  }
  const allowed = COMMAND_OPTIONS[command];
  if (allowed === undefined) {
    err(`Unknown command "${command}". Run "mission-agent --help" to see the commands.`);
    return 2;
  }
  for (const key of ['name', 'surface', 'login', 'telegram-user-id', 'no-open', 'yes', 'unattended', 'guide'] as const) {
    if (values[key] !== undefined && !allowed.includes(key)) {
      err(`The option --${key} is not used by the ${command} command.`);
      return 2;
    }
  }

  const root = expandRoot(values.root);
  const paths = pathsFor(root);
  const rootFlag = values.root === undefined ? '' : ` --root "${root}"`;

  try {
    switch (command) {
      case 'start':
        expectArgs(positionals, 1, 'start');
        return await startCommand(paths, rootFlag, values['no-open'] === true, io, out, err);
      case 'end-page-sessions':
        expectArgs(positionals, 1, 'end-page-sessions');
        return await endPageSessionsCommand(paths, rootFlag, out);
      case 'init':
        expectArgs(positionals, 1, 'init');
        return initCommand(paths, values, rootFlag, out);
      case 'chat':
        expectArgs(positionals, 1, 'chat');
        return await chatCommand(paths, io);
      case 'status':
        expectArgs(positionals, 1, 'status');
        return await statusCommand(paths, rootFlag, out);
      case 'secret':
        return await secretCommand(paths, positionals, io, out);
      case 'login-help':
        expectArgs(positionals, 1, 'login-help');
        return loginHelpCommand(paths, rootFlag, out);
      case 'settings':
      case 'setup':
      case 'dashboard':
        expectArgs(positionals, 1, command);
        // setup is the older name of settings. It keeps working (chapter 5).
        return await pageCommand(paths, rootFlag, command === 'dashboard' ? 'dashboard' : 'settings', values['no-open'] === true, io, out);
      case 'service':
        return await serviceCommand(paths, positionals, values.root !== undefined, io, out);
      case 'library':
        return await libraryCommand(paths, positionals, rootFlag, values.yes === true, io, out);
      case 'check':
        expectArgs(positionals, 1, 'check');
        return await checkCommand(paths, values.unattended === true, values.guide === true, io, out);
      case 'self-test':
        expectArgs(positionals, 1, 'self-test');
        return selfTestCommand(out, err);
      default:
        return 2;
    }
  } catch (e) {
    if (e instanceof CliError) {
      err(e.message);
      return e.exitCode;
    }
    // Errors that the modules raise for a wrong input or a missing Keychain are expected too.
    if (
      e instanceof InvalidCredentialIdError ||
      e instanceof KeychainUnavailableError ||
      e instanceof ConfigError ||
      e instanceof ServiceError ||
      e instanceof LibraryMissingError ||
      e instanceof ManifestValidationError ||
      e instanceof MissionNotFoundError ||
      e instanceof SystemMissionError
    ) {
      err(e.message);
      return 1;
    }
    err(`The command failed: ${errorText(e)}`);
    return 1;
  }
}

function expectArgs(positionals: string[], count: number, command: string): void {
  if (positionals.length > count) {
    throw new CliError(`The ${command} command takes no argument "${positionals[count]}".`, 2);
  }
}

// ---------------------------------------------------------------- connection to a running harness

async function runningHarness(paths: Paths): Promise<ServerInfo | undefined> {
  const info = readServerFile(paths);
  if (info === undefined) return undefined;
  return (await isServerAlive(info)) ? info : undefined;
}

async function askHarness(info: ServerInfo, method: 'GET' | 'POST', path: string, body?: unknown): Promise<unknown> {
  const init: RequestInit = {
    method,
    headers: {
      authorization: `Bearer ${info.token}`,
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
    },
    signal: AbortSignal.timeout(30_000),
  };
  if (body !== undefined) init.body = JSON.stringify(body);
  const res = await fetch(`${serverUrl(info)}${path}`, init);
  if (!res.ok) throw new Error((await res.text()) || `status ${res.status}`);
  return res.json();
}

// ---------------------------------------------------------------- start

function waitForSignalDefault(): Promise<string> {
  return new Promise((resolveSignal) => {
    const onSignal = (signal: NodeJS.Signals) => {
      process.off('SIGINT', onSignal);
      process.off('SIGTERM', onSignal);
      resolveSignal(signal);
    };
    process.on('SIGINT', onSignal);
    process.on('SIGTERM', onSignal);
  });
}

async function startCommand(
  paths: Paths,
  rootFlag: string,
  noOpen: boolean,
  io: CliIo,
  out: (line: string) => void,
  err: (line: string) => void,
): Promise<number> {
  const other = await runningHarness(paths);
  if (other !== undefined) {
    err(`Another harness is already running for ${paths.root} (process ${other.pid}). Stop it first.`);
    return 1;
  }
  const make = io.createHarness ?? createHarness;
  const log = (text: string) => io.stderr.write(`${new Date().toISOString()} ${text}\n`);
  const dir = io.programDir ?? programDir();
  healInstall(io, log);
  const releaseCheck =
    io.releaseCheck ?? (() => checkForRelease({ programDir: dir, notes: true, ...(io.runCommand ? { run: io.runCommand } : {}) }));
  const opener = io.openUrl ?? openInBrowser;
  const screen = io.screenProblem ?? screenProblem;
  const harness = make({
    root: paths.root,
    log,
    releaseCheck,
    // The open of the dashboard at the start, with the code of the dashboard command (§J.3).
    // Only this command passes an opener, so a harness built anywhere else opens nothing.
    openPage: async (url) => {
      const problem = screen();
      if (problem !== undefined) throw new Error(problem);
      await opener(url);
    },
    openAtStart: !noOpen,
    maintenanceBusy: () => maintenanceBusy(io),
  });
  // The Settings page and the dashboard are served by this harness (§J).
  const home = homeOf(io);
  attachPages(harness, {
    log,
    update: {
      programDir: dir,
      home: home ?? null,
      ...(io.runCommand !== undefined ? { run: io.runCommand } : {}),
    },
    ...(io.serviceOptions !== undefined ? { service: io.serviceOptions } : {}),
    ...(io.runCommand !== undefined ? { system: { run: io.runCommand } } : {}),
    ...(io.openUrl !== undefined ? { openUrl: io.openUrl } : {}),
  });
  try {
    await harness.start();
  } catch (e) {
    if (e instanceof HarnessAlreadyRunningError) {
      err(`${e.message} Stop it first.`);
      return 1;
    }
    err(`The harness could not start: ${errorText(e)}`);
    return 1;
  }
  const st = harness.status();
  out(`The harness is running for ${paths.root} (process ${st.pid}${st.version !== undefined ? `, version ${st.version}` : ''}).`);
  out(st.paused ? `It started paused. ${st.pauseReason}` : 'It is not paused.');
  out(`Chat with it from another terminal: mission-agent chat${rootFlag}`);
  out(`Open the Settings page: mission-agent settings${rootFlag}    The dashboard: mission-agent dashboard${rootFlag}`);
  if (st.defaultSurface === 'telegram') out('You can also write to the Telegram bot.');
  out('Press Ctrl+C to stop it.');
  const signal = await (io.waitForSignal ?? waitForSignalDefault)();
  out(`Stopping (${signal}).`);
  await harness.stop();
  out('The harness has stopped.');
  return 0;
}

// ---------------------------------------------------------------- init

function initCommand(paths: Paths, values: Values, rootFlag: string, out: (line: string) => void): number {
  const name = values.name?.trim();
  if (name === undefined || name === '') throw new CliError('init needs the agent name: mission-agent init --name <agent name>', 2);
  const surface = values.surface ?? 'terminal';
  if (surface !== 'terminal' && surface !== 'telegram') {
    throw new CliError(`--surface must be terminal or telegram, not "${surface}".`, 2);
  }
  const login = values.login ?? 'subscription';
  if (login !== 'api_key' && login !== 'subscription') {
    throw new CliError(`--login must be subscription or api_key, not "${login}".`, 2);
  }
  let telegramUserId: number | undefined;
  const rawUser = values['telegram-user-id'];
  if (rawUser !== undefined) {
    telegramUserId = Number(rawUser);
    if (!/^\d+$/.test(rawUser) || !Number.isSafeInteger(telegramUserId) || telegramUserId <= 0) {
      throw new CliError(`--telegram-user-id must be the numeric id of your Telegram account, not "${rawUser}".`, 2);
    }
  }
  if (surface === 'telegram' && telegramUserId === undefined) {
    throw new CliError(
      'Telegram as the default surface needs the numeric id of your Telegram account: add --telegram-user-id <id>.',
      2,
    );
  }
  if (existsSync(paths.agentYaml)) {
    throw new CliError(`${paths.agentYaml} already exists. Nothing was changed. Edit the file by hand to change it.`);
  }

  initRootFolder(paths);
  const config: AgentConfig = { ...defaultConfig(name), defaultSurface: surface, modelLogin: login };
  if (telegramUserId !== undefined) config.telegramUserId = telegramUserId;
  writeConfig(paths, config);

  out(`Created ${paths.agentYaml} for the agent "${name}".`);
  out('Next steps:');
  if (login === 'api_key') out(`- Store a key from the Claude Console: mission-agent secret set ${MODEL_API_KEY}${rootFlag}`);
  else out(`- ${loginHelp('subscription', paths.sdkConfigDir)}`);
  if (telegramUserId !== undefined) out(`- Store the Telegram bot token: mission-agent secret set ${TELEGRAM_BOT_TOKEN}${rootFlag}`);
  out(`- Start the harness: mission-agent start${rootFlag}`);
  return 0;
}

// ---------------------------------------------------------------- chat

async function chatCommand(paths: Paths, io: CliIo): Promise<number> {
  try {
    await runChatClient({ paths, ...(io.stdin ? { input: io.stdin } : {}), output: io.stdout });
    return 0;
  } catch (e) {
    // The chat program has already printed why it could not start.
    if (e instanceof ChatClientError) return e.exitCode;
    throw e;
  }
}

// ---------------------------------------------------------------- status

async function statusCommand(paths: Paths, rootFlag: string, out: (line: string) => void): Promise<number> {
  const info = await runningHarness(paths);
  if (info !== undefined) {
    const st = (await askHarness(info, 'GET', STATUS_PATH)) as HarnessStatus;
    out(`The harness is running for ${paths.root} (process ${st.pid}, started at ${st.startedAt ?? 'an unknown time'}).`);
    if (st.version !== undefined) out(`It is version ${st.version} of the program.`);
    out(st.paused ? `It is paused. ${st.pauseReason}` : 'It is not paused.');
    if (st.configError !== undefined) out(`agent.yaml has a problem: ${st.configError}`);
    printMissions(
      st.missions.map((m) => ({ ...m, note: m.running ? 'run in progress' : '' })),
      st.manifestErrors.map((e) => `${e.source}: ${e.message}`),
      out,
    );
    return 0;
  }

  out(`The harness is not running for ${paths.root}. Start it with: mission-agent start${rootFlag}`);
  if (existsSync(paths.dbFile)) {
    try {
      const store = openStoreReadOnly(paths.dbFile);
      try {
        const hold = readPause(store).hold;
        if (hold !== undefined) out(`It was paused when it stopped, and it starts paused. ${pauseReason({ hold })}`);
      } finally {
        store.close();
      }
    } catch (e) {
      out(`The database could not be read: ${errorText(e)}`);
    }
  }
  if (!existsSync(paths.agentYaml)) {
    out(`agent.yaml does not exist. Create it with: mission-agent init --name <agent name>${rootFlag}`);
  } else {
    try {
      loadConfig(paths);
    } catch (e) {
      out(errorText(e));
    }
  }
  const files = readMissionsFromFiles(paths);
  printMissions(
    files.manifests.map((m) => ({ id: m.id, name: m.name, status: m.status, version: m.version, note: '' })),
    files.problems,
    out,
  );
  return 0;
}

function printMissions(
  missions: { id: string; name: string; status: string; version: number; note: string }[],
  problems: string[],
  out: (line: string) => void,
): void {
  out('Missions:');
  const width = Math.max(...missions.map((m) => m.name.length), 4);
  for (const m of missions) {
    const note = m.note === '' ? '' : `  ${m.note}`;
    out(`  ${m.name.padEnd(width)}  ${m.status.padEnd(6)}  version ${m.version}  ${m.id}${note}`);
  }
  if (problems.length > 0) {
    out('Manifests that are not loaded:');
    for (const p of problems) out(`  ${p}`);
  }
}

// ---------------------------------------------------------------- secret

/**
 * The Keychain items of the Google accounts (§A.6), with whether a value is present. The sign-in
 * writes the refresh token and the page of the account writes the client secret, so the list names
 * the client secret only when there is one. It never prints a value.
 */
async function googleSecretList(paths: Paths, store: SecretStore, print: (line: string) => void): Promise<void> {
  const accounts = readAccounts(paths).filter((a) => a.ok);
  if (accounts.length === 0) return;
  const rows: [string, boolean][] = [];
  for (const a of accounts) {
    rows.push([refreshTokenId(a.name), await store.has(refreshTokenId(a.name))]);
    if (await store.has(clientSecretId(a.name))) rows.push([clientSecretId(a.name), true]);
  }
  const width = Math.max(...rows.map(([id]) => id.length));
  print('');
  print('The Keychain items of the Google accounts. The sign-in on the page of the account writes them:');
  for (const [id, present] of rows) print(`${id.padEnd(width)}  ${present ? 'present' : 'missing: sign in on the page of the account'}`);
}

async function secretCommand(paths: Paths, positionals: string[], io: CliIo, out: (line: string) => void): Promise<number> {
  const sub = positionals[1];
  const store = (io.secretStore ?? (() => createKeychainStore()))();
  const secretIo = terminalIo({ ...(io.stdin ? { input: io.stdin } : {}), output: io.stdout, prompt: io.stderr });

  if (sub === 'list') {
    expectArgs(positionals, 2, 'secret list');
    const info = await runningHarness(paths);
    let ids: string[];
    if (info !== undefined) {
      ids = ((await askHarness(info, 'GET', SECRETS_REQUIRED_PATH)) as { ids: string[] }).ids;
    } else {
      let config: AgentConfig;
      try {
        config = loadConfig(paths).config;
      } catch (e) {
        throw new CliError(`The required credentials depend on agent.yaml, which cannot be used: ${errorText(e)}`);
      }
      ids = requiredFromFiles(paths, config);
    }
    await secretList(store, ids, secretIo);
    await googleSecretList(paths, store, secretIo.print);
    return 0;
  }

  if (sub !== 'set' && sub !== 'delete') {
    throw new CliError('Use one of: mission-agent secret set <id>, secret delete <id>, secret list', 2);
  }
  const id = positionals[2];
  if (id === undefined) throw new CliError(`secret ${sub} needs a credential id, such as ${TELEGRAM_BOT_TOKEN}.`, 2);
  expectArgs(positionals, 3, `secret ${sub}`);
  if (sub === 'set') await secretSet(store, id, secretIo);
  else await secretDelete(store, id, secretIo);

  // A running harness keeps values in memory, so it is told to read this one again (§A.5).
  const info = await runningHarness(paths);
  if (info !== undefined) {
    try {
      await askHarness(info, 'POST', SECRETS_REFRESH_PATH, { id });
      out('The running harness has read the credential again.');
    } catch (e) {
      out(`The running harness could not read the credential again: ${errorText(e)} Restart it to use the new value.`);
      return 1;
    }
  }
  return 0;
}

// ---------------------------------------------------------------- login-help

function loginHelpCommand(paths: Paths, rootFlag: string, out: (line: string) => void): number {
  out('Your own Claude plan is the default login: "model_login: subscription" in agent.yaml.');
  out('The Settings page can start the sign-in for you. It opens Anthropic\'s sign-in page in the browser.');
  out(`Or, in a terminal: ${loginHelp('subscription', paths.sdkConfigDir)}`);
  out('The sign-in belongs to this agent only. Sign in again when the sign-in ends.');
  out('');
  out('To use an API key from the Claude Console instead, set "model_login: api_key" in agent.yaml.');
  out(`Then store the key: mission-agent secret set ${MODEL_API_KEY}${rootFlag}`);
  return 0;
}

// ---------------------------------------------------------------- settings and dashboard

/**
 * Why no browser can open on the screen of this computer, or undefined. In an SSH session the
 * browser would open on a screen that the user does not see, and at the login window nobody is
 * logged in at the screen: /dev/console then belongs to another account than this one.
 */
function screenProblem(): string | undefined {
  if ((process.env.SSH_CONNECTION ?? '') !== '' || (process.env.SSH_TTY ?? '') !== '') return 'the harness runs in an SSH session';
  try {
    const uid = process.getuid?.();
    if (uid !== undefined && statSync('/dev/console').uid !== uid) return 'this account is not logged in at the screen';
  } catch {
    // No console to read: let the open itself say whether it works.
  }
  return undefined;
}

/** Why a run of the maintenance program keeps the harness from opening a page (chapter 7.5), or undefined. */
function maintenanceBusy(io: CliIo): string | undefined {
  const home = homeOf(io);
  if (home === undefined) return undefined;
  const pid = lockHolder(layoutFor(home));
  if (pid === undefined || pid === process.pid) return undefined;
  return `a run of the maintenance program holds its lock (process ${pid}), such as an install, an update or a repair`;
}

function openInBrowser(url: string): Promise<void> {
  return new Promise((resolvePromise, reject) => {
    // An argument array and no shell: the address is passed as one argument.
    execFile('/usr/bin/open', [url], { timeout: 15_000 }, (e) => (e === null ? resolvePromise() : reject(e)));
  });
}

async function pageCommand(
  paths: Paths,
  rootFlag: string,
  which: 'settings' | 'dashboard',
  noOpen: boolean,
  io: CliIo,
  out: (line: string) => void,
): Promise<number> {
  const name = which === 'settings' ? 'Settings page' : 'dashboard';
  const info = await runningHarness(paths);
  if (info === undefined) {
    out(`The harness is not running for ${paths.root}, so the ${name} cannot open.`);
    out(`Start it first with: mission-agent start${rootFlag}`);
    if (which === 'settings') out('Without a configuration it starts paused, and it serves the Settings page.');
    return 1;
  }
  const url = pageUrl(info, which === 'settings' ? SETTINGS_PATH : DASHBOARD_PATH);
  if (noOpen) {
    out(`Open this address in a browser on this computer: ${url}`);
    out('The address holds the access token of this start of the harness. Do not share it.');
    return 0;
  }
  try {
    await (io.openUrl ?? openInBrowser)(url);
  } catch (e) {
    throw new CliError(`The browser could not be opened: ${errorText(e)} Run "mission-agent ${which} --no-open${rootFlag}" to get the address.`);
  }
  out(`Opened the ${name} in the browser.`);
  return 0;
}

// ---------------------------------------------------------------- end-page-sessions

/** Ends every page session (§J.3): through the running harness, or in the database when it is stopped. */
async function endPageSessionsCommand(paths: Paths, rootFlag: string, out: (line: string) => void): Promise<number> {
  const info = await runningHarness(paths);
  let ended: number;
  if (info !== undefined) {
    const answer = (await askHarness(info, 'POST', END_PAGE_SESSIONS_PATH, { from: 'command' })) as { ended?: unknown };
    ended = typeof answer.ended === 'number' ? answer.ended : 0;
  } else {
    if (!existsSync(paths.dbFile)) {
      out(`There is no database in ${paths.root}, so there is no page session to end.`);
      return 0;
    }
    const store = openStore(paths.dbFile);
    try {
      ended = createPageSessions({
        root: paths.root,
        storage: { get: (k) => store.getState(k), set: (k, v) => store.setState(k, v), delete: (k) => store.deleteState(k) },
      }).endAll();
      store.recordChange({
        source: 'command',
        section: 'admin',
        action: 'end-page-sessions',
        target: 'pages',
        summary: `Ended every page session (${ended}). Each open page must be opened again with the settings or dashboard command.`,
      });
    } finally {
      store.close();
    }
  }
  out(ended === 1 ? 'Ended 1 page session.' : `Ended ${ended} page sessions.`);
  out(`Each open page of the agent stops. Open a page again with: mission-agent dashboard${rootFlag}`);
  return 0;
}

// ---------------------------------------------------------------- service

/** What a held back start means for the user. launchd's log calls the state "on-demand-only mode". */
const HELD_BACK_HELP = [
  'In this state of your login session, launchd starts no service by itself.',
  'So it does not start the harness again after a crash, until the state ends.',
  'If "mission-agent service status" still shows this later, log out of macOS and log in again, then check again.',
];

function printPlan(plan: ServicePlan, out: (line: string) => void): void {
  out(`The service for the root folder ${plan.root}:`);
  out(`  File:     ${plan.plistPath}`);
  out(`  Label:    ${plan.label}`);
  out(`  Command:  ${plan.programArguments.map(shellQuote).join(' ')}`);
  out(`  Logs:     ${plan.stdoutPath}`);
  out(`            ${plan.stderrPath}`);
  out(`  PATH:     ${plan.envPath}`);
  out('  It starts the harness at login, and again after a crash.');
}

async function serviceCommand(
  paths: Paths,
  positionals: string[],
  rootGiven: boolean,
  io: CliIo,
  out: (line: string) => void,
): Promise<number> {
  const sub = positionals[1];
  if (sub !== 'install' && sub !== 'uninstall' && sub !== 'status') {
    throw new CliError('Use one of: mission-agent service install, service uninstall, service status (each with --root <path>)', 2);
  }
  expectArgs(positionals, 2, `service ${sub}`);
  // The root folder is the user's choice. The service records it, so it is never assumed.
  if (!rootGiven) {
    throw new CliError(`service ${sub} needs the agent's root folder: mission-agent service ${sub} --root <path>`, 2);
  }
  const options: ServiceOptions = { ...io.serviceOptions, root: paths.root };

  if (sub === 'status') {
    const st = await serviceStatus(options);
    out(`Service ${st.label} for ${paths.root}:`);
    out(`  File:     ${st.plistPath} (${st.installed ? 'present' : 'not present'})`);
    if (!st.loaded) out('  launchd:  not loaded');
    else out(`  launchd:  loaded, ${st.state ?? 'state unknown'}${st.pid !== undefined ? `, process ${st.pid}` : ''}`);
    if (st.heldBack !== undefined) {
      out(`  launchd holds back the start of this service (it reports: pended nondemand spawn = ${st.heldBack}).`);
      for (const line of HELD_BACK_HELP) out(`  ${line}`);
      out(`  To start it now: launchctl kickstart gui/${process.getuid?.() ?? '<uid>'}/${st.label}`);
    }
    return 0;
  }

  const plan = servicePlan(options);
  if (sub === 'install') {
    printPlan(plan, out);
    out(`Writing ${plan.plistPath} and loading it with: launchctl bootstrap ${plan.domain} ${shellQuote(plan.plistPath)}`);
    const result = await installService(options);
    out(result.replaced ? 'The old service was removed, and the new one is installed and loaded.' : 'The service is installed and loaded.');
    out(`It starts the harness now and at each login. Check it with: mission-agent service status --root ${shellQuote(plan.root)}`);
    if (result.startError !== undefined) out(`launchctl could not start it now: ${result.startError}`);
    if (result.heldBack) {
      out('');
      out('Warning: launchd held back the start of the service, so this command started the harness itself.');
      for (const line of HELD_BACK_HELP) out(line);
    }
    return 0;
  }

  out(`Removing the service ${plan.label}: launchctl bootout ${plan.domain}/${plan.label}, then the file ${plan.plistPath}.`);
  const result = await uninstallService(options);
  if (!result.wasLoaded && !result.removedFile) out('The service was not installed. Nothing was changed.');
  else out(`The service is removed.${result.wasLoaded ? ' It stopped the harness it ran.' : ''}`);
  return 0;
}

// ---------------------------------------------------------------- questions

/** Asks a yes or no question and reads one line. Anything other than y or yes is a no. */
function askYesNo(question: string, io: CliIo): Promise<boolean> {
  return new Promise((resolveAnswer) => {
    const rl = createInterface({ input: io.stdin ?? process.stdin, output: io.stderr, terminal: false });
    let answered = false;
    const done = (answer: string) => {
      if (answered) return;
      answered = true;
      rl.close();
      resolveAnswer(/^(y|yes)$/i.test(answer.trim()));
    };
    io.stderr.write(question);
    rl.once('line', done);
    // Input that ends without a line is a no.
    rl.once('close', () => done(''));
  });
}

// ---------------------------------------------------------------- library

async function libraryCommand(
  paths: Paths,
  positionals: string[],
  rootFlag: string,
  yes: boolean,
  io: CliIo,
  out: (line: string) => void,
): Promise<number> {
  const sub = positionals[1];
  if (sub !== 'list' && sub !== 'add') {
    throw new CliError('Use one of: mission-agent library list, library add <name>', 2);
  }
  const library = readLibrary(io.libraryDir ?? libraryDir(io.programDir ?? programDir()));

  if (sub === 'list') {
    expectArgs(positionals, 2, 'library list');
    if (yes) throw new CliError('The option --yes is not used by library list.', 2);
    if (library.missions.length === 0) out('The mission library holds no mission.');
    else {
      out('Missions of the library. "yes" means that this agent already has the mission.');
      const width = Math.max(...library.missions.map((m) => m.folder.length), 4);
      out(`  ${'Name'.padEnd(width)}  Here  What it is for`);
      // A user mission's folder is named after the mission, so the ids are read from the manifests (§A.4).
      const ids = new Set(readMissionsFromFiles(paths).manifests.map((x) => x.id));
      for (const m of library.missions) {
        const here = ids.has(m.manifest.id) ? 'yes ' : 'no  ';
        out(`  ${m.folder.padEnd(width)}  ${here}  ${m.manifest.description}`);
      }
      out(`Add one with: mission-agent library add <name>${rootFlag}`);
    }
    if (library.problems.length > 0) {
      out('Folders of the library that cannot be used:');
      for (const p of library.problems) out(`  ${p}`);
    }
    return 0;
  }

  const name = positionals[2];
  if (name === undefined) throw new CliError('library add needs the name of a mission: mission-agent library add <name>', 2);
  expectArgs(positionals, 3, 'library add');
  const found = findLibraryMission(library, name);
  if (found === undefined) {
    throw new CliError(`The mission library has no mission "${name}". See the missions with: mission-agent library list${rootFlag}`);
  }
  if (!existsSync(paths.missionsDir)) {
    throw new CliError(`${paths.root} is not the root folder of an agent yet. Start the agent once first: mission-agent start${rootFlag}`);
  }
  let config: AgentConfig;
  try {
    config = existsSync(paths.agentYaml) ? loadConfig(paths).config : defaultConfig('mission-agent');
  } catch (e) {
    throw new CliError(`A mission is checked against agent.yaml, which cannot be used: ${errorText(e)}`);
  }

  const m = found.manifest;
  const catalog = codeCatalog(paths, config);
  out(`Mission ${m.name} (${m.id}): ${m.description}`);
  out(`  It runs on:   ${m.triggers.map((t) => JSON.stringify(t)).join(', ') || 'nothing'}`);
  out(`  Its tools:    ${m.tools.join(', ') || 'none besides the ones every mission has'}`);
  // The access of each operation, as the mission gets it (§D.3). An operation that is not named is off.
  for (const line of accessLines(convertLegacy(m, (t) => catalog.toolOperations(t)).manifest, (t) => catalog.toolOperations(t), alwaysAsks, { withOff: true })) {
    out(`  Access:       ${line}`);
  }
  if (found.skills.length > 0) out(`  Its skills:   ${found.skills.join(', ')}`);
  if ((m.skills ?? []).length > 0) out(`  Skills of the library it may use: ${(m.skills ?? []).join(', ')}`);
  out('  What the model is told on every run:');
  for (const line of m.context.instructions.trimEnd().split('\n')) out(`    ${line}`);
  out(`It is copied to ${paths.newMissionDir(m.name)}. After the copy it belongs to this agent.`);
  if (!yes && !(await askYesNo('Add this mission? [y/N] ', io))) {
    out('Nothing was changed.');
    return 0;
  }

  // The registry checks the manifest and copies the files. A running harness finds the new folder itself.
  const hashes = new Map<string, string>();
  const registry = createMissionRegistry({
    paths,
    catalog,
    config: () => config,
    codeManifests: CODE_MANIFESTS,
    memory: { get: (k) => hashes.get(k), set: (k, v) => void hashes.set(k, v) },
    // A harness may run on this root. Only the harness moves a mission's folder (§A.4) or writes a converted manifest (§D.3).
    moveFolders: false,
    convertFiles: false,
    librarySkills: () => librarySkillsFromFiles(paths),
  });
  const added = registry.install(found.dir);
  out(`Added the mission ${added.name}.`);
  const required = requiredFromFiles(paths, config);
  const store = (io.secretStore ?? (() => createKeychainStore()))();
  const missing: string[] = [];
  for (const id of required) {
    try {
      if (!(await store.has(id))) missing.push(id);
    } catch {
      // The Keychain could not be asked. `secret list` shows the same information.
      break;
    }
  }
  for (const id of missing) out(`A credential that this agent needs has no value yet: mission-agent secret set ${id}${rootFlag}`);
  out((await runningHarness(paths)) !== undefined ? 'The running harness loads it within a few seconds.' : 'The harness loads it at its next start.');
  return 0;
}

// ---------------------------------------------------------------- the maintenance program

/** The home folder of the installed program, or undefined for a development copy. */
function homeOf(io: CliIo): string | undefined {
  if (io.home !== undefined) return io.home ?? undefined;
  return homeOfProgram(io.programDir ?? programDir());
}

/**
 * Writes the maintenance program and the command file when they are missing or of another version
 * (chapter 7.5). An agent installed before they existed gets them here. It never stops a command.
 */
function healInstall(io: CliIo, log: (text: string) => void): void {
  const home = homeOf(io);
  if (home === undefined) return;
  const dir = io.programDir ?? programDir();
  try {
    const healed = selfHeal(dir, programVersion(dir), home);
    if (healed.skipped !== undefined) log(`The maintenance program was not checked: ${healed.skipped}.`);
    for (const c of healed.changed) log(`Wrote ${c}.`);
  } catch (e) {
    log(`The maintenance program could not be written: ${errorText(e)}`);
  }
}

function runAttached(mainPath: string, args: string[]): Promise<number> {
  return new Promise((resolveRun) => {
    const child = spawn(process.execPath, [mainPath, ...args], { stdio: 'inherit' });
    child.once('error', () => resolveRun(127));
    child.once('exit', (code) => resolveRun(code ?? 1));
  });
}

/** Sends `update`, `repair`, `uninstall` and `install` to the maintenance program, with this terminal. */
async function forwardToMaintenance(argv: string[], io: CliIo, err: (line: string) => void): Promise<number> {
  const home = homeOf(io);
  if (home === undefined) {
    err(
      `The program in ${io.programDir ?? programDir()} is a development copy, not an installed program, so it has no maintenance program. ` +
        'Update a development copy with git. To install the agent, run install.sh (see docs/install.md).',
    );
    return 1;
  }
  healInstall(io, err);
  const mainPath = layoutFor(home).maintenanceMain;
  if (!existsSync(mainPath)) {
    err(`The maintenance program is missing in ${layoutFor(home).maintenance}, and the program could not write it.`);
    err(`Run the install script again: ${INSTALL_COMMAND}`);
    return 1;
  }
  return (io.runMaintenance ?? runAttached)(mainPath, ['--home', home, ...argv]);
}

/** The self-test (chapter 7.5): the modules load, a database opens in memory, and the SDK's program is present. No network. */
function selfTestCommand(out: (line: string) => void, err: (line: string) => void): number {
  const problems: string[] = [];
  try {
    const store = createMemoryStore();
    store.close();
  } catch (e) {
    problems.push(`The database does not open: ${errorText(e)}`);
  }
  if (shippedClaudeBinary() === undefined) {
    problems.push(`The Claude Code program of the SDK for ${process.platform}-${process.arch} is missing. Run "npm ci" in the program folder.`);
  }
  if (problems.length > 0) {
    for (const p of problems) err(p);
    return 1;
  }
  out(`The self-test passed: version ${programVersion() ?? 'unknown'}, Node.js ${process.versions.node}.`);
  return 0;
}

// ---------------------------------------------------------------- check

/** Reads lines from standard input, one per question. `undefined` means that the input ended. */
function lineReader(io: CliIo): { ask(question: string): Promise<string | undefined>; close(): void } {
  const rl = createInterface({ input: io.stdin ?? process.stdin, terminal: false });
  const lines = rl[Symbol.asyncIterator]();
  return {
    async ask(question) {
      io.stderr.write(question);
      const next = await lines.next();
      return next.done === true ? undefined : next.value;
    },
    close: () => rl.close(),
  };
}

/** The mark in front of a check. A setting of the unattended group is a fault only when the user wants that. */
function checkMark(check: SystemCheck, unattended: boolean): string {
  if (check.state === 'ok') return 'ok';
  if (check.state === 'unknown') return 'unknown';
  return check.group === 'needed' || unattended ? 'PROBLEM' : 'not set';
}

function printCheck(check: SystemCheck, unattended: boolean, out: (line: string) => void): void {
  const indent = ' '.repeat(11);
  out(`  ${checkMark(check, unattended).padEnd(7)}  ${check.title}: ${check.detail}`);
  if (check.state !== 'not_ok') return;
  if (check.fix !== undefined) out(`${indent}What to do: ${check.fix}`);
  if (check.command !== undefined) out(`${indent}Command: ${check.command}`);
}

function printChecks(checks: SystemCheck[], unattended: boolean, out: (line: string) => void): void {
  for (const group of ['needed', 'unattended'] as CheckGroup[]) {
    const list = checks.filter((c) => c.group === group);
    if (list.length === 0) continue;
    out(`${GROUP_TITLES[group]}:`);
    for (const check of list) printCheck(check, unattended, out);
  }
}

async function checkCommand(paths: Paths, unattendedFlag: boolean, guide: boolean, io: CliIo, out: (line: string) => void): Promise<number> {
  const store = (io.secretStore ?? (() => createKeychainStore()))();
  const read = () =>
    runSystemChecks({
      paths,
      service: { ...io.serviceOptions, root: paths.root },
      keychain: () => store.has(MODEL_API_KEY),
      ...(io.runCommand !== undefined ? { run: io.runCommand } : {}),
    });

  let unattended = unattendedFlag;
  const reader = guide ? lineReader(io) : undefined;
  try {
    if (reader !== undefined && !unattended) {
      const answer = await reader.ask('Will this computer run the agent with nobody at it, such as a computer with no screen? [y/N] ');
      unattended = /^(y|yes)$/i.test((answer ?? '').trim());
    }
    let checks = await read();
    printChecks(checks, unattended, out);

    if (reader !== undefined) {
      const skipped = new Set<string>();
      let ended = false;
      for (;;) {
        const open = openChecks(checks, unattended).find((c) => !skipped.has(c.id));
        if (open === undefined || ended) break;
        out('');
        out(`${open.title}: ${open.detail}`);
        if (open.fix !== undefined) out(`What to do: ${open.fix}`);
        if (open.command !== undefined) out(`Command, for another terminal: ${open.command}`);
        const question =
          open.settings !== undefined
            ? 'Press Enter after the change to check again. Type o to open System Settings there, or s to skip: '
            : 'Press Enter after the change to check again, or type s to skip: ';
        // The same check is asked about until it is in order or skipped.
        for (;;) {
          const answer = (await reader.ask(question))?.trim().toLowerCase();
          if (answer === undefined) {
            ended = true;
            break;
          }
          if (answer === 's' || answer === 'skip') {
            skipped.add(open.id);
            break;
          }
          if (answer === 'o' && open.settings !== undefined) {
            try {
              await (io.openUrl ?? openInBrowser)(open.settings);
            } catch (e) {
              out(`System Settings could not be opened: ${errorText(e)}`);
            }
            continue;
          }
          checks = await read();
          const now = checks.find((c) => c.id === open.id);
          if (now === undefined || now.state === 'ok') {
            out(`${open.title}: in order now.`);
            break;
          }
          out(`${now.title}: ${now.detail}`);
        }
      }
    }

    const left = openChecks(checks, unattended);
    out('');
    if (left.length === 0) {
      out(unattended ? 'Every setting is in order for a computer that runs the agent with nobody at it.' : 'Everything that every agent needs is in order.');
      return 0;
    }
    out(`${left.length === 1 ? 'One setting is' : `${left.length} settings are`} not in order: ${left.map((c) => c.title).join(', ')}.`);
    return 1;
  } finally {
    reader?.close();
  }
}
