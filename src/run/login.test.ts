import type { AccountInfo } from '@anthropic-ai/claude-agent-sdk';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { defaultConfig, DEFAULT_CORE_TEXT } from '../config/index.js';
import { pathsFor, type Paths } from '../paths.js';
import { MODEL_API_KEY } from '../secrets/index.js';
import type { AgentConfig, CallTiming, LoadedConfig } from '../types.js';
import { checkModelLogin, createModelCaller, ModelCallError, type ModelLoginDeps } from './login.js';
import { errorAssistantMsg, fakeQuery, initMsg, resultMsg, textMsg, type Script } from './test-helpers.js';
import { terminalClaudeCommand } from './sign-in.js';

let tmp: string;
let paths: Paths;

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), 'run-login-'));
  paths = pathsFor(tmp);
});
afterEach(() => rmSync(tmp, { recursive: true, force: true }));

function deps(login: AgentConfig['modelLogin'], key: string | undefined, scripts: Script[], account: AccountInfo = {}) {
  const fake = fakeQuery(scripts, account);
  const loaded: LoadedConfig = { config: { ...defaultConfig('Ada'), modelLogin: login }, coreText: DEFAULT_CORE_TEXT, noteParagraph: '' };
  const d: ModelLoginDeps = {
    paths,
    config: () => loaded,
    secrets: { get: (id) => (id === MODEL_API_KEY ? key : undefined) },
    queryFn: fake.queryFn,
    hostEnv: { PATH: '/usr/bin', HOME: '/h', USER: 'u' },
  };
  return { d, calls: fake.calls };
}

const nothing: Script = async function* () {};

describe('checkModelLogin', () => {
  it('is ready with a Claude plan sign-in', async () => {
    const { d, calls } = deps('subscription', undefined, [nothing], { subscriptionType: 'pro', apiProvider: 'firstParty' });
    expect(await checkModelLogin(d)).toEqual({ ok: true });
    expect(calls[0]?.options.env).toEqual({ PATH: '/usr/bin', HOME: '/h', USER: 'u', CLAUDE_CONFIG_DIR: paths.sdkConfigDir });
    expect(calls[0]?.options.tools).toEqual([]);
    expect(calls[0]?.closed).toBe(true);
  });

  it('says "Not logged in" with the sign-in command when there is no sign-in', async () => {
    const { d } = deps('subscription', undefined, [nothing], { tokenSource: 'none', apiProvider: 'firstParty' });
    const r = await checkModelLogin(d);
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.reason).toMatch(/^Not logged in: /);
      expect(r.reason).toContain(`CLAUDE_CONFIG_DIR="${paths.sdkConfigDir}" ${terminalClaudeCommand()} auth login`);
    }
  });

  it('gives the plain command when the configuration folder is left out', async () => {
    const { d } = deps('subscription', undefined, [nothing], { tokenSource: 'none' });
    d.sdkConfigDir = null;
    const r = await checkModelLogin(d);
    expect(r.ok ? '' : r.reason).toContain(`Sign in to Claude Code with: ${terminalClaudeCommand()} auth login`);
  });

  it('does not start Claude Code when the model key has no value', async () => {
    const { d, calls } = deps('api_key', undefined, [nothing]);
    const r = await checkModelLogin(d);
    expect(r.ok ? '' : r.reason).toContain('Not logged in: the model key credential:model.api_key has no value.');
    expect(calls).toHaveLength(0);
  });

  it('is ready when Claude Code sees the key', async () => {
    const { d, calls } = deps('api_key', 'sk-ant-0123456789', [nothing], { apiKeySource: 'ANTHROPIC_API_KEY', tokenSource: 'none' });
    expect(await checkModelLogin(d)).toEqual({ ok: true });
    expect(calls[0]?.options.env?.ANTHROPIC_API_KEY).toBe('sk-ant-0123456789');
  });
});

describe('createModelCaller', () => {
  it('makes one call with no tools, one step and no saved session, and returns the text', async () => {
    const { d, calls } = deps('subscription', undefined, [async function* () {
      yield initMsg('s');
      yield resultMsg({ result: '{"mission":"sys-general","confidence":0.9}' });
    }]);
    const call = createModelCaller(d);
    const text = await call('Which mission?', { model: 'claude-haiku-5-5', effort: 'low', system: 'You classify.' });
    expect(text).toBe('{"mission":"sys-general","confidence":0.9}');
    const o = calls[0]!.options;
    expect(calls[0]?.prompt).toBe('Which mission?');
    expect(o).toMatchObject({ tools: [], maxTurns: 1, persistSession: false, model: 'claude-haiku-5-5', effort: 'low', systemPrompt: 'You classify.', settingSources: [] });
    expect(o.env).toEqual({ PATH: '/usr/bin', HOME: '/h', USER: 'u', CLAUDE_CONFIG_DIR: paths.sdkConfigDir });
  });

  it('reports the tokens and the cost of the call, so the harness can count it (§5.4)', async () => {
    const { d } = deps('subscription', undefined, [async function* () {
      yield initMsg('s');
      yield resultMsg({ result: 'ok', cost: 0.0125, inputTokens: 40, outputTokens: 5 });
    }]);
    const seen: unknown[] = [];
    await createModelCaller(d)('x', { model: 'm', effort: 'low', onUsage: (u) => void seen.push(u) });
    expect(seen).toEqual([expect.objectContaining({ inputTokens: 40, outputTokens: 5, costUsd: 0.0125 })]);
  });

  it('throws a "Not logged in" error that says so', async () => {
    const { d } = deps('subscription', undefined, [async function* () {
      yield initMsg('s');
      yield errorAssistantMsg('authentication_failed', 'Not logged in · Please run /login');
      yield resultMsg({ isError: true, result: 'Not logged in · Please run /login' });
      throw new Error('Claude Code returned an error result: Not logged in · Please run /login');
    }]);
    const err = await createModelCaller(d)('x', { model: 'm', effort: 'low' }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ModelCallError);
    expect((err as ModelCallError).notLoggedIn).toBe(true);
    expect((err as ModelCallError).message).toMatch(/^Not logged in: /);
  });

  it('returns at the result while the process still ends, and keeps a late error out', async () => {
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => {
      release = r;
    });
    let ended = false;
    const { d } = deps('subscription', undefined, [async function* () {
      yield initMsg('s');
      yield textMsg('{"mission":"agent","confidence":0.9}');
      yield resultMsg({ result: '{"mission":"agent","confidence":0.9}' });
      await gate;
      ended = true;
      throw new Error('the process ended with code 1');
    }]);
    const timings: CallTiming[] = [];
    const text = await createModelCaller(d)('x', { model: 'claude-haiku-5-5', effort: 'low', onTiming: (t) => timings.push(t) });
    expect(text).toBe('{"mission":"agent","confidence":0.9}');
    expect(ended).toBe(false);
    expect(timings).toHaveLength(1);
    expect(timings[0]).toMatchObject({ model: 'claude-haiku-5-5', rateLimitEvents: 0, apiRetries: 0 });
    expect(timings[0]!.resultAt).toBeGreaterThanOrEqual(timings[0]!.readyAt!);
    release();
    await new Promise((r) => setTimeout(r, 10));
    expect(ended).toBe(true);
  });

  it('throws on another failure', async () => {
    const { d } = deps('subscription', undefined, [async function* () {
      yield resultMsg({ subtype: 'error_during_execution', errors: ['overloaded'] });
    }]);
    const err = await createModelCaller(d)('x', { model: 'm', effort: 'low' }).catch((e: unknown) => e);
    expect((err as ModelCallError).notLoggedIn).toBe(false);
    expect((err as ModelCallError).message).toBe('The model call failed: overloaded.');
  });
});
