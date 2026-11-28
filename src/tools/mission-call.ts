import { createSdkMcpServer, tool } from '@anthropic-ai/claude-agent-sdk';
import { z } from 'zod';
import { MISSION_CALL_TOOL_ID } from '../manifest/system.js';
import { SYS_CHAT, type MissionId, type ToolContext, type ToolDefinition } from '../types.js';
import { mcpToolName, MISSION_CALL_ACTION, MISSION_CALL_SERVER, MISSION_CALL_TOOL } from './ids.js';
import { errorResult, errorText, okResult, type ToolResult } from './results.js';

/**
 * The hand-over tool of the chat mission (§A.5, §B.3). The model names one mission. The harness
 * checks the name, sends "Calling <mission>.", and gives that mission the user's own message. The
 * model passes no text of its own.
 */

export const missionCallShape = {
  mission: z
    .string()
    .min(1)
    .describe('The name of one mission from the list of missions that came with the message, such as "agent".'),
};

export async function handOver(ctx: ToolContext, args: { mission: string }): Promise<ToolResult> {
  let result;
  try {
    result = await ctx.host.handOver(ctx.missionId, args.mission);
  } catch (err) {
    return errorResult(`The message was not handed over: ${errorText(err)}`);
  }
  if (!result.ok) return errorResult(`The message was not handed over. ${result.reason}`);
  return okResult(
    `The user's message was handed over to ${result.missionName}, which answers the user itself. ` +
      'End your turn now and write nothing more: your final text is not shown to the user.',
  );
}

const RESERVED_FOR: MissionId[] = [SYS_CHAT];

export function missionCallTool(): ToolDefinition {
  return {
    id: MISSION_CALL_TOOL_ID,
    // It changes nothing outside the agent: it only queues the user's message for a mission.
    operations: [{ sdkToolName: mcpToolName(MISSION_CALL_SERVER, MISSION_CALL_TOOL), action: MISSION_CALL_ACTION, effect: 'read' }],
    credentials: [],
    reservedFor: [...RESERVED_FOR],
    provide(ctx) {
      // The registry already rejects the tool in other manifests. This is a second check.
      if (!RESERVED_FOR.includes(ctx.missionId)) return {};
      const call = tool(
        MISSION_CALL_TOOL,
        "Hands the user's message over to another mission, which then answers the user. " +
          'Name one mission from the list that came with the message. Call it at most once.',
        missionCallShape,
        (args) => handOver(ctx, args),
      );
      const server = createSdkMcpServer({ name: MISSION_CALL_SERVER, version: '1.0.0', tools: [call] });
      return { mcpServers: { [MISSION_CALL_SERVER]: server } };
    },
  };
}
