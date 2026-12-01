/**
 * The browser code of the Cost center and the Audit section of the Settings page (§5.6, §5.7).
 * Both only read, with GET routes. The bars are SVG shapes drawn here, from the figures of the
 * harness: no library, and nothing from the internet. Every text from the harness is set with
 * `textContent` through `MA.el`. The text below is JavaScript, not TypeScript, and has no backtick.
 */
export const SETTINGS_RECORDS_JS = `'use strict';
(function () {
  const el = MA.el;
  const SVG = 'http://www.w3.org/2000/svg';
  let shell = null;
  // Where a change of the record came from, in words.
  const SOURCES = { settings: 'Settings page', 'mission-admin': 'Mission admin', command: 'Command line', harness: 'The harness' };

  function badge(text, kind) {
    return el('span', { className: 'badge ' + (kind || ''), text: text });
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

  function card(id, title, items, state) {
    return shell.card(id, title, items, state);
  }

  function ms(n) {
    if (typeof n !== 'number') return 'none';
    return n < 10000 ? Math.round(n) + ' ms' : (n / 1000).toFixed(1) + ' s';
  }

  function svgNode(tag, attrs) {
    const n = document.createElementNS(SVG, tag);
    for (const k of Object.keys(attrs)) n.setAttribute(k, String(attrs[k]));
    return n;
  }

  /** Bars by day: one column a day, scaled to the highest day. Each bar has its value as a tooltip. */
  function dayChart(days) {
    const w = 12;
    const hgt = 120;
    const max = days.reduce(function (m, d) { return Math.max(m, d.costUsd); }, 0);
    const svg = svgNode('svg', { class: 'chart', viewBox: '0 0 ' + Math.max(1, days.length * w) + ' ' + hgt, preserveAspectRatio: 'none', role: 'img', 'aria-label': 'Cost by day, from ' + (days[0] ? days[0].day : '') + ' to ' + (days.length > 0 ? days[days.length - 1].day : '') + '. The table below has the same figures.' });
    svg.appendChild(svgNode('line', { x1: 0, y1: hgt - 0.5, x2: days.length * w, y2: hgt - 0.5, class: 'chart-axis' }));
    days.forEach(function (d, i) {
      const bar = max > 0 ? Math.max(d.costUsd > 0 ? 1.5 : 0, (d.costUsd / max) * (hgt - 6)) : 0;
      const rect = svgNode('rect', { x: i * w + 2, y: hgt - bar, width: w - 4, height: bar, class: 'chart-bar' });
      const title = document.createElementNS(SVG, 'title');
      title.textContent = d.day + ': ' + MA.usd(d.costUsd);
      rect.appendChild(title);
      svg.appendChild(rect);
    });
    return el('div', { className: 'chart-box' }, [
      svg,
      el('div', { className: 'chart-scale muted small' }, [
        el('span', { text: days[0] ? days[0].day : '' }),
        el('span', { text: 'highest day ' + MA.usd(max) }),
        el('span', { text: days.length > 0 ? days[days.length - 1].day : '' }),
      ]),
    ]);
  }

  /** One row of a list of bars: the label, a bar against the largest value, and the value. */
  function barRows(list, label, max) {
    return el('ul', { className: 'bars' }, list.map(function (x) {
      const svg = svgNode('svg', { class: 'bar', viewBox: '0 0 100 8', preserveAspectRatio: 'none', 'aria-hidden': 'true' });
      svg.appendChild(svgNode('rect', { x: 0, y: 0, width: 100, height: 8, class: 'bar-back' }));
      svg.appendChild(svgNode('rect', { x: 0, y: 0, width: max > 0 ? Math.max(x.costUsd > 0 ? 0.5 : 0, (x.costUsd / max) * 100) : 0, height: 8, class: 'chart-bar' }));
      return el('li', null, [el('span', { className: 'bar-label', text: label(x) }), svg, el('span', { className: 'bar-value', text: MA.usd(x.costUsd) })]);
    }));
  }

  // ------------------------------------------------------------ the Cost center (§5.6)

  const period = { from: '', to: '' };

  async function drawCost(node) {
    MA.replace(node, el('p', { className: 'muted', text: 'Loading.' }));
    const q = period.from || period.to ? '?from=' + encodeURIComponent(period.from) + '&to=' + encodeURIComponent(period.to) : '';
    const r = await MA.api('GET', '/api/settings/cost' + q);
    if (!r.ok) {
      MA.replace(node, el('p', { className: 'error', attrs: { role: 'alert' }, text: MA.errorText(r) }));
      return;
    }
    const d = r.data;
    period.from = d.period.from;
    period.to = d.period.to;
    const out = [];
    if (d.modelLogin === 'subscription') {
      out.push(el('div', { className: 'banner warn', attrs: { role: 'note' } }, [
        el('strong', { text: 'These are estimates, not charges. ' }),
        'The runs use your Claude plan. The SDK reports what each run would cost at API prices. Your plan does not bill these amounts.',
      ]));
    }
    const limit = d.dailyLimitUsd;
    const share = limit ? Math.min(1, d.totals.today / limit) : 0;
    const meter = svgNode('svg', { class: 'meter', viewBox: '0 0 100 6', preserveAspectRatio: 'none', role: 'img', 'aria-label': 'Today ' + MA.usd(d.totals.today) + (limit ? ' of ' + MA.usd(limit) : '') });
    meter.appendChild(svgNode('rect', { x: 0, y: 0, width: 100, height: 6, class: 'bar-back' }));
    meter.appendChild(svgNode('rect', { x: 0, y: 0, width: share * 100, height: 6, class: share >= 1 ? 'chart-bar over' : 'chart-bar' }));
    out.push(card('cost-totals', 'Totals', [
      el('div', { className: 'stats' }, [
        el('div', { className: 'stat' }, [el('p', { className: 'stat-label', text: 'Today' }), el('p', { className: 'stat-value', text: MA.usd(d.totals.today) })]),
        el('div', { className: 'stat' }, [el('p', { className: 'stat-label', text: 'Last 7 days' }), el('p', { className: 'stat-value', text: MA.usd(d.totals.week) })]),
        el('div', { className: 'stat' }, [el('p', { className: 'stat-label', text: 'This month' }), el('p', { className: 'stat-value', text: MA.usd(d.totals.month) })]),
      ]),
      limit ? el('div', { className: 'meter-box' }, [meter, el('p', { className: 'muted small', text: 'Today is ' + Math.round(share * 100) + '% of the cost per day limit of ' + MA.usd(limit) + '.' })]) : null,
    ], limit ? { info: 'At the limit, timers and events start no run until tomorrow.' } : null));

    const from = el('input', { id: 'cost-from', type: 'date', value: d.period.from });
    const to = el('input', { id: 'cost-to', type: 'date', value: d.period.to });
    const csvNote = el('span', { className: 'muted small', attrs: { role: 'status' } });
    out.push(card('cost-period', 'Period', [
      el('div', { className: 'row' }, [
        el('label', { htmlFor: 'cost-from', text: 'From' }), from,
        el('label', { htmlFor: 'cost-to', text: 'To' }), to,
        el('button', { type: 'button', className: 'secondary', text: 'Show', on: { click: function () { period.from = from.value; period.to = to.value; drawCost(node); } } }),
        el('button', { type: 'button', className: 'secondary', text: 'Download the runs as CSV', on: { click: async function () {
          const e = await MA.api('GET', '/api/settings/cost/export?from=' + encodeURIComponent(from.value) + '&to=' + encodeURIComponent(to.value));
          if (!e.ok) {
            csvNote.textContent = MA.errorText(e);
            return;
          }
          MA.download(e.data.fileName, e.data.csv, 'text/csv');
          csvNote.textContent = 'The browser saves ' + e.data.fileName + ', with ' + e.data.rows + ' run(s).';
        } } }),
        csvNote,
      ]),
      el('p', null, ['From ' + d.period.from + ' to ' + d.period.to + ': ', el('strong', { text: MA.usd(d.periodTotal) }), ', ' + d.runs + ' run(s), ' + MA.number(d.tokens.input) + ' tokens in and ' + MA.number(d.tokens.output) + ' tokens out.']),
    ]));

    out.push(card('cost-days', 'By day', [
      dayChart(d.byDay),
      el('details', { className: 'more' }, [el('summary', { text: 'The figures of each day' }), table([{ text: 'Day' }, { text: 'Cost', num: true }], d.byDay.map(function (x) { return el('tr', null, [td(x.day), td(MA.usd(x.costUsd), 'num')]); }))]),
    ]));
    const missionMax = d.byMission.reduce(function (m, x) { return Math.max(m, x.costUsd); }, 0);
    out.push(card('cost-missions', 'By mission', d.byMission.length === 0 ? [el('p', { className: 'muted', text: 'No run in this period.' })] : [
      barRows(d.byMission, function (x) { return x.name + (x.deleted ? ' (removed)' : ''); }, missionMax),
      table([{ text: 'Mission' }, { text: 'Runs', num: true }, { text: 'Tokens in', num: true }, { text: 'Tokens out', num: true }, { text: 'Cost', num: true }], d.byMission.map(function (x) {
        return el('tr', null, [td(x.name), td(String(x.runs), 'num'), td(MA.number(x.inputTokens), 'num'), td(MA.number(x.outputTokens), 'num'), td(MA.usd(x.costUsd), 'num')]);
      })),
      d.scopeChecks.calls > 0 ? el('p', { className: 'muted small', text: 'Scope checks, which belong to no mission: ' + d.scopeChecks.calls + ' call(s), ' + MA.usd(d.scopeChecks.costUsd) + '.' }) : null,
    ]));
    const modelMax = d.byModel.reduce(function (m, x) { return Math.max(m, x.costUsd); }, 0);
    out.push(card('cost-models', 'By model', d.byModel.length === 0 ? [el('p', { className: 'muted', text: 'No model call in this period.' })] : [barRows(d.byModel, function (x) { return x.model; }, modelMax)]));
    out.push(card('cost-top', 'Most expensive runs', d.topRuns.length === 0 ? [el('p', { className: 'muted', text: 'No run in this period.' })] : [
      table([{ text: 'Time' }, { text: 'Mission' }, { text: 'Model' }, { text: 'Outcome' }, { text: 'Cost', num: true }], d.topRuns.map(function (x) {
        return el('tr', null, [
          td(shell.link('/settings/audit/run/' + x.id, MA.time(x.startedAt))),
          td(x.missionName),
          td(x.model || 'not recorded'),
          td(outcomeBadge(x.status)),
          td(MA.usd(x.costUsd), 'num'),
        ]);
      })),
    ]));
    // The X accounts (§A.7): an estimate of what X bills the developer app of each account, apart from the model cost.
    if (d.x && d.x.length > 0) {
      out.push(card('cost-x', 'X accounts, this month (UTC)', [
        table([{ text: 'Account' }, { text: 'By mission' }, { text: 'Limit', num: true }, { text: 'Estimate', num: true }], d.x.map(function (a) {
          return el('tr', null, [
            td(shell.link('/settings/library/integrations/x/' + a.account, a.account + (a.username ? ' (@' + a.username + ')' : ''))),
            td(a.byUser.length === 0 ? 'nothing yet' : a.byUser.map(function (b) { return b.name + ' ' + MA.usd(b.usd); }).join(', ')),
            td(MA.usd(a.limitUsd), 'num'),
            td(MA.usd(a.estimateUsd) + (a.reached ? ' (limit reached)' : ''), 'num'),
          ]);
        })),
      ], { info: 'What X bills the developer app of each account is not part of the figures above. The agent counts the posts and users it reads and the posts it creates, and multiplies by the prices on the page of the account: this is an estimate. The developer console of X shows the real amount.' }));
    }
    out.push(card('cost-not-counted', 'What these figures leave out', [
      el('ul', { className: 'facts' }, [
        el('li', { text: 'A model call that ends before its result arrives has no cost from the SDK, so it counts as 0. This happens when you stop a run, at the time limit, and when a scope check takes too long.' }),
        el('li', { text: 'The process kept ready for the chat mission costs nothing until a run uses it. A sign-in and a login check make no model call.' }),
        d.oldRows > 0 ? el('li', { text: d.oldRows + ' run(s) of this period were written before version 0.2.4. They have no model, and count as "model not recorded".' }) : null,
      ]),
    ]));
    MA.replace(node, out);
  }

  // ------------------------------------------------------------ the Audit section (§5.7)

  const filter = { mission: '', status: '', from: '', to: '', text: '' };
  let runLimit = 50;

  function tabsOf(current) {
    return el('nav', { className: 'tabs', attrs: { 'aria-label': 'Parts of the Audit section' } }, [
      shell.link('/settings/audit/log', 'Log', 'tab' + (current === 'log' ? ' current' : '')),
      shell.link('/settings/audit/observability', 'Observability', 'tab' + (current === 'observability' ? ' current' : '')),
    ]);
  }

  async function drawRuns(box, missions) {
    MA.replace(box, el('p', { className: 'muted', text: 'Loading.' }));
    const q = ['limit=' + runLimit];
    Object.keys(filter).forEach(function (k) { if (filter[k]) q.push(k + '=' + encodeURIComponent(filter[k])); });
    const r = await MA.api('GET', '/api/settings/audit/runs?' + q.join('&'));
    if (!r.ok) {
      MA.replace(box, el('p', { className: 'error', attrs: { role: 'alert' }, text: MA.errorText(r) }));
      return;
    }
    const rows = r.data.runs.map(function (x) {
      return el('tr', { className: x.status === 'failed' ? 'failed' : '' }, [
        td(shell.link('/settings/audit/run/' + x.id, MA.time(x.startedAt))),
        td(x.missionName),
        td(outcomeBadge(x.status)),
        td(el('div', { className: 'cell-text', text: x.input })),
        td(MA.number(x.inputTokens) + ' / ' + MA.number(x.outputTokens), 'num'),
        td(MA.usd(x.costUsd), 'num'),
      ]);
    });
    MA.replace(box, [
      rows.length === 0 ? el('p', { className: 'muted', text: 'No run matches.' }) : table([{ text: 'Time' }, { text: 'Mission' }, { text: 'Outcome' }, { text: 'Input' }, { text: 'Tokens in / out', num: true }, { text: 'Cost', num: true }], rows),
      r.data.more ? el('button', { type: 'button', className: 'secondary', text: 'Show more', on: { click: function () { runLimit += 50; drawRuns(box, missions); } } }) : null,
    ]);
  }

  function runFilters(box, missions) {
    const mission = el('select', { id: 'audit-mission' });
    mission.appendChild(el('option', { value: '', text: 'All missions' }));
    missions.forEach(function (m) {
      const opt = el('option', { value: m.id, text: m.displayName });
      if (m.id === filter.mission) opt.selected = true;
      mission.appendChild(opt);
    });
    const status = el('select', { id: 'audit-status' });
    ['', 'success', 'failed', 'stopped', 'limit', 'declined'].forEach(function (s) {
      const opt = el('option', { value: s, text: s === '' ? 'Any outcome' : s });
      if (s === filter.status) opt.selected = true;
      status.appendChild(opt);
    });
    const from = el('input', { id: 'audit-from', type: 'date', value: filter.from });
    const to = el('input', { id: 'audit-to', type: 'date', value: filter.to });
    const text = el('input', { id: 'audit-text', type: 'text', value: filter.text, placeholder: 'Text in the input, the answer, the error or the tools', autocomplete: 'off' });
    const form = el('form', { className: 'filters', attrs: { 'aria-label': 'Filter the runs' } }, [
      el('div', { className: 'field' }, [el('label', { htmlFor: 'audit-mission', text: 'Mission' }), mission]),
      el('div', { className: 'field' }, [el('label', { htmlFor: 'audit-status', text: 'Outcome' }), status]),
      el('div', { className: 'field' }, [el('label', { htmlFor: 'audit-from', text: 'From' }), from]),
      el('div', { className: 'field' }, [el('label', { htmlFor: 'audit-to', text: 'To' }), to]),
      el('div', { className: 'field wide' }, [el('label', { htmlFor: 'audit-text', text: 'Text' }), text]),
      el('button', { type: 'submit', className: 'secondary', text: 'Search' }),
    ]);
    form.addEventListener('submit', function (ev) {
      ev.preventDefault();
      filter.mission = mission.value;
      filter.status = status.value;
      filter.from = from.value;
      filter.to = to.value;
      filter.text = text.value.trim();
      runLimit = 50;
      drawRuns(box, missions);
    });
    return form;
  }

  async function drawLog(node) {
    const runsBox = el('div');
    const approvalsBox = el('div', null, el('p', { className: 'muted', text: 'Loading.' }));
    const changesBox = el('div', null, el('p', { className: 'muted', text: 'Loading.' }));
    const logBox = el('div', null, el('p', { className: 'muted', text: 'Loading.' }));
    const ml = await MA.api('GET', '/api/settings/missions');
    const missions = ml.ok ? ml.data.missions : [];
    MA.replace(node, [
      tabsOf('log'),
      card('audit-runs', 'Runs', [runFilters(runsBox, missions), runsBox]),
      card('audit-approvals', 'Approvals', [approvalsBox]),
      card('audit-changes', 'Record of changes', [changesBox], { info: 'Each change made in this page, and each change of a mission by the mission admin. No value of a credential is ever written here.' }),
      card('audit-logfile', 'Log of the harness', [logBox], { info: 'The last lines of the log files of the service. A stored secret value is replaced by its id.' }),
    ]);
    drawRuns(runsBox, missions);

    const a = await MA.api('GET', '/api/settings/audit/approvals');
    if (!a.ok) MA.replace(approvalsBox, el('p', { className: 'error', text: MA.errorText(a) }));
    else {
      MA.replace(approvalsBox, [
        el('h3', { text: 'Waiting' }),
        a.data.waiting.length === 0 ? el('p', { className: 'muted', text: 'No action waits for your answer.' }) : table([{ text: 'Mission' }, { text: 'Action' }, { text: 'Asked' }, { text: 'Cancelled in' }], a.data.waiting.map(function (x) {
          const hasDetails = !!(x.note || x.input);
          const actionCell = el('div', null, [
            el('code', { text: x.action }),
            x.toolName ? el('div', { className: 'muted small' }, el('code', { text: x.toolName })) : null,
            hasDetails ? el('details', { className: 'more approval-details' }, [
              el('summary', { text: 'Details' }),
              x.note ? el('p', { className: 'small', text: x.note }) : null,
              x.input ? el('pre', { text: x.input }) : null,
            ]) : null,
          ]);
          return el('tr', null, [td(x.missionName), td(actionCell), td(MA.time(x.createdAt)), td(MA.duration(x.leftMs))]);
        })),
        el('p', { className: 'help', text: 'You answer an approval in the chat, with its buttons.' }),
        el('h3', { text: 'Answered' }),
        a.data.past.length === 0 ? el('p', { className: 'muted', text: 'No request ended yet. Versions before 0.2.4 kept no record of them.' }) : table([{ text: 'Ended' }, { text: 'Mission' }, { text: 'Action' }, { text: 'Answer' }, { text: 'Reason' }], a.data.past.map(function (x) {
          return el('tr', null, [td(MA.time(x.endedAt)), td(x.missionName), td(el('code', { text: x.action })), td(badge(x.answer, x.answer === 'approved' ? 'ok' : x.answer === 'rejected' ? 'bad' : 'warn')), td(el('div', { className: 'cell-text', text: x.reason || '' }))]);
        })),
      ]);
    }

    const c = await MA.api('GET', '/api/settings/audit/changes');
    if (!c.ok) MA.replace(changesBox, el('p', { className: 'error', text: MA.errorText(c) }));
    else {
      MA.replace(changesBox, c.data.changes.length === 0 ? el('p', { className: 'muted', text: 'No change is recorded yet.' }) : table([{ text: 'Time' }, { text: 'From' }, { text: 'Section' }, { text: 'Action' }, { text: 'Target' }, { text: 'Summary' }], c.data.changes.map(function (x) {
        return el('tr', null, [td(MA.time(x.at)), td(SOURCES[x.source] || x.source), td(x.section), td(x.action), td(el('code', { text: x.target })), td(el('div', { className: 'cell-text', text: x.summary }))]);
      })));
    }

    const l = await MA.api('GET', '/api/settings/audit/log');
    if (!l.ok) MA.replace(logBox, el('p', { className: 'error', text: MA.errorText(l) }));
    else {
      MA.replace(logBox, l.data.logs.map(function (x) {
        return el('div', null, [
          el('h3', null, el('code', { text: x.file })),
          x.problem ? el('p', { className: 'muted', text: x.problem }) : el('pre', { className: 'log', text: x.lines.length === 0 ? '(empty)' : x.lines.join('\\n') }),
        ]);
      }));
    }
  }

  async function drawRun(node, id) {
    MA.replace(node, el('p', { className: 'muted', text: 'Loading.' }));
    const r = await MA.api('GET', '/api/settings/audit/runs/' + encodeURIComponent(id));
    const back = el('p', null, shell.link('/settings/audit/log', 'Back to the log', 'quiet-link'));
    if (!r.ok) {
      MA.replace(node, [back, el('p', { className: 'error', text: MA.errorText(r) })]);
      return;
    }
    const x = r.data.run;
    if (shell.crumbs) shell.crumbs([{ text: 'Run ' + x.id + ' (' + x.missionName + ')' }]);
    const t = x.timing;
    MA.replace(node, [back, card('audit-run', 'Run ' + x.id + ' of ' + x.missionName, [
      el('p', null, [outcomeBadge(x.status), ' ' + MA.time(x.startedAt) + ', ' + ms(x.durationMs) + ', manifest version ' + x.manifestVersion + '.']),
      el('ul', { className: 'facts small' }, [
        el('li', { text: 'Model: ' + (x.model || 'not recorded') + '. Started by: ' + (x.trigger === 'chat' ? 'a chat message' : x.trigger === 'events' ? 'a trigger' : 'not recorded') + '.' }),
        el('li', { text: 'Tokens: ' + MA.number(x.inputTokens) + ' in, ' + MA.number(x.outputTokens) + ' out. Cost: ' + MA.usd(x.costUsd) + '.' }),
        el('li', { text: 'Timing from the start of the call: ready ' + ms(t.readyMs) + ', first output ' + ms(t.firstOutputMs) + ', result ' + ms(t.resultMs) + '. Answer sent ' + ms(t.answerMs) + ' after the message arrived.' }),
      ]),
      el('h3', { text: 'Input' }),
      el('pre', { text: x.input }),
      el('h3', { text: 'Tools called' }),
      x.toolsCalled.length === 0 ? el('p', { className: 'muted', text: 'None.' }) : el('ul', { className: 'facts' }, x.toolsCalled.map(function (n) { return el('li', null, el('code', { text: n })); })),
      x.error ? el('h3', { text: 'Error' }) : null,
      x.error ? el('pre', { className: 'error-text', text: x.error }) : null,
      el('h3', { text: 'Final text' }),
      el('pre', { text: x.finalText || '(none)' }),
    ])]);
  }

  async function drawHealth(node) {
    MA.replace(node, [tabsOf('observability'), el('p', { className: 'muted', text: 'Loading.' })]);
    const r = await MA.api('GET', '/api/settings/audit/health');
    if (!r.ok) {
      MA.replace(node, [tabsOf('observability'), el('p', { className: 'error', text: MA.errorText(r) })]);
      return;
    }
    const d = r.data;
    const s = d.state;
    MA.replace(node, [
      tabsOf('observability'),
      card('health-state', 'The agent', [
        el('ul', { className: 'facts' }, [
          el('li', null, [s.paused ? badge('paused', 'warn') : badge('running', 'ok'), s.paused ? ' ' + s.pauseReason : ' The agent is running' + (s.startedAt ? ' since ' + MA.time(s.startedAt) : '') + '.']),
          el('li', { text: 'Telegram: ' + (s.telegram.configured ? (s.telegram.running ? 'connected, reading messages.' : 'paired, not reading messages now.') : 'not set up.') + ' Default surface: ' + s.defaultSurface + '.' }),
          el('li', { text: 'Model login: ' + (s.modelLogin === 'api_key' ? 'an API key' : s.modelLogin === 'subscription' ? 'your Claude plan' : 'not set') + ', ' + (s.loginReady ? 'ready.' : 'not ready.') }),
          el('li', { text: 'Version: ' + (s.version || 'unknown') + '.' }),
        ]),
      ]),
      card('health-missions', 'Answer times and failures, last 30 days', [
        d.missions.length === 0 ? el('p', { className: 'muted', text: 'No run in the last 30 days.' }) : table([{ text: 'Mission' }, { text: 'Runs', num: true }, { text: 'Failed', num: true }, { text: 'Chat answers', num: true }, { text: 'Median answer', num: true }, { text: 'Slowest answer', num: true }, { text: 'Median result', num: true }], d.missions.map(function (x) {
          return el('tr', null, [td(x.name), td(String(x.runs), 'num'), td(x.failed + ' (' + Math.round(x.failureRate * 100) + '%)', 'num'), td(String(x.answers), 'num'), td(ms(x.medianAnswerMs), 'num'), td(ms(x.slowestAnswerMs), 'num'), td(ms(x.medianResultMs), 'num')]);
        })),
      ], { info: 'An answer time runs from the arrival of a chat message to the answer sent. Runs before version 0.2.4 have no stored timing.' }),
      card('health-missed', 'Missed timer runs', [
        d.missedTimerRuns.length === 0 ? el('p', { className: 'muted', text: 'No timer run was missed at the last start.' }) : el('ul', { className: 'facts' }, d.missedTimerRuns.map(function (m) {
          return el('li', { text: m.missionName + ': ' + (m.countIsMinimum ? 'at least ' : '') + m.count + ' run(s) of the timer ' + m.expression + ', the last one due at ' + MA.time(m.dueAt) + '.' });
        })),
      ]),
      card('health-errors', 'Recent errors', [
        d.manifestErrors.length > 0 ? el('ul', null, d.manifestErrors.map(function (e) { return el('li', null, [el('code', { text: e.source }), ': ', e.message]); })) : null,
        d.recentErrors.length === 0 ? el('p', { className: 'muted', text: 'No run failed.' }) : table([{ text: 'Time' }, { text: 'Mission' }, { text: 'Error' }], d.recentErrors.map(function (x) {
          return el('tr', null, [td(shell.link('/settings/audit/run/' + x.id, MA.time(x.startedAt))), td(x.missionName), td(el('div', { className: 'cell-text', text: x.error || '' }))]);
        })),
      ]),
    ]);
  }

  // ------------------------------------------------------------ the sections

  window.MAS.sections.cost = {
    title: 'Cost center',
    description: 'What the model calls cost, from the logbook. This section changes nothing.',
    mount: function (node, rest, s) {
      shell = s;
      drawCost(node);
    },
  };

  window.MAS.sections.audit = {
    title: 'Audit',
    description: 'What the agent did, what was changed, and how well it runs. This section changes nothing.',
    mount: function (node, rest, s) {
      shell = s;
      if (rest[0] === 'run' && rest[1]) drawRun(node, rest[1]);
      else if (rest[0] === 'observability') {
        if (shell.crumbs) shell.crumbs([{ text: 'Observability' }]);
        drawHealth(node);
      } else {
        if (shell.crumbs) shell.crumbs(rest[0] === 'log' ? [{ text: 'Log' }] : []);
        drawLog(node);
      }
    },
  };
})();
`;
