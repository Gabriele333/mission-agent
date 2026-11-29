/**
 * The browser code of the Tools section of the Settings page (§5.4). It lists every tool of the
 * agent, adds an own tool from a folder or a shared file, assigns a tool to missions, sets its
 * credentials, and archives, restores, shares, transfers and deletes an own tool. It restarts the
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

  // The dot of a tool: green loaded, amber waits for a restart, red broken, grey archived.
  const DOTS = {
    loaded: ['ok', 'Loaded.'],
    restart: ['warn', 'Waits for a restart of the agent.'],
    broken: ['bad', 'Broken.'],
    archived: ['off', 'Archived. The agent does not load it.'],
  };

  function toolDot(t) {
    const d = DOTS[t.state] || ['off', t.state + '.'];
    return ui.statusDot(d[0], d[1] + (t.reason ? ' ' + t.reason : ''));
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

  function missionsNode(missions) {
    if (missions.length === 0) return el('span', { className: 'muted', text: 'none' });
    return el('span', { text: missions.map(function (m) { return m.name + (m.loaded ? '' : ' (not loaded)'); }).join(', ') });
  }

  // ------------------------------------------------------------ the restart

  /** Says that a change waits for a restart, and how to restart: with a button for the service, by hand otherwise. */
  function restartCard(info, waiting) {
    const result = el('div');
    const items = [];
    items.push(el('p', { text: waiting > 0
      ? waiting + ' own tool(s) wait for a restart. The agent loads own tools only when it starts. Until then it uses what it loaded at its start' + (info.startedAt ? ', ' + MA.time(info.startedAt) : '') + '.'
      : 'The agent loads own tools only when it starts. A change to the folder of an own tool waits for the next start.' }));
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
    return shell.card('tools-restart', 'Restart', items, waiting > 0 ? { kind: 'warn', text: 'a change waits' } : null);
  }

  // ------------------------------------------------------------ the list

  /** The menu of an own tool: Open, Share, Transfer, Archive or Restore, Delete. A tool of the program offers Open only. */
  function toolMenu(t, after) {
    const items = [{ text: 'Open', run: function () { shell.go('/settings/tools/' + t.name); } }];
    if (t.kind === 'own') {
      if (t.state !== 'archived') {
        items.push({ text: 'Share', run: function () { openShare(t, false, after); } });
        items.push({ text: 'Transfer', run: function () { openShare(t, true, after); } });
        items.push({ text: 'Archive', run: function () { archive(t, after); } });
      } else {
        items.push({ text: 'Restore', run: function () { restore(t, after); } });
      }
      items.push({ text: 'Delete', danger: true, run: function () { openDelete(t, after); } });
    }
    return ui.rowMenu(t.id, items);
  }

  async function drawList(node) {
    loading(node);
    const r = await MA.api('GET', '/api/settings/tools');
    if (!r.ok) {
      MA.replace(node, el('p', { className: 'error', text: MA.errorText(r) }));
      return;
    }
    const d = r.data;
    const own = d.tools.filter(function (t) { return t.kind === 'own'; });
    const builtin = d.tools.filter(function (t) { return t.kind === 'builtin'; });
    const waiting = own.filter(function (t) { return t.state === 'restart'; }).length;
    const redraw = function () { drawList(node); };
    function rowsOf(list) {
      return list.map(function (t) {
        const builtIn = t.kind === 'builtin';
        return el('tr', { className: t.state === 'archived' ? 'archived' : '' }, [
          el('td', { className: 'name-cell' }, [
            el('div', { className: 'name-line' }, [toolDot(t), shell.link('/settings/tools/' + t.name, t.id, 'strong-link'), builtIn ? ui.shieldMark('Comes with the program') : null]),
            t.description ? el('div', { className: 'muted small', text: t.description }) : null,
            t.state === 'broken' && t.reason ? el('div', { className: 'cell-text small error', text: t.reason }) : null,
          ]),
          td(operationsNode(t.operations)),
          td(credentialsNode(t.credentials)),
          td(missionsNode(t.missions)),
          ui.menuCell(toolMenu(t, redraw)),
        ]);
      });
    }
    const headers = [{ text: 'Tool' }, { text: 'Operations' }, { text: 'Credentials' }, { text: 'Missions' }, { menu: true }];
    const out = [messageNode()];
    out.push(el('section', { className: 'card', id: 'tools-own' }, [
      el('div', { className: 'card-head' }, [
        el('h2', { text: 'Own tools' }),
        ui.newButton('tool', '/settings/tools/new'),
      ]),
      el('p', { className: 'help', text: 'Tools that you added. Each one is a folder in tools/ of the root folder. ' + CODE_WARNING }),
      own.length === 0 ? el('p', { className: 'muted', text: 'No own tool yet. docs/tools.md says how to write one.' }) : table(headers, rowsOf(own)),
    ]));
    const mcp = d.tools.filter(function (t) { return t.kind === 'mcp'; });
    const mcpUi = window.MAS.mcp;
    out.push(el('section', { className: 'card', id: 'tools-mcp' }, [
      el('div', { className: 'card-head' }, [
        el('h2', { text: 'MCP servers' }),
        ui.newButton('MCP server', '/settings/integrations/mcp'),
      ]),
      el('p', { className: 'help', text: 'Servers that you connected in Integrations. Each server is one tool. Its page in Integrations holds its tools, their marks, its credentials and its missions.' }),
      mcp.length === 0 ? el('p', { className: 'muted', text: 'No server is connected.' }) : table(headers, mcp.map(function (t) {
        const x = { name: t.name, state: t.state, reason: t.reason, missions: t.missions };
        return el('tr', null, [
          el('td', { className: 'name-cell' }, [
            el('div', { className: 'name-line' }, [mcpUi.serverDot(x), shell.link('/settings/integrations/mcp/' + t.name, t.id, 'strong-link')]),
            el('div', { className: 'muted small', text: t.transport === 'command' ? 'MCP server, by command' : t.transport === 'address' ? 'MCP server, by address' : 'MCP server' }),
          ]),
          td(operationsNode(t.operations)),
          td(credentialsNode(t.credentials)),
          td(missionsNode(t.missions)),
          ui.menuCell(mcpUi.serverMenu(x, shell, function (problem) {
            if (problem) say('bad', problem);
            redraw();
          }, function (text) {
            say('ok', text);
            redraw();
          })),
        ]);
      })),
    ]));
    out.push(restartCard(d.restart, waiting));
    out.push(el('section', { className: 'card', id: 'tools-builtin' }, [
      el('h2', { text: 'Tools that come with the agent' }),
      el('p', { className: 'help', text: 'Part of the program. You can give them to missions, but not delete, archive, share or transfer them. A change marked change asks you first, unless a gate of the mission says otherwise.' }),
      table(headers, rowsOf(builtin)),
    ]));
    MA.replace(node, out);
    message = null;
  }

  // ------------------------------------------------------------ the actions of an own tool

  async function details(t) {
    const r = await MA.api('GET', '/api/settings/tools/' + encodeURIComponent(t.name));
    if (!r.ok) {
      say('bad', MA.errorText(r), problemsOf(r));
      return null;
    }
    return r.data.tool;
  }

  async function archive(t, after) {
    const names = (t.missions || []).map(function (m) { return m.name; });
    const text = names.length > 0
      ? 'After the next restart these missions do not load until you restore it: ' + names.join(', ') + '. The files are kept in archive/tools/.'
      : 'No mission lists it. The files are kept in archive/tools/.';
    if (!(await ui.confirmDialog('Archive ' + t.id + '?', text, 'Archive', false))) return;
    const r = await MA.api('POST', '/api/settings/tools/' + t.name + '/archive', { confirm: true });
    if (!r.ok) say('bad', MA.errorText(r), problemsOf(r));
    else say('ok', 'The tool ' + t.id + ' is archived. The change waits for a restart of the agent.');
    after();
  }

  async function restore(t, after) {
    const r = await MA.api('POST', '/api/settings/tools/' + t.name + '/restore', {});
    if (!r.ok) say('bad', MA.errorText(r), problemsOf(r));
    else say('ok', 'The tool ' + t.id + ' is back in tools/. It loads at the next start of the agent.');
    after();
  }

  /** The dialog that deletes an own tool after the user types its id. */
  function openDelete(t, gone) {
    const also = el('input', { id: 'dialog-tool-also', type: 'checkbox' });
    const missions = t.missions || [];
    ui.typedNameDialog({
      title: 'Delete ' + t.id,
      body: [
        el('p', { text: 'Deleting the tool deletes its folder. The values of its credentials stay in the Keychain until you delete them. To keep the files without loading the tool, archive it instead.' }),
        missions.length > 0
          ? el('div', null, [
            el('p', { text: 'These missions list the tool: ' + missions.map(function (m) { return m.name; }).join(', ') + '. The deletion is refused while they list it.' }),
            el('p', { className: 'check-box' }, [el('label', { htmlFor: 'dialog-tool-also' }, [also, ' Also remove it from these missions'])]),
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
    const missions = t.missions || [];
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

  const SHARE_HELP = 'One zip file with the folder of the tool, which another agent can add in Tools. It never holds a credential value. ';
  const TRANSFER_HELP = 'Moves the tool to another agent in two steps. First download the shared file. Then confirm that it is saved, and the tool is deleted here.';

  /** The dialog of Share or Transfer, opened from a menu. */
  async function openShare(row, transfer, after) {
    const t = await details(row);
    if (!t) return after();
    const result = el('div', { attrs: { 'aria-live': 'polite' } });
    if (!transfer) {
      ui.dialog({
        title: 'Share ' + t.id,
        body: [el('p', { className: 'help', text: SHARE_HELP + CODE_WARNING }), result],
        buttons: [{ text: 'Download', run: async function (h) {
          const r = await downloadShare(t, false);
          if (!r.ok) return h.error(r.text);
          resultLine(result, r);
          h.cancel.textContent = 'Close';
        } }],
      });
      return;
    }
    const step2 = el('div');
    let shown = false;
    let handle = null;
    const step1 = el('button', { type: 'button', className: 'secondary', text: 'Step 1: download the file for the transfer', on: { click: async function () {
      step1.disabled = true;
      const r = await downloadShare(t, true);
      step1.disabled = false;
      resultLine(result, r);
      if (r.ok && !shown) {
        shown = true;
        MA.replace(step2, transferStep2(t, 'dialog-tool-transfer-', function () {
          if (handle) handle.close(true);
          after();
        }));
      }
    } } });
    handle = ui.dialog({ title: 'Transfer ' + t.id, body: [el('p', { className: 'help', text: TRANSFER_HELP }), step1, result, step2], buttons: [] });
  }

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
      say('ok', 'The tool ' + r.data.id + ' is added to tools/' + r.data.name + '. It loads at the next start of the agent. Restart the agent to use it.');
      shell.go('/settings/tools/' + r.data.name);
    } } });
    const fileRows = p.files.map(function (f) { return el('tr', null, [td(el('code', { text: f.path })), td(MA.bytes(f.size), 'num')]); });
    return [
      el('div', { className: 'banner bad', attrs: { role: 'alert' } }, [el('strong', { text: 'This is code. ' }), CODE_WARNING]),
      p.problems.length > 0
        ? el('div', { className: 'banner bad', attrs: { role: 'alert' } }, [el('span', { text: 'The tool cannot be added:' }), el('ul', null, p.problems.map(function (t) { return el('li', { text: t }); }))])
        : null,
      p.id ? el('p', null, ['The tool ', el('strong', { text: p.id }), ' goes to ', el('code', { text: 'tools/' + p.name }), ' with ' + p.files.length + ' file(s), ' + MA.bytes(p.bytes) + '.']) : null,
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
    const out = [el('p', null, shell.link('/settings/tools', 'Back to the tools', 'quiet-link'))];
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
    out.push(el('section', { className: 'card', id: 'add-folder' }, [
      el('h2', { text: 'From a folder on this computer' }),
      el('p', { className: 'help', text: 'The folder holds tool.json and the code. The page shows what it will copy before it copies anything. It copies regular files only: a folder with a link is refused. A tool has at most ' + '500 files and 16 MB. Nothing outside the root folder of the agent changes.' }),
      el('div', { className: 'field' }, [el('label', { htmlFor: 'tool-folder', text: 'The whole path of the folder' }), path]),
      look,
      folderResult,
    ]));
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
    out.push(el('section', { className: 'card', id: 'add-tool-file' }, [
      el('h2', { text: 'From a shared file' }),
      el('p', { className: 'help', text: 'A file that another agent wrote with Share or Transfer in Tools. Its name ends in .tool.zip, or in .tool.json for a file of version 0.2.7 or earlier.' }),
      el('div', { className: 'field' }, [el('label', { htmlFor: 'tool-file', text: 'Shared file' }), input]),
      fileResult,
    ]));
    MA.replace(node, out);
  }

  // ------------------------------------------------------------ one tool

  const TABS = [['missions', 'Missions'], ['credentials', 'Credentials'], ['share', 'Share and transfer'], ['archive', 'Archive'], ['delete', 'Delete']];

  async function drawTool(node, name, tab) {
    loading(node);
    const r = await MA.api('GET', '/api/settings/tools/' + encodeURIComponent(name));
    if (!r.ok) {
      MA.replace(node, [el('p', null, shell.link('/settings/tools', 'Back to the tools', 'quiet-link')), el('p', { className: 'error', text: MA.errorText(r) })]);
      return;
    }
    const d = r.data;
    const t = d.tool;
    const own = t.kind === 'own';
    const tabs = TABS.filter(function (x) {
      if (x[0] === 'missions') return t.state !== 'archived';
      if (x[0] === 'credentials') return t.credentials.length > 0;
      return own;
    });
    // The address of the tab of 0.2.7 and earlier still opens it.
    const asked = tab === 'remove' ? 'delete' : tab;
    const current = tabs.some(function (x) { return x[0] === asked; }) ? asked : (tabs[0] ? tabs[0][0] : null);
    const body = el('div');
    const redraw = function () { drawTool(node, name, current); };
    const out = [
      el('p', null, shell.link('/settings/tools', 'Back to the tools', 'quiet-link')),
      messageNode(),
      shell.card('tool-facts', t.id, [
        el('p', { className: 'summary-line' }, [toolDot(t), el('span', { className: 'status-word', text: (STATES[t.state] ? STATES[t.state][0] : t.state) + '.' })]),
        t.description ? el('p', { text: t.description }) : null,
        el('p', null, [own ? 'An own tool, in ' : 'A tool that comes with the agent.', own ? el('code', { text: (t.state === 'archived' ? 'archive/tools/' : 'tools/') + t.name }) : null]),
        t.reason ? el('p', { className: t.state === 'broken' ? 'error' : 'help', text: t.reason }) : null,
        el('h3', { text: 'Operations' }),
        operationsNode(t.operations),
        el('h3', { text: 'Missions that list it' }),
        missionsNode(t.missions),
        d.declarationText !== null ? el('details', null, [el('summary', { text: 'The declaration, tool.json' }), el('pre', { className: 'log', text: d.declarationText })]) : null,
      ], { kind: STATES[t.state] ? STATES[t.state][1] : '', text: STATES[t.state] ? STATES[t.state][0] : t.state }),
    ];
    if (own && t.state === 'restart') out.push(restartCard(d.restart, 1));
    if (tabs.length > 0) {
      out.push(el('nav', { className: 'tabs', attrs: { 'aria-label': 'Parts of the tool' } }, tabs.map(function (x) {
        return shell.link('/settings/tools/' + t.name + '/' + x[0], x[1], 'tab' + (x[0] === current ? ' current' : ''));
      })));
    }
    out.push(body);
    MA.replace(node, out);
    message = null;
    if (current === 'missions') drawMissions(body, d, redraw);
    if (current === 'credentials') drawCredentials(body, d, redraw);
    if (current === 'share') drawShare(body, d);
    if (current === 'archive') drawArchive(body, d, redraw);
    if (current === 'delete') drawDelete(body, d);
  }

  function drawMissions(body, d, redraw) {
    const t = d.tool;
    const boxes = d.missions.map(function (m, i) {
      const box = el('input', { id: 'tool-mission-' + i, type: 'checkbox', checked: m.lists, disabled: !m.editable });
      return { m: m, box: box };
    });
    const result = el('div');
    const save = el('button', { type: 'button', text: 'Save', on: { click: async function () {
      save.disabled = true;
      const ids = boxes.filter(function (b) { return b.box.checked; }).map(function (b) { return b.m.id; });
      const r = await MA.api('POST', '/api/settings/tools/' + t.name + '/missions', { missions: ids });
      save.disabled = false;
      if (!r.ok) {
        MA.replace(result, errorNode(r));
        return;
      }
      say('ok', r.data.changes.length === 0 ? 'Nothing changed.' : 'Saved: ' + r.data.changes.join(', ') + '. A change applies from the next run of each mission.');
      redraw();
    } } });
    MA.replace(body, shell.card('tool-missions', 'Missions', [
      el('p', { className: 'help', text: 'The missions that may use the tool. The page changes their manifests with the same checks as the mission form.' + (t.state === 'restart' && t.kind === 'own' ? ' A mission can list the tool after the restart that loads it.' : '') }),
      boxes.map(function (b) {
        return el('p', { className: 'check-box' }, [el('label', { htmlFor: b.box.id }, [b.box, ' ' + b.m.name + (b.m.why ? ': ' + b.m.why : '')])]);
      }),
      result,
      el('div', { className: 'actions' }, save),
    ]));
  }

  function drawCredentials(body, d, redraw) {
    const t = d.tool;
    const rows = t.credentials.map(function (c, i) {
      const input = el('input', { id: 'tool-cred-' + i, type: 'password', autocomplete: 'off', spellcheck: false });
      const result = el('div');
      const set = el('button', { type: 'button', text: c.present ? 'Replace the value' : 'Save the value', on: { click: async function () {
        const value = input.value;
        input.value = '';
        // The same route as Integrations: the value goes to the Keychain and is never shown again.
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
      el('p', { className: 'help', text: 'The values go to the macOS Keychain. The page never shows a value. A run of a mission that uses the tool gets only these values.' }),
      rows,
    ]));
  }

  function drawShare(body, d) {
    const t = d.tool;
    const result = el('div');
    const transferResult = el('div');
    const step2Holder = el('div');
    let shown = false;
    MA.replace(body, [
      shell.card('tool-share', 'Share', [
        el('p', { className: 'help', text: SHARE_HELP + CODE_WARNING }),
        el('button', { type: 'button', text: 'Download the shared file', on: { click: async function () {
          resultLine(result, { ok: true, text: 'Writing the shared file.' });
          resultLine(result, await downloadShare(t, false));
        } } }),
        result,
      ]),
      shell.card('tool-transfer', 'Transfer', [
        el('p', { className: 'help', text: TRANSFER_HELP }),
        el('button', { type: 'button', className: 'secondary', text: 'Step 1: download the file for the transfer', on: { click: async function () {
          const r = await downloadShare(t, true);
          resultLine(transferResult, r);
          if (r.ok && !shown) {
            shown = true;
            MA.replace(step2Holder, transferStep2(t, 'tool-transfer-', function () { shell.go('/settings/tools'); }));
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
        el('p', { className: 'help', text: 'Restore moves the folder back to tools/. The tool loads at the next start of the agent.' }),
        el('div', { className: 'actions' }, el('button', { type: 'button', text: 'Restore the tool', on: { click: function () { restore(t, redraw); } } })),
      ]));
      return;
    }
    MA.replace(body, shell.card('tool-archive', 'Archive', [
      el('p', { className: 'help', text: 'Archive moves the folder to archive/tools/, which the agent does not load. It keeps the files, so you can restore the tool later.' }),
      t.missions.length > 0
        ? el('div', { className: 'banner warn', attrs: { role: 'status' } }, 'After the next restart, these missions do not load until the tool is restored: ' + t.missions.map(function (m) { return m.name; }).join(', ') + '.')
        : el('p', { className: 'muted', text: 'No mission lists the tool.' }),
      el('div', { className: 'actions' }, el('button', { type: 'button', className: 'secondary', text: 'Archive the tool', on: { click: function () { archive(t, redraw); } } })),
    ]));
  }

  function drawDelete(body, d) {
    const t = d.tool;
    MA.replace(body, shell.card('tool-delete', 'Delete', [
      el('p', { text: 'Deleting the tool deletes its folder. The values of its credentials stay in the Keychain until you delete them.' }),
      t.missions.length > 0 ? el('p', { text: 'These missions list the tool: ' + t.missions.map(function (m) { return m.name; }).join(', ') + '.' }) : null,
      el('p', { className: 'help', text: 'To keep the files without loading the tool, archive it instead.' }),
      el('button', { type: 'button', className: 'danger', text: 'Delete the tool', on: { click: function () {
        openDelete(t, function () { shell.go('/settings/tools'); });
      } } }),
    ]));
  }

  // ------------------------------------------------------------ the section

  window.MAS.sections.tools = {
    title: 'Tools',
    description: 'The tools of the agent, the tools that you add yourself, and the MCP servers that you connect. You act in person here: no model takes part. A change to an own tool waits for the next start of the agent. A change to an MCP server applies at once.',
    mount: function (node, rest, s) {
      shell = s;
      if (rest.length === 0) drawList(node);
      else if (rest[0] === 'new') drawAdd(node);
      else drawTool(node, rest[0], rest[1] || 'missions');
    },
  };
})();
`;
