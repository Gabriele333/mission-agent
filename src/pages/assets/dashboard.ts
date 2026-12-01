/**
 * The browser code of the dashboard (chapter 6). It only reads: it calls GET routes only, except
 * the two buttons of the version row, which check for a release and start an update.
 * Every text from the harness, such as a mission name or an error, is set with `textContent`
 * through `MA.el`. When the harness stops, the page says so, tries again, and goes on when the
 * harness is back. One Dashboard page stays open in a browser: a newer one makes this one stop
 * and try to close itself (§J.3).
 * The text below is JavaScript, not TypeScript, and has no backtick.
 */
export const DASHBOARD_JS = `'use strict';
(function () {
  const el = MA.el;
  const REFRESH_MS = 5000;
  const app = document.getElementById('app');
  let stopped = false;
  let busy = false;

  // The cards of the dashboard, in order, with their column and row spans on the 3-column grid.
  // The main card is fixed. A later release can let the user arrange the other cards.
  const CARDS = [
    { id: 'main', cols: 3, rows: 1, fixed: true },
    { id: 'attention', cols: 3, rows: 1, optional: true },
    { id: 'approvals', cols: 1, rows: 1, title: 'Approvals', href: '/settings/audit' },
    { id: 'missions', cols: 1, rows: 1, title: 'Missions', href: '/settings/missions' },
    { id: 'cost', cols: 1, rows: 1, title: 'Cost', href: '/settings/cost' },
    { id: 'runs', cols: 2, rows: 2, title: 'Runs', href: '/settings/audit' },
    { id: 'memory', cols: 1, rows: 1, title: 'Memory', href: '/settings/memory' },
    { id: 'library', cols: 1, rows: 1, title: 'Library', href: '/settings/library/tools' },
  ];

  const SVG = 'http://www.w3.org/2000/svg';
  const ICONS = {
    approvals: 'M9 12l2 2l4-4 M12 3l7 3v5.5c0 4.5-3 8-7 9.5c-4-1.5-7-5-7-9.5V6Z',
    missions: 'M12 3a9 9 0 1 0 0 18a9 9 0 1 0 0-18Z M12 7.5a4.5 4.5 0 1 0 0 9a4.5 4.5 0 1 0 0-9Z M12 11a1 1 0 1 0 0 2a1 1 0 1 0 0-2Z',
    cost: 'M12 3v18 M16.5 6.5H10a3 3 0 0 0 0 6h4a3 3 0 0 1 0 6H7',
    runs: 'M9 3.5h6v3H9Z M8 5H6.5A1.5 1.5 0 0 0 5 6.5v13A1.5 1.5 0 0 0 6.5 21h11a1.5 1.5 0 0 0 1.5-1.5v-13A1.5 1.5 0 0 0 17.5 5H16 M8.5 11h7 M8.5 15h7',
    memory: 'M6 3.5h11.5A1.5 1.5 0 0 1 19 5v14a1.5 1.5 0 0 1-1.5 1.5H6Z M9 3.5v17 M12 8h4 M12 11.5h4',
    library: 'M4.5 4h4v16h-4Z M10 4h4v16h-4Z M15.6 5l3.7-1l3.2 15l-3.7 1Z',
  };

  function icon(name) {
    const svg = document.createElementNS(SVG, 'svg');
    svg.setAttribute('class', 'icon');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('aria-hidden', 'true');
    svg.setAttribute('fill', 'none');
    svg.setAttribute('stroke', 'currentColor');
    svg.setAttribute('stroke-width', '1.8');
    svg.setAttribute('stroke-linecap', 'round');
    svg.setAttribute('stroke-linejoin', 'round');
    const path = document.createElementNS(SVG, 'path');
    path.setAttribute('d', ICONS[name] || ICONS.missions);
    svg.appendChild(path);
    return svg;
  }

  function spanClass(spec) {
    return 'span-c' + spec.cols + ' span-r' + spec.rows;
  }

  function badge(text, kind) {
    return el('span', { className: 'badge ' + (kind || ''), text: text });
  }

  function outcomeBadge(status) {
    if (status === 'success') return badge('success', 'ok');
    if (status === 'failed') return badge('failed', 'bad');
    return badge(status, 'warn');
  }

  // State kept between refreshes.
  let summaryData = null;
  let summaryError = null;
  let versionData = null;
  let versionWork = null;
  let versionError = null;
  let partialError = null;

  // Live nodes inside the main card's info control, updated without disturbing an open panel.
  const metaUpdatedNode = el('p', { text: 'The page updates every 5 seconds.' });
  const metaCommandNode = el('p', { className: 'small muted' });
  const mainInfoButton = MA.info([metaUpdatedNode, metaCommandNode], { label: 'Dashboard update details' });

  const sessionBanner = el('div', { attrs: { 'aria-live': 'polite' } });
  const grid = el('div', { className: 'dash-grid' });

  // Build initial card shells so the grid has stable heights from the first paint.
  const mainSpec = CARDS.find(function (c) { return c.id === 'main'; });
  const attentionSpec = CARDS.find(function (c) { return c.id === 'attention'; });
  const mainCard = el('section', { className: 'card dash-main ' + spanClass(mainSpec), id: 'card-main' }, [
    el('h1', { className: 'agent-name', text: 'Dashboard' }),
    el('p', { className: 'muted', text: 'Loading.' }),
  ]);
  let attentionCard = null;
  const summaryBodies = {};
  const summaryCards = {};

  function buildInitialGrid() {
    const nodes = [mainCard];
    for (const c of CARDS) {
      if (c.id === 'main' || c.id === 'attention') continue;
      const body = el('div', { className: 'dash-card-body' }, el('p', { className: 'muted small', text: 'Loading.' }));
      const card = el('a', {
        className: 'dash-card ' + spanClass(c),
        id: 'card-' + c.id,
        href: c.href,
      }, [
        el('div', { className: 'dash-card-head' }, [
          el('span', { className: 'dash-card-title', text: c.title }),
          icon(c.id),
        ]),
        body,
      ]);
      summaryBodies[c.id] = body;
      summaryCards[c.id] = card;
      nodes.push(card);
    }
    MA.replace(grid, nodes);
  }

  buildInitialGrid();
  MA.replace(app, [MA.connectionLine(), sessionBanner, grid]);

  MA.setUnauthorized(function () {
    stopped = true;
    MA.replace(sessionBanner, el('div', {
      className: 'banner bad',
      attrs: { role: 'alert' },
      text: 'This page can no longer reach the agent, because its page session has ended. Open the dashboard again with "mission-agent dashboard".',
    }));
  });

  // ------------------------------------------------------------ one dashboard page in a browser (§J.3)

  const me = { type: 'opened', id: Math.random().toString(36).slice(2) + '-' + Date.now().toString(36), at: Date.now() };
  let gaveWay = false;

  function isNewer(other) {
    return !!other && other.type === 'opened' && typeof other.id === 'string' && other.id !== me.id &&
      typeof other.at === 'number' && (other.at > me.at || (other.at === me.at && other.id > me.id));
  }

  function giveWay() {
    if (gaveWay) return;
    gaveWay = true;
    stopped = true;
    MA.stopWatching();
    document.title = 'Dashboard (stopped)';
    MA.replace(app, el('div', { className: 'banner warn', attrs: { role: 'status' }, text: 'A newer dashboard page is open in this browser, so this page stopped reading data. You can close it.' }));
    try {
      if (typeof window.close === 'function') window.close();
    } catch (err) {
      // Refused.
    }
  }

  (function announce() {
    let channel = null;
    try {
      if (typeof window.BroadcastChannel === 'function') channel = new window.BroadcastChannel('mission-agent-dashboard');
    } catch (err) {
      channel = null;
    }
    if (channel !== null) {
      channel.onmessage = function (ev) { if (isNewer(ev && ev.data)) giveWay(); };
      try {
        channel.postMessage(me);
      } catch (err) {
        // The other pages do not hear of this one. Each page still works.
      }
      return;
    }
    if (typeof window.addEventListener === 'function') {
      window.addEventListener('storage', function (ev) {
        if (!ev || ev.key !== 'mission-agent-dashboard' || typeof ev.newValue !== 'string') return;
        let other = null;
        try {
          other = JSON.parse(ev.newValue);
        } catch (err) {
          other = null;
        }
        if (isNewer(other)) giveWay();
      });
    }
    try {
      window.localStorage.setItem('mission-agent-dashboard', JSON.stringify(me));
    } catch (err) {
      // No storage either: the page works alone.
    }
  })();

  // ------------------------------------------------------------ version actions

  async function checkRelease() {
    versionWork = 'Checking for a newer release.';
    versionError = null;
    renderMainCard();
    const r = await MA.api('POST', '/api/update/check', {});
    versionWork = null;
    if (!r.ok) versionError = MA.errorText(r);
    const again = await MA.api('GET', '/api/dashboard/version');
    if (again.ok && again.data) versionData = again.data;
    renderMainCard();
  }

  async function installRelease(version) {
    if (typeof window.confirm === 'function' && !window.confirm('Install version ' + version + '? The harness stops during the update, and starts again with the new version.')) return;
    versionWork = 'Starting the update. The progress page opens in a moment.';
    versionError = null;
    renderMainCard();
    const r = await MA.api('POST', '/api/update/start', { version: version });
    if (r.ok && r.data && typeof r.data.url === 'string') {
      stopped = true;
      window.location.assign(r.data.url);
      return;
    }
    versionWork = null;
    versionError = MA.errorText(r);
    renderMainCard();
  }

  // ------------------------------------------------------------ main card

  function statusPill(h) {
    if (h.paused) return el('span', { className: 'pill warn' }, [el('span', { className: 'dot', attrs: { 'aria-hidden': 'true' } }), 'Paused']);
    if (h.running) return el('span', { className: 'pill ok' }, [el('span', { className: 'dot', attrs: { 'aria-hidden': 'true' } }), 'Running']);
    return el('span', { className: 'pill off' }, [el('span', { className: 'dot', attrs: { 'aria-hidden': 'true' } }), 'Stopped']);
  }

  function renderMainCard() {
    const h = summaryData ? summaryData.harness : null;
    const ap = summaryData ? summaryData.appearance : { theme: 'system', logoShape: 'circle', logo: null, logoUrl: null };
    const v = versionData;

    if (v && v.command) {
      MA.replace(metaCommandNode, ['The same in a terminal: ', el('code', { text: v.command })]);
    } else {
      MA.clear(metaCommandNode);
    }

    const nameText = h ? (h.agentName || 'The agent has no name yet.') : 'Dashboard';
    const logoLink = el('a', {
      className: 'agent-logo-link',
      href: '/settings/admin/agent',
      attrs: { 'aria-label': 'Customise the agent' },
    }, MA.avatar({ name: h && h.agentName ? h.agentName : 'Agent', logoUrl: ap.logoUrl, shape: ap.logoShape, size: 'lg' }));

    const titleRow = el('div', { className: 'dash-main-title-row' }, [
      el('h1', { className: 'agent-name', text: nameText }),
      h ? statusPill(h) : null,
      mainInfoButton,
    ]);

    const bodyItems = [titleRow];
    if (h && h.startedAt) {
      bodyItems.push(el('p', { className: 'dash-main-since', text: 'Running since ' + MA.time(h.startedAt) + '.' }));
    }
    if (h && h.paused) {
      const pauseParts = [h.pauseReason || 'No reason was given.'];
      if (h.pausedSince) pauseParts.push('Since ' + MA.time(h.pausedSince) + '.');
      bodyItems.push(el('p', { className: 'dash-main-pause', text: pauseParts.join(' ') }));
    }

    const out = [
      el('div', { className: 'dash-main-top' }, [
        logoLink,
        el('div', { className: 'dash-main-body' }, bodyItems),
      ]),
    ];

    if (v) {
      const versionItems = [
        el('span', { className: 'small', text: 'Version ' + (v.installed || 'unknown') }),
        el('button', {
          type: 'button',
          className: 'secondary',
          text: 'Check for updates',
          disabled: versionWork !== null,
          on: { click: checkRelease },
        }),
      ];
      let longNotes = null;
      if (v.newer) {
        versionItems.push(el('span', { className: 'small', text: 'Version ' + v.latest + ' is available.' }));
        versionItems.push(el('button', {
          type: 'button',
          id: 'install-release',
          text: 'Install version ' + v.latest,
          disabled: versionWork !== null || !!v.refusal,
          on: { click: function () { installRelease(v.latest); } },
        }));
        if (v.notes) {
          if (v.notes.length <= 240 && v.notes.indexOf('\\n') === -1) {
            versionItems.push(MA.info(v.notes, { label: 'Release notes for version ' + v.latest }));
          } else {
            longNotes = el('details', { className: 'more dash-version-notes' }, [
              el('summary', { text: 'Release notes' }),
              el('pre', { text: v.notes }),
            ]);
          }
        }
      }
      out.push(el('div', { className: 'dash-version-row' }, versionItems));
      if (longNotes) out.push(longNotes);
      if (versionWork) {
        out.push(el('div', { className: 'wait' }, el('div', { className: 'wait-title' }, [
          el('span', { className: 'spinner', attrs: { 'aria-hidden': 'true' } }),
          versionWork,
        ])));
      }
      if (versionError) out.push(el('p', { className: 'error', text: versionError }));
      if (v.newer && v.refusal) out.push(el('p', { className: 'error', text: 'The dashboard cannot install it: ' + v.refusal }));
    } else if (versionError) {
      out.push(el('p', { className: 'error', text: versionError }));
    }

    if (summaryError) out.push(el('p', { className: 'error', text: summaryError }));
    if (partialError) out.push(el('p', { className: 'error', attrs: { role: 'status' }, text: partialError }));

    MA.replace(mainCard, out);
  }

  // ------------------------------------------------------------ needs attention card

  function credentialFixLink(c) {
    if (c.kind === 'tool' && c.id.indexOf('tool:mcp_') === 0) {
      return '/settings/library/mcp/' + encodeURIComponent(c.id.slice('tool:mcp_'.length)) + '/credentials';
    }
    if (c.kind === 'tool' && c.id.indexOf('tool:') === 0) {
      return '/settings/library/tools/' + encodeURIComponent(c.id.slice('tool:'.length)) + '/credentials';
    }
    return '/settings/library/integrations/credentials';
  }

  function renderAttention(att) {
    const rows = [];
    if (att.configError) {
      rows.push(el('li', null, [
        el('span', { className: 'attention-text' }, [el('strong', { text: 'agent.yaml is invalid. ' }), att.configError]),
        el('a', { className: 'attention-link', href: '/settings/admin/agent', text: 'Fix in Admin, Agent' }),
      ]));
    }
    for (const e of att.manifestErrors) {
      rows.push(el('li', null, [
        el('span', { className: 'attention-text' }, ['Manifest not loaded (', el('code', { text: e.source }), '): ', e.message]),
        el('a', { className: 'attention-link', href: '/settings/missions', text: 'Fix in Missions' }),
      ]));
    }
    for (const m of att.missedTimerRuns) {
      const count = m.count === 1 ? 'once' : (m.countIsMinimum ? 'more than ' : '') + m.count + ' times';
      rows.push(el('li', null, [
        el('span', { className: 'attention-text', text: m.missionName + ': timer "' + m.expression + '" missed ' + count + ', last due at ' + MA.time(m.dueAt) + '.' }),
        el('a', { className: 'attention-link', href: '/settings/audit/observability', text: 'See Observability' }),
      ]));
    }
    for (const c of att.missingCredentials) {
      rows.push(el('li', null, [
        el('span', { className: 'attention-text' }, [
          (c.kind === 'tool' ? 'Tool ' : 'Trigger '),
          el('code', { text: c.id }),
          ' is missing credential ',
          el('code', { text: c.credential }),
          '.',
        ]),
        el('a', { className: 'attention-link', href: credentialFixLink(c), text: 'Set credential' }),
      ]));
    }
    if (att.waitingApprovals > 0) {
      const n = att.waitingApprovals;
      rows.push(el('li', null, [
        el('span', { className: 'attention-text', text: n + (n === 1 ? ' approval waits.' : ' approvals wait.') + ' Answer in the chat.' }),
        el('a', { className: 'attention-link', href: '/settings/audit', text: 'See Audit' }),
      ]));
    }

    if (rows.length === 0) {
      if (attentionCard && (attentionCard.parentNode || attentionCard.parent)) {
        (attentionCard.parentNode || attentionCard.parent).removeChild(attentionCard);
      }
      attentionCard = null;
      return;
    }

    const card = el('section', { className: 'card dash-attention ' + spanClass(attentionSpec), id: 'card-attention' }, [
      el('h2', { text: 'Needs attention' }),
      el('ul', { className: 'attention-list' }, rows),
    ]);
    if (attentionCard === null) {
      const next = summaryCards.approvals;
      if (typeof grid.insertBefore === 'function' && next) grid.insertBefore(card, next);
      else rebuildGridWith(card);
    } else {
      if (typeof grid.replaceChild === 'function') grid.replaceChild(card, attentionCard);
      else rebuildGridWith(card);
    }
    attentionCard = card;
  }

  function rebuildGridWith(attNode) {
    const nodes = [mainCard];
    if (attNode) nodes.push(attNode);
    for (const c of CARDS) {
      if (c.id === 'main' || c.id === 'attention') continue;
      nodes.push(summaryCards[c.id]);
    }
    MA.replace(grid, nodes);
  }

  // ------------------------------------------------------------ summary cards

  function renderSummaryCards(d) {
    // Approvals
    const a = d.approvals;
    MA.replace(summaryBodies.approvals, [
      el('div', { className: 'dash-figure-row' }, [
        el('span', { className: 'dash-figure', text: String(a.waiting) }),
        el('span', { className: 'dash-figure-unit', text: a.waiting === 1 ? 'waiting' : 'waiting' }),
      ]),
      el('p', {
        className: 'dash-meta',
        text: a.oldest ? a.oldest.missionName + ', waiting ' + MA.duration(a.oldest.waitingMs) : 'None waits',
      }),
    ]);

    // Missions
    const m = d.missions;
    MA.replace(summaryBodies.missions, [
      el('div', { className: 'dash-figure-row' }, [
        el('span', { className: 'dash-figure', text: String(m.active) }),
        el('span', { className: 'dash-figure-unit', text: 'active' }),
      ]),
      el('p', { className: 'dash-meta', text: m.paused + ' paused, ' + m.runningNow + ' running now' }),
      el('p', {
        className: 'dash-meta',
        text: m.nextTimerRun ? 'Next timer: ' + m.nextTimerRun.missionName + ' at ' + MA.time(m.nextTimerRun.at) : 'No timer scheduled',
      }),
    ]);

    // Cost
    const c = d.cost;
    MA.replace(summaryBodies.cost, [
      el('div', { className: 'dash-figure-row' }, [
        el('span', { className: 'dash-figure', text: MA.usd(c.today) }),
        el('span', { className: 'dash-figure-unit', text: 'today' }),
      ]),
      el('p', { className: 'dash-meta', text: 'Last 7 days: ' + MA.usd(c.week) }),
      el('p', { className: 'dash-meta', text: 'Last 30 days: ' + MA.usd(c.month) }),
    ]);

    // Runs
    const r = d.runs;
    const runItems = r.recent.length === 0
      ? el('p', { className: 'dash-meta', text: 'No run yet.' })
      : el('ul', { className: 'dash-runs' }, r.recent.map(function (x) {
        return el('li', null, [
          el('span', { className: 'dash-run-time', text: MA.time(x.startedAt) }),
          el('span', { className: 'dash-run-mission', text: x.missionName }),
          outcomeBadge(x.status),
          el('span', { className: 'dash-run-cost', text: MA.usd(x.costUsd) }),
        ]);
      }));
    MA.replace(summaryBodies.runs, [
      el('div', { className: 'dash-figure-row' }, [
        el('span', { className: 'dash-figure', text: String(r.today) }),
        el('span', { className: 'dash-figure-unit', text: 'today' }),
        el('span', {
          className: r.failedToday > 0 ? 'dash-figure-bad' : 'dash-figure-unit',
          text: r.failedToday + ' failed today',
        }),
      ]),
      runItems,
    ]);

    // Memory
    const mem = d.memory;
    const fullestLine = mem.fullest
      ? el('p', { className: 'dash-meta' }, [
        'Fullest index: ' + mem.fullest.missionName + ' ',
        badge(Math.round(mem.fullest.share * 100) + '%', mem.fullest.level),
      ])
      : el('p', { className: 'dash-meta', text: 'No mission index' });
    MA.replace(summaryBodies.memory, [
      el('div', { className: 'dash-figure-row' }, [
        el('span', { className: 'dash-figure', text: mem.core.lines + ' of ' + mem.core.maxLines }),
        el('span', { className: 'dash-figure-unit', text: 'core lines' }),
      ]),
      fullestLine,
    ]);

    // Library
    const lib = d.library;
    function libChip(iconKey, text) {
      return el('span', { className: 'dash-lib-chip' }, [
        MA.itemIcon(iconKey, 16),
        el('span', { text: text }),
      ]);
    }
    const accountIcons = [];
    if ((lib.googleAccounts || 0) > 0) accountIcons.push(MA.itemIcon('google', 16));
    if ((lib.xAccounts || 0) > 0) accountIcons.push(MA.itemIcon('x', 16));
    if (accountIcons.length === 0) accountIcons.push(MA.itemIcon('credentials', 16));
    MA.replace(summaryBodies.library, [
      el('div', { className: 'dash-figure-row' }, [
        MA.itemIcon('tool', 20),
        el('span', { className: 'dash-figure', text: String(lib.tools) }),
        el('span', { className: 'dash-figure-unit', text: lib.tools === 1 ? 'tool' : 'tools' }),
      ]),
      el('div', { className: 'dash-lib-row dash-meta' }, [
        libChip('skill', lib.skills + (lib.skills === 1 ? ' skill' : ' skills')),
        libChip('mcp', lib.mcpServers + ' MCP'),
        el('span', { className: 'dash-lib-chip' }, accountIcons.concat([
          el('span', { text: lib.accounts + (lib.accounts === 1 ? ' account' : ' accounts') }),
        ])),
      ]),
      el('div', { className: 'dash-lib-row dash-meta' }, [
        el('span', { text: 'Surface: ' + lib.defaultSurface }),
        libChip('telegram', 'Telegram: ' + (lib.telegramRunning ? 'connected' : 'not connected')),
      ]),
    ]);
  }

  // ------------------------------------------------------------ refresh

  async function refresh() {
    if (stopped || busy || MA.offline()) return;
    busy = true;
    try {
      const results = await Promise.all([
        MA.api('GET', '/api/dashboard/summary'),
        MA.api('GET', '/api/dashboard/version'),
      ]);
      if (stopped) return;
      if (results.every(function (r) { return r.status === 0; })) return;
      const sumRes = results[0];
      const verRes = results[1];
      let failures = 0;

      if (sumRes.ok && sumRes.data && typeof sumRes.data === 'object') {
        summaryData = sumRes.data;
        summaryError = null;
        if (summaryData.appearance) MA.applyTheme(summaryData.appearance.theme);
        if (summaryData.harness && summaryData.harness.agentName) {
          document.title = 'Dashboard · ' + summaryData.harness.agentName;
        }
        renderAttention(summaryData.attention);
        renderSummaryCards(summaryData);
      } else {
        failures += 1;
        summaryError = MA.errorText(sumRes);
      }

      if (verRes.ok && verRes.data && typeof verRes.data === 'object') {
        versionData = verRes.data;
        if (versionWork === null) versionError = null;
      } else {
        failures += 1;
        if (versionWork === null) versionError = MA.errorText(verRes);
      }

      const nowHm = MA.time(new Date().toISOString()).slice(11);
      if (failures === 0) {
        partialError = null;
        metaUpdatedNode.textContent = 'Updated at ' + nowHm + '. The page updates every 5 seconds.';
      } else {
        partialError = 'Some parts could not be read at ' + nowHm + '. The page tries again in 5 seconds.';
      }
      renderMainCard();
    } finally {
      busy = false;
    }
  }

  MA.watchConnection(function () { refresh(); });
  refresh();
  setInterval(function () { if (!document.hidden) refresh(); }, REFRESH_MS);
  document.addEventListener('visibilitychange', function () { if (!document.hidden) refresh(); });
})();
`;
