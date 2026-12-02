/**
 * The browser code of the Missions section of the Settings page (§5.2). It lists the missions,
 * adds one from a form, the mission library or a shared file, edits one by form or as text, sets
 * its access to the tools of the library, and freezes, archives, restores, shares, transfers and
 * deletes one. Every change is a POST to the
 * harness, which checks it with the registry of the mission admin. No model takes part.
 * Each row has a dot for the status, the shield of a system mission and a menu of actions, built
 * with the parts of the shell (MAS.ui). Every text from the harness is set with `textContent`
 * through `MA.el`.
 * The text below is JavaScript, not TypeScript, and has no backtick.
 */
export const SETTINGS_MISSIONS_JS = `'use strict';
(function () {
  const el = MA.el;
  const ui = window.MAS.ui;
  const td = ui.td;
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

  function loading(node) {
    MA.replace(node, el('p', { className: 'muted', text: 'Loading.' }));
  }

  /** Short name of an action id, such as "send" for "action:gmail_work.send". */
  function shortActionName(action) {
    const s = String(action || '');
    const dot = s.lastIndexOf('.');
    return dot >= 0 ? s.slice(dot + 1) : s.replace(/^action:/, '');
  }

  /**
   * Sends a change. When the harness says that it lets an operation that changes something run with
   * no approval, the page asks first in a dialog, then sends it again.
   */
  async function sendChange(path, body) {
    let r = await MA.api('POST', path, body);
    if (!r.ok && r.status === 409 && r.data && r.data.needsConfirm) {
      const allows = Array.isArray(r.data.allows) ? r.data.allows : [];
      const shortNames = allows.map(shortActionName);
      const intro = shortNames.length === 1
        ? 'This operation changes something outside the agent and will run with no approval:'
        : 'These operations change something outside the agent and will run with no approval:';
      const yes = await ui.confirmDialog('Allow without asking?', [
        el('p', { text: intro }),
        el('ul', { className: 'facts' }, shortNames.map(function (name) {
          return el('li', { text: name });
        })),
        el('p', { text: 'Ask keeps your approval for each call. Choose Allowed only for a mission that you trust with these changes.' }),
      ], 'Allow', true);
      if (!yes) {
        return { ok: false, cancelled: true };
      }
      body.confirmAllow = true;
      r = await MA.api('POST', path, body);
      if (r.ok) r.addedAllow = allows.join(', ');
    }
    return r;
  }

  // ------------------------------------------------------------ the status of a mission

  const STATUS_WORDS = { active: 'Active', frozen: 'Frozen', archived: 'Archived' };
  const DOT_OF_STATUS = { active: 'ok', frozen: 'warn', archived: 'off' };

  function statusWord(m) {
    return STATUS_WORDS[m.status] || m.status;
  }

  function lastRunText(m) {
    return m.lastRun ? 'Last run ' + MA.time(m.lastRun.startedAt) + ', ' + m.lastRun.status + '.' : 'No run yet.';
  }

  /** The words of the dot of a mission: its status, a run in progress, its version and its last run. */
  function stateText(m) {
    return [statusWord(m) + '.', m.running ? 'Run in progress.' : null, 'Version ' + m.version + '.', lastRunText(m)].filter(function (x) { return x !== null; }).join(' ');
  }

  /** The dot shows the status only: green active, amber frozen, grey archived. A run in progress adds the ring. */
  function missionDot(m) {
    const kind = m.running && m.status === 'active' ? 'run' : DOT_OF_STATUS[m.status] || 'off';
    return ui.statusDot(kind, stateText(m));
  }

  function nextRunText(m) {
    if (m.nextTimerRun) return MA.time(m.nextTimerRun);
    return m.timers.length > 0 ? 'none while ' + m.status : 'no timer';
  }

  function shieldOf(m) {
    return m.system ? ui.shieldMark('A system mission. It comes with the program.') : null;
  }

  // ------------------------------------------------------------ the actions of a mission

  async function setStatus(m, status, done, after) {
    const r = await MA.api('POST', '/api/settings/missions/' + m.id + '/status', { status: status });
    if (!r.ok) sayFailure(r);
    else say('ok', done);
    after();
  }

  async function archive(m, after) {
    const yes = await ui.confirmDialog('Archive ' + m.displayName + '?', 'It runs nothing, takes no chat message and has no command until you restore it. Its folder, memory, data and session stay.', 'Archive', false);
    if (yes) await setStatus(m, 'archived', 'The mission is archived. Restore it to use it again.', after);
  }

  /** The menu of a row or of the page of a mission. A system mission offers Edit only. */
  function missionMenu(m, after, gone) {
    const items = [{ text: m.editable ? 'Edit' : 'Open', run: function () { shell.go('/settings/missions/' + m.id + (m.editable ? '/edit' : '')); } }];
    if (m.system) return items;
    items.push({ text: 'Share', run: function () { openShare(m, false, after, gone); } });
    items.push({ text: 'Transfer', run: function () { openShare(m, true, after, gone); } });
    if (m.status === 'active') items.push({ text: 'Freeze', run: function () { setStatus(m, 'frozen', 'The mission is frozen. It does not run, and its folder is kept.', after); } });
    if (m.status === 'frozen') items.push({ text: 'Unfreeze', run: function () { setStatus(m, 'active', 'The mission is active again.', after); } });
    if (m.status === 'archived') items.push({ text: 'Restore', run: function () { setStatus(m, 'active', 'The mission is restored. It is active again.', after); } });
    else items.push({ text: 'Archive', run: function () { archive(m, after); } });
    items.push({ text: 'Delete', danger: true, run: function () { openDelete(m, gone); } });
    return items;
  }

  /** The details of one mission, for a dialog that is opened from the list. */
  async function details(m) {
    const r = await MA.api('GET', '/api/settings/missions/' + encodeURIComponent(m.id));
    if (!r.ok) {
      sayFailure(r);
      return null;
    }
    return r.data;
  }

  async function openDelete(m, gone) {
    const d = await details(m);
    if (!d) return gone(false);
    ui.typedNameDialog({
      title: 'Delete ' + m.displayName,
      body: deleteFacts(d),
      name: m.name,
      label: 'Type the name of the mission, ' + m.name + ', to delete it',
      confirmText: 'Delete the mission',
      run: async function (typed) {
        const r = await MA.api('POST', '/api/settings/missions/' + m.id + '/remove', { name: typed });
        if (!r.ok) return MA.errorText(r);
        say('ok', 'The mission ' + m.name + ' is deleted. Its logbook rows are kept.');
        gone(true);
        return null;
      },
    });
  }

  function deleteFacts(d) {
    return [
      el('p', { text: 'Deleting the mission deletes:' }),
      el('ul', { className: 'facts' }, d.removal.removed.map(function (t) { return el('li', { text: t }); })),
      el('p', { text: 'It keeps:' }),
      el('ul', { className: 'facts' }, d.removal.kept.map(function (t) { return el('li', { text: t }); })),
      el('p', { className: 'help', text: 'To keep the mission without using it, archive it instead.' }),
    ];
  }

  // ------------------------------------------------------------ share and transfer

  /** The layer of a path of the mission's folder. README.md goes with the manifest. */
  function layerOfPath(path) {
    const root = String(path).split('/')[0];
    return root === 'skills' || root === 'memory' || root === 'data' || root === 'tools' || root === 'library-skills' ? root : 'manifest';
  }

  function sizeOf(files, layer) {
    let n = 0;
    let size = 0;
    files.forEach(function (f) {
      if (layerOfPath(f.path) === layer) {
        n += 1;
        size += f.size;
      }
    });
    return n + ' file(s), ' + MA.bytes(size);
  }

  /**
   * The boxes of the layers of a shared file. The manifest always goes in. The skills and the
   * skills of the library are ticked, and the memory, the data and the own tools are not, until
   * the user ticks them.
   */
  function layerBoxes(d, prefix) {
    const files = d.share.files;
    const own = d.ownTools || [];
    const lib = d.librarySkills || [];
    const boxes = {};
    function row(key, label, checked, disabled, size) {
      const input = el('input', { id: prefix + key, type: 'checkbox', checked: checked, disabled: disabled });
      boxes[key] = input;
      return el('li', null, [el('label', { htmlFor: prefix + key }, [input, ' ' + label]), el('span', { className: 'layer-size', text: size })]);
    }
    const node = el('ul', { className: 'layers', attrs: { 'aria-label': 'What goes in the shared file' } }, [
      row('manifest', 'Manifest', true, true, sizeOf(files, 'manifest') + '. It always goes in.'),
      row('skills', 'Skills', true, false, sizeOf(files, 'skills')),
      row('librarySkills', lib.length === 0 ? 'Skills of the library' : 'Skills of the library: ' + lib.join(', '), lib.length > 0, lib.length === 0, lib.length === 0 ? 'none' : sizeOf(files, 'library-skills')),
      row('memory', 'Memory', false, false, sizeOf(files, 'memory')),
      row('data', 'Data', false, false, sizeOf(files, 'data')),
      row('tools', own.length === 0 ? 'Own tools' : 'Own tools: ' + own.map(function (t) { return t.id; }).join(', '), false, own.length === 0, own.length === 0 ? 'none' : sizeOf(files, 'tools')),
    ]);
    return {
      node: node,
      own: own,
      choice: function () {
        return { skills: !!boxes.skills.checked, librarySkills: !!boxes.librarySkills.checked, memory: !!boxes.memory.checked, data: !!boxes.data.checked, tools: !!boxes.tools.checked };
      },
    };
  }

  /** Asks the harness for the shared file and gives it to the browser. Returns the line to show. */
  async function downloadShare(m, choice, transfer) {
    const r = await MA.api('POST', '/api/settings/missions/' + m.id + '/share', Object.assign({}, choice, { transfer: !!transfer }), { file: true });
    if (!r.ok) return { ok: false, text: MA.errorText(r) };
    const header = function (name, fallback) {
      try {
        return decodeURIComponent(r.headers.get(name) || '') || fallback;
      } catch (err) {
        return fallback;
      }
    };
    const fileName = header('X-Mission-File-Name', m.name + '.mission.zip');
    let skipped = [];
    try {
      skipped = JSON.parse(header('X-Mission-Skipped', '[]'));
    } catch (err) {
      skipped = [];
    }
    MA.download(fileName, r.file, 'application/zip');
    return { ok: true, text: 'The browser saves ' + fileName + ', ' + MA.bytes(r.file.size) + ', with ' + header('X-Mission-Files', '?') + ' file(s).' + (skipped.length > 0 ? ' Left out, because they are not regular files: ' + skipped.join(', ') + '.' : '') };
  }

  function resultLine(box, r) {
    MA.replace(box, el('p', { className: r.ok ? 'good' : 'error', attrs: { role: r.ok ? 'status' : 'alert' }, text: r.text }));
  }

  /** Step 2 of a transfer: the user confirms that the file is saved and types the name. Then the mission is deleted here. */
  function transferStep2(m, prefix, onDone) {
    const saved = el('input', { id: prefix + 'saved', type: 'checkbox' });
    const typed = el('input', { id: prefix + 'name', type: 'text', autocomplete: 'off', spellcheck: false });
    const result = el('div');
    const button = el('button', { type: 'button', className: 'danger', text: 'Delete the mission here', disabled: true });
    const update = function () { button.disabled = !(saved.checked && typed.value.trim() === m.name); };
    saved.addEventListener('change', update);
    typed.addEventListener('input', update);
    button.addEventListener('click', async function () {
      button.disabled = true;
      const r = await MA.api('POST', '/api/settings/missions/' + m.id + '/transfer', { saved: !!saved.checked, name: typed.value.trim() });
      if (!r.ok) {
        update();
        MA.replace(result, el('p', { className: 'error', attrs: { role: 'alert' }, text: MA.errorText(r) }));
        return;
      }
      const parts = ['The mission ' + m.name + ' is transferred. It is deleted here. Add it to the other agent from the shared file.'];
      if (r.data.removedTools && r.data.removedTools.length > 0) parts.push('Its own tools ' + r.data.removedTools.join(', ') + ' are deleted here. The change waits for a restart of the agent.');
      (r.data.keptTools || []).forEach(function (k) { parts.push('The tool ' + k.id + ' stays here, because ' + k.missions.join(', ') + ' list it.'); });
      say('ok', parts.join(' '));
      onDone();
    });
    return el('div', { className: 'transfer-step' }, [
      el('p', { className: 'check-box' }, [el('label', { htmlFor: prefix + 'saved' }, [saved, ' The shared file is saved where I can find it'])]),
      el('div', { className: 'field' }, [el('label', { htmlFor: prefix + 'name', text: 'Type the name of the mission, ' + m.name + ', to delete it here' }), typed]),
      button,
      result,
    ]);
  }

  const SHARE_HELP = 'One zip file that another agent can add. The manifest always goes in. The file never holds a secret value, the session or the logbook rows.';
  const TOOL_HELP = 'An own tool is code. Whoever adds the file runs that code inside their agent. A transfer deletes a tool here only when no other mission lists it.';
  const TRANSFER_HELP = 'Moves the mission to another agent in two steps. First download the shared file. Then confirm that it is saved, and the mission is deleted here. What you leave out of the file is deleted with it.';

  /** The dialog of Share or Transfer, opened from a menu. */
  async function openShare(m, transfer, after, gone) {
    const d = await details(m);
    if (!d) return after();
    const layers = layerBoxes(d, 'dialog-share-');
    const result = el('div', { attrs: { 'aria-live': 'polite' } });
    if (!transfer) {
      ui.dialog({
        title: 'Share ' + m.displayName,
        body: [el('p', { className: 'help', text: SHARE_HELP }), layers.node, layers.own.length > 0 ? el('p', { className: 'help', text: TOOL_HELP }) : null, result],
        buttons: [{ text: 'Download', run: async function (h) {
          const r = await downloadShare(m, layers.choice(), false);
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
      const r = await downloadShare(m, layers.choice(), true);
      step1.disabled = false;
      resultLine(result, r);
      if (r.ok && !shown) {
        shown = true;
        MA.replace(step2, transferStep2(m, 'dialog-transfer-', function () {
          if (handle) handle.close(true);
          gone(true);
        }));
      }
    } } });
    handle = ui.dialog({
      title: 'Transfer ' + m.displayName,
      body: [el('p', { className: 'help', text: TRANSFER_HELP }), layers.node, layers.own.length > 0 ? el('p', { className: 'help', text: TOOL_HELP }) : null, step1, result, step2],
      buttons: [],
    });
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
    const redraw = function () { drawList(node); };
    // The harness sends the missions in their order: the system missions first, then the others by name.
    const shown = d.missions.filter(function (m) { return showArchived || m.status !== 'archived'; });
    const archived = d.missions.length - d.missions.filter(function (m) { return m.status !== 'archived'; }).length;
    const box = el('input', { id: 'show-archived', type: 'checkbox', checked: showArchived, on: { change: function () { showArchived = !!box.checked; drawList(node); } } });
    const rows = shown.map(function (m) {
      return el('tr', { className: m.status === 'archived' ? 'archived' : '' }, [
        ui.nameCell(missionDot(m), shell.link('/settings/missions/' + m.id, m.displayName, 'strong-link'), shieldOf(m)),
        td(el('div', { className: 'cell-text', text: m.description })),
        td(nextRunText(m)),
        td(MA.usd(m.costThisMonth), 'num'),
        ui.menuCell(ui.rowMenu(m.displayName, missionMenu(m, redraw, redraw))),
      ]);
    });
    const out = [messageNode()];
    out.push(el('section', { className: 'card' }, [
      el('div', { className: 'card-head' }, [
        el('h2', { text: 'All missions' }),
        ui.newButton('mission', '/settings/missions/new'),
      ]),
      el('p', { className: 'check-box' }, [el('label', { htmlFor: 'show-archived' }, [box, ' Show archived missions' + (archived > 0 ? ' (' + archived + ')' : '')])]),
      rows.length === 0 ? el('p', { className: 'muted', text: 'No mission to show.' })
        : ui.listTable([{ text: 'Name' }, { text: 'Description' }, { text: 'Next run' }, { text: 'Cost this month', num: true }, { menu: true }], rows, 'mission-list'),
    ]));
    const folderNotes = d.folderNotes || [];
    if (d.errors.length > 0 || folderNotes.length > 0) {
      out.push(el('section', { className: 'card', id: 'mission-problems' }, [
        el('h2', { text: d.errors.length > 0 ? 'Manifests that are not loaded' : 'Folders that are not in place' }),
        d.errors.length > 0 ? el('ul', null, d.errors.map(function (e) { return el('li', null, [el('code', { text: e.source }), ': ', e.message]); })) : null,
        folderNotes.length > 0 && d.errors.length > 0 ? el('h3', { text: 'Folders that are not in place' }) : null,
        folderNotes.length > 0 ? el('ul', null, folderNotes.map(function (n) { return el('li', null, [el('code', { text: 'missions/' + n.folder + '/' }), ': ', n.message]); })) : null,
      ]));
    }
    MA.replace(node, out);
    message = null;
  }

  // ------------------------------------------------------------ the form of a manifest

  /**
   * The fields of a manifest: name, description, instructions, the chat and the timers, the model and
   * the effort. The tools and the gates are set in the Access tab, so the form sends neither, and the
   * harness keeps the ones of the manifest. Returns the node and read(), which gives the manifest to send.
   */
  function manifestForm(m, catalog) {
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

    const model = el('input', { id: prefix + 'model', type: 'text', value: m && m.model ? m.model : '', autocomplete: 'off', spellcheck: false, placeholder: catalog.defaults.model ? 'default: ' + catalog.defaults.model : 'default' });
    const effort = el('select', { id: prefix + 'effort' });
    effort.appendChild(el('option', { value: '', text: 'The default' + (catalog.defaults.effort ? ' (' + catalog.defaults.effort + ')' : '') }));
    catalog.efforts.forEach(function (e) {
      const opt = el('option', { value: e, text: e });
      if (m && m.effort === e) opt.selected = true;
      effort.appendChild(opt);
    });

    function fieldOf(id, label, input, help) {
      return el('div', { className: 'field' }, [ui.labelInfo(id, label, help || null), input]);
    }

    const node = el('div', { className: 'manifest-form' }, [
      fieldOf(prefix + 'name', 'Name', name, m
        ? 'Lowercase words joined by hyphens. A new name moves the folder of the mission to missions/<new name>/ and changes its chat command. The conversation, the memory and the data are kept.'
        : 'Lowercase words joined by hyphens, such as inbox-curator. It gives the chat command of the mission and the name of its folder, missions/<name>/.'),
      fieldOf(prefix + 'description', 'Description', description, 'One line. The chat mission reads it to choose the mission for a message.'),
      fieldOf(prefix + 'instructions', 'Instructions', instructions, 'What the mission is, what it is for, and what a good result is. Not the task of the day.'),
      ui.headingInfo('h3', 'Triggers', 'Timers use cron text in the local time zone, such as 0 7 * * * for 07:00 every day.'),
      el('p', { className: 'check-box' }, [el('label', { htmlFor: prefix + 'chat' }, [chat, ' Takes chat messages'])]),
      timerList,
      el('button', { type: 'button', className: 'secondary', text: 'Add a timer', on: { click: function () { timerList.appendChild(timerRow('')); } } }),
      others.length > 0 ? el('p', { className: 'help', text: 'Other triggers are kept as they are: ' + others.map(function (t) { return t.use; }).join(', ') + '. Change them with Edit as text.' }) : null,
      ui.headingInfo('h3', 'Tools', m
        ? 'The tools of the mission and what each one may do are set in the Access tab.'
        : 'A new mission has no tools. After you create it, the page opens its Access tab, where you choose what it may use.'),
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
    const form = manifestForm(null, d.catalog);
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
      say('ok', 'The mission ' + res.data.mission.name + ' is created. It has no tools yet: choose below what it may use.');
      shell.go('/settings/missions/' + res.data.mission.id + '/access');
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
      shell.card('add-form', 'From an empty form', [form.node, el('div', { className: 'actions' }, create)]),
      shell.card('add-library', 'From the mission library', [
        d.library.problem ? el('p', { className: 'error', text: d.library.problem }) : null,
        libRows.length === 0 ? el('p', { className: 'muted', text: 'The library has no mission.' }) : ui.listTable([{ text: 'Name' }, { text: 'Description' }, { menu: true }], libRows),
      ], { info: 'Missions that came with the program. Each one arrives with the access it is published with, and none of its operations that change something runs without your approval. Change its access in its Access tab.' }),
      importCard(d.limits),
    ]);
  }

  /**
   * The Google accounts of a shared mission (§A.6). A shared file never carries an account: for each
   * account that the mission names, the user picks an account of this agent, or none. The choice
   * applies to every service of the account. None leaves out its tools and its subscriptions.
   */
  function importAccounts(p) {
    const g = p.googleAccounts || { inFile: [], here: [] };
    if (g.inFile.length === 0) return { node: null, chosen: function () { return ''; } };
    const selects = g.inFile.map(function (a, i) {
      const select = el('select', { id: 'import-account-' + i }, [el('option', { value: '', text: 'None: leave out its tools and its subscriptions', selected: true })].concat(g.here.map(function (x) {
        const services = (x.services || []).map(function (s) { return s.title + (s.level === 'read' ? ' read only' : ''); }).join(', ');
        return el('option', { value: x.name, text: x.name + (x.address ? ' (' + x.address + ')' : '') + (services ? ': ' + services : '') });
      })));
      const tools = (a.tools || []).length > 0 ? 'the tool(s) ' + a.tools.join(', ') : null;
      const uses = [tools, a.triggers > 0 ? a.triggers + ' subscription(s) to its triggers' : null].filter(function (x) { return x !== null; }).join(' and ');
      return { name: a.name, select: select, node: el('div', { className: 'field' }, [
        el('label', { htmlFor: select.id, text: 'The account ' + a.name + ' of the file, used by ' + uses }),
        select,
      ]) };
    });
    return {
      node: el('div', null, [
        ui.headingInfo('h3', 'Google accounts', 'The mission uses Google accounts by their name on the agent it came from. Pick an account of this agent for each one, or none. The choice applies to the Gmail, Google Calendar and Google Drive tools of the account alike. A tool of a service that the chosen account does not have is left out. The access to its operations then follows the ticks below: each tool keeps the name of the file in that list.'),
        p.driveNote ? el('div', { className: 'banner warn', id: 'import-drive-note', attrs: { role: 'note' } }, el('span', { text: p.driveNote })) : null,
        g.here.length === 0 ? el('p', { className: 'muted', text: 'This agent has no signed-in Google account with a service on. Connect one in Library, Integrations, then add the mission again, or add it without.' }) : null,
      ].concat(selects.map(function (x) { return x.node; }))),
      chosen: function () { return selects.map(function (x) { return x.name + ':' + x.select.value; }).join(','); },
    };
  }

  /**
   * The X accounts of a shared mission (§A.7), the same way as the Google accounts: for each account
   * that the mission names, the user picks an X account of this agent, or none.
   */
  function importXAccounts(p) {
    const g = p.xAccounts || { inFile: [], here: [] };
    if (g.inFile.length === 0) return { node: null, chosen: function () { return ''; } };
    const selects = g.inFile.map(function (a, i) {
      const select = el('select', { id: 'import-x-account-' + i }, [el('option', { value: '', text: 'None: leave out its tool and its subscriptions', selected: true })].concat(g.here.map(function (x) {
        const level = (x.services || []).map(function (s) { return s.level === 'read' ? 'read only' : 'read and write'; }).join(', ');
        return el('option', { value: x.name, text: x.name + (x.address ? ' (' + x.address + ')' : '') + (level ? ': ' + level : '') });
      })));
      const tools = (a.tools || []).length > 0 ? 'the tool ' + a.tools.join(', ') : null;
      const uses = [tools, a.triggers > 0 ? a.triggers + ' subscription(s) to its triggers' : null].filter(function (x) { return x !== null; }).join(' and ');
      return { name: a.name, select: select, node: el('div', { className: 'field' }, [
        el('label', { htmlFor: select.id, text: 'The X account ' + a.name + ' of the file, used by ' + uses }),
        select,
      ]) };
    });
    return {
      node: el('div', null, [
        ui.headingInfo('h3', 'X accounts', 'The mission uses X accounts by their name on the agent it came from. Pick an X account of this agent for each one, or none. A gate of an operation that the chosen account does not have, such as post on a read-only account, is left out.'),
        g.here.length === 0 ? el('p', { className: 'muted', text: 'This agent has no signed-in X account with a level other than Off. Connect one in Library, Integrations, then add the mission again, or add it without.' }) : null,
      ].concat(selects.map(function (x) { return x.node; }))),
      chosen: function () { return selects.map(function (x) { return x.name + ':' + x.select.value; }).join(','); },
    };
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
        MA.replace(result, el('p', { className: 'error', attrs: { role: 'alert' }, text: 'The file has ' + MA.bytes(f.size) + '. A shared mission has at most ' + MA.bytes(limits.zipBytes) + ' as a zip file.' }));
        return;
      }
      file = f;
      MA.replace(result, el('p', { className: 'muted', text: 'Reading the file.' }));
      // The browser sends the file as it is: the page reads no copy of it.
      const r = await MA.sendFile('/api/settings/missions/import/preview', f);
      if (!r.ok) {
        MA.replace(result, el('p', { className: 'error', attrs: { role: 'alert' }, text: MA.errorText(r) }));
        return;
      }
      showPreview(r.data.preview);
    }
    function showPreview(p) {
      const name = el('input', { id: 'import-name', type: 'text', value: p.name, autocomplete: 'off', spellcheck: false });
      const nameError = el('div');
      const fresh = (p.tools || []).filter(function (t) { return !t.exists; });
      const toolInputs = fresh.map(function (t, i) {
        return { id: t.id, input: el('input', { id: 'import-tool-' + i, type: 'text', autocomplete: 'off', spellcheck: false }) };
      });
      const layers = importLayers(p);
      const toolsBox = el('div');
      const access = importAccess(p, function () { return !!(layers.boxes.tools && layers.boxes.tools.checked); });
      const accounts = importAccounts(p);
      const xAccounts = importXAccounts(p);
      const skillAccess = importSkills(p, function () { return !!(layers.boxes['library-skills'] && layers.boxes['library-skills'].checked); });
      if (layers.boxes['library-skills']) layers.boxes['library-skills'].addEventListener('change', skillAccess.draw);
      function drawToolsPart() {
        const take = layers.boxes.tools && layers.boxes.tools.checked;
        MA.replace(toolsBox, take && (p.tools || []).length > 0 ? toolsPart(p.tools, toolInputs) : null);
        access.draw();
      }
      if (layers.boxes.tools) layers.boxes.tools.addEventListener('change', drawToolsPart);
      drawToolsPart();
      const add = el('button', { type: 'button', text: 'Add this mission', on: { click: async function () {
        add.disabled = true;
        const take = layers.chosen();
        const confirmTools = take.indexOf('tools') === -1 ? '' : toolInputs.map(function (t) { return t.input.value.trim(); }).join(',');
        const q = '?name=' + encodeURIComponent(name.value.trim()) + '&layers=' + encodeURIComponent(take.join(',')) + '&confirmTools=' + encodeURIComponent(confirmTools) + '&access=' + encodeURIComponent(access.ticked().join(',')) + '&skills=' + encodeURIComponent(skillAccess.ticked().join(',')) + '&accounts=' + encodeURIComponent(accounts.chosen()) + '&xAccounts=' + encodeURIComponent(xAccounts.chosen());
        const r = await MA.sendFile('/api/settings/missions/import' + q, file);
        add.disabled = false;
        if (!r.ok) {
          MA.replace(nameError, el('p', { className: 'error', attrs: { role: 'alert' }, text: MA.errorText(r) }));
          return;
        }
        const parts = ['The mission ' + r.data.mission.name + ' is added from the shared file.'];
        if (r.data.newId) parts.push('Its id was taken here, so it got a new id.');
        if (r.data.access && r.data.access.length > 0) parts.push('Access given: ' + r.data.access.join('; ') + '.');
        else parts.push('It has no access to any tool: every operation is off. Choose what it may use below.');
        if (r.data.skillsGiven && r.data.skillsGiven.length > 0) parts.push('Skills of the library given: ' + r.data.skillsGiven.join(', ') + '.');
        if (r.data.skillsAdded && r.data.skillsAdded.length > 0) parts.push('The skills ' + r.data.skillsAdded.join(', ') + ' are added to the library from the file.');
        if (r.data.skillsKept && r.data.skillsKept.length > 0) parts.push('This agent has ' + r.data.skillsKept.join(', ') + ' already. The mission uses those skills as they are here.');
        if (r.data.toolsAdded && r.data.toolsAdded.length > 0) parts.push('The own tools ' + r.data.toolsAdded.join(', ') + ' are added. They load at the next start of the agent. Restart the agent in Library, Tools.');
        if (r.data.restart && !(r.data.toolsAdded && r.data.toolsAdded.length > 0)) parts.push('The mission waits for the next start of the agent, which loads its own tools.');
        if (r.data.toolsKept && r.data.toolsKept.length > 0) parts.push('This agent has ' + r.data.toolsKept.join(', ') + ' already. Those tools are kept as they are here.');
        if (r.data.accounts && r.data.accounts.length > 0) parts.push(r.data.accounts.join(' '));
        if (r.data.missingServers && r.data.missingServers.length > 0) parts.push('The mission loads once you connect these MCP servers in Library, MCP servers: ' + r.data.missingServers.map(function (x) { return x.name; }).join(', ') + '.');
        say('ok', parts.join(' '));
        shell.go('/settings/missions/' + r.data.mission.id + '/access');
      } } });
      const fileRows = p.files.map(function (f) { return el('tr', null, [td(el('code', { text: f.path })), td(MA.bytes(f.size), 'num')]); });
      MA.replace(result, [
        el('div', { className: 'banner warn' }, [
          el('strong', { text: 'Read it before you add it. ' }),
          'The memory and the skills in this file are text that the model will read on every run of the mission. A skill can also hold scripts. Add a mission from someone else only when you trust what it says.',
        ]),
        el('p', null, ['The file holds the mission ', el('strong', { text: p.mission.name }), ', written by version ' + p.programVersion + (p.createdAt ? ' at ' + MA.time(p.createdAt) : '') + '. An import always adds a new mission. It never replaces one.']),
        el('h3', { text: 'What to add' }),
        layers.node,
        accounts.node,
        xAccounts.node,
        access.node,
        skillAccess.node,
        p.idTaken ? el('p', { className: 'help', text: 'This agent already has a mission with the id of the file, so the new mission gets a new id. Nothing is replaced.' }) : null,
        el('h3', { text: 'The manifest' }),
        el('pre', { className: 'log', text: p.manifestText }),
        toolsBox,
        (p.missingServers || []).length > 0 ? serversPart(p.missingServers) : null,
        el('details', null, [el('summary', { text: 'The files in it: ' + p.files.length }), ui.listTable([{ text: 'Path' }, { text: 'Size', num: true }], fileRows)]),
        p.nameTaken
          ? el('div', { className: 'field' }, [
            el('p', { className: 'error', attrs: { role: 'alert' }, text: 'The name ' + p.name + ' is taken by a mission here. Choose another name.' }),
            el('label', { htmlFor: 'import-name', text: 'Name of the new mission' }), name,
          ])
          : el('p', null, ['The new mission is named ', el('strong', { text: p.name }), '.']),
        nameError,
        add,
      ]);
    }
    input.addEventListener('change', preview);
    return shell.card('add-file', 'From a shared file', [
      el('div', { className: 'field' }, [el('label', { htmlFor: 'import-file', text: 'Shared file' }), input]),
      result,
    ], { info: 'A file that another agent wrote with Share or Transfer. Its name ends in .mission.zip, or in .mission.json for a file of version 0.2.7 or earlier. A zip file has at most ' + MA.bytes(limits.zipBytes) + ', and its files add up to at most ' + MA.bytes(limits.contentBytes) + '.' });
  }

  /** The layers of a shared file at an import: a box for each layer that the file holds. */
  function importLayers(p) {
    const boxes = {};
    const L = p.layers;
    function size(x) {
      return x.files + ' file(s), ' + MA.bytes(x.bytes);
    }
    function row(key, label) {
      const x = L[key];
      if (!x.inFile) return el('li', { className: 'absent' }, [el('span', { text: label }), el('span', { className: 'layer-size', text: 'not in this file' })]);
      const input = el('input', { id: 'import-layer-' + key, type: 'checkbox', checked: true });
      boxes[key] = input;
      return el('li', null, [el('label', { htmlFor: 'import-layer-' + key }, [input, ' ' + label]), el('span', { className: 'layer-size', text: size(x) })]);
    }
    const manifest = el('input', { id: 'import-layer-manifest', type: 'checkbox', checked: true, disabled: true });
    return {
      boxes: boxes,
      node: el('ul', { className: 'layers', attrs: { 'aria-label': 'What to add from the file' } }, [
        el('li', null, [el('label', { htmlFor: 'import-layer-manifest' }, [manifest, ' Manifest']), el('span', { className: 'layer-size', text: size(L.manifest) + '. It always goes in.' })]),
        row('skills', 'Skills'),
        row('library-skills', 'Skills of the library'),
        row('memory', 'Memory'),
        row('data', 'Data'),
        row('tools', 'Own tools'),
      ]),
      chosen: function () {
        return ['skills', 'library-skills', 'memory', 'data', 'tools'].filter(function (k) { return boxes[k] && boxes[k].checked; });
      },
    };
  }

  const SOURCE_WORDS = {
    here: null,
    'in-file': 'The tool is in the file. Tick Own tools above to add its code, or it stays off.',
    waiting: 'This agent has the tool, but it loads at the next start of the agent. The mission waits for that start.',
    'not-connected': 'This MCP server is not connected here. With access, the mission loads once you connect it.',
    missing: 'This agent does not have this tool, so it stays off.',
  };
  const STATE_WORDS = { off: 'Off', ask: 'Ask', allowed: 'Allowed' };

  /**
   * The access that the shared mission asks for (§5.2). Each tool it lists has a box, which is not
   * ticked: without a tick the mission gets no access to the tool. A ticked tool gets the states of the
   * file, except that an operation that changes something and is Allowed in the file gets Ask.
   */
  function importAccess(p, toolsTaken) {
    const a = p.access || { tools: [], problems: [], legacy: false };
    const boxes = [];
    const node = el('div', { id: 'import-access' });
    function usable(t) {
      if (!t.known) return false;
      return t.source !== 'in-file' || toolsTaken();
    }
    const rows = a.tools.map(function (t, i) {
      const box = el('input', { id: 'import-access-' + i, type: 'checkbox', checked: false });
      boxes.push({ id: t.id, box: box, tool: t });
      const ops = t.operations.length === 0 ? el('p', { className: 'muted small', text: 'No operation is known for it here.' })
        : el('ul', { className: 'facts' }, t.operations.map(function (o) {
          const lowered = o.inFile !== o.whenTicked ? ', lowered to ' + STATE_WORDS[o.whenTicked] + ' here' : '';
          return el('li', null, [el('code', { text: o.label }), ' (' + (o.effect === 'change' ? 'changes something' : 'reads') + '): ' + STATE_WORDS[o.inFile] + ' in the file' + lowered + (o.note ? '. Note: ' + o.note : '') + '.']);
        }));
      const where = el('p', { className: 'help' });
      return { box: box, tool: t, where: where, node: el('li', null, [
        el('label', { htmlFor: 'import-access-' + i }, [box, ' Give access to ', el('code', { text: t.id })]),
        where,
        ops,
      ]) };
    });
    function draw() {
      rows.forEach(function (r) {
        const ok = usable(r.tool);
        r.box.disabled = !ok;
        if (!ok) r.box.checked = false;
        r.where.textContent = SOURCE_WORDS[r.tool.source] || '';
      });
      MA.replace(node, [
        ui.headingInfo('h3', 'Access', 'The mission arrives with every operation off. Tick a tool to give it the access that the file asks for. An operation that changes something never arrives as Allowed: it asks you first. You can change the access later in the Access tab of the mission.'),
        a.legacy ? el('p', { className: 'help', text: 'The manifest in the file is from before version 0.2.10. The states below are the ones it had there.' }) : null,
        a.problems.length > 0 ? el('div', { className: 'banner bad', attrs: { role: 'alert' } }, [el('span', { text: 'The manifest in the file has problems, so the mission cannot be added:' }), el('ul', null, a.problems.map(function (x) { return el('li', { text: x }); }))]) : null,
        rows.length === 0 ? el('p', { className: 'muted', text: 'The mission in the file lists no tool.' }) : el('ul', { className: 'access-ask' }, rows.map(function (r) { return r.node; })),
      ]);
    }
    draw();
    return {
      node: node,
      draw: draw,
      ticked: function () { return boxes.filter(function (b) { return b.box.checked && !b.box.disabled; }).map(function (b) { return b.id; }); },
    };
  }

  /**
   * The skills of the library that the shared mission lists (§5.2). Each has a box, which is not
   * ticked: without a tick the mission does not get the skill. A ticked skill that this agent has is
   * used as it is here. A ticked skill that only the file holds is added to the library.
   */
  function importSkills(p, layerTaken) {
    const list = p.librarySkills || [];
    const node = el('div', { id: 'import-skills' });
    const rows = list.map(function (s, i) {
      const box = el('input', { id: 'import-skill-' + i, type: 'checkbox', checked: false });
      const where = el('p', { className: 'help' });
      return { s: s, box: box, where: where, node: el('li', null, [
        el('label', { htmlFor: 'import-skill-' + i }, [box, ' Give access to the skill ', el('code', { text: s.name })]),
        s.description ? el('p', { className: 'muted small cell-text', text: s.description }) : null,
        where,
        s.problems.length > 0 ? el('ul', { className: 'facts' }, s.problems.map(function (x) { return el('li', { className: 'error', text: x }); })) : null,
      ]) };
    });
    function draw() {
      rows.forEach(function (r) {
        const s = r.s;
        const ok = s.canGive && (s.here || layerTaken());
        r.box.disabled = !ok;
        if (!ok) r.box.checked = false;
        let text = s.note || '';
        if (s.here && s.differs) text = 'This agent has a skill of this name, and its files differ from the ones in the file. The skill here is used. The file does not replace it.';
        else if (s.here) text = 'This agent has the skill. The one here is used.';
        else if (s.inFile && s.canGive) text = layerTaken() ? 'The skill is in the file. With a tick, it is added to the library.' : 'The skill is in the file. Tick Skills of the library above to add it, or it stays off.';
        r.where.textContent = text;
      });
      MA.replace(node, list.length === 0 ? null : [
        ui.headingInfo('h3', 'Skills of the library', 'The mission arrives with every skill of the library off. Tick a skill to give it. A skill is text that the model follows, and may hold scripts: read it first in Library, Skills, or in the file.'),
        el('ul', { className: 'access-ask' }, rows.map(function (r) { return r.node; })),
      ]);
    }
    draw();
    return {
      node: node,
      draw: draw,
      ticked: function () { return rows.filter(function (r) { return r.box.checked && !r.box.disabled; }).map(function (r) { return r.s.name; }); },
    };
  }

  /** The MCP servers that the shared mission lists and that are not connected here (§5.2). */
  function serversPart(servers) {
    return el('div', null, [
      el('h3', { text: 'MCP servers that are not connected here' }),
      el('div', { className: 'banner warn', attrs: { role: 'status' } }, [
        el('span', { text: 'A shared file never holds a connection to an MCP server. When you give the mission access to one of these servers, it loads only once you connect the server under the same name, in Library, MCP servers:' }),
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

  const TABS = [['edit', 'Edit'], ['access', 'Access'], ['text', 'Edit as text'], ['share', 'Share and transfer'], ['delete', 'Delete']];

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
    // The address of the tab of 0.2.7 and earlier still opens it.
    const asked = tab === 'remove' ? 'delete' : tab;
    // Every mission has the Access tab. It shows a system mission whose manifest is part of the program, and changes nothing of it.
    const tabs = TABS.filter(function (t) {
      if (t[0] === 'access') return true;
      if (t[0] === 'edit' || t[0] === 'text') return m.editable;
      return !m.system;
    });
    const current = tabs.some(function (t) { return t[0] === asked; }) ? asked : (tabs[0] ? tabs[0][0] : null);
    const tabEntry = tabs.find(function (t) { return t[0] === current; });
    const restNow = shell.route().rest;
    if (shell.crumbs) {
      const trail = [{ text: m.displayName, path: base }];
      if (restNow.length > 1 && tabEntry) trail.push({ text: tabEntry[1] });
      shell.crumbs(trail);
    }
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
    if (current === 'access') drawAccess(body, d);
    if (current === 'text') drawText(body, d);
    if (current === 'share') drawShare(body, d);
    if (current === 'delete') drawDelete(body, d);
  }

  /** The summary line under the name: the dot and the status, the version, the last run, the next run and the cost this month. */
  function summaryLine(m) {
    return el('p', { className: 'summary-line' }, [
      missionDot(m),
      el('span', { className: 'status-word', text: statusWord(m) + '.' }),
      m.running ? el('span', { text: 'Run in progress.' }) : null,
      el('span', { text: 'Version ' + m.version + '.' }),
      el('span', { text: lastRunText(m) }),
      el('span', { text: 'Next run: ' + nextRunText(m) + '.' }),
      el('span', { text: 'Cost this month: ' + MA.usd(m.costThisMonth) + '.' }),
    ]);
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
        buttons.push(el('button', { type: 'button', className: 'secondary', text: 'Freeze', on: { click: function () { setStatus(m, 'frozen', 'The mission is frozen. It does not run, and its folder is kept.', redraw); } } }));
        buttons.push(el('button', { type: 'button', className: 'secondary', text: 'Archive', on: { click: function () { archive(m, redraw); } } }));
      } else if (m.status === 'frozen') {
        buttons.push(el('button', { type: 'button', text: 'Unfreeze', on: { click: function () { setStatus(m, 'active', 'The mission is active again.', redraw); } } }));
        buttons.push(el('button', { type: 'button', className: 'secondary', text: 'Archive', on: { click: function () { archive(m, redraw); } } }));
      } else {
        buttons.push(el('button', { type: 'button', text: 'Restore', on: { click: function () { setStatus(m, 'active', 'The mission is restored. It is active again.', redraw); } } }));
      }
    }
    if (m.running) {
      buttons.push(el('button', { type: 'button', className: 'danger', text: 'Stop the run', on: { click: function () {
        act(p + '/stop', {}, function (data) { return data.stopped ? 'The run is stopped. It is not continued and not tried again.' : 'The mission had no run in progress.'; });
      } } }));
    }
    buttons.push(el('button', { type: 'button', className: 'secondary', text: 'Start a new session', on: { click: async function () {
      if (!(await ui.confirmDialog('Start a new session for ' + m.displayName + '?', 'Its next run starts a new conversation. Its memory and data stay.', 'Start a new session', false))) return;
      act(p + '/new-session', {}, function () { return 'The next run of the mission starts a new session.'; });
    } } }));
    return el('section', { className: 'card', id: 'mission-manage' }, [
      el('div', { className: 'card-head' }, [
        el('h2', { className: 'name-line' }, [el('span', { text: m.displayName }), shieldOf(m)]),
      ]),
      summaryLine(m),
      el('p', { className: 'cell-text', text: m.description }),
      el('p', { className: 'muted small' }, ['Id ', el('code', { text: m.id }), '. Folder ', el('code', { text: m.folder }), ' in the root folder.']),
      m.folderNote ? el('p', { className: 'help', attrs: { role: 'status' }, text: m.folderNote.message }) : null,
      el('div', { className: 'row' }, buttons),
    ]);
  }

  /** What a save did to the folder of the mission: it moved, it waits for a run, or it cannot move. */
  function folderText(before, after) {
    if (after.folderNote) return ' ' + after.folderNote.message;
    if (before.folder !== after.folder) return ' The folder of the mission is now ' + after.folder + '.';
    return '';
  }

  function drawEdit(body, d) {
    const form = manifestForm(d.manifest, d.catalog);
    const save = el('button', { type: 'button', text: 'Save', on: { click: async function () {
      save.disabled = true;
      const r = await sendChange('/api/settings/missions/' + d.mission.id + '/edit', { manifest: form.read() });
      save.disabled = false;
      if (r.cancelled) return;
      if (!r.ok) sayFailure(r);
      else if (r.data.unchanged) say('ok', 'The form has the same values as the manifest. Nothing changed.');
      else say('ok', 'Saved. The mission is now version ' + r.data.mission.version + '. It applies from the next run.' + folderText(d.mission, r.data.mission));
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
      else say('ok', 'Saved. The mission is now version ' + r.data.mission.version + '.' + folderText(d.mission, r.data.mission) + (r.addedAllow ? ' ' + r.addedAllow + ' now runs with no approval.' : ''));
      shell.go('/settings/missions/' + d.mission.id + '/text');
    } } });
    MA.replace(body, shell.card('mission-text', 'Edit as text', [
      el('div', { className: 'field' }, [el('label', { htmlFor: 'manifest-text', text: 'manifest.yaml' }), area]),
      errors,
      el('div', { className: 'actions' }, save),
    ], { info: 'The whole manifest as YAML. The registry checks it before it is saved, and sets the version. The id cannot change.' }));
  }

  function drawShare(body, d) {
    const m = d.mission;
    const layers = layerBoxes(d, 'share-');
    const result = el('div');
    const transferResult = el('div');
    const step2Holder = el('div');
    let step2Shown = false;
    MA.replace(body, [
      shell.card('mission-share', 'Share', [
        layers.node,
        layers.own.length > 0 ? el('p', { className: 'help', text: TOOL_HELP }) : null,
        el('button', { type: 'button', text: 'Download the shared file', on: { click: async function () {
          resultLine(result, { ok: true, text: 'Writing the shared file.' });
          resultLine(result, await downloadShare(m, layers.choice(), false));
        } } }),
        result,
      ], { info: SHARE_HELP }),
      shell.card('mission-transfer', 'Transfer', [
        el('p', { className: 'help', text: TRANSFER_HELP + ' The file holds what you ticked above.' }),
        el('button', { type: 'button', className: 'secondary', text: 'Step 1: download the file for the transfer', on: { click: async function () {
          const r = await downloadShare(m, layers.choice(), true);
          resultLine(transferResult, r);
          if (r.ok && !step2Shown) {
            step2Shown = true;
            MA.replace(step2Holder, transferStep2(m, 'transfer-', function () { shell.go('/settings/missions'); }));
          }
        } } }),
        transferResult,
        step2Holder,
      ]),
    ]);
  }

  function drawDelete(body, d) {
    const m = d.mission;
    MA.replace(body, el('section', { className: 'card', id: 'mission-delete' }, deleteFacts(d).concat([
      el('button', { type: 'button', className: 'danger', text: 'Delete the mission', on: { click: function () {
        openDelete(m, function (done) { if (done) shell.go('/settings/missions'); });
      } } }),
    ])));
  }

  // ------------------------------------------------------------ access

  const ACCESS_HELP = 'Each operation of a tool is Off, Ask or Allowed for this mission. Off: the mission cannot use it. Ask: it waits for your approval each time. Allowed: it runs with no approval. A command and an action of the mission registry always ask, so Allowed is not offered for them.';
  const FOLDER_WORDS = { off: 'Off', read: 'Read', write: 'Read and write' };
  const FOLDER_HELP = 'The tool reaches only the folders given here, and what is inside them. Google gives the account access to the whole Drive: this limit is kept by this agent, on every call, not by Google. A file outside these folders looks to the mission like a file that does not exist.';
  const SUBSCRIPTION_HELP = 'Subscriptions are set in the manifest, in the tab Edit as text. Revoke on the page of the account removes them.';
  const SHORTCUT_BUTTONS = [['reads', 'All reads on'], ['changes-ask', 'All on, changes ask'], ['off', 'All off']];

  /** A part of an id that an element id may hold. */
  function idPart(text) {
    return String(text).replace(/[^a-zA-Z0-9]+/g, '-');
  }

  /** Reads one query parameter from window.location.search without throwing on bad encoding. */
  function queryParam(name) {
    const raw = String((window.location && window.location.search) || '');
    if (raw.length <= 1) return null;
    const pairs = raw.slice(1).split('&');
    for (let i = 0; i < pairs.length; i++) {
      const eq = pairs[i].indexOf('=');
      const k = eq === -1 ? pairs[i] : pairs[i].slice(0, eq);
      if (k !== name) continue;
      const v = eq === -1 ? '' : pairs[i].slice(eq + 1).replace(/[+]/g, ' ');
      try {
        return decodeURIComponent(v);
      } catch (err) {
        return v;
      }
    }
    return null;
  }

  /** Computes which tree details keys to open for ?open=<value>, and the target id to scroll to. */
  function resolveOpenParam(openValue, tree, skills) {
    const keys = {};
    let scrollKey = null;
    if (!openValue) return { keys: keys, scrollKey: null };
    if (openValue.indexOf('skill:') === 0) {
      const hasSkills = skills && (skills.library.length > 0 || skills.own.length > 0 || skills.missing.length > 0);
      if (hasSkills) {
        keys['group:skills'] = true;
        const skillName = openValue.slice('skill:'.length);
        scrollKey = skills.library.some(function (s) { return s.name === skillName; }) ? 'skill-row:' + skillName : 'group:skills';
      }
      return { keys: keys, scrollKey: scrollKey };
    }
    if (!tree) return { keys: keys, scrollKey: null };
    for (let i = 0; i < tree.integrations.items.length; i++) {
      const integ = tree.integrations.items[i];
      for (let j = 0; j < integ.accounts.length; j++) {
        const acct = integ.accounts[j];
        if (acct.key === openValue) {
          keys['group:integrations'] = true;
          keys['integration:' + integ.key] = true;
          keys['account:' + acct.key] = true;
          for (let k = 0; k < acct.blocks.length; k++) keys['tool:' + acct.blocks[k].id] = true;
          return { keys: keys, scrollKey: 'account:' + acct.key };
        }
        for (let k = 0; k < acct.blocks.length; k++) {
          if (acct.blocks[k].id === openValue) {
            keys['group:integrations'] = true;
            keys['integration:' + integ.key] = true;
            keys['account:' + acct.key] = true;
            keys['tool:' + acct.blocks[k].id] = true;
            return { keys: keys, scrollKey: 'tool:' + acct.blocks[k].id };
          }
        }
      }
    }
    const flatGroups = [
      ['group:mcp', tree.mcp.blocks],
      ['group:own', tree.own.blocks],
      ['group:builtin', tree.builtin.blocks],
    ];
    for (let g = 0; g < flatGroups.length; g++) {
      const groupKey = flatGroups[g][0];
      const blocks = flatGroups[g][1];
      for (let b = 0; b < blocks.length; b++) {
        if (blocks[b].id === openValue) {
          keys[groupKey] = true;
          keys['tool:' + blocks[b].id] = true;
          return { keys: keys, scrollKey: 'tool:' + blocks[b].id };
        }
      }
    }
    return { keys: keys, scrollKey: null };
  }

  /** The words of the result of a change of access. */
  function accessDone(toolId, data, allowed) {
    if (data.unchanged) return 'Nothing changed for ' + toolId + '.';
    const parts = ['Saved for ' + toolId + ': ' + (data.changes.length > 0 ? data.changes.join(', ') : 'no operation changed state') + '.'];
    if (data.added) parts.push('The tool is now in the list of tools of the mission.');
    if (data.removed) parts.push('Every operation is off, so the tool left the list of tools of the mission.');
    if (allowed) parts.push(allowed + ' now runs with no approval.');
    return parts.join(' ');
  }

  /**
   * The Access tab (§5.2): a tree of integrations, accounts, products, MCP servers, own tools,
   * built-in tools and skills. Each tool block shows a feature-by-level matrix and a closed
   * "Each operation" table below it. Each change saves at once and keeps open groups and focus.
   */
  async function drawAccess(body, d) {
    loading(body);
    const r = await MA.api('GET', '/api/settings/missions/' + encodeURIComponent(d.mission.id) + '/access');
    if (!r.ok) {
      MA.replace(body, el('p', { className: 'error', attrs: { role: 'alert' }, text: MA.errorText(r) }));
      return;
    }
    const initial = resolveOpenParam(queryParam('open'), r.data.access.tree, r.data.skills);
    const viewState = { open: initial.keys, nodes: {} };
    showAccess(body, d, r.data.access, null, r.data.skills, viewState, null, initial.scrollKey);
  }

  function showAccess(body, d, access, result, skills, viewState, focusId, scrollKey) {
    const state = viewState || { open: {}, nodes: {} };
    // Record which details elements are currently open before replacing the DOM.
    for (const k of Object.keys(state.nodes)) {
      if (state.nodes[k].open) state.open[k] = true;
      else delete state.open[k];
    }
    state.nodes = {};
    const scrollTargets = {};
    const focusTargets = {};

    const m = d.mission;
    const path = '/api/settings/missions/' + m.id + '/access';

    function trackFocus(node) {
      if (node && node.id) focusTargets[node.id] = node;
      return node;
    }

    function detailsBox(key, className, summaryChildren, contentChildren, id) {
      const box = el('details', {
        id: id || undefined,
        className: className,
        open: !!state.open[key],
        attrs: { 'data-tree-key': key },
      }, [
        el('summary', { className: 'access-summary' }, summaryChildren),
        el('div', { className: 'access-body' }, contentChildren),
      ]);
      state.nodes[key] = box;
      scrollTargets[key] = box;
      return box;
    }

    function countBadge(onCount, totalCount) {
      return el('span', {
        className: onCount > 0 ? 'access-count' : 'access-count muted',
        text: onCount + ' of ' + totalCount + ' on',
      });
    }

    async function send(toolId, payload, controlId) {
      const res = await sendChange(path, Object.assign({ toolId: toolId }, payload));
      if (res.cancelled) return showAccess(body, d, access, null, skills, state, controlId, null);
      if (!res.ok) {
        const f = failText(res);
        return showAccess(body, d, access, { kind: 'bad', text: f.text, list: f.list }, skills, state, controlId, null);
      }
      showAccess(body, d, res.data.access, { kind: 'ok', text: accessDone(toolId, res.data, res.addedAllow) }, res.data.skills || skills, state, controlId, null);
    }

    /** Switches a skill of the library On or Off, or copies an own skill to the library. */
    async function sendSkill(url, payload, done, controlId) {
      const res = await MA.api('POST', url, payload);
      if (!res.ok) {
        const f = failText(res);
        return showAccess(body, d, access, { kind: 'bad', text: f.text, list: f.list }, skills, state, controlId, null);
      }
      showAccess(body, d, access, { kind: 'ok', text: done(res.data) }, res.data.skills || skills, state, controlId, null);
    }

    function skillsGroup() {
      if (!skills) return null;
      if (skills.library.length === 0 && skills.own.length === 0 && skills.missing.length === 0) return null;
      const locked = skills.locked !== null;
      const onCount = skills.library.filter(function (s) { return s.on; }).length;
      const rows = skills.library.map(function (s, i) {
        const select = trackFocus(el('select', { id: 'access-skill-' + i, disabled: locked || (s.problems.length > 0 && !s.on), attrs: { 'aria-label': 'Access of ' + m.displayName + ' to the skill ' + s.name } }, [
          el('option', { value: 'off', text: 'Off', selected: !s.on }),
          el('option', { value: 'on', text: 'On', selected: s.on }),
        ]));
        select.addEventListener('change', function () {
          const on = select.value === 'on';
          sendSkill('/api/settings/missions/' + m.id + '/skills', { skill: s.name, on: on }, function (data) {
            if (!data.changed) return 'Nothing changed for the skill ' + s.name + '.';
            return 'The skill ' + s.name + ' is ' + (on ? 'on' : 'off') + '. The mission is now version ' + data.mission.version + '. It applies at once, also to a run in progress.';
          }, select.id);
        });
        const tr = el('tr', { id: 'access-skill-row-' + idPart(s.name) }, [
          td([el('label', { htmlFor: 'access-skill-' + i }, shell.link('/settings/library/skills/' + s.name, s.name, 'strong-link'))]),
          td([el('span', { className: 'cell-text', text: s.description || '' }), s.problems.length > 0 ? el('div', { className: 'cell-text small error', text: 'Not valid: ' + s.problems.join(' ') }) : null]),
          td(select),
        ]);
        scrollTargets['skill-row:' + s.name] = tr;
        return tr;
      });
      const own = skills.own.map(function (name) {
        const btn = trackFocus(el('button', {
          id: 'access-own-skill-copy-' + idPart(name),
          type: 'button',
          className: 'quiet',
          text: 'Copy to the library',
          attrs: { 'aria-label': 'Copy the skill ' + name + ' to the library' },
          on: { click: function () {
            sendSkill('/api/settings/missions/' + m.id + '/skills/copy', { skill: name }, function () {
              return 'The skill ' + name + ' is copied to the library. The mission keeps its own copy. No mission has the copy in the library: switch it on in the Access tab of each mission that may use it.';
            }, btn.id);
          } },
        }));
        return el('li', null, [el('code', { text: name }), ' ', btn]);
      });
      const countNode = skills.library.length > 0
        ? countBadge(onCount, skills.library.length)
        : el('span', { className: 'access-count muted', text: skills.own.length + ' own' });
      return detailsBox('group:skills', 'access-group access-tree-top', [
        MA.itemIcon('skill', '', { className: 'access-icon' }),
        el('span', { className: 'access-title', text: 'Skills' }),
        countNode,
      ], [
        skills.locked ? el('p', { className: 'help', text: skills.locked }) : null,
        rows.length === 0 ? el('p', { className: 'muted', text: 'The library has no skill. Add one in Library, Skills.' }) : ui.listTable([{ text: 'Skill' }, { text: 'Description' }, { text: 'Access' }], rows),
        skills.missing.length > 0 ? el('p', { className: 'help', attrs: { role: 'status' }, text: 'The manifest lists skills that the library does not have, so the runs go on without them: ' + skills.missing.join(', ') + '.' }) : null,
        ui.headingInfo('h4', 'Its own skills', 'The skills in the folder skills/ of the mission. It always has them. Copy one to the library to give it to other missions.'),
        own.length === 0 ? el('p', { className: 'muted', text: 'None.' }) : el('ul', { className: 'facts' }, own),
      ], 'access-skills');
    }

    function operationRow(t, o) {
      const key = idPart(t.id) + '-' + idPart(o.action);
      const locked = access.locked !== null || t.locked !== null;
      const select = trackFocus(el('select', { id: 'access-' + key, disabled: locked, attrs: { 'aria-label': 'Access of ' + m.displayName + ' to ' + t.id + ' ' + o.action } }));
      const states = o.alwaysAsks ? ['off', 'ask'] : ['off', 'ask', 'allowed'];
      states.forEach(function (st) {
        const opt = el('option', { value: st, text: STATE_WORDS[st] });
        if (o.state === st) opt.selected = true;
        select.appendChild(opt);
      });
      select.addEventListener('change', function () { send(t.id, { changes: [{ action: o.action, state: select.value }] }, select.id); });
      let noteNode = null;
      if (o.state === 'ask') {
        const note = trackFocus(el('input', { id: 'access-note-' + key, type: 'text', value: o.note || '', disabled: locked, placeholder: 'The sentence shown in the approval request', attrs: { 'aria-label': 'Note of ' + o.action } }));
        const saveBtn = trackFocus(el('button', { id: 'access-note-save-' + key, type: 'button', className: 'secondary', text: 'Save the note', disabled: locked, on: { click: function () {
          send(t.id, { changes: [{ action: o.action, state: 'ask', note: note.value.trim() }] }, saveBtn.id);
        } } }));
        noteNode = el('div', { className: 'row input-row' }, [note, saveBtn]);
      }
      const facts = [
        o.effect === 'change' ? 'Changes something.' : 'Reads.',
        o.alwaysAsks ? 'Always asks when it is on.' : null,
        o.denied ? 'Off by a gate:deny in the manifest.' : null,
      ].filter(function (x) { return x !== null; }).join(' ');
      return el('tr', null, [
        td([el('label', { htmlFor: 'access-' + key }, el('strong', { text: o.label })), el('div', { className: 'muted small' }, el('code', { text: o.action }))]),
        td(el('span', { className: 'cell-text', text: facts })),
        td([select, noteNode]),
      ]);
    }

    /**
     * The Folders block of a Drive tool (§A.6): each folder of the account with Off, Read or Read and
     * write for this mission. Read and write is offered only where the account allows it. Each change
     * is saved at once and applies to the next call of the tool, also in a run in progress.
     */
    function foldersBlock(t, locked) {
      if (!t.folders) return null;
      const rows = t.folders.map(function (f) {
        const key = idPart(t.id) + '-' + idPart(f.key);
        const levels = f.allowed === 'write' ? ['off', 'read', 'write'] : f.allowed === 'read' ? ['off', 'read'] : ['off'];
        if (levels.indexOf(f.mission) < 0) levels.push(f.mission);
        const select = trackFocus(el('select', { id: 'folder-' + key, disabled: locked || !t.listed, attrs: { 'aria-label': 'Level of ' + m.displayName + ' on the folder ' + f.key } },
          levels.map(function (l) { return el('option', { value: l, text: FOLDER_WORDS[l], selected: f.mission === l }); })));
        select.addEventListener('change', async function () {
          const folders = {};
          folders[f.key] = select.value;
          const res = await MA.api('POST', '/api/settings/missions/' + m.id + '/folders', { toolId: t.id, folders: folders });
          if (!res.ok) {
            const fail = failText(res);
            return showAccess(body, d, access, { kind: 'bad', text: fail.text, list: fail.list }, skills, state, select.id, null);
          }
          const text = res.data.unchanged ? 'Nothing changed for the folders of ' + t.id + '.' : 'Saved the folders of ' + t.id + ': ' + res.data.changes.join(', ') + '. It applies to the next call of the tool, also in a run in progress.';
          showAccess(body, d, res.data.access, { kind: 'ok', text: text }, res.data.skills || skills, state, select.id, null);
        });
        const note = f.allowed === 'off' ? 'The account no longer has this folder: the mission reaches nothing in it.' : f.why ? 'Now ' + FOLDER_WORDS[f.applies] + ': ' + f.why + '.' : '';
        return el('tr', null, [
          td([el('label', { htmlFor: 'folder-' + key }, el('strong', { text: f.key })), f.name ? el('div', { className: 'muted small cell-text', text: f.name }) : null]),
          td(el('span', { className: 'cell-text', text: 'The account allows ' + FOLDER_WORDS[f.allowed] + '.' + (note ? ' ' + note : '') })),
          td(select),
        ]);
      });
      return el('div', { className: 'access-folders', id: 'access-folders-' + idPart(t.id) }, [
        ui.headingInfo('h5', 'Folders', FOLDER_HELP),
        !t.listed ? el('p', { className: 'help', text: 'Switch on an operation of the tool first, then give the mission folders.' }) : null,
        rows.length === 0 ? el('p', { className: 'muted', text: 'The account lists no folder. Add folders on the page of the account, in Edit.' })
          : ui.listTable([{ text: 'Folder' }, { text: 'The account' }, { text: 'This mission' }], rows),
      ]);
    }

    /** Breaks a name only after an underscore using wbr elements. */
    function breakableName(text) {
      const segs = String(text || '').split('_');
      const out = [];
      segs.forEach(function (seg, i) {
        if (i < segs.length - 1) {
          out.push(seg + '_');
          out.push(el('wbr'));
        } else if (seg !== '') {
          out.push(seg);
        }
      });
      return out;
    }

    /** Renders operation labels separated by ", ", breaking inside a name only after "_". */
    function opNamesContent(ops) {
      const out = [];
      ops.forEach(function (o, i) {
        if (i > 0) out.push(', ');
        Array.prototype.push.apply(out, breakableName(o.label));
      });
      return out;
    }

    function matrixTable(t, locked) {
      if (t.levels.length === 0 || t.rows.length === 0) {
        return el('p', { className: 'muted', text: 'The tool declares no operation.' });
      }
      const headCells = [el('th', { text: 'Feature' })].concat(t.levels.map(function (lv) {
        return el('th', null, el('span', { className: 'access-col-head' }, [
          el('span', { text: lv.label }),
          MA.info(lv.info, { label: 'About ' + lv.label }),
        ]));
      }));
      const bodyRows = t.rows.map(function (row) {
        const rowCells = [el('th', { className: 'access-feature-cell', attrs: { 'data-feature': row.feature } }, breakableName(row.feature))];
        t.levels.forEach(function (lv) {
          const cell = row.cells[lv.id];
          if (!cell) {
            rowCells.push(el('td', { className: 'access-matrix-cell access-matrix-empty' }, el('span', { className: 'sr-only', text: 'No operation' })));
            return;
          }
          const cellId = 'matrix-' + idPart(t.id) + '-' + idPart(row.feature) + '-' + lv.id;
          const ariaName = m.displayName + ', ' + t.product + ', ' + row.feature + ', ' + lv.label;
          if (!cell.available) {
            const disabledSelect = el('select', { id: cellId, disabled: true, attrs: { 'aria-label': ariaName } }, [
              el('option', { value: 'off', text: 'Off', selected: true }),
            ]);
            rowCells.push(el('td', { className: 'access-matrix-cell access-matrix-unavailable' }, [
              disabledSelect,
              cell.operations.length > 0 ? el('div', { className: 'access-cell-ops muted small' }, opNamesContent(cell.operations)) : null,
              el('div', { className: 'access-cell-why muted small', text: 'Not available' }),
            ]));
            return;
          }
          const availOps = cell.operations.filter(function (o) { return o.available; });
          const select = trackFocus(el('select', { id: cellId, disabled: locked, attrs: { 'aria-label': ariaName } }));
          if (cell.state === 'mixed') {
            select.appendChild(el('option', { value: 'mixed', text: 'Mixed', selected: true, disabled: true }));
          }
          const states = cell.alwaysAsks ? ['off', 'ask'] : ['off', 'ask', 'allowed'];
          states.forEach(function (st) {
            const opt = el('option', { value: st, text: STATE_WORDS[st] });
            if (cell.state === st) opt.selected = true;
            select.appendChild(opt);
          });
          select.addEventListener('change', function () {
            if (select.value === 'mixed') return;
            const changes = availOps.map(function (o) { return { action: o.action, state: select.value }; });
            send(t.id, { changes: changes }, select.id);
          });
          rowCells.push(el('td', { className: 'access-matrix-cell' }, [
            select,
            availOps.length > 0 ? el('div', { className: 'access-cell-ops muted small' }, opNamesContent(availOps)) : null,
          ]));
        });
        return el('tr', null, rowCells);
      });
      const tableClass = 'list access-matrix access-matrix-cols-' + t.levels.length;
      return el('div', { className: 'table-wrap access-matrix-wrap' }, el('table', { className: tableClass }, [
        el('thead', null, el('tr', null, headCells)),
        el('tbody', null, bodyRows),
      ]));
    }

    function toolBlock(t) {
      const locked = access.locked !== null || t.locked !== null;
      const shortcuts = locked || t.operations.length === 0 ? null : el('div', { className: 'row access-shortcuts' }, SHORTCUT_BUTTONS.map(function (b) {
        const btn = trackFocus(el('button', {
          id: 'shortcut-' + idPart(t.id) + '-' + b[0],
          type: 'button',
          className: 'secondary',
          text: b[1],
          attrs: { 'aria-label': b[1] + ' for ' + t.product + ' (' + t.id + ')' },
          on: { click: function () { send(t.id, { shortcut: b[0] }, btn.id); } },
        }));
        return btn;
      }));
      const eachOp = t.operations.length === 0 ? null : detailsBox('each:' + t.id, 'access-each-op', [
        el('span', { text: 'Each operation' }),
      ], [
        ui.listTable([{ text: 'Operation' }, { text: 'What it does' }, { text: 'Access' }], t.operations.map(function (o) { return operationRow(t, o); })),
      ], 'access-each-' + idPart(t.id));
      return detailsBox('tool:' + t.id, 'access-tool access-tree-block', [
        MA.itemIcon(t.iconKind, t.id, { className: 'access-icon' }),
        el('span', { className: 'access-title', text: t.product }),
        el('code', { className: 'access-tool-id', text: t.id }),
        countBadge(t.onCount, t.totalCount),
        t.blockedShort ? el('span', { className: 'badge warn access-blocked', text: t.blockedShort }) : null,
      ], [
        t.link ? el('p', { className: 'muted small access-item-link' }, shell.link(t.link, 'Open in Library')) : null,
        t.blocked ? el('p', { className: 'help', attrs: { role: 'status' }, text: t.blocked }) : null,
        t.locked ? el('p', { className: 'help', text: t.locked }) : null,
        shortcuts,
        t.unavailableNotice ? el('p', { className: 'help access-level-notice' }, [
          t.unavailableNotice.text,
          t.unavailableNotice.link && t.unavailableNotice.linkText ? ' ' : null,
          t.unavailableNotice.link && t.unavailableNotice.linkText ? shell.link(t.unavailableNotice.link, t.unavailableNotice.linkText) : null,
        ]) : null,
        matrixTable(t, locked),
        foldersBlock(t, locked),
        eachOp,
      ], 'access-tool-' + idPart(t.id));
    }

    function accountGroup(acct) {
      const subs = acct.subscriptions.length === 0 ? null : el('div', { className: 'access-subscriptions' }, [
        el('div', { className: 'access-subscriptions-head' }, [
          el('span', { className: 'muted small', text: 'Subscriptions' }),
          MA.info(SUBSCRIPTION_HELP, { label: 'About subscriptions' }),
        ]),
        el('ul', { className: 'facts' }, acct.subscriptions.map(function (s) {
          return el('li', { text: s.text });
        })),
      ]);
      return detailsBox('account:' + acct.key, 'access-tree-account', [
        el('span', { className: 'access-title', text: acct.label }),
        countBadge(acct.onCount, acct.totalCount),
      ], acct.blocks.map(toolBlock).concat([subs]), 'access-account-' + idPart(acct.key));
    }

    function integrationGroup(integ) {
      return detailsBox('integration:' + integ.key, 'access-tree-integration', [
        MA.itemIcon(integ.key, '', { className: 'access-icon' }),
        el('span', { className: 'access-title', text: integ.title }),
        countBadge(integ.onCount, integ.totalCount),
      ], integ.accounts.map(accountGroup), 'access-integration-' + integ.key);
    }

    const tree = access.tree;
    const topNodes = [];
    if (tree && tree.integrations.items.length > 0) {
      topNodes.push(detailsBox('group:integrations', 'access-group access-tree-top', [
        el('span', { className: 'access-title', text: 'Integrations' }),
        countBadge(tree.integrations.onCount, tree.integrations.totalCount),
      ], tree.integrations.items.map(integrationGroup), 'access-group-integrations'));
    }
    if (tree && tree.mcp.blocks.length > 0) {
      topNodes.push(detailsBox('group:mcp', 'access-group access-tree-top', [
        MA.itemIcon('mcp', '', { className: 'access-icon' }),
        el('span', { className: 'access-title', text: 'MCP servers' }),
        countBadge(tree.mcp.onCount, tree.mcp.totalCount),
      ], tree.mcp.blocks.map(toolBlock), 'access-group-mcp'));
    }
    if (tree && tree.own.blocks.length > 0) {
      topNodes.push(detailsBox('group:own', 'access-group access-tree-top', [
        MA.itemIcon('tool', '', { className: 'access-icon' }),
        el('span', { className: 'access-title', text: 'Tools' }),
        countBadge(tree.own.onCount, tree.own.totalCount),
      ], tree.own.blocks.map(toolBlock), 'access-group-own'));
    }
    if (tree && tree.builtin.blocks.length > 0) {
      topNodes.push(detailsBox('group:builtin', 'access-group access-tree-top', [
        MA.itemIcon('tool', '', { className: 'access-icon' }),
        el('span', { className: 'access-title', text: 'Built-in tools' }),
        countBadge(tree.builtin.onCount, tree.builtin.totalCount),
      ], tree.builtin.blocks.map(toolBlock), 'access-group-builtin'));
    }
    const skillNode = skillsGroup();
    if (skillNode) topNodes.push(skillNode);
    if (access.unknown.length > 0) {
      topNodes.push(detailsBox('group:unknown', 'access-group access-tree-top', [
        el('span', { className: 'access-title', text: 'Listed, but not here now' }),
        el('span', { className: 'access-count muted', text: String(access.unknown.length) }),
      ], [
        el('p', { className: 'help', text: 'The manifest lists these tools, and this agent does not have them now: an own tool that waits for a restart, an MCP server that is not connected, or a tool that was removed. Every operation of them is off.' }),
        el('ul', null, access.unknown.map(function (u) { return el('li', null, el('code', { text: u.id })); })),
      ], 'access-unknown'));
    }

    MA.replace(body, shell.card('mission-access', 'Access', [
      access.locked ? el('div', { className: 'banner warn', attrs: { role: 'status' } }, access.locked) : null,
      result ? el('div', { className: 'banner ' + result.kind, attrs: { role: result.kind === 'bad' ? 'alert' : 'status' } }, [
        el('span', { text: result.text }),
        result.list && result.list.length > 0 ? el('ul', null, result.list.map(function (x) { return el('li', { text: x }); })) : null,
      ]) : null,
      topNodes.length === 0 ? el('p', { className: 'muted', text: 'The library has no tool that this mission may be given.' }) : el('div', { className: 'access-tree' }, topNodes),
    ], { info: ACCESS_HELP }));

    if (focusId && focusTargets[focusId] && typeof focusTargets[focusId].focus === 'function') {
      focusTargets[focusId].focus();
    }
    if (scrollKey && scrollTargets[scrollKey] && typeof scrollTargets[scrollKey].scrollIntoView === 'function') {
      scrollTargets[scrollKey].scrollIntoView();
    }
  }

  // ------------------------------------------------------------ the section

  window.MAS.sections.missions = {
    title: 'Missions',
    description: 'Add, change and manage the missions of the agent. You act in person here: no model takes part and no approval is asked. A change applies from the next run.',
    mount: function (node, rest, s) {
      shell = s;
      if (rest.length === 0) drawList(node);
      else if (rest[0] === 'new') {
        if (shell.crumbs) shell.crumbs([{ text: 'New' }]);
        drawAdd(node);
      } else drawMission(node, rest[0], rest[1] || 'edit');
    },
  };
})();
`;
