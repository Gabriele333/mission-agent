/**
 * The browser code of the X accounts in Library, Integrations of the Settings page (§A.7). It draws
 * the card "X accounts" with one row per account, the form of a new account, and the page of one
 * account with the tabs Overview (the use of the month and the estimated cost), Access, Edit and
 * Disconnect. Every change is a POST to the harness. No model takes part. The user name of an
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

  function accountDot(a) {
    const u = ui();
    if (a.state === 'ready') return u.statusDot('ok', 'Signed in and working.');
    if (a.state === 'not_signed_in') return u.statusDot('warn', 'Not signed in yet.');
    return u.statusDot('bad', a.stateText || 'With a problem.');
  }

  function spendText(a) {
    if (!a.usage) return '-';
    return usd(a.usage.estimateUsd) + ' of ' + usd(a.usage.limitUsd) + (a.usage.reached ? ' (limit reached)' : '');
  }

  /** The note when the page is not open at 127.0.0.1, where X sends the browser back. */
  function hostNote(uri) {
    if (window.location.hostname === '127.0.0.1') return null;
    return el('div', { className: 'banner warn', attrs: { role: 'note' } }, el('span', { text: 'X sends the browser back to ' + (uri || 'http://127.0.0.1') + '. Open the Settings page at that address (with 127.0.0.1, not localhost) before you sign in, or the agent cannot finish the sign-in.' }));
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

  function accountMenu(a, after) {
    const u = ui();
    const items = [{ text: 'Open', run: function () { shell.go(pageOf(a.name)); } }];
    if (!a.broken) items.push({ text: a.signedInAt ? 'Sign in again' : 'Sign in', run: function () { signIn(a.name, null).then(after); } });
    items.push({ text: 'Disconnect', danger: true, run: function () { openDisconnect(a, after); } });
    return u.rowMenu(a.name, items);
  }

  // ------------------------------------------------------------ the card of the Integrations page

  async function drawCard(node) {
    const u = ui();
    const plus = function () { return u.newButton('X account', BASE + '/new'); };
    MA.replace(node, shell.card('part-x', 'X accounts', [el('p', { className: 'muted', text: 'Loading.' })], { action: plus() }));
    const r = await MA.api('GET', '/api/settings/x');
    if (!r.ok) {
      MA.replace(node, shell.card('part-x', 'X accounts', [el('p', { className: 'error', text: MA.errorText(r) })], { action: plus() }));
      return;
    }
    const list = r.data.accounts;
    const redraw = function () { drawCard(node); };
    const unknown = /[?&]x=unknown/.test(window.location.search) ? el('div', { className: 'banner bad', attrs: { role: 'alert' } }, el('span', { text: 'X sent back a sign-in that this agent does not know: it was used already, it was replaced by a newer one, or it was started on another agent. Start the sign-in again on the page of the account.' })) : null;
    const rows = list.map(function (a) {
      return el('tr', null, [
        u.nameCell(accountDot(a), shell.link(pageOf(a.name), a.name, 'strong-link')),
        u.td(a.username ? '@' + a.username : (a.broken ? 'broken file' : 'not signed in')),
        u.td(a.levelTitle || '-'),
        u.td(spendText(a)),
        u.td(a.missions && a.missions.length > 0 ? a.missions.map(function (m) { return m.name; }).join(', ') : el('span', { className: 'muted', text: 'none' })),
        u.menuCell(accountMenu(a, redraw)),
      ]);
    });
    const bad = list.filter(function (a) { return a.state === 'ended' || a.state === 'error' || a.state === 'broken'; }).length;
    const ready = list.filter(function (a) { return a.state === 'ready'; }).length;
    const waiting = list.length - ready - bad;
    const label = bad > 0 ? bad + ' with a problem' : waiting > 0 ? ready + ' connected, ' + waiting + ' not signed in' : ready + ' connected';
    MA.replace(node, shell.card('part-x', 'X accounts', [
      unknown,
      messageNode(),
      el('p', { className: 'help', text: 'An X account gives missions a tool for posts (search, read, post, reply, like, repost, bookmark) and the triggers for new mentions and for new posts that match a search. You sign in with your own developer app of X, so X bills that app. Each account has a monthly spending limit. Nothing is on until you set the access of a mission on the page of the account.' }),
      list.length === 0 ? el('p', { className: 'muted', text: 'No X account is connected.' })
        : u.listTable([{ text: 'Account' }, { text: 'User name' }, { text: 'Level' }, { text: 'This month (estimate)' }, { text: 'Missions' }, { menu: true }], rows),
    ], { kind: list.length === 0 ? '' : bad > 0 ? 'bad' : waiting > 0 ? 'warn' : 'ok', text: list.length === 0 ? '' : label, action: plus() }));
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
      el('div', { className: 'field' }, [el('label', { htmlFor: level.id, text: 'Level' }), level,
        el('p', { className: 'help', text: 'Read only lets missions search and read posts, users, mentions, the home timeline and the bookmarks. Read and write also lets them post, reply, delete a post of this account, like, repost and bookmark. Each operation is Off for every mission until you set its access.' })]),
      el('p', { className: 'check-box' }, [el('label', { htmlFor: longPosts.id }, [longPosts, ' This account can post long texts (X Premium)'])]),
      el('p', { className: 'help', text: 'Without it, the agent refuses a post of more than 280 characters, as X counts them.' }),
      el('div', { className: 'field' }, [el('label', { htmlFor: limit.id, text: 'Spending limit, in dollars a month' }), limit,
        el('p', { className: 'help', text: 'When the estimated cost of the month reaches this limit, the agent makes no call that costs until the next month (UTC), and tells you once. 0 means no call that costs.' })]),
      el('div', { className: 'field' }, [el('label', { htmlFor: minutes.id, text: 'Minutes between two checks of the triggers' }), minutes,
        el('p', { className: 'help', text: 'From ' + info.checkMinutes.min + ' to ' + info.checkMinutes.max + '. ' + INTERVAL_NOTE })]),
      el('p', { className: 'check-box' }, [el('label', { htmlFor: ownsApp.id }, [ownsApp, ' I own the developer app'])]),
      el('p', { className: 'help', text: 'X charges less for reading your own posts, mentions and bookmarks when the account owns the developer app. Clear this if the app belongs to someone else: the estimate then counts them at the normal price.' }),
      el('h3', { text: 'Prices' }),
      el('p', { className: 'help', text: PRICE_NOTE + ' ' + dateText }),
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
    const name = el('input', { id: 'x-name', type: 'text', autocomplete: 'off', spellcheck: false, placeholder: 'news' });
    const clientId = el('input', { id: 'x-client', type: 'text', autocomplete: 'off', spellcheck: false });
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
      el('p', { className: 'help', text: 'You need a developer app of X, with OAuth 2.0 turned on. The steps are in docs/configure.md, "Connect an X account". X bills your app for each call, so set a spending limit below.' }),
      el('p', { className: 'help' }, ['The return address of this agent: ', el('code', { text: r.data.redirectUri || '(not known yet)' }), '. Put exactly this address in the "Callback URI / Redirect URL" of the app. The agent keeps its port across restarts, unless another program takes that port: the address then changes, and you add the new one.']),
      el('div', { className: 'field' }, [el('label', { htmlFor: name.id, text: 'A name for the account' }), name,
        el('p', { className: 'help', text: 'Lowercase letters, digits and underscores, starting with a letter, at most ' + r.data.maxNameChars + ' characters. Its tool gets the id tool:x_posts_ followed by this name.' })]),
      el('div', { className: 'field' }, [el('label', { htmlFor: clientId.id, text: 'Client id' }), clientId,
        el('p', { className: 'help', text: 'The OAuth 2.0 Client ID from the "Keys and tokens" page of the app. Not the API key.' })]),
      el('div', { className: 'field' }, [el('label', { htmlFor: secret.id, text: 'Client secret (optional)' }), secret,
        el('p', { className: 'help', text: 'An app of the type "Web App, Automated App or Bot" has one. An app of the type "Native App" has none: leave this empty. It goes to the macOS Keychain. No file holds it, and the page never shows it.' })]),
      f.nodes,
      result,
      el('div', { className: 'actions' }, button),
    ])]);
  }

  // ------------------------------------------------------------ one account

  const TABS = [['overview', 'Overview'], ['access', 'Access'], ['edit', 'Edit'], ['disconnect', 'Disconnect']];

  async function drawAccount(node, name, tab) {
    MA.replace(node, el('p', { className: 'muted', text: 'Loading.' }));
    const r = await MA.api('GET', '/api/settings/x/' + encodeURIComponent(name));
    const back = el('p', null, shell.link(LIST, 'Back to Integrations', 'quiet-link'));
    if (!r.ok) { MA.replace(node, [back, el('p', { className: 'error', text: MA.errorText(r) })]); return; }
    const d = r.data;
    const a = d.account;
    const current = TABS.some(function (x) { return x[0] === tab; }) ? tab : 'overview';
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
      shell.card('x-account', a.name, [
        el('p', { className: 'summary-line' }, [accountDot(a), el('span', { className: 'status-word', text: st[0] + '.' })]),
        a.state !== 'ready' || a.missingScopes.length > 0 ? el('p', { className: a.state === 'ready' ? 'help' : 'error', text: a.stateText }) : null,
        el('ul', { className: 'facts' }, facts),
        a.tool.blocked ? el('p', { className: 'help', text: 'Runs cannot use the tool ' + a.tool.id + ' now: ' + a.tool.blocked }) : null,
        result,
        el('div', { className: 'actions' }, signButton),
      ], { kind: st[1], text: st[0] }),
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
      el('p', { className: 'help', text: PRICE_NOTE + ' X counts a post or a user that is read twice on the same UTC day once; the agent does the same while it runs, so after a restart its estimate can be higher than the bill.' }),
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
        el('p', { className: 'help', text: 'The operations of the tool ' + a.tool.id + '. Each one is Off for every mission until you set its access in Access. Posts are written by other people: the tool marks their text as data from X. A post, a reply, a like or a repost is public at once, so these operations should stay on Ask. The approval request shows the whole text and the estimated cost.' }),
        ui().listTable([{ text: 'Action' }, { text: 'Effect' }], rows),
        el('p', null, ['Missions that subscribe to its triggers: ', a.subscribers.length > 0 ? a.subscribers.map(function (m) { return m.name + ' (' + m.triggers.join(', ') + ')'; }).join('; ') : el('span', { className: 'muted', text: 'none' })]),
        el('p', { className: 'help', text: 'A mission subscribes with trigger:x.mention (parameters account: ' + a.name + ', and optionally from and text_contains) or trigger:x.post (parameters account: ' + a.name + ' and query, and optionally text_contains). It also needs the operation get_post set to Ask or Allowed. ' + INTERVAL_NOTE }),
      ]),
    ]);
  }

  function drawAccess(body, a, access, redraw) {
    if (a.level === 'off') { MA.replace(body, shell.card('x-access', 'Access', [el('p', { className: 'muted', text: 'The level is Off for this account.' })])); return; }
    if (!a.tool.inCatalog) { MA.replace(body, shell.card('x-access', 'Access', [el('p', { className: 'muted', text: 'The tool ' + a.tool.id + ' exists after the first sign-in. Sign in first.' })])); return; }
    MA.replace(body, shell.card('x-access-posts', 'X posts: ' + a.tool.id, ui().accessPart({
      prefix: 'x-access-',
      tool: a.tool.id.replace(/^tool:/, ''),
      access: access[a.tool.id],
      done: function (kind, text, list) {
        say(kind, text + (list.length > 0 ? ' ' + list.join('. ') + '.' : ''));
        redraw('access');
      },
    })));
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
      el('p', { className: 'help', text: 'A higher level needs scopes that X has not granted yet: it takes effect after you sign in again. A lower level removes at once the access of the missions to the operations that go. A new limit or new prices apply at once.' }),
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
    /** The card of the Integrations page. */
    card: function (node, _name, s) { shell = s; drawCard(node); },
    /** rest is ["new"], or the name and the part of one account. */
    page: function (node, rest, s) {
      shell = s;
      if (rest[0] === 'new') drawNew(node);
      else drawAccount(node, rest[0], rest[1] || 'overview');
    },
  };
})();
`;
