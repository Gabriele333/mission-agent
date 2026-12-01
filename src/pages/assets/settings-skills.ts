/**
 * The browser code of the Skills page of the Library group of the Settings page (§5.4). It lists
 * the skills of the library, writes a new skill, adds one from a shared file after a preview,
 * edits the SKILL.md of a skill, switches a skill on or off for each mission, shares a skill and
 * deletes one. Every change is a POST to the harness. No model takes part. Every text from the
 * harness is set with `textContent` through `MA.el`.
 * The text below is JavaScript, not TypeScript, and has no backtick.
 */
export const SETTINGS_SKILLS_JS = `'use strict';
(function () {
  const el = MA.el;
  const ui = window.MAS.ui;
  const td = ui.td;
  let shell = null;
  let message = null;

  const LIST = '/settings/library/skills';
  // The warning that every place shows where the user adds a skill from outside.
  const TRUST_WARNING = 'A skill is text that the model reads and follows when a mission uses it. It can tell the model to do anything that the mission is allowed to do, and its files may hold scripts. Add a skill only when you trust who wrote it, and read it first.';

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

  function loading(node) {
    MA.replace(node, el('p', { className: 'muted', text: 'Loading.' }));
  }

  function pageOf(name) {
    return LIST + '/' + name;
  }

  function missionsNode(missions) {
    if (missions.length === 0) return el('span', { className: 'muted', text: 'none' });
    return el('span', { text: missions.map(function (m) { return m.name + (m.loaded ? '' : ' (not loaded)'); }).join(', ') });
  }

  function skillDotInfo(s) {
    return ui.libraryDotInfo(Object.assign({ kind: 'skill' }, s));
  }

  /** The warning about what the move from core/skills/ left in the old folder. */
  function clashNode(list) {
    if (!list || list.length === 0) return null;
    return el('div', { className: 'banner warn', attrs: { role: 'status' } }, [
      el('strong', { text: 'Some skills were not moved to library/skills/. ' }),
      el('ul', null, list.map(function (t) { return el('li', { text: t }); })),
    ]);
  }

  // ------------------------------------------------------------ the list

  async function drawList(node) {
    loading(node);
    const r = await MA.api('GET', '/api/settings/skills');
    if (!r.ok) {
      MA.replace(node, el('p', { className: 'error', text: MA.errorText(r) }));
      return;
    }
    const d = r.data;
    const tiles = d.skills.map(function (s) {
      return {
        href: pageOf(s.name),
        name: s.name,
        iconKind: 'skill',
        iconId: s.name,
        dot: skillDotInfo(s),
      };
    });
    const countTitle = tiles.length + (tiles.length === 1 ? ' skill' : ' skills');
    MA.replace(node, [
      messageNode(),
      clashNode(d.clashes),
      shell.card('skills-list', countTitle, [
        tiles.length === 0 ? el('p', { className: 'muted', text: 'The library has no skill yet.' })
          : ui.iconGrid(tiles),
      ], {
        info: ui.dotLegendInfo(null, 'Status dot colours'),
        action: ui.newButton('skill', LIST + '/new'),
      }),
    ]);
    message = null;
  }

  // ------------------------------------------------------------ actions

  /** Asks the harness for the shared file of a skill and gives it to the browser. Returns the line to show. */
  async function downloadShare(s) {
    const r = await MA.api('POST', '/api/settings/skills/' + s.name + '/share', {}, { file: true });
    if (!r.ok) return { ok: false, text: MA.errorText(r) };
    let fileName = s.name + '.skill.zip';
    try {
      fileName = decodeURIComponent(r.headers.get('X-Skill-File-Name') || '') || fileName;
    } catch (err) {
      fileName = s.name + '.skill.zip';
    }
    MA.download(fileName, r.file, 'application/zip');
    return { ok: true, text: 'The browser saves ' + fileName + ', ' + MA.bytes(r.file.size) + ', with ' + (r.headers.get('X-Skill-Files') || '?') + ' file(s).' };
  }

  function openDelete(s, gone) {
    const names = s.missions.map(function (m) { return m.name; });
    ui.typedNameDialog({
      title: 'Delete the skill ' + s.name,
      body: [
        el('p', { text: 'Deleting the skill deletes its folder, library/skills/' + s.name + '/, with ' + s.files + ' file(s).' }),
        names.length > 0 ? el('p', { text: 'These missions have it, and lose it: ' + names.join(', ') + '. It is removed from their manifests first.' }) : el('p', { className: 'muted', text: 'No mission has it.' }),
      ],
      name: s.name,
      label: 'Type the name of the skill, ' + s.name + ', to delete it',
      confirmText: 'Delete the skill',
      run: async function (typed) {
        const r = await MA.api('POST', '/api/settings/skills/' + s.name + '/delete', { name: typed });
        if (!r.ok) return MA.errorText(r) + (problemsOf(r).length > 0 ? ' ' + problemsOf(r).join(' ') : '');
        say('ok', 'The skill ' + s.name + ' is deleted.' + (r.data.unlisted.length > 0 ? ' It was removed from ' + r.data.unlisted.join(', ') + ' first.' : ''));
        gone();
        return null;
      },
    });
  }

  // ------------------------------------------------------------ add

  async function drawAdd(node) {
    loading(node);
    const r = await MA.api('GET', '/api/settings/skills');
    const limits = r.ok ? r.data.limits : { zipBytes: 10 * 1024 * 1024, files: 200, bytes: 8 * 1024 * 1024 };
    const name = el('input', { id: 'skill-name', type: 'text', autocomplete: 'off', spellcheck: false, placeholder: 'summarise-mail' });
    const description = el('input', { id: 'skill-description', type: 'text', autocomplete: 'off' });
    const text = el('textarea', { id: 'skill-text', rows: 14, spellcheck: true });
    const result = el('div');
    const create = el('button', { type: 'button', text: 'Add the skill', on: { click: async function () {
      create.disabled = true;
      const res = await MA.api('POST', '/api/settings/skills/new', { name: name.value.trim(), description: description.value.trim(), text: text.value });
      create.disabled = false;
      if (!res.ok) {
        MA.replace(result, errorNode(res));
        return;
      }
      say('ok', 'The skill ' + res.data.name + ' is in the library. No mission has it yet: switch it on below for the missions that may use it.');
      shell.go(pageOf(res.data.name) + '/access');
    } } });
    const input = el('input', { id: 'skill-file', type: 'file' });
    const fileResult = el('div');
    input.addEventListener('change', async function () {
      const f = input.files && input.files[0];
      if (!f) return;
      if (typeof f.size === 'number' && f.size > limits.zipBytes) {
        MA.replace(fileResult, el('p', { className: 'error', attrs: { role: 'alert' }, text: 'The file has ' + MA.bytes(f.size) + '. A shared skill has at most ' + MA.bytes(limits.zipBytes) + '.' }));
        return;
      }
      MA.replace(fileResult, el('p', { className: 'muted', text: 'Reading the file.' }));
      const res = await MA.sendFile('/api/settings/skills/import/preview', f);
      if (!res.ok) {
        MA.replace(fileResult, errorNode(res));
        return;
      }
      MA.replace(fileResult, previewNode(res.data.preview, f));
    });
    MA.replace(node, [
      el('p', null, shell.link(LIST, 'Back to the skills', 'quiet-link')),
      shell.card('add-skill-new', 'New skill', [
        el('div', { className: 'field' }, [ui.labelInfo('skill-name', 'Name', 'Lowercase letters and digits, with words joined by single hyphens.'), name]),
        el('div', { className: 'field' }, [ui.labelInfo('skill-description', 'Description', 'One line: what the skill does and when to use it.'), description]),
        el('div', { className: 'field' }, [ui.labelInfo('skill-text', 'Text', 'The steps that the model follows, in Markdown.'), text]),
        result,
        el('div', { className: 'actions' }, create),
      ], { info: 'The page writes library/skills/<name>/SKILL.md, with the name and the description at the top. The model reads the description to decide when to use the skill, and the text when it uses it.' }),
      shell.card('add-skill-file', 'Add from a file', [
        el('div', { className: 'field' }, [el('label', { htmlFor: 'skill-file', text: 'Shared file' }), input]),
        fileResult,
      ], { info: 'A file that another agent wrote with Share in Library, Skills. Its name ends in .skill.zip. It holds at most ' + limits.files + ' files and ' + MA.bytes(limits.bytes) + '. The page shows what is in it before anything is written. No mission gets the skill: you switch it on for each mission after.' }),
    ]);
  }

  function previewNode(p, file) {
    const result = el('div');
    const add = el('button', { type: 'button', text: 'Add this skill', disabled: p.problems.length > 0, on: { click: async function () {
      add.disabled = true;
      const res = await MA.sendFile('/api/settings/skills/import?name=' + encodeURIComponent(p.name), file);
      add.disabled = false;
      if (!res.ok) {
        MA.replace(result, errorNode(res));
        return;
      }
      say('ok', 'The skill ' + res.data.name + ' is added from the shared file. No mission has it yet: switch it on below for the missions that may use it.');
      shell.go(pageOf(res.data.name) + '/access');
    } } });
    const fileRows = p.files.map(function (f) { return el('tr', null, [td(el('code', { text: f.path })), td(MA.bytes(f.size), 'num')]); });
    return el('div', { id: 'skill-preview' }, [
      el('div', { className: 'banner warn', attrs: { role: 'status' } }, [el('strong', { text: 'Read it before you add it. ' }), TRUST_WARNING]),
      el('p', null, ['The file holds the skill ', el('strong', { text: p.name }), ', with ' + p.files.length + ' file(s), ' + MA.bytes(p.bytes) + '.']),
      p.problems.length > 0 ? el('div', { className: 'banner bad', attrs: { role: 'alert' } }, [el('span', { text: 'The skill cannot be added:' }), el('ul', null, p.problems.map(function (x) { return el('li', { text: x }); }))]) : null,
      el('h3', { text: 'SKILL.md' }),
      p.text !== null ? el('pre', { className: 'log', text: p.text }) : el('p', { className: 'muted', text: 'The file has no SKILL.md.' }),
      el('h3', { text: 'The files in it' }),
      ui.listTable([{ text: 'Path' }, { text: 'Size', num: true }], fileRows),
      result,
      el('div', { className: 'actions' }, add),
    ]);
  }

  // ------------------------------------------------------------ one skill

  const TABS = [['text', 'Text'], ['files', 'Files'], ['access', 'Access'], ['share', 'Share'], ['delete', 'Delete']];

  async function drawSkill(node, name, tab) {
    loading(node);
    const r = await MA.api('GET', '/api/settings/skills/' + encodeURIComponent(name));
    if (!r.ok) {
      MA.replace(node, [el('p', null, shell.link(LIST, 'Back to the skills', 'quiet-link')), el('p', { className: 'error', text: MA.errorText(r) })]);
      return;
    }
    const d = r.data;
    const s = d.skill;
    const tabs = TABS.filter(function (x) { return x[0] !== 'share' || s.problems.length === 0; });
    const current = tabs.some(function (x) { return x[0] === tab; }) ? tab : 'text';
    const tabEntry = tabs.find(function (x) { return x[0] === current; });
    if (shell.crumbs) {
      const trail = [{ text: s.name, path: pageOf(s.name) }];
      if (shell.route().rest.length > 1 && tabEntry) trail.push({ text: tabEntry[1] });
      shell.crumbs(trail);
    }
    const body = el('div');
    const redraw = function () { drawSkill(node, name, current); };
    MA.replace(node, [
      el('p', null, shell.link(LIST, 'Back to the skills', 'quiet-link')),
      messageNode(),
      el('section', { className: 'card', id: 'skill-facts' }, [
        ui.itemHead({
          iconKind: 'skill',
          iconId: s.name,
          title: s.name,
          dot: skillDotInfo(s),
          statusWord: s.problems.length === 0 ? 'Valid' : '',
        }),
        s.description ? el('p', { text: s.description }) : null,
        el('p', null, ['A skill of the library, in ', el('code', { text: 'library/skills/' + s.name + '/' }), ', with ' + s.files + ' file(s), ' + MA.bytes(s.bytes) + '.']),
        s.problems.length > 0 ? el('div', { className: 'banner bad', attrs: { role: 'alert' } }, [el('span', { text: 'No run gets the skill until this is corrected:' }), el('ul', null, s.problems.map(function (x) { return el('li', { text: x }); }))]) : null,
        el('h3', { text: 'Missions with access' }),
        missionsNode(s.missions),
      ]),
      el('nav', { className: 'tabs', attrs: { 'aria-label': 'Parts of the skill' } }, tabs.map(function (x) {
        return shell.link(pageOf(s.name) + '/' + x[0], x[1], 'tab' + (x[0] === current ? ' current' : ''));
      })),
      body,
    ]);
    message = null;
    if (current === 'text') drawText(body, d, redraw);
    if (current === 'files') drawFiles(body, d);
    if (current === 'access') drawAccess(body, d, redraw);
    if (current === 'share') drawShare(body, d);
    if (current === 'delete') drawDelete(body, d);
  }

  function drawText(body, d, redraw) {
    const s = d.skill;
    if (d.text === null) {
      MA.replace(body, shell.card('skill-text', 'Text', [el('p', { className: 'error', text: 'The SKILL.md of the skill cannot be read here: it is missing, not a regular file, or larger than ' + MA.bytes(d.limits.textBytes) + '. Correct it in the folder.' })]));
      return;
    }
    const area = el('textarea', { id: 'skill-text', rows: 24, spellcheck: false, value: d.text });
    const errors = el('div');
    const save = el('button', { type: 'button', text: 'Check and save', on: { click: async function () {
      save.disabled = true;
      const r = await MA.api('POST', '/api/settings/skills/' + s.name + '/text', { text: area.value });
      save.disabled = false;
      if (!r.ok) {
        MA.replace(errors, errorNode(r));
        return;
      }
      say('ok', 'Saved. Each mission that has the skill reads the new text from its next run.');
      redraw();
    } } });
    MA.replace(body, shell.card('skill-text', 'Text', [
      el('div', { className: 'field' }, [el('label', { htmlFor: 'skill-text', text: 'SKILL.md' }), area]),
      errors,
      el('div', { className: 'actions' }, save),
    ], { info: 'The whole SKILL.md. It starts with the front matter: a line ---, the lines name: ' + s.name + ' and description: ..., and a line ---. The page checks it, and its size of at most ' + MA.bytes(d.limits.textBytes) + ', before it saves.' }));
  }

  function drawFiles(body, d) {
    const rows = d.fileList.map(function (f) { return el('tr', null, [td(el('code', { text: f.path })), td(MA.bytes(f.size), 'num')]); });
    MA.replace(body, shell.card('skill-files', 'Files', [
      ui.listTable([{ text: 'Path' }, { text: 'Size', num: true }], rows),
    ], { info: 'The files of the folder. A mission that has the skill can read them, and cannot change them. Add or change a file other than SKILL.md in the folder itself.' }));
  }

  function drawAccess(body, d, redraw) {
    const s = d.skill;
    const rows = d.access.map(function (m, i) {
      const select = el('select', { id: 'skill-access-' + i, disabled: m.locked !== null || (s.problems.length > 0 && !m.on), attrs: { 'aria-label': 'Access of ' + m.name + ' to the skill ' + s.name } }, [
        el('option', { value: 'off', text: 'Off', selected: !m.on }),
        el('option', { value: 'on', text: 'On', selected: m.on }),
      ]);
      select.addEventListener('change', async function () {
        select.disabled = true;
        const r = await MA.api('POST', '/api/settings/skills/' + s.name + '/access', { missionId: m.id, on: select.value === 'on' });
        if (!r.ok) say('bad', MA.errorText(r), problemsOf(r));
        else if (!r.data.changed) say('ok', 'Nothing changed for ' + m.name + '.');
        else say('ok', 'The skill ' + s.name + ' is ' + (select.value === 'on' ? 'on' : 'off') + ' for ' + m.name + '. The mission is now version ' + r.data.mission.version + '. It applies at once, also to a run in progress.');
        redraw();
      });
      return el('tr', null, [
        td([el('label', { htmlFor: 'skill-access-' + i }, el('strong', { text: m.name })), m.locked ? el('div', { className: 'muted small', text: m.locked }) : null]),
        td(select),
      ]);
    });
    MA.replace(body, shell.card('skill-access', 'Access', [
      s.problems.length > 0 ? el('p', { className: 'help', text: 'The skill is not valid, so it cannot be switched on. It can be switched off.' }) : null,
      rows.length === 0 ? el('p', { className: 'muted', text: 'No mission is loaded.' }) : ui.listTable([{ text: 'Mission' }, { text: 'Access' }], rows),
      d.notLoaded.length > 0 ? el('p', { className: 'help', text: 'These manifests list the skill, and do not load now: ' + d.notLoaded.map(function (m) { return m.name; }).join(', ') + '.' }) : null,
    ], { info: 'On: the mission may use the skill. Off: it cannot, and its runs do not see it. Each change is saved at once, and a run in progress follows it.' }));
  }

  function drawShare(body, d) {
    const s = d.skill;
    const result = el('div');
    MA.replace(body, shell.card('skill-share', 'Share', [
      el('button', { type: 'button', text: 'Download the shared file', on: { click: async function () {
        MA.replace(result, el('p', { className: 'muted', text: 'Writing the shared file.' }));
        const r = await downloadShare(s);
        MA.replace(result, el('p', { className: r.ok ? 'good' : 'error', attrs: { role: r.ok ? 'status' : 'alert' }, text: r.text }));
      } } }),
      result,
    ], { info: 'One zip file, ' + s.name + '.skill.zip, with every file of the skill. Another agent adds it in Library, Skills. The file says nothing about which missions have the skill here.' }));
  }

  function drawDelete(body, d) {
    const s = d.skill;
    MA.replace(body, shell.card('skill-delete', 'Delete', [
      el('p', { text: 'Deleting the skill deletes its folder in library/skills/.' }),
      s.missions.length > 0 ? el('p', { text: 'These missions have it, and lose it: ' + s.missions.map(function (m) { return m.name; }).join(', ') + '.' }) : el('p', { className: 'muted', text: 'No mission has it.' }),
      el('button', { type: 'button', className: 'danger', text: 'Delete the skill', on: { click: function () {
        openDelete(s, function () { shell.go(LIST); });
      } } }),
    ]));
  }

  // ------------------------------------------------------------ the section

  window.MAS.sections['library/skills'] = {
    title: 'Skills',
    description: 'The skills in library/skills/ of the root folder, each with a SKILL.md that the model reads and follows when a task fits. A mission may use a skill only when you switch it on for that mission. A mission also has the skills in its own folder, which this page does not list. You act in person here: no model takes part. A change applies at once.',
    mount: function (node, rest, s) {
      shell = s;
      if (rest.length === 0) drawList(node);
      else if (rest[0] === 'new') {
        if (shell.crumbs) shell.crumbs([{ text: 'New' }]);
        drawAdd(node);
      } else drawSkill(node, rest[0], rest[1] || 'text');
    },
  };
})();
`;
