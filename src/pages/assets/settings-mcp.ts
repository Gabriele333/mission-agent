/**
 * The browser code of the MCP servers in the Integrations section of the Settings page (§5.5). It
 * draws the card with the list, the form that connects a server, and the page of one connection.
 * Each row has a dot for the state and a menu of actions, built with the parts of the shell
 * (MAS.ui). The Tools section uses the same dot and menu. Every change is a POST to the harness. No model takes part. Every name and description that a
 * server gave is text from outside: it is set with `textContent` through `MA.el`, never as markup.
 * The text below is JavaScript, not TypeScript, and has no backtick.
 */
export const SETTINGS_MCP_JS = `'use strict';
(function () {
  const el = MA.el;
  const ui = window.MAS.ui;
  let shell = null;
  let message = null;

  // The three warnings of chapter 5.5. The page shows them where the user connects or edits a server.
  const WARN_COMMAND = 'A command server is a program that runs on this computer with the access of your own account. The path rules of the missions do not apply to it. It can read and change every file that you can.';
  const WARN_ADDRESS = 'An address server receives everything that the model sends to its tools. That can include text from your files, your messages and your memory.';
  const WARN_TEXT = 'The names, descriptions and answers of a server reach the model. A server can write them to mislead the model. The approval request for each call is your check: read what the call does before you allow it.';
  const NO_SIGN_IN = 'A server that needs a sign-in in a browser (OAuth) is not supported in this version. Use a server that takes a key in a header or a variable.';

  function say(kind, text) {
    message = { kind: kind, text: text };
  }

  function messageNode() {
    if (!message) return null;
    const m = message;
    message = null;
    return el('div', { className: 'banner ' + m.kind, attrs: { role: m.kind === 'bad' ? 'alert' : 'status' } }, el('span', { text: m.text }));
  }

  function errorNode(r) {
    const list = r.data && Array.isArray(r.data.problems) ? r.data.problems : [];
    return el('div', { className: 'banner bad', attrs: { role: 'alert' } }, [
      el('span', { text: MA.errorText(r) }),
      list.length > 0 ? el('ul', null, list.map(function (t) { return el('li', { text: t }); })) : null,
    ]);
  }

  function badge(text, kind) {
    return el('span', { className: 'badge ' + (kind || ''), text: text });
  }

  const STATES = {
    ready: ['ready', 'ok'],
    error: ['error', 'bad'],
    not_read: ['tools not read', 'warn'],
    disabled: ['disabled', ''],
    broken: ['broken', 'bad'],
  };

  function stateOf(state) {
    return STATES[state] || [state, ''];
  }

  const td = ui.td;

  function pageOf(name) {
    return '/settings/integrations/mcp/' + name;
  }

  function kindText(transport) {
    return transport === 'command' ? 'MCP server, by command' : transport === 'address' ? 'MCP server, by address' : 'MCP server';
  }

  function linesOf(text) {
    return String(text || '').split(/\\r?\\n/).map(function (l) { return l.trim(); }).filter(function (l) { return l !== ''; });
  }

  function missionsText(missions) {
    if (missions.length === 0) return el('span', { className: 'muted', text: 'none' });
    return el('span', { text: missions.map(function (m) { return m.name + (m.loaded ? '' : ' (not loaded)'); }).join(', ') });
  }

  function warnings() {
    return el('div', { className: 'banner warn', attrs: { role: 'note' } }, [
      el('strong', { text: 'Before you connect a server' }),
      el('ul', null, [
        // All three, whatever the kind: the user may change the kind after reading them.
        el('li', { text: WARN_COMMAND }),
        el('li', { text: WARN_ADDRESS }),
        el('li', { text: WARN_TEXT }),
      ]),
    ]);
  }

  // ------------------------------------------------------------ the dot and the menu of a server

  /**
   * The dot of a server: green when it is enabled and works, amber when it is enabled and its tools
   * are not read yet, red when it is enabled with a problem or its file is broken, grey when it is
   * disabled. x is a server of this section or a row of the Tools section: { name, state, error or reason }.
   */
  function serverDot(x) {
    const problem = x.error || x.reason || '';
    if (x.state === 'ready') return ui.statusDot('ok', 'Enabled and working.');
    if (x.state === 'not_read') return ui.statusDot('warn', 'Enabled. Its tools are not read yet.');
    if (x.state === 'disabled') return ui.statusDot('off', 'Disabled. No mission can use it until you enable it.');
    if (x.state === 'broken') return ui.statusDot('bad', 'Its file cannot be used.' + (problem ? ' ' + problem : ''));
    return ui.statusDot('bad', 'Enabled, with a problem.' + (problem ? ' ' + problem : ''));
  }

  async function setEnabled(x, enabled, after) {
    const missions = x.missions || [];
    if (!enabled && missions.length > 0) {
      const yes = await ui.confirmDialog('Disable ' + x.name + '?', 'These missions do not start a run until you enable it: ' + missions.map(function (m) { return m.name; }).join(', ') + '.', 'Disable', false);
      if (!yes) return;
    }
    const r = await MA.api('POST', '/api/settings/mcp/' + x.name + '/enabled', { enabled: enabled });
    if (!r.ok) say('bad', MA.errorText(r));
    else say('ok', enabled ? 'The server ' + x.name + ' is enabled.' : 'The server ' + x.name + ' is disabled.');
    after(r.ok ? null : MA.errorText(r));
  }

  /** The dialog that deletes a server after the user types its name. gone(text) runs after the deletion. */
  function openDelete(x, gone) {
    const missions = x.missions || [];
    const also = el('input', { id: 'dialog-mcp-also', type: 'checkbox' });
    ui.typedNameDialog({
      title: 'Delete ' + x.name,
      body: [
        el('p', { text: 'Deleting the server deletes its file in mcp-servers/. The values of its credentials stay in the Keychain until you delete them. To keep it without using it, disable it instead.' }),
        missions.length > 0
          ? el('div', null, [
            el('p', { text: 'These missions list the server: ' + missions.map(function (m) { return m.name; }).join(', ') + '. The deletion is refused while they list it.' }),
            el('p', { className: 'check-box' }, [el('label', { htmlFor: 'dialog-mcp-also' }, [also, ' Also remove it from these missions'])]),
          ])
          : null,
      ],
      name: x.name,
      label: 'Type the name of the server, ' + x.name + ', to delete it',
      confirmText: 'Delete the server',
      run: async function (typed) {
        const r = await MA.api('POST', '/api/settings/mcp/' + x.name + '/remove', { name: typed, alsoFromMissions: !!also.checked });
        if (!r.ok) return MA.errorText(r);
        const text = 'The server ' + x.name + ' is deleted.' + (r.data.unlisted.length > 0 ? ' It was removed from ' + r.data.unlisted.join(', ') + ' first.' : '');
        say('ok', text);
        gone(text);
        return null;
      },
    });
  }

  /** The menu of a server: Open, Enable or Disable, Delete. A broken file cannot be enabled or disabled. */
  function serverMenu(x, after, gone) {
    const items = [{ text: 'Open', run: function () { shell.go(pageOf(x.name)); } }];
    if (x.state !== 'broken') {
      const enabled = x.state !== 'disabled';
      items.push({ text: enabled ? 'Disable' : 'Enable', run: function () { setEnabled(x, !enabled, after); } });
    }
    items.push({ text: 'Delete', danger: true, run: function () { openDelete(x, gone); } });
    return ui.rowMenu(x.name, items);
  }

  // ------------------------------------------------------------ the card in Integrations

  /** Fills the card of the MCP servers. The node stays while the page reloads its state. */
  async function drawCard(node) {
    const plus = function () { return ui.newButton('MCP server', '/settings/integrations/mcp'); };
    MA.replace(node, shell.card('part-mcp', 'MCP servers', [el('p', { className: 'muted', text: 'Loading.' })], { action: plus() }));
    const r = await MA.api('GET', '/api/settings/mcp');
    if (!r.ok) {
      MA.replace(node, shell.card('part-mcp', 'MCP servers', [el('p', { className: 'error', text: MA.errorText(r) })], { action: plus() }));
      return;
    }
    const all = r.data.servers.concat(r.data.broken);
    const redraw = function () { drawCard(node); };
    const rows = all.map(function (x) {
      return el('tr', null, [
        ui.nameCell(serverDot(x), shell.link(pageOf(x.name), x.name, 'strong-link')),
        td(kindText(x.transport)),
        td(x.toolCount === null || x.toolCount === undefined ? '-' : String(x.toolCount), 'num'),
        td(missionsText(x.missions || [])),
        ui.menuCell(serverMenu(x, redraw, redraw)),
      ]);
    });
    const bad = all.filter(function (x) { return x.state === 'error' || x.state === 'broken'; }).length;
    MA.replace(node, shell.card('part-mcp', 'MCP servers', [
      messageNode(),
      el('p', { className: 'help', text: 'An MCP server gives missions more tools. You connect it by a command that this computer runs, or by an address. Each call of its tools asks for your approval, until you mark a tool as read or a gate of the mission allows it.' }),
      all.length === 0 ? el('p', { className: 'muted', text: 'No server is connected.' })
        : ui.listTable([{ text: 'Server' }, { text: 'Kind' }, { text: 'Tools', num: true }, { text: 'Missions' }, { menu: true }], rows),
    ], { kind: all.length === 0 ? '' : bad > 0 ? 'bad' : 'ok', text: all.length === 0 ? '' : bad > 0 ? bad + ' with a problem' : all.length + ' connected', action: plus() }));
  }

  // ------------------------------------------------------------ the form

  /** The fields of a command or an address, for the form and for Edit. */
  function serverFields(prefix, transport, s) {
    const f = {};
    if (transport === 'command') {
      f.command = el('input', { id: prefix + 'command', type: 'text', autocomplete: 'off', spellcheck: false, placeholder: '/usr/local/bin/notes-server', value: s ? s.command || '' : '' });
      f.args = el('textarea', { id: prefix + 'args', rows: 3, spellcheck: false, value: s ? s.args.join('\\n') : '' });
      f.env = el('textarea', { id: prefix + 'env', rows: 3, spellcheck: false, placeholder: 'NOTES_API_KEY', value: s ? s.env.join('\\n') : '' });
      f.nodes = [
        el('div', { className: 'field' }, [el('label', { htmlFor: f.command.id, text: 'The command: a program on this computer' }), f.command,
          el('p', { className: 'help', text: 'The whole path, or a name that the PATH of the agent finds. The agent does not use a shell, so a pipe or a variable in the command does not work.' })]),
        el('div', { className: 'field' }, [el('label', { htmlFor: f.args.id, text: 'Its arguments, one on each line' }), f.args,
          el('p', { className: 'help', text: 'The arguments are written to a file and appear on a command line. Never put a key here: put it in a variable.' })]),
        el('div', { className: 'field' }, [el('label', { htmlFor: f.env.id, text: 'The names of its variables, one on each line' }), f.env,
          el('p', { className: 'help', text: 'Only the names go here. Each value is a credential in the Keychain, which you enter on the page of the server. The server gets these variables and PATH, HOME and USER, and nothing else of the agent.' })]),
      ];
    } else {
      f.url = el('input', { id: prefix + 'url', type: 'text', autocomplete: 'off', spellcheck: false, placeholder: 'https://notes.example.com/mcp', value: s ? s.url || '' : '' });
      f.headers = el('textarea', { id: prefix + 'headers', rows: 3, spellcheck: false, placeholder: 'Authorization', value: s ? s.headers.join('\\n') : '' });
      f.nodes = [
        el('div', { className: 'field' }, [el('label', { htmlFor: f.url.id, text: 'The address' }), f.url,
          el('p', { className: 'help', text: 'It must start with https. Plain http works only for 127.0.0.1 and localhost.' })]),
        el('div', { className: 'field' }, [el('label', { htmlFor: f.headers.id, text: 'The names of its headers, one on each line' }), f.headers,
          el('p', { className: 'help', text: 'Only the names go here, such as Authorization. Each value is a credential in the Keychain, which you enter on the page of the server. For Authorization, the value is the whole text, such as Bearer and the key.' })]),
      ];
    }
    f.read = function () {
      if (transport === 'command') return { command: f.command.value.trim(), args: linesOf(f.args.value), env: linesOf(f.env.value) };
      return { url: f.url.value.trim(), headers: linesOf(f.headers.value) };
    };
    return f;
  }

  function drawConnect(node, transport) {
    const kind = transport === 'address' ? 'address' : 'command';
    const name = el('input', { id: 'mcp-name', type: 'text', autocomplete: 'off', spellcheck: false, placeholder: 'notes' });
    const choice = function (value, title, text) {
      const input = el('input', { id: 'mcp-kind-' + value, type: 'radio', name: 'mcp_kind', value: value, checked: kind === value, on: { change: function () {
        if (input.checked) drawConnect(node, value);
      } } });
      return el('label', { htmlFor: input.id, className: 'choice' + (kind === value ? ' selected' : '') }, [
        input,
        el('span', { className: 'choice-label' }, [el('span', { className: 'choice-title', text: title }), el('span', { className: 'choice-text', text: text })]),
      ]);
    };
    const fields = serverFields('mcp-', kind, null);
    const typed = el('input', { id: 'mcp-confirm', type: 'text', autocomplete: 'off', spellcheck: false });
    const result = el('div');
    const button = el('button', { type: 'button', text: 'Connect the server', on: { click: async function () {
      button.disabled = true;
      MA.replace(result, el('p', { className: 'muted', attrs: { role: 'status' }, text: 'Connecting. When no credential is missing, the agent starts the server once and reads its tools.' }));
      const body = Object.assign({ name: name.value.trim(), transport: kind }, fields.read());
      if (kind === 'command') body.confirm = typed.value.trim();
      const r = await MA.api('POST', '/api/settings/mcp/connect', body);
      button.disabled = false;
      if (!r.ok) {
        MA.replace(result, errorNode(r));
        return;
      }
      const d = r.data;
      if (d.missing.length > 0) say('warn', 'The server ' + d.name + ' is connected. Enter the values of its credentials, then read its tools.');
      else if (d.read && d.read.ok) say('ok', 'The server ' + d.name + ' is connected. The agent read ' + d.read.count + ' tool(s). Each one is marked change, so each call asks for your approval.');
      else say('bad', 'The server ' + d.name + ' is connected, but its tools could not be read: ' + (d.read ? d.read.error : ''));
      shell.go(pageOf(d.name) + (d.missing.length > 0 ? '/credentials' : '/tools'));
    } } });
    MA.replace(node, [
      el('p', null, shell.link('/settings/integrations', 'Back to Integrations', 'quiet-link')),
      shell.card('mcp-connect', 'Connect an MCP server', [
        warnings(),
        el('div', { className: 'field' }, [el('label', { htmlFor: 'mcp-name', text: 'A name for the connection' }), name,
          el('p', { className: 'help', text: 'Lowercase letters, digits and underscores, starting with a letter. The tool of the server gets the id tool:mcp_ and this name.' })]),
        el('fieldset', { className: 'choices' }, [
          el('legend', { text: 'How the agent reaches the server' }),
          choice('command', 'By a command', 'The agent starts a program on this computer for each run that uses it.'),
          choice('address', 'By an address', 'The server runs somewhere else. The agent sends its requests over HTTP.'),
        ]),
        fields.nodes,
        el('p', { className: 'help', text: NO_SIGN_IN }),
        kind === 'command' ? el('div', { className: 'field' }, [el('label', { htmlFor: 'mcp-confirm', text: 'Type the name of the connection again, to confirm that you trust this program' }), typed]) : null,
        result,
        el('div', { className: 'actions' }, button),
      ]),
    ]);
  }

  // ------------------------------------------------------------ one connection

  const TABS = [['tools', 'Tools'], ['credentials', 'Credentials'], ['missions', 'Missions'], ['edit', 'Edit'], ['delete', 'Delete']];

  async function drawServer(node, name, tab) {
    MA.replace(node, el('p', { className: 'muted', text: 'Loading.' }));
    const r = await MA.api('GET', '/api/settings/mcp/' + encodeURIComponent(name));
    const back = el('p', null, shell.link('/settings/integrations', 'Back to Integrations', 'quiet-link'));
    if (!r.ok) {
      MA.replace(node, [back, el('p', { className: 'error', text: MA.errorText(r) })]);
      return;
    }
    if (r.data.broken) {
      drawBroken(node, back, r.data.broken);
      return;
    }
    const d = r.data;
    const s = d.server;
    const tabs = TABS.filter(function (x) { return x[0] !== 'credentials' || s.credentials.length > 0; });
    // The address of the tab of 0.2.7 and earlier still opens it.
    const asked = tab === 'remove' ? 'delete' : tab;
    const current = tabs.some(function (x) { return x[0] === asked; }) ? asked : 'tools';
    const redraw = function (next) { drawServer(node, name, next || current); };
    const st = stateOf(s.state);
    const result = el('div');
    const readButton = el('button', { type: 'button', className: 'secondary', text: d.reading ? 'Reading the tools' : 'Read the tools again', disabled: d.reading || !s.enabled, on: { click: async function () {
      readButton.disabled = true;
      readButton.textContent = 'Reading the tools';
      const x = await MA.api('POST', '/api/settings/mcp/' + s.name + '/read', {});
      if (!x.ok) say('bad', MA.errorText(x));
      else say('ok', 'The agent read ' + x.data.count + ' tool(s).' + (x.data.reset.length > 0 ? ' A tool changed, so its mark went back to change: ' + x.data.reset.join(', ') + '.' : '') + (x.data.notes.length > 0 ? ' ' + x.data.notes.join(' ') : ''));
      redraw();
    } } });
    const toggle = el('button', { type: 'button', className: 'secondary', text: s.enabled ? 'Disable' : 'Enable', on: { click: function () {
      setEnabled(s, !s.enabled, function () { redraw(); });
    } } });
    const facts = [
      el('li', null, ['The tool ', el('code', { text: s.id }), ', ' + kindText(s.transport).replace('MCP server, ', '') + '.']),
      s.transport === 'command'
        ? el('li', null, ['The command ', el('code', { text: [s.command].concat(s.args).join(' ') })])
        : el('li', null, ['The address ', el('code', { text: s.url })]),
      el('li', { text: s.toolsReadAt ? 'The tools were last read ' + MA.time(s.toolsReadAt) + '.' : 'The tools were never read.' }),
      el('li', null, ['Missions that list it: ', missionsText(s.missions)]),
    ];
    const head = [
      back,
      messageNode(),
      shell.card('mcp-server', s.name, [
        el('p', { className: 'summary-line' }, [serverDot(s), el('span', { className: 'status-word', text: stateOf(s.state)[0] + '.' })]),
        el('ul', { className: 'facts' }, facts),
        s.error ? el('div', { className: 'banner bad', attrs: { role: 'alert' } }, [el('strong', { text: 'The last error. ' }), el('span', { text: s.error })]) : null,
        s.blocked ? el('p', { className: 'help', text: s.blocked }) : null,
        result,
        el('div', { className: 'actions' }, [el('div', { className: 'actions-quiet' }, [toggle]), readButton]),
      ], { kind: st[1], text: st[0] }),
      el('nav', { className: 'tabs', attrs: { 'aria-label': 'Parts of the server' } }, tabs.map(function (x) {
        return shell.link(pageOf(s.name) + '/' + x[0], x[1], 'tab' + (x[0] === current ? ' current' : ''));
      })),
    ];
    const body = el('div');
    MA.replace(node, head.concat([body]));
    if (current === 'tools') drawTools(body, s, redraw);
    if (current === 'credentials') drawCredentials(body, s, redraw);
    if (current === 'missions') drawMissions(body, s, d.missions, redraw);
    if (current === 'edit') drawEdit(body, s, redraw);
    if (current === 'delete') drawDelete(body, s);
  }

  function drawBroken(node, back, b) {
    MA.replace(node, [back, shell.card('mcp-server', b.name, [
      el('p', { text: 'The file mcp-servers/' + b.name + '.json cannot be used:' }),
      el('div', { className: 'banner bad', attrs: { role: 'alert' } }, el('span', { text: b.error })),
      el('p', null, ['Missions that list it: ', missionsText(b.missions)]),
      el('p', { className: 'help', text: 'Correct the file by hand, or delete it. The agent reads it again when this page connects, changes or deletes a server.' }),
      el('button', { type: 'button', className: 'danger', text: 'Delete the file', on: { click: function () {
        openDelete({ name: b.name, state: 'broken', missions: b.missions }, function () { shell.go('/settings/integrations'); });
      } } }),
    ], { kind: 'bad', text: 'broken' })]);
  }

  function drawTools(body, s, redraw) {
    if (s.tools.length === 0) {
      MA.replace(body, shell.card('mcp-tools', 'Tools', [el('p', { className: 'muted', text: s.toolsReadAt ? 'The server has no tool.' : 'The tools were never read. Enter the credentials, if it has any, and read the tools.' })]));
      return;
    }
    const selects = [];
    const rows = s.tools.map(function (t, i) {
      let mark;
      if (t.usable) {
        mark = el('select', { id: 'mcp-mark-' + i, attrs: { 'aria-label': 'Mark of ' + t.name } }, [
          el('option', { value: 'change', text: 'change', selected: t.effect === 'change' }),
          el('option', { value: 'read', text: 'read', selected: t.effect === 'read' }),
        ]);
        selects.push({ name: t.name, select: mark, was: t.effect });
      } else {
        mark = badge('cannot be used', 'bad');
      }
      return el('tr', null, [
        td(el('div', null, [
          el('strong', { text: t.name }),
          t.description ? el('div', { className: 'muted small cell-text', text: t.description }) : null,
          t.inputSchema ? el('details', null, [el('summary', { text: 'Input shape' }), el('pre', { className: 'log', text: JSON.stringify(t.inputSchema, null, 2) })]) : null,
        ])),
        td(t.action ? el('code', { text: t.action }) : el('span', { className: 'muted', text: 'none' })),
        td(t.readOnlyHint ? el('span', { className: 'small', text: 'The server says it only reads.' }) : el('span', { className: 'muted small', text: 'no hint' })),
        td(mark),
      ]);
    });
    const result = el('div');
    const save = el('button', { type: 'button', text: 'Save the marks', on: { click: async function () {
      const marks = {};
      selects.forEach(function (x) { if (x.select.value !== x.was) marks[x.name] = x.select.value; });
      if (Object.keys(marks).length === 0) {
        MA.replace(result, el('p', { className: 'muted', attrs: { role: 'status' }, text: 'Nothing changed.' }));
        return;
      }
      save.disabled = true;
      const r = await MA.api('POST', '/api/settings/mcp/' + s.name + '/marks', { marks: marks });
      save.disabled = false;
      if (!r.ok) {
        MA.replace(result, errorNode(r));
        return;
      }
      say('ok', 'Saved: ' + r.data.changes.join(', ') + '. It applies to the next call.');
      redraw('tools');
    } } });
    MA.replace(body, shell.card('mcp-tools', 'Tools', [
      el('p', { className: 'help', text: 'The tools from the last read. A mission can call only these. A call of a tool that is marked change asks for your approval. A call of a tool that is marked read runs at once. The hint of the server is shown, but the agent never applies it by itself. A gate of a mission, such as gate:allow, works as for any action.' }),
      el('p', { className: 'help', text: WARN_TEXT }),
      ui.listTable([{ text: 'Tool' }, { text: 'Action' }, { text: 'Hint of the server' }, { text: 'Mark' }], rows),
      result,
      selects.length > 0 ? el('div', { className: 'actions' }, save) : null,
    ]));
  }

  function drawCredentials(body, s, redraw) {
    const rows = s.credentials.map(function (c, i) {
      const input = el('input', { id: 'mcp-cred-' + i, type: 'password', autocomplete: 'new-password', spellcheck: false, placeholder: c.present ? 'Type a new value to replace it' : 'Paste the value' });
      const result = el('div');
      const set = el('button', { type: 'button', text: c.present ? 'Replace the value' : 'Save the value', on: { click: async function () {
        let value = input.value;
        input.value = '';
        if (value.trim() === '') {
          MA.replace(result, el('p', { className: 'error', text: 'The value is empty. Nothing was stored.' }));
          return;
        }
        // The same route as every credential: the value goes to the Keychain and is never shown again.
        const r = await MA.api('POST', '/api/setup/secret', { id: c.id, value: value });
        value = '';
        if (!r.ok) {
          MA.replace(result, errorNode(r));
          return;
        }
        say('ok', 'The value of ' + c.name + ' is stored in the Keychain.' + (s.toolsReadAt ? '' : ' Read the tools now.'));
        redraw('credentials');
      } } });
      const del = c.present ? el('button', { type: 'button', className: 'secondary', text: 'Delete the value', on: { click: async function () {
        if (!window.confirm('Delete the value of ' + c.name + ' from the Keychain? A mission that lists ' + s.id + ' then does not start.')) return;
        const r = await MA.api('POST', '/api/setup/secret/delete', { id: c.id });
        if (!r.ok) {
          MA.replace(result, errorNode(r));
          return;
        }
        say('ok', 'The value of ' + c.name + ' is deleted.');
        redraw('credentials');
      } } }) : null;
      return el('div', { className: 'field' }, [
        el('label', { htmlFor: input.id }, [el('strong', { text: c.name }), ' ', c.present ? badge('value present', 'ok') : badge('no value', 'bad')]),
        el('p', { className: 'help meta' }, el('code', { text: c.id })),
        input,
        el('div', { className: 'actions' }, [el('div', { className: 'actions-quiet' }, del ? [del] : []), set]),
        result,
      ]);
    });
    MA.replace(body, shell.card('mcp-credentials', 'Credentials', [
      el('p', { className: 'help', text: 'The value of each ' + (s.transport === 'command' ? 'variable' : 'header') + ' is a credential in the macOS Keychain. The page never shows a value, and no file holds one. A run that uses the server gets these values when it starts. A missing value stops the run.' }),
      rows,
    ]));
  }

  function drawMissions(body, s, missions, redraw) {
    const boxes = missions.map(function (m, i) {
      return { m: m, box: el('input', { id: 'mcp-mission-' + i, type: 'checkbox', checked: m.lists, disabled: !m.editable }) };
    });
    const result = el('div');
    const save = el('button', { type: 'button', text: 'Save', on: { click: async function () {
      save.disabled = true;
      const ids = boxes.filter(function (b) { return b.box.checked; }).map(function (b) { return b.m.id; });
      // The same route as the Tools section.
      const r = await MA.api('POST', '/api/settings/tools/mcp_' + s.name + '/missions', { missions: ids });
      save.disabled = false;
      if (!r.ok) {
        MA.replace(result, errorNode(r));
        return;
      }
      say('ok', r.data.changes.length === 0 ? 'Nothing changed.' : 'Saved: ' + r.data.changes.join(', ') + '. A change applies from the next run of each mission.');
      redraw('missions');
    } } });
    MA.replace(body, shell.card('mcp-missions', 'Missions', [
      el('p', { className: 'help', text: 'The missions that may use the tools of the server. The page changes their manifests with the same checks as the mission form.' }),
      boxes.map(function (b) {
        return el('p', { className: 'check-box' }, [el('label', { htmlFor: b.box.id }, [b.box, ' ' + b.m.name + (b.m.why ? ': ' + b.m.why : '')])]);
      }),
      result,
      el('div', { className: 'actions' }, save),
    ]));
  }

  function drawEdit(body, s, redraw) {
    const fields = serverFields('mcp-edit-', s.transport, s);
    const typed = el('input', { id: 'mcp-edit-confirm', type: 'text', autocomplete: 'off', spellcheck: false });
    const result = el('div');
    const save = el('button', { type: 'button', text: 'Save the change', on: { click: async function () {
      save.disabled = true;
      MA.replace(result, el('p', { className: 'muted', attrs: { role: 'status' }, text: 'Saving. When no credential is missing, the agent reads the tools again.' }));
      const b = fields.read();
      if (s.transport === 'command') b.confirm = typed.value.trim();
      const r = await MA.api('POST', '/api/settings/mcp/' + s.name + '/edit', b);
      save.disabled = false;
      if (!r.ok) {
        MA.replace(result, errorNode(r));
        return;
      }
      const d = r.data;
      say(d.read && !d.read.ok ? 'bad' : 'ok', 'The change is saved.' + (d.marksReset ? ' The command or the address changed, so every mark went back to change.' : '') +
        (d.missing.length > 0 ? ' Enter the values of the new credentials, then read the tools.' : d.read && !d.read.ok ? ' The tools could not be read: ' + d.read.error : ''));
      redraw(d.missing.length > 0 ? 'credentials' : 'tools');
    } } });
    MA.replace(body, shell.card('mcp-edit', 'Edit', [
      warnings(),
      el('p', { className: 'help', text: 'The name and the kind of a connection stay. To change them, connect a new server and remove this one. When the ' + (s.transport === 'command' ? 'command or its arguments change' : 'address changes') + ', every mark goes back to change, because it may be another server.' }),
      fields.nodes,
      s.transport === 'command' ? el('div', { className: 'field' }, [el('label', { htmlFor: 'mcp-edit-confirm', text: 'Type the name of the connection, ' + s.name + ', to confirm that you trust this program' }), typed]) : null,
      result,
      el('div', { className: 'actions' }, save),
    ]));
  }

  function drawDelete(body, s) {
    MA.replace(body, shell.card('mcp-delete', 'Delete', [
      el('p', { text: 'Deleting the server deletes its file in mcp-servers/. The values of its credentials stay in the Keychain until you delete them. To keep it without using it, disable it instead.' }),
      s.missions.length > 0 ? el('p', { text: 'These missions list the server: ' + s.missions.map(function (m) { return m.name; }).join(', ') + '.' }) : null,
      el('button', { type: 'button', className: 'danger', text: 'Delete the server', on: { click: function () {
        openDelete(s, function () { shell.go('/settings/integrations'); });
      } } }),
    ]));
  }

  window.MAS.mcp = {
    /** The card in Integrations. */
    card: function (node, s) {
      shell = s;
      drawCard(node);
    },
    /** A page under /settings/integrations/mcp. rest is empty for the form, or holds the name and the part. */
    mount: function (node, rest, s) {
      shell = s;
      if (rest.length === 0 || rest[0] === '') drawConnect(node, 'command');
      else drawServer(node, rest[0], rest[1] || 'tools');
    },
    /** The message that the next drawing shows, such as after a change in another part of the page. */
    say: say,
    messageNode: messageNode,
    /** The dot and the menu of a server, for the list in Tools. */
    serverDot: serverDot,
    serverMenu: function (x, s, after, gone) {
      shell = s;
      return serverMenu(x, after, gone);
    },
  };
})();
`;
