import { describe, expect, it } from 'vitest';
import { decideProposal } from './decide.js';

const INBOX = 'm_k7q3zp2xw9ha';
const AGENT = 'sys-general';
const base = { currentMissionId: INBOX, threshold: 0.8, candidateIds: [AGENT, INBOX] };

describe('decideProposal (§B.3)', () => {
  it('proposes another mission of the list above the threshold', () => {
    expect(decideProposal({ ...base, result: { missionId: AGENT, confidence: 0.9 } }).propose).toBe(AGENT);
  });

  it('proposes nothing at or below the threshold, for the current mission, outside the list, or after a failure', () => {
    expect(decideProposal({ ...base, result: { missionId: AGENT, confidence: 0.8 } }).propose).toBeUndefined();
    expect(decideProposal({ ...base, result: { missionId: INBOX, confidence: 1 } }).propose).toBeUndefined();
    expect(decideProposal({ ...base, result: { missionId: 'm_2vx8qm4rt6pc', confidence: 1 } }).propose).toBeUndefined();
    const failed = decideProposal({ ...base, result: { missionId: AGENT, confidence: 1, failed: true, error: 'timed out' } });
    expect(failed.propose).toBeUndefined();
    expect(failed.reason).toContain('timed out');
  });
});
