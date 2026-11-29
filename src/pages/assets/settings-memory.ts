/**
 * The browser code of the Memory section of the Settings page (§5.3). It edits core memory, and
 * shows and changes the notes of each mission with their index lines: add, edit, delete, archive,
 * restore, share and move one, share all of them, and clear them. A note can hold text that came
 * from outside, so every text of a note is set with `textContent` through `MA.el`, and a text box
 * gets it as its value. Nothing of a note is read as markup.
 * Three tabs only read: the map of what the agent knows, what the model sees for one mission, and
 * the search. A match of the search is marked with a mark element and text nodes, never with HTML.
 * The text below is JavaScript, not TypeScript, and has no backtick.
 */
export const SETTINGS_MEMORY_JS = `'use strict';
(function () {
  const el = MA.el;
  const ui = window.MAS.ui;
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

  // ------------------------------------------------------------ the tabs (§5.3)

  const TABS = [
    ['map', '/settings/memory', 'Map'],
    ['model', '/settings/memory/model', 'What the model sees'],
    ['search', '/settings/memory/search', 'Search'],
    ['edit', '/settings/memory/edit', 'Edit'],
  ];

  function tabsOf(current) {
    return el('nav', { className: 'tabs', attrs: { 'aria-label': 'Parts of the Memory section' } }, TABS.map(function (t) {
      return shell.link(t[1], t[2], 'tab' + (current === t[0] ? ' current' : ''));
    }));
  }

  const SVG = 'http://www.w3.org/2000/svg';

  /** A bar of how full something is against its limit. */
  function meter(share, label) {
    const svg = document.createElementNS(SVG, 'svg');
    svg.setAttribute('class', 'meter');
    svg.setAttribute('viewBox', '0 0 100 6');
    svg.setAttribute('preserveAspectRatio', 'none');
    svg.setAttribute('role', 'img');
    svg.setAttribute('aria-label', String(label));
    const back = document.createElementNS(SVG, 'rect');
    back.setAttribute('x', '0');
    back.setAttribute('y', '0');
    back.setAttribute('width', '100');
    back.setAttribute('height', '6');
    back.setAttribute('class', 'bar-back');
    svg.appendChild(back);
    const bar = document.createElementNS(SVG, 'rect');
    bar.setAttribute('x', '0');
    bar.setAttribute('y', '0');
    bar.setAttribute('width', String(Math.max(0, Math.min(1, share)) * 100));
    bar.setAttribute('height', '6');
    bar.setAttribute('class', share >= 1 ? 'chart-bar over' : 'chart-bar');
    svg.appendChild(bar);
    return svg;
  }

  function level(share, near) {
    if (share > 1) return 'bad';
    if (share >= near) return 'warn';
    return 'ok';
  }

  /** The address of the page of one note, which opens the note. */
  function notePath(id, file) {
    return '/settings/memory/' + encodeURIComponent(id) + '/' + encodeURIComponent(file);
  }

  /** Shows the first items of a list, and the others in a part that the user opens. */
  function collapsed(items, first, more) {
    if (items.length <= first) return items;
    return items.slice(0, first).concat([el('li', { className: 'more' }, el('details', null, [
      el('summary', { text: more(items.length - first) }),
      el('ul', { className: 'note-list' }, items.slice(first)),
    ]))]);
  }

  // ------------------------------------------------------------ the map (§5.3)

  async function drawMap(node) {
    loading(node);
    const r = await MA.api('GET', '/api/settings/memory-views/map');
    if (!r.ok) {
      MA.replace(node, [tabsOf('map'), el('p', { className: 'error', text: MA.errorText(r) })]);
      return;
    }
    const d = r.data;
    MA.replace(node, [
      tabsOf('map'),
      el('p', { className: 'help', text: 'What the agent knows. Core memory reaches every mission. Each mission also has its own notes, which only that mission can read. This view only reads.' }),
      coreMapCard(d),
      el('div', { className: 'map-grid' }, d.missions.map(function (m) { return missionMapCard(m, d); })),
    ]);
  }

  function coreMapCard(d) {
    const c = d.core;
    const share = c.maxLines > 0 ? c.count / c.maxLines : 0;
    const kind = level(share, d.nearLimit);
    const lines = c.lines.map(function (l) {
      return el('li', { className: l.loaded ? '' : 'not-loaded' }, [
        el('span', { text: l.text }),
        !l.loaded ? el('span', { className: 'badge bad', text: 'not loaded' }) : null,
        l.long ? el('span', { className: 'badge warn', text: 'longer than ' + c.maxLineChars + ' characters' }) : null,
      ]);
    });
    return el('section', { className: 'card', id: 'map-core' }, [
      el('div', { className: 'card-head' }, [
        el('h2', { text: 'What every mission knows' }),
        el('span', { className: 'badge ' + kind, text: c.count + ' of ' + c.maxLines + ' lines' }),
      ]),
      meter(share, 'Core memory: ' + c.count + ' of ' + c.maxLines + ' lines'),
      el('p', { className: 'help' }, ['Core memory, ', el('code', { text: 'core/memory.md' }), '. Every run of every mission reads it.']),
      lines.length === 0 ? el('p', { className: 'muted', text: 'Core memory is empty.' }) : el('ul', { className: 'note-list core-lines' }, collapsed(lines, 12, function (n) { return 'Show the other ' + n + ' lines'; })),
      el('p', null, shell.link('/settings/memory/edit', 'Edit core memory', 'quiet-link')),
    ]);
  }

  function missionMapCard(m, d) {
    const lineShare = m.indexLines / d.index.maxLines;
    const byteShare = m.indexBytes / d.index.maxBytes;
    const share = Math.max(lineShare, byteShare);
    const size = m.indexLines + ' of ' + d.index.maxLines + ' lines, ' + MA.bytes(m.indexBytes) + ' of ' + MA.bytes(d.index.maxBytes);
    const notes = m.notes.map(function (n) {
      return el('li', null, [
        el('div', { className: 'note-head' }, [
          shell.link(notePath(m.id, n.file), n.title, 'strong-link'),
          el('span', { className: 'muted small', text: MA.bytes(n.size) + ', changed ' + MA.time(n.modifiedAt) }),
        ]),
        n.indexLine === null ? el('div', { className: 'muted small', text: 'No index line. The model finds it only by a search.' }) : el('div', { className: 'cell-text small muted', text: n.indexLine }),
      ]);
    });
    let body;
    if (m.problem) body = el('p', { className: 'error', text: m.problem });
    else if (notes.length === 0) body = el('p', { className: 'muted', text: 'No notes. This mission knows only core memory.' });
    else body = el('ul', { className: 'note-list' }, collapsed(notes, 8, function (n) { return 'Show the other ' + n + ' notes'; }));
    return el('section', { className: 'card map-card', id: 'map-' + m.id }, [
      el('div', { className: 'card-head' }, [
        el('h2', { text: m.name }),
        el('span', { className: 'row' }, [
          m.status !== 'active' ? badge(m.status, 'warn') : null,
          badge(m.notes.length === 1 ? '1 note' : m.notes.length + ' notes', ''),
        ]),
      ]),
      meter(share, 'Index of ' + m.name + ': ' + size),
      el('p', { className: 'muted small' }, ['Index: ' + size + ' ', m.over ? badge('past its limit', 'bad') : m.near ? badge('near its limit', 'warn') : null]),
      body,
      el('p', { className: 'row small' }, [
        shell.link('/settings/memory/' + encodeURIComponent(m.id), 'Open the memory', 'quiet-link'),
        shell.link('/settings/memory/model/' + encodeURIComponent(m.id), 'What the model sees', 'quiet-link'),
      ]),
    ]);
  }

  // ------------------------------------------------------------ what the model sees (§5.3)

  function lineList(lines, numbered, why) {
    return el('ol', { className: 'lines' }, lines.map(function (l, i) {
      return el('li', { className: l.loaded ? '' : 'not-loaded' }, [
        numbered ? el('span', { className: 'line-no', attrs: { 'aria-hidden': 'true' }, text: String(i + 1) }) : null,
        el('span', { className: 'line-text', text: l.text === '' ? ' ' : l.text }),
        !l.loaded ? el('span', { className: 'badge bad', text: why(l) }) : null,
      ]);
    }));
  }

  async function drawModel(node, id) {
    loading(node);
    if (!id) {
      const list = await MA.api('GET', '/api/settings/memory');
      if (!list.ok) {
        MA.replace(node, [tabsOf('model'), el('p', { className: 'error', text: MA.errorText(list) })]);
        return;
      }
      const first = list.data.missions[0];
      if (!first) {
        MA.replace(node, [tabsOf('model'), el('p', { className: 'muted', text: 'No mission is loaded.' })]);
        return;
      }
      id = first.id;
    }
    const r = await MA.api('GET', '/api/settings/memory-views/model/' + encodeURIComponent(id));
    if (!r.ok) {
      MA.replace(node, [tabsOf('model'), el('p', { className: 'error', text: MA.errorText(r) })]);
      return;
    }
    const d = r.data;
    const choose = el('select', { id: 'model-mission', on: { change: function () { shell.go('/settings/memory/model/' + encodeURIComponent(choose.value)); } } });
    d.missions.forEach(function (x) {
      const opt = el('option', { value: x.id, text: x.name });
      if (x.id === d.mission.id) opt.selected = true;
      choose.appendChild(opt);
    });
    const c = d.core;
    const ix = d.index;
    const coreOut = c.count - c.loadedCount;
    const indexOut = ix.totalLines - ix.loadedLines;
    MA.replace(node, [
      tabsOf('model'),
      el('div', { className: 'row' }, [el('label', { htmlFor: 'model-mission', text: 'Mission' }), choose]),
      el('p', { className: 'help', text: 'The memory exactly as a run of ' + d.mission.name + ' loads it at its start. A line that is past a limit is marked: the run does not load it, and the model does not see it.' }),
      shell.card('model-core', 'Core memory in the system prompt', [
        el('p', { className: 'help', text: 'The harness adds core memory to the system prompt of every run, under the heading below. It keeps the first ' + c.maxLines + ' lines.' }),
        el('p', null, el('code', { text: c.heading })),
        c.count === 0 ? el('p', { className: 'muted', text: 'Core memory is empty, so the system prompt has no part for it.' }) : lineList(c.lines, true, function () { return 'not loaded: past ' + c.maxLines + ' lines'; }),
      ], coreOut > 0 ? { kind: 'bad', text: coreOut + ' line(s) not loaded' } : { kind: 'ok', text: c.loadedCount + ' of ' + c.maxLines + ' lines' }),
      shell.card('model-index', 'The index, MEMORY.md', [
        el('p', { className: 'help', text: 'The SDK loads the index at the start of each run: at most ' + ix.maxLines + ' lines or ' + MA.bytes(ix.maxBytes) + '. The index now has ' + ix.totalLines + ' lines and ' + MA.bytes(ix.bytes) + '.' }),
        ix.totalLines === 0 ? el('p', { className: 'muted', text: 'The index is empty. The model reads no line about a note at the start.' }) : lineList(ix.lines, true, function (l) { return l.past === 'bytes' ? 'not loaded: past ' + MA.bytes(ix.maxBytes) : 'not loaded: past ' + ix.maxLines + ' lines'; }),
      ], indexOut > 0 ? { kind: 'bad', text: indexOut + ' line(s) not loaded' } : { kind: 'ok', text: 'loaded in full' }),
      shell.card('model-notes', 'The notes', [
        el('p', { className: 'help', text: 'The notes are files in the memory folder of the mission. A run does not load them at its start. The model opens a note when it needs it, through its line in the index or a search.' }),
        d.notes.length === 0 ? el('p', { className: 'muted', text: 'No notes.' }) : table([{ text: 'Note' }, { text: 'Size', num: true }, { text: 'Changed' }, { text: 'In the index' }], d.notes.map(function (n) {
          return el('tr', null, [
            td(el('div', null, [shell.link(notePath(d.mission.id, n.file), n.title, 'strong-link'), el('div', { className: 'muted small' }, el('code', { text: n.file }))])),
            td(MA.bytes(n.size), 'num'),
            td(MA.time(n.modifiedAt)),
            td(!n.inIndex ? badge('no index line', 'warn') : n.indexLoaded ? badge('line loaded', 'ok') : badge('line not loaded', 'bad')),
          ]);
        })),
      ]),
    ]);
  }

  // ------------------------------------------------------------ the search (§5.3)

  const search = { q: '', mission: '', archived: false, result: null };

  /** The text of a line, with each match in a mark element. Only text nodes and elements: never HTML. */
  function marked(text, marks) {
    const parts = [];
    let at = 0;
    (marks || []).forEach(function (m) {
      const a = Number(m[0]);
      const b = Number(m[1]);
      if (!(a >= at && b > a && b <= text.length)) return;
      if (a > at) parts.push(text.slice(at, a));
      parts.push(el('mark', { text: text.slice(a, b) }));
      at = b;
    });
    if (at < text.length) parts.push(text.slice(at));
    return parts;
  }

  function hitLink(h) {
    if (h.kind === 'core') return shell.link('/settings/memory/edit', h.title, 'strong-link');
    if (h.kind === 'note') return shell.link(notePath(h.missionId, h.file), h.title, 'strong-link');
    return shell.link('/settings/memory/' + encodeURIComponent(h.missionId), h.title, 'strong-link');
  }

  const KIND_WORDS = { core: 'core memory', index: 'index', note: 'note', archived: 'archived' };

  function drawResult(box) {
    const d = search.result;
    if (d === null) return MA.replace(box, null);
    if (!d.ok) return MA.replace(box, el('p', { className: 'error', attrs: { role: 'alert' }, text: d.error }));
    if (d.hits.length === 0) return MA.replace(box, el('p', { className: 'muted', attrs: { role: 'status' }, text: 'No file holds this text. ' + d.searched + ' file(s) were searched.' }));
    MA.replace(box, [
      el('p', { className: 'muted small', attrs: { role: 'status' }, text: d.hits.length + ' file(s) hold the text' + (d.more ? '. The result stops at ' + d.limits.maxFiles + ' files.' : '.') }),
      el('ul', { className: 'note-list search-hits' }, d.hits.map(function (h) {
        return el('li', { className: 'search-hit' }, [
          el('div', { className: 'note-head' }, [
            el('span', { className: 'muted small', text: h.missionName }),
            hitLink(h),
            el('code', { className: 'small', text: h.file }),
            badge(KIND_WORDS[h.kind] || h.kind, h.kind === 'archived' ? 'warn' : ''),
          ]),
          el('ol', { className: 'lines' }, h.lines.map(function (l) {
            return el('li', null, [el('span', { className: 'line-no', attrs: { 'aria-hidden': 'true' }, text: String(l.line) }), el('span', { className: 'line-text' }, marked(String(l.text), l.marks))]);
          })),
          h.matchCount > h.lines.length ? el('p', { className: 'muted small', text: h.matchCount + ' matching lines. The first ' + h.lines.length + ' are shown.' }) : null,
        ]);
      })),
    ]);
  }

  async function runSearch(box, button) {
    button.disabled = true;
    MA.replace(box, el('p', { className: 'muted', text: 'Searching.' }));
    const q = 'q=' + encodeURIComponent(search.q) + '&mission=' + encodeURIComponent(search.mission) + (search.archived ? '&archived=1' : '');
    const r = await MA.api('GET', '/api/settings/memory-views/search?' + q);
    button.disabled = false;
    search.result = r.ok ? r.data : { ok: false, error: MA.errorText(r) };
    drawResult(box);
  }

  async function drawSearch(node) {
    loading(node);
    const list = await MA.api('GET', '/api/settings/memory');
    const missions = list.ok ? list.data.missions : [];
    const q = el('input', { id: 'memory-search-q', type: 'text', value: search.q, autocomplete: 'off', spellcheck: false, placeholder: 'A word or a phrase' });
    const mission = el('select', { id: 'memory-search-mission' });
    [{ id: '', name: 'Core memory and every mission' }, { id: 'core', name: 'Core memory only' }].concat(missions).forEach(function (m) {
      const opt = el('option', { value: m.id, text: m.name });
      if (m.id === search.mission) opt.selected = true;
      mission.appendChild(opt);
    });
    const archived = el('input', { id: 'memory-search-archived', type: 'checkbox', checked: search.archived });
    const button = el('button', { type: 'submit', text: 'Search' });
    const box = el('div', { attrs: { 'aria-live': 'polite' } });
    const form = el('form', { className: 'filters', attrs: { role: 'search', 'aria-label': 'Search the memory' } }, [
      el('div', { className: 'field wide' }, [el('label', { htmlFor: 'memory-search-q', text: 'Text' }), q]),
      el('div', { className: 'field' }, [el('label', { htmlFor: 'memory-search-mission', text: 'Where' }), mission]),
      el('div', { className: 'field check-box' }, [archived, ' ', el('label', { htmlFor: 'memory-search-archived', text: 'Include archived notes' })]),
      button,
    ]);
    form.addEventListener('submit', function (ev) {
      ev.preventDefault();
      search.q = q.value;
      search.mission = mission.value;
      search.archived = !!archived.checked;
      runSearch(box, button);
    });
    MA.replace(node, [
      tabsOf('search'),
      shell.card('memory-search', 'Search the memory', [
        el('p', { className: 'help', text: 'Finds a text in core memory, and in the index and the notes of each mission. It takes plain text, not a pattern, and it is not case-sensitive. The text has 2 to 200 characters. The result shows at most 100 files, and at most 5 lines of each.' }),
        form,
      ]),
      box,
    ]);
    drawResult(box);
  }

  // ------------------------------------------------------------ the list and core memory (Edit)

  async function drawList(node) {
    loading(node);
    const r = await MA.api('GET', '/api/settings/memory');
    if (!r.ok) {
      MA.replace(node, [tabsOf('edit'), el('p', { className: 'error', text: MA.errorText(r) })]);
      return;
    }
    const d = r.data;
    const out = [tabsOf('edit'), messageNode(), coreCard(d.core, function () { drawList(node); })];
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

  async function drawMission(node, id, openFile) {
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
      el('p', null, shell.link('/settings/memory', 'Back to the map of the memory', 'quiet-link')),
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
    // The address of one note opens it (5.3).
    if (openFile) {
      const n = d.memory.notes.find(function (x) { return x.file === openFile; });
      if (n) {
        await drawEditor(editor, d, n, redraw);
        if (typeof editor.scrollIntoView === 'function') editor.scrollIntoView();
      } else {
        MA.replace(editor, el('p', { className: 'error', attrs: { role: 'alert' }, text: 'There is no note ' + openFile + ' in this memory. It may have been archived, moved or deleted.' }));
      }
    }
  }

  /** The dialog that moves a note to another mission, with its index line. */
  function openMove(d, n, act) {
    const to = el('select', { id: 'dialog-move-to' }, d.others.map(function (o) { return el('option', { value: o.id, text: o.name }); }));
    ui.dialog({
      title: 'Move ' + n.file,
      body: [
        el('p', { className: 'help', text: 'The note moves to the memory of the other mission, with its index line. It leaves this memory.' }),
        el('div', { className: 'field' }, [el('label', { htmlFor: 'dialog-move-to', text: 'Move to the mission' }), to]),
      ],
      buttons: [{ text: 'Move', run: async function (h) {
        const problem = await act('transfer', { file: n.file, to: to.value }, 'The note ' + n.file + ' is moved with its index line.');
        if (problem) h.error(problem);
        else h.close(true);
      } }],
    });
  }

  function notesCard(d, editor, redraw) {
    const m = d.mission;
    const base = '/api/settings/memory/' + m.id + '/notes/';
    const result = el('div');
    /** Sends a change. Returns the problem as text, or nothing when it worked and the page is drawn again. */
    async function act(path, body, done) {
      const r = await MA.api('POST', base + path, body);
      if (!r.ok) {
        MA.replace(result, errorNode(r));
        return MA.errorText(r);
      }
      say('ok', done);
      redraw();
      return null;
    }
    const rows = d.memory.notes.map(function (n) {
      const items = [
        { text: 'Edit', run: function () { drawEditor(editor, d, n, redraw); } },
        d.others.length > 0 ? { text: 'Move to another mission', run: function () { openMove(d, n, act); } } : null,
        { text: 'Download', run: async function () {
          const r = await MA.api('POST', base + 'share', { file: n.file }, { file: true });
          if (!r.ok) {
            MA.replace(result, errorNode(r));
            return;
          }
          MA.download(n.file, r.file, 'text/markdown');
        } },
        { text: 'Archive', run: function () {
          act('archive', { file: n.file }, 'The note ' + n.file + ' is archived. It left the index, and the model does not see it.');
        } },
        { text: 'Delete', danger: true, run: async function () {
          if (!(await ui.confirmDialog('Delete ' + n.file + '?', 'The note and its index line are deleted. To keep the note without the model reading it, archive it instead.', 'Delete', true))) return;
          act('delete', { file: n.file }, 'The note ' + n.file + ' is deleted, with its index line.');
        } },
      ];
      return el('tr', null, [
        td(el('div', null, [el('code', { text: n.file }), n.header && n.header.name ? el('div', { className: 'small', text: n.header.name }) : null])),
        td(n.indexLine === null ? el('span', { className: 'muted', text: 'no index line' }) : el('div', { className: 'cell-text small', text: n.indexLine })),
        td(MA.bytes(n.size), 'num'),
        ui.menuCell(ui.rowMenu(n.file, items)),
      ]);
    });
    return el('section', { className: 'card', id: 'memory-notes' }, [
      el('div', { className: 'card-head' }, [
        el('h2', { text: 'Notes' }),
        ui.newButton('note', function () { drawEditor(editor, d, null, redraw); }),
      ]),
      el('p', { className: 'help', text: 'A note can hold text that came from outside, such as a web page that a run read. The page shows it as text only.' }),
      rows.length === 0 ? el('p', { className: 'muted', text: 'No note yet.' }) : ui.listTable([{ text: 'Note' }, { text: 'Index line' }, { text: 'Size', num: true }, { menu: true }], rows),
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
    async function act(path, body, done) {
      const r = await MA.api('POST', '/api/settings/memory/' + m.id + '/notes/' + path, body);
      if (!r.ok) {
        MA.replace(result, errorNode(r));
        return;
      }
      say('ok', done);
      redraw();
    }
    const rows = d.memory.archived.map(function (a) {
      return el('tr', null, [
        td(el('code', { text: a.file })),
        td(a.indexLine === null ? el('span', { className: 'muted', text: 'no index line' }) : el('div', { className: 'cell-text small', text: a.indexLine })),
        td(MA.time(a.archivedAt)),
        ui.menuCell(ui.rowMenu(a.file, [
          { text: 'Restore', run: function () { act('restore', { file: a.file }, 'The note ' + a.file + ' is restored, with its index line.'); } },
          { text: 'Delete', danger: true, run: async function () {
            if (!(await ui.confirmDialog('Delete the archived note ' + a.file + '?', 'The archived note is deleted. It cannot be restored after that.', 'Delete', true))) return;
            act('archived/delete', { file: a.file }, 'The archived note ' + a.file + ' is deleted.');
          } },
        ])),
      ]);
    });
    return el('section', { className: 'card', id: 'memory-archived' }, [
      el('h2', { text: 'Archived notes' }),
      el('p', { className: 'help', text: 'These notes are in archive/ of the root folder. No run can read them. Restore one to put it and its index line back.' }),
      ui.listTable([{ text: 'Note' }, { text: 'Index line' }, { text: 'Archived' }, { menu: true }], rows),
      result,
    ]);
  }

  function manageCard(d, redraw) {
    const m = d.mission;
    const result = el('div');
    const typed = el('input', { id: 'clear-name', type: 'text', autocomplete: 'off', spellcheck: false });
    return el('section', { className: 'card', id: 'memory-manage' }, [
      el('h2', { text: 'Manage' }),
      el('p', { className: 'help', text: 'Share writes every file of the memory folder to one zip file, which the browser downloads. The memory also goes with the mission when you share the mission in Missions.' }),
      el('button', { type: 'button', className: 'secondary', text: 'Download the whole memory', on: { click: async function () {
        const r = await MA.api('POST', '/api/settings/memory/' + m.id + '/share', {}, { file: true });
        if (!r.ok) {
          MA.replace(result, errorNode(r));
          return;
        }
        let name = m.name + '.memory.zip';
        try {
          name = decodeURIComponent(r.headers.get('X-Memory-File-Name') || '') || name;
        } catch (err) {
          name = m.name + '.memory.zip';
        }
        MA.download(name, r.file, 'application/zip');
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
      const part = function (i) {
        try {
          return rest[i] === undefined ? '' : decodeURIComponent(rest[i]);
        } catch (err) {
          return rest[i];
        }
      };
      if (rest.length === 0) drawMap(node);
      else if (rest[0] === 'model') drawModel(node, part(1));
      else if (rest[0] === 'search') drawSearch(node);
      else if (rest[0] === 'edit') drawList(node);
      else drawMission(node, part(0), part(1));
    },
  };
})();
`;
