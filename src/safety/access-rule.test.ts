import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { defaultConfig, initRootFolder } from '../config/index.js';
import { convertLegacy } from '../manifest/access.js';
import { CHAT_MANIFEST, MISSION_ADMIN_MANIFEST } from '../manifest/system.js';
import { pathsFor } from '../paths.js';
import { builtinTools, createToolCatalog } from '../tools/index.js';
import { mcpToolDefinition, MCP_FORMAT, type McpConnection } from '../tools/mcp/index.js';
import { declaredOwnTools } from '../tools/own/index.js';
import { copyExampleTool } from '../tools/own/test-helpers.js';
import { chatTrigger, cronTrigger } from '../triggers/index.js';
import type { GateDecision, GateKind, GateRule, Manifest, ToolCatalog, ToolDefinition } from '../types.js';
import { createGate, offMessage } from './gate.js';
import { createGate029 } from './test-helpers.js';

/**
 * The access rule of §D.3: Off, Ask and Allowed for each operation, and the conversion of a legacy
 * manifest, which must give the same decision as version 0.2.9 for every operation.
 */

const tmp = mkdtempSync(join(tmpdir(), 'access-rule-'));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));
const paths = pathsFor(join(tmp, 'root'));
initRootFolder(paths);
const config = defaultConfig('Ada');

// The catalog of a real harness: the tools that come with it, an own tool and a connected MCP server.
copyExampleTool(paths.toolsDir);
const triggers = [cronTrigger, chatTrigger];
let catalog: ToolCatalog;
const builtin = builtinTools({ paths, config: () => config, catalog: () => catalog, triggers: () => triggers });
const own = declaredOwnTools(paths, builtin.flatMap((t) => (t.id === undefined ? [] : [t.id])));
const connection: McpConnection = {
  mcp_format: MCP_FORMAT,
  name: 'notes',
  enabled: true,
  transport: 'command',
  command: '/usr/local/bin/notes-server',
  args: [],
  env: [],
  tools: [
    { name: 'read_note', description: 'Reads a note.', inputSchema: null, readOnlyHint: true, effect: 'read' },
    { name: 'write_note', description: 'Writes a note.', inputSchema: null, readOnlyHint: false, effect: 'change' },
  ],
  toolsReadAt: '2026-11-28T10:00:00.000Z',
  readError: null,
  readTriedAt: null,
  createdAt: '2026-11-28T10:00:00.000Z',
  changedAt: '2026-11-28T10:00:00.000Z',
};
const mcp = mcpToolDefinition(connection, { home: () => tmp });
catalog = createToolCatalog([...builtin, ...own, mcp]);

const gate = createGate({ paths, config: () => config, catalog });
const old = createGate029({ paths, config: () => config, catalog });

const USER_ID = 'm_k7q3zp2xw9ha';

function mission(over: Partial<Manifest>): Manifest {
  return {
    id: USER_ID,
    name: 'test-mission',
    description: 'A test mission',
    version: 1,
    status: 'active',
    triggers: [{ use: 'trigger:chat' }],
    tools: [],
    context: { instructions: 'Test.' },
    signals: [],
    gates: [],
    ...over,
  };
}

/** A call of an operation, with an input that each kind of tool accepts. */
function call(toolName: string) {
  const input = toolName === 'Bash' ? { command: 'ls -la' } : toolName === 'WebSearch' ? { query: 'x' } : toolName === 'WebFetch' ? { url: 'https://example.com' } : {};
  return { toolName, input, toolUseId: 't1' };
}

/** The decision without the wording of a refusal: two gates may word an Off differently. */
function shape(d: GateDecision): unknown {
  if (d.decision === 'deny') return { decision: 'deny' };
  return d;
}

/** Every tool with an id, with the missions that may list it. */
function toolsWithId(): ToolDefinition[] {
  return catalog.toolIds().map((id) => catalog.get(id) as ToolDefinition);
}

describe('the three states under format 2 (§D.3)', () => {
  const ops = { search: 'mcp__mcp_notes__read_note', write: 'mcp__mcp_notes__write_note' };

  it('runs an Allowed operation, asks for an Ask operation with its note, and refuses an Off one', () => {
    const m = mission({
      format: 2,
      tools: ['tool:mcp_notes'],
      gates: [
        { use: 'gate:allow', for: 'action:mcp_notes.read_note' },
        { use: 'gate:require_approval', for: 'action:mcp_notes.write_note', note: 'ask me first' },
      ],
    });
    expect(gate.check(call(ops.search), m)).toEqual({ decision: 'allow' });
    expect(gate.check(call(ops.write), m)).toEqual({ decision: 'ask', action: 'action:mcp_notes.write_note', note: 'ask me first' });
    const denied = mission({ ...m, gates: [{ use: 'gate:deny', for: 'action:mcp_notes.read_note', note: 'never' }] });
    expect(gate.check(call(ops.search), denied)).toEqual({ decision: 'deny', message: offMessage('action:mcp_notes.read_note') });
  });

  it('refuses an operation with no gate, whatever its mark, and every operation of a tool that is not listed', () => {
    const listed = mission({ format: 2, tools: ['tool:mcp_notes'] });
    for (const name of [ops.search, ops.write]) {
      const d = gate.check(call(name), listed);
      expect(d.decision).toBe('deny');
      if (d.decision === 'deny') expect(d.message).toMatch(/this mission has no access to it\. The user can switch it on in the Settings page\.$/);
    }
    const unlisted = mission({ format: 2, tools: [], gates: [{ use: 'gate:allow', for: 'action:mcp_notes.read_note' }] });
    expect(gate.check(call(ops.search), unlisted).decision).toBe('deny');
    // The same for a tool of the harness and an own tool.
    const web = mission({ format: 2, tools: ['tool:web_search', 'tool:word_count'] });
    expect(gate.check(call('WebSearch'), web).decision).toBe('deny');
    expect(gate.check(call('mcp__tool_word_count__count_words'), web).decision).toBe('deny');
  });

  it('lets the message tool and the delete tool run with no gate, and holds a gate on their action', () => {
    const m = mission({ format: 2 });
    expect(gate.check(call('mcp__harness__send_message'), m)).toEqual({ decision: 'allow' });
    const asked = mission({ format: 2, gates: [{ use: 'gate:require_approval', for: 'action:message.send' }] });
    expect(gate.check(call('mcp__harness__send_message'), asked)).toEqual({ decision: 'ask', action: 'action:message.send' });
    const denied = mission({ format: 2, gates: [{ use: 'gate:deny', for: 'action:message.send' }] });
    expect(gate.check(call('mcp__harness__send_message'), denied).decision).toBe('deny');
  });

  it('turns the shell off with no gate, and asks for every command when it is on, even with gate:allow', () => {
    expect(gate.check(call('Bash'), mission({ format: 2, tools: ['tool:shell'] })).decision).toBe('deny');
    expect(gate.check(call('Bash'), mission({ format: 2, gates: [{ use: 'gate:allow', for: 'action:shell.run' }] })).decision).toBe('deny');
    for (const use of ['gate:allow', 'gate:require_approval'] as GateKind[]) {
      const m = mission({ format: 2, tools: ['tool:shell'], gates: [{ use, for: 'action:shell.run' }] });
      expect(gate.check(call('Bash'), m)).toEqual({ decision: 'ask', action: 'action:shell.run', note: 'ls -la' });
    }
    const denied = mission({ format: 2, tools: ['tool:shell'], gates: [{ use: 'gate:deny', for: 'action:shell.run' }] });
    expect(gate.check(call('Bash'), denied).decision).toBe('deny');
  });

  it('turns a registry action off with no gate, and asks for it when it is on, even with gate:allow', () => {
    const base = { ...MISSION_ADMIN_MANIFEST, gates: [] as GateRule[] };
    expect(gate.check(call('mcp__mission_registry__create_mission'), base).decision).toBe('deny');
    expect(gate.check(call('mcp__mission_registry__list_missions'), base).decision).toBe('deny');
    for (const use of ['gate:allow', 'gate:require_approval'] as GateKind[]) {
      const m = { ...base, gates: [{ use, for: 'action:registry.create' }] };
      expect(gate.check(call('mcp__mission_registry__create_mission'), m)).toEqual({ decision: 'ask', action: 'action:registry.create' });
      // Adding a mission of the library is the create action too.
      expect(gate.check(call('mcp__mission_registry__add_library_mission'), m)).toEqual({ decision: 'ask', action: 'action:registry.create' });
    }
    // The reserved tool stays refused to another mission, whatever the gates say.
    const other = mission({ format: 2, tools: ['tool:mission_registry'], gates: [{ use: 'gate:allow', for: 'action:registry.list' }] });
    expect(gate.check(call('mcp__mission_registry__list_missions'), other).decision).toBe('deny');
  });

  it('gives the system manifests in the code the decisions they had before version 0.2.10', () => {
    const legacyAdmin = { ...MISSION_ADMIN_MANIFEST, gates: MISSION_ADMIN_MANIFEST.gates.filter((g) => g.use === 'gate:require_approval') } as Manifest;
    delete legacyAdmin.format;
    const legacyChat = { ...CHAT_MANIFEST, gates: [] } as Manifest;
    delete legacyChat.format;
    for (const [now, before] of [
      [MISSION_ADMIN_MANIFEST, legacyAdmin],
      [CHAT_MANIFEST, legacyChat],
    ] as const) {
      for (const t of [...toolsWithId(), ...catalog.alwaysOn()]) {
        for (const op of t.operations) {
          expect(shape(gate.check(call(op.sdkToolName), now)), `${now.id} ${op.sdkToolName}`).toEqual(shape(old.check(call(op.sdkToolName), before)));
        }
      }
    }
  });
});

describe('a legacy manifest converted to format 2 (§D.3)', () => {
  /** Every operation of every tool, the shell's and the always-on tools' included. */
  const allOps = [...toolsWithId(), ...catalog.alwaysOn()].flatMap((t) => t.operations.map((o) => o.sdkToolName));
  const userTools = toolsWithId()
    .map((t) => t.id as string)
    .filter((id) => id !== 'tool:mission_registry' && id !== 'tool:mission_call');
  const allActions = [...new Set([...toolsWithId(), ...catalog.alwaysOn()].flatMap((t) => t.operations.map((o) => o.action)))];

  /** The legacy manifests to compare: no gate, and each action with each kind of gate. */
  function variants(base: Manifest): Manifest[] {
    const out: Manifest[] = [base];
    for (const action of allActions) {
      for (const use of ['gate:allow', 'gate:require_approval', 'gate:deny'] as GateKind[]) {
        out.push({ ...base, gates: [...base.gates, { use, for: action, ...(use === 'gate:require_approval' ? { note: 'a note' } : {}) }] });
      }
    }
    // Two gates on one action: the stricter one wins, before and after.
    out.push({ ...base, gates: [{ use: 'gate:allow', for: 'action:shell.run' }, { use: 'gate:deny', for: 'action:shell.run' }] });
    out.push({ ...base, gates: [{ use: 'gate:allow', for: 'action:text.save_count' }, { use: 'gate:require_approval', for: 'action:text.save_count' }] });
    return out;
  }

  const legacyMissions: Manifest[] = [
    // A user mission that lists every tool it may list: the tools of the harness, the own tool and the MCP server.
    mission({ tools: userTools }),
    // A user mission with one tool, so the tools it does not list stay refused.
    mission({ tools: ['tool:word_count'] }),
    // The two system missions in the code, as legacy manifests.
    (() => {
      const m = { ...MISSION_ADMIN_MANIFEST, gates: [] } as Manifest;
      delete m.format;
      return m;
    })(),
    (() => {
      const m = { ...CHAT_MANIFEST, gates: [] } as Manifest;
      delete m.format;
      return m;
    })(),
  ];

  it('gives the same decision as version 0.2.9 for every operation, with and without gates', () => {
    let compared = 0;
    for (const base of legacyMissions) {
      for (const legacy of variants(base)) {
        const converted = convertLegacy(legacy, (id) => catalog.get(id)?.operations).manifest;
        expect(converted.format).toBe(2);
        for (const name of [...allOps, 'Bash']) {
          const before = old.check(call(name), legacy);
          const after = gate.check(call(name), converted);
          expect(shape(after), `${legacy.id} ${name} with ${JSON.stringify(legacy.gates)}`).toEqual(shape(before));
          compared += 1;
        }
      }
    }
    // Each built-in tool, the own tool and the MCP server, in many manifests.
    expect(compared).toBeGreaterThan(1000);
  });

  it('adds Allowed for a reading operation and Ask for a changing one, and keeps every gate that is there', () => {
    const legacy = mission({ tools: ['tool:word_count', 'tool:mcp_notes', 'tool:shell'], gates: [{ use: 'gate:deny', for: 'action:text.save_count', note: 'never' }] });
    const { manifest, added } = convertLegacy(legacy, (id) => catalog.get(id)?.operations);
    expect(added).toEqual([
      { use: 'gate:allow', for: 'action:text.count' },
      { use: 'gate:allow', for: 'action:mcp_notes.read_note' },
      { use: 'gate:require_approval', for: 'action:mcp_notes.write_note' },
      { use: 'gate:require_approval', for: 'action:shell.run' },
    ]);
    expect(manifest.gates[0]).toEqual({ use: 'gate:deny', for: 'action:text.save_count', note: 'never' });
    // A manifest of format 2 is not changed.
    expect(convertLegacy(manifest, (id) => catalog.get(id)?.operations)).toEqual({ manifest, added: [] });
  });
});
