import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { MAX_SCHEMA_BYTES, MAX_TOOL_DESCRIPTION_CHARS, MAX_TOOLS } from './format.js';

/**
 * A small MCP client of the harness (§A.5). It starts a server once, asks it for its tools and
 * ends. It speaks MCP over standard input and output, or over HTTP with the Streamable HTTP
 * transport. It calls no model and sends nothing to Anthropic. Every text that the server gives
 * is text from outside: the caller shows it as text and redacts it.
 */

export const PROTOCOL_VERSION = '2025-06-18';
export const READ_TIMEOUT_MS = 30_000;
const MAX_OUTPUT_BYTES = 8 * 1024 * 1024;
const MAX_STDERR_CHARS = 2000;
const MAX_PAGES = 20;
const MAX_ERROR_CHARS = 600;

/** One tool as the server gave it, after the limits of §A.5. */
export interface ServerTool {
  name: string;
  description: string;
  inputSchema: Record<string, unknown> | null;
  readOnlyHint: boolean;
}

export type ReadToolsResult =
  | { ok: true; tools: ServerTool[]; serverInfo: { name: string; version: string } | null; notes: string[] }
  | { ok: false; error: string };

export interface CommandTarget {
  transport: 'command';
  command: string;
  args: string[];
  /** Variable names and their values. */
  env: Record<string, string>;
}

export interface AddressTarget {
  transport: 'address';
  url: string;
  /** Header names and their values. */
  headers: Record<string, string>;
}

export interface ReadOptions {
  /** PATH, HOME and USER of the harness. The launcher keeps only these and the server's own variables. */
  hostEnv: { PATH?: string; HOME?: string; USER?: string };
  /** The folder where a command server starts. Default: HOME. */
  cwd?: string;
  timeoutMs?: number;
  fetchFn?: typeof fetch;
  /** The program that runs the launcher. Default: the Node.js of the harness. */
  node?: string;
}

/** The launcher file next to this module: `launch.js` in the build, `launch.ts` in the source. */
export function launcherPath(): string {
  const js = fileURLToPath(new URL('./launch.js', import.meta.url));
  if (existsSync(js)) return js;
  return fileURLToPath(new URL('./launch.ts', import.meta.url));
}

/** The command line that starts a command server through the launcher. It holds no value. */
export function launcherArgs(target: Pick<CommandTarget, 'command' | 'args'>, keep: readonly string[], cwd: string): string[] {
  return [launcherPath(), '--keep', keep.join(','), '--cwd', cwd, '--', target.command, ...target.args];
}

class ReadError extends Error {}

const isObject = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);

function clip(text: string, n = MAX_ERROR_CHARS): string {
  const t = text.replace(/\s+/g, ' ').trim();
  return t.length > n ? `${t.slice(0, n)}...` : t;
}

/** Replaces each given value in a text, before anything else sees it. */
function hide(text: string, values: readonly string[]): string {
  let out = text;
  for (const v of values) if (v.length >= 4) out = out.split(v).join('[a credential value]');
  return out;
}

/** Turns the pages of `tools/list` into the stored form, with the limits of §A.5. */
export function toolsOf(pages: unknown[]): { tools: ServerTool[]; notes: string[] } {
  const tools: ServerTool[] = [];
  const notes: string[] = [];
  const seen = new Set<string>();
  let total = 0;
  for (const page of pages) {
    if (!isObject(page) || !Array.isArray(page.tools)) throw new ReadError('The answer to tools/list has no list of tools.');
    for (const t of page.tools) {
      if (!isObject(t) || typeof t.name !== 'string' || t.name === '' || t.name.length > 200) {
        throw new ReadError('The answer to tools/list holds a tool without a valid name.');
      }
      if (seen.has(t.name)) continue;
      seen.add(t.name);
      total++;
      if (tools.length >= MAX_TOOLS) continue;
      let description = typeof t.description === 'string' ? t.description : '';
      if (description.length > MAX_TOOL_DESCRIPTION_CHARS) {
        description = description.slice(0, MAX_TOOL_DESCRIPTION_CHARS);
        notes.push(`The description of ${clip(t.name, 80)} was cut to ${MAX_TOOL_DESCRIPTION_CHARS} characters.`);
      }
      let inputSchema = isObject(t.inputSchema) ? t.inputSchema : null;
      if (inputSchema !== null && Buffer.byteLength(JSON.stringify(inputSchema)) > MAX_SCHEMA_BYTES) {
        inputSchema = null;
        notes.push(`The input shape of ${clip(t.name, 80)} is larger than ${MAX_SCHEMA_BYTES / 1024} KB, so it is not kept.`);
      }
      const annotations = isObject(t.annotations) ? t.annotations : {};
      tools.push({ name: t.name, description, inputSchema, readOnlyHint: annotations.readOnlyHint === true });
    }
  }
  if (total > MAX_TOOLS) notes.push(`The server has ${total} tools. The harness keeps the first ${MAX_TOOLS}.`);
  return { tools, notes };
}

function serverInfoOf(result: unknown): { name: string; version: string } | null {
  if (!isObject(result) || !isObject(result.serverInfo)) return null;
  const s = result.serverInfo;
  return { name: clip(String(s.name ?? ''), 100), version: clip(String(s.version ?? ''), 40) };
}

function initializeParams() {
  return { protocolVersion: PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: 'mission-agent', version: '1' } };
}

/** Sends the requests of a read, in order, with any transport. */
async function readWith(request: (method: string, params: unknown) => Promise<unknown>, notify: (method: string) => Promise<void>): Promise<ReadToolsResult> {
  const init = await request('initialize', initializeParams());
  if (!isObject(init) || typeof init.protocolVersion !== 'string') throw new ReadError('The answer to initialize is not the answer of an MCP server.');
  await notify('notifications/initialized');
  const pages: unknown[] = [];
  let cursor: string | undefined;
  for (let i = 0; i < MAX_PAGES; i++) {
    const page = await request('tools/list', cursor === undefined ? {} : { cursor });
    pages.push(page);
    cursor = isObject(page) && typeof page.nextCursor === 'string' && page.nextCursor !== '' ? page.nextCursor : undefined;
    if (cursor === undefined) break;
  }
  const { tools, notes } = toolsOf(pages);
  if (cursor !== undefined) notes.push(`The server has more than ${MAX_PAGES} pages of tools. The harness read the first ${MAX_PAGES}.`);
  return { ok: true, tools, serverInfo: serverInfoOf(init), notes };
}

function rpcError(msg: Record<string, unknown>): string {
  const e = isObject(msg.error) ? msg.error : {};
  return `The server answered with the error ${String(e.code ?? '?')}: ${clip(String(e.message ?? ''), 300)}`;
}

// ---------------------------------------------------------------- standard input and output

/** Starts a command server through the launcher, reads its tools and ends it. Never throws. */
export async function readCommandTools(target: CommandTarget, options: ReadOptions): Promise<ReadToolsResult> {
  const values = Object.values(target.env);
  const timeoutMs = options.timeoutMs ?? READ_TIMEOUT_MS;
  const env: Record<string, string> = {};
  for (const k of ['PATH', 'HOME', 'USER'] as const) {
    const v = options.hostEnv[k];
    if (v !== undefined) env[k] = v;
  }
  Object.assign(env, target.env);
  const cwd = options.cwd ?? options.hostEnv.HOME ?? process.cwd();
  const child = spawn(options.node ?? process.execPath, launcherArgs(target, Object.keys(target.env), cwd), { env, stdio: ['pipe', 'pipe', 'pipe'] });
  let stderr = '';
  let outBytes = 0;
  let buffer = '';
  let nextId = 1;
  const pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
  let failure: Error | undefined;
  const failAll = (e: Error) => {
    if (failure === undefined) failure = e;
    for (const p of pending.values()) p.reject(failure);
    pending.clear();
  };
  // 'close' comes after the last output of the server, so an answer that came before the end is read first.
  const exited = new Promise<void>((resolve) => {
    child.on('close', (code, signal) => {
      const said = stderr.trim() === '' ? '' : ` It wrote: ${clip(stderr, 400)}`;
      failAll(new ReadError(`The server ended${signal !== null ? ` with the signal ${signal}` : ` with the code ${code}`} before it answered.${said}`));
      resolve();
    });
  });

  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (d: string) => {
    if (stderr.length < MAX_STDERR_CHARS) stderr += d.slice(0, MAX_STDERR_CHARS - stderr.length);
  });
  const send = (msg: unknown) => {
    if (!child.stdin.writable) return;
    child.stdin.write(`${JSON.stringify(msg)}\n`);
  };
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (d: string) => {
    outBytes += Buffer.byteLength(d);
    if (outBytes > MAX_OUTPUT_BYTES) {
      failAll(new ReadError(`The server wrote more than ${MAX_OUTPUT_BYTES / (1024 * 1024)} MB.`));
      return;
    }
    buffer += d;
    let i: number;
    while ((i = buffer.indexOf('\n')) !== -1) {
      const line = buffer.slice(0, i).trim();
      buffer = buffer.slice(i + 1);
      if (line === '') continue;
      let msg: unknown;
      try {
        msg = JSON.parse(line);
      } catch {
        failAll(new ReadError(`The server wrote a line that is not an MCP message: ${clip(line, 200)}`));
        return;
      }
      if (!isObject(msg)) {
        failAll(new ReadError('The server wrote a message that is not a JSON object.'));
        return;
      }
      if (typeof msg.method === 'string') {
        // A request of the server. The harness offers nothing, except an answer to ping.
        if (msg.id !== undefined && msg.id !== null) {
          send(msg.method === 'ping' ? { jsonrpc: '2.0', id: msg.id, result: {} } : { jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'Method not found' } });
        }
        continue;
      }
      const p = typeof msg.id === 'number' ? pending.get(msg.id) : undefined;
      if (p === undefined) continue;
      pending.delete(msg.id as number);
      if (msg.error !== undefined) p.reject(new ReadError(rpcError(msg)));
      else p.resolve(msg.result);
    }
  });
  child.on('error', (err) => failAll(new ReadError(`The command could not start: ${err.message}`)));
  child.stdin.on('error', () => undefined);

  const request = (method: string, params: unknown) =>
    new Promise<unknown>((resolve, reject) => {
      if (failure !== undefined) return reject(failure);
      const id = nextId++;
      pending.set(id, { resolve, reject });
      send({ jsonrpc: '2.0', id, method, params });
    });
  const notify = async (method: string) => send({ jsonrpc: '2.0', method });

  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new ReadError(`The server did not answer within ${Math.max(1, Math.round(timeoutMs / 1000))} second(s).`)), timeoutMs);
  });
  let result: ReadToolsResult;
  try {
    result = await Promise.race([readWith(request, notify), timeout]);
  } catch (err) {
    result = { ok: false, error: hide(err instanceof Error ? err.message : String(err), values) };
  } finally {
    clearTimeout(timer);
  }
  // The server ends when its input closes. One that does not end is stopped.
  try {
    child.stdin.end();
  } catch {
    // Already closed.
  }
  const stop = setTimeout(() => child.kill('SIGTERM'), 1000);
  const kill = setTimeout(() => child.kill('SIGKILL'), 3000);
  await Promise.race([exited, new Promise((r) => setTimeout(r, 4000))]);
  clearTimeout(stop);
  clearTimeout(kill);
  if (result.ok) return { ...result, notes: result.notes.map((n) => hide(n, values)) };
  return result;
}

// ---------------------------------------------------------------- HTTP

/** Reads the JSON-RPC messages of an answer, as JSON or as server-sent events. */
async function messagesOf(res: Response): Promise<Record<string, unknown>[]> {
  const type = (res.headers.get('content-type') ?? '').toLowerCase();
  const length = Number(res.headers.get('content-length') ?? '0');
  if (length > MAX_OUTPUT_BYTES) throw new ReadError(`The answer is larger than ${MAX_OUTPUT_BYTES / (1024 * 1024)} MB.`);
  const text = await res.text();
  if (Buffer.byteLength(text) > MAX_OUTPUT_BYTES) throw new ReadError(`The answer is larger than ${MAX_OUTPUT_BYTES / (1024 * 1024)} MB.`);
  const parse = (t: string): unknown => {
    try {
      return JSON.parse(t);
    } catch {
      throw new ReadError(`The server answered with text that is not an MCP message: ${clip(t, 200)}`);
    }
  };
  const out: Record<string, unknown>[] = [];
  const add = (v: unknown) => {
    for (const m of Array.isArray(v) ? v : [v]) {
      if (!isObject(m)) throw new ReadError('The server answered with a message that is not a JSON object.');
      out.push(m);
    }
  };
  if (type.startsWith('text/event-stream')) {
    for (const event of text.replace(/\r\n/g, '\n').split('\n\n')) {
      const data = event
        .split('\n')
        .filter((l) => l.startsWith('data:'))
        .map((l) => l.slice(5).replace(/^ /, ''))
        .join('\n');
      if (data.trim() !== '') add(parse(data));
    }
    return out;
  }
  if (type.startsWith('application/json')) {
    add(parse(text));
    return out;
  }
  throw new ReadError(`The server answered with the type ${clip(type || 'none', 80)}, which is not an MCP answer. Check the address.`);
}

/** Reads the tools of an address server. Never throws. */
export async function readAddressTools(target: AddressTarget, options: ReadOptions): Promise<ReadToolsResult> {
  const values = Object.values(target.headers);
  const fetchFn = options.fetchFn ?? fetch;
  const timeoutMs = options.timeoutMs ?? READ_TIMEOUT_MS;
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), timeoutMs);
  let session: string | undefined;
  let version: string | undefined;
  let nextId = 1;

  const headers = (): Record<string, string> => {
    const h: Record<string, string> = { ...target.headers, 'content-type': 'application/json', accept: 'application/json, text/event-stream' };
    if (session !== undefined) h['mcp-session-id'] = session;
    if (version !== undefined) h['mcp-protocol-version'] = version;
    return h;
  };
  const post = async (body: unknown): Promise<Response> => {
    let res: Response;
    try {
      res = await fetchFn(target.url, { method: 'POST', headers: headers(), body: JSON.stringify(body), redirect: 'error', signal: abort.signal });
    } catch (err) {
      if (abort.signal.aborted) throw new ReadError(`The server did not answer within ${Math.max(1, Math.round(timeoutMs / 1000))} second(s).`);
      const cause = err instanceof Error && err.cause instanceof Error ? ` (${err.cause.message})` : '';
      throw new ReadError(`The address cannot be reached: ${err instanceof Error ? err.message : String(err)}${cause}`);
    }
    if (res.status === 401 || res.status === 403) {
      await res.body?.cancel().catch(() => undefined);
      throw new ReadError(
        `The server refused the request with the status ${res.status}. A header may be missing or wrong. A server that needs a sign-in in a browser is not supported in this version.`,
      );
    }
    return res;
  };
  const request = async (method: string, params: unknown): Promise<unknown> => {
    const id = nextId++;
    const res = await post({ jsonrpc: '2.0', id, method, params });
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      throw new ReadError(`The server answered ${method} with the status ${res.status}${text.trim() === '' ? '' : `: ${clip(text, 200)}`}`);
    }
    const s = res.headers.get('mcp-session-id');
    if (s !== null && s !== '' && session === undefined) session = s;
    const found = (await messagesOf(res)).find((m) => m.id === id);
    if (found === undefined) throw new ReadError(`The server sent no answer to ${method}.`);
    if (found.error !== undefined) throw new ReadError(rpcError(found));
    if (method === 'initialize' && isObject(found.result) && typeof found.result.protocolVersion === 'string') version = found.result.protocolVersion;
    return found.result;
  };
  const notify = async (method: string) => {
    const res = await post({ jsonrpc: '2.0', method });
    await res.body?.cancel().catch(() => undefined);
    if (!res.ok) throw new ReadError(`The server answered ${method} with the status ${res.status}.`);
  };

  let result: ReadToolsResult;
  try {
    result = await readWith(request, notify);
  } catch (err) {
    result = { ok: false, error: hide(err instanceof Error ? err.message : String(err), values) };
  } finally {
    clearTimeout(timer);
  }
  if (session !== undefined) {
    // The session ends. A server that does not support this answers 405, which is fine.
    await fetchFn(target.url, { method: 'DELETE', headers: headers(), redirect: 'error', signal: AbortSignal.timeout(3000) })
      .then((r) => r.body?.cancel())
      .catch(() => undefined);
  }
  if (result.ok) return { ...result, notes: result.notes.map((n) => hide(n, values)) };
  return result;
}

/** Reads the tools of a server of either kind. Never throws. */
export function readServerTools(target: CommandTarget | AddressTarget, options: ReadOptions): Promise<ReadToolsResult> {
  return target.transport === 'command' ? readCommandTools(target, options) : readAddressTools(target, options);
}
