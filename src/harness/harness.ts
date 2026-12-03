import { existsSync, readFileSync, rmSync, watch, type FSWatcher } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createConfigHolder, defaultConfig, initRootFolder } from '../config/index.js';
import { openStore } from '../db/index.js';
import { CODE_MANIFESTS, createMissionRegistry, displayName, type WatchingMissionRegistry } from '../manifest/index.js';
import { pathsFor, type Paths } from '../paths.js';
import { programVersion } from '../program.js';
import {
  checkModelLogin,
  configDirFor,
  moveSdkProject,
  createModelCaller,
  createRunEngine,
  createSignIn,
  type LoginCheck,
  type SignIn,
  type SignInDeps,
  type ModelCaller,
  type ModelLoginDeps,
  type QueryFn,
  type StartupFn,
} from '../run/index.js';
import { clearStaleApprovals, createApprovalQueue, createGate } from '../safety/index.js';
import {
  assertCredentialId,
  createKeychainStore,
  createRedactor,
  createSecretCache,
  isCredentialId,
  TELEGRAM_BOT_TOKEN,
} from '../secrets/index.js';
import { shellQuote } from '../shell.js';
import {
  createLocalServer,
  createPageSessions,
  isServerAlive,
  pageUrl,
  readServerFile,
  type LocalServer,
  type PageSessions,
} from '../server/index.js';
import {
  checkBot,
  createTelegramSurface,
  pairTelegramUser,
  TELEGRAM_SURFACE_ID,
  TELEGRAM_API_VARIABLE,
  TelegramError,
  testTelegramApiUrl,
  type BotCheck,
  type FetchFn,
  type TelegramSurfaceOptions,
} from '../surfaces/telegram/index.js';
import { createTerminalSurface, TERMINAL_SURFACE_ID, type TerminalSurface } from '../surfaces/terminal/index.js';
import { builtinTools, createCodeCatalog, createSwitchableToolCatalog, createToolCatalog } from '../tools/index.js';
import { catalogWithOwnTools, loadOwnTools, ownToolProblem, type LoadedOwnTool, type OwnToolsState } from '../tools/own/index.js';
import {
  catalogWithConnections,
  connectionProblem,
  credentialIdFor,
  mcpServerName,
  readConnections,
  readServerTools,
  secretNamesOf,
  type BrokenConnection,
  type McpConnection,
  type McpDefinitionOptions,
  type McpSettings,
  type ReadToolsResult,
} from '../tools/mcp/index.js';
import { hostEnvFromProcess } from '../run/options.js';
import { createTriage, menuCommands } from '../triage/index.js';
import type { ReleaseCheck } from '../update/check.js';
import { compareVersions, parseVersion } from '../update/version.js';
import {
  chatTrigger,
  createScheduler,
  createTriggerCatalog,
  cronTrigger,
  type Scheduler,
  type TriggerCatalog,
} from '../triggers/index.js';
import {
  SYS_CHAT,
  SYS_GENERAL,
  type ApprovalQueue,
  type LoadedConfig,
  type Manifest,
  type ManifestError,
  type ChangeInput,
  type MissionId,
  type MissionStatus,
  type SecretStore,
  type Store,
  type Surface,
  type SurfaceHost,
  type ToolCatalog,
  type ToolHost,
  type TriggerEvent,
} from '../types.js';
import { calendarPositionKey, CALENDAR_CHANGED_TRIGGER_ID, createGoogleCall, createGoogleIntegration, DRIVE_CHANGED_TRIGGER_ID, drivePositionKey, GMAIL_TRIGGER_ID, positionKey, type GoogleIntegration } from '../integrations/google/index.js';
import { createXCall, createXIntegration, xPositionKey, X_MENTION_TRIGGER_ID, X_POST_TRIGGER_ID, type XIntegration } from '../integrations/x/index.js';
import { approvalDetails } from './approval-details.js';
import { moveToLibrary, type LibraryClash, type LibraryMove } from './library-move.js';
import { oweSkillsToManifests, owedSkillsFile, validLibrarySkillNames } from '../skills/index.js';
import {
  isTerminalOnlyCredential,
  missingCredentialText,
  missionCredentialIds,
  requiredCredentialIds,
  type CredentialSources,
} from './credentials.js';
import { createDispatcher, type Dispatcher } from './dispatcher.js';
import {
  MISSION_STATE_PREFIXES,
  pauseReason,
  recordAlive,
  recordCleanStop,
  recordStart,
  resumeHint,
  STATE_KEYS,
  takeInterruptedRuns,
  type BlockerKind,
  type PauseEntry,
  type PauseRecord,
} from './state.js';
import { createSurfaceSet } from './surfaces.js';

/** The harness: builds every module in the order the modules need, starts and stops them (§2.1, §H). */

export interface HarnessOptions {
  root: string;
  /** Undefined uses `state/claude`. Null leaves `CLAUDE_CONFIG_DIR` out (live tests only). */
  sdkConfigDir?: string | null;
  /** Replaces the SDK's `query`, for tests. */
  queryFn?: QueryFn;
  /**
   * Replaces the SDK's `startup`, which starts the process kept ready for the chat mission (§3.3).
   * With `queryFn` and without this, no process is kept ready.
   */
  startupFn?: StartupFn;
  /** Default: the Keychain store. */
  secretStore?: SecretStore;
  now?: () => Date;
  log?: (text: string) => void;
  /** Builds the Telegram surface. For tests. */
  createTelegramSurface?: (options: TelegramSurfaceOptions) => Surface;
  /** Time between two writes of `last_alive_at`. Default one minute. */
  aliveIntervalMs?: number;
  /** How long `stop()` waits for the runs in progress to end. Default 20 seconds. */
  stopWaitMs?: number;
  /** Wait after a change of agent.yaml before it is read again. Default 300 ms. */
  configDebounceMs?: number;
  /** The time zone of the date in a run's input. Defaults to the machine's. */
  timeZone?: string;
  /** Replaces `fetch` for the bot check and the pairing of the Settings page. For tests. */
  telegramFetch?: FetchFn;
  /** Replaces `fetch` for every request to Google (§A.6). For tests. */
  googleFetch?: FetchFn;
  /** Replaces `fetch` for every request to X (§A.7). For tests. */
  xFetch?: FetchFn;
  /**
   * Looks for a newer release (chapter 7.4). Without it the harness never looks. The command
   * line program sets it, so a harness built in a test contacts nothing.
   */
  releaseCheck?: () => Promise<ReleaseCheck>;
  /** Time between two looks at whether a check is due. Default one hour. A check is due once a day. */
  releaseCheckPollMs?: number;
  /** Replaces how the sign-in with a Claude plan starts its program, for tests. */
  signIn?: Pick<SignInDeps, 'spawn' | 'program' | 'timeoutMs' | 'hostEnv'>;
  /** How long a read of the tools of an MCP server may take. Default 30 seconds. For tests. */
  mcpReadTimeoutMs?: number;
  /**
   * Opens an address in the browser, for the open of the dashboard at a start (§J.3). Only the
   * `start` command passes the real one. Without it the harness opens nothing, so a harness built
   * in a test or a script never opens a browser.
   */
  openPage?: (url: string) => Promise<void>;
  /** False turns the open at this start off, as `start --no-open` does. Default true. */
  openAtStart?: boolean;
  /**
   * Why a run of the maintenance program keeps the harness from opening a page, such as an update
   * that holds the lock (chapter 7.5). Read once, at the beginning of the start. Undefined: none.
   */
  maintenanceBusy?: () => string | undefined;
  /** How long a start waits for an open page to ask for data. Default 5 seconds. */
  openWaitMs?: number;
}

/** What the open of the dashboard at a start did (§J.3). */
export type OpenAtStart =
  | { outcome: 'opened'; url: string }
  | { outcome: 'page-open' }
  | { outcome: 'skipped'; reason: string }
  | { outcome: 'failed'; reason: string };

/** A timer run that was missed while the harness was stopped (§B.2), as the scheduler reported it at the start. */
export interface MissedTimerRun {
  missionId: MissionId;
  expression: string;
  /** ISO time of the last missed run. */
  dueAt: string;
  count: number;
  /** True when there were more missed runs than `count`. */
  countIsMinimum: boolean;
}

export interface HarnessStatus {
  running: boolean;
  pid: number;
  /** The version of the program that runs, from its `package.json`. */
  version?: string;
  startedAt?: string;
  paused: boolean;
  /** Empty when the agent is not paused. */
  pauseReason: string;
  pause: PauseRecord;
  agentName?: string;
  configError?: string;
  defaultSurface: 'telegram' | 'terminal';
  telegramRunning: boolean;
  missions: { id: MissionId; name: string; status: MissionStatus; version: number; running: boolean }[];
  manifestErrors: ManifestError[];
}

export interface Harness {
  readonly paths: Paths;
  readonly store: Store;
  readonly registry: WatchingMissionRegistry;
  readonly server: LocalServer;
  /** The page sessions of the local server (§J.3). They survive a restart. */
  readonly pageSessions: PageSessions;
  readonly dispatcher: Dispatcher;
  readonly approvals: ApprovalQueue;
  readonly terminal: TerminalSurface;
  start(): Promise<void>;
  stop(): Promise<void>;
  status(): HarnessStatus;
  /** The function the scheduler's `onEvent` calls (§B.2). */
  handleEvent(missionId: MissionId, event: TriggerEvent): void;
  /** What the open of the dashboard at the last start did. Resolves after its wait (§J.3). */
  openAtStart(): Promise<OpenAtStart>;
  /** The credentials the harness requires now (§A.5). */
  requiredCredentials(): string[];
  /** Reads one credential again after `secret set` or `secret delete`. */
  refreshSecret(id: string): Promise<void>;
  /** Resolves when the mission changes seen so far are handled and no run is in progress. */
  settle(): Promise<void>;
  /** The Settings page stops the Telegram surface while it pairs the user's account (§5.1). */
  telegram: {
    stop(): Promise<void>;
    start(): Promise<void>;
    running(): boolean;
    /** Asks Telegram about the bot with the stored token (§5.1 step 3). */
    check(): Promise<BotCheck>;
    /**
     * Waits for a private message with the code and returns its sender. The surface must be
     * stopped first. The signal, or `stop()` of the harness, ends the wait.
     */
    pair(options: { code: string; timeoutMs: number; signal?: AbortSignal }): Promise<number>;
  };
  config(): LoadedConfig | undefined;
  configError(): string | undefined;

  // What the two local pages need (§J). Each of these was added for the pages.

  /** Reads the configuration files now, after the Settings page wrote one, and applies them as a change of agent.yaml does. */
  reloadConfig(): Promise<{ ok: true } | { ok: false; error: string }>;
  /** Writes through the secret store and reads the value again (§A.5). A value is never returned. */
  secrets: {
    has(id: string): Promise<boolean>;
    set(id: string, value: string): Promise<void>;
    delete(id: string): Promise<boolean>;
  };
  /** Checks the model login without a model call, and ends the pause when the login was what kept it (§5.1). */
  checkLogin(): Promise<LoginCheck>;
  /** The sign-in with a Claude plan that the Settings page starts (§A.5). One at a time. `stop()` ends it. */
  signIn: SignIn;
  /** The tools and triggers of the harness (§A.5, §B.2). */
  catalogs: { tools: ToolCatalog; triggers: TriggerCatalog };
  /** The own tools that loaded at the last start, and those that were refused (chapter 7.6). */
  ownTools(): OwnToolsState;
  /** The entries of `tools/` and `mcp-servers/` that could not move to `library/` at the last start (§E.2.3). */
  libraryClashes(): LibraryClash[];
  /** The ids of the tools that come with the harness. */
  builtinToolIds(): string[];
  /** The Google accounts that the user connected, with their services (§A.6). Only the Settings page changes them. */
  google: {
    integration: GoogleIntegration;
    /**
     * Reads the account files again and applies them at once: the catalog is built again, the
     * registry reads the manifests again, and the triggers follow. Call it after a file changed.
     */
    reload(): Promise<void>;
    /** The port of the local server now, for the return address of a sign-in. */
    port(): number | undefined;
    /** Forgets the saved positions of the triggers of an account (mailbox and calendars), after it was disconnected. */
    forget(name: string): void;
  };
  /** The X accounts that the user connected, with their tool, triggers and spending counter (§A.7). Only the Settings page changes them. */
  x: {
    integration: XIntegration;
    /** Reads the account files again and applies them at once, as `google.reload` does. */
    reload(): Promise<void>;
    /** The port of the local server now, for the return address of a sign-in. */
    port(): number | undefined;
    /** Forgets the saved positions of the triggers of an account, with the queries of its post subscriptions, after it was disconnected. */
    forget(name: string, queries: readonly string[]): void;
  };
  /** The MCP servers that the user connected (§A.5). Only the Settings page changes them. */
  mcp: {
    /** The connections in the catalog, and the files that are not, as the harness last read them. */
    state(): { connections: McpConnection[]; broken: BrokenConnection[] };
    /**
     * Reads `library/mcp-servers/` again and applies it at once: the catalog is built again and the
     * registry reads the manifests again (§A.5). Call it after a file was written or removed.
     */
    reload(): Promise<void>;
    /** Starts the server once with its credentials and reads its tools. No model takes part. A value is never returned. */
    readTools(settings: McpSettings): Promise<ReadToolsResult & { missing?: string[] }>;
    /** The last error of the server in a run, when its last start in a run failed. */
    runError(name: string): { at: string; missionId: string; error: string } | undefined;
    clearRunError(name: string): void;
    /** Why an address may not be used, such as the local server of this harness. */
    refuseUrl(url: string): string | undefined;
  };
  /** The timer runs that were missed while the harness was stopped, reported at this start. */
  missedTimerRuns(): MissedTimerRun[];
  /** Replaces any stored secret value found in a text with the credential's id. */
  redact(text: string): string;
  /** The release check of the dashboard (chapter 6). */
  release: {
    /** Runs the check for a newer release now, and stores what it found and when. */
    checkNow(): Promise<ReleaseCheck & { checkedAt?: string }>;
    /** What the last check that got an answer found. */
    last(): ReleaseInfo;
  };
  /** Writes one row of the record of changes (§E.2.2). The summary is redacted. Never throws. */
  recordChange(change: ChangeInput): void;
  /** The address of the local pages server now, and the stored port it asks for at each start (§J.3). */
  pagesAddress(): { host: '127.0.0.1'; port: number | undefined; setPort: number | undefined };
  /** Moves the local pages server to another port, stores it, and writes a log line (§J.3). */
  movePagesPort(port: number): Promise<void>;
  /** What the Missions section of the Settings page does to a mission, with the code of the mission admin and the commands (§5.2). */
  missions: {
    /** Call after a change of the registry: the surfaces update the commands, and a stopped mission stops (§A.4.3). */
    changed(): Promise<void>;
    /** Removes what belongs to a deleted mission outside its folder, as the mission admin's delete does. */
    cleanUp(id: MissionId): Promise<void>;
    /** Stops the run in progress, as /stop does. False when there was none. */
    stop(id: MissionId): Promise<boolean>;
    running(): MissionId[];
    /** Forgets the session, so the next run starts a new conversation (§C.3). Refused while the mission runs. */
    newSession(id: MissionId): { ok: true } | { ok: false; reason: string };
    /** Drops the chat messages that wait for a mission, and makes the chat mission current when it was. */
    forget(id: MissionId): void;
  };
}

/** What the last check for a newer release found (chapter 7.4). */
export interface ReleaseInfo {
  /** The version that runs. */
  installed?: string;
  latest?: string;
  checkedAt?: string;
  newer: boolean;
  /** The notes of the newer release, when they were read. */
  notes?: string;
}

/** Another harness answers on the local server of the same root folder. */
export class HarnessAlreadyRunningError extends Error {
  constructor(
    readonly root: string,
    readonly pid: number,
  ) {
    super(`Another harness is already running for ${root} (process ${pid}).`);
    this.name = 'HarnessAlreadyRunningError';
  }
}

/** The agent name used in labels while there is no valid agent.yaml. */
const FALLBACK_NAME = 'mission-agent';
const CONFIG_FILES = ['agent.yaml', 'core-prompt.md', 'note-paragraph.md'];
const CRASH_TEXT =
  'The harness stopped unexpectedly three times within ten minutes, so it started paused. ' +
  'Remove the cause, then send /resume.';

/** A check for a newer release is due when the last one that got an answer is this old. */
const RELEASE_CHECK_EVERY_MS = 24 * 60 * 60_000;
/** How long a start waits for an open page before it opens the dashboard (§J.3). */
export const OPEN_WAIT_MS = 5000;
/** After a crash, the harness opens no page when it opened one less than this time before (§J.3). */
export const REOPEN_AFTER_CRASH_MS = 60 * 60_000;

export const STATUS_PATH = '/api/status';
export const SECRETS_REQUIRED_PATH = '/api/secrets/required';
export const SECRETS_REFRESH_PATH = '/api/secrets/refresh';
/** Ends every page session (§J.3). The button in Admin, Agent and the command use it. */
export const END_PAGE_SESSIONS_PATH = '/api/pages/sessions/end';

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function defaultLog(text: string): void {
  process.stderr.write(`${new Date().toISOString()} ${text}\n`);
}

export function createHarness(options: HarnessOptions): Harness {
  const paths = pathsFor(options.root);
  const now = options.now ?? (() => new Date());
  const log = options.log ?? defaultLog;

  initRootFolder(paths);
  const store = openStore(paths.dbFile);

  // ------------------------------------------------------------ configuration (§A.1, §H)

  const holder = createConfigHolder(paths);
  let loaded: LoadedConfig | undefined;
  let configError: string | undefined;
  let reportedConfigError: string | undefined;
  const fallback: LoadedConfig = { config: defaultConfig(FALLBACK_NAME), coreText: '', noteParagraph: '' };
  const loadedNow = () => loaded ?? fallback;
  const cfg = () => loadedNow().config;

  function readConfig(): boolean {
    const r = holder.reload();
    if (r.ok) {
      loaded = holder.current();
      configError = undefined;
      return true;
    }
    configError = r.error;
    return false;
  }

  // ------------------------------------------------------------ secrets (§A.5)

  const secretStore = options.secretStore ?? createKeychainStore();
  const cache = createSecretCache(secretStore);
  /** Set below. Its tokens are in memory only, and the redactor knows each of them (§A.6). */
  let google: GoogleIntegration | undefined;
  /** Set below, like the Google accounts (§A.7). */
  let xAccounts: XIntegration | undefined;
  const redactor = createRedactor(() => {
    const values = cache.valuesForRedaction();
    for (const source of [google?.manager, xAccounts?.manager]) {
      if (source === undefined) continue;
      for (const [value, id] of source.forRedaction()) if (!values.has(value)) values.set(value, id);
    }
    return values;
  });
  /** The redacted text. If the redactor fails, nothing of the text is kept. */
  function safeRedact(text: string): string {
    try {
      return redactor.redact(text);
    } catch {
      return '[text removed: the redactor failed]';
    }
  }

  // ------------------------------------------------------------ catalogs and registry, in this order

  // ------------------------------------------------------------ Google accounts (§A.6)

  /** Set when the dispatcher exists. A notice before that is only logged. */
  let tellUser: ((text: string) => void) | undefined;
  google = createGoogleIntegration({
    paths,
    secrets: {
      // Through the cache, so the redactor knows each value that was read.
      async get(id) {
        await cache.refresh(id);
        return cache.get(id);
      },
      async set(id, value) {
        await secretStore.set(id, value);
        await cache.refresh(id);
      },
      async delete(id) {
        const had = await secretStore.delete(id);
        await cache.refresh(id);
        return had;
      },
    },
    call: createGoogleCall({ redact: (t) => safeRedact(t), ...(options.googleFetch !== undefined ? { fetchFn: options.googleFetch } : {}) }),
    now,
    log,
    notifyUser: (text) => {
      log(text);
      tellUser?.(text);
    },
    changed: () => reloadGoogle(),
    redact: (t) => safeRedact(t),
    // Read for each call and each check: the registry exists by then.
    settingsOf: (missionId, toolId) => registry.get(missionId)?.toolSettings?.[toolId],
  });
  const googleIntegration: GoogleIntegration = google;

  // ------------------------------------------------------------ X accounts (§A.7)

  xAccounts = createXIntegration({
    paths,
    secrets: {
      // Through the cache, so the redactor knows each value that was read.
      async get(id) {
        await cache.refresh(id);
        return cache.get(id);
      },
      async set(id, value) {
        await secretStore.set(id, value);
        await cache.refresh(id);
      },
      async delete(id) {
        const had = await secretStore.delete(id);
        await cache.refresh(id);
        return had;
      },
    },
    // The counts of the spending counter are in the `state` table: no change of the database schema.
    usage: { get: (k) => store.getState(k), set: (k, v) => store.setState(k, v) },
    call: createXCall({ redact: (t) => safeRedact(t), ...(options.xFetch !== undefined ? { fetchFn: options.xFetch } : {}) }),
    now,
    log,
    notifyUser: (text) => {
      log(text);
      tellUser?.(text);
    },
    changed: () => reloadX(),
    redact: (t) => safeRedact(t),
  });
  const xIntegration: XIntegration = xAccounts;
  /** The saved values of a trigger are in the `state` table under this prefix (§B.2). */
  const TRIGGER_POSITION_PREFIX = 'trigger_position|';

  const triggerDefs = [cronTrigger, chatTrigger, ...googleIntegration.triggers, ...xIntegration.triggers];
  // `catalog` is read only when a tool runs, after the catalog below exists.
  let tools: ToolCatalog | undefined;
  const builtinDefs = builtinTools({
      paths,
      config: cfg,
      catalog: () => {
        if (tools === undefined) throw new Error('The tool catalog is not built yet.');
        return tools;
      },
      triggers: () => triggerDefs,
    });
  const builtinCatalog = createToolCatalog(builtinDefs);
  // The own tools join at each start (chapter 7.6). Every part of the harness keeps this one object.
  const toolCatalog = createSwitchableToolCatalog(builtinCatalog);
  tools = toolCatalog;
  let ownTools: OwnToolsState = { loaded: [], broken: [] };
  let libraryClashes: LibraryClash[] = [];
  let ownLoaded: LoadedOwnTool[] = [];
  let mcpState: { connections: McpConnection[]; broken: BrokenConnection[] } = { connections: [], broken: [] };
  const reportedBrokenTools = new Set<string>();
  const triggerCatalog = createTriggerCatalog(triggerDefs);
  const codeCatalog = createCodeCatalog(
    toolCatalog,
    triggerCatalog,
    (id) => ownToolProblem(paths, ownTools, id) ?? googleIntegration.toolProblem(id) ?? xIntegration.toolProblem(id) ?? connectionProblem(mcpState.broken, id),
  );
  const sources: CredentialSources = { tools: toolCatalog, triggers: triggerCatalog };
  /** The dispatcher, once it exists. Its order decides when a mission's folder may move (§A.4). */
  let runOrder: Dispatcher | undefined;
  const registry = createMissionRegistry({
    paths,
    catalog: codeCatalog,
    config: cfg,
    codeManifests: CODE_MANIFESTS,
    memory: { get: (k) => store.getState(k), set: (k, v) => store.setState(k, v) },
    folderMoves: {
      canMove: (id) => runOrder?.canMoveNow(id) ?? true,
      moveLater: (id, move) => (runOrder === undefined ? move() : runOrder.moveAfterRun(id, move)),
    },
    onFolderMoved: (id, from, to) => moveConversation(id, from, to),
    onConverted: (m, source, added) =>
      recordChange({
        source: 'harness',
        section: 'missions',
        action: 'convert',
        target: m.id,
        summary:
          `Converted ${source} to the access rule of this version: an operation with no gate is now off. ` +
          (added.length === 0
            ? 'No gate was needed. '
            : `Added ${added.map((g) => `${g.use === 'gate:allow' ? 'Allowed' : 'Ask'} for ${g.for}`).join(', ')}. `) +
          'Every operation keeps the access it had. The version did not change.',
      }),
    librarySkills: () => validLibrarySkillNames(paths),
    owedSkills: owedSkillsFile(paths),
    onSkillsGranted: (m, source, added) =>
      recordChange({
        source: 'harness',
        section: 'missions',
        action: 'skills-moved',
        target: m.id,
        summary:
          `Added the skills ${added.join(', ')} to ${source}. Before version 0.2.11 every mission had them in core/skills/. ` +
          'They are now in the skill library, and the mission keeps them. The version did not change.',
      }),
    log,
  });

  /**
   * The SDK keeps a mission's conversation in a folder named after the mission's folder (§3.3).
   * When the mission's folder moves, that folder is renamed too. Without the harness's own
   * configuration folder, the machine user's `~/.claude` is never touched.
   */
  function moveConversation(id: MissionId, from: string, to: string): void {
    const configDir = configDirFor(paths, options.sdkConfigDir);
    if (configDir === null) return;
    const r = moveSdkProject(configDir, from, to);
    if (r.moved) log(`Renamed the conversation folder of ${id} to ${basename(r.to)}.`);
    else if (!r.none) log(`The conversation folder of ${id} was not renamed, and the conversation resumes from the old folder: ${r.reason}`);
  }
  const gate = createGate({ paths, config: cfg, catalog: toolCatalog });

  // ------------------------------------------------------------ surfaces (§F.1)

  const pageSessions = createPageSessions({
    root: paths.root,
    storage: { get: (k) => store.getState(k), set: (k, v) => store.setState(k, v), delete: (k) => store.deleteState(k) },
    now,
  });
  /** The stored port that the agent asks for at each start, or undefined before the first start. */
  function storedPagesPort(): number | undefined {
    const n = Number(store.getState(STATE_KEYS.serverPort));
    return Number.isInteger(n) && n >= 1024 && n <= 65535 ? n : undefined;
  }

  /** Called on each request of a page with a page session, and on each page that gets in with the token. */
  let onPageVisit: (() => void) | undefined;
  const server = createLocalServer({
    paths,
    // The stored port of the agent, so open pages keep working across restarts (§J.3).
    preferredPort: () => storedPagesPort(),
    sessions: pageSessions,
    // The return address of a sign-in with Google is the root of this server (§A.6).
    bouncePaths: ['/'],
    onPageVisit: () => onPageVisit?.(),
    onError: (err, where) => log(`The local server failed at ${where}: ${errorText(err)}`),
  });
  /** The name the user sees for a mission (§B.1). */
  const shownName = (id: MissionId): string | undefined => {
    const m = registry.get(id);
    return m === undefined ? undefined : displayName(m);
  };
  const terminal = createTerminalSurface({
    server,
    missionName: shownName,
    onError: (err) => log(`The terminal surface could not pass on a message: ${errorText(err)}`),
    // A chat that connects learns the state of the agent now, so pause notices are not kept for it.
    hello: () => {
      const rec = dispatcher.pauseRecord();
      const paused = dispatcher.isPaused();
      return {
        agentName: cfg().agentName,
        setUp: loaded !== undefined,
        paused,
        pauseReason: paused ? pauseReason(rec) : '',
        resumeHint: paused ? resumeHint(rec) : '',
        setupCommand: `mission-agent settings --root ${shellQuote(paths.root)}`,
      };
    },
  });
  const surfaces = createSurfaceSet(
    () => (cfg().defaultSurface === 'telegram' ? TELEGRAM_SURFACE_ID : TERMINAL_SURFACE_ID),
    terminal,
  );

  function label(missionId: MissionId | null): string {
    const agent = cfg().agentName;
    if (missionId === null) return agent;
    return `${agent} · ${shownName(missionId) ?? missionId}`;
  }

  /** The menu of the user's chat on Telegram: the harness commands and one command per mission (§F.1). */
  function telegramCommands() {
    const { commands, left } = menuCommands(registry.list());
    if (left > 0) {
      log(`Telegram shows at most 100 commands, so ${left === 1 ? 'one mission command is' : `${left} mission commands are`} left out of its menu.`);
    }
    return commands;
  }

  /** The bot token is shown in the terminal only (§A.5): the log and the terminal surface. */
  function terminalOnly(text: string): void {
    log(text);
    terminal.notice(text, cfg().agentName);
  }

  // ------------------------------------------------------------ approvals (§G)

  const shownOn = new Map<string, string>();
  const approvals = createApprovalQueue({
    store,
    config: cfg,
    now,
    // The request that is saved, shown and listed holds no secret value (§A.5).
    // The engine keeps the original input for the tool call.
    redact: safeRedact,
    async show(req) {
      // Approval requests go to the default surface (§F.1).
      const surface = surfaces.defaultSurface();
      let details: string | undefined;
      try {
        details = await approvalDetails(req, {
          registry,
          store,
          paths,
          pendingApprovals: () => approvals.pending(),
          credentialIdsOf: (m) => missionCredentialIds(m, sources),
          hasSecret: async (id) => cache.get(id) !== undefined || (await secretStore.has(id)),
          operationsOf: (toolId) => toolCatalog.get(toolId)?.operations,
          librarySkills: () => validLibrarySkillNames(paths),
          toolDetails: async (r) => (await googleIntegration.approvalDetails(r)) ?? (await xIntegration.approvalDetails(r)),
          settingsSpec: (toolId) => toolCatalog.get(toolId)?.settings,
        });
      } catch (err) {
        log(`The details of an approval request could not be built: ${errorText(err)}`);
      }
      shownOn.set(req.id, surface.id);
      // The run waits for the user now, so the sign that the agent works ends (§F.1).
      dispatcher.runWaitsForApproval(req.missionId);
      // The details quote the input, so they pass through the redactor too.
      const shown = details === undefined ? req : { ...req, details: safeRedact(details) };
      await surface.showApproval(shown, label(req.missionId));
    },
    async close(id, outcome) {
      const surfaceId = shownOn.get(id);
      shownOn.delete(id);
      const surface = surfaceId === undefined ? undefined : surfaces.get(surfaceId);
      await surface?.closeApproval(id, outcome);
    },
  });

  // ------------------------------------------------------------ run engine, model caller, triage

  const toolHost: ToolHost = {
    registry,
    sendMessage: (missionId, text, filePath) => dispatcher.sendFromRun(missionId, text, filePath),
    cleanUpDeletedMission: (id) => inMissionChain(() => cleanUp(id)),
    missionChanged: () => syncMissions(),
    handOver: (from, target) => dispatcher.handOver(from, target),
    recordChange: (change) => recordChange(change),
  };

  /** One row of the record of changes. A secret value found in the summary is replaced (§A.5). */
  function recordChange(change: ChangeInput): void {
    try {
      store.recordChange({ ...change, summary: safeRedact(change.summary), target: safeRedact(change.target) });
    } catch (err) {
      log(`A row of the record of changes could not be written: ${errorText(err)}`);
    }
  }

  const engine = createRunEngine({
    paths,
    config: loadedNow,
    registry,
    store,
    gate,
    approvals,
    tools: toolCatalog,
    toolHost,
    secrets: cache,
    redactor,
    sdkConfigDir: options.sdkConfigDir,
    ...(options.queryFn !== undefined ? { queryFn: options.queryFn } : {}),
    ...(options.startupFn !== undefined ? { startupFn: options.startupFn } : {}),
    // No process is kept ready while the agent is paused, which covers a model login that is not ready (§3.3).
    mayKeepReady: () => running && !dispatcher.isPaused(),
    onProcessServers: (missionId, results) => noteProcessServers(missionId, results),
    now,
    ...(options.timeZone !== undefined ? { timeZone: options.timeZone } : {}),
    log,
  });

  const loginDeps: ModelLoginDeps = {
    paths,
    config: loadedNow,
    secrets: cache,
    sdkConfigDir: options.sdkConfigDir,
    ...(options.queryFn !== undefined ? { queryFn: options.queryFn } : {}),
  };
  const plainCall = createModelCaller(loginDeps);
  /**
   * The scope check is the only plain model call. Each one is a row of the logbook, with its
   * tokens and cost and no text, so the Cost center and the cost per day limit count it (§E.2.2).
   */
  const recordedCall: ModelCaller = async (prompt, opts) => {
    const started = Date.now();
    let usage = { inputTokens: 0, outputTokens: 0, costUsd: 0 };
    let outcome = 'failed';
    try {
      const text = await plainCall(prompt, {
        ...opts,
        onUsage: (u) => {
          usage = u;
        },
      });
      outcome = 'success';
      return text;
    } finally {
      try {
        store.insertModelCall({
          at: new Date(started).toISOString(),
          purpose: 'scope check',
          model: opts.model,
          inputTokens: usage.inputTokens,
          outputTokens: usage.outputTokens,
          costUsd: usage.costUsd,
          durationMs: Date.now() - started,
          outcome,
        });
      } catch (err) {
        log(`The logbook row of a scope check could not be written: ${errorText(err)}`);
      }
    }
  };
  const triage = createTriage({ callModel: recordedCall, config: cfg });

  // ------------------------------------------------------------ pause blockers (§A.5, §H, §5.1)

  function requiredIds(): string[] {
    if (loaded === undefined) return [];
    return requiredCredentialIds(cfg(), registry.list(), sources);
  }

  async function loadSecrets(ids = requiredIds()): Promise<void> {
    try {
      await cache.load(ids);
    } catch (err) {
      log(`The credentials could not be read: ${errorText(err)}`);
    }
  }

  let telegramRefused = false;

  function configBlockerText(): string {
    if (!holder.exists()) {
      return (
        `agent.yaml does not exist in ${paths.root}, so the agent has no name yet. ` +
        `Set it up in the Settings page (mission-agent settings --root "${paths.root}"), ` +
        `or create the file with: mission-agent init --root "${paths.root}" --name <agent name>`
      );
    }
    return configError ?? 'agent.yaml is invalid.';
  }

  /** What keeps the agent paused, or undefined. It checks the model login without a model call. */
  async function computeBlocker(): Promise<PauseEntry<BlockerKind> | undefined> {
    const since = now().toISOString();
    if (loaded === undefined) return { kind: 'config', reason: configBlockerText(), since };
    if (cfg().defaultSurface === 'telegram' && (cache.get(TELEGRAM_BOT_TOKEN) === undefined || telegramRefused)) {
      return {
        kind: 'credential',
        reason:
          `Telegram is the default surface, but the bot token ${TELEGRAM_BOT_TOKEN} is missing or was refused. ` +
          `Enter it with: mission-agent secret set ${TELEGRAM_BOT_TOKEN}`,
        since,
      };
    }
    const check = await checkModelLogin(loginDeps);
    if (!check.ok) return { kind: 'login', reason: check.reason, since };
    return undefined;
  }

  /** Checks the blocker again and tells the user when the pause ends. */
  async function reevaluateBlocker(): Promise<void> {
    const before = dispatcher.pauseRecord().blocker;
    const next = await computeBlocker();
    dispatcher.setBlocker(next);
    if (before !== undefined && next === undefined) {
      await dispatcher.notifyUser(
        dispatcher.isPaused()
          ? `Fixed: ${before.reason} The agent is still paused: ${pauseReason(dispatcher.pauseRecord())}`
          : 'The agent is no longer paused. Runs start again.',
        null,
        { status: true },
      );
    }
  }

  // ------------------------------------------------------------ dispatcher

  const dispatcher: Dispatcher = createDispatcher({
    registry,
    store,
    engine,
    approvals,
    triage,
    config: cfg,
    surfaces,
    label,
    paths,
    redact: (t) => redactor.redact(t),
    redactUnfinished: (t) => redactor.redactUnfinished(t),
    recheckBlocker: async () => {
      await loadSecrets();
      return computeBlocker();
    },
    now,
    log,
  });
  tellUser = (text) => void dispatcher.notifyUser(text).catch(() => undefined);
  runOrder = dispatcher;

  const surfaceHost: SurfaceHost = {
    incoming: (msg) => dispatcher.incoming(msg),
    answerApproval: (id, answer) => approvals.answer(id, answer),
    answerProposal: (id, choice) => dispatcher.answerProposal(id, choice),
    currentMissionName: () => dispatcher.currentMissionName(),
    label,
    store,
  };

  // ------------------------------------------------------------ Telegram (§F.1)

  let telegram: Surface | undefined;
  let telegramHeld = false;
  let authFailures = 0;

  function onTelegramError(err: Error): void {
    log(`Telegram: ${err.message}`);
    // A wrong bot token fails on every poll. Two refusals in a row count as a missing credential (§A.5).
    if (!(err instanceof TelegramError) || (err.code !== 401 && err.code !== 404)) return;
    authFailures += 1;
    if (authFailures < 2 || telegramRefused) return;
    telegramRefused = true;
    void stopTelegram();
    terminalOnly(
      `Telegram refused the bot token, so the Telegram surface is stopped. ` +
        `Enter the token again with: mission-agent secret set ${TELEGRAM_BOT_TOKEN}`,
    );
    if (cfg().defaultSurface === 'telegram') void reevaluateBlocker();
  }

  async function startTelegram(): Promise<void> {
    if (telegram !== undefined || telegramHeld || telegramRefused || loaded === undefined) return;
    if (cfg().telegramUserId === undefined || cache.get(TELEGRAM_BOT_TOKEN) === undefined) return;
    authFailures = 0;
    const make = options.createTelegramSurface ?? createTelegramSurface;
    const surfaceOptions: TelegramSurfaceOptions = {
      token: () => cache.get(TELEGRAM_BOT_TOKEN) ?? '',
      userId: () => cfg().telegramUserId,
      dataDir: (id) => paths.dataDir(id),
      missionName: shownName,
      generalMissionId: SYS_GENERAL,
      chatMissionId: SYS_CHAT,
      onError: onTelegramError,
      // The surface publishes the menu when it starts, also after a pairing (§F.1).
      commands: telegramCommands,
    };
    const apiBase = telegramApiBase();
    if (apiBase !== undefined) surfaceOptions.apiBaseUrl = apiBase;
    const surface = make(surfaceOptions);
    await surface.start(surfaceHost);
    telegram = surface;
    surfaces.add(surface);
  }

  /** The test variable that points the bot at a fake Telegram service on this machine (chapter 7.2). */
  function telegramApiBase(): string | undefined {
    const given = process.env[TELEGRAM_API_VARIABLE];
    if (given === undefined || given === '') return undefined;
    const url = testTelegramApiUrl(given);
    if (url === undefined) log(`${TELEGRAM_API_VARIABLE} is ignored: it must be http://127.0.0.1:<port>.`);
    return url;
  }

  async function stopTelegram(): Promise<void> {
    const surface = telegram;
    if (surface === undefined) return;
    telegram = undefined;
    surfaces.remove(surface.id);
    try {
      await surface.stop();
    } catch (err) {
      log(`The Telegram surface did not stop cleanly: ${errorText(err)}`);
    }
  }

  // ------------------------------------------------------------ mission changes (§A.4, §4.2.1)

  interface Known {
    name: string;
    status: MissionStatus;
    version: number;
  }
  let known = new Map<MissionId, Known>();
  const reportedErrors = new Set<string>();
  let missionChain: Promise<void> = Promise.resolve();

  const snapshot = (list: Manifest[]) =>
    new Map<MissionId, Known>(list.map((m) => [m.id, { name: m.name, status: m.status, version: m.version }]));

  /** Mission changes are handled one after the other. */
  function inMissionChain(fn: () => Promise<void>): Promise<void> {
    const run = missionChain.then(fn);
    missionChain = run.catch((err: unknown) => log(`A mission change was not fully handled: ${errorText(err)}`));
    return run;
  }

  function sayMissing(id: string, usedBy?: string): void {
    const text = missingCredentialText(id, usedBy);
    if (isTerminalOnlyCredential(id)) terminalOnly(text);
    else void dispatcher.notifyUser(text);
  }

  async function checkMissionCredentials(m: Manifest): Promise<void> {
    const ids = missionCredentialIds(m, sources);
    if (ids.length === 0) return;
    await loadSecrets(ids);
    for (const id of ids) if (cache.get(id) === undefined) sayMissing(id, m.name);
  }

  async function checkAllCredentials(): Promise<void> {
    for (const id of requiredIds()) if (cache.get(id) === undefined) sayMissing(id);
  }

  /** Tells the surfaces that the set of missions changed, so Telegram publishes its menu again (§F.1). */
  async function missionsChanged(): Promise<void> {
    for (const surface of surfaces.list()) {
      try {
        await surface.missionsChanged?.();
      } catch (err) {
        log(`The surface ${surface.id} could not update its list of mission commands: ${errorText(err)}`);
      }
    }
  }

  /** Removes what belongs to a deleted mission outside its folder (§4.2.1). Safe to call twice. */
  async function cleanUp(id: MissionId): Promise<void> {
    dispatcher.forgetMission(id);
    if (engine.running().includes(id)) await engine.stop(id);
    approvals.cancelForMission(id, 'the mission was deleted');
    store.deleteMissionState(id);
    for (const prefix of MISSION_STATE_PREFIXES) store.deleteState(prefix + id);
    // The copies of the library skills that its runs got (§A.3).
    try {
      rmSync(paths.runSkillsDir(id), { recursive: true, force: true });
    } catch {
      // The folder in state/ stays. Nothing reads it.
    }
    known.delete(id);
  }

  /** Moves `tools/` and `mcp-servers/` of an earlier version into `library/`, and keeps what could not move. */
  function moveLibrary(): void {
    let result: LibraryMove;
    try {
      result = moveToLibrary(paths);
    } catch (err) {
      result = { moved: [], movedSkills: [], clashes: [{ folder: 'tools', name: '', message: `The folders tools/, mcp-servers/ and core/skills/ could not be moved to library/: ${errorText(err)}` }] };
    }
    for (const line of result.moved) log(line);
    for (const c of result.clashes) log(c.message);
    libraryClashes = result.clashes;
    // Every mission had the skills of core/skills/. Each manifest file gets the names of the ones
    // that moved, when the registry loads it (§E.2.3).
    if (result.movedSkills.length > 0) {
      try {
        const count = oweSkillsToManifests(paths, result.movedSkills);
        log(`The skills ${result.movedSkills.join(', ')} moved to library/skills/. ${count} mission(s) keep them: each manifest gets their names when it loads.`);
      } catch (err) {
        log(`The skills ${result.movedSkills.join(', ')} moved to library/skills/, but the missions could not be told: ${errorText(err)}. Give them to the missions in the Settings page.`);
      }
    }
  }

  /** Loads the user's own tools from `library/tools/` (chapter 7.6). A broken tool never stops the start. */
  async function loadOwn(): Promise<void> {
    let load;
    try {
      load = await loadOwnTools({ paths, takenIds: builtinCatalog.toolIds(), redact: safeRedact });
    } catch (err) {
      load = { loaded: [], broken: [{ name: 'tools', reason: `The own tools could not be loaded: ${errorText(err)}` }] };
    }
    const result = catalogWithOwnTools(builtinDefs, load);
    ownLoaded = result.loaded;
    ownTools = { loaded: result.loaded, broken: result.broken, loadedAt: now().toISOString() };
    for (const t of result.loaded) log(`Loaded the own tool ${t.id} from library/tools/${t.name}.`);
    for (const b of result.broken) log(`Refused the own tool in library/tools/${b.name}: ${b.reason}`);
    rebuildCatalog();
    for (const c of mcpState.connections) log(`Connected the MCP server ${c.name}, with ${c.tools?.length ?? 0} tool(s) in its list.`);
    for (const b of mcpState.broken) log(`Refused the MCP server in library/mcp-servers/${b.name}.json: ${safeRedact(b.reason)}`);
  }

  // ------------------------------------------------------------ MCP servers that the user connected (§A.5)

  const MCP_RUN_ERROR = 'mcp.run_error:';
  const homeFolder = () => process.env.HOME || homedir();

  function refuseUrl(url: string): string | undefined {
    try {
      const u = new URL(url);
      const local = u.hostname === '127.0.0.1' || u.hostname === 'localhost';
      const port = Number(u.port || (u.protocol === 'https:' ? 443 : 80));
      if (local && server.port !== undefined && port === server.port) {
        return 'The address is the local server of this harness. A tool may not reach the routes of the pages.';
      }
    } catch {
      return 'The address is not valid.';
    }
    return undefined;
  }
  const mcpOptions: McpDefinitionOptions = { home: homeFolder, refuseUrl };

  /**
   * Builds the catalog from the tools of the harness, the own tools loaded at the start and the
   * files of `library/mcp-servers/` now. A connection imports no code, so this can run at any time (§A.5).
   */
  function rebuildCatalog(): void {
    const own = [...builtinDefs, ...ownLoaded.map((t) => t.definition)];
    let base = own;
    try {
      const g = googleIntegration.toolDefinitions(new Set(own.flatMap((d) => (d.id === undefined ? [] : [d.id]))));
      for (const [id, reason] of g.clashes) log(`Left out the Google tool ${id}: ${reason}`);
      base = [...own, ...g.defs];
    } catch (err) {
      log(`The tools of the Google accounts could not be built: ${errorText(err)}`);
    }
    try {
      const xs = xIntegration.toolDefinitions(new Set(base.flatMap((d) => (d.id === undefined ? [] : [d.id]))));
      for (const [id, reason] of xs.clashes) log(`Left out the X tool ${id}: ${reason}`);
      base = [...base, ...xs.defs];
    } catch (err) {
      log(`The tools of the X accounts could not be built: ${errorText(err)}`);
    }
    try {
      const result = catalogWithConnections(base, readConnections(paths), mcpOptions);
      toolCatalog.replace(result.catalog);
      mcpState = { connections: result.connections, broken: result.broken };
    } catch (err) {
      toolCatalog.replace(createToolCatalog(base));
      mcpState = { connections: [], broken: [{ name: 'mcp-servers', reason: `The MCP servers could not be read: ${errorText(err)}` }] };
    }
  }

  /** Reads the Google accounts again and applies them, as a change of a connection does (§A.6). */
  async function reloadGoogle(): Promise<void> {
    await googleIntegration.manager.reload();
    await reloadMcp();
    await scheduler?.refresh();
  }

  /** Reads the X accounts again and applies them, as a change of a connection does (§A.7). */
  async function reloadX(): Promise<void> {
    await xIntegration.manager.reload();
    await reloadMcp();
    await scheduler?.refresh();
  }

  async function reloadMcp(): Promise<void> {
    rebuildCatalog();
    registry.reload();
    await loadSecrets();
    await syncMissions();
  }

  function noteProcessServers(missionId: MissionId, results: { server: string; error?: string }[]): void {
    for (const r of results) {
      const c = mcpState.connections.find((x) => mcpServerName(x.name) === r.server);
      if (c === undefined) continue;
      try {
        if (r.error === undefined) store.deleteState(MCP_RUN_ERROR + c.name);
        else {
          store.setState(MCP_RUN_ERROR + c.name, JSON.stringify({ at: now().toISOString(), missionId, error: safeRedact(r.error) }));
          log(`The MCP server ${c.name} could not be started for a run of ${missionId}: ${safeRedact(r.error)}`);
        }
      } catch (err) {
        log(`The state of the MCP server ${c.name} could not be written: ${errorText(err)}`);
      }
    }
  }

  function mcpRunError(name: string): { at: string; missionId: string; error: string } | undefined {
    try {
      const raw = store.getState(MCP_RUN_ERROR + name);
      if (raw === undefined) return undefined;
      const v = JSON.parse(raw) as { at?: unknown; missionId?: unknown; error?: unknown };
      return { at: String(v.at ?? ''), missionId: String(v.missionId ?? ''), error: String(v.error ?? '') };
    } catch {
      return undefined;
    }
  }

  async function readMcpTools(settings: McpSettings): Promise<ReadToolsResult & { missing?: string[] }> {
    const names = secretNamesOf(settings);
    const ids = names.map((n) => credentialIdFor(settings.name, n));
    await loadSecrets(ids);
    const missing = ids.filter((id) => cache.get(id) === undefined);
    if (missing.length > 0) {
      return { ok: false, error: `The credential${missing.length === 1 ? '' : 's'} ${missing.join(', ')} ${missing.length === 1 ? 'has' : 'have'} no value. Enter ${missing.length === 1 ? 'it' : 'them'} first, then read the tools.`, missing };
    }
    const values: Record<string, string> = {};
    names.forEach((n, i) => (values[n] = cache.get(ids[i] as string) as string));
    if (settings.transport === 'address') {
      const refused = refuseUrl(settings.url as string);
      if (refused !== undefined) return { ok: false, error: refused };
    }
    const host = hostEnvFromProcess();
    const result = await readServerTools(
      settings.transport === 'command'
        ? { transport: 'command', command: settings.command as string, args: settings.args ?? [], env: values }
        : { transport: 'address', url: settings.url as string, headers: values },
      { hostEnv: host, cwd: homeFolder(), ...(options.mcpReadTimeoutMs !== undefined ? { timeoutMs: options.mcpReadTimeoutMs } : {}) },
    );
    // A text of the server is text from outside. No stored value may reach the page or a log.
    if (!result.ok) return { ok: false, error: safeRedact(result.error) };
    return { ...result, notes: result.notes.map(safeRedact) };
  }

  /** Tells the user once about each own tool that could not be loaded at this start. */
  async function reportBrokenTools(): Promise<void> {
    for (const b of ownTools.broken) {
      const key = `${b.name}: ${b.reason}`;
      if (reportedBrokenTools.has(key)) continue;
      reportedBrokenTools.add(key);
      await dispatcher.notifyUser(
        `The own tool in library/tools/${b.name} was not loaded: ${b.reason} A mission that lists it does not run. See Library, Tools in the Settings page.`,
      );
    }
  }

  function reportManifestErrors(): void {
    const current = new Set<string>();
    for (const e of registry.errors()) {
      const key = `${e.source}: ${e.message}`;
      current.add(key);
      if (!reportedErrors.has(key)) {
        reportedErrors.add(key);
        log(`Invalid manifest. ${key}`);
        void dispatcher.notifyUser(`The manifest ${e.source} is invalid, so its mission does not run: ${e.message}`);
      }
    }
    for (const key of [...reportedErrors]) if (!current.has(key)) reportedErrors.delete(key);
  }

  /** Compares the registry with what the harness last saw, and acts on each difference. */
  async function doSync(): Promise<void> {
    const list = registry.list();
    let changed = false;
    for (const m of list) {
      const prev = known.get(m.id);
      if (prev === undefined) {
        changed = true;
        if (m.status === 'active') await checkMissionCredentials(m);
        continue;
      }
      if (prev.name !== m.name || prev.status !== m.status || prev.version !== m.version) changed = true;
      if (prev.status === 'active' && m.status !== 'active') {
        // A frozen or archived mission does not run, so nothing of it may wait for the user (§A.4.3).
        approvals.cancelForMission(m.id, `the mission was ${m.status}`);
        if (engine.running().includes(m.id)) await engine.stop(m.id);
      }
      if (prev.version !== m.version && m.status === 'active') await checkMissionCredentials(m);
    }
    const next = snapshot(list);
    for (const id of known.keys()) {
      if (next.has(id)) continue;
      // A mission whose manifest became invalid leaves the menu too.
      changed = true;
      // A manifest that became invalid keeps its folder. Only a removed folder is a deletion.
      if (!existsSync(paths.missionDir(id))) await cleanUp(id);
    }
    known = next;
    reportManifestErrors();
    if (changed) await missionsChanged();
  }

  function syncMissions(): Promise<void> {
    return inMissionChain(doSync);
  }

  // ------------------------------------------------------------ local routes (§J.3)

  server.route('GET', STATUS_PATH, (_req, res) => res.json(status()));
  server.route('GET', SECRETS_REQUIRED_PATH, (_req, res) => res.json({ ids: requiredIds() }));
  server.route('POST', END_PAGE_SESSIONS_PATH, (req, res) => {
    const from = (req.body as { from?: unknown } | undefined)?.from === 'settings' ? 'settings' : 'command';
    const ended = pageSessions.endAll();
    recordChange({
      source: from,
      section: 'admin',
      action: 'end-page-sessions',
      target: 'pages',
      summary: `Ended every page session (${ended}). Each open page must be opened again with the settings or dashboard command.`,
    });
    res.json({ ok: true, ended });
  });
  server.route('POST', SECRETS_REFRESH_PATH, async (req, res) => {
    const id = (req.body as { id?: unknown } | undefined)?.id;
    if (!isCredentialId(id)) return res.text('The body must be {"id": "credential:<owner>.<name>"}.', 400);
    try {
      await refreshSecret(id);
    } catch (err) {
      return res.text(`The credential could not be read again: ${errorText(err)}`, 500);
    }
    res.json({ ok: true });
  });

  async function refreshSecret(id: string): Promise<void> {
    assertCredentialId(id);
    await cache.refresh(id);
    if (id === TELEGRAM_BOT_TOKEN) {
      telegramRefused = false;
      await stopTelegram();
      await startTelegram();
    }
    // A trigger whose credential was missing can start now.
    await scheduler?.refresh();
    const blocker = dispatcher.pauseRecord().blocker;
    if (blocker !== undefined && blocker.kind !== 'config') await reevaluateBlocker();
  }

  // ------------------------------------------------------------ watching agent.yaml

  let configWatcher: FSWatcher | undefined;
  let configTimer: ReturnType<typeof setTimeout> | undefined;
  let configSeen = '';

  /** The content of the three configuration files, to skip a reload when nothing changed. */
  function configFingerprint(): string {
    return CONFIG_FILES.map((f) => {
      try {
        return readFileSync(join(paths.root, f), 'utf8');
      } catch {
        return '\u0000missing';
      }
    }).join('\u0000');
  }

  // A check from the watcher and one from the Settings page run one after the other.
  let configChain: Promise<void> = Promise.resolve();
  function queueConfigCheck(): Promise<void> {
    const run = configChain.then(onConfigChanged);
    configChain = run.catch((err: unknown) => log(`The new configuration was not fully applied: ${errorText(err)}`));
    return configChain;
  }

  function scheduleConfigCheck(): void {
    if (configTimer !== undefined) clearTimeout(configTimer);
    configTimer = setTimeout(() => {
      configTimer = undefined;
      void queueConfigCheck();
    }, options.configDebounceMs ?? 300);
  }

  function watchConfig(): void {
    try {
      configWatcher = watch(paths.root, (_event, filename) => {
        if (filename === null || CONFIG_FILES.includes(filename)) scheduleConfigCheck();
      });
      configWatcher.on('error', (err) => log(`Watching agent.yaml stopped: ${errorText(err)}`));
    } catch (err) {
      log(`agent.yaml cannot be watched for changes: ${errorText(err)}`);
    }
    // On macOS the watcher misses changes made in the first moments after it starts. One check covers them.
    scheduleConfigCheck();
  }

  async function onConfigChanged(): Promise<void> {
    if (!running) return;
    const seen = configFingerprint();
    if (seen === configSeen) return;
    configSeen = seen;
    const hadConfig = loaded !== undefined;
    const before = loaded?.config;
    const beforeAll = JSON.stringify(loaded ?? null);
    if (!readConfig()) {
      if (configError !== reportedConfigError) {
        reportedConfigError = configError;
        const text = hadConfig
          ? `agent.yaml is invalid, so the harness keeps the last valid values. ${configError ?? ''}`
          : `agent.yaml is still not valid. ${configError ?? ''}`;
        log(text);
        terminal.notice(text, cfg().agentName);
      }
      if (!hadConfig) dispatcher.setBlocker(await computeBlocker());
      return;
    }
    reportedConfigError = undefined;
    registry.reload();
    await loadSecrets();
    if (cfg().telegramUserId === undefined) await stopTelegram();
    else await startTelegram();
    if (!hadConfig || dispatcher.pauseRecord().blocker !== undefined) await reevaluateBlocker();
    if (!hadConfig) await checkAllCredentials();
    await scheduler?.refresh();
    // The process kept ready for the chat mission was started with the old values (§3.3).
    if (JSON.stringify(loaded ?? null) !== beforeAll) engine.closeReady?.('the configuration changed');
    engine.prepareReady?.();
  }

  // ------------------------------------------------------------ start and stop

  let scheduler: Scheduler | undefined;
  let aliveTimer: ReturnType<typeof setInterval> | undefined;
  let releaseTimer: ReturnType<typeof setInterval> | undefined;
  const version = programVersion();
  let releaseProblem: string | undefined;

  /**
   * Once a day, looks for a newer release and tells the user about each one once (chapter 7.4).
   * The harness never installs it: the user runs the `update` command.
   */
  async function lookForRelease(): Promise<void> {
    const check = options.releaseCheck;
    if (check === undefined || !running) return;
    const last = Date.parse(store.getState(STATE_KEYS.releaseCheckedAt) ?? '');
    const sinceLast = now().getTime() - last;
    if (Number.isFinite(last) && sinceLast >= 0 && sinceLast < RELEASE_CHECK_EVERY_MS) return;
    const result = await check();
    if (!running) return;
    if (!result.ok) {
      // A check that got no answer is tried again at the next look. Its reason is logged once.
      if (result.reason !== releaseProblem) log(`The check for a newer release got no answer: ${result.reason}`);
      releaseProblem = result.reason;
      return;
    }
    releaseProblem = undefined;
    storeRelease(result);
    if (!result.newer || store.getState(STATE_KEYS.releaseNoticed) === result.latest) return;
    store.setState(STATE_KEYS.releaseNoticed, result.latest);
    await dispatcher.notifyUser(
      `Version ${result.latest} of the harness is available. This agent runs version ${result.current}. ` +
        `To install it, open the dashboard and press Install, or run in a terminal: mission-agent update --root ${shellQuote(paths.root)}`,
    );
  }

  /** Stores what a check that got an answer found, and when. */
  function storeRelease(result: Extract<ReleaseCheck, { ok: true }>): string {
    const at = now().toISOString();
    store.setState(STATE_KEYS.releaseCheckedAt, at);
    store.setState(STATE_KEYS.releaseLatest, result.latest);
    if (result.newer && result.notes !== undefined) store.setState(STATE_KEYS.releaseNotes, result.notes);
    else if (!result.newer) store.deleteState(STATE_KEYS.releaseNotes);
    return at;
  }

  async function checkReleaseNow(): Promise<ReleaseCheck & { checkedAt?: string }> {
    const check = options.releaseCheck;
    if (check === undefined) return { ok: false, reason: 'This harness does not look for releases.' };
    const result = await check();
    if (!result.ok) return result;
    return { ...result, checkedAt: storeRelease(result) };
  }

  function releaseInfo(): ReleaseInfo {
    const info: ReleaseInfo = { newer: false };
    if (version !== undefined) info.installed = version;
    const latest = store.getState(STATE_KEYS.releaseLatest);
    const checkedAt = store.getState(STATE_KEYS.releaseCheckedAt);
    const notes = store.getState(STATE_KEYS.releaseNotes);
    if (latest !== undefined) info.latest = latest;
    if (checkedAt !== undefined) info.checkedAt = checkedAt;
    const a = latest === undefined ? undefined : parseVersion(latest);
    const b = version === undefined ? undefined : parseVersion(version);
    info.newer = a !== undefined && b !== undefined && compareVersions(a, b) > 0;
    if (info.newer && notes !== undefined) info.notes = notes;
    return info;
  }

  function lookForReleaseSafely(): void {
    lookForRelease().catch((err: unknown) => log(`The check for a newer release failed: ${errorText(err)}`));
  }
  let running = false;
  let startedAt: string | undefined;
  let missed: MissedTimerRun[] = [];

  /** Keeps the missed timer runs that the scheduler reports at the start, for the dashboard. */
  function noteMissed(missionId: MissionId, event: TriggerEvent): void {
    const d = event.data;
    if (event.triggerId !== cronTrigger.id || d.missed !== true) return;
    missed.push({
      missionId,
      expression: String(d.expression ?? ''),
      dueAt: String(d.scheduledAt ?? event.time),
      count: typeof d.missedCount === 'number' ? d.missedCount : 1,
      countIsMinimum: d.missedCountIsMinimum === true,
    });
  }

  function status(): HarnessStatus {
    const rec = dispatcher.pauseRecord();
    const busy = new Set(dispatcher.busy());
    const out: HarnessStatus = {
      running,
      pid: process.pid,
      paused: dispatcher.isPaused(),
      pauseReason: pauseReason(rec),
      pause: rec,
      defaultSurface: cfg().defaultSurface,
      telegramRunning: telegram !== undefined,
      missions: registry
        .list()
        .map((m) => ({ id: m.id, name: m.name, status: m.status, version: m.version, running: busy.has(m.id) })),
      manifestErrors: registry.errors(),
    };
    if (version !== undefined) out.version = version;
    if (startedAt !== undefined) out.startedAt = startedAt;
    if (loaded !== undefined) out.agentName = loaded.config.agentName;
    if (configError !== undefined) out.configError = configError;
    return out;
  }

  async function start(): Promise<void> {
    if (running) return;
    // A second harness must not replace the server file of one that runs (§J.3).
    const info = readServerFile(paths);
    if (info !== undefined && (await isServerAlive(info))) throw new HarnessAlreadyRunningError(paths.root, info.pid);

    const startTime = now();
    // Read before anything starts: an update holds the lock until its harness answers (chapter 7.5).
    let busyReason: string | undefined;
    try {
      busyReason = options.maintenanceBusy?.();
    } catch (err) {
      busyReason = `the lock of the maintenance program could not be read: ${errorText(err)}`;
    }
    const startRecord = recordStart(store, startTime);
    try {
      await startInner(startRecord);
      openResult = openAtStartLater(startRecord, busyReason);
    } catch (err) {
      // A start that failed is not a crash of a running harness.
      store.deleteState(STATE_KEYS.running);
      await server.stop().catch(() => undefined);
      throw err;
    }
  }

  async function startInner(startRecord: ReturnType<typeof recordStart>): Promise<void> {
    missed = [];
    configSeen = configFingerprint();
    readConfig();
    // The folders of an earlier version move to library/ before the own tools and the connections are read (§E.2.3).
    moveLibrary();
    await googleIntegration.manager.reload().catch((err: unknown) => log(`The Google accounts could not be read: ${errorText(err)}`));
    await xIntegration.manager.reload().catch((err: unknown) => log(`The X accounts could not be read: ${errorText(err)}`));
    await loadOwn();
    registry.reload();
    known = snapshot(registry.list());

    // Requests left by the last run of the harness are cancelled before any new one (§G).
    const stale = clearStaleApprovals(store);
    for (const r of stale) {
      store.addNotice(
        r.missionId,
        `Your request for ${r.action} was cancelled because the harness restarted. The action did not run. Ask again if it is still needed.`,
      );
    }

    // A run that was in progress is not continued and not repeated (§H).
    const interrupted = takeInterruptedRuns(store);
    const stopReason = 'The harness stopped while this run was in progress. The run is not continued and not repeated.';
    for (const r of interrupted) {
      // The harness was last seen alive at lastStoppedAt, which can be before the run started.
      const seen = startRecord.lastStoppedAt;
      const endedAt = seen !== undefined && seen > r.startedAt ? seen : r.startedAt;
      try {
        store.insertRun({
          missionId: r.missionId,
          manifestVersion: r.manifestVersion,
          startedAt: r.startedAt,
          endedAt,
          input: r.input,
          toolsCalled: [],
          inputTokens: 0,
          outputTokens: 0,
          costUsd: 0,
          status: 'failed',
          error: stopReason,
          finalText: '',
        });
      } catch (err) {
        log(`The interrupted run of ${r.missionId} could not be recorded: ${errorText(err)}`);
      }
      store.addNotice(r.missionId, `Your run that started at ${r.startedAt} was interrupted because the harness stopped. It may have acted in part.`);
    }

    await loadSecrets();
    if (startRecord.pauseForCrashes) await dispatcher.hold('crash', CRASH_TEXT, false);
    const blocker = await computeBlocker();

    await terminal.start(surfaceHost);
    // A page that asks for data from now on counts as an open page (§J.3).
    pageSeen = false;
    onPageVisit = () => {
      pageSeen = true;
    };
    const wantedPort = storedPagesPort();
    await server.start();
    const actualPort = server.port;
    let temporaryPortNotice: string | undefined;
    if (wantedPort === undefined) {
      // First start (or no valid stored port): remember the port that the system chose.
      try {
        if (actualPort !== undefined) store.setState(STATE_KEYS.serverPort, String(actualPort));
      } catch (err) {
        log(`The port of the local server could not be kept: ${errorText(err)}`);
      }
    } else if (actualPort !== undefined && actualPort !== wantedPort) {
      // The stored port was in use: keep it for the next start and tell the user once.
      temporaryPortNotice =
        `Port ${wantedPort} was in use when the agent started. Its pages answer at http://127.0.0.1:${actualPort} until the next start. ` +
        'You can choose another port in Settings, Admin, Computer.';
      log(temporaryPortNotice);
    }
    running = true;
    startedAt = now().toISOString();
    try {
      await startTelegram();
    } catch (err) {
      log(`The Telegram surface did not start: ${errorText(err)}`);
    }

    registry.onChange(() => void syncMissions());
    registry.watch();
    watchConfig();

    // What the user must know about this start.
    if (startRecord.crashed) log('The harness did not stop cleanly the last time it ran.');
    if (temporaryPortNotice !== undefined) {
      try {
        await dispatcher.notifyUser(temporaryPortNotice);
      } catch (err) {
        log(`The notice about the temporary port could not be sent: ${errorText(err)}`);
      }
    }
    if (stale.length > 0) {
      const list = stale.map((r) => `${registry.get(r.missionId)?.name ?? r.missionId}: ${r.action}`).join('; ');
      await dispatcher.notifyUser(
        `The harness restarted, so ${stale.length === 1 ? 'one approval request' : `${stale.length} approval requests`} ` +
          `that waited were cancelled (${list}). Each mission can ask again at its next run.`,
      );
    }
    for (const r of interrupted) {
      const name = registry.get(r.missionId)?.name ?? r.missionId;
      await dispatcher.notifyUser(
        `A run of ${name} that started at ${r.startedAt} was in progress when the harness stopped. ` +
          'It is recorded as failed in the logbook and is not repeated.',
        registry.get(r.missionId) === undefined ? null : r.missionId,
      );
    }
    await reportBrokenTools();
    reportManifestErrors();
    if (loaded !== undefined) await checkAllCredentials();

    // Setting the blocker also starts the work that waits, when the agent is not paused.
    dispatcher.setBlocker(blocker);
    if (dispatcher.isPaused()) {
      const text = `The harness started paused. ${pauseReason(dispatcher.pauseRecord())}`;
      log(text);
      if (blocker?.kind === 'credential') terminal.notice(text, cfg().agentName, { status: true });
      else await dispatcher.notifyUser(text, null, { status: true });
    }

    scheduler = createScheduler({
      catalog: triggerCatalog,
      registry,
      credentials: (ids) => cache.pick(ids),
      ...(startRecord.lastStoppedAt !== undefined ? { lastStoppedAt: startRecord.lastStoppedAt } : {}),
      onEvent: (missionId, event) => {
        noteMissed(missionId, event);
        dispatcher.onEvent(missionId, event);
      },
      onError: (triggerId, err) => log(`Trigger ${triggerId}: ${err.message}`),
      position: (triggerId) => ({
        get: (key) => store.getState(`${TRIGGER_POSITION_PREFIX}${triggerId}|${key}`),
        set: (key, value) => store.setState(`${TRIGGER_POSITION_PREFIX}${triggerId}|${key}`, value),
        delete: (key) => store.deleteState(`${TRIGGER_POSITION_PREFIX}${triggerId}|${key}`),
      }),
      notify: (triggerId, text, missionIds) => {
        log(`Trigger ${triggerId}: ${text}`);
        for (const id of missionIds) {
          try {
            store.addNotice(id, text);
          } catch (err) {
            log(`A notice could not be added for ${id}: ${errorText(err)}`);
          }
        }
        void dispatcher.notifyUser(text).catch(() => undefined);
      },
    });
    await scheduler.start();

    // A crash writes nothing, so the harness writes that it is alive every minute.
    recordAlive(store, now());
    aliveTimer = setInterval(() => {
      try {
        recordAlive(store, now());
      } catch (err) {
        log(`last_alive_at could not be written: ${errorText(err)}`);
      }
    }, options.aliveIntervalMs ?? 60_000);
    aliveTimer.unref();

    if (options.releaseCheck !== undefined) {
      releaseTimer = setInterval(lookForReleaseSafely, options.releaseCheckPollMs ?? 60 * 60_000);
      releaseTimer.unref();
      lookForReleaseSafely();
    }
  }

  // ------------------------------------------------------------ the open of the dashboard at a start (§J.3)

  let pageSeen = false;
  let openResult: Promise<OpenAtStart> = Promise.resolve({ outcome: 'skipped', reason: 'the harness has not started' });
  let openTimer: ReturnType<typeof setTimeout> | undefined;
  let endOpenWait: (() => void) | undefined;

  /** Why the harness opens nothing at this start, or undefined when it may open the dashboard. */
  function openSkipReason(startRecord: ReturnType<typeof recordStart>, busyReason: string | undefined): string | undefined {
    if (options.openPage === undefined) return 'no opener was given';
    if (options.openAtStart === false) return 'the start command has --no-open';
    if (loaded === undefined) return 'the first setup is not done: agent.yaml is missing or invalid';
    if (!cfg().openDashboardAtStart) return 'open_dashboard_at_start is false in agent.yaml';
    const blocker = dispatcher.pauseRecord().blocker;
    if (blocker?.kind === 'config' || blocker?.kind === 'login') return 'the first setup is not done: the model login does not work';
    if (busyReason !== undefined) return busyReason;
    if (startRecord.crashed) {
      const last = Date.parse(store.getState(STATE_KEYS.pagesOpenedAt) ?? '');
      if (Number.isFinite(last) && now().getTime() - last < REOPEN_AFTER_CRASH_MS) {
        return 'the harness did not stop cleanly, and it opened the dashboard less than an hour ago';
      }
    }
    return undefined;
  }

  async function openAtStartLater(startRecord: ReturnType<typeof recordStart>, busyReason: string | undefined): Promise<OpenAtStart> {
    const reason = openSkipReason(startRecord, busyReason);
    if (reason !== undefined) {
      // A harness built without an opener says nothing: tests and scripts open nothing by design.
      if (options.openPage !== undefined) log(`The dashboard was not opened at the start: ${reason}.`);
      return { outcome: 'skipped', reason };
    }
    if (!pageSeen) {
      await new Promise<void>((resolve) => {
        endOpenWait = resolve;
        onPageVisit = () => {
          pageSeen = true;
          resolve();
        };
        openTimer = setTimeout(resolve, options.openWaitMs ?? OPEN_WAIT_MS);
        openTimer.unref();
      });
      if (openTimer !== undefined) clearTimeout(openTimer);
      endOpenWait = undefined;
    }
    onPageVisit = undefined;
    if (!running) return { outcome: 'skipped', reason: 'the harness stopped during the wait' };
    if (pageSeen) {
      log('A page of the agent is open, so the harness opened no new one.');
      return { outcome: 'page-open' };
    }
    const info = readServerFile(paths);
    if (info === undefined) return { outcome: 'failed', reason: 'state/server could not be read' };
    const url = pageUrl(info, '/dashboard');
    try {
      await (options.openPage as (url: string) => Promise<void>)(url);
    } catch (err) {
      const why = errorText(err);
      log(`The dashboard could not be opened at the start: ${why}`);
      return { outcome: 'failed', reason: why };
    }
    try {
      store.setState(STATE_KEYS.pagesOpenedAt, now().toISOString());
    } catch {
      // Only the rule after a crash reads it.
    }
    log('Opened the dashboard in the browser.');
    return { outcome: 'opened', url };
  }

  let storeOpen = true;
  function closeStore(): void {
    if (!storeOpen) return;
    storeOpen = false;
    store.close();
  }

  async function stop(): Promise<void> {
    // A harness whose start failed still holds the database open.
    if (!running) return closeStore();
    running = false;
    if (openTimer !== undefined) clearTimeout(openTimer);
    endOpenWait?.();
    onPageVisit = undefined;
    pairAbort?.abort();
    signIn.stop();
    if (aliveTimer !== undefined) clearInterval(aliveTimer);
    if (releaseTimer !== undefined) clearInterval(releaseTimer);
    if (configTimer !== undefined) clearTimeout(configTimer);
    configWatcher?.close();
    registry.stopWatching();
    await scheduler?.stop();

    // No new run starts. The runs in progress are stopped, and their logbook rows are written.
    dispatcher.close();
    engine.closeReady?.('the harness is stopping', true);
    const deadline = Date.now() + (options.stopWaitMs ?? 20_000);
    while (dispatcher.busy().length > 0 && Date.now() < deadline) {
      for (const id of engine.running()) await engine.stop(id);
      await Promise.race([dispatcher.idle(), delay(200)]);
    }
    // A run counts as finished at its result. Its SDK process may still be ending (§3.3).
    await Promise.race([engine.settled(), delay(Math.max(0, deadline - Date.now()))]);
    approvals.cancelAll('the harness is stopping');
    await missionChain.catch(() => undefined);

    await stopTelegram();
    await terminal.stop();
    await server.stop();
    recordCleanStop(store, now());
    closeStore();
  }

  // ------------------------------------------------------------ what the local pages need (§J)

  let pairAbort: AbortController | undefined;

  async function currentBotToken(): Promise<string | undefined> {
    await cache.refresh(TELEGRAM_BOT_TOKEN);
    return cache.get(TELEGRAM_BOT_TOKEN);
  }

  const noBotToken = `No bot token is stored. Enter the token of ${TELEGRAM_BOT_TOKEN} first.`;

  async function checkTelegramBot(): Promise<BotCheck> {
    const token = await currentBotToken();
    if (token === undefined) return { ok: false, reason: noBotToken };
    return checkBot(token, options.telegramFetch, telegramApiBase());
  }

  async function pairTelegram(opts: { code: string; timeoutMs: number; signal?: AbortSignal }): Promise<number> {
    if (telegram !== undefined) throw new Error('The Telegram surface is running. Stop it before the pairing.');
    if (pairAbort !== undefined) throw new Error('A pairing is already in progress.');
    if (!running) throw new Error('The harness is not running.');
    const token = await currentBotToken();
    if (token === undefined) throw new Error(noBotToken);
    const abort = new AbortController();
    pairAbort = abort;
    try {
      return await pairTelegramUser({
        token,
        code: opts.code,
        timeoutMs: opts.timeoutMs,
        signal: opts.signal === undefined ? abort.signal : AbortSignal.any([abort.signal, opts.signal]),
        ...(options.telegramFetch !== undefined ? { fetchFn: options.telegramFetch } : {}),
        ...(telegramApiBase() !== undefined ? { baseUrl: telegramApiBase() as string } : {}),
      });
    } finally {
      if (pairAbort === abort) pairAbort = undefined;
    }
  }

  async function reloadConfigNow(): Promise<{ ok: true } | { ok: false; error: string }> {
    if (running) await queueConfigCheck();
    else readConfig();
    if (loaded !== undefined && configError === undefined) return { ok: true };
    return { ok: false, error: configError ?? configBlockerText() };
  }

  async function checkLoginNow(): Promise<LoginCheck> {
    await loadSecrets();
    const check = await checkModelLogin(loginDeps);
    const blocker = dispatcher.pauseRecord().blocker;
    if (check.ok && running && blocker !== undefined && blocker.kind !== 'config') await reevaluateBlocker();
    return check;
  }

  const signIn = createSignIn({
    configDir: () => configDirFor(paths, options.sdkConfigDir),
    checkLogin: checkLoginNow,
    log,
    now,
    ...options.signIn,
  });

  return {
    paths,
    store,
    registry,
    server,
    pageSessions,
    dispatcher,
    approvals,
    terminal,
    start,
    stop,
    status,
    openAtStart: () => openResult,
    handleEvent: (missionId, event) => dispatcher.onEvent(missionId, event),
    requiredCredentials: requiredIds,
    refreshSecret,
    async settle() {
      // A run can change a mission, so the two waits repeat until neither has work left.
      for (let i = 0; i < 20; i++) {
        await missionChain;
        await dispatcher.idle();
        await missionChain;
        if (dispatcher.busy().length === 0) return;
      }
    },
    telegram: {
      async stop() {
        telegramHeld = true;
        await stopTelegram();
      },
      async start() {
        telegramHeld = false;
        await startTelegram();
      },
      running: () => telegram !== undefined,
      check: checkTelegramBot,
      pair: pairTelegram,
    },
    config: () => loaded,
    configError: () => configError,
    reloadConfig: reloadConfigNow,
    secrets: {
      async has(id) {
        assertCredentialId(id);
        return secretStore.has(id);
      },
      async set(id, value) {
        assertCredentialId(id);
        await secretStore.set(id, value);
        await refreshSecret(id);
      },
      async delete(id) {
        assertCredentialId(id);
        const deleted = await secretStore.delete(id);
        await refreshSecret(id);
        return deleted;
      },
    },
    checkLogin: checkLoginNow,
    signIn,
    catalogs: { tools: toolCatalog, triggers: triggerCatalog },
    ownTools: () => ownTools,
    libraryClashes: () => libraryClashes.map((c) => ({ ...c })),
    google: {
      integration: googleIntegration,
      reload: () => reloadGoogle(),
      port: () => server.port,
      forget: (name) => {
        try {
          store.deleteState(`${TRIGGER_POSITION_PREFIX}${GMAIL_TRIGGER_ID}|${positionKey(name)}`);
          store.deleteState(`${TRIGGER_POSITION_PREFIX}${CALENDAR_CHANGED_TRIGGER_ID}|${calendarPositionKey(name)}`);
          store.deleteState(`${TRIGGER_POSITION_PREFIX}${DRIVE_CHANGED_TRIGGER_ID}|${drivePositionKey(name)}`);
          googleIntegration.forgetFolders(name);
        } catch (err) {
          log(`The saved point of the Google account ${name} could not be removed: ${errorText(err)}`);
        }
      },
    },
    x: {
      integration: xIntegration,
      reload: () => reloadX(),
      port: () => server.port,
      forget: (name, queries) => {
        try {
          store.deleteState(`${TRIGGER_POSITION_PREFIX}${X_MENTION_TRIGGER_ID}|${xPositionKey('mention', name)}`);
          for (const q of queries) store.deleteState(`${TRIGGER_POSITION_PREFIX}${X_POST_TRIGGER_ID}|${xPositionKey('post', name, q)}`);
        } catch (err) {
          log(`The saved positions of the X account ${name} could not be removed: ${errorText(err)}`);
        }
      },
    },
    mcp: {
      state: () => ({ connections: [...mcpState.connections], broken: [...mcpState.broken] }),
      reload: () => reloadMcp(),
      readTools: (settings) => readMcpTools(settings),
      runError: (name) => mcpRunError(name),
      clearRunError: (name) => {
        try {
          store.deleteState(MCP_RUN_ERROR + name);
        } catch {
          // Nothing to clear.
        }
      },
      refuseUrl,
    },
    builtinToolIds: () => builtinCatalog.toolIds(),
    missedTimerRuns: () => [...missed],
    redact: (text) => redactor.redact(text),
    release: { checkNow: checkReleaseNow, last: releaseInfo },
    recordChange,
    pagesAddress: () => ({ host: '127.0.0.1', port: server.port, setPort: storedPagesPort() }),
    async movePagesPort(nextPort: number): Promise<void> {
      const before = server.port;
      await server.moveTo(nextPort);
      store.setState(STATE_KEYS.serverPort, String(nextPort));
      log(`Moved the local server from port ${before ?? 'none'} to port ${nextPort}.`);
    },
    missions: {
      changed: () => syncMissions(),
      cleanUp: (id) => inMissionChain(() => cleanUp(id)),
      stop: (id) => dispatcher.stopMission(id, 'the user stopped the run in the Settings page'),
      running: () => engine.running(),
      newSession(id) {
        if (engine.running().includes(id) || dispatcher.busy().includes(id)) {
          return { ok: false, reason: 'The mission has a run in progress. Stop it first, or wait until it ends.' };
        }
        store.deleteSession(id);
        return { ok: true };
      },
      forget: (id) => dispatcher.forgetMission(id),
    },
  };
}
