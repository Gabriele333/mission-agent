/**
 * The browser code of the Google accounts in Library, Integrations of the Settings page (§A.6). It
 * draws the card "Google accounts" with one row per account, the form of a new account, and the
 * page of one account: its state, the sign-in, one block for each service (Gmail, Google
 * Calendar) with its tool and the access of each mission, its settings, real-time push, and the
 * disconnect. Every change is a POST to the harness. No model takes part. The mail
 * address of an account and the texts of Google are set with `textContent` through `MA.el`.
 * The text below is JavaScript, not TypeScript, and has no backtick.
 */
export const SETTINGS_GOOGLE_JS = `'use strict';
(function () {
  const el = MA.el;
  let shell = null;
  let message = null;
  const LIST = '/settings/library/integrations';
  const BASE = LIST + '/google';
  const UNCONFIRMED = 'Real-time push is new in this version and has not been confirmed with a real Google account by the author. If a step fails, the page shows the error of Google, and the agent goes on checking for new mail at its interval.';

  function ui() { return window.MAS.ui; }
  function pageOf(name) { return BASE + '/' + name; }

  function say(kind, text) { message = { kind: kind, text: text }; }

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

  const STATES = {
    ready: ['ready', 'ok'],
    not_signed_in: ['not signed in yet', 'warn'],
    ended: ['sign-in ended', 'bad'],
    error: ['error', 'bad'],
    broken: ['broken', 'bad'],
  };
  function stateOf(s) { return STATES[s] || [s, '']; }

  function accountDotInfo(a) {
    return ui().libraryDotInfo(Object.assign({ kind: 'google' }, a));
  }

  function servicesText(a) {
    if (!a.services) return '-';
    return a.services.map(function (s) { return s.title + ': ' + s.levelTitle; }).join(', ');
  }

  /** The note when the page is not open at 127.0.0.1, where Google sends the browser back. */
  function hostNote(uri) {
    if (window.location.hostname === '127.0.0.1') return null;
    return el('div', { className: 'banner warn', attrs: { role: 'note' } }, el('span', { text: 'Google sends the browser back to ' + (uri || 'http://127.0.0.1') + '. Open the Settings page at that address (with 127.0.0.1, not localhost) before you sign in, or the agent cannot finish the sign-in.' }));
  }

  async function signIn(name, result) {
    if (result) MA.replace(result, el('p', { className: 'muted', attrs: { role: 'status' }, text: 'Opening the sign-in page of Google.' }));
    const r = await MA.api('POST', '/api/settings/google/' + name + '/sign-in', {});
    if (!r.ok) {
      if (result) MA.replace(result, errorNode(r));
      else { say('bad', MA.errorText(r)); }
      return;
    }
    // The same tab goes to Google, and comes back to the page of the account.
    window.location.href = r.data.url;
  }

  function openDisconnect(a, gone) {
    const u = ui();
    const used = []
      .concat((a.listedBy || []).map(function (m) { return m.name; }))
      .concat((a.subscribers || []).map(function (m) { return m.name; }))
      .filter(function (n, i, all) { return all.indexOf(n) === i; });
    const also = el('input', { id: 'dialog-google-also', type: 'checkbox' });
    u.typedNameDialog({
      title: 'Disconnect ' + a.name,
      body: [
        el('p', { text: 'The agent asks Google to revoke its access, deletes the sign-in and the client secret from the Keychain, and deletes the file of the account. If Google does not confirm the revoke, the rest still happens, and the page tells you to remove the access in your Google account settings.' }),
        used.length > 0
          ? el('div', null, [
            el('p', { text: 'These missions use the account: ' + used.join(', ') + '. The disconnect is refused while they use it.' }),
            el('p', { className: 'check-box' }, [el('label', { htmlFor: 'dialog-google-also' }, [also, ' Also remove its tools, the gates of their operations and the subscriptions to their triggers from these missions'])]),
          ])
          : null,
      ],
      name: a.name,
      label: 'Type the name of the account, ' + a.name + ', to disconnect it',
      confirmText: 'Disconnect the account',
      run: async function (typed) {
        const r = await MA.api('POST', '/api/settings/google/' + a.name + '/disconnect', { name: typed, alsoFromMissions: !!also.checked });
        if (!r.ok) return MA.errorText(r);
        const text = 'The account ' + a.name + ' is disconnected.' + (r.data.unlisted.length > 0 ? ' It was removed from ' + r.data.unlisted.join(', ') + ' first.' : '') +
          (r.data.revokeError ? ' Google did not confirm the revoke: ' + r.data.revokeError + ' Remove the access of the app in your Google account settings.' : ' Google revoked its access.');
        say(r.data.revokeError ? 'warn' : 'ok', text);
        gone(text);
        return null;
      },
    });
  }

  // ------------------------------------------------------------ the fields of an account

  function levelChoices(prefix, services, a) {
    const selects = {};
    const SERVICE_FIELD_HELP = {
      gmail: 'Read only lets missions search and read mail. Read and write also lets them save drafts, send, change labels and move mail to the trash. Nothing deletes mail for good.',
      calendar: 'Read only lets missions list calendars and events, read an event and see free and busy times. Read and write also lets them create, change and delete events and answer invitations. An event with attendees can make Google send mail from this account. Turn on the Google Calendar API in your Google Cloud project first.',
      drive: 'Read only lets missions list, search, read and download files. Read and write also lets them create and update files, create folders, rename, move, share with one person, and move to the trash. Nothing deletes a file for good. Google gives access to the whole Drive: missions reach only the folders that you list on the page of the account, and this agent keeps that limit, not Google. Turn on the Google Drive API in your Google Cloud project first.',
    };
    const nodes = services.map(function (s) {
      const current = a ? (a.services.find(function (x) { return x.id === s.id; }) || {}).level || 'off' : 'off';
      const select = el('select', { id: prefix + 'level-' + s.id }, s.levels.map(function (l) {
        return el('option', { value: l.id, text: l.title + (l.scopes.length > 0 ? ' (' + l.scopes.join(', ') + ')' : ''), selected: l.id === current });
      }));
      selects[s.id] = select;
      return el('div', { className: 'field' }, [ui().labelInfo(select.id, s.title, SERVICE_FIELD_HELP[s.id] || null), select]);
    });
    if (a && a.signedInAt) nodes.push(el('p', { className: 'help', text: 'This account is signed in. A service that you turn on here, or a higher level, needs a new sign-in before it works: save, then press Sign in again.' }));
    return { nodes: nodes, read: function () { const o = {}; Object.keys(selects).forEach(function (k) { o[k] = selects[k].value; }); return o; } };
  }

  function pushFields(prefix, a) {
    const p = a ? a.push : { enabled: false, project: '', topic: '', subscription: '', byHand: false };
    const on = el('input', { id: prefix + 'push', type: 'checkbox', checked: !!p.enabled });
    const project = el('input', { id: prefix + 'project', type: 'text', autocomplete: 'off', spellcheck: false, placeholder: 'my-project-123', value: p.project || '' });
    const byHand = el('input', { id: prefix + 'byhand', type: 'checkbox', checked: !!p.byHand });
    const topic = el('input', { id: prefix + 'topic', type: 'text', autocomplete: 'off', spellcheck: false, value: a ? p.topic : '' , placeholder: 'leave empty for the default name' });
    const sub = el('input', { id: prefix + 'sub', type: 'text', autocomplete: 'off', spellcheck: false, value: a ? p.subscription : '', placeholder: 'leave empty for the default name' });
    const nodes = el('fieldset', { className: 'choices' }, [
      el('legend', { text: 'Real-time push (optional)' }),
      ui().checkInfo(on, 'Use real-time push', 'Without push, the agent asks Gmail for new mail at a fixed interval. With push, Google tells the agent through Pub/Sub of your Google Cloud project when mail arrives. The sign-in then also asks for the pubsub scope. ' + UNCONFIRMED, 'About real-time push'),
      el('div', { className: 'field' }, [el('label', { htmlFor: project.id, text: 'The Google Cloud project id' }), project]),
      el('p', { className: 'check-box' }, [el('label', { htmlFor: byHand.id }, [byHand, ' I made the topic and the subscription by hand'])]),
      el('div', { className: 'field' }, [el('label', { htmlFor: topic.id, text: 'Topic name' }), topic]),
      el('div', { className: 'field' }, [el('label', { htmlFor: sub.id, text: 'Subscription name' }), sub]),
    ]);
    return { nodes: nodes, read: function () { return { enabled: on.checked, project: project.value.trim(), byHand: byHand.checked, topic: topic.value.trim(), subscription: sub.value.trim() }; } };
  }

  async function drawNew(node) {
    MA.replace(node, el('p', { className: 'muted', text: 'Loading.' }));
    const r = await MA.api('GET', '/api/settings/google');
    const back = el('p', null, shell.link(LIST, 'Back to Integrations', 'quiet-link'));
    if (!r.ok) { MA.replace(node, [back, el('p', { className: 'error', text: MA.errorText(r) })]); return; }
    const name = el('input', { id: 'google-name', type: 'text', autocomplete: 'off', spellcheck: false, placeholder: 'work' });
    const clientId = el('input', { id: 'google-client', type: 'text', autocomplete: 'off', spellcheck: false, placeholder: '1234-abc.apps.googleusercontent.com' });
    const secret = el('input', { id: 'google-secret', type: 'password', autocomplete: 'new-password', spellcheck: false, placeholder: 'only for a client that has one' });
    const levels = levelChoices('google-', r.data.services, null);
    const push = pushFields('google-', null);
    const result = el('div');
    const button = el('button', { type: 'button', text: 'Save the account', on: { click: async function () {
      button.disabled = true;
      const body = { name: name.value.trim(), clientId: clientId.value.trim(), clientSecret: secret.value, services: levels.read(), push: push.read() };
      secret.value = '';
      const x = await MA.api('POST', '/api/settings/google/new', body);
      button.disabled = false;
      if (!x.ok) { MA.replace(result, errorNode(x)); return; }
      say('ok', 'The account ' + x.data.name + ' is saved. Sign in now to give the agent access.');
      shell.go(pageOf(x.data.name));
    } } });
    MA.replace(node, [back, shell.card('google-new', 'Connect a Google account', [
      hostNote(r.data.redirectUri),
      el('p', { className: 'small' }, ['The return address of this agent: ', el('code', { text: r.data.redirectUri || '(not known yet)' })]),
      el('div', { className: 'field' }, [ui().labelInfo(name.id, 'A name for the account', 'Lowercase letters, digits and underscores, starting with a letter, at most ' + r.data.maxNameChars + ' characters. Its tools get the ids tool:gmail_, tool:calendar_ and tool:drive_ followed by this name.'), name]),
      el('div', { className: 'field' }, [el('label', { htmlFor: clientId.id, text: 'Client id' }), clientId]),
      el('div', { className: 'field' }, [ui().labelInfo(secret.id, 'Client secret (optional)', 'It goes to the macOS Keychain. No file holds it, and the page never shows it.'), secret]),
      levels.nodes,
      push.nodes,
      result,
      el('div', { className: 'actions' }, button),
    ], { info: 'You need a sign-in app (OAuth client) in your own Google Cloud project. The steps are in docs/configure.md, "Connect a Google account". Choose the type "Desktop app". Google then accepts the return address of this agent on any port. A client of the type "Web application" needs exactly this return address in its list of return addresses, and its client secret.' })]);
  }

  // ------------------------------------------------------------ one account

  const TABS = [['overview', 'Overview'], ['access', 'Access'], ['edit', 'Edit'], ['push', 'Push'], ['disconnect', 'Disconnect']];

  function drawBroken(node, back, b) {
    if (shell.crumbs) shell.crumbs([{ text: 'Google', path: LIST }, { text: b.name }]);
    MA.replace(node, [back, el('section', { className: 'card', id: 'google-account' }, [
      ui().itemHead({
        iconKind: 'google',
        iconId: 'google:' + b.name,
        title: b.name,
        dot: accountDotInfo(b),
      }),
      el('p', { text: 'The file library/integrations/google/' + b.name + '.json cannot be used:' }),
      el('div', { className: 'banner bad', attrs: { role: 'alert' } }, el('span', { text: b.stateText })),
      el('button', { type: 'button', className: 'danger', text: 'Disconnect the account', on: { click: function () {
        openDisconnect(b, function () { shell.go(LIST); });
      } } }),
    ])]);
  }

  async function drawAccount(node, name, tab) {
    MA.replace(node, el('p', { className: 'muted', text: 'Loading.' }));
    const r = await MA.api('GET', '/api/settings/google/' + encodeURIComponent(name));
    const back = el('p', null, shell.link(LIST, 'Back to Integrations', 'quiet-link'));
    if (!r.ok) { MA.replace(node, [back, el('p', { className: 'error', text: MA.errorText(r) })]); return; }
    if (r.data.broken) {
      drawBroken(node, back, r.data.broken);
      return;
    }
    const d = r.data;
    const a = d.account;
    const tabs = TABS.filter(function (x) { return x[0] !== 'push' || a.push.enabled; });
    const current = tabs.some(function (x) { return x[0] === tab; }) ? tab : 'overview';
    const tabEntry = tabs.find(function (x) { return x[0] === current; });
    if (shell.crumbs) {
      const trail = [{ text: 'Google', path: LIST }, { text: a.name, path: pageOf(a.name) }];
      if (shell.route().rest.length > 2 && tabEntry) trail.push({ text: tabEntry[1] });
      shell.crumbs(trail);
    }
    const redraw = function (next) { drawAccount(node, name, next || current); };
    const st = stateOf(a.state);
    const result = el('div');
    const signButton = el('button', { type: 'button', text: a.signedInAt ? 'Sign in again' : 'Sign in', on: { click: function () { signButton.disabled = true; signIn(a.name, result).then(function () { signButton.disabled = false; }); } } });
    const last = a.lastSignIn;
    const facts = [
      el('li', null, ['The address ', a.address ? el('strong', { text: a.address }) : el('span', { className: 'muted', text: 'not known before the first sign-in' })]),
    ].concat(a.tools.filter(function (t) { return t.level !== 'off'; }).map(function (t) {
      return el('li', null, ['The ' + t.title + ' tool ', el('code', { text: t.id }), t.inCatalog ? '' : ' (not available until the first sign-in with ' + t.title + ' on)']);
    })).concat([
      el('li', { text: 'Services: ' + servicesText(a) + '.' }),
      el('li', { text: a.signedInAt ? 'Signed in ' + MA.time(a.signedInAt) + '.' : 'Never signed in.' }),
      el('li', { text: 'Checks for new mail, calendar changes and Drive changes every ' + a.checkSeconds + ' seconds' + (a.push.enabled && a.push.setUpAt && !a.push.error ? ', and for new mail every 10 minutes while real-time push works.' : '.') }),
      el('li', null, ['The return address of the sign-in: ', el('code', { text: d.redirectUri || '(not known yet)' })]),
    ]);
    const missing = (a.services || []).filter(function (s) { return s.level !== 'off' && s.missing.length > 0 && a.scopes; });
    const head = [
      back,
      messageNode(),
      last ? el('div', { className: 'banner ' + (last.ok ? 'ok' : 'bad'), attrs: { role: last.ok ? 'status' : 'alert' } }, el('span', { text: 'Sign-in, ' + MA.time(last.at) + ': ' + last.text })) : null,
      hostNote(d.redirectUri),
      el('section', { className: 'card', id: 'google-account' }, [
        ui().itemHead({
          iconKind: 'google',
          iconId: 'google:' + a.name,
          title: a.name,
          dot: accountDotInfo(a),
          statusWord: a.state === 'ready' ? st[0] : '',
        }),
        a.state !== 'ready' || missing.length > 0 ? el('p', { className: a.state === 'ready' ? 'help' : 'error', text: a.stateText }) : null,
        el('ul', { className: 'facts' }, facts),
        blockedNote(a),
        result,
        el('div', { className: 'actions' }, signButton),
      ]),
      el('nav', { className: 'tabs', attrs: { 'aria-label': 'Parts of the account' } }, tabs.map(function (x) {
        return shell.link(pageOf(a.name) + '/' + x[0], x[1], 'tab' + (x[0] === current ? ' current' : ''));
      })),
    ];
    const body = el('div');
    MA.replace(node, head.concat([body]));
    if (current === 'overview') drawOverview(body, a);
    if (current === 'access') drawAccess(body, a, d.access, redraw);
    if (current === 'edit') drawEdit(body, a, redraw);
    if (current === 'push') drawPush(body, a, redraw);
    if (current === 'disconnect') drawDisconnect(body, a);
  }

  /** The line that says why runs cannot use a tool now, once for the account when every tool has the same reason. */
  function blockedNote(a) {
    const blocked = a.tools.filter(function (t) { return t.blocked; });
    if (blocked.length === 0) return null;
    const same = blocked.every(function (t) { return t.blocked === blocked[0].blocked; });
    if (same) return el('p', { className: 'help', text: 'Runs cannot use ' + (blocked.length > 1 ? 'the tools' : 'the tool ' + blocked[0].id) + ' now: ' + blocked[0].blocked });
    return el('div', null, blocked.map(function (t) { return el('p', { className: 'help', text: 'Runs cannot use the tool ' + t.id + ' now: ' + t.blocked }); }));
  }

  /** What each service says on the Overview tab. */
  const SERVICE_HELP = {
    gmail: {
      ops: 'Mail comes from other people: the tool marks its text as data from a mail, and a change to the mailbox should stay on Ask.',
      triggers: 'A mission subscribes with the trigger trigger:gmail.received and the parameter account: NAME. It also needs the operation read_message set to Ask or Allowed.',
    },
    calendar: {
      ops: 'An invitation is written by other people: the tool marks the title, the description and the location of an event as data from a calendar. Creating or changing an event with attendees can make Google send mail from this account, so these operations should stay on Ask.',
      triggers: 'A mission subscribes with trigger:calendar.changed (an event is created, changed or cancelled) or trigger:calendar.starting (an event is about to start; all-day events are not given), and the parameter account: NAME. It also needs the operation get_event set to Ask or Allowed.',
    },
    drive: {
      ops: 'The tool reaches only the folders that a mission is given, and what is inside them. Google gives the account access to the whole Drive: this agent keeps the limit, on every call. Files are written by other people: the tool marks names and text as data from a file. share gives a person access through Google, outside this agent, so it should stay on Ask.',
      triggers: 'A mission subscribes with trigger:drive.changed and the parameters account: NAME and folder: the key of a folder. It also needs the operation get_file set to Ask or Allowed, and that folder among its folders.',
    },
  };

  const FOLDER_WORDS = { off: 'Off', read: 'Read', write: 'Read and write' };

  /** The folders of Google Drive of an account on the Overview tab. */
  function folderFacts(a) {
    const list = a.driveFolders || [];
    if (list.length === 0) return el('p', { className: 'muted', text: 'The account lists no folder of Google Drive, so the tool reaches no file. Add folders in Edit.' });
    return ui().listTable([{ text: 'Key' }, { text: 'Folder in Drive' }, { text: 'Level' }, { text: 'Missions' }], list.map(function (f) {
      return el('tr', null, [
        ui().td(el('code', { text: f.key })),
        ui().td(el('span', { className: 'cell-text', text: f.name + (f.driveId ? ' (shared drive)' : '') })),
        ui().td(FOLDER_WORDS[f.applies] + (f.applies !== f.level ? ' (Drive is read only)' : '')),
        ui().td(f.missions.length === 0 ? el('span', { className: 'muted', text: 'none' }) : f.missions.map(function (m) { return m.name + (m.level ? ' ' + FOLDER_WORDS[m.level] : '') + (m.subscribes ? ', watches changes' : ''); }).join('; ')),
      ]);
    }));
  }

  /**
   * The list of folders of Google Drive in Edit (§A.6): add a folder by its link or id, with a key
   * and a level, change the level of one, or remove one. The agent reads the folder from Google when
   * it is added, so the account must be signed in.
   */
  function folderEditor(a, redraw) {
    const drive = (a.services.find(function (s) { return s.id === 'drive'; }) || {}).level || 'off';
    if (drive === 'off') return null;
    const result = el('div');
    const fail = function (x) { MA.replace(result, errorNode(x)); };
    const send = async function (path, body, again) {
      const x = await MA.api('POST', '/api/settings/google/' + a.name + '/drive-folders/' + path, body);
      if (!x.ok && x.status === 409 && x.data && x.data.needsConfirm) {
        const yes = await ui().confirmDialog('Save the change?', MA.errorText(x), 'Save', true);
        if (yes) return again();
        return null;
      }
      if (!x.ok) { fail(x); return null; }
      return x;
    };
    const rows = (a.driveFolders || []).map(function (f, i) {
      const levels = drive === 'write' ? ['read', 'write'] : ['read'];
      if (levels.indexOf(f.level) < 0) levels.push(f.level);
      const select = el('select', { id: 'google-folder-level-' + i, attrs: { 'aria-label': 'Level of the folder ' + f.key } }, levels.map(function (l) { return el('option', { value: l, text: FOLDER_WORDS[l], selected: l === f.level }); }));
      const setLevel = async function (confirm) {
        const x = await send('set', { key: f.key, level: select.value, confirm: confirm }, function () { return setLevel(true); });
        if (x && x.data) { say('ok', 'The folder ' + f.key + ' is now ' + FOLDER_WORDS[select.value] + '.' + (x.data.changed && x.data.changed.length > 0 ? ' Changed first: ' + x.data.changed.join(', ') + '.' : '')); redraw('edit'); }
      };
      select.addEventListener('change', function () { setLevel(false); });
      const remove = async function (confirm) {
        const x = await send('set', { key: f.key, level: 'off', confirm: confirm }, function () { return remove(true); });
        if (x && x.data) { say('ok', 'The folder ' + f.key + ' is removed.' + (x.data.changed && x.data.changed.length > 0 ? ' Removed from ' + x.data.changed.join(', ') + ' first.' : '')); redraw('edit'); }
      };
      return el('tr', null, [
        ui().td(el('label', { htmlFor: select.id }, el('code', { text: f.key }))),
        ui().td(el('span', { className: 'cell-text', text: f.name + (f.driveId ? ' (shared drive)' : '') })),
        ui().td(select),
        ui().td(el('button', { type: 'button', className: 'secondary', text: 'Remove', attrs: { 'aria-label': 'Remove the folder ' + f.key }, on: { click: function () { remove(false); } } })),
      ]);
    });
    const link = el('input', { id: 'google-folder-link', type: 'text', autocomplete: 'off', spellcheck: false, placeholder: 'https://drive.google.com/drive/folders/...' });
    const key = el('input', { id: 'google-folder-key', type: 'text', autocomplete: 'off', spellcheck: false, placeholder: 'invoices' });
    const level = el('select', { id: 'google-folder-new-level' }, (drive === 'write' ? ['read', 'write'] : ['read']).map(function (l) { return el('option', { value: l, text: FOLDER_WORDS[l] }); }));
    const add = el('button', { type: 'button', text: 'Add the folder', on: { click: async function () {
      add.disabled = true;
      const x = await send('add', { folder: link.value.trim(), key: key.value.trim(), level: level.value }, function () { return null; });
      add.disabled = false;
      if (x && x.data) { say('ok', 'The folder ' + x.data.folder.key + ' (' + x.data.folder.name + ') is added. No mission has it yet: give it to a mission in Access.'); redraw('edit'); }
    } } });
    return shell.card('google-folders', 'Folders of Google Drive', [
      rows.length === 0 ? el('p', { className: 'muted', text: 'No folder yet.' }) : ui().listTable([{ text: 'Key' }, { text: 'Folder in Drive' }, { text: 'Level' }, { menu: true }], rows),
      el('h3', { text: 'Add a folder' }),
      a.signedInAt ? null : el('p', { className: 'help', text: 'Sign in first: the agent reads the folder from Google to check that it is a folder and to get its name.' }),
      el('div', { className: 'field' }, [ui().labelInfo(link.id, 'The link of the folder, or its id', 'Open the folder in Google Drive and copy the address. A folder of a shared drive works too.'), link]),
      el('div', { className: 'field' }, [ui().labelInfo(key.id, 'A key for the folder', 'Lowercase letters, digits and hyphens, starting with a letter. Missions name the folder by this key.'), key]),
      el('div', { className: 'field' }, [el('label', { htmlFor: level.id, text: 'Level' }), level]),
      result,
      el('div', { className: 'actions' }, add),
    ], { info: [
      el('p', { text: 'Google gives this account access to the whole Drive. This agent keeps the Drive tool to the folders listed here, and to what is inside them: it checks where each file is on every call. This limit is kept by the agent, not by Google. Each mission then gets some of these folders in its Access tab. With no folder, the tool reaches nothing.' }),
      el('p', { text: 'A lower level or a removed folder applies at once to every mission. A removed folder also leaves the missions, with their subscriptions to changes in it.' }),
    ] });
  }

  function drawOverview(body, a) {
    MA.replace(body, a.tools.map(function (t) {
      const help = SERVICE_HELP[t.service] || { ops: '', triggers: '' };
      const rows = t.operations.map(function (o) {
        return el('tr', null, [ui().td(el('code', { text: o.action })), ui().td(o.effect === 'read' ? 'reads' : 'changes something')]);
      });
      if (t.level === 'off') {
        return shell.card('google-overview-' + t.service, t.title, [el('p', { className: 'muted', text: t.title + ' is off for this account. Choose a level in Edit, then sign in again.' })]);
      }
      return shell.card('google-overview-' + t.service, t.title, [
        t.operations.length === 0 ? el('p', { className: 'muted', text: t.title + ' is off for this account.' }) : ui().listTable([{ text: 'Action' }, { text: 'Effect' }], rows),
        el('div', { className: 'row' }, [
          el('p', null, ['Missions that subscribe to its triggers: ', t.subscribers.length > 0 ? t.subscribers.map(function (m) { return m.name; }).join(', ') : el('span', { className: 'muted', text: 'none' })]),
          MA.info(help.triggers.replace('NAME', a.name), { label: 'About ' + t.title + ' triggers' }),
        ]),
        t.service === 'drive' ? el('h3', { text: 'Folders' }) : null,
        t.service === 'drive' ? folderFacts(a) : null,
      ], { info: 'The operations of the tool ' + t.id + '. Each one is Off for every mission until you set its access in Access. ' + help.ops });
    }));
  }

  function drawAccess(body, a, access, redraw) {
    const on = a.tools.filter(function (t) { return t.level !== 'off'; });
    if (on.length === 0) { MA.replace(body, shell.card('google-access', 'Access', [el('p', { className: 'muted', text: 'Every service is off for this account.' })])); return; }
    MA.replace(body, on.map(function (t) {
      if (!t.inCatalog) {
        return shell.card('google-access-' + t.service, t.title, [el('p', { className: 'muted', text: 'The tool ' + t.id + ' exists after the first sign-in with ' + t.title + ' on. Sign in first.' })]);
      }
      return shell.card('google-access-' + t.service, t.title + ': ' + t.id, ui().accessPart({
        prefix: 'google-access-' + t.service + '-',
        tool: t.id.replace(/^tool:/, ''),
        access: access[t.id],
        done: function (kind, text, list) {
          say(kind, text + (list.length > 0 ? ' ' + list.join('. ') + '.' : ''));
          redraw('access');
        },
      }), { info: ui().accessPartHelp(access[t.id]) });
    }));
  }

  async function drawEdit(body, a, redraw) {
    const r = await MA.api('GET', '/api/settings/google');
    if (!r.ok) { MA.replace(body, el('p', { className: 'error', text: MA.errorText(r) })); return; }
    const clientId = el('input', { id: 'google-edit-client', type: 'text', autocomplete: 'off', spellcheck: false, value: a.clientId });
    const secret = el('input', { id: 'google-edit-secret', type: 'password', autocomplete: 'new-password', spellcheck: false, placeholder: a.hasClientSecret ? 'Type a new value to replace it' : 'only for a client that has one' });
    const clear = el('input', { id: 'google-edit-clear', type: 'checkbox' });
    const seconds = el('input', { id: 'google-edit-seconds', type: 'number', min: 30, max: 3600, value: String(a.checkSeconds) });
    const levels = levelChoices('google-edit-', r.data.services, a);
    const push = pushFields('google-edit-', a);
    const result = el('div');
    const save = async function (confirm) {
      const b = { clientId: clientId.value.trim(), clientSecret: secret.value, clearClientSecret: clear.checked, services: levels.read(), checkSeconds: seconds.value, push: push.read(), confirm: confirm };
      const x = await MA.api('POST', '/api/settings/google/' + a.name + '/edit', b);
      if (!x.ok && x.status === 409 && x.data && x.data.needsConfirm) {
        const yes = await ui().confirmDialog('Save the change?', MA.errorText(x), 'Save', true);
        if (yes) return save(true);
        return;
      }
      secret.value = '';
      if (!x.ok) { MA.replace(result, errorNode(x)); return; }
      say('ok', x.data.note + (x.data.changed.length > 0 ? ' Changed first: ' + x.data.changed.join(', ') + '.' : ''));
      redraw('edit');
    };
    const button = el('button', { type: 'button', text: 'Save the change', on: { click: function () { button.disabled = true; save(false).then(function () { button.disabled = false; }); } } });
    MA.replace(body, [shell.card('google-edit', 'Edit', [
      el('div', { className: 'field' }, [el('label', { htmlFor: clientId.id, text: 'Client id' }), clientId]),
      el('div', { className: 'field' }, [el('label', { htmlFor: secret.id, text: 'Client secret' + (a.hasClientSecret ? ' (one is in the Keychain)' : '') }), secret]),
      a.hasClientSecret ? el('p', { className: 'check-box' }, [el('label', { htmlFor: clear.id }, [clear, ' Delete the client secret from the Keychain'])]) : null,
      levels.nodes,
      el('div', { className: 'field' }, [el('label', { htmlFor: seconds.id, text: 'Seconds between two checks for new mail, calendar changes and Drive changes' }), seconds]),
      push.nodes,
      result,
      el('div', { className: 'actions' }, button),
    ], { info: 'A service that you turn on, or a level that needs a scope that Google has not granted yet, takes effect after you sign in again. A lower level removes at once the access of the missions to the operations that go.' }), folderEditor(a, redraw)]);
  }

  function drawPush(body, a, redraw) {
    const p = a.push;
    const result = el('div');
    const steps = (p.steps || []).map(function (s) { return el('li', { className: s.ok ? '' : 'error', text: (s.ok ? 'Done: ' : 'Failed: ') + s.text }); });
    const button = el('button', { type: 'button', text: p.byHand ? 'Start push' : 'Set up push', on: { click: async function () {
      button.disabled = true;
      MA.replace(result, el('p', { className: 'muted', attrs: { role: 'status' }, text: 'Asking Google. This takes a few seconds.' }));
      const x = await MA.api('POST', '/api/settings/google/' + a.name + '/push', {});
      button.disabled = false;
      if (!x.ok && !(x.data && x.data.steps)) { MA.replace(result, errorNode(x)); return; }
      say(x.data.ok ? 'ok' : 'bad', x.data.ok ? 'Real-time push is set up.' : 'The set-up stopped at a step. The agent goes on checking for new mail at its interval.');
      redraw('push');
    } } });
    MA.replace(body, shell.card('google-push', 'Real-time push', [
      el('div', { className: 'banner warn', attrs: { role: 'note' } }, el('span', { text: UNCONFIRMED })),
      el('ul', { className: 'facts' }, [
        el('li', null, ['Project ', el('code', { text: p.project }), ', topic ', el('code', { text: p.topic }), ', subscription ', el('code', { text: p.subscription })]),
        el('li', { text: p.setUpAt ? 'Set up ' + MA.time(p.setUpAt) + '.' : 'Not set up yet.' }),
        el('li', { text: p.watchedAt ? 'Gmail was last asked to publish ' + MA.time(p.watchedAt) + (p.watchExpiration ? ', until ' + MA.time(p.watchExpiration) : '') + '. The agent asks again once a day.' : 'Gmail was never asked to publish.' }),
      ]),
      p.error ? el('div', { className: 'banner bad', attrs: { role: 'alert' } }, [el('strong', { text: 'The last error of push, ' + MA.time(p.error.at) + '. ' }), el('span', { text: p.error.text })]) : null,
      steps.length > 0 ? el('div', null, [el('p', { text: 'The steps of the last set-up:' }), el('ul', null, steps)]) : null,
      result,
      el('div', { className: 'actions' }, button),
    ], { info: p.byHand ? 'With names that you made by hand, the button only asks Gmail to publish to your topic. Give gmail-api-push@system.gserviceaccount.com the role Pub/Sub Publisher on the topic first.' : 'The button creates the topic and the subscription in your project, lets Gmail publish to the topic, and asks Gmail to publish. A topic or a subscription that exists already is used.' }));
  }

  function drawDisconnect(body, a) {
    MA.replace(body, shell.card('google-disconnect', 'Disconnect', [
      el('p', { text: 'The agent asks Google to revoke its access, deletes the sign-in and the client secret from the Keychain, and deletes the file of the account. Sign in again instead if you only want a new sign-in: it keeps the settings and the access of the missions.' }),
      el('button', { type: 'button', className: 'danger', text: 'Disconnect the account', on: { click: function () {
        openDisconnect(a, function () { shell.go(LIST); });
      } } }),
    ]));
  }

  window.MAS.google = {
    /** Any message saved before navigating back to Integrations. */
    messageNode: messageNode,
    /** rest is ["new"], or the name and the part of one account. */
    page: function (node, rest, s) {
      shell = s;
      if (rest[0] === 'new') {
        if (shell.crumbs) shell.crumbs([{ text: 'Google', path: LIST }, { text: 'New' }]);
        drawNew(node);
      } else drawAccount(node, rest[0], rest[1] || 'overview');
    },
  };
})();
`;
