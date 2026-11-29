/**
 * The browser code of the Missions section of the Settings page (§5.2). It lists the missions,
 * adds one from a form, the mission library or a shared file, edits one by form or as text, and
 * freezes, archives, restores, shares, transfers and removes one. Every change is a POST to the
 * harness, which checks it with the registry of the mission admin. No model takes part.
 * Every text from the harness is set with `textContent` through `MA.el`.
 * The text below is JavaScript, not TypeScript, and has no backtick.
 */
export const SETTINGS_MISSIONS_JS = `'use strict';
(function () {
  const el = MA.el;
  let shell = null;
  let showArchived = false;
  // A message shown at the top of the section after an action. It stays until the next action.
  let message = null;

  function say(kind, text) {
    message = { kind: kind, text: text };
  }

  function messageNode() {
    if (!message) return null;
    const m = message;
    return el('div', { className: 'banner ' + m.kind, attrs: { role: m.kind === 'bad' ? 'alert' : 'status' } }, [
      el('span', { text: m.text }),
      m.list && m.list.length > 0 ? el('ul', null, m.list.map(function (t) { return el('li', { text: t }); })) : null,
    ]);
  }

  function failText(r) {
    const base = MA.errorText(r);
    const problems = r.data && Array.isArray(r.data.problems) ? r.data.problems : [];
    return { text: base, list: problems };
  }

  function sayFailure(r) {
    const f = failText(r);
    message = { kind: 'bad', text: f.text, list: f.list };
  }

  function badge(text, kind) {
    return el('span', { className: 'badge ' + (kind || ''), text: text });
  }

  function statusBadge(status) {
    return badge(status, status === 'active' ? 'ok' : 'warn');
  }

  function outcomeBadge(status) {
    if (status === 'success') return badge('success', 'ok');
    if (status === 'failed') return badge('failed', 'bad');
    return badge(status, 'warn');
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

  /** Sends a change. When the harness says that it adds a gate:allow, the page asks first, then sends it again. */
  async function sendChange(path, body) {
    let r = await MA.api('POST', path, body);
    if (!r.ok && r.status === 409 && r.data && r.data.needsConfirm) {
      const list = r.data.allows.join(', ');
      if (!window.confirm('This change adds gate:allow for ' + list + '. Those actions then run with no approval. Save anyway?')) {
        return { ok: false, cancelled: true };
      }
      body.confirmAllow = true;
      r = await MA.api('POST', path, body);
      if (r.ok) r.addedAllow = list;
    }
    return r;
  }

  // ------------------------------------------------------------ the list

  async function drawList(node) {
    loading(node);
    const r = await MA.api('GET', '/api/settings/missions');
    if (!r.ok) {
      MA.replace(node, el('p', { className: 'error', text: MA.errorText(r) }));
      return;
    }
    const d = r.data;
    const shown = d.missions.filter(function (m) { return showArchived || m.status !== 'archived'; });
    const archived = d.missions.length - d.missions.filter(function (m) { return m.status !== 'archived'; }).length;
    const box = el('input', { id: 'show-archived', type: 'checkbox', checked: showArchived, on: { change: function () { showArchived = !!box.checked; drawList(node); } } });
    const rows = shown.map(function (m) {
      const last = m.lastRun
        ? el('div', null, [MA.time(m.lastRun.startedAt) + ' ', outcomeBadge(m.lastRun.status)])
        : el('span', { className: 'muted', text: 'none yet' });
      return el('tr', { className: m.status === 'archived' ? 'archived' : '' }, [
        td(el('div', null, [shell.link('/settings/missions/' + m.id, m.displayName, 'strong-link'), m.system ? ' ' : null, m.system ? badge('system', '') : null])),
        td(el('div', { className: 'cell-text', text: m.description })),
        td(el('div', null, [statusBadge(m.status), m.running ? ' ' : null, m.running ? badge('run in progress', '') : null])),
        td(String(m.version), 'num'),
        td(last),
        td(m.nextTimerRun ? MA.time(m.nextTimerRun) : (m.timers.length > 0 ? 'none while ' + m.status : 'no timer')),
        td(MA.usd(m.costThisMonth), 'num'),
      ]);
    });
    const out = [messageNode()];
    out.push(el('section', { className: 'card' }, [
      el('div', { className: 'card-head' }, [
        el('h2', { text: 'All missions' }),
        shell.link('/settings/missions/new', 'Add a mission', 'button'),
      ]),
      el('p', { className: 'check-box' }, [el('label', { htmlFor: 'show-archived' }, [box, ' Show archived missions' + (archived > 0 ? ' (' + archived + ')' : '')])]),
      rows.length === 0 ? el('p', { className: 'muted', text: 'No mission to show.' })
        : el('div', { className: 'mission-list' }, table([{ text: 'Name' }, { text: 'Description' }, { text: 'Status' }, { text: 'Version', num: true }, { text: 'Last run' }, { text: 'Next timer run' }, { text: 'Cost this month', num: true }], rows)),
    ]));
    if (d.errors.length > 0) {
      out.push(el('section', { className: 'card' }, [
        el('h2', { text: 'Manifests that are not loaded' }),
        el('ul', null, d.errors.map(function (e) { return el('li', null, [el('code', { text: e.source }), ': ', e.message]); })),
      ]));
    }
    MA.replace(node, out);
    message = null;
  }

  // ------------------------------------------------------------ the form of a manifest

  /**
   * The fields of a manifest: name, description, instructions, the chat and the timers, the tools,
   * the gates, the model and the effort. Returns the node and read(), which gives the manifest to send.
   */
  function manifestForm(m, catalog, missionId) {
    const prefix = 'm-';
    const name = el('input', { id: prefix + 'name', type: 'text', value: m ? m.name : '', autocomplete: 'off', spellcheck: false });
    const description = el('input', { id: prefix + 'description', type: 'text', value: m ? m.description : '', autocomplete: 'off' });
    const instructions = el('textarea', { id: prefix + 'instructions', rows: 10, value: m ? m.context.instructions : '' });
    const triggers = m ? m.triggers : [{ use: 'trigger:chat' }];
    const chat = el('input', { id: prefix + 'chat', type: 'checkbox', checked: triggers.some(function (t) { return t.use === 'trigger:chat'; }) });
    const others = triggers.filter(function (t) { return t.use !== 'trigger:chat' && t.use !== 'trigger:cron'; });

    const timerList = el('div', { className: 'rows' });
    function timerRow(at) {
      const input = el('input', { type: 'text', value: at || '', placeholder: '0 7 * * *', autocomplete: 'off', spellcheck: false, attrs: { 'aria-label': 'Cron text of the timer' } });
      const row = el('div', { className: 'row input-row timer-row' }, [input, el('button', { type: 'button', className: 'quiet', text: 'Remove', on: { click: function () { timerList.removeChild(row); } } })]);
      row.read = function () { return input.value.trim(); };
      return row;
    }
    triggers.filter(function (t) { return t.use === 'trigger:cron'; }).forEach(function (t) { timerList.appendChild(timerRow(String(t.at || ''))); });

    const toolBoxes = [];
    const toolList = el('div', { className: 'tool-list' });
    catalog.tools.forEach(function (t) {
      if (t.reservedFor && (!missionId || t.reservedFor.indexOf(missionId) === -1)) return;
      const id = prefix + 'tool-' + t.id.replace(/[^a-z0-9]+/g, '-');
      const box = el('input', { id: id, type: 'checkbox', checked: !!(m && m.tools.indexOf(t.id) !== -1) });
      toolBoxes.push({ id: t.id, box: box });
      const acts = t.actions.map(function (a) { return a.action + (a.effect === 'change' ? ' (changes something)' : ''); }).join(', ');
      toolList.appendChild(el('p', { className: 'check-box' }, [el('label', { htmlFor: id }, [box, ' ', el('code', { text: t.id })]), acts ? el('span', { className: 'muted small', text: ' ' + acts }) : null]));
    });
    if (toolBoxes.length === 0) toolList.appendChild(el('p', { className: 'muted', text: 'The harness has no tool to choose.' }));

    const gateList = el('div', { className: 'rows' });
    function gateRow(g) {
      const kind = el('select', { attrs: { 'aria-label': 'Kind of gate' } });
      [['gate:require_approval', 'Ask me first'], ['gate:deny', 'Never'], ['gate:allow', 'Allow with no approval']].forEach(function (k) {
        const opt = el('option', { value: k[0], text: k[1] });
        if (g && g.use === k[0]) opt.selected = true;
        kind.appendChild(opt);
      });
      const action = el('select', { attrs: { 'aria-label': 'Action of the gate' } });
      const actions = catalog.actions.slice();
      if (g && actions.indexOf(g.for) === -1) actions.push(g.for);
      actions.forEach(function (a) {
        const opt = el('option', { value: a, text: a });
        if (g && g.for === a) opt.selected = true;
        action.appendChild(opt);
      });
      const noteInput = el('input', { type: 'text', value: g && g.note ? g.note : '', placeholder: 'The sentence shown in the approval request', attrs: { 'aria-label': 'Note of the gate' } });
      const warn = el('p', { className: 'error small', attrs: { role: 'status' } });
      function showWarn() {
        warn.textContent = kind.value === 'gate:allow' ? 'This action will run with no approval.' : '';
      }
      kind.addEventListener('change', showWarn);
      showWarn();
      const row = el('div', { className: 'gate-row' }, [
        el('div', { className: 'row' }, [kind, action, el('button', { type: 'button', className: 'quiet', text: 'Remove', on: { click: function () { gateList.removeChild(row); } } })]),
        noteInput,
        warn,
      ]);
      row.read = function () {
        const out = { use: kind.value, for: action.value };
        if (noteInput.value.trim() !== '') out.note = noteInput.value.trim();
        return out;
      };
      return row;
    }
    (m ? m.gates : []).forEach(function (g) { gateList.appendChild(gateRow(g)); });

    const model = el('input', { id: prefix + 'model', type: 'text', value: m && m.model ? m.model : '', autocomplete: 'off', spellcheck: false, placeholder: catalog.defaults.model ? 'default: ' + catalog.defaults.model : 'default' });
    const effort = el('select', { id: prefix + 'effort' });
    effort.appendChild(el('option', { value: '', text: 'The default' + (catalog.defaults.effort ? ' (' + catalog.defaults.effort + ')' : '') }));
    catalog.efforts.forEach(function (e) {
      const opt = el('option', { value: e, text: e });
      if (m && m.effort === e) opt.selected = true;
      effort.appendChild(opt);
    });

    function fieldOf(id, label, input, help) {
      return el('div', { className: 'field' }, [el('label', { htmlFor: id, text: label }), input, help ? el('p', { className: 'help', text: help }) : null]);
    }

    const node = el('div', { className: 'manifest-form' }, [
      fieldOf(prefix + 'name', 'Name', name, 'Lowercase words joined by hyphens, such as inbox-curator. It gives the chat command of the mission.'),
      fieldOf(prefix + 'description', 'Description', description, 'One line. The chat mission reads it to choose the mission for a message.'),
      fieldOf(prefix + 'instructions', 'Instructions', instructions, 'What the mission is, what it is for, and what a good result is. Not the task of the day.'),
      el('h3', { text: 'Triggers' }),
      el('p', { className: 'check-box' }, [el('label', { htmlFor: prefix + 'chat' }, [chat, ' Takes chat messages'])]),
      el('p', { className: 'help', text: 'Timers use cron text in the local time zone, such as 0 7 * * * for 07:00 every day.' }),
      timerList,
      el('button', { type: 'button', className: 'secondary', text: 'Add a timer', on: { click: function () { timerList.appendChild(timerRow('')); } } }),
      others.length > 0 ? el('p', { className: 'help', text: 'Other triggers are kept as they are: ' + others.map(function (t) { return t.use; }).join(', ') + '. Change them with Edit as text.' }) : null,
      el('h3', { text: 'Tools' }),
      toolList,
      el('h3', { text: 'Gates' }),
      el('p', { className: 'help', text: 'An action that changes something outside the agent asks you first, unless a gate says otherwise.' }),
      gateList,
      el('button', { type: 'button', className: 'secondary', text: 'Add a gate', on: { click: function () { gateList.appendChild(gateRow(null)); } } }),
      el('h3', { text: 'Model' }),
      el('div', { className: 'grid' }, [fieldOf(prefix + 'model', 'Model', model, 'Empty: the default model.'), fieldOf(prefix + 'effort', 'Effort', effort)]),
    ]);

    function read() {
      const trig = others.slice();
      if (chat.checked) trig.unshift({ use: 'trigger:chat' });
      Array.prototype.slice.call(timerList.children).forEach(function (row) {
        const at = row.read();
        if (at !== '') trig.push({ use: 'trigger:cron', at: at });
      });
      return {
        name: name.value.trim(),
        description: description.value.trim(),
        instructions: instructions.value,
        triggers: trig,
        tools: toolBoxes.filter(function (t) { return t.box.checked; }).map(function (t) { return t.id; }),
        gates: Array.prototype.slice.call(gateList.children).map(function (row) { return row.read(); }),
        signals: m ? m.signals : [],
        model: model.value.trim() === '' ? null : model.value.trim(),
        effort: effort.value === '' ? null : effort.value,
      };
    }
    return { node: node, read: read };
  }

  // ------------------------------------------------------------ add a mission

  async function drawAdd(node) {
    loading(node);
    const r = await MA.api('GET', '/api/settings/missions');
    if (!r.ok) {
      MA.replace(node, el('p', { className: 'error', text: MA.errorText(r) }));
      return;
    }
    const d = r.data;
    const form = manifestForm(null, d.catalog, null);
    const create = el('button', { type: 'button', text: 'Create the mission', on: { click: async function () {
      create.disabled = true;
      const res = await sendChange('/api/settings/missions', { manifest: form.read() });
      create.disabled = false;
      if (res.cancelled) return;
      if (!res.ok) {
        sayFailure(res);
        drawAddMessage();
        return;
      }
      say('ok', 'The mission ' + res.data.mission.name + ' is created.' + (res.addedAllow ? ' It runs ' + res.addedAllow + ' with no approval.' : ''));
      shell.go('/settings/missions/' + res.data.mission.id);
    } } });

    const libRows = d.library.missions.map(function (m) {
      const add = el('button', { type: 'button', className: 'secondary', text: m.added ? 'Added' : 'Add', disabled: m.added, on: { click: async function () {
        add.disabled = true;
        const res = await MA.api('POST', '/api/settings/missions/library/add', { name: m.name });
        if (!res.ok) {
          add.disabled = false;
          sayFailure(res);
          drawAddMessage();
          return;
        }
        say('ok', 'The mission ' + res.data.mission.name + ' is added from the mission library.');
        shell.go('/settings/missions/' + res.data.mission.id);
      } } });
      return el('tr', null, [td(el('code', { text: m.name })), td(el('div', { className: 'cell-text', text: m.description })), td(add)]);
    });

    const messageBox = el('div');
    function drawAddMessage() {
      MA.replace(messageBox, messageNode());
    }
    drawAddMessage();

    MA.replace(node, [
      messageBox,
      el('p', null, shell.link('/settings/missions', 'Back to the missions', 'quiet-link')),
      el('section', { className: 'card', id: 'add-form' }, [el('h2', { text: 'From an empty form' }), form.node, el('div', { className: 'actions' }, create)]),
      el('section', { className: 'card', id: 'add-library' }, [
        el('h2', { text: 'From the mission library' }),
        el('p', { className: 'help', text: 'Missions that came with the program. You decide which of their actions run with no approval.' }),
        d.library.problem ? el('p', { className: 'error', text: d.library.problem }) : null,
        libRows.length === 0 ? el('p', { className: 'muted', text: 'The library has no mission.' }) : table([{ text: 'Name' }, { text: 'Description' }, { text: '' }], libRows),
      ]),
      importCard(d.limits),
    ]);
  }

  /** Add a mission from a shared file. The page shows what is in it before anything is written. */
  function importCard(limits) {
    const input = el('input', { id: 'import-file', type: 'file' });
    const result = el('div');
    let file = null;
    async function preview() {
      const f = input.files && input.files[0];
      if (!f) return;
      if (typeof f.size === 'number' && f.size > limits.fileBytes) {
        MA.replace(result, el('p', { className: 'error', attrs: { role: 'alert' }, text: 'The file has ' + MA.bytes(f.size) + '. A shared mission has at most ' + MA.bytes(limits.fileBytes) + '.' }));
        return;
      }
      file = f;
      MA.replace(result, el('p', { className: 'muted', text: 'Reading the file.' }));
      // The browser sends the file as it is: the page reads no copy of it.
      const r = await MA.api('POST', '/api/settings/missions/import/preview', f, { sendAsIs: true });
      if (!r.ok) {
        MA.replace(result, el('p', { className: 'error', attrs: { role: 'alert' }, text: MA.errorText(r) }));
        return;
      }
      showPreview(r.data.preview);
    }
    function showPreview(p) {
      const name = el('input', { id: 'import-name', type: 'text', value: p.name, autocomplete: 'off', spellcheck: false });
      const nameError = el('div');
      if (p.nameTaken) nameError.appendChild(el('p', { className: 'error', attrs: { role: 'alert' }, text: 'The name ' + p.name + ' is taken by a mission here. Choose another name.' }));
      const fresh = (p.tools || []).filter(function (t) { return !t.exists; });
      const toolInputs = fresh.map(function (t, i) {
        return { id: t.id, input: el('input', { id: 'import-tool-' + i, type: 'text', autocomplete: 'off', spellcheck: false }) };
      });
      const add = el('button', { type: 'button', text: 'Add this mission', on: { click: async function () {
        add.disabled = true;
        const confirmTools = toolInputs.map(function (t) { return t.input.value.trim(); }).join(',');
        const r = await MA.api('POST', '/api/settings/missions/import?name=' + encodeURIComponent(name.value.trim()) + '&confirmTools=' + encodeURIComponent(confirmTools), file, { sendAsIs: true });
        add.disabled = false;
        if (!r.ok) {
          MA.replace(nameError, el('p', { className: 'error', attrs: { role: 'alert' }, text: MA.errorText(r) }));
          return;
        }
        const parts = ['The mission ' + r.data.mission.name + ' is added from the shared file.'];
        if (r.data.newId) parts.push('Its id was taken here, so it got a new id.');
        if (r.data.removedAllows.length > 0) parts.push('gate:allow was removed for ' + r.data.removedAllows.join(', ') + '. Those actions ask you first.');
        if (r.data.toolsAdded && r.data.toolsAdded.length > 0) parts.push('The own tools ' + r.data.toolsAdded.join(', ') + ' are added. They load at the next start of the agent, and the mission waits for them. Restart the agent in Tools.');
        if (r.data.toolsKept && r.data.toolsKept.length > 0) parts.push('This agent has ' + r.data.toolsKept.join(', ') + ' already. Those tools are kept as they are here.');
        if (r.data.missingServers && r.data.missingServers.length > 0) parts.push('The mission loads once you connect these MCP servers in Integrations: ' + r.data.missingServers.map(function (x) { return x.name; }).join(', ') + '.');
        say('ok', parts.join(' '));
        shell.go('/settings/missions/' + r.data.mission.id);
      } } });
      const fileRows = p.files.map(function (f) { return el('tr', null, [td(el('code', { text: f.path })), td(MA.bytes(f.size), 'num')]); });
      MA.replace(result, [
        el('div', { className: 'banner warn' }, [
          el('strong', { text: 'Read it before you add it. ' }),
          'The memory and the skills in this file are text that the model will read on every run of the mission. Add a mission from someone else only when you trust what it says.',
        ]),
        el('p', null, ['The file holds the mission ', el('strong', { text: p.mission.name }), ', written by version ' + p.programVersion + (p.createdAt ? ' at ' + MA.time(p.createdAt) : '') + '. It holds the manifest and the skills' + (p.contains.memory ? ', the memory' : '') + (p.contains.data ? ', the data' : '') + '.']),
        p.removedAllows.length > 0
          ? el('div', { className: 'banner warn', attrs: { role: 'status' } }, 'gate:allow is removed for ' + p.removedAllows.join(', ') + '. Those actions will ask you first. You can allow them again after you add the mission.')
          : null,
        p.idTaken ? el('p', { className: 'help', text: 'This agent already has a mission with the id of the file, so the new mission gets a new id. Nothing is replaced.' }) : null,
        el('h3', { text: 'The manifest' }),
        el('pre', { className: 'log', text: p.manifestText }),
        (p.tools || []).length > 0 ? toolsPart(p.tools, toolInputs) : null,
        (p.missingServers || []).length > 0 ? serversPart(p.missingServers) : null,
        el('h3', { text: 'The files' }),
        table([{ text: 'Path' }, { text: 'Size', num: true }], fileRows),
        el('div', { className: 'field' }, [el('label', { htmlFor: 'import-name', text: 'Name of the new mission' }), name, nameError]),
        add,
      ]);
    }
    input.addEventListener('change', preview);
    return el('section', { className: 'card', id: 'add-file' }, [
      el('h2', { text: 'From a shared file' }),
      el('p', { className: 'help', text: 'A file that another agent wrote with Share or Transfer. Its name ends in .mission.json. It has at most ' + MA.bytes(limits.fileBytes) + ', and its files add up to at most ' + MA.bytes(limits.contentBytes) + '.' }),
      el('div', { className: 'field' }, [el('label', { htmlFor: 'import-file', text: 'Shared file' }), input]),
      result,
    ]);
  }

  /** The MCP servers that the shared mission lists and that are not connected here (§5.2). */
  function serversPart(servers) {
    return el('div', null, [
      el('h3', { text: 'MCP servers that are not connected here' }),
      el('div', { className: 'banner warn', attrs: { role: 'status' } }, [
        el('span', { text: 'A shared file never holds a connection to an MCP server. The mission is added, but it loads only once you connect each of these servers under the same name, in Integrations:' }),
        el('ul', null, servers.map(function (x) { return el('li', null, [el('strong', { text: x.name }), ' (', el('code', { text: x.id }), ')']); })),
      ]),
    ]);
  }

  /** The own tools of a shared mission: the warning about code, and a typed id for each new tool. */
  function toolsPart(tools, inputs) {
    return el('div', null, [
      el('h3', { text: 'The own tools' }),
      el('div', { className: 'banner bad', attrs: { role: 'alert' } }, [
        el('strong', { text: 'This file holds code. ' }),
        'An own tool runs inside the agent, with the same access as the agent: the files of every mission, the database and the credentials. Add it only when you trust who wrote it.',
      ]),
      el('ul', { className: 'facts' }, tools.map(function (t) {
        return el('li', null, [
          el('code', { text: t.id }),
          t.exists ? ': this agent has a tool with this id. It is kept, and the one in the file is not written.' : ': new here, ' + t.files.length + ' file(s). It loads at the next start of the agent.',
        ]);
      })),
      inputs.map(function (t) {
        return el('div', { className: 'field' }, [el('label', { htmlFor: t.input.id, text: 'Type the id of the tool, ' + t.id + ', to add its code' }), t.input]);
      }),
    ]);
  }

  // ------------------------------------------------------------ one mission

  const TABS = [['edit', 'Edit'], ['text', 'Edit as text'], ['share', 'Share and transfer'], ['remove', 'Remove']];

  async function drawMission(node, id, tab) {
    loading(node);
    const r = await MA.api('GET', '/api/settings/missions/' + encodeURIComponent(id));
    if (!r.ok) {
      MA.replace(node, [el('p', null, shell.link('/settings/missions', 'Back to the missions', 'quiet-link')), el('p', { className: 'error', text: MA.errorText(r) })]);
      return;
    }
    const d = r.data;
    const m = d.mission;
    const base = '/settings/missions/' + m.id;
    const tabs = TABS.filter(function (t) {
      if (t[0] === 'edit' || t[0] === 'text') return m.editable;
      return !m.system;
    });
    const current = tabs.some(function (t) { return t[0] === tab; }) ? tab : (tabs[0] ? tabs[0][0] : null);
    const body = el('div');
    const out = [
      el('p', null, shell.link('/settings/missions', 'Back to the missions', 'quiet-link')),
      messageNode(),
      manageCard(d, function () { drawMission(node, id, current); }),
    ];
    if (tabs.length > 0) {
      out.push(el('nav', { className: 'tabs', attrs: { 'aria-label': 'Parts of the mission' } }, tabs.map(function (t) {
        return shell.link(base + '/' + t[0], t[1], 'tab' + (t[0] === current ? ' current' : ''));
      })));
    } else {
      out.push(el('p', { className: 'muted', text: 'This system mission is part of the program. The page shows it, and changes nothing of it.' }));
    }
    out.push(body);
    MA.replace(node, out);
    message = null;
    if (current === 'edit') drawEdit(body, d);
    if (current === 'text') drawText(body, d);
    if (current === 'share') drawShare(body, d, node);
    if (current === 'remove') drawRemove(body, d);
  }

  function manageCard(d, redraw) {
    const m = d.mission;
    const buttons = [];
    async function act(path, body, done) {
      const r = await MA.api('POST', path, body || {});
      if (!r.ok) sayFailure(r);
      else say('ok', done(r.data));
      redraw();
    }
    const p = '/api/settings/missions/' + m.id;
    if (!m.system) {
      if (m.status === 'active') {
        buttons.push(el('button', { type: 'button', className: 'secondary', text: 'Freeze', on: { click: function () { act(p + '/status', { status: 'frozen' }, function () { return 'The mission is frozen. It does not run, and its folder is kept.'; }); } } }));
        buttons.push(el('button', { type: 'button', className: 'secondary', text: 'Archive', on: { click: function () {
          if (!window.confirm('Archive ' + m.displayName + '? It runs nothing, takes no chat message and has no command until you restore it. Its folder, memory, data and session stay.')) return;
          act(p + '/status', { status: 'archived' }, function () { return 'The mission is archived. Restore it to use it again.'; });
        } } }));
      } else if (m.status === 'frozen') {
        buttons.push(el('button', { type: 'button', text: 'Unfreeze', on: { click: function () { act(p + '/status', { status: 'active' }, function () { return 'The mission is active again.'; }); } } }));
        buttons.push(el('button', { type: 'button', className: 'secondary', text: 'Archive', on: { click: function () { act(p + '/status', { status: 'archived' }, function () { return 'The mission is archived. Restore it to use it again.'; }); } } }));
      } else {
        buttons.push(el('button', { type: 'button', text: 'Restore', on: { click: function () { act(p + '/status', { status: 'active' }, function () { return 'The mission is restored. It is active again.'; }); } } }));
      }
    }
    if (m.running) {
      buttons.push(el('button', { type: 'button', className: 'danger', text: 'Stop the run', on: { click: function () {
        act(p + '/stop', {}, function (data) { return data.stopped ? 'The run is stopped. It is not continued and not tried again.' : 'The mission had no run in progress.'; });
      } } }));
    }
    buttons.push(el('button', { type: 'button', className: 'secondary', text: 'Start a new session', on: { click: function () {
      if (!window.confirm('Start a new session for ' + m.displayName + '? Its next run starts a new conversation. Its memory and data stay.')) return;
      act(p + '/new-session', {}, function () { return 'The next run of the mission starts a new session.'; });
    } } }));
    const last = m.lastRun ? MA.time(m.lastRun.startedAt) + ', ' + m.lastRun.status : 'none yet';
    return el('section', { className: 'card', id: 'mission-manage' }, [
      el('div', { className: 'card-head' }, [
        el('h2', { text: m.displayName }),
        el('div', null, [statusBadge(m.status), m.system ? ' ' : null, m.system ? badge('system', '') : null, m.running ? ' ' : null, m.running ? badge('run in progress', '') : null]),
      ]),
      el('p', { className: 'cell-text', text: m.description }),
      el('ul', { className: 'facts small' }, [
        el('li', null, ['Id ', el('code', { text: m.id }), ', version ' + m.version + '.']),
        el('li', { text: 'Last run: ' + last + '.' }),
        el('li', { text: 'Next timer run: ' + (m.nextTimerRun ? MA.time(m.nextTimerRun) : (m.timers.length > 0 ? 'none while ' + m.status : 'no timer')) + '.' }),
        el('li', { text: 'Cost this month: ' + MA.usd(m.costThisMonth) + '.' }),
      ]),
      el('div', { className: 'row' }, buttons),
    ]);
  }

  function drawEdit(body, d) {
    const form = manifestForm(d.manifest, d.catalog, d.mission.id);
    const save = el('button', { type: 'button', text: 'Save', on: { click: async function () {
      save.disabled = true;
      const r = await sendChange('/api/settings/missions/' + d.mission.id + '/edit', { manifest: form.read() });
      save.disabled = false;
      if (r.cancelled) return;
      if (!r.ok) sayFailure(r);
      else if (r.data.unchanged) say('ok', 'The form has the same values as the manifest. Nothing changed.');
      else say('ok', 'Saved. The mission is now version ' + r.data.mission.version + '. It applies from the next run.' + (r.addedAllow ? ' ' + r.addedAllow + ' now runs with no approval.' : ''));
      shell.go('/settings/missions/' + d.mission.id + '/edit');
    } } });
    MA.replace(body, el('section', { className: 'card', id: 'mission-edit' }, [el('h2', { text: 'Edit' }), form.node, el('div', { className: 'actions' }, save)]));
  }

  function drawText(body, d) {
    const area = el('textarea', { id: 'manifest-text', rows: 24, spellcheck: false, value: d.text || '' });
    const errors = el('div');
    const save = el('button', { type: 'button', text: 'Check and save', on: { click: async function () {
      save.disabled = true;
      const r = await sendChange('/api/settings/missions/' + d.mission.id + '/text', { text: area.value });
      save.disabled = false;
      if (r.cancelled) return;
      if (!r.ok) {
        const f = failText(r);
        MA.replace(errors, el('div', { className: 'banner bad', attrs: { role: 'alert' } }, [el('span', { text: f.text }), f.list.length > 0 ? el('ul', null, f.list.map(function (t) { return el('li', { text: t }); })) : null]));
        return;
      }
      if (r.data.unchanged) say('ok', 'The text has the same values as the manifest. Nothing was saved.');
      else say('ok', 'Saved. The mission is now version ' + r.data.mission.version + '.' + (r.addedAllow ? ' ' + r.addedAllow + ' now runs with no approval.' : ''));
      shell.go('/settings/missions/' + d.mission.id + '/text');
    } } });
    MA.replace(body, el('section', { className: 'card', id: 'mission-text' }, [
      el('h2', { text: 'Edit as text' }),
      el('p', { className: 'help', text: 'The whole manifest as YAML. The registry checks it before it is saved, and sets the version. The id cannot change.' }),
      el('div', { className: 'field' }, [el('label', { htmlFor: 'manifest-text', text: 'manifest.yaml' }), area]),
      errors,
      el('div', { className: 'actions' }, save),
    ]));
  }

  function sizeOf(files, root) {
    let n = 0;
    let size = 0;
    files.forEach(function (f) {
      if (f.path.indexOf(root + '/') === 0) {
        n += 1;
        size += f.size;
      }
    });
    return n + ' file(s), ' + MA.bytes(size);
  }

  function drawShare(body, d, node) {
    const m = d.mission;
    const files = d.share.files;
    const memory = el('input', { id: 'share-memory', type: 'checkbox' });
    const data = el('input', { id: 'share-data', type: 'checkbox' });
    const own = d.ownTools || [];
    const tools = el('input', { id: 'share-tools', type: 'checkbox', disabled: own.length === 0 });
    const result = el('div');
    async function download(transfer) {
      MA.replace(result, el('p', { className: 'muted', attrs: { role: 'status' }, text: 'Writing the shared file.' }));
      const r = await MA.api('POST', '/api/settings/missions/' + m.id + '/share', { memory: !!memory.checked, data: !!data.checked, tools: !!tools.checked, transfer: !!transfer }, { file: true });
      if (!r.ok) {
        MA.replace(result, el('p', { className: 'error', attrs: { role: 'alert' }, text: MA.errorText(r) }));
        return false;
      }
      const header = function (name, fallback) {
        try {
          return decodeURIComponent(r.headers.get(name) || '') || fallback;
        } catch (err) {
          return fallback;
        }
      };
      const fileName = header('X-Mission-File-Name', m.name + '.mission.json');
      let skipped = [];
      try {
        skipped = JSON.parse(header('X-Mission-Skipped', '[]'));
      } catch (err) {
        skipped = [];
      }
      MA.download(fileName, r.file, 'application/json');
      MA.replace(result, el('p', { className: 'good', attrs: { role: 'status' }, text: 'The browser saves ' + fileName + ', ' + MA.bytes(r.file.size) + ', with ' + header('X-Mission-Files', '?') + ' file(s).' + (skipped.length > 0 ? ' Left out, because they are not regular files: ' + skipped.join(', ') + '.' : '') }));
      return true;
    }
    const saved = el('input', { id: 'transfer-saved', type: 'checkbox' });
    const typed = el('input', { id: 'transfer-name', type: 'text', autocomplete: 'off', spellcheck: false });
    const transferBox = el('div');
    const step2 = el('div', { className: 'transfer-step' }, [
      el('p', { className: 'check-box' }, [el('label', { htmlFor: 'transfer-saved' }, [saved, ' The shared file is saved where I can find it'])]),
      el('div', { className: 'field' }, [el('label', { htmlFor: 'transfer-name', text: 'Type the name of the mission, ' + m.name + ', to remove it here' }), typed]),
      el('button', { type: 'button', className: 'danger', text: 'Remove the mission here', on: { click: async function () {
        const r = await MA.api('POST', '/api/settings/missions/' + m.id + '/transfer', { saved: !!saved.checked, name: typed.value.trim() });
        if (!r.ok) {
          MA.replace(transferBox, el('p', { className: 'error', attrs: { role: 'alert' }, text: MA.errorText(r) }));
          return;
        }
        const parts = ['The mission ' + m.name + ' is transferred. It is removed here. Add it to the other agent from the shared file.'];
        if (r.data.removedTools && r.data.removedTools.length > 0) parts.push('Its own tools ' + r.data.removedTools.join(', ') + ' are removed here. The change waits for a restart of the agent.');
        (r.data.keptTools || []).forEach(function (k) { parts.push('The tool ' + k.id + ' stays here, because ' + k.missions.join(', ') + ' list it.'); });
        say('ok', parts.join(' '));
        shell.go('/settings/missions');
      } } }),
      transferBox,
    ]);
    let step2Shown = false;
    const step2Holder = el('div');
    MA.replace(body, [
      el('section', { className: 'card', id: 'mission-share' }, [
        el('h2', { text: 'Share' }),
        el('p', { className: 'help', text: 'One file that another agent can add. The manifest and the skills always go in. The file never holds a secret value, the session or the logbook rows.' }),
        el('p', { className: 'check-box' }, [el('label', { htmlFor: 'share-memory' }, [memory, ' The memory: ' + sizeOf(files, 'memory')])]),
        el('p', { className: 'check-box' }, [el('label', { htmlFor: 'share-data' }, [data, ' The data: ' + sizeOf(files, 'data')])]),
        el('p', { className: 'check-box' }, [el('label', { htmlFor: 'share-tools' }, [tools, own.length === 0 ? ' The own tools it uses: none' : ' The own tools it uses: ' + own.map(function (t) { return t.id; }).join(', ') + ', ' + sizeOf(files, 'tools')])]),
        own.length > 0 ? el('p', { className: 'help', text: 'An own tool is code. Whoever adds the file runs that code inside their agent. A transfer removes a tool here only when no other mission lists it.' }) : null,
        el('button', { type: 'button', text: 'Download the shared file', on: { click: function () { download(false); } } }),
        result,
      ]),
      el('section', { className: 'card', id: 'mission-transfer' }, [
        el('h2', { text: 'Transfer' }),
        el('p', { className: 'help', text: 'Moves the mission to another agent in two steps. First download the shared file, with the choices above. Then confirm that it is saved, and the mission is removed here.' }),
        el('button', { type: 'button', className: 'secondary', text: 'Step 1: download the file for the transfer', on: { click: async function () {
          if (await download(true) && !step2Shown) {
            step2Shown = true;
            MA.replace(step2Holder, step2);
          }
        } } }),
        step2Holder,
      ]),
    ]);
  }

  function drawRemove(body, d) {
    const m = d.mission;
    const typed = el('input', { id: 'remove-name', type: 'text', autocomplete: 'off', spellcheck: false });
    const errors = el('div');
    MA.replace(body, el('section', { className: 'card', id: 'mission-remove' }, [
      el('h2', { text: 'Remove' }),
      el('p', { text: 'Removing the mission deletes:' }),
      el('ul', { className: 'facts' }, d.removal.removed.map(function (t) { return el('li', { text: t }); })),
      el('p', { text: 'It keeps:' }),
      el('ul', { className: 'facts' }, d.removal.kept.map(function (t) { return el('li', { text: t }); })),
      el('p', { className: 'help', text: 'To keep the mission without using it, archive it instead.' }),
      el('div', { className: 'field' }, [el('label', { htmlFor: 'remove-name', text: 'Type the name of the mission, ' + m.name + ', to remove it' }), typed]),
      errors,
      el('button', { type: 'button', className: 'danger', text: 'Remove the mission', on: { click: async function () {
        const r = await MA.api('POST', '/api/settings/missions/' + m.id + '/remove', { name: typed.value.trim() });
        if (!r.ok) {
          MA.replace(errors, el('p', { className: 'error', attrs: { role: 'alert' }, text: MA.errorText(r) }));
          return;
        }
        say('ok', 'The mission ' + m.name + ' is removed. Its logbook rows are kept.');
        shell.go('/settings/missions');
      } } }),
    ]));
  }

  // ------------------------------------------------------------ the section

  window.MAS.sections.missions = {
    title: 'Missions',
    description: 'Add, change and manage the missions of the agent. You act in person here: no model takes part and no approval is asked. A change applies from the next run.',
    mount: function (node, rest, s) {
      shell = s;
      if (rest.length === 0) drawList(node);
      else if (rest[0] === 'new') drawAdd(node);
      else drawMission(node, rest[0], rest[1] || 'edit');
    },
  };
})();
`;
