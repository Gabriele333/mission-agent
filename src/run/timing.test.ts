import type { SDKMessage } from '@anthropic-ai/claude-agent-sdk';
import { describe, expect, it } from 'vitest';
import { initMsg, resultMsg, textMsg } from './test-helpers.js';
import { TimingRecorder, timingLine } from './timing.js';

const msg = (m: Record<string, unknown>) => m as unknown as SDKMessage;

describe('the timing of a model call (§H)', () => {
  it('notes when the process was ready, the first output and the result, and counts rate limit events and retries', () => {
    let t = 1000;
    const rec = new TimingRecorder('claude-haiku-5-5', () => t);
    t = 1200;
    rec.note(initMsg('s'));
    t = 1300;
    rec.note(msg({ type: 'rate_limit_event', rate_limit_info: { status: 'allowed' } }));
    rec.note(msg({ type: 'system', subtype: 'api_retry', attempt: 1 }));
    t = 2500;
    rec.note(textMsg('Hi'));
    t = 2600;
    rec.note(textMsg('More'));
    rec.note(resultMsg({ result: 'Hi' }));
    t = 9999;
    rec.note(resultMsg({ result: 'again' }));
    expect(rec.timing).toEqual({ model: 'claude-haiku-5-5', startedAt: 1000, readyAt: 1200, firstOutputAt: 2500, resultAt: 2600, rateLimitEvents: 1, apiRetries: 1 });
  });

  it('writes one line with durations from the given start, extra parts, and "none" for a step that did not happen', () => {
    const line = timingLine('a chat message for chat', 900, { model: 'm', startedAt: 1000, readyAt: 1200, rateLimitEvents: 2, apiRetries: 0 }, { sent: '1800 ms' });
    expect(line).toBe('Timing of a chat message for chat: model m, call 100 ms, ready 300 ms, first output none, result none, sent 1800 ms, rate_limit_event 2, api_retry 0.');
  });

  it('says whether a call of the chat mission used the process kept ready', () => {
    const t = { model: 'm', startedAt: 1000, rateLimitEvents: 0, apiRetries: 0 };
    expect(timingLine('x', 1000, { ...t, readyProcess: true })).toMatch(/api_retry 0, ready process used\.$/);
    expect(timingLine('x', 1000, { ...t, readyProcess: false })).toMatch(/api_retry 0, ready process not used\.$/);
  });
});
