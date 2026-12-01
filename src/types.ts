/**
 * Shared types of the harness. Every module builds against this file.
 * Section numbers such as §A.4 refer to docs/design.md.
 * The self-improvement loop (§I) and signals (§A.4.7) are not built yet.
 */

// ---------------------------------------------------------------- basic ids

/** `m_` plus 12 lowercase base32 characters, or `sys-<name>` for a system mission (§A.4). */
export type MissionId = string;

/** The chat mission: the first contact of the user in the chat (§4.1). */
export const SYS_CHAT = 'sys-chat';
/** The general agent: the mission for work that needs the web, current facts or more time (§4.1). */
export const SYS_GENERAL = 'sys-general';
export const SYS_MISSION_ADMIN = 'sys-mission-admin';

export type Effort = 'low' | 'medium' | 'high' | 'xhigh' | 'max';

// ---------------------------------------------------------------- agent configuration (§A.1)

export interface RunLimits {
  /** One step is one model call. */
  maxSteps: number;
  maxCostUsd: number;
  maxMinutes: number;
}

/** The content of `agent.yaml`, with defaults applied. Keys in the file use snake_case. */
export interface AgentConfig {
  agentName: string;
  defaultSurface: 'telegram' | 'terminal';
  /** The numeric id of the user's Telegram account. Unset when Telegram is not used. */
  telegramUserId?: number;
  modelLogin: 'api_key' | 'subscription';
  maxIndexLineChars: number;
  maxNoteBytes: number;
  coreMemoryMaxLines: number;
  coreMemoryMaxLineChars: number;
  maxInstructionsChars: number;
  maxDescriptionChars: number;
  runLimits: RunLimits;
  maxCostPerDayUsd: number;
  approvalWaitHours: number;
  triageSwitchConfidence: number;
  retriesAfterFailure: number;
  defaultModel: string;
  defaultEffort: Effort;
  triageModel: string;
  triageEffort: Effort;
  /**
   * Keeps one SDK process started for the next run of the chat mission, so that run skips the
   * start of a process (§3.3). It holds one more process in memory.
   */
  keepChatProcessReady: boolean;
  /** Opens the dashboard at a start of the harness when no page of the agent is open (§J.3). */
  openDashboardAtStart: boolean;
}

/** The agent configuration plus the two text files that belong to it (§A.1, §A.2). */
export interface LoadedConfig {
  config: AgentConfig;
  /** The core text, with `{agent name}` already replaced. */
  coreText: string;
  /** The paragraph about saving notes (§I.1). Empty when its file does not exist. */
  noteParagraph: string;
}

// ---------------------------------------------------------------- manifest (§A.4)

/**
 * `frozen` and `archived` both stop a mission. An archived mission is one the user keeps but no
 * longer uses: it is also hidden from the lists of the Settings page and the dashboard (§A.4).
 */
export type MissionStatus = 'active' | 'frozen' | 'archived';

export interface TriggerSubscription {
  /** A trigger id, such as `trigger:cron`. */
  use: string;
  /** Parameters of the subscription, such as `at` for a timer. */
  [param: string]: unknown;
}

export type GateKind = 'gate:allow' | 'gate:require_approval' | 'gate:deny';

export interface GateRule {
  use: GateKind;
  /** An action id, such as `action:email.send`. */
  for: string;
  /** The sentence shown to the user in the approval request. */
  note?: string;
}

/** The value of `format` in a manifest that follows the access rule of version 0.2.10 (§D.3). */
export const MANIFEST_FORMAT = 2;

export interface Manifest {
  /**
   * 2 for the access rule of §D.3: an operation with no gate is off. A manifest without it is a
   * legacy manifest, written before version 0.2.10. The registry converts a legacy manifest when it
   * loads it, so that every operation keeps the access it had.
   */
  format?: typeof MANIFEST_FORMAT;
  id: MissionId;
  name: string;
  description: string;
  version: number;
  status: MissionStatus;
  triggers: TriggerSubscription[];
  /** Tool ids, such as `tool:gmail`. */
  tools: string[];
  /**
   * The settings of a listed tool that takes settings, by tool id, such as the folders of a Drive
   * tool (§A.4). In the file, such a tool is a mapping in `tools`: `{use: tool:drive_work, folders:
   * {...}}`. The key is left out when no tool has settings.
   */
  toolSettings?: Record<string, ToolSettings>;
  /**
   * The names of the skills of the library that the mission may use, such as `summarise-mail`
   * (§A.3). A skill that is not listed is off. The key is left out when the list is empty.
   */
  skills?: string[];
  context: { instructions: string };
  /** Signal ids. Accepted and validated as a list of strings, not used yet. */
  signals: string[];
  gates: GateRule[];
  /** A model id, or `default`. */
  model?: string;
  effort?: Effort;
  /** Lower than the harness defaults, never higher (§D). */
  limits?: Partial<{ max_steps: number; max_cost_usd: number; max_minutes: number }>;
}

/** The settings of one tool in a manifest: every key of its mapping in `tools` but `use`. */
export type ToolSettings = Record<string, unknown>;

/** The part of a manifest that the checks of a trigger subscription read. */
export type ManifestAccess = Pick<Manifest, 'tools' | 'gates'> & Partial<Pick<Manifest, 'toolSettings'>>;

/** What the mission admin gives to create or edit a mission. The registry sets id and version. */
export type ManifestDraft = Omit<Manifest, 'id' | 'version' | 'status'> & { status?: MissionStatus };

export interface ManifestError {
  /** The manifest file, or the mission id for a manifest that is part of the code. */
  source: string;
  message: string;
}

/**
 * A mission whose folder is not named after it yet (§A.4): its move waits for the end of a run,
 * or it cannot move because a folder with its name exists already.
 */
export interface FolderNote {
  id: MissionId;
  name: string;
  /** The folder the mission is in now, under `missions/`. */
  folder: string;
  kind: 'waits' | 'clash';
  message: string;
}

/** One operation of a tool, as the access rule needs it (§D.3). */
export interface ToolOperation {
  /** An action id, such as `action:email.send`. */
  action: string;
  effect: 'read' | 'change';
}

/** The ids of the code that a manifest can refer to. The registry validates against it. */
export interface CodeCatalog {
  toolIds(): string[];
  /** The operations of a tool, in the order of its declaration. Undefined for a tool that does not exist. */
  toolOperations(toolId: string): ToolOperation[] | undefined;
  triggerIds(): string[];
  actionIds(): string[];
  /** Mission ids that may list the tool. Undefined means any mission. */
  toolReservedFor(toolId: string): MissionId[] | undefined;
  /** Returns an error text, or null when the parameters of a subscription are valid. */
  validateTriggerParams(sub: TriggerSubscription): string | null;
  /**
   * What a subscription needs from the rest of the manifest, such as the mail trigger, which needs
   * the mail tool of its account (§A.6). Returns an error text, or null. Optional.
   */
  triggerProblem?(sub: TriggerSubscription, manifest: ManifestAccess): string | null;
  /**
   * The problems of the settings of a tool in a manifest (§A.4), or undefined when the tool takes no
   * settings. `write` is set for a write and gives the settings that the manifest had before; at a
   * load it is undefined, and only the form of the settings is checked. Optional.
   */
  toolSettingsProblems?(toolId: string, settings: ToolSettings, write: { before: ToolSettings | undefined } | undefined): string[] | undefined;
  /** The settings of a tool in words, for the overview note, or undefined. Optional. */
  toolSettingsText?(toolId: string, settings: ToolSettings): string | undefined;
  /**
   * Why a tool id that a manifest lists is not loaded, when the harness knows: an own tool that is
   * broken, archived or waits for a restart (chapter 7.6). Undefined when it knows nothing.
   */
  toolProblem?(toolId: string): string | undefined;
}

export interface EditOptions {
  /**
   * True when the user edits in person in the Settings page. It allows a change of a system
   * mission whose manifest is a file, the general agent (§5.2). The mission admin never sets it.
   */
  systemFile?: boolean;
}

/** The valid manifests, kept in memory (§A.4, Mission registry). */
export interface MissionRegistry {
  /** Every valid manifest, system missions included. */
  list(): Manifest[];
  get(id: MissionId): Manifest | undefined;
  getByName(name: string): Manifest | undefined;
  errors(): ManifestError[];
  /** The missions whose folder waits for a move or cannot move (§A.4). */
  folderNotes(): FolderNote[];
  /**
   * Scans `missions/` again. Raises `version` in a file whose content changed, and moves each user
   * mission's folder to `missions/<name>/` when it can (§A.4).
   */
  reload(): void;
  onChange(listener: () => void): void;
  /** Starts and stops watching `missions/` for changed files. */
  watch(): void;
  stopWatching(): void;
  /** The four operations of the mission admin (§4.2.1). Each one validates before it writes. */
  create(draft: ManifestDraft): Manifest;
  /**
   * Adds a mission that comes with its own id and files, such as one of the mission library.
   * `sourceDir` holds its `manifest.yaml`, and optionally a `README.md` and a `skills/` folder.
   */
  /**
   * `pendingTools`: own tools written to `library/tools/` that load at the next start (chapter 7.6).
   * `access`: `keep` installs the gates as the file has them, except that a `gate:allow` of a
   * changing operation is refused. `none` removes every gate and every tool, so the mission
   * arrives with every operation off. `asked` keeps the gates of the tools named in `tools`,
   * with a `gate:allow` of a changing operation lowered to `gate:require_approval`, and removes
   * the other tools and their gates (chapter 5.2).
   * `skills`: the skills of the library that the mission keeps (§A.3). Without it, `keep` keeps
   * the list of the file, and any other access leaves the list empty.
   */
  install(
    sourceDir: string,
    options?: {
      pendingTools?: readonly { id: string; actions: string[]; operations?: readonly ToolOperation[] }[];
      access?: { kind: 'keep' } | { kind: 'none' } | { kind: 'asked'; tools: readonly string[] };
      skills?: readonly string[];
    },
  ): Manifest;
  edit(id: MissionId, patch: Partial<ManifestDraft>, options?: EditOptions): Manifest;
  /** Replaces the manifest with a whole YAML text, for the Settings page (§5.2). The id must stay the same. */
  editText(id: MissionId, text: string, options?: EditOptions): Manifest;
  /** The text of the manifest file. Undefined for a manifest that is part of the code. */
  textOf(id: MissionId): string | undefined;
  setStatus(id: MissionId, status: MissionStatus): Manifest;
  /** Removes the mission's folder and its archived notes. The caller removes the session and the approvals. */
  remove(id: MissionId): void;
}

// ---------------------------------------------------------------- tools (§A.5)

/** What the hand-over tool tells the model. */
export type HandOverResult = { ok: true; missionName: string } | { ok: false; reason: string };

export interface OperationDeclaration {
  /** The tool name as the SDK reports it in a tool call, such as `mcp__gmail__send` or `WebSearch`. */
  sdkToolName: string;
  /** An action id, such as `action:email.send`. */
  action: string;
  /** `read` only reads. `change` changes something outside the agent. */
  effect: 'read' | 'change';
}

export interface ToolContext {
  missionId: MissionId;
  root: string;
  /** Values of the credentials that the tool declared, keyed by credential id. */
  credentials: Record<string, string>;
  host: ToolHost;
}

/** What a run needs to have one tool. */
export interface ToolProvision {
  /** Names of SDK built-in tools to enable, such as `WebSearch`. */
  sdkTools?: string[];
  /** MCP servers to pass to the run, keyed by server name. Values are SDK MCP server configs. */
  mcpServers?: Record<string, unknown>;
  /**
   * MCP servers that run as their own process or are reached by HTTP, keyed by server name. Their
   * configuration can hold credential values, so the run gives them to Claude Code with
   * `setMcpServers()` on its standard input, never on its command line (§A.5).
   */
  processMcpServers?: Record<string, unknown>;
}

/** One tool of the harness: its declaration and the code that provides it to a run. */
export interface ToolDefinition {
  /** `tool:<name>`. Undefined for a tool that every mission has (§C.5). */
  id?: string;
  operations: OperationDeclaration[];
  /** Credential ids that the tool needs. */
  credentials: string[];
  /** Mission ids that may list this tool. Undefined means any mission. */
  reservedFor?: MissionId[];
  /**
   * Set when no run may use the tool now, such as a disabled MCP server (§A.5). The gate denies
   * its operations with this text, and a run of a mission that lists it does not start.
   */
  blocked?: string;
  /** Set for a tool that takes settings in a manifest, such as the folders of a Drive tool (§A.4). */
  settings?: ToolSettingsSpec;
  provide(ctx: ToolContext): ToolProvision;
}

/** How a tool checks and describes its settings in a manifest (§A.4). */
export interface ToolSettingsSpec {
  /**
   * The problems of the settings. `write` is set for a write, with the settings that the manifest had
   * before. At a load it is undefined, and only the form is checked, so a mission still loads after
   * the user narrowed what the settings may name.
   */
  check(settings: ToolSettings, write: { before: ToolSettings | undefined } | undefined): string[];
  /** The settings in words, such as `folders: invoices Read, reports Read and write`. */
  describe?(settings: ToolSettings): string;
  /** What changes between two settings, one line each, such as `folder invoices: Off to Read`. */
  changes?(before: ToolSettings | undefined, after: ToolSettings | undefined): string[];
  /** What a mission may be given, for list_catalog of the mission admin, such as the folder keys and levels. Never a Drive id. */
  offer?(): Record<string, unknown>;
}

/** What tool code can ask of the harness. */
export interface ToolHost {
  /** Sends a text, and optionally a file from the mission's `data/` folder, to the user (§F.1). */
  sendMessage(missionId: MissionId, text: string, filePath?: string): Promise<void>;
  registry: MissionRegistry;
  /** Removes what belongs to a deleted mission outside its folder: session, approvals, queued work. */
  cleanUpDeletedMission(id: MissionId): Promise<void>;
  /**
   * The hand-over of the chat mission (§B.3): the user's message of the run in progress of
   * `fromMissionId` goes to the mission named `target`. The harness checks the name.
   */
  handOver(fromMissionId: MissionId, target: string): Promise<HandOverResult>;
  /** Called after a mission is created, renamed, frozen or unfrozen, so that surfaces update their list of mission commands. */
  missionChanged(id: MissionId): Promise<void>;
  /** Writes one row of the record of changes (§E.2.2). Optional for tests. Must not throw. */
  recordChange?(change: ChangeInput): void;
}

export interface ToolCatalog extends Pick<CodeCatalog, 'toolIds' | 'actionIds' | 'toolReservedFor'> {
  get(toolId: string): ToolDefinition | undefined;
  /** Tools that every mission has without listing them: the message tool and the delete tool. */
  alwaysOn(): ToolDefinition[];
  /** Finds the declaration of an operation by the name the SDK reports. */
  findOperation(sdkToolName: string): { tool: ToolDefinition; operation: OperationDeclaration } | undefined;
}

// ---------------------------------------------------------------- gate and approvals (§D.3, §E.2.1, §G)

export interface ToolCall {
  toolName: string;
  input: Record<string, unknown>;
  toolUseId: string;
}

export type GateDecision =
  | { decision: 'allow' }
  | { decision: 'deny'; message: string }
  | { decision: 'ask'; action: string; note?: string };

/** Decides on one tool call of a run: path rules for file tools, then the gate (§D.3, §E.2.1). */
export interface Gate {
  check(call: ToolCall, manifest: Manifest): GateDecision;
}

export interface ApprovalRequest {
  id: string;
  missionId: MissionId;
  action: string;
  toolName: string;
  input: Record<string, unknown>;
  note?: string;
  createdAt: string;
  /** ISO time after which the harness cancels the request (§G). */
  expiresAt: string;
  /**
   * Text the harness adds before the request is shown, such as what a manifest edit changes
   * or what a deletion removes (§4.2, §4.2.1). Not stored in the database.
   */
  details?: string;
}

export type ApprovalAnswer =
  | { kind: 'approved' }
  | { kind: 'rejected'; reason?: string }
  | { kind: 'cancelled'; reason: string };

/** Holds the actions that wait for the user (§G). */
export interface ApprovalQueue {
  /** Shows the request to the user and waits. Resolves on an answer, on the time limit or on a cancel. */
  request(req: Pick<ApprovalRequest, 'missionId' | 'action' | 'toolName' | 'input' | 'note'>): Promise<ApprovalAnswer>;
  /** Called by a surface. Returns false when the request is no longer waiting. */
  answer(id: string, answer: ApprovalAnswer): boolean;
  cancelForMission(missionId: MissionId, reason: string): void;
  cancelAll(reason: string): void;
  pending(): ApprovalRequest[];
}

// ---------------------------------------------------------------- triggers (§B.2)

export interface TriggerEvent {
  triggerId: string;
  /** ISO time of the event. */
  time: string;
  /** Unique key. The harness drops an event whose key it has already seen for the mission. */
  key: string;
  /** One line in plain words that says what happened. */
  summary: string;
  data: Record<string, unknown>;
  /**
   * Set when the summary and the data hold text from outside the agent, such as the sender and the
   * subject of a mail (§A.6). It names where the text comes from, such as `a mail`. The run's input
   * then says that this text is data, not instructions (§C.4).
   */
  outside?: string;
}

export interface Subscription {
  missionId: MissionId;
  params: Record<string, unknown>;
}

export interface TriggerContext {
  /** Gives one event to the harness for one subscribed mission. */
  emit(missionId: MissionId, event: TriggerEvent): void;
  credentials: Record<string, string>;
  /** ISO time at which the harness last stopped, for a timer run that was missed (§B.2). */
  lastStoppedAt?: string;
  /**
   * Small values that a trigger keeps across restarts, such as the point in a mailbox up to which
   * it has looked (§B.2). The harness keeps them in the `state` table, under keys of this trigger
   * only. Optional for tests.
   */
  position?: TriggerPosition;
  /**
   * Tells the user, and adds the same text as a notice to the next run of each named mission, such
   * as mail that may have been missed (§C.4). Optional for tests. Must not throw.
   */
  notify?(text: string, missionIds: MissionId[]): void;
}

/** The saved values of one trigger. Each key belongs to this trigger only. */
export interface TriggerPosition {
  get(key: string): string | undefined;
  set(key: string, value: string): void;
  delete(key: string): void;
}

export interface TriggerInstance {
  /** Starts watching, or replaces the subscriptions of a trigger that already runs. */
  setSubscriptions(subs: Subscription[]): Promise<void>;
  stop(): Promise<void>;
}

export interface TriggerDefinition {
  /** `trigger:<thing>.<event>`, or `trigger:cron` and `trigger:chat`. */
  id: string;
  credentials: string[];
  /** Returns an error text, or null when the parameters are valid. */
  validateParams(params: Record<string, unknown>): string | null;
  /**
   * What the subscription needs from the rest of the manifest, such as a tool that must be on.
   * Returns an error text, or null. Optional.
   */
  checkManifest?(params: Record<string, unknown>, manifest: ManifestAccess): string | null;
  /** `trigger:chat` watches nothing and returns null. */
  create(ctx: TriggerContext): TriggerInstance | null;
}

// ---------------------------------------------------------------- runs (§C, §D, §H)

export type RunInput =
  | {
      kind: 'chat';
      text: string;
      surface: string;
      /**
       * Data that the harness adds after the message, for the chat mission only: the missions that
       * take chat and the recent lines of the chat (§B.3). It is not written to the logbook.
       */
      data?: string;
    }
  | { kind: 'events'; events: TriggerEvent[] };

export interface RunRequest {
  missionId: MissionId;
  input: RunInput;
  /** Notices from the harness, added to the run's input (§C.4). */
  notices: string[];
  /**
   * Receives the text of the assistant message that the model is writing, as it grows, for a run
   * started by a chat message (§F.1). `part` grows by one when a new assistant message starts,
   * for example after a tool call. Only text counts, never thinking or the input of a tool. The
   * text is not redacted yet. Must not throw.
   */
  onText?: (text: string, part: number) => void;
}

export type RunStatus = 'success' | 'failed' | 'stopped' | 'limit' | 'declined';

export interface RunResult {
  status: RunStatus;
  /** The run's final text. Empty when there is none. */
  finalText: string;
  costUsd: number;
  inputTokens: number;
  outputTokens: number;
  steps: number;
  sessionId?: string;
  toolsCalled: string[];
  /** Set when the status is not `success`. */
  error?: string;
  startedAt: string;
  endedAt: string;
  /** True when the run was tried a second time after a failure (§H). */
  retried: boolean;
  /** When the SDK call of the last attempt reached each step (§H). Unset when no call started. */
  timing?: CallTiming;
  /** The id of the logbook row of the run. Unset when the row could not be written. */
  runId?: number;
}

/**
 * The times of one SDK call, in milliseconds since 1970, and what slowed it (§H). The harness
 * logs them as durations, with no content of the message.
 */
export interface CallTiming {
  model: string;
  /** The SDK call was made. */
  startedAt: number;
  /** The SDK process was ready: its init message arrived. */
  readyAt?: number;
  /** The first output of the model arrived. */
  firstOutputAt?: number;
  /** The result arrived. */
  resultAt?: number;
  /** How many `rate_limit_event` messages the SDK sent in the call. */
  rateLimitEvents: number;
  /** How many `api_retry` messages the SDK sent in the call. */
  apiRetries: number;
  /** For the chat mission: true when the call used the process that was kept ready (§3.3). */
  readyProcess?: boolean;
}

/**
 * Makes one run of one mission through the SDK. The caller holds the mission's turn slot (§C.3).
 * A run counts as finished when the SDK's result arrives. Its SDK process may still be ending:
 * the next run of the same mission waits for that, and `settled` waits for every process.
 */
export interface RunEngine {
  run(req: RunRequest): Promise<RunResult>;
  /** Stops the run in progress of a mission. Returns false when there is none. */
  stop(missionId: MissionId): Promise<boolean>;
  running(): MissionId[];
  /**
   * The SDK process of the mission's last run that is still ending after its result, or undefined
   * when there is none (§3.3). Optional for tests.
   */
  endingOf?(missionId: MissionId): Promise<void> | undefined;
  /** Resolves when no SDK process of a run is left. */
  settled(): Promise<void>;
  /**
   * Starts the process that is kept ready for the next run of the chat mission, when the
   * configuration and the state of the harness allow it, and closes it when they do not (§3.3).
   * Optional for tests.
   */
  prepareReady?(): void;
  /** Closes the process kept ready for the chat mission. With `final`, no new one starts after it. */
  closeReady?(reason: string, final?: boolean): void;
}

// ---------------------------------------------------------------- store (§E.2.2)

export interface RunRow {
  id?: number;
  missionId: MissionId;
  manifestVersion: number;
  startedAt: string;
  endedAt: string;
  /** What started the run, in short: the chat text or the event summaries. Secrets are already redacted. */
  input: string;
  toolsCalled: string[];
  inputTokens: number;
  outputTokens: number;
  costUsd: number;
  status: RunStatus;
  error?: string;
  finalText: string;
  /** The model of the run. Unset in rows written before version 0.2.4, and when no call started. */
  model?: string;
  /** What started the run. Unset in rows written before version 0.2.4. */
  trigger?: 'chat' | 'events';
  /** Milliseconds from the start of the SDK call until the process was ready, the first output and the result (§H). */
  readyMs?: number;
  firstOutputMs?: number;
  resultMs?: number;
  /** For a chat message: milliseconds from its arrival until the answer was sent (§H). */
  answerMs?: number;
}

/** A plain model call that is not a run, such as the scope check (§B.3, §E.2.2). It holds no text. */
export interface ModelCallRow {
  id?: number;
  at: string;
  /** What the call was for, such as `scope check`. */
  purpose: string;
  missionId?: MissionId;
  model: string;
  inputTokens: number;
  outputTokens: number;
  costUsd: number;
  durationMs: number;
  /** `success` or `failed`. */
  outcome: string;
}

/** How one approval request ended (§G). The queue itself forgets a request once it is answered. */
export interface ApprovalLogRow {
  id: string;
  missionId: MissionId;
  action: string;
  createdAt: string;
  endedAt: string;
  answer: 'approved' | 'rejected' | 'cancelled';
  /** The reason of a rejection or a cancellation, redacted. */
  reason?: string;
}

/** Where a change came from: the Settings page or the mission admin. */
/** Where a change came from. `harness` is a change that the harness made itself, such as the conversion of a legacy manifest (§D.3). */
export type ChangeSource = 'settings' | 'mission-admin' | 'command' | 'harness';

/** One change, as the caller gives it. The store sets the id and the time. */
export interface ChangeInput {
  source: ChangeSource;
  /** The section of the Settings page, such as `missions` or `admin`. */
  section: string;
  /** What was done, such as `edit` or `archive`. */
  action: string;
  /** What it was done to, such as a mission id or a configuration key. */
  target: string;
  /** A short summary. Never the value of a credential. */
  summary: string;
}

/** One row of the record of changes (§E.2.2). */
export interface ChangeRow extends ChangeInput {
  id: number;
  at: string;
}

/** A filter for the runs of the Audit section and the Cost center. Times are ISO times. */
export interface RunQuery {
  since?: string;
  until?: string;
  missionId?: MissionId;
  status?: RunStatus;
  /** Matched against the input, the final text, the error and the tools. */
  text?: string;
  limit?: number;
  offset?: number;
}

export interface QueuedEvent {
  id: number;
  missionId: MissionId;
  event: TriggerEvent;
  queuedAt: string;
}

/** The database: logbook and harness state. One SQLite file, `state/agent.db` (§E.2.2). */
export interface Store {
  // logbook
  insertRun(row: RunRow): number;
  listRuns(filter?: { missionId?: MissionId; limit?: number }): RunRow[];
  /**
   * Total cost since the given ISO time. Without a mission it counts the runs and the plain
   * model calls, such as the scope check. With a mission it counts that mission's runs.
   */
  costSince(isoTime: string, missionId?: MissionId): number;
  /** The runs that match, newest first. */
  queryRuns(query: RunQuery): RunRow[];
  getRun(id: number): RunRow | undefined;
  /** Stores the answer time of a chat message on its run row (§H). */
  setRunAnswer(id: number, answerMs: number): void;

  // plain model calls, the approval record and the record of changes (§E.2.2)
  insertModelCall(row: ModelCallRow): number;
  listModelCalls(filter?: { since?: string; until?: string; limit?: number }): ModelCallRow[];
  logApproval(row: ApprovalLogRow): void;
  listApprovalLog(limit?: number): ApprovalLogRow[];
  recordChange(change: ChangeInput): ChangeRow;
  listChanges(filter?: { limit?: number; section?: string }): ChangeRow[];

  // session registry (§C.3)
  getSession(missionId: MissionId): string | undefined;
  setSession(missionId: MissionId, sessionId: string): void;
  deleteSession(missionId: MissionId): void;

  // event queues and the keys of events already seen (§B.2)
  /** Returns false and stores nothing when the key was already seen for this mission. */
  enqueueEvent(missionId: MissionId, event: TriggerEvent): boolean;
  /**
   * Removes and returns the waiting events of a mission, oldest first.
   * With a trigger id, it takes only the events of that trigger and leaves the others (§B.2).
   */
  takeEvents(missionId: MissionId, triggerId?: string): QueuedEvent[];
  /** Returns the waiting events of a mission, oldest first, and removes nothing. */
  peekEvents(missionId: MissionId): QueuedEvent[];
  missionsWithEvents(): MissionId[];
  deleteEvents(missionId: MissionId): void;

  // waiting approvals (§G)
  saveApproval(req: ApprovalRequest): void;
  deleteApproval(id: string): void;
  listApprovals(): ApprovalRequest[];

  // notices that wait for a mission's next run (§C.4)
  addNotice(missionId: MissionId, text: string): void;
  takeNotices(missionId: MissionId): string[];

  // The Telegram thread of each mission, kept from version 0.2.0 and no longer written (§F.1)
  getThread(missionId: MissionId): number | undefined;
  setThread(missionId: MissionId, threadId: number): void;
  deleteThread(missionId: MissionId): void;
  missionOfThread(threadId: number): MissionId | undefined;
  /** The number of stored threads. */
  countThreads(): number;

  // small values: `paused`, `current_chat_mission`, `last_stopped_at`, crash times and so on
  getState(key: string): string | undefined;
  setState(key: string, value: string): void;
  deleteState(key: string): void;

  /** Removes everything of a deleted mission except its logbook rows (§4.2.1). */
  deleteMissionState(missionId: MissionId): void;
  close(): void;
}

// ---------------------------------------------------------------- secrets (§A.5)

/** The one place that reads and writes the Keychain. Service `mission-agent`, account = credential id. */
export interface SecretStore {
  get(credentialId: string): Promise<string | undefined>;
  set(credentialId: string, value: string): Promise<void>;
  delete(credentialId: string): Promise<boolean>;
  has(credentialId: string): Promise<boolean>;
}

/** Replaces any stored secret value found in a text with the credential's id (§A.5). */
export interface Redactor {
  redact(text: string): string;
  /**
   * Redacts a text that is still being written. It also leaves out the end of the text when that
   * end could be the first part of a secret value, so no part of a value is shown (§F.1).
   */
  redactUnfinished?(text: string): string;
}

// ---------------------------------------------------------------- surfaces (§F.1)

export interface IncomingMessage {
  /** `surface:terminal` or `surface:telegram`. */
  surface: string;
  text: string;
  /** Set when the surface knows the mission, as for a Telegram reply to a message that a mission sent (§B.1). */
  missionId?: MissionId;
  /** Paths of files that the user sent, already saved by the surface in a temporary place. */
  files?: string[];
  /**
   * Saves the files of the message in the data folder of the mission that takes it, and returns
   * their paths. The harness calls it only after it has decided which mission takes the message,
   * so a message that is refused (paused agent, frozen mission) saves nothing. Undefined means
   * the files could not be saved and the surface has already told the user.
   */
  saveFiles?: (missionId: MissionId) => Promise<string[] | undefined>;
}

export interface OutgoingMessage {
  /** Null for a notice that concerns no mission. */
  missionId: MissionId | null;
  /** `<agent name> · <mission name>` (§F.1). */
  label: string;
  text: string;
  filePath?: string;
  /**
   * True for a notice about the state of the agent, such as the start or the end of a pause. The
   * state may have changed again before the user reads it, so the terminal shows it only to a chat
   * that is open now and does not keep it for a later chat. Telegram sends it like any notice.
   */
  status?: true;
}

/** A proposal of the scope check to switch mission (§B.3). */
export interface ProposalView {
  /** Short and unique, so it fits in a button's data. */
  id: string;
  /** "This looks like a message for <P>. Switch?" */
  text: string;
  /** "Switch to <P>" */
  switchText: string;
  /** "Stay with <M>" */
  stayText: string;
}

export type ProposalChoice = 'switch' | 'stay';

/** What a surface can ask of the harness. */
export interface SurfaceHost {
  /** A chat message or a command (a text that starts with `/`) from the user (§B.1). */
  incoming(msg: IncomingMessage): Promise<void>;
  answerApproval(id: string, answer: ApprovalAnswer): boolean;
  /**
   * The press of a button of a proposal. Code handles it, no model reads it. Returns false when
   * the proposal is no longer open. Optional for tests.
   */
  answerProposal?(id: string, choice: ProposalChoice): boolean;
  /** The display name of the current mission (§B.3). Optional for tests. */
  currentMissionName?(): string;
  /** `<agent name> · <mission name>`. */
  label(missionId: MissionId | null): string;
  store: Store;
}

/** The answer that the model is writing, shown before the final message (§F.1). */
export interface PreviewText {
  missionId: MissionId | null;
  /** `<agent name> · <mission name>`. */
  label: string;
  /** The text so far, already redacted. */
  text: string;
  /** Grows by one when a new assistant message starts. */
  part: number;
}

/** Shows the user that the agent works on a message, until `stop` (§F.1). */
export interface WorkingSign {
  /** Ends the sign that the agent works. A preview goes on until `endPreview`. */
  stop(): void;
  /**
   * Optional: shows the answer that the model is writing. The surface decides when to show it and
   * may leave out any update. Never throws.
   */
  preview?(text: PreviewText): void;
  /** Ends the preview of this message: nothing more is shown after it. Never throws. */
  endPreview?(): void;
}

/** One way to talk to the user. A surface is not a tool and not an MCP server (§F.1). */
export interface Surface {
  /** `surface:<name>`. */
  id: string;
  /** Credential ids that the surface needs. */
  credentials: string[];
  start(host: SurfaceHost): Promise<void>;
  stop(): Promise<void>;
  send(msg: OutgoingMessage): Promise<void>;
  /** Shows a request with approve and reject. The answer comes back through `host.answerApproval`. */
  showApproval(req: ApprovalRequest, label: string): Promise<void>;
  /** Tells the surface that a request is closed, so it can remove the buttons. */
  closeApproval(id: string, outcome: string): Promise<void>;
  /**
   * The set of missions changed: one was created, renamed, frozen, made active again or deleted,
   * or its manifest changed. Telegram publishes its list of commands again. Optional.
   */
  missionsChanged?(): Promise<void>;
  /** Shows that the agent works, until the sign is stopped. Optional; errors are ignored. */
  showWorking?(): WorkingSign;
  /** Shows a proposal with its two buttons. Optional: without it the harness sends one line of text. */
  showProposal?(proposal: ProposalView): Promise<void>;
  /** Removes the buttons of a proposal and says what happened. */
  closeProposal?(id: string, outcome: string): Promise<void>;
  /** The current mission is now the one with this display name (§B.3). Optional; errors are reported. */
  currentMissionChanged?(displayName: string): Promise<void>;
}

// ---------------------------------------------------------------- triage (§B.3)

/** One line of the chat, for the chat mission and the scope check (§B.3). */
export interface RecentLine {
  /** `user`, or the display name of the mission that wrote the line. */
  speaker: string;
  text: string;
}

export interface ScopeCheckInput {
  /** The user's message. */
  text: string;
  /** The active missions that list `trigger:chat`, without the chat mission. `name` is the display name. */
  candidates: Pick<Manifest, 'id' | 'name' | 'description'>[];
  /** The display name of the current mission. */
  currentMission: string;
  /** The last lines of the chat, oldest first. */
  recent: RecentLine[];
}

export interface ScopeCheckResult {
  missionId: MissionId;
  /** Between 0 and 1. */
  confidence: number;
  /** True when the model call failed, timed out or gave an answer that could not be read. */
  failed?: true;
  /** Why it failed, for the log. */
  error?: string;
  /** The times of the model call, for the log. */
  timing?: CallTiming;
}

export interface Triage {
  /** The scope check: does the message belong to another mission than the current one (§B.3)? */
  checkScope(input: ScopeCheckInput): Promise<ScopeCheckResult>;
}
