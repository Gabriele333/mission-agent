import { MANIFEST_FORMAT, type GateKind, type GateRule, type Manifest, type ToolOperation } from '../types.js';

/**
 * The access rule of §D.3. Each operation of a tool has one of three states for a mission: off,
 * ask or allowed. The manifest holds them as gates: `gate:allow` is allowed, `gate:require_approval`
 * is ask, and `gate:deny` or no gate is off. A tool that the manifest does not list is off for every
 * operation. A manifest with `format: 2` follows this rule. A manifest without it is a legacy
 * manifest, from before version 0.2.10, where an operation with no gate ran when it only read and
 * asked when it changed something. `convertLegacy` writes those defaults as gates.
 */

export type AccessState = 'off' | 'ask' | 'allowed';

export const ACCESS_STATES: readonly AccessState[] = ['off', 'ask', 'allowed'];

/** The words the user sees for each state. */
export const ACCESS_WORDS: Record<AccessState, string> = { off: 'Off', ask: 'Ask', allowed: 'Allowed' };

/** The operations of a tool by its id. Undefined for a tool that does not exist. */
export type OperationsOf = (toolId: string) => readonly ToolOperation[] | undefined;

const STRICTNESS: Record<GateKind, number> = { 'gate:allow': 0, 'gate:require_approval': 1, 'gate:deny': 2 };

/** True for a manifest written before version 0.2.10, which has no `format: 2`. */
export function isLegacyManifest(m: Pick<Manifest, 'format'>): boolean {
  return m.format !== MANIFEST_FORMAT;
}

/** The most restrictive gate of a list for one action, with the first note of that kind. */
export function strictestGate(gates: readonly GateRule[], action: string): { kind: GateKind; note?: string } | undefined {
  let best: { kind: GateKind; note?: string } | undefined;
  for (const rule of gates) {
    if (rule.for !== action || !(rule.use in STRICTNESS)) continue;
    if (best === undefined || STRICTNESS[rule.use] > STRICTNESS[best.kind]) {
      best = rule.note === undefined ? { kind: rule.use } : { kind: rule.use, note: rule.note };
    } else if (rule.use === best.kind && best.note === undefined && rule.note !== undefined) {
      best.note = rule.note;
    }
  }
  return best;
}

/** The state that the gates give an action under the rule of format 2. It does not look at the list of tools. */
export function gateState(gates: readonly GateRule[], action: string): AccessState {
  const gate = strictestGate(gates, action);
  if (gate?.kind === 'gate:allow') return 'allowed';
  if (gate?.kind === 'gate:require_approval') return 'ask';
  return 'off';
}

/**
 * The state of one operation of a tool for a mission of format 2. A tool that the manifest does not
 * list is off. `alwaysAsks` is true for an action that waits for approval whenever it is on, such as
 * a shell command or a registry action (§C.5, §4.2): allowed then means ask.
 */
export function operationState(m: Pick<Manifest, 'tools' | 'gates'>, toolId: string, action: string, alwaysAsks = false): AccessState {
  if (!m.tools.includes(toolId)) return 'off';
  const state = gateState(m.gates, action);
  return alwaysAsks && state === 'allowed' ? 'ask' : state;
}

/** The note of the ask gate of an action, if it has one. */
export function askNote(gates: readonly GateRule[], action: string): string | undefined {
  const gate = strictestGate(gates, action);
  return gate?.kind === 'gate:require_approval' ? gate.note : undefined;
}

/**
 * The gate that the rule before version 0.2.10 gave each operation of the listed tools that has no
 * gate: `gate:allow` for an operation that only reads, `gate:require_approval` for one that changes
 * something. When two listed tools declare the same action, one reading and one changing, the action
 * gets `gate:require_approval`: one gate covers both, and the stricter one is kept.
 */
export function legacyDefaults(m: Pick<Manifest, 'tools' | 'gates'>, operationsOf: OperationsOf): GateRule[] {
  const wanted = new Map<string, GateKind>();
  for (const toolId of m.tools) {
    for (const op of operationsOf(toolId) ?? []) {
      if (m.gates.some((g) => g.for === op.action)) continue;
      const kind: GateKind = op.effect === 'read' ? 'gate:allow' : 'gate:require_approval';
      if (wanted.get(op.action) !== 'gate:require_approval') wanted.set(op.action, kind);
    }
  }
  return [...wanted].map(([action, kind]) => ({ use: kind, for: action }));
}

/**
 * Converts a legacy manifest to format 2 with the same decision for every operation: each operation
 * of a listed tool that has no gate gets the gate of its old default. A manifest of format 2 is
 * returned as it is. The result is a new object.
 */
export function convertLegacy(m: Manifest, operationsOf: OperationsOf): { manifest: Manifest; added: GateRule[] } {
  if (!isLegacyManifest(m)) return { manifest: m, added: [] };
  const added = legacyDefaults(m, operationsOf);
  return { manifest: { ...structuredClone(m), format: MANIFEST_FORMAT, gates: [...m.gates.map((g) => ({ ...g })), ...added] }, added };
}

/** The actions of a tool, without repeats, in the order of its declaration. */
export function actionsOf(ops: readonly ToolOperation[]): string[] {
  return [...new Set(ops.map((o) => o.action))];
}

/** True when an action is a changing operation of a tool that the manifest lists, or of a tool that is not known. */
export function isChangingAction(m: Pick<Manifest, 'tools'>, action: string, operationsOf: OperationsOf): boolean {
  let known = false;
  for (const toolId of m.tools) {
    for (const op of operationsOf(toolId) ?? []) {
      if (op.action !== action) continue;
      known = true;
      if (op.effect === 'change') return true;
    }
  }
  return !known;
}

export interface AccessChange {
  action: string;
  state: AccessState;
  /** The note of an ask gate. An empty text removes the note. Undefined keeps the note it has. */
  note?: string;
}

/**
 * Sets the state of some operations of one tool, as the Settings page does (chapter 5.2, 5.4). The
 * tool is in the list of tools exactly when at least one of its operations is not off: the first
 * operation that is switched on adds the tool, and the last one that is switched off removes the
 * tool and its gates. A `gate:deny` that is already there stays when its operation is set to off,
 * so its note is kept. A gate of an action that another listed tool also declares is kept when the
 * tool is removed. Returns a new manifest of format 2.
 */
export function setToolAccess(
  m: Manifest,
  toolId: string,
  operationsOf: OperationsOf,
  changes: readonly AccessChange[],
): Manifest {
  const ops = operationsOf(toolId) ?? [];
  const own = new Set(actionsOf(ops));
  let gates = m.gates.map((g) => ({ ...g }));
  for (const change of changes) {
    if (!own.has(change.action)) throw new Error(`${change.action} is not an operation of ${toolId}.`);
    const before = strictestGate(gates, change.action);
    const keptNote = change.note === undefined ? (before?.kind === 'gate:require_approval' ? before.note : undefined) : change.note.trim() || undefined;
    if (change.state === 'off' && before?.kind === 'gate:deny') continue;
    gates = gates.filter((g) => g.for !== change.action);
    if (change.state === 'allowed') gates.push({ use: 'gate:allow', for: change.action });
    if (change.state === 'ask') gates.push(keptNote === undefined ? { use: 'gate:require_approval', for: change.action } : { use: 'gate:require_approval', for: change.action, note: keptNote });
  }
  const anyOn = [...own].some((a) => gateState(gates, a) !== 'off');
  let tools = [...m.tools];
  if (anyOn && !tools.includes(toolId)) tools.push(toolId);
  if (!anyOn && tools.includes(toolId)) {
    tools = tools.filter((t) => t !== toolId);
    const shared = new Set(tools.flatMap((t) => actionsOf(operationsOf(t) ?? [])));
    gates = gates.filter((g) => !own.has(g.for) || shared.has(g.for));
  }
  return { ...structuredClone(m), format: MANIFEST_FORMAT, tools, gates };
}

/** One operation of a tool with its state, for the approval text and the pages. */
export interface OperationAccess {
  action: string;
  effect: 'read' | 'change';
  state: AccessState;
  note?: string;
}

/** The state of each operation of a tool for a mission of format 2. */
export function toolAccess(m: Pick<Manifest, 'tools' | 'gates'>, toolId: string, ops: readonly ToolOperation[], alwaysAsks: (action: string) => boolean = () => false): OperationAccess[] {
  const seen = new Set<string>();
  const out: OperationAccess[] = [];
  for (const op of ops) {
    if (seen.has(op.action)) continue;
    seen.add(op.action);
    const state = operationState(m, toolId, op.action, alwaysAsks(op.action));
    const note = state === 'ask' ? askNote(m.gates, op.action) : undefined;
    out.push(note === undefined ? { action: op.action, effect: op.effect, state } : { action: op.action, effect: op.effect, state, note });
  }
  return out;
}

/** The short name of an action for the user: `send` for `action:email.send`. */
export function actionLabel(action: string): string {
  const dot = action.lastIndexOf('.');
  return dot === -1 ? action : action.slice(dot + 1);
}

/** One line per listed tool: its operations that are on, with their state, such as `send Ask, archive Allowed`. */
export function accessLines(
  m: Pick<Manifest, 'tools' | 'gates'>,
  operationsOf: OperationsOf,
  alwaysAsks: (action: string) => boolean = () => false,
  options: { withOff?: boolean } = {},
): string[] {
  return m.tools.map((toolId) => {
    const ops = operationsOf(toolId);
    if (ops === undefined) return `${toolId}: not known here, so every operation is off`;
    const all = toolAccess(m, toolId, ops, alwaysAsks);
    const shown = options.withOff === true ? all : all.filter((o) => o.state !== 'off');
    if (shown.length === 0) return `${toolId}: every operation is off`;
    const parts = shown.map((o) => `${o.action} ${ACCESS_WORDS[o.state]}${o.note === undefined ? '' : ` (note: ${o.note})`}`);
    return `${toolId}: ${parts.join(', ')}`;
  });
}
