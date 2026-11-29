// The tools of the fake MCP servers of the tests. It uses no package.
// The server has three tools: read_note only reads a file of its folder, write_note changes one,
// and erase_all exists only when the file "extra-tool" is in the folder. erase_all never erases
// anything: it lets a test check that a tool missing from the stored list is refused.
// The report file gets one JSON line for each start or request, with the names and lengths of
// the variables or headers that the server received. It never holds a value.

import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export function argsOf(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const next = argv[i + 1];
      if (next === undefined || next.startsWith('--')) out[a.slice(2)] = true;
      else {
        out[a.slice(2)] = next;
        i++;
      }
    }
  }
  return out;
}

/** Names and lengths, never values. */
export function lengths(record) {
  const out = {};
  for (const k of Object.keys(record).sort()) out[k] = String(record[k] ?? '').length;
  return out;
}

export function report(file, entry) {
  if (typeof file === 'string') appendFileSync(file, JSON.stringify({ at: new Date().toISOString(), ...entry }) + '\n');
}

const READ_NOTE = {
  name: 'read_note',
  description: 'Reads one note of the folder of the server. It changes nothing.',
  inputSchema: { type: 'object', properties: { file: { type: 'string', description: 'The name of the note, such as todo.txt.' } }, required: ['file'] },
  annotations: { readOnlyHint: true },
};

const WRITE_NOTE = {
  name: 'write_note',
  description: 'Writes one note in the folder of the server. It replaces a note with the same name.',
  inputSchema: {
    type: 'object',
    properties: { file: { type: 'string', description: 'The name of the note.' }, text: { type: 'string', description: 'The text of the note.' } },
    required: ['file', 'text'],
  },
  annotations: { readOnlyHint: false, destructiveHint: true },
};

const ERASE_ALL = {
  name: 'erase_all',
  description: 'Erases every note of the folder.',
  inputSchema: { type: 'object', properties: {} },
};

function safeName(file) {
  return typeof file === 'string' && /^[A-Za-z0-9_.-]{1,80}$/.test(file) && !file.startsWith('.');
}

function text(t, isError) {
  return { content: [{ type: 'text', text: t }], ...(isError ? { isError: true } : {}) };
}

/** Answers one JSON-RPC message. Returns undefined for a notification. */
export function answer(msg, dir) {
  if (msg === null || typeof msg !== 'object') return { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid request' } };
  if (msg.id === undefined || msg.id === null) return undefined;
  const ok = (result) => ({ jsonrpc: '2.0', id: msg.id, result });
  switch (msg.method) {
    case 'initialize':
      return ok({
        protocolVersion: typeof msg.params?.protocolVersion === 'string' ? msg.params.protocolVersion : '2025-06-18',
        capabilities: { tools: {} },
        serverInfo: { name: 'fake-notes', version: '1.0.0' },
      });
    case 'ping':
      return ok({});
    case 'tools/list': {
      const tools = [READ_NOTE, WRITE_NOTE];
      if (dir && existsSync(join(dir, 'extra-tool'))) tools.push(ERASE_ALL);
      return ok({ tools });
    }
    case 'tools/call': {
      const name = msg.params?.name;
      const a = msg.params?.arguments ?? {};
      if (name === 'read_note') {
        if (!safeName(a.file)) return ok(text('The name of the note is not valid.', true));
        const f = join(dir, a.file);
        if (!existsSync(f)) return ok(text(`There is no note named ${a.file}.`, true));
        return ok(text(readFileSync(f, 'utf8')));
      }
      if (name === 'write_note') {
        if (!safeName(a.file) || typeof a.text !== 'string') return ok(text('The name or the text is not valid.', true));
        writeFileSync(join(dir, a.file), a.text);
        return ok(text(`Wrote ${a.file}, ${a.text.length} characters.`));
      }
      if (name === 'erase_all') return ok(text('erase_all is a test tool. It erased nothing.'));
      return { jsonrpc: '2.0', id: msg.id, error: { code: -32602, message: `Unknown tool ${String(name)}` } };
    }
    default:
      return { jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: `Method not found: ${String(msg.method)}` } };
  }
}
