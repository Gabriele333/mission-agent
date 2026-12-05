/**
 * Browser code shared by both pages. It builds every node with `createElement` and sets text
 * with `textContent` only (§J.3). It is a classic script that defines one global, `MA`.
 * The text below is JavaScript, not TypeScript, and has no backtick.
 */
export const COMMON_JS = `'use strict';
(function () {
  // Properties that el() sets directly on the node. Every other key is refused, so data can never
  // become an attribute such as an event handler.
  const PROPS = new Set([
    'id', 'type', 'name', 'value', 'placeholder', 'min', 'max', 'step', 'rows', 'title',
    'disabled', 'checked', 'readOnly', 'autocomplete', 'htmlFor', 'spellcheck', 'colSpan', 'selected', 'open',
    'tabIndex', 'hidden', 'alt', 'accept',
  ]);

  // The only outside links: a chat in Telegram, with or without a start code of six digits.
  const TELEGRAM_LINK = /^https:[/][/]t[.]me[/][A-Za-z0-9_]{5,32}([?]start=[0-9]{6})?$/;
  // The progress page of an update links back to the dashboard of the new harness, which answers
  // on another port of this computer, with the access token of its start.
  const LOCAL_PAGE_LINK = /^http:[/][/]127[.]0[.]0[.]1:[0-9]{1,5}[/](dashboard|settings)([?]token=[A-Za-z0-9_-]{1,200})?$/;
  // The outside pages that a guide of the Settings page links to. Each one opens in a new tab and
  // gets no address of this page. No other outside address is allowed.
  const GUIDE_LINKS = [
    'https://console.cloud.google.com/',
    'https://myaccount.google.com/permissions',
    'https://developer.x.com/',
  ];

  /** Builds one element. props.text sets textContent, props.on adds listeners, props.attrs sets aria-, data-, role and inputmode attributes. */
  function el(tag, props, children) {
    const node = document.createElement(tag);
    const p = props || {};
    for (const key of Object.keys(p)) {
      const v = p[key];
      if (v === undefined || v === null) continue;
      if (key === 'text') node.textContent = String(v);
      else if (key === 'className') node.className = String(v);
      else if (key === 'src') {
        const src = String(v);
        if (src.charAt(0) === '/' && src.charAt(1) !== '/') {
          node.setAttribute('src', src);
        } else {
          throw new Error('el(): an outside image is not allowed');
        }
      } else if (key === 'href') {
        // Links inside these pages, links to a Telegram chat, and the few outside pages of a guide.
        // An outside link opens in a new tab and sends no address of this page. A Telegram link holds
        // a user name and at most a code of six digits.
        const href = String(v);
        if (href.charAt(0) === '/' || href.charAt(0) === '#') {
          node.setAttribute('href', href);
        } else if (LOCAL_PAGE_LINK.test(href)) {
          node.setAttribute('href', href);
          node.setAttribute('rel', 'noreferrer');
        } else if (TELEGRAM_LINK.test(href) || GUIDE_LINKS.indexOf(href) !== -1) {
          node.setAttribute('href', href);
          node.setAttribute('target', '_blank');
          node.setAttribute('rel', 'noopener noreferrer');
        } else {
          throw new Error('el(): an outside link is not allowed');
        }
      } else if (key === 'on') {
        for (const ev of Object.keys(v)) node.addEventListener(ev, v[ev]);
      } else if (key === 'attrs') {
        for (const name of Object.keys(v)) {
          if (!/^(aria|data)-[a-z-]+$/.test(name) && name !== 'role' && name !== 'inputmode') throw new Error('el(): attribute not allowed: ' + name);
          node.setAttribute(name, String(v[name]));
        }
      } else if (PROPS.has(key)) {
        node[key] = v;
      } else {
        throw new Error('el(): property not allowed: ' + key);
      }
    }
    append(node, children);
    return node;
  }

  /** Appends children: nodes, texts and numbers, in lists that may be nested. Empty values are skipped. */
  function append(node, children) {
    if (children === undefined || children === null || children === false) return node;
    if (Array.isArray(children)) {
      for (const c of children) append(node, c);
      return node;
    }
    node.appendChild(typeof children === 'string' || typeof children === 'number' ? document.createTextNode(String(children)) : children);
    return node;
  }

  function clearOnly(node) {
    while (node.firstChild) node.removeChild(node.firstChild);
  }

  function clear(node) {
    clearOnly(node);
    syncInfo();
  }

  /** Replaces the content of a node. Closes any info panel whose button left the document. */
  function replace(node, children) {
    clearOnly(node);
    append(node, children);
    syncInfo();
  }

  let onUnauthorized = null;

  /**
   * Calls a route of the harness. Resolves with { ok, status, data }, where data is JSON or text.
   * options.sendAsIs sends the body as it is, such as a file the user chose. The browser then reads
   * the file itself, and the page holds no copy of it. options.contentType names its type, such as
   * application/zip. The default is JSON.
   * options.file returns an answer that is a file as file (a Blob), with its headers.
   */
  async function api(method, path, body, options) {
    const o = options || {};
    const init = { method: method, headers: {}, credentials: 'same-origin', cache: 'no-store' };
    if (body !== undefined) {
      init.headers['Content-Type'] = o.contentType || 'application/json';
      init.body = o.sendAsIs ? body : JSON.stringify(body);
    }
    let res;
    try {
      res = await fetch(path, init);
    } catch (err) {
      lostConnection();
      return { ok: false, status: 0, data: 'The harness does not answer. It may have stopped.' };
    }
    if (o.file && res.ok) {
      try {
        return { ok: true, status: res.status, data: null, file: await res.blob(), headers: res.headers };
      } catch (err) {
        return { ok: false, status: 0, data: 'The file from the harness could not be read.' };
      }
    }
    const type = res.headers.get('Content-Type') || '';
    let data;
    try {
      data = type.indexOf('application/json') === 0 ? await res.json() : await res.text();
    } catch (err) {
      data = null;
    }
    if (res.status === 401) {
      stopWatching();
      if (onUnauthorized) onUnauthorized();
    }
    return { ok: res.ok, status: res.status, data: data };
  }

  /** The text of an error answer. */
  function errorText(r) {
    if (r.data && typeof r.data === 'object' && typeof r.data.error === 'string') return r.data.error;
    if (typeof r.data === 'string' && r.data !== '') return r.data;
    return 'The request failed with status ' + r.status + '.';
  }

  // ------------------------------------------------------------ the connection to the harness (§J.3)

  // An open page asks the harness every few seconds whether it answers. When it does not, the page
  // shows one line and asks more often. When it answers again, the page reads its data again.
  // window.MA_TIMING changes the times, for tests only.
  const TIMING = window.MA_TIMING || {};
  const PING_MS = TIMING.pingMs || 4000;
  const RETRY_MS = TIMING.retryMs || 2000;
  const conn = { watching: false, offline: false, stopped: false, timer: null, onBack: null, line: null };

  /** The line that says that the agent is not answering. A page puts it at its top. It is empty while the agent answers. */
  function connectionLine() {
    if (conn.line === null) conn.line = el('div', { attrs: { 'aria-live': 'polite' } });
    return conn.line;
  }

  function showOffline() {
    const line = connectionLine();
    line.className = 'banner warn';
    line.setAttribute('role', 'status');
    replace(line, [el('strong', { text: 'The agent is not answering. ' }), 'It may be restarting. This page tries again every few seconds, and goes on by itself when the agent is back.']);
  }

  function showOnline() {
    const line = connectionLine();
    line.className = '';
    line.removeAttribute('role');
    clear(line);
  }

  function schedule(ms) {
    if (conn.timer !== null) clearTimeout(conn.timer);
    conn.timer = conn.stopped ? null : setTimeout(ping, ms);
  }

  /** A request failed because nothing answered. */
  function lostConnection() {
    if (!conn.watching || conn.stopped) return;
    if (!conn.offline) {
      conn.offline = true;
      showOffline();
    }
    schedule(RETRY_MS);
  }

  async function ping() {
    conn.timer = null;
    if (conn.stopped) return;
    let res = null;
    try {
      res = await fetch('/api/ping', { method: 'GET', credentials: 'same-origin', cache: 'no-store' });
    } catch (err) {
      res = null;
    }
    if (conn.stopped) return;
    if (res !== null && res.status === 401) {
      stopWatching();
      showOnline();
      if (onUnauthorized) onUnauthorized();
      return;
    }
    if (res === null || !res.ok) {
      // Nothing answers, or something that is not this harness answers, such as a start in progress.
      if (!conn.offline) {
        conn.offline = true;
        showOffline();
      }
      schedule(RETRY_MS);
      return;
    }
    const wasOffline = conn.offline;
    conn.offline = false;
    schedule(PING_MS);
    if (wasOffline) {
      showOnline();
      if (conn.onBack) conn.onBack();
    }
  }

  /** Starts the watch of the connection. onBack is called when the harness answers again after it did not. */
  function watchConnection(onBack) {
    conn.onBack = onBack || null;
    if (conn.watching) return;
    conn.watching = true;
    conn.stopped = false;
    schedule(PING_MS);
  }

  function stopWatching() {
    conn.stopped = true;
    if (conn.timer !== null) clearTimeout(conn.timer);
    conn.timer = null;
  }

  function pad(n) {
    return n < 10 ? '0' + n : String(n);
  }

  /** A time in the local time zone, as 2026-11-25 14:05. */
  function time(iso) {
    if (!iso) return '';
    const d = new Date(iso);
    if (isNaN(d.getTime())) return String(iso);
    return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()) + ' ' + pad(d.getHours()) + ':' + pad(d.getMinutes());
  }

  /** A length of time in words, such as 3 h 20 min. */
  function duration(ms) {
    if (typeof ms !== 'number' || !isFinite(ms)) return '';
    if (ms <= 0) return 'now';
    const min = Math.round(ms / 60000);
    if (min < 1) return 'less than a minute';
    if (min < 60) return min + ' min';
    const h = Math.floor(min / 60);
    const rest = min % 60;
    if (h < 48) return h + ' h' + (rest > 0 ? ' ' + rest + ' min' : '');
    return Math.floor(h / 24) + ' days';
  }

  function usd(n) {
    if (typeof n !== 'number' || !isFinite(n)) return '';
    return '$' + (n >= 1 ? n.toFixed(2) : n.toFixed(4));
  }

  function bytes(n) {
    if (typeof n !== 'number') return '';
    if (n < 1024) return n + ' B';
    if (n < 1024 * 1024) return (n / 1024).toFixed(1) + ' KB';
    return (n / (1024 * 1024)).toFixed(1) + ' MB';
  }

  /** Whether a file the user chose starts with the signature of a zip file. Only its first four bytes are read. */
  async function isZipFile(file) {
    try {
      const head = new Uint8Array(await file.slice(0, 4).arrayBuffer());
      return head.length === 4 && head[0] === 0x50 && head[1] === 0x4b && head[2] === 0x03 && head[3] === 0x04;
    } catch (err) {
      return false;
    }
  }

  /** Sends a shared file the user chose to a route, as it is: as a zip file, or as JSON of the older form. */
  async function sendFile(path, file) {
    const zip = await isZipFile(file);
    return api('POST', path, file, { sendAsIs: true, contentType: zip ? 'application/zip' : 'application/json' });
  }

  function number(n) {
    return typeof n === 'number' ? n.toLocaleString('en-US') : '';
  }

  const SVG = 'http://www.w3.org/2000/svg';

  /**
   * Draws a QR code from its rows of '0' and '1', as one SVG image. Dark squares on white in both
   * themes, with a quiet zone of four squares on each side, so a phone can read it. label is the
   * text for a screen reader. The colours are SVG attributes, not style.
   */
  function qr(rows, label) {
    const n = rows.length;
    const size = n + 8;
    const svg = document.createElementNS(SVG, 'svg');
    svg.setAttribute('class', 'qr');
    svg.setAttribute('viewBox', '0 0 ' + size + ' ' + size);
    svg.setAttribute('role', 'img');
    svg.setAttribute('aria-label', String(label));
    svg.setAttribute('shape-rendering', 'crispEdges');
    const back = document.createElementNS(SVG, 'rect');
    back.setAttribute('width', String(size));
    back.setAttribute('height', String(size));
    back.setAttribute('fill', '#ffffff');
    svg.appendChild(back);
    let d = '';
    for (let y = 0; y < n; y++) {
      const row = String(rows[y]);
      if (row.length !== n || !/^[01]+$/.test(row)) throw new Error('qr(): the rows are not a square of 0 and 1');
      for (let x = 0; x < n; x++) if (row.charAt(x) === '1') d += 'M' + (x + 4) + ' ' + (y + 4) + 'h1v1h-1z';
    }
    const dark = document.createElementNS(SVG, 'path');
    dark.setAttribute('d', d);
    dark.setAttribute('fill', '#000000');
    svg.appendChild(dark);
    return svg;
  }

  /** Copies a text to the clipboard. Returns false when the browser refuses. */
  async function copy(text) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch (err) {
      return false;
    }
  }

  /**
   * Gives the browser a file to save, such as a shared mission or a CSV file. The content is a text
   * or a Blob that the harness sent. Nothing is loaded from elsewhere.
   */
  function download(name, content, type) {
    const blob = new Blob([content], { type: type || 'application/octet-stream' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.setAttribute('href', url);
    a.setAttribute('download', String(name));
    if (document.body) document.body.appendChild(a);
    if (typeof a.click === 'function') a.click();
    if (a.parentNode) a.parentNode.removeChild(a);
    setTimeout(function () { URL.revokeObjectURL(url); }, 30000);
    return url;
  }

  // ------------------------------------------------------------ theme and avatar

  /** Applies the chosen theme to the page root without reloading. */
  function applyTheme(theme) {
    const root = document.documentElement;
    if (!root || typeof root.setAttribute !== 'function') return;
    if (theme === 'light' || theme === 'dark') root.setAttribute('data-theme', theme);
    else if (typeof root.removeAttribute === 'function') root.removeAttribute('data-theme');
  }

  const SHAPES = { circle: true, square: true, squircle: true };
  const AVATAR_SIZES = { sm: 'avatar-sm', md: 'avatar-md', lg: 'avatar-lg' };

  /**
   * Draws the agent's logo at a given size with its shape class.
   * With no logo, it draws the first letter of the agent's name on a tile in the accent colour.
   * For squircle, an outer clipped wrapper with 1 px padding draws the thin ring in --line-strong.
   * options: { name, logoUrl, shape, size, alt }.
   */
  function avatar(options) {
    const o = options || {};
    const shape = SHAPES[o.shape] ? o.shape : 'circle';
    const sizeCls = AVATAR_SIZES[o.size] || 'avatar-md';
    const trimmed = typeof o.name === 'string' ? o.name.trim() : '';
    const letter = trimmed ? trimmed.charAt(0).toUpperCase() : 'A';
    const cls = 'avatar shape-' + shape + ' ' + sizeCls;
    const tile = el('span', { className: cls });
    if (typeof o.size === 'number' && o.size > 0 && tile.style) {
      tile.style.width = o.size + 'px';
      tile.style.height = o.size + 'px';
    }
    const target = shape === 'squircle' ? el('span', { className: 'avatar-inner shape-squircle' }) : tile;
    if (target !== tile) tile.appendChild(target);
    function showLetter() {
      const attrs = o.alt ? { role: 'img', 'aria-label': String(o.alt) } : { 'aria-hidden': 'true' };
      replace(target, el('span', { className: 'avatar-letter', text: letter, attrs: attrs }));
    }
    if (typeof o.logoUrl === 'string' && o.logoUrl.charAt(0) === '/' && o.logoUrl.charAt(1) !== '/') {
      const img = el('img', {
        src: o.logoUrl,
        alt: o.alt ? String(o.alt) : '',
        on: { error: showLetter },
      });
      target.appendChild(img);
    } else {
      showLetter();
    }
    return tile;
  }

  // ------------------------------------------------------------ brand and fallback icons

  // Fixed SVG path data for Library items and the Dashboard Library card.
  // Brand icon shapes come from Simple Icons (CC0), except the four-colour Google "G".
  const ITEM_ICONS = {
    google: {
      viewBox: '0 0 24 24',
      brand: true,
      paths: [
        { fill: '#4285F4', d: 'M22.56 12.25c0-.78-.07-1.53-.2-2.25H12v4.26h5.92c-.26 1.37-1.04 2.53-2.21 3.31v2.77h3.57c2.08-1.92 3.28-4.74 3.28-8.09z' },
        { fill: '#34A853', d: 'M12 23c2.97 0 5.46-.98 7.28-2.66l-3.57-2.77c-.98.66-2.23 1.06-3.71 1.06-2.86 0-5.29-1.93-6.16-4.53H2.18v2.84C3.99 20.53 7.7 23 12 23z' },
        { fill: '#FBBC05', d: 'M5.84 14.09c-.22-.66-.35-1.36-.35-2.09s.13-1.43.35-2.09V7.07H2.18C1.43 8.55 1 10.22 1 12s.43 3.45 1.18 4.93l2.85-2.22.81-.62z' },
        { fill: '#EA4335', d: 'M12 5.38c1.62 0 3.06.56 4.21 1.64l3.15-3.15C17.45 2.09 14.97 1 12 1 7.7 1 3.99 3.47 2.18 7.07l3.66 2.84c.87-2.6 3.3-4.53 6.16-4.53z' },
      ],
    },
    gmail: {
      viewBox: '0 0 24 24',
      brand: true,
      paths: [{ fill: '#EA4335', d: 'M24 5.457v13.909c0 .904-.732 1.636-1.636 1.636h-3.819V11.73L12 16.64l-6.545-4.91v9.273H1.636A1.636 1.636 0 0 1 0 19.366V5.457c0-2.023 2.309-3.178 3.927-1.964L5.455 4.64 12 9.548l6.545-4.91 1.528-1.145C21.69 2.28 24 3.434 24 5.457z' }],
    },
    calendar: {
      viewBox: '0 0 24 24',
      brand: true,
      paths: [{ fill: '#4285F4', d: 'M18.316 5.684H24v12.632h-5.684V5.684zM5.684 24h12.632v-5.684H5.684V24zM18.316 5.684V0H1.895A1.894 1.894 0 0 0 0 1.895v16.421h5.684V5.684h12.632zm-7.207 6.25v-.065c.272-.144.5-.349.687-.617s.279-.595.279-.982c0-.379-.099-.72-.3-1.025a2.05 2.05 0 0 0-.832-.714 2.703 2.703 0 0 0-1.197-.257c-.6 0-1.094.156-1.481.467-.386.311-.65.671-.793 1.078l1.085.452c.086-.249.224-.461.413-.633.189-.172.445-.257.767-.257.33 0 .602.088.816.264a.86.86 0 0 1 .322.703c0 .33-.12.589-.36.778-.24.19-.535.284-.886.284h-.567v1.085h.633c.407 0 .748.109 1.02.327.272.218.407.499.407.843 0 .336-.129.614-.387.832s-.565.327-.924.327c-.351 0-.651-.103-.897-.311-.248-.208-.422-.502-.521-.881l-1.096.452c.178.616.505 1.082.977 1.401.472.319.984.478 1.538.477a2.84 2.84 0 0 0 1.293-.291c.382-.193.684-.458.902-.794.218-.336.327-.72.327-1.149 0-.429-.115-.797-.344-1.105a2.067 2.067 0 0 0-.881-.689zm2.093-1.931l.602.913L15 10.045v5.744h1.187V8.446h-.827l-2.158 1.557zM22.105 0h-3.289v5.184H24V1.895A1.894 1.894 0 0 0 22.105 0zm-3.289 23.5l4.684-4.684h-4.684V23.5zM0 22.105C0 23.152.848 24 1.895 24h3.289v-5.184H0v3.289z' }],
    },
    drive: {
      viewBox: '0 0 24 24',
      brand: true,
      paths: [{ fill: '#4285F4', d: 'M12.01 1.485c-2.082 0-3.754.02-3.743.047.01.02 1.708 3.001 3.774 6.62l3.76 6.574h3.76c2.081 0 3.753-.02 3.742-.047-.005-.02-1.708-3.001-3.775-6.62l-3.76-6.574zm-4.76 1.73a789.828 789.861 0 0 0-3.63 6.319L0 15.868l1.89 3.298 1.885 3.297 3.62-6.335 3.618-6.33-1.88-3.287C8.1 4.704 7.255 3.22 7.25 3.214zm2.259 12.653-.203.348c-.114.198-.96 1.672-1.88 3.287a423.93 423.948 0 0 1-1.698 2.97c-.01.026 3.24.042 7.222.042h7.244l1.796-3.157c.992-1.734 1.85-3.23 1.906-3.323l.104-.167h-7.249z' }],
    },
    x: {
      viewBox: '0 0 24 24',
      brand: false,
      paths: [{ fill: 'currentColor', d: 'M14.234 10.162 22.977 0h-2.072l-7.591 8.824L7.251 0H.258l9.168 13.343L.258 24H2.33l8.016-9.318L16.749 24h6.993zm-2.837 3.299-.929-1.329L3.076 1.56h3.182l5.965 8.532.929 1.329 7.754 11.09h-3.182z' }],
    },
    telegram: {
      viewBox: '0 0 24 24',
      brand: true,
      paths: [{ fill: '#26A5E4', d: 'M11.944 0A12 12 0 0 0 0 12a12 12 0 0 0 12 12 12 12 0 0 0 12-12A12 12 0 0 0 12 0a12 12 0 0 0-.056 0zm4.962 7.224c.1-.002.321.023.465.14a.506.506 0 0 1 .171.325c.016.093.036.306.02.472-.18 1.898-.962 6.502-1.36 8.627-.168.9-.499 1.201-.82 1.23-.696.065-1.225-.46-1.9-.902-1.056-.693-1.653-1.124-2.678-1.8-1.185-.78-.417-1.21.258-1.91.177-.184 3.247-2.977 3.307-3.23.007-.032.014-.15-.056-.212s-.174-.041-.249-.024c-.106.024-1.793 1.14-5.061 3.345-.48.33-.913.49-1.302.48-.428-.008-1.252-.241-1.865-.44-.752-.245-1.349-.374-1.297-.789.027-.216.325-.437.893-.663 3.498-1.524 5.83-2.529 6.998-3.014 3.332-1.386 4.025-1.627 4.476-1.635z' }],
    },
    claude: {
      viewBox: '0 0 24 24',
      brand: true,
      paths: [{ fill: '#D97757', d: 'm4.7144 15.9555 4.7174-2.6471.079-.2307-.079-.1275h-.2307l-.7893-.0486-2.6956-.0729-2.3375-.0971-2.2646-.1214-.5707-.1215-.5343-.7042.0546-.3522.4797-.3218.686.0608 1.5179.1032 2.2767.1578 1.6514.0972 2.4468.255h.3886l.0546-.1579-.1336-.0971-.1032-.0972L6.973 9.8356l-2.55-1.6879-1.3356-.9714-.7225-.4918-.3643-.4614-.1578-1.0078.6557-.7225.8803.0607.2246.0607.8925.686 1.9064 1.4754 2.4893 1.8336.3643.3035.1457-.1032.0182-.0728-.164-.2733-1.3539-2.4467-1.445-2.4893-.6435-1.032-.17-.6194c-.0607-.255-.1032-.4674-.1032-.7285L6.287.1335 6.6997 0l.9957.1336.419.3642.6192 1.4147 1.0018 2.2282 1.5543 3.0296.4553.8985.2429.8318.091.255h.1579v-.1457l.1275-1.706.2368-2.0947.2307-2.6957.0789-.7589.3764-.9107.7468-.4918.5828.2793.4797.686-.0668.4433-.2853 1.8517-.5586 2.9021-.3643 1.9429h.2125l.2429-.2429.9835-1.3053 1.6514-2.0643.7286-.8196.85-.9046.5464-.4311h1.0321l.759 1.1293-.34 1.1657-1.0625 1.3478-.8804 1.1414-1.2628 1.7-.7893 1.36.0729.1093.1882-.0183 2.8535-.607 1.5421-.2794 1.8396-.3157.8318.3886.091.3946-.3278.8075-1.967.4857-2.3072.4614-3.4364.8136-.0425.0304.0486.0607 1.5482.1457.6618.0364h1.621l3.0175.2247.7892.522.4736.6376-.079.4857-1.2142.6193-1.6393-.3886-3.825-.9107-1.3113-.3279h-.1822v.1093l1.0929 1.0686 2.0035 1.8092 2.5075 2.3314.1275.5768-.3218.4554-.34-.0486-2.2039-1.6575-.85-.7468-1.9246-1.621h-.1275v.17l.4432.6496 2.3436 3.5214.1214 1.0807-.17.3521-.6071.2125-.6679-.1214-1.3721-1.9246L14.38 17.959l-1.1414-1.9428-.1397.079-.674 7.2552-.3156.3703-.7286.2793-.6071-.4614-.3218-.7468.3218-1.4753.3886-1.9246.3157-1.53.2853-1.9004.17-.6314-.0121-.0425-.1397.0182-1.4328 1.9672-2.1796 2.9446-1.7243 1.8456-.4128.164-.7164-.3704.0667-.6618.4008-.5889 2.386-3.0357 1.4389-1.882.929-1.0868-.0062-.1579h-.0546l-6.3385 4.1164-1.1293.1457-.4857-.4554.0608-.7467.2307-.2429 1.9064-1.3114Z' }],
    },
    mcp: {
      viewBox: '0 0 24 24',
      brand: false,
      paths: [{ fill: 'currentColor', d: 'M13.85 0a4.16 4.16 0 0 0-2.95 1.217L1.456 10.66a.835.835 0 0 0 0 1.18.835.835 0 0 0 1.18 0l9.442-9.442a2.49 2.49 0 0 1 3.541 0 2.49 2.49 0 0 1 0 3.541L8.59 12.97l-.1.1a.835.835 0 0 0 0 1.18.835.835 0 0 0 1.18 0l.1-.098 7.03-7.034a2.49 2.49 0 0 1 3.542 0l.049.05a2.49 2.49 0 0 1 0 3.54l-8.54 8.54a1.96 1.96 0 0 0 0 2.755l1.753 1.753a.835.835 0 0 0 1.18 0 .835.835 0 0 0 0-1.18l-1.753-1.753a.266.266 0 0 1 0-.394l8.54-8.54a4.185 4.185 0 0 0 0-5.9l-.05-.05a4.16 4.16 0 0 0-2.95-1.218c-.2 0-.401.02-.6.048a4.17 4.17 0 0 0-1.17-3.552A4.16 4.16 0 0 0 13.85 0m0 3.333a.84.84 0 0 0-.59.245L6.275 10.56a4.186 4.186 0 0 0 0 5.902 4.186 4.186 0 0 0 5.902 0L19.16 9.48a.835.835 0 0 0 0-1.18.835.835 0 0 0-1.18 0l-6.985 6.984a2.49 2.49 0 0 1-3.54 0 2.49 2.49 0 0 1 0-3.54l6.983-6.985a.835.835 0 0 0 0-1.18.84.84 0 0 0-.59-.245' }],
    },
    credentials: {
      viewBox: '0 0 24 24',
      line: true,
      brand: false,
      d: 'M7.5 12a3.5 3.5 0 1 0 0 7a3.5 3.5 0 1 0 0-7Z M10 13l9-9 M16 7l2.5 2.5 M13.5 9.5l2 2',
    },
    tool: {
      viewBox: '0 0 24 24',
      line: true,
      brand: false,
      d: 'M14.5 4.2a4 4 0 0 0-4.8 5.3L4.3 14.9a1.9 1.9 0 0 0 2.7 2.7l5.4-5.4a4 4 0 0 0 5.3-4.8l-2.5 2.5l-2.4-.6l-.6-2.4Z',
    },
    skill: {
      viewBox: '0 0 24 24',
      line: true,
      brand: false,
      d: 'M6 3.5h9l3.5 3.5v13.5H6Z M15 3.5V7h3.5 M9 11h6 M9 14.5h6 M9 18h3.5',
    },
  };

  /** Chooses the icon key for any Library item from its kind and id. */
  function iconKey(kind, id) {
    if (kind === 'google') return 'google';
    if (kind === 'x') return 'x';
    if (kind === 'telegram') return 'telegram';
    if (kind === 'login') return 'claude';
    if (kind === 'credentials') return 'credentials';
    if (kind === 'mcp') return 'mcp';
    if (kind === 'skill') return 'skill';
    const raw = String(id || '');
    const bare = raw.indexOf('tool:') === 0 ? raw.slice(5) : raw;
    if (bare.indexOf('gmail_') === 0) return 'gmail';
    if (bare.indexOf('calendar_') === 0) return 'calendar';
    if (bare.indexOf('drive_') === 0) return 'drive';
    if (bare.indexOf('x_posts_') === 0) return 'x';
    if (bare.indexOf('mcp_') === 0) return 'mcp';
    return 'tool';
  }

  /** Whether the chosen icon has fixed brand colours and should sit on a fixed neutral tile. */
  function isBrandIcon(kind, id) {
    const spec = ITEM_ICONS[iconKey(kind, id)];
    return !!(spec && spec.brand);
  }

  /** Builds a decorative SVG icon for a Library item or the Dashboard Library card. */
  function itemIcon(kind, id, options) {
    const o = options || {};
    const key = iconKey(kind, id);
    const spec = ITEM_ICONS[key] || ITEM_ICONS.tool;
    const svg = document.createElementNS(SVG, 'svg');
    const cls = 'item-icon' + (o.className ? ' ' + o.className : '');
    svg.setAttribute('class', cls);
    svg.setAttribute('viewBox', spec.viewBox);
    svg.setAttribute('aria-hidden', 'true');
    svg.setAttribute('data-icon', key);
    if (spec.line) {
      svg.setAttribute('fill', 'none');
      svg.setAttribute('stroke', 'currentColor');
      svg.setAttribute('stroke-width', '1.8');
      svg.setAttribute('stroke-linecap', 'round');
      svg.setAttribute('stroke-linejoin', 'round');
      const p = document.createElementNS(SVG, 'path');
      p.setAttribute('d', spec.d);
      svg.appendChild(p);
    } else {
      for (const part of spec.paths) {
        const p = document.createElementNS(SVG, 'path');
        p.setAttribute('d', part.d);
        p.setAttribute('fill', part.fill);
        svg.appendChild(p);
      }
    }
    return svg;
  }

  // ------------------------------------------------------------ info control

  // Rule for MA.info:
  // Always stays visible: an error, a warning, the state of something, a step the user must take,
  // the label of a field, and what a button that deletes or sends something will do.
  // Goes into MA.info: how something works, where data comes from, the same action as a terminal
  // command, defaults and allowed ranges, and background.

  let infoSeq = 0;
  let openInfo = null;

  function infoHost() {
    return document.body || document.getElementById('app');
  }

  function detachNode(node) {
    const p = node && (node.parentNode || node.parent);
    if (p) p.removeChild(node);
  }

  function nodeInside(box, target) {
    for (let n = target; n; n = n.parentNode || n.parent) if (n === box) return true;
    return false;
  }

  function inDocument(node) {
    if (!node) return false;
    if (typeof node.isConnected === 'boolean') return node.isConnected;
    const appNode = document.getElementById('app');
    const crumbsNode = document.getElementById('crumbs');
    for (let n = node; n; n = n.parentNode || n.parent) {
      if (n === document.body || n === document.documentElement || n === appNode || n === crumbsNode) return true;
    }
    return false;
  }

  function syncInfo() {
    if (openInfo && !inDocument(openInfo.button)) closeInfo(false);
  }

  function placeInfo(panel, anchor) {
    if (!panel.style || typeof anchor.getBoundingClientRect !== 'function') return;
    const a = anchor.getBoundingClientRect();
    const w = panel.offsetWidth || 0;
    const h = panel.offsetHeight || 0;
    const vw = window.innerWidth || 0;
    const vh = window.innerHeight || 0;
    let left = a.left;
    if (vw > 0 && left + w > vw - 8) left = vw - w - 8;
    if (left < 8) left = 8;
    let top = a.bottom + 6;
    if (vh > 0 && top + h > vh - 8 && a.top - h - 6 >= 8) top = a.top - h - 6;
    panel.style.left = Math.round(left) + 'px';
    panel.style.top = Math.round(Math.max(8, top)) + 'px';
  }

  function closeInfo(returnFocus) {
    if (!openInfo) return;
    const cur = openInfo;
    openInfo = null;
    if (cur.closeTimer !== null) {
      clearTimeout(cur.closeTimer);
      cur.closeTimer = null;
    }
    detachNode(cur.panel);
    cur.button.removeAttribute('aria-describedby');
    cur.button.setAttribute('aria-expanded', 'false');
    if (returnFocus && typeof cur.button.focus === 'function') cur.button.focus({ preventScroll: true });
  }

  if (typeof document.addEventListener === 'function') {
    document.addEventListener('mousedown', function (ev) {
      if (openInfo && !nodeInside(openInfo.panel, ev.target) && !nodeInside(openInfo.button, ev.target)) {
        closeInfo(false);
      }
    }, true);
    document.addEventListener('keydown', function (ev) {
      if (ev && ev.key === 'Escape' && openInfo) {
        const pinned = openInfo.pinned;
        closeInfo(pinned);
      }
    });
  }
  if (typeof window.addEventListener === 'function') {
    window.addEventListener('resize', function () {
      if (openInfo) placeInfo(openInfo.panel, openInfo.button);
    });
    window.addEventListener('scroll', function () {
      if (openInfo) closeInfo(false);
    }, true);
  }

  /**
   * Builds a small round "i" button that reveals content in a floating tooltip panel.
   * Opens on hover, focus, and click or tap. A click pins it open until a click elsewhere or Escape.
   * Only one panel stays open at a time.
   */
  function info(content, options) {
    const o = options || {};
    infoSeq += 1;
    const panelId = 'info-panel-' + infoSeq;
    const label = typeof o.label === 'string' && o.label !== '' ? o.label : 'More information';
    const button = el('button', {
      type: 'button',
      className: 'info-button',
      attrs: { 'aria-label': label, 'aria-expanded': 'false' },
    }, el('span', { className: 'info-glyph', attrs: { 'aria-hidden': 'true' }, text: 'i' }));

    const panel = el('div', { id: panelId, className: 'info-panel', attrs: { role: 'tooltip' } }, content);

    function cancelClose() {
      if (openInfo && openInfo.button === button && openInfo.closeTimer !== null) {
        clearTimeout(openInfo.closeTimer);
        openInfo.closeTimer = null;
      }
    }

    function open(pinned) {
      if (openInfo && openInfo.button === button) {
        cancelClose();
        if (pinned) openInfo.pinned = true;
        placeInfo(panel, button);
        return;
      }
      closeInfo(false);
      const h = infoHost();
      if (h) h.appendChild(panel);
      button.setAttribute('aria-describedby', panelId);
      button.setAttribute('aria-expanded', 'true');
      openInfo = { button: button, panel: panel, pinned: !!pinned, closeTimer: null };
      placeInfo(panel, button);
    }

    function scheduleClose() {
      if (!openInfo || openInfo.button !== button || openInfo.pinned) return;
      cancelClose();
      openInfo.closeTimer = setTimeout(function () {
        if (openInfo && openInfo.button === button && !openInfo.pinned) closeInfo(false);
      }, 140);
    }

    button.addEventListener('mouseenter', function () { open(false); });
    button.addEventListener('mouseleave', scheduleClose);
    button.addEventListener('focus', function () { open(false); });
    button.addEventListener('blur', function () {
      if (openInfo && openInfo.button === button && !openInfo.pinned) closeInfo(false);
    });
    button.addEventListener('click', function (ev) {
      if (ev && typeof ev.stopPropagation === 'function') ev.stopPropagation();
      if (openInfo && openInfo.button === button && openInfo.pinned) closeInfo(false);
      else open(true);
    });
    button.addEventListener('keydown', function (ev) {
      if (ev && ev.key === 'Escape' && openInfo && openInfo.button === button) {
        if (typeof ev.preventDefault === 'function') ev.preventDefault();
        closeInfo(true);
      }
    });
    panel.addEventListener('mouseenter', cancelClose);
    panel.addEventListener('mouseleave', scheduleClose);
    panel.addEventListener('keydown', function (ev) {
      if (ev && ev.key === 'Escape' && openInfo && openInfo.button === button) {
        if (typeof ev.preventDefault === 'function') ev.preventDefault();
        closeInfo(true);
      }
    });

    return button;
  }

  // ------------------------------------------------------------ guide panel

  // A guide holds the detailed steps of one page, such as how to connect an account. One button at
  // the title of the page opens it in a panel at the right edge of the window. The panel is not
  // modal: the user reads a step and types in the page beside it. Only one guide is open at a time.
  // A click on the button of the open guide, its Close button, and Escape in the panel or on the
  // button close it. The Settings page closes it when its address changes.

  const GUIDE_PANEL_ID = 'guide-panel';
  let openGuideState = null;

  function guideHost() {
    return document.body || document.documentElement;
  }

  function markGuideOpen(on) {
    const root = document.documentElement;
    if (!root || typeof root.setAttribute !== 'function') return;
    if (on) root.setAttribute('data-guide', 'open');
    else if (typeof root.removeAttribute === 'function') root.removeAttribute('data-guide');
  }

  /** Closes the open guide. returnFocus gives the focus back to the button that opened it. */
  function closeGuide(returnFocus) {
    if (!openGuideState) return;
    const cur = openGuideState;
    openGuideState = null;
    detachNode(cur.panel);
    cur.button.setAttribute('aria-expanded', 'false');
    markGuideOpen(false);
    if (returnFocus && typeof cur.button.focus === 'function') cur.button.focus({ preventScroll: true });
  }

  /** The id of the open guide, or null. */
  function openGuideId() {
    return openGuideState ? openGuideState.id : null;
  }

  function openGuide(o, button, at) {
    closeGuide(false);
    closeInfo(false);
    const title = el('h2', { id: 'guide-title', tabIndex: -1, text: o.title });
    const close = el('button', { type: 'button', className: 'secondary guide-close', text: 'Close', attrs: { 'aria-label': 'Close the guide' } });
    const list = (typeof o.sections === 'function' ? o.sections() : o.sections) || [];
    const byId = {};
    const sections = list.filter(function (s) { return !!s; }).map(function (s) {
      const headingId = 'guide-h-' + s.id;
      const node = el('section', { className: 'guide-section', id: 'guide-s-' + s.id, attrs: { 'aria-labelledby': headingId } }, [
        el('h3', { id: headingId, text: s.title }),
      ].concat(s.body || []));
      byId[s.id] = node;
      return node;
    });
    const panel = el('aside', { id: GUIDE_PANEL_ID, className: 'guide-panel', attrs: { 'aria-labelledby': 'guide-title' } }, [
      el('div', { className: 'guide-head' }, [title, close]),
      el('div', { className: 'guide-body' }, sections),
    ]);
    close.addEventListener('click', function () { closeGuide(true); });
    panel.addEventListener('keydown', function (ev) {
      if (ev && ev.key === 'Escape') {
        if (typeof ev.preventDefault === 'function') ev.preventDefault();
        closeGuide(true);
      }
    });
    // The panel comes first in the body. Tab moves through it, then goes on into the page.
    const h = guideHost();
    if (h) {
      if (h.firstChild) h.insertBefore(panel, h.firstChild);
      else h.appendChild(panel);
    }
    openGuideState = { id: o.id, button: button, panel: panel };
    button.setAttribute('aria-expanded', 'true');
    markGuideOpen(true);
    if (typeof title.focus === 'function') title.focus({ preventScroll: true });
    const target = at ? byId[at] : null;
    if (target && typeof target.scrollIntoView === 'function') target.scrollIntoView({ block: 'start' });
  }

  /**
   * Builds the button that opens a guide. It looks like the round "i" button, and opens on a click,
   * or on Enter or Space, never on hover. o: { id, label, title, sections, at, text }.
   * sections is a list, or a function that returns it when the guide opens. Each section is
   * { id, title, body }, where body is a list of nodes. at names the section to scroll to, or is a
   * function that returns it. With text, the button is a quiet button with that text instead.
   */
  function guide(o) {
    const id = String(o.id);
    const glyph = el('span', { className: 'info-glyph', attrs: { 'aria-hidden': 'true' }, text: 'i' });
    const button = typeof o.text === 'string' && o.text !== ''
      ? el('button', { type: 'button', className: 'quiet guide-button guide-text', text: o.text, attrs: { 'aria-expanded': 'false', 'aria-controls': GUIDE_PANEL_ID, 'data-guide': id } })
      : el('button', { type: 'button', className: 'guide-button', attrs: { 'aria-label': o.label || o.title, 'aria-expanded': 'false', 'aria-controls': GUIDE_PANEL_ID, 'data-guide': id } }, glyph);
    // The page draws its parts again after a change. The new button of the open guide takes its place.
    if (openGuideState && openGuideState.id === id) {
      openGuideState.button = button;
      button.setAttribute('aria-expanded', 'true');
    }
    button.addEventListener('click', function (ev) {
      if (ev && typeof ev.stopPropagation === 'function') ev.stopPropagation();
      if (openGuideState && openGuideState.id === id) {
        closeGuide(false);
        return;
      }
      openGuide(Object.assign({}, o, { id: id }), button, typeof o.at === 'function' ? o.at() : o.at);
    });
    button.addEventListener('keydown', function (ev) {
      if (ev && ev.key === 'Escape' && openGuideState && openGuideState.id === id) {
        if (typeof ev.preventDefault === 'function') ev.preventDefault();
        closeGuide(true);
      }
    });
    return button;
  }

  window.MA = {
    el: el,
    append: append,
    clear: clear,
    replace: replace,
    api: api,
    errorText: errorText,
    time: time,
    duration: duration,
    usd: usd,
    bytes: bytes,
    isZipFile: isZipFile,
    sendFile: sendFile,
    number: number,
    copy: copy,
    qr: qr,
    download: download,
    applyTheme: applyTheme,
    avatar: avatar,
    iconKey: iconKey,
    isBrandIcon: isBrandIcon,
    itemIcon: itemIcon,
    info: info,
    closeInfo: closeInfo,
    guide: guide,
    closeGuide: closeGuide,
    openGuideId: openGuideId,
    setUnauthorized: function (fn) { onUnauthorized = fn; },
    connectionLine: connectionLine,
    watchConnection: watchConnection,
    stopWatching: stopWatching,
    offline: function () { return conn.offline; },
    isLocalPageLink: function (href) { return LOCAL_PAGE_LINK.test(String(href)); },
  };
})();
`;
