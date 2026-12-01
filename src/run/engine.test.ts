import type { SDKMessage } from '@anthropic-ai/claude-agent-sdk';
import { mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { defaultConfig, DEFAULT_CORE_TEXT, initRootFolder } from '../config/index.js';
import { createMemoryStore } from '../db/index.js';
import { pathsFor, type Paths } from '../paths.js';
import { createMemorySecretStore, createRedactor, createSecretCache, MODEL_API_KEY, type SecretCache } from '../secrets/index.js';
import type {
  AgentConfig,
  ApprovalAnswer,
  ApprovalQueue,
  ApprovalRequest,
  Gate,
  GateDecision,
  LoadedConfig,
  Manifest,
  MissionRegistry,
  RunRequest,
  Store,
  ToolCall,
  ToolCatalog,
  ToolDefinition,
  ToolHost,
} from '../types.js';
import { SYS_CHAT } from '../types.js';
import { createRunEngine, type RunEngineDeps } from './engine.js';
import { CHAT_SESSION_IDLE_MS, CHAT_SESSION_STATE_KEY } from './chat-session.js';
import { isNotLoggedIn } from './login.js';
import { terminalClaudeCommand } from './sign-in.js';
import {
  errorAssistantMsg,
  fakeQuery,
  fakeStartup,
  initMsg,
  messageStart,
  resultMsg,
  streamMsg,
  textDelta,
  textMsg,
  toolUseMsg,
  type FakeMcpAnswer,
  type Script,
  type ScriptContext,
  type ToolOutcome,
} from './test-helpers.js';
import { createGate } from '../safety/index.js';
import { mcpToolDefinition, MCP_FORMAT, type McpConnection } from '../tools/mcp/index.js';

const ID = 'm_k7q3zp2xw9ha';
const TOKEN_ID = 'credential:gmail.token';
const TOKEN = 'gmail-token-value-123456';

let tmp: string;
let paths: Paths;

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), 'run-engine-'));
  paths = pathsFor(join(tmp, 'root'));
  initRootFolder(paths);
  // initRootFolder creates only the system missions.
  for (const d of [paths.memoryDir(ID), paths.dataDir(ID), paths.skillsDir(ID)]) mkdirSync(d, { recursive: true });
  writeFileSync(paths.coreMemoryFile, 'The user is called Sam.\n');
});

afterEach(() => {
  vi.useRealTimers();
  rmSync(tmp, { recursive: true, force: true });
});

function manifest(over: Partial<Manifest> = {}): Manifest {
  return {
    id: ID,
    name: 'inbox-curator',
    description: 'Sorts my inbox',
    version: 4,
    status: 'active',
    triggers: [{ use: 'trigger:chat' }],
    tools: [],
    context: { instructions: 'You sort mail.' },
    signals: [],
    gates: [],
    ...over,
  };
}

function registryOf(m: Manifest | undefined): MissionRegistry & { current: Manifest | undefined } {
  const reg = {
    current: m,
    list: () => (reg.current ? [reg.current] : []),
    get: (id: string) => (reg.current?.id === id ? reg.current : undefined),
    getByName: () => undefined,
    errors: () => [],
    reload: () => {},
    onChange: () => {},
    watch: () => {},
    stopWatching: () => {},
    create: () => {
      throw new Error('not used');
    },
    install: () => {
      throw new Error('not used');
    },
    edit: () => {
      throw new Error('not used');
    },
    setStatus: () => {
      throw new Error('not used');
    },
    editText: () => {
      throw new Error('not used');
    },
    textOf: () => undefined,
    remove: () => {},
    folderNotes: () => [],
  };
  return reg;
}

interface FakeApprovals extends ApprovalQueue {
  requests: Pick<ApprovalRequest, 'missionId' | 'action' | 'toolName' | 'input' | 'note'>[];
  cancelled: string[];
}

function approvalsWith(answer: (req: Pick<ApprovalRequest, 'action' | 'input'>) => Promise<ApprovalAnswer> | ApprovalAnswer): FakeApprovals {
  const q: FakeApprovals = {
    requests: [],
    cancelled: [],
    async request(req) {
      q.requests.push(req);
      return answer(req);
    },
    answer: () => false,
    cancelForMission(missionId) {
      q.cancelled.push(missionId);
    },
    cancelAll: () => {},
    pending: () => [],
  };
  return q;
}

function catalogOf(tools: ToolDefinition[], alwaysOn: ToolDefinition[] = []): ToolCatalog {
  const all = [...alwaysOn, ...tools];
  return {
    toolIds: () => tools.flatMap((t) => (t.id ? [t.id] : [])),
    actionIds: () => all.flatMap((t) => t.operations.map((o) => o.action)),
    toolReservedFor: () => undefined,
    get: (id) => tools.find((t) => t.id === id),
    alwaysOn: () => alwaysOn,
    findOperation: (name) => {
      for (const tool of all) {
        const operation = tool.operations.find((o) => o.sdkToolName === name);
        if (operation) return { tool, operation };
      }
      return undefined;
    },
  };
}

const toolHost: ToolHost = {
  sendMessage: async () => {},
  registry: registryOf(undefined),
  cleanUpDeletedMission: async () => {},
  missionChanged: async () => {},
  handOver: async () => ({ ok: false, reason: 'not in this test' }),
};

interface Setup {
  scripts: Script[];
  manifest?: Manifest | undefined;
  gate?: (call: ToolCall, m: Manifest) => GateDecision;
  approvals?: FakeApprovals;
  tools?: ToolCatalog;
  secrets?: Record<string, string>;
  config?: Partial<AgentConfig>;
  sdkConfigDir?: string | null;
  store?: Store;
  /** Gives the engine a fake `startup()`, so it keeps a process ready for the chat mission. */
  ready?: Parameters<typeof fakeStartup>[1];
  /** What `mayKeepReady` answers. Default true. */
  mayKeepReady?: () => boolean;
  /** How the fake answers `setMcpServers()`. */
  mcp?: FakeMcpAnswer;
}

async function setup(s: Setup) {
  const fake = fakeQuery(s.scripts, {}, s.mcp ?? {});
  const store = s.store ?? createMemoryStore();
  const cache: SecretCache = createSecretCache(createMemorySecretStore(s.secrets ?? {}));
  await cache.load(Object.keys(s.secrets ?? {}));
  const config: AgentConfig = { ...defaultConfig('Ada'), modelLogin: 'subscription', ...s.config };
  const loaded: LoadedConfig = { config, coreText: DEFAULT_CORE_TEXT.replace('{agent name}', 'Ada'), noteParagraph: '' };
  const approvals = s.approvals ?? approvalsWith(() => ({ kind: 'approved' }));
  const gateCalls: ToolCall[] = [];
  const gateManifests: Manifest[] = [];
  const gate: Gate = {
    check: (call, m) => {
      gateCalls.push(call);
      gateManifests.push(m);
      return (s.gate ?? (() => ({ decision: 'allow' })))(call, m);
    },
  };
  const registry = registryOf('manifest' in s ? s.manifest : manifest());
  const deps: RunEngineDeps = {
    paths,
    config: () => loaded,
    registry,
    store,
    gate,
    approvals,
    tools: s.tools ?? catalogOf([]),
    toolHost,
    secrets: cache,
    redactor: createRedactor(() => cache.valuesForRedaction()),
    queryFn: fake.queryFn,
    timeZone: 'UTC',
    hostEnv: { PATH: '/usr/bin', HOME: '/Users/sam', USER: 'sam' },
  };
  if ('sdkConfigDir' in s) deps.sdkConfigDir = s.sdkConfigDir;
  const logs: string[] = [];
  deps.log = (t) => void logs.push(t);
  const startup = s.ready === undefined ? undefined : fakeStartup(fake.queryFn, s.ready);
  if (startup !== undefined) {
    deps.startupFn = startup.startupFn;
    deps.mayKeepReady = s.mayKeepReady ?? (() => true);
  }
  const serverResults: { missionId: string; results: { server: string; error?: string }[] }[] = [];
  deps.onProcessServers = (missionId, results) => void serverResults.push({ missionId, results });
  const engine = createRunEngine(deps);
  return { engine, store, calls: fake.calls, approvals, gateCalls, gateManifests, registry, logs, starts: startup?.starts ?? [], loaded, serverResults };
}

const chat = (text = 'Hello'): RunRequest => ({ missionId: ID, input: { kind: 'chat', text, surface: 'surface:terminal' }, notices: [] });

function ok(text = 'All done', sessionId = 's1', extra: Partial<Parameters<typeof resultMsg>[0]> = {}): Script {
  return async function* () {
    yield initMsg(sessionId);
    yield textMsg(text, 'msg_1', sessionId);
    yield resultMsg({ result: text, sessionId, ...extra });
  };
}

function only(...msgs: SDKMessage[]): Script {
  return async function* () {
    for (const m of msgs) yield m;
  };
}

const failing = (msg = 'API Error: 500') => only(initMsg('s1'), resultMsg({ subtype: 'success', isError: true, result: msg }));

/** A run that waits for interrupt(), then ends as the SDK does after one. */
const waitsForInterrupt: Script = async function* (ctx) {
  yield initMsg('s1');
  await ctx.interrupted;
  yield resultMsg({ subtype: 'error_during_execution', errors: ['aborted'], terminalReason: 'aborted_streaming' });
};

describe('a chat run', () => {
  it('answers, saves the session and writes one logbook row', async () => {
    const t = await setup({
      scripts: [
        only(
          initMsg('s1'),
          toolUseMsg('Read', { file_path: 'memory/MEMORY.md' }),
          textMsg('All '),
          textMsg('done'),
          resultMsg({ result: 'All done', cost: 0.02, turns: 2, inputTokens: 300, outputTokens: 40 }),
        ),
      ],
    });
    const r = await t.engine.run(chat('Sort my mail'));
    expect(r).toMatchObject({
      status: 'success',
      finalText: 'All done',
      costUsd: 0.02,
      inputTokens: 300,
      outputTokens: 40,
      steps: 2,
      toolsCalled: ['Read'],
      sessionId: 's1',
      retried: false,
    });
    expect(r.error).toBeUndefined();
    expect(t.store.getSession(ID)).toBe('s1');
    const rows = t.store.listRuns({ missionId: ID });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      missionId: ID,
      manifestVersion: 4,
      input: 'Sort my mail',
      toolsCalled: ['Read'],
      inputTokens: 300,
      outputTokens: 40,
      costUsd: 0.02,
      status: 'success',
      finalText: 'All done',
    });
    expect(t.calls[0]?.prompt).toContain('Chat message from the user (surface:terminal):\nSort my mail');
  });

  it('runs in the real mission folder with the mission memory folder', async () => {
    const t = await setup({ scripts: [ok()] });
    await t.engine.run(chat());
    const o = t.calls[0]!.options;
    const real = pathsFor(realpathSync(paths.root));
    expect(o.cwd).toBe(real.missionDir(ID));
    expect(o.additionalDirectories).toEqual([real.coreDir]);
    expect((o.settings as { autoMemoryDirectory: string }).autoMemoryDirectory).toBe(real.memoryDir(ID));
    expect((o.systemPrompt as { append: string }).append).toContain('# Core memory\n\nThe user is called Sam.');
  });

  it('logs the event summaries as the input of a run started by events', async () => {
    const t = await setup({ scripts: [ok()] });
    await t.engine.run({
      missionId: ID,
      input: {
        kind: 'events',
        events: [
          { triggerId: 'trigger:cron', time: '2026-11-25T07:00:00Z', key: 'k1', summary: 'Morning timer', data: {} },
          { triggerId: 'trigger:cron', time: '2026-11-25T07:00:01Z', key: 'k2', summary: 'Second timer', data: {} },
        ],
      },
      notices: ['A notice'],
    });
    expect(t.store.listRuns()[0]?.input).toBe('trigger:cron: Morning timer\ntrigger:cron: Second timer');
    expect(t.calls[0]?.prompt).toContain('Events (2) that started this run:');
    expect(t.calls[0]?.prompt).toContain('Notices from the harness:\n- A notice');
  });
});

describe('environment and login', () => {
  it('uses the state/claude folder by default', async () => {
    const t = await setup({ scripts: [ok()] });
    await t.engine.run(chat());
    expect(t.calls[0]?.options.env).toEqual({ PATH: '/usr/bin', HOME: '/Users/sam', USER: 'sam', CLAUDE_CONFIG_DIR: paths.sdkConfigDir });
  });

  it('leaves CLAUDE_CONFIG_DIR out with sdkConfigDir null', async () => {
    const t = await setup({ scripts: [ok()], sdkConfigDir: null });
    await t.engine.run(chat());
    expect(t.calls[0]?.options.env).toEqual({ PATH: '/usr/bin', HOME: '/Users/sam', USER: 'sam' });
  });

  it('passes the model key with the api_key login', async () => {
    const t = await setup({ scripts: [ok()], config: { modelLogin: 'api_key' }, secrets: { [MODEL_API_KEY]: 'sk-ant-key-0123456789' } });
    await t.engine.run(chat());
    expect(t.calls[0]?.options.env?.ANTHROPIC_API_KEY).toBe('sk-ant-key-0123456789');
  });

  it('does not start without the model key, and says "Not logged in"', async () => {
    const t = await setup({ scripts: [ok()], config: { modelLogin: 'api_key' } });
    const r = await t.engine.run(chat());
    expect(r.status).toBe('failed');
    expect(r.error).toMatch(/^Not logged in: the model key credential:model\.api_key has no value\./);
    expect(isNotLoggedIn(r)).toBe(true);
    expect(t.calls).toHaveLength(0);
    expect(t.store.listRuns()).toHaveLength(1);
  });

  it('reports a refused sign-in as "Not logged in" and does not retry', async () => {
    const t = await setup({
      scripts: [
        only(
          initMsg('s1'),
          errorAssistantMsg('authentication_failed', 'Not logged in · Please run /login'),
          resultMsg({ subtype: 'success', isError: true, result: 'Not logged in · Please run /login', cost: 0 }),
        ),
      ],
    });
    const r = await t.engine.run(chat());
    expect(r.status).toBe('failed');
    expect(r.error).toContain('Not logged in: Claude Code is not signed in');
    expect(r.error).toContain(`CLAUDE_CONFIG_DIR="${paths.sdkConfigDir}" ${terminalClaudeCommand()} auth login`);
    expect(r.finalText).toBe('');
    expect(r.retried).toBe(false);
    expect(t.calls).toHaveLength(1);
  });
});

describe('tools and credentials', () => {
  const gmail: ToolDefinition = {
    id: 'tool:gmail',
    operations: [{ sdkToolName: 'mcp__gmail__send', action: 'action:email.send', effect: 'change' }],
    credentials: [TOKEN_ID],
    provide: vi.fn((ctx) => ({ mcpServers: { gmail: { type: 'stdio', command: 'gmail', args: [Object.keys(ctx.credentials).join(',')] } } })),
  };
  const web: ToolDefinition = {
    id: 'tool:web_search',
    operations: [{ sdkToolName: 'WebSearch', action: 'action:web.search', effect: 'read' }],
    credentials: [],
    provide: () => ({ sdkTools: ['WebSearch'] }),
  };
  const message: ToolDefinition = {
    operations: [{ sdkToolName: 'mcp__harness__send_message', action: 'action:message.send', effect: 'change' }],
    credentials: [],
    provide: () => ({ mcpServers: { harness: { type: 'stdio', command: 'h' } } }),
  };

  it('provides the always-on tools and the listed tools, each with only its own credentials', async () => {
    const t = await setup({
      scripts: [ok()],
      manifest: manifest({ tools: ['tool:gmail', 'tool:web_search'] }),
      tools: catalogOf([gmail, web], [message]),
      secrets: { [TOKEN_ID]: TOKEN, 'credential:other.key': 'other-value-123456' },
    });
    await t.engine.run(chat());
    const o = t.calls[0]!.options;
    expect(o.tools).toEqual(['Read', 'Write', 'Edit', 'Glob', 'Grep', 'NotebookEdit', 'Skill', 'WebSearch']);
    expect(Object.keys(o.mcpServers ?? {})).toEqual(['gmail', 'harness']);
    expect(gmail.provide).toHaveBeenCalledWith(expect.objectContaining({ missionId: ID, credentials: { [TOKEN_ID]: TOKEN } }));
  });

  it('does not start when a credential is missing, and names it', async () => {
    const t = await setup({ scripts: [ok()], manifest: manifest({ tools: ['tool:gmail'] }), tools: catalogOf([gmail]) });
    const r = await t.engine.run(chat());
    expect(r.status).toBe('failed');
    expect(r.error).toContain(TOKEN_ID);
    expect(r.error).toContain('secret set');
    expect(t.calls).toHaveLength(0);
    expect(t.store.listRuns()[0]?.status).toBe('failed');
  });
});

describe('refused runs', () => {
  it('refuses a frozen mission', async () => {
    const t = await setup({ scripts: [ok()], manifest: manifest({ status: 'frozen' }) });
    const r = await t.engine.run(chat());
    expect(r.status).toBe('failed');
    expect(r.error).toContain('frozen');
    expect(t.calls).toHaveLength(0);
  });

  it('refuses a mission that does not exist, with no logbook row', async () => {
    const t = await setup({ scripts: [ok()], manifest: undefined });
    const r = await t.engine.run(chat());
    expect(r.status).toBe('failed');
    expect(r.error).toContain('does not exist');
    expect(t.store.listRuns()).toHaveLength(0);
  });

  it('refuses a second run of a mission that already has one in progress', async () => {
    const t = await setup({ scripts: [waitsForInterrupt] });
    const first = t.engine.run(chat());
    const second = await t.engine.run(chat());
    expect(second.status).toBe('failed');
    expect(second.error).toContain('already in progress');
    expect(t.engine.running()).toEqual([ID]);
    await t.engine.stop(ID);
    expect((await first).status).toBe('stopped');
    expect(t.calls).toHaveLength(1);
  });
});

describe('sessions', () => {
  it('resumes the saved session', async () => {
    const store = createMemoryStore();
    store.setSession(ID, 'old');
    const t = await setup({ scripts: [ok('hi', 'old')], store });
    await t.engine.run(chat());
    expect(t.calls[0]?.options.resume).toBe('old');
    expect(store.getSession(ID)).toBe('old');
  });

  it('starts a new session once when the saved one is not found', async () => {
    const store = createMemoryStore();
    store.setSession(ID, 'gone');
    const notFound = only(resultMsg({ subtype: 'error_during_execution', errors: ['No conversation found with session ID: gone'], sessionId: 'gone', cost: 0 }));
    const t = await setup({ scripts: [notFound, ok('hi', 'fresh')], store });
    const r = await t.engine.run(chat());
    expect(t.calls.map((c) => c.options.resume)).toEqual(['gone', undefined]);
    expect(t.calls[1]?.prompt).toContain('could not be found. This is a new conversation.');
    expect(r.status).toBe('success');
    expect(r.error).toBeUndefined();
    expect(r.retried).toBe(false);
    expect(store.getSession(ID)).toBe('fresh');
  });

  it('notes the new session in the error only when the run then fails too', async () => {
    const store = createMemoryStore();
    store.setSession(ID, 'gone');
    const notFound = only(resultMsg({ subtype: 'error_during_execution', errors: ['No conversation found with session ID: gone'], sessionId: 'gone' }));
    const t = await setup({ scripts: [notFound, failing(), failing()], store });
    const r = await t.engine.run(chat());
    expect(t.calls).toHaveLength(3);
    expect(r.status).toBe('failed');
    expect(r.error).toContain('API Error: 500');
    expect(r.error).toContain('Note: The saved session gone was not found, so a new session was started.');
  });

  it('counts only this run when the SDK reports session totals', async () => {
    const store = createMemoryStore();
    const t = await setup({
      scripts: [ok('a', 's1', { cost: 0.01, inputTokens: 100, outputTokens: 20 }), ok('b', 's1', { cost: 0.025, inputTokens: 250, outputTokens: 50 })],
      store,
    });
    const r1 = await t.engine.run(chat());
    const r2 = await t.engine.run(chat());
    expect(r1).toMatchObject({ costUsd: 0.01, inputTokens: 100, outputTokens: 20 });
    expect(r2.costUsd).toBeCloseTo(0.015, 10);
    expect(r2).toMatchObject({ inputTokens: 150, outputTokens: 30 });
    expect(t.calls[1]?.options.resume).toBe('s1');
  });
});

describe('the gate hook and the approval callback', () => {
  const gateRules = (call: ToolCall): GateDecision => {
    if (call.toolName === 'mcp__gmail__delete') return { decision: 'deny', message: 'Deleting mail is forbidden.' };
    if (call.toolName === 'mcp__gmail__send') return { decision: 'ask', action: 'action:email.send', note: 'ask before sending' };
    return { decision: 'allow' };
  };

  function using(outcomes: ToolOutcome[], tools: [string, Record<string, unknown>][]): Script {
    return async function* (ctx) {
      yield initMsg('s1');
      for (const [name, input] of tools) outcomes.push(await ctx.useTool(name, input));
      yield resultMsg();
    };
  }

  it('allows, denies with the message, or asks', async () => {
    const outcomes: ToolOutcome[] = [];
    const t = await setup({
      scripts: [using(outcomes, [['Read', { file_path: 'a' }], ['mcp__gmail__delete', { id: 1 }], ['mcp__gmail__send', { to: 'bo' }]])],
      gate: gateRules,
    });
    await t.engine.run(chat());
    expect(outcomes[0]).toMatchObject({ hook: 'allow', ran: true });
    expect(outcomes[1]).toMatchObject({ hook: 'deny', hookReason: 'Deleting mail is forbidden.', ran: false });
    expect(outcomes[2]).toMatchObject({ hook: 'ask', hookReason: 'ask before sending', ran: true });
    expect(outcomes[2]?.permission).toEqual({ behavior: 'allow', updatedInput: { to: 'bo' } });
    expect(t.approvals.requests).toEqual([
      { missionId: ID, action: 'action:email.send', toolName: 'mcp__gmail__send', input: { to: 'bo' }, note: 'ask before sending' },
    ]);
    expect(t.gateCalls[0]).toMatchObject({ toolName: 'Read', input: { file_path: 'a' } });
  });

  it('passes a rejection with the user reason to the model', async () => {
    const outcomes: ToolOutcome[] = [];
    const t = await setup({
      scripts: [using(outcomes, [['mcp__gmail__send', { to: 'bo' }], ['mcp__gmail__send', { to: 'cy' }]])],
      gate: gateRules,
      approvals: approvalsWith((req) =>
        (req.input as { to: string }).to === 'bo' ? { kind: 'rejected', reason: 'Bo is on holiday' } : { kind: 'rejected' },
      ),
    });
    await t.engine.run(chat());
    expect(outcomes[0]?.permission).toEqual({
      behavior: 'deny',
      message: "The user rejected this action (action:email.send), so it did not run. The user's reason: Bo is on holiday",
    });
    expect(outcomes[1]?.permission?.behavior).toBe('deny');
    expect((outcomes[1]?.permission as { message: string }).message).toContain('The user gave no reason.');
  });

  it('passes a cancellation with its reason to the model', async () => {
    const outcomes: ToolOutcome[] = [];
    const t = await setup({
      scripts: [using(outcomes, [['mcp__gmail__send', { to: 'bo' }]])],
      gate: gateRules,
      approvals: approvalsWith(() => ({ kind: 'cancelled', reason: 'no answer in 24 hours' })),
    });
    await t.engine.run(chat());
    expect(outcomes[0]?.permission).toEqual({
      behavior: 'deny',
      message: 'The approval request for action:email.send was cancelled (no answer in 24 hours), so the action did not run.',
    });
  });

  it('runs the gate again when canUseTool comes for a call the hook did not mark as ask', async () => {
    const results: unknown[] = [];
    const script: Script = async function* (ctx) {
      yield initMsg('s1');
      results.push(await ctx.askDirectly('Read', { file_path: 'a' }, 'x1'));
      results.push(await ctx.askDirectly('mcp__gmail__delete', {}, 'x2'));
      results.push(await ctx.askDirectly('mcp__gmail__send', { to: 'bo' }, 'x3'));
      yield resultMsg();
    };
    const t = await setup({ scripts: [script], gate: gateRules });
    await t.engine.run(chat());
    expect(results).toEqual([
      { behavior: 'allow', updatedInput: { file_path: 'a' } },
      { behavior: 'deny', message: 'Deleting mail is forbidden.' },
      { behavior: 'allow', updatedInput: { to: 'bo' } },
    ]);
    expect(t.approvals.requests).toHaveLength(1);
    // After the approval the gate reads the current manifest once more, before the action runs (§D.3).
    expect(t.gateCalls.map((c) => c.toolName)).toEqual(['Read', 'mcp__gmail__delete', 'mcp__gmail__send', 'mcp__gmail__send']);
  });

  it('checks the gate again when the input changed after the hook asked', async () => {
    let result: unknown;
    const script: Script = async function* (ctx) {
      yield initMsg('s1');
      // The hook asks for one input, then canUseTool comes with another one.
      await ctx.call.options.hooks!.PreToolUse![0]!.hooks[0]!(
        { hook_event_name: 'PreToolUse', tool_name: 'mcp__gmail__send', tool_input: { to: 'bo' }, tool_use_id: 'u1', session_id: 's', transcript_path: '', cwd: '' },
        'u1',
        { signal: new AbortController().signal },
      );
      result = await ctx.askDirectly('mcp__gmail__delete', { id: 9 }, 'u1');
      yield resultMsg();
    };
    const t = await setup({ scripts: [script], gate: gateRules });
    await t.engine.run(chat());
    expect(result).toEqual({ behavior: 'deny', message: 'Deleting mail is forbidden.' });
    expect(t.approvals.requests).toHaveLength(0);
  });

  it('denies when the gate throws, and when the approval step throws', async () => {
    const outcomes: ToolOutcome[] = [];
    const t = await setup({
      scripts: [using(outcomes, [['Boom', {}], ['mcp__gmail__send', { to: 'bo' }]])],
      gate: (call) => {
        if (call.toolName === 'Boom') throw new Error('gate broke');
        return gateRules(call);
      },
      approvals: approvalsWith(() => {
        throw new Error('queue broke');
      }),
    });
    await t.engine.run(chat());
    expect(outcomes[0]).toMatchObject({ hook: 'deny', ran: false });
    expect(outcomes[0]?.hookReason).toContain('gate broke');
    expect(outcomes[1]?.permission?.behavior).toBe('deny');
    expect((outcomes[1]?.permission as { message: string }).message).toContain('queue broke');
  });

  it('passes the current manifest to the gate, so a freeze during the run takes effect at once', async () => {
    let t: Awaited<ReturnType<typeof setup>> | undefined;
    const script: Script = async function* (ctx) {
      yield initMsg('s1');
      await ctx.useTool('Read', { file_path: 'a' });
      t!.registry.current = manifest({ status: 'frozen' });
      await ctx.useTool('Read', { file_path: 'b' });
      yield resultMsg();
    };
    t = await setup({ scripts: [script] });
    await t.engine.run(chat());
    expect(t.gateManifests.map((m) => m.status)).toEqual(['active', 'frozen']);
  });
});

describe('status mapping and retry', () => {
  it('maps the step limit and the cost limit to limit, with no retry', async () => {
    const steps = await setup({ scripts: [only(initMsg('s1'), resultMsg({ subtype: 'error_max_turns' }))] });
    const r1 = await steps.engine.run(chat());
    expect(r1.status).toBe('limit');
    expect(r1.error).toBe('The run reached its limit of 50 steps.');
    expect(steps.calls).toHaveLength(1);

    const cost = await setup({ scripts: [only(initMsg('s1'), resultMsg({ subtype: 'error_max_budget_usd' }))] });
    const r2 = await cost.engine.run(chat());
    expect(r2.status).toBe('limit');
    expect(r2.error).toBe('The run reached its cost limit of 2 dollars.');
    expect(cost.calls).toHaveLength(1);
  });

  it('maps a refusal of the model to declined, with no retry', async () => {
    const a = await setup({
      scripts: [only(initMsg('s1'), { type: 'system', subtype: 'model_refusal_no_fallback', session_id: 's1' } as unknown as SDKMessage, resultMsg({ subtype: 'success', isError: true, result: 'refused' }))],
    });
    const r1 = await a.engine.run(chat());
    expect(r1.status).toBe('declined');
    expect(a.calls).toHaveLength(1);

    const b = await setup({ scripts: [only(initMsg('s1'), resultMsg({ stopReason: 'refusal' }))] });
    expect((await b.engine.run(chat())).status).toBe('declined');
  });

  it('retries a failed run once in the same session', async () => {
    const t = await setup({ scripts: [failing('API Error: 529 overloaded'), ok('second time', 's1')] });
    const r = await t.engine.run(chat());
    expect(r.status).toBe('success');
    expect(r.retried).toBe(true);
    expect(r.finalText).toBe('second time');
    expect(t.calls).toHaveLength(2);
    expect(t.calls[1]?.options.resume).toBe('s1');
    expect(t.calls[1]?.prompt).toContain('the previous attempt failed: The run failed: API Error: 529 overloaded');
    expect(t.store.listRuns()).toHaveLength(1);
  });

  it('reports the failure when the retry fails too', async () => {
    const t = await setup({ scripts: [failing(), failing('API Error: 502')] });
    const r = await t.engine.run(chat());
    expect(r.status).toBe('failed');
    expect(r.retried).toBe(true);
    expect(r.error).toBe('The run failed: API Error: 502');
    expect(t.calls).toHaveLength(2);
  });

  const failingAfter = (cost: number, turns: number) =>
    only(initMsg('s1'), resultMsg({ subtype: 'error_during_execution', errors: ['a tool crashed'], cost, turns, sessionId: 's1' }));

  it('gives the retry only what is left of the step limit and the cost limit', async () => {
    // The SDK's cost for a resumed session includes the earlier attempt (1.5 + 0.25).
    const t = await setup({ scripts: [failingAfter(1.5, 45), ok('done', 's1', { cost: 1.75, turns: 3 })] });
    const r = await t.engine.run(chat());
    expect(t.calls.map((c) => c.options.maxTurns)).toEqual([50, 5]);
    expect(t.calls[0]?.options.maxBudgetUsd).toBe(2);
    expect(t.calls[1]?.options.maxBudgetUsd).toBeCloseTo(0.5);
    expect(r.status).toBe('success');
    expect(r.retried).toBe(true);
    expect(r.costUsd).toBeCloseTo(1.75);
  });

  it('does not retry when the failed attempt used up the steps, and ends with limit', async () => {
    const t = await setup({ scripts: [failingAfter(0.1, 50), ok()] });
    const r = await t.engine.run(chat());
    expect(t.calls).toHaveLength(1);
    expect(r.status).toBe('limit');
    expect(r.retried).toBe(false);
    expect(r.error).toBe('The run failed: a tool crashed The harness did not try the run again, because the run used all of its 50 steps.');
    expect(t.store.listRuns()[0]?.status).toBe('limit');
  });

  it('does not retry when the failed attempt used up the cost limit, and ends with limit', async () => {
    const t = await setup({ scripts: [failingAfter(2.4, 10), ok()] });
    const r = await t.engine.run(chat());
    expect(t.calls).toHaveLength(1);
    expect(r.status).toBe('limit');
    expect(r.error).toContain('because the run used all of its cost limit of 2 dollars.');
  });

  it('counts the limits over every attempt when there are several retries', async () => {
    const t = await setup({
      scripts: [failingAfter(0.5, 20), failingAfter(1.0, 20), failingAfter(1.5, 5), ok()],
      config: { retriesAfterFailure: 3 },
    });
    const r = await t.engine.run(chat());
    expect(t.calls.map((c) => c.options.maxTurns)).toEqual([50, 30, 10, 5]);
    expect(t.calls.map((c) => Number(c.options.maxBudgetUsd?.toFixed(2)))).toEqual([2, 1.5, 1, 0.5]);
    expect(r.status).toBe('success');
  });

  it('follows retriesAfterFailure', async () => {
    const none = await setup({ scripts: [failing(), ok()], config: { retriesAfterFailure: 0 } });
    expect((await none.engine.run(chat())).status).toBe('failed');
    expect(none.calls).toHaveLength(1);

    const two = await setup({ scripts: [failing(), failing(), ok()], config: { retriesAfterFailure: 2 } });
    expect((await two.engine.run(chat())).status).toBe('success');
    expect(two.calls).toHaveLength(3);
  });

  it('fails when the SDK throws before any result', async () => {
    const t = await setup({
      scripts: [
        async function* () {
          yield initMsg('s1');
          throw new Error('process exited with code 1');
        },
      ],
      config: { retriesAfterFailure: 0 },
    });
    const r = await t.engine.run(chat());
    expect(r.status).toBe('failed');
    expect(r.error).toBe('The run failed: process exited with code 1');
  });
});

describe('stop and the time limit', () => {
  it('stops the run in progress with interrupt(), cancels its approvals and does not retry', async () => {
    const t = await setup({ scripts: [waitsForInterrupt, ok()] });
    expect(await t.engine.stop(ID)).toBe(false);
    const running = t.engine.run(chat());
    await vi.waitFor(() => expect(t.calls[0]).toBeDefined());
    expect(await t.engine.stop(ID)).toBe(true);
    const r = await running;
    expect(r.status).toBe('stopped');
    expect(r.error).toBe('The run was stopped by the user.');
    expect(t.calls[0]?.interrupted).toBe(true);
    expect(t.calls).toHaveLength(1);
    expect(t.approvals.cancelled).toEqual([ID]);
    expect(t.engine.running()).toEqual([]);
    expect(t.store.listRuns()[0]?.status).toBe('stopped');
  });

  it('stops a run at the time limit', async () => {
    vi.useFakeTimers();
    const t = await setup({ scripts: [waitsForInterrupt, ok()], manifest: manifest({ limits: { max_minutes: 10 } }) });
    const running = t.engine.run(chat());
    await vi.advanceTimersByTimeAsync(10 * 60_000 - 1);
    expect(t.calls[0]?.interrupted).toBe(false);
    await vi.advanceTimersByTimeAsync(2);
    const r = await running;
    expect(t.calls[0]?.interrupted).toBe(true);
    expect(r.status).toBe('limit');
    expect(r.error).toBe('The run reached its time limit of 10 minutes.');
    expect(t.calls).toHaveLength(1);
  });

  it('does not count the time spent waiting for an approval', async () => {
    vi.useFakeTimers();
    let approve: (a: ApprovalAnswer) => void = () => {};
    const approvals = approvalsWith(() => new Promise<ApprovalAnswer>((resolve) => (approve = resolve)));
    const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
    const script: Script = async function* (ctx) {
      yield initMsg('s1');
      await sleep(6 * 60_000);
      await ctx.useTool('mcp__gmail__send', { to: 'bo' });
      const stopped = await Promise.race([sleep(6 * 60_000).then(() => false), ctx.interrupted.then(() => true)]);
      yield stopped ? resultMsg({ subtype: 'error_during_execution', errors: ['aborted'] }) : resultMsg();
    };
    const t = await setup({
      scripts: [script],
      manifest: manifest({ limits: { max_minutes: 10 } }),
      approvals,
      gate: () => ({ decision: 'ask', action: 'action:email.send' }),
    });
    const running = t.engine.run(chat());
    await vi.advanceTimersByTimeAsync(6 * 60_000);
    expect(t.approvals.requests).toHaveLength(1);
    // Two hours of waiting for the user.
    await vi.advanceTimersByTimeAsync(120 * 60_000);
    expect(t.calls[0]?.interrupted).toBe(false);
    approve({ kind: 'approved' });
    // 6 minutes before and 4 after the approval reach the 10 minute limit.
    await vi.advanceTimersByTimeAsync(4 * 60_000 + 1);
    const r = await running;
    expect(t.calls[0]?.interrupted).toBe(true);
    expect(r.status).toBe('limit');
  });

  it('lets a run finish when its active time stays under the limit', async () => {
    vi.useFakeTimers();
    let approve: (a: ApprovalAnswer) => void = () => {};
    const approvals = approvalsWith(() => new Promise<ApprovalAnswer>((resolve) => (approve = resolve)));
    const script: Script = async function* (ctx) {
      yield initMsg('s1');
      await ctx.useTool('mcp__gmail__send', { to: 'bo' });
      yield resultMsg();
    };
    const t = await setup({ scripts: [script], manifest: manifest({ limits: { max_minutes: 10 } }), approvals, gate: () => ({ decision: 'ask', action: 'action:email.send' }) });
    const running = t.engine.run(chat());
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    approve({ kind: 'approved' });
    const r = await running;
    expect(r.status).toBe('success');
  });
});

describe('redaction', () => {
  it('replaces stored secret values in the error, the input and the final text', async () => {
    const t = await setup({
      scripts: [failing(`token ${TOKEN} was rejected`), only(initMsg('s1'), textMsg(`Your token is ${TOKEN}`), resultMsg({ result: `Your token is ${TOKEN}` }))],
      secrets: { [TOKEN_ID]: TOKEN },
      config: { retriesAfterFailure: 0 },
    });
    const failed = await t.engine.run(chat(`here is ${TOKEN}`));
    const done = await t.engine.run(chat('again'));
    const [row1, row2] = t.store.listRuns({ missionId: ID }).sort((x, y) => (x.id ?? 0) - (y.id ?? 0));
    expect(JSON.stringify(t.store.listRuns())).not.toContain(TOKEN);
    expect(row1?.input).toBe(`here is [${TOKEN_ID}]`);
    expect(row1?.error).toBe(`The run failed: token [${TOKEN_ID}] was rejected`);
    expect(row2?.finalText).toBe(`Your token is [${TOKEN_ID}]`);
    expect(JSON.stringify([failed, done])).not.toContain(TOKEN);
    expect(done.finalText).toBe(`Your token is [${TOKEN_ID}]`);
  });
});

describe('acting on the result at once (§3.3)', () => {
  /** A run that gives its result, then keeps its process alive until `release`, then fails late. */
  function slowEnd() {
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const script: Script = async function* () {
      yield initMsg('s1');
      yield textMsg('Hi', 'msg_1', 's1');
      yield resultMsg({ result: 'Hi', sessionId: 's1' });
      await gate;
      throw new Error('the process ended with code 1');
    };
    return { script, release: () => release() };
  }

  const ticks = async (n = 20) => {
    for (let i = 0; i < n; i++) await new Promise((r) => setTimeout(r, 0));
  };

  it('finishes the run at the result, ignores a late error, and starts the next run of the mission only after the process ended', async () => {
    const first = slowEnd();
    const t = await setup({ scripts: [first.script, ok('Second', 's1')] });
    const r = await t.engine.run(chat());
    expect(r.status).toBe('success');
    expect(r.finalText).toBe('Hi');
    expect(t.calls).toHaveLength(1);
    let settled = false;
    const allEnded = t.engine.settled().then(() => {
      settled = true;
    });
    const next = t.engine.run(chat('again'));
    await ticks();
    // The second run waits for the first process to end, so the session is complete.
    expect(t.calls).toHaveLength(1);
    expect(settled).toBe(false);
    first.release();
    const r2 = await next;
    expect(r2.status).toBe('success');
    expect(t.calls).toHaveLength(2);
    expect(t.calls[1]?.options.resume).toBe('s1');
    await allEnded;
    expect(settled).toBe(true);
    expect(t.store.listRuns({ missionId: ID }).map((row) => row.status)).toEqual(['success', 'success']);
  });

  it('does not make another mission wait', async () => {
    const first = slowEnd();
    const t = await setup({ scripts: [first.script, ok('Other', 's2')] });
    await t.engine.run(chat());
    const other = manifest({ id: 'm_2vx8qm4rt6pc', name: 'sell-the-flat' });
    for (const d of [paths.memoryDir(other.id), paths.dataDir(other.id), paths.skillsDir(other.id)]) mkdirSync(d, { recursive: true });
    t.registry.current = other;
    const r = await t.engine.run({ ...chat(), missionId: other.id });
    expect(r.status).toBe('success');
    first.release();
    await t.engine.settled();
  });

  it('keeps the timing of the call: ready, first output, result, and the counts of rate_limit_event and api_retry', async () => {
    const script: Script = async function* () {
      yield initMsg('s1');
      yield { type: 'rate_limit_event', rate_limit_info: { status: 'allowed' }, uuid: 'u', session_id: 's1' } as unknown as SDKMessage;
      yield { type: 'system', subtype: 'api_retry', attempt: 1, uuid: 'u2', session_id: 's1' } as unknown as SDKMessage;
      yield textMsg('Hi', 'msg_1', 's1');
      yield resultMsg({ result: 'Hi', sessionId: 's1' });
    };
    const t = await setup({ scripts: [script] });
    const r = await t.engine.run(chat());
    expect(r.timing).toMatchObject({ model: 'claude-opus-5-5', rateLimitEvents: 1, apiRetries: 1 });
    const tm = r.timing!;
    expect(tm.readyAt).toBeGreaterThanOrEqual(tm.startedAt);
    expect(tm.firstOutputAt).toBeGreaterThanOrEqual(tm.readyAt!);
    expect(tm.resultAt).toBeGreaterThanOrEqual(tm.firstOutputAt!);
  });
});

describe('the chat mission (§B.3, §C.3)', () => {
  const chatManifest = () =>
    manifest({ id: SYS_CHAT, name: SYS_CHAT, description: 'First contact', version: 1 });
  const chatRun = (text = 'Hi'): RunRequest => ({ missionId: SYS_CHAT, input: { kind: 'chat', text, surface: 'surface:terminal', data: 'The data.' }, notices: [] });

  it('runs on the triage model, gets its data before the message, and counts its runs per session', async () => {
    const store = createMemoryStore();
    const t = await setup({ scripts: [ok('Hello', 'c1')], manifest: chatManifest(), store, tools: catalogOf([]) });
    await t.engine.run(chatRun());
    await t.engine.run(chatRun());
    expect(t.calls[0]?.options.model).toBe('claude-haiku-5-5');
    expect(t.calls[0]?.options.effort).toBe('low');
    expect(t.calls[0]?.prompt).toMatch(/\n\nThe data\.\n\nChat message from the user \(surface:terminal\):\nHi$/);
    expect(JSON.parse(store.getState(CHAT_SESSION_STATE_KEY)!)).toMatchObject({ sessionId: 'c1', runs: 2 });
    expect(t.calls[1]?.options.resume).toBe('c1');
  });

  it('starts a new session when the last run ended more than 60 minutes ago', async () => {
    const store = createMemoryStore();
    store.setSession(SYS_CHAT, 'c1');
    const old = new Date(Date.now() - CHAT_SESSION_IDLE_MS - 60_000).toISOString();
    store.setState(CHAT_SESSION_STATE_KEY, JSON.stringify({ sessionId: 'c1', runs: 3, lastEndedAt: old }));
    const t = await setup({ scripts: [ok('Hello', 'c2')], manifest: chatManifest(), store });
    await t.engine.run(chatRun());
    expect(t.calls[0]?.options.resume).toBeUndefined();
    expect(store.getSession(SYS_CHAT)).toBe('c2');
    expect(JSON.parse(store.getState(CHAT_SESSION_STATE_KEY)!)).toMatchObject({ sessionId: 'c2', runs: 1 });
  });
});

describe('the answer as it is written (§F.1)', () => {
  it('passes only the text of the assistant message to onText, starts again after a tool call, and changes nothing else', async () => {
    const script: Script = async function* () {
      yield initMsg('s1');
      yield messageStart();
      yield textDelta('Let me ');
      yield streamMsg({ type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'secret plan' } });
      yield textDelta('check.');
      yield streamMsg({ type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: '{"q":' } });
      yield toolUseMsg('mcp__x__look', { q: 1 }, 'msg_1');
      yield messageStart();
      yield textDelta('Done: ');
      // A subagent's text is not the answer.
      yield streamMsg({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'sub' } }, 's1', 'toolu_9');
      yield textDelta('two mails.');
      yield textMsg('Done: two mails.', 'msg_2');
      yield resultMsg({ result: 'Done: two mails.', turns: 2 });
    };
    const t = await setup({ scripts: [script] });
    const seen: [string, number][] = [];
    const r = await t.engine.run({ ...chat(), onText: (text, part) => void seen.push([text, part]) });
    expect(seen).toEqual([
      ['', 1],
      ['Let me ', 1],
      ['Let me check.', 1],
      ['', 2],
      ['Done: ', 2],
      ['Done: two mails.', 2],
    ]);
    expect(t.calls[0]?.options.includePartialMessages).toBe(true);
    expect(r).toMatchObject({ status: 'success', finalText: 'Done: two mails.', steps: 2, toolsCalled: ['mcp__x__look'] });
    const row = t.store.listRuns({ missionId: ID })[0];
    expect(row).toMatchObject({ status: 'success', finalText: 'Done: two mails.', toolsCalled: ['mcp__x__look'] });
  });

  it('asks for partial messages only for a run started by a chat message, and survives an onText that throws', async () => {
    const t = await setup({ scripts: [ok('Hi'), async function* () {
      yield initMsg('s1');
      yield messageStart();
      yield textDelta('Hi');
      yield textMsg('Hi');
      yield resultMsg({ result: 'Hi' });
    }] });
    await t.engine.run({ missionId: ID, input: { kind: 'events', events: [{ triggerId: 'trigger:cron', key: 'k', summary: 's', time: 't', data: {} }] }, notices: [] });
    expect(t.calls[0]?.options.includePartialMessages).toBeUndefined();
    const r = await t.engine.run({ ...chat(), onText: () => { throw new Error('boom'); } });
    expect(r).toMatchObject({ status: 'success', finalText: 'Hi' });
  });
});

describe('the process kept ready for the chat mission (§3.3)', () => {
  const chatManifest = () => manifest({ id: SYS_CHAT, name: SYS_CHAT, description: 'First contact', version: 1 });
  const chatRun = (text = 'Hi'): RunRequest => ({ missionId: SYS_CHAT, input: { kind: 'chat', text, surface: 'surface:terminal', data: 'The data.' }, notices: [] });
  const ticks = async (n = 30) => {
    for (let i = 0; i < n; i++) await new Promise((r) => setTimeout(r, 0));
  };
  const withTool: Script = async function* (ctx) {
    yield initMsg('c1');
    await ctx.useTool('Read', { file_path: '/x' });
    yield textMsg('Hello', 'msg_1', 'c1');
    yield resultMsg({ result: 'Hello', sessionId: 'c1' });
  };

  it('starts after a run of the chat mission, and the next run uses it with its own gate and the same session', async () => {
    const t = await setup({ scripts: [ok('Hello', 'c1'), withTool], manifest: chatManifest(), ready: {} });
    const r1 = await t.engine.run(chatRun());
    expect(r1.timing?.readyProcess).toBe(false);
    await ticks();
    expect(t.starts).toHaveLength(1);
    expect(t.starts[0]?.options).toMatchObject({ resume: 'c1', model: 'claude-haiku-5-5', effort: 'low', includePartialMessages: true });
    const r2 = await t.engine.run(chatRun('again'));
    expect(r2).toMatchObject({ status: 'success', finalText: 'Hello' });
    expect(r2.timing?.readyProcess).toBe(true);
    expect(t.starts[0]?.used).toBe(true);
    // The second call ran in the process kept ready, with the prompt of the run.
    expect(t.calls).toHaveLength(2);
    expect(t.calls[1]?.options).toBe(t.starts[0]?.options);
    expect(t.calls[1]?.prompt).toMatch(/Chat message from the user \(surface:terminal\):\nagain$/);
    // The hook of the process called the gate of the run.
    expect(t.gateCalls.map((c) => c.toolName)).toEqual(['Read']);
    expect(t.store.listRuns({ missionId: SYS_CHAT }).map((row) => row.status)).toEqual(['success', 'success']);
    // A new process is kept ready for the run after.
    await ticks();
    expect(t.starts).toHaveLength(2);
    t.engine.closeReady?.('the test ends', true);
    expect(t.starts[1]?.closed).toBe(true);
    await t.engine.settled();
  });

  it('starts only after the process of the previous run has ended', async () => {
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => (release = r));
    const slow: Script = async function* () {
      yield initMsg('c1');
      yield textMsg('Hi', 'msg_1', 'c1');
      yield resultMsg({ result: 'Hi', sessionId: 'c1' });
      await gate;
    };
    const t = await setup({ scripts: [slow], manifest: chatManifest(), ready: {} });
    await t.engine.run(chatRun());
    await ticks();
    expect(t.starts).toHaveLength(0);
    release();
    await ticks();
    expect(t.starts).toHaveLength(1);
    t.engine.closeReady?.('the test ends', true);
  });

  it('is closed and not used when it no longer fits: another model, or a renewed session', async () => {
    const t = await setup({ scripts: [ok('Hello', 'c1'), ok('Hello', 'c1'), ok('Hello', 'c2')], manifest: chatManifest(), ready: {} });
    await t.engine.run(chatRun());
    await ticks();
    t.loaded.config.triageModel = 'claude-haiku-6';
    const r2 = await t.engine.run(chatRun());
    expect(r2.status).toBe('success');
    expect(r2.timing?.readyProcess).toBe(false);
    expect(t.starts[0]).toMatchObject({ used: false, closed: true });
    expect(t.calls[1]?.options).not.toBe(t.starts[0]?.options);
    expect(t.logs).toContain('The process kept ready for the chat mission was not used, because the model or the effort changed.');
    await ticks();
    expect(t.starts).toHaveLength(2);
    // The chat session is renewed after 60 minutes without a run.
    const old = new Date(Date.now() - CHAT_SESSION_IDLE_MS - 60_000).toISOString();
    t.store.setState(CHAT_SESSION_STATE_KEY, JSON.stringify({ sessionId: 'c1', runs: 3, lastEndedAt: old }));
    const r3 = await t.engine.run(chatRun());
    expect(r3.status).toBe('success');
    expect(t.calls[2]?.options.resume).toBeUndefined();
    expect(t.starts[1]).toMatchObject({ used: false, closed: true });
    expect(t.logs).toContain('The process kept ready for the chat mission was not used, because the session changed.');
    t.engine.closeReady?.('the test ends', true);
  });

  it('starts without the session when the next run starts a new one', async () => {
    const store = createMemoryStore();
    store.setSession(SYS_CHAT, 'c1');
    store.setState(CHAT_SESSION_STATE_KEY, JSON.stringify({ sessionId: 'c1', runs: 40, lastEndedAt: new Date().toISOString() }));
    const t = await setup({ scripts: [ok('Hello', 'c2')], manifest: chatManifest(), ready: {}, store });
    t.engine.prepareReady?.();
    await ticks();
    expect(t.starts[0]?.options.resume).toBeUndefined();
    const r = await t.engine.run(chatRun());
    expect(r.timing?.readyProcess).toBe(true);
    expect(store.getSession(SYS_CHAT)).toBe('c2');
    t.engine.closeReady?.('the test ends', true);
  });

  it('falls back to a new process when the start fails or the process cannot take the prompt, with no error for the user', async () => {
    for (const behaviour of [{ fail: true }, { failQuery: true }]) {
      const t = await setup({ scripts: [ok('Hello', 'c1')], manifest: chatManifest(), ready: behaviour });
      t.engine.prepareReady?.();
      await ticks();
      const r = await t.engine.run(chatRun());
      expect(r).toMatchObject({ status: 'success', finalText: 'Hello', retried: false });
      expect(r.timing?.readyProcess).toBe(false);
      expect(t.calls).toHaveLength(1);
      expect(t.logs.join('\n')).toMatch(behaviour.fail ? /did not start: the process could not start/ : /could not take the run, so a new process starts: the process is gone/);
      t.engine.closeReady?.('the test ends', true);
    }
  });

  it('waits for a process that is still starting', async () => {
    const t = await setup({ scripts: [ok('Hello', 'c1')], manifest: chatManifest(), ready: { delayMs: 30 } });
    t.engine.prepareReady?.();
    const r = await t.engine.run(chatRun());
    expect(r.timing?.readyProcess).toBe(true);
    t.engine.closeReady?.('the test ends', true);
  });

  it('is kept only when the harness and the configuration allow it, and never after the final close', async () => {
    let allowed = false;
    const t = await setup({ scripts: [ok('Hello', 'c1')], manifest: chatManifest(), ready: {}, mayKeepReady: () => allowed });
    t.engine.prepareReady?.();
    await t.engine.run(chatRun());
    await ticks();
    expect(t.starts).toHaveLength(0);
    allowed = true;
    t.loaded.config.keepChatProcessReady = false;
    t.engine.prepareReady?.();
    await ticks();
    expect(t.starts).toHaveLength(0);
    t.loaded.config.keepChatProcessReady = true;
    t.engine.prepareReady?.();
    await ticks();
    expect(t.starts).toHaveLength(1);
    // The pause closes it.
    t.engine.closeReady?.('the agent is paused');
    expect(t.starts[0]?.closed).toBe(true);
    expect(t.logs).toContain('The process kept ready for the chat mission was closed: the agent is paused.');
    t.engine.closeReady?.('the harness is stopping', true);
    t.engine.prepareReady?.();
    await t.engine.run(chatRun());
    await ticks();
    expect(t.starts).toHaveLength(1);
    await t.engine.settled();
  });

  it('is never kept for another mission, and never with a fake query and no fake startup', async () => {
    const t = await setup({ scripts: [ok('Hello', 's1')], ready: {} });
    await t.engine.run(chat());
    await ticks();
    expect(t.starts).toHaveLength(0);
    const plain = await setup({ scripts: [ok('Hello', 'c1')], manifest: chatManifest() });
    plain.engine.prepareReady?.();
    await plain.engine.run(chatRun());
    await ticks();
    expect(plain.logs.filter((l) => l.includes('kept ready'))).toEqual([]);
  });
});

describe('a run with an MCP server that the user connected (§A.5)', () => {
  const KEY_ID = 'credential:mcp_notes.notes_key';
  const KEY = 'notes-key-value-0123456789';
  function notes(over: Partial<McpConnection> = {}): McpConnection {
    return {
      mcp_format: MCP_FORMAT,
      name: 'notes',
      enabled: true,
      transport: 'command',
      command: '/usr/local/bin/notes-server',
      args: [],
      env: ['NOTES_KEY'],
      tools: [{ name: 'read_note', description: 'Reads.', inputSchema: null, readOnlyHint: true, effect: 'read' }],
      toolsReadAt: '2026-11-28T10:00:00.000Z',
      readError: null,
      readTriedAt: null,
      createdAt: '2026-11-28T10:00:00.000Z',
      changedAt: '2026-11-28T10:00:00.000Z',
      ...over,
    };
  }
  const mission = manifest({ tools: ['tool:mcp_notes'] });

  it('gives the server with setMcpServers before the prompt, never in the options of the command line', async () => {
    const t = await setup({ scripts: [ok()], manifest: mission, tools: catalogOf([mcpToolDefinition(notes(), { home: () => '/Users/sam' })]), secrets: { [KEY_ID]: KEY } });
    const result = await t.engine.run(chat());
    expect(result.status).toBe('success');
    const call = t.calls[0]!;
    expect(call.options.mcpServers?.mcp_notes).toBeUndefined();
    expect(JSON.stringify(call.options)).not.toContain(KEY);
    expect(call.mcpSets).toHaveLength(1);
    const set = call.mcpSets[0] as Record<string, { env: Record<string, string>; args: string[] }>;
    expect(set.mcp_notes?.env).toEqual({ NOTES_KEY: KEY });
    expect(set.mcp_notes?.args.join(' ')).not.toContain(KEY);
    // The servers inside the harness are named again, so the SDK keeps them.
    for (const name of Object.keys(call.options.mcpServers ?? {})) expect(set[name]).toBeDefined();
    expect(call.options.allowedTools ?? []).not.toContain('mcp__mcp_notes__read_note');
    expect(t.serverResults).toEqual([{ missionId: ID, results: [{ server: 'mcp_notes' }] }]);
  });

  it('runs on with a notice when the server does not start, and reports the error', async () => {
    const t = await setup({
      scripts: [ok()],
      manifest: mission,
      tools: catalogOf([mcpToolDefinition(notes(), { home: () => '/Users/sam' })]),
      secrets: { [KEY_ID]: KEY },
      mcp: { errors: { mcp_notes: `spawn failed with ${KEY}` } },
    });
    const result = await t.engine.run(chat('Read my notes'));
    expect(result.status).toBe('success');
    expect(t.calls[0]!.prompt).toContain('The MCP server mcp_notes could not be started for this run');
    expect(t.calls[0]!.prompt).toContain('Read my notes');
    // The error is redacted before it reaches the prompt or the harness.
    expect(t.calls[0]!.prompt).not.toContain(KEY);
    expect(JSON.stringify(t.serverResults)).not.toContain(KEY);
    expect(t.serverResults[0]?.results[0]?.error).toContain('spawn failed');
  });

  it('does not start a run when a credential of the server has no value', async () => {
    const t = await setup({ scripts: [ok()], manifest: mission, tools: catalogOf([mcpToolDefinition(notes(), { home: () => '/Users/sam' })]) });
    const result = await t.engine.run(chat());
    expect(result.status).toBe('failed');
    expect(result.error).toContain(KEY_ID);
    expect(t.calls).toHaveLength(0);
  });

  it('does not start a run of a mission whose server is disabled', async () => {
    const t = await setup({ scripts: [ok()], manifest: mission, tools: catalogOf([mcpToolDefinition(notes({ enabled: false }), { home: () => '/Users/sam' })]), secrets: { [KEY_ID]: KEY } });
    const result = await t.engine.run(chat());
    expect(result.status).toBe('failed');
    expect(result.error).toContain('The MCP server notes is disabled');
    expect(t.calls).toHaveLength(0);
  });
});

describe('the access of a run in progress (§D.3)', () => {
  const gmail: ToolDefinition = {
    id: 'tool:gmail',
    operations: [
      { sdkToolName: 'mcp__gmail__search', action: 'action:email.search', effect: 'read' },
      { sdkToolName: 'mcp__gmail__send', action: 'action:email.send', effect: 'change' },
    ],
    credentials: [],
    provide: () => ({}),
  };
  const open = (): Manifest =>
    manifest({
      format: 2,
      tools: ['tool:gmail'],
      gates: [
        { use: 'gate:allow', for: 'action:email.search' },
        { use: 'gate:require_approval', for: 'action:email.send' },
      ],
    });

  it('refuses the next call of an operation that the user switched off during the run', async () => {
    const tools = catalogOf([gmail]);
    const real = createGate({ paths, config: () => defaultConfig('Ada'), catalog: tools });
    const outcomes: unknown[] = [];
    let registry: ReturnType<typeof registryOf> | undefined;
    const script: Script = async function* (ctx) {
      yield initMsg('s1');
      outcomes.push((await ctx.useTool('mcp__gmail__search', { q: 'a' })).hook);
      // The user switches the search off in the Settings page. The registry has the new manifest.
      (registry as ReturnType<typeof registryOf>).current = manifest({ format: 2, tools: ['tool:gmail'], gates: [{ use: 'gate:require_approval', for: 'action:email.send' }] });
      const second = await ctx.useTool('mcp__gmail__search', { q: 'b' });
      outcomes.push(second.hook, second.hookReason);
      // The user removes the tool. Every operation is off.
      (registry as ReturnType<typeof registryOf>).current = manifest({ format: 2, tools: [], gates: [] });
      outcomes.push((await ctx.useTool('mcp__gmail__send', { to: 'bo' })).hook);
      yield resultMsg();
    };
    const t = await setup({ scripts: [script], gate: (call, m) => real.check(call, m), tools, manifest: open() });
    registry = t.registry;
    await t.engine.run(chat());
    expect(outcomes).toEqual(['allow', 'deny', 'The action action:email.search is refused: this mission has no access to it. The user can switch it on in the Settings page.', 'deny']);
    expect(t.approvals.requests).toHaveLength(0);
  });

  it('does not run an approved action that the user switched off while it waited', async () => {
    const tools = catalogOf([gmail]);
    const real = createGate({ paths, config: () => defaultConfig('Ada'), catalog: tools });
    let registry: ReturnType<typeof registryOf> | undefined;
    const approvals = approvalsWith(() => {
      // The user switches the send off, then approves the request that was already waiting.
      (registry as ReturnType<typeof registryOf>).current = manifest({ format: 2, tools: ['tool:gmail'], gates: [{ use: 'gate:allow', for: 'action:email.search' }] });
      return { kind: 'approved' };
    });
    let outcome: Awaited<ReturnType<ScriptContext['useTool']>> | undefined;
    const script: Script = async function* (ctx) {
      yield initMsg('s1');
      outcome = await ctx.useTool('mcp__gmail__send', { to: 'bo' });
      yield resultMsg();
    };
    const t = await setup({ scripts: [script], gate: (call, m) => real.check(call, m), tools, manifest: open(), approvals });
    registry = t.registry;
    await t.engine.run(chat());
    expect(t.approvals.requests).toHaveLength(1);
    expect(outcome?.hook).toBe('ask');
    expect(outcome?.ran).toBe(false);
    expect(outcome?.permission).toMatchObject({ behavior: 'deny', message: expect.stringMatching(/no access to it/) });
  });

  it('leaves the operations that are off out of the tools the model sees', async () => {
    const tools = catalogOf([gmail]);
    const t = await setup({
      scripts: [ok()],
      tools,
      manifest: manifest({ format: 2, tools: ['tool:gmail'], gates: [{ use: 'gate:allow', for: 'action:email.search' }] }),
    });
    await t.engine.run(chat());
    expect(t.calls[0]?.options.disallowedTools).toEqual(['Task', 'Agent', 'PowerShell', 'mcp__gmail__send']);
  });
});

describe('the library skills of a run (§A.3)', () => {
  function librarySkill(name: string): void {
    mkdirSync(paths.librarySkillDir(name), { recursive: true });
    writeFileSync(join(paths.librarySkillDir(name), 'SKILL.md'), `---\nname: ${name}\ndescription: Does ${name}.\n---\nSteps.\n`);
  }

  it('gives the run one more plugin with exactly the skills that the manifest lists, and a folder it may read', async () => {
    librarySkill('tidy');
    librarySkill('plan');
    const t = await setup({ scripts: [ok()], manifest: manifest({ skills: ['tidy'] }) });
    await t.engine.run(chat());
    const plugin = join(realpathSync(paths.root), 'state', 'run-skills', ID, 'library');
    const options = t.calls[0]?.options;
    expect(options?.plugins).toEqual([
      { type: 'local', path: join(realpathSync(paths.root), 'missions', ID), skipMcpDiscovery: true },
      { type: 'local', path: plugin, skipMcpDiscovery: true },
    ]);
    expect(options?.additionalDirectories).toContain(plugin);
    expect(readdirSync(join(plugin, 'skills'))).toEqual(['tidy']);
  });

  it('gives no plugin of library skills to a mission that lists none, and logs a listed skill that is missing once', async () => {
    const t = await setup({ scripts: [ok(), ok()], manifest: manifest({ skills: ['gone'] }) });
    await t.engine.run(chat());
    await t.engine.run(chat());
    expect(t.calls[0]?.options.plugins).toHaveLength(1);
    expect(t.logs.filter((l) => l.includes('lists skills that the library does not have: gone'))).toHaveLength(1);
  });

  it('refuses the next use of a library skill that the user switched off during the run', async () => {
    librarySkill('tidy');
    const real = createGate({ paths, config: () => defaultConfig('Ada'), catalog: catalogOf([]) });
    const outcomes: unknown[] = [];
    let registry: ReturnType<typeof registryOf> | undefined;
    const script: Script = async function* (ctx) {
      yield initMsg('s1');
      outcomes.push((await ctx.useTool('Skill', { skill: 'library:tidy' })).hook);
      // The user switches the skill off in the Settings page. The registry has the new manifest.
      (registry as ReturnType<typeof registryOf>).current = manifest({ skills: undefined });
      const second = await ctx.useTool('Skill', { skill: 'library:tidy' });
      outcomes.push(second.hook, second.hookReason);
      yield resultMsg();
    };
    const t = await setup({ scripts: [script], gate: (call, m) => real.check(call, m), manifest: manifest({ skills: ['tidy'] }) });
    registry = t.registry;
    await t.engine.run(chat());
    expect(outcomes).toEqual(['allow', 'deny', expect.stringContaining('no access to the skill tidy of the library. The user can switch it on in the Settings page.')]);
  });

  it('does not use the process kept ready when a library skill of the mission changed', async () => {
    librarySkill('tidy');
    const chatManifest = () => manifest({ id: SYS_CHAT, name: SYS_CHAT, description: 'First contact', version: 1, skills: ['tidy'] });
    const chatRun = (): RunRequest => ({ missionId: SYS_CHAT, input: { kind: 'chat', text: 'Hi', surface: 'surface:terminal' }, notices: [] });
    const t = await setup({ scripts: [ok('Hello', 'c1'), ok('Hello', 'c1'), ok('Hello', 'c1')], manifest: chatManifest(), ready: {} });
    await t.engine.run(chatRun());
    for (let i = 0; i < 30; i++) await new Promise((r) => setTimeout(r, 0));
    expect(t.starts).toHaveLength(1);
    writeFileSync(join(paths.librarySkillDir('tidy'), 'SKILL.md'), '---\nname: tidy\ndescription: Changed.\n---\nNew.\n');
    const r2 = await t.engine.run(chatRun());
    expect(r2.timing?.readyProcess).toBe(false);
    expect(t.logs).toContain('The process kept ready for the chat mission was not used, because the tools changed.');
    t.engine.closeReady?.('the test ends', true);
    await t.engine.settled();
  });
});
