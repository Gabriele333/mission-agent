import type { Manifest, MissionStatus, ToolSettings } from '../types.js';
import { ACCESS_WORDS, convertLegacy, toolAccess, type OperationsOf } from './access.js';

/**
 * The overview note of a mission (§E.2.3): a Markdown file at the top of the mission's folder,
 * named after the folder, such as `missions/inbox-curator/inbox-curator.md`. The harness writes
 * it from the manifest, so that a person who browses the root folder with a notes app finds
 * everything that belongs to the mission. Edits to it are overwritten.
 */

/** The first line after the header. It also marks a note as one that the harness wrote. */
export const OVERVIEW_LINE = 'The harness generated this note from manifest.yaml. Edits to this note are overwritten.';

/** A text value of the header, quoted so that any text is valid YAML. JSON text is valid YAML. */
const quoted = (text: string) => JSON.stringify(text);

const GATE_WORDS: Record<string, string> = {
  'gate:allow': 'runs with no approval',
  'gate:require_approval': 'asks for approval',
  'gate:deny': 'never runs',
};

/** One trigger as a short text: `chat`, `timer 0 7 * * *`, or the id without `trigger:`. */
function triggerText(t: { use: string; at?: unknown }): string {
  if (t.use === 'trigger:chat') return 'chat';
  if (t.use === 'trigger:cron') return `timer ${String(t.at)}`;
  return t.use.replace(/^trigger:/, '');
}

function list(items: string[], none: string): string[] {
  return items.length === 0 ? [none] : items.map((i) => `- ${i}`);
}

export interface OverviewInput {
  manifest: Manifest;
  /** The name of the mission's folder under `missions/`. */
  folder: string;
  /** The names of the skill folders in `skills/`: the mission's own skills. The library skills come from the manifest. */
  skills: string[];
  /** The operations of each tool, so the note lists the access of each one (§D.3). Without it, the note lists the tool ids only. */
  operationsOf?: OperationsOf;
  /** True for an action that asks whenever it is on, such as a shell command. */
  alwaysAsks?: (action: string) => boolean;
  /** The settings of a tool in words, such as the folders of a Drive tool, or undefined. */
  settingsText?: (toolId: string, settings: ToolSettings) => string | undefined;
}

/** One line per tool, with its operations that are on and their state (§D.3). */
function toolLines(m: Manifest, operationsOf: OperationsOf | undefined, alwaysAsks: (action: string) => boolean, settingsText: OverviewInput['settingsText']): string[] {
  /** The settings of a tool in words, as a sentence after its line, or nothing. */
  const extra = (t: string): string => {
    const s = m.toolSettings?.[t];
    if (s === undefined) return '';
    const text = settingsText?.(t, s);
    return text === undefined || text === '' ? '' : ` ${text}`;
  };
  if (operationsOf === undefined) return m.tools.map((t) => `\`${t}\`${extra(t)}`);
  const access = convertLegacy(m, operationsOf).manifest;
  return m.tools.map((t) => {
    const ops = operationsOf(t);
    if (ops === undefined) return `\`${t}\`: not loaded, so no operation runs.`;
    const on = toolAccess(access, t, ops, alwaysAsks).filter((o) => o.state !== 'off');
    if (on.length === 0) return `\`${t}\`: every operation is off.${extra(t)}`;
    return `\`${t}\`: ${on.map((o) => `\`${o.action}\` ${ACCESS_WORDS[o.state]}${o.note === undefined ? '' : ` (note: ${o.note})`}`).join(', ')}.${extra(t)}`;
  });
}

/** The text of the overview note. It depends only on its input, so it is written only when the manifest or the folder changes. */
export function overviewNoteText({ manifest: m, folder, skills, operationsOf, alwaysAsks, settingsText }: OverviewInput): string {
  const triggers = m.triggers.map(triggerText);
  const header = [
    '---',
    `mission: ${quoted(m.name)}`,
    `id: ${quoted(m.id)}`,
    `status: ${quoted(m.status)}`,
    `version: ${m.version}`,
    `description: ${quoted(m.description)}`,
    triggers.length === 0 ? 'triggers: []' : ['triggers:', ...triggers.map((t) => `  - ${quoted(t)}`)].join('\n'),
    m.tools.length === 0 ? 'tools: []' : ['tools:', ...m.tools.map((t) => `  - ${quoted(t)}`)].join('\n'),
    '---',
  ];
  const timers = m.triggers.filter((t) => t.use === 'trigger:cron').map((t) => `\`${String(t.at)}\``);
  const others = m.triggers.filter((t) => t.use !== 'trigger:cron').map((t) => (t.use === 'trigger:chat' ? 'Chat messages.' : `\`${t.use}\``));
  const gates = m.gates.map((g) => `\`${g.for}\` ${GATE_WORDS[g.use] ?? g.use}.${g.note === undefined ? '' : ` Note: ${g.note}`}`);
  const model = typeof m.model === 'string' && m.model !== '' && m.model !== 'default' ? `\`${m.model}\`` : 'the default model of the agent';
  const e = m.effort as string | undefined;
  const effort = typeof e === 'string' && e !== '' && e !== 'default' ? `\`${e}\`` : 'the default effort of the agent';
  const body = [
    '',
    OVERVIEW_LINE,
    '',
    '## Instructions',
    '',
    m.context.instructions.trimEnd(),
    '',
    '## Timers',
    '',
    ...list(timers, 'No timer.'),
    '',
    '## Other triggers',
    '',
    ...list(others, 'None.'),
    '',
    '## Tools',
    '',
    ...(operationsOf === undefined ? [] : ['Each tool with its operations that are on: Allowed runs with no approval, and Ask waits for the approval of the user. Every other operation is off.', '']),
    ...list(toolLines(m, operationsOf, alwaysAsks ?? (() => false), settingsText), 'No tool besides the ones every mission has.'),
    '',
    '## Gates',
    '',
    ...list(gates, 'No gate. Every operation of a tool is off.'),
    '',
    '## Signals',
    '',
    ...list(m.signals.map((s) => `\`${s}\``), 'No signal besides the approval signals that every mission has.'),
    '',
    '## Model and effort',
    '',
    `- Model: ${model}`,
    `- Effort: ${effort}`,
    '',
    '## Memory',
    '',
    'The index of the notes is [MEMORY.md](memory/MEMORY.md). The notes are in the folder `memory/`.',
    '',
    '## Skills',
    '',
    'Skills of the library that the mission may use, in `library/skills/` of the root folder:',
    '',
    ...list((m.skills ?? []).map((s) => `\`${s}\``), 'None.'),
    '',
    'Its own skills, in the folder `skills/`:',
    '',
    ...list(skills.map((s) => `\`${s}\``), 'None.'),
    '',
    '## Data',
    '',
    "The mission's own files are in the folder `data/`.",
    '',
    '## Archived notes',
    '',
    `The archived notes are in \`archive/memory/${folder}/\` in the root folder. No run can read them.`,
    '',
  ];
  return [...header, ...body].join('\n');
}

/** True when a text is an overview note that the harness wrote for this mission id. */
export function isOverviewNoteOf(text: string, id: string): boolean {
  return text.startsWith('---\n') && text.includes(`\nid: ${quoted(id)}\n`) && text.includes(`\n${OVERVIEW_LINE}\n`);
}

export interface IndexEntry {
  id: string;
  name: string;
  status: MissionStatus;
  folder: string;
  /** False when the folder does not exist, so there is no note to link to. */
  hasNote: boolean;
}

/** The text of `missions/INDEX.md`: one line per mission, with a link to its overview note, its id and its status. */
export function missionsIndexText(entries: IndexEntry[]): string {
  const lines = entries.map((e) => {
    const label = e.hasNote ? `[${e.name}](${e.folder}/${e.folder}.md)` : e.name;
    return `- ${label}: ${e.id}, ${e.status}`;
  });
  return ['# Missions', '', 'Generated by the harness from the manifests. Do not edit.', '', ...lines, ''].join('\n');
}
