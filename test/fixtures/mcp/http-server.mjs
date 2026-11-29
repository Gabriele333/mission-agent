#!/usr/bin/env node
// A fake MCP server over HTTP on 127.0.0.1, for the tests. It uses no package.
// node http-server.mjs --dir <folder> [--port <n>] [--report <file>] [--sse] [--require-header <name>]
// It prints "listening <port>" on its first line of output.
//   --sse answers each request as a stream of server-sent events instead of JSON.
//   --require-header answers 401 to a request without that header.

import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { answer, argsOf, lengths, report } from './fake-mcp.mjs';

const args = argsOf(process.argv.slice(2));
const dir = typeof args.dir === 'string' ? args.dir : process.cwd();
const required = typeof args['require-header'] === 'string' ? args['require-header'].toLowerCase() : undefined;
const sessions = new Set();

const server = createServer((req, res) => {
  const chunks = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', () => {
    // Node gives the header names in lowercase.
    const headers = { ...req.headers };
    report(args.report, { event: 'request', transport: 'http', method: req.method, path: req.url, headers: lengths(headers) });
    if (required !== undefined && headers[required] === undefined) {
      res.writeHead(401, { 'content-type': 'text/plain' });
      res.end('A header is missing.');
      return;
    }
    if (req.method === 'DELETE') {
      sessions.delete(headers['mcp-session-id']);
      res.writeHead(200);
      res.end();
      return;
    }
    if (req.method !== 'POST') {
      res.writeHead(405, { allow: 'POST, DELETE' });
      res.end();
      return;
    }
    let msg;
    try {
      msg = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    } catch {
      res.writeHead(400, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }));
      return;
    }
    if (msg && msg.method === 'tools/call') report(args.report, { event: 'call', tool: msg.params?.name });
    const out = answer(msg, dir);
    const extra = {};
    if (msg && msg.method === 'initialize') {
      const id = randomUUID();
      sessions.add(id);
      extra['mcp-session-id'] = id;
    }
    if (out === undefined) {
      res.writeHead(202, extra);
      res.end();
      return;
    }
    if (args.sse === true) {
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', ...extra });
      res.write(': a comment line\n\n');
      res.write(`event: message\ndata: ${JSON.stringify(out)}\n\n`);
      res.end();
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json', ...extra });
    res.end(JSON.stringify(out));
  });
});

server.listen(Number(args.port ?? 0), '127.0.0.1', () => {
  process.stdout.write(`listening ${server.address().port}\n`);
});
process.on('SIGTERM', () => server.close(() => process.exit(0)));
