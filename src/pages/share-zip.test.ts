import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { parseManifest } from '../manifest/index.js';
import { pathsFor } from '../paths.js';
import { checkDeclaration } from '../tools/own/format.js';
import { EXAMPLE_TOOL_DIR } from '../tools/own/test-helpers.js';
import { buildShareFile, layerOf, MAX_SHARED_CONTENT_BYTES, readShareFile, shareBytes } from './mission-file.js';
import { descriptorOf, handZip, rezip, withDescriptor, zipContents } from './test-helpers.js';
import { buildToolFile, readToolFile } from './tool-file.js';

/** The shared zip file of a mission and of a tool (chapter 5.2): the descriptor, the layers and the reader rules. */

const ID = 'm_abcdefghjkmn';
const MANIFEST = `id: ${ID}
name: daily
description: Writes the daily brief
version: 4
status: active
triggers:
  - use: trigger:chat
tools:
  - tool:web_search
context:
  instructions: Do the job.
signals: []
gates:
  - use: gate:allow
    for: action:email.draft_reply
`;

let dirs: string[] = [];
afterEach(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
  dirs = [];
});

function seeded() {
  const root = mkdtempSync(join(tmpdir(), 'mission-agent-share-zip-'));
  dirs.push(root);
  const paths = pathsFor(root);
  const dir = paths.missionDir(ID);
  mkdirSync(join(dir, 'skills', 'brief'), { recursive: true });
  mkdirSync(join(dir, 'memory'), { recursive: true });
  mkdirSync(join(dir, 'data'), { recursive: true });
  writeFileSync(join(dir, 'manifest.yaml'), MANIFEST);
  writeFileSync(join(dir, 'README.md'), '# Daily\n');
  writeFileSync(join(dir, 'skills', 'brief', 'SKILL.md'), '# Brief\n');
  writeFileSync(join(dir, 'memory', 'MEMORY.md'), '- [a](a.md) one\n');
  writeFileSync(join(dir, 'memory', 'a.md'), 'note a\n');
  writeFileSync(join(dir, 'data', 'x.json'), '{"x":1}\n');
  const parsed = parseManifest(MANIFEST, 'manifest.yaml');
  if (!parsed.ok) throw new Error(parsed.errors.join(' '));
  return { paths, manifest: parsed.manifest };
}

function shared(choice: { skills?: boolean; memory: boolean; data: boolean }): Buffer {
  const { paths, manifest } = seeded();
  const built = buildShareFile(paths, manifest, choice, '0.2.8');
  if (!built.ok) throw new Error(built.error);
  return shareBytes(built.value);
}

const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex');

function errorOf(input: unknown): string {
  const r = readShareFile(input);
  return r.ok ? 'read without a problem' : r.error;
}

describe('the shared zip file of a mission', () => {
  it('starts with the descriptor, which lists every other entry with its size and SHA-256', () => {
    const bytes = shared({ memory: true, data: true });
    const entries = zipContents(bytes);
    expect([...entries.keys()]).toEqual(['mission-agent.json', 'manifest.yaml', 'README.md', 'skills/brief/SKILL.md', 'memory/MEMORY.md', 'memory/a.md', 'data/x.json']);
    const d = descriptorOf(bytes) as Record<string, any>;
    expect(d).toMatchObject({
      format: 'mission-agent.mission',
      format_version: 6,
      program_version: '0.2.8',
      mission: { id: ID, name: 'daily', description: 'Writes the daily brief' },
      contains: { manifest: true, skills: true, memory: true, data: true, tools: false, library_skills: false },
      tools: [],
      library_skills: [],
    });
    expect(typeof d.created_at).toBe('string');
    for (const f of d.files as { path: string; size: number; sha256: string }[]) {
      const content = entries.get(f.path);
      expect(content?.length, f.path).toBe(f.size);
      expect(sha(content!), f.path).toBe(f.sha256);
    }
    // The descriptor holds no content: only the list.
    expect(JSON.stringify(d)).not.toContain('content_base64');
  });

  it('holds only the layers that were chosen: the manifest alone, or the skills too', () => {
    const only = shared({ skills: false, memory: false, data: false });
    expect([...zipContents(only).keys()]).toEqual(['mission-agent.json', 'manifest.yaml', 'README.md']);
    expect(descriptorOf(only).contains).toEqual({ manifest: true, skills: false, memory: false, data: false, tools: false, library_skills: false });
    const read = readShareFile(only);
    if (!read.ok) throw new Error(read.error);
    expect(read.value.contains).toEqual({ manifest: true, skills: false, librarySkills: false, memory: false, data: false, tools: false });
    expect(read.value.files.map((f) => f.path)).toEqual(['README.md']);
    const skills = shared({ memory: false, data: false });
    expect([...zipContents(skills).keys()]).toEqual(['mission-agent.json', 'manifest.yaml', 'README.md', 'skills/brief/SKILL.md']);
    const memory = shared({ skills: false, memory: true, data: false });
    expect([...zipContents(memory).keys()]).toEqual(['mission-agent.json', 'manifest.yaml', 'README.md', 'memory/MEMORY.md', 'memory/a.md']);
  });

  it('puts each path in its layer, with README.md in the manifest', () => {
    expect(['manifest.yaml', 'README.md', 'skills/a/SKILL.md', 'memory/a.md', 'data/x', 'tools/word_count/tool.json', 'library-skills/tidy/SKILL.md'].map(layerOf)).toEqual([
      'manifest',
      'manifest',
      'skills',
      'memory',
      'data',
      'tools',
      'library-skills',
    ]);
  });

  it('reads its own file back with the manifest as it is: the import decides the access', () => {
    const read = readShareFile(shared({ memory: true, data: false }));
    if (!read.ok) throw new Error(read.error);
    expect(read.value.formatVersion).toBe(6);
    expect(read.value.manifestText).toBe(MANIFEST);
    expect(read.value).not.toHaveProperty('removedAllows');
  });

  it('reads a zip file of version 3, written by 0.2.8 and 0.2.9', () => {
    const older = withDescriptor(shared({ memory: false, data: false }), (d) => {
      d.format_version = 3;
    });
    const read = readShareFile(older);
    if (!read.ok) throw new Error(read.error);
    expect(read.value.formatVersion).toBe(3);
    expect(read.value.manifestText).toBe(MANIFEST);
  });

  it('refuses a file without the descriptor first, or with no descriptor', () => {
    const entries = [...zipContents(shared({ memory: false, data: false }))];
    const moved = rezip([...entries.slice(1), entries[0]!]);
    expect(errorOf(moved)).toContain('its first entry is not mission-agent.json');
    expect(errorOf(rezip(entries.slice(1)))).toContain('its first entry is not mission-agent.json');
  });

  it('refuses an entry that the list does not name, such as the extra files of a Mac', () => {
    const bytes = shared({ memory: false, data: false });
    for (const extra of ['__MACOSX/._manifest.yaml', '.DS_Store', 'skills/.DS_Store']) {
      const changed = rezip([...zipContents(bytes), [extra, Buffer.from('x')]]);
      expect(errorOf(changed), extra).toContain('changed after it was shared');
    }
  });

  it('refuses a file whose list and entries differ: a size, a missing file, a SHA-256', () => {
    const bytes = shared({ memory: true, data: false });
    const size = withDescriptor(bytes, (d) => {
      d.files[0].size += 1;
    });
    expect(errorOf(size)).toContain('is not the size in the list of files');
    const missing = withDescriptor(bytes, (d) => {
      d.files.push({ path: 'memory/b.md', size: 1, sha256: '0'.repeat(64) });
    });
    expect(errorOf(missing)).toContain('which the file does not hold');
    const sum = withDescriptor(bytes, (d) => {
      d.files[1].sha256 = '0'.repeat(64);
    });
    expect(errorOf(sum)).toContain('does not match its SHA-256');
    const twice = withDescriptor(bytes, (d) => {
      d.files.push({ ...d.files[1], path: (d.files[1].path as string).toUpperCase() });
    });
    expect(errorOf(twice)).toContain('twice');
  });

  it('refuses a layer that the descriptor says the file does not hold', () => {
    const bytes = shared({ memory: true, data: false });
    const noMemory = withDescriptor(bytes, (d) => {
      d.contains.memory = false;
    });
    expect(errorOf(noMemory)).toContain('memory');
    const noSkills = withDescriptor(shared({ memory: false, data: false }), (d) => {
      d.contains.skills = false;
    });
    expect(errorOf(noSkills)).toContain('skills');
    const noManifest = withDescriptor(bytes, (d) => {
      d.contains.manifest = false;
    });
    expect(errorOf(noManifest)).not.toBe('read without a problem');
  });

  it('refuses a path that leaves the folder, before it inflates anything', () => {
    const bytes = shared({ memory: false, data: false });
    for (const bad of ['../x', 'skills/../../x', '/etc/passwd', 'skills\\x', 'state/x']) {
      const changed = rezip([...zipContents(bytes), [bad, Buffer.from('x')]]);
      expect(errorOf(changed), bad).not.toBe('read without a problem');
    }
  });

  it('adds up the stated sizes and refuses before it inflates', () => {
    // Each entry says it holds 40 MB. Its real data is one byte, so nothing large is ever made.
    const list = [
      { path: 'manifest.yaml', size: 1 },
      { path: 'data/a.bin', size: 40 * 1024 * 1024 },
      { path: 'data/b.bin', size: 40 * 1024 * 1024 },
    ];
    const descriptor = Buffer.from(
      JSON.stringify({
        format: 'mission-agent.mission',
        format_version: 4,
        mission: { id: ID, name: 'daily', description: 'd' },
        contains: { manifest: true, skills: false, memory: false, data: true, tools: false },
        tools: [],
        files: list.map((f) => ({ ...f, sha256: '0'.repeat(64) })),
      }),
    );
    const bytes = handZip({
      entries: [{ name: 'mission-agent.json', data: descriptor }, ...list.map((f) => ({ name: f.path, data: Buffer.from('x'), method: 8, size: f.size }))],
    });
    expect(bytes.length).toBeLessThan(4096);
    expect(errorOf(bytes)).toBe('The files in it add up to 80.0 MB, more than the limit of 64.0 MB for a shared mission.');
    expect(MAX_SHARED_CONTENT_BYTES).toBe(64 * 1024 * 1024);
  });

  it('refuses a newer format version, and a file that is neither a zip nor JSON', () => {
    const newer = withDescriptor(shared({ memory: false, data: false }), (d) => {
      d.format_version = 7;
    });
    expect(errorOf(newer)).toBe('The file has format version 7. This program reads version 3, 4, 5 and 6 as a zip file. A newer program may read it.');
    expect(errorOf(Buffer.from('hello'))).toContain('neither a zip file nor JSON');
    expect(errorOf(handZip({ entries: [{ name: 'mission-agent.json', data: Buffer.from('{'), mode: 0o120777 }] }))).toContain('link');
  });
});

describe('the older JSON form, which this version still reads', () => {
  function entry(path: string, text: string) {
    const content = Buffer.from(text);
    return { path, size: content.length, sha256: sha(content), content_base64: content.toString('base64') };
  }

  it('reads a mission of format 1 and of format 2 with its tools, as text and as bytes', () => {
    const v1 = JSON.stringify({
      format: 'mission-agent.mission',
      format_version: 1,
      mission: { id: ID, name: 'daily', description: 'd' },
      contains: { manifest: true, skills: true, memory: true, data: false },
      files: [entry('manifest.yaml', MANIFEST), entry('memory/a.md', 'a\n')],
    });
    for (const input of [v1, Buffer.from(v1), JSON.parse(v1) as unknown]) {
      const r = readShareFile(input);
      if (!r.ok) throw new Error(r.error);
      expect(r.value).toMatchObject({ formatVersion: 1, contains: { skills: true, memory: true, data: false, tools: false } });
    }
    const v2 = JSON.stringify({
      format: 'mission-agent.mission',
      format_version: 2,
      mission: { id: ID, name: 'daily', description: 'd' },
      contains: { manifest: true, skills: true, memory: false, data: false, tools: true },
      tools: [{ id: 'tool:word_count' }],
      files: [entry('manifest.yaml', MANIFEST.replace('tool:web_search', 'tool:word_count')), entry('tools/word_count/tool.json', '{}')],
    });
    const r2 = readShareFile(Buffer.from(v2));
    if (!r2.ok) throw new Error(r2.error);
    expect(r2.value.formatVersion).toBe(2);
    expect(r2.value.tools.map((t) => t.id)).toEqual(['tool:word_count']);
  });

  it('reads a tool of format 1, and a tool zip of format 2', () => {
    const decl = checkDeclaration(JSON.parse(readFileSync(join(EXAMPLE_TOOL_DIR, 'tool.json'), 'utf8')));
    if (!decl.ok) throw new Error('example');
    const built = buildToolFile(EXAMPLE_TOOL_DIR, decl.declaration, '0.2.8');
    if (!built.ok) throw new Error(built.error);
    expect(built.value.fileName).toBe('word_count.tool.zip');
    const zip = shareBytes(built.value);
    expect(descriptorOf(zip)).toMatchObject({ format: 'mission-agent.tool', format_version: 2, tool: { id: 'tool:word_count' } });
    const check = () => undefined;
    const fromZip = readToolFile(zip, check);
    if (!fromZip.ok) throw new Error(fromZip.error);
    expect(fromZip.value.preview).toMatchObject({ id: 'tool:word_count', problems: [] });
    // The same tool in the JSON form of 0.2.7.
    const files = [...zipContents(zip)].filter(([n]) => n !== 'mission-agent.json');
    const old = JSON.stringify({
      format: 'mission-agent.tool',
      format_version: 1,
      tool: { id: 'tool:word_count', tool_format: 1 },
      files: files.map(([path, content]) => ({ path, size: content.length, sha256: sha(content), content_base64: content.toString('base64') })),
    });
    const fromJson = readToolFile(Buffer.from(old), check);
    if (!fromJson.ok) throw new Error(fromJson.error);
    expect(fromJson.value.files.map((f) => f.path).sort()).toEqual(fromZip.value.files.map((f) => f.path).sort());
    const newerJson = readToolFile(JSON.stringify({ ...JSON.parse(old), format_version: 2 }), check);
    expect(newerJson.ok ? '' : newerJson.error).toContain('reads version 1 of the JSON form, and version 2 as a zip file');
  });
});
