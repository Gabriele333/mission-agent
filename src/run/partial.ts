import type { SDKMessage } from '@anthropic-ai/claude-agent-sdk';

/**
 * Builds the text of the assistant message that the model is writing, from the SDK's
 * `stream_event` messages (§F.1). Only text deltas count. Thinking deltas, the input of a tool and
 * the messages of a subagent are left out. A new assistant message, for example after a tool
 * call, starts again with an empty text and the next part number.
 */
export class PartialText {
  private text = '';
  private part = 0;

  /** The text so far when this message changed it, else undefined. */
  note(raw: SDKMessage): { text: string; part: number } | undefined {
    const msg = raw as unknown as { type?: unknown; parent_tool_use_id?: unknown; event?: unknown };
    if (msg.type !== 'stream_event' || (msg.parent_tool_use_id !== null && msg.parent_tool_use_id !== undefined)) return undefined;
    const event = (msg.event ?? {}) as { type?: unknown; delta?: { type?: unknown; text?: unknown } };
    if (event.type === 'message_start') {
      this.part += 1;
      this.text = '';
      return { text: '', part: this.part };
    }
    if (event.type !== 'content_block_delta') return undefined;
    const delta = event.delta ?? {};
    if (delta.type !== 'text_delta' || typeof delta.text !== 'string' || delta.text === '') return undefined;
    // A delta before any message_start still belongs to a message.
    if (this.part === 0) this.part = 1;
    this.text += delta.text;
    return { text: this.text, part: this.part };
  }
}
