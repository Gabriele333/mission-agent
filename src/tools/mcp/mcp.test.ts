import { mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { defaultConfig } from '../../config/defaults.js';
import { pathsFor } from '../../paths.js';
import { createGate } from '../../safety/gate.js';
import type { Manifest, ToolDefinition } from '../../types.js';
import { createToolCatalog } from '../catalog.js';
import {
  actionIdsFor,
  catalogWithConnections,
  checkConnectionInput,
  checkUrl,
  connectionProblem,
  connectionText,
  credentialIdFor,
  MCP_FORMAT,
  mcpToolDefinition,
  parseConnection,
  readConnections,
  removeConnection,
  writeConnection,
  type McpConnection,
} from './index.js';

const AT = '2026-11-28T10:00:00.000Z';

export function connection(over: Partial<McpConnection> = {}): McpConnection {
  return {
    mcp_format: MCP_FORMAT,
    name: 'notes',
    enabled: true,
    transport: 'command',
    command: '/usr/local/bin/notes-server',
    args: ['--dir', '/tmp/notes'],
    env: ['NOTES_KEY'],
    tools: [
      { name: 'read_note', description: 'Reads a note.', inputSchema: { type: 'object' }, readOnlyHint: true, effect: 'change' },
      { name: 'write_note', description: 'Writes a note.', inputSchema: { type: 'object' }, readOnlyHint: false, effect: 'change' },
    ],
    toolsReadAt: AT,
    readError: null,
    readTriedAt: AT,
    createdAt: AT,
    changedAt: AT,
    ...over,
  };
}

describe('the form of a connection (§A.5)', () => {
  it('refuses bad names', () => {
    for (const name of ['', 'Notes', '1notes', 'no-tes', 'no tes', 'a'.repeat(41), 'notes.x', undefined]) {
      const r = checkConnectionInput({ name, transport: 'address', url: 'https://example.com/mcp' });
      expect(r.ok, String(name)).toBe(false);
    }
    expect(checkConnectionInput({ name: 'notes_2', transport: 'address', url: 'https://example.com/mcp' }).ok).toBe(true);
  });

  it('accepts https anywhere and plain http only for 127.0.0.1 and localhost', () => {
    expect(checkUrl('https://mcp.example.com/v1')).toEqual({ url: 'https://mcp.example.com/v1' });
    expect(checkUrl('http://127.0.0.1:8123/mcp')).toEqual({ url: 'http://127.0.0.1:8123/mcp' });
    expect(checkUrl('http://localhost:8123/mcp')).toEqual({ url: 'http://localhost:8123/mcp' });
    expect(checkUrl('http://mcp.example.com/mcp')).toEqual({ problem: expect.stringContaining('Plain http is accepted only for 127.0.0.1 and localhost, not for mcp.example.com') });
    expect(checkUrl('http://192.168.1.4/mcp')).toEqual({ problem: expect.stringContaining('not for 192.168.1.4') });
    expect(checkUrl('http://127.0.0.1.example.com/mcp')).toEqual({ problem: expect.stringContaining('Plain http') });
  });

  it('refuses bad addresses: a password, a query, a fragment, another scheme, no address', () => {
    expect(checkUrl('https://user:pw@example.com/mcp')).toEqual({ problem: expect.stringContaining('user name or a password') });
    expect(checkUrl('https://example.com/mcp?key=abc')).toEqual({ problem: expect.stringContaining('holds a query') });
    expect(checkUrl('https://example.com/mcp#x')).toEqual({ problem: expect.stringContaining('fragment') });
    expect(checkUrl('ftp://example.com/mcp')).toEqual({ problem: expect.stringContaining('must start with https://') });
    expect(checkUrl('file:///etc/passwd')).toEqual({ problem: expect.stringContaining('must start with https://') });
    expect(checkUrl('not an address')).toEqual({ problem: expect.stringContaining('not valid') });
    expect(checkUrl('')).toEqual({ problem: 'Type the address of the server.' });
  });

  it('refuses variables and headers that the harness sets or keeps, and two names with the same credential id', () => {
    const cmd = (env: string[]) => checkConnectionInput({ name: 'notes', transport: 'command', command: 'notes-server', env });
    for (const bad of [['PATH'], ['HOME'], ['ANTHROPIC_API_KEY'], ['CLAUDE_CONFIG_DIR'], ['1KEY'], ['A-B']]) expect(cmd(bad).ok, bad[0]).toBe(false);
    expect(cmd(['API_KEY', 'api_key'])).toEqual({ ok: false, problems: [expect.stringContaining('give the same credential id, credential:mcp_notes.api_key')] });
    const addr = (headers: string[]) => checkConnectionInput({ name: 'notes', transport: 'address', url: 'https://example.com/mcp', headers });
    for (const bad of [['Content-Type'], ['Mcp-Session-Id'], ['Host'], ['X Key']]) expect(addr(bad).ok, bad[0]).toBe(false);
    expect(addr(['Authorization', 'X-Api-Key'])).toEqual({
      ok: true,
      value: { name: 'notes', transport: 'address', url: 'https://example.com/mcp', headers: ['Authorization', 'X-Api-Key'] },
    });
    expect(credentialIdFor('notes', 'X-Api-Key')).toBe('credential:mcp_notes.x_api_key');
  });

  it('takes the arguments and the names as lines of text', () => {
    const r = checkConnectionInput({ name: 'notes', transport: 'command', command: ' node ', args: 'server.mjs\n--dir\n/tmp/a b\n', env: 'NOTES_KEY\n\nOTHER_KEY' });
    expect(r).toEqual({ ok: true, value: { name: 'notes', transport: 'command', command: 'node', args: ['server.mjs', '--dir', '/tmp/a b'], env: ['NOTES_KEY', 'OTHER_KEY'] } });
    expect(checkConnectionInput({ name: 'notes', transport: 'command', command: 'a\nb' }).ok).toBe(false);
    expect(checkConnectionInput({ name: 'notes', transport: 'other' }).ok).toBe(false);
  });

  it('gives each tool an action id, with a number for names that give the same id', () => {
    const ids = actionIdsFor('notes', ['Read-Note', 'read_note', 'write.note', 'zz']);
    expect([...ids.entries()]).toEqual([
      ['Read-Note', 'action:mcp_notes.read_note'],
      ['read_note', 'action:mcp_notes.read_note_2'],
      ['zz', 'action:mcp_notes.zz'],
    ]);
    // A name with a dot cannot be told apart in the SDK tool name, so it gets no action.
    expect(ids.has('write.note')).toBe(false);
  });
});

describe('the file of a connection', () => {
  it('writes the file with mode 0600, reads it back, and holds no value', () => {
    const root = mkdtempSync(join(tmpdir(), 'mcp-store-'));
    const paths = pathsFor(root);
    expect(readConnections(paths)).toEqual([]);
    expect(existsSync(paths.mcpServersDir)).toBe(false);
    const c = connection();
    writeConnection(paths, c);
    expect(statSync(paths.mcpServerFile('notes')).mode & 0o777).toBe(0o600);
    const text = readFileSync(paths.mcpServerFile('notes'), 'utf8');
    expect(text).toContain('"tools_read_at"');
    expect(text).toContain('"NOTES_KEY"');
    expect(readConnections(paths)).toEqual([{ ok: true, name: 'notes', connection: c }]);
    removeConnection(paths, 'notes');
    expect(readConnections(paths)).toEqual([]);
  });

  it('refuses a file with an unknown field, a wrong name or a bad address, and says why', () => {
    const good = connectionText(connection());
    expect(parseConnection(good, 'notes').ok).toBe(true);
    expect(parseConnection(good, 'other')).toEqual({ ok: false, problems: [expect.stringContaining('other')] });
    const extra = JSON.stringify({ ...JSON.parse(good), secret: 'x' });
    expect(parseConnection(extra, 'notes')).toEqual({ ok: false, problems: [expect.stringContaining('secret')] });
    const plain = JSON.stringify({ ...JSON.parse(good), transport: 'address', url: 'http://example.com/mcp', headers: [], command: undefined, args: undefined, env: undefined });
    const parsed = parseConnection(plain, 'notes');
    expect(parsed.ok).toBe(false);
    expect(parseConnection('{not json', 'notes').ok).toBe(false);
    const root = mkdtempSync(join(tmpdir(), 'mcp-store-'));
    const paths = pathsFor(root);
    mkdirSync(paths.mcpServersDir, { recursive: true });
    writeFileSync(join(paths.mcpServersDir, 'broken.json'), '{');
    const read = readConnections(paths);
    expect(read).toEqual([{ ok: false, name: 'broken', problem: expect.stringContaining('not valid JSON') }]);
  });
});

function manifest(over: Partial<Manifest> = {}): Manifest {
  return {
    id: 'm_abc',
    name: 'notes-keeper',
    description: 'Keeps notes',
    version: 1,
    status: 'active',
    triggers: [],
    tools: ['tool:mcp_notes'],
    context: { instructions: 'Keep notes.' },
    signals: [],
    gates: [],
    ...over,
  };
}

describe('the catalog entry and the gate (§A.5, §D.3)', () => {
  const home = () => '/Users/tester';

  it('makes one tool with one operation for each stored tool, all marked change until the user marks one read', () => {
    const def = mcpToolDefinition(connection(), { home });
    expect(def.id).toBe('tool:mcp_notes');
    expect(def.credentials).toEqual(['credential:mcp_notes.notes_key']);
    expect(def.operations).toEqual([
      { sdkToolName: 'mcp__mcp_notes__read_note', action: 'action:mcp_notes.read_note', effect: 'change' },
      { sdkToolName: 'mcp__mcp_notes__write_note', action: 'action:mcp_notes.write_note', effect: 'change' },
    ]);
    // The read-only hint of the server is never applied by itself.
    expect(def.operations[0]?.effect).toBe('change');
    expect(def.blocked).toBeUndefined();
  });

  it('gives a legacy manifest the old defaults of the marks, and denies a tool that is not in the stored list', () => {
    const c = connection();
    (c.tools as NonNullable<McpConnection['tools']>)[0]!.effect = 'read';
    const catalog = createToolCatalog([mcpToolDefinition(c, { home })]);
    const root = mkdtempSync(join(tmpdir(), 'mcp-gate-'));
    const gate = createGate({ paths: pathsFor(root), config: () => defaultConfig('Ada'), catalog });
    const m = manifest();
    expect(gate.check({ toolUseId: 't', toolName: 'mcp__mcp_notes__read_note', input: { file: 'a' } }, m)).toEqual({ decision: 'allow' });
    expect(gate.check({ toolUseId: 't', toolName: 'mcp__mcp_notes__write_note', input: { file: 'a', text: 'b' } }, m)).toEqual({ decision: 'ask', action: 'action:mcp_notes.write_note' });
    // erase_all appeared on the server after the last read. The stored list does not have it.
    expect(gate.check({ toolUseId: 't', toolName: 'mcp__mcp_notes__erase_all', input: {} }, m)).toEqual({ decision: 'deny', message: expect.stringContaining('no declaration lists this operation') });
    // gate:allow works as for any action, and gate:deny too.
    expect(gate.check({ toolUseId: 't', toolName: 'mcp__mcp_notes__write_note', input: {} }, manifest({ gates: [{ for: 'action:mcp_notes.write_note', use: 'gate:allow' }] }))).toEqual({ decision: 'allow' });
    expect(gate.check({ toolUseId: 't', toolName: 'mcp__mcp_notes__read_note', input: {} }, manifest({ gates: [{ for: 'action:mcp_notes.read_note', use: 'gate:deny' }] })).decision).toBe('deny');
    // A mission that does not list the server cannot call it.
    expect(gate.check({ toolUseId: 't', toolName: 'mcp__mcp_notes__read_note', input: {} }, manifest({ tools: [] })).decision).toBe('deny');
    // Under format 2 the mark is only a label: with no gate, a call marked read is off too (§D.3).
    expect(gate.check({ toolUseId: 't', toolName: 'mcp__mcp_notes__read_note', input: {} }, manifest({ format: 2 })).decision).toBe('deny');
    expect(gate.check({ toolUseId: 't', toolName: 'mcp__mcp_notes__read_note', input: {} }, manifest({ format: 2, gates: [{ for: 'action:mcp_notes.read_note', use: 'gate:allow' }] }))).toEqual({ decision: 'allow' });
  });

  it('denies every call of a disabled server, and a run of it does not start', () => {
    const c = connection({ enabled: false });
    const def = mcpToolDefinition(c, { home });
    expect(def.blocked).toContain('disabled');
    const gate = createGate({ paths: pathsFor(mkdtempSync(join(tmpdir(), 'mcp-gate-'))), config: () => defaultConfig('Ada'), catalog: createToolCatalog([def]) });
    expect(gate.check({ toolUseId: 't', toolName: 'mcp__mcp_notes__read_note', input: {} }, manifest(), )).toEqual({ decision: 'deny', message: expect.stringContaining('is disabled') });
    expect(() => def.provide({ missionId: 'm_abc', root: '/r', credentials: { 'credential:mcp_notes.notes_key': 'v' }, host: {} as never })).toThrow(/disabled/);
  });

  it('keeps a server whose tools were never read in the catalog with no operation, blocked', () => {
    const def = mcpToolDefinition(connection({ tools: null, toolsReadAt: null }), { home });
    expect(def.operations).toEqual([]);
    expect(def.blocked).toContain('never read');
    expect(() => createToolCatalog([def])).not.toThrow();
  });

  it('gives a command to the run through the launcher, with the values only in the environment', () => {
    const def = mcpToolDefinition(connection(), { home });
    const p = def.provide({ missionId: 'm_abc', root: '/r', credentials: { 'credential:mcp_notes.notes_key': 'value-123456' }, host: {} as never });
    const server = (p.processMcpServers as Record<string, { type: string; command: string; args: string[]; env: Record<string, string>; alwaysLoad: boolean }>).mcp_notes;
    expect(server?.type).toBe('stdio');
    expect(server?.command).toBe(process.execPath);
    expect(server?.args.slice(1)).toEqual(['--keep', 'NOTES_KEY', '--cwd', '/Users/tester', '--', '/usr/local/bin/notes-server', '--dir', '/tmp/notes']);
    expect(server?.args[0]).toMatch(/launch\.(js|ts)$/);
    expect(server?.args.join(' ')).not.toContain('value-123456');
    expect(server?.env).toEqual({ NOTES_KEY: 'value-123456' });
    expect(p.mcpServers).toBeUndefined();
  });

  it('gives an address with its headers, and stops when a credential has no value', () => {
    const c = connection({ transport: 'address', url: 'https://example.com/mcp', headers: ['Authorization'], command: undefined, args: undefined, env: undefined });
    delete c.command;
    delete c.args;
    delete c.env;
    const def = mcpToolDefinition(c, { home });
    expect(def.credentials).toEqual(['credential:mcp_notes.authorization']);
    const p = def.provide({ missionId: 'm_abc', root: '/r', credentials: { 'credential:mcp_notes.authorization': 'Bearer x' }, host: {} as never });
    expect(p.processMcpServers).toEqual({ mcp_notes: { type: 'http', url: 'https://example.com/mcp', headers: { Authorization: 'Bearer x' }, alwaysLoad: true } });
    expect(() => def.provide({ missionId: 'm_abc', root: '/r', credentials: {}, host: {} as never })).toThrow('the credential credential:mcp_notes.authorization has no value');
    const refused = mcpToolDefinition(c, { home, refuseUrl: () => 'The address is the local server of this harness.' });
    expect(() => refused.provide({ missionId: 'm_abc', root: '/r', credentials: { 'credential:mcp_notes.authorization': 'B' }, host: {} as never })).toThrow(/local server/);
  });

  it('adds the valid files to the catalog, keeps the broken ones out with a reason, and never takes another tool id', () => {
    const builtin: ToolDefinition = { id: 'tool:mcp_taken', operations: [{ sdkToolName: 'mcp__x__y', action: 'action:x.y', effect: 'read' }], credentials: [], provide: () => ({}) };
    const r = catalogWithConnections(
      [builtin],
      [
        { ok: true, name: 'notes', connection: connection() },
        { ok: true, name: 'taken', connection: connection({ name: 'taken' }) },
        { ok: false, name: 'bad', problem: 'The file is not valid JSON.' },
      ],
      { home },
    );
    expect(r.connections.map((c) => c.name)).toEqual(['notes']);
    expect(r.catalog.get('tool:mcp_notes')).toBeDefined();
    expect(r.broken).toEqual([
      { name: 'taken', reason: expect.stringContaining('Another tool already has the id tool:mcp_taken') },
      { name: 'bad', reason: 'The file is not valid JSON.' },
    ]);
    expect(connectionProblem(r.broken, 'tool:mcp_bad')).toContain('is broken');
    expect(connectionProblem(r.broken, 'tool:mcp_other')).toContain('no MCP server named other is connected here');
    expect(connectionProblem(r.broken, 'tool:gmail')).toBeUndefined();
  });
});
