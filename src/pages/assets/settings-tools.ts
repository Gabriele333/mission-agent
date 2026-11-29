/**
 * The browser code of the Tools section of the Settings page (§5.4). It lists every tool of the
 * agent, adds an own tool from a folder or a shared file, assigns a tool to missions, sets its
 * credentials, and archives, restores, shares, transfers and removes an own tool. It restarts the
 * service when the user asks. Every change is a POST to the harness. No model takes part.
 * Every text from the harness is set with `textContent` through `MA.el`.
 * The text below is JavaScript, not TypeScript, and has no backtick.
 */
export const SETTINGS_TOOLS_JS = `'use strict';
(function () {
  const el = MA.el;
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

  function table(headers, rows) {
    const head = el('tr', null, headers.map(function (h) { return el('th', { className: h.num ? 'num' : '', text: h.text }); }));
    return el('div', { className: 'table-wrap' }, el('table', null, [el('thead', null, head), el('tbody', null, rows)]));
  }

  function td(content, className) {
    return el('td', { className: className || '' }, typeof content === 'string' || typeof content === 'number' ? String(content) : content);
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
    function rowsOf(list) {
      return list.map(function (t) {
        return el('tr', { className: t.state === 'archived' ? 'archived' : '' }, [
          td(el('div', null, [shell.link('/settings/tools/' + t.name, t.id, 'strong-link'), t.description ? el('div', { className: 'muted small', text: t.description }) : null])),
          td(el('div', null, [stateBadge(t.state), t.reason ? el('div', { className: 'cell-text small', text: t.reason }) : null])),
          td(operationsNode(t.operations)),
          td(credentialsNode(t.credentials)),
          td(missionsNode(t.missions)),
        ]);
      });
    }
    const headers = [{ text: 'Tool' }, { text: 'State' }, { text: 'Operations' }, { text: 'Credentials' }, { text: 'Missions' }];
    const out = [messageNode()];
    out.push(el('section', { className: 'card' }, [
      el('div', { className: 'card-head' }, [
        el('h2', { text: 'Own tools' }),
        shell.link('/settings/tools/new', 'Add a tool', 'button'),
      ]),
      el('p', { className: 'help', text: 'Tools that you added. Each one is a folder in tools/ of the root folder. ' + CODE_WARNING }),
      own.length === 0 ? el('p', { className: 'muted', text: 'No own tool yet. docs/tools.md says how to write one.' }) : table(headers, rowsOf(own)),
    ]));
    const mcp = d.tools.filter(function (t) { return t.kind === 'mcp'; });
    const MCP_STATES = { ready: ['ready', 'ok'], error: ['error', 'bad'], not_read: ['tools not read', 'warn'], disabled: ['disabled', ''], broken: ['broken', 'bad'] };
    out.push(el('section', { className: 'card', id: 'tools-mcp' }, [
      el('div', { className: 'card-head' }, [
        el('h2', { text: 'MCP servers' }),
        shell.link('/settings/integrations/mcp', 'Connect a server', 'button'),
      ]),
      el('p', { className: 'help', text: 'Servers that you connected in Integrations. Each server is one tool. Its page in Integrations holds its tools, their marks, its credentials and its missions.' }),
      mcp.length === 0 ? el('p', { className: 'muted', text: 'No server is connected.' }) : table(headers, mcp.map(function (t) {
        const st = MCP_STATES[t.state] || [t.state, ''];
        return el('tr', null, [
          td(el('div', null, [
            shell.link('/settings/integrations/mcp/' + t.name, t.id, 'strong-link'),
            el('div', { className: 'muted small', text: t.transport === 'command' ? 'MCP server, by command' : t.transport === 'address' ? 'MCP server, by address' : 'MCP server' }),
          ])),
          td(el('div', null, [badge(st[0], st[1]), t.reason ? el('div', { className: 'cell-text small', text: t.reason }) : null])),
          td(operationsNode(t.operations)),
          td(credentialsNode(t.credentials)),
          td(missionsNode(t.missions)),
        ]);
      })),
    ]));
    out.push(restartCard(d.restart, waiting));
    out.push(el('section', { className: 'card' }, [
      el('h2', { text: 'Tools that come with the agent' }),
      el('p', { className: 'help', text: 'Part of the program. You can give them to missions, but not remove, archive, share or transfer them. A change marked change asks you first, unless a gate of the mission says otherwise.' }),
      table(headers, rowsOf(builtin)),
    ]));
    MA.replace(node, out);
    message = null;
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
      const r = await MA.api('POST', '/api/settings/tools/import/preview', f, { sendAsIs: true });
      if (!r.ok) {
        MA.replace(fileResult, errorNode(r));
        return;
      }
      MA.replace(fileResult, previewNode(r.data.preview, 'Type the id of the tool', function (id) {
        return MA.api('POST', '/api/settings/tools/import?id=' + encodeURIComponent(id), f, { sendAsIs: true });
      }));
    });
    out.push(el('section', { className: 'card', id: 'add-tool-file' }, [
      el('h2', { text: 'From a shared file' }),
      el('p', { className: 'help', text: 'A file that another agent wrote with Share or Transfer in Tools. Its name ends in .tool.json.' }),
      el('div', { className: 'field' }, [el('label', { htmlFor: 'tool-file', text: 'Shared file' }), input]),
      fileResult,
    ]));
    MA.replace(node, out);
  }

  // ------------------------------------------------------------ one tool

  const TABS = [['missions', 'Missions'], ['credentials', 'Credentials'], ['share', 'Share and transfer'], ['archive', 'Archive'], ['remove', 'Remove']];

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
    const current = tabs.some(function (x) { return x[0] === tab; }) ? tab : (tabs[0] ? tabs[0][0] : null);
    const body = el('div');
    const redraw = function () { drawTool(node, name, current); };
    const out = [
      el('p', null, shell.link('/settings/tools', 'Back to the tools', 'quiet-link')),
      messageNode(),
      shell.card('tool-facts', t.id, [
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
    if (current === 'remove') drawRemove(body, d);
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
    async function download(transfer) {
      MA.replace(result, el('p', { className: 'muted', attrs: { role: 'status' }, text: 'Writing the shared file.' }));
      const r = await MA.api('POST', '/api/settings/tools/' + t.name + '/share', { transfer: !!transfer }, { file: true });
      if (!r.ok) {
        MA.replace(result, errorNode(r));
        return false;
      }
      let fileName = t.name + '.tool.json';
      try {
        fileName = decodeURIComponent(r.headers.get('X-Tool-File-Name') || '') || fileName;
      } catch (err) {
        fileName = t.name + '.tool.json';
      }
      MA.download(fileName, r.file, 'application/json');
      MA.replace(result, el('p', { className: 'good', attrs: { role: 'status' }, text: 'The browser saves ' + fileName + ', ' + MA.bytes(r.file.size) + ', with ' + (r.headers.get('X-Tool-Files') || '?') + ' file(s).' }));
      return true;
    }
    const saved = el('input', { id: 'tool-transfer-saved', type: 'checkbox' });
    const typed = el('input', { id: 'tool-transfer-id', type: 'text', autocomplete: 'off', spellcheck: false });
    const also = el('input', { id: 'tool-transfer-also', type: 'checkbox' });
    const transferBox = el('div');
    const step2 = el('div', { className: 'transfer-step' }, [
      el('p', { className: 'check-box' }, [el('label', { htmlFor: 'tool-transfer-saved' }, [saved, ' The shared file is saved where I can find it'])]),
      t.missions.length > 0 ? el('p', { className: 'check-box' }, [el('label', { htmlFor: 'tool-transfer-also' }, [also, ' Also remove it from these missions: ' + t.missions.map(function (m) { return m.name; }).join(', ')])]) : null,
      el('div', { className: 'field' }, [el('label', { htmlFor: 'tool-transfer-id', text: 'Type the id of the tool, ' + t.id + ', to remove it here' }), typed]),
      el('button', { type: 'button', className: 'danger', text: 'Remove the tool here', on: { click: async function () {
        const r = await MA.api('POST', '/api/settings/tools/' + t.name + '/transfer', { saved: !!saved.checked, id: typed.value.trim(), alsoFromMissions: !!also.checked });
        if (!r.ok) {
          MA.replace(transferBox, errorNode(r));
          return;
        }
        say('ok', 'The tool ' + t.id + ' is transferred and removed here. It stays loaded until the agent restarts.');
        shell.go('/settings/tools');
      } } }),
      transferBox,
    ]);
    const step2Holder = el('div');
    let shown = false;
    MA.replace(body, [
      shell.card('tool-share', 'Share', [
        el('p', { className: 'help', text: 'One file with the folder of the tool, which another agent can add in Tools. It never holds a credential value. ' + CODE_WARNING }),
        el('button', { type: 'button', text: 'Download the shared file', on: { click: function () { download(false); } } }),
        result,
      ]),
      shell.card('tool-transfer', 'Transfer', [
        el('p', { className: 'help', text: 'Moves the tool to another agent in two steps. First download the shared file. Then confirm that it is saved, and the tool is removed here.' }),
        el('button', { type: 'button', className: 'secondary', text: 'Step 1: download the file for the transfer', on: { click: async function () {
          if (await download(true) && !shown) {
            shown = true;
            MA.replace(step2Holder, step2);
          }
        } } }),
        step2Holder,
      ]),
    ]);
  }

  function drawArchive(body, d, redraw) {
    const t = d.tool;
    const result = el('div');
    if (t.state === 'archived' || (t.reason && t.reason.indexOf('archived') !== -1)) {
      const restore = el('button', { type: 'button', text: 'Restore the tool', on: { click: async function () {
        const r = await MA.api('POST', '/api/settings/tools/' + t.name + '/restore', {});
        if (!r.ok) {
          MA.replace(result, errorNode(r));
          return;
        }
        say('ok', 'The tool ' + t.id + ' is back in tools/. It loads at the next start of the agent.');
        redraw();
      } } });
      MA.replace(body, shell.card('tool-archive', 'Restore', [
        el('p', { className: 'help', text: 'Restore moves the folder back to tools/. The tool loads at the next start of the agent.' }),
        result,
        el('div', { className: 'actions' }, restore),
      ]));
      return;
    }
    const archive = el('button', { type: 'button', className: 'secondary', text: 'Archive the tool', on: { click: async function () {
      const names = t.missions.map(function (m) { return m.name; });
      const text = names.length > 0
        ? 'Archive ' + t.id + '? After the next restart these missions do not load until you restore it: ' + names.join(', ') + '.'
        : 'Archive ' + t.id + '? No mission lists it.';
      if (!window.confirm(text)) return;
      const r = await MA.api('POST', '/api/settings/tools/' + t.name + '/archive', { confirm: true });
      if (!r.ok) {
        MA.replace(result, errorNode(r));
        return;
      }
      say('ok', 'The tool ' + t.id + ' is archived. The change waits for a restart of the agent.');
      redraw();
    } } });
    MA.replace(body, shell.card('tool-archive', 'Archive', [
      el('p', { className: 'help', text: 'Archive moves the folder to archive/tools/, which the agent does not load. It keeps the files, so you can restore the tool later.' }),
      t.missions.length > 0
        ? el('div', { className: 'banner warn', attrs: { role: 'status' } }, 'After the next restart, these missions do not load until the tool is restored: ' + t.missions.map(function (m) { return m.name; }).join(', ') + '.')
        : el('p', { className: 'muted', text: 'No mission lists the tool.' }),
      result,
      el('div', { className: 'actions' }, archive),
    ]));
  }

  function drawRemove(body, d) {
    const t = d.tool;
    const typed = el('input', { id: 'tool-remove-id', type: 'text', autocomplete: 'off', spellcheck: false });
    const also = el('input', { id: 'tool-remove-also', type: 'checkbox' });
    const result = el('div');
    MA.replace(body, shell.card('tool-remove', 'Remove', [
      el('p', { text: 'Removing the tool deletes its folder. The values of its credentials stay in the Keychain until you delete them.' }),
      t.missions.length > 0
        ? el('div', null, [
          el('p', { text: 'These missions list the tool: ' + t.missions.map(function (m) { return m.name; }).join(', ') + '. The removal is refused while they list it.' }),
          el('p', { className: 'check-box' }, [el('label', { htmlFor: 'tool-remove-also' }, [also, ' Also remove it from these missions'])]),
        ])
        : null,
      el('p', { className: 'help', text: 'To keep the files without loading the tool, archive it instead.' }),
      el('div', { className: 'field' }, [el('label', { htmlFor: 'tool-remove-id', text: 'Type the id of the tool, ' + t.id + ', to remove it' }), typed]),
      result,
      el('button', { type: 'button', className: 'danger', text: 'Remove the tool', on: { click: async function () {
        const r = await MA.api('POST', '/api/settings/tools/' + t.name + '/remove', { id: typed.value.trim(), alsoFromMissions: !!also.checked });
        if (!r.ok) {
          MA.replace(result, errorNode(r));
          return;
        }
        say('ok', 'The tool ' + t.id + ' is removed.' + (r.data.unlisted.length > 0 ? ' It was removed from ' + r.data.unlisted.join(', ') + ' first.' : '') + ' It stays loaded until the agent restarts.');
        shell.go('/settings/tools');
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
