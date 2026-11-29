import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { parseManifest as parseResult } from '../manifest/index.js';
import { pathsFor } from '../paths.js';
import {
  buildShareFile,
  MAX_SHARE_FILE_BYTES,
  MAX_SHARE_ZIP_BYTES,
  MAX_SHARED_CONTENT_BYTES,
  MAX_SHARED_FILES,
  pathProblem,
  readShareFile,
  SHARE_FORMAT,
  setManifestKeys,
  shareBytes,
  withoutAllows,
  writeSharedFiles,
} from './mission-file.js';
import { descriptorOf, zipContents } from './test-helpers.js';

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
  - use: gate:require_approval
    for: action:email.apply_label
  - use: gate:allow
    for: action:calendar.create_event
`;

function parseManifest(text: string, source: string) {
  const r = parseResult(text, source);
  if (!r.ok) throw new Error(r.errors.join(' '));
  return r.manifest;
}

let dirs: string[] = [];
afterEach(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
  dirs = [];
});

function tmp(): string {
  const d = mkdtempSync(join(tmpdir(), 'mission-agent-share-'));
  dirs.push(d);
  return d;
}

/** A root with one mission that has a skill, memory and data. */
function seeded() {
  const root = tmp();
  const paths = pathsFor(root);
  const dir = paths.missionDir(ID);
  mkdirSync(join(dir, 'skills', 'brief'), { recursive: true });
  mkdirSync(join(dir, 'memory'), { recursive: true });
  mkdirSync(join(dir, 'data', 'cache'), { recursive: true });
  writeFileSync(join(dir, 'manifest.yaml'), MANIFEST);
  writeFileSync(join(dir, 'skills', 'brief', 'SKILL.md'), '# Brief\nWrite it short.\n');
  writeFileSync(join(dir, 'memory', 'MEMORY.md'), '- [a](a.md) one\n');
  writeFileSync(join(dir, 'memory', 'a.md'), 'note a\n');
  writeFileSync(join(dir, 'data', 'cache', 'x.json'), '{"x":1}\n');
  const manifest = parseManifest(MANIFEST, 'manifest.yaml');
  return { root, paths, dir, manifest };
}

function entry(path: string, text: string) {
  const content = Buffer.from(text);
  return { path, size: content.length, sha256: createHash('sha256').update(content).digest('hex'), content_base64: content.toString('base64') };
}

function file(files: ReturnType<typeof entry>[], contains = { memory: true, data: true }): string {
  return JSON.stringify({
    format: SHARE_FORMAT,
    format_version: 1,
    created_at: '2026-11-28T10:00:00.000Z',
    program_version: '0.2.4',
    mission: { id: ID, name: 'daily', description: 'Writes the daily brief' },
    contains: { manifest: true, skills: true, ...contains },
    files,
  });
}

describe('the shared file of a mission (§5.2)', () => {
  it('holds the manifest and the skills, and memory and data only when chosen', () => {
    const { paths, manifest } = seeded();
    const only = buildShareFile(paths, manifest, { memory: false, data: false }, '0.2.4');
    expect(only.ok).toBe(true);
    if (!only.ok) return;
    expect(only.value.fileName).toBe('daily.mission.zip');
    expect(only.value.files.map((f) => f.path).sort()).toEqual(['manifest.yaml', 'skills/brief/SKILL.md']);
    const all = buildShareFile(paths, manifest, { memory: true, data: true }, '0.2.4');
    if (!all.ok) throw new Error(all.error);
    expect(all.value.files.map((f) => f.path).sort()).toEqual(['data/cache/x.json', 'manifest.yaml', 'memory/MEMORY.md', 'memory/a.md', 'skills/brief/SKILL.md']);
    const parsed = descriptorOf(shareBytes(all.value));
    expect(parsed).toMatchObject({ format: SHARE_FORMAT, format_version: 3, program_version: '0.2.4' });
    expect(parsed.contains).toEqual({ manifest: true, skills: true, memory: true, data: true, tools: false });
  });

  it('leaves out links and other files that are not regular files', () => {
    const { paths, dir, manifest } = seeded();
    const outside = join(tmp(), 'secret.txt');
    writeFileSync(outside, 'outside');
    symlinkSync(outside, join(dir, 'data', 'link.txt'));
    const built = buildShareFile(paths, manifest, { memory: true, data: true }, '0.2.4');
    if (!built.ok) throw new Error(built.error);
    expect(built.value.files.map((f) => f.path)).not.toContain('data/link.txt');
    expect(built.value.skipped).toEqual(['data/link.txt (a link)']);
    const entries = zipContents(shareBytes(built.value));
    expect([...entries.keys()]).not.toContain('data/link.txt');
    expect([...entries.values()].some((b) => b.toString('utf8') === 'outside')).toBe(false);
  });

  it('reads its own file back, and removes every gate:allow and names it', () => {
    const { paths, manifest } = seeded();
    const built = buildShareFile(paths, manifest, { memory: true, data: false }, '0.2.4');
    if (!built.ok) throw new Error(built.error);
    const read = readShareFile(shareBytes(built.value));
    if (!read.ok) throw new Error(read.error);
    expect(read.value.removedAllows).toEqual(['action:email.draft_reply', 'action:calendar.create_event']);
    expect(read.value.manifestText).not.toContain('gate:allow');
    expect(read.value.manifestText).toContain('gate:require_approval');
    expect(parseManifest(read.value.manifestText, 'x').gates).toEqual([{ use: 'gate:require_approval', for: 'action:email.apply_label' }]);
    expect(read.value.files.map((f) => f.path).sort()).toEqual(['memory/MEMORY.md', 'memory/a.md', 'skills/brief/SKILL.md']);
    expect(read.value.contains).toEqual({ manifest: true, skills: true, memory: true, data: false, tools: false });
  });

  it('refuses a path that leaves the folder, is absolute, or is not one the format allows', () => {
    const contains = { memory: true, data: true };
    for (const bad of ['../x', 'skills/../../x', '/etc/passwd', 'skills\\x', 'C:/x', 'skills//x', './skills/x', 'state/x', 'skills', 'manifest.yaml/x', 'memory/\u0000x']) {
      expect(pathProblem(bad, contains), bad).toBeDefined();
    }
    expect(pathProblem('memory/a.md', { memory: false, data: true })).toContain('memory');
    expect(pathProblem('data/a', { memory: true, data: false })).toContain('data');
    expect(pathProblem('skills/brief/SKILL.md', contains)).toBeUndefined();
    expect(pathProblem('x'.repeat(301), contains)).toBeDefined();

    const bad = readShareFile(file([entry('manifest.yaml', MANIFEST), entry('../../../.ssh/authorized_keys', 'key')]));
    expect(bad.ok).toBe(false);
  });

  it('shares, reads and refuses near the limit of 64 MB of content', () => {
    const { paths, dir, manifest } = seeded();
    const used = ['manifest.yaml', 'skills/brief/SKILL.md', 'data/cache/x.json'].reduce((n, p) => n + readFileSync(join(dir, ...p.split('/'))).length, 0);
    // One data file fills the content up to the limit exactly.
    writeFileSync(join(dir, 'data', 'big.bin'), Buffer.alloc(MAX_SHARED_CONTENT_BYTES - used, 7));
    const built = buildShareFile(paths, manifest, { memory: false, data: true }, '0.2.4');
    if (!built.ok) throw new Error(built.error);
    expect(built.value.bytes).toBeLessThanOrEqual(MAX_SHARE_ZIP_BYTES);
    // The server hands the raw bytes of a zip file to readShareFile.
    const read = readShareFile(shareBytes(built.value));
    if (!read.ok) throw new Error(read.error);
    expect(read.value.files.find((f) => f.path === 'data/big.bin')?.size).toBe(MAX_SHARED_CONTENT_BYTES - used);

    // One byte more is refused, with the sizes in the message.
    writeFileSync(join(dir, 'data', 'one-more.bin'), 'x');
    const over = buildShareFile(paths, manifest, { memory: false, data: true }, '0.2.4');
    expect(over).toEqual({
      ok: false,
      error: 'The files to share add up to 67108865 bytes, more than the limit of 67108864 bytes (64.0 MB). Leave out the data, or remove large files from it.',
    });
  }, 30_000);

  it('refuses a file over the limit, too many files, or contents over the limit', () => {
    const big = readShareFile('x'.repeat(MAX_SHARE_FILE_BYTES + 1));
    expect(big).toEqual({ ok: false, error: expect.stringContaining('at most 90.0 MB') });
    const many = Array.from({ length: MAX_SHARED_FILES + 1 }, (_, i) => entry(`data/f${i}`, ''));
    expect(readShareFile(file([entry('manifest.yaml', MANIFEST), ...many]))).toEqual({ ok: false, error: expect.stringContaining('at most 2000') });
    const half = 'y'.repeat(MAX_SHARED_CONTENT_BYTES / 2 + 1);
    const heavy = readShareFile(file([entry('manifest.yaml', MANIFEST), entry('data/a', half), entry('data/b', half)]));
    expect(heavy.ok).toBe(false);
    if (!heavy.ok) expect(heavy.error).toMatch(/add up to .*more than the limit/);
  });

  it('refuses a damaged entry, a second format, a newer version, and a file without manifest', () => {
    const wrongSum = { ...entry('manifest.yaml', MANIFEST), sha256: '0'.repeat(64) };
    expect(readShareFile(file([wrongSum]))).toEqual({ ok: false, error: expect.stringContaining('SHA-256') });
    const wrongSize = { ...entry('manifest.yaml', MANIFEST), size: 3 };
    expect(readShareFile(file([wrongSize]))).toEqual({ ok: false, error: expect.stringContaining('size') });
    expect(readShareFile(file([entry('skills/a.md', 'x')]))).toEqual({ ok: false, error: 'The file holds no manifest.yaml.' });
    expect(readShareFile(file([entry('manifest.yaml', MANIFEST), entry('skills/A.md', 'x'), entry('skills/a.md', 'y')]))).toEqual({
      ok: false,
      error: expect.stringContaining('twice'),
    });
    expect(readShareFile(file([entry('manifest.yaml', MANIFEST), entry('skills/a', 'x'), entry('skills/a/b', 'y')]))).toEqual({
      ok: false,
      error: expect.stringContaining('also a file'),
    });
    expect(readShareFile('{"format":"other"}')).toEqual({ ok: false, error: expect.stringContaining('format') });
    const newer = JSON.stringify({ ...JSON.parse(file([entry('manifest.yaml', MANIFEST)])), format_version: 3 });
    expect(readShareFile(newer)).toEqual({ ok: false, error: expect.stringContaining('format version 3. This program reads version 1 and 2') });
    expect(readShareFile('not json')).toEqual({ ok: false, error: expect.stringContaining('not JSON') });
    expect(readShareFile(42)).toEqual({ ok: false, error: expect.stringContaining('format') });
  });

  it('writes files only inside the folder, never through a link, and never over a file', () => {
    const dir = tmp();
    writeSharedFiles(dir, [{ path: 'memory/a.md', content: Buffer.from('a') }]);
    expect(readFileSync(join(dir, 'memory', 'a.md'), 'utf8')).toBe('a');
    expect(() => writeSharedFiles(dir, [{ path: 'memory/a.md', content: Buffer.from('b') }])).toThrow();
    writeSharedFiles(dir, [{ path: 'memory/a.md', content: Buffer.from('b') }], new Set(['memory/a.md']));
    expect(readFileSync(join(dir, 'memory', 'a.md'), 'utf8')).toBe('b');
    const outside = tmp();
    symlinkSync(outside, join(dir, 'data'));
    expect(() => writeSharedFiles(dir, [{ path: 'data/x', content: Buffer.from('x') }])).toThrow(/link/);
    expect(() => writeSharedFiles(dir, [{ path: '../x', content: Buffer.from('x') }])).toThrow(/outside/);
  });

  it('changes keys of a manifest text and keeps the rest', () => {
    const next = setManifestKeys(MANIFEST, { id: 'm_zzzzzzzzzzzy', name: 'daily-2', version: 1, status: 'frozen' });
    const m = parseManifest(next, 'x');
    expect(m).toMatchObject({ id: 'm_zzzzzzzzzzzy', name: 'daily-2', version: 1, status: 'frozen', description: 'Writes the daily brief' });
    const stripped = withoutAllows('id: x\ngates: []\n');
    expect(stripped).toEqual({ ok: true, value: { text: 'id: x\ngates: []\n', removed: [] } });
  });
});
