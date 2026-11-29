import {
  query,
  startup,
  type AccountInfo,
  type McpServerConfig,
  type McpSetServersResult,
  type Options,
  type SDKMessage,
  type SDKUserMessage,
} from '@anthropic-ai/claude-agent-sdk';

/** The part of the SDK's `Query` object that the run engine uses. Tests pass a fake. */
export interface RunQuery extends AsyncIterable<SDKMessage> {
  /** Works only when the prompt is given as a stream of messages. */
  interrupt(): Promise<unknown>;
  close(): void;
  accountInfo(): Promise<AccountInfo>;
  /**
   * Gives the run its MCP servers on the standard input of Claude Code (§A.5). The run calls it
   * only when it has an MCP server that the user connected. A fake without it cannot run one.
   */
  setMcpServers?(servers: Record<string, McpServerConfig>): Promise<McpSetServersResult>;
}

export type QueryFn = (params: { prompt: string | AsyncIterable<SDKUserMessage>; options: Options }) => RunQuery;

export const sdkQuery: QueryFn = query;

/** The part of the SDK's `WarmQuery` that the run engine uses: a started process that waits for its prompt. */
export interface ReadyQuery {
  /** Sends the prompt to the process. It can be called once. */
  query(prompt: string | AsyncIterable<SDKUserMessage>): RunQuery;
  /** Ends the process without a prompt. */
  close(): void;
}

/** Starts an SDK process with the options of a run, before the run (§3.3). Tests pass a fake. */
export type StartupFn = (params: { options: Options; initializeTimeoutMs?: number }) => Promise<ReadyQuery>;

export const sdkStartup: StartupFn = startup;

export function userMessage(text: string): SDKUserMessage {
  return { type: 'user', message: { role: 'user', content: text }, parent_tool_use_id: null };
}
