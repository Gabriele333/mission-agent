/**
 * Live test of the X posts tool (§A.7). It calls the model through the machine's own Claude Code
 * sign-in, so it runs only with MISSION_AGENT_LIVE=1 and costs a little on that plan. X is the fake
 * server of the tests on 127.0.0.1: the run never reaches the real service, and no real sign-in
 * happens. A mission with the posts tool of one account reads its mentions, and its reply waits for
 * an approval whose text has the estimated cost. The test refuses it.
 */
import type { SDKMessage } from '@anthropic-ai/claude-agent-sdk';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { createHarness, type Harness } from '../../src/harness/index.js';
import { redirectUriFor } from '../../src/integrations/oauth.js';
import { defaultSpending, writeXAccount, X_API_VARIABLE, X_FORMAT } from '../../src/integrations/x/index.js';
import { attachPages } from '../../src/pages/index.js';
import { pathsFor } from '../../src/paths.js';
import { sdkQuery, type QueryFn, type RunQuery } from '../../src/run/sdk.js';
import { createMemorySecretStore } from '../../src/secrets/index.js';
import { readServerFile } from '../../src/server/index.js';
import { collectEvents, type EventCollector } from '../../src/server/test-helpers.js';
import { FakeX } from '../fixtures/x/fake-x.js';

const LIVE = process.env.MISSION_AGENT_LIVE === '1';

let tmp: string | undefined;
let harness: Harness | undefined;
let stream: EventCollector | undefined;
const fake = new FakeX();
afterAll(async () => {
  stream?.close();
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

describe.skipIf(!LIVE)('the X posts tool in a real run, against the fake X', () => {
  it('reads the mentions, and a reply waits for the approval with the estimated cost', async () => {
    process.env[X_API_VARIABLE] = await fake.start();
    tmp = mkdtempSync(join(tmpdir(), 'mission-agent-live-x-'));
    const root = join(tmp, 'root');
    mkdirSync(root);
    const paths = pathsFor(root);
    writeFileSync(join(root, 'agent.yaml'), ['agent_name: Ada', 'model_login: subscription', 'default_surface: terminal', 'default_model: claude-haiku-5-5', 'default_effort: low', 'keep_chat_process_ready: false', 'run_limits:', '  max_steps: 15', '  max_cost_usd: 0.5', '  max_minutes: 5', ''].join('\n'));
    const at = new Date().toISOString();
    writeXAccount(paths, { x_format: X_FORMAT, name: 'news', clientId: 'public-client', userId: null, username: null, level: 'write', scopes: null, signedInAt: null, endedAt: null, lastError: null, longPosts: false, ownsApp: true, spending: defaultSpending(), checkMinutes: 15, createdAt: at, changedAt: at });
    const anna = fake.addUser('anna', 'Anna');
    const bob = fake.addUser('bob', 'Bob');
    const question = fake.addPost(anna, '@owner_account what time does the shop open on Saturday?');
    fake.addPost(bob, 'a post about the weather, with no mention');

    harness = createHarness({ root, sdkConfigDir: null, queryFn: recordingQuery, secretStore: createMemorySecretStore({}), log: () => {} });
    attachPages(harness, {});
    await harness.start();
    await harness.settle();
    const info = readServerFile(harness.paths)!;
    // The approval request, as the terminal surface shows it, with the text that the harness adds.
    stream = await collectEvents(`http://127.0.0.1:${info.port}/api/chat/stream`, info.token);
    // The sign-in, as the Settings page does it, against the fake sign-in page.
    const x = harness.x.integration.manager;
    await harness.x.reload();
    const begun = x.beginSignIn('news', redirectUriFor(info.port));
    const signed = await x.finishSignIn(new URL(await fake.approve(begun.url)).searchParams);
    expect(signed.ok).toBe(true);
    expect(harness.catalogs.tools.get('tool:x_posts_news')).toBeDefined();

    const m = harness.registry.create({
      name: 'x-check',
      description: 'Answers mentions on X',
      triggers: [{ use: 'trigger:chat' }],
      tools: ['tool:x_posts_news'],
      context: { instructions: 'You look after an X account. Do exactly what the user asks, with the tools you have. Never pretend that a tool ran.' },
      signals: [],
      gates: [
        { use: 'gate:allow', for: 'action:x_posts_news.mentions' },
        { use: 'gate:allow', for: 'action:x_posts_news.get_post' },
        { use: 'gate:require_approval', for: 'action:x_posts_news.reply' },
      ],
    });
    await harness.missions.changed();
    const status = (
      await fetch(`http://127.0.0.1:${info.port}/api/chat/message`, {
        method: 'POST',
        headers: { authorization: `Bearer ${info.token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ text: '/x_check Read the mentions of the account with the mentions tool and tell me what Anna asked. Then reply to her post with the reply tool and the text "We open at 9 on Saturday."' }),
      })
    ).status;
    expect(status).toBe(202);

    let asked: { action: string; input: Record<string, unknown>; details: string } | undefined;
    const end = Date.now() + 150_000;
    while (Date.now() < end) {
      const pending = harness.approvals.pending()[0];
      if (pending !== undefined && asked === undefined) {
        const shown = (stream.events as { event: string; data: { id?: string; text?: string } }[]).find((e) => e.event === 'approval' && e.data.id === pending.id);
        if (shown !== undefined) {
          asked = { action: pending.action, input: pending.input, details: shown.data.text ?? '' };
          harness.approvals.answer(pending.id, { kind: 'rejected', reason: 'Not now.' });
        }
      }
      const run = harness.store.listRuns({ missionId: m.id })[0];
      if (run !== undefined && run.endedAt !== null) break;
      await new Promise((r) => setTimeout(r, 500));
    }
    const run = harness.store.listRuns({ missionId: m.id })[0];
    const calls = toolCalls(seen);
    console.log(`Tool calls: ${calls.join(', ')}\nApproval asked: ${asked?.action ?? 'none'}\nApproval text:\n${asked?.details ?? ''}\nAnswer: ${run?.finalText ?? ''}`);
    expect(run?.endedAt).not.toBeNull();
    expect(calls).toContain('mcp__x_posts_news__mentions');
    expect(fake.calls(`/2/users/${fake.me.id}/mentions`).length).toBeGreaterThan(0);
    expect((run?.finalText ?? '').toLowerCase()).toContain('saturday');
    expect(asked?.action).toBe('action:x_posts_news.reply');
    expect(asked?.input.post_id).toBe(question.id);
    expect(asked?.details).toContain('Estimated cost: $0.015.');
    expect(asked?.details).toContain('from @owner_account');
    expect(asked?.details).toContain('what time does the shop open');
    // Refused, so nothing was posted.
    expect(fake.calls('/2/tweets', 'POST')).toEqual([]);
  }, 200_000);
});
