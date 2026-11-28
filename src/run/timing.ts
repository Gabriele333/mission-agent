import type { SDKMessage } from '@anthropic-ai/claude-agent-sdk';
import type { CallTiming } from '../types.js';

/**
 * Records when one SDK call reached each step, and counts the messages that tell why a call is
 * slow (§H). It keeps no content of a message.
 */
export class TimingRecorder {
  readonly timing: CallTiming;

  constructor(
    model: string,
    private readonly now: () => number = Date.now,
  ) {
    this.timing = { model, startedAt: now(), rateLimitEvents: 0, apiRetries: 0 };
  }

  note(raw: SDKMessage): void {
    const msg = raw as unknown as { type?: unknown; subtype?: unknown };
    const t = this.timing;
    if (msg.type === 'system' && msg.subtype === 'init' && t.readyAt === undefined) t.readyAt = this.now();
    if (msg.type === 'system' && msg.subtype === 'api_retry') t.apiRetries += 1;
    if (msg.type === 'rate_limit_event') t.rateLimitEvents += 1;
    if ((msg.type === 'assistant' || msg.type === 'stream_event') && t.firstOutputAt === undefined) t.firstOutputAt = this.now();
    if (msg.type === 'result' && t.resultAt === undefined) t.resultAt = this.now();
  }
}

/**
 * One line for the harness log: the duration of each step in milliseconds after `from`, with no
 * content of the message. A step that did not happen shows as "none".
 */
export function timingLine(what: string, from: number, t: CallTiming, extra: Record<string, number | string | undefined> = {}): string {
  const ms = (at: number | undefined) => (at === undefined ? 'none' : `${Math.max(0, Math.round(at - from))} ms`);
  const parts = [
    `model ${t.model}`,
    `call ${ms(t.startedAt)}`,
    `ready ${ms(t.readyAt)}`,
    `first output ${ms(t.firstOutputAt)}`,
    `result ${ms(t.resultAt)}`,
  ];
  for (const [k, v] of Object.entries(extra)) if (v !== undefined) parts.push(`${k} ${v}`);
  parts.push(`rate_limit_event ${t.rateLimitEvents}`, `api_retry ${t.apiRetries}`);
  if (t.readyProcess !== undefined) parts.push(`ready process ${t.readyProcess ? 'used' : 'not used'}`);
  return `Timing of ${what}: ${parts.join(', ')}.`;
}
