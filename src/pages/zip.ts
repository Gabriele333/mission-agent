import { crc32, deflateRawSync, inflateRawSync } from 'node:zlib';

/**
 * A small zip writer and reader for the shared files of the Settings page (chapter 5.2). It uses
 * Node.js alone. The writer writes what the reader reads: no encryption, no zip64, one disk, and
 * each entry stored or deflated. The reader treats every file as hostile. It reads the entries from
 * the central directory, checks each local header against it, and refuses anything it does not
 * expect. It inflates an entry only up to the size that the central directory states.
 */

export type ZipResult<T> = { ok: true; value: T } | { ok: false; error: string };

/** The first four bytes of a zip file: a local file header. */
export const ZIP_SIGNATURE = Buffer.from([0x50, 0x4b, 0x03, 0x04]);

const LOCAL_SIG = 0x04034b50;
const CENTRAL_SIG = 0x02014b50;
const END_SIG = 0x06054b50;
const ZIP64_LOCATOR_SIG = 0x07064b50;
const LOCAL_HEADER = 30;
const CENTRAL_HEADER = 46;
const END_RECORD = 22;
/** Bit 11: the name is UTF-8. */
const FLAG_UTF8 = 0x0800;
/** Bit 0: encrypted. Bit 6: strong encryption. Bit 13: the central directory is encrypted. */
const FLAG_ENCRYPTED = 0x0001 | 0x0040 | 0x2000;
const STORED = 0;
const DEFLATED = 8;
/** "Made by" Unix, zip version 2.0. The high byte says how to read the external attributes. */
const MADE_BY_UNIX = (3 << 8) | 20;
const VERSION_NEEDED = 20;
const S_IFMT = 0o170000;
const S_IFREG = 0o100000;
const S_IFDIR = 0o040000;

export function isZip(bytes: Buffer): boolean {
  return bytes.length >= 4 && bytes.subarray(0, 4).equals(ZIP_SIGNATURE);
}

/** The time of an entry in the format of MS-DOS, which zip uses: local time, two seconds apart. */
function dosTime(d: Date): { time: number; date: number } {
  const year = Math.min(Math.max(d.getFullYear(), 1980), 2107);
  return {
    time: (d.getHours() << 11) | (d.getMinutes() << 5) | Math.floor(d.getSeconds() / 2),
    date: ((year - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate(),
  };
}

export interface ZipWriter {
  /**
   * Adds one file. It is compressed when it is added, so the writer never holds the plain content
   * of two files. `first` puts it before every other entry, such as a list of the files that is
   * known only at the end.
   */
  add(name: string, data: Buffer, first?: boolean): void;
  /** The size of the zip file so far, without its central directory. */
  readonly bytes: number;
  /** Ends the file. Its parts, joined, are the zip file. */
  finish(): Buffer[];
}

interface Pending {
  name: Buffer;
  method: number;
  crc: number;
  size: number;
  body: Buffer;
}

/**
 * Writes a zip file. Every entry is a regular file with mode 0644 and a UTF-8 name. An entry is
 * deflated, or stored when deflate does not make it smaller. No folder entry is written: the
 * paths name the folders.
 */
export function zipWriter(now: Date = new Date()): ZipWriter {
  const { time, date } = dosTime(now);
  const entries: Pending[] = [];
  let bytes = 0;
  return {
    get bytes() {
      return bytes;
    },
    add(name, data, first = false) {
      const deflated = deflateRawSync(data);
      const method = deflated.length < data.length ? DEFLATED : STORED;
      const e: Pending = { name: Buffer.from(name, 'utf8'), method, crc: crc32(data), size: data.length, body: method === DEFLATED ? deflated : data };
      if (first) entries.unshift(e);
      else entries.push(e);
      bytes += LOCAL_HEADER + e.name.length + e.body.length;
    },
    finish() {
      const parts: Buffer[] = [];
      const central: Buffer[] = [];
      let offset = 0;
      for (const e of entries) {
        const local = Buffer.alloc(LOCAL_HEADER);
        local.writeUInt32LE(LOCAL_SIG, 0);
        local.writeUInt16LE(VERSION_NEEDED, 4);
        local.writeUInt16LE(FLAG_UTF8, 6);
        local.writeUInt16LE(e.method, 8);
        local.writeUInt16LE(time, 10);
        local.writeUInt16LE(date, 12);
        local.writeUInt32LE(e.crc, 14);
        local.writeUInt32LE(e.body.length, 18);
        local.writeUInt32LE(e.size, 22);
        local.writeUInt16LE(e.name.length, 26);
        local.writeUInt16LE(0, 28);
        const head = Buffer.alloc(CENTRAL_HEADER);
        head.writeUInt32LE(CENTRAL_SIG, 0);
        head.writeUInt16LE(MADE_BY_UNIX, 4);
        head.writeUInt16LE(VERSION_NEEDED, 6);
        head.writeUInt16LE(FLAG_UTF8, 8);
        head.writeUInt16LE(e.method, 10);
        head.writeUInt16LE(time, 12);
        head.writeUInt16LE(date, 14);
        head.writeUInt32LE(e.crc, 16);
        head.writeUInt32LE(e.body.length, 20);
        head.writeUInt32LE(e.size, 24);
        head.writeUInt16LE(e.name.length, 28);
        // The extra field, the comment, the disk number and the internal attributes stay 0.
        head.writeUInt32LE(((S_IFREG | 0o644) << 16) >>> 0, 38);
        head.writeUInt32LE(offset, 42);
        parts.push(local, e.name, e.body);
        central.push(head, e.name);
        offset += LOCAL_HEADER + e.name.length + e.body.length;
      }
      const size = central.reduce((n, b) => n + b.length, 0);
      const end = Buffer.alloc(END_RECORD);
      end.writeUInt32LE(END_SIG, 0);
      end.writeUInt16LE(entries.length, 8);
      end.writeUInt16LE(entries.length, 10);
      end.writeUInt32LE(size, 12);
      end.writeUInt32LE(offset, 16);
      return [...parts, ...central, end];
    },
  };
}

/** One file entry of a zip, as its central directory states it. */
export interface ZipEntry {
  name: string;
  method: number;
  crc: number;
  compressedSize: number;
  size: number;
  /** Where the compressed data starts in the file. */
  dataOffset: number;
}

export interface ZipLimits {
  /** The largest zip file. */
  maxBytes: number;
  /** The most entries in the central directory, folders included. */
  maxEntries: number;
}

const CUT = 'The file is cut off or damaged: ';

/** The key of a name for the check of duplicates: the disk of a Mac does not tell case or Unicode forms apart. */
export function nameKey(name: string): string {
  return name.normalize('NFC').toLowerCase();
}

/**
 * Reads the list of a zip file and checks its structure. Nothing is inflated. Returns the file
 * entries in the order of the central directory. A folder entry is left out.
 */
export function listZip(bytes: Buffer, limits: ZipLimits): ZipResult<ZipEntry[]> {
  const fail = (error: string): ZipResult<ZipEntry[]> => ({ ok: false, error });
  if (bytes.length > limits.maxBytes) {
    return fail(`The file has ${bytes.length} bytes, more than the limit of ${limits.maxBytes} bytes (${(limits.maxBytes / (1024 * 1024)).toFixed(1)} MB).`);
  }
  if (bytes.length < END_RECORD || !isZip(bytes)) return fail('The file is not a zip file.');
  // The end record is the last 22 bytes: a file written by Share has no comment. A record that is
  // somewhere else, or a comment, means that the file was changed.
  const endAt = bytes.length - END_RECORD;
  if (bytes.readUInt32LE(endAt) !== END_SIG) {
    return fail(`${CUT}its end record is not at its end. A zip with a comment is not read.`);
  }
  const disk = bytes.readUInt16LE(endAt + 4);
  const cdDisk = bytes.readUInt16LE(endAt + 6);
  const onDisk = bytes.readUInt16LE(endAt + 8);
  const total = bytes.readUInt16LE(endAt + 10);
  const cdSize = bytes.readUInt32LE(endAt + 12);
  const cdOffset = bytes.readUInt32LE(endAt + 16);
  const commentLength = bytes.readUInt16LE(endAt + 20);
  if (commentLength !== 0) return fail(`${CUT}it has a comment.`);
  if (onDisk === 0xffff || total === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) return fail('The file is a zip64 file, which is not read.');
  if (endAt >= 20 && bytes.readUInt32LE(endAt - 20) === ZIP64_LOCATOR_SIG) return fail('The file is a zip64 file, which is not read.');
  if (disk !== 0 || cdDisk !== 0 || onDisk !== total) return fail('The file is split over more than one disk, which is not read.');
  if (total > limits.maxEntries) return fail(`The file has ${total} entries, more than the limit of ${limits.maxEntries}.`);
  // The central directory ends where the end record starts. Anything between them was added later.
  if (cdOffset + cdSize !== endAt) return fail(`${CUT}its central directory is not where its end record says.`);

  const entries: ZipEntry[] = [];
  const seen = new Set<string>();
  const spans: { start: number; end: number; name: string }[] = [];
  const utf8 = new TextDecoder('utf-8', { fatal: true });
  let at = cdOffset;
  for (let i = 0; i < total; i++) {
    if (at + CENTRAL_HEADER > endAt) return fail(`${CUT}its central directory is shorter than it says.`);
    if (bytes.readUInt32LE(at) !== CENTRAL_SIG) return fail(`${CUT}entry ${i + 1} of its central directory has no signature.`);
    const madeBy = bytes.readUInt16LE(at + 4);
    const flags = bytes.readUInt16LE(at + 8);
    const method = bytes.readUInt16LE(at + 10);
    const crc = bytes.readUInt32LE(at + 16);
    const compressedSize = bytes.readUInt32LE(at + 20);
    const size = bytes.readUInt32LE(at + 24);
    const nameLength = bytes.readUInt16LE(at + 28);
    const extraLength = bytes.readUInt16LE(at + 30);
    const commentLen = bytes.readUInt16LE(at + 32);
    const diskStart = bytes.readUInt16LE(at + 34);
    const external = bytes.readUInt32LE(at + 38);
    const localOffset = bytes.readUInt32LE(at + 42);
    const next = at + CENTRAL_HEADER + nameLength + extraLength + commentLen;
    if (next > endAt) return fail(`${CUT}entry ${i + 1} of its central directory runs past its end.`);
    const rawName = bytes.subarray(at + CENTRAL_HEADER, at + CENTRAL_HEADER + nameLength);
    const extra = bytes.subarray(at + CENTRAL_HEADER + nameLength, at + CENTRAL_HEADER + nameLength + extraLength);
    at = next;

    let name: string;
    try {
      name = utf8.decode(rawName);
    } catch {
      return fail(`Entry ${i + 1} has a name that is not UTF-8.`);
    }
    // Without bit 11, a name is in an old code page. Only plain ASCII reads the same in both.
    if ((flags & FLAG_UTF8) === 0 && rawName.some((b) => b > 0x7f)) return fail(`Entry ${i + 1} has a name that is not marked as UTF-8.`);
    const shown = JSON.stringify(name.slice(0, 80));
    if ((flags & FLAG_ENCRYPTED) !== 0) return fail(`The entry ${shown} is encrypted. An encrypted zip is not read.`);
    if (method !== STORED && method !== DEFLATED) return fail(`The entry ${shown} uses compression method ${method}. Only stored (0) and deflate (8) are read.`);
    if (size === 0xffffffff || compressedSize === 0xffffffff || localOffset === 0xffffffff || hasZip64Extra(extra)) {
      return fail(`The entry ${shown} has zip64 fields, which are not read.`);
    }
    if (diskStart !== 0) return fail(`The entry ${shown} is on another disk, which is not read.`);
    if (method === STORED && compressedSize !== size) return fail(`${CUT}the stored entry ${shown} has two different sizes.`);

    // The kind of file: from the Unix mode when the entry was made on Unix, else from the DOS bits.
    const unix = madeBy >> 8 === 3 ? external >>> 16 : 0;
    const kind = unix & S_IFMT;
    const isFolder = name.endsWith('/') || kind === S_IFDIR || (madeBy >> 8 === 0 && (external & 0x10) !== 0);
    if (kind !== 0 && kind !== S_IFREG && kind !== S_IFDIR) {
      return fail(`The entry ${shown} is a link or another kind of file. Only regular files are read.`);
    }
    if (isFolder) {
      // A folder entry holds nothing. The paths of the files name their folders.
      if (size !== 0 || !name.endsWith('/') || kind === S_IFREG) return fail(`The entry ${shown} is a folder that holds data.`);
      continue;
    }
    const key = nameKey(name);
    if (seen.has(key)) return fail(`The name ${shown} is in the file twice, or differs from another name only in case or in its Unicode form.`);
    seen.add(key);

    // The local header must agree with the central directory.
    if (localOffset + LOCAL_HEADER > cdOffset) return fail(`${CUT}the local header of ${shown} is outside the file.`);
    if (bytes.readUInt32LE(localOffset) !== LOCAL_SIG) return fail(`${CUT}the local header of ${shown} has no signature.`);
    const localFlags = bytes.readUInt16LE(localOffset + 6);
    const localMethod = bytes.readUInt16LE(localOffset + 8);
    const localNameLength = bytes.readUInt16LE(localOffset + 26);
    const localExtraLength = bytes.readUInt16LE(localOffset + 28);
    if ((localFlags & FLAG_ENCRYPTED) !== 0) return fail(`The entry ${shown} is encrypted. An encrypted zip is not read.`);
    if (localMethod !== method) return fail(`${CUT}the local header of ${shown} names another compression method.`);
    const localName = bytes.subarray(localOffset + LOCAL_HEADER, localOffset + LOCAL_HEADER + localNameLength);
    if (localNameLength !== nameLength || !localName.equals(rawName)) return fail(`${CUT}the local header of ${shown} has another name.`);
    const localExtra = bytes.subarray(localOffset + LOCAL_HEADER + localNameLength, localOffset + LOCAL_HEADER + localNameLength + localExtraLength);
    if (hasZip64Extra(localExtra)) return fail(`The entry ${shown} has zip64 fields, which are not read.`);
    const dataOffset = localOffset + LOCAL_HEADER + localNameLength + localExtraLength;
    const dataEnd = dataOffset + compressedSize;
    if (dataEnd > cdOffset) return fail(`${CUT}the data of ${shown} runs past the start of the central directory.`);
    spans.push({ start: localOffset, end: dataEnd, name: shown });
    entries.push({ name, method, crc, compressedSize, size, dataOffset });
  }
  if (at !== endAt) return fail(`${CUT}its central directory is longer than its entries.`);
  // Two entries that share bytes could make a small file inflate to much more than it holds.
  spans.sort((a, b) => a.start - b.start);
  for (let i = 1; i < spans.length; i++) {
    const prev = spans[i - 1] as { end: number; name: string };
    const cur = spans[i] as { start: number; name: string };
    if (cur.start < prev.end) return fail(`${CUT}the entries ${prev.name} and ${cur.name} overlap.`);
  }
  return { ok: true, value: entries };
}

/** Whether an extra field holds a zip64 block (header id 1). The rest of an extra field is ignored. */
function hasZip64Extra(extra: Buffer): boolean {
  let at = 0;
  while (at + 4 <= extra.length) {
    const id = extra.readUInt16LE(at);
    const len = extra.readUInt16LE(at + 2);
    if (id === 0x0001) return true;
    at += 4 + len;
  }
  return false;
}

/**
 * The content of one entry. A deflated entry is inflated with its stated size as the largest
 * output, so it can never grow past it. The length and the CRC-32 are checked after.
 */
export function readZipEntry(bytes: Buffer, entry: ZipEntry): ZipResult<Buffer> {
  const shown = JSON.stringify(entry.name.slice(0, 80));
  const raw = bytes.subarray(entry.dataOffset, entry.dataOffset + entry.compressedSize);
  let data: Buffer;
  if (entry.method === STORED) data = raw;
  else {
    try {
      // An entry of size 0 still has a small deflate stream. The largest output must be at least 1.
      data = inflateRawSync(raw, { maxOutputLength: Math.max(entry.size, 1) });
    } catch (err) {
      const tooBig = (err as { code?: string }).code === 'ERR_BUFFER_TOO_LARGE';
      return { ok: false, error: tooBig ? `The entry ${shown} holds more than the ${entry.size} bytes that the file says.` : `${CUT}the entry ${shown} cannot be inflated.` };
    }
  }
  if (data.length !== entry.size) return { ok: false, error: `The entry ${shown} has ${data.length} bytes, but the file says ${entry.size}.` };
  if (crc32(data) !== entry.crc) return { ok: false, error: `${CUT}the CRC-32 of ${shown} does not match its content.` };
  return { ok: true, value: data };
}
