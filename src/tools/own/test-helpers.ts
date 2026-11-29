import { cpSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { McpSdkServerConfigWithInstance } from '@anthropic-ai/claude-agent-sdk';
// Test code only. This package comes with the SDK, and the program itself never imports it.
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';

/** The example tool of the repository (docs/tools.md). */
export const EXAMPLE_TOOL_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '../../../examples/tools/word_count');

/** Copies the example tool into a `tools/` folder. */
export function copyExampleTool(toolsDir: string, name = 'word_count'): string {
  const dir = join(toolsDir, name);
  cpSync(EXAMPLE_TOOL_DIR, dir, { recursive: true });
  return dir;
}

/** Writes a tool folder with the given files. */
export function writeTool(toolsDir: string, name: string, files: Record<string, string | object>): string {
  const dir = join(toolsDir, name);
  mkdirSync(dir, { recursive: true });
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), typeof content === 'string' ? content : JSON.stringify(content, null, 2));
  }
  return dir;
}

/** A small valid declaration with one read operation `echo`. */
export function declaration(name: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    tool_format: 1,
    id: `tool:${name}`,
    start: { module: 'index.mjs' },
    operations: [{ name: 'echo', action: `action:${name}.echo`, effect: 'read', description: 'Returns the text.', input: { text: { type: 'string' } } }],
    ...extra,
  };
}

/**
 * Calls one tool of an in-process MCP server through a real MCP client, as the SDK does: the
 * server checks the input against its schema and runs the handler.
 */
export async function callMcpTool(
  server: McpSdkServerConfigWithInstance,
  tool: string,
  args: Record<string, unknown>,
): Promise<{ text: string; isError: boolean }> {
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await server.instance.connect(serverSide);
  const client = new Client({ name: 'test', version: '1.0.0' });
  await client.connect(clientSide);
  try {
    const out = (await client.callTool({ name: tool, arguments: args })) as { content?: { type: string; text?: string }[]; isError?: boolean };
    const text = (out.content ?? []).map((c) => c.text ?? '').join('');
    return { text, isError: out.isError === true };
  } finally {
    await client.close();
    await server.instance.close();
  }
}
