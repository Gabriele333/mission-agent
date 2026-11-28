import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { SYS_CHAT, SYS_GENERAL } from '../types.js';
import { handOver, missionCallTool } from './mission-call.js';
import { makeHarness, textOf, type Harness } from './test-helpers.js';

let h: Harness;
beforeEach(() => {
  h = makeHarness();
});
afterEach(() => h.cleanUp());

describe('the hand-over tool (§B.3)', () => {
  it('passes the name to the harness and tells the model to end its turn', async () => {
    const r = await handOver(h.ctx(SYS_CHAT), { mission: 'agent' });
    expect(h.host.handedOver).toEqual([{ from: SYS_CHAT, target: 'agent' }]);
    expect(r.isError).toBeUndefined();
    expect(textOf(r)).toBe(
      "The user's message was handed over to agent, which answers the user itself. " +
        'End your turn now and write nothing more: your final text is not shown to the user.',
    );
  });

  it('returns the reason of a refusal as an error', async () => {
    h.host.handOverResult = () => ({ ok: false, reason: 'The message was already handed over to agent. A message is handed over once.' });
    const r = await handOver(h.ctx(SYS_CHAT), { mission: 'news' });
    expect(r.isError).toBe(true);
    expect(textOf(r)).toBe('The message was not handed over. The message was already handed over to agent. A message is handed over once.');
  });

  it('is reserved for the chat mission and gives other missions nothing', () => {
    const t = missionCallTool();
    expect(t.reservedFor).toEqual([SYS_CHAT]);
    expect(t.operations.map((o) => o.sdkToolName)).toEqual(['mcp__mission_call__call_mission']);
    expect(t.provide(h.ctx(SYS_GENERAL))).toEqual({});
    expect(Object.keys(t.provide(h.ctx(SYS_CHAT)).mcpServers ?? {})).toEqual(['mission_call']);
  });

  it('is in the chat mission, which has no web tool', () => {
    const chat = h.registry.get(SYS_CHAT)!;
    expect(chat.tools).toEqual(['tool:mission_call']);
    expect(chat.model).toBeUndefined();
  });
});
