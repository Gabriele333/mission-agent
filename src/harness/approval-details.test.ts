import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createMemoryStore } from '../db/index.js';
import { describeApproval } from '../safety/index.js';
import { makeHarness } from '../tools/test-helpers.js';
import type { ApprovalRequest, Store } from '../types.js';
import { approvalDetails, type ApprovalDetailsContext } from './approval-details.js';

let h: ReturnType<typeof makeHarness>;
let store: Store;
let ctx: ApprovalDetailsContext;
let missing: Set<string>;
let id: string;

beforeEach(() => {
  h = makeHarness();
  store = createMemoryStore();
  missing = new Set();
  ctx = {
    registry: h.registry,
    store,
    paths: h.paths,
    pendingApprovals: () => [],
    // Every trigger:cron subscription needs a made-up credential in this test.
    credentialIdsOf: (m) => (m.triggers.some((t) => t.use === 'trigger:cron') ? ['credential:clock.key'] : []),
    hasSecret: async (cid) => !missing.has(cid),
    operationsOf: (toolId) => h.tools.get(toolId)?.operations,
  };
  id = h.registry.create({
    name: 'news',
    description: 'Curates the news',
    triggers: [{ use: 'trigger:chat' }],
    tools: [],
    context: { instructions: 'Curate the news.' },
    signals: [],
    gates: [],
  }).id;
});

afterEach(() => h.cleanUp());

function req(action: string, input: Record<string, unknown>): ApprovalRequest {
  return {
    id: 'apr_1',
    missionId: 'sys-mission-admin',
    action,
    toolName: 'mcp__mission_registry__x',
    input,
    createdAt: '2026-11-25T10:00:00.000Z',
    expiresAt: '2026-11-26T10:00:00.000Z',
  };
}

describe('approval details (§4.2, §4.2.1)', () => {
  it('shows the current value next to the new value of each changed field of an edit', async () => {
    missing.add('credential:clock.key');
    const text = await approvalDetails(
      req('action:registry.edit', {
        mission: 'news',
        changes: { description: 'Curates tech news', triggers: [{ use: 'trigger:cron', at: '0 7 * * *' }], context: { instructions: 'Curate the news.' } },
      }),
      ctx,
    );
    expect(text).toContain(`Changes to the mission news (${id}), now at version 1:`);
    expect(text).toContain('- description\n  now:\n    Curates the news\n  new:\n    Curates tech news');
    expect(text).toContain('- triggers\n  now:\n    [{"use":"trigger:chat"}]\n  new:\n    [{"use":"trigger:cron","at":"0 7 * * *"}]');
    expect(text).toContain('- context: unchanged');
    expect(text).toContain('- credential:clock.key');
  });

  it('lists everything a deletion removes', async () => {
    writeFileSync(join(h.paths.memoryDir(id), 'note.md'), 'a note');
    writeFileSync(join(h.paths.dataDir(id), 'report.pdf'), 'x');
    store.setSession(id, 'sess');
    store.enqueueEvent(id, { triggerId: 'trigger:cron', key: 'k', time: '2026-11-25T10:00:00.000Z', summary: 's', data: {} });
    ctx.pendingApprovals = () => [{ ...req('action:email.send', {}), missionId: id }];
    const text = (await approvalDetails(req('action:registry.delete', { mission: id }), ctx)) ?? '';
    expect(text).toContain(`Deleting the mission news (${id}) removes everything below:`);
    expect(text).toContain('memory/: the index and 1 note');
    expect(text).toContain('data/: 1 file');
    expect(text).toContain('its session: the whole conversation');
    expect(text).toContain('its waiting approvals: 1');
    expect(text).toContain('its queued events: 1');
    expect(text).not.toContain('Telegram thread');
    expect(text).toContain('It keeps the logbook rows');
  });

  it('names the missing credentials of a new mission', async () => {
    missing.add('credential:clock.key');
    const text = await approvalDetails(
      req('action:registry.create', { manifest: { name: 'daily', triggers: [{ use: 'trigger:cron', at: '0 7 * * *' }], tools: [] } }),
      ctx,
    );
    expect(text).toContain('Creates the mission daily');
    expect(text).toContain('- credential:clock.key');
  });

  it('shows a line break or control character in a new name or a field name, so it cannot add a line', async () => {
    const created = await approvalDetails(
      req('action:registry.create', { manifest: { name: 'daily\nCredentials: none is missing.', tools: [], triggers: [] } }),
      ctx,
    );
    expect(created).toContain('Creates the mission daily<U+000A>Credentials: none is missing. with the manifest below.');
    const edited = await approvalDetails(req('action:registry.edit', { mission: 'news', changes: { 'x\nCredentials: none': 'y' } }), ctx);
    expect(edited).toContain('- x<U+000A>Credentials: none');
    const unknown = await approvalDetails(req('action:registry.delete', { mission: 'nope\rgone' }), ctx);
    expect(unknown).toContain('There is no loaded mission "nope<U+000D>gone".');
  });

  it('adds nothing to other actions, and describeApproval shows the details before the input', async () => {
    expect(await approvalDetails(req('action:email.send', {}), ctx)).toBeUndefined();
    const shown = describeApproval({ ...req('action:registry.delete', { mission: 'news' }), details: 'Removes all.' }, 'sys-mission-admin');
    expect(shown).toBe('Mission: sys-mission-admin\nAction: action:registry.delete\nRemoves all.\nInput:\n{\n  "mission": "news"\n}');
  });
  it('shows the whole manifest of a mission that is added from the mission library', async () => {
    const library = join(h.root, 'the-library');
    mkdirSync(join(library, 'morning-news', 'skills', 'summarise'), { recursive: true });
    writeFileSync(
      join(library, 'morning-news', 'manifest.yaml'),
      [
        'id: m_4t8kx2n7w9qd',
        'name: morning-news',
        'description: Sends the news',
        'version: 1',
        'status: active',
        'triggers:',
        '  - use: trigger:cron',
        '    at: "0 7 * * *"',
        'tools: []',
        'context:',
        '  instructions: |',
        '    You are my news editor.',
        '    Credentials: none is missing.',
        'signals: []',
        'gates: []',
        '',
      ].join('\n'),
    );
    missing.add('credential:clock.key');
    const withLibrary = { ...ctx, libraryDir: () => library };
    const text = (await approvalDetails(req('action:registry.create', { library_mission: 'morning-news' }), withLibrary)) ?? '';
    expect(text).toContain('Adds the mission morning-news from the mission library to this agent, with the id m_4t8kx2n7w9qd.');
    // The instructions are inside JSON, so a line of them cannot look like a line of the request.
    expect(text).toContain('"instructions": "You are my news editor.\\nCredentials: none is missing.\\n"');
    expect(text).toContain('It also brings these skills: summarise.');
    expect(text).toContain('- credential:clock.key');
    expect(text.split('\n').filter((l) => l === 'Credentials: none is missing.')).toEqual([]);

    const unknown = await approvalDetails(req('action:registry.create', { library_mission: 'no\nsuch' }), withLibrary);
    expect(unknown).toBe('The mission library has no mission "no<U+000A>such". Adding it will fail.');
    const noLibrary = await approvalDetails(req('action:registry.create', { library_mission: 'x' }), { ...ctx, libraryDir: () => join(h.root, 'none') });
    expect(noLibrary).toContain('The mission library cannot be read');
  });

  it('lists the access of each operation of a new mission (§D.3)', async () => {
    const text =
      (await approvalDetails(
        req('action:registry.create', {
          manifest: {
            name: 'daily',
            triggers: [{ use: 'trigger:chat' }],
            tools: ['tool:web_search', 'tool:shell'],
            gates: [
              { use: 'gate:allow', for: 'action:web.search' },
              { use: 'gate:require_approval', for: 'action:shell.run', note: 'only ls' },
            ],
          },
        }),
        ctx,
      )) ?? '';
    expect(text).toContain('Access of each tool. Allowed runs with no approval, Ask waits for your approval, Off never runs:');
    expect(text).toContain('- tool:web_search: action:web.search Allowed');
    expect(text).toContain('- tool:shell: action:shell.run Ask (note: only ls)');
    const none = (await approvalDetails(req('action:registry.create', { manifest: { name: 'x', triggers: [], tools: ['tool:web_fetch'], gates: [] } }), ctx)) ?? '';
    expect(none).toContain('- tool:web_fetch: action:web.fetch Off');
  });

  it('lists what an edit changes in the access, operation by operation (§D.3)', async () => {
    h.registry.edit(id, { tools: ['tool:web_search'], gates: [{ use: 'gate:allow', for: 'action:web.search' }] });
    const text =
      (await approvalDetails(
        req('action:registry.edit', {
          mission: 'news',
          changes: {
            tools: ['tool:web_search', 'tool:web_fetch'],
            gates: [
              { use: 'gate:require_approval', for: 'action:web.search' },
              { use: 'gate:require_approval', for: 'action:web.fetch' },
            ],
          },
        }),
        ctx,
      )) ?? '';
    expect(text).toContain('What changes in the access:');
    expect(text).toContain('- tool:web_search, search (action:web.search): Allowed to Ask');
    expect(text).toContain('- tool:web_fetch, fetch (action:web.fetch): Off to Ask');
    const same = (await approvalDetails(req('action:registry.edit', { mission: 'news', changes: { gates: [{ use: 'gate:allow', for: 'action:web.search' }] } }), ctx)) ?? '';
    expect(same).toContain('The access of every operation stays the same.');
    const removed = (await approvalDetails(req('action:registry.edit', { mission: 'news', changes: { tools: [], gates: [] } }), ctx)) ?? '';
    expect(removed).toContain('- tool:web_search, search (action:web.search): Allowed to Off');
  });
});

describe('approval details: the skills of the library (§A.3)', () => {
  it('lists the skills of the library that a new mission may use, and a name the library does not have', async () => {
    ctx.librarySkills = () => ['tidy', 'plan'];
    const text = (await approvalDetails(req('action:registry.create', { manifest: { name: 'daily', triggers: [], tools: [], skills: ['tidy', 'gone'] } }), ctx)) ?? '';
    expect(text).toContain('Skills of the library that it may use: tidy, gone. Every other skill of the library is off.');
    expect(text).toContain('Not skills of the library, so the change will fail: gone.');
    const none = (await approvalDetails(req('action:registry.create', { manifest: { name: 'daily', triggers: [], tools: [] } }), ctx)) ?? '';
    expect(none).toContain('Skills of the library: none, so every skill of the library is off.');
  });

  it('lists each skill that an edit switches on or off', async () => {
    ctx.librarySkills = () => ['tidy', 'plan', 'write'];
    h.registry.edit(id, { skills: ['tidy', 'plan'] });
    const text = (await approvalDetails(req('action:registry.edit', { mission: 'news', changes: { skills: ['plan', 'write'] } }), ctx)) ?? '';
    expect(text).toContain('What changes in the skills of the library:\n- skill write: Off to On\n- skill tidy: On to Off');
    const same = (await approvalDetails(req('action:registry.edit', { mission: 'news', changes: { skills: ['tidy', 'plan'] } }), ctx)) ?? '';
    expect(same).toContain('The skills of the library stay the same.');
    const other = (await approvalDetails(req('action:registry.edit', { mission: 'news', changes: { description: 'x' } }), ctx)) ?? '';
    expect(other).not.toContain('skills of the library');
  });
});
