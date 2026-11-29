import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { McpSdkServerConfigWithInstance } from '@anthropic-ai/claude-agent-sdk';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { pathsFor, type Paths } from '../../paths.js';
import { checkDeclaration, parseDeclaration } from './format.js';
import { catalogWithOwnTools, declaredOwnTools, loadOwnTools, ownToolProblem } from './index.js';
import { callMcpTool, copyExampleTool, declaration, EXAMPLE_TOOL_DIR, writeTool } from './test-helpers.js';

let root: string;
let paths: Paths;
const redact = (t: string) => t.replaceAll('secret-value-123', '[credential:word_count.key]');

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'mission-agent-own-tools-'));
  paths = pathsFor(root);
  mkdirSync(paths.toolsDir, { recursive: true });
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const load = (takenIds: string[] = ['tool:web_search'], importTimeoutMs?: number) =>
  loadOwnTools({ paths, takenIds, redact, ...(importTimeoutMs !== undefined ? { importTimeoutMs } : {}) });

describe('the declaration of an own tool (chapter 7.6)', () => {
  it('reads the example of the repository', () => {
    const r = parseDeclaration(readFileSync(join(EXAMPLE_TOOL_DIR, 'tool.json'), 'utf8'));
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.declaration.id).toBe('tool:word_count');
    expect(r.declaration.operations.map((o) => [o.name, o.action, o.effect])).toEqual([
      ['count_words', 'action:text.count', 'read'],
      ['save_count', 'action:text.save_count', 'change'],
    ]);
    expect(r.declaration.credentials).toEqual(['credential:word_count.key']);
  });

  it('refuses an unknown format first, and names the format that this program reads', () => {
    const r = checkDeclaration({ ...declaration('x'), tool_format: 2 });
    expect(r).toEqual({ ok: false, problems: [expect.stringContaining('reads tool format 1 only')] });
    expect(checkDeclaration({ id: 'tool:x' })).toEqual({ ok: false, problems: [expect.stringContaining('has no tool_format')] });
  });

  it('lists every problem of a bad declaration', () => {
    const r = checkDeclaration({
      tool_format: 1,
      id: 'Tool:X',
      start: { module: '../escape.mjs' },
      operations: [
        { name: 'Bad Name', action: 'send', effect: 'write', description: '' },
        { name: 'ok', action: 'action:a.b', effect: 'read', description: 'd', input: { n: { type: 'date' } }, extra: 1 },
      ],
      credentials: ['credential:model.api_key', 'nope'],
      surprise: true,
    });
    expect(r.ok).toBe(false);
    if (r.ok) return;
    const all = r.problems.join('\n');
    for (const part of ['"surprise" is not a field', 'id must look like', 'start.module', 'operations[0].name', 'operations[0].action', 'operations[0].effect', 'operations[0].description', 'operations[1]: "extra"', 'operations[1].input.n.type', 'belongs to the harness itself', 'credentials[1]']) {
      expect(all).toContain(part);
    }
  });

  it('refuses an enum on a parameter that is not a text, and a name used twice', () => {
    const op = { name: 'a', action: 'action:a.b', effect: 'read', description: 'd' };
    const r = checkDeclaration({ ...declaration('x'), operations: [{ ...op, input: { n: { type: 'number', enum: ['1'] } } }, op] });
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.problems.join('\n')).toContain('enum is allowed only');
    expect(r.problems.join('\n')).toContain('is used twice');
  });
});

describe('loading own tools (chapter 7.6)', () => {
  it('loads nothing and reports nothing when there is no tools/ folder, as on an agent of 0.2.4', async () => {
    rmSync(paths.toolsDir, { recursive: true });
    expect(await load()).toEqual({ loaded: [], broken: [] });
  });

  it('loads the example, with the same parts as a tool that comes with the harness', async () => {
    copyExampleTool(paths.toolsDir);
    const r = await load();
    expect(r.broken).toEqual([]);
    expect(r.loaded).toHaveLength(1);
    const def = r.loaded[0]!.definition;
    expect(def.id).toBe('tool:word_count');
    expect(def.credentials).toEqual(['credential:word_count.key']);
    expect(def.operations).toEqual([
      { sdkToolName: 'mcp__tool_word_count__count_words', action: 'action:text.count', effect: 'read' },
      { sdkToolName: 'mcp__tool_word_count__save_count', action: 'action:text.save_count', effect: 'change' },
    ]);
    const { catalog } = catalogWithOwnTools([], r);
    expect(catalog.findOperation('mcp__tool_word_count__save_count')?.operation.effect).toBe('change');
  });

  it('runs both operations through a real MCP call, with the mission data folder and the credential', async () => {
    copyExampleTool(paths.toolsDir);
    const def = (await load()).loaded[0]!.definition;
    const prov = def.provide({ missionId: 'm_aaaaaaaaaaaa', root, credentials: { 'credential:word_count.key': 'secret-value-123' }, host: {} as never });
    const server = prov.mcpServers?.tool_word_count as McpSdkServerConfigWithInstance;
    expect(await callMcpTool(server, 'count_words', { text: 'one two  three' })).toEqual({ text: 'The text has 3 words.', isError: false });
    const saved = await callMcpTool(def.provide({ missionId: 'm_aaaaaaaaaaaa', root, credentials: { 'credential:word_count.key': 'secret-value-123' }, host: {} as never }).mcpServers?.tool_word_count as McpSdkServerConfigWithInstance, 'save_count', { count: 3, label: 'test' });
    expect(saved.isError).toBe(false);
    const csv = readFileSync(join(paths.dataDir('m_aaaaaaaaaaaa'), 'word-counts.csv'), 'utf8');
    expect(csv).toMatch(/^\d{4}-\d\d-\d\d,3,test,[0-9a-f]{16}\n$/);
    expect(csv).not.toContain('secret-value-123');
    // The server checks the input against the declaration.
    const wrong = await callMcpTool(def.provide({ missionId: 'm_aaaaaaaaaaaa', root, credentials: {}, host: {} as never }).mcpServers?.tool_word_count as McpSdkServerConfigWithInstance, 'save_count', { count: 'three' });
    expect(wrong.isError).toBe(true);
  });

  it('turns a thrown error and a bad return into an error result, and removes a credential value from it', async () => {
    writeTool(paths.toolsDir, 'leaky', {
      'tool.json': { ...declaration('leaky'), operations: [
        { name: 'boom', action: 'action:leaky.boom', effect: 'read', description: 'd' },
        { name: 'odd', action: 'action:leaky.odd', effect: 'read', description: 'd' },
      ] },
      'index.mjs': 'export async function boom(i, c) { throw new Error("failed with " + c.credentials["credential:leaky.key"]); }\nexport async function odd() { return 42; }\n',
    });
    const def = (await load()).loaded[0]!.definition;
    const server = () => def.provide({ missionId: 'm_aaaaaaaaaaaa', root, credentials: { 'credential:leaky.key': 'secret-value-123' }, host: {} as never }).mcpServers?.tool_leaky as McpSdkServerConfigWithInstance;
    const boom = await callMcpTool(server(), 'boom', {});
    expect(boom).toEqual({ text: 'The tool failed: failed with [credential:word_count.key]', isError: true });
    expect((await callMcpTool(server(), 'odd', {})).text).toContain('neither a text nor an object');
  });

  it('refuses a bad declaration and an unknown format, and loads the other tools', async () => {
    writeTool(paths.toolsDir, 'bad', { 'tool.json': '{ not json', 'index.mjs': '' });
    writeTool(paths.toolsDir, 'future', { 'tool.json': { ...declaration('future'), tool_format: 9 }, 'index.mjs': 'export async function echo(i) { return i.text; }' });
    copyExampleTool(paths.toolsDir);
    const r = await load();
    expect(r.loaded.map((t) => t.id)).toEqual(['tool:word_count']);
    expect(r.broken.map((b) => [b.name, b.reason.slice(0, 40)])).toEqual([
      ['bad', 'tool.json is not valid JSON: Expected pr'],
      ['future', 'tool.json has tool_format 9. This progra'],
    ]);
    expect(r.broken[1]!.id).toBe('tool:future');
  });

  it('refuses an id that a tool of the harness has, an id that is not the folder name, and a missing tool.json', async () => {
    writeTool(paths.toolsDir, 'web_search', { 'tool.json': declaration('web_search'), 'index.mjs': 'export async function echo() { return "x"; }' });
    writeTool(paths.toolsDir, 'other', { 'tool.json': declaration('word_count'), 'index.mjs': 'export async function echo() { return "x"; }' });
    writeTool(paths.toolsDir, 'empty', { 'index.mjs': '' });
    writeTool(paths.toolsDir, 'Bad-Name', { 'tool.json': declaration('x') });
    const r = await load();
    expect(r.loaded).toEqual([]);
    const reasons = Object.fromEntries(r.broken.map((b) => [b.name, b.reason]));
    expect(reasons.web_search).toBe('Another tool already has the id tool:web_search.');
    expect(reasons.other).toContain('does not match the folder name other');
    expect(reasons.empty).toBe('The folder has no tool.json.');
    expect(reasons['Bad-Name']).toContain('is not the name of a tool');
  });

  it('refuses a module that cannot be imported, one that throws while it loads, and one that lacks a function', async () => {
    const decl = (n: string) => ({ 'tool.json': declaration(n) });
    writeTool(paths.toolsDir, 'syntax', { ...decl('syntax'), 'index.mjs': 'export async function echo( {' });
    writeTool(paths.toolsDir, 'throws', { ...decl('throws'), 'index.mjs': 'throw new Error("broken at load with secret-value-123");' });
    writeTool(paths.toolsDir, 'missing', { ...decl('missing'), 'index.mjs': 'export const other = 1;' });
    writeTool(paths.toolsDir, 'importer', { ...decl('importer'), 'index.mjs': 'import "./not-there.mjs"; export async function echo() { return ""; }' });
    writeTool(paths.toolsDir, 'nomodule', { 'tool.json': declaration('nomodule') });
    const r = await load();
    expect(r.loaded).toEqual([]);
    const reasons = Object.fromEntries(r.broken.map((b) => [b.name, b.reason]));
    expect(reasons.syntax).toMatch(/^The module index.mjs could not be loaded: /);
    expect(reasons.throws).toBe('The module index.mjs could not be loaded: broken at load with [credential:word_count.key]');
    expect(reasons.missing).toContain('does not export a function for echo');
    expect(reasons.importer).toContain('could not be loaded');
    expect(reasons.nomodule).toContain('not a file in the folder');
  });

  it('refuses a module whose loading does not end', async () => {
    writeTool(paths.toolsDir, 'slow', { 'tool.json': declaration('slow'), 'index.mjs': 'await new Promise(() => {}); export async function echo() { return ""; }' });
    const r = await load(['tool:web_search'], 200);
    expect(r.broken[0]?.reason).toContain('did not finish within 0 seconds');
  });

  it('refuses a folder that holds a link, and a folder that is a link', async () => {
    const dir = copyExampleTool(paths.toolsDir);
    symlinkSync('/etc/hosts', join(dir, 'hosts'));
    const other = copyExampleTool(join(root, 'elsewhere'), 'linked');
    symlinkSync(other, join(paths.toolsDir, 'linked'));
    const r = await load();
    expect(r.loaded).toEqual([]);
    expect(r.broken.find((b) => b.name === 'word_count')?.reason).toContain('hosts is a link');
    expect(r.broken.find((b) => b.name === 'linked')?.reason).toContain('is a link');
  });

  it('gives a changed folder a new fingerprint, which the address of the import carries', async () => {
    // Node.js imports the changed module fresh because of the new address. The test runner keeps
    // its own module cache, so the new code itself is checked by the smoke test against dist/.
    writeTool(paths.toolsDir, 'ver', { 'tool.json': declaration('ver'), 'index.mjs': 'export async function echo() { return "one"; }' });
    const first = (await load()).loaded[0]!;
    writeFileSync(join(paths.toolsDir, 'ver', 'index.mjs'), 'export async function echo() { return "two"; }');
    const second = (await load()).loaded[0]!;
    expect(second.fingerprint).not.toBe(first.fingerprint);
    expect(second.fingerprint).toMatch(/^[0-9a-f]{64}$/);
  });

  it('names why a listed tool is not loaded', async () => {
    writeTool(paths.toolsDir, 'bad', { 'tool.json': '{' });
    const state = await load();
    expect(ownToolProblem(paths, state, 'tool:bad')).toMatch(/^the tool is broken: tool.json is not valid JSON/);
    copyExampleTool(paths.toolsDir);
    expect(ownToolProblem(paths, state, 'tool:word_count')).toContain('loads at the next start');
    copyExampleTool(paths.archivedToolsDir, 'old');
    expect(ownToolProblem(paths, state, 'tool:old')).toContain('is archived');
    expect(ownToolProblem(paths, state, 'tool:gmail')).toBeUndefined();
  });

  it('reads the declarations for the command line program without importing any code', () => {
    writeTool(paths.toolsDir, 'never', { 'tool.json': { ...declaration('never'), credentials: ['credential:never.key'] }, 'index.mjs': 'throw new Error("imported");' });
    const defs = declaredOwnTools(paths, ['tool:web_search']);
    expect(defs.map((d) => [d.id, d.credentials])).toEqual([['tool:never', ['credential:never.key']]]);
  });
});

describe('the page docs/tools.md', () => {
  it('shows the example of the repository as it is', () => {
    const doc = readFileSync(join(EXAMPLE_TOOL_DIR, '..', '..', '..', 'docs', 'tools.md'), 'utf8');
    const block = (lang: string) => new RegExp('```' + lang + '\\n([\\s\\S]*?)\\n```').exec(doc)?.[1];
    expect(block('json')).toBe(readFileSync(join(EXAMPLE_TOOL_DIR, 'tool.json'), 'utf8').trimEnd());
    expect(block('js')).toBe(readFileSync(join(EXAMPLE_TOOL_DIR, 'index.mjs'), 'utf8').trimEnd());
  });
});
