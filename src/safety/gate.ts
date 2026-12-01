import type { Paths } from '../paths.js';
import type {
  AgentConfig,
  Gate,
  GateDecision,
  Manifest,
  ToolCall,
  ToolCatalog,
  ToolDefinition,
} from '../types.js';
import { convertLegacy, strictestGate } from '../manifest/access.js';
import { checkMemoryContent, contentAfterEdit, memoryFileKind } from './memory-limits.js';
import { checkFilePath, errorText, missionAreas, type PathAccess } from './path-rules.js';
import { CORE_SKILL_PREFIX, librarySkillPrefix } from '../skills/names.js';

/** The SDK's file tools. The gate applies the path rules of §E.2.1 to these, never gates. */
export const FILE_TOOL_NAMES = ['Read', 'Write', 'Edit', 'Glob', 'Grep', 'NotebookEdit'] as const;
export type FileToolName = (typeof FILE_TOOL_NAMES)[number];

export const SKILL_TOOL_NAME = 'Skill';
export const SHELL_TOOL_NAME = 'Bash';
export const SHELL_TOOL_ID = 'tool:shell';
/** Used for a shell call when the catalog declares no action for `Bash`. */
export const SHELL_ACTION = 'action:shell.run';

/** SDK tools that the gate always denies, whatever the catalog declares (§C.5). */
export const DENIED_SDK_TOOLS = ['Task', 'Agent', 'PowerShell'] as const;

/** The four registry actions always wait for the user's approval (§4.2). */
export const REGISTRY_ACTIONS = [
  'action:registry.create',
  'action:registry.edit',
  'action:registry.freeze',
  'action:registry.delete',
] as const;

export interface GateOptions {
  paths: Paths;
  config: () => AgentConfig;
  catalog: ToolCatalog;
}

const FILE_TOOLS = new Set<string>(FILE_TOOL_NAMES);
const DENIED = new Set<string>(DENIED_SDK_TOOLS);
const REGISTRY = new Set<string>(REGISTRY_ACTIONS);

/** True for an action that waits for the user's approval whenever it is on: a shell command and the four registry actions (§C.5, §4.2). */
export function alwaysAsks(action: string): boolean {
  return action === SHELL_ACTION || REGISTRY.has(action);
}

/** What the model reads when an operation is off for its mission (§D.3). */
export function offMessage(action: string): string {
  return `The action ${action} is refused: this mission has no access to it. The user can switch it on in the Settings page.`;
}

export function createGate(options: GateOptions): Gate {
  const { paths, config, catalog } = options;

  /** The operations of a tool. The shell has its fixed action when the catalog declares no tool for it. */
  function operationsOf(id: string) {
    const ops = catalog.get(id)?.operations;
    if (ops === undefined && id === SHELL_TOOL_ID) return [{ action: SHELL_ACTION, effect: 'change' as const }];
    return ops;
  }

  function check(call: ToolCall, manifest: Manifest): GateDecision {
    try {
      return decide(call, manifest);
    } catch (err) {
      // A failure of the check itself never lets the call run (§D.3).
      return deny(`The tool ${call.toolName} is refused: the safety check failed (${errorText(err)}).`);
    }
  }

  function decide(call: ToolCall, given: Manifest): GateDecision {
    // A legacy manifest keeps the access it had before version 0.2.10 (§D.3). The registry converts
    // the files when it loads them, so this covers a manifest that did not come from the registry.
    const manifest = convertLegacy(given, operationsOf).manifest;
    if (!isSafeMissionId(manifest.id)) {
      return deny(`The tool call is refused: the mission id "${manifest.id}" is not valid.`);
    }
    if (manifest.status !== 'active') {
      return deny(`The tool call is refused: the mission is ${manifest.status}, so it cannot act.`);
    }
    const input = call.input ?? {};
    if (FILE_TOOLS.has(call.toolName)) return checkFileTool(call.toolName as FileToolName, input, manifest);
    if (call.toolName === SKILL_TOOL_NAME) return checkSkill(input, manifest);
    if (call.toolName === SHELL_TOOL_NAME) return checkShell(input, manifest);
    if (DENIED.has(call.toolName)) {
      return deny(`The tool ${call.toolName} is refused: it is not available to any mission.`);
    }
    return checkDeclared(call.toolName, manifest);
  }

  function checkFileTool(tool: FileToolName, input: Record<string, unknown>, manifest: Manifest): GateDecision {
    switch (tool) {
      case 'Read':
        return pathDecision(tool, input.file_path, 'read', manifest);
      case 'Glob': {
        const patternError = checkPattern('pattern', input.pattern);
        if (patternError) return deny(`${tool} is refused: ${patternError}`);
        return pathDecision(tool, input.path ?? '.', 'read', manifest);
      }
      case 'Grep':
        return checkGrep(input, manifest);
      case 'Write':
        return checkWrite(input, manifest);
      case 'Edit':
        return checkEdit(input, manifest);
      case 'NotebookEdit':
        return checkNotebookEdit(input, manifest);
    }
  }

  function pathDecision(tool: string, raw: unknown, access: PathAccess, manifest: Manifest): GateDecision {
    if (typeof raw !== 'string' || raw === '') return deny(`${tool} is refused: the call gives no path.`);
    // The copies of the library skills that the mission may use can be read (§E.2.1).
    const result = checkFilePath(paths, manifest.id, raw, access, manifest.skills ?? []);
    return result.ok ? { decision: 'allow' } : deny(result.message);
  }

  function checkGrep(input: Record<string, unknown>, manifest: Manifest): GateDecision {
    if (input.glob !== undefined) {
      const globError = checkPattern('glob', input.glob);
      if (globError) return deny(`Grep is refused: ${globError}`);
    }
    return pathDecision('Grep', input.path ?? '.', 'read', manifest);
  }

  function checkWrite(input: Record<string, unknown>, manifest: Manifest): GateDecision {
    const raw = input.file_path;
    if (typeof raw !== 'string' || raw === '') return deny('Write is refused: the call gives no path.');
    const result = checkFilePath(paths, manifest.id, raw, 'write');
    if (!result.ok) return deny(result.message);
    if (!result.inMemory) return { decision: 'allow' };
    if (typeof input.content !== 'string') return deny('Write is refused: the call gives no content.');
    return memoryDecision(input.content, result.realPath, raw, manifest);
  }

  function checkEdit(input: Record<string, unknown>, manifest: Manifest): GateDecision {
    const raw = input.file_path;
    if (typeof raw !== 'string' || raw === '') return deny('Edit is refused: the call gives no path.');
    const result = checkFilePath(paths, manifest.id, raw, 'write');
    if (!result.ok) return deny(result.message);
    if (!result.inMemory) return { decision: 'allow' };
    const { old_string: oldString, new_string: newString, replace_all: replaceAll } = input;
    if (typeof oldString !== 'string' || typeof newString !== 'string') {
      return deny('Edit is refused: the call must give old_string and new_string as text.');
    }
    const after = contentAfterEdit(result.realPath, oldString, newString, replaceAll === true);
    // The file could not be read, or the text is not in it: the tool itself fails or decides.
    if (after === undefined) return { decision: 'allow' };
    return memoryDecision(after, result.realPath, raw, manifest);
  }

  function checkNotebookEdit(input: Record<string, unknown>, manifest: Manifest): GateDecision {
    const raw = input.notebook_path;
    if (typeof raw !== 'string' || raw === '') return deny('NotebookEdit is refused: the call gives no path.');
    const result = checkFilePath(paths, manifest.id, raw, 'write');
    if (!result.ok) return deny(result.message);
    // The size of a notebook after the edit cannot be computed here, so the note limit could not hold.
    if (result.inMemory) {
      return deny(`NotebookEdit is refused for "${raw}": notebooks belong in the data folder, not in memory.`);
    }
    return { decision: 'allow' };
  }

  function memoryDecision(content: string, realPath: string, displayPath: string, manifest: Manifest): GateDecision {
    const memoryDir = missionAreas(paths, manifest.id).memory as string;
    const cfg = config();
    const message = checkMemoryContent(
      content,
      memoryFileKind(realPath, memoryDir),
      { maxNoteBytes: cfg.maxNoteBytes, maxIndexLineChars: cfg.maxIndexLineChars },
      displayPath,
    );
    return message === null ? { decision: 'allow' } : deny(message);
  }

  /**
   * The skill tool (§A.3, §D.3). The SDK names a skill after the folder of its plugin: a skill of
   * the mission is `<mission folder>:<skill>`, and a skill of the library is `library:<skill>`. A
   * skill of the library is allowed only while the current manifest lists it.
   */
  function checkSkill(input: Record<string, unknown>, manifest: Manifest): GateDecision {
    const raw = input.skill;
    if (typeof raw !== 'string' || raw === '') return deny('The skill call is refused: it names no skill.');
    const name = raw.startsWith('/') ? raw.slice(1) : raw;
    // A mission's folder is named after the mission (§A.4).
    const own = paths.missionFolderName(manifest.id);
    if (name.startsWith(`${own}:`)) return { decision: 'allow' };
    const prefix = librarySkillPrefix(own);
    if (name.startsWith(`${prefix}:`)) {
      const skill = name.slice(prefix.length + 1);
      if ((manifest.skills ?? []).includes(skill)) return { decision: 'allow' };
      return deny(`The skill "${raw}" is refused: this mission has no access to the skill ${skill} of the library. The user can switch it on in the Settings page.`);
    }
    if (name.startsWith(`${CORE_SKILL_PREFIX}:`)) {
      return deny(
        `The skill "${raw}" is refused: the core skills moved to the skill library in version 0.2.11, and a mission uses a skill of the library as "${prefix}:<name>". ` +
          'The user can give this mission a skill of the library in the Settings page.',
      );
    }
    return deny(`The skill "${raw}" is refused: only this mission's own skills and the skills of the library that it may use are available.`);
  }

  function checkShell(input: Record<string, unknown>, manifest: Manifest): GateDecision {
    const declared = catalog.findOperation(SHELL_TOOL_NAME);
    const action = declared?.operation.action ?? SHELL_ACTION;
    if (!manifest.tools.includes(SHELL_TOOL_ID)) {
      return deny(`The shell command is refused: this mission has no access to the shell tool. The user can switch it on in the Settings page.`);
    }
    const command = input.command;
    if (typeof command !== 'string' || command.trim() === '') {
      return deny('The shell command is refused: the call gives no command.');
    }
    const gate = strictestGate(manifest.gates, action);
    // With no gate, or with a deny gate, the shell is off (§D.3).
    if (gate === undefined || gate.kind === 'gate:deny') return deny(offMessage(action));
    // Every shell command waits for approval when the shell is on, so an allow gate cannot remove the approval (§C.5).
    return { decision: 'ask', action, note: command };
  }

  function checkDeclared(toolName: string, manifest: Manifest): GateDecision {
    const found = catalog.findOperation(toolName);
    if (!found) {
      return deny(`The tool ${toolName} is refused: no declaration lists this operation.`);
    }
    const { tool, operation } = found;
    // A disabled MCP server, for example (§A.5, §D.3).
    if (tool.blocked !== undefined) return deny(`The tool ${toolName} is refused: ${tool.blocked}`);
    const action = operation.action;
    const alwaysOn = isAlwaysOn(tool);
    if (!alwaysOn) {
      const toolId = tool.id as string;
      // A tool that the manifest does not list is off for every operation (§D.3).
      if (!manifest.tools.includes(toolId)) return deny(offMessage(action));
      const reserved = tool.reservedFor ?? catalog.toolReservedFor(toolId);
      if (reserved !== undefined && !reserved.includes(manifest.id)) {
        return deny(`The tool ${toolName} is refused: ${toolId} is reserved for other missions.`);
      }
    }

    const gate = strictestGate(manifest.gates, action);
    if (gate?.kind === 'gate:deny') return deny(offMessage(action));
    // The message tool and the delete tool need no gate (§A.5). The delete tool checks its own path.
    // A gate on one of their actions still holds.
    if (alwaysOn) {
      if (gate?.kind === 'gate:require_approval') return ask(action, gate.note);
      return { decision: 'allow' };
    }
    // An operation with no gate is off (§D.3).
    if (gate === undefined) return deny(offMessage(action));
    // The four registry actions wait for the user's approval whenever they are on (§4.2).
    if (REGISTRY.has(action)) return ask(action, gate.note);
    if (gate.kind === 'gate:require_approval') return ask(action, gate.note);
    return { decision: 'allow' };
  }

  function isAlwaysOn(tool: ToolDefinition): boolean {
    return tool.id === undefined || catalog.alwaysOn().includes(tool);
  }

  return { check };
}

/** Refuses a glob that is absolute, starts at the home folder, or climbs out with `..`. */
function checkPattern(field: string, raw: unknown): string | null {
  if (typeof raw !== 'string' || raw === '') return `the ${field} is not a text.`;
  if (/(^|[{,\s])[/\\~]/.test(raw) || /^[A-Za-z]:/.test(raw)) {
    return `the ${field} "${raw}" is an absolute path. Give a relative ${field} and set the path field instead.`;
  }
  if (/(^|[/\\{,\s])\.\.($|[/\\},\s])/.test(raw)) {
    return `the ${field} "${raw}" climbs out of the folder with "..".`;
  }
  return null;
}

function isSafeMissionId(id: string): boolean {
  return typeof id === 'string' && /^[a-z0-9][a-z0-9_-]*$/.test(id);
}

function deny(message: string): GateDecision {
  return { decision: 'deny', message };
}

function ask(action: string, note: string | undefined): GateDecision {
  return note === undefined ? { decision: 'ask', action } : { decision: 'ask', action, note };
}
