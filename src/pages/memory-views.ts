import { existsSync, lstatSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Harness } from '../harness/index.js';
import { displayName } from '../manifest/ids.js';
import { coreMemoryLines } from '../run/options.js';
import type { RouteHandler } from '../server/index.js';
import type { Manifest, MissionId } from '../types.js';
import { INDEX_MAX_BYTES, INDEX_MAX_LINES } from './dashboard-data.js';
import { fail } from './http.js';
import {
  byName,
  ARCHIVE_INDEX_FILE,
  headerOf,
  INDEX_FILE,
  indexLines,
  linksTo,
  listMemory,
  memoryDirOf,
  NEAR_LIMIT,
  noteNameProblem,
  type MemoryListing,
  type NoteInfo,
} from './memory-notes.js';
import type { Result } from './share-file.js';
import type { PageRoute } from './setup-routes.js';

/**
 * The three views of the Memory section that only read (chapter 5.3): the map of what the agent
 * knows, the memory of one mission as a run loads it, and the search. They call no model, change
 * no file and write nothing to the record of changes. The text of a note is data: it is sent to
 * the page as text, and the page shows it as text.
 */

/** The longest search text, in characters. */
export const SEARCH_MAX_QUERY = 200;
/** The shortest search text, in characters. */
export const SEARCH_MIN_QUERY = 2;
/** The most files in one result. */
export const SEARCH_MAX_FILES = 100;
/** The most matching lines shown for one file. */
export const SEARCH_MAX_LINES = 5;
/** The longest line shown, in characters, around its first match. */
export const SEARCH_LINE_CHARS = 300;
/** A file larger than this is not searched. */
export const SEARCH_MAX_FILE_BYTES = 64 * 1024;

// ---------------------------------------------------------------- what a run loads (§C.1, §C.2)

export interface LoadedLine {
  text: string;
  loaded: boolean;
  /** The limit that the line passes, when it is not loaded. */
  past?: 'lines' | 'bytes';
}

/**
 * The lines of a mission index as the SDK loads it: at most `maxLines` lines or `maxBytes` bytes
 * (§C.1). A line is loaded when it is among the first `maxLines` lines and the index up to the
 * end of the line has at most `maxBytes` bytes. Once a line is past a limit, every later line is too.
 */
export function indexAsLoaded(text: string, maxLines = INDEX_MAX_LINES, maxBytes = INDEX_MAX_BYTES): LoadedLine[] {
  const out: LoadedLine[] = [];
  let used = 0;
  let past: LoadedLine['past'];
  for (const [i, line] of indexLines(text).entries()) {
    if (past === undefined && i >= maxLines) past = 'lines';
    const end = used + Buffer.byteLength(line);
    if (past === undefined && end > maxBytes) past = 'bytes';
    if (past !== undefined) {
      out.push({ text: line, loaded: false, past });
      continue;
    }
    out.push({ text: line, loaded: true });
    used = end + 1;
  }
  return out;
}

/**
 * The lines of core memory, marked as the harness loads them into the system prompt. The loaded
 * part comes from the same function as the options builder (§C.2), so the rule exists once.
 */
export function coreAsLoaded(text: string, maxLines: number): { lines: LoadedLine[]; loaded: string } {
  const loaded = coreMemoryLines(text, maxLines);
  const loadedCount = loaded === '' ? 0 : loaded.split('\n').length;
  const all = text.replace(/\r\n/g, '\n').trimEnd();
  const lines = all === '' ? [] : all.split('\n');
  return { lines: lines.map((t, i) => (i < loadedCount ? { text: t, loaded: true } : { text: t, loaded: false, past: 'lines' })), loaded };
}

// ---------------------------------------------------------------- helpers

function readCore(file: string): string {
  try {
    if (lstatSync(file).isSymbolicLink()) return '';
    return readFileSync(file, 'utf8');
  } catch {
    return '';
  }
}

/** The text of the link of an index line, such as "Launch plan" in "- [Launch plan](launch.md): ...". */
function linkTitle(line: string | null): string {
  if (line === null) return '';
  return /\[([^\]]{1,200})\]\(/.exec(line)?.[1]?.trim() ?? '';
}

/** The title of a note: the name in its header, the text of its index link, or its file name. */
export function noteTitle(n: Pick<NoteInfo, 'file' | 'header' | 'indexLine'>): string {
  return n.header?.name || linkTitle(n.indexLine) || n.file.replace(/\.md$/, '');
}

interface Limits {
  coreMaxLines: number;
  coreMaxLineChars: number;
}

// ---------------------------------------------------------------- the search

export interface SearchMatch {
  line: number;
  text: string;
  /** Start and end of each match in `text`, in UTF-16 units, as the page slices a string. */
  marks: [number, number][];
}

export interface SearchHit {
  kind: 'core' | 'index' | 'note' | 'archived';
  missionId: MissionId | null;
  missionName: string;
  file: string;
  title: string;
  matchCount: number;
  lines: SearchMatch[];
}

/** A text as a pattern that matches it literally. */
function literal(text: string): RegExp {
  return new RegExp(text.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&'), 'giu');
}

/** The matching lines of a text, at most `SEARCH_MAX_LINES`, each cut around its first match. */
function matchLines(text: string, query: string): { count: number; lines: SearchMatch[] } {
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  const out: SearchMatch[] = [];
  let count = 0;
  for (const [i, line] of lines.entries()) {
    const found = [...line.matchAll(literal(query))].map((m) => [m.index ?? 0, (m.index ?? 0) + m[0].length] as [number, number]);
    if (found.length === 0) continue;
    count += 1;
    if (out.length >= SEARCH_MAX_LINES) continue;
    let start = 0;
    let end = line.length;
    if (line.length > SEARCH_LINE_CHARS) {
      const first = found[0] as [number, number];
      start = Math.max(0, Math.min(first[0] - Math.floor(SEARCH_LINE_CHARS / 3), line.length - SEARCH_LINE_CHARS));
      end = start + SEARCH_LINE_CHARS;
    }
    const prefix = start > 0 ? '…' : '';
    const shown = prefix + line.slice(start, end) + (end < line.length ? '…' : '');
    const marks = found
      .filter(([a, b]) => a >= start && b <= end)
      .map(([a, b]) => [a - start + prefix.length, b - start + prefix.length] as [number, number]);
    out.push({ line: i + 1, text: shown, marks });
  }
  return { count, lines: out };
}

/** A note file that may be read: a regular file with the name of a note, not a link, and not too large. */
function readable(dir: string, name: string): string | undefined {
  if (noteNameProblem(name) !== undefined && name !== INDEX_FILE) return undefined;
  const full = join(dir, name);
  try {
    const st = lstatSync(full);
    if (!st.isFile() || st.isSymbolicLink() || st.size > SEARCH_MAX_FILE_BYTES) return undefined;
    return readFileSync(full, 'utf8');
  } catch {
    return undefined;
  }
}

function sortedNames(dir: string): string[] {
  try {
    return readdirSync(dir).sort(byName);
  } catch {
    return [];
  }
}

export interface SearchInput {
  query: string;
  /** A mission id, `core` for core memory only, or empty for everything. */
  scope: string;
  archived: boolean;
}

export type SearchResult =
  | { ok: true; hits: SearchHit[]; more: boolean; searched: number }
  | { ok: false; error: string };

/** Finds a plain text, not case-sensitive, in core memory and the memory of the missions. */
export function searchMemory(h: Harness, input: SearchInput): SearchResult {
  const query = input.query.trim();
  if ([...query].length < SEARCH_MIN_QUERY) return { ok: false, error: `Type at least ${SEARCH_MIN_QUERY} characters to search.` };
  if ([...query].length > SEARCH_MAX_QUERY) return { ok: false, error: `The search text has at most ${SEARCH_MAX_QUERY} characters.` };
  const missions = h.registry.list();
  if (input.scope !== '' && input.scope !== 'core' && !missions.some((m) => m.id === input.scope)) {
    return { ok: false, error: `There is no mission with the id ${input.scope} that is loaded.` };
  }
  const hits: SearchHit[] = [];
  let searched = 0;
  let more = false;
  const add = (hit: Omit<SearchHit, 'matchCount' | 'lines'>, text: string) => {
    searched += 1;
    const m = matchLines(text, query);
    if (m.count === 0) return;
    if (hits.length >= SEARCH_MAX_FILES) {
      more = true;
      return;
    }
    hits.push({ ...hit, matchCount: m.count, lines: m.lines });
  };

  if (input.scope === '' || input.scope === 'core') {
    add({ kind: 'core', missionId: null, missionName: 'Core memory', file: 'core/memory.md', title: 'Core memory' }, readCore(h.paths.coreMemoryFile));
  }
  for (const m of missions) {
    if (input.scope !== '' && input.scope !== m.id) continue;
    searchMission(h, m, input.archived, add);
  }
  return { ok: true, hits, more, searched };
}

/**
 * The memory of a mission, read only. A mission whose memory folder does not exist has none, and
 * nothing is created for it: these views write nothing.
 */
export function readMemory(h: Pick<Harness, 'paths'>, id: MissionId): Result<MemoryListing> {
  if (!existsSync(h.paths.memoryDir(id))) {
    return { ok: true, value: { notes: [], otherLines: [], index: { lines: 0, bytes: 0, text: '' }, archived: [], otherFiles: [] } };
  }
  return listMemory(h.paths, id);
}

function searchMission(h: Harness, m: Manifest, archived: boolean, add: (hit: Omit<SearchHit, 'matchCount' | 'lines'>, text: string) => void): void {
  const name = displayName(m);
  // The real memory folder, which must be inside the mission's folder. A link that leads out is not read.
  const real = existsSync(h.paths.memoryDir(m.id)) ? memoryDirOf(h.paths, m.id) : undefined;
  if (real !== undefined && real.ok) {
    const dir = real.value;
    const indexText = readable(dir, INDEX_FILE) ?? '';
    const lines = indexLines(indexText);
    if (indexText !== '') add({ kind: 'index', missionId: m.id, missionName: name, file: INDEX_FILE, title: 'The index' }, indexText);
    for (const file of sortedNames(dir)) {
      if (file === INDEX_FILE) continue;
      const text = readable(dir, file);
      if (text === undefined) continue;
      const title = noteTitle({ file, header: headerOf(text), indexLine: lines.find((l) => linksTo(l, file)) ?? null });
      add({ kind: 'note', missionId: m.id, missionName: name, file, title }, text);
    }
  }
  if (!archived) return;
  const adir = h.paths.archivedMemoryDir(m.id);
  for (const file of sortedNames(adir)) {
    if (file === ARCHIVE_INDEX_FILE) continue;
    const text = readable(adir, file);
    if (text === undefined || file === INDEX_FILE) continue;
    add({ kind: 'archived', missionId: m.id, missionName: name, file, title: noteTitle({ file, header: headerOf(text), indexLine: null }) }, text);
  }
}

// ---------------------------------------------------------------- the routes

export function memoryViewRoutes(h: Harness): PageRoute[] {
  const paths = h.paths;

  function limits(): Limits {
    const c = h.config()?.config;
    return { coreMaxLines: c?.coreMemoryMaxLines ?? 50, coreMaxLineChars: c?.coreMemoryMaxLineChars ?? 200 };
  }

  function coreView() {
    const l = limits();
    const text = readCore(paths.coreMemoryFile);
    const { lines } = coreAsLoaded(text, l.coreMaxLines);
    return {
      lines: lines.map((x) => ({ ...x, long: [...x.text].length > l.coreMaxLineChars })),
      count: lines.length,
      loadedCount: lines.filter((x) => x.loaded).length,
      maxLines: l.coreMaxLines,
      maxLineChars: l.coreMaxLineChars,
    };
  }

  function missionSizes(index: { lines: number; bytes: number }) {
    return {
      indexLines: index.lines,
      indexBytes: index.bytes,
      near: index.lines >= NEAR_LIMIT * INDEX_MAX_LINES || index.bytes >= NEAR_LIMIT * INDEX_MAX_BYTES,
      over: index.lines > INDEX_MAX_LINES || index.bytes > INDEX_MAX_BYTES,
    };
  }

  const getMap: RouteHandler = (_req, res) => {
    const missions = h.registry.list().map((m) => {
      const listed = readMemory(h, m.id);
      const base = { id: m.id, name: displayName(m), status: m.status, system: m.id.startsWith('sys-') };
      if (!listed.ok) return { ...base, notes: [], indexLines: 0, indexBytes: 0, near: false, over: false, problem: listed.error };
      const { index, notes } = listed.value;
      return {
        ...base,
        ...missionSizes(index),
        problem: null,
        notes: notes.map((n) => ({ file: n.file, title: noteTitle(n), indexLine: n.indexLine, size: n.size, modifiedAt: n.modifiedAt })),
      };
    });
    res.json({ core: coreView(), missions, index: { maxLines: INDEX_MAX_LINES, maxBytes: INDEX_MAX_BYTES }, nearLimit: NEAR_LIMIT });
  };

  const getModel: RouteHandler = (req, res) => {
    const m = h.registry.get(req.params.id ?? '');
    if (m === undefined) return fail(res, 404, `There is no mission with the id ${req.params.id ?? ''} that is loaded.`);
    const listed = readMemory(h, m.id);
    if (!listed.ok) return fail(res, 409, listed.error);
    const lines = indexAsLoaded(listed.value.index.text);
    const loadedLines = lines.filter((x) => x.loaded);
    res.json({
      mission: { id: m.id, name: displayName(m), status: m.status },
      missions: h.registry.list().map((x) => ({ id: x.id, name: displayName(x) })),
      core: { heading: '# Core memory', ...coreView() },
      index: {
        lines,
        loadedLines: loadedLines.length,
        totalLines: lines.length,
        bytes: listed.value.index.bytes,
        maxLines: INDEX_MAX_LINES,
        maxBytes: INDEX_MAX_BYTES,
      },
      notes: listed.value.notes.map((n) => ({
        file: n.file,
        title: noteTitle(n),
        size: n.size,
        modifiedAt: n.modifiedAt,
        inIndex: n.indexLine !== null,
        indexLoaded: n.indexLine !== null && loadedLines.some((x) => x.text === n.indexLine),
      })),
    });
  };

  const getSearch: RouteHandler = (req, res) => {
    const r = searchMemory(h, {
      query: req.query.get('q') ?? '',
      scope: req.query.get('mission') ?? '',
      archived: req.query.get('archived') === '1',
    });
    if (!r.ok) return fail(res, 400, r.error);
    res.json({
      ok: true,
      hits: r.hits,
      more: r.more,
      searched: r.searched,
      limits: { minQuery: SEARCH_MIN_QUERY, maxQuery: SEARCH_MAX_QUERY, maxFiles: SEARCH_MAX_FILES, maxLines: SEARCH_MAX_LINES, lineChars: SEARCH_LINE_CHARS },
    });
  };

  return [
    { method: 'GET', path: '/api/settings/memory-views/map', handler: getMap },
    { method: 'GET', path: '/api/settings/memory-views/model/:id', handler: getModel },
    { method: 'GET', path: '/api/settings/memory-views/search', handler: getSearch },
  ];
}
