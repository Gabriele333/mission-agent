/**
 * The browser code of the X accounts in Library, Integrations of the Settings page (§A.7). It draws
 * the card "X accounts" with one row per account, the form of a new account, and the page of one
 * account with the tabs Overview (the use of the month and the estimated cost), Access, Edit and
 * Disconnect. The form and the page of an account each have one guide (MA.guide) at their title,
 * with the detailed steps. Every change is a POST to the harness. No model takes part. The user name of an
 * account and the texts of X are set with `textContent` through `MA.el`.
 * The text below is JavaScript, not TypeScript, and has no backtick.
 */
export const SETTINGS_X_JS = `'use strict';
(function () {
  const el = MA.el;
  let shell = null;
  let message = null;
  const LIST = '/settings/library/integrations';
  const BASE = LIST + '/x';
  const PRICE_NOTE = 'X sets these prices and can change them. The agent counts what it asks X for and multiplies by these prices: the result is an estimate. The developer console of X shows the real amount.';
  const INTERVAL_NOTE = 'Each check of a trigger asks X for the new posts since the last check. Each post that X returns costs a read, even when no mission is started for it. A shorter interval does not cost more by itself, but finds posts sooner.';
  const DEVELOPER = 'https://developer.x.com/';
  const UNTRIED = 'These steps follow the documentation of X. They have not been tried with a real X account by the author of this version.';
  // What each level allows, and what the other fields mean. The guides of the form and of an account show them.
  const LEVEL_HELP = 'Read only lets missions search and read posts, users, mentions, the home timeline and the bookmarks. Read and write also lets them post, reply, delete a post of this account, like, repost and bookmark.';
  const LONG_HELP = 'Tick "This account can post long texts" only for an account with X Premium. Without it, the agent refuses a post of more than 280 characters, as X counts them.';
  const LIMIT_HELP = 'When the estimated cost of the month reaches the spending limit, the agent makes no call that costs until the next month (UTC), and tells you once. 0 means no call that costs.';
  const OWNS_HELP = 'Leave "I own the developer app" ticked when the app belongs to this X account. X charges less for reading your own posts, mentions and bookmarks when the account owns the developer app. Clear this if the app belongs to someone else: the estimate then counts them at the normal price.';

  function ui() { return window.MAS.ui; }
  function pageOf(name) { return BASE + '/' + name; }
  function say(kind, text) { message = { kind: kind, text: text }; }
  function usd(n) { const t = Number(n).toFixed(3); return '$' + (t.charAt(t.length - 1) === '0' ? Number(n).toFixed(2) : t); }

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
    return ui().libraryDotInfo(Object.assign({ kind: 'x' }, a));
  }

  /** The note when the page is not open at 127.0.0.1, where X sends the browser back. */
  function hostNote(uri) {
    if (window.location.hostname === '127.0.0.1') return null;
    return el('div', { className: 'banner warn', attrs: { role: 'note' } }, el('span', { text: 'X sends the browser back to ' + (uri || 'http://127.0.0.1') + '. Open the Settings page at that address (with 127.0.0.1, not localhost) before you sign in, or the agent cannot finish the sign-in.' }));
  }

  // ------------------------------------------------------------ the guides

  /** The return address as code, with the port and the slash at the end. */
  function addressCode(uri) {
    return ui().guideParts.code(uri || 'http://127.0.0.1:<port>/');
  }

  /** The default prices of X, as a list. */
  function priceList(info) {
    const G = ui().guideParts;
    if (!info || !info.usageKinds) return null;
    return G.list(info.usageKinds.map(function (k) { return 'For ' + k.title.charAt(0).toLowerCase() + k.title.slice(1) + ', each one costs ' + usd(info.defaultPrices[k.id]) + '.'; }));
  }

  /** The guide of the form of a new account: every step, from the developer app at X to the sign-in. */
  function newGuide(info) {
    const G = ui().guideParts;
    return MA.guide({
      id: 'x-new',
      title: 'How to connect an X account',
      sections: function () {
        return [
          { id: 'get', title: 'What you get', body: [
            G.p('An X account gives your missions a tool for posts and two triggers: one for new mentions, and one for new posts that match a search.'),
            G.p('Only posts are built: no direct messages, no images or videos, no quote posts and no follows.'),
            G.p('A new account gives no mission any access. Each operation is Off for every mission until you set it in the Access tab of that mission.'),
          ] },
          { id: 'cost', title: 'What it costs', body: [
            G.p('The agent uses a developer app of your own at X. X bills that app for each call. The spending limit of this form protects you: the agent makes no call that costs once its estimate of the month reaches the limit.'),
          ] },
          { id: 'app', title: 'Create the developer app', body: [
            G.p(UNTRIED),
            G.p([G.out(DEVELOPER, 'Open the developer console of X')]),
            G.steps([
              'Sign in to the developer console of X with the X account that you want to connect. Buy credits if your plan needs them.',
              'Open the app, or create one. Open its "User authentication settings" and press "Set up". The agent signs in with OAuth 2.0, so the app needs OAuth 2.0 turned on.',
              'Choose the app permissions: "Read" for the level Read only, or "Read and write" for the level Read and write.',
              'Choose the type of app. "Web App, Automated App or Bot" gives a client id and a client secret. "Native App" gives a client id and no secret.',
              ['In "Callback URI / Redirect URL", enter this return address exactly, with the slash at the end: ', addressCode(info.redirectUri)],
              'Fill "Website URL" with any address of yours. X needs one.',
              'Save. On the page "Keys and tokens" of the app, copy the "OAuth 2.0 Client ID", and the "Client Secret" when there is one. Do not use the API key and secret: they are for another kind of sign-in.',
            ]),
            G.p(['The return address holds the port of these pages. You can change the port in ', G.link('/settings/admin/computer', 'Admin, Computer'), '. If you do, add the new return address to the app at X. If another program holds the port at a start, the agent uses another port for that start only, and this form shows the address of that moment.']),
          ] },
          { id: 'form', title: 'Fill in this form', body: [
            G.steps([
              ['Give the account a name. Use lowercase letters, digits and underscores, starting with a letter, at most ' + info.maxNameChars + ' characters, such as ', G.code('news'), '. Its tool gets the id tool:x_posts_ followed by this name.'],
              'Paste the "OAuth 2.0 Client ID" from the page "Keys and tokens" of the app. Not the API key.',
              'Paste the client secret when the app has one. An app of the type "Web App, Automated App or Bot" has one. A "Native App" has none: leave the field empty. The secret goes to the macOS Keychain. No file holds it, and the page never shows it.',
              'Choose the level. ' + LEVEL_HELP,
              LONG_HELP,
              'Set the spending limit in dollars a month. The default is 5.00. ' + LIMIT_HELP,
              'Set the minutes between two checks of the triggers, from ' + info.checkMinutes.min + ' to ' + info.checkMinutes.max + '. The default is 15. ' + INTERVAL_NOTE,
              OWNS_HELP,
              ['Check the prices. ' + PRICE_NOTE + ' The default prices are the prices of X on ' + info.pricesDate + '.', priceList(info)],
            ]),
          ] },
          { id: 'sign-in', title: 'Sign in', body: [
            G.steps([
              'Press "Save the account". The page of the account opens.',
              'Press "Sign in". The browser opens the sign-in page of X.',
              'Allow the access.',
              'X sends the browser back to the agent, and the page of the account opens with your user name.',
            ]),
          ] },
          { id: 'problems', title: 'If something goes wrong', body: [
            G.p('If the sign-in fails at its last step, check two things:'),
            G.list([
              'The client secret. A Web App or a bot needs it. A Native App has none.',
              ['The return address in the app at X. It must be exactly ', addressCode(info.redirectUri), ', with the slash at the end.'],
            ]),
          ] },
        ];
      },
    });
  }

  /** The guide of the page of one account. It has one section for each tab. */
  function accountGuide(name, a, info, redirectUri, at) {
    const G = ui().guideParts;
    return MA.guide({
      id: 'x-account:' + name,
      label: 'How to use the X account ' + name,
      title: 'Using an X account',
      at: at,
      sections: function () {
        return [
          { id: 'cost', title: 'The spending limit and the prices', body: [
            G.p('X bills your developer app for each call. The agent counts what it asks X for, for each mission and each month (UTC), and multiplies by the prices in the Edit tab. ' + PRICE_NOTE),
            info ? G.p('The default prices are the prices of X on ' + info.pricesDate + ':') : null,
            priceList(info),
            G.p('X counts a post or a user that is read twice on the same UTC day once. The agent does the same while it runs, so after a restart its estimate can be higher than the bill.'),
            G.p(LIMIT_HELP + ' A new limit or new prices apply at once.'),
            G.p('The developer console of X has a spending limit of its own, which X enforces. Set it too.'),
          ] },
          { id: 'tool', title: 'Operations and triggers', body: [
            G.p('Each operation of the tool is Off for every mission until you set it in the Access tab of a mission.'),
            G.p('Posts are written by other people: the tool marks their text as data from X. A post, a reply, a like or a repost is public at once, so these operations should stay on Ask. The approval request shows the whole text and the estimated cost.'),
            G.p(['A mission subscribes with ', G.code('trigger:x.mention'), ' (parameters account: ' + name + ', and optionally from and text_contains) or ', G.code('trigger:x.post'), ' (parameters account: ' + name + ' and query, and optionally text_contains). It also needs the operation get_post set to Ask or Allowed.']),
          ] },
          { id: 'access', title: 'Missions with access', body: [
            G.p('The Access tab lists the missions that hold any access to this account. Revoke removes every operation and subscription of this account from a mission at once. Revoke all does it for every mission.'),
            G.p('To give a mission access, choose it and open its Access tab. Access is set there.'),
          ] },
          { id: 'edit', title: 'Level and settings', body: [
            G.p(LEVEL_HELP),
            G.p('A higher level needs scopes that X has not granted yet. It takes effect after you sign in again: save in the Edit tab, then press "Sign in again". A lower level removes at once the access of the missions to the operations that go. The page asks first.'),
            G.p(LONG_HELP),
            G.p('Set the minutes between two checks of the triggers' + (info ? ', from ' + info.checkMinutes.min + ' to ' + info.checkMinutes.max : '') + '. ' + INTERVAL_NOTE),
            G.p(OWNS_HELP),
          ] },
          { id: 'address', title: 'The return address', body: [
            G.p(['The app at X must list this return address exactly, with the slash at the end, in "Callback URI / Redirect URL": ', addressCode(redirectUri)]),
            G.p(['It holds the port of these pages. If you change the port in ', G.link('/settings/admin/computer', 'Admin, Computer'), ', add the new return address to the app at X.']),
            G.p([G.out(DEVELOPER, 'Open the developer console of X')]),
          ] },
          { id: 'disconnect', title: 'Sign in again, or disconnect', body: [
            G.p('When the page says that the sign-in ended, press "Sign in again". The settings and the access of the missions stay. Until then, the tool refuses every call, and the triggers do not check.'),
            G.p('If the sign-in fails at its last step, check the client secret (a Web App or a bot needs it, a Native App has none) and the return address in the app at X.'),
            G.p('Disconnect asks you to type the name of the account. The agent asks X to revoke its access, deletes the sign-in and the client secret from the Keychain, and deletes the file of the account. A mission that uses the account blocks the disconnect, unless you also remove the account from it. The counts of this month stay in the Cost center.'),
            G.p('If X does not confirm the revoke, remove the access of the app in the settings of your X account, under connected apps.'),
          ] },
        ];
      },
    });
  }

  async function signIn(name, result) {
    if (result) MA.replace(result, el('p', { className: 'muted', attrs: { role: 'status' }, text: 'Opening the sign-in page of X.' }));
    const r = await MA.api('POST', '/api/settings/x/' + name + '/sign-in', {});
    if (!r.ok) {
      if (result) MA.replace(result, errorNode(r));
      else say('bad', MA.errorText(r));
      return;
    }
    // The same tab goes to X, and comes back to the page of the account.
    window.location.href = r.data.url;
  }

  function openDisconnect(a, gone) {
    const u = ui();
    const used = []
      .concat((a.listedBy || []).map(function (m) { return m.name; }))
      .concat((a.subscribers || []).map(function (m) { return m.name; }))
      .filter(function (n, i, all) { return all.indexOf(n) === i; });
    const also = el('input', { id: 'dialog-x-also', type: 'checkbox' });
    u.typedNameDialog({
      title: 'Disconnect ' + a.name,
      body: [
        el('p', { text: 'The agent asks X to revoke its access, deletes the sign-in and the client secret from the Keychain, and deletes the file of the account. If X does not confirm the revoke, the rest still happens, and the page tells you to remove the access in the settings of your X account. The counts of this month stay in the Cost center.' }),
        used.length > 0
          ? el('div', null, [
            el('p', { text: 'These missions use the account: ' + used.join(', ') + '. The disconnect is refused while they use it.' }),
            el('p', { className: 'check-box' }, [el('label', { htmlFor: 'dialog-x-also' }, [also, ' Also remove its tool, the gates of its operations and the subscriptions to its triggers from these missions'])]),
          ])
          : null,
      ],
      name: a.name,
      label: 'Type the name of the account, ' + a.name + ', to disconnect it',
      confirmText: 'Disconnect the account',
      run: async function (typed) {
        const r = await MA.api('POST', '/api/settings/x/' + a.name + '/disconnect', { name: typed, alsoFromMissions: !!also.checked });
        if (!r.ok) return MA.errorText(r);
        const text = 'The account ' + a.name + ' is disconnected.' + (r.data.unlisted.length > 0 ? ' It was removed from ' + r.data.unlisted.join(', ') + ' first.' : '') +
          (r.data.revokeError ? ' X did not confirm the revoke: ' + r.data.revokeError + ' Remove the access of the app in the settings of your X account, under connected apps.' : ' X revoked its access.');
        say(r.data.revokeError ? 'warn' : 'ok', text);
        gone(text);
        return null;
      },
    });
  }

  // ------------------------------------------------------------ the fields of an account

  /** The fields that the form of a new account and the Edit tab share. */
  function fields(prefix, info, a) {
    const levels = info.levels;
    const level = el('select', { id: prefix + 'level' }, levels.map(function (l) {
      return el('option', { value: l.id, text: l.title + (l.scopes.length > 0 ? ' (' + l.scopes.join(' ') + ')' : ''), selected: a ? l.id === a.level : l.id === 'read' });
    }));
    const limit = el('input', { id: prefix + 'limit', type: 'number', min: 0, step: '0.01', value: String(a ? a.spending.monthlyLimitUsd : 5) });
    const minutes = el('input', { id: prefix + 'minutes', type: 'number', min: info.checkMinutes.min, max: info.checkMinutes.max, value: String(a ? a.checkMinutes : 15) });
    const longPosts = el('input', { id: prefix + 'long', type: 'checkbox', checked: a ? !!a.longPosts : false });
    const ownsApp = el('input', { id: prefix + 'owns', type: 'checkbox', checked: a ? !!a.ownsApp : true });
    const prices = a ? a.spending.prices : info.defaultPrices;
    const priceInputs = {};
    const priceRows = info.usageKinds.map(function (k) {
      const input = el('input', { id: prefix + 'price-' + k.id, type: 'number', min: 0, step: '0.001', value: String(prices[k.id]), attrs: { 'aria-label': 'Price in dollars: ' + k.title } });
      priceInputs[k.id] = input;
      return el('tr', null, [ui().td(el('label', { htmlFor: input.id, text: k.title })), ui().td(input), ui().td(usd(info.defaultPrices[k.id]))]);
    });
    const dateText = a ? (a.spending.pricesDate === info.pricesDate ? 'The prices of X on ' + info.pricesDate + '.' : 'Changed on ' + a.spending.pricesDate + '. The default prices are those of X on ' + info.pricesDate + '.') : 'The prices of X on ' + info.pricesDate + '.';
    const reset = el('button', { type: 'button', className: 'secondary', text: 'Use the default prices', on: { click: function () {
      Object.keys(priceInputs).forEach(function (k) { priceInputs[k].value = String(info.defaultPrices[k]); });
    } } });
    const nodes = [
      el('div', { className: 'field' }, [el('label', { htmlFor: level.id, text: 'Level' }), level]),
      el('p', { className: 'check-box' }, [el('label', { htmlFor: longPosts.id }, [longPosts, ' This account can post long texts (X Premium)'])]),
      el('div', { className: 'field' }, [el('label', { htmlFor: limit.id, text: 'Spending limit, in dollars a month' }), limit]),
      el('div', { className: 'field' }, [el('label', { htmlFor: minutes.id, text: 'Minutes between two checks of the triggers' }), minutes]),
      el('p', { className: 'check-box' }, [el('label', { htmlFor: ownsApp.id }, [ownsApp, ' I own the developer app'])]),
      el('h3', { text: 'Prices' }),
      el('p', { className: 'help', text: dateText }),
      ui().listTable([{ text: 'What' }, { text: 'Price in dollars' }, { text: 'Default' }], priceRows),
      el('div', { className: 'actions' }, reset),
    ];
    return {
      nodes: nodes,
      read: function () {
        const p = {};
        Object.keys(priceInputs).forEach(function (k) { p[k] = Number(priceInputs[k].value); });
        return { level: level.value, monthlyLimitUsd: Number(limit.value), checkMinutes: Number(minutes.value), longPosts: longPosts.checked, ownsApp: ownsApp.checked, prices: p };
      },
    };
  }

  async function drawNew(node) {
    MA.replace(node, el('p', { className: 'muted', text: 'Loading.' }));
    const r = await MA.api('GET', '/api/settings/x');
    const back = el('p', null, shell.link(LIST, 'Back to Integrations', 'quiet-link'));
    if (!r.ok) { MA.replace(node, [back, el('p', { className: 'error', text: MA.errorText(r) })]); return; }
    const name = el('input', { id: 'x-name', type: 'text', autocomplete: 'off', spellcheck: false, placeholder: 'news', attrs: { 'aria-describedby': 'x-name-help' } });
    const clientId = el('input', { id: 'x-client', type: 'text', autocomplete: 'off', spellcheck: false, attrs: { 'aria-describedby': 'x-client-help' } });
    const secret = el('input', { id: 'x-secret', type: 'password', autocomplete: 'new-password', spellcheck: false, placeholder: 'only for a Web App or a bot' });
    const f = fields('x-', r.data, null);
    const result = el('div');
    const button = el('button', { type: 'button', text: 'Save the account', on: { click: async function () {
      button.disabled = true;
      const body = Object.assign({ name: name.value.trim(), clientId: clientId.value.trim(), clientSecret: secret.value }, f.read());
      secret.value = '';
      const x = await MA.api('POST', '/api/settings/x/new', body);
      button.disabled = false;
      if (!x.ok) { MA.replace(result, errorNode(x)); return; }
      say('ok', 'The account ' + x.data.name + ' is saved. Sign in now to give the agent access.');
      shell.go(pageOf(x.data.name));
    } } });
    MA.replace(node, [back, shell.card('x-new', 'Connect an X account', [
      hostNote(r.data.redirectUri),
      el('p', { className: 'small' }, ['The return address of this agent: ', el('code', { text: r.data.redirectUri || '(not known yet)' })]),
      el('div', { className: 'field' }, [
        el('label', { htmlFor: name.id, text: 'A name for the account' }),
        name,
        el('p', { className: 'help', id: 'x-name-help', text: 'Lowercase letters, digits and underscores, starting with a letter.' }),
      ]),
      el('div', { className: 'field' }, [
        el('label', { htmlFor: clientId.id, text: 'Client id' }),
        clientId,
        el('p', { className: 'help', id: 'x-client-help', text: 'The OAuth 2.0 Client ID of the app, not the API key.' }),
      ]),
      el('div', { className: 'field' }, [el('label', { htmlFor: secret.id, text: 'Client secret (optional)' }), secret]),
      f.nodes,
      result,
      el('div', { className: 'actions' }, button),
    ], { guide: newGuide(r.data) })]);
  }

  // ------------------------------------------------------------ one account

  const TABS = [['overview', 'Overview'], ['access', 'Access'], ['edit', 'Edit'], ['disconnect', 'Disconnect']];
  // The section of the guide that each tab opens at.
  const TAB_SECTIONS = { overview: 'cost', access: 'access', edit: 'edit', disconnect: 'disconnect' };

  function drawBroken(node, back, b) {
    if (shell.crumbs) shell.crumbs([{ text: 'X', path: LIST }, { text: b.name }]);
    MA.replace(node, [back, el('section', { className: 'card', id: 'x-account' }, [
      ui().itemHead({
        iconKind: 'x',
        iconId: 'x:' + b.name,
        title: b.name,
        dot: accountDotInfo(b),
        guide: accountGuide(b.name, null, null, null, 'disconnect'),
      }),
      el('p', { text: 'The file library/integrations/x/' + b.name + '.json cannot be used:' }),
      el('div', { className: 'banner bad', attrs: { role: 'alert' } }, el('span', { text: b.stateText })),
      el('button', { type: 'button', className: 'danger', text: 'Disconnect the account', on: { click: function () {
        openDisconnect(b, function () { shell.go(LIST); });
      } } }),
    ])]);
  }

  async function drawAccount(node, name, tab) {
    MA.replace(node, el('p', { className: 'muted', text: 'Loading.' }));
    const both = await Promise.all([MA.api('GET', '/api/settings/x/' + encodeURIComponent(name)), MA.api('GET', '/api/settings/x')]);
    const r = both[0];
    // The default prices and the ranges, for the guide. The page works without them.
    const info = both[1].ok ? both[1].data : null;
    const back = el('p', null, shell.link(LIST, 'Back to Integrations', 'quiet-link'));
    if (!r.ok) { MA.replace(node, [back, el('p', { className: 'error', text: MA.errorText(r) })]); return; }
    if (r.data.broken) {
      drawBroken(node, back, r.data.broken);
      return;
    }
    const d = r.data;
    const a = d.account;
    const current = TABS.some(function (x) { return x[0] === tab; }) ? tab : 'overview';
    const tabEntry = TABS.find(function (x) { return x[0] === current; });
    if (shell.crumbs) {
      const trail = [{ text: 'X', path: LIST }, { text: a.name, path: pageOf(a.name) }];
      if (shell.route().rest.length > 2 && tabEntry) trail.push({ text: tabEntry[1] });
      shell.crumbs(trail);
    }
    const redraw = function (next) { drawAccount(node, name, next || current); };
    const st = stateOf(a.state);
    const result = el('div');
    const signButton = el('button', { type: 'button', text: a.signedInAt ? 'Sign in again' : 'Sign in', on: { click: function () { signButton.disabled = true; signIn(a.name, result).then(function () { signButton.disabled = false; }); } } });
    const last = a.lastSignIn;
    const facts = [
      el('li', null, ['The user name ', a.username ? el('strong', { text: '@' + a.username }) : el('span', { className: 'muted', text: 'not known before the first sign-in' })]),
      el('li', null, ['The tool ', el('code', { text: a.tool.id }), a.tool.inCatalog ? '' : (a.level === 'off' ? ' (the level is Off)' : ' (not available until the first sign-in)')]),
      el('li', { text: 'Level: ' + a.levelTitle + '.' }),
      el('li', { text: a.signedInAt ? 'Signed in ' + MA.time(a.signedInAt) + '.' : 'Never signed in.' }),
      el('li', { text: 'Spending limit: ' + usd(a.spending.monthlyLimitUsd) + ' a month. This month so far: about ' + usd(a.usage.estimateUsd) + '.' }),
      el('li', { text: 'Checks for new mentions and posts every ' + a.checkMinutes + ' minutes, while a mission subscribes.' }),
      el('li', null, ['The return address of the sign-in: ', el('code', { text: d.redirectUri || '(not known yet)' })]),
    ];
    const head = [
      back,
      messageNode(),
      last ? el('div', { className: 'banner ' + (last.ok ? 'ok' : 'bad'), attrs: { role: last.ok ? 'status' : 'alert' } }, el('span', { text: 'Sign-in, ' + MA.time(last.at) + ': ' + last.text })) : null,
      a.usage.reached ? el('div', { className: 'banner bad', attrs: { role: 'alert' } }, el('span', { text: 'The spending limit of this month is reached. The agent makes no call to X that costs until the next month (UTC), or until you raise the limit in Edit.' })) : null,
      hostNote(d.redirectUri),
      el('section', { className: 'card', id: 'x-account' }, [
        ui().itemHead({
          iconKind: 'x',
          iconId: 'x:' + a.name,
          title: a.name,
          dot: accountDotInfo(a),
          statusWord: a.state === 'ready' ? st[0] : '',
          guide: accountGuide(a.name, a, info, d.redirectUri, TAB_SECTIONS[current]),
        }),
        a.state !== 'ready' || a.missingScopes.length > 0 ? el('p', { className: a.state === 'ready' ? 'help' : 'error', text: a.stateText }) : null,
        el('ul', { className: 'facts' }, facts),
        a.tool.blocked ? el('p', { className: 'help', text: 'Runs cannot use the tool ' + a.tool.id + ' now: ' + a.tool.blocked }) : null,
        result,
        el('div', { className: 'actions' }, signButton),
      ]),
      el('nav', { className: 'tabs', attrs: { 'aria-label': 'Parts of the account' } }, TABS.map(function (x) {
        return shell.link(pageOf(a.name) + '/' + x[0], x[1], 'tab' + (x[0] === current ? ' current' : ''));
      })),
    ];
    const body = el('div');
    MA.replace(node, head.concat([body]));
    if (current === 'overview') drawOverview(body, a, d.usageKinds);
    if (current === 'access') drawAccess(body, a, d.access, redraw);
    if (current === 'edit') drawEdit(body, a, redraw);
    if (current === 'disconnect') drawDisconnect(body, a);
  }

  function usageCard(a, kinds) {
    const u = a.usage;
    const kindRows = kinds.map(function (k) {
      return el('tr', null, [ui().td(k.title), ui().td(String(u.total[k.id] || 0)), ui().td(usd(a.spending.prices[k.id])), ui().td(usd((u.total[k.id] || 0) * a.spending.prices[k.id]))]);
    });
    const userRows = u.byUser.map(function (m) {
      const parts = kinds.filter(function (k) { return (m.counts[k.id] || 0) > 0; }).map(function (k) { return k.title + ' ' + m.counts[k.id]; });
      return el('tr', null, [ui().td(m.name), ui().td(parts.join(', ') || '-'), ui().td(usd(m.usd))]);
    });
    return shell.card('x-usage', 'Use in ' + u.month + ' (UTC)', [
      el('p', { className: 'summary-line', text: 'Estimated cost: ' + usd(u.estimateUsd) + ' of a limit of ' + usd(u.limitUsd) + '. Left: ' + usd(u.remainingUsd) + '.' }),
      ui().listTable([{ text: 'What' }, { text: 'Count' }, { text: 'Price' }, { text: 'Estimate' }], kindRows),
      el('h3', { text: 'By mission' }),
      userRows.length === 0 ? el('p', { className: 'muted', text: 'Nothing this month.' }) : ui().listTable([{ text: 'Who' }, { text: 'Counts' }, { text: 'Estimate' }], userRows),
      u.noticeAt ? el('p', { className: 'help', text: 'You were told that the limit was reached ' + MA.time(u.noticeAt) + '.' }) : null,
    ]);
  }

  function drawOverview(body, a, kinds) {
    const rows = a.tool.operations.map(function (o) {
      return el('tr', null, [ui().td(el('code', { text: o.action })), ui().td(o.effect === 'read' ? 'reads' : 'changes something')]);
    });
    MA.replace(body, [
      usageCard(a, kinds),
      shell.card('x-overview-tool', 'X posts', a.level === 'off' ? [el('p', { className: 'muted', text: 'The level is Off for this account. Choose a level in Edit, then sign in again.' })] : [
        ui().listTable([{ text: 'Action' }, { text: 'Effect' }], rows),
        el('p', null, ['Missions that subscribe to its triggers: ', a.subscribers.length > 0 ? a.subscribers.map(function (m) { return m.name + ' (' + m.triggers.join(', ') + ')'; }).join('; ') : el('span', { className: 'muted', text: 'none' })]),
      ]),
    ]);
  }

  function drawAccess(body, a) {
    MA.replace(body, ui().holdersPart({
      kind: 'x',
      name: a.name,
      prefix: 'x-access-',
      plain: true,
    }));
  }

  async function drawEdit(body, a, redraw) {
    const r = await MA.api('GET', '/api/settings/x');
    if (!r.ok) { MA.replace(body, el('p', { className: 'error', text: MA.errorText(r) })); return; }
    const clientId = el('input', { id: 'x-edit-client', type: 'text', autocomplete: 'off', spellcheck: false, value: a.clientId });
    const secret = el('input', { id: 'x-edit-secret', type: 'password', autocomplete: 'new-password', spellcheck: false, placeholder: a.hasClientSecret ? 'Type a new value to replace it' : 'only for a Web App or a bot' });
    const clear = el('input', { id: 'x-edit-clear', type: 'checkbox' });
    const f = fields('x-edit-', r.data, a);
    const result = el('div');
    const save = async function (confirm) {
      const b = Object.assign({ clientId: clientId.value.trim(), clientSecret: secret.value, clearClientSecret: clear.checked, confirm: confirm }, f.read());
      const x = await MA.api('POST', '/api/settings/x/' + a.name + '/edit', b);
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
    MA.replace(body, shell.card('x-edit', 'Edit', [
      el('div', { className: 'field' }, [el('label', { htmlFor: clientId.id, text: 'Client id' }), clientId]),
      el('div', { className: 'field' }, [el('label', { htmlFor: secret.id, text: 'Client secret' + (a.hasClientSecret ? ' (one is in the Keychain)' : '') }), secret]),
      a.hasClientSecret ? el('p', { className: 'check-box' }, [el('label', { htmlFor: clear.id }, [clear, ' Delete the client secret from the Keychain'])]) : null,
      f.nodes,
      result,
      el('div', { className: 'actions' }, button),
    ]));
  }

  function drawDisconnect(body, a) {
    MA.replace(body, shell.card('x-disconnect', 'Disconnect', [
      el('p', { text: 'The agent asks X to revoke its access, deletes the sign-in and the client secret from the Keychain, and deletes the file of the account. Sign in again instead if you only want a new sign-in: it keeps the settings and the access of the missions.' }),
      el('button', { type: 'button', className: 'danger', text: 'Disconnect the account', on: { click: function () {
        openDisconnect(a, function () { shell.go(LIST); });
      } } }),
    ]));
  }

  window.MAS.x = {
    /** Any message saved before navigating back to Integrations. */
    messageNode: messageNode,
    /** rest is ["new"], or the name and the part of one account. */
    page: function (node, rest, s) {
      shell = s;
      if (rest[0] === 'new') {
        if (shell.crumbs) shell.crumbs([{ text: 'X', path: LIST }, { text: 'New' }]);
        drawNew(node);
      } else drawAccount(node, rest[0], rest[1] || 'overview');
    },
  };
})();
`;
