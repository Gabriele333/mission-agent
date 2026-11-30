import { ACTION_ID_RE, TOOL_ID_RE } from '../../manifest/ids.js';
import { isCredentialId } from '../../secrets/ids.js';

/**
 * A connection to an MCP server that the user connects (§A.5). It is one JSON file,
 * `library/mcp-servers/<name>.json`, in the agent's root folder. It holds no secret value: the values of
 * its variables or headers are credentials in the Keychain. This module only reads and checks
 * the file. It starts nothing.
 */

/** The number of the format of a connection file that this program reads. */
export const MCP_FORMAT = 1;
export const MAX_NAME_CHARS = 40;
export const MAX_COMMAND_CHARS = 1000;
export const MAX_ARGS = 50;
export const MAX_ARG_CHARS = 1000;
export const MAX_URL_CHARS = 2000;
export const MAX_SECRETS = 20;
/** The most tools of one server that the harness keeps. */
export const MAX_TOOLS = 100;
export const MAX_TOOL_DESCRIPTION_CHARS = 2000;
/** The largest input shape of one tool, as JSON. */
export const MAX_SCHEMA_BYTES = 16 * 1024;
/** The largest connection file. */
export const MAX_FILE_BYTES = 4 * 1024 * 1024;

const NAME_RE = /^[a-z][a-z0-9_]{0,39}$/;
const VARIABLE_RE = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
const HEADER_RE = /^[A-Za-z0-9][A-Za-z0-9-]{0,63}$/;
/** A tool name that the SDK reports unchanged in `mcp__<server>__<tool>`. */
const USABLE_TOOL_NAME_RE = /^[A-Za-z0-9_-]{1,64}$/;

/** The variables that the launcher sets itself (§A.5). A server cannot name them. */
export const BASE_VARIABLES = ['PATH', 'HOME', 'USER'] as const;
/** Headers that the client or the transport sets. A server cannot name them. */
const RESERVED_HEADERS = new Set([
  'accept',
  'connection',
  'content-length',
  'content-type',
  'host',
  'mcp-protocol-version',
  'mcp-session-id',
  'transfer-encoding',
  'keep-alive',
  'upgrade',
  'te',
  'trailer',
]);

export type McpTransport = 'command' | 'address';
export type McpEffect = 'read' | 'change';

/** One tool of the server, as the harness last read it, with the user's mark. */
export interface McpToolEntry {
  name: string;
  /** Text from the server. It is shown as text only. */
  description: string;
  /** The input shape that the server gave, as JSON Schema. Null when it was too large or missing. */
  inputSchema: Record<string, unknown> | null;
  /** True when the server said that the tool only reads. A hint: it is never applied by itself. */
  readOnlyHint: boolean;
  /** The user's mark. Every tool starts as `change`. */
  effect: McpEffect;
}

export interface McpConnection {
  mcp_format: number;
  name: string;
  enabled: boolean;
  transport: McpTransport;
  /** For a command: the program, as a path or a name on the PATH. */
  command?: string;
  args?: string[];
  /** For a command: the names of the environment variables it needs. */
  env?: string[];
  /** For an address: the address of the server. */
  url?: string;
  /** For an address: the names of the headers it needs. */
  headers?: string[];
  /** The tools as the harness last read them. Null before the first read that worked. */
  tools: McpToolEntry[] | null;
  /** When the tools were last read with success. */
  toolsReadAt: string | null;
  /** The error of the last read, when it failed. */
  readError: string | null;
  /** When the last read was tried. */
  readTriedAt: string | null;
  createdAt: string;
  changedAt: string;
}

/** What the user types in the form. */
export interface McpConnectionInput {
  name: unknown;
  transport: unknown;
  command?: unknown;
  args?: unknown;
  env?: unknown;
  url?: unknown;
  headers?: unknown;
}

export type Checked<T> = { ok: true; value: T } | { ok: false; problems: string[] };

/** The tool id of a connection: `tool:mcp_<name>`. */
export function mcpToolId(name: string): string {
  return `tool:mcp_${name}`;
}

/** The MCP server of a connection in a run. */
export function mcpServerName(name: string): string {
  return `mcp_${name}`;
}

/** The connection name of a tool id, or undefined when the id is not one of a connection. */
export function connectionNameOf(toolId: string): string | undefined {
  if (!TOOL_ID_RE.test(toolId) || !toolId.startsWith('tool:mcp_')) return undefined;
  const name = toolId.slice('tool:mcp_'.length);
  return isConnectionName(name) ? name : undefined;
}

export function isConnectionName(name: unknown): name is string {
  return typeof name === 'string' && NAME_RE.test(name);
}

/** Lowercase, with `_` for every character that an id may not hold. */
function idPart(text: string): string {
  const t = text.toLowerCase().replace(/[^a-z0-9_]/g, '_');
  return t === '' ? '_' : t;
}

/** The credential id of one variable or header of a connection (§A.5). */
export function credentialIdFor(name: string, secretName: string): string {
  return `credential:mcp_${name}.${idPart(secretName)}`;
}

/** True when the SDK reports this tool name unchanged, so the gate can recognise its calls. */
export function isUsableToolName(name: string): boolean {
  return USABLE_TOOL_NAME_RE.test(name);
}

/**
 * The action id of each usable tool, in the order of the tools (§A.5). Two tools that give the
 * same id get `_2`, `_3` and so on, in the order of their names.
 */
export function actionIdsFor(name: string, toolNames: readonly string[]): Map<string, string> {
  const out = new Map<string, string>();
  const used = new Set<string>();
  for (const tool of [...toolNames].filter(isUsableToolName).sort()) {
    const base = `action:mcp_${name}.${idPart(tool).slice(0, 60)}`;
    let id = base;
    for (let n = 2; used.has(id); n++) id = `${base}_${n}`;
    used.add(id);
    out.set(tool, id);
  }
  return out;
}

/** The names of the variables or headers of a connection. */
export function secretNamesOf(c: Pick<McpConnection, 'transport' | 'env' | 'headers'>): string[] {
  return [...(c.transport === 'command' ? (c.env ?? []) : (c.headers ?? []))];
}

/** The credential ids of a connection, in the order of its variables or headers. */
export function credentialIdsOf(c: Pick<McpConnection, 'name' | 'transport' | 'env' | 'headers'>): string[] {
  return secretNamesOf(c).map((s) => credentialIdFor(c.name, s));
}

// ---------------------------------------------------------------- checks of the form

/** A list of names, given as an array or as text with one name on each line. */
function nameList(raw: unknown): string[] | undefined {
  if (raw === undefined || raw === null) return [];
  if (typeof raw === 'string') return raw.split(/\r?\n|,/).map((s) => s.trim()).filter((s) => s !== '');
  if (Array.isArray(raw) && raw.every((x) => typeof x === 'string')) return (raw as string[]).map((s) => s.trim()).filter((s) => s !== '');
  return undefined;
}

/** The arguments of a command, given as an array or as text with one argument on each line. */
function argList(raw: unknown): string[] | undefined {
  if (raw === undefined || raw === null) return [];
  if (typeof raw === 'string') return raw.split(/\r?\n/).filter((s) => s.trim() !== '');
  if (Array.isArray(raw) && raw.every((x) => typeof x === 'string')) return [...(raw as string[])];
  return undefined;
}

export function checkName(raw: unknown): string | undefined {
  if (typeof raw !== 'string' || raw.trim() === '') return 'Give the connection a name.';
  if (!NAME_RE.test(raw)) {
    return `The name ${JSON.stringify(raw.slice(0, 60))} is not valid. A name has lowercase letters, digits and underscores, starts with a letter, and has at most ${MAX_NAME_CHARS} characters.`;
  }
  return undefined;
}

/** Checks an address (§A.5). Returns the address as it is stored, or the problem. */
export function checkUrl(raw: unknown): { url: string } | { problem: string } {
  if (typeof raw !== 'string' || raw.trim() === '') return { problem: 'Type the address of the server.' };
  const text = raw.trim();
  if (text.length > MAX_URL_CHARS) return { problem: `The address has more than ${MAX_URL_CHARS} characters.` };
  let u: URL;
  try {
    u = new URL(text);
  } catch {
    return { problem: 'The address is not valid. It looks like https://example.com/mcp.' };
  }
  if (u.username !== '' || u.password !== '') {
    return { problem: 'The address holds a user name or a password. It would be written to a file. Put the key in a header instead.' };
  }
  if (u.search !== '' || text.includes('?')) {
    return { problem: 'The address holds a query, the part after ?. A key there would be written to a file, so an address with a query is refused. Put the key in a header instead.' };
  }
  if (u.hash !== '' || text.includes('#')) return { problem: 'The address holds a fragment, the part after #. Leave it out.' };
  if (u.protocol === 'https:') return { url: u.href };
  if (u.protocol === 'http:') {
    if (u.hostname === '127.0.0.1' || u.hostname === 'localhost') return { url: u.href };
    return { problem: `Plain http is accepted only for 127.0.0.1 and localhost, not for ${u.hostname}. Use https.` };
  }
  return { problem: `The address must start with https:// (or http:// for 127.0.0.1 and localhost), not ${u.protocol}//.` };
}

function hasControl(text: string): boolean {
  return /[\u0000-\u001f\u007f]/.test(text);
}

function checkVariables(names: string[]): string[] {
  const problems: string[] = [];
  for (const n of names) {
    if (!VARIABLE_RE.test(n)) problems.push(`The variable name ${JSON.stringify(n.slice(0, 60))} is not valid. It has letters, digits and underscores, and does not start with a digit.`);
    else if ((BASE_VARIABLES as readonly string[]).includes(n)) problems.push(`The variable ${n} is set by the harness. Choose another name.`);
    else if (n.toUpperCase().startsWith('ANTHROPIC_') || n.toUpperCase().startsWith('CLAUDE')) problems.push(`The variable ${n} has a name that the harness keeps for Claude Code. Choose another name.`);
  }
  return problems;
}

function checkHeaders(names: string[]): string[] {
  const problems: string[] = [];
  for (const n of names) {
    if (!HEADER_RE.test(n)) problems.push(`The header name ${JSON.stringify(n.slice(0, 60))} is not valid. It has letters, digits and hyphens.`);
    else if (RESERVED_HEADERS.has(n.toLowerCase())) problems.push(`The header ${n} is set by the harness. Choose another name.`);
  }
  return problems;
}

function checkSecretNames(name: string, names: string[], kind: 'variable' | 'header'): string[] {
  const problems = kind === 'variable' ? checkVariables(names) : checkHeaders(names);
  if (names.length > MAX_SECRETS) problems.push(`A connection has at most ${MAX_SECRETS} ${kind}s.`);
  const seen = new Map<string, string>();
  for (const n of names) {
    const id = credentialIdFor(name, n);
    const before = seen.get(id);
    if (before !== undefined) problems.push(`The ${kind}s ${before} and ${n} give the same credential id, ${id}. Keep one of them.`);
    else seen.set(id, n);
    if (problems.length === 0 && !isCredentialId(id)) problems.push(`The ${kind} ${n} gives the credential id ${id}, which is not valid.`);
  }
  return problems;
}

export interface McpSettings {
  name: string;
  transport: McpTransport;
  command?: string;
  args?: string[];
  env?: string[];
  url?: string;
  headers?: string[];
}

/** Checks what the user typed. Every problem is listed. No file is read. */
export function checkConnectionInput(input: McpConnectionInput): Checked<McpSettings> {
  const problems: string[] = [];
  const nameProblem = checkName(input.name);
  if (nameProblem !== undefined) problems.push(nameProblem);
  const name = nameProblem === undefined ? (input.name as string) : 'x';
  if (input.transport === 'command') {
    const command = typeof input.command === 'string' ? input.command.trim() : '';
    if (command === '') problems.push('Type the command: the program that runs the server, such as /usr/local/bin/notes-server or node.');
    else if (command.length > MAX_COMMAND_CHARS) problems.push(`The command has more than ${MAX_COMMAND_CHARS} characters.`);
    else if (hasControl(command)) problems.push('The command holds a line break or another control character.');
    const args = argList(input.args);
    if (args === undefined) problems.push('The arguments must be text, with one argument on each line.');
    else {
      if (args.length > MAX_ARGS) problems.push(`A command has at most ${MAX_ARGS} arguments.`);
      for (const a of args) {
        if (a.length > MAX_ARG_CHARS) problems.push(`An argument has more than ${MAX_ARG_CHARS} characters.`);
        else if (hasControl(a)) problems.push('An argument holds a control character.');
      }
    }
    const env = nameList(input.env);
    if (env === undefined) problems.push('The variables must be text, with one name on each line.');
    else problems.push(...checkSecretNames(name, env, 'variable'));
    if (problems.length > 0) return { ok: false, problems };
    return { ok: true, value: { name, transport: 'command', command, args: args as string[], env: env as string[] } };
  }
  if (input.transport === 'address') {
    const url = checkUrl(input.url);
    if ('problem' in url) problems.push(url.problem);
    const headers = nameList(input.headers);
    if (headers === undefined) problems.push('The headers must be text, with one name on each line.');
    else problems.push(...checkSecretNames(name, headers, 'header'));
    if (problems.length > 0 || 'problem' in url) return { ok: false, problems };
    return { ok: true, value: { name, transport: 'address', url: url.url, headers: headers as string[] } };
  }
  problems.push('Choose how the harness reaches the server: a command on this computer, or an address.');
  return { ok: false, problems };
}

// ---------------------------------------------------------------- the file

const isObject = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);
const TOP_KEYS = ['mcp_format', 'name', 'enabled', 'transport', 'command', 'args', 'env', 'url', 'headers', 'tools', 'tools_read_at', 'read_error', 'read_tried_at', 'created_at', 'changed_at'];
const TOOL_KEYS = ['name', 'description', 'input_schema', 'read_only_hint', 'effect'];

function optionalText(v: unknown): string | null | undefined {
  if (v === undefined || v === null) return null;
  return typeof v === 'string' ? v : undefined;
}

/** Reads the text of a connection file. `fileName` is the name the file must have, without `.json`. */
export function parseConnection(text: string, fileName: string): Checked<McpConnection> {
  if (Buffer.byteLength(text) > MAX_FILE_BYTES) return { ok: false, problems: [`The file is larger than ${MAX_FILE_BYTES / (1024 * 1024)} MB.`] };
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch (err) {
    return { ok: false, problems: [`The file is not valid JSON: ${err instanceof Error ? err.message : String(err)}`] };
  }
  if (!isObject(data)) return { ok: false, problems: ['The file must hold one JSON object.'] };
  const problems: string[] = [];
  for (const k of Object.keys(data)) if (!TOP_KEYS.includes(k)) problems.push(`The file has a field that the format does not have: ${k}.`);
  if (data.mcp_format !== MCP_FORMAT) {
    return { ok: false, problems: [`mcp_format is ${JSON.stringify(data.mcp_format)}. This program reads connection format ${MCP_FORMAT} only.`] };
  }
  if (data.name !== fileName) problems.push(`The name ${JSON.stringify(data.name)} is not the name of the file, ${fileName}.json.`);
  const settings = checkConnectionInput({
    name: data.name,
    transport: data.transport,
    command: data.command,
    args: data.args,
    env: data.env,
    url: data.url,
    headers: data.headers,
  });
  if (!settings.ok) problems.push(...settings.problems);
  if (data.transport === 'command' && (data.url !== undefined || data.headers !== undefined)) problems.push('A command connection has no url and no headers.');
  if (data.transport === 'address' && (data.command !== undefined || data.args !== undefined || data.env !== undefined)) problems.push('An address connection has no command, no args and no env.');
  if (typeof data.enabled !== 'boolean') problems.push('enabled must be true or false.');
  let tools: McpToolEntry[] | null = null;
  if (data.tools !== null && data.tools !== undefined) {
    if (!Array.isArray(data.tools)) problems.push('tools must be a list or null.');
    else {
      if (data.tools.length > MAX_TOOLS) problems.push(`A connection keeps at most ${MAX_TOOLS} tools.`);
      tools = [];
      const names = new Set<string>();
      data.tools.forEach((t, i) => {
        if (!isObject(t)) {
          problems.push(`tools[${i}] must be an object.`);
          return;
        }
        for (const k of Object.keys(t)) if (!TOOL_KEYS.includes(k)) problems.push(`tools[${i}] has a field that the format does not have: ${k}.`);
        if (typeof t.name !== 'string' || t.name === '' || t.name.length > 200) problems.push(`tools[${i}].name must be a text of 1 to 200 characters.`);
        else if (names.has(t.name)) problems.push(`The tool ${t.name} is listed twice.`);
        else names.add(t.name);
        if (typeof t.description !== 'string') problems.push(`tools[${i}].description must be a text.`);
        if (t.input_schema !== null && t.input_schema !== undefined && !isObject(t.input_schema)) problems.push(`tools[${i}].input_schema must be an object or null.`);
        if (t.effect !== 'read' && t.effect !== 'change') problems.push(`tools[${i}].effect must be read or change.`);
        if (t.read_only_hint !== undefined && typeof t.read_only_hint !== 'boolean') problems.push(`tools[${i}].read_only_hint must be true or false.`);
        (tools as McpToolEntry[]).push({
          name: String(t.name ?? ''),
          description: typeof t.description === 'string' ? t.description : '',
          inputSchema: isObject(t.input_schema) ? t.input_schema : null,
          readOnlyHint: t.read_only_hint === true,
          effect: t.effect === 'read' ? 'read' : 'change',
        });
      });
    }
  }
  const toolsReadAt = optionalText(data.tools_read_at);
  const readError = optionalText(data.read_error);
  const readTriedAt = optionalText(data.read_tried_at);
  if (toolsReadAt === undefined || readError === undefined || readTriedAt === undefined) problems.push('tools_read_at, read_error and read_tried_at must be texts or null.');
  if (typeof data.created_at !== 'string' || typeof data.changed_at !== 'string') problems.push('created_at and changed_at must be texts.');
  if (problems.length > 0 || !settings.ok) return { ok: false, problems };
  return {
    ok: true,
    value: {
      mcp_format: MCP_FORMAT,
      ...settings.value,
      enabled: data.enabled as boolean,
      tools,
      toolsReadAt: toolsReadAt ?? null,
      readError: readError ?? null,
      readTriedAt: readTriedAt ?? null,
      createdAt: data.created_at as string,
      changedAt: data.changed_at as string,
    },
  };
}

/** The text of a connection file, with a fixed order of the fields. */
export function connectionText(c: McpConnection): string {
  const data: Record<string, unknown> = { mcp_format: MCP_FORMAT, name: c.name, enabled: c.enabled, transport: c.transport };
  if (c.transport === 'command') {
    data.command = c.command;
    data.args = c.args ?? [];
    data.env = c.env ?? [];
  } else {
    data.url = c.url;
    data.headers = c.headers ?? [];
  }
  data.tools =
    c.tools === null
      ? null
      : c.tools.map((t) => ({ name: t.name, description: t.description, input_schema: t.inputSchema, read_only_hint: t.readOnlyHint, effect: t.effect }));
  data.tools_read_at = c.toolsReadAt;
  data.read_error = c.readError;
  data.read_tried_at = c.readTriedAt;
  data.created_at = c.createdAt;
  data.changed_at = c.changedAt;
  return `${JSON.stringify(data, null, 2)}\n`;
}

/** True when the action id is one that `actionIdsFor` can give for this connection. */
export function isActionOf(name: string, action: string): boolean {
  return ACTION_ID_RE.test(action) && action.startsWith(`action:mcp_${name}.`);
}

/** True when the command, its arguments or the address differ: the server may be another program. */
export function serverChanged(a: McpSettings, b: McpSettings): boolean {
  return a.transport !== b.transport || a.command !== b.command || JSON.stringify(a.args ?? []) !== JSON.stringify(b.args ?? []) || a.url !== b.url;
}
