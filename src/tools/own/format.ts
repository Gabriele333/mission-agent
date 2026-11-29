import { ACTION_ID_RE, TOOL_ID_RE } from '../../manifest/ids.js';
import { isCredentialId, MODEL_API_KEY, TELEGRAM_BOT_TOKEN } from '../../secrets/index.js';

/**
 * The declaration of a user's own tool, format 1 (chapter 7.6). It is the file `tool.json` in the
 * tool's folder. This module only reads and checks the declaration. It imports no code.
 */

/** The number of the tool format that this program reads. */
export const TOOL_FORMAT = 1;
export const DECLARATION_FILE = 'tool.json';
/** The largest declaration file. */
export const MAX_DECLARATION_BYTES = 64 * 1024;
export const MAX_OPERATIONS = 20;
const MAX_DESCRIPTION_CHARS = 200;
const MAX_OPERATION_DESCRIPTION_CHARS = 1000;
const MAX_PARAMETERS = 30;
const OPERATION_NAME_RE = /^[a-z][a-z0-9_]{0,39}$/;
const PARAMETER_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
const MODULE_FILE_RE = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,99}\.mjs$/;

export type ParameterType = 'string' | 'number' | 'integer' | 'boolean';

export interface ParameterDeclaration {
  type: ParameterType;
  description?: string;
  optional?: boolean;
  /** Only for a `string`: the values that the parameter may take. */
  enum?: string[];
}

export interface OwnOperationDeclaration {
  /** The name of the function that the module exports, and of the MCP tool. */
  name: string;
  action: string;
  effect: 'read' | 'change';
  description: string;
  input: Record<string, ParameterDeclaration>;
}

export interface ToolDeclaration {
  tool_format: number;
  id: string;
  description?: string;
  /** In format 1: an ES module in the tool's folder, which the harness imports. */
  start: { module: string };
  operations: OwnOperationDeclaration[];
  credentials: string[];
}

export type DeclarationResult = { ok: true; declaration: ToolDeclaration } | { ok: false; problems: string[] };

/** The folder name of a tool id: `tool:word_count` gives `word_count`. Undefined for an id that is not valid. */
export function toolName(id: string): string | undefined {
  return TOOL_ID_RE.test(id) ? id.slice('tool:'.length) : undefined;
}

/** True when the name can be the folder name of a tool. */
export function isToolName(name: string): boolean {
  return TOOL_ID_RE.test(`tool:${name}`);
}

/** The MCP server of an own tool inside the harness (chapter 7.6). */
export function ownServerName(name: string): string {
  return `tool_${name}`;
}

const isObject = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);

const TOP_KEYS = ['tool_format', 'id', 'description', 'start', 'operations', 'credentials'];
const OPERATION_KEYS = ['name', 'action', 'effect', 'description', 'input'];
const PARAMETER_KEYS = ['type', 'description', 'optional', 'enum'];
const TYPES: ParameterType[] = ['string', 'number', 'integer', 'boolean'];
/** The credentials of the harness itself. A tool may not declare them (chapter 7.6). */
const HARNESS_CREDENTIALS = [MODEL_API_KEY, TELEGRAM_BOT_TOKEN];

/** Reads the text of a declaration. Checks its form only; whether the id is free is the loader's check. */
export function parseDeclaration(text: string): DeclarationResult {
  if (Buffer.byteLength(text) > MAX_DECLARATION_BYTES) {
    return { ok: false, problems: [`${DECLARATION_FILE} is larger than ${MAX_DECLARATION_BYTES / 1024} KB.`] };
  }
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch (err) {
    return { ok: false, problems: [`${DECLARATION_FILE} is not valid JSON: ${err instanceof Error ? err.message : String(err)}`] };
  }
  return checkDeclaration(data);
}

/** Checks a declaration that is already parsed. Returns every problem found. */
export function checkDeclaration(data: unknown): DeclarationResult {
  if (!isObject(data)) return { ok: false, problems: [`${DECLARATION_FILE} must hold one JSON object.`] };
  // The format number comes first: a declaration of another format is not read any further.
  if (data.tool_format !== TOOL_FORMAT) {
    return {
      ok: false,
      problems: [
        data.tool_format === undefined
          ? `${DECLARATION_FILE} has no tool_format. This program reads tool format ${TOOL_FORMAT}.`
          : `${DECLARATION_FILE} has tool_format ${JSON.stringify(data.tool_format)}. This program reads tool format ${TOOL_FORMAT} only. A newer program may read it.`,
      ],
    };
  }
  const problems: string[] = [];
  for (const key of Object.keys(data)) if (!TOP_KEYS.includes(key)) problems.push(`"${key}" is not a field of tool format ${TOOL_FORMAT}.`);

  const id = data.id;
  if (typeof id !== 'string' || !TOOL_ID_RE.test(id)) problems.push('id must look like "tool:word_count": lowercase letters, digits and underscores after "tool:".');

  const description = data.description;
  if (description !== undefined) {
    if (typeof description !== 'string' || description.includes('\n') || [...description].length > MAX_DESCRIPTION_CHARS) {
      problems.push(`description must be one line of at most ${MAX_DESCRIPTION_CHARS} characters.`);
    }
  }

  const start = data.start;
  if (!isObject(start) || typeof start.module !== 'string' || Object.keys(start).length !== 1) {
    problems.push('start must be {"module": "<file>.mjs"}. Tool format 1 has no other way to start a tool.');
  } else if (!MODULE_FILE_RE.test(start.module)) {
    problems.push(`start.module "${String(start.module).slice(0, 80)}" must be the name of a .mjs file directly in the tool's folder.`);
  }

  const ops = data.operations;
  const operations: OwnOperationDeclaration[] = [];
  if (!Array.isArray(ops) || ops.length === 0 || ops.length > MAX_OPERATIONS) {
    problems.push(`operations must be a list of 1 to ${MAX_OPERATIONS} operations.`);
  } else {
    const names = new Set<string>();
    ops.forEach((op, i) => {
      const where = `operations[${i}]`;
      if (!isObject(op)) {
        problems.push(`${where} must be an object.`);
        return;
      }
      for (const key of Object.keys(op)) if (!OPERATION_KEYS.includes(key)) problems.push(`${where}: "${key}" is not a field of an operation.`);
      const name = op.name;
      if (typeof name !== 'string' || !OPERATION_NAME_RE.test(name)) {
        problems.push(`${where}.name must be lowercase letters, digits and underscores, start with a letter, and have at most 40 characters.`);
      } else if (names.has(name)) {
        problems.push(`${where}.name "${name}" is used twice.`);
      } else {
        names.add(name);
      }
      if (typeof op.action !== 'string' || !ACTION_ID_RE.test(op.action)) problems.push(`${where}.action must look like "action:text.count".`);
      if (op.effect !== 'read' && op.effect !== 'change') problems.push(`${where}.effect must be "read" or "change".`);
      if (typeof op.description !== 'string' || op.description.trim() === '' || op.description.length > MAX_OPERATION_DESCRIPTION_CHARS) {
        problems.push(`${where}.description must be a text of 1 to ${MAX_OPERATION_DESCRIPTION_CHARS} characters. The model reads it.`);
      }
      const input = checkInput(op.input, where, problems);
      if (typeof name === 'string' && typeof op.action === 'string' && (op.effect === 'read' || op.effect === 'change') && typeof op.description === 'string') {
        operations.push({ name, action: op.action, effect: op.effect, description: op.description, input });
      }
    });
  }

  const creds = data.credentials;
  const credentials: string[] = [];
  if (creds !== undefined) {
    if (!Array.isArray(creds)) problems.push('credentials must be a list of credential ids.');
    else {
      creds.forEach((c, i) => {
        if (!isCredentialId(c)) problems.push(`credentials[${i}] must look like "credential:word_count.key".`);
        else if (HARNESS_CREDENTIALS.includes(c)) problems.push(`credentials[${i}] "${c}" belongs to the harness itself. A tool cannot declare it.`);
        else if (credentials.includes(c)) problems.push(`credentials[${i}] "${c}" is listed twice.`);
        else credentials.push(c);
      });
    }
  }

  if (problems.length > 0) return { ok: false, problems };
  const declaration: ToolDeclaration = {
    tool_format: TOOL_FORMAT,
    id: id as string,
    start: { module: (start as { module: string }).module },
    operations,
    credentials,
  };
  if (typeof description === 'string' && description !== '') declaration.description = description;
  return { ok: true, declaration };
}

function checkInput(input: unknown, where: string, problems: string[]): Record<string, ParameterDeclaration> {
  const out: Record<string, ParameterDeclaration> = {};
  if (input === undefined) return out;
  if (!isObject(input)) {
    problems.push(`${where}.input must be an object that names each parameter.`);
    return out;
  }
  const names = Object.keys(input);
  if (names.length > MAX_PARAMETERS) problems.push(`${where}.input has more than ${MAX_PARAMETERS} parameters.`);
  for (const name of names) {
    const at = `${where}.input.${name}`;
    if (!PARAMETER_NAME_RE.test(name)) problems.push(`${at}: a parameter name has letters, digits and underscores only.`);
    const p = input[name];
    if (!isObject(p)) {
      problems.push(`${at} must be an object with a "type".`);
      continue;
    }
    for (const key of Object.keys(p)) if (!PARAMETER_KEYS.includes(key)) problems.push(`${at}: "${key}" is not a field of a parameter.`);
    if (typeof p.type !== 'string' || !TYPES.includes(p.type as ParameterType)) {
      problems.push(`${at}.type must be one of ${TYPES.join(', ')}.`);
      continue;
    }
    const decl: ParameterDeclaration = { type: p.type as ParameterType };
    if (p.description !== undefined) {
      if (typeof p.description !== 'string' || p.description.length > MAX_OPERATION_DESCRIPTION_CHARS) problems.push(`${at}.description must be a text.`);
      else decl.description = p.description;
    }
    if (p.optional !== undefined) {
      if (typeof p.optional !== 'boolean') problems.push(`${at}.optional must be true or false.`);
      else if (p.optional) decl.optional = true;
    }
    if (p.enum !== undefined) {
      if (decl.type !== 'string') problems.push(`${at}.enum is allowed only for a parameter of type string.`);
      else if (!Array.isArray(p.enum) || p.enum.length === 0 || !p.enum.every((v) => typeof v === 'string')) problems.push(`${at}.enum must be a list of texts.`);
      else decl.enum = [...(p.enum as string[])];
    }
    out[name] = decl;
  }
  return out;
}
