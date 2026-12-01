import { existsSync, lstatSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import type { Harness } from '../harness/index.js';
import { displayName } from '../manifest/ids.js';
import { programVersion } from '../program.js';
import type { RouteHandler, RouteRequest, RouteResponse } from '../server/index.js';
import {
  installSkill,
  isSkillName,
  listLibrarySkills,
  MAX_SKILL_BYTES,
  MAX_SKILL_DESCRIPTION_CHARS,
  MAX_SKILL_FILES,
  MAX_SKILL_TEXT_BYTES,
  newSkillText,
  readLibrarySkill,
  saveSkillText,
  SKILL_FILE,
  skillNameProblem,
  type LibrarySkill,
} from '../skills/index.js';
import { bodyObject, errorText, fail } from './http.js';
import { sendBuiltShare } from './share-file.js';
import type { PageRoute } from './setup-routes.js';
import { missionsWithSkill, setSkillAccess, SkillAccessError, skillAccessRows, unlistSkill } from './skill-access.js';
import { buildSkillFile, MAX_SKILL_SHARE_ZIP_BYTES, readSkillFile } from './skill-file.js';

/**
 * The routes of the skills in the Library group of the Settings page (chapter 5.4). The user acts
 * in person, behind the token of the local server. A skill is a folder in `library/skills/`. A
 * mission may use it only when its manifest lists it, so a new skill reaches no mission until the
 * user switches it on. Each change writes one row of the record of changes.
 */

export interface SkillRoutesOptions {
  now?: () => Date;
}

export const SKILL_IMPORT_RAW_BODY = { types: ['application/zip'], maxBytes: MAX_SKILL_SHARE_ZIP_BYTES } as const;

export function skillRoutes(h: Harness, options: SkillRoutesOptions = {}): PageRoute[] {
  const now = options.now ?? (() => new Date());
  const paths = h.paths;
  const record = (action: string, target: string, summary: string) => h.recordChange({ source: 'settings', section: 'skills', action, target, summary });
  const taken = (name: string) => existsSync(paths.librarySkillDir(name)) || isLinkOrEntry(paths.librarySkillDir(name));

  function row(s: LibrarySkill) {
    return {
      name: s.name,
      description: s.description,
      files: s.files.length,
      bytes: s.bytes,
      problems: s.problems,
      missions: missionsWithSkill(h, s.name),
    };
  }

  function skillOf(req: RouteRequest, res: RouteResponse): LibrarySkill | undefined {
    const name = req.params.name ?? '';
    if (!isSkillName(name) || !existsSync(paths.librarySkillDir(name))) {
      fail(res, 404, `The library has no skill named ${name}.`);
      return undefined;
    }
    return readLibrarySkill(paths.librarySkillDir(name), name);
  }

  function readText(file: string): string | null {
    try {
      const st = lstatSync(file);
      return st.isFile() && st.size <= MAX_SKILL_TEXT_BYTES ? readFileSync(file, 'utf8') : null;
    } catch {
      return null;
    }
  }

  // ------------------------------------------------------------ reading

  const getList: RouteHandler = (_req, res) => {
    res.json({
      skills: listLibrarySkills(paths).map(row),
      limits: { files: MAX_SKILL_FILES, bytes: MAX_SKILL_BYTES, textBytes: MAX_SKILL_TEXT_BYTES, descriptionChars: MAX_SKILL_DESCRIPTION_CHARS, zipBytes: MAX_SKILL_SHARE_ZIP_BYTES },
      // What the move from core/skills/ at the start left in the old folder (§E.2.3).
      clashes: h.libraryClashes().filter((c) => c.folder === 'skills').map((c) => c.message),
    });
  };

  const getOne: RouteHandler = (req, res) => {
    const s = skillOf(req, res);
    if (s === undefined) return;
    res.json({
      skill: row(s),
      text: readText(join(paths.librarySkillDir(s.name), SKILL_FILE)),
      fileList: s.files,
      access: skillAccessRows(h, s.name),
      notLoaded: missionsWithSkill(h, s.name).filter((m) => !m.loaded),
      limits: { textBytes: MAX_SKILL_TEXT_BYTES },
    });
  };

  // ------------------------------------------------------------ add

  const postNew: RouteHandler = (req, res) => {
    const body = bodyObject(req.body);
    const name = typeof body?.name === 'string' ? body.name.trim() : '';
    const issue = skillNameProblem(name);
    if (issue !== undefined) return fail(res, 400, issue);
    if (taken(name)) return fail(res, 409, `The library has a skill named ${name} already. Choose another name.`);
    const description = typeof body?.description === 'string' ? body.description.trim() : '';
    if (description === '') return fail(res, 400, 'Write a description: one line that says what the skill does and when to use it.');
    if (/[\r\n]/.test(description)) return fail(res, 400, 'The description must be one line.');
    const text = newSkillText(name, description, typeof body?.text === 'string' ? body.text : '');
    const done = installSkill(paths, name, { files: [{ path: SKILL_FILE, content: Buffer.from(text) }] });
    if (!done.ok) return fail(res, 400, done.error);
    record('add', name, `Added the skill ${name} to the library. No mission has it yet.`);
    res.json({ ok: true, name });
  };

  const postImportPreview: RouteHandler = (req, res) => {
    const read = readSkillFile(req.bytes ?? req.body, taken);
    if (!read.ok) return fail(res, 400, read.error);
    res.json({ ok: true, preview: read.value.preview });
  };

  const postImport: RouteHandler = (req, res) => {
    const read = readSkillFile(req.bytes ?? req.body, taken);
    if (!read.ok) return fail(res, 400, read.error);
    const { preview, files } = read.value;
    if (preview.problems.length > 0) return fail(res, 400, 'The skill cannot be added.', { problems: preview.problems });
    if (req.query.get('name') !== preview.name) return fail(res, 400, `The address must name the skill of the preview, ${preview.name}.`);
    const done = installSkill(paths, preview.name, { files, fingerprint: preview.fingerprint });
    if (!done.ok) return fail(res, 400, done.error);
    record('add-from-file', preview.name, `Added the skill ${preview.name} to the library from a shared file, with ${done.value.files} file(s). No mission has it yet.`);
    res.json({ ok: true, name: preview.name });
  };

  // ------------------------------------------------------------ manage

  const postText: RouteHandler = (req, res) => {
    const s = skillOf(req, res);
    if (s === undefined) return;
    const text = bodyObject(req.body)?.text;
    if (typeof text !== 'string') return fail(res, 400, 'The body must be {"text": "..."}, the whole SKILL.md.');
    const done = saveSkillText(paths, s.name, text);
    if (!done.ok) return fail(res, 400, done.error);
    record('edit', s.name, `Changed the ${SKILL_FILE} of the skill ${s.name}. It applies from the next run of each mission that has it.`);
    res.json({ ok: true, bytes: done.value.bytes });
  };

  const postAccess: RouteHandler = async (req, res) => {
    const name = req.params.name ?? '';
    if (!isSkillName(name)) return fail(res, 404, `The library has no skill named ${name}.`);
    const body = bodyObject(req.body);
    if (typeof body?.missionId !== 'string' || typeof body.on !== 'boolean') return fail(res, 400, 'The body must be {"missionId": "...", "on": true or false}.');
    try {
      const done = await setSkillAccess(h, body.missionId, name, body.on, 'skills');
      res.json({ ok: true, changed: done.changed, mission: { id: done.manifest.id, name: displayName(done.manifest), version: done.manifest.version }, access: skillAccessRows(h, name) });
    } catch (err) {
      const problems = (err as { problems?: string[] }).problems ?? [];
      return fail(res, err instanceof SkillAccessError ? 409 : 400, err instanceof SkillAccessError ? err.message : `The access was not changed: ${errorText(err)}`, { problems });
    }
  };

  const postShare: RouteHandler = (req, res) => {
    const s = skillOf(req, res);
    if (s === undefined) return;
    const built = buildSkillFile(paths, s.name, programVersion() ?? 'unknown', now());
    if (!built.ok) return fail(res, 400, built.error);
    record('share', s.name, `Wrote the shared file of the skill ${s.name}: ${built.value.files.length} file(s).`);
    sendBuiltShare(res.raw, built.value, 'Skill');
  };

  const postDelete: RouteHandler = async (req, res) => {
    const s = skillOf(req, res);
    if (s === undefined) return;
    if (bodyObject(req.body)?.name !== s.name) return fail(res, 400, `Type the name of the skill, ${s.name}, to delete it.`);
    const r = await unlistSkill(h, s.name, 'skills');
    if (r.problems.length > 0) return fail(res, 409, 'The skill was not deleted, because a mission could not be changed.', { problems: r.problems, unlisted: r.done });
    rmSync(paths.librarySkillDir(s.name), { recursive: true, force: true });
    record('delete', s.name, `Deleted the skill ${s.name} from the library.${r.done.length > 0 ? ` Removed it from ${r.done.join(', ')} first.` : ''}`);
    res.json({ ok: true, unlisted: r.done });
  };

  // Paths without a skill name come first, so "new" and "import" are never read as a name.
  return [
    { method: 'GET', path: '/api/settings/skills', handler: getList },
    { method: 'POST', path: '/api/settings/skills/new', handler: postNew },
    { method: 'POST', path: '/api/settings/skills/import/preview', handler: postImportPreview, maxBodyBytes: MAX_SKILL_SHARE_ZIP_BYTES, rawBody: SKILL_IMPORT_RAW_BODY },
    { method: 'POST', path: '/api/settings/skills/import', handler: postImport, maxBodyBytes: MAX_SKILL_SHARE_ZIP_BYTES, rawBody: SKILL_IMPORT_RAW_BODY },
    { method: 'GET', path: '/api/settings/skills/:name', handler: getOne },
    { method: 'POST', path: '/api/settings/skills/:name/text', handler: postText },
    { method: 'POST', path: '/api/settings/skills/:name/access', handler: postAccess },
    { method: 'POST', path: '/api/settings/skills/:name/share', handler: postShare },
    { method: 'POST', path: '/api/settings/skills/:name/delete', handler: postDelete },
  ];
}

function isLinkOrEntry(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch {
    return false;
  }
}
