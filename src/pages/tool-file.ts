import { copyFileSync, constants, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import type { Paths } from '../paths.js';
import { checkDeclaration, DECLARATION_FILE, isToolName, parseDeclaration, toolName, type ToolDeclaration } from '../tools/own/format.js';
import { fingerprintOf, fingerprintOfContents, MAX_TOOL_BYTES, MAX_TOOL_FILES, MAX_TOOL_PATH_CHARS, readToolFolder } from '../tools/own/folder.js';
import {
  buildZipBundle,
  plainPathParts,
  readShared,
  writeSharedFiles,
  type BuiltShare,
  type DecodedFile,
  type Result,
  type ShareKind,
} from './share-file.js';

/**
 * The files of an own tool in the Settings page (chapter 5.4): the shared file of a tool, and the
 * copy of a tool into `library/tools/`, from a folder or from a shared file. The page shows what will be
 * copied first, and the copy refuses when the files changed since.
 */

export const TOOL_SHARE_FORMAT = 'mission-agent.tool';
/** Version 2 is a zip file (0.2.8). Version 1 is JSON, and is still read. */
export const TOOL_SHARE_FORMAT_VERSION = 2;
/** The largest file of the older JSON form. Base64 makes the content a third larger: 16 MB of files take about 21.4 MB. The rest is room for the paths. */
export const MAX_TOOL_SHARE_FILE_BYTES = 24 * 1024 * 1024;
/** The largest shared tool as a zip file: 20 MB. 16 MB of files that do not compress fit, with their headers. */
export const MAX_TOOL_SHARE_ZIP_BYTES = 20 * 1024 * 1024;

const TOOL_KIND: ShareKind = {
  format: TOOL_SHARE_FORMAT,
  zipVersion: TOOL_SHARE_FORMAT_VERSION,
  jsonVersions: [1],
  label: 'a shared tool',
  maxContentBytes: MAX_TOOL_BYTES,
  maxFileBytes: MAX_TOOL_SHARE_FILE_BYTES,
  maxZipBytes: MAX_TOOL_SHARE_ZIP_BYTES,
  maxFiles: MAX_TOOL_FILES,
  pathProblem(path) {
    const plain = plainPathParts(path, "the tool's folder");
    if ('problem' in plain) return plain.problem;
    if (path.length > MAX_TOOL_PATH_CHARS) return `The path ${JSON.stringify(path.slice(0, 80))} has more than ${MAX_TOOL_PATH_CHARS} characters.`;
    return undefined;
  },
};

/** What the page shows before a tool is copied, from a folder or from a file. */
export interface ToolPreview {
  /** The id of the declaration, when it could be read. */
  id: string | null;
  name: string | null;
  declaration: ToolDeclaration | null;
  /** The text of tool.json, shown as text. */
  declarationText: string | null;
  files: { path: string; size: number }[];
  bytes: number;
  leftOut: string[];
  /** What keeps the tool from being added. Empty when it can be added. */
  problems: string[];
  /** A digest of the files. The copy names it, so it copies what the page showed. */
  fingerprint: string | null;
}

/** Why an id cannot be taken here, or undefined. `known` holds every id that this agent has in any state. */
export type IdCheck = (id: string, name: string) => string | undefined;

function previewOfDeclaration(text: string | null, check: IdCheck): Pick<ToolPreview, 'id' | 'name' | 'declaration' | 'problems'> {
  if (text === null) return { id: null, name: null, declaration: null, problems: [`The tool has no ${DECLARATION_FILE}.`] };
  const parsed = parseDeclaration(text);
  if (!parsed.ok) {
    const id = /"id"\s*:\s*"(tool:[a-z0-9_]+)"/.exec(text)?.[1] ?? null;
    return { id, name: id === null ? null : (toolName(id) ?? null), declaration: null, problems: parsed.problems };
  }
  const d = parsed.declaration;
  const name = toolName(d.id) as string;
  const taken = check(d.id, name);
  return { id: d.id, name, declaration: d, problems: taken === undefined ? [] : [taken] };
}

/** Reads a folder on this computer as the copy would copy it. Nothing is written. */
export function previewFolder(dir: string, check: IdCheck): ToolPreview {
  const read = readToolFolder(dir);
  if (!read.ok) {
    return { id: null, name: null, declaration: null, declarationText: null, files: read.files, bytes: 0, leftOut: read.leftOut, problems: [read.problem], fingerprint: null };
  }
  const has = read.files.some((f) => f.path === DECLARATION_FILE);
  let text: string | null = null;
  // parseDeclaration refuses a declaration over its limit, so a large file is read only in part.
  if (has) text = lstatSync(join(dir, DECLARATION_FILE)).size > 64 * 1024 ? ' '.repeat(64 * 1024 + 1) : readFileSync(join(dir, DECLARATION_FILE), 'utf8');
  const d = previewOfDeclaration(text, check);
  const problems = [...d.problems];
  if (d.declaration !== null && !read.files.some((f) => f.path === d.declaration?.start.module)) {
    problems.push(`start.module names ${d.declaration.start.module}, which is not a file in the folder.`);
  }
  return { ...d, declarationText: text, files: read.files, bytes: read.bytes, leftOut: read.leftOut, problems, fingerprint: fingerprintOf(dir, read.files) };
}

/** Reads a shared tool: the bytes of a zip file, or the text or the parsed value of the older JSON form. Nothing is written. */
export function readToolFile(raw: unknown, check: IdCheck): Result<{ preview: ToolPreview; files: DecodedFile[] }> {
  const r = readShared(TOOL_KIND, raw);
  if (!r.ok) return r;
  const { files, head } = r.value;
  const decl = files.find((f) => f.path === DECLARATION_FILE);
  const d = previewOfDeclaration(decl === undefined ? null : decl.content.toString('utf8'), check);
  const problems = [...d.problems];
  const stated = (head.tool as { id?: unknown } | undefined)?.id;
  if (d.id !== null && typeof stated === 'string' && stated !== d.id) problems.push(`The file says that it holds ${stated}, but its ${DECLARATION_FILE} declares ${d.id}.`);
  if (d.declaration !== null && !files.some((f) => f.path === d.declaration?.start.module)) {
    problems.push(`start.module names ${d.declaration.start.module}, which is not a file in the shared tool.`);
  }
  return {
    ok: true,
    value: {
      preview: {
        ...d,
        declarationText: decl === undefined ? null : decl.content.toString('utf8'),
        files: files.map((f) => ({ path: f.path, size: f.size })),
        bytes: files.reduce((n, f) => n + f.size, 0),
        leftOut: [],
        problems,
        fingerprint: fingerprintOfContents(files),
      },
      files,
    },
  };
}

/** Builds the shared zip file of an own tool in `library/tools/<name>`. */
export function buildToolFile(dir: string, declaration: ToolDeclaration, programVersion: string, now: Date = new Date()): Result<BuiltShare> {
  const read = readToolFolder(dir);
  if (!read.ok) return { ok: false, error: read.problem };
  const head = {
    created_at: now.toISOString(),
    program_version: programVersion,
    tool: { id: declaration.id, description: declaration.description ?? '', tool_format: declaration.tool_format },
  };
  const files = read.files.map((f) => ({ path: f.path, size: f.size, source: join(dir, ...f.path.split('/')) }));
  return buildZipBundle(TOOL_KIND, head, files, `${toolName(declaration.id) as string}.tool.zip`, 'Remove large files from the tool.', read.leftOut, now);
}

/**
 * Copies a tool into `library/tools/<name>`: first into a new folder in `state/`, then moved there in one
 * step, so a failed copy leaves no half folder. The source is either a folder or the files of a
 * shared tool. Refuses when the files do not match the fingerprint that the page showed.
 */
export function installTool(
  paths: Pick<Paths, 'stateDir' | 'toolsDir' | 'toolDir'>,
  name: string,
  source: { dir: string } | { files: DecodedFile[] },
  fingerprint: string,
): Result<{ files: number }> {
  if (!isToolName(name)) return { ok: false, error: `${name} is not the name of a tool.` };
  const target = paths.toolDir(name);
  if (existsSync(target)) return { ok: false, error: `The folder library/tools/${name} already exists. Nothing was copied.` };
  mkdirSync(paths.stateDir, { recursive: true });
  const stage = mkdtempSync(join(paths.stateDir, 'tool-'));
  const staged = join(stage, name);
  try {
    let count: number;
    if ('dir' in source) {
      const read = readToolFolder(source.dir);
      if (!read.ok) return { ok: false, error: read.problem };
      if (fingerprintOf(source.dir, read.files) !== fingerprint) {
        return { ok: false, error: 'The files of the folder changed after the preview. Look at the preview again, then add the tool.' };
      }
      mkdirSync(staged);
      for (const f of read.files) {
        const from = join(source.dir, ...f.path.split('/'));
        const to = join(staged, ...f.path.split('/'));
        mkdirSync(join(to, '..'), { recursive: true });
        // Never over a file. The source was checked to be a regular file.
        copyFileSync(from, to, constants.COPYFILE_EXCL);
      }
      // The copy is checked again: a file that became a link in between is refused here.
      const again = readToolFolder(staged);
      if (!again.ok || fingerprintOf(staged, again.files) !== fingerprint) {
        return { ok: false, error: 'The files of the folder changed while they were copied. Look at the preview again, then add the tool.' };
      }
      count = again.files.length;
    } else {
      if (fingerprintOfContents(source.files) !== fingerprint) return { ok: false, error: 'The shared file is not the one that the preview showed.' };
      mkdirSync(staged);
      writeSharedFiles(staged, source.files);
      count = source.files.length;
    }
    const decl = checkDeclaration(JSON.parse(readFileSync(join(staged, DECLARATION_FILE), 'utf8')));
    if (!decl.ok) return { ok: false, error: decl.problems.join(' ') };
    mkdirSync(paths.toolsDir, { recursive: true });
    renameSync(staged, target);
    return { ok: true, value: { files: count } };
  } catch (err) {
    return { ok: false, error: `The tool could not be copied: ${err instanceof Error ? err.message : String(err)}` };
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
}
