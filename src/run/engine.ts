import type { CanUseTool, HookCallback, HookJSONOutput, Options, PermissionResult, SDKMessage } from '@anthropic-ai/claude-agent-sdk';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, realpathSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import { convertLegacy, operationState } from '../manifest/access.js';
import { pathsFor, type Paths } from '../paths.js';
import { MissingCredentialError, MODEL_API_KEY, type SecretCache } from '../secrets/index.js';
import {
  SYS_CHAT,
  type ApprovalAnswer,
  type ApprovalQueue,
  type Gate,
  type GateDecision,
  type LoadedConfig,
  type Manifest,
  type MissionId,
  type MissionRegistry,
  type Redactor,
  type RunEngine,
  type RunInput,
  type RunLimits,
  type RunRequest,
  type RunResult,
  type RunStatus,
  type Store,
  type ToolCall,
  type ToolCatalog,
  type ToolDefinition,
  type ToolHost,
  type ToolProvision,
  type CallTiming,
} from '../types.js';
import { chatSessionPlan, countChatRun, startFreshChatSession } from './chat-session.js';
import { PartialText } from './partial.js';
import { TimingRecorder } from './timing.js';
import { RunClock } from './clock.js';
import { configDirFor, notLoggedInText } from './login.js';
import { MessageCollector, errorText, type UsageTotals } from './messages.js';
import { buildInputText, buildRunOptions, hostEnvFromProcess, resolveLimits, type HostEnv } from './options.js';
import { sdkQuery, sdkStartup, userMessage, type QueryFn, type ReadyQuery, type RunQuery, type StartupFn } from './sdk.js';
import { prepareRunSkills, type RunSkills } from '../skills/run-plugin.js';

/** The run engine: one run of one mission through the SDK (§2.1, §C, §D, §H). */

export interface RunEngineDeps {
  paths: Paths;
  config: () => LoadedConfig;
  registry: MissionRegistry;
  store: Store;
  gate: Gate;
  approvals: ApprovalQueue;
  tools: ToolCatalog;
  toolHost: ToolHost;
  secrets: Pick<SecretCache, 'get' | 'pick'>;
  redactor: Redactor;
  /** Undefined uses `state/claude`. Null leaves `CLAUDE_CONFIG_DIR` out (live tests only). Never read from a file. */
  sdkConfigDir?: string | null;
  /** Defaults to the SDK's `query`. */
  queryFn?: QueryFn;
  /**
   * Starts the process kept ready for the chat mission (§3.3). Defaults to the SDK's `startup`,
   * but only when `queryFn` is not given, so a test with a fake query never starts a real process.
   */
  startupFn?: StartupFn;
  /**
   * True when the harness allows a process kept ready for the chat mission: it runs, the agent is
   * not paused and the model login is ready. Without it, no process is kept ready.
   */
  mayKeepReady?: () => boolean;
  now?: () => Date;
  /** The time zone of the date in the run's input. Defaults to the machine's. */
  timeZone?: string;
  hostEnv?: HostEnv;
  /** Receives every SDK message, for traces and tests. Must not throw. */
  onMessage?: (missionId: MissionId, message: SDKMessage) => void;
  /** Receives problems that do not change a run's outcome, such as a logbook write that failed. */
  log?: (text: string) => void;
  /**
   * Hears how each MCP server that the user connected started for a run (§A.5): with no error, or
   * with the error of Claude Code, already redacted. Must not throw.
   */
  onProcessServers?: (missionId: MissionId, results: { server: string; error?: string }[]) => void;
}

/**
 * How long the engine waits for the SDK to end after an interrupt or a result before it closes it.
 * After a result the run already counts as finished; this only ends a process that hangs.
 */
const CLOSE_AFTER_MS = 15_000;
/** The longest input text kept in a logbook row. */
const MAX_LOG_INPUT_CHARS = 2000;
const TOTALS_KEY = 'run.session_totals:';
/** How long a run of the chat mission waits for a process kept ready that is still starting. */
export const READY_WAIT_MS = 5_000;

/** The process kept ready for the next run of the chat mission (§3.3). */
interface ReadyProcess {
  /** A digest of each group of options, to check that the process still fits the run. */
  parts: Record<string, string>;
  /** The run that takes the process sets its own hooks here. Until then, every call is refused. */
  hooks: { preToolUse?: HookCallback; canUseTool?: CanUseTool };
  /** Set when the process has started. */
  warm?: ReadyQuery;
  /** Resolves when the start ended: with the process, or with undefined when it failed or was closed. */
  starting: Promise<ReadyQuery | undefined>;
  closed: boolean;
  /** Renews the process when the chat session reaches its idle limit (§B.3). */
  renewTimer?: ReturnType<typeof setTimeout>;
}

interface ActiveRun {
  query?: RunQuery;
  /** Set by stop() or by the time limit. */
  stopReason?: 'stop' | 'time';
  closeTimer?: ReturnType<typeof setTimeout>;
}

/** The step and cost limits of one attempt. */
interface AttemptBudget {
  maxSteps: number;
  maxCostUsd: number;
}

/**
 * What is left of the run's step and cost limits after the attempts so far, or the text that says
 * which limit is used up.
 */
function budgetLeft(limits: RunLimits, used: Pick<AttemptOutcome, 'steps' | 'usage'>): AttemptBudget | string {
  const maxSteps = Math.floor(limits.maxSteps - used.steps);
  const maxCostUsd = limits.maxCostUsd - used.usage.costUsd;
  if (maxSteps < 1) return `the run used all of its ${limits.maxSteps} steps.`;
  if (!(maxCostUsd > 0)) return `the run used all of its cost limit of ${limits.maxCostUsd} dollars.`;
  return { maxSteps, maxCostUsd };
}

interface AttemptOutcome {
  rateLimitEvents?: number;
  apiRetries?: number;
  /** Resolves when the SDK process of the attempt has ended. Never rejects. */
  ended?: Promise<void>;
  timing?: CallTiming;
  status: RunStatus;
  error?: string;
  loginFailure: boolean;
  sessionNotFound: boolean;
  sessionId?: string;
  finalText: string;
  usage: UsageTotals;
  steps: number;
  toolsCalled: string[];
}

export function createRunEngine(deps: RunEngineDeps): RunEngine {
  const queryFn = deps.queryFn ?? sdkQuery;
  const startupFn = deps.startupFn ?? (deps.queryFn === undefined ? sdkStartup : undefined);
  const now = deps.now ?? (() => new Date());
  const timeZone = deps.timeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone ?? 'UTC';
  const active = new Map<MissionId, ActiveRun>();
  /**
   * The SDK processes that may still be ending after their result, per mission. The next run of
   * the same mission waits for its entry, so the session on disk is complete before it is resumed.
   */
  const ending = new Map<MissionId, Promise<void>>();
  const allEnding = new Set<Promise<void>>();

  function track(missionId: MissionId, ended: Promise<void>): void {
    const p = ended.catch(() => undefined);
    allEnding.add(p);
    ending.set(missionId, p);
    void p.then(() => {
      allEnding.delete(p);
      if (ending.get(missionId) === p) ending.delete(missionId);
    });
  }

  async function run(req: RunRequest): Promise<RunResult> {
    const startedAt = now();
    // The check and the entry happen before any await, so two calls cannot both pass.
    if (active.has(req.missionId)) {
      return refused(startedAt, `A run of the mission ${req.missionId} is already in progress.`);
    }
    const manifest = deps.registry.get(req.missionId);
    if (manifest === undefined) return refused(startedAt, `The mission ${req.missionId} does not exist.`);
    const entry: ActiveRun = {};
    active.set(req.missionId, entry);
    try {
      // The SDK process of the mission's previous run may still be ending.
      const previous = ending.get(req.missionId);
      if (previous !== undefined) await previous;
      return await runMission(req, manifest, entry, startedAt);
    } finally {
      if (entry.closeTimer !== undefined) clearTimeout(entry.closeTimer);
      active.delete(req.missionId);
      // The next run of the chat mission gets a process kept ready, once this one has ended (§3.3).
      if (req.missionId === SYS_CHAT) prepareReady();
    }
  }

  async function runMission(req: RunRequest, manifest: Manifest, entry: ActiveRun, startedAt: Date): Promise<RunResult> {
    const loaded = deps.config();
    const cfg = loaded.config;
    const configDir = configDirFor(deps.paths, deps.sdkConfigDir);
    const limits = resolveLimits(cfg.runLimits, manifest);
    const outcomeBase = { usage: zeroUsage(), steps: 0, toolsCalled: [], finalText: '', loginFailure: false, sessionNotFound: false };

    const early = (error: string, loginFailure = false) =>
      finish(req, manifest, startedAt, { ...outcomeBase, status: 'failed', error, loginFailure }, false);

    if (manifest.status !== 'active') return early(`The mission ${manifest.name} is ${manifest.status} and does not run.`);

    let apiKey: string | undefined;
    if (cfg.modelLogin === 'api_key') {
      apiKey = deps.secrets.get(MODEL_API_KEY);
      if (!apiKey) return early(notLoggedInText('api_key', configDir), true);
    }

    let provisions: ToolProvision[];
    try {
      provisions = collectProvisions(manifest);
    } catch (err) {
      return early(`The run did not start: ${errorText(err)}`);
    }

    if (configDir !== null) {
      try {
        mkdirSync(configDir, { recursive: true });
      } catch {
        // Claude Code reports a folder it cannot use.
      }
    }

    const clock = new RunClock(limits.maxMinutes * 60_000, () => halt(entry, 'time'), () => now().getTime());
    // The chat mission starts a new session after a long pause or many runs (§C.3).
    if (manifest.id === SYS_CHAT) safe(() => void startFreshChatSession(deps.store, now()));
    let sessionId = deps.store.getSession(manifest.id);
    let notices = [...req.notices];
    let retriesLeft = Math.max(0, Math.floor(cfg.retriesAfterFailure));
    let retried = false;
    let freshSessionTried = false;
    let sessionNote: string | undefined;
    const sum: AttemptOutcome = { ...outcomeBase, status: 'failed', toolsCalled: [] };
    let last: AttemptOutcome | undefined;
    // The step and cost limits hold for the whole run, so a later attempt gets only what is left (§D).
    let budget: AttemptBudget = { maxSteps: limits.maxSteps, maxCostUsd: limits.maxCostUsd };
    let usedUp: string | undefined;

    for (let first = true; ; first = false) {
      if (entry.stopReason !== undefined) break;
      if (!first) {
        try {
          provisions = collectProvisions(manifest);
        } catch (err) {
          last = { ...outcomeBase, status: 'failed', error: `The run did not start again: ${errorText(err)}` };
          break;
        }
      }
      const mayUseReady = first && manifest.id === SYS_CHAT;
      const outcome = await attempt({ req, manifest, loaded, provisions, sessionId, apiKey, notices, entry, clock, limits, budget, mayUseReady });
      last = outcome;
      addUp(sum, outcome);
      // A later attempt resumes the same session, so it waits until this process has ended.
      const waitForEnd = async () => {
        if (outcome.ended !== undefined) await outcome.ended;
      };

      if (outcome.sessionNotFound && sessionId !== undefined && !freshSessionTried) {
        // The saved session is gone. Start a new one once. This is not a retry (§C.3).
        const left = budgetLeft(limits, sum);
        if (typeof left === 'string') {
          usedUp = left;
          break;
        }
        budget = left;
        freshSessionTried = true;
        sessionNote = `The saved session ${sessionId} was not found, so a new session was started.`;
        await waitForEnd();
        safe(() => deps.store.deleteSession(manifest.id));
        sessionId = undefined;
        notices = [...req.notices, 'The earlier conversation of this mission could not be found. This is a new conversation.'];
        continue;
      }
      if (outcome.sessionId !== undefined) {
        sessionId = outcome.sessionId;
        safe(() => deps.store.setSession(manifest.id, outcome.sessionId as string));
      }
      if (
        outcome.status === 'failed' &&
        !outcome.loginFailure &&
        retriesLeft > 0 &&
        entry.stopReason === undefined &&
        !clock.hasExpired()
      ) {
        const left = budgetLeft(limits, sum);
        if (typeof left === 'string') {
          usedUp = left;
          break;
        }
        budget = left;
        retriesLeft -= 1;
        retried = true;
        notices = [...req.notices, `The harness is trying this run again because the previous attempt failed: ${outcome.error ?? 'unknown error'}`];
        await waitForEnd();
        continue;
      }
      break;
    }
    clock.pause();

    let final: AttemptOutcome;
    if (entry.stopReason === 'stop') final = { ...sum, status: 'stopped', error: 'The run was stopped by the user.' };
    else if (entry.stopReason === 'time') final = { ...sum, status: 'limit', error: timeLimitText(limits) };
    else if (usedUp !== undefined) {
      const cause = last?.error === undefined ? '' : `${last.error} `;
      final = { ...sum, status: 'limit', error: `${cause}The harness did not try the run again, because ${usedUp}` };
    } else final = { ...sum, status: last?.status ?? 'failed', error: last?.error, loginFailure: last?.loginFailure ?? false };
    final.finalText = last?.finalText ?? '';
    final.sessionId = sessionId;
    // The run counts as finished now. Its SDK process may still be ending (§3.3).
    if (last?.ended !== undefined) track(manifest.id, last.ended);
    if (last?.timing !== undefined) {
      final.timing = { ...last.timing, rateLimitEvents: sum.rateLimitEvents ?? 0, apiRetries: sum.apiRetries ?? 0 };
    }
    if (manifest.id === SYS_CHAT) safe(() => countChatRun(deps.store, sessionId, now()));
    if (final.status === 'failed' && sessionNote !== undefined) final.error = `${final.error ?? 'The run failed.'} Note: ${sessionNote}`;
    return finish(req, manifest, startedAt, final, retried);
  }

  /** Every always-on tool and every tool the manifest lists. */
  function toolsOf(manifest: Manifest): ToolDefinition[] {
    const tools: ToolDefinition[] = [];
    for (const t of deps.tools.alwaysOn()) if (!tools.includes(t)) tools.push(t);
    for (const id of manifest.tools) {
      const t = deps.tools.get(id);
      if (t === undefined) throw new Error(`the tool ${id} is not part of the harness.`);
      if (!tools.includes(t)) tools.push(t);
    }
    return tools;
  }

  /**
   * The names that the SDK gives the operations that are off for the mission, in a tool that the
   * manifest lists (§D.3). The run leaves them out of the tools the model sees. The gate still
   * refuses each of them, also when the access changes during the run.
   */
  function offToolNames(given: Manifest): string[] {
    const operationsOf = (id: string) => deps.tools.get(id)?.operations;
    const manifest = convertLegacy(given, operationsOf).manifest;
    const out = new Set<string>();
    for (const id of manifest.tools) {
      for (const op of deps.tools.get(id)?.operations ?? []) {
        if (operationState(manifest, id, op.action) === 'off') out.add(op.sdkToolName);
      }
    }
    return [...out].sort();
  }

  /** A digest of the credentials that the tools of a mission get, so a changed value is noticed. It holds no value. */
  function credentialDigest(manifest: Manifest): string {
    const hash = createHash('sha256');
    try {
      for (const t of toolsOf(manifest)) {
        const picked = t.credentials.length > 0 ? deps.secrets.pick(t.credentials) : {};
        hash.update(JSON.stringify([t.id ?? '', Object.entries(picked).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))]));
      }
    } catch (err) {
      hash.update(`error: ${errorText(err)}`);
    }
    return hash.digest('hex');
  }

  /** The lines about library skills already written to the log, so each is written once. */
  const skillLines = new Set<string>();

  /**
   * Copies the library skills that the manifest lists to the plugin folder of the run (§A.3). A
   * skill that is missing or not valid is left out, and the log says so once. A failure here
   * never stops the run: it runs without library skills.
   */
  function runSkillsOf(runPaths: Paths, manifest: Manifest): RunSkills {
    const say = (line: string) => {
      if (skillLines.has(line)) return;
      skillLines.add(line);
      deps.log?.(line);
    };
    try {
      const r = prepareRunSkills(runPaths, manifest);
      if (r.missing.length > 0) say(`The mission ${manifest.name} lists skills that the library does not have: ${r.missing.join(', ')}. Its runs go on without them.`);
      for (const b of r.broken) say(`The skill ${b.name} of the library is not valid, so the runs of ${manifest.name} go on without it: ${b.problem}`);
      return r;
    } catch (err) {
      say(`The library skills of ${manifest.name} could not be prepared, so its run goes on without them: ${errorText(err)}`);
      return { prefix: 'library', given: [], missing: [], broken: [], stamp: 'error' };
    }
  }

  /** Every always-on tool and every tool the manifest lists, each with only its own credentials (§A.5). */
  function collectProvisions(manifest: Manifest): ToolProvision[] {
    const tools = toolsOf(manifest);
    const missing: string[] = [];
    const picked = new Map<ToolDefinition, Record<string, string>>();
    for (const t of tools) {
      try {
        picked.set(t, t.credentials.length > 0 ? deps.secrets.pick(t.credentials) : {});
      } catch (err) {
        if (!(err instanceof MissingCredentialError)) throw err;
        for (const id of err.ids) if (!missing.includes(id)) missing.push(id);
      }
    }
    if (missing.length > 0) throw new MissingCredentialError(missing);
    return tools.map((t) => {
      try {
        return t.provide({ missionId: manifest.id, root: deps.paths.root, credentials: picked.get(t) ?? {}, host: deps.toolHost });
      } catch (err) {
        throw new Error(`the tool ${t.id ?? 'that every mission has'} could not be prepared (${errorText(err)}).`);
      }
    });
  }

  interface AttemptInput {
    req: RunRequest;
    manifest: Manifest;
    loaded: LoadedConfig;
    provisions: ToolProvision[];
    sessionId: string | undefined;
    apiKey: string | undefined;
    notices: string[];
    entry: ActiveRun;
    clock: RunClock;
    limits: RunLimits;
    /** What is left of the step and cost limits for this attempt. */
    budget: AttemptBudget;
    /** True for the first attempt of a run of the chat mission: it may use the process kept ready. */
    mayUseReady: boolean;
  }

  async function attempt(a: AttemptInput): Promise<AttemptOutcome> {
    const { manifest, entry, clock } = a;
    const missionId = manifest.id;
    const configDir = configDirFor(deps.paths, deps.sdkConfigDir);
    const asks = new Map<string, { toolName: string; input: Record<string, unknown>; decision: GateDecision }>();

    /**
     * The gate with the mission's current manifest, read from the registry for each call, so a
     * freeze or an operation switched off during the run takes effect at the next call (§D.3).
     */
    const checkGate = (call: ToolCall): GateDecision => {
      const current = deps.registry.get(missionId);
      if (current === undefined) return { decision: 'deny', message: 'The tool call is refused: the mission no longer exists.' };
      return deps.gate.check(call, current);
    };

    const preToolUse: HookCallback = async (input, toolUseId) => {
      try {
        if (input.hook_event_name !== 'PreToolUse') return {};
        const call: ToolCall = {
          toolName: input.tool_name,
          input: asRecord(input.tool_input),
          toolUseId: input.tool_use_id ?? toolUseId ?? '',
        };
        const decision = checkGate(call);
        if (decision.decision === 'ask') asks.set(call.toolUseId, { toolName: call.toolName, input: call.input, decision });
        return hookOutput(decision);
      } catch (err) {
        return hookOutput({ decision: 'deny', message: `The tool call is refused: the safety check failed (${errorText(err)}).` });
      }
    };

    const canUseTool: CanUseTool = async (toolName, input, opts) => {
      try {
        const recorded = asks.get(opts.toolUseID);
        asks.delete(opts.toolUseID);
        // Only an ask that the hook made for this exact call counts. Anything else goes through the gate again.
        const decision =
          recorded !== undefined && recorded.toolName === toolName && isDeepStrictEqual(recorded.input, input)
            ? recorded.decision
            : checkGate({ toolName, input, toolUseId: opts.toolUseID });
        if (decision.decision === 'allow') return { behavior: 'allow', updatedInput: input };
        if (decision.decision === 'deny') return { behavior: 'deny', message: decision.message };
        if (entry.stopReason !== undefined) return { behavior: 'deny', message: 'The run was stopped, so the action did not run.' };

        clock.beginWait();
        let answer: ApprovalAnswer;
        try {
          const request = { missionId, action: decision.action, toolName, input, ...(decision.note !== undefined ? { note: decision.note } : {}) };
          answer = await deps.approvals.request(request);
        } finally {
          clock.endWait();
        }
        if (entry.stopReason !== undefined && answer.kind === 'approved') {
          return { behavior: 'deny', message: 'The run was stopped, so the action did not run.' };
        }
        if (answer.kind === 'approved') {
          // The access may have changed while the call waited, such as an operation that the user
          // switched off. The current manifest decides (§D.3).
          const again = checkGate({ toolName, input, toolUseId: opts.toolUseID });
          if (again.decision === 'deny') return { behavior: 'deny', message: again.message };
        }
        return permissionFor(answer, decision.action, input);
      } catch (err) {
        return { behavior: 'deny', message: `The action is refused: the approval step failed (${errorText(err)}).` };
      }
    };

    const collector = new MessageCollector();
    let built: ReturnType<typeof buildRunOptions>;
    let runPaths: Paths;
    let skills: RunSkills;
    // One time for the input, so a notice added below keeps the same date (§C.4).
    const at = now();
    try {
      runPaths = realPaths(deps.paths);
      skills = runSkillsOf(runPaths, manifest);
      built = buildRunOptions({
        manifest,
        loaded: a.loaded,
        paths: runPaths,
        provisions: a.provisions,
        hiddenTools: offToolNames(manifest),
        ...(skills.plugin !== undefined ? { librarySkillsPlugin: skills.plugin } : {}),
        ...(a.sessionId !== undefined ? { resume: a.sessionId } : {}),
        ...(a.apiKey !== undefined ? { modelApiKey: a.apiKey } : {}),
        sdkConfigDir: configDir,
        coreMemoryText: readText(runPaths.coreMemoryFile),
        hostEnv: deps.hostEnv ?? hostEnvFromProcess(),
        hooks: { preToolUse, canUseTool },
        input: a.req.input,
        notices: a.notices,
        now: at,
        timeZone,
      });
    } catch (err) {
      return { ...emptyOutcome(), error: `The run did not start: ${errorText(err)}` };
    }
    built.options.maxTurns = a.budget.maxSteps;
    built.options.maxBudgetUsd = a.budget.maxCostUsd;
    const processServers = built.processMcpServers;
    const hasProcessServers = Object.keys(processServers).length > 0;

    let endInput: () => void = () => {};
    const inputDone = new Promise<void>((resolve) => {
      endInput = resolve;
    });
    let queryReady: (q: RunQuery) => void = () => {};
    const queryKnown = new Promise<RunQuery>((resolve) => {
      queryReady = resolve;
    });

    /**
     * Gives the run its connected MCP servers on the standard input of Claude Code, before the
     * prompt (§A.5). The SDK would put the servers of `mcpServers` on its command line, where a
     * credential value could be read. Returns a notice for each server that did not start.
     */
    async function giveProcessServers(): Promise<string[]> {
      const q = await queryKnown;
      const names = Object.keys(processServers);
      const results: { server: string; error?: string }[] = [];
      try {
        if (q.setMcpServers === undefined) throw new Error('this SDK query cannot add MCP servers');
        // The servers inside the harness are named again, so the SDK keeps them (§A.5).
        const answer = await q.setMcpServers({ ...(built.options.mcpServers ?? {}), ...processServers });
        for (const server of names) {
          const e = answer.errors?.[server];
          results.push(e === undefined ? { server } : { server, error: deps.redactor.redact(String(e)).slice(0, 500) });
        }
      } catch (err) {
        const text = deps.redactor.redact(errorText(err)).slice(0, 500);
        for (const server of names) results.push({ server, error: text });
      }
      safe(() => deps.onProcessServers?.(missionId, results));
      return results
        .filter((r) => r.error !== undefined)
        .map((r) => `The MCP server ${r.server} could not be started for this run, so its tools are not available: ${r.error}`);
    }

    // The prompt is a stream so that interrupt() works. It stays open until the result arrives.
    async function* input(): AsyncGenerator<ReturnType<typeof userMessage>> {
      if (hasProcessServers) {
        const extra = await giveProcessServers();
        yield userMessage(extra.length === 0 ? built.prompt : buildInputText(a.req.input, [...a.notices, ...extra], at, timeZone));
      } else {
        yield userMessage(built.prompt);
      }
      await inputDone;
    }

    const recorder = new TimingRecorder(built.model);
    let q: RunQuery | undefined;
    // A process kept ready has its MCP servers already. A run with a connected server starts its own.
    if (a.mayUseReady && !hasProcessServers) {
      // The process kept ready is used only when it fits this run. Any failure before the prompt
      // is handed over falls back to a new process (§3.3).
      const warm = await takeReady(built.options, credentialDigest(manifest) + skills.stamp, { preToolUse, canUseTool });
      if (warm !== undefined) {
        try {
          q = warm.query(input());
        } catch (err) {
          deps.log?.(`The process kept ready for the chat mission could not take the run, so a new process starts: ${errorText(err)}`);
          safeClose(warm);
        }
      }
      recorder.timing.readyProcess = q !== undefined;
    }
    if (q === undefined) {
      try {
        q = queryFn({ prompt: input(), options: built.options });
      } catch (err) {
        endInput();
        return { ...emptyOutcome(), error: `The SDK call could not start: ${errorText(err)}` };
      }
    }
    const runQuery = q;
    queryReady(q);
    entry.query = q;
    if (entry.stopReason !== undefined) halt(entry, entry.stopReason);
    clock.start();

    // The run acts on the result at once. The SDK process then ends in the background: the
    // messages after the result are still read, and a late error is kept out of the run.
    let gotResult = false;
    let resultArrived: () => void = () => {};
    const resultSeen = new Promise<void>((resolve) => {
      resultArrived = resolve;
    });
    let hangTimer: ReturnType<typeof setTimeout> | undefined;
    // The answer as it is written, for a run whose surface shows it (§F.1).
    const onText = a.req.onText;
    const partial = onText === undefined ? undefined : new PartialText();
    const ended = (async () => {
      try {
        for await (const msg of runQuery) {
          if (gotResult) continue;
          collector.add(msg);
          recorder.note(msg);
          if (deps.onMessage) safe(() => deps.onMessage?.(missionId, msg));
          if (partial !== undefined) {
            const p = partial.note(msg);
            if (p !== undefined) safe(() => onText?.(p.text, p.part));
          }
          if (msg.type === 'result') {
            gotResult = true;
            endInput();
            // A process that does not end by itself is closed.
            hangTimer = setTimeout(() => {
              try {
                runQuery.close();
              } catch {
                // Already closed.
              }
            }, CLOSE_AFTER_MS);
            resultArrived();
          }
        }
      } catch (err) {
        // After an error result the SDK also throws. The result is already read.
        if (!gotResult) collector.thrown = err;
      } finally {
        endInput();
        if (hangTimer !== undefined) clearTimeout(hangTimer);
      }
    })();
    try {
      await Promise.race([ended, resultSeen]);
    } finally {
      clock.pause();
      entry.query = undefined;
      if (entry.closeTimer !== undefined) clearTimeout(entry.closeTimer);
      entry.closeTimer = undefined;
    }

    const outcome = classify(collector, entry, a.limits, a.loaded.config.modelLogin, configDir, missionId);
    outcome.ended = ended;
    outcome.timing = recorder.timing;
    outcome.rateLimitEvents = recorder.timing.rateLimitEvents;
    outcome.apiRetries = recorder.timing.apiRetries;
    return outcome;
  }

  function classify(
    c: MessageCollector,
    entry: ActiveRun,
    limits: RunLimits,
    login: LoadedConfig['config']['modelLogin'],
    configDir: string | null,
    missionId: MissionId,
  ): AttemptOutcome {
    const sessionNotFound = c.sessionNotFound();
    const realSession = sessionNotFound ? undefined : c.realSessionId();
    const usage = c.result !== undefined ? usageOfRun(missionId, realSession, c.result.totals) : zeroUsage();
    const base = {
      loginFailure: false,
      sessionNotFound,
      sessionId: realSession,
      finalText: c.loginError !== undefined ? '' : c.finalText(),
      usage,
      steps: c.steps(),
      toolsCalled: [...c.toolsCalled],
    };
    const r = c.result;
    if (entry.stopReason === 'stop') return { ...base, status: 'stopped', error: 'The run was stopped by the user.' };
    if (entry.stopReason === 'time') return { ...base, status: 'limit', error: timeLimitText(limits) };
    if (c.loginError !== undefined) {
      return { ...base, status: 'failed', loginFailure: true, error: notLoggedInText(login, configDir, c.loginError) };
    }
    if (c.refused) return { ...base, status: 'declined', error: 'The model declined the request.' };
    if (r !== undefined) {
      if (r.subtype === 'error_max_turns' || r.terminalReason === 'max_turns') {
        return { ...base, status: 'limit', error: `The run reached its limit of ${limits.maxSteps} steps.` };
      }
      if (r.subtype === 'error_max_budget_usd' || r.terminalReason === 'budget_exhausted') {
        return { ...base, status: 'limit', error: `The run reached its cost limit of ${limits.maxCostUsd} dollars.` };
      }
      if (r.subtype === 'success' && !r.isError) return { ...base, status: 'success' };
      const detail = r.errors.join('; ') || (r.isError ? r.result : undefined) || `the SDK ended the run with "${r.subtype}"`;
      return { ...base, status: 'failed', error: `The run failed: ${detail}` };
    }
    const thrown = errorText(c.thrown);
    return { ...base, status: 'failed', error: `The run failed: ${thrown || 'the SDK ended without a result'}` };
  }

  /**
   * The cost and tokens of this call alone. The SDK reports totals for the whole session,
   * so the totals saved after the session's previous run are subtracted. When the SDK's
   * total is lower than the saved one, it started counting again and its total is used.
   */
  function usageOfRun(missionId: MissionId, sessionId: string | undefined, totals: UsageTotals): UsageTotals {
    const key = TOTALS_KEY + missionId;
    let before = zeroUsage();
    try {
      const saved = deps.store.getState(key);
      if (saved !== undefined && sessionId !== undefined) {
        const parsed = JSON.parse(saved) as UsageTotals & { sessionId?: string };
        if (parsed.sessionId === sessionId) before = parsed;
      }
    } catch {
      before = zeroUsage();
    }
    if (sessionId !== undefined) safe(() => deps.store.setState(key, JSON.stringify({ sessionId, ...totals })));
    const minus = (now: number, then: number) => (now >= then ? now - then : now);
    return {
      costUsd: minus(totals.costUsd, num(before.costUsd)),
      inputTokens: minus(totals.inputTokens, num(before.inputTokens)),
      outputTokens: minus(totals.outputTokens, num(before.outputTokens)),
    };
  }

  /** Writes the logbook row (§E.2.2) and builds the result. Every text is redacted first. */
  function finish(req: RunRequest, manifest: Manifest, startedAt: Date, o: AttemptOutcome, retried: boolean): RunResult {
    const endedAt = now();
    const redact = (t: string) => {
      try {
        return deps.redactor.redact(t);
      } catch {
        return '[text removed: the redactor failed]';
      }
    };
    const finalText = redact(o.finalText);
    const error = o.status === 'success' || o.error === undefined ? undefined : redact(o.error);
    const result: RunResult = {
      status: o.status,
      finalText,
      costUsd: o.usage.costUsd,
      inputTokens: o.usage.inputTokens,
      outputTokens: o.usage.outputTokens,
      steps: o.steps,
      toolsCalled: o.toolsCalled,
      startedAt: startedAt.toISOString(),
      endedAt: endedAt.toISOString(),
      retried,
    };
    if (o.sessionId !== undefined) result.sessionId = o.sessionId;
    if (error !== undefined) result.error = error;
    if (o.timing !== undefined) result.timing = o.timing;
    const t = o.timing;
    const after = (at: number | undefined) => (t === undefined || at === undefined ? undefined : Math.max(0, at - t.startedAt));
    try {
      result.runId = deps.store.insertRun({
        ...(t !== undefined ? { model: t.model } : {}),
        trigger: req.input.kind,
        ...optional('readyMs', after(t?.readyAt)),
        ...optional('firstOutputMs', after(t?.firstOutputAt)),
        ...optional('resultMs', after(t?.resultAt)),
        missionId: manifest.id,
        manifestVersion: manifest.version,
        startedAt: result.startedAt,
        endedAt: result.endedAt,
        input: cut(redact(inputSummary(req.input)), MAX_LOG_INPUT_CHARS),
        toolsCalled: result.toolsCalled,
        inputTokens: result.inputTokens,
        outputTokens: result.outputTokens,
        costUsd: result.costUsd,
        status: result.status,
        ...(error !== undefined ? { error } : {}),
        finalText,
      });
    } catch (err) {
      deps.log?.(`The logbook row of a run of ${manifest.id} could not be written: ${errorText(err)}`);
    }
    return result;
  }

  /** A field of a logbook row, left out when it has no value. */
  function optional<K extends string>(key: K, value: number | undefined): Partial<Record<K, number>> {
    return value === undefined ? {} : ({ [key]: value } as Record<K, number>);
  }

  /** A run that never started and has no logbook row: no mission, or one already running. */
  function refused(startedAt: Date, error: string): RunResult {
    const t = startedAt.toISOString();
    return {
      status: 'failed',
      finalText: '',
      costUsd: 0,
      inputTokens: 0,
      outputTokens: 0,
      steps: 0,
      toolsCalled: [],
      error,
      startedAt: t,
      endedAt: now().toISOString(),
      retried: false,
    };
  }

  /** Interrupts the SDK call. If it does not end soon, closes it. */
  function halt(entry: ActiveRun, reason: 'stop' | 'time'): void {
    if (entry.stopReason === undefined) entry.stopReason = reason;
    const q = entry.query;
    if (q === undefined) return;
    try {
      void q.interrupt().catch(() => closeQuery(entry));
    } catch {
      closeQuery(entry);
    }
    armClose(entry);
  }

  function armClose(entry: ActiveRun): void {
    if (entry.closeTimer !== undefined) return;
    entry.closeTimer = setTimeout(() => closeQuery(entry), CLOSE_AFTER_MS);
  }

  function closeQuery(entry: ActiveRun): void {
    try {
      entry.query?.close();
    } catch {
      // Already closed.
    }
  }

  // ------------------------------------------------------------ the process kept ready for the chat mission (§3.3)

  let ready: ReadyProcess | undefined;
  /** True while a start waits for the process of the previous run of the chat mission to end. */
  let preparing = false;
  /** Set when the harness stops: no process is kept ready after it. */
  let readyClosedForGood = false;

  /** Why no process may be kept ready now, or undefined when one may. */
  function readyRefusal(): string | undefined {
    if (readyClosedForGood) return 'the harness is stopping';
    if (startupFn === undefined || deps.mayKeepReady === undefined) return 'this engine keeps no process ready';
    if (!safeBool(() => deps.config().config.keepChatProcessReady)) return 'keep_chat_process_ready is false';
    if (!safeBool(() => deps.mayKeepReady?.() === true)) return 'the agent is paused or the harness is not running';
    return undefined;
  }

  function prepareReady(): void {
    void prepare().catch((err: unknown) => {
      deps.log?.(`The process kept ready for the chat mission could not be prepared: ${errorText(err)}`);
    });
  }

  async function prepare(): Promise<void> {
    const refusal = readyRefusal();
    if (refusal !== undefined) {
      closeReady(`The process kept ready for the chat mission was closed: ${refusal}.`);
      return;
    }
    if (ready !== undefined || preparing || active.has(SYS_CHAT)) return;
    // The process resumes the session of the chat mission, so it starts only after the process
    // of the previous run has ended and the session file is complete.
    const previous = ending.get(SYS_CHAT);
    if (previous !== undefined) {
      preparing = true;
      try {
        await previous;
      } finally {
        preparing = false;
      }
      return prepare();
    }
    const manifest = deps.registry.get(SYS_CHAT);
    if (manifest === undefined || manifest.status !== 'active') return;
    const loaded = deps.config();
    const cfg = loaded.config;
    const configDir = configDirFor(deps.paths, deps.sdkConfigDir);
    let apiKey: string | undefined;
    if (cfg.modelLogin === 'api_key') {
      apiKey = deps.secrets.get(MODEL_API_KEY);
      if (!apiKey) return;
    }
    const provisions = collectProvisions(manifest);
    if (configDir !== null) {
      try {
        mkdirSync(configDir, { recursive: true });
      } catch {
        // Claude Code reports a folder it cannot use.
      }
    }
    const plan = chatSessionPlan(deps.store, now());
    const hooks: ReadyProcess['hooks'] = {};
    const notStarted = 'The tool call is refused: the run has not started.';
    // The hooks of the process call the hooks of the run that takes it, so the gate, the approvals
    // and the stop work as in any run.
    const preToolUse: HookCallback = (input, toolUseId, opts) =>
      hooks.preToolUse !== undefined ? hooks.preToolUse(input, toolUseId, opts) : Promise.resolve(hookOutput({ decision: 'deny', message: notStarted }));
    const canUseTool: CanUseTool = (toolName, input, opts) =>
      hooks.canUseTool !== undefined ? hooks.canUseTool(toolName, input, opts) : Promise.resolve({ behavior: 'deny', message: notStarted });
    const runPaths = realPaths(deps.paths);
    const skills = runSkillsOf(runPaths, manifest);
    const built = buildRunOptions({
      manifest,
      loaded,
      paths: runPaths,
      provisions,
      hiddenTools: offToolNames(manifest),
      ...(skills.plugin !== undefined ? { librarySkillsPlugin: skills.plugin } : {}),
      ...(plan.sessionId !== undefined ? { resume: plan.sessionId } : {}),
      ...(apiKey !== undefined ? { modelApiKey: apiKey } : {}),
      sdkConfigDir: configDir,
      coreMemoryText: readText(runPaths.coreMemoryFile),
      hostEnv: deps.hostEnv ?? hostEnvFromProcess(),
      hooks: { preToolUse, canUseTool },
      // The prompt is not part of the process. It comes with the run.
      input: { kind: 'chat', text: '', surface: '' },
      notices: [],
      now: now(),
      timeZone,
    });
    // A connected MCP server is given at the start of each run, so no process waits with one (§A.5).
    if (Object.keys(built.processMcpServers).length > 0) return;
    // As on the first attempt of a run, which gets the whole of each limit.
    const limits = resolveLimits(cfg.runLimits, manifest);
    built.options.maxTurns = limits.maxSteps;
    built.options.maxBudgetUsd = limits.maxCostUsd;

    const r: ReadyProcess = { parts: fitParts(built.options, credentialDigest(manifest) + skills.stamp), hooks, closed: false, starting: Promise.resolve(undefined) };
    ready = r;
    const start = startupFn as StartupFn;
    r.starting = (async () => {
      try {
        const warm = await start({ options: built.options });
        if (r.closed) {
          safeClose(warm);
          return undefined;
        }
        r.warm = warm;
        return warm;
      } catch (err) {
        if (!r.closed) deps.log?.(`The process kept ready for the chat mission did not start: ${errorText(err)}`);
        if (ready === r) ready = undefined;
        return undefined;
      }
    })();
    // A stop of the harness waits for a start in progress, which then closes its process.
    const started = r.starting.then(() => undefined);
    allEnding.add(started);
    void started.then(() => allEnding.delete(started));
    if (plan.renewAt !== undefined) {
      // After 60 minutes without a run, the next run starts a new session, so the process is renewed then.
      r.renewTimer = setTimeout(() => {
        if (ready !== r) return;
        closeReady(undefined);
        prepareReady();
      }, Math.max(0, plan.renewAt - now().getTime()) + 1000);
      r.renewTimer.unref();
    }
  }

  /**
   * Hands the process kept ready to a run when it fits the run's options, else closes it.
   * Returns undefined when the run must start a new process.
   */
  async function takeReady(options: Options, credentials: string, runHooks: Required<ReadyProcess['hooks']>): Promise<ReadyQuery | undefined> {
    const r = ready;
    if (r === undefined) return undefined;
    ready = undefined;
    if (r.renewTimer !== undefined) clearTimeout(r.renewTimer);
    const fit = fitParts(options, credentials);
    const changed = Object.keys(fit).filter((k) => fit[k] !== r.parts[k]);
    if (changed.length > 0) {
      discard(r, `The process kept ready for the chat mission was not used, because ${joinWords(changed)} changed.`);
      return undefined;
    }
    const warm = r.warm ?? (await withTimeout(r.starting, READY_WAIT_MS));
    if (warm === undefined) {
      discard(r, 'The process kept ready for the chat mission was not used, because it was not ready.');
      return undefined;
    }
    r.hooks.preToolUse = runHooks.preToolUse;
    r.hooks.canUseTool = runHooks.canUseTool;
    return warm;
  }

  function discard(r: ReadyProcess, why: string | undefined): void {
    r.closed = true;
    if (r.renewTimer !== undefined) clearTimeout(r.renewTimer);
    if (r.warm !== undefined) safeClose(r.warm);
    if (why !== undefined) deps.log?.(why);
  }

  function closeReady(why: string | undefined, final = false): void {
    if (final) readyClosedForGood = true;
    const r = ready;
    if (r === undefined) return;
    ready = undefined;
    discard(r, why);
  }

  return {
    run,
    prepareReady,
    closeReady(reason, final) {
      closeReady(`The process kept ready for the chat mission was closed: ${reason}.`, final === true);
    },
    async stop(missionId) {
      const entry = active.get(missionId);
      if (entry === undefined) return false;
      entry.stopReason = 'stop';
      // An action of the run that waits for approval is cancelled (§B.1).
      safe(() => deps.approvals.cancelForMission(missionId, 'the run was stopped'));
      halt(entry, 'stop');
      return true;
    },
    running() {
      return [...active.keys()];
    },
    endingOf(missionId) {
      return ending.get(missionId);
    },
    async settled() {
      while (allEnding.size > 0) await Promise.allSettled([...allEnding]);
    },
  };
}

/**
 * A digest of each group of options of a run, to check that a process kept ready fits the run
 * (§3.3). The digests hold no value of the options, such as a key in the environment.
 */
function fitParts(options: Options, credentials: string): Record<string, string> {
  const { resume, model, effort, systemPrompt, tools, disallowedTools, mcpServers, plugins, env, hooks, canUseTool: _canUseTool, ...rest } = options;
  const digest = (v: unknown) => createHash('sha256').update(JSON.stringify(v ?? null)).digest('hex');
  const servers = Object.entries(mcpServers ?? {}).map(([name, s]) => [name, (s as { type?: unknown }).type ?? 'stdio']);
  const hookShape = Object.entries(hooks ?? {}).map(([event, matchers]) => [event, (matchers ?? []).map((m) => ({ ...m, hooks: m.hooks.length }))]);
  return {
    'the session': digest(resume),
    'the model or the effort': digest([model, effort]),
    'the system prompt or core memory': digest(systemPrompt),
    'the tools': digest([tools, disallowedTools, servers, plugins, credentials]),
    'the login': digest(env),
    'another option': digest([rest, hookShape]),
  };
}

/** `a`, `a and b`, `a, b and c`. */
function joinWords(words: string[]): string {
  if (words.length <= 1) return words.join('');
  return `${words.slice(0, -1).join(', ')} and ${words[words.length - 1]}`;
}

/** The value of the promise, or undefined when it takes longer than `ms`. */
async function withTimeout<T>(p: Promise<T>, ms: number): Promise<T | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([p, new Promise<undefined>((resolve) => (timer = setTimeout(() => resolve(undefined), ms)))]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

function safeClose(q: { close(): void }): void {
  try {
    q.close();
  } catch {
    // Already closed.
  }
}

function safeBool(fn: () => boolean): boolean {
  try {
    return fn();
  } catch {
    return false;
  }
}

function hookOutput(decision: GateDecision): HookJSONOutput {
  if (decision.decision === 'allow') {
    return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'allow' } };
  }
  if (decision.decision === 'deny') {
    return {
      hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: decision.message },
    };
  }
  return {
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: 'ask',
      permissionDecisionReason: decision.note ?? `The action ${decision.action} waits for the user's approval.`,
    },
  };
}

function permissionFor(answer: ApprovalAnswer, action: string, input: Record<string, unknown>): PermissionResult {
  switch (answer.kind) {
    case 'approved':
      return { behavior: 'allow', updatedInput: input };
    case 'rejected':
      return {
        behavior: 'deny',
        message:
          `The user rejected this action (${action}), so it did not run.` +
          (answer.reason ? ` The user's reason: ${answer.reason}` : ' The user gave no reason.'),
      };
    case 'cancelled':
      return { behavior: 'deny', message: `The approval request for ${action} was cancelled (${answer.reason}), so the action did not run.` };
  }
}

/** The root with every link resolved, so the SDK sees the same paths as the gate. */
function realPaths(paths: Paths): Paths {
  try {
    return pathsFor(realpathSync.native(paths.root), paths.missionFolders);
  } catch {
    return paths;
  }
}

function readText(file: string): string {
  try {
    return readFileSync(file, 'utf8');
  } catch {
    return '';
  }
}

function inputSummary(input: RunInput): string {
  if (input.kind === 'chat') return input.text;
  return input.events.map((e) => `${e.triggerId}: ${e.summary}`).join('\n');
}

function cut(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max)}… (${text.length - max} more characters)`;
}

function timeLimitText(limits: RunLimits): string {
  return `The run reached its time limit of ${limits.maxMinutes} minutes.`;
}

function asRecord(v: unknown): Record<string, unknown> {
  return v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
}

function zeroUsage(): UsageTotals {
  return { costUsd: 0, inputTokens: 0, outputTokens: 0 };
}

function emptyOutcome(): AttemptOutcome {
  return {
    status: 'failed',
    loginFailure: false,
    sessionNotFound: false,
    finalText: '',
    usage: zeroUsage(),
    steps: 0,
    toolsCalled: [],
  };
}

function addUp(sum: AttemptOutcome, o: AttemptOutcome): void {
  sum.usage = {
    costUsd: sum.usage.costUsd + o.usage.costUsd,
    inputTokens: sum.usage.inputTokens + o.usage.inputTokens,
    outputTokens: sum.usage.outputTokens + o.usage.outputTokens,
  };
  sum.steps += o.steps;
  sum.rateLimitEvents = (sum.rateLimitEvents ?? 0) + (o.rateLimitEvents ?? 0);
  sum.apiRetries = (sum.apiRetries ?? 0) + (o.apiRetries ?? 0);
  for (const t of o.toolsCalled) if (!sum.toolsCalled.includes(t)) sum.toolsCalled.push(t);
}

function num(v: unknown): number {
  return typeof v === 'number' && Number.isFinite(v) ? v : 0;
}

function safe(fn: () => void): void {
  try {
    fn();
  } catch {
    // A failure here must not change the run's outcome.
  }
}
