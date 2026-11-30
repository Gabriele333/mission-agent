import { createSdkMcpServer, tool } from '@anthropic-ai/claude-agent-sdk';
import { existsSync, lstatSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { z } from 'zod';
import type { Paths } from '../../paths.js';
import type { MissionId, ToolDefinition } from '../../types.js';
import { mcpToolName } from '../ids.js';
import { errorResult, errorText, okResult, type ToolResult } from '../results.js';
import { fingerprintOf, readToolFolder } from './folder.js';
import {
  DECLARATION_FILE,
  isToolName,
  ownServerName,
  parseDeclaration,
  type OwnOperationDeclaration,
  type ParameterDeclaration,
  type ToolDeclaration,
} from './format.js';

/**
 * Loads the user's own tools from `library/tools/` at the start of the harness (chapter 7.6). Each tool
 * becomes a ToolDefinition with the same parts as a tool that comes with the harness. A tool that
 * cannot be loaded is refused with its reason, and never stops the harness.
 */

/** How long the import of one module may take. */
export const IMPORT_TIMEOUT_MS = 10_000;
/** The most characters of a result that reach the model. */
export const MAX_RESULT_CHARS = 100_000;

export interface LoadedOwnTool {
  /** The folder name, which is the id without `tool:`. */
  name: string;
  id: string;
  fingerprint: string;
  declaration: ToolDeclaration;
  definition: ToolDefinition;
}

export interface BrokenOwnTool {
  name: string;
  /** Set when the declaration could be read far enough to give the id. */
  id?: string;
  /** Set when the folder could be read. */
  fingerprint?: string;
  reason: string;
}

export interface OwnToolsLoad {
  loaded: LoadedOwnTool[];
  broken: BrokenOwnTool[];
}

/** What the code of an own tool receives with each call (chapter 7.6). */
export interface OwnToolContext {
  missionId: MissionId;
  /** The mission's `data/` folder. */
  dataDir: string;
  /** The values of the credentials that the declaration names, by credential id. */
  credentials: Readonly<Record<string, string>>;
  /** Ends when the run stops. */
  signal?: AbortSignal;
}

export type OwnOperationFunction = (input: Record<string, unknown>, context: OwnToolContext) => unknown;

export interface LoadOptions {
  paths: Pick<Paths, 'toolsDir' | 'dataDir'>;
  /** The ids of the tools that come with the harness. An own tool cannot take one. */
  takenIds: readonly string[];
  /** Replaces any stored credential value in a text (§A.5). */
  redact: (text: string) => string;
  importTimeoutMs?: number;
}

/** The folders of `library/tools/` that the loader reads, in order: real folders whose name does not start with a dot. */
export function toolFolderNames(toolsDir: string): string[] {
  if (!existsSync(toolsDir)) return [];
  return readdirSync(toolsDir)
    .filter((n) => !n.startsWith('.'))
    .filter((n) => {
      try {
        const st = lstatSync(join(toolsDir, n));
        return st.isDirectory() || st.isSymbolicLink();
      } catch {
        return false;
      }
    })
    .sort();
}

/** What a folder holds, checked as the loader checks it, without importing any code. */
export type FolderCheck =
  | { ok: true; name: string; declaration: ToolDeclaration; fingerprint: string; files: { path: string; size: number }[]; declarationText: string }
  | { ok: false; name: string; id?: string; fingerprint?: string; reason: string; declarationText?: string; files: { path: string; size: number }[] };

/** Reads one tool folder and its declaration. `name` is the folder name the tool must have. */
export function checkToolFolder(dir: string, name: string): FolderCheck {
  const read = readToolFolder(dir);
  if (!read.ok) return { ok: false, name, reason: read.problem, files: read.files };
  const files = read.files;
  const fingerprint = fingerprintOf(dir, files);
  if (!files.some((f) => f.path === DECLARATION_FILE)) {
    return { ok: false, name, fingerprint, reason: `The folder has no ${DECLARATION_FILE}.`, files };
  }
  const declarationText = readFileSync(join(dir, DECLARATION_FILE), 'utf8');
  const parsed = parseDeclaration(declarationText);
  if (!parsed.ok) {
    const id = /"id"\s*:\s*"(tool:[a-z0-9_]+)"/.exec(declarationText)?.[1];
    return { ok: false, name, ...(id !== undefined ? { id } : {}), fingerprint, reason: parsed.problems.join(' '), declarationText, files };
  }
  const d = parsed.declaration;
  if (d.id !== `tool:${name}`) {
    return { ok: false, name, id: d.id, fingerprint, reason: `The id ${d.id} does not match the folder name ${name}. The folder of ${d.id} must be named ${d.id.slice(5)}.`, declarationText, files };
  }
  if (!files.some((f) => f.path === d.start.module)) {
    return { ok: false, name, id: d.id, fingerprint, reason: `start.module names ${d.start.module}, which is not a file in the folder.`, declarationText, files };
  }
  return { ok: true, name, declaration: d, fingerprint, files, declarationText };
}

function withTimeout<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${what} did not finish within ${Math.round(ms / 1000)} seconds`)), ms);
    timer.unref();
    p.then(
      (v) => {
        clearTimeout(timer);
        resolve(v);
      },
      (e: unknown) => {
        clearTimeout(timer);
        reject(e);
      },
    );
  });
}

/** Loads every tool of `library/tools/`. Never throws for a tool: each problem is one broken tool. */
export async function loadOwnTools(options: LoadOptions): Promise<OwnToolsLoad> {
  const loaded: LoadedOwnTool[] = [];
  const broken: BrokenOwnTool[] = [];
  const taken = new Set(options.takenIds);
  let names: string[];
  try {
    names = toolFolderNames(options.paths.toolsDir);
  } catch (err) {
    return { loaded, broken: [{ name: 'tools', reason: `The folder library/tools/ cannot be read: ${errorText(err)}` }] };
  }
  for (const name of names) {
    try {
      const result = await loadOne(name, taken, options);
      if ('reason' in result) broken.push(result);
      else {
        loaded.push(result);
        taken.add(result.id);
      }
    } catch (err) {
      broken.push({ name, reason: `The tool could not be loaded: ${errorText(err)}` });
    }
  }
  return { loaded, broken };
}

async function loadOne(name: string, taken: Set<string>, options: LoadOptions): Promise<LoadedOwnTool | BrokenOwnTool> {
  const dir = join(options.paths.toolsDir, name);
  if (!isToolName(name)) {
    return { name, reason: `The folder name ${name} is not the name of a tool: it has lowercase letters, digits and underscores only.` };
  }
  const check = checkToolFolder(dir, name);
  if (!check.ok) {
    const out: BrokenOwnTool = { name, reason: check.reason };
    if (check.id !== undefined) out.id = check.id;
    if (check.fingerprint !== undefined) out.fingerprint = check.fingerprint;
    return out;
  }
  const { declaration, fingerprint } = check;
  if (taken.has(declaration.id)) {
    return { name, id: declaration.id, fingerprint, reason: `Another tool already has the id ${declaration.id}.` };
  }
  // The digest in the address makes a changed module a new module when the same process loads it again.
  const url = `${pathToFileURL(join(dir, declaration.start.module)).href}?v=${fingerprint.slice(0, 16)}`;
  let mod: Record<string, unknown>;
  try {
    mod = (await withTimeout(import(url), options.importTimeoutMs ?? IMPORT_TIMEOUT_MS, 'The import of the module')) as Record<string, unknown>;
  } catch (err) {
    return { name, id: declaration.id, fingerprint, reason: `The module ${declaration.start.module} could not be loaded: ${options.redact(errorText(err))}` };
  }
  const functions: Record<string, OwnOperationFunction> = {};
  const missing: string[] = [];
  for (const op of declaration.operations) {
    const fn = mod[op.name];
    if (typeof fn === 'function') functions[op.name] = fn as OwnOperationFunction;
    else missing.push(op.name);
  }
  if (missing.length > 0) {
    return {
      name,
      id: declaration.id,
      fingerprint,
      reason: `The module ${declaration.start.module} does not export a function for ${missing.join(', ')}. It must export one async function for each operation, with the operation's name.`,
    };
  }
  return { name, id: declaration.id, fingerprint, declaration, definition: ownToolDefinition(name, declaration, functions, options) };
}

/** The zod shape of the input of one operation. */
export function inputShape(input: Record<string, ParameterDeclaration>): Record<string, z.ZodType> {
  const shape: Record<string, z.ZodType> = {};
  for (const [key, p] of Object.entries(input)) {
    let t: z.ZodType;
    if (p.type === 'string') t = p.enum !== undefined ? z.enum(p.enum as [string, ...string[]]) : z.string();
    else if (p.type === 'integer') t = z.number().int();
    else if (p.type === 'number') t = z.number();
    else t = z.boolean();
    if (p.description !== undefined) t = t.describe(p.description);
    if (p.optional === true) t = t.optional();
    shape[key] = t;
  }
  return shape;
}

/** Calls one operation and turns what it gives into a result for the model (chapter 7.6). */
export async function runOwnOperation(
  fn: OwnOperationFunction,
  input: Record<string, unknown>,
  context: OwnToolContext,
  redact: (text: string) => string,
): Promise<ToolResult> {
  const clip = (t: string) => {
    const safe = redact(t);
    return safe.length > MAX_RESULT_CHARS ? `${safe.slice(0, MAX_RESULT_CHARS)}\n[The tool returned more text. The harness kept the first ${MAX_RESULT_CHARS} characters.]` : safe;
  };
  let out: unknown;
  try {
    out = await fn(input, context);
  } catch (err) {
    return errorResult(clip(`The tool failed: ${errorText(err)}`));
  }
  if (typeof out === 'string') return okResult(clip(out));
  if (out !== null && typeof out === 'object' && typeof (out as { text?: unknown }).text === 'string') {
    const o = out as { text: string; isError?: unknown };
    return o.isError === true ? errorResult(clip(o.text)) : okResult(clip(o.text));
  }
  return errorResult('The tool returned a value that is neither a text nor an object with a text. Its developer must fix it.');
}

/** The ToolDefinition of one own tool: the same parts as a tool that comes with the harness (§A.5). */
export function ownToolDefinition(
  name: string,
  declaration: ToolDeclaration,
  functions: Record<string, OwnOperationFunction>,
  options: Pick<LoadOptions, 'paths' | 'redact'>,
): ToolDefinition {
  const server = ownServerName(name);
  return {
    id: declaration.id,
    operations: declaration.operations.map((op) => ({ sdkToolName: mcpToolName(server, op.name), action: op.action, effect: op.effect })),
    credentials: [...declaration.credentials],
    provide(ctx) {
      const tools = declaration.operations.map((op: OwnOperationDeclaration) =>
        tool(op.name, op.description, inputShape(op.input), (args, extra) => {
          const signal = (extra as { signal?: unknown } | undefined)?.signal;
          const context: OwnToolContext = Object.freeze({
            missionId: ctx.missionId,
            dataDir: options.paths.dataDir(ctx.missionId),
            credentials: Object.freeze({ ...ctx.credentials }),
            ...(signal instanceof AbortSignal ? { signal } : {}),
          });
          return runOwnOperation(functions[op.name] as OwnOperationFunction, args as Record<string, unknown>, context, options.redact);
        }),
      );
      return { mcpServers: { [server]: createSdkMcpServer({ name: server, version: '1.0.0', tools }) } };
    },
  };
}

/**
 * The declarations of `library/tools/` as tool definitions, without importing any code. The command line
 * program uses them when the harness is not running, to list the credentials that the tools need.
 * Their `provide` gives nothing.
 */
export function declaredOwnTools(paths: Pick<Paths, 'toolsDir'>, takenIds: readonly string[]): ToolDefinition[] {
  const out: ToolDefinition[] = [];
  const taken = new Set(takenIds);
  let names: string[];
  try {
    names = toolFolderNames(paths.toolsDir);
  } catch {
    return out;
  }
  for (const name of names) {
    if (!isToolName(name)) continue;
    let check: FolderCheck;
    try {
      check = checkToolFolder(join(paths.toolsDir, name), name);
    } catch {
      continue;
    }
    if (!check.ok || taken.has(check.declaration.id)) continue;
    taken.add(check.declaration.id);
    const d = check.declaration;
    const server = ownServerName(name);
    out.push({
      id: d.id,
      operations: d.operations.map((op) => ({ sdkToolName: mcpToolName(server, op.name), action: op.action, effect: op.effect })),
      credentials: [...d.credentials],
      provide: () => ({}),
    });
  }
  return out;
}
