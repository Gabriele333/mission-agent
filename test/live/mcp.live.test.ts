/**
 * Live test of a connected MCP server (§A.5). It calls the model through the machine's own
 * Claude Code sign-in, so it runs only with MISSION_AGENT_LIVE=1 and costs a little on that plan.
 * The server is the fake command server of the tests. The secret store is in memory.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { createHarness, type Harness } from '../../src/harness/index.js';
import { attachPages } from '../../src/pages/index.js';
import { createMemorySecretStore } from '../../src/secrets/index.js';
import { readServerFile } from '../../src/server/index.js';
import { STDIO_SERVER } from '../../src/tools/mcp/test-helpers.js';

const LIVE = process.env.MISSION_AGENT_LIVE === '1';
const KEY = 'live-test-notes-key-0123456789';

let tmp: string | undefined;
let harness: Harness | undefined;
afterAll(async () => {
  await harness?.stop();
  if (tmp !== undefined) rmSync(tmp, { recursive: true, force: true });
});

describe.skipIf(!LIVE)('a connected MCP server in a real run', () => {
  it('runs an Allowed tool at once, asks for an Ask tool, and keeps the value off the command line', async () => {
    tmp = mkdtempSync(join(tmpdir(), 'mission-agent-live-mcp-'));
    const root = join(tmp, 'root');
    const notes = join(tmp, 'notes');
    mkdirSync(root);
    mkdirSync(notes);
    writeFileSync(join(notes, 'todo.txt'), 'Buy milk.\n');
    const report = join(tmp, 'report.jsonl');
    writeFileSync(join(root, 'agent.yaml'), ['agent_name: Ada', 'model_login: subscription', 'default_model: claude-haiku-5-5', 'default_effort: low', 'keep_chat_process_ready: false', 'run_limits:', '  max_steps: 15', '  max_cost_usd: 0.5', '  max_minutes: 5', ''].join('\n'));
    const logs: string[] = [];
    harness = createHarness({ root, sdkConfigDir: null, secretStore: createMemorySecretStore({}), log: (t) => logs.push(t) });
    attachPages(harness, {});
    await harness.start();
    await harness.settle();
    const info = readServerFile(harness.paths)!;
    const base = `http://127.0.0.1:${info.port}`;
    const headers = { authorization: `Bearer ${info.token}`, 'content-type': 'application/json' };
    const post = async (p: string, b: unknown) => {
      const res = await fetch(base + p, { method: 'POST', headers, body: JSON.stringify(b) });
      return { status: res.status, data: (await res.json()) as Record<string, any> };
    };

    expect((await post('/api/settings/mcp/connect', { name: 'notes', transport: 'command', command: process.execPath, args: [STDIO_SERVER, '--dir', notes, '--report', report], env: ['NOTES_KEY'], confirm: 'notes' })).status).toBe(200);
    expect((await post('/api/setup/secret', { id: 'credential:mcp_notes.notes_key', value: KEY })).status).toBe(200);
    expect((await post('/api/settings/mcp/notes/read', {})).data).toMatchObject({ ok: true, count: 2 });
    expect((await post('/api/settings/mcp/notes/marks', { marks: { read_note: 'read' } })).status).toBe(200);
    const m = harness.registry.create({ name: 'note-keeper', description: 'Keeps notes', triggers: [{ use: 'trigger:chat' }], tools: ['tool:mcp_notes'], context: { instructions: 'You keep the notes of the user with the tools of the notes server. Always use those tools.' }, signals: [], gates: [{ use: 'gate:allow', for: 'action:mcp_notes.read_note' }, { use: 'gate:require_approval', for: 'action:mcp_notes.write_note' }] });
    expect((await post('/api/chat/message', { text: '/note_keeper Read the note todo.txt with read_note. Then write a note named done.txt with the text "Milk bought." with write_note.' })).status).toBe(202);

    const starts = () => (existsSync(report) ? readFileSync(report, 'utf8').split('\n').filter((l) => l.includes('"start"')).length : 0);
    let commandLines: string | undefined;
    let asked: string | undefined;
    const end = Date.now() + 150_000;
    while (Date.now() < end) {
      if (commandLines === undefined && starts() > 1) commandLines = execFileSync('/bin/ps', ['-axww', '-o', 'command'], { encoding: 'utf8' });
      const pending = harness.approvals.pending()[0];
      if (pending !== undefined && asked === undefined) {
        asked = pending.action;
        harness.approvals.answer(pending.id, { kind: 'approved' });
      }
      const run = harness.store.listRuns({ missionId: m.id })[0];
      if (run !== undefined && run.endedAt !== null) break;
      await new Promise((r) => setTimeout(r, 500));
    }
    const run = harness.store.listRuns({ missionId: m.id })[0];
    expect(run?.status).toBe('success');
    expect(asked).toBe('action:mcp_notes.write_note');
    expect(readFileSync(join(notes, 'done.txt'), 'utf8')).toBe('Milk bought.');
    const calls = readFileSync(report, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l) as { event: string; tool?: string; env?: Record<string, number> });
    expect(calls.filter((c) => c.event === 'call').map((c) => c.tool)).toEqual(['read_note', 'write_note']);
    // The server of the run got its variable and no variable of Claude Code.
    const runStart = calls.filter((c) => c.event === 'start').at(-1)!;
    expect(Object.keys(runStart.env ?? {}).filter((k) => !k.startsWith('__CF')).sort()).toEqual(['HOME', 'NOTES_KEY', 'PATH', 'USER']);
    expect(commandLines).toBeDefined();
    expect(commandLines).not.toContain(KEY);
    expect(logs.join('\n')).not.toContain(KEY);
  }, 200_000);
});
