import type { ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { pathsFor } from '../paths.js';
import { startHttpFixture, STDIO_SERVER } from '../tools/mcp/test-helpers.js';
import { pagesRig, zipContents, type PagesRig, type RigOptions } from './test-helpers.js';

/** The routes of the MCP servers in Integrations (chapter 5.5), against a real harness and the fake servers. */

type Json = Record<string, any>;
let rigs: PagesRig[] = [];
const dirs: string[] = [];
const children: ChildProcess[] = [];
afterEach(async () => {
  for (const r of rigs) await r.stop();
  rigs = [];
  for (const c of children.splice(0)) c.kill('SIGKILL');
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const KEY = 'notes-key-value-abcdefghijkl';

async function rig(options: RigOptions = {}): Promise<PagesRig> {
  const r = await pagesRig({ agentYaml: 'agent_name: Ada\nmodel_login: subscription\n', mcpReadTimeoutMs: 5000, ...options });
  rigs.push(r);
  await r.harness.settle();
  return r;
}

function scratch(): string {
  const d = mkdtempSync(join(tmpdir(), 'mission-agent-mcp-'));
  dirs.push(d);
  return d;
}

async function post(r: PagesRig, path: string, body: unknown = {}): Promise<{ status: number; data: Json }> {
  const res = await r.post(path, body);
  return { status: res.status, data: await r.json<Json>(res) };
}
async function get(r: PagesRig, path: string): Promise<{ status: number; data: Json }> {
  const res = await r.get(path);
  return { status: res.status, data: await r.json<Json>(res) };
}
const changes = (r: PagesRig) => r.harness.store.listChanges({ limit: 1000 }).reverse();
const reportOf = (file: string): Json[] =>
  existsSync(file) ? readFileSync(file, 'utf8').split('\n').filter((l) => l !== '').map((l) => JSON.parse(l) as Json) : [];

/** Connects the command fixture. With `env`, its tools wait for the credential. */
async function connectCommand(r: PagesRig, name = 'notes', env: string[] = []) {
  const dir = scratch();
  const report = join(dir, 'report.jsonl');
  const res = await post(r, '/api/settings/mcp/connect', {
    name,
    transport: 'command',
    command: process.execPath,
    args: [STDIO_SERVER, '--dir', dir, '--report', report].join('\n'),
    env: env.join('\n'),
    confirm: name,
  });
  return { ...res, dir, report };
}

function counter(r: PagesRig, tools: string[] = [], gates: { use: 'gate:allow' | 'gate:require_approval' | 'gate:deny'; for: string }[] = []) {
  return r.harness.registry.create({ name: 'counter', description: 'Counts', triggers: [{ use: 'trigger:chat' }], tools, context: { instructions: 'x' }, signals: [], gates });
}

describe('connecting an MCP server (chapter 5.5)', () => {
  it('lists nothing, and writes no folder, before the first connection', async () => {
    const r = await rig();
    expect((await get(r, '/api/settings/mcp')).data).toEqual({ servers: [], broken: [], clashes: [] });
    expect(existsSync(pathsFor(r.root).mcpServersDir)).toBe(false);
    expect((await get(r, '/api/settings/mcp/notes')).status).toBe(404);
  });

  it('needs the typed name for a command, then reads the tools at once with no model call', async () => {
    const r = await rig();
    const dir = scratch();
    const args = [STDIO_SERVER, '--dir', dir];
    const refused = await post(r, '/api/settings/mcp/connect', { name: 'notes', transport: 'command', command: process.execPath, args });
    expect(refused).toMatchObject({ status: 400, data: { needsConfirm: true, error: expect.stringContaining('runs with the access of your account') } });
    expect(existsSync(pathsFor(r.root).mcpServersDir)).toBe(false);

    const runsBefore = r.harness.store.listRuns({ limit: 100 }).length;
    const c = await post(r, '/api/settings/mcp/connect', { name: 'notes', transport: 'command', command: process.execPath, args, confirm: 'notes' });
    expect(c.status).toBe(200);
    expect(c.data).toMatchObject({ ok: true, name: 'notes', id: 'tool:mcp_notes', read: { ok: true, count: 2, error: null }, missing: [] });
    // No run, so no model request: the harness read the tools with its own client.
    expect(r.harness.store.listRuns({ limit: 100 }).length).toBe(runsBefore);

    const one = (await get(r, '/api/settings/mcp/notes')).data;
    expect(one.server).toMatchObject({ state: 'ready', transport: 'command', toolCount: 2, enabled: true, command: process.execPath });
    expect(one.server.tools).toEqual([
      expect.objectContaining({ name: 'read_note', readOnlyHint: true, effect: 'change', action: 'action:mcp_notes.read_note', usable: true }),
      expect.objectContaining({ name: 'write_note', readOnlyHint: false, effect: 'change', action: 'action:mcp_notes.write_note' }),
    ]);
    // The catalog has the tool at once, with no restart.
    expect(r.harness.catalogs.tools.get('tool:mcp_notes')?.operations.map((o) => o.effect)).toEqual(['change', 'change']);
    expect((await get(r, '/api/settings/tools')).data.tools.find((t: Json) => t.id === 'tool:mcp_notes')).toMatchObject({ kind: 'mcp', transport: 'command', state: 'ready' });
    const file = JSON.parse(readFileSync(pathsFor(r.root).mcpServerFile('notes'), 'utf8')) as Json;
    expect(file).toMatchObject({ mcp_format: 1, name: 'notes', transport: 'command', enabled: true });
    expect(changes(r).filter((x) => x.section === 'integrations').map((x) => x.action)).toEqual(['mcp-connect']);
    expect(changes(r).at(-1)?.summary).toBe(`Connected the MCP server notes, by a command. Read 2 tool(s).`);
  });

  it('refuses a bad name, plain http to another host, a taken name, and the address of this harness', async () => {
    const r = await rig();
    expect((await post(r, '/api/settings/mcp/connect', { name: 'Notes', transport: 'address', url: 'https://example.com/mcp' })).status).toBe(400);
    expect((await post(r, '/api/settings/mcp/connect', { name: 'notes', transport: 'address', url: 'http://example.com/mcp' })).data.problems).toEqual([
      expect.stringContaining('Plain http is accepted only for 127.0.0.1 and localhost'),
    ]);
    expect((await post(r, '/api/settings/mcp/connect', { name: 'notes', transport: 'address', url: 'https://example.com/mcp?key=x' })).status).toBe(400);
    expect((await post(r, '/api/settings/mcp/connect', { name: 'web', transport: 'address', url: 'https://example.com/mcp' })).data).toBeDefined();
    const own = new URL(r.base);
    expect((await post(r, '/api/settings/mcp/connect', { name: 'self', transport: 'address', url: `http://127.0.0.1:${own.port}/api/settings/mcp` })).data.error).toContain('local server of this harness');
    expect(await connectCommand(r)).toMatchObject({ status: 200 });
    expect((await connectCommand(r)).status).toBe(409);
    // A tool id of the harness is never taken.
    expect((await post(r, '/api/settings/mcp/connect', { name: 'x', transport: 'oops' })).status).toBe(400);
  });

  it('reports a server that does not start, and keeps it with its error', async () => {
    const r = await rig();
    const c = await post(r, '/api/settings/mcp/connect', { name: 'broken', transport: 'command', command: process.execPath, args: [STDIO_SERVER, '--mode', 'exit'], confirm: 'broken' });
    expect(c.data).toMatchObject({ ok: true, read: { ok: false, error: expect.stringContaining('ended with the code 3') } });
    const one = (await get(r, '/api/settings/mcp/broken')).data.server;
    expect(one).toMatchObject({ state: 'error', toolCount: null, blocked: expect.stringContaining('never read') });
    const again = await post(r, '/api/settings/mcp/broken/read');
    expect(again).toMatchObject({ status: 502, data: { error: expect.stringContaining('ended with the code 3') } });
  });
});

describe('the credentials of a server', () => {
  it('waits for the value, fills it in when the tools are read, and never writes or shows it', async () => {
    const r = await rig();
    const c = await connectCommand(r, 'notes', ['NOTES_KEY']);
    expect(c.data).toMatchObject({ read: null, missing: ['credential:mcp_notes.notes_key'] });
    expect((await get(r, '/api/settings/mcp/notes')).data.server).toMatchObject({ state: 'not_read', credentials: [{ name: 'NOTES_KEY', id: 'credential:mcp_notes.notes_key', present: false }] });
    expect((await post(r, '/api/settings/mcp/notes/read')).data).toMatchObject({ missing: ['credential:mcp_notes.notes_key'] });
    // The same secret route as every credential.
    expect((await post(r, '/api/setup/secret', { id: 'credential:mcp_notes.notes_key', value: KEY })).status).toBe(200);
    const read = await post(r, '/api/settings/mcp/notes/read');
    expect(read).toMatchObject({ status: 200, data: { ok: true, count: 2 } });
    const start = reportOf(c.report).filter((e) => e.event === 'start').at(-1) as Json;
    expect(start.env.NOTES_KEY).toBe(KEY.length);
    expect(Object.keys(start.env).filter((k) => !['PATH', 'HOME', 'USER', 'NOTES_KEY'].includes(k) && !k.startsWith('__CF'))).toEqual([]);
    // No file, response, record row or log line holds the value.
    const one = JSON.stringify((await get(r, '/api/settings/mcp/notes')).data);
    expect(one).not.toContain(KEY);
    expect(readFileSync(pathsFor(r.root).mcpServerFile('notes'), 'utf8')).not.toContain(KEY);
    expect(JSON.stringify(changes(r))).not.toContain(KEY);
    expect(r.logs.join('\n')).not.toContain(KEY);
    expect(reportOf(c.report).map((e) => JSON.stringify(e)).join('\n')).not.toContain(KEY);
  });

  it('sends the header of an address server, and reports a refused header', async () => {
    const r = await rig();
    const dir = scratch();
    const report = join(dir, 'report.jsonl');
    const { url } = await startHttpFixture(['--dir', dir, '--report', report, '--require-header', 'authorization'], children);
    const c = await post(r, '/api/settings/mcp/connect', { name: 'web_notes', transport: 'address', url, headers: ['Authorization'] });
    expect(c.data).toMatchObject({ ok: true, read: null, missing: ['credential:mcp_web_notes.authorization'] });
    await post(r, '/api/setup/secret', { id: 'credential:mcp_web_notes.authorization', value: `Bearer ${KEY}` });
    expect((await post(r, '/api/settings/mcp/web_notes/read')).data).toMatchObject({ ok: true, count: 2 });
    const requests = reportOf(report).filter((e) => e.event === 'request');
    expect(requests.every((e) => e.headers.authorization === `Bearer ${KEY}`.length)).toBe(true);
    // A wrong header value is refused by the server. The page says so without the value.
    await post(r, '/api/setup/secret/delete', { id: 'credential:mcp_web_notes.authorization' });
    await post(r, '/api/settings/mcp/web_notes/edit', { url, headers: ['X-Api-Key'] });
    await post(r, '/api/setup/secret', { id: 'credential:mcp_web_notes.x_api_key', value: KEY });
    const bad = await post(r, '/api/settings/mcp/web_notes/read');
    expect(bad).toMatchObject({ status: 502, data: { error: expect.stringContaining('status 401') } });
    expect(JSON.stringify(bad.data)).not.toContain(KEY);
  });
});

describe('managing a server', () => {
  it('marks a tool read, keeps the marks on a read again, and refuses a mark of a tool that is not in the list', async () => {
    const r = await rig();
    const c = await connectCommand(r);
    expect((await post(r, '/api/settings/mcp/notes/marks', { marks: { read_note: 'read' } })).data).toEqual({ ok: true, changes: ['read_note as read'] });
    expect(r.harness.catalogs.tools.findOperation('mcp__mcp_notes__read_note')?.operation.effect).toBe('read');
    expect(r.harness.catalogs.tools.findOperation('mcp__mcp_notes__write_note')?.operation.effect).toBe('change');
    expect((await post(r, '/api/settings/mcp/notes/marks', { marks: { erase_all: 'read' } })).status).toBe(400);
    expect((await post(r, '/api/settings/mcp/notes/marks', { marks: { read_note: 'write' } })).status).toBe(400);
    expect((await post(r, '/api/settings/mcp/notes/marks', {})).status).toBe(400);

    // The server gets a new tool. Until the user reads the list again, the catalog does not have it.
    writeFileSync(join(c.dir, 'extra-tool'), '');
    expect(r.harness.catalogs.tools.findOperation('mcp__mcp_notes__erase_all')).toBeUndefined();
    const again = await post(r, '/api/settings/mcp/notes/read');
    expect(again.data).toMatchObject({ ok: true, count: 3, reset: [] });
    expect(r.harness.catalogs.tools.findOperation('mcp__mcp_notes__read_note')?.operation.effect).toBe('read');
    expect(r.harness.catalogs.tools.findOperation('mcp__mcp_notes__erase_all')?.operation.effect).toBe('change');
    expect(changes(r).map((x) => x.action)).toEqual(expect.arrayContaining(['mcp-connect', 'mcp-mark', 'mcp-read-tools']));
  });

  it('puts every mark back to change when the command changes, and needs the typed name for it', async () => {
    const r = await rig();
    const c = await connectCommand(r);
    await post(r, '/api/settings/mcp/notes/marks', { marks: { read_note: 'read' } });
    const args = [STDIO_SERVER, '--dir', c.dir, '--mode', 'normal'];
    expect((await post(r, '/api/settings/mcp/notes/edit', { command: process.execPath, args })).data.needsConfirm).toBe(true);
    const edit = await post(r, '/api/settings/mcp/notes/edit', { command: process.execPath, args, confirm: 'notes' });
    expect(edit.data).toMatchObject({ ok: true, marksReset: true, read: { ok: true, count: 2 } });
    expect(r.harness.catalogs.tools.findOperation('mcp__mcp_notes__read_note')?.operation.effect).toBe('change');
    expect(changes(r).at(-1)?.summary).toContain('every mark went back to change');
  });

  it('gives the server to a mission with the mission access route, disables and enables it', async () => {
    const r = await rig();
    await connectCommand(r);
    const m = counter(r);
    // Every tool of a new server starts Off. A mark is a label: read_note marked read is still Off.
    expect((await post(r, '/api/settings/mcp/notes/marks', { marks: { read_note: 'read' } })).data.changes).toEqual(['read_note as read']);
    const before = (await get(r, '/api/settings/mcp/notes')).data.access;
    expect(before).toMatchObject({ ready: true, note: null });
    expect(before.missions.find((x: Json) => x.id === m.id)).toMatchObject({
      listed: false,
      locked: null,
      operations: [
        { action: 'action:mcp_notes.read_note', label: 'read_note', effect: 'read', state: 'off' },
        { action: 'action:mcp_notes.write_note', label: 'write_note', effect: 'change', state: 'off' },
      ],
    });
    const assign = await post(r, `/api/settings/missions/${m.id}/access`, { toolId: 'tool:mcp_notes', changes: [{ action: 'action:mcp_notes.read_note', state: 'allowed' }, { action: 'action:mcp_notes.write_note', state: 'ask' }] });
    expect(assign).toMatchObject({ status: 200, data: { changes: ['read_note: Off to Allowed', 'write_note: Off to Ask'], added: true } });
    expect(r.harness.registry.get(m.id)?.tools).toEqual(['tool:mcp_notes']);
    expect(changes(r).at(-1)).toMatchObject({ section: 'missions', action: 'access' });
    expect((await get(r, '/api/settings/mcp')).data.servers[0].missions).toEqual([{ id: m.id, name: 'counter', loaded: true }]);
    // Allowed for a tool marked change asks first.
    const ask = await post(r, `/api/settings/missions/${m.id}/access`, { toolId: 'tool:mcp_notes', changes: [{ action: 'action:mcp_notes.write_note', state: 'allowed' }] });
    expect(ask).toMatchObject({ status: 409, data: { needsConfirm: true, allows: ['action:mcp_notes.write_note'] } });

    expect((await post(r, '/api/settings/mcp/notes/enabled', { enabled: false })).data).toEqual({ ok: true, enabled: false });
    expect(r.harness.catalogs.tools.get('tool:mcp_notes')?.blocked).toContain('disabled');
    // The mission stays loaded: a run of it does not start, and each call is denied.
    expect(r.harness.registry.get(m.id)).toBeDefined();
    expect((await get(r, '/api/settings/mcp/notes')).data.server.state).toBe('disabled');
    expect((await post(r, '/api/settings/mcp/notes/read')).status).toBe(409);
    expect((await post(r, '/api/settings/mcp/notes/enabled', { enabled: true })).data).toEqual({ ok: true, enabled: true });
    expect(r.harness.catalogs.tools.get('tool:mcp_notes')?.blocked).toBeUndefined();
    expect((await post(r, '/api/settings/mcp/notes/enabled', {})).status).toBe(400);
    expect(changes(r).map((x) => x.action)).toEqual(expect.arrayContaining(['mcp-disable', 'mcp-enable']));
  });

  it('removes a server only with the typed name, and only from missions when asked', async () => {
    const r = await rig();
    await connectCommand(r);
    const m = counter(r, ['tool:mcp_notes'], [{ use: 'gate:allow', for: 'action:mcp_notes.read_note' }, { use: 'gate:deny', for: 'action:mcp_notes.write_note' }]);
    expect((await post(r, '/api/settings/mcp/notes/remove', {})).status).toBe(400);
    const refused = await post(r, '/api/settings/mcp/notes/remove', { name: 'notes' });
    expect(refused).toMatchObject({ status: 409, data: { missions: [{ id: m.id, name: 'counter', loaded: true }] } });
    const done = await post(r, '/api/settings/mcp/notes/remove', { name: 'notes', alsoFromMissions: true });
    expect(done.data).toEqual({ ok: true, unlisted: ['counter'] });
    // The tool goes with its gates.
    expect(r.harness.registry.get(m.id)?.tools).toEqual([]);
    expect(r.harness.registry.get(m.id)?.gates).toEqual([]);
    expect(existsSync(pathsFor(r.root).mcpServerFile('notes'))).toBe(false);
    expect(r.harness.catalogs.tools.get('tool:mcp_notes')).toBeUndefined();
    expect((await post(r, '/api/settings/mcp/notes/remove', { name: 'notes' })).status).toBe(404);
    expect(changes(r).slice(-2).map((x) => x.action)).toEqual(['unassign', 'mcp-remove']);
  });

  it('shows a broken file with its reason, and a mission that lists a missing server waits for it', async () => {
    const r = await rig();
    const paths = pathsFor(r.root);
    await connectCommand(r);
    const m = counter(r, ['tool:mcp_notes']);
    writeFileSync(paths.mcpServerFile('notes'), '{ not json');
    await r.harness.mcp.reload();
    expect((await get(r, '/api/settings/mcp')).data.broken).toEqual([expect.objectContaining({ name: 'notes', state: 'broken', error: expect.stringContaining('not valid JSON') })]);
    expect((await get(r, '/api/settings/mcp/notes')).data.broken).toMatchObject({ name: 'notes', missions: [{ id: m.id, loaded: false }] });
    expect(r.harness.registry.get(m.id)).toBeUndefined();
    expect(r.harness.registry.errors().map((e) => e.message).join(' ')).toContain('the MCP server notes is broken');
    expect((await post(r, '/api/settings/mcp/notes/read')).status).toBe(409);
  });

  it('lists what the move to library/mcp-servers/ left in the old folder', async () => {
    const r = await rig({
      before: (root) => {
        const paths = pathsFor(root);
        for (const dir of [paths.mcpServersDir, paths.legacyMcpServersDir]) {
          mkdirSync(dir, { recursive: true });
          writeFileSync(join(dir, 'notes.json'), '{}');
        }
      },
    });
    const clashes = (await get(r, '/api/settings/mcp')).data.clashes as string[];
    expect(clashes).toEqual([expect.stringContaining('mcp-servers/notes.json stays where it is, because library/mcp-servers/notes.json exists already.')]);
    expect(existsSync(join(pathsFor(r.root).legacyMcpServersDir, 'notes.json'))).toBe(true);
  });

  it('refuses every changing route without the token', async () => {
    const r = await rig();
    await connectCommand(r);
    for (const path of ['/api/settings/mcp/connect', '/api/settings/mcp/notes/read', '/api/settings/mcp/notes/marks', '/api/settings/mcp/notes/edit', '/api/settings/mcp/notes/enabled', '/api/settings/mcp/notes/remove']) {
      const res = await fetch(`${r.base}${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
      expect(res.status, path).toBe(401);
    }
    expect((await fetch(`${r.base}/api/settings/mcp`)).status).toBe(401);
    expect(existsSync(pathsFor(r.root).mcpServerFile('notes'))).toBe(true);
  });

  it('imports a shared mission that lists a server that is not connected, and loads it once the server is connected', async () => {
    const a = await rig();
    await connectCommand(a);
    const m = a.harness.registry.create({
      name: 'keeper',
      description: 'Keeps notes',
      triggers: [{ use: 'trigger:chat' }],
      tools: ['tool:mcp_notes'],
      context: { instructions: 'x' },
      signals: [],
      gates: [{ for: 'action:mcp_notes.write_note', use: 'gate:require_approval', note: 'Show me the note first.' }],
    });
    const shared = await a.post(`/api/settings/missions/${m.id}/share`, { memory: false, data: false });
    const file = Buffer.from(await shared.arrayBuffer());
    // The shared file holds the tool id, never the connection.
    expect([...zipContents(file).values()].some((b) => b.toString('utf8').includes(STDIO_SERVER))).toBe(false);
    expect([...zipContents(file).keys()]).toEqual(['mission-agent.json', 'manifest.yaml']);

    const b = await rig();
    const send = async (path: string) => {
      const res = await fetch(`${b.base}${path}`, { method: 'POST', headers: { authorization: `Bearer ${b.token}`, 'content-type': 'application/zip' }, body: file });
      return { status: res.status, data: (await res.json()) as Json };
    };
    expect((await send('/api/settings/missions/import/preview')).data.preview.missingServers).toEqual([{ id: 'tool:mcp_notes', name: 'notes' }]);
    const added = await send('/api/settings/missions/import?access=tool:mcp_notes');
    expect(added.status, JSON.stringify(added.data)).toBe(200);
    expect(added.data).toMatchObject({ missingServers: [{ id: 'tool:mcp_notes', name: 'notes' }], restart: false });
    const id = added.data.mission.id as string;
    expect(b.harness.registry.get(id)).toBeUndefined();
    expect(JSON.stringify(b.harness.registry.errors())).toContain('no MCP server named notes is connected here');
    expect(changes(b).find((x) => x.action === 'add-from-file')?.summary).toContain('It loads once these MCP servers are connected: notes.');

    await connectCommand(b);
    expect(b.harness.registry.get(id)).toMatchObject({ name: 'keeper', tools: ['tool:mcp_notes'], gates: [expect.objectContaining({ for: 'action:mcp_notes.write_note' })] });
  });
});
