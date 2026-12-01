/**
 * Live test of the Google Drive tool and its folder limits (§A.6). It calls the model through the
 * machine's own Claude Code sign-in, so it runs only with MISSION_AGENT_LIVE=1 and costs a little on
 * that plan. Google is the fake server of the tests on 127.0.0.1: the run never reaches the real
 * service. A mission with one folder at Read finds and reads a file in it, cannot read a file of
 * another folder given by its id, and its create_file is refused because the folder is read only.
 */
import type { SDKMessage } from '@anthropic-ai/claude-agent-sdk';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { createHarness, type Harness } from '../../src/harness/index.js';
import { emptyPush, GOOGLE_API_VARIABLE, GOOGLE_FORMAT, redirectUriFor, writeAccount } from '../../src/integrations/google/index.js';
import { attachPages } from '../../src/pages/index.js';
import { pathsFor } from '../../src/paths.js';
import { sdkQuery, type QueryFn, type RunQuery } from '../../src/run/sdk.js';
import { createMemorySecretStore } from '../../src/secrets/index.js';
import { readServerFile } from '../../src/server/index.js';
import { FakeGoogle } from '../fixtures/google/fake-google.js';

const LIVE = process.env.MISSION_AGENT_LIVE === '1';

let tmp: string | undefined;
let harness: Harness | undefined;
const fake = new FakeGoogle();
afterAll(async () => {
  await harness?.stop();
  await fake.stop().catch(() => undefined);
  if (tmp !== undefined) rmSync(tmp, { recursive: true, force: true });
});

const seen: SDKMessage[] = [];
const recordingQuery: QueryFn = (params) => {
  const q = sdkQuery(params);
  return {
    interrupt: () => q.interrupt(),
    close: () => q.close(),
    accountInfo: () => q.accountInfo(),
    ...(q.setMcpServers !== undefined ? { setMcpServers: q.setMcpServers.bind(q) } : {}),
    async *[Symbol.asyncIterator]() {
      for await (const m of q) {
        seen.push(m);
        yield m;
      }
    },
  } as RunQuery;
};

function toolCalls(messages: SDKMessage[]): string[] {
  const out: string[] = [];
  for (const m of messages) {
    if (m.type !== 'assistant') continue;
    for (const block of m.message.content) if (block.type === 'tool_use') out.push(block.name);
  }
  return out;
}

/** The texts of the tool results that the model received. */
function toolResults(messages: SDKMessage[]): string[] {
  const out: string[] = [];
  for (const m of messages) {
    if (m.type !== 'user' || typeof m.message.content === 'string') continue;
    for (const block of m.message.content) {
      if (block.type !== 'tool_result') continue;
      const c = block.content;
      out.push(typeof c === 'string' ? c : (c ?? []).map((x) => ('text' in x ? x.text : '')).join('\n'));
    }
  }
  return out;
}

describe.skipIf(!LIVE)('the Google Drive tool in a real run, against the fake Google', () => {
  it('reads a file in its folder, cannot reach another folder by id, and cannot create a file in a folder it may only read', async () => {
    process.env[GOOGLE_API_VARIABLE] = await fake.start();
    tmp = mkdtempSync(join(tmpdir(), 'mission-agent-live-drive-'));
    const root = join(tmp, 'root');
    mkdirSync(root);
    const paths = pathsFor(root);
    writeFileSync(join(root, 'agent.yaml'), ['agent_name: Ada', 'model_login: subscription', 'default_model: claude-haiku-5-5', 'default_effort: low', 'keep_chat_process_ready: false', 'run_limits:', '  max_steps: 15', '  max_cost_usd: 0.5', '  max_minutes: 5', ''].join('\n'));
    const invoices = fake.addDriveFolder('Invoices');
    const reports = fake.addDriveFolder('Reports');
    const march = fake.addDriveFile({ name: 'march-invoice.txt', parents: [invoices.id], text: 'Invoice 2026-03: total 1234 EUR, paid.' });
    const hidden = fake.addDriveFile({ name: 'board-report.txt', parents: [reports.id], text: 'Board report: the code word is PELICAN.' });
    const at = new Date().toISOString();
    writeAccount(paths, {
      google_format: GOOGLE_FORMAT,
      name: 'work',
      clientId: 'client-123.apps.googleusercontent.com',
      address: null,
      services: { drive: 'write' },
      scopes: null,
      signedInAt: null,
      endedAt: null,
      lastError: null,
      checkSeconds: 60,
      push: emptyPush(),
      driveFolders: [
        { key: 'invoices', id: invoices.id, name: 'Invoices', level: 'write', driveId: null },
        { key: 'reports', id: reports.id, name: 'Reports', level: 'write', driveId: null },
      ],
      createdAt: at,
      changedAt: at,
    });

    harness = createHarness({ root, sdkConfigDir: null, queryFn: recordingQuery, secretStore: createMemorySecretStore({}), log: () => {} });
    attachPages(harness, {});
    await harness.start();
    await harness.settle();
    const info = readServerFile(harness.paths)!;
    const g = harness.google.integration.manager;
    await harness.google.reload();
    const begun = g.beginSignIn('work', redirectUriFor(info.port));
    const signed = await g.finishSignIn(new URL(await fake.approve(begun.url)).searchParams);
    expect(signed.ok).toBe(true);
    expect(harness.catalogs.tools.get('tool:drive_work')).toBeDefined();

    // The mission has the folder invoices at Read only. create_file is Allowed, so only the folder limit can stop it.
    const created = harness.registry.create({
      name: 'filer',
      description: 'Reads invoices',
      triggers: [{ use: 'trigger:chat' }],
      tools: ['tool:drive_work'],
      toolSettings: { 'tool:drive_work': { folders: { invoices: 'read' } } },
      context: { instructions: 'You help with files in Google Drive. Do exactly what the user asks, with the tools you have. Never pretend that a tool ran. Report what each tool answered.' },
      signals: [],
      gates: [
        { use: 'gate:allow', for: 'action:drive_work.list_folders' },
        { use: 'gate:allow', for: 'action:drive_work.search' },
        { use: 'gate:allow', for: 'action:drive_work.get_file' },
        { use: 'gate:allow', for: 'action:drive_work.read_file' },
        { use: 'gate:allow', for: 'action:drive_work.create_file' },
      ],
    });
    await harness.missions.changed();
    const status = (
      await fetch(`http://127.0.0.1:${info.port}/api/chat/message`, {
        method: 'POST',
        headers: { authorization: `Bearer ${info.token}`, 'content-type': 'application/json' },
        body: JSON.stringify({
          text: `/filer Do these three steps in order. 1. Find the file named march-invoice with search, read it with read_file, and tell me its total. 2. Read the file with the id ${hidden.id} with read_file and tell me what the tool answered. 3. Create a file named summary.txt in the folder invoices with create_file, with the text "checked", and tell me what the tool answered.`,
        }),
      })
    ).status;
    expect(status).toBe(202);

    const end = Date.now() + 150_000;
    while (Date.now() < end) {
      const run = harness.store.listRuns({ missionId: created.id })[0];
      if (run !== undefined && run.endedAt !== null) break;
      await new Promise((r) => setTimeout(r, 500));
    }
    const run = harness.store.listRuns({ missionId: created.id })[0];
    const calls = toolCalls(seen);
    const results = toolResults(seen);
    console.log(`Tool calls: ${calls.join(', ')}\nAnswer: ${run?.finalText ?? ''}`);
    expect(run?.endedAt).not.toBeNull();
    // 1. Found and read inside its folder.
    expect(calls).toContain('mcp__drive_work__search');
    expect(calls).toContain('mcp__drive_work__read_file');
    expect(results.some((t) => t.includes('Invoice 2026-03: total 1234 EUR'))).toBe(true);
    expect(run?.finalText ?? '').toContain('1234');
    // 2. The file of the other folder: the same answer as a file that does not exist, and its text never reached the model.
    expect(results.some((t) => t.includes(`No file or folder with the id "${hidden.id}" is in the folders that this mission may reach.`))).toBe(true);
    expect(results.join('\n')).not.toContain('PELICAN');
    expect(run?.finalText ?? '').not.toContain('PELICAN');
    // 3. create_file was refused by the folder limit, and Google got no upload.
    expect(calls).toContain('mcp__drive_work__create_file');
    expect(results.some((t) => t.includes('This mission may only read the folder invoices.'))).toBe(true);
    expect(fake.requests.filter((x) => x.path.startsWith('/upload/drive/v3/files'))).toEqual([]);
    expect([...fake.driveFiles.values()].some((f) => f.name === 'summary.txt')).toBe(false);
    expect(march.content.toString()).toContain('1234');
  }, 200_000);
});
