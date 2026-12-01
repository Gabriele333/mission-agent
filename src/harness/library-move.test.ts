import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { codeCatalog } from '../cli/offline.js';
import { defaultConfig } from '../config/index.js';
import { pathsFor, type Paths } from '../paths.js';
import { MCP_FORMAT, writeConnection, type McpConnection } from '../tools/mcp/index.js';
import { copyExampleTool } from '../tools/own/test-helpers.js';
import { moveToLibrary } from './library-move.js';

/** The move of `tools/` and `mcp-servers/` into `library/` at the start of version 0.2.10 (§E.2.3). */

let root: string;
let paths: Paths;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'library-move-'));
  paths = pathsFor(root);
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

function connection(name: string): McpConnection {
  return {
    mcp_format: MCP_FORMAT,
    name,
    enabled: true,
    transport: 'command',
    command: '/usr/local/bin/notes-server',
    args: [],
    env: [],
    tools: [{ name: 'read_note', description: 'Reads.', inputSchema: null, readOnlyHint: true, effect: 'read' }],
    toolsReadAt: '2026-11-28T10:00:00.000Z',
    readError: null,
    readTriedAt: null,
    createdAt: '2026-11-28T10:00:00.000Z',
    changedAt: '2026-11-28T10:00:00.000Z',
  };
}

/** Copies the example tool under another name, with the id that the name needs. */
function copyTool(toolsDir: string, name: string): void {
  const dir = copyExampleTool(toolsDir, name);
  const file = join(dir, 'tool.json');
  writeFileSync(file, readFileSync(file, 'utf8').replace('"tool:word_count"', `"tool:${name}"`));
}

/** Writes a connection file in the folder of an earlier version. */
function writeLegacyConnection(name: string): void {
  writeConnection({ mcpServersDir: paths.legacyMcpServersDir, mcpServerFile: (n) => join(paths.legacyMcpServersDir, `${n}.json`) }, connection(name));
}

describe('moveToLibrary', () => {
  it('renames the two old folders when library/ does not have them, and the tools still load from there', () => {
    copyExampleTool(paths.legacyToolsDir);
    writeLegacyConnection('notes');
    const result = moveToLibrary(paths);
    expect(result.clashes).toEqual([]);
    expect(result.moved).toEqual(['Moved tools/ to library/tools/.', 'Moved mcp-servers/ to library/mcp-servers/.']);
    expect(existsSync(paths.legacyToolsDir)).toBe(false);
    expect(existsSync(paths.legacyMcpServersDir)).toBe(false);
    expect(readdirSync(paths.toolsDir)).toEqual(['word_count']);
    expect(readdirSync(paths.mcpServersDir)).toEqual(['notes.json']);
    const catalog = codeCatalog(paths, defaultConfig('Ada'));
    expect(catalog.toolIds()).toContain('tool:word_count');
    expect(catalog.toolIds()).toContain('tool:mcp_notes');
  });

  it('moves each free entry when both folders exist, keeps each clash where it is, and overwrites nothing', () => {
    copyExampleTool(paths.legacyToolsDir, 'word_count');
    copyTool(paths.legacyToolsDir, 'other_tool');
    copyExampleTool(paths.toolsDir, 'word_count');
    writeFileSync(join(paths.toolsDir, 'word_count', 'tool.json'), '{"kept": true}');
    writeLegacyConnection('notes');
    writeLegacyConnection('mail');
    writeConnection(paths, { ...connection('notes'), command: '/opt/new-notes' });
    const result = moveToLibrary(paths);
    expect(result.moved).toEqual(['Moved tools/other_tool to library/tools/other_tool.', 'Moved mcp-servers/mail.json to library/mcp-servers/mail.json.']);
    expect(result.clashes.map((c) => [c.folder, c.name])).toEqual([
      ['tools', 'word_count'],
      ['mcp-servers', 'notes.json'],
    ]);
    expect(result.clashes[0]?.message).toBe(
      'tools/word_count stays where it is, because library/tools/word_count exists already. The harness uses the one in library/tools/. Compare the two, then remove or rename tools/word_count.',
    );
    // Nothing was overwritten, nothing was deleted, and the old folders stay because they are not empty.
    expect(readFileSync(join(paths.toolsDir, 'word_count', 'tool.json'), 'utf8')).toBe('{"kept": true}');
    expect(existsSync(join(paths.legacyToolsDir, 'word_count', 'tool.json'))).toBe(true);
    expect(readFileSync(paths.mcpServerFile('notes'), 'utf8')).toContain('/opt/new-notes');
    expect(readdirSync(paths.legacyMcpServersDir)).toEqual(['notes.json']);
    expect(readdirSync(paths.toolsDir).sort()).toEqual(['other_tool', 'word_count']);
    // A second start reports the same clashes and moves nothing more.
    const again = moveToLibrary(paths);
    expect(again.moved).toEqual([]);
    expect(again.clashes).toHaveLength(2);
  });

  it('removes an old folder that is empty after the move, and does nothing for a new root', () => {
    mkdirSync(paths.legacyToolsDir, { recursive: true });
    copyExampleTool(paths.legacyToolsDir);
    mkdirSync(paths.toolsDir, { recursive: true });
    expect(moveToLibrary(paths).moved).toEqual(['Moved tools/word_count to library/tools/word_count.', 'Removed the empty folder tools/.']);
    expect(existsSync(paths.legacyToolsDir)).toBe(false);
    // A root of version 0.2.10 has no old folder: nothing moves and nothing is made.
    const fresh = pathsFor(join(root, 'fresh'));
    mkdirSync(fresh.root, { recursive: true });
    expect(moveToLibrary(fresh)).toEqual({ moved: [], movedSkills: [], clashes: [] });
    expect(existsSync(fresh.libraryDir)).toBe(false);
  });

  it('reports an old entry that is a file, not a folder, and leaves it', () => {
    writeFileSync(paths.legacyToolsDir, 'not a folder');
    const result = moveToLibrary(paths);
    expect(result.moved).toEqual([]);
    expect(result.clashes[0]?.message).toMatch(/^tools in the root folder is not a folder/);
    expect(readFileSync(paths.legacyToolsDir, 'utf8')).toBe('not a folder');
  });
});

describe('a command of the command line before the first start of version 0.2.10', () => {
  it('sees the own tools and the connections in the old folders and in library/, and moves nothing', () => {
    copyExampleTool(paths.legacyToolsDir, 'word_count');
    copyTool(paths.toolsDir, 'other_tool');
    writeLegacyConnection('notes');
    writeConnection(paths, connection('mail'));
    const ids = codeCatalog(paths, defaultConfig('Ada')).toolIds();
    expect(ids).toEqual(expect.arrayContaining(['tool:word_count', 'tool:other_tool', 'tool:mcp_notes', 'tool:mcp_mail']));
    expect(existsSync(paths.legacyToolsDir)).toBe(true);
    expect(existsSync(paths.legacyMcpServersDir)).toBe(true);
  });

  it('uses the one in library/ when both folders have a tool with the same name', () => {
    copyExampleTool(paths.legacyToolsDir, 'word_count');
    copyExampleTool(paths.toolsDir, 'word_count');
    expect(() => codeCatalog(paths, defaultConfig('Ada'))).not.toThrow();
    expect(codeCatalog(paths, defaultConfig('Ada')).toolIds().filter((id) => id === 'tool:word_count')).toHaveLength(1);
  });
});

/** The move of `core/skills/` into `library/skills/` at the start of version 0.2.11 (§E.2.3). */
describe('moveToLibrary: the core skills', () => {
  function skill(dir: string, name: string, text = `---\nname: ${name}\ndescription: Does ${name}.\n---\n\nSteps.\n`): void {
    mkdirSync(join(dir, name), { recursive: true });
    writeFileSync(join(dir, name, 'SKILL.md'), text);
  }

  it('renames core/skills/ when library/skills/ does not exist, and names the skills that moved', () => {
    skill(paths.legacyCoreSkillsDir, 'tidy');
    skill(paths.legacyCoreSkillsDir, 'summarise-mail');
    writeFileSync(paths.coreMemoryFile, 'The user is Sam.\n');
    const result = moveToLibrary(paths);
    expect(result.clashes).toEqual([]);
    expect(result.moved).toEqual(['Moved core/skills/ to library/skills/.']);
    expect(result.movedSkills).toEqual(['summarise-mail', 'tidy']);
    expect(existsSync(paths.legacyCoreSkillsDir)).toBe(false);
    expect(readdirSync(paths.librarySkillsDir).sort()).toEqual(['summarise-mail', 'tidy']);
    // core/ keeps the core memory.
    expect(readFileSync(paths.coreMemoryFile, 'utf8')).toBe('The user is Sam.\n');
  });

  it('moves each free skill into an existing library/skills/, keeps a clash where it is, and overwrites nothing', () => {
    skill(paths.legacyCoreSkillsDir, 'tidy');
    skill(paths.legacyCoreSkillsDir, 'plan');
    skill(paths.librarySkillsDir, 'tidy', '---\nname: tidy\ndescription: The library one.\n---\n');
    const result = moveToLibrary(paths);
    expect(result.moved).toEqual(['Moved core/skills/plan to library/skills/plan.']);
    expect(result.movedSkills).toEqual(['plan']);
    expect(result.clashes.map((c) => [c.folder, c.name])).toEqual([['skills', 'tidy']]);
    expect(result.clashes[0]?.message).toContain('core/skills/tidy');
    expect(readFileSync(join(paths.librarySkillDir('tidy'), 'SKILL.md'), 'utf8')).toContain('The library one.');
    expect(readFileSync(join(paths.legacyCoreSkillsDir, 'tidy', 'SKILL.md'), 'utf8')).toContain('Does tidy.');
    // The next start moves nothing more, and reports the clash again.
    const again = moveToLibrary(paths);
    expect(again.moved).toEqual([]);
    expect(again.movedSkills).toEqual([]);
    expect(again.clashes.map((c) => c.name)).toEqual(['tidy']);
  });

  it('removes an empty core/skills/, keeps core/, and does nothing for a new root', () => {
    mkdirSync(paths.legacyCoreSkillsDir, { recursive: true });
    mkdirSync(paths.librarySkillsDir, { recursive: true });
    const result = moveToLibrary(paths);
    expect(result.movedSkills).toEqual([]);
    expect(existsSync(paths.legacyCoreSkillsDir)).toBe(false);
    expect(existsSync(paths.coreDir)).toBe(true);
    const fresh = pathsFor(join(root, 'fresh'));
    mkdirSync(fresh.root, { recursive: true });
    expect(moveToLibrary(fresh)).toEqual({ moved: [], movedSkills: [], clashes: [] });
    expect(existsSync(fresh.librarySkillsDir)).toBe(false);
  });
});
