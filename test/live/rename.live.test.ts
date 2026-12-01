/**
 * Live test of a rename (§A.4). It calls the model through the machine's own Claude Code sign-in,
 * so it runs only with MISSION_AGENT_LIVE=1 and costs a little on that plan.
 * A mission is told a random word in one run. The mission is renamed, so its folder moves. The
 * next run resumes the same conversation in the new folder and must say the word.
 */
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { randomInt } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createHarness, type Harness } from '../../src/harness/index.js';
import { createMemorySecretStore } from '../../src/secrets/index.js';
import { waitFor } from '../../src/server/test-helpers.js';

const MODEL = 'claude-haiku-5-5';
const WAIT_MS = 150_000;

let tmp: string;
let root: string;
let harness: Harness;
let id: string;
const logs: string[] = [];
/** A made-up word of eight letters that the model cannot guess. */
const WORD = Array.from({ length: 8 }, () => 'bcdfghjklmnpqrstvwxz'[randomInt(20)]).join('');

beforeAll(async () => {
  tmp = mkdtempSync(join(tmpdir(), 'mission-agent-live-rename-'));
  root = join(tmp, 'root');
  mkdirSync(root);
  writeFileSync(
    join(root, 'agent.yaml'),
    [
      'agent_name: Ada',
      'model_login: subscription',
      'default_surface: terminal',
      `default_model: ${MODEL}`,
      `triage_model: ${MODEL}`,
      'default_effort: low',
      'run_limits:',
      '  max_steps: 10',
      '  max_cost_usd: 0.3',
      '  max_minutes: 5',
      '',
    ].join('\n'),
  );
  harness = createHarness({ root, sdkConfigDir: null, secretStore: createMemorySecretStore(), log: (t) => logs.push(t) });
  await harness.start();
  id = harness.registry.create({
    name: 'word-keeper',
    description: 'Keeps a word for a test',
    triggers: [{ use: 'trigger:chat' }, { use: 'trigger:cron', at: '0 7 * * *' }],
    tools: [],
    context: { instructions: 'You are a test mission. Do exactly what each event asks. Never write or edit a file.\n' },
    signals: [],
    gates: [],
  }).id;
}, 60_000);

afterAll(async () => {
  await harness?.stop();
  if (logs.length > 0) console.log(`Harness log:\n${logs.join('\n')}`);
  rmSync(tmp, { recursive: true, force: true });
});

async function run(summary: string): Promise<string> {
  const before = harness.store.listRuns({ missionId: id }).length;
  harness.handleEvent(id, { triggerId: 'trigger:cron', key: `live-${Date.now()}`, time: new Date().toISOString(), summary, data: {} });
  await waitFor(() => harness.store.listRuns({ missionId: id }).length > before, 'the logbook row', WAIT_MS);
  await harness.settle();
  const row = harness.store.listRuns({ missionId: id })[0];
  expect(row?.status).toBe('success');
  return row?.finalText ?? '';
}

describe('a rename with the real model', () => {
  it('keeps the conversation of the mission when its folder moves', async () => {
    await run(`Remember this word for the next run: ${WORD}. Do not write it to any file. Answer only with OK.`);
    const session = harness.store.getSession(id);
    expect(session).toBeDefined();
    // The word is in no file of the mission: the next run can know it only from the conversation.
    const memory = join(root, 'missions', 'word-keeper', 'memory');
    expect(readdirSync(memory)).toEqual(['MEMORY.md']);
    expect(readFileSync(join(memory, 'MEMORY.md'), 'utf8')).not.toContain(WORD);

    harness.registry.edit(id, { name: 'word-holder' });
    await waitFor(() => existsSync(join(root, 'missions', 'word-holder', 'manifest.yaml')), 'the moved folder', 10_000);
    expect(existsSync(join(root, 'missions', 'word-keeper'))).toBe(false);

    const text = await run('What is the word that you were told to remember in the previous run? Answer only with the word. Do not read any file.');
    // The session first, with the answer in the message: a new conversation would explain a missing word.
    expect(harness.store.getSession(id), `the answer was: ${text}`).toBe(session);
    expect(text.toLowerCase()).toContain(WORD);
  });
});
