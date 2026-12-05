/**
 * The browser code of the Settings page (chapter 5): the side bar, the first setup (§5.1), the
 * Integrations page of the Library group and the four pages of the Admin group (§5.5, §5.8). The
 * Missions, Memory, Cost center and Audit sections and the Tools and MCP servers pages of the Library are
 * in their own files. Each of those adds its section to `window.MAS.sections` before
 * `settings-start.js` starts the page. Each answer is saved when the user gives it. A credential
 * value goes in one POST and is never shown again (§J.3). With a Claude plan, the page asks the
 * harness to start Anthropic's own sign-in program. The page never sees the login: it only learns
 * whether the sign-in ended well (§A.5).
 * The text below is JavaScript, not TypeScript, and has no backtick.
 */
export const SETTINGS_JS = `'use strict';
window.MAS = window.MAS || { sections: {} };
(function () {
  const el = MA.el;
  const app = document.getElementById('app');
  let data = null;
  let service = null;
  let address = null;
  let addressDraft = null;
  let addressLoading = false;
  let addressMoving = false;
  let system = null;
  // True when the user says that this computer runs the agent with nobody at it. Kept in the page only.
  let unattended = false;
  let wizard = null;
  let finished = false;
  let stopped = false;
  let pairTimer = null;
  let signInTimer = null;
  // Messages shown at the top of a part after an action, by part.
  const notes = {};
  // A small line about the step before, such as "Step 2 is done.", shown only on the step it names.
  // A note of one step never shows as a banner on the next step.
  let carried = null;

  MA.setUnauthorized(function () {
    stopped = true;
    MA.replace(app, el('div', { className: 'page' }, el('div', { className: 'banner bad', attrs: { role: 'alert' }, text: 'This page can no longer reach the agent, because its page session has ended. Open it again with "mission-agent settings".' })));
  });

  // ------------------------------------------------------------ loading

  async function reload() {
    const r = await MA.api('GET', '/api/setup/state');
    if (stopped) return;
    // Nothing answered: the page keeps what it shows, under the line that says the agent is not answering.
    if (r.status === 0 && data) return;
    if (!r.ok) {
      MA.replace(app, el('div', { className: 'page' }, el('div', { className: 'banner bad', attrs: { role: 'alert' }, text: MA.errorText(r) })));
      return;
    }
    data = r.data;
    integrationsGridNode = null;
    if (data.appearance) MA.applyTheme(data.appearance.theme);
    if (data.agentName) document.title = 'Settings · ' + data.agentName;
    render();
    watchPairing();
    watchSignIn();
  }

  async function loadService() {
    const r = await MA.api('GET', '/api/setup/service');
    service = r.ok ? r.data : { ok: false, error: MA.errorText(r) };
    if (data) render();
  }

  async function loadAddress() {
    if (addressLoading) return;
    addressLoading = true;
    const r = await MA.api('GET', '/api/settings/admin/address');
    addressLoading = false;
    if (stopped) return;
    address = r.ok ? Object.assign({ ok: true }, r.data) : { ok: false, error: MA.errorText(r) };
    addressDraft = null;
    if (data) render();
  }

  async function loadSystem() {
    const r = await MA.api('GET', '/api/setup/system');
    if (stopped) return;
    system = r.ok ? r.data : { ok: false, error: MA.errorText(r) };
    if (data) render();
  }

  function note(key, kind, text) {
    notes[key] = { kind: kind, text: text };
  }

  function noteNode(key) {
    const n = notes[key];
    return n ? el('div', { className: 'banner ' + n.kind, attrs: { role: n.kind === 'bad' ? 'alert' : 'status' }, text: n.text }) : null;
  }

  function infoNode(content, label) {
    if (!content) return null;
    if (typeof content === 'string' || Array.isArray(content)) return MA.info(content, { label: label });
    return content;
  }

  /** A heading with an optional info control at its right. */
  function headingInfo(tag, text, content, label) {
    const h = el(tag, { text: text });
    if (!content) return h;
    return el('div', { className: 'heading-row' }, [h, infoNode(content, label || ('About ' + text))]);
  }

  /** A field label with an optional info control after it. */
  function labelInfo(htmlFor, text, content, label) {
    const lbl = el('label', { htmlFor: htmlFor }, typeof text === 'string' ? text : text);
    if (!content) return lbl;
    const plain = typeof text === 'string' ? text : 'this field';
    return el('div', { className: 'label-row' }, [lbl, infoNode(content, label || ('About ' + plain))]);
  }

  /** A checkbox label with an optional info control after it. */
  function checkInfo(box, text, content, label) {
    const lbl = el('label', { htmlFor: box.id }, [box, ' ' + text]);
    if (!content) return el('p', { className: 'check-box' }, lbl);
    return el('div', { className: 'check-info-row' }, [lbl, infoNode(content, label || ('About ' + text))]);
  }

  /**
   * A card. state is { kind, text } for a badge, { action } for a button, { info } for an info
   * control next to the title, and { guide } for the button of a guide (MA.guide) next to the title.
   */
  function card(id, title, items, state) {
    const end = [];
    if (state && state.text) end.push(el('span', { className: 'badge ' + state.kind, text: state.text }));
    if (state && state.action) end.push(state.action);
    const info = state && state.guide ? state.guide : (state && state.info ? infoNode(state.info, state.infoLabel || ('About ' + title)) : null);
    const titleNode = info
      ? el('div', { className: 'card-title-row' }, [el('h2', { text: title }), info])
      : el('h2', { text: title });
    const head = end.length > 0
      ? el('div', { className: 'card-head' }, [titleNode, end.length === 1 ? end[0] : el('div', { className: 'card-head-end' }, end)])
      : (info ? el('div', { className: 'card-head' }, [titleNode]) : titleNode);
    return el('section', { className: 'card', id: id }, [head].concat(items));
  }

  /** The row of buttons under a form or a step. quiet holds the quiet actions, shown first. */
  function actions(quiet, primary) {
    return el('div', { className: 'actions' }, [el('div', { className: 'actions-quiet' }, quiet || []), primary || null]);
  }

  // ------------------------------------------------------------ fields

  function fieldId(key) {
    return 'f-' + key.replace(/[^a-z0-9]+/g, '-');
  }

  /**
   * One field of agent.yaml. kind is text, number or select. Returns the node, a read() that gives
   * the value to send, and setErrors() that shows the errors of the configuration module next to it.
   */
  function field(key, label, kind, opts) {
    const o = opts || {};
    const id = fieldId(key);
    const values = data.config.values;
    const current = values[key];
    const def = data.config.defaults[key];
    let input;
    if (kind === 'boolean') {
      input = el('select', { id: id, name: key });
      for (const choice of [{ value: 'true', text: 'Yes' }, { value: 'false', text: 'No' }]) {
        const opt = el('option', { value: choice.value, text: choice.text });
        if (String(current) === choice.value) opt.selected = true;
        input.appendChild(opt);
      }
    } else if (kind === 'select') {
      input = el('select', { id: id, name: key });
      for (const choice of o.choices) {
        const opt = el('option', { value: choice.value, text: choice.text });
        if (String(current) === choice.value) opt.selected = true;
        input.appendChild(opt);
      }
    } else {
      input = el('input', {
        id: id,
        name: key,
        type: 'text',
        value: current === undefined || current === null ? '' : String(current),
        autocomplete: 'off',
        spellcheck: false,
        attrs: kind === 'number' ? { inputmode: 'decimal' } : {},
      });
    }
    const errorBox = el('div', { id: id + '-error' });
    const shownDefault = kind === 'boolean' ? (def ? 'Yes' : 'No') : def;
    const helpText = [o.help || '', def !== undefined && def !== '' && o.showDefault !== false ? 'Default: ' + shownDefault + '.' : ''].join(' ').trim();
    const node = el('div', { className: 'field' }, [
      labelInfo(id, label, helpText || null),
      input,
      errorBox,
    ]);
    function setErrors(list) {
      MA.clear(errorBox);
      if (list && list.length > 0) {
        input.setAttribute('aria-invalid', 'true');
        input.setAttribute('aria-describedby', id + '-error');
        for (const text of list) errorBox.appendChild(el('p', { className: 'error', attrs: { role: 'alert' }, text: text }));
      } else {
        input.removeAttribute('aria-invalid');
        input.removeAttribute('aria-describedby');
      }
    }
    setErrors(data.config.fieldErrors[key]);
    function read() {
      const raw = input.value;
      if (kind === 'boolean') return raw === 'true';
      if (kind === 'select') return raw;
      const t = raw.trim();
      if (t === '') return o.emptyIsDefault === false ? '' : null;
      // A number is sent as a number. Anything else is sent as typed, so the configuration module can say what is wrong.
      if (kind === 'number' && /^-?[0-9]+([.][0-9]+)?$/.test(t)) return Number(t);
      return kind === 'number' ? t : raw;
    }
    return { key: key, node: node, read: read, setErrors: setErrors };
  }

  /** A form of fields that saves to agent.yaml in one POST. quiet holds quiet actions for the row of buttons. */
  function configForm(fields, buttonText, onSaved, quiet) {
    const general = el('div');
    const button = el('button', { type: 'submit', text: buttonText });
    const form = el('form', { attrs: { 'aria-label': buttonText } }, fields.map(function (f) { return f.node; }).concat([general, actions(quiet, button)]));
    form.addEventListener('submit', async function (ev) {
      ev.preventDefault();
      const values = {};
      for (const f of fields) values[f.key] = f.read();
      button.disabled = true;
      const r = await MA.api('POST', '/api/setup/config', { values: values });
      button.disabled = false;
      if (r.ok) {
        if (onSaved) onSaved();
        await reload();
        return;
      }
      const fe = (r.data && r.data.fieldErrors) || {};
      for (const f of fields) f.setErrors(fe[f.key]);
      const other = (r.data && r.data.generalErrors) || [];
      const leftover = Object.keys(fe).filter(function (k) { return !fields.some(function (f) { return f.key === k; }); });
      for (const k of leftover) other.push.apply(other, fe[k]);
      MA.replace(general, [el('p', { className: 'error', attrs: { role: 'alert' }, text: MA.errorText(r) })].concat(other.map(function (t) {
        return el('p', { className: 'error', text: t });
      })));
    });
    return form;
  }

  function effortChoices() {
    return data.efforts.map(function (e) { return { value: e, text: e }; });
  }

  // ------------------------------------------------------------ credentials

  /** Set, replace or delete one credential. The value is read once, sent once, and the box is emptied. */
  function secretRow(id, present, label, partKey, helpText) {
    const inputId = 'secret-' + id.replace(/[^a-z0-9]+/g, '-');
    const input = el('input', { id: inputId, type: 'password', autocomplete: 'new-password', spellcheck: false, placeholder: present ? 'Type a new value to replace it' : 'Paste the value' });
    const setButton = el('button', { type: 'submit', text: present ? 'Replace' : 'Save' });
    const form = el('form', { className: 'row input-row' }, [input, setButton]);
    form.addEventListener('submit', async function (ev) {
      ev.preventDefault();
      let value = input.value;
      input.value = '';
      if (value.trim() === '') {
        note(partKey, 'bad', 'The value is empty. Nothing was stored.');
        render();
        return;
      }
      setButton.disabled = true;
      const r = await MA.api('POST', '/api/setup/secret', { id: id, value: value });
      value = '';
      if (r.ok) note(partKey, 'ok', 'A value for ' + id + ' is stored in the Keychain.');
      else note(partKey, 'bad', MA.errorText(r));
      await reload();
      if (id === data.telegram.tokenId && r.ok) await checkBot();
    });
    const del = present ? el('button', { type: 'button', className: 'danger', text: 'Delete', on: { click: async function () {
      if (!window.confirm('Delete the value of ' + id + ' from the Keychain?')) return;
      const r = await MA.api('POST', '/api/setup/secret/delete', { id: id });
      note(partKey, r.ok ? 'ok' : 'bad', r.ok ? 'The value of ' + id + ' is deleted.' : MA.errorText(r));
      await reload();
    } } }) : null;
    return el('div', { className: 'field' }, [
      labelInfo(inputId, label || id, helpText || null),
      el('p', { className: 'help meta' }, [el('code', { text: id }), ' ', el('span', { className: 'badge ' + (present ? 'ok' : 'bad'), text: present ? 'value present' : 'no value' })]),
      form,
      del,
    ]);
  }

  // ------------------------------------------------------------ appearance (§5.8)

  let logoVersion = 0;
  let appearanceError = null;
  let appearanceBusy = false;

  function appearanceState() {
    return (data && data.appearance) || { theme: 'system', logoShape: 'circle', logo: null, logoUrl: null };
  }

  function currentLogoUrl() {
    const a = appearanceState();
    if (!a.logoUrl) return null;
    return logoVersion > 0 ? a.logoUrl + '?v=' + logoVersion : a.logoUrl;
  }

  async function saveAppearance(patch) {
    const prev = appearanceState();
    data.appearance = Object.assign({}, prev, patch);
    if (patch.theme) MA.applyTheme(patch.theme);
    appearanceError = null;
    render();
    const r = await MA.api('POST', '/api/settings/appearance', patch);
    if (!r.ok) {
      appearanceError = MA.errorText(r);
      await reload();
      return;
    }
    data.appearance = {
      theme: r.data.theme,
      logoShape: r.data.logoShape,
      logo: r.data.logo,
      logoUrl: r.data.logoUrl,
    };
    MA.applyTheme(data.appearance.theme);
    render();
  }

  async function uploadLogo(file) {
    if (!file) return;
    appearanceBusy = true;
    appearanceError = null;
    render();
    const r = await MA.api('POST', '/api/settings/appearance/logo', file, {
      sendAsIs: true,
      contentType: file.type || 'application/octet-stream',
    });
    appearanceBusy = false;
    if (!r.ok) {
      appearanceError = MA.errorText(r);
      render();
      return;
    }
    logoVersion += 1;
    data.appearance = {
      theme: r.data.theme,
      logoShape: r.data.logoShape,
      logo: r.data.logo,
      logoUrl: r.data.logoUrl,
    };
    render();
  }

  async function removeLogo() {
    appearanceBusy = true;
    appearanceError = null;
    render();
    const r = await MA.api('POST', '/api/settings/appearance/logo/remove', {});
    appearanceBusy = false;
    if (!r.ok) {
      appearanceError = MA.errorText(r);
      render();
      return;
    }
    data.appearance = {
      theme: r.data.theme,
      logoShape: r.data.logoShape,
      logo: r.data.logo,
      logoUrl: r.data.logoUrl,
    };
    render();
  }

  const SHAPE_OPTIONS = [
    ['circle', 'Circle'],
    ['square', 'Square'],
    ['squircle', 'Squircle'],
  ];

  const THEME_OPTIONS = [
    ['system', 'Same as the system'],
    ['light', 'Light'],
    ['dark', 'Dark'],
  ];

  function appearancePart() {
    const a = appearanceState();
    const logoUrl = currentLogoUrl();
    const agentName = data.agentName || 'Agent';
    const fileInput = el('input', {
      id: 'appearance-logo-input',
      type: 'file',
      className: 'sr-only',
      accept: 'image/png,image/jpeg,image/webp',
      attrs: { 'aria-label': 'Choose an image' },
      on: { change: function () {
        const file = fileInput.files && fileInput.files[0];
        fileInput.value = '';
        if (file) uploadLogo(file);
      } },
    });
    const chooseBtn = el('button', {
      type: 'button',
      className: 'secondary',
      text: 'Choose an image',
      disabled: appearanceBusy,
      on: { click: function () {
        if (typeof fileInput.click === 'function') fileInput.click();
      } },
    });
    const removeBtn = a.logo ? el('button', {
      type: 'button',
      className: 'secondary',
      text: 'Remove the logo',
      disabled: appearanceBusy,
      on: { click: removeLogo },
    }) : null;

    const shapeChoices = el('fieldset', { className: 'choices' }, [
      el('legend', { text: 'Logo shape' }),
      el('div', { className: 'shape-grid' }, SHAPE_OPTIONS.map(function (opt) {
        const val = opt[0];
        const label = opt[1];
        const id = 'shape-' + val;
        const selected = a.logoShape === val;
        const input = el('input', {
          id: id,
          type: 'radio',
          name: 'logo_shape',
          value: val,
          checked: selected,
          on: { change: function () { if (input.checked) saveAppearance({ logoShape: val }); } },
        });
        return el('label', { htmlFor: id, className: 'shape-choice' + (selected ? ' selected' : '') }, [
          input,
          MA.avatar({ name: agentName, logoUrl: logoUrl, shape: val, size: 'md' }),
          el('span', { text: label }),
        ]);
      })),
    ]);

    const themeChoices = el('fieldset', { className: 'choices' }, [
      el('legend', { text: 'Theme' }),
      el('div', { className: 'theme-grid' }, THEME_OPTIONS.map(function (opt) {
        const val = opt[0];
        const label = opt[1];
        const id = 'theme-' + val;
        const selected = a.theme === val;
        const input = el('input', {
          id: id,
          type: 'radio',
          name: 'theme',
          value: val,
          checked: selected,
          on: { change: function () { if (input.checked) saveAppearance({ theme: val }); } },
        });
        return el('label', { htmlFor: id, className: 'theme-choice' + (selected ? ' selected' : '') }, [
          input,
          el('span', { text: label }),
        ]);
      })),
    ]);

    return card('part-appearance', 'Appearance', [
      el('div', { className: 'appearance-logo-row' }, [
        MA.avatar({ name: agentName, logoUrl: logoUrl, shape: a.logoShape, size: 'lg', alt: agentName + ' logo' }),
        el('div', { className: 'appearance-logo-actions' }, [fileInput, chooseBtn, removeBtn]),
      ]),
      appearanceError ? el('p', { className: 'error', attrs: { role: 'alert' }, text: appearanceError }) : null,
      shapeChoices,
      themeChoices,
    ], {
      info: MA.info('The logo and theme apply to both local pages and the update progress page. Images may be PNG, JPEG or WebP up to 2 MB, stored in appearance/ in the root folder.', { label: 'About appearance' }),
    });
  }

  // ------------------------------------------------------------ the parts

  function agentPart() {
    const fields = [
      field('agent_name', 'Agent name', 'text', { help: 'Free text, such as Ada. It replaces {agent name} in the core system prompt.', emptyIsDefault: false }),
      field('default_surface', 'Default surface', 'select', {
        help: 'Where approval requests, notices and reports of timer runs go. Telegram needs your Telegram account.',
        choices: [{ value: 'terminal', text: 'Terminal' }, { value: 'telegram', text: 'Telegram' }],
        showDefault: false,
      }),
    ];
    const core = el('textarea', { id: 'core-prompt', rows: 16, spellcheck: false, value: data.texts.corePrompt });
    const notesText = el('textarea', { id: 'note-paragraph', rows: 6, value: data.texts.noteParagraph });
    async function saveTexts(body, what) {
      const r = await MA.api('POST', '/api/setup/texts', body);
      note('agent', r.ok ? 'ok' : 'bad', r.ok ? what + ' is saved. It applies from the next run.' : MA.errorText(r));
      await reload();
    }
    return card('part-agent', 'Agent', [
      noteNode('agent'),
      configForm(fields, 'Save name and surface'),
      headingInfo('h3', 'Core system prompt', data.texts.corePromptIsDefault ? 'This is the default text. It is the first part of the system prompt of every run.' : 'This is your own text, from core-prompt.md. It is the first part of the system prompt of every run.'),
      el('div', { className: 'field' }, [el('label', { htmlFor: 'core-prompt', text: 'Core system prompt' }), core]),
      el('div', { className: 'row' }, [
        el('button', { type: 'button', text: 'Save the core system prompt', on: { click: function () { saveTexts({ corePrompt: core.value }, 'The core system prompt'); } } }),
        el('button', { type: 'button', className: 'secondary', text: 'Use the default text', on: { click: function () { saveTexts({ corePrompt: '' }, 'The default core system prompt'); } } }),
      ]),
      headingInfo('h3', 'Paragraph about saving notes', 'Added after the mission instructions on every run. Leave it empty to have no paragraph: the file note-paragraph.md is then removed.'),
      el('div', { className: 'field' }, [el('label', { htmlFor: 'note-paragraph', text: 'Paragraph about saving notes' }), notesText]),
      el('button', { type: 'button', text: 'Save the paragraph', on: { click: function () { saveTexts({ noteParagraph: notesText.value }, 'The paragraph about saving notes'); } } }),
    ]);
  }

  // ------------------------------------------------------------ the model login (§A.5)

  async function checkLogin() {
    const r = await MA.api('POST', '/api/setup/login/check');
    if (r.ok) note('login', 'ok', 'The model login works.');
    else note('login', 'bad', MA.errorText(r));
    await reload();
  }

  /** Asks the harness to start Anthropic's sign-in program. It opens Anthropic's page in the browser of this computer. */
  async function startSignIn() {
    const r = await MA.api('POST', '/api/setup/login/start');
    if (!r.ok) note('login', 'bad', MA.errorText(r));
    else if (r.data.signIn.state === 'failed') note('login', 'bad', r.data.signIn.reason);
    else delete notes.login;
    await reload();
  }

  /** Saves the chosen login. Choosing the plan starts the sign-in at once, unless the login is ready. */
  async function chooseLogin(value) {
    if (value === String(data.config.values.model_login)) return;
    const r = await MA.api('POST', '/api/setup/config', { values: { model_login: value } });
    if (!r.ok) {
      note('login', 'bad', MA.errorText(r));
      await reload();
      return;
    }
    delete notes.login;
    await reload();
    if (!data || value !== 'subscription' || data.login.state === 'ready') return;
    if (data.login.state === 'unknown') {
      // Another reason keeps the pause, so the harness did not check the login. The page checks it first.
      const check = await MA.api('POST', '/api/setup/login/check');
      if (check.ok) {
        await reload();
        return;
      }
    }
    await startSignIn();
  }

  function watchSignIn() {
    if (signInTimer !== null) {
      clearTimeout(signInTimer);
      signInTimer = null;
    }
    if (!data || !data.login.signIn || data.login.signIn.state !== 'waiting') return;
    signInTimer = setTimeout(async function () {
      signInTimer = null;
      const r = await MA.api('GET', '/api/setup/login/sign-in');
      if (stopped) return;
      if (!r.ok || r.data.signIn.state === 'waiting') {
        watchSignIn();
        return;
      }
      const s = r.data.signIn;
      if (s.state === 'done') {
        note('login', 'ok', 'You are signed in with your Claude plan. The login is ready.');
        if (wizard === 2) {
          carried = { step: 3, text: 'Step 2 is done. You are signed in with your Claude plan.' };
          wizard = 3;
        }
      } else {
        note('login', s.state === 'cancelled' ? 'warn' : 'bad', s.reason);
      }
      await reload();
    }, 1500);
  }

  function loginStatus() {
    const l = data.login;
    if (l.state === 'ready') return el('p', { className: 'status-line' }, [el('span', { className: 'badge ok', text: 'ready' }), ' The model login works.']);
    if (l.state === 'not_ready') {
      // With the plan, the sign-in box above says what to do. The long reason would repeat it.
      if (l.modelLogin === 'subscription') return el('p', { className: 'status-line' }, [el('span', { className: 'badge bad', text: 'not ready' }), ' No sign-in with a Claude plan was found.']);
      if (l.modelLogin === 'api_key' && !l.apiKeyPresent) return el('p', { className: 'status-line' }, [el('span', { className: 'badge bad', text: 'not ready' }), ' No key is stored yet.']);
      return el('div', { className: 'status-line' }, [el('span', { className: 'badge bad', text: 'not ready' }), ' ', el('span', { text: l.reason })]);
    }
    return el('p', { className: 'status-line' }, [el('span', { className: 'badge warn', text: 'not checked' }), ' ', l.reason]);
  }

  /** One of the two login cards. It is a real radio input with its label. */
  function loginChoice(value, title, text, chosen) {
    const id = 'login-' + value.replace(/_/g, '-');
    const input = el('input', { id: id, type: 'radio', name: 'model_login', value: value, checked: chosen === value, on: { change: function () {
      if (input.checked) chooseLogin(value);
    } } });
    return el('label', { htmlFor: id, className: 'choice' + (chosen === value ? ' selected' : '') }, [
      input,
      el('span', { className: 'choice-label' }, [el('span', { className: 'choice-title', text: title }), el('span', { className: 'choice-text', text: text })]),
    ]);
  }

  /** The terminal command, for when the automatic sign-in does not work. */
  function terminalSignIn(open) {
    const command = data.login.signInCommand;
    const copied = el('span', { className: 'muted small', attrs: { role: 'status' } });
    return el('details', { className: 'more', open: !!open }, [
      el('summary', { text: 'Sign in from a terminal instead' }),
      el('p', { text: "Run this command in a terminal on this computer. It starts the same sign-in of Anthropic. This page does not run it, and the agent never sees your login." }),
      el('pre', { text: command }),
      el('div', { className: 'row' }, [
        el('button', { type: 'button', className: 'secondary', text: 'Copy the command', on: { click: async function () {
          copied.textContent = (await MA.copy(command)) ? 'Copied.' : 'The browser did not allow copying. Select the text instead.';
        } } }),
        copied,
      ]),
      el('p', { className: 'help', text: 'Then press Check again.' }),
    ]);
  }

  /** What goes under the plan card: the sign-in, its waiting state, or the ready state. */
  function planPanel() {
    const l = data.login;
    const s = l.signIn || { state: 'idle' };
    const items = [];
    if (l.state === 'ready') {
      items.push(el('p', { className: 'muted small', text: 'Signed in.' }));
    } else if (s.state === 'waiting') {
      items.push(el('div', { className: 'wait', attrs: { role: 'status' } }, [
        el('p', { className: 'wait-title' }, [el('span', { className: 'spinner', attrs: { 'aria-hidden': 'true' } }), 'Waiting for you to sign in']),
        el('p', { text: "Anthropic's sign-in page opened in the browser of this computer. Approve the sign-in there. This page moves on by itself." }),
        el('p', { className: 'help', text: 'The page waits until ' + MA.time(s.expiresAt) + '. If no page opened, stop waiting and sign in from a terminal instead.' }),
        el('button', { type: 'button', className: 'secondary', text: 'Stop waiting', on: { click: async function () {
          await MA.api('POST', '/api/setup/login/cancel');
        } } }),
      ]));
    } else if (!l.signInAvailable) {
      items.push(el('p', { className: 'error', attrs: { role: 'alert' }, text: 'Claude Code was not found on this computer, so this page cannot start the sign-in. Sign in from a terminal instead, with the command below.' }));
    } else {
      items.push(el('p', { text: "You sign in on Anthropic's own page, in the browser of this computer. The agent never sees your login. Claude Code keeps it in this agent's folder." }));
      items.push(el('button', { type: 'button', text: 'Sign in with my Claude plan', on: { click: startSignIn } }));
    }
    if (l.state !== 'ready') items.push(terminalSignIn(!l.signInAvailable));
    return items;
  }

  function apiKeyPanel() {
    return [
      secretRow(data.login.apiKeyId, data.login.apiKeyPresent, 'API key', 'login'),
    ];
  }

  function loginPart() {
    const chosen = String(data.config.values.model_login);
    const errors = data.config.fieldErrors.model_login || [];
    const panel = function (items) { return el('div', { className: 'choice-panel' }, items); };
    return el('div', { className: 'login' }, [
      noteNode('login'),
      el('fieldset', { className: 'choices' }, [
        el('legend', { className: 'sr-only', text: 'How runs log in to the model' }),
        loginChoice('subscription', 'My own Claude plan', 'Runs use your Pro or Max plan and draw from its usage limits.', chosen),
        chosen === 'subscription' ? panel(planPanel()) : null,
        loginChoice('api_key', 'An API key', 'Runs use a key from the Claude Console and are billed to that account.', chosen),
        chosen === 'api_key' ? panel(apiKeyPanel()) : null,
      ]),
      errors.map(function (t) { return el('p', { className: 'error', attrs: { role: 'alert' }, text: t }); }),
      el('div', { className: 'row login-foot' }, [
        loginStatus(),
        el('button', { type: 'button', className: 'quiet', text: 'Check again', on: { click: checkLogin } }),
      ]),
    ]);
  }

  function modelFields() {
    return [
      field('default_model', 'Default model', 'text', { help: 'The model of a mission whose manifest sets none.' }),
      field('default_effort', 'Default effort', 'select', { choices: effortChoices() }),
      field('triage_model', 'Triage model', 'text', { help: 'The fast model of the chat mission and of the scope check.' }),
      field('triage_effort', 'Triage effort', 'select', { choices: effortChoices() }),
    ];
  }

  function readyField() {
    return field('keep_chat_process_ready', 'Keep a process ready for the chat mission', 'boolean', { help: 'The next answer of the chat mission skips the start of a process. It holds about 250 MB more memory.' });
  }

  function limitFields() {
    return [
      field('run_limits.max_steps', 'Steps per run', 'number', { help: 'One step is one model call. A manifest can only lower it.' }),
      field('run_limits.max_cost_usd', 'Cost per run, in dollars', 'number', { help: 'A manifest can only lower it.' }),
      field('run_limits.max_minutes', 'Time per run, in minutes', 'number', { help: 'A manifest can only lower it.' }),
      field('max_cost_per_day_usd', 'Cost per day, in dollars', 'number', { help: 'For the whole agent. Timers and events start no run after it is reached.' }),
      field('approval_wait_hours', 'Wait for an approval, in hours', 'number', { help: 'An action with no answer is cancelled after this time.' }),
      field('triage_switch_confidence', 'Confidence needed to propose another mission', 'number', { help: 'Between 0 and 1.' }),
      field('retries_after_failure', 'Retries after a failed run', 'number'),
      field('max_index_line_chars', 'Longest line in a memory index, in characters', 'number'),
      field('max_note_bytes', 'Largest note file, in bytes', 'number'),
      field('core_memory_max_lines', 'Core memory lines', 'number'),
      field('core_memory_max_line_chars', 'Longest core memory line, in characters', 'number'),
      field('max_instructions_chars', 'Longest mission instructions, in characters', 'number'),
      field('max_description_chars', 'Longest mission description, in characters', 'number'),
    ];
  }

  function loginCard() {
    const l = data.login;
    const dot = libraryDotInfo(Object.assign({ kind: 'login' }, l));
    return el('section', { className: 'card', id: 'part-login' }, [
      itemHead({
        iconKind: 'login',
        iconId: 'login',
        title: 'Model login',
        dot: dot,
        guide: loginGuide(),
      }),
      loginPart(),
    ]);
  }

  function modelsPart() {
    return card('part-models', 'Models', [
      configForm(modelFields().concat([readyField()]), 'Save models'),
    ], { info: 'A manifest can set its own model and effort. These are the defaults.' });
  }

  function limitsPart() {
    return card('part-limits', 'Limits', [
      el('div', null, configForm(limitFields(), 'Save limits')),
    ], { info: 'Empty a box to go back to its default.' });
  }

  // ------------------------------------------------------------ Telegram (§5.1 step 3)

  // The Telegram part has three stages: create the bot, paste its token, connect the account.
  // Only the current stage is open. A stage that is done is one line with a check mark.
  // The page checks the bot after the token is saved, and starts the pairing by itself.

  const BOTFATHER = 'https://t.me/BotFather';

  // What the Telegram stages know that the harness does not keep. Kept in the page only.
  const tg = {
    // True when the user says that the bot exists, before a token is stored.
    haveBot: false,
    // True while the user enters a token for a bot that is already connected, and during a save.
    newToken: false,
    checking: false,
    // The text of the last save or bot check that failed.
    tokenError: null,
    // The text of the last start of a pairing that failed.
    pairError: null,
    // The page checks the bot by itself once, and starts the pairing by itself once.
    autoChecked: false,
    autoPaired: false,
    // A short text for a screen reader, after a stage ends.
    said: '',
  };

  /** Asks the harness to check the bot with Telegram. The answer gives the bot's user name. */
  async function checkBot() {
    tg.checking = true;
    tg.tokenError = null;
    render();
    const r = await MA.api('POST', '/api/setup/telegram/check');
    tg.checking = false;
    if (r.ok && r.data && r.data.ok) {
      tg.newToken = false;
      tg.said = 'Bot @' + r.data.username + ' connected.';
    } else {
      tg.tokenError = MA.errorText(r);
    }
    await reload();
  }

  /** Stores the token in one POST, empties the box, and checks the bot at once. */
  async function saveToken(input, button) {
    let value = input.value;
    input.value = '';
    if (value.trim() === '') {
      tg.tokenError = 'The box is empty. Paste the token that BotFather sent you.';
      render();
      return;
    }
    button.disabled = true;
    tg.newToken = true;
    tg.tokenError = null;
    const r = await MA.api('POST', '/api/setup/secret', { id: data.telegram.tokenId, value: value });
    value = '';
    if (!r.ok) {
      tg.tokenError = MA.errorText(r);
      await reload();
      return;
    }
    tg.autoChecked = true;
    await checkBot();
  }

  async function startPairing() {
    tg.autoPaired = true;
    tg.pairError = null;
    const r = await MA.api('POST', '/api/setup/telegram/pair');
    if (!r.ok) tg.pairError = MA.errorText(r);
    await reload();
  }

  /** True when the bot works, so the account can be connected. */
  function canPair() {
    const t = data.telegram;
    return t.tokenPresent && !!t.bot && !tg.newToken && !tg.checking;
  }

  /** Checks the bot and starts the pairing by themselves, each once, while the Telegram stages show. */
  function telegramAuto() {
    // Only while the Telegram stages show: in step 3 of the first setup, or on the Telegram page.
    if (!data || (wizard !== null && wizard !== 3) || (wizard === null && !(route.key === 'library/integrations' && route.rest[0] === 'telegram'))) return;
    const t = data.telegram;
    if (t.tokenPresent && !t.bot && !tg.checking && !tg.autoChecked && !tg.newToken) {
      tg.autoChecked = true;
      checkBot();
      return;
    }
    if (canPair() && t.userId === null && t.pairing.state === 'idle' && !tg.autoPaired && !tg.pairError) startPairing();
  }

  function watchPairing() {
    if (pairTimer !== null) {
      clearTimeout(pairTimer);
      pairTimer = null;
    }
    if (!data || data.telegram.pairing.state !== 'waiting') return;
    pairTimer = setTimeout(async function () {
      pairTimer = null;
      const r = await MA.api('GET', '/api/setup/telegram/pair');
      if (!r.ok) return;
      if (r.data.pairing.state === 'waiting') {
        watchPairing();
        return;
      }
      const p = r.data.pairing;
      const t = data.telegram;
      if (p.state === 'paired') {
        tg.said = 'Your Telegram account is paired.';
        if (wizard === 3) {
          // The step is done, so the page moves on. The next step says so in one small line.
          carried = { step: 4, text: 'Step 3 is done. Your Telegram account is paired' + (t.bot ? ' with @' + t.bot.username : '') + '.' };
          wizard = 4;
        } else if (wizard === null) {
          note('telegram', 'ok', 'Your Telegram account is paired. The bot now accepts messages from that account only.');
        }
      } else if (t.userId !== null && wizard === null) {
        // A pairing of another account ended without a new account. Stage 3 stays done, so a note says it.
        note('telegram', p.state === 'cancelled' ? 'warn' : 'bad', p.reason);
      }
      await reload();
    }, 2000);
  }

  /** One stage. state is done, open or later. head holds the quiet actions next to the title. */
  function stage(n, state, title, items, head) {
    return el('li', { className: 'stage ' + state, attrs: state === 'open' ? { 'aria-current': 'step' } : {} }, [
      el('span', { className: 'stage-mark', attrs: { 'aria-hidden': 'true' }, text: state === 'done' ? '✓' : String(n) }),
      el('div', { className: 'stage-body' }, [
        el('div', { className: 'stage-head' }, [
          el('h3', { className: 'stage-title' }, [state === 'done' ? el('span', { className: 'sr-only', text: 'Done: ' }) : null, title]),
          head || null,
        ]),
      ].concat(items || [])),
    ]);
  }

  function quietButton(text, onClick) {
    return el('button', { type: 'button', className: 'quiet', text: text, on: { click: onClick } });
  }

  function checkingLine() {
    return el('p', { className: 'wait-title small', attrs: { role: 'status' } }, [el('span', { className: 'spinner', attrs: { 'aria-hidden': 'true' } }), 'Checking the bot with Telegram.']);
  }

  /** Stage 1: the user creates the bot in a chat with BotFather. */
  function createBotItems() {
    const copied = el('span', { className: 'muted small', attrs: { role: 'status' } });
    const name = data.agentName ? data.agentName : 'Ada';
    return [
      el('p', { text: 'BotFather is the Telegram bot that creates bots. Only a person can do this step, so the page cannot do it for you.' }),
      el('a', { className: 'button', href: BOTFATHER, text: 'Open BotFather in Telegram' }),
      el('ol', { className: 'send-list' }, [
        el('li', null, ['In Telegram, search for ', el('code', { text: '@BotFather' }), ' and open the chat with the blue check mark. The button above does the same when Telegram is on this computer.']),
        el('li', null, [
          'Send ', el('code', { text: '/newbot' }), '.',
          el('button', { type: 'button', className: 'quiet copy', text: 'Copy', attrs: { 'aria-label': 'Copy /newbot' }, on: { click: async function () {
            copied.textContent = (await MA.copy('/newbot')) ? 'Copied.' : 'The browser did not allow copying.';
          } } }),
          copied,
        ]),
        el('li', { text: 'Send a name for the bot, such as ' + name + '.' }),
        el('li', null, ['Send a user name that ends in ', el('code', { text: 'bot' }), ', such as ', el('code', { text: 'my_agent_bot' }), '.']),
        el('li', { text: 'BotFather answers with a token. Copy it.' }),
      ]),
      el('button', { type: 'button', className: 'secondary', text: 'I have the token', on: { click: function () { tg.haveBot = true; render(); } } }),
    ];
  }

  /** Stage 2: the token. It is sent once and never shown again. Saving it checks the bot. */
  function tokenItems() {
    const t = data.telegram;
    // A check that the page started by itself shows only that it checks.
    if (tg.checking && !tg.newToken) return [checkingLine()];
    const inputId = 'secret-' + t.tokenId.replace(/[^a-z0-9]+/g, '-');
    const input = el('input', {
      id: inputId,
      type: 'password',
      autocomplete: 'new-password',
      spellcheck: false,
      placeholder: '123456789:ABCdefGhIJKlmNoPQRsTUVwxyZ',
      attrs: tg.tokenError ? { 'aria-describedby': 'tg-token-error', 'aria-invalid': 'true' } : { 'aria-invalid': 'false' },
    });
    const button = el('button', { type: 'submit', text: 'Save and check', disabled: tg.checking });
    const form = el('form', { className: 'row input-row', attrs: { 'aria-label': 'Bot token' } }, [input, button]);
    form.addEventListener('submit', function (ev) {
      ev.preventDefault();
      saveToken(input, button);
    });
    const quiet = [];
    if (!t.tokenPresent) quiet.push(quietButton('Show how to create the bot', function () { tg.haveBot = false; tg.tokenError = null; render(); }));
    if (t.tokenPresent && t.bot && tg.newToken && !tg.checking) quiet.push(quietButton('Keep @' + t.bot.username, function () { tg.newToken = false; tg.tokenError = null; render(); }));
    if (t.tokenPresent && tg.tokenError && !tg.checking) quiet.push(quietButton('Check again', checkBot));
    if (t.tokenPresent && wizard === null && !tg.checking) {
      quiet.push(el('button', { type: 'button', className: 'danger', text: 'Delete the token', on: { click: async function () {
        if (!window.confirm('Delete the bot token from the Keychain?')) return;
        const r = await MA.api('POST', '/api/setup/secret/delete', { id: t.tokenId });
        tg.newToken = false;
        tg.haveBot = false;
        tg.tokenError = r.ok ? null : MA.errorText(r);
        if (r.ok) note('telegram', 'ok', 'The bot token is deleted from the Keychain.');
        await reload();
      } } }));
    }
    return [
      el('div', { className: 'field' }, [
        el('label', { htmlFor: inputId, text: 'Bot token' }),
        form,
      ]),
      tg.checking ? checkingLine() : null,
      tg.tokenError ? el('p', { className: 'error', id: 'tg-token-error', attrs: { role: 'alert' }, text: tg.tokenError }) : null,
      quiet.length > 0 ? el('div', { className: 'row stage-actions' }, quiet) : null,
    ];
  }

  /** The QR code of the link, for the camera of a phone. Dark squares on white, with a quiet zone of four squares. */
  function qrNode(rows, who) {
    return MA.qr(rows, 'QR code of the link that opens ' + who + ' in Telegram with the pairing code. The button "Open your bot in Telegram" does the same.');
  }

  /** Stage 3: the account. The link opens the bot with the code, and Start sends it. */
  function pairItems() {
    const t = data.telegram;
    const p = t.pairing;
    const who = t.bot ? '@' + t.bot.username : 'your bot';
    if (p.state === 'waiting') {
      const link = t.pairLink;
      const stop = quietButton('Stop waiting', async function () {
        await MA.api('POST', '/api/setup/telegram/pair/cancel');
      });
      const until = el('p', { className: 'help', text: 'The page waits until ' + MA.time(p.expiresAt) + '. The first account that sends the code becomes the account of the agent.' });
      if (!link) {
        return [el('div', { className: 'wait' }, [
          el('p', { className: 'wait-title', attrs: { role: 'status' } }, [el('span', { className: 'spinner', attrs: { 'aria-hidden': 'true' } }), 'Waiting for the code']),
          el('p', { text: 'Send this code to ' + who + ' in a private chat. This page moves on by itself.' }),
          el('pre', { className: 'code-big', text: p.code }),
          until,
          stop,
        ])];
      }
      return [el('div', { className: 'wait' }, [
        el('p', { className: 'wait-title', attrs: { role: 'status' } }, [el('span', { className: 'spinner', attrs: { 'aria-hidden': 'true' } }), 'Waiting for you to press Start in Telegram']),
        el('div', { className: 'pair' }, [
          t.pairQr ? el('div', { className: 'pair-qr' }, [
            qrNode(t.pairQr, who),
            el('p', { className: 'help', text: 'Scan it with the camera of your phone, then press Start in Telegram.' }),
          ]) : null,
          el('div', { className: 'pair-text' }, [
            el('a', { className: 'button', href: link, text: 'Open your bot in Telegram' }),
            el('p', { text: 'Telegram opens the chat with ' + who + '. Press Start there. The bot does not reply, and this page moves on by itself.' }),
            el('p', { className: 'help' }, ['Or send this code to ' + who + ': ', el('code', { className: 'pair-code', text: p.code })]),
          ]),
        ]),
        until,
        stop,
      ])];
    }
    const items = [];
    if (tg.pairError) items.push(el('p', { className: 'error', attrs: { role: 'alert' }, text: tg.pairError }));
    else if (p.state === 'failed') items.push(el('p', { className: 'error', attrs: { role: 'alert' }, text: p.reason }));
    else if (p.state === 'cancelled') items.push(el('p', { className: 'muted', attrs: { role: 'status' }, text: p.reason }));
    items.push(el('p', { text: 'The page shows a link to your bot. You press Start, and the bot learns your account.' }));
    items.push(el('button', { type: 'button', text: p.state === 'idle' && !tg.pairError ? 'Connect my account' : 'Try again', on: { click: startPairing } }));
    return items;
  }

  /** The three stages. The wizard and the Telegram part of all settings both show them. */
  function telegramStages() {
    const t = data.telegram;
    const p = t.pairing;
    const s1 = t.tokenPresent || tg.haveBot;
    const s2 = t.tokenPresent && !!t.bot && !tg.newToken;
    const s3 = t.userId !== null && p.state !== 'waiting';
    const list = [];

    list.push(s1
      ? stage(1, 'done', 'Bot created in BotFather')
      : stage(1, 'open', 'Create the bot', createBotItems()));

    if (s2) {
      list.push(stage(2, 'done', 'Bot @' + t.bot.username + ' connected', [],
        quietButton('Use another bot', function () { tg.newToken = true; tg.tokenError = null; render(); })));
    } else {
      list.push(stage(2, s1 ? 'open' : 'later', 'Paste the token', s1 ? tokenItems() : []));
    }

    if (s3) {
      list.push(stage(3, 'done', 'Paired with the account ' + t.userId, wizard === null
        ? [el('p', { className: 'help stage-detail', text: 'The bot accepts messages from this account only. ' + (t.surfaceRunning ? 'The agent reads its messages now.' : 'The agent does not read its messages now.') })]
        : []));
    } else if (s2) {
      list.push(stage(3, 'open', 'Connect your account', pairItems()));
    } else {
      list.push(stage(3, 'later', 'Connect your account', []));
    }

    const said = tg.said;
    tg.said = '';
    return el('div', { className: 'telegram' }, [
      el('ol', { className: 'stages', attrs: { 'aria-label': 'Set up Telegram' } }, list),
      el('p', { className: 'sr-only', attrs: { role: 'status' }, text: said }),
    ]);
  }

  function telegramPart() {
    const t = data.telegram;
    const items = [
      noteNode('telegram'),
      telegramStages(),
    ];
    if (t.userId !== null && t.pairing.state !== 'waiting') {
      items.push(el('div', { className: 'row stage-actions' }, [
        el('button', { type: 'button', className: 'secondary', text: 'Pair another account', on: { click: async function () {
          delete notes.telegram;
          await startPairing();
          if (tg.pairError) {
            note('telegram', 'bad', tg.pairError);
            tg.pairError = null;
            render();
          }
        } } }),
        el('button', { type: 'button', className: 'danger', text: 'Stop using Telegram', on: { click: async function () {
          if (!window.confirm('Remove your Telegram account from the agent? You then chat with the agent in a terminal on this computer.')) return;
          // The page must not start a new pairing by itself after this.
          tg.autoPaired = true;
          const r = await MA.api('POST', '/api/setup/telegram/forget');
          note('telegram', r.ok ? 'ok' : 'bad', r.ok ? 'Telegram is no longer used. The bot token stays in the Keychain until you delete it.' : MA.errorText(r));
          await reload();
        } } }),
      ]));
    }
    const dot = libraryDotInfo(Object.assign({ kind: 'telegram' }, t));
    return el('section', { className: 'card', id: 'part-telegram' }, [
      itemHead({
        iconKind: 'telegram',
        iconId: 'telegram',
        title: 'Telegram',
        dot: dot,
        guide: telegramGuide(),
      }),
    ].concat(items));
  }

  // ------------------------------------------------------------ credentials and service

  function credentialsPart() {
    const list = data.credentials;
    const rows = list.length === 0
      ? [el('p', { className: 'muted', text: 'No credential is required now.' })]
      : list.map(function (c) { return secretRow(c.id, c.present, c.id, 'credentials'); });
    // The Keychain items of the Google and X accounts: the sign-in writes them, so there is no field to type one.
    const accountRows = function (title, items) {
      return items.length === 0 ? [] : [
        el('h3', { text: title }),
        el('ul', { className: 'facts' }, items.map(function (c) {
          return el('li', { className: 'help meta' }, [el('code', { text: c.id }), ' ', el('span', { className: 'badge ' + (c.present ? 'ok' : 'bad'), text: c.present ? 'value present' : 'no value: sign in on the page of the account' })]);
        })),
      ];
    };
    const googleRows = accountRows('Google accounts', data.googleCredentials || []).concat(accountRows('X accounts', data.xCredentials || []));
    const dot = libraryDotInfo({ kind: 'credentials', list: list });
    return el('section', { className: 'card', id: 'part-credentials' }, [
      itemHead({
        iconKind: 'credentials',
        iconId: 'credentials',
        title: 'Credentials',
        dot: dot,
        guide: credentialsGuide(),
      }),
      noteNode('credentials'),
    ].concat(rows).concat(googleRows));
  }

  // ------------------------------------------------------------ the guides of Library, Integrations (chapter 5.5)

  // The parts of a guide. Each one returns nodes with text set through MA.el.
  const G = {
    p: function (parts) { return el('p', null, parts); },
    steps: function (items) { return el('ol', null, items.map(function (x) { return el('li', null, x); })); },
    list: function (items) { return el('ul', null, items.map(function (x) { return el('li', null, x); })); },
    code: function (text) { return el('code', { text: text }); },
    pre: function (text) { return el('pre', { text: text }); },
    // A link to an outside page. MA.el allows only the few pages of a guide.
    out: function (href, text) { return el('a', { href: href, text: text }); },
    // A link inside the Settings page. It closes the guide, like every change of page.
    link: function (path, text) { return navLink(path, text); },
  };

  function integrationsGuide() {
    return MA.guide({
      id: 'integrations',
      title: 'How integrations work',
      sections: function () {
        return [
          { id: 'what', title: 'What an integration is', body: [
            G.p('An integration connects the agent to a service outside it. Missions use a service through the tools and triggers of its integration.'),
            G.p('Only you can connect, change or remove an integration, in person, on these pages. No model can do it.'),
          ] },
          { id: 'kinds', title: 'What each kind gives', body: [
            G.list([
              'The model login is how runs log in to the model, with your own Claude plan or with an API key.',
              'With Telegram, you chat with your agent from your phone.',
              'A Google account gives a Gmail tool, a Google Calendar tool and a Google Drive tool, with triggers for new mail, calendar events and changed files.',
              'An X account gives a tool for posts, with triggers for new mentions and new posts.',
              'The credentials are the secret values that the harness, the tools and the triggers need.',
            ]),
            G.p(['MCP servers have their own page in the Library: ', G.link('/settings/library/mcp', 'Open MCP servers'), '.']),
          ] },
          { id: 'connect', title: 'Connect an account', body: [
            G.p('Press "Connect an account" and choose "Google account" or "X account". You can connect several accounts of each kind. The form of a new account has its own guide with every step.'),
          ] },
          { id: 'access', title: 'No access until you give it', body: [
            G.p('A new account gives no mission any access. Each operation of its tools is Off for every mission until you set it in the Access tab of that mission.'),
            G.p(['Open a mission in ', G.link('/settings/missions', 'Missions'), ', then its Access tab.']),
          ] },
          { id: 'secrets', title: 'Secrets', body: [
            G.p('A secret, such as a token, a key or a client secret, goes to the macOS Keychain. No file holds it, and the pages never show it.'),
          ] },
          { id: 'dots', title: 'The dot of each tile', body: [
            G.p('The dot at the corner of a tile shows the state of the integration:'),
            G.list([
              'A green dot means that an account works and a mission uses it. The model login, Telegram and the credentials have a green dot when they work.',
              'A light grey dot means that an account is ready and no mission uses it. Telegram has a light grey dot when it is paired but the agent does not read its messages now.',
              'A dark grey dot means that it is not configured, or that a credential has no value.',
              'An amber dot means that it waits for something, such as a sign-in, the pairing of your Telegram account, or a check of the model login.',
              'A red dot means that it is broken, that its sign-in ended, or that the model login is not ready.',
            ]),
          ] },
        ];
      },
    });
  }

  function loginGuide() {
    return MA.guide({
      id: 'login',
      title: 'How the model login works',
      sections: function () {
        return [
          { id: 'ways', title: 'Two ways to log in', body: [
            G.p('Runs log in to the model in one of two ways. One of them is required.'),
            G.list([
              'With your own Claude plan, runs use your Pro or Max plan and draw from its usage limits. This is the default. On the page it is "My own Claude plan".',
              'With an API key, runs use a key from the Claude Console and are billed to that account. On the page it is "An API key".',
            ]),
          ] },
          { id: 'plan', title: 'Sign in with your Claude plan', body: [
            G.steps([
              'Choose "My own Claude plan", or press "Sign in with my Claude plan".',
              "The page starts Anthropic's own sign-in program. It opens Anthropic's sign-in page in the browser of this computer.",
              'Approve the sign-in there. The page waits, and moves on when the sign-in is done.',
            ]),
            G.p('The agent never reads, stores or passes on your Claude login. Claude Code keeps it in the folder of this agent. Claude Code comes with the program, so you need no other install.'),
            G.p('A sign-in ends after some time. The agent then pauses, and this page offers the sign-in again.'),
          ] },
          { id: 'terminal', title: 'Sign in from a terminal', body: [
            G.p('When the page cannot start the sign-in, open "Sign in from a terminal instead". It shows the sign-in command of Claude Code for this agent. Run it in a terminal on this computer, then press "Check again".'),
            G.p(['The command ', G.code('mission-agent login-help'), ' prints the same command.']),
          ] },
          { id: 'key', title: 'Use an API key', body: [
            G.p('Choose "An API key", paste the key and press Save. The key goes to the macOS Keychain. No file holds it, and the page never shows it again.'),
          ] },
          { id: 'terms', title: 'Your agreement with Anthropic', body: [
            G.p('Claude Code runs on this computer and talks to Anthropic with your own sign-in. Nothing goes through anyone else, and the author of this program receives nothing from it.'),
            G.p('Your use of Claude through this agent is under your own agreement with Anthropic. Read the terms of Anthropic for the login you choose. Anthropic has not reviewed this project.'),
          ] },
        ];
      },
    });
  }

  function telegramGuide() {
    return MA.guide({
      id: 'telegram',
      title: 'How Telegram works',
      sections: function () {
        return [
          { id: 'what', title: 'What Telegram is for', body: [
            G.p('With Telegram, you chat with your agent from your phone. The agent writes to you in one chat.'),
            G.p('Telegram is optional. Without it, you chat with the agent in a terminal on this computer.'),
          ] },
          { id: 'stages', title: 'The three stages', body: [
            G.steps([
              ['Create a bot. In Telegram, open the chat with ', G.code('@BotFather'), ' and send ', G.code('/newbot'), ', a name, and a user name that ends in ', G.code('bot'), '. BotFather answers with a token.'],
              'Paste the token. The page stores it and checks the bot with Telegram at once.',
              'Connect your account. Open the link to your bot, or scan its QR code with your phone, and press Start. You can also send the code of six digits to your bot.',
            ]),
            G.p([G.out(BOTFATHER, 'Open BotFather in Telegram')]),
          ] },
          { id: 'paired', title: 'Who can write to the bot', body: [
            G.p('The bot accepts messages from the paired account only.'),
            G.p('To use another account, press "Pair another account". The first account that sends the code becomes the account of the agent.'),
          ] },
          { id: 'token', title: 'Where the token is kept', body: [
            G.p('The token is stored in the macOS Keychain. No file holds it, and the page never shows it again. "Delete the token" removes it from the Keychain.'),
          ] },
          { id: 'stop', title: 'Stop using Telegram', body: [
            G.p('Press "Stop using Telegram". The agent forgets your Telegram account, and you chat with it in a terminal on this computer. The bot token stays in the Keychain until you delete it.'),
          ] },
        ];
      },
    });
  }

  function credentialsGuide() {
    return MA.guide({
      id: 'credentials',
      title: 'How credentials work',
      sections: function () {
        return [
          { id: 'what', title: 'What this page lists', body: [
            G.p('Each credential that the harness, the tools and the triggers of active missions need, with whether it has a value.'),
          ] },
          { id: 'value', title: 'Set, replace or delete a value', body: [
            G.p('Paste the value and press Save. The value goes to the macOS Keychain in one request. No file holds it, and the page never shows it again.'),
            G.p('Replace stores a new value. Delete removes the value from the Keychain.'),
            G.p('Never type a secret value in a chat with the agent.'),
          ] },
          { id: 'accounts', title: 'Google and X accounts', body: [
            G.p('The Keychain items of each account are listed with whether they have a value. There is no field to type one.'),
            G.p('The sign-in on the page of each account writes these items, and the disconnect deletes them. The client secret is set in the Edit tab of the account.'),
          ] },
          { id: 'terminal', title: 'In a terminal', body: [
            G.p(['The command ', G.code('mission-agent secret'), ' does the same in a terminal. ', G.code('secret list'), ' shows this list. ', G.code('secret set'), ' and ', G.code('secret delete'), ' take the id of a credential. secret set asks for the value with hidden input.']),
          ] },
        ];
      },
    });
  }

  function serviceBody() {
    const items = [noteNode('service')];
    if (service === null) {
      items.push(el('p', { className: 'muted', text: 'Reading the state of the service.' }));
    } else if (!service.ok) {
      items.push(el('p', { className: 'error', text: service.error }));
    } else {
      const plan = service.plan;
      const st = service.status;
      let stateText = 'Not installed.';
      if (st && st.loaded) stateText = 'Installed and loaded' + (st.pid ? ', running as process ' + st.pid : '') + '.';
      else if (st && st.installed) stateText = 'The file is installed, but launchd has not loaded it.';
      if (service.statusError) stateText = 'The state could not be read: ' + service.statusError;
      items.push(el('p', { className: 'status-line' }, [el('strong', { text: 'State: ' }), stateText]));
      const facts = el('ul', { className: 'facts small' }, [
        el('li', null, ['The file ', el('code', { text: plan.plistPath })]),
        el('li', null, ['The label ', el('code', { text: plan.label })]),
        el('li', null, ['The command ', el('code', { text: plan.programArguments.join(' ') })]),
        el('li', null, ['The root folder ', el('code', { text: plan.root })]),
        el('li', null, ['The logs ', el('code', { text: plan.stdoutPath }), ' and ', el('code', { text: plan.stderrPath })]),
        el('li', null, ['The PATH of the harness, taken from the shell that started it: ', el('code', { text: plan.envPath })]),
      ]);
      if (wizard === null) items.push(el('h3', { text: 'What the install writes' }), facts);
      else items.push(el('details', { className: 'more' }, [el('summary', { text: 'What the install writes' }), facts]));
      items.push(el('details', { className: 'more' }, [el('summary', { text: 'Show the whole file' }), el('pre', { text: plan.plistText })]));
      if (!service.cliFound) items.push(el('p', { className: 'error', text: 'The built program ' + plan.programArguments[1] + ' cannot be found. Build it first with: npm run build' }));
      if (service.isThisHarness) items.push(el('p', { className: 'good', text: 'This harness runs as the service.' }));
      const button = el('button', { type: 'button', className: wizard === null ? '' : 'secondary', text: st && st.installed ? 'Install again' : 'Install the service', disabled: !service.cliFound || service.isThisHarness, on: { click: async function () {
        button.disabled = true;
        const r = await MA.api('POST', '/api/setup/service/install');
        if (r.ok) {
          note('service', r.data.heldBack ? 'warn' : 'ok', (r.data.handover
            ? 'The service is installed. This harness still runs in your terminal. Stop it there with Ctrl+C: the service then starts the harness within about ten seconds, and this page must be opened again with "mission-agent settings".'
            : 'The service is installed and loaded.')
            + (r.data.heldBack ? ' launchd held back its start. See "Restart after a crash" under Computer below.' : ''));
        } else {
          note('service', 'bad', MA.errorText(r));
        }
        await loadService();
        await loadSystem();
      } } });
      items.push(button);
    }
    return items;
  }

  function servicePart() {
    return card('part-service', 'Service', serviceBody(), {
      info: 'The service starts the harness when you log in, and starts it again after a crash. It is a LaunchAgent of your macOS account.',
    });
  }

  // ------------------------------------------------------------ the address of the pages (§5.8, §J.3)

  function addressBody() {
    const items = [noteNode('address')];
    if (address === null) {
      if (!addressLoading) loadAddress();
      items.push(el('p', { className: 'muted', text: 'Reading the address of the pages.' }));
      return items;
    }
    if (!address.ok) {
      items.push(el('p', { className: 'error', attrs: { role: 'alert' }, text: address.error }));
      return items;
    }
    const a = address;
    const min = typeof a.min === 'number' ? a.min : 1024;
    const max = typeof a.max === 'number' ? a.max : 65535;
    if (a.temporary) {
      items.push(el('div', { className: 'banner warn', attrs: { role: 'status' }, text: 'Port ' + a.setPort + ' was in use when the agent started. The pages answer on port ' + a.port + ' until the next start. Save to try port ' + a.setPort + ' again now, or choose another port.' }));
    }
    const hostInput = el('input', { id: 'address-host', type: 'text', value: a.host || '127.0.0.1', disabled: true });
    const initialPort = a.setPort !== null && a.setPort !== undefined ? a.setPort : (a.port !== null && a.port !== undefined ? a.port : '');
    const portInput = el('input', {
      id: 'address-port',
      type: 'number',
      min: min,
      max: max,
      step: 1,
      value: addressDraft !== null ? addressDraft : String(initialPort),
      disabled: addressMoving,
      attrs: { inputmode: 'numeric' },
      on: {
        input: function () { addressDraft = portInput.value; },
        change: function () { addressDraft = portInput.value; },
      },
    });
    items.push(el('div', { className: 'field' }, [
      labelInfo('address-host', 'IP address', 'Fixed. The pages answer to this computer only, so no other computer on the network can open them. To open them from another computer, use an SSH tunnel to the port below.'),
      hostInput,
    ]));
    items.push(el('div', { className: 'field' }, [
      labelInfo('address-port', 'Port', 'The agent asks for this port at each start. A whole number from 1024 to 65535. The field shows the port of the agent, which is free for it.'),
      portInput,
    ]));
    if (a.url) {
      items.push(el('p', null, ['The pages answer at ', el('code', { text: a.url }), ' now.']));
    }
    if (Array.isArray(a.xAccounts) && a.xAccounts.length > 0) {
      items.push(el('p', { className: 'help', text: 'Your X app stores the return address with the port. After a change, add the new address to the app at X. The page of the X account shows it.' }));
    }
    const saveButton = el('button', {
      type: 'button',
      text: 'Save the port',
      disabled: addressMoving,
      on: { click: async function () {
        const raw = String(portInput.value || '').trim();
        addressDraft = portInput.value;
        if (!/^[0-9]+$/.test(raw)) {
          note('address', 'bad', 'The port must be a whole number from ' + min + ' to ' + max + '.');
          render();
          return;
        }
        const n = Number(raw);
        if (!Number.isInteger(n) || n < min || n > max) {
          note('address', 'bad', 'The port must be a whole number from ' + min + ' to ' + max + '.');
          render();
          return;
        }
        if (n === a.port && !a.temporary) {
          note('address', 'ok', 'The port is already ' + n + '.');
          render();
          return;
        }
        const yes = await confirmDialog(
          'Change the port to ' + n + '?',
          'Every page of the agent that is open stops answering at the old address. This page moves to the new one. A bookmark or an SSH tunnel needs the new port. A sign-in that you started and did not finish must be started again.',
          'Change the port',
          false,
        );
        if (!yes) return;
        addressMoving = true;
        saveButton.disabled = true;
        const r = await MA.api('POST', '/api/settings/admin/address', { port: n });
        if (!r.ok) {
          addressMoving = false;
          note('address', 'bad', MA.errorText(r));
          render();
          return;
        }
        if (r.data && r.data.changed) {
          const url = r.data.url || ('http://' + (a.host || '127.0.0.1') + ':' + n);
          MA.stopWatching();
          note('address', 'ok', 'The pages now answer at ' + url + '. This page moves there.');
          render();
          stopped = true;
          setTimeout(function () {
            if (window.location && typeof window.location.assign === 'function') {
              window.location.assign(url + '/settings/admin/computer');
            }
          }, 700);
          return;
        }
        addressMoving = false;
        note('address', 'ok', 'The port is already ' + n + '.');
        await loadAddress();
      } },
    });
    items.push(actions([], saveButton));
    return items;
  }

  function addressPart() {
    return card('part-address', 'Address of the pages', addressBody(), {
      info: 'The pages of the agent answer at this address. The port is a setting of this computer. It is not part of agent.yaml.',
    });
  }

  // ------------------------------------------------------------ the computer (§H)

  // A setting that is not in order counts as a problem when every agent needs it, or when the
  // user says that this computer runs the agent with nobody at it.
  function isProblem(c) {
    return c.state === 'not_ok' && (c.group === 'needed' || unattended);
  }

  // The settings that are not in order and count as a problem.
  function systemProblems() {
    if (!system || !system.ok) return [];
    return system.checks.filter(isProblem);
  }

  /** The kind of a check: ok, unknown, problem, or a choice that is not set. */
  function checkKind(c) {
    if (c.state === 'ok') return 'ok';
    if (c.state === 'unknown') return 'unknown';
    // A setting for a computer with nobody at it is a choice on any other computer.
    return isProblem(c) ? 'bad' : 'warn';
  }

  const CHECK_MARKS = { ok: '✓', unknown: '?', bad: '!', warn: '–' };
  const CHECK_WORDS = { ok: 'in order', unknown: 'unknown', bad: 'problem', warn: 'not set' };

  function unattendedBox() {
    const box = el('input', { id: 'unattended', type: 'checkbox', checked: unattended, on: { change: function () {
      unattended = !!box.checked;
      render();
    } } });
    return el('p', { className: 'check-box' }, [el('label', { htmlFor: 'unattended' }, [box, ' This computer runs the agent with nobody at it'])]);
  }

  function checkRow(c) {
    const kind = checkKind(c);
    const body = [
      el('p', { className: 'check-head' }, [el('strong', { text: c.title }), ' ', el('span', { className: 'badge ' + kind, text: CHECK_WORDS[kind] })]),
      el('p', { className: 'check-detail', text: c.detail }),
    ];
    if (c.state === 'not_ok') {
      if (c.fix) body.push(el('p', { className: 'small' }, [el('strong', { text: 'What to do: ' }), c.fix]));
      if (c.command) body.push(el('pre', { text: c.command }));
      if (c.settings) {
        const button = el('button', { type: 'button', className: 'secondary', text: 'Open System Settings there', on: { click: async function () {
          button.disabled = true;
          const r = await MA.api('POST', '/api/setup/system/open', { id: c.id });
          if (!r.ok) note('system', 'bad', MA.errorText(r));
          button.disabled = false;
          if (!r.ok) render();
        } } });
        body.push(button);
      }
    }
    return el('li', { id: 'check-' + c.id, className: 'check ' + kind }, [
      el('span', { className: 'mark ' + kind, attrs: { 'aria-hidden': 'true' }, text: CHECK_MARKS[kind] }),
      el('div', { className: 'check-body' }, body),
    ]);
  }

  function systemBody() {
    const items = [noteNode('system')];
    if (system === null) {
      items.push(el('p', { className: 'muted', text: 'Checking the computer.' }));
    } else if (!system.ok) {
      items.push(el('p', { className: 'error', text: system.error }));
    } else {
      ['needed', 'unattended'].forEach(function (group) {
        const list = system.checks.filter(function (c) { return c.group === group; });
        if (list.length === 0) return;
        if (group === 'unattended') {
          items.push(headingInfo('h3', system.groups[group], 'These matter for a computer with no screen that must keep the agent running. On a computer that you sit at, they are your choice.'));
          items.push(unattendedBox());
        } else {
          items.push(el('h3', { text: system.groups[group] }));
        }
        items.push(el('ul', { className: 'checks' }, list.map(checkRow)));
      });
      items.push(el('p', { className: 'muted small', text: 'Checked at ' + new Date(system.checkedAt).toLocaleTimeString() + '. The page checks again every minute.' }));
    }
    const again = el('button', { type: 'button', className: 'secondary', text: 'Check the computer again', on: { click: async function () {
      again.disabled = true;
      delete notes.system;
      await loadSystem();
    } } });
    items.push(again);
    return items;
  }

  function systemPart() {
    return card('part-system', 'Computer', systemBody(), {
      info: 'The settings of this computer that the agent depends on. The page only reads them. You change them in System Settings, or with the command shown.',
    });
  }

  function reachPart() {
    const t = data.telegram;
    return card('part-reach', 'Reach the agent', [
      el('p', { text: 'In a terminal on this computer:' }),
      el('pre', { text: data.commands.chat }),
      t.userId !== null
        ? el('p', { text: 'On Telegram: write to ' + (t.bot ? '@' + t.bot.username : 'your bot') + '. To write to one mission, send its command, such as /agent.' })
        : el('p', { className: 'muted', text: 'Telegram is not set up.' }),
    ]);
  }

  // ------------------------------------------------------------ status and banners

  /** The state of the agent, as a small line at the top. The reason of a pause stays readable. */
  function statusBar() {
    const h = data.harness;
    if (!h.paused) {
      return el('div', { className: 'status', attrs: { role: 'status' } }, [
        el('span', { className: 'pill ok' }, [el('span', { className: 'dot', attrs: { 'aria-hidden': 'true' } }), 'Running']),
        el('span', { text: 'The agent is running.' }),
        // The pages of Integrations have one guide each and no other info control (§5.5).
        wizard === null && route.key === 'library/integrations' ? null : MA.info('A new value applies from the next run.', { label: 'When changes apply' }),
      ]);
    }
    const reason = el('span', { className: 'status-reason', text: h.pauseReason });
    return el('div', { className: 'status', attrs: { role: 'status' } }, [
      el('span', { className: 'pill warn' }, [el('span', { className: 'dot', attrs: { 'aria-hidden': 'true' } }), 'Paused']),
      el('strong', { text: 'The agent is paused.' }),
      // In the first setup, the steps already say what to do, so the reason is one click away.
      wizard !== null ? el('details', { className: 'status-why' }, [el('summary', { text: 'Why' }), reason]) : reason,
    ]);
  }

  function banners() {
    const out = [];
    const c = data.config;
    if (c.error) {
      out.push(el('div', { className: 'banner bad', attrs: { role: 'alert' } }, [
        el('strong', { text: 'agent.yaml is invalid. ' }),
        data.harness.usesLastValidValues ? 'The harness keeps the last valid values until the file is fixed. ' : 'The harness stays paused until the file is fixed. ',
        'The errors are also shown next to each field below.',
        el('pre', { text: c.error }),
      ]));
    }
    const problems = systemProblems();
    if (problems.length > 0 && wizard === null) {
      out.push(el('div', { className: 'banner warn' }, [
        el('strong', { text: 'This computer needs a change. ' }),
        'Not in order: ' + problems.map(function (c) { return c.title; }).join(', ') + '. See ',
        navLink('/settings/admin/computer', 'Admin, Computer'),
        '.',
      ]));
    }
    return out;
  }

  // ------------------------------------------------------------ the first setup (§5.1)

  const STEPS = ['The agent name', 'The model login', 'Telegram', 'The limits and the models', 'The service', 'The computer'];
  const SHORT = ['Name', 'Login', 'Telegram', 'Limits', 'Service', 'Computer'];

  function stepDone(i) {
    if (i === 1) return !!data.agentName;
    if (i === 2) return data.login.state === 'ready';
    if (i === 3) return data.telegram.userId !== null;
    if (i === 5) return !!(service && service.ok && service.status && service.status.installed);
    if (i === 6) return !!(system && system.ok && systemProblems().length === 0);
    return false;
  }

  /** Six markers. The names are short on screen, and whole for a screen reader. */
  function progress() {
    return el('nav', { className: 'progress', attrs: { 'aria-label': 'Steps of the first setup' } }, el('ol', null, STEPS.map(function (title, i) {
      const n = i + 1;
      const done = stepDone(n);
      const current = n === wizard;
      const spoken = 'Step ' + n + ': ' + title + (done ? ', done' : '') + (n === 3 && !done ? ', you can skip it' : '');
      return el('li', { className: (done ? 'done' : '') + (current ? ' current' : ''), attrs: current ? { 'aria-current': 'step' } : {} }, [
        el('span', { className: 'marker', attrs: { 'aria-hidden': 'true' }, text: done && !current ? '✓' : String(n) }),
        el('span', { className: 'label', attrs: { 'aria-hidden': 'true' }, text: SHORT[i] }),
        el('span', { className: 'sr-only', text: spoken }),
      ]);
    })));
  }

  function back() {
    return el('button', { type: 'button', className: 'quiet', text: 'Back', on: { click: function () { carried = null; wizard -= 1; render(); } } });
  }

  /** Leaving the first setup is possible once the agent has a name and a model login that works. */
  function allSettings() {
    if (!stepDone(1) || !stepDone(2)) return null;
    return el('a', { href: '/settings/missions', className: 'quiet-link', text: 'Leave the first setup', on: { click: function (ev) { ev.preventDefault(); carried = null; wizard = null; go('/settings/missions'); } } });
  }

  function next(text, enabled) {
    return el('button', { type: 'button', text: text, disabled: !enabled, on: { click: function () {
      carried = null;
      if (wizard === STEPS.length) {
        wizard = null;
        finished = true;
        go('/settings/missions');
        return;
      } else {
        wizard += 1;
      }
      render();
    } } });
  }

  /**
   * One step: a caption, the title, what the step asks, and its row of buttons. extra is a text for
   * an info control next to the title, or the button of a guide.
   */
  function step(n, items, extra) {
    const titleNode = extra
      ? el('div', { className: 'card-title-row' }, [
        el('h2', { className: 'step-title', id: 'step-title', text: STEPS[n - 1] }),
        typeof extra === 'string' ? MA.info(extra, { label: 'About ' + STEPS[n - 1] }) : extra,
      ])
      : el('h2', { className: 'step-title', id: 'step-title', text: STEPS[n - 1] });
    return el('section', { className: 'card step', attrs: { 'aria-labelledby': 'step-title' } }, [
      el('p', { className: 'step-caption', text: 'Step ' + n + ' of ' + STEPS.length }),
      titleNode,
    ].concat(items));
  }

  /** The small line about the step before. It shows on the step it names only. */
  function carriedLine() {
    if (!carried || carried.step !== wizard) return null;
    return el('p', { className: 'carried', attrs: { role: 'status' } }, [el('span', { className: 'carried-mark', attrs: { 'aria-hidden': 'true' }, text: '✓' }), carried.text]);
  }

  function wizardStep() {
    const n = wizard;
    if (n === 1) {
      const name = field('agent_name', 'Agent name', 'text', { help: 'Free text, such as Ada. The agent uses it in every message.', emptyIsDefault: false });
      return step(1, [
        el('p', { className: 'lead', text: 'Give your agent a name. You can change it later.' }),
        configForm([name], 'Save and continue', function () { wizard = 2; }, [allSettings()]),
      ]);
    }
    if (n === 2) {
      const ready = data.login.state === 'ready';
      return step(2, [
        el('p', { className: 'lead', text: 'Choose how runs log in to the model. One of the two is required.' }),
        loginPart(),
        ready ? el('p', { className: 'good', text: 'The login is ready. The agent ended its pause by itself.' }) : el('p', { className: 'muted small', text: 'Continue is possible once the login is ready.' }),
        actions([back(), allSettings()], next('Continue', ready)),
      ], loginGuide());
    }
    if (n === 3) {
      const t = data.telegram;
      const done = t.userId !== null;
      const skip = el('button', { type: 'button', className: done ? '' : 'secondary', text: done ? 'Continue' : 'Skip for now', on: { click: async function () {
        carried = null;
        // The user said no to Telegram for now, so a pairing that waits is stopped.
        if (!done && t.pairing.state === 'waiting') await MA.api('POST', '/api/setup/telegram/pair/cancel');
        wizard = 4;
        render();
      } } });
      return step(3, [
        el('p', { className: 'lead', text: 'Chat with your agent from your phone, in Telegram. This is optional.' }),
        telegramStages(),
        actions([back(), allSettings()], skip),
      ], telegramGuide());
    }
    if (n === 4) {
      const fields = modelFields().concat(limitFields());
      return step(4, [
        el('p', { className: 'lead', text: 'These are the defaults. Keep them or change them, then save.' }),
        configForm(fields, 'Save and continue', function () { wizard = 5; }, [back(), allSettings()]),
      ]);
    }
    if (n === 5) {
      return step(5, [
        el('p', { className: 'lead', text: 'Install the harness as a service of your macOS account. You can also do this later.' }),
        el('div', null, serviceBody()),
        actions([back(), allSettings()], next('Continue', true)),
      ], 'The service starts the harness when you log in, and starts it again after a crash.');
    }
    return step(6, [
      el('p', { className: 'lead', text: 'Change each setting that is not in order, then press Check the computer again. You can finish with a problem still open, because some changes need you to log out first.' }),
      el('div', null, systemBody()),
      computerSummary(),
      actions([back(), allSettings()], next('Finish', true)),
    ], 'The settings of this computer that the agent depends on. The page only reads them.');
  }

  // What the last step says about the problems that are still open.
  function computerSummary() {
    if (!system || !system.ok) return null;
    const open = systemProblems();
    if (open.length === 0) return el('p', { className: 'good', text: 'No problem is open.' });
    return el('div', { className: 'banner warn', attrs: { role: 'status' } }, [
      el('strong', { text: 'Still open: ' + open.map(function (c) { return c.title; }).join(', ') + '. ' }),
      'You can finish now and change them later. The page Admin, Computer shows them again.',
    ]);
  }

  // ------------------------------------------------------------ the version and the pause (§5.8)

  // While a button of the Version part works, the part shows what it does.
  let versionWork = null;
  let versionError = null;
  let versionData = null;
  let versionBox = null;

  async function loadVersion() {
    const r = await MA.api('GET', '/api/dashboard/version');
    versionData = r.ok ? r.data : null;
    if (!r.ok) versionError = MA.errorText(r);
    drawVersion();
  }

  async function checkRelease() {
    versionWork = 'Checking for a newer release.';
    versionError = null;
    drawVersion();
    const r = await MA.api('POST', '/api/update/check', {});
    versionWork = null;
    if (!r.ok) versionError = MA.errorText(r);
    await loadVersion();
  }

  async function installRelease(version) {
    if (!window.confirm('Install version ' + version + '? The harness stops during the update, and starts again with the new version.')) return;
    versionWork = 'Starting the update. The progress page opens in a moment.';
    versionError = null;
    drawVersion();
    const r = await MA.api('POST', '/api/update/start', { version: version });
    if (r.ok && r.data && typeof r.data.url === 'string') {
      stopped = true;
      window.location.assign(r.data.url);
      return;
    }
    versionWork = null;
    versionError = MA.errorText(r);
    drawVersion();
  }

  let versionCommandNode = null;

  function drawVersion() {
    if (versionBox === null) return;
    const d = versionData;
    if (versionCommandNode) {
      if (d && d.command) MA.replace(versionCommandNode, ['The same in a terminal: ', el('code', { text: d.command })]);
      else MA.replace(versionCommandNode, 'Checks for newer releases and installs an update.');
    }
    const items = [];
    if (!d) {
      items.push(el('p', { className: versionError ? 'error' : 'muted', text: versionError || 'Reading the version.' }));
      MA.replace(versionBox, items);
      return;
    }
    items.push(el('p', null, [
      'Installed: ', el('strong', { text: d.installed || 'unknown' }), '. ',
      d.latest ? 'Newest release: ' + d.latest + ', checked at ' + MA.time(d.checkedAt) + '.' : 'No check for a newer release got an answer yet.',
    ]));
    if (d.newer) {
      items.push(el('div', { className: 'banner warn' }, [
        el('strong', { text: 'Version ' + d.latest + ' is available. ' }),
        d.notes ? el('pre', { text: d.notes }) : el('span', { text: 'Press Check for updates to read its notes.' }),
      ]));
    } else if (d.latest) {
      items.push(el('p', { className: 'muted', text: 'This is the newest release.' }));
    }
    const buttons = [el('button', { type: 'button', className: 'secondary', text: 'Check for updates', disabled: versionWork !== null, on: { click: checkRelease } })];
    if (d.newer) buttons.push(el('button', { type: 'button', id: 'install-release', text: 'Install version ' + d.latest, disabled: versionWork !== null || !!d.refusal, on: { click: function () { installRelease(d.latest); } } }));
    items.push(el('div', { className: 'row' }, buttons));
    if (versionWork) items.push(el('div', { className: 'wait' }, el('div', { className: 'wait-title' }, [el('span', { className: 'spinner', attrs: { 'aria-hidden': 'true' } }), versionWork])));
    if (versionError) items.push(el('p', { className: 'error', text: versionError }));
    if (d.newer && d.refusal) items.push(el('p', { className: 'error', text: 'The page cannot install it: ' + d.refusal }));
    MA.replace(versionBox, items);
  }

  function versionPart() {
    if (versionBox === null) versionBox = el('div');
    if (versionCommandNode === null) versionCommandNode = el('p', { text: 'Checks for newer releases and installs an update.' });
    drawVersion();
    return card('part-version', 'Version', [versionBox], {
      info: MA.info(versionCommandNode, { label: 'About Version' }),
    });
  }

  /** Pause and resume do what /pause and /resume do, with the same code (§B.1). No model takes part. */
  function pausePart() {
    const h = data.harness;
    const userHold = h.holdKind === 'user';
    const button = userHold || h.paused
      ? el('button', { type: 'button', text: 'Resume the agent', on: { click: async function () {
        button.disabled = true;
        const r = await MA.api('POST', '/api/settings/admin/resume', {});
        note('pause', r.ok ? 'ok' : 'bad', r.data && r.data.text ? r.data.text : MA.errorText(r));
        await reload();
      } } })
      : el('button', { type: 'button', className: 'danger', text: 'Pause the agent', on: { click: async function () {
        if (!window.confirm('Pause the agent? Runs in progress stop, and no run starts until you resume.')) return;
        button.disabled = true;
        const r = await MA.api('POST', '/api/settings/admin/pause', {});
        note('pause', r.ok ? 'ok' : 'bad', r.data && r.data.text ? r.data.text : MA.errorText(r));
        await reload();
      } } });
    return card('part-pause', 'Pause', [
      noteNode('pause'),
      button,
    ], {
      kind: h.paused ? 'warn' : 'ok',
      text: h.paused ? 'paused' : 'running',
      info: 'The same as the commands /pause and /resume in the chat. A pause stops the runs in progress. Timer runs and events that arrive meanwhile wait.',
    });
  }

  /** The open of the dashboard at a start, and the end of every page session (§J.3). */
  function pagesPart() {
    const end = el('button', { type: 'button', className: 'danger', text: 'End every page session', on: { click: async function () {
      if (!window.confirm('End every page session? Each open page of the agent stops, this one too. You open a page again with the settings or dashboard command.')) return;
      end.disabled = true;
      const r = await MA.api('POST', '/api/pages/sessions/end', { from: 'settings' });
      if (!r.ok) {
        end.disabled = false;
        note('pages', 'bad', MA.errorText(r));
        render();
        return;
      }
      stopped = true;
      MA.stopWatching();
      const n = r.data && typeof r.data.ended === 'number' ? r.data.ended : 0;
      MA.replace(app, el('div', { className: 'page' }, el('div', { className: 'banner ok', attrs: { role: 'status' }, text: 'Ended ' + n + (n === 1 ? ' page session' : ' page sessions') + ', the one of this page too. Open the Settings page again with "mission-agent settings".' })));
    } } });
    return card('part-pages', 'Pages', [
      noteNode('pages'),
      configForm([
        field('open_dashboard_at_start', 'Open the dashboard when the agent starts', 'boolean', { help: 'When the agent starts and no page of it is open, it opens the dashboard once. It opens nothing during the first setup and after an update. "mission-agent start --no-open" turns it off for one start.' }),
      ], 'Save'),
      headingInfo('h3', 'Page sessions', 'A page that you open with the settings or dashboard command gets a page session. The page keeps working when the agent restarts. A session ends after 30 days without use. End every session when a browser that you no longer use has one. The command "mission-agent end-page-sessions" does the same.'),
      end,
    ]);
  }

  // ------------------------------------------------------------ the side bar and the sections (chapter 5)

  // The order of the side bar. Each item is a page, and its id is its address after /settings/.
  // The scripts of Memory, Tools, Skills and MCP servers register their pages (§5.3, §5.4, §5.5).
  // Operate holds daily work, Library holds what missions can be given, and Admin sits at the bottom.
  const NAV = [
    { label: 'Operate', keys: ['missions', 'memory', 'cost', 'audit'] },
    { label: 'Library', icon: 'library', keys: ['library/tools', 'library/skills', 'library/mcp', 'library/integrations'] },
  ];

  // The four tabs of the Admin page (§5.8).
  const ADMIN_TABS = [
    ['admin/agent', 'Agent'],
    ['admin/models', 'Models and limits'],
    ['admin/computer', 'Computer'],
    ['admin/version', 'Version'],
  ];
  const ADMIN_KEYS = ADMIN_TABS.map(function (t) { return t[0]; });

  function isAdminKey(key) {
    return ADMIN_KEYS.indexOf(key) !== -1;
  }

  const SVG = 'http://www.w3.org/2000/svg';
  // Small line icons, drawn from fixed path data. None comes from outside.
  const ICONS = {
    missions: 'M12 3a9 9 0 1 0 0 18a9 9 0 1 0 0-18Z M12 7.5a4.5 4.5 0 1 0 0 9a4.5 4.5 0 1 0 0-9Z M12 11a1 1 0 1 0 0 2a1 1 0 1 0 0-2Z',
    'library/mcp': 'M9 3v5 M15 3v5 M6.5 8h11v3a5.5 5.5 0 0 1-11 0Z M12 16.5V21',
    'library/integrations': 'M7.5 12a3.5 3.5 0 1 0 0 7a3.5 3.5 0 1 0 0-7Z M10 13l9-9 M16 7l2.5 2.5 M13.5 9.5l2 2',
    library: 'M4.5 4h4v16h-4Z M10 4h4v16h-4Z M15.6 5l3.7-1l3.2 15l-3.7 1Z',
    cost: 'M12 3v18 M16.5 6.5H10a3 3 0 0 0 0 6h4a3 3 0 0 1 0 6H7',
    audit: 'M9 3.5h6v3H9Z M8 5H6.5A1.5 1.5 0 0 0 5 6.5v13A1.5 1.5 0 0 0 6.5 21h11a1.5 1.5 0 0 0 1.5-1.5v-13A1.5 1.5 0 0 0 17.5 5H16 M8.5 11h7 M8.5 15h7',
    'admin/agent': 'M12 4a4 4 0 1 0 0 8a4 4 0 1 0 0-8Z M4.5 20a7.5 7.5 0 0 1 15 0',
    'admin/models': 'M4 7h9 M17 7h3 M15 5v4 M4 12h3 M11 12h9 M9 10v4 M4 17h11 M19 17h1 M17 15v4',
    'admin/computer': 'M4 5h16v11H4Z M9 20h6 M12 16v4',
    'admin/version': 'M12 20V8 M7 12l5-5l5 5 M5 4h14',
    shield: 'M12 3l7 3v5.5c0 4.5-3 8-7 9.5c-4-1.5-7-5-7-9.5V6Z',
    memory: 'M6 3.5h11.5A1.5 1.5 0 0 1 19 5v14a1.5 1.5 0 0 1-1.5 1.5H6Z M9 3.5v17 M12 8h4 M12 11.5h4',
    'library/skills': 'M6 3.5h9l3.5 3.5v13.5H6Z M15 3.5V7h3.5 M9 11h6 M9 14.5h6 M9 18h3.5',
    'library/tools': 'M14.5 4.2a4 4 0 0 0-4.8 5.3L4.3 14.9a1.9 1.9 0 0 0 2.7 2.7l5.4-5.4a4 4 0 0 0 5.3-4.8l-2.5 2.5l-2.4-.6l-.6-2.4Z',
    // Three dots in a row: each is a line of no length with a round end.
    dots: 'M5.5 12h.01 M12 12h.01 M18.5 12h.01',
  };
  // The icons drawn with a thicker line.
  const THICK = { dots: '3.2' };

  function icon(name) {
    const svg = document.createElementNS(SVG, 'svg');
    svg.setAttribute('class', 'icon');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('aria-hidden', 'true');
    svg.setAttribute('fill', 'none');
    svg.setAttribute('stroke', 'currentColor');
    svg.setAttribute('stroke-width', THICK[name] || '1.8');
    svg.setAttribute('stroke-linecap', 'round');
    svg.setAttribute('stroke-linejoin', 'round');
    const path = document.createElementNS(SVG, 'path');
    path.setAttribute('d', ICONS[name] || ICONS.missions);
    svg.appendChild(path);
    return svg;
  }


  // ------------------------------------------------------------ the parts of every list (chapter 5)
  // Every list of the Settings page has the same parts: a dot for the state before the name, a
  // shield after the name of a part of the program, "+ New" to add a row, a menu of actions at the
  // end of each row, and dialogs that ask before a change.

  /** Where a box that floats above the page goes: the body, or the page itself in a test. */
  function host() {
    return document.body || document.getElementById('app');
  }

  function detach(node) {
    const p = node && (node.parentNode || node.parent);
    if (p) p.removeChild(node);
  }

  function focusOn(node) {
    if (node && typeof node.focus === 'function') node.focus({ preventScroll: true });
  }

  /** Whether a node is the box or inside it. */
  function inside(box, node) {
    for (let n = node; n; n = n.parentNode || n.parent) if (n === box) return true;
    return false;
  }

  /**
   * Places a floating box next to an anchor and inside the window: below it, or above it when there
   * is no room below. The box is fixed to the window, so no scroll box or card cuts it off.
   */
  function place(box, anchor, align) {
    if (!box.style || typeof anchor.getBoundingClientRect !== 'function') return;
    const a = anchor.getBoundingClientRect();
    const w = box.offsetWidth || 0;
    const h = box.offsetHeight || 0;
    const vw = window.innerWidth || 0;
    const vh = window.innerHeight || 0;
    let left = align === 'end' ? a.right - w : a.left - 8;
    left = Math.max(8, Math.min(left, vw - w - 8));
    let top = a.bottom + 6;
    if (top + h > vh - 8 && a.top - h - 6 >= 8) top = a.top - h - 6;
    box.style.left = Math.round(left) + 'px';
    box.style.top = Math.round(Math.max(8, top)) + 'px';
  }

  // The hover text of a dot. One at a time.
  let tip = null;

  function hideTip() {
    if (tip) detach(tip);
    tip = null;
  }

  function showTip(anchor, text) {
    hideTip();
    tip = el('div', { className: 'tip', attrs: { role: 'tooltip' }, text: text });
    host().appendChild(tip);
    place(tip, anchor, 'start');
  }

  // The five dot states plus a pulsing ring for a run in progress:
  // ok (green): works and in use; ready (light grey): ready, no mission uses it;
  // off (dark grey): not configured, disabled or archived; warn (amber): waits; bad (red): broken or blocked.
  const DOT_KINDS = ['ok', 'ready', 'off', 'warn', 'bad', 'run'];

  const DOT_LEGEND = 'Status dot: green works and is used by a mission. Light grey is ready with no mission using it. Dark grey is not configured, disabled or archived. Amber waits for something, such as a restart. Red is broken, blocked or its sign-in ended.';

  /**
   * A round dot that shows a state. The text names the state in words, so the dot never depends on
   * colour alone. It is in the aria-label, and in a box that the page draws on hover and on focus.
   * Pass { focusable: false } inside a link tile to avoid nested focusable elements.
   */
  function statusDot(kind, text, opts) {
    const o = opts || {};
    const k = DOT_KINDS.indexOf(kind) === -1 ? 'off' : kind;
    const props = { className: 'dot dot-' + k, attrs: { role: 'img', 'aria-label': text, 'data-state': k } };
    if (o.focusable !== false) props.tabIndex = 0;
    const dot = el('span', props);
    const show = function () { showTip(dot, text); };
    dot.addEventListener('mouseenter', show);
    dot.addEventListener('mouseleave', hideTip);
    if (o.focusable !== false) {
      dot.addEventListener('focus', show);
      dot.addEventListener('blur', hideTip);
      dot.addEventListener('keydown', function (ev) { if (ev.key === 'Escape') hideTip(); });
    }
    return dot;
  }

  /** One mapping from any Library item to its five-state status dot { kind, text }. */
  function libraryDotInfo(item) {
    const kind = item.kind;
    const count = Array.isArray(item.missions) ? item.missions.length : 0;
    const inUse = function () {
      return count > 0
        ? { kind: 'ok', text: 'In use by ' + count + (count === 1 ? ' mission.' : ' missions.') }
        : { kind: 'ready', text: 'Ready, no mission uses it.' };
    };
    if (kind === 'tool' || kind === 'builtin' || kind === 'own' || kind === 'integration') {
      if (item.state === 'broken') return { kind: 'bad', text: 'Broken' + (item.reason ? ': ' + item.reason : '.') };
      if (item.state === 'blocked') return { kind: 'bad', text: 'Blocked' + (item.reason ? ': ' + item.reason : '.') };
      if (item.state === 'restart') return { kind: 'warn', text: 'Waits for a restart.' + (item.reason ? ' ' + item.reason : '') };
      if (item.state === 'archived') return { kind: 'off', text: 'Archived. Not loaded.' };
      if (item.state === 'not_signed_in') return { kind: 'warn', text: 'Not signed in yet. Sign in to give the agent access.' };
      return inUse();
    }
    if (kind === 'skill') {
      if (item.problems && item.problems.length > 0) return { kind: 'bad', text: 'Broken: ' + item.problems.join(' ') };
      return inUse();
    }
    if (kind === 'mcp') {
      const problem = item.error || item.reason || '';
      if (item.state === 'broken' || item.state === 'error') return { kind: 'bad', text: 'Broken' + (problem ? ': ' + problem : '.') };
      if (item.state === 'disabled') return { kind: 'off', text: 'Disabled. No mission can use it until you enable it.' };
      if (item.state === 'not_read') return { kind: 'warn', text: 'Waits for its tools to be read.' };
      return inUse();
    }
    if (kind === 'google' || kind === 'x') {
      if (item.placeholder) return { kind: 'off', text: 'Not configured.' };
      if (item.state === 'ended') return { kind: 'bad', text: 'Sign-in ended.' + (item.stateText ? ' ' + item.stateText : '') };
      if (item.state === 'error' || item.state === 'broken') return { kind: 'bad', text: 'Broken' + (item.stateText ? ': ' + item.stateText : '.') };
      if (item.state === 'not_signed_in') return { kind: 'warn', text: 'Not signed in yet. Sign in to give the agent access to this account.' };
      return inUse();
    }
    if (kind === 'login') {
      if (item.state === 'ready') return { kind: 'ok', text: 'Working.' };
      if (item.state === 'unknown') return { kind: 'warn', text: 'Not checked yet.' + (item.reason ? ' ' + item.reason : '') };
      return { kind: 'bad', text: 'Not ready.' + (item.reason ? ' ' + item.reason : '') };
    }
    if (kind === 'telegram') {
      if (item.userId !== null && item.surfaceRunning) return { kind: 'ok', text: 'Connected.' };
      if (item.userId !== null) return { kind: 'ready', text: 'Paired, not reading messages now.' };
      if (item.tokenPresent) return { kind: 'warn', text: 'Waits for your account to pair.' };
      return { kind: 'off', text: 'Not configured.' };
    }
    if (kind === 'credentials') {
      const list = Array.isArray(item.list) ? item.list : [];
      const missing = list.filter(function (c) { return !c.present; }).length;
      if (missing > 0) return { kind: 'off', text: 'Not configured. ' + missing + (missing === 1 ? ' credential has no value.' : ' credentials have no value.') };
      if (list.length === 0) return { kind: 'ready', text: 'Ready, no credential is required now.' };
      return { kind: 'ok', text: 'All ' + list.length + (list.length === 1 ? ' credential is present.' : ' credentials are present.') };
    }
    return { kind: 'off', text: 'Not configured.' };
  }

  function libraryDot(item, opts) {
    const info = libraryDotInfo(item);
    return statusDot(info.kind, info.text, opts);
  }

  /** Builds the info control explaining the five dot colours (with optional extra card text). */
  function dotLegendInfo(extra, label) {
    const content = extra ? [el('p', { text: extra }), el('p', { text: DOT_LEGEND })] : DOT_LEGEND;
    return MA.info(content, { label: label || 'Status dot colours' });
  }

  function iconBox(kind, id) {
    const brand = MA.isBrandIcon(kind, id);
    return el('span', { className: 'icon-box' + (brand ? ' brand' : '') }, MA.itemIcon(kind, id));
  }

  /**
   * One tile of a Library icon grid. The whole tile is one link that opens the item's page in place.
   * item: { href, name, sub, iconKind, iconId, dot ({ kind, text }), muted }.
   */
  function iconTile(item) {
    const d = item.dot || { kind: 'off', text: 'Not configured.' };
    const spoken = item.name + (item.sub ? ', ' + item.sub : '') + '. ' + d.text;
    return el('a', {
      href: item.href,
      className: 'icon-tile' + (item.muted ? ' muted-tile' : ''),
      attrs: { 'aria-label': spoken },
      on: { click: function (ev) { ev.preventDefault(); go(item.href); } },
    }, [
      el('span', { className: 'icon-tile-media' }, [
        iconBox(item.iconKind, item.iconId),
        el('span', { className: 'icon-tile-dot' }, statusDot(d.kind, d.text, { focusable: false })),
      ]),
      el('span', { className: 'icon-tile-name', text: item.name }),
      item.sub ? el('span', { className: 'icon-tile-sub', text: item.sub }) : null,
    ]);
  }

  /** A grid of Library tiles. */
  function iconGrid(items) {
    return el('div', { className: 'icon-grid' }, items.map(iconTile));
  }

  /** The head of an item's detail page: larger icon with its dot, title, and one status line. o.guide is the button of a guide next to the title. */
  function itemHead(o) {
    const d = o.dot || { kind: 'off', text: 'Not configured.' };
    const info = o.guide ? o.guide : (o.info ? infoNode(o.info, o.infoLabel || ('About ' + o.title)) : null);
    const titleRow = el('div', { className: 'item-head-title' }, [
      el('h2', { text: o.title }),
      o.shield || null,
      info,
    ]);
    let statusText = d.text || '';
    if (o.statusWord) {
      const raw = String(o.statusWord).trim();
      if (raw) {
        const cap = raw.charAt(0).toUpperCase() + raw.slice(1);
        if (statusText.toLowerCase().indexOf(raw.toLowerCase()) !== 0) {
          statusText = statusText ? cap + '. ' + statusText : cap + '.';
        }
      }
    }
    return el('div', { className: 'item-head' }, [
      el('span', { className: 'item-head-media' }, [
        iconBox(o.iconKind, o.iconId),
        el('span', { className: 'icon-tile-dot' }, statusDot(d.kind, d.text)),
      ]),
      el('div', { className: 'item-head-body' }, [
        titleRow,
        el('p', { className: 'item-head-status', text: statusText }),
      ]),
    ]);
  }

  /** A button that opens a dropdown menu of actions, such as "Connect an account". */
  function actionMenu(text, items, className) {
    const list = items.filter(function (x) { return !!x; });
    const button = el('button', {
      type: 'button',
      className: className || 'new-button',
      text: text,
      attrs: { 'aria-haspopup': 'menu', 'aria-expanded': 'false' },
    });
    function open(focusLast) {
      closeMenu(false);
      hideTip();
      const nodes = [];
      const menu = el('div', { className: 'row-menu', attrs: { role: 'menu', 'aria-label': text } });
      list.forEach(function (it, i) {
        if (it.danger && i > 0) menu.appendChild(el('div', { className: 'menu-sep', attrs: { role: 'separator' } }));
        const item = el('button', { type: 'button', className: 'menu-item' + (it.danger ? ' danger' : ''), tabIndex: -1, text: it.text, attrs: { role: 'menuitem' }, on: { click: function () {
          closeMenu(false);
          it.run();
        } } });
        nodes.push(item);
        menu.appendChild(item);
      });
      menu.addEventListener('keydown', function (ev) {
        const at = nodes.indexOf(ev.target);
        let next = -1;
        if (ev.key === 'ArrowDown') next = (at + 1) % nodes.length;
        else if (ev.key === 'ArrowUp') next = (at - 1 + nodes.length) % nodes.length;
        else if (ev.key === 'Home') next = 0;
        else if (ev.key === 'End') next = nodes.length - 1;
        else if (ev.key === 'Escape') {
          ev.preventDefault();
          closeMenu(true);
          return;
        } else if (ev.key === 'Tab') {
          closeMenu(false);
          return;
        }
        if (next !== -1) {
          ev.preventDefault();
          focusOn(nodes[next]);
        }
      });
      host().appendChild(menu);
      openMenu = { menu: menu, button: button };
      button.setAttribute('aria-expanded', 'true');
      place(menu, button, 'end');
      focusOn(nodes[focusLast ? nodes.length - 1 : 0]);
    }
    button.addEventListener('click', function () {
      if (openMenu && openMenu.button === button) closeMenu(true);
      else open(false);
    });
    button.addEventListener('keydown', function (ev) {
      if (ev.key === 'ArrowDown' || ev.key === 'ArrowUp') {
        ev.preventDefault();
        open(ev.key === 'ArrowUp');
      }
    });
    return button;
  }

  /** The shield after the name of a part that comes with the program, such as a system mission. */
  function shieldMark(text) {
    const label = text || 'Comes with the program';
    return el('span', { className: 'shield-mark', title: label, attrs: { role: 'img', 'aria-label': label } }, icon('shield'));
  }

  /** The button that adds a row to a list. target is an address of the page, or a function. */
  function newButton(thing, target) {
    const label = 'New ' + thing;
    if (typeof target === 'string') {
      return el('a', { href: target, className: 'button new-button', text: '+ New', attrs: { 'aria-label': label }, on: { click: function (ev) { ev.preventDefault(); go(target); } } });
    }
    return el('button', { type: 'button', className: 'new-button', text: '+ New', attrs: { 'aria-label': label }, on: { click: target } });
  }

  // The menu that is open. Only one is open at a time.
  let openMenu = null;

  function closeMenu(returnFocus) {
    if (!openMenu) return;
    const m = openMenu;
    openMenu = null;
    detach(m.menu);
    m.button.setAttribute('aria-expanded', 'false');
    if (returnFocus) focusOn(m.button);
  }

  /**
   * The menu of actions at the end of a row. items are { text, run, danger }. A danger item, such
   * as Delete, comes last, after a line. Enter or Space opens the menu, the arrow keys move, Escape
   * closes it and goes back to its button, and a click outside closes it.
   */
  function rowMenu(name, items) {
    const list = items.filter(function (x) { return !!x; });
    const label = 'Actions for ' + name;
    const button = el('button', { type: 'button', className: 'row-menu-button', attrs: { 'aria-haspopup': 'menu', 'aria-expanded': 'false', 'aria-label': label } }, icon('dots'));
    function open(focusLast) {
      closeMenu(false);
      hideTip();
      const nodes = [];
      const menu = el('div', { className: 'row-menu', attrs: { role: 'menu', 'aria-label': label } });
      list.forEach(function (it, i) {
        if (it.danger && i > 0) menu.appendChild(el('div', { className: 'menu-sep', attrs: { role: 'separator' } }));
        const item = el('button', { type: 'button', className: 'menu-item' + (it.danger ? ' danger' : ''), tabIndex: -1, text: it.text, attrs: { role: 'menuitem' }, on: { click: function () {
          closeMenu(true);
          it.run();
        } } });
        nodes.push(item);
        menu.appendChild(item);
      });
      menu.addEventListener('keydown', function (ev) {
        const at = nodes.indexOf(ev.target);
        let next = -1;
        if (ev.key === 'ArrowDown') next = (at + 1) % nodes.length;
        else if (ev.key === 'ArrowUp') next = (at - 1 + nodes.length) % nodes.length;
        else if (ev.key === 'Home') next = 0;
        else if (ev.key === 'End') next = nodes.length - 1;
        else if (ev.key === 'Escape') {
          ev.preventDefault();
          closeMenu(true);
          return;
        } else if (ev.key === 'Tab') {
          closeMenu(false);
          return;
        }
        if (next !== -1) {
          ev.preventDefault();
          focusOn(nodes[next]);
        }
      });
      host().appendChild(menu);
      openMenu = { menu: menu, button: button };
      button.setAttribute('aria-expanded', 'true');
      place(menu, button, 'end');
      focusOn(nodes[focusLast ? nodes.length - 1 : 0]);
    }
    button.addEventListener('click', function () {
      if (openMenu && openMenu.button === button) closeMenu(true);
      else open(false);
    });
    button.addEventListener('keydown', function (ev) {
      if (ev.key === 'ArrowDown' || ev.key === 'ArrowUp') {
        ev.preventDefault();
        open(ev.key === 'ArrowUp');
      }
    });
    return button;
  }

  if (typeof document.addEventListener === 'function') {
    // A click outside the open menu closes it.
    document.addEventListener('mousedown', function (ev) {
      if (openMenu && !inside(openMenu.menu, ev.target) && !inside(openMenu.button, ev.target)) closeMenu(false);
    }, true);
    document.addEventListener('keydown', function (ev) { if (ev.key === 'Escape') hideTip(); });
  }
  if (typeof window.addEventListener === 'function') {
    // The menu and the hover text are placed for one place of the page. A scroll or a resize closes them.
    window.addEventListener('resize', function () { closeMenu(false); hideTip(); });
    window.addEventListener('scroll', function () { closeMenu(false); hideTip(); }, true);
  }

  let dialogCount = 0;

  /**
   * A modal dialog: a title, a body, Cancel and the buttons given. Focus starts on Cancel, and
   * Escape cancels. Each button is { text, danger, disabled, run(handle) }. handle.close() closes the
   * dialog, and handle.error(text) shows a problem in it. When the browser has no showModal, as in a
   * test, the dialog is only opened.
   */
  function dialog(o) {
    closeMenu(false);
    hideTip();
    const opener = document.activeElement || null;
    dialogCount += 1;
    const titleId = 'dialog-title-' + dialogCount;
    const errorBox = el('div', { className: 'dialog-error', attrs: { 'aria-live': 'polite' } });
    const cancel = el('button', { type: 'button', className: 'secondary', text: o.cancelText || 'Cancel' });
    let closed = false;
    const handle = {
      node: null,
      cancel: cancel,
      closed: function () { return closed; },
      close: close,
      error: function (text) {
        MA.replace(errorBox, text ? el('p', { className: 'error', attrs: { role: 'alert' }, text: text }) : null);
      },
    };
    const buttons = (o.buttons || []).map(function (b) {
      const node = el('button', { type: 'button', className: b.danger ? 'danger' : '', text: b.text, disabled: !!b.disabled });
      node.addEventListener('click', async function () {
        if (node.disabled) return;
        node.disabled = true;
        handle.error(null);
        try {
          await b.run(handle);
        } finally {
          if (!closed) node.disabled = typeof b.blocked === 'function' ? b.blocked() : false;
        }
      });
      b.node = node;
      return node;
    });
    const box = el('dialog', { className: 'dialog', attrs: { 'aria-labelledby': titleId } }, [
      el('h2', { id: titleId, text: o.title }),
      el('div', { className: 'dialog-body' }, o.body || []),
      errorBox,
      el('div', { className: 'dialog-actions' }, [cancel].concat(buttons)),
    ]);
    handle.node = box;
    function close(value) {
      if (closed) return;
      closed = true;
      if (typeof box.close === 'function' && box.open) box.close();
      detach(box);
      if (opener && opener.isConnected !== false) focusOn(opener);
      if (o.onClose) o.onClose(value);
    }
    cancel.addEventListener('click', function () { close(false); });
    // Escape: the browser sends cancel to a modal dialog. The key is caught too, for the fallback.
    box.addEventListener('cancel', function (ev) {
      ev.preventDefault();
      close(false);
    });
    box.addEventListener('keydown', function (ev) {
      if (ev.key === 'Escape') {
        ev.preventDefault();
        close(false);
      }
    });
    host().appendChild(box);
    if (typeof box.showModal === 'function') box.showModal();
    else box.open = true;
    focusOn(cancel);
    return handle;
  }

  /** A dialog that asks one question. Resolves with true when the user confirms. */
  function confirmDialog(title, text, confirmText, danger) {
    return new Promise(function (resolve) {
      dialog({
        title: title,
        body: Array.isArray(text) ? text : [el('p', { text: text })],
        buttons: [{ text: confirmText, danger: !!danger, run: function (h) { h.close(true); } }],
        onClose: function (v) { resolve(v === true); },
      });
    });
  }

  /**
   * A dialog that deletes something only after the user types its name. The button stays disabled
   * until the typed text is the name. o.run(typed, handle) does the change, and returns a problem to
   * show, or nothing to close the dialog.
   */
  function typedNameDialog(o) {
    const input = el('input', { id: 'dialog-typed-name', type: 'text', autocomplete: 'off', spellcheck: false });
    const differs = function () { return input.value.trim() !== o.name; };
    const button = {
      text: o.confirmText,
      danger: true,
      disabled: true,
      blocked: differs,
      run: async function (h) {
        if (differs()) return;
        const problem = await o.run(input.value.trim(), h);
        if (problem) h.error(problem);
        else h.close(true);
      },
    };
    const field = el('div', { className: 'field' }, [el('label', { htmlFor: 'dialog-typed-name', text: o.label || 'Type ' + o.name + ' to confirm' }), input]);
    const d = dialog({ title: o.title, body: (o.body || []).concat([field]), buttons: [button], onClose: o.onClose });
    input.addEventListener('input', function () { button.node.disabled = differs(); });
    return d;
  }

  /** A table of a list. A header { menu: true } is the column of the row menus: empty, with a hidden label. */
  function listTable(headers, rows, className) {
    const head = el('tr', null, headers.map(function (h) {
      if (h.menu) return el('th', { className: 'menu-cell' }, el('span', { className: 'sr-only', text: 'Actions' }));
      return el('th', { className: h.num ? 'num' : '', text: h.text });
    }));
    return el('div', { className: 'table-wrap' + (className ? ' ' + className : '') }, el('table', { className: 'list' }, [el('thead', null, head), el('tbody', null, rows)]));
  }

  function td(content, className) {
    return el('td', { className: className || '' }, typeof content === 'string' || typeof content === 'number' ? String(content) : content);
  }

  /** The first cell of a row: the dot, the name and the shield. */
  function nameCell(dot, name, shield) {
    return el('td', { className: 'name-cell' }, el('div', { className: 'name-line' }, [dot, name, shield || null]));
  }

  /** The last cell of a row: its menu, or nothing. */
  function menuCell(menu) {
    return el('td', { className: 'menu-cell' }, menu || null);
  }

  // ------------------------------------------------------------ missions with access and revoke (chapter 5.4, 5.5)

  const HOLDERS_INFO = 'Missions that hold any access to this item. Revoke removes every operation, folder and subscription for this item at once. Access is edited in the Access tab of each mission.';

  /**
   * The "Missions with access" card for every Library page: Google account, X account, MCP server,
   * own tool, built-in tool and skill. Lists every mission holding access, offers Revoke and Revoke
   * all, and links to a mission's Access tab to give access.
   * o: { kind, name, prefix, plain }. plain leaves out the info control: the page has a guide instead.
   */
  function holdersPart(o) {
    const host = el('div', { id: o.prefix + 'host' });
    const headState = o.plain ? {} : { info: HOLDERS_INFO };

    async function load(result) {
      const r = await MA.api('GET', '/api/settings/access/holders/' + encodeURIComponent(o.kind) + '/' + encodeURIComponent(o.name));
      if (!r.ok) {
        MA.replace(host, card(o.prefix + 'card', 'Missions with access', [
          el('p', { className: 'error', attrs: { role: 'alert' }, text: MA.errorText(r) }),
        ], headState));
        return;
      }
      renderHolders(r.data, result);
    }

    async function runRevoke(body) {
      const r = await MA.api('POST', '/api/settings/access/revoke', body);
      if (!r.ok) {
        return load({ kind: 'bad', text: MA.errorText(r), list: [] });
      }
      const done = Array.isArray(r.data.done) ? r.data.done : [];
      const problems = Array.isArray(r.data.problems) ? r.data.problems : [];
      const doneLines = done.map(function (d) { return d.summary || (d.name + ': revoked.'); });
      if (problems.length > 0) {
        const text = done.length > 0 ? 'Revoked for some missions, with problems.' : 'Access was not revoked.';
        return load({ kind: 'bad', text: text, list: problems.concat(doneLines) });
      }
      if (done.length === 0) {
        return load({ kind: 'ok', text: 'Nothing to revoke.', list: [] });
      }
      const text = done.length === 1 ? doneLines[0] : 'Revoked access for ' + done.length + ' missions.';
      return load({ kind: 'ok', text: text, list: done.length === 1 ? [] : doneLines });
    }

    function missionAccessPath(missionId, openParam) {
      return '/settings/missions/' + encodeURIComponent(missionId) + '/access?open=' + encodeURIComponent(openParam);
    }

    function renderHolders(data, result) {
      const revocable = data.holders.filter(function (h) { return h.canRevoke; });
      const revokeAllBtn = !data.canRevokeAll ? null : el('div', { className: 'holders-actions' }, el('button', {
        id: o.prefix + 'revoke-all',
        type: 'button',
        className: 'secondary',
        text: 'Revoke all',
        on: { click: async function () {
          const items = revocable.map(function (h) {
            return el('li', { text: h.name + ': ' + (h.revokeDetails.length > 0 ? h.revokeDetails.join(', ') : h.lines.join(' ')) });
          });
          const yes = await confirmDialog('Revoke access for all missions?', [
            el('p', { text: 'This removes access from these missions at once, including for runs in progress:' }),
            el('ul', { className: 'facts' }, items),
          ], 'Revoke all', true);
          if (!yes) return;
          await runRevoke({ kind: o.kind, name: o.name, all: true });
        } },
      }));

      const rows = data.holders.map(function (h, idx) {
        const link = navLink(missionAccessPath(h.id, data.openParam), h.name, 'strong-link');
        const linesNode = el('div', { className: 'holders-lines' }, h.lines.map(function (line) {
          return el('div', { className: h.loaded ? '' : 'muted', text: line });
        }));
        const actionNode = h.canRevoke
          ? el('button', {
              id: o.prefix + 'revoke-' + idx,
              type: 'button',
              className: 'secondary',
              text: 'Revoke',
              attrs: { 'aria-label': 'Revoke access of ' + h.name },
              on: { click: async function () {
                const details = h.revokeDetails.length > 0 ? h.revokeDetails : h.lines;
                const yes = await confirmDialog('Revoke access of ' + h.name + '?', [
                  el('p', { text: 'This removes the following from ' + h.name + '. It applies at once, including to a run in progress:' }),
                  el('ul', { className: 'facts' }, details.map(function (d) { return el('li', { text: d }); })),
                ], 'Revoke', true);
                if (!yes) return;
                await runRevoke({ kind: o.kind, name: o.name, missionId: h.id });
              } },
            })
          : el('span', { className: 'muted small', text: h.lockedReason || 'Cannot be revoked here.' });
        return el('tr', { id: o.prefix + 'row-' + idx }, [
          td(link),
          td(linesNode),
          td(actionNode),
        ]);
      });

      const listNode = rows.length === 0
        ? el('p', { className: 'muted', text: 'No mission holds access.' })
        : listTable([{ text: 'Mission' }, { text: 'Access' }, { text: 'Action' }], rows);

      let giveControls;
      if (data.candidates.length === 0) {
        giveControls = el('p', { className: 'muted', text: 'No mission can be given this item.' });
      } else {
        const select = el('select', { id: o.prefix + 'give-mission', attrs: { 'aria-label': 'Mission to give access' } },
          data.candidates.map(function (c, i) { return el('option', { value: c.id, text: c.name, selected: i === 0 }); }));
        const openLink = el('a', {
          id: o.prefix + 'give-open',
          className: 'button secondary',
          href: missionAccessPath(data.candidates[0].id, data.openParam),
          text: 'Open its Access tab',
          on: { click: function (ev) {
            ev.preventDefault();
            go(missionAccessPath(select.value, data.openParam));
          } },
        });
        select.addEventListener('change', function () {
          openLink.setAttribute('href', missionAccessPath(select.value, data.openParam));
        });
        giveControls = el('div', { className: 'holders-give-row' }, [select, openLink]);
      }

      const giveBlock = el('div', { className: 'holders-give' }, [
        el('h3', { text: 'Give a mission access' }),
        el('p', { className: 'help', text: 'Access is set in the Access tab of each mission.' }),
        giveControls,
      ]);

      const resultNode = result
        ? el('div', { className: 'banner ' + result.kind, attrs: { role: result.kind === 'bad' ? 'alert' : 'status' } }, [
            el('span', { text: result.text }),
            result.list && result.list.length > 0 ? el('ul', null, result.list.map(function (x) { return el('li', { text: x }); })) : null,
          ])
        : null;

      MA.replace(host, card(o.prefix + 'card', 'Missions with access', [
        resultNode,
        revokeAllBtn,
        listNode,
        giveBlock,
      ], headState));
    }

    MA.replace(host, card(o.prefix + 'card', 'Missions with access', [
      el('p', { className: 'muted', text: 'Loading...' }),
    ], headState));
    load(null);
    return host;
  }

  const ui = {
    guideParts: G,
    statusDot: statusDot,
    libraryDotInfo: libraryDotInfo,
    libraryDot: libraryDot,
    dotLegendInfo: dotLegendInfo,
    iconTile: iconTile,
    iconGrid: iconGrid,
    itemHead: itemHead,
    actionMenu: actionMenu,
    headingInfo: headingInfo,
    labelInfo: labelInfo,
    checkInfo: checkInfo,
    shieldMark: shieldMark,
    newButton: newButton,
    rowMenu: rowMenu,
    closeMenu: closeMenu,
    dialog: dialog,
    confirmDialog: confirmDialog,
    typedNameDialog: typedNameDialog,
    listTable: listTable,
    td: td,
    nameCell: nameCell,
    menuCell: menuCell,
    holdersPart: holdersPart,
  };

  // The Integrations grid loads Google and X accounts once per visit.
  let integrationsGridNode = null;

  async function drawIntegrationsGrid(node) {
    const connectBtn = actionMenu('Connect an account', [
      { text: 'Google account', run: function () { go('/settings/library/integrations/google/new'); } },
      { text: 'X account', run: function () { go('/settings/library/integrations/x/new'); } },
    ]);
    const headState = { action: connectBtn };
    const unknownGoogle = /[?&]google=unknown/.test(window.location.search || '')
      ? el('div', { className: 'banner bad', attrs: { role: 'alert' } }, el('span', { text: 'Google sent back a sign-in that this agent does not know: it was used already, it was replaced by a newer one, or it was started on another agent. Start the sign-in again on the page of the account.' }))
      : null;
    const unknownX = /[?&]x=unknown/.test(window.location.search || '')
      ? el('div', { className: 'banner bad', attrs: { role: 'alert' } }, el('span', { text: 'X sent back a sign-in that this agent does not know: it was used already, it was replaced by a newer one, or it was started on another agent. Start the sign-in again on the page of the account.' }))
      : null;
    const gMsg = window.MAS.google && typeof window.MAS.google.messageNode === 'function' ? window.MAS.google.messageNode() : null;
    const xMsg = window.MAS.x && typeof window.MAS.x.messageNode === 'function' ? window.MAS.x.messageNode() : null;

    MA.replace(node, card('part-integrations', 'Connections', [el('p', { className: 'muted', text: 'Loading.' })], headState));
    const both = await Promise.all([MA.api('GET', '/api/settings/google'), MA.api('GET', '/api/settings/x')]);
    if (stopped || !data) return;
    const gRes = both[0];
    const xRes = both[1];
    const gAccounts = gRes.ok && gRes.data && Array.isArray(gRes.data.accounts) ? gRes.data.accounts : [];
    const xAccounts = xRes.ok && xRes.data && Array.isArray(xRes.data.accounts) ? xRes.data.accounts : [];

    const l = data.login;
    const t = data.telegram;
    const creds = data.credentials || [];
    const missingCreds = creds.filter(function (c) { return !c.present; }).length;

    const tiles = [
      {
        href: '/settings/library/integrations/login',
        name: 'Model login',
        sub: l.modelLogin === 'api_key' ? 'API key' : 'Claude plan',
        iconKind: 'login',
        iconId: 'login',
        dot: libraryDotInfo(Object.assign({ kind: 'login' }, l)),
      },
      {
        href: '/settings/library/integrations/telegram',
        name: 'Telegram',
        sub: t.bot ? '@' + t.bot.username : (t.userId !== null ? 'paired' : 'not set up'),
        iconKind: 'telegram',
        iconId: 'telegram',
        dot: libraryDotInfo(Object.assign({ kind: 'telegram' }, t)),
      },
    ];

    if (gAccounts.length === 0) {
      tiles.push({
        href: '/settings/library/integrations/google/new',
        name: 'Google',
        sub: 'not configured',
        iconKind: 'google',
        iconId: 'google',
        dot: libraryDotInfo({ kind: 'google', placeholder: true }),
      });
    } else {
      gAccounts.forEach(function (a) {
        tiles.push({
          href: '/settings/library/integrations/google/' + a.name,
          name: a.name,
          sub: a.address || (a.broken ? 'broken file' : 'not signed in'),
          iconKind: 'google',
          iconId: 'google:' + a.name,
          dot: libraryDotInfo(Object.assign({ kind: 'google' }, a)),
        });
      });
    }

    if (xAccounts.length === 0) {
      tiles.push({
        href: '/settings/library/integrations/x/new',
        name: 'X',
        sub: 'not configured',
        iconKind: 'x',
        iconId: 'x',
        dot: libraryDotInfo({ kind: 'x', placeholder: true }),
      });
    } else {
      xAccounts.forEach(function (a) {
        tiles.push({
          href: '/settings/library/integrations/x/' + a.name,
          name: a.name,
          sub: a.username ? '@' + a.username : (a.broken ? 'broken file' : 'not signed in'),
          iconKind: 'x',
          iconId: 'x:' + a.name,
          dot: libraryDotInfo(Object.assign({ kind: 'x' }, a)),
        });
      });
    }

    tiles.push({
      href: '/settings/library/integrations/credentials',
      name: 'Credentials',
      sub: creds.length === 0 ? 'none required' : (missingCreds === 0 ? creds.length + ' present' : missingCreds + ' missing'),
      iconKind: 'credentials',
      iconId: 'credentials',
      dot: libraryDotInfo({ kind: 'credentials', list: creds }),
    });

    const errors = [];
    if (!gRes.ok) errors.push(el('p', { className: 'error', text: 'Google accounts: ' + MA.errorText(gRes) }));
    if (!xRes.ok) errors.push(el('p', { className: 'error', text: 'X accounts: ' + MA.errorText(xRes) }));

    const gridTitle = tiles.length + (tiles.length === 1 ? ' integration' : ' integrations');
    MA.replace(node, [
      unknownGoogle,
      unknownX,
      gMsg,
      xMsg,
      card('part-integrations', gridTitle, errors.concat([iconGrid(tiles)]), headState),
    ]);
  }

  function integrationsGridPart() {
    if (integrationsGridNode === null) {
      integrationsGridNode = el('div', { className: 'section-root' });
      drawIntegrationsGrid(integrationsGridNode);
    }
    return integrationsGridNode;
  }

  // The sections of this file. The other files add theirs to window.MAS.sections.
  const OWN = {
    // The Library group: the Integrations page. Tools, Skills and MCP servers are in their own files.
    'library/integrations': {
      title: 'Integrations',
      // Each page of Integrations has one guide button at its main title. The grid has it next to
      // the page title, and the page of each item next to the title of the item.
      guide: function () {
        return (route.rest[0] || '') === '' ? integrationsGuide() : null;
      },
      draw: function () {
        const sub = route.rest[0] || '';
        const back = el('p', null, navLink('/settings/library/integrations', 'Back to Integrations', 'quiet-link'));
        if (sub === 'login') return [back, loginCard()];
        if (sub === 'telegram') return [back, telegramPart()];
        if (sub === 'credentials') return [back, credentialsPart()];
        // The page of one account, or the form of a new one: /settings/library/integrations/google/<name> or /x/<name>.
        if ((sub === 'google' || sub === 'x') && route.rest.length > 1) return [integrationPart(sub, 'page', route.rest.slice(1))];
        return [integrationsGridPart()];
      },
    },
    // The Admin group: four tabs (§5.8).
    'admin/agent': {
      title: 'Agent',
      description: 'The appearance and name of the agent, where it writes to you, its core system prompt, and how to reach it. A new value applies from the next run. The data wipe is not on this page. It is a command in a terminal, which asks twice.',
      draw: function () {
        return [appearancePart(), agentPart(), reachPart(), pausePart(), pagesPart()];
      },
    },
    'admin/models': {
      title: 'Models and limits',
      description: 'The models and efforts of the runs, and the limits of the agent. A new value applies from the next run.',
      draw: function () {
        return [modelsPart(), limitsPart()];
      },
    },
    'admin/computer': {
      title: 'Computer',
      description: 'The service that keeps the agent running, the address of the pages, and the settings of this computer that the agent depends on.',
      draw: function () {
        return [servicePart(), addressPart(), systemPart()];
      },
    },
    'admin/version': {
      title: 'Version',
      description: 'The installed version of the program, and its updates.',
      draw: function () {
        return [versionPart()];
      },
    },
  };

  /**
   * The page of the address, and the rest of the address. A page of the Admin or the Library group
   * has two parts, such as admin/agent or library/tools. /settings/admin opens the first page of
   * Admin, and /settings/library the first page of the Library. "old" is true for an address that
   * the page writes in another way: /settings/library, and the addresses of version 0.2.9 and
   * earlier, which still open their page: /settings/tools, /settings/integrations and
   * /settings/integrations/mcp, which was the form that connects a server.
   */
  function splitQuery(raw) {
    const s = String(raw || '');
    const q = s.indexOf('?');
    return q === -1 ? { path: s, search: '' } : { path: s.slice(0, q), search: s.slice(q) };
  }

  function routeOf(pathname) {
    const clean = splitQuery(pathname).path;
    const parts = clean.split('/').filter(function (p) { return p !== ''; });
    if (parts[0] !== 'settings' || parts.length < 2) return { key: null, rest: [] };
    if (parts[1] === 'admin') return { key: 'admin/' + (parts[2] || 'agent'), rest: parts.slice(3) };
    if (parts[1] === 'library') return { key: 'library/' + (parts[2] || 'tools'), rest: parts.slice(3), old: !parts[2] };
    if (parts[1] === 'tools') return { key: 'library/tools', rest: parts.slice(2), old: true };
    if (parts[1] === 'integrations' && parts[2] === 'mcp') return { key: 'library/mcp', rest: parts.length > 3 ? parts.slice(3) : ['new'], old: true };
    if (parts[1] === 'integrations') return { key: 'library/integrations', rest: parts.slice(2), old: true };
    return { key: parts[1], rest: parts.slice(2) };
  }

  /** The address of a page and its rest, as the side bar and the links write it. */
  function addressOf(r) {
    return '/settings/' + r.key + (r.rest.length > 0 ? '/' + r.rest.join('/') : '');
  }

  /** Writes the address of today in place of an old address, without a new step in the history. */
  function showAddress() {
    if (!route.old || !knownKey(route.key)) return;
    route = { key: route.key, rest: route.rest };
    if (window.history && typeof window.history.replaceState === 'function') window.history.replaceState(null, '', addressOf(route));
  }

  let route = { key: null, rest: [] };
  // The nodes of the Google part and the X part of the Integrations page. Each is kept while the
  // address stays the same, so a reload of the state of the page does not load it again.
  const integrationMounted = { google: null, x: null };

  function integrationPart(which, kind, rest) {
    const id = kind + '/' + rest.join('/');
    const old = integrationMounted[which];
    if (old === null || old.id !== id) {
      const node = el('div', { className: 'section-root' });
      integrationMounted[which] = { id: id, node: node };
      try {
        if (window.MAS[which]) window.MAS[which][kind](node, rest, shell);
      } catch (err) {
        MA.replace(node, el('p', { className: 'error', text: 'This part could not be drawn: ' + String(err && err.message ? err.message : err) }));
      }
    }
    return integrationMounted[which].node;
  }
  // The node of a section from another file. It is kept while the address stays the same, so a
  // reload of the state of the page does not draw it again.
  let mounted = null;

  function sectionOf(key) {
    if (OWN[key]) return OWN[key];
    return window.MAS.sections[key] || null;
  }

  function knownKey(key) {
    if (key === null || sectionOf(key) === null) return false;
    return isAdminKey(key) || NAV.some(function (g) { return g.keys.indexOf(key) !== -1; });
  }

  // Breadcrumb items set by the active section after its own item.
  let customCrumbs = null;
  let customCrumbsFor = '';

  function routeSignature() {
    return wizard !== null ? 'wizard' : (route.key || '') + '/' + route.rest.join('/');
  }

  function safeDecode(part) {
    try {
      return decodeURIComponent(part);
    } catch (err) {
      return part;
    }
  }

  function renderCrumbs() {
    const ol = document.getElementById('crumbs');
    if (!ol) return;
    const items = [
      { text: 'Dashboard', href: '/dashboard', external: true },
      { text: 'Settings', path: '/settings' },
    ];
    if (wizard !== null) {
      items.push({ text: 'First setup' });
    } else if (route.key && sectionOf(route.key)) {
      const s = sectionOf(route.key);
      if (route.key.indexOf('library/') === 0) items.push({ text: 'Library', path: '/settings/library/tools' });
      else if (isAdminKey(route.key)) items.push({ text: 'Admin', path: '/settings/admin/agent' });
      items.push({ text: s.title, path: '/settings/' + route.key });
      let tail = null;
      if (customCrumbs !== null && customCrumbsFor === routeSignature()) {
        tail = customCrumbs;
      } else if (route.rest.length > 0) {
        const LABELS = route.key === 'library/integrations' ? { login: 'Model login', telegram: 'Telegram', credentials: 'Credentials' } : null;
        tail = route.rest.map(function (seg, i) {
          const decoded = safeDecode(seg);
          return { text: (i === 0 && LABELS && LABELS[decoded]) || decoded, path: '/settings/' + route.key + '/' + route.rest.slice(0, i + 1).join('/') };
        });
      }
      if (tail && tail.length > 0) {
        for (let i = 0; i < tail.length; i++) items.push(tail[i]);
      }
    }
    const nodes = items.map(function (it, idx) {
      const last = idx === items.length - 1;
      if (last) return el('li', { text: it.text, attrs: { 'aria-current': 'page' } });
      if (it.external) return el('li', null, el('a', { href: it.href, text: it.text }));
      if (it.path) return el('li', null, navLink(it.path, it.text));
      return el('li', { text: it.text });
    });
    MA.replace(ol, nodes);
  }

  /** Opens an address of the Settings page without loading the page again. */
  function go(path) {
    MA.closeInfo(false);
    MA.closeGuide(false);
    const parsed = splitQuery(path);
    route = routeOf(parsed.path);
    if (!knownKey(route.key)) route = { key: 'missions', rest: [] };
    route = { key: route.key, rest: route.rest };
    customCrumbs = null;
    customCrumbsFor = '';
    if (window.history && typeof window.history.pushState === 'function') window.history.pushState(null, '', addressOf(route) + parsed.search);
    // An address that is opened is drawn again, even when it is the same address.
    mounted = null;
    integrationsGridNode = null;
    integrationMounted.google = null;
    integrationMounted.x = null;
    if (typeof window.scrollTo === 'function') window.scrollTo(0, 0);
    render();
  }

  /** A link inside the Settings page. It opens the address in place. */
  function navLink(path, text, className) {
    return el('a', { href: path, className: className || '', text: text, on: { click: function (ev) { ev.preventDefault(); go(path); } } });
  }

  function sideBar() {
    const disabled = wizard !== null;
    const groups = NAV.map(function (g) {
      const items = g.keys.filter(function (k) { return sectionOf(k) !== null; }).map(function (k) {
        const s = sectionOf(k);
        const current = !disabled && route.key === k;
        const inner = [icon(k), el('span', { text: s.title })];
        if (disabled) return el('li', null, el('span', { className: 'nav-item disabled', attrs: { 'aria-disabled': 'true' } }, inner));
        // The address of a page is its id after /settings/.
        return el('li', null, el('a', {
          href: '/settings/' + k,
          className: 'nav-item' + (current ? ' current' : ''),
          attrs: current ? { 'aria-current': 'page' } : {},
          on: { click: function (ev) { ev.preventDefault(); go('/settings/' + k); } },
        }, inner));
      });
      return el('div', { className: 'nav-group' }, [
        g.label ? el('p', { className: 'nav-label' }, [g.icon ? icon(g.icon) : null, el('span', { text: g.label })]) : null,
        el('ul', null, items),
      ]);
    });
    const adminCurrent = !disabled && isAdminKey(route.key);
    const adminInner = [icon('shield'), el('span', { text: 'Admin' })];
    const adminNode = disabled
      ? el('span', { className: 'nav-item disabled', attrs: { 'aria-disabled': 'true' } }, adminInner)
      : el('a', {
        href: '/settings/admin/agent',
        className: 'nav-item' + (adminCurrent ? ' current' : ''),
        attrs: adminCurrent ? { 'aria-current': 'page' } : {},
        on: { click: function (ev) { ev.preventDefault(); go('/settings/admin/agent'); } },
      }, adminInner);
    return el('nav', { className: 'side', attrs: { 'aria-label': 'Sections of the Settings page' } }, [
      disabled ? el('p', { className: 'nav-note muted small', text: 'The sections open after the first setup.' }) : null,
      el('div', { className: 'nav-groups' }, groups),
      el('div', { className: 'nav-admin' }, adminNode),
    ]);
  }

  function adminTabs(currentKey) {
    return el('nav', { className: 'tabs', attrs: { 'aria-label': 'Parts of Admin' } }, ADMIN_TABS.map(function (t) {
      return navLink('/settings/' + t[0], t[1], 'tab' + (t[0] === currentKey ? ' current' : ''));
    }));
  }

  /** What the shell offers to the sections of the other files. */
  const shell = {
    go: go,
    link: navLink,
    card: card,
    state: function () { return data; },
    reload: reload,
    route: function () { return route; },
    crumbs: function (items) {
      customCrumbsFor = routeSignature();
      customCrumbs = Array.isArray(items) ? items : [];
      renderCrumbs();
    },
    ui: ui,
  };

  /** What the Missions section shows above its own cards: what the first setup left open. */
  function missionsHead() {
    const out = [];
    if (finished) out.push(el('div', { className: 'banner ok', attrs: { role: 'status' }, text: 'The first setup is done. Each section can be changed at any time.' }));
    // Step 4 has no done state. Step 6 is left out because the banner at the top already names its problems.
    const open = STEPS.map(function (t, i) { return stepDone(i + 1) ? null : t; }).filter(function (t, i) { return t !== null && i !== 3 && i !== 5; });
    if (!finished && open.length > 0) {
      out.push(el('section', { className: 'card todo' }, [
        el('h2', { text: 'First setup' }),
        el('p', { text: 'Not done yet: ' + open.join(', ') + '.' }),
        el('button', { type: 'button', className: 'secondary', text: 'Go through the first setup steps', on: { click: function () { wizard = 1; render(); } } }),
      ]));
    }
    return out;
  }

  function sectionBody() {
    const key = route.key;
    const s = sectionOf(key);
    const isAdmin = isAdminKey(key);
    const head = [
      el('div', { className: 'page-head' }, [
        el('h1', { className: 'page-title', text: isAdmin ? 'Admin' : s.title }),
        typeof s.guide === 'function' ? s.guide() : (s.description ? MA.info(s.description, { label: 'About ' + s.title }) : null),
      ]),
      isAdmin ? adminTabs(key) : null,
    ];
    if (OWN[key]) return head.concat(s.draw());
    const id = key + '/' + route.rest.join('/');
    if (mounted === null || mounted.id !== id) {
      const node = el('div', { className: 'section-root' });
      mounted = { id: id, node: node };
      try {
        s.mount(node, route.rest, shell);
      } catch (err) {
        MA.replace(node, el('p', { className: 'error', text: 'This section could not be drawn: ' + String(err && err.message ? err.message : err) }));
      }
    }
    // The Missions section holds only missions, below a reminder of the first setup.
    return head.concat(key === 'missions' && route.rest.length === 0 ? missionsHead() : []).concat([mounted.node]);
  }

  // The page that was drawn last. A guide closes when another page is drawn, such as the next step of the first setup.
  let drawnPage = null;

  function render() {
    if (stopped || !data) return;
    const pageNow = wizard !== null ? 'wizard/' + wizard : (route.key || '') + '/' + route.rest.join('/');
    if (drawnPage !== null && drawnPage !== pageNow) MA.closeGuide(false);
    drawnPage = pageNow;
    const top = [MA.connectionLine(), statusBar()].concat(banners());
    let content;
    if (wizard !== null) {
      content = top.concat([el('h1', { className: 'page-title', text: 'First setup' }), progress(), carriedLine(), wizardStep()]);
    } else {
      if (!knownKey(route.key)) route = { key: 'missions', rest: [] };
      content = top.concat(sectionBody());
    }
    const side = sideBar();
    MA.replace(app, el('div', { className: 'layout' + (wizard !== null ? ' in-setup' : '') }, [
      side,
      el('div', { className: 'content ' + (wizard !== null ? 'wizard' : 'settings') }, content),
    ]));
    renderCrumbs();
    showCurrent(side);
    telegramAuto();
  }

  /** On a narrow window the side bar is one row that scrolls sideways. This scrolls the current item into the row. */
  function showCurrent(side) {
    if (typeof side.querySelector !== 'function' || typeof side.getBoundingClientRect !== 'function') return;
    const item = side.querySelector('.current');
    if (!item || !(side.scrollWidth > side.clientWidth)) return;
    const left = item.getBoundingClientRect().left - side.getBoundingClientRect().left + side.scrollLeft;
    side.scrollLeft = Math.max(0, left - 16);
  }

  async function start() {
    route = routeOf(window.location && window.location.pathname);
    showAddress();
    if (typeof window.addEventListener === 'function') {
      window.addEventListener('popstate', function () {
        MA.closeInfo(false);
        MA.closeGuide(false);
        route = routeOf(window.location.pathname);
        showAddress();
        customCrumbs = null;
        customCrumbsFor = '';
        mounted = null;
        integrationsGridNode = null;
        integrationMounted.google = null;
        integrationMounted.x = null;
        render();
      });
    }
    await reload();
    if (!data) return;
    // The first setup opens when the agent has no name or no model login that works (§5.1).
    if (!data.config.exists || !data.agentName) wizard = 1;
    else if (!data.config.error && data.login.state !== 'ready') wizard = 2;
    render();
    await loadService();
    await loadAddress();
    await loadSystem();
    await loadVersion();
    // The page keeps the checks of the computer current while it is open.
    setInterval(function () { if (!MA.offline()) loadSystem(); }, 60000);
    // When the agent answers again after a stop, the page reads its state again and draws the section again.
    MA.watchConnection(async function () {
      mounted = null;
      integrationsGridNode = null;
      await reload();
      await loadService();
      await loadAddress();
      await loadSystem();
      await loadVersion();
    });
  }

  window.MAS.start = start;
  window.MAS.shell = shell;
  window.MAS.ui = ui;
})();
`;

/** Starts the Settings page, after every section script has added its section. */
export const SETTINGS_START_JS = `'use strict';
window.MAS.start();
`;
