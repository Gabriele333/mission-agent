import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { handZip, type HandEntry } from './test-helpers.js';
import { isZip, listZip, nameKey, readZipEntry, zipWriter } from './zip.js';

/** The zip writer and the zip reader of the shared files (chapter 5.2). Every hostile file is written by hand. */

const LIMITS = { maxBytes: 1024 * 1024, maxEntries: 10 };
let dirs: string[] = [];
afterEach(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
  dirs = [];
});

function readAll(bytes: Buffer, limits = LIMITS): Map<string, Buffer> | string {
  const listed = listZip(bytes, limits);
  if (!listed.ok) return listed.error;
  const out = new Map<string, Buffer>();
  for (const e of listed.value) {
    const r = readZipEntry(bytes, e);
    if (!r.ok) return r.error;
    out.set(e.name, r.value);
  }
  return out;
}

function refused(spec: Parameters<typeof handZip>[0], part: string, limits = LIMITS): void {
  const r = readAll(handZip(spec), limits);
  expect(typeof r === 'string' ? r : 'read without a problem').toContain(part);
}

const plain = (name: string, text = 'x', more: Partial<HandEntry> = {}): HandEntry => ({ name, data: Buffer.from(text), ...more });

describe('the zip writer', () => {
  it('writes a file that the reader reads back, with the first entry first', () => {
    const z = zipWriter(new Date('2026-11-28T10:00:00Z'));
    const big = Buffer.from('word '.repeat(2000));
    const noise = randomBytes(4000);
    z.add('skills/brief/SKILL.md', big);
    z.add('data/noise.bin', noise);
    z.add('memory/empty.md', Buffer.alloc(0));
    z.add('memory/café.md', Buffer.from('ü'));
    z.add('mission-agent.json', Buffer.from('{}'), true);
    const bytes = Buffer.concat(z.finish());
    expect(isZip(bytes)).toBe(true);
    const listed = listZip(bytes, LIMITS);
    if (!listed.ok) throw new Error(listed.error);
    expect(listed.value.map((e) => e.name)).toEqual(['mission-agent.json', 'skills/brief/SKILL.md', 'data/noise.bin', 'memory/empty.md', 'memory/café.md']);
    // Text is deflated. Random bytes do not get smaller, so they are stored.
    expect(listed.value.find((e) => e.name === 'skills/brief/SKILL.md')).toMatchObject({ method: 8, size: big.length });
    expect(listed.value.find((e) => e.name === 'data/noise.bin')).toMatchObject({ method: 0, size: noise.length, compressedSize: noise.length });
    const all = readAll(bytes);
    if (typeof all === 'string') throw new Error(all);
    expect(all.get('skills/brief/SKILL.md')?.equals(big)).toBe(true);
    expect(all.get('data/noise.bin')?.equals(noise)).toBe(true);
    expect(all.get('memory/empty.md')?.length).toBe(0);
    expect(all.get('memory/café.md')?.toString('utf8')).toBe('ü');
  });

  it('writes a file that the unzip program of the system tests and lists, when it is there', (ctx) => {
    if (spawnSync('unzip', ['-v'], { encoding: 'utf8' }).error !== undefined) {
      ctx.skip();
      return;
    }
    const dir = mkdtempSync(join(tmpdir(), 'mission-agent-zip-'));
    dirs.push(dir);
    const z = zipWriter();
    z.add('mission-agent.json', Buffer.from('{"a":1}\n'));
    z.add('skills/brief/SKILL.md', Buffer.from('# Brief\n'.repeat(50)));
    z.add('data/noise.bin', randomBytes(300));
    const path = join(dir, 'x.mission.zip');
    writeFileSync(path, Buffer.concat(z.finish()));
    const test = spawnSync('unzip', ['-t', path], { encoding: 'utf8' });
    expect(test.status, test.stdout + test.stderr).toBe(0);
    expect(test.stdout).toContain('No errors detected');
    const list = spawnSync('unzip', ['-l', path], { encoding: 'utf8' });
    expect(list.stdout).toContain('skills/brief/SKILL.md');
    expect(list.stdout).toContain('data/noise.bin');
  });
});

describe('the zip reader refuses a hostile file', () => {
  it('reads a plain file written by hand, so each refusal below comes from its one change', () => {
    const r = readAll(handZip({ entries: [plain('a.txt', 'hello'), plain('b/c.txt', 'deflated '.repeat(20), { method: 8 })] }));
    expect(r).toBeInstanceOf(Map);
  });

  it('refuses a file that is not a zip, is over the limit, or is cut off', () => {
    expect(readAll(Buffer.from('{"format":"x"}'))).toContain('not a zip file');
    refused({ entries: [plain('a.txt', 'y'.repeat(2000))] }, 'more than the limit', { maxBytes: 1000, maxEntries: 10 });
    const whole = handZip({ entries: [plain('a.txt', 'hello world')] });
    expect(readAll(whole.subarray(0, whole.length - 5))).toContain('cut off');
    expect(readAll(whole.subarray(0, 40))).toContain('cut off');
  });

  it('refuses an encrypted entry, in the central directory or in the local header', () => {
    refused({ entries: [plain('a.txt', 'x', { flags: 0x0801 })] }, 'is encrypted');
    refused({ entries: [plain('a.txt', 'x', { flags: 0x0840 })] }, 'is encrypted');
  });

  it('refuses a compression method other than stored and deflate', () => {
    refused({ entries: [plain('a.txt', 'x', { method: 12 })] }, 'compression method 12');
    refused({ entries: [plain('a.txt', 'x', { method: 14 })] }, 'compression method 14');
  });

  it('refuses zip64: the markers, the zip64 extra field, and the zip64 locator', () => {
    refused({ entries: [plain('a.txt')], total: 0xffff }, 'zip64');
    const extra = Buffer.alloc(20);
    extra.writeUInt16LE(0x0001, 0);
    extra.writeUInt16LE(16, 2);
    refused({ entries: [plain('a.txt', 'x', { centralExtra: extra })] }, 'zip64');
    refused({ entries: [plain('a.txt')], zip64Locator: true }, 'zip64');
  });

  it('refuses a file split over more than one disk', () => {
    refused({ entries: [plain('a.txt')], disk: 1 }, 'more than one disk');
    refused({ entries: [plain('a.txt', 'x', { diskStart: 2 })] }, 'another disk');
  });

  it('refuses an end record that is not at the end, as with a comment', () => {
    refused({ entries: [plain('a.txt')], comment: Buffer.from('PK\u0005\u0006 a second end record could hide here') }, 'end record is not at its end');
    refused({ entries: [plain('a.txt')], between: Buffer.from('hidden bytes') }, 'central directory is longer than its entries');
  });

  it('refuses more entries than the limit, before it reads them', () => {
    refused({ entries: Array.from({ length: 11 }, (_, i) => plain(`f${i}.txt`)) }, 'more than the limit of 10');
  });

  it('refuses a local header that does not agree with the central directory', () => {
    refused({ entries: [plain('a.txt'), plain('b.txt', 'x', { localSignature: 0x12345678 })] }, 'has no signature');
    refused({ entries: [plain('a.txt', 'x', { localName: 'b.txt' })] }, 'has another name');
    refused({ entries: [plain('a.txt', 'x', { localName: '../a.txt' })] }, 'has another name');
  });

  it('refuses a name twice, also by case or by Unicode form', () => {
    refused({ entries: [plain('a.txt'), plain('a.txt')] }, 'twice');
    refused({ entries: [plain('skills/A.md'), plain('skills/a.md')] }, 'twice');
    // é as one code point, and as e with a combining accent.
    refused({ entries: [plain('café.md'), plain('café.md')] }, 'twice');
    expect(nameKey('Café.MD')).toBe(nameKey('café.md'));
  });

  it('ignores a folder entry, and refuses a folder that holds data', () => {
    const r = readAll(handZip({ entries: [{ name: 'skills/', mode: 0o040755 }, plain('skills/a.md')] }));
    expect(r instanceof Map ? [...r.keys()] : r).toEqual(['skills/a.md']);
    refused({ entries: [plain('skills/', 'data in a folder', { mode: 0o040755 })] }, 'folder that holds data');
  });

  it('refuses a link and any file that is not a regular file', () => {
    refused({ entries: [plain('data/link', '/etc/passwd', { mode: 0o120777 })] }, 'is a link or another kind of file');
    refused({ entries: [plain('data/fifo', '', { mode: 0o010644 })] }, 'is a link or another kind of file');
  });

  it('refuses a name that is not UTF-8, or not marked as UTF-8', () => {
    refused({ entries: [plain('café.md', 'x', { flags: 0 })] }, 'not marked as UTF-8');
  });

  it('inflates no more than the stated size, and checks the length and the CRC-32', () => {
    // A small entry that says it holds 10 bytes, and inflates to a megabyte.
    const bomb = Buffer.alloc(1024 * 1024, 0x41);
    refused({ entries: [plain('data/bomb.bin', '', { data: bomb, method: 8, size: 10 })] }, 'holds more than the 10 bytes');
    // A deflated entry that says more than it holds.
    refused({ entries: [plain('data/a.bin', 'short', { method: 8, size: 50 })] }, 'has 5 bytes, but the file says 50');
    refused({ entries: [plain('a.txt', 'hello', { crc: 1234 })] }, 'CRC-32');
    // A stored entry with two different sizes, and one that states less than it holds.
    refused({ entries: [plain('a.txt', 'hello', { size: 5, compressedSize: 3 })] }, 'two different sizes');
    refused({ entries: [plain('a.txt', 'hello', { size: 3 })] }, 'CRC-32');
  });

  it('refuses entries that share bytes', () => {
    // The data of a.txt holds a whole local header of b.txt. The central entry of b.txt points inside a.txt.
    const inner = handZip({ entries: [plain('b.txt', 'world')] }).subarray(0, 30 + 5 + 5);
    const zip = Buffer.from(handZip({ entries: [{ name: 'a.txt', data: Buffer.from(inner) }, plain('b.txt', 'world')] }));
    const cdAt = zip.readUInt32LE(zip.length - 6);
    zip.writeUInt32LE(30 + 'a.txt'.length, cdAt + 46 + 'a.txt'.length + 42);
    expect(readAll(zip)).toContain('overlap');
  });

  it('refuses a deflate stream that is damaged', () => {
    const text = Buffer.from('hello hello hello hello');
    const zip = Buffer.from(handZip({ entries: [{ name: 'a.txt', data: text, method: 8 }] }));
    // The first byte of the deflate stream: block type 3 does not exist.
    zip[30 + 'a.txt'.length] = 0xff;
    const r = readAll(zip);
    expect(typeof r === 'string' ? r : 'read').toMatch(/cannot be inflated|CRC-32|bytes, but the file says/);
  });
});
