import { existsSync, lstatSync, readFileSync, writeFileSync, renameSync } from 'node:fs';
import type { Harness } from '../harness/index.js';
import { displayName } from '../manifest/ids.js';
import { programVersion } from '../program.js';
import type { RouteHandler, RouteRequest, RouteResponse } from '../server/index.js';
import type { Manifest, MissionId } from '../types.js';
import { INDEX_MAX_BYTES, INDEX_MAX_LINES } from './dashboard-data.js';
import { bodyObject, fail } from './http.js';
import {
  addNote,
  archiveNote,
  clearMemory,
  coreProblem,
  coreText,
  defaultIndexLine,
  deleteArchivedNote,
  deleteNote,
  editNote,
  indexLines,
  listMemory,
  NEAR_LIMIT,
  noteNameProblem,
  NOTE_TYPES,
  noteText,
  readNote,
  restoreNote,
  transferNote,
  type MemoryLimitValues,
} from './memory-notes.js';
import { shareSources } from './mission-file.js';
import { buildZipBundle, sendBuiltShare, type ShareKind } from './share-file.js';
import type { PageRoute } from './setup-routes.js';

/**
 * The routes of the Memory section of the Settings page (chapter 5.3). The user acts in person,
 * behind the token of the local server. A change to the memory of a mission is refused while that
 * mission has a run in progress, because the model may be writing the same files. The record of
 * changes names the note and the action, never the text of a note.
 */

export const MEMORY_SHARE_FORMAT = 'mission-agent.memory';
/** Version 2 is a zip file (0.2.8). Version 1 was JSON. Adding memory from a shared file is not built (5.3). */
export const MEMORY_SHARE_FORMAT_VERSION = 2;
export const MEMORY_KIND: ShareKind = {
  format: MEMORY_SHARE_FORMAT,
  zipVersion: MEMORY_SHARE_FORMAT_VERSION,
  jsonVersions: [1],
  label: 'a shared memory',
  maxContentBytes: 64 * 1024 * 1024,
  maxFileBytes: 90 * 1024 * 1024,
  maxZipBytes: 70 * 1024 * 1024,
  maxFiles: 2000,
  pathProblem: (path) => (typeof path === 'string' && path.startsWith('memory/') && path.length > 'memory/'.length ? undefined : 'A path of a shared memory starts with memory/.'),
};

export interface MemoryRoutesOptions {
  now?: () => Date;
}

export function memoryRoutes(h: Harness, options: MemoryRoutesOptions = {}): PageRoute[] {
  const now = options.now ?? (() => new Date());
  const paths = h.paths;
  const record = (action: string, target: string, summary: string) => h.recordChange({ source: 'settings', section: 'memory', action, target, summary });

  function limits(): MemoryLimitValues {
    const c = h.config()?.config;
    return {
      maxNoteBytes: c?.maxNoteBytes ?? 4096,
      maxIndexLineChars: c?.maxIndexLineChars ?? 200,
      indexMaxLines: INDEX_MAX_LINES,
      indexMaxBytes: INDEX_MAX_BYTES,
      coreMaxLines: c?.coreMemoryMaxLines ?? 50,
      coreMaxLineChars: c?.coreMemoryMaxLineChars ?? 200,
    };
  }

  const busy = (id: MissionId) => h.missions.running().includes(id) || h.dispatcher.busy().includes(id);

  function missionOf(req: RouteRequest, res: RouteResponse): Manifest | undefined {
    const m = h.registry.get(req.params.id ?? '');
    if (m === undefined) fail(res, 404, `There is no mission with the id ${req.params.id ?? ''} that is loaded.`);
    return m;
  }

  /** The mission, when it has no run in progress. */
  function idle(req: RouteRequest, res: RouteResponse): Manifest | undefined {
    const m = missionOf(req, res);
    if (m === undefined) return undefined;
    if (busy(m.id)) {
      fail(res, 409, `${displayName(m)} has a run in progress, and the model may be writing its memory now. Nothing was changed. Wait until the run ends, or stop it in Missions, then try again.`, { running: true });
      return undefined;
    }
    return m;
  }

  function sizes(id: MissionId) {
    const listed = listMemory(paths, id);
    const l = limits();
    if (!listed.ok) return { notes: 0, indexLines: 0, indexBytes: 0, near: false, problem: listed.error };
    const { index, notes } = listed.value;
    return {
      notes: notes.length,
      indexLines: index.lines,
      indexBytes: index.bytes,
      near: index.lines >= NEAR_LIMIT * l.indexMaxLines || index.bytes >= NEAR_LIMIT * l.indexMaxBytes,
      problem: null,
    };
  }

  // ------------------------------------------------------------ core memory

  function coreView() {
    let text = '';
    try {
      text = readFileSync(paths.coreMemoryFile, 'utf8');
    } catch {
      text = '';
    }
    const l = limits();
    return { text, lines: indexLines(text.replace(/\s+$/, '')).length, maxLines: l.coreMaxLines, maxLineChars: l.coreMaxLineChars };
  }

  const getList: RouteHandler = (_req, res) => {
    res.json({
      core: coreView(),
      missions: h.registry.list().map((m) => ({ id: m.id, name: displayName(m), status: m.status, running: busy(m.id), ...sizes(m.id) })),
      limits: limits(),
      nearLimit: NEAR_LIMIT,
    });
  };

  const postCore: RouteHandler = (req, res) => {
    const text = bodyObject(req.body)?.text;
    const problem = coreProblem(text, limits());
    if (problem !== undefined) return fail(res, 400, problem);
    const file = paths.coreMemoryFile;
    if (existsSync(file) && lstatSync(file).isSymbolicLink()) return fail(res, 409, 'core/memory.md is a link. The page does not follow links.');
    const next = coreText(text as string);
    const tmp = `${file}.tmp-${process.pid}`;
    writeFileSync(tmp, next, { mode: 0o600 });
    renameSync(tmp, file);
    record('edit-core', 'core/memory.md', `Edited core memory. It has ${indexLines(next).length} line(s) now.`);
    res.json({ ok: true, core: coreView() });
  };

  // ------------------------------------------------------------ one mission

  const getOne: RouteHandler = (req, res) => {
    const m = missionOf(req, res);
    if (m === undefined) return;
    const listed = listMemory(paths, m.id);
    if (!listed.ok) return fail(res, 409, listed.error);
    res.json({
      mission: { id: m.id, name: displayName(m), running: busy(m.id), ...sizes(m.id) },
      memory: listed.value,
      limits: limits(),
      nearLimit: NEAR_LIMIT,
      types: NOTE_TYPES,
      others: h.registry.list().filter((x) => x.id !== m.id).map((x) => ({ id: x.id, name: displayName(x) })),
    });
  };

  const getNote: RouteHandler = (req, res) => {
    const m = missionOf(req, res);
    if (m === undefined) return;
    const r = readNote(paths, m.id, req.query.get('file') ?? '');
    if (!r.ok) return fail(res, 404, r.error);
    res.json({ ok: true, ...r.value });
  };

  const postAdd: RouteHandler = (req, res) => {
    const m = idle(req, res);
    if (m === undefined) return;
    const b = bodyObject(req.body) ?? {};
    const file = typeof b.file === 'string' ? b.file.trim() : b.file;
    const problem = noteNameProblem(file);
    if (problem !== undefined) return fail(res, 400, problem);
    const name = typeof b.name === 'string' ? b.name.trim() : '';
    const description = typeof b.description === 'string' ? b.description.trim() : '';
    const type = typeof b.type === 'string' && (NOTE_TYPES as readonly string[]).includes(b.type) ? b.type : '';
    if (name === '') return fail(res, 400, 'Give the note a name.');
    if (type === '') return fail(res, 400, `The type of a note is one of ${NOTE_TYPES.join(', ')}.`);
    const text = noteText({ name, description, type }, typeof b.body === 'string' ? b.body : '');
    const indexLine = typeof b.indexLine === 'string' && b.indexLine.trim() !== '' ? b.indexLine.trim() : defaultIndexLine(name, file as string, description);
    const r = addNote(paths, m.id, { file, text, indexLine }, limits());
    if (!r.ok) return fail(res, 400, r.error);
    record('add-note', `${m.id}/${r.value.file}`, `Added the note ${r.value.file} to the memory of ${displayName(m)}, with its index line.`);
    res.json({ ok: true, file: r.value.file });
  };

  const postEdit: RouteHandler = (req, res) => {
    const m = idle(req, res);
    if (m === undefined) return;
    const b = bodyObject(req.body) ?? {};
    const file = typeof b.file === 'string' ? b.file : '';
    const r = editNote(paths, m.id, file, { text: b.text, indexLine: typeof b.indexLine === 'string' ? b.indexLine.trim() : b.indexLine }, limits());
    if (!r.ok) return fail(res, 400, r.error);
    record('edit-note', `${m.id}/${file}`, `Edited the note ${file} of ${displayName(m)} and its index line.`);
    res.json({ ok: true });
  };

  const simple =
    (action: string, verb: string, fn: (id: MissionId, file: string) => { ok: true } | { ok: false; error: string }): RouteHandler =>
    (req, res) => {
      const m = idle(req, res);
      if (m === undefined) return;
      const file = bodyObject(req.body)?.file;
      if (typeof file !== 'string') return fail(res, 400, 'The body must be {"file": "<note>.md"}.');
      const r = fn(m.id, file);
      if (!r.ok) return fail(res, 400, r.error);
      record(action, `${m.id}/${file}`, `${verb} the note ${file} of ${displayName(m)}.`);
      res.json({ ok: true });
    };

  const postDelete = simple('delete-note', 'Deleted', (id, file) => deleteNote(paths, id, file));
  const postArchive = simple('archive-note', 'Archived', (id, file) => archiveNote(paths, id, file, now()));
  const postRestore = simple('restore-note', 'Restored', (id, file) => restoreNote(paths, id, file, limits()));
  const postDeleteArchived = simple('delete-archived-note', 'Deleted the archived copy of', (id, file) => deleteArchivedNote(paths, id, file));

  const postShareNote: RouteHandler = (req, res) => {
    const m = missionOf(req, res);
    if (m === undefined) return;
    const file = bodyObject(req.body)?.file;
    const r = readNote(paths, m.id, typeof file === 'string' ? file : '');
    if (!r.ok) return fail(res, 404, r.error);
    record('share-note', `${m.id}/${file as string}`, `Gave the browser a copy of the note ${file as string} of ${displayName(m)}.`);
    const body = Buffer.from(r.value.text);
    const raw = res.raw;
    raw.statusCode = 200;
    raw.setHeader('Content-Type', 'text/markdown; charset=utf-8');
    raw.setHeader('Content-Length', body.length);
    raw.setHeader('X-Memory-File-Name', encodeURIComponent(file as string));
    raw.end(body);
  };

  const postTransfer: RouteHandler = (req, res) => {
    const m = idle(req, res);
    if (m === undefined) return;
    const b = bodyObject(req.body) ?? {};
    const to = typeof b.to === 'string' ? h.registry.get(b.to) : undefined;
    const file = typeof b.file === 'string' ? b.file : '';
    if (to === undefined || to.id === m.id) return fail(res, 400, 'Choose another mission that is loaded.');
    if (busy(to.id)) return fail(res, 409, `${displayName(to)} has a run in progress. Nothing was moved. Try again when the run ends.`, { running: true });
    const r = transferNote(paths, m.id, to.id, file, limits());
    if (!r.ok) return fail(res, 400, r.error);
    record('transfer-note', `${m.id}/${file}`, `Moved the note ${file} with its index line from ${displayName(m)} to ${displayName(to)}.`);
    res.json({ ok: true });
  };

  const postShare: RouteHandler = (req, res) => {
    const m = missionOf(req, res);
    if (m === undefined) return;
    const sources = shareSources(paths, m, { skills: false, memory: true, data: false });
    if (!sources.ok) return fail(res, 400, sources.error);
    const files = sources.value.files.filter((f) => f.path.startsWith('memory/'));
    const head = {
      created_at: now().toISOString(),
      program_version: programVersion() ?? 'unknown',
      mission: { id: m.id, name: m.name, description: m.description },
    };
    const built = buildZipBundle(MEMORY_KIND, head, files, `${m.name}.memory.zip`, 'Archive or delete large notes first.', sources.value.skipped.filter((s) => s.startsWith('memory')), now());
    if (!built.ok) return fail(res, 400, built.error);
    record('share-memory', m.id, `Wrote the shared memory of ${displayName(m)}: ${built.value.files.length} file(s).`);
    sendBuiltShare(res.raw, built.value, 'Memory');
  };

  const postClear: RouteHandler = (req, res) => {
    const m = idle(req, res);
    if (m === undefined) return;
    const typed = bodyObject(req.body)?.name;
    if (typed !== m.name && typed !== displayName(m)) return fail(res, 400, `Type the name of the mission, ${displayName(m)}, to clear its memory.`);
    const r = clearMemory(paths, m.id);
    if (!r.ok) return fail(res, 400, r.error);
    record('clear-memory', m.id, `Cleared the memory of ${displayName(m)}: removed ${r.value.removed} file(s) and emptied the index. The archived notes stay.`);
    res.json({ ok: true, removed: r.value.removed });
  };

  return [
    { method: 'GET', path: '/api/settings/memory', handler: getList },
    { method: 'POST', path: '/api/settings/memory/core', handler: postCore },
    { method: 'GET', path: '/api/settings/memory/:id', handler: getOne },
    { method: 'GET', path: '/api/settings/memory/:id/note', handler: getNote },
    { method: 'POST', path: '/api/settings/memory/:id/notes/add', handler: postAdd },
    { method: 'POST', path: '/api/settings/memory/:id/notes/edit', handler: postEdit },
    { method: 'POST', path: '/api/settings/memory/:id/notes/delete', handler: postDelete },
    { method: 'POST', path: '/api/settings/memory/:id/notes/archive', handler: postArchive },
    { method: 'POST', path: '/api/settings/memory/:id/notes/restore', handler: postRestore },
    { method: 'POST', path: '/api/settings/memory/:id/notes/archived/delete', handler: postDeleteArchived },
    { method: 'POST', path: '/api/settings/memory/:id/notes/share', handler: postShareNote },
    { method: 'POST', path: '/api/settings/memory/:id/notes/transfer', handler: postTransfer },
    { method: 'POST', path: '/api/settings/memory/:id/share', handler: postShare },
    { method: 'POST', path: '/api/settings/memory/:id/clear', handler: postClear },
  ];
}
