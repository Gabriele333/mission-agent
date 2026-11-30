/**
 * The style sheet of both pages. System fonts only, light and dark from the system setting.
 * Colours and spacing are tokens on :root. Text colours keep a contrast of at least 4.5 to 1
 * on the page and on the cards, in both themes.
 */
export const STYLE_CSS = `
:root {
  color-scheme: light dark;
  --bg: #f6f6f8;
  --surface: #ffffff;
  --panel: #f1f2f5;
  --fg: #1b1c20;
  --muted: #565b68;
  --line: #e3e5ea;
  --line-strong: #c7cbd3;
  --accent: #2b50c8;
  --accent-hover: #2344ad;
  --accent-fg: #ffffff;
  --accent-soft: #eaf0fd;
  --focus: rgba(43, 80, 200, 0.35);
  --ok: #146c2e;
  --ok-bg: #e8f4ec;
  --warn: #7f4d00;
  --warn-bg: #fdf3e1;
  --bad: #b3261e;
  --bad-bg: #fcebea;
  --s1: 4px;
  --s2: 8px;
  --s3: 12px;
  --s4: 16px;
  --s5: 24px;
  --s6: 32px;
  --s7: 48px;
  --radius: 12px;
  --radius-sm: 8px;
  --shadow: 0 1px 2px rgba(20, 22, 30, 0.04), 0 2px 8px rgba(20, 22, 30, 0.04);
  --mono: ui-monospace, SFMono-Regular, Menlo, monospace;
}
@media (prefers-color-scheme: dark) {
  :root {
    --bg: #121316;
    --surface: #1a1c20;
    --panel: #23262c;
    --fg: #e7e8eb;
    --muted: #a4a9b4;
    --line: #2b2e35;
    --line-strong: #41454e;
    --accent: #93b1ff;
    --accent-hover: #adc4ff;
    --accent-fg: #0c1630;
    --accent-soft: #1d2741;
    --focus: rgba(147, 177, 255, 0.4);
    --ok: #7fd49b;
    --ok-bg: #15301f;
    --warn: #f2c66b;
    --warn-bg: #332812;
    --bad: #f5978e;
    --bad-bg: #3a1d1b;
    --shadow: none;
  }
}
* { box-sizing: border-box; }
html { font-size: 16px; -webkit-text-size-adjust: 100%; }
body {
  margin: 0;
  background: var(--bg);
  color: var(--fg);
  font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, sans-serif;
  line-height: 1.5;
}
header.top {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: var(--s2) var(--s4);
  padding: var(--s3) var(--s5);
  background: var(--surface);
  border-bottom: 1px solid var(--line);
}
header.top h1 { font-size: 1rem; font-weight: 600; margin: 0; }
header.top nav a { margin-left: var(--s3); font-size: 0.9rem; text-decoration: none; }
header.top nav a:hover { text-decoration: underline; }
main { max-width: 980px; margin: 0 auto; padding: var(--s6) var(--s4) var(--s7); }
a { color: var(--accent); }
a:focus-visible, summary:focus-visible { outline: 3px solid var(--focus); outline-offset: 2px; border-radius: 4px; }
h2 { font-size: 1.15rem; font-weight: 650; margin: 0 0 var(--s3); }
h3 { font-size: 0.95rem; font-weight: 650; margin: var(--s5) 0 var(--s2); }
p { margin: 0 0 var(--s3); }
.sr-only {
  position: absolute;
  width: 1px;
  height: 1px;
  padding: 0;
  margin: -1px;
  overflow: hidden;
  clip: rect(0, 0, 0, 0);
  white-space: nowrap;
  border: 0;
}

/* ---------------------------------------------------------------- the column */

.page { margin: 0 auto; }
.page.wizard { max-width: 640px; }
.page.settings { max-width: 760px; }
.page-title { font-size: 1.6rem; font-weight: 700; letter-spacing: -0.01em; margin: 0 0 var(--s4); }

section.card {
  background: var(--surface);
  border: 1px solid var(--line);
  border-radius: var(--radius);
  box-shadow: var(--shadow);
  padding: var(--s5);
  margin: 0 0 var(--s4);
}
section.card > h2:first-child { margin-bottom: var(--s4); }
.wizard section.card.step { padding: var(--s6); }
section.card > p.help { margin: 0 0 var(--s4); }
.muted { color: var(--muted); }
.small { font-size: 0.875rem; }
.lead { font-size: 1.02rem; color: var(--muted); margin-bottom: var(--s5); }
.good { color: var(--ok); font-weight: 600; }
.error { color: var(--bad); font-size: 0.9rem; margin: var(--s1) 0 0; }
code, pre { font-family: var(--mono); font-size: 0.85rem; }
code { overflow-wrap: anywhere; }
pre {
  background: var(--panel);
  border: 1px solid var(--line);
  border-radius: var(--radius-sm);
  padding: var(--s3) var(--s3);
  margin: var(--s2) 0 var(--s3);
  overflow-x: auto;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}
pre.code-big { font-size: 1.5rem; letter-spacing: 0.2em; text-align: center; padding: var(--s4); }

/* ---------------------------------------------------------------- the state of the agent */

.status {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  gap: var(--s1) var(--s3);
  font-size: 0.9rem;
  margin: 0 0 var(--s5);
}
.pill {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 2px 10px;
  border-radius: 999px;
  font-size: 0.8rem;
  font-weight: 600;
  border: 1px solid transparent;
}
.pill .dot { width: 7px; height: 7px; border-radius: 50%; background: currentColor; }
.pill.ok { color: var(--ok); background: var(--ok-bg); }
.pill.warn { color: var(--warn); background: var(--warn-bg); }
.status-reason { flex-basis: 100%; color: var(--muted); overflow-wrap: anywhere; }
.status-why { color: var(--muted); }
.status-why summary { cursor: pointer; color: var(--accent); font-weight: 400; }
.status-why[open] { flex-basis: 100%; }
.status-why .status-reason { display: block; margin-top: var(--s1); }

/* ---------------------------------------------------------------- messages */

.banner {
  border: 1px solid var(--line);
  border-left-width: 4px;
  border-radius: var(--radius-sm);
  padding: var(--s3) var(--s4);
  margin: 0 0 var(--s4);
  background: var(--surface);
  overflow-wrap: anywhere;
}
.banner.bad { background: var(--bad-bg); border-color: var(--bad); }
.banner.warn { background: var(--warn-bg); border-color: var(--warn); }
.banner.ok { background: var(--ok-bg); border-color: var(--ok); }
.banner pre { margin-bottom: 0; }
.badge {
  display: inline-block;
  padding: 1px 8px;
  border-radius: 999px;
  font-size: 0.75rem;
  font-weight: 600;
  line-height: 1.5;
  border: 1px solid var(--line-strong);
  color: var(--muted);
  white-space: nowrap;
  vertical-align: 1px;
}
.badge.ok { color: var(--ok); border-color: transparent; background: var(--ok-bg); }
.badge.warn { color: var(--warn); border-color: transparent; background: var(--warn-bg); }
.badge.bad { color: var(--bad); border-color: transparent; background: var(--bad-bg); }
.badge.unknown { color: var(--muted); }
.status-line { margin: var(--s2) 0; }

/* ---------------------------------------------------------------- the steps of the first setup */

.progress { margin: 0 0 var(--s5); }
.progress ol { display: flex; list-style: none; padding: 0; margin: 0; }
.progress li { flex: 1 1 0; position: relative; display: flex; flex-direction: column; align-items: center; gap: 6px; min-width: 0; }
.progress li::before {
  content: "";
  position: absolute;
  top: 13px;
  right: 50%;
  width: 100%;
  height: 2px;
  background: var(--line-strong);
  z-index: 0;
}
.progress li:first-child::before { display: none; }
.progress li.done::before { background: var(--accent); }
.progress .marker {
  position: relative;
  z-index: 1;
  display: flex;
  align-items: center;
  justify-content: center;
  width: 28px;
  height: 28px;
  border-radius: 50%;
  border: 2px solid var(--line-strong);
  background: var(--surface);
  color: var(--muted);
  font-size: 0.8rem;
  font-weight: 650;
}
.progress li.done .marker { background: var(--accent); border-color: var(--accent); color: var(--accent-fg); }
.progress li.current .marker { border-color: var(--accent); color: var(--accent); box-shadow: 0 0 0 4px var(--accent-soft); }
.progress li.done.current .marker { color: var(--accent-fg); }
.progress .label { font-size: 0.78rem; color: var(--muted); text-align: center; overflow-wrap: anywhere; }
.progress li.current .label { color: var(--fg); font-weight: 650; }
.step-caption { font-size: 0.8rem; font-weight: 650; letter-spacing: 0.04em; text-transform: uppercase; color: var(--muted); margin: 0 0 var(--s1); }
.step-title { font-size: 1.5rem; font-weight: 700; letter-spacing: -0.01em; margin: 0 0 var(--s2); }

/* ---------------------------------------------------------------- the two logins */

fieldset.choices { border: none; padding: 0; margin: 0 0 var(--s3); min-width: 0; }
fieldset.choices legend { font-weight: 600; font-size: 0.9rem; padding: 0; margin-bottom: var(--s2); }
label.choice {
  display: grid;
  grid-template-columns: 20px 1fr;
  gap: var(--s3);
  align-items: start;
  padding: var(--s4);
  margin: 0 0 var(--s3);
  border: 1px solid var(--line-strong);
  border-radius: var(--radius-sm);
  background: var(--surface);
  cursor: pointer;
  transition: border-color 120ms ease, background-color 120ms ease;
}
label.choice:hover { border-color: var(--accent); }
label.choice.selected { border-color: var(--accent); background: var(--accent-soft); box-shadow: inset 0 0 0 1px var(--accent); }
label.choice input[type="radio"] { width: 18px; height: 18px; margin: 2px 0 0; accent-color: var(--accent); }
label.choice:focus-within { outline: 3px solid var(--focus); outline-offset: 2px; }
.choice-label { display: flex; flex-direction: column; gap: 2px; }
.choice-title { font-weight: 650; }
.choice-text { color: var(--muted); font-size: 0.9rem; }
.choice-panel { margin: calc(-1 * var(--s1)) 0 var(--s4); padding: var(--s3) 0 0 calc(var(--s4) + 20px + var(--s3)); }
.wait {
  border: 1px solid var(--line);
  border-radius: var(--radius-sm);
  background: var(--panel);
  padding: var(--s4);
  margin: 0 0 var(--s3);
}
.wait-title { display: flex; align-items: center; gap: var(--s2); font-weight: 650; }
.spinner {
  width: 14px;
  height: 14px;
  border-radius: 50%;
  border: 2px solid var(--line-strong);
  border-top-color: var(--accent);
  animation: spin 900ms linear infinite;
  flex: none;
}
@keyframes spin { to { transform: rotate(360deg); } }
details.more { margin: var(--s3) 0; }
details.more > summary { cursor: pointer; color: var(--accent); font-weight: 600; font-size: 0.9rem; padding: var(--s1) 0; }
details.more[open] > summary { margin-bottom: var(--s2); }

/* ---------------------------------------------------------------- the small line about the step before */

.carried { display: flex; align-items: center; gap: var(--s2); color: var(--ok); font-size: 0.9rem; font-weight: 600; margin: 0 0 var(--s3); }
.carried-mark {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 20px;
  height: 20px;
  border-radius: 50%;
  background: var(--ok-bg);
  font-size: 0.75rem;
  flex: none;
}

/* ---------------------------------------------------------------- the stages of Telegram */

ol.stages { list-style: none; padding: 0; margin: 0; }
li.stage { display: grid; grid-template-columns: 28px 1fr; gap: var(--s3); padding: var(--s4) 0; border-top: 1px solid var(--line); }
li.stage:first-child { border-top: none; padding-top: 0; }
li.stage:last-child { padding-bottom: 0; }
.stage-mark {
  display: flex;
  align-items: center;
  justify-content: center;
  width: 28px;
  height: 28px;
  border-radius: 50%;
  border: 2px solid var(--line-strong);
  background: var(--surface);
  color: var(--muted);
  font-size: 0.8rem;
  font-weight: 650;
}
li.stage.open .stage-mark { border-color: var(--accent); color: var(--accent); box-shadow: 0 0 0 4px var(--accent-soft); }
li.stage.failed .stage-mark { border-color: var(--bad); color: var(--bad); }
li.stage.skipped h3.stage-title { color: var(--muted); font-weight: 500; }
pre.log { max-height: 360px; overflow-y: auto; }
li.stage.done .stage-mark { background: var(--accent); border-color: var(--accent); color: var(--accent-fg); }
.stage-body { min-width: 0; }
.stage-head { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: var(--s1) var(--s3); min-height: 28px; }
h3.stage-title { margin: 0; font-size: 1rem; font-weight: 650; }
li.stage.done h3.stage-title { font-weight: 500; }
li.stage.later h3.stage-title { color: var(--muted); font-weight: 500; }
li.stage.open .stage-head { margin-bottom: var(--s3); }
.stage-head button.quiet { margin: 0; min-height: 32px; font-size: 0.875rem; }
.stage-detail { margin: var(--s1) 0 0; }
.stage-actions { margin-top: var(--s2); }
.stage-actions button { margin: 0; }
.stage-actions > button.quiet:first-child { margin-left: calc(-1 * var(--s2)); }
ol.send-list { margin: var(--s3) 0 var(--s4); padding-left: 1.4em; }
ol.send-list li { margin: var(--s2) 0; padding-left: var(--s1); }
ol.send-list button.copy { margin: 0 var(--s2) 0 var(--s2); min-height: 28px; padding: 2px 8px; font-size: 0.85rem; }
.telegram .wait .wait-title { margin-bottom: var(--s3); }
.telegram .wait > button.quiet { margin-left: calc(-1 * var(--s2)); margin-bottom: 0; }
.telegram + .stage-actions { margin-top: var(--s4); }
.pair { display: flex; flex-wrap: wrap; align-items: flex-start; gap: var(--s4) var(--s5); margin: 0 0 var(--s3); }
.pair-qr { flex: none; width: 200px; }
.pair-qr .help { margin-top: var(--s2); }
.pair-text { flex: 1 1 220px; min-width: 0; }
.pair-text a.button { margin: 0 0 var(--s3); }
.pair-code { font-size: 0.95rem; letter-spacing: 0.08em; }
/* A QR code stays dark on white in both themes, so a phone can read it. */
svg.qr { display: block; width: 200px; height: 200px; background: #ffffff; border-radius: var(--radius-sm); border: 1px solid var(--line); }

/* ---------------------------------------------------------------- fields and buttons */

.field { margin: 0 0 var(--s4); }
.field label { display: block; font-weight: 600; font-size: 0.9rem; margin-bottom: 6px; }
.field .help, .help { color: var(--muted); font-size: 0.85rem; margin: 6px 0 0; }
.help.meta { margin: 0 0 var(--s2); }
input, select, textarea, button { font: inherit; color: inherit; }
input[type="text"], input[type="password"], input[type="number"], select, textarea {
  width: 100%;
  max-width: 520px;
  min-height: 42px;
  padding: 8px 12px;
  border: 1px solid var(--line-strong);
  border-radius: var(--radius-sm);
  background: var(--surface);
  transition: border-color 120ms ease, box-shadow 120ms ease;
}
textarea { max-width: 100%; min-height: 12em; font-family: var(--mono); font-size: 0.875rem; line-height: 1.45; }
input:focus, select:focus, textarea:focus { outline: none; border-color: var(--accent); box-shadow: 0 0 0 3px var(--focus); }
input[aria-invalid="true"], select[aria-invalid="true"], textarea[aria-invalid="true"] { border-color: var(--bad); }
input[type="checkbox"] { width: 16px; height: 16px; margin: 0 6px 0 0; vertical-align: -2px; accent-color: var(--accent); }
.input-row input { flex: 1 1 240px; max-width: 420px; }
.input-row button { margin: 0; }
button {
  min-height: 40px;
  padding: 8px 18px;
  border-radius: var(--radius-sm);
  border: 1px solid var(--accent);
  background: var(--accent);
  color: var(--accent-fg);
  font-weight: 600;
  cursor: pointer;
  margin: var(--s1) var(--s2) var(--s1) 0;
  transition: background-color 120ms ease, border-color 120ms ease, color 120ms ease;
}
button:hover { background: var(--accent-hover); border-color: var(--accent-hover); }
button:focus-visible { outline: 3px solid var(--focus); outline-offset: 2px; }
button:disabled, button:disabled:hover {
  background: var(--panel);
  border-color: var(--line-strong);
  color: var(--muted);
  cursor: not-allowed;
}
button.secondary { background: var(--surface); color: var(--fg); border-color: var(--line-strong); }
button.secondary:hover { background: var(--panel); border-color: var(--muted); }
button.quiet { background: transparent; border-color: transparent; color: var(--muted); padding-left: var(--s2); padding-right: var(--s2); font-weight: 500; }
button.quiet:hover { color: var(--fg); background: var(--panel); }
a.button {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-height: 40px;
  padding: 8px 18px;
  border-radius: var(--radius-sm);
  border: 1px solid var(--accent);
  background: var(--accent);
  color: var(--accent-fg);
  font-weight: 600;
  text-decoration: none;
  margin: var(--s1) var(--s2) var(--s1) 0;
  transition: background-color 120ms ease, border-color 120ms ease, color 120ms ease;
}
a.button:hover { background: var(--accent-hover); border-color: var(--accent-hover); }
a.button:focus-visible { border-radius: var(--radius-sm); }
a.button.secondary { background: var(--surface); color: var(--fg); border-color: var(--line-strong); }
a.button.secondary:hover { background: var(--panel); border-color: var(--muted); }
button.danger { background: transparent; color: var(--bad); border-color: var(--bad); }
button.danger:hover { background: var(--bad-bg); }
button.danger:disabled, button.danger:disabled:hover { background: transparent; color: var(--muted); border-color: var(--line-strong); }
.actions-quiet > button.quiet:first-child, .login-foot > button.quiet { margin-left: calc(-1 * var(--s2)); }
.login-foot { margin-top: var(--s2); }
.login-foot > .status-line { margin: 0; }
.quiet-link { color: var(--muted); font-size: 0.9rem; text-decoration: none; }
.quiet-link:hover { color: var(--fg); text-decoration: underline; }
.row { display: flex; flex-wrap: wrap; gap: var(--s2); align-items: center; }
.row > p { margin: 0; }
.row select { width: auto; min-width: 160px; }
/* A select in a table cell keeps room for its words. */
td select { width: auto; min-width: 7.5rem; }
.actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: var(--s2) var(--s4);
  margin-top: var(--s5);
}
.actions > button { margin: 0; }
.actions-quiet { display: flex; flex-wrap: wrap; align-items: center; gap: var(--s2) var(--s3); }
.actions-quiet:empty { display: none; }
.settings .actions { justify-content: flex-start; margin-top: var(--s3); }
.wizard .actions { border-top: 1px solid var(--line); padding-top: var(--s5); }
.wizard .actions > button { order: 2; min-width: 140px; }
.grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(220px, 1fr)); gap: 0 var(--s4); }

/* ---------------------------------------------------------------- lists */

ul.facts { padding-left: 1.2em; margin: 0 0 var(--s3); }
ul.facts li { margin: var(--s1) 0; }
ul.checks { list-style: none; padding: 0; margin: 0 0 var(--s4); }
ul.checks li.check {
  display: grid;
  grid-template-columns: 22px 1fr;
  gap: var(--s3);
  padding: var(--s3) 0;
  border-top: 1px solid var(--line);
}
ul.checks li.check:first-child { border-top: none; }
.mark {
  display: flex;
  align-items: center;
  justify-content: center;
  width: 22px;
  height: 22px;
  margin-top: 1px;
  border-radius: 50%;
  font-size: 0.75rem;
  font-weight: 700;
  color: var(--muted);
  background: var(--panel);
}
.mark.ok { color: var(--ok); background: var(--ok-bg); }
.mark.warn { color: var(--warn); background: var(--warn-bg); }
.mark.bad { color: var(--bad); background: var(--bad-bg); }
.check-body { min-width: 0; }
.check-head { margin: 0 0 2px; }
.check-detail { margin: 0; color: var(--muted); font-size: 0.9rem; overflow-wrap: anywhere; }
.check-body .small { margin: var(--s2) 0 0; }
.check-body pre { margin: var(--s2) 0; }
.check-body button { margin-top: var(--s2); }
.check-box { margin: var(--s2) 0 var(--s3); }

/* ---------------------------------------------------------------- the dashboard */

.table-wrap { overflow-x: auto; }
table { border-collapse: collapse; width: 100%; font-size: 0.9rem; }
th, td { text-align: left; padding: var(--s2) var(--s2); border-bottom: 1px solid var(--line); vertical-align: top; }
th { font-weight: 600; white-space: nowrap; color: var(--muted); font-size: 0.8rem; }
td.num, th.num { text-align: right; white-space: nowrap; }
tr.failed td { background: var(--bad-bg); }
td .cell-text { white-space: pre-wrap; word-break: break-word; max-width: 32em; }

/* ---------------------------------------------------------------- the Settings page (chapter 5) */

main.wide { max-width: 1200px; padding-top: var(--s5); }
.layout { display: block; }
nav.side { margin: 0 0 var(--s4); }
nav.side ul { list-style: none; margin: 0; padding: 0; }
.nav-group { display: flex; align-items: center; gap: var(--s1); }
.nav-group ul { display: flex; gap: var(--s1); }
.nav-label {
  display: flex;
  align-items: center;
  gap: 6px;
  margin: 0;
  padding: 0 var(--s2);
  font-size: 0.75rem;
  font-weight: 600;
  color: var(--muted);
  white-space: nowrap;
}
.nav-label .icon { width: 14px; height: 14px; }
.nav-note { margin: 0 0 var(--s2); }
.nav-item {
  display: flex;
  align-items: center;
  gap: var(--s2);
  height: 2rem;
  padding: 0 var(--s2);
  border-radius: var(--radius-sm);
  color: var(--muted);
  font-size: 0.9rem;
  text-decoration: none;
  white-space: nowrap;
}
a.nav-item:hover { background: var(--panel); color: var(--fg); }
.nav-item.current { background: var(--accent-soft); color: var(--fg); font-weight: 600; }
.nav-item.current .icon { color: var(--accent); }
.nav-item.disabled { opacity: 0.55; cursor: not-allowed; }
.icon { width: 16px; height: 16px; flex: none; }
.content { min-width: 0; }
.content.settings { max-width: 760px; }
.content.wizard { max-width: 640px; }
.page-lead { color: var(--muted); margin: calc(-1 * var(--s2)) 0 var(--s5); }
@media (max-width: 767px) {
  /* Below medium width the side bar is one row that scrolls sideways, above the content. */
  nav.side {
    display: flex;
    gap: var(--s2);
    overflow-x: auto;
    padding-bottom: var(--s2);
    border-bottom: 1px solid var(--line);
  }
  .nav-note { display: none; }
}
@media (min-width: 768px) {
  .layout { display: grid; grid-template-columns: 12rem minmax(0, 1fr); gap: var(--s6); align-items: start; }
  nav.side { position: sticky; top: var(--s4); margin: 0; }
  .nav-group { display: block; margin: 0 0 var(--s4); }
  .nav-group ul { display: block; }
  .nav-group li { margin: 0 0 2px; }
  .nav-label { padding: 0 var(--s2) var(--s1); }
}
.card-head { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: var(--s2) var(--s3); margin: 0 0 var(--s4); }
.card-head > h2 { margin: 0; }
.card-head > a.button { margin: 0; }
.card-link { font-size: 0.85rem; text-decoration: none; white-space: nowrap; }
.card-link:hover { text-decoration: underline; }
section.card.todo { border-color: var(--warn); }
nav.tabs { display: flex; flex-wrap: wrap; gap: var(--s1); margin: 0 0 var(--s4); border-bottom: 1px solid var(--line); }
a.tab { padding: var(--s2) var(--s3); color: var(--muted); text-decoration: none; font-size: 0.9rem; border-bottom: 2px solid transparent; margin-bottom: -1px; }
a.tab:hover { color: var(--fg); }
a.tab.current { color: var(--fg); font-weight: 600; border-bottom-color: var(--accent); }
.strong-link { font-weight: 600; text-decoration: none; }
.strong-link:hover { text-decoration: underline; }
tr.archived td { color: var(--muted); }
.tool-list .check-box { margin: var(--s1) 0; }
.gate-row { border: 1px solid var(--line); border-radius: var(--radius-sm); padding: var(--s3); margin: 0 0 var(--s2); }
.gate-row input[type="text"] { margin-top: var(--s2); }
.rows > .row { margin: 0 0 var(--s2); }
.transfer-step { margin-top: var(--s4); padding-top: var(--s4); border-top: 1px solid var(--line); }
pre.error-text { color: var(--bad); }
.stats { display: grid; grid-template-columns: repeat(auto-fit, minmax(150px, 1fr)); gap: var(--s3); margin: 0 0 var(--s3); }
.stat { background: var(--panel); border-radius: var(--radius-sm); padding: var(--s3); }
.stat-label { margin: 0; color: var(--muted); font-size: 0.8rem; font-weight: 600; }
.stat-value { margin: 0; font-size: 1.4rem; font-weight: 700; font-variant-numeric: tabular-nums; }
svg.meter { display: block; width: 100%; height: 8px; border-radius: 4px; margin: 0 0 var(--s2); }
.chart-box { margin: 0 0 var(--s3); }
svg.chart { display: block; width: 100%; height: 140px; }
.chart-bar { fill: var(--accent); }
.chart-bar.over { fill: var(--bad); }
.bar-back { fill: var(--panel); }
.chart-axis { stroke: var(--line-strong); stroke-width: 1; }
.chart-scale { display: flex; justify-content: space-between; gap: var(--s2); }
ul.bars { list-style: none; margin: 0 0 var(--s4); padding: 0; }
ul.bars li { display: grid; grid-template-columns: minmax(0, 10rem) minmax(0, 1fr) 6rem; align-items: center; gap: var(--s3); margin: 0 0 var(--s2); font-size: 0.9rem; }
.bar-label { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.bar-value { text-align: right; font-variant-numeric: tabular-nums; }
svg.bar { display: block; width: 100%; height: 10px; border-radius: 3px; }
form.filters { display: flex; flex-wrap: wrap; align-items: flex-end; gap: var(--s2) var(--s3); margin: 0 0 var(--s4); }
form.filters .field { margin: 0; flex: 0 1 160px; }
form.filters .field.wide { flex: 1 1 220px; }
form.filters button { margin: 0; }
input[type="date"], input[type="file"] { font: inherit; }
input[type="date"] { padding: 6px var(--s2); border: 1px solid var(--line-strong); border-radius: var(--radius-sm); background: var(--surface); }

/* ---------------------------------------------------------------- the views of the memory (5.3) */

.map-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(300px, 1fr)); gap: 0 var(--s4); }
.map-grid section.card { min-width: 0; }
.map-card .card-head { margin-bottom: var(--s3); }
.map-card .card-head > h2 { overflow-wrap: anywhere; }
ul.note-list { list-style: none; margin: 0 0 var(--s3); padding: 0; }
ul.note-list > li { padding: var(--s2) 0; border-top: 1px solid var(--line); min-width: 0; }
ul.note-list > li:first-child { border-top: none; }
ul.note-list > li.more { padding-bottom: 0; }
ul.note-list details > summary { cursor: pointer; color: var(--accent); font-size: 0.9rem; }
ul.note-list details > ul.note-list { margin-top: var(--s2); }
ul.core-lines > li { display: flex; flex-wrap: wrap; align-items: baseline; gap: var(--s2); overflow-wrap: anywhere; }
ul.core-lines > li.not-loaded > span:first-child { color: var(--muted); text-decoration: line-through; }
.note-head { display: flex; flex-wrap: wrap; align-items: baseline; gap: var(--s1) var(--s2); overflow-wrap: anywhere; }
.note-list .cell-text { white-space: pre-wrap; word-break: break-word; margin-top: 2px; }
ol.lines {
  list-style: none;
  margin: 0 0 var(--s3);
  padding: var(--s2) var(--s3);
  background: var(--panel);
  border-radius: var(--radius-sm);
  font-family: var(--mono);
  font-size: 0.82rem;
  max-height: 32rem;
  overflow: auto;
}
ol.lines > li { display: flex; flex-wrap: wrap; align-items: baseline; gap: 0 var(--s2); padding: 1px 0; }
ol.lines .line-no { flex: none; min-width: 2.2em; text-align: right; color: var(--muted); user-select: none; }
ol.lines .line-text { flex: 1 1 0; min-width: 0; white-space: pre-wrap; word-break: break-word; }
ol.lines > li.not-loaded { background: var(--bad-bg); border-radius: 4px; }
ol.lines > li.not-loaded .line-text { color: var(--muted); text-decoration: line-through; }
ol.lines .badge { font-family: inherit; }
mark { background: var(--warn-bg); color: var(--fg); outline: 1px solid var(--warn); border-radius: 2px; padding: 0 1px; }
.search-hit .lines { margin-top: var(--s2); }


/* ---------------------------------------------------------------- the parts of every list (chapter 5) */

/* A dot before a name: green, amber, red or grey, as the progress page. Its text names the state. */
.dot { display: inline-block; flex: none; width: 10px; height: 10px; border-radius: 50%; background: var(--muted); cursor: default; }
.dot:focus { outline: none; }
.dot:focus-visible { outline: 3px solid var(--focus); outline-offset: 2px; }
.dot-ok { background: var(--ok); }
.dot-warn { background: var(--warn); }
.dot-bad { background: var(--bad); }
.dot-off { background: var(--muted); opacity: 0.7; }
/* A run in progress: green, with a ring that grows and fades. */
.dot-run { background: var(--ok); box-shadow: 0 0 0 2px var(--surface), 0 0 0 4px var(--ok); animation: dot-ring 1.6s ease-in-out infinite; }
@keyframes dot-ring {
  0%, 100% { box-shadow: 0 0 0 2px var(--surface), 0 0 0 4px var(--ok); }
  50% { box-shadow: 0 0 0 2px var(--surface), 0 0 0 4px var(--ok-bg); }
}
.tip {
  position: fixed;
  z-index: 40;
  max-width: 20rem;
  padding: 6px 10px;
  border-radius: var(--radius-sm);
  background: var(--fg);
  color: var(--bg);
  font-size: 0.8rem;
  line-height: 1.4;
  pointer-events: none;
  overflow-wrap: anywhere;
}
.shield-mark { display: inline-flex; flex: none; color: var(--muted); }
.shield-mark .icon { width: 15px; height: 15px; }
.name-line { display: flex; align-items: center; gap: var(--s2); white-space: nowrap; }
.name-line .muted { white-space: normal; }
table.list td { vertical-align: middle; }
table.list td.name-cell { min-width: 10rem; }
/* The tables of the Access tab and of the Access part of a tool: the same columns for every tool. */
@media (min-width: 761px) {
  .access-tool table.list, .access-mission table.list { table-layout: fixed; }
  .access-tool table.list th:nth-child(1), .access-mission table.list th:nth-child(1) { width: 40%; }
  .access-tool table.list th:nth-child(2), .access-mission table.list th:nth-child(2) { width: 28%; }
}
th.menu-cell, td.menu-cell { width: 1%; text-align: right; white-space: nowrap; padding-top: 2px; padding-bottom: 2px; }
.card-head-end { display: flex; flex-wrap: wrap; align-items: center; gap: var(--s2); }
.card-head a.button.new-button, .card-head button.new-button { margin: 0; min-height: 36px; padding: 6px 14px; }
button.row-menu-button {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-height: 32px;
  min-width: 32px;
  padding: 4px;
  margin: 0;
  background: transparent;
  border-color: transparent;
  color: var(--muted);
}
button.row-menu-button .icon { width: 20px; height: 20px; }
button.row-menu-button:hover, button.row-menu-button[aria-expanded="true"] { background: var(--panel); border-color: var(--line); color: var(--fg); }
.row-menu {
  position: fixed;
  z-index: 30;
  min-width: 12rem;
  padding: var(--s1);
  background: var(--surface);
  border: 1px solid var(--line-strong);
  border-radius: var(--radius-sm);
  box-shadow: 0 6px 24px rgba(10, 12, 18, 0.18);
}
.row-menu button.menu-item {
  display: block;
  width: 100%;
  min-height: 0;
  margin: 0;
  padding: 7px 12px;
  text-align: left;
  background: transparent;
  border: none;
  border-radius: 6px;
  color: var(--fg);
  font-weight: 500;
  white-space: nowrap;
}
.row-menu button.menu-item:hover, .row-menu button.menu-item:focus { background: var(--panel); outline: none; }
.row-menu button.menu-item:focus-visible { outline: 2px solid var(--focus); outline-offset: -2px; }
.row-menu button.menu-item.danger { color: var(--bad); }
.row-menu button.menu-item.danger:hover, .row-menu button.menu-item.danger:focus { background: var(--bad-bg); }
.menu-sep { height: 1px; margin: var(--s1) 0; background: var(--line); }
dialog.dialog {
  width: min(36rem, calc(100vw - 32px));
  max-height: calc(100vh - 48px);
  overflow: auto;
  padding: var(--s5);
  border: 1px solid var(--line);
  border-radius: var(--radius);
  background: var(--surface);
  color: var(--fg);
  box-shadow: 0 12px 40px rgba(10, 12, 18, 0.25);
}
dialog.dialog::backdrop { background: rgba(10, 12, 18, 0.5); }
.dialog h2 { margin: 0 0 var(--s4); }
.dialog .field { margin-bottom: var(--s3); }
.dialog ul.facts { margin-top: 0; }
.dialog-actions { display: flex; flex-wrap: wrap; justify-content: flex-end; gap: var(--s2); margin-top: var(--s4); }
.dialog-actions button { margin: 0; }
.dialog-error:empty { display: none; }
/* The layers of a shared mission: one row each, with its box, its name and its size. */
ul.layers { list-style: none; margin: 0 0 var(--s3); padding: 0; border: 1px solid var(--line); border-radius: var(--radius-sm); }
ul.layers > li { display: flex; flex-wrap: wrap; align-items: baseline; justify-content: space-between; gap: var(--s1) var(--s3); padding: var(--s2) var(--s3); border-top: 1px solid var(--line); }
ul.layers > li:first-child { border-top: none; }
ul.layers label { font-weight: 600; }
ul.layers .layer-size { color: var(--muted); font-size: 0.85rem; }
ul.layers > li.absent label { color: var(--muted); font-weight: 500; }
.summary-line { display: flex; flex-wrap: wrap; align-items: center; gap: var(--s1) var(--s3); margin: 0 0 var(--s3); font-size: 0.9rem; }
.summary-line .dot { margin-right: calc(-1 * var(--s1)); }
.summary-line .status-word { font-weight: 600; }

@media (max-width: 600px) {
  main { padding: var(--s4) var(--s3) var(--s6); }
  /* The page of a mission shows its description. The list leaves it out on a small screen. */
  .mission-list th:nth-child(2), .mission-list td:nth-child(2) { display: none; }
  table.list td.name-cell { min-width: 0; }
  /* The headers and long names wrap, so the menu column stays inside a narrow window. */
  table.list th { white-space: normal; }
  table.list .name-line { white-space: normal; gap: var(--s1); }
  table.list .name-line > * { flex: none; }
  table.list .name-line > a, table.list .name-line > span:not(.dot):not(.shield-mark) { flex: 0 1 auto; min-width: 0; overflow-wrap: anywhere; }
  section.card, .wizard section.card.step { padding: var(--s4); }
  .progress .label { font-size: 0.7rem; }
  .step-title { font-size: 1.3rem; }
  .choice-panel { padding-left: 0; }
  th, td { padding: var(--s1) 6px; }
}
@media (prefers-reduced-motion: reduce) {
  * { transition: none !important; }
  .dot-run { animation: none; }
  .spinner { animation: none; border-top-color: var(--line-strong); }
}
`;
