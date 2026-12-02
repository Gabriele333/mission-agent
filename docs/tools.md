# Own tools

An own tool is a tool that you add to your agent yourself. It is code that the harness loads at its start, next to the tools that come with the program. It lives in the folder `library/tools/` of the agent's root. A mission can then use it, like any other tool, once you give the mission access to its operations. The design is in [chapter 7.6](design.md#76-a-users-own-tools-and-triggers).

**An own tool runs inside the harness, with the same access as the harness.** It can read and change the files of every mission, the database and the credentials. The harness does not isolate it. Add only code that you wrote or that you trust.

## Own tool or MCP server

There are two ways to give your missions a tool of your own.

- Write an own tool when you write the code yourself, it is small, and it needs no program of its own. It runs inside the agent, and its declaration says which operations only read.
- Connect an MCP server when a program that speaks MCP already does the job, or when the tool lives on another server. It runs as its own program or behind an address, not inside the agent. You connect it on the page Library, MCP servers, in the Settings page, with no code and no restart. See [MCP servers](configure.md#mcp-servers).

Either way, every operation of the tool is off for each mission until you turn it on. See [Access](configure.md#access).

## What a tool is

A tool is one folder with two parts:

- `tool.json`, the declaration. It says what the tool is called, how the harness starts it, what it can do, and which credentials it needs.
- An ES module, a `.mjs` file. It does the work.

The folder may hold more files that the module imports. It holds regular files only: no links. It has at most 500 files and 16 MB.

## The declaration

This is tool format 1. The harness refuses a declaration with another `tool_format`, or with a field that the format does not have.

| Field | What it holds |
|---|---|
| `tool_format` | `1`. |
| `id` | `tool:<name>`. The name has lowercase letters, digits and underscores. The folder of the tool has the same name. |
| `description` | Optional. One line of at most 200 characters, shown in the Settings page. |
| `start` | `{"module": "<file>.mjs"}`: the module in the folder that the harness imports. |
| `operations` | 1 to 20 operations. |
| `credentials` | Optional. The ids of the credentials that the tool needs, such as `credential:word_count.key`. |

Each operation has these fields:

| Field | What it holds |
|---|---|
| `name` | The name of the function that the module exports. Lowercase letters, digits and underscores, at most 40 characters. |
| `action` | The action id, such as `action:text.count`. A gate of a manifest names it. |
| `effect` | `read` when the operation changes nothing outside the agent. `change` when it does. |
| `description` | What the operation does. The model reads it to decide when to call the operation. |
| `input` | Optional. One entry for each parameter: its `type` (`string`, `number`, `integer` or `boolean`), a `description`, and optionally `"optional": true` and, for a `string`, an `enum` of the allowed values. |

Mark an operation `read` only when it changes nothing. The mark does not decide whether an operation runs: the access of each mission does. The Settings page uses the mark for the shortcut "All reads on", and warns before you let a `change` operation run with no approval. The mission admin also uses it: it lets a `read` operation run, and makes a `change` operation ask.

## The module

The module exports one async function for each operation, with the operation's name. The harness calls it with two arguments:

- `input`: the parameters, already checked against the declaration.
- `context`: `missionId`, the id of the mission that runs; `dataDir`, the path of that mission's `data/` folder; `credentials`, the values of the credentials that the declaration names, by id; and `signal`, which ends when the run stops.

The function returns a text, which the model reads. To report a problem, it returns `{ "text": "...", "isError": true }`, or throws an error. The harness replaces any stored credential value in the text before the model sees it, and keeps at most 100,000 characters.

The module may import the builtins of Node.js, such as `node:fs`, and the other files of its folder. It does not get the packages of the program. Keep the work of the module in its functions: code at the top of the module runs once, when the harness starts.

## An example

The repository has this example in `examples/tools/word_count/`. Its tests load it into a real harness. It has a `read` operation that counts words, and a `change` operation that adds a line to a file in the mission's `data/` folder. The line carries a receipt made with a key, so the tool shows how to use a credential without showing it.

`tool.json`:

```json
{
  "tool_format": 1,
  "id": "tool:word_count",
  "description": "Counts the words of a text, and saves a count to a file of the mission.",
  "start": { "module": "index.mjs" },
  "operations": [
    {
      "name": "count_words",
      "action": "action:text.count",
      "effect": "read",
      "description": "Counts the words of a text. Returns the number of words.",
      "input": {
        "text": { "type": "string", "description": "The text to count." }
      }
    },
    {
      "name": "save_count",
      "action": "action:text.save_count",
      "effect": "change",
      "description": "Adds one line with today's date, a count and a receipt to data/word-counts.csv of the mission.",
      "input": {
        "count": { "type": "integer", "description": "The number of words." },
        "label": { "type": "string", "description": "A short name for what was counted.", "optional": true }
      }
    }
  ],
  "credentials": ["credential:word_count.key"]
}
```

`index.mjs`:

```js
// An example of a user's own tool, tool format 1 (docs/tools.md).
// The harness imports this module at its start. It exports one async function for each
// operation in tool.json, with the operation's name. Each function gets the input and a context:
// { missionId, dataDir, credentials, signal }. It returns a text, or { text, isError: true }.

import { createHmac } from 'node:crypto';
import { appendFile, mkdir } from 'node:fs/promises';
import { join } from 'node:path';

const KEY = 'credential:word_count.key';

/** A read operation: it changes nothing. A mission can let it run with no approval. */
export async function count_words(input) {
  const words = String(input.text).trim().split(/\s+/).filter((w) => w !== '');
  return `The text has ${words.length} words.`;
}

/** A change operation: it writes a file. A mission usually sets it to Ask, so the user approves each call. */
export async function save_count(input, context) {
  if (!Number.isInteger(input.count) || input.count < 0) {
    return { text: 'count must be a whole number of 0 or more.', isError: true };
  }
  const key = context.credentials[KEY];
  if (key === undefined) return { text: `The credential ${KEY} has no value.`, isError: true };
  const date = new Date().toISOString().slice(0, 10);
  const label = String(input.label ?? '').replace(/[\r\n,]/g, ' ').slice(0, 80);
  // The receipt shows that this tool wrote the line. It is made with the key and never shows the key.
  const receipt = createHmac('sha256', key).update(`${date},${input.count},${label}`).digest('hex').slice(0, 16);
  await mkdir(context.dataDir, { recursive: true });
  await appendFile(join(context.dataDir, 'word-counts.csv'), `${date},${input.count},${label},${receipt}\n`);
  return `Saved the count ${input.count} with the receipt ${receipt}.`;
}
```

## Add a tool

Open the Settings page with `mission-agent settings`, then Library, Tools, then "+ New".

1. Type the whole path of the folder, such as `~/tools/word_count`, and choose "Show what will be copied". The folder must be outside the root folder of the agent. The page shows the declaration, each problem in it, and the files.
2. Read the warning. Type the id of the tool, then choose "Add this tool". The page copies the files to `library/tools/<name>/` in the root folder.
3. Restart the agent. The harness loads own tools only when it starts, so a new tool waits for the next start. When the agent runs as the service, the page has a button "Restart the agent". Otherwise stop it with Ctrl+C and start it again.
4. Enter the values of its credentials on the page of the tool. Then open the Access tab of each mission that should use it, and turn on its operations there. A run of a mission whose tool has no value for a credential does not start.

You can also copy the folder to `library/tools/<name>/` by hand and restart the agent.

A tool from someone else comes as a shared zip file, `<name>.tool.zip`. Add it in the same place, from a shared file. The page still reads a `<name>.tool.json` file from version 0.2.7 or earlier.

## When a tool is refused

A tool that cannot be loaded never stops the harness. The harness refuses it, writes the reason to its log, tells you once in the chat, and shows the tool as broken in Tools. A mission that lists it does not load until the tool is fixed. The reasons are:

- `tool.json` is missing, is not valid JSON, or has a problem. The page lists each problem.
- Its `tool_format` is not 1.
- Its id is not the name of its folder, or another tool has it.
- The folder holds a link or a file of another kind, or is over the limits.
- The module cannot be imported, throws an error while it loads, or takes more than 10 seconds to load.
- The module does not export a function for an operation.

Fix the folder, then restart the agent.

## Change, archive, share and delete

Open the tool from its tile on the Tools page to share it as a zip file, transfer it to another agent, archive it to `archive/tools/` (where the harness does not load it), restore it, or delete it. Each file change waits for a restart. A tool that a mission lists can be deleted only together with its access in those missions. The status dot on the tile shows the state: green when loaded and in use, light grey when ready with no mission using it, amber when waiting for a restart, red when broken, and dark grey when archived. Credential values stay in the Keychain until you delete them.

To change the code of a tool, change the files in `library/tools/<name>/` and restart the agent. The Settings page has no code editor. No model can add or change a tool, the mission admin included.
