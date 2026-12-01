/**
 * Live test of the Google Calendar tool (§A.6). It calls the model through the machine's own Claude
 * Code sign-in, so it runs only with MISSION_AGENT_LIVE=1 and costs a little on that plan. Google is
 * the fake server of the tests on 127.0.0.1: the run never reaches the real service. A mission with
 * the Calendar tool of one account lists the events of a day, and its create_event waits for an
 * approval, which the test refuses.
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

describe.skipIf(!LIVE)('the Google Calendar tool in a real run, against the fake Google', () => {
  it('lists the events of a day, and create_event waits for the approval', async () => {
    process.env[GOOGLE_API_VARIABLE] = await fake.start();
    tmp = mkdtempSync(join(tmpdir(), 'mission-agent-live-calendar-'));
    const root = join(tmp, 'root');
    mkdirSync(root);
    const paths = pathsFor(root);
    writeFileSync(join(root, 'agent.yaml'), ['agent_name: Ada', 'model_login: subscription', 'default_model: claude-haiku-5-5', 'default_effort: low', 'keep_chat_process_ready: false', 'run_limits:', '  max_steps: 15', '  max_cost_usd: 0.5', '  max_minutes: 5', ''].join('\n'));
    const at = new Date().toISOString();
    writeAccount(paths, { google_format: GOOGLE_FORMAT, name: 'work', clientId: 'client-123.apps.googleusercontent.com', address: null, services: { calendar: 'write' }, scopes: null, signedInAt: null, endedAt: null, lastError: null, checkSeconds: 60, push: emptyPush(), createdAt: at, changedAt: at });
    fake.addEvent({ summary: 'Dentist', location: 'Via Roma 7', start: { dateTime: '2026-12-15T09:30:00+01:00' }, end: { dateTime: '2026-12-15T10:15:00+01:00' } });
    fake.addEvent({ summary: 'Budget review', start: { dateTime: '2026-12-15T14:00:00+01:00' }, end: { dateTime: '2026-12-15T15:00:00+01:00' }, attendees: [{ email: 'anna@example.com', responseStatus: 'accepted' }] });
    fake.addEvent({ summary: 'Next day', start: { dateTime: '2026-12-16T09:00:00+01:00' }, end: { dateTime: '2026-12-16T10:00:00+01:00' } });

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
    expect(harness.catalogs.tools.get('tool:calendar_work')).toBeDefined();

    const m = harness.registry.create({
      name: 'diary',
      description: 'Keeps the calendar',
      triggers: [{ use: 'trigger:chat' }],
      tools: ['tool:calendar_work'],
      context: { instructions: 'You help with the calendar. Do exactly what the user asks, with the tools you have. Never pretend that a tool ran.' },
      signals: [],
      gates: [
        { use: 'gate:allow', for: 'action:calendar_work.list_events' },
        { use: 'gate:allow', for: 'action:calendar_work.get_event' },
        { use: 'gate:require_approval', for: 'action:calendar_work.create_event' },
      ],
    });
    await harness.missions.changed();
    const status = (
      await fetch(`http://127.0.0.1:${info.port}/api/chat/message`, {
        method: 'POST',
        headers: { authorization: `Bearer ${info.token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ text: '/diary List the events of 2026-12-15 in my primary calendar with list_events and tell me their titles and start times. Then create an event "Call with Anna" on 2026-12-15 from 16:00 to 16:30 Europe/Rome time with create_event, with anna@example.com as attendee.' }),
      })
    ).status;
    expect(status).toBe(202);

    // The create_event waits for an approval. The test refuses it.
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
    expect(calls).toContain('mcp__calendar_work__list_events');
    expect(fake.requests.some((x) => x.host === 'www.googleapis.com' && x.path.endsWith('/events') && x.method === 'GET' && x.query.get('singleEvents') === 'true')).toBe(true);
    expect(run?.finalText ?? '').toContain('Dentist');
    expect(run?.finalText ?? '').toContain('Budget review');
    expect(run?.finalText ?? '').not.toContain('Next day');
    expect(asked?.action).toBe('action:calendar_work.create_event');
    expect(JSON.stringify(asked?.input)).toContain('anna@example.com');
    // Refused, so nothing was created.
    expect(fake.requests.filter((x) => x.host === 'www.googleapis.com' && x.method === 'POST' && x.path.endsWith('/events'))).toEqual([]);
  }, 200_000);
});
