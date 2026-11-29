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
    'tabIndex', 'hidden',
  ]);

  // The only outside links: a chat in Telegram, with or without a start code of six digits.
  const TELEGRAM_LINK = /^https:[/][/]t[.]me[/][A-Za-z0-9_]{5,32}([?]start=[0-9]{6})?$/;
  // The progress page of an update links back to the dashboard of the new harness, which answers
  // on another port of this computer, with the access token of its start.
  const LOCAL_PAGE_LINK = /^http:[/][/]127[.]0[.]0[.]1:[0-9]{1,5}[/](dashboard|settings)([?]token=[A-Za-z0-9_-]{1,200})?$/;

  /** Builds one element. props.text sets textContent, props.on adds listeners, props.attrs sets aria-, data-, role and inputmode attributes. */
  function el(tag, props, children) {
    const node = document.createElement(tag);
    const p = props || {};
    for (const key of Object.keys(p)) {
      const v = p[key];
      if (v === undefined || v === null) continue;
      if (key === 'text') node.textContent = String(v);
      else if (key === 'className') node.className = String(v);
      else if (key === 'href') {
        // Links inside these pages, and links to a Telegram chat. A Telegram link opens in a new tab
        // and sends no address of this page. It holds a user name and at most a code of six digits.
        const href = String(v);
        if (href.charAt(0) === '/' || href.charAt(0) === '#') {
          node.setAttribute('href', href);
        } else if (LOCAL_PAGE_LINK.test(href)) {
          node.setAttribute('href', href);
          node.setAttribute('rel', 'noreferrer');
        } else if (TELEGRAM_LINK.test(href)) {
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

  function clear(node) {
    while (node.firstChild) node.removeChild(node.firstChild);
  }

  /** Replaces the content of a node. */
  function replace(node, children) {
    clear(node);
    append(node, children);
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
    setUnauthorized: function (fn) { onUnauthorized = fn; },
    connectionLine: connectionLine,
    watchConnection: watchConnection,
    stopWatching: stopWatching,
    offline: function () { return conn.offline; },
    isLocalPageLink: function (href) { return LOCAL_PAGE_LINK.test(String(href)); },
  };
})();
`;
