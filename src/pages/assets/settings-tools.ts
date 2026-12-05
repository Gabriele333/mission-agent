/**
 * The browser code of the Tools page of the Library group of the Settings page (§5.4). It lists
 * every tool of the agent, adds an own tool from a folder or a shared file, sets the access of each
 * mission to a tool, sets its credentials, and archives, restores, shares, transfers and deletes an
 * own tool. It restarts the
 * service when the user asks. Each row has a dot for the state and a menu of actions, built with
 * the parts of the shell (MAS.ui). Every change is a POST to the harness. No model takes part.
 * Every text from the harness is set with `textContent` through `MA.el`.
 * The text below is JavaScript, not TypeScript, and has no backtick.
 */
export const SETTINGS_TOOLS_JS = `'use strict';
(function () {
  const el = MA.el;
  const ui = window.MAS.ui;
  const td = ui.td;
  let shell = null;
  let message = null;

  // The warning that every place shows where the user adds code (chapter 7.6).
  const CODE_WARNING = 'An own tool is code that runs inside the agent, with the same access as the agent: the files of every mission, the database and the credentials. The agent does not isolate it. Add only code that you trust.';

  function say(kind, text, list) {
    message = { kind: kind, text: text, list: list || [] };
  }

  function messageNode() {
    if (!message) return null;
    const m = message;
    return el('div', { className: 'banner ' + m.kind, attrs: { role: m.kind === 'bad' ? 'alert' : 'status' } }, [
      el('span', { text: m.text }),
      m.list.length > 0 ? el('ul', null, m.list.map(function (t) { return el('li', { text: t }); })) : null,
    ]);
  }

  function problemsOf(r) {
    return r.data && Array.isArray(r.data.problems) ? r.data.problems : [];
  }

  function errorNode(r) {
    const list = problemsOf(r);
    return el('div', { className: 'banner bad', attrs: { role: 'alert' } }, [
      el('span', { text: MA.errorText(r) }),
      list.length > 0 ? el('ul', null, list.map(function (t) { return el('li', { text: t }); })) : null,
    ]);
  }

  function badge(text, kind) {
    return el('span', { className: 'badge ' + (kind || ''), text: text });
  }

  const STATES = {
    loaded: ['loaded', 'ok'],
    restart: ['waits for a restart', 'warn'],
    broken: ['broken', 'bad'],
    archived: ['archived', ''],
  };

  function stateBadge(state) {
    const s = STATES[state] || [state, ''];
    return badge(s[0], s[1]);
  }

  const table = ui.listTable;
  const LIST = '/settings/library/tools';

  function pageOf(name) {
    return LIST + '/' + name;
  }

  /** The missions that list a tool, for the archive and the deletion. Older answers have only "missions". */
  function listedBy(t) {
    return t.listedBy || t.missions || [];
  }

  /** The warning about what the move to library/tools/ left in the old folder. */
  function clashNode(list) {
    if (!list || list.length === 0) return null;
    return el('div', { className: 'banner warn', attrs: { role: 'status' } }, [
      el('strong', { text: 'Some files were not moved to library/tools/. ' }),
      el('ul', null, list.map(function (t) { return el('li', { text: t }); })),
    ]);
  }

  function toolDotInfo(t) {
    return ui.libraryDotInfo(t);
  }

  function toolTile(t) {
    let name = t.name;
    let sub = t.kind === 'own' ? 'own tool' : t.kind === 'builtin' ? 'built in' : '';
    if (t.kind === 'integration') {
      if (t.name.indexOf('gmail_') === 0) { name = 'Gmail'; sub = t.name.slice('gmail_'.length); }
      else if (t.name.indexOf('calendar_') === 0) { name = 'Google Calendar'; sub = t.name.slice('calendar_'.length); }
      else if (t.name.indexOf('drive_') === 0) { name = 'Google Drive'; sub = t.name.slice('drive_'.length); }
      else if (t.name.indexOf('x_posts_') === 0) { name = 'X posts'; sub = t.name.slice('x_posts_'.length); }
    }
    return {
      href: t.link || pageOf(t.name),
      name: name,
      sub: sub,
      iconKind: 'tool',
      iconId: t.id,
      dot: toolDotInfo(t),
      muted: t.state === 'archived',
    };
  }

  function loading(node) {
    MA.replace(node, el('p', { className: 'muted', text: 'Loading.' }));
  }

  function operationsNode(ops) {
    if (ops.length === 0) return el('span', { className: 'muted', text: 'none' });
    return el('ul', { className: 'facts tight' }, ops.map(function (o) {
      return el('li', null, [el('code', { text: o.action }), ' ', badge(o.effect, o.effect === 'change' ? 'warn' : '')]);
    }));
  }

  function credentialsNode(creds) {
    if (creds.length === 0) return el('span', { className: 'muted', text: 'none' });
    return el('ul', { className: 'facts tight' }, creds.map(function (c) {
      return el('li', null, [el('code', { text: c.id }), ' ', c.present ? badge('value present', 'ok') : badge('no value', 'bad')]);
    }));
  }

  // ------------------------------------------------------------ the restart

  /** Says that a change waits for a restart, and how to restart: with a button for the service, by hand otherwise. */
  function restartCard(info, waiting) {
    const result = el('div');
    const items = [];
    const aboutText = 'The agent loads own tools only when it starts. A change to the folder of an own tool waits for the next start.';
    if (waiting > 0) {
      items.push(el('p', { text: waiting + ' own tool(s) wait for a restart. Until then the agent uses what it loaded at its start' + (info.startedAt ? ', ' + MA.time(info.startedAt) : '') + '.' }));
    }
    if (info.service) {
      if (info.running.length > 0) items.push(el('p', { className: 'help', text: 'A run is in progress for ' + info.running.join(', ') + '. The restart waits until no run is in progress.' }));
      items.push(el('p', { className: 'help', text: 'The restart stops the agent and starts it again as the service. It cancels the approvals that wait. The page then loses its access: open it again with the command mission-agent settings.' }));
      const button = el('button', { type: 'button', className: waiting > 0 ? '' : 'secondary', text: 'Restart the agent', on: { click: async function () {
        button.disabled = true;
        let r = await MA.api('POST', '/api/settings/restart', {});
        if (!r.ok && r.status === 409 && r.data && r.data.needsConfirm) {
          if (!window.confirm(r.data.approvals + ' approval(s) wait for an answer. The restart cancels them. Restart anyway?')) {
            button.disabled = false;
            return;
          }
          r = await MA.api('POST', '/api/settings/restart', { cancelApprovals: true });
        }
        button.disabled = false;
        if (!r.ok) {
          MA.replace(result, errorNode(r));
          return;
        }
        MA.replace(result, el('p', { className: 'good', attrs: { role: 'status' }, text: 'The agent restarts now. Open the Settings page again in a minute with the command mission-agent settings.' }));
      } } });
      items.push(button);
    } else {
      items.push(el('p', { text: 'The agent does not run as the service, so this page cannot restart it. In the terminal where it runs, stop it with Ctrl+C. Then start it again with:' }));
      items.push(el('pre', { className: 'log', text: info.command }));
    }
    items.push(result);
    return shell.card('tools-restart', 'Restart', items, waiting > 0 ? { kind: 'warn', text: 'a change waits', info: aboutText } : { info: aboutText });
  }

  /** Read-only table of triggers, their subscribing missions and required credentials. */
  function triggersCard(triggers) {
    const rows = triggers.map(function (tr) {
      const mText = tr.missions && tr.missions.length > 0
        ? tr.missions.map(function (m) { return m.name + (m.status && m.status !== 'active' ? ' (' + m.status + ')' : ''); }).join(', ')
        : null;
      return el('tr', null, [
        td(el('code', { text: tr.id }), 'id-cell'),
        td(mText ? el('span', { text: mText }) : el('span', { className: 'muted', text: 'none' })),
        td(credentialsNode(tr.credentials || [])),
      ]);
    });
    return shell.card('tools-triggers', 'Triggers', [
      rows.length === 0
        ? el('p', { className: 'muted', text: 'No trigger is registered.' })
        : table([{ text: 'Trigger' }, { text: 'Missions' }, { text: 'Credentials' }], rows, 'triggers-table'),
    ], { info: 'Triggers start a mission run on a schedule or when an outside event arrives. This table only reads.' });
  }

  // ------------------------------------------------------------ the guide "How to write an own tool"

  const EXAMPLE_JSON = [
    '{',
    '  "tool_format": 1,',
    '  "id": "tool:word_count",',
    '  "description": "Counts the words of a text.",',
    '  "start": { "module": "index.mjs" },',
    '  "operations": [',
    '    {',
    '      "name": "count_words",',
    '      "action": "action:text.count",',
    '      "effect": "read",',
    '      "description": "Counts the words of a text. Returns the number of words.",',
    '      "input": {',
    '        "text": { "type": "string", "description": "The text to count." }',
    '      }',
    '    }',
    '  ]',
    '}',
  ].join('\\n');

  const EXAMPLE_MODULE = [
    'export async function count_words(input) {',
    "  const words = String(input.text).split(' ').filter((w) => w !== '');",
    "  return 'The text has ' + words.length + ' words.';",
    '}',
  ].join('\\n');

  /** The button "How to write an own tool". It opens the guide in the side panel. */
  function ownToolGuide() {
    const G = ui.guideParts;
    return MA.guide({
      id: 'own-tool',
      text: 'How to write an own tool',
      title: 'How to write an own tool',
      sections: function () {
        return [
          { id: 'what', title: 'What an own tool is', body: [
            G.p('An own tool is code that you add to your agent. The agent loads it at its start, next to the tools that come with the program. A mission can use it once you give the mission access to its operations.'),
            G.p(CODE_WARNING),
            G.p(['When a program that speaks MCP already does the job, connect it in ', G.link('/settings/library/mcp', 'MCP servers'), ' instead. That needs no code and no restart.']),
          ] },
          { id: 'folder', title: 'The folder', body: [
            G.p('A tool is one folder with two files:'),
            G.list([
              ['The file ', G.code('tool.json'), ' is the declaration. It holds the id of the tool, its module, its operations and the credentials it needs.'],
              ['A module, such as ', G.code('index.mjs'), ', does the work. It exports one async function for each operation, with the name of the operation.'],
            ]),
            G.p('The folder holds regular files only, no links: at most 500 files and 16 MB. The name of the folder is the name in the id of the tool. The agent keeps the tool in library/tools/<name>/ of its root folder.'),
          ] },
          { id: 'example', title: 'A small example', body: [
            G.p(['The file ', G.code('word_count/tool.json'), ':']),
            G.pre(EXAMPLE_JSON),
            G.p(['The file ', G.code('word_count/index.mjs'), ':']),
            G.pre(EXAMPLE_MODULE),
            G.p('The id has lowercase letters, digits and underscores. A tool has 1 to 20 operations. The effect of an operation is read when it changes nothing outside the agent, and change when it does. The input of an operation names each parameter with its type: string, number, integer or boolean.'),
            G.p('A function gets the input and a context with missionId, dataDir, credentials and signal. It returns a text, which the model reads. To report a problem, it returns { text, isError: true }. It may import the built-in modules of Node.js and the other files of its folder, not packages.'),
            G.p('The source of the program has a complete example with a credential, in the folder examples/tools/word_count.'),
          ] },
          { id: 'add', title: 'Add the tool', body: [
            G.steps([
              'Press "+ New" on this page. Type the whole path of the folder, and choose "Show what will be copied". The folder must be outside the root folder of the agent.',
              'Read the warning, type the id of the tool, and choose "Add this tool". The page copies the folder.',
              'Restart the agent. The agent loads own tools only at a start. The card "Restart" of this page says how.',
              'Enter the values of its credentials on the page of the tool, when it has any.',
            ]),
          ] },
          { id: 'give', title: 'Give it to a mission', body: [
            G.p('Every operation of a new tool is Off for each mission. Open the Access tab of the mission, and turn on the operations there.'),
            G.p(['Open a mission in ', G.link('/settings/missions', 'Missions'), '.']),
          ] },
        ];
      },
    });
  }

  // ------------------------------------------------------------ the list

  async function drawList(node) {
    loading(node);
    const r = await MA.api('GET', '/api/settings/tools');
    if (!r.ok) {
      MA.replace(node, el('p', { className: 'error', text: MA.errorText(r) }));
      return;
    }
    const d = r.data;
    const own = d.tools.filter(function (t) { return t.kind === 'own'; });
    const ownActive = own.filter(function (t) { return t.state !== 'archived'; });
    const ownArchived = own.filter(function (t) { return t.state === 'archived'; });
    const builtin = d.tools.filter(function (t) { return t.kind === 'builtin'; });
    const integration = d.tools.filter(function (t) { return t.kind === 'integration'; });
    const active = ownActive.concat(builtin).concat(integration);
    const waiting = own.filter(function (t) { return t.state === 'restart'; }).length;

    const cardItems = [];
    if (active.length === 0) {
      cardItems.push(el('p', { className: 'muted', text: 'No tool yet.' }));
    } else {
      cardItems.push(ui.iconGrid(active.map(toolTile)));
    }
    if (ownArchived.length > 0) {
      cardItems.push(el('h3', { className: 'archived-heading', text: 'Archived' }));
      cardItems.push(ui.iconGrid(ownArchived.map(toolTile)));
    }

    cardItems.push(el('p', { className: 'guide-line' }, ownToolGuide()));

    const countTitle = active.length + (active.length === 1 ? ' tool' : ' tools') + (ownArchived.length > 0 ? ', ' + ownArchived.length + ' archived' : '');
    const out = [
      messageNode(),
      clashNode(d.clashes),
      shell.card('tools-grid', countTitle, cardItems, {
        info: ui.dotLegendInfo(null, 'Status dot colours'),
        action: ui.newButton('tool', LIST + '/new'),
      }),
      restartCard(d.restart, waiting),
      triggersCard(d.triggers || []),
    ];
    MA.replace(node, out);
    message = null;
  }

  // ------------------------------------------------------------ the actions of an own tool

  async function archive(t, after) {
    const names = listedBy(t).map(function (m) { return m.name; });
    const text = names.length > 0
      ? 'These missions lose their access to it: ' + names.join(', ') + '. The files are kept in archive/tools/.'
      : 'No mission has it. The files are kept in archive/tools/.';
    if (!(await ui.confirmDialog('Archive ' + t.id + '?', text, 'Archive', false))) return;
    const r = await MA.api('POST', '/api/settings/tools/' + t.name + '/archive', { confirm: true });
    if (!r.ok) say('bad', MA.errorText(r), problemsOf(r));
    else say('ok', 'The tool ' + t.id + ' is archived.' + (r.data.unlisted && r.data.unlisted.length > 0 ? ' It was removed from ' + r.data.unlisted.join(', ') + ' first.' : '') + ' The change waits for a restart of the agent.');
    after();
  }

  async function restore(t, after) {
    const r = await MA.api('POST', '/api/settings/tools/' + t.name + '/restore', {});
    if (!r.ok) say('bad', MA.errorText(r), problemsOf(r));
    else say('ok', 'The tool ' + t.id + ' is back in library/tools/. It loads at the next start of the agent. Then give it to a mission in the Access tab of that mission.');
    after();
  }

  /** The dialog that deletes an own tool after the user types its id. */
  function openDelete(t, gone) {
    const also = el('input', { id: 'dialog-tool-also', type: 'checkbox' });
    const missions = listedBy(t);
    ui.typedNameDialog({
      title: 'Delete ' + t.id,
      body: [
        el('p', { text: 'Deleting the tool deletes its folder. The values of its credentials stay in the Keychain until you delete them. To keep the files without loading the tool, archive it instead.' }),
        missions.length > 0
          ? el('div', null, [
            el('p', { text: 'These missions list the tool: ' + missions.map(function (m) { return m.name; }).join(', ') + '. The deletion is refused while they list it.' }),
            el('p', { className: 'check-box' }, [el('label', { htmlFor: 'dialog-tool-also' }, [also, ' Also remove it and its gates from these missions'])]),
          ])
          : null,
      ],
      name: t.id,
      label: 'Type the id of the tool, ' + t.id + ', to delete it',
      confirmText: 'Delete the tool',
      run: async function (typed) {
        const r = await MA.api('POST', '/api/settings/tools/' + t.name + '/remove', { id: typed, alsoFromMissions: !!also.checked });
        if (!r.ok) return MA.errorText(r);
        say('ok', 'The tool ' + t.id + ' is deleted.' + (r.data.unlisted.length > 0 ? ' It was removed from ' + r.data.unlisted.join(', ') + ' first.' : '') + ' It stays loaded until the agent restarts.');
        gone();
        return null;
      },
    });
  }

  /** Asks the harness for the shared file of a tool and gives it to the browser. Returns the line to show. */
  async function downloadShare(t, transfer) {
    const r = await MA.api('POST', '/api/settings/tools/' + t.name + '/share', { transfer: !!transfer }, { file: true });
    if (!r.ok) return { ok: false, text: MA.errorText(r) };
    let fileName = t.name + '.tool.zip';
    try {
      fileName = decodeURIComponent(r.headers.get('X-Tool-File-Name') || '') || fileName;
    } catch (err) {
      fileName = t.name + '.tool.zip';
    }
    MA.download(fileName, r.file, 'application/zip');
    return { ok: true, text: 'The browser saves ' + fileName + ', ' + MA.bytes(r.file.size) + ', with ' + (r.headers.get('X-Tool-Files') || '?') + ' file(s).' };
  }

  function resultLine(box, r) {
    MA.replace(box, el('p', { className: r.ok ? 'good' : 'error', attrs: { role: r.ok ? 'status' : 'alert' }, text: r.text }));
  }

  /** Step 2 of a transfer: the user confirms that the file is saved and types the id. Then the tool is deleted here. */
  function transferStep2(t, prefix, onDone) {
    const saved = el('input', { id: prefix + 'saved', type: 'checkbox' });
    const typed = el('input', { id: prefix + 'id', type: 'text', autocomplete: 'off', spellcheck: false });
    const also = el('input', { id: prefix + 'also', type: 'checkbox' });
    const result = el('div');
    const missions = listedBy(t);
    const button = el('button', { type: 'button', className: 'danger', text: 'Delete the tool here', disabled: true });
    const update = function () { button.disabled = !(saved.checked && typed.value.trim() === t.id); };
    saved.addEventListener('change', update);
    typed.addEventListener('input', update);
    button.addEventListener('click', async function () {
      button.disabled = true;
      const r = await MA.api('POST', '/api/settings/tools/' + t.name + '/transfer', { saved: !!saved.checked, id: typed.value.trim(), alsoFromMissions: !!also.checked });
      if (!r.ok) {
        update();
        MA.replace(result, errorNode(r));
        return;
      }
      say('ok', 'The tool ' + t.id + ' is transferred and deleted here. It stays loaded until the agent restarts.');
      onDone();
    });
    return el('div', { className: 'transfer-step' }, [
      el('p', { className: 'check-box' }, [el('label', { htmlFor: prefix + 'saved' }, [saved, ' The shared file is saved where I can find it'])]),
      missions.length > 0 ? el('p', { className: 'check-box' }, [el('label', { htmlFor: prefix + 'also' }, [also, ' Also remove it from these missions: ' + missions.map(function (m) { return m.name; }).join(', ')])]) : null,
      el('div', { className: 'field' }, [el('label', { htmlFor: prefix + 'id', text: 'Type the id of the tool, ' + t.id + ', to delete it here' }), typed]),
      button,
      result,
    ]);
  }

  const SHARE_HELP = 'One zip file with the folder of the tool, which another agent can add in Library, Tools. It never holds a credential value. ';
  const TRANSFER_HELP = 'Moves the tool to another agent in two steps. First download the shared file. Then confirm that it is saved, and the tool is deleted here.';

  // ------------------------------------------------------------ add

  function previewNode(p, confirmLabel, onAdd) {
    const typed = el('input', { id: 'tool-confirm-id', type: 'text', autocomplete: 'off', spellcheck: false });
    const result = el('div');
    const add = el('button', { type: 'button', text: 'Add this tool', disabled: p.problems.length > 0, on: { click: async function () {
      add.disabled = true;
      const r = await onAdd(typed.value.trim());
      add.disabled = false;
      if (!r.ok) {
        MA.replace(result, errorNode(r));
        return;
      }
      say('ok', 'The tool ' + r.data.id + ' is added to library/tools/' + r.data.name + '. It loads at the next start of the agent. Restart the agent to use it. Every operation is off for every mission until you set it in the Access tab of a mission.');
      shell.go(pageOf(r.data.name));
    } } });
    const fileRows = p.files.map(function (f) { return el('tr', null, [td(el('code', { text: f.path })), td(MA.bytes(f.size), 'num')]); });
    return [
      el('div', { className: 'banner bad', attrs: { role: 'alert' } }, [el('strong', { text: 'This is code. ' }), CODE_WARNING]),
      p.problems.length > 0
        ? el('div', { className: 'banner bad', attrs: { role: 'alert' } }, [el('span', { text: 'The tool cannot be added:' }), el('ul', null, p.problems.map(function (t) { return el('li', { text: t }); }))])
        : null,
      p.id ? el('p', null, ['The tool ', el('strong', { text: p.id }), ' goes to ', el('code', { text: 'library/tools/' + p.name }), ' with ' + p.files.length + ' file(s), ' + MA.bytes(p.bytes) + '.']) : null,
      p.declaration ? el('h3', { text: 'Its operations' }) : null,
      p.declaration ? operationsNode(p.declaration.operations) : null,
      p.declaration && p.declaration.credentials.length > 0 ? el('p', { className: 'help', text: 'It needs these credentials: ' + p.declaration.credentials.join(', ') + '. You enter their values after the tool is added.' }) : null,
      el('h3', { text: 'The declaration, tool.json' }),
      p.declarationText !== null ? el('pre', { className: 'log', text: p.declarationText }) : el('p', { className: 'muted', text: 'The tool has no tool.json.' }),
      el('h3', { text: 'The files' }),
      table([{ text: 'Path' }, { text: 'Size', num: true }], fileRows),
      p.leftOut.length > 0 ? el('p', { className: 'help', text: 'Left out: ' + p.leftOut.join(', ') + '.' }) : null,
      p.problems.length === 0 ? el('div', { className: 'field' }, [el('label', { htmlFor: 'tool-confirm-id', text: confirmLabel + ', ' + p.id + ', to add its code' }), typed]) : null,
      result,
      add,
    ];
  }

  async function drawAdd(node) {
    const out = [el('p', null, shell.link(LIST, 'Back to the tools', 'quiet-link'))];
    const path = el('input', { id: 'tool-folder', type: 'text', placeholder: '/Users/you/tools/word_count', autocomplete: 'off', spellcheck: false });
    const folderResult = el('div');
    const look = el('button', { type: 'button', text: 'Show what will be copied', on: { click: async function () {
      MA.replace(folderResult, el('p', { className: 'muted', attrs: { role: 'status' }, text: 'Reading the folder.' }));
      const where = path.value.trim();
      const r = await MA.api('POST', '/api/settings/tools/folder/preview', { path: where });
      if (!r.ok) {
        MA.replace(folderResult, errorNode(r));
        return;
      }
      const p = r.data.preview;
      MA.replace(folderResult, previewNode(p, 'Type the id of the tool', function (id) {
        return MA.api('POST', '/api/settings/tools/folder/add', { path: where, fingerprint: p.fingerprint, id: id });
      }));
    } } });
    out.push(shell.card('add-folder', 'From a folder on this computer', [
      el('div', { className: 'field' }, [el('label', { htmlFor: 'tool-folder', text: 'The whole path of the folder' }), path]),
      look,
      folderResult,
    ], { info: 'The folder holds tool.json and the code. The page shows what it will copy before it copies anything. It copies regular files only: a folder with a link is refused. A tool has at most 500 files and 16 MB. Nothing outside the root folder of the agent changes.' }));
    const input = el('input', { id: 'tool-file', type: 'file' });
    const fileResult = el('div');
    input.addEventListener('change', async function () {
      const f = input.files && input.files[0];
      if (!f) return;
      MA.replace(fileResult, el('p', { className: 'muted', attrs: { role: 'status' }, text: 'Reading the file.' }));
      const r = await MA.sendFile('/api/settings/tools/import/preview', f);
      if (!r.ok) {
        MA.replace(fileResult, errorNode(r));
        return;
      }
      MA.replace(fileResult, previewNode(r.data.preview, 'Type the id of the tool', function (id) {
        return MA.sendFile('/api/settings/tools/import?id=' + encodeURIComponent(id), f);
      }));
    });
    out.push(shell.card('add-tool-file', 'From a shared file', [
      el('div', { className: 'field' }, [el('label', { htmlFor: 'tool-file', text: 'Shared file' }), input]),
      fileResult,
    ], { info: 'A file that another agent wrote with Share or Transfer in Library, Tools. Its name ends in .tool.zip, or in .tool.json for a file of version 0.2.7 or earlier. No mission gets the tool: you set the access of each mission after it loads.' }));
    MA.replace(node, out);
  }

  // ------------------------------------------------------------ one tool

  const TABS = [['access', 'Access'], ['credentials', 'Credentials'], ['share', 'Share and transfer'], ['archive', 'Archive'], ['delete', 'Delete']];

  async function drawTool(node, name, tab) {
    loading(node);
    const r = await MA.api('GET', '/api/settings/tools/' + encodeURIComponent(name));
    if (!r.ok) {
      MA.replace(node, [el('p', null, shell.link(LIST, 'Back to the tools', 'quiet-link')), el('p', { className: 'error', text: MA.errorText(r) })]);
      return;
    }
    const d = r.data;
    const t = d.tool;
    const own = t.kind === 'own';
    const tabs = TABS.filter(function (x) {
      if (x[0] === 'access') return t.state !== 'archived';
      if (x[0] === 'credentials') return t.credentials.length > 0;
      return own;
    }).map(function (x) {
      const archived = t.state === 'archived' || (t.reason && t.reason.indexOf('archived') !== -1);
      return x[0] === 'archive' && archived ? ['archive', 'Restore'] : x;
    });
    // The addresses of the tabs of earlier versions still open them: remove of 0.2.7, missions of 0.2.9.
    const asked = tab === 'remove' ? 'delete' : tab === 'missions' ? 'access' : tab === 'restore' ? 'archive' : tab;
    const current = tabs.some(function (x) { return x[0] === asked; }) ? asked : (tabs[0] ? tabs[0][0] : null);
    const tabEntry = tabs.find(function (x) { return x[0] === current; });
    if (shell.crumbs) {
      const trail = [{ text: t.name, path: pageOf(t.name) }];
      if (shell.route().rest.length > 1 && tabEntry) trail.push({ text: tabEntry[1] });
      shell.crumbs(trail);
    }
    const body = el('div');
    const redraw = function () { drawTool(node, name, current); };
    const statePair = STATES[t.state] || [t.state, ''];
    const out = [
      el('p', null, shell.link(LIST, 'Back to the tools', 'quiet-link')),
      messageNode(),
      el('section', { className: 'card', id: 'tool-facts' }, [
        ui.itemHead({
          iconKind: 'tool',
          iconId: t.id,
          title: t.id,
          shield: !own ? ui.shieldMark('Comes with the program') : null,
          dot: toolDotInfo(t),
          statusWord: statePair[0],
        }),
        t.description ? el('p', { text: t.description }) : null,
        el('p', null, [own ? 'An own tool, in ' : 'A tool that comes with the agent.', own ? el('code', { text: (t.state === 'archived' ? 'archive/tools/' : 'library/tools/') + t.name }) : null]),
        t.reason ? el('p', { className: t.state === 'broken' ? 'error' : 'help', text: t.reason }) : null,
        el('h3', { text: 'Operations' }),
        operationsNode(t.operations),
        d.declarationText !== null ? el('details', null, [el('summary', { text: 'The declaration, tool.json' }), el('pre', { className: 'log', text: d.declarationText })]) : null,
      ]),
    ];
    if (own && t.state === 'restart') out.push(restartCard(d.restart, 1));
    if (tabs.length > 0) {
      out.push(el('nav', { className: 'tabs', attrs: { 'aria-label': 'Parts of the tool' } }, tabs.map(function (x) {
        return shell.link(pageOf(t.name) + '/' + x[0], x[1], 'tab' + (x[0] === current ? ' current' : ''));
      })));
    }
    out.push(body);
    MA.replace(node, out);
    message = null;
    if (current === 'access') drawAccess(body, d, redraw);
    if (current === 'credentials') drawCredentials(body, d, redraw);
    if (current === 'share') drawShare(body, d);
    if (current === 'archive') drawArchive(body, d, redraw);
    if (current === 'delete') drawDelete(body, d);
  }

  function drawAccess(body, d) {
    const t = d.tool;
    MA.replace(body, ui.holdersPart({
      kind: 'tool',
      name: t.name,
      prefix: 'tool-access-',
    }));
  }

  function drawCredentials(body, d, redraw) {
    const t = d.tool;
    const rows = t.credentials.map(function (c, i) {
      const input = el('input', { id: 'tool-cred-' + i, type: 'password', autocomplete: 'off', spellcheck: false });
      const result = el('div');
      const set = el('button', { type: 'button', text: c.present ? 'Replace the value' : 'Save the value', on: { click: async function () {
        const value = input.value;
        input.value = '';
        // The same route as the Integrations page: the value goes to the Keychain and is never shown again.
        const r = await MA.api('POST', '/api/setup/secret', { id: c.id, value: value });
        if (!r.ok) {
          MA.replace(result, errorNode(r));
          return;
        }
        say('ok', 'The value of ' + c.id + ' is stored in the Keychain.');
        redraw();
      } } });
      const del = c.present ? el('button', { type: 'button', className: 'secondary', text: 'Delete the value', on: { click: async function () {
        if (!window.confirm('Delete the value of ' + c.id + ' from the Keychain? A mission that uses ' + t.id + ' then does not start.')) return;
        const r = await MA.api('POST', '/api/setup/secret/delete', { id: c.id });
        if (!r.ok) {
          MA.replace(result, errorNode(r));
          return;
        }
        say('ok', 'The value of ' + c.id + ' is deleted.');
        redraw();
      } } }) : null;
      return el('div', { className: 'field' }, [
        el('label', { htmlFor: input.id }, [el('code', { text: c.id }), ' ', c.present ? badge('value present', 'ok') : badge('no value', 'bad')]),
        input,
        el('div', { className: 'actions' }, [el('div', { className: 'actions-quiet' }, del ? [del] : []), set]),
        result,
      ]);
    });
    MA.replace(body, shell.card('tool-credentials', 'Credentials', [
      rows,
    ], { info: 'The values go to the macOS Keychain. The page never shows a value. A run of a mission that uses the tool gets only these values.' }));
  }

  function drawShare(body, d) {
    const t = d.tool;
    const result = el('div');
    const transferResult = el('div');
    const step2Holder = el('div');
    let shown = false;
    MA.replace(body, [
      shell.card('tool-share', 'Share', [
        el('p', { className: 'help', text: CODE_WARNING }),
        el('button', { type: 'button', text: 'Download the shared file', on: { click: async function () {
          resultLine(result, { ok: true, text: 'Writing the shared file.' });
          resultLine(result, await downloadShare(t, false));
        } } }),
        result,
      ], { info: SHARE_HELP.trim() }),
      shell.card('tool-transfer', 'Transfer', [
        el('p', { className: 'help', text: TRANSFER_HELP }),
        el('button', { type: 'button', className: 'secondary', text: 'Step 1: download the file for the transfer', on: { click: async function () {
          const r = await downloadShare(t, true);
          resultLine(transferResult, r);
          if (r.ok && !shown) {
            shown = true;
            MA.replace(step2Holder, transferStep2(t, 'tool-transfer-', function () { shell.go(LIST); }));
          }
        } } }),
        transferResult,
        step2Holder,
      ]),
    ]);
  }

  function drawArchive(body, d, redraw) {
    const t = d.tool;
    if (t.state === 'archived' || (t.reason && t.reason.indexOf('archived') !== -1)) {
      MA.replace(body, shell.card('tool-archive', 'Restore', [
        el('div', { className: 'actions' }, el('button', { type: 'button', text: 'Restore the tool', on: { click: function () { restore(t, redraw); } } })),
      ], { info: 'Restore moves the folder back to library/tools/. The tool loads at the next start of the agent. No mission has it then: set the access of each mission again.' }));
      return;
    }
    MA.replace(body, shell.card('tool-archive', 'Archive', [
      listedBy(t).length > 0
        ? el('div', { className: 'banner warn', attrs: { role: 'status' } }, 'These missions lose their access to the tool, and its gates go from their manifests: ' + listedBy(t).map(function (m) { return m.name; }).join(', ') + '.')
        : el('p', { className: 'muted', text: 'No mission has the tool.' }),
      el('div', { className: 'actions' }, el('button', { type: 'button', className: 'secondary', text: 'Archive the tool', on: { click: function () { archive(t, redraw); } } })),
    ], { info: 'Archive moves the folder to archive/tools/, which the agent does not load. It keeps the files, so you can restore the tool later.' }));
  }

  function drawDelete(body, d) {
    const t = d.tool;
    MA.replace(body, shell.card('tool-delete', 'Delete', [
      el('p', { text: 'Deleting the tool deletes its folder. The values of its credentials stay in the Keychain until you delete them.' }),
      listedBy(t).length > 0 ? el('p', { text: 'These missions list the tool: ' + listedBy(t).map(function (m) { return m.name; }).join(', ') + '.' }) : null,
      el('button', { type: 'button', className: 'danger', text: 'Delete the tool', on: { click: function () {
        openDelete(t, function () { shell.go(LIST); });
      } } }),
    ], { info: 'To keep the files without loading the tool, archive it instead.' }));
  }

  // ------------------------------------------------------------ the section

  // A page of the Library group: /settings/library/tools. /settings/tools of earlier versions opens it too.
  window.MAS.sections['library/tools'] = {
    title: 'Tools',
    description: 'The tools of the agent, integration tools, and own tools in library/tools/ of the root folder. MCP servers have their own page in the Library. The page of each tool sets which missions may use each of its operations. You act in person here: no model takes part. A change to the files of an own tool waits for the next start of the agent. A change of access applies at once.',
    mount: function (node, rest, s) {
      shell = s;
      if (rest.length === 0) drawList(node);
      else if (rest[0] === 'new') {
        if (shell.crumbs) shell.crumbs([{ text: 'New' }]);
        drawAdd(node);
      } else drawTool(node, rest[0], rest[1] || 'access');
    },
  };
})();
`;
