import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { SDKMessage } from '@anthropic-ai/claude-agent-sdk';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openStore } from '../db/index.js';
import { pathsFor } from '../paths.js';
import { sdkProjectName } from '../run/index.js';
import { initMsg, resultMsg, textMsg } from '../run/test-helpers.js';
import { checkFilePath } from '../safety/path-rules.js';
import { createMemorySecretStore } from '../secrets/index.js';
import { waitFor } from '../server/test-helpers.js';
import { editMission } from '../tools/mission-registry.js';
import { makeHarness } from '../tools/test-helpers.js';
import { SYS_MISSION_ADMIN } from '../types.js';
import { createHarness, type Harness, type HarnessOptions } from './harness.js';
import { isTriageCall, scriptedQuery, type ScriptedCall } from './test-helpers.js';

/**
 * A mission's folder is named after the mission (§A.4). The harness moves the folders of a root of
 * version 0.2.8, follows a rename, and moves the SDK's conversation folder with it (§3.3).
 */

const ID = 'm_x3v8vkj1wvnz';
const OTHER = 'm_2vx8qm4rt6pc';

let tmp: string;
let root: string;
let logs: string[];
let started: Harness[];

beforeEach(() => {
  tmp = realpathSync(mkdtempSync(join(tmpdir(), 'mission-agent-folders-h-')));
  root = join(tmp, 'root');
  mkdirSync(root);
  writeFileSync(join(root, 'agent.yaml'), 'agent_name: Ada\nmodel_login: subscription\nkeep_chat_process_ready: false\n');
  logs = [];
  started = [];
});
afterEach(async () => {
  for (const h of started) await h.stop();
  rmSync(tmp, { recursive: true, force: true });
});

function manifestYaml(id: string, name: string): string {
  return [
    `id: ${id}`,
    `name: ${name}`,
    `description: The ${name} mission`,
    'version: 2',
    'status: active',
    'triggers:',
    '  - use: trigger:chat',
    '  - use: trigger:cron',
    '    at: "0 7 * * *"',
    'tools: []',
    'context:',
    '  instructions: |',
    `    You are the ${name}.`,
    '',
  ].join('\n');
}

const missions = (...parts: string[]) => join(root, 'missions', ...parts);
const projects = (...parts: string[]) => join(root, 'state', 'claude', 'projects', ...parts);

/** Every file below a folder, as relative paths with their bytes. */
function filesIn(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (rel: string) => {
    for (const e of readdirSync(join(dir, rel), { withFileTypes: true })) {
      const p = rel === '' ? e.name : `${rel}/${e.name}`;
      if (e.isDirectory()) walk(p);
      else out[p] = readFileSync(join(dir, p), 'utf8');
    }
  };
  walk('');
  return out;
}

/** A root folder of version 0.2.8: mission folders named after the ids. */
function legacyRoot(): void {
  for (const [id, name] of [
    [ID, 'personal-trainer'],
    [OTHER, 'sell-the-flat'],
  ] as const) {
    mkdirSync(missions(id, 'memory'), { recursive: true });
    mkdirSync(missions(id, 'data', 'photos'), { recursive: true });
    mkdirSync(missions(id, 'skills', 'plan'), { recursive: true });
    writeFileSync(missions(id, 'manifest.yaml'), manifestYaml(id, name));
    writeFileSync(missions(id, 'memory', 'MEMORY.md'), '- [Goals](goals.md): what the user wants\n');
    writeFileSync(missions(id, 'memory', 'goals.md'), `---\nname: Goals\n---\n\nThe goals of ${name}.\n`);
    writeFileSync(missions(id, 'data', 'photos', 'one.jpg'), `bytes of ${id}`);
    writeFileSync(missions(id, 'skills', 'plan', 'SKILL.md'), '# Plan\n');
    mkdirSync(join(root, 'archive', 'memory', id), { recursive: true });
    writeFileSync(join(root, 'archive', 'memory', id, 'old.md'), 'an old note\n');
    writeFileSync(join(root, 'archive', 'memory', id, 'archived.json'), '[{"file":"old.md","indexLine":null,"archivedAt":"2026-11-01T00:00:00.000Z","size":12}]\n');
  }
}

function make(extra: Partial<HarnessOptions> = {}, handler?: (call: ScriptedCall) => SDKMessage[] | Promise<SDKMessage[]>) {
  const scripted = scriptedQuery(
    handler ??
      ((call) => (isTriageCall(call) ? [resultMsg({ result: '{"mission": "agent", "confidence": 0.1}' })] : [initMsg('sess-9'), textMsg('ok'), resultMsg({ result: 'ok', sessionId: 'sess-9' })])),
  );
  const h = createHarness({ root, secretStore: createMemorySecretStore(), queryFn: scripted.queryFn, log: (t) => logs.push(t), stopWaitMs: 2000, configDebounceMs: 50, ...extra });
  started.push(h);
  return { h, calls: scripted.calls };
}

const event = (key: string) => ({ triggerId: 'trigger:cron', key, time: new Date().toISOString(), summary: 'The timer fired.', data: {} });

describe('the first start on a root folder of 0.2.8', () => {
  it('moves every mission folder to its name with the same bytes, keeps the rows, and renames the conversation folder', async () => {
    legacyRoot();
    const oldReal = realpathSync(missions(ID));
    mkdirSync(projects(sdkProjectName(oldReal)), { recursive: true });
    writeFileSync(projects(sdkProjectName(oldReal), 'sess-1.jsonl'), '{"type":"user","cwd":"old"}\n');
    const store = openStore(join(root, 'state', 'agent.db'));
    store.setSession(ID, 'sess-1');
    store.close();
    const before = { [ID]: filesIn(missions(ID)), [OTHER]: filesIn(missions(OTHER)) };

    const { h } = make();
    await h.start();
    await h.settle();

    expect(h.registry.errors()).toEqual([]);
    for (const [id, name] of [
      [ID, 'personal-trainer'],
      [OTHER, 'sell-the-flat'],
    ] as const) {
      expect(existsSync(missions(id))).toBe(false);
      const after = filesIn(missions(name));
      expect(after[`${name}.md`]).toContain(`id: "${id}"`);
      delete after[`${name}.md`];
      // The legacy manifest gets `format: 2` as its first line (§D.3). It lists no tool, so it needs no gate.
      expect(after['manifest.yaml']).toBe(`format: 2\n${before[id]?.['manifest.yaml']}`);
      expect(after).toEqual({ ...before[id], 'manifest.yaml': after['manifest.yaml'] });
      expect(readFileSync(join(root, 'archive', 'memory', name, 'old.md'), 'utf8')).toBe('an old note\n');
      expect(existsSync(join(root, 'archive', 'memory', id))).toBe(false);
      // The manifest did not change, so the version stays.
      expect(h.registry.get(id)?.version).toBe(2);
    }
    expect(h.store.getSession(ID)).toBe('sess-1');
    const newReal = realpathSync(missions('personal-trainer'));
    expect(existsSync(projects(sdkProjectName(oldReal)))).toBe(false);
    expect(readFileSync(projects(sdkProjectName(newReal), 'sess-1.jsonl'), 'utf8')).toBe('{"type":"user","cwd":"old"}\n');
    expect(logs).toContain(`Renamed the conversation folder of ${ID} to ${sdkProjectName(newReal)}.`);
    const index = readFileSync(missions('INDEX.md'), 'utf8');
    expect(index).toContain(`- [personal-trainer](personal-trainer/personal-trainer.md): ${ID}, active`);
    expect(index).toContain(`- [sell-the-flat](sell-the-flat/sell-the-flat.md): ${OTHER}, active`);
  });

  it('resumes the stored session in the new folder at the next run', async () => {
    legacyRoot();
    const store = openStore(join(root, 'state', 'agent.db'));
    store.setSession(ID, 'sess-1');
    store.close();
    const { h, calls } = make();
    await h.start();
    h.handleEvent(ID, event('k1'));
    await h.settle();
    const run = calls.find((c) => !isTriageCall(c));
    expect(run?.options.cwd).toBe(realpathSync(missions('personal-trainer')));
    expect(run?.options.resume).toBe('sess-1');
    expect((run?.options.settings as { autoMemoryDirectory?: string }).autoMemoryDirectory).toBe(realpathSync(missions('personal-trainer', 'memory')));
  });

  it('never touches a conversation folder without its own configuration folder', async () => {
    legacyRoot();
    const oldReal = realpathSync(missions(ID));
    mkdirSync(projects(sdkProjectName(oldReal)), { recursive: true });
    const { h } = make({ sdkConfigDir: null });
    await h.start();
    expect(existsSync(missions('personal-trainer'))).toBe(true);
    expect(existsSync(projects(sdkProjectName(oldReal)))).toBe(true);
    expect(logs.some((l) => l.includes('conversation folder'))).toBe(false);
  });
});

describe('a rename while a run is in progress (§A.4)', () => {
  it('moves the folder when the run ends, before the next run, which runs in the new folder', async () => {
    legacyRoot();
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let runs = 0;
    const { h, calls } = make({}, async (call) => {
      if (isTriageCall(call)) return [resultMsg({ result: '{"mission": "agent", "confidence": 0.1}' })];
      runs += 1;
      if (runs === 1) await gate;
      return [initMsg('sess-2'), textMsg('ok'), resultMsg({ result: 'ok', sessionId: 'sess-2' })];
    });
    await h.start();
    await h.settle();
    h.handleEvent(ID, event('k1'));
    await waitFor(() => runs === 1, 'the first run');
    const firstCwd = calls.find((c) => !isTriageCall(c))?.options.cwd as string;
    expect(firstCwd).toBe(realpathSync(missions('personal-trainer')));
    // The SDK wrote the conversation under the folder of the first run.
    mkdirSync(projects(sdkProjectName(firstCwd)), { recursive: true });
    writeFileSync(projects(sdkProjectName(firstCwd), 'sess-2.jsonl'), 'line\n');

    h.registry.edit(ID, { name: 'coach' });
    expect(readFileSync(missions('personal-trainer', 'manifest.yaml'), 'utf8')).toContain('name: coach');
    expect(h.registry.folderNotes()).toEqual([
      { id: ID, name: 'coach', folder: 'personal-trainer', kind: 'waits', message: 'The folder of the mission coach moves from missions/personal-trainer/ to missions/coach/ when its run in progress ends.' },
    ]);
    // An event that arrives meanwhile waits for the move.
    h.handleEvent(ID, event('k2'));
    await new Promise((r) => setTimeout(r, 20));
    expect(runs).toBe(1);

    release();
    await waitFor(() => runs === 2, 'the second run');
    await h.settle();
    expect(existsSync(missions('personal-trainer'))).toBe(false);
    expect(existsSync(missions('coach', 'memory', 'goals.md'))).toBe(true);
    expect(existsSync(missions('coach', 'personal-trainer.md'))).toBe(false);
    expect(existsSync(missions('coach', 'coach.md'))).toBe(true);
    const second = calls.filter((c) => !isTriageCall(c))[1];
    expect(second?.options.cwd).toBe(realpathSync(missions('coach')));
    expect(second?.options.resume).toBe('sess-2');
    expect(readFileSync(projects(sdkProjectName(realpathSync(missions('coach'))), 'sess-2.jsonl'), 'utf8')).toBe('line\n');
    expect(h.registry.folderNotes()).toEqual([]);
  });
});

describe('a folder renamed by hand while the harness is stopped (§A.4)', () => {
  it('is set back at the next start, and the conversation folder follows', async () => {
    legacyRoot();
    const first = make();
    await first.h.start();
    await first.h.stop();
    renameSync(missions('personal-trainer'), missions('Trainer copy'));
    const wrongReal = realpathSync(missions('Trainer copy'));
    mkdirSync(projects(sdkProjectName(wrongReal)), { recursive: true });
    const second = make();
    await second.h.start();
    expect(existsSync(missions('Trainer copy'))).toBe(false);
    expect(existsSync(missions('personal-trainer', 'manifest.yaml'))).toBe(true);
    expect(existsSync(projects(sdkProjectName(realpathSync(missions('personal-trainer')))))).toBe(true);
    expect(existsSync(projects(sdkProjectName(wrongReal)))).toBe(false);
  });

  it('is set back while the harness runs, when the watcher sees it', async () => {
    legacyRoot();
    const { h } = make({});
    await h.start();
    h.registry.watch();
    renameSync(missions('sell-the-flat'), missions('flat'));
    await waitFor(() => existsSync(missions('sell-the-flat')), 'the folder set back');
    expect(existsSync(missions('flat'))).toBe(false);
  });
});

describe("a rename through the mission admin's registry tool (§4.2.1)", () => {
  it('moves the folder and says so', async () => {
    const t = makeHarness();
    try {
      const m = t.registry.create({ name: 'news', description: 'd', triggers: [{ use: 'trigger:chat' }], tools: [], context: { instructions: 'x' }, signals: [], gates: [] });
      writeFileSync(join(t.paths.memoryDir(m.id), 'a.md'), 'remember\n');
      const result = await editMission(t.ctx(SYS_MISSION_ADMIN), { mission: 'news', changes: { name: 'world-news' } });
      const text = result.content.map((c) => (c.type === 'text' ? c.text : '')).join('');
      expect(text).toContain('Its folder is now missions/world-news/.');
      expect(readFileSync(join(t.root, 'missions', 'world-news', 'memory', 'a.md'), 'utf8')).toBe('remember\n');
      expect(existsSync(join(t.root, 'missions', 'news'))).toBe(false);
    } finally {
      t.cleanUp();
    }
  });
});

describe('the overview note and the path rules (§E.2.1)', () => {
  it('lets a run read the overview note and refuses a write to it', async () => {
    legacyRoot();
    const { h } = make();
    await h.start();
    const paths = pathsFor(root);
    const note = paths.overviewNoteFile(ID);
    expect(note).toBe(missions('personal-trainer', 'personal-trainer.md'));
    expect(checkFilePath(paths, ID, note, 'read').ok).toBe(true);
    const write = checkFilePath(paths, ID, note, 'write');
    expect(write.ok).toBe(false);
    expect(write.ok === false && write.message).toContain('a mission can write only inside its own memory/ and data/ folders');
    expect(checkFilePath(paths, ID, 'personal-trainer.md', 'write').ok).toBe(false);
    expect(checkFilePath(paths, ID, 'memory/new.md', 'write').ok).toBe(true);
  });
});
