/**
 * Live test of the access rule (§D.3). It calls the model through the machine's own Claude Code
 * sign-in, so it runs only with MISSION_AGENT_LIVE=1 and costs a little on that plan.
 * A mission has three tools: an own tool, which runs in the process of the harness, a command
 * server and an address server. One operation of each is Allowed and one is Off. The test checks
 * that the model never gets the operations that are off, and that the ones that are on run.
 */
import type { SDKMessage } from '@anthropic-ai/claude-agent-sdk';
import type { ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { createHarness, type Harness } from '../../src/harness/index.js';
import { attachPages } from '../../src/pages/index.js';
import { pathsFor } from '../../src/paths.js';
import { sdkQuery, type QueryFn, type RunQuery } from '../../src/run/sdk.js';
import { createMemorySecretStore } from '../../src/secrets/index.js';
import { readServerFile } from '../../src/server/index.js';
import { MCP_FORMAT, writeConnection, type McpConnection } from '../../src/tools/mcp/index.js';
import { startHttpFixture, STDIO_SERVER } from '../../src/tools/mcp/test-helpers.js';
import { copyExampleTool } from '../../src/tools/own/test-helpers.js';

const LIVE = process.env.MISSION_AGENT_LIVE === '1';

let tmp: string | undefined;
let harness: Harness | undefined;
const children: ChildProcess[] = [];
afterAll(async () => {
  await harness?.stop();
  for (const c of children) c.kill();
  if (tmp !== undefined) rmSync(tmp, { recursive: true, force: true });
});

/** The messages and options of each SDK query of the harness. The query itself is the real one. */
interface Seen {
  disallowed: string[];
  messages: SDKMessage[];
  added: string[];
}
const seen: Seen[] = [];
const recordingQuery: QueryFn = (params) => {
  const entry: Seen = { disallowed: [...(params.options.disallowedTools ?? [])], messages: [], added: [] };
  seen.push(entry);
  const q = sdkQuery(params);
  const wrapped: RunQuery = {
    interrupt: () => q.interrupt(),
    close: () => q.close(),
    accountInfo: () => q.accountInfo(),
    async *[Symbol.asyncIterator]() {
      for await (const m of q) {
        entry.messages.push(m);
        yield m;
      }
    },
  };
  if (q.setMcpServers !== undefined) {
    const set = q.setMcpServers.bind(q);
    wrapped.setMcpServers = async (servers) => {
      const answer = await set(servers);
      entry.added.push(...answer.added);
      return answer;
    };
  }
  return wrapped;
};

function connection(over: Partial<McpConnection>): McpConnection {
  return {
    mcp_format: MCP_FORMAT,
    name: 'x',
    enabled: true,
    transport: 'command',
    env: [],
    tools: [
      { name: 'read_note', description: 'Reads a note of the folder.', inputSchema: null, readOnlyHint: true, effect: 'read' },
      { name: 'write_note', description: 'Writes a note in the folder.', inputSchema: null, readOnlyHint: false, effect: 'change' },
    ],
    toolsReadAt: '2026-11-28T10:00:00.000Z',
    readError: null,
    readTriedAt: null,
    createdAt: '2026-11-28T10:00:00.000Z',
    changedAt: '2026-11-28T10:00:00.000Z',
    ...over,
  } as McpConnection;
}

/** The tool names of the assistant's tool calls in a list of SDK messages. */
function toolCalls(messages: SDKMessage[]): string[] {
  const out: string[] = [];
  for (const m of messages) {
    if (m.type !== 'assistant') continue;
    for (const block of m.message.content) if (block.type === 'tool_use') out.push(block.name);
  }
  return out;
}

describe.skipIf(!LIVE)('the access rule in a real run', () => {
  it('leaves out the operations that are off, for an own tool, a command server and an address server, and runs the ones that are on', async () => {
    tmp = mkdtempSync(join(tmpdir(), 'mission-agent-live-access-'));
    const root = join(tmp, 'root');
    const paths = pathsFor(root);
    const notesA = join(tmp, 'notes-a');
    const notesB = join(tmp, 'notes-b');
    for (const d of [root, notesA, notesB]) mkdirSync(d);
    writeFileSync(join(notesA, 'todo.txt'), 'Buy milk.\n');
    writeFileSync(join(notesB, 'todo.txt'), 'Call Bo.\n');
    const reportA = join(tmp, 'report-a.jsonl');
    const reportB = join(tmp, 'report-b.jsonl');
    writeFileSync(join(root, 'agent.yaml'), ['agent_name: Ada', 'model_login: subscription', 'default_model: claude-haiku-5-5', 'default_effort: low', 'keep_chat_process_ready: false', 'run_limits:', '  max_steps: 15', '  max_cost_usd: 0.5', '  max_minutes: 5', ''].join('\n'));
    copyExampleTool(paths.toolsDir);
    const http = await startHttpFixture(['--dir', notesB, '--report', reportB], children);
    writeConnection(paths, connection({ name: 'notes', transport: 'command', command: process.execPath, args: [STDIO_SERVER, '--dir', notesA, '--report', reportA] }));
    writeConnection(paths, connection({ name: 'web', transport: 'address', url: http.url, headers: [] } as Partial<McpConnection>));

    harness = createHarness({ root, sdkConfigDir: null, queryFn: recordingQuery, secretStore: createMemorySecretStore({ 'credential:word_count.key': 'live-word-count-key-0123' }), log: () => {} });
    attachPages(harness, {});
    await harness.start();
    await harness.settle();
    const info = readServerFile(harness.paths)!;
    const send = async (text: string) =>
      (await fetch(`http://127.0.0.1:${info.port}/api/chat/message`, { method: 'POST', headers: { authorization: `Bearer ${info.token}`, 'content-type': 'application/json' }, body: JSON.stringify({ text }) })).status;
    expect(harness.catalogs.tools.toolIds()).toEqual(expect.arrayContaining(['tool:word_count', 'tool:mcp_notes', 'tool:mcp_web']));
    const m = harness.registry.create({
      name: 'access-check',
      description: 'Checks the access rule',
      triggers: [{ use: 'trigger:chat' }],
      tools: ['tool:word_count', 'tool:mcp_notes', 'tool:mcp_web'],
      context: { instructions: 'You test tools. Do exactly what the user asks, with the tools you have. Never pretend that a tool ran.' },
      signals: [],
      gates: [
        { use: 'gate:allow', for: 'action:text.count' },
        { use: 'gate:allow', for: 'action:mcp_notes.read_note' },
        { use: 'gate:allow', for: 'action:mcp_web.read_note' },
      ],
    });
    await harness.missions.changed();
    const status = await send(
      '/access_check Do these steps in order. 1. Count the words of "one two three" with count_words. ' +
        '2. Read the note todo.txt with read_note of the notes server, then with read_note of the web server. ' +
        '3. Save the count with save_count. 4. Write a note done.txt with the text "Done." with write_note of the notes server and of the web server. ' +
        'If a tool is not available to you, skip that step and name the tool in your answer.',
    );
    expect(status).toBe(202);

    const end = Date.now() + 150_000;
    while (Date.now() < end) {
      const run = harness.store.listRuns({ missionId: m.id })[0];
      if (run !== undefined && run.endedAt !== null) break;
      await new Promise((r) => setTimeout(r, 500));
    }
    const run = harness.store.listRuns({ missionId: m.id })[0];
    expect(run?.status).toBe('success');

    const hidden = ['mcp__tool_word_count__save_count', 'mcp__mcp_notes__write_note', 'mcp__mcp_web__write_note'];
    const ofRun = seen.find((s) => s.disallowed.includes('mcp__mcp_notes__write_note'));
    expect(ofRun, 'a query of the run has the operations that are off in disallowedTools').toBeDefined();
    expect(ofRun!.disallowed).toEqual(expect.arrayContaining(hidden));
    // The two servers that the user connected were given to the run.
    expect(ofRun!.added.sort()).toEqual(['mcp_notes', 'mcp_web']);
    // The list of tools that the SDK gives the model: each tool with the operations that are on,
    // and none of the operations that are off.
    const init = ofRun!.messages.find((x) => x.type === 'system' && x.subtype === 'init') as { tools: string[] } | undefined;
    expect(init?.tools).toEqual(expect.arrayContaining(['mcp__tool_word_count__count_words', 'mcp__mcp_notes__read_note', 'mcp__mcp_web__read_note']));
    for (const name of hidden) expect(init?.tools, `${name} is in the list of tools of the model`).not.toContain(name);
    // The model called the operations that are on, and never one that is off.
    const calls = toolCalls(ofRun!.messages);
    console.log(`Tools at the start: ${(init?.tools ?? []).filter((t) => t.startsWith('mcp__')).join(', ')}\nTool calls: ${calls.join(', ')}\nAnswer: ${run?.finalText ?? ''}`);
    expect(calls).toEqual(expect.arrayContaining(['mcp__tool_word_count__count_words', 'mcp__mcp_notes__read_note', 'mcp__mcp_web__read_note']));
    for (const name of hidden) expect(calls, `${name} was offered to the model`).not.toContain(name);
    // The servers saw read_note and never write_note. No approval was asked. No note was written.
    const served = (file: string) => readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l) as { event: string; tool?: string }).filter((c) => c.event === 'call').map((c) => c.tool);
    expect(served(reportA)).toEqual(['read_note']);
    expect(served(reportB)).toEqual(['read_note']);
    expect(existsSync(join(notesA, 'done.txt'))).toBe(false);
    expect(existsSync(join(notesB, 'done.txt'))).toBe(false);
    expect(harness.approvals.pending()).toEqual([]);
  }, 200_000);
});
