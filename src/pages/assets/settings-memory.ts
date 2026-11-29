/**
 * The browser code of the Memory section of the Settings page (§5.3). It edits core memory, and
 * shows and changes the notes of each mission with their index lines: add, edit, delete, archive,
 * restore, share and move one, share all of them, and clear them. A note can hold text that came
 * from outside, so every text of a note is set with `textContent` through `MA.el`, and a text box
 * gets it as its value. Nothing of a note is read as markup.
 * The text below is JavaScript, not TypeScript, and has no backtick.
 */
export const SETTINGS_MEMORY_JS = `'use strict';
(function () {
  const el = MA.el;
  let shell = null;
  let message = null;

  function say(kind, text) {
    message = { kind: kind, text: text };
  }

  function messageNode() {
    if (!message) return null;
    const m = message;
    return el('div', { className: 'banner ' + m.kind, attrs: { role: m.kind === 'bad' ? 'alert' : 'status' } }, el('span', { text: m.text }));
  }

  function errorNode(r) {
    return el('p', { className: 'error', attrs: { role: 'alert' }, text: MA.errorText(r) });
  }

  function badge(text, kind) {
    return el('span', { className: 'badge ' + (kind || ''), text: text });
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

  /** The size of an index against its two limits. */
  function indexSize(m, limits) {
    return m.indexLines + ' of ' + limits.indexMaxLines + ' lines, ' + MA.bytes(m.indexBytes) + ' of ' + MA.bytes(limits.indexMaxBytes);
  }

  function countLines(text) {
    const t = String(text).replace(/\\s+$/, '');
    return t === '' ? 0 : t.split('\\n').length;
  }

  // ------------------------------------------------------------ the list and core memory

  async function drawList(node) {
    loading(node);
    const r = await MA.api('GET', '/api/settings/memory');
    if (!r.ok) {
      MA.replace(node, el('p', { className: 'error', text: MA.errorText(r) }));
      return;
    }
    const d = r.data;
    const out = [messageNode(), coreCard(d.core, function () { drawList(node); })];
    const rows = d.missions.map(function (m) {
      return el('tr', null, [
        td(shell.link('/settings/memory/' + m.id, m.name, 'strong-link')),
        td(String(m.notes), 'num'),
        td(el('div', null, [indexSize(m, d.limits), m.near ? ' ' : null, m.near ? badge('near its limit', 'warn') : null])),
        td(m.running ? badge('run in progress', '') : el('span', { className: 'muted', text: 'no run' })),
      ]);
    });
    out.push(el('section', { className: 'card' }, [
      el('h2', { text: 'The memory of each mission' }),
      el('p', { className: 'help', text: 'Each mission keeps notes in its memory folder, and one index, MEMORY.md, with one line for each note. The model reads the index at the start of each run, and a note when it needs it.' }),
      table([{ text: 'Mission' }, { text: 'Notes', num: true }, { text: 'Index' }, { text: 'Run' }], rows),
    ]));
    MA.replace(node, out);
    message = null;
  }

  function coreCard(core, redraw) {
    const box = el('textarea', { id: 'core-text', rows: 12, value: core.text, spellcheck: false });
    const count = el('p', { className: 'help' });
    const result = el('div');
    function update() {
      const n = countLines(box.value);
      const long = String(box.value).split('\\n').filter(function (l) { return l.length > core.maxLineChars; }).length;
      count.textContent = n + ' of ' + core.maxLines + ' lines. A line has at most ' + core.maxLineChars + ' characters.' + (long > 0 ? ' ' + long + ' line(s) are too long.' : '');
      count.className = n > core.maxLines || long > 0 ? 'error' : 'help';
    }
    box.addEventListener('input', update);
    update();
    const save = el('button', { type: 'button', text: 'Save core memory', on: { click: async function () {
      save.disabled = true;
      const r = await MA.api('POST', '/api/settings/memory/core', { text: box.value });
      save.disabled = false;
      if (!r.ok) {
        MA.replace(result, errorNode(r));
        return;
      }
      say('ok', 'Core memory is saved. Every mission reads it from its next run.');
      redraw();
    } } });
    return shell.card('memory-core', 'Core memory', [
      el('p', { className: 'help', text: 'Facts that every mission needs. Every run of every mission reads them. Keep only facts that are true for all missions.' }),
      el('div', { className: 'field' }, [el('label', { htmlFor: 'core-text', text: 'core/memory.md' }), box, count]),
      result,
      el('div', { className: 'actions' }, save),
    ]);
  }

  // ------------------------------------------------------------ one mission

  async function drawMission(node, id) {
    loading(node);
    const r = await MA.api('GET', '/api/settings/memory/' + encodeURIComponent(id));
    if (!r.ok) {
      MA.replace(node, [el('p', null, shell.link('/settings/memory', 'Back to the memory', 'quiet-link')), el('p', { className: 'error', text: MA.errorText(r) })]);
      return;
    }
    const d = r.data;
    const m = d.mission;
    const redraw = function () { drawMission(node, id); };
    const editor = el('div');
    const out = [
      el('p', null, shell.link('/settings/memory', 'Back to the memory', 'quiet-link')),
      messageNode(),
    ];
    if (m.running) {
      out.push(el('div', { className: 'banner warn', attrs: { role: 'status' } }, m.name + ' has a run in progress, and the model may be writing its memory now. The page changes nothing until the run ends.'));
    }
    out.push(shell.card('memory-index', 'The index of ' + m.name, [
      el('p', null, [indexSize(m, d.limits), m.near ? ' ' : null, m.near ? badge('near its limit', 'warn') : null]),
      m.near ? el('p', { className: 'help', text: 'The index is near its limit. Archive or delete notes that are no longer useful, so the model reads less on each run.' }) : null,
      d.memory.index.text !== '' ? el('details', null, [el('summary', { text: 'MEMORY.md as it is' }), el('pre', { className: 'log', text: d.memory.index.text })]) : el('p', { className: 'muted', text: 'The index is empty.' }),
      d.memory.otherLines.length > 0 ? el('p', { className: 'help', text: d.memory.otherLines.length + ' line(s) of the index link to no note of the folder.' }) : null,
    ], m.near ? { kind: 'warn', text: 'near its limit' } : null));
    out.push(notesCard(d, editor, redraw));
    out.push(editor);
    if (d.memory.archived.length > 0) out.push(archivedCard(d, redraw));
    out.push(manageCard(d, redraw));
    MA.replace(node, out);
    message = null;
  }

  function notesCard(d, editor, redraw) {
    const m = d.mission;
    const base = '/api/settings/memory/' + m.id + '/notes/';
    const result = el('div');
    async function act(path, body, done) {
      const r = await MA.api('POST', base + path, body);
      if (!r.ok) {
        MA.replace(result, errorNode(r));
        return;
      }
      say('ok', done);
      redraw();
    }
    const rows = d.memory.notes.map(function (n) {
      const buttons = [
        el('button', { type: 'button', className: 'quiet', text: 'Read and edit', on: { click: function () { drawEditor(editor, d, n, redraw); } } }),
        el('button', { type: 'button', className: 'quiet', text: 'Download', on: { click: async function () {
          const r = await MA.api('POST', base + 'share', { file: n.file }, { file: true });
          if (!r.ok) {
            MA.replace(result, errorNode(r));
            return;
          }
          MA.download(n.file, r.file, 'text/markdown');
        } } }),
        el('button', { type: 'button', className: 'quiet', text: 'Archive', on: { click: function () {
          act('archive', { file: n.file }, 'The note ' + n.file + ' is archived. It left the index, and the model does not see it.');
        } } }),
        el('button', { type: 'button', className: 'quiet', text: 'Delete', on: { click: function () {
          if (!window.confirm('Delete the note ' + n.file + ' and its index line?')) return;
          act('delete', { file: n.file }, 'The note ' + n.file + ' is deleted, with its index line.');
        } } }),
      ];
      if (d.others.length > 0) {
        const to = el('select', { id: 'move-' + n.file, title: 'Move to' }, d.others.map(function (o) { return el('option', { value: o.id, text: o.name }); }));
        buttons.push(el('span', { className: 'row' }, [to, el('button', { type: 'button', className: 'quiet', text: 'Move', on: { click: function () {
          act('transfer', { file: n.file, to: to.value }, 'The note ' + n.file + ' is moved with its index line.');
        } } })]));
      }
      return el('tr', null, [
        td(el('div', null, [el('code', { text: n.file }), n.header && n.header.name ? el('div', { className: 'small', text: n.header.name }) : null])),
        td(n.indexLine === null ? el('span', { className: 'muted', text: 'no index line' }) : el('div', { className: 'cell-text small', text: n.indexLine })),
        td(MA.bytes(n.size), 'num'),
        td(el('div', { className: 'row' }, buttons)),
      ]);
    });
    return el('section', { className: 'card', id: 'memory-notes' }, [
      el('div', { className: 'card-head' }, [
        el('h2', { text: 'Notes' }),
        el('button', { type: 'button', className: 'secondary', text: 'Add a note', on: { click: function () { drawEditor(editor, d, null, redraw); } } }),
      ]),
      el('p', { className: 'help', text: 'A note can hold text that came from outside, such as a web page that a run read. The page shows it as text only.' }),
      rows.length === 0 ? el('p', { className: 'muted', text: 'No note yet.' }) : table([{ text: 'Note' }, { text: 'Index line' }, { text: 'Size', num: true }, { text: '' }], rows),
      result,
    ]);
  }

  /** The form of one note. For a new note: the header fields and the text. For a note: its whole text and its index line. */
  async function drawEditor(editor, d, note, redraw) {
    const m = d.mission;
    const base = '/api/settings/memory/' + m.id + '/notes/';
    const result = el('div');
    if (note === null) {
      const file = el('input', { id: 'note-file', type: 'text', placeholder: 'project_launch.md', autocomplete: 'off', spellcheck: false });
      const name = el('input', { id: 'note-name', type: 'text', autocomplete: 'off' });
      const description = el('input', { id: 'note-description', type: 'text', autocomplete: 'off' });
      const type = el('select', { id: 'note-type' }, d.types.map(function (t) { return el('option', { value: t, text: t }); }));
      const body = el('textarea', { id: 'note-body', rows: 8 });
      const save = el('button', { type: 'button', text: 'Add the note', on: { click: async function () {
        const r = await MA.api('POST', base + 'add', { file: file.value.trim(), name: name.value, description: description.value, type: type.value, body: body.value });
        if (!r.ok) {
          MA.replace(result, errorNode(r));
          return;
        }
        say('ok', 'The note ' + r.data.file + ' is added, with its line in the index.');
        redraw();
      } } });
      MA.replace(editor, shell.card('note-editor', 'A new note', [
        el('p', { className: 'help', text: 'The page writes the note with the header that the model writes: its name, a one-line description and its type. It adds one line to the index, with a link to the note. A note has at most ' + MA.bytes(d.limits.maxNoteBytes) + '.' }),
        el('div', { className: 'field' }, [el('label', { htmlFor: 'note-file', text: 'File name, ending in .md' }), file]),
        el('div', { className: 'field' }, [el('label', { htmlFor: 'note-name', text: 'Name' }), name]),
        el('div', { className: 'field' }, [el('label', { htmlFor: 'note-description', text: 'One-line description, also used in the index line' }), description]),
        el('div', { className: 'field' }, [el('label', { htmlFor: 'note-type', text: 'Type' }), type]),
        el('div', { className: 'field' }, [el('label', { htmlFor: 'note-body', text: 'Text' }), body]),
        result,
        el('div', { className: 'actions' }, save),
      ]));
      return;
    }
    MA.replace(editor, el('p', { className: 'muted', text: 'Loading the note.' }));
    const r = await MA.api('GET', '/api/settings/memory/' + m.id + '/note?file=' + encodeURIComponent(note.file));
    if (!r.ok) {
      MA.replace(editor, errorNode(r));
      return;
    }
    const text = el('textarea', { id: 'note-text', rows: 14, value: r.data.text, spellcheck: false });
    const line = el('input', { id: 'note-line', type: 'text', value: r.data.indexLine || ('- [' + note.file.replace(/\\.md$/, '') + '](' + note.file + ')'), autocomplete: 'off', spellcheck: false });
    const save = el('button', { type: 'button', text: 'Save the note', on: { click: async function () {
      const s = await MA.api('POST', base + 'edit', { file: note.file, text: text.value, indexLine: line.value });
      if (!s.ok) {
        MA.replace(result, errorNode(s));
        return;
      }
      say('ok', 'The note ' + note.file + ' and its index line are saved.');
      redraw();
    } } });
    MA.replace(editor, shell.card('note-editor', note.file, [
      el('div', { className: 'field' }, [el('label', { htmlFor: 'note-text', text: 'The whole text of the note' }), text]),
      el('div', { className: 'field' }, [el('label', { htmlFor: 'note-line', text: 'Its line in the index. It must link to ' + note.file + '.' }), line]),
      result,
      el('div', { className: 'actions' }, save),
    ]));
  }

  function archivedCard(d, redraw) {
    const m = d.mission;
    const result = el('div');
    const rows = d.memory.archived.map(function (a) {
      return el('tr', null, [
        td(el('code', { text: a.file })),
        td(a.indexLine === null ? el('span', { className: 'muted', text: 'no index line' }) : el('div', { className: 'cell-text small', text: a.indexLine })),
        td(MA.time(a.archivedAt)),
        td(el('div', { className: 'row' }, [
          el('button', { type: 'button', className: 'quiet', text: 'Restore', on: { click: async function () {
            const r = await MA.api('POST', '/api/settings/memory/' + m.id + '/notes/restore', { file: a.file });
            if (!r.ok) {
              MA.replace(result, errorNode(r));
              return;
            }
            say('ok', 'The note ' + a.file + ' is restored, with its index line.');
            redraw();
          } } }),
          el('button', { type: 'button', className: 'quiet', text: 'Delete', on: { click: async function () {
            if (!window.confirm('Delete the archived note ' + a.file + '?')) return;
            const r = await MA.api('POST', '/api/settings/memory/' + m.id + '/notes/archived/delete', { file: a.file });
            if (!r.ok) {
              MA.replace(result, errorNode(r));
              return;
            }
            say('ok', 'The archived note ' + a.file + ' is deleted.');
            redraw();
          } } }),
        ])),
      ]);
    });
    return el('section', { className: 'card', id: 'memory-archived' }, [
      el('h2', { text: 'Archived notes' }),
      el('p', { className: 'help', text: 'These notes are in archive/ of the root folder. No run can read them. Restore one to put it and its index line back.' }),
      table([{ text: 'Note' }, { text: 'Index line' }, { text: 'Archived' }, { text: '' }], rows),
      result,
    ]);
  }

  function manageCard(d, redraw) {
    const m = d.mission;
    const result = el('div');
    const typed = el('input', { id: 'clear-name', type: 'text', autocomplete: 'off', spellcheck: false });
    return el('section', { className: 'card', id: 'memory-manage' }, [
      el('h2', { text: 'Manage' }),
      el('p', { className: 'help', text: 'Share writes every file of the memory folder to one file, which the browser downloads. The memory also goes with the mission when you share the mission in Missions.' }),
      el('button', { type: 'button', className: 'secondary', text: 'Download the whole memory', on: { click: async function () {
        const r = await MA.api('POST', '/api/settings/memory/' + m.id + '/share', {}, { file: true });
        if (!r.ok) {
          MA.replace(result, errorNode(r));
          return;
        }
        let name = 'memory.json';
        try {
          name = decodeURIComponent(r.headers.get('X-Memory-File-Name') || '') || name;
        } catch (err) {
          name = 'memory.json';
        }
        MA.download(name, r.file, 'application/json');
        MA.replace(result, el('p', { className: 'good', attrs: { role: 'status' }, text: 'The browser saves ' + name + '.' }));
      } } }),
      el('h3', { text: 'Clear the memory' }),
      el('p', { className: 'help', text: 'Deletes every file in the memory folder of the mission and leaves an empty index. The archived notes stay.' }),
      el('div', { className: 'field' }, [el('label', { htmlFor: 'clear-name', text: 'Type the name of the mission, ' + m.name + ', to clear its memory' }), typed]),
      el('button', { type: 'button', className: 'danger', text: 'Clear the memory', on: { click: async function () {
        const r = await MA.api('POST', '/api/settings/memory/' + m.id + '/clear', { name: typed.value.trim() });
        if (!r.ok) {
          MA.replace(result, errorNode(r));
          return;
        }
        say('ok', 'The memory is cleared: ' + r.data.removed + ' file(s) removed.');
        redraw();
      } } }),
      result,
    ]);
  }

  // ------------------------------------------------------------ the section

  window.MAS.sections.memory = {
    title: 'Memory',
    description: 'Core memory, which every mission reads, and the notes of each mission. You act in person here: no model takes part. A change applies from the next run.',
    mount: function (node, rest, s) {
      shell = s;
      if (rest.length === 0) drawList(node);
      else drawMission(node, rest[0]);
    },
  };
})();
`;
