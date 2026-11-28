import type { Manifest, MissionId, ScopeCheckResult } from '../types.js';
import { CHAT_TRIGGER_ID } from '../triggers/chat.js';

export interface ProposalInput {
  result: ScopeCheckResult;
  /** The current mission. */
  currentMissionId: MissionId;
  /** Usually `config.triageSwitchConfidence`. A proposal needs a confidence above it. */
  threshold: number;
  /** The missions the check could choose. */
  candidateIds: MissionId[];
}

/**
 * The rule of §B.3 for the scope check: propose another mission only when the check picked one of
 * the list, other than the current mission, with a confidence above the threshold. Returns the
 * mission to propose, or undefined, with one sentence for the log.
 */
export function decideProposal(input: ProposalInput): { propose?: MissionId; reason: string } {
  const { result, currentMissionId, threshold } = input;
  if (result.failed === true) return { reason: `The scope check failed: ${result.error ?? 'no reason given'}` };
  const picked = result.missionId;
  if (!input.candidateIds.includes(picked)) return { reason: `The scope check picked ${picked}, which is not in the list.` };
  if (picked === currentMissionId) return { reason: `The scope check kept the current mission (confidence ${result.confidence}).` };
  if (!(result.confidence > threshold)) {
    return { reason: `The scope check picked ${picked} with confidence ${result.confidence}, not above ${threshold}.` };
  }
  return { propose: picked, reason: `The scope check picked ${picked} with confidence ${result.confidence}, above ${threshold}.` };
}

/** The active missions that list `trigger:chat` (§B.3). */
export function chatMissions(manifests: Manifest[]): Manifest[] {
  return manifests.filter((m) => m.status === 'active' && m.triggers.some((t) => t.use === CHAT_TRIGGER_ID));
}
