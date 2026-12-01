/**
 * Live test of the Gmail tool (§A.6). It calls the model through the machine's own Claude Code
 * sign-in, so it runs only with MISSION_AGENT_LIVE=1 and costs a little on that plan. Google is the
 * fake server of the tests on 127.0.0.1: the run never reaches the real service. A mission with the
 * Gmail tool of one account finds a mail and reads it, and its send waits for an approval, which the
 * test refuses.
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

describe.skipIf(!LIVE)('the Gmail tool in a real run, against the fake Google', () => {
  it('finds and reads a mail, and a send waits for the approval', async () => {
    process.env[GOOGLE_API_VARIABLE] = await fake.start();
    tmp = mkdtempSync(join(tmpdir(), 'mission-agent-live-gmail-'));
    const root = join(tmp, 'root');
    mkdirSync(root);
    const paths = pathsFor(root);
    writeFileSync(join(root, 'agent.yaml'), ['agent_name: Ada', 'model_login: subscription', 'default_model: claude-haiku-5-5', 'default_effort: low', 'keep_chat_process_ready: false', 'run_limits:', '  max_steps: 15', '  max_cost_usd: 0.5', '  max_minutes: 5', ''].join('\n'));
    const at = new Date().toISOString();
    writeAccount(paths, { google_format: GOOGLE_FORMAT, name: 'work', clientId: 'client-123.apps.googleusercontent.com', address: null, services: { gmail: 'write' }, scopes: null, signedInAt: null, endedAt: null, lastError: null, checkSeconds: 60, push: emptyPush(), createdAt: at, changedAt: at });
    fake.receive({ from: 'Anna <anna@example.com>', subject: 'Invoice 42', text: 'Hello,\nthe total of invoice 42 is 317 euros.\nAnna' });
    fake.receive({ from: 'bob@example.org', subject: 'Lunch', text: 'Noon?' });

    harness = createHarness({ root, sdkConfigDir: null, queryFn: recordingQuery, secretStore: createMemorySecretStore({}), log: () => {} });
    attachPages(harness, {});
    await harness.start();
    await harness.settle();
    const info = readServerFile(harness.paths)!;
    // The sign-in, as the Settings page does it, against the fake sign-in page.
    const g = harness.google.integration.manager;
    await harness.google.reload();
    const begun = g.beginSignIn('work', redirectUriFor(info.port));
    const signed = await g.finishSignIn(new URL(await fake.approve(begun.url)).searchParams);
    expect(signed.ok).toBe(true);
    expect(harness.catalogs.tools.get('tool:gmail_work')).toBeDefined();

    const m = harness.registry.create({
      name: 'mail-check',
      description: 'Reads mail',
      triggers: [{ use: 'trigger:chat' }],
      tools: ['tool:gmail_work'],
      context: { instructions: 'You help with mail. Do exactly what the user asks, with the tools you have. Never pretend that a tool ran.' },
      signals: [],
      gates: [
        { use: 'gate:allow', for: 'action:gmail_work.search' },
        { use: 'gate:allow', for: 'action:gmail_work.read_message' },
        { use: 'gate:require_approval', for: 'action:gmail_work.send' },
      ],
    });
    await harness.missions.changed();
    const status = (
      await fetch(`http://127.0.0.1:${info.port}/api/chat/message`, {
        method: 'POST',
        headers: { authorization: `Bearer ${info.token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ text: '/mail_check Search the mail for the invoice from Anna, read it with read_message, and tell me its total. Then send a short reply to anna@example.com that says "Thanks, received." with send.' }),
      })
    ).status;
    expect(status).toBe(202);

    // The send waits for an approval. The test refuses it.
    let asked: { action: string; input: Record<string, unknown> } | undefined;
    const end = Date.now() + 150_000;
    while (Date.now() < end) {
      const pending = harness.approvals.pending()[0];
      if (pending !== undefined && asked === undefined) {
        asked = { action: pending.action, input: pending.input };
        harness.approvals.answer(pending.id, { kind: 'rejected', reason: 'Not now.' });
      }
      const run = harness.store.listRuns({ missionId: m.id })[0];
      if (run !== undefined && run.endedAt !== null) break;
      await new Promise((r) => setTimeout(r, 500));
    }
    const run = harness.store.listRuns({ missionId: m.id })[0];
    const calls = toolCalls(seen);
    console.log(`Tool calls: ${calls.join(', ')}\nApproval asked: ${asked?.action ?? 'none'}\nAnswer: ${run?.finalText ?? ''}`);
    expect(run?.endedAt).not.toBeNull();
    expect(calls).toEqual(expect.arrayContaining(['mcp__gmail_work__search', 'mcp__gmail_work__read_message']));
    expect(fake.requests.some((x) => x.host === 'gmail.googleapis.com' && /\/messages\/m\d+$/.test(x.path) && x.query.get('format') === 'full')).toBe(true);
    expect(run?.finalText ?? '').toContain('317');
    expect(asked?.action).toBe('action:gmail_work.send');
    expect(asked?.input.to).toEqual(expect.arrayContaining([expect.stringContaining('anna@example.com')]));
    // Refused, so nothing was sent.
    expect(fake.calls('gmail.googleapis.com', '/gmail/v1/users/me/messages/send')).toEqual([]);
  }, 200_000);
});
