import type { AccountInfo } from '@anthropic-ai/claude-agent-sdk';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHarness, type Harness } from '../harness/index.js';
import { fakeSurface, scriptedQuery, simpleAnswers, TELEGRAM, type FakeSurface } from '../harness/test-helpers.js';
import { fakeSignInSpawn, type FakeSignInChild } from '../run/test-helpers.js';
import { createMemorySecretStore } from '../secrets/index.js';
import { readServerFile } from '../server/index.js';
import type { LaunchctlResult } from '../service/index.js';
import type { TelegramSurfaceOptions } from '../surfaces/telegram/index.js';
import { fakeTelegram, type FakeTelegram } from '../surfaces/telegram/test-helpers.js';
import type { SecretStore } from '../types.js';
import type { ReleaseCheck } from '../update/index.js';
import { attachPages, type AttachedPages, type UpdateRoutesOptions } from './index.js';
import * as zlibForTests from 'node:zlib';
import { listZip, readZipEntry, zipWriter } from './zip.js';

/** A real harness with the pages, in a temporary root, with fakes for the SDK, the secrets, Telegram and launchctl. */
export interface PagesRig {
  harness: Harness;
  pages: AttachedPages;
  root: string;
  tmp: string;
  secrets: SecretStore;
  telegram: FakeTelegram;
  surface: FakeSurface;
  /** The options the harness gave the Telegram surface each time it built one. */
  surfaceOptions: TelegramSurfaceOptions[];
  logs: string[];
  launchctlCalls: string[][];
  /** The arguments of each restart of the service that the page started. None is real. */
  restarts: string[][];
  /** What the fake launchctl answers to `print`. */
  printAnswer: LaunchctlResult;
  launchAgentsDir: string;
  /** Each sign-in program that the harness started. None is real. */
  signIns: FakeSignInChild[];
  /**
   * What the fake `defaults`, `pmset`, `sysadminctl`, `fdesetup` and `git` answer, by the name of
   * the program. The checks of the computer never read the real settings in a test.
   */
  commandAnswers: Record<string, { code: number; stdout: string; stderr: string }>;
  /** The places in System Settings that the page asked to open. */
  opened: string[];
  base: string;
  token: string;
  get(path: string): Promise<Response>;
  post(path: string, body?: unknown): Promise<Response>;
  json<T = Record<string, unknown>>(res: Response): Promise<T>;
  stop(): Promise<void>;
}

export interface RigOptions {
  agentYaml?: string;
  secrets?: Record<string, string>;
  /** The account the login check sees. Default: a Claude plan. */
  account?: AccountInfo;
  /** Runs before the harness starts, with the root folder. */
  before?: (root: string) => void;
  pairTimeoutMs?: number;
  /** The sign-in program the harness finds. Null: none is found. Default: a fake path. */
  signInProgram?: string | null;
  signInTimeoutMs?: number;
  /** The release check of the harness. Default: none. */
  releaseCheck?: () => Promise<ReleaseCheck>;
  /** The options of the Version part. Default: a development copy. */
  update?: UpdateRoutesOptions;
  /** How long a read of the tools of an MCP server may take. */
  mcpReadTimeoutMs?: number;
}

export async function pagesRig(options: RigOptions = {}): Promise<PagesRig> {
  const tmp = mkdtempSync(join(tmpdir(), 'mission-agent-pages-'));
  const root = join(tmp, 'root');
  mkdirSync(root);
  if (options.agentYaml !== undefined) writeFileSync(join(root, 'agent.yaml'), options.agentYaml);
  options.before?.(root);
  const secrets = createMemorySecretStore(options.secrets ?? {});
  const telegram = fakeTelegram();
  const surface = fakeSurface(TELEGRAM, true);
  const surfaceOptions: TelegramSurfaceOptions[] = [];
  const logs: string[] = [];
  const { queryFn } = scriptedQuery(simpleAnswers(), options.account);
  const signIn = fakeSignInSpawn();
  const program = options.signInProgram === undefined ? '/fake/claude' : options.signInProgram;
  const harness = createHarness({
    root,
    secretStore: secrets,
    queryFn,
    log: (t) => logs.push(t),
    stopWaitMs: 2000,
    configDebounceMs: 50,
    createTelegramSurface: (o) => {
      surfaceOptions.push(o);
      return surface;
    },
    telegramFetch: telegram.fetchFn,
    ...(options.releaseCheck !== undefined ? { releaseCheck: options.releaseCheck } : {}),
    ...(options.mcpReadTimeoutMs !== undefined ? { mcpReadTimeoutMs: options.mcpReadTimeoutMs } : {}),
    signIn: {
      spawn: signIn.spawn,
      program: () => program ?? undefined,
      hostEnv: () => ({ PATH: '/usr/local/bin:/bin', HOME: '/Users/ada', USER: 'ada' }),
      ...(options.signInTimeoutMs !== undefined ? { timeoutMs: options.signInTimeoutMs } : {}),
    },
  });

  const cliPath = join(tmp, 'dist', 'cli.js');
  mkdirSync(join(tmp, 'dist'));
  writeFileSync(cliPath, '// the built program\n');
  const launchAgentsDir = join(tmp, 'LaunchAgents');

  const rig = {
    harness,
    root,
    tmp,
    secrets,
    telegram,
    surface,
    surfaceOptions,
    logs,
    launchctlCalls: [] as string[][],
    restarts: [] as string[][],
    printAnswer: { code: 113, stdout: '', stderr: 'Could not find service' } as LaunchctlResult,
    launchAgentsDir,
    signIns: signIn.children,
    commandAnswers: {
      defaults: { code: 0, stdout: 'ada\n', stderr: '' },
      pmset: { code: 0, stdout: 'AC Power:\n sleep                0\n autorestart          1\n', stderr: '' },
      sysadminctl: { code: 0, stdout: '', stderr: 'screenLock delay is immediate\n' },
      fdesetup: { code: 0, stdout: 'FileVault is Off.\n', stderr: '' },
      git: { code: 0, stdout: 'git version 2.0.0\n', stderr: '' },
    } as PagesRig['commandAnswers'],
    opened: [] as string[],
  } as PagesRig;

  rig.pages = attachPages(harness, {
    log: (t) => logs.push(t),
    pairTimeoutMs: options.pairTimeoutMs ?? 5000,
    system: {
      user: 'ada',
      home: join(tmp, 'home'),
      run: async (program) => rig.commandAnswers[program.split('/').pop() as string] ?? { code: 127, stdout: '', stderr: 'not found' },
    },
    openUrl: async (url) => void rig.opened.push(url),
    restart: (args) => void rig.restarts.push(args),
    update: options.update ?? { programDir: tmp, home: null },
    service: {
      cliPath,
      uid: 501,
      envPath: '/usr/bin:/bin',
      launchAgentsDir,
      launchctl: async (args) => {
        rig.launchctlCalls.push(args);
        if (args[0] === 'print') return rig.printAnswer;
        return { code: 0, stdout: '', stderr: '' };
      },
    },
  });
  await harness.start();
  const info = readServerFile(harness.paths);
  if (info === undefined) throw new Error('no server file');
  rig.base = `http://127.0.0.1:${info.port}`;
  rig.token = info.token;
  const auth = { authorization: `Bearer ${info.token}` };
  rig.get = (path) => fetch(`${rig.base}${path}`, { headers: auth });
  rig.post = (path, body) =>
    fetch(`${rig.base}${path}`, {
      method: 'POST',
      headers: { ...auth, 'content-type': 'application/json' },
      body: JSON.stringify(body ?? {}),
    });
  rig.json = async <T>(res: Response) => (await res.json()) as T;
  rig.stop = async () => {
    await harness.stop();
    rmSync(tmp, { recursive: true, force: true });
  };
  return rig;
}

/** Polls until the check passes, or fails after the time limit. */
export async function until(check: () => Promise<boolean> | boolean, what: string, timeoutMs = 4000): Promise<void> {
  const end = Date.now() + timeoutMs;
  while (!(await check())) {
    if (Date.now() > end) throw new Error(`Timed out waiting for ${what}.`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

// ---------------------------------------------------------------- a small fake DOM, to run the page scripts in a test

type Listener = (ev: { preventDefault(): void; target: FakeNode }) => unknown;

/**
 * Just enough of the DOM for the scripts of the pages: createElement, createTextNode, appendChild,
 * removeChild, textContent, attributes and listeners. It has no HTML parser, like the scripts need none.
 */
// The node that has the focus in the fake DOM.
let focused: FakeNode | null = null;

export class FakeNode {
  readonly children: FakeNode[] = [];
  parent: FakeNode | null = null;
  readonly attributes = new Map<string, string>();
  readonly listeners = new Map<string, Listener[]>();
  [prop: string]: unknown;
  private ownText = '';
  private ownValue = '';
  selected = false;

  constructor(
    readonly tagName: string,
    readonly nodeType = 1,
  ) {}

  get firstChild(): FakeNode | null {
    return this.children[0] ?? null;
  }
  appendChild(child: FakeNode): FakeNode {
    // A browser refuses anything that is not a node.
    if (!(child instanceof FakeNode)) throw new TypeError('appendChild: the argument is not a node');
    child.parent?.removeChild(child);
    this.children.push(child);
    child.parent = this;
    return child;
  }
  removeChild(child: FakeNode): FakeNode {
    const i = this.children.indexOf(child);
    if (i !== -1) this.children.splice(i, 1);
    child.parent = null;
    return child;
  }
  insertBefore(child: FakeNode, ref: FakeNode | null): FakeNode {
    if (!(child instanceof FakeNode)) throw new TypeError('insertBefore: the argument is not a node');
    child.parent?.removeChild(child);
    if (ref === null) {
      this.children.push(child);
    } else {
      const i = this.children.indexOf(ref);
      if (i === -1) this.children.push(child);
      else this.children.splice(i, 0, child);
    }
    child.parent = this;
    return child;
  }
  replaceChild(next: FakeNode, old: FakeNode): FakeNode {
    if (!(next instanceof FakeNode)) throw new TypeError('replaceChild: the argument is not a node');
    const i = this.children.indexOf(old);
    if (i === -1) throw new Error('replaceChild: old child not found');
    next.parent?.removeChild(next);
    this.children[i] = next;
    next.parent = this;
    old.parent = null;
    return old;
  }
  get textContent(): string {
    return this.nodeType === 3 ? this.ownText : this.children.map((c) => c.textContent).join('');
  }
  set textContent(text: string) {
    if (this.nodeType === 3) {
      this.ownText = text;
      return;
    }
    for (const c of [...this.children]) this.removeChild(c);
    if (text !== '') this.appendChild(textNode(text));
  }
  get value(): string {
    if (this.tagName === 'SELECT') {
      const options = this.children.filter((c) => c.tagName === 'OPTION');
      return String((options.find((o) => o.selected) ?? options[0])?.value ?? '');
    }
    return this.ownValue;
  }
  set value(v: string) {
    if (this.tagName === 'SELECT') for (const o of this.children) o.selected = o.value === v;
    else this.ownValue = String(v);
  }
  setAttribute(name: string, value: string): void {
    this.attributes.set(name, String(value));
  }
  removeAttribute(name: string): void {
    this.attributes.delete(name);
  }
  getAttribute(name: string): string | null {
    return this.attributes.get(name) ?? null;
  }
  addEventListener(type: string, fn: Listener): void {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), fn]);
  }
  /** Calls the listeners of an event and waits for what they return. init adds fields to the event, such as its key. */
  async fire(type: string, init: Record<string, unknown> = {}): Promise<void> {
    for (const fn of this.listeners.get(type) ?? []) await fn({ preventDefault() {}, target: this, ...init });
  }
  /** Gives the node the focus: document.activeElement is then this node. */
  focus(): void {
    focused = this;
  }
  /** No-op scroll target in fake DOM; records that scrollIntoView was called. */
  scrolled = false;
  scrollIntoView(): void {
    this.scrolled = true;
  }
  /** Every node below this one, depth first. */
  all(): FakeNode[] {
    return this.children.flatMap((c) => [c, ...c.all()]);
  }
}

function textNode(text: string): FakeNode {
  const n = new FakeNode('#text', 3);
  n.textContent = text;
  return n;
}

/** A file that a page gave to the browser to save. */
export interface Download {
  name: string;
  /** A text, or a Blob that the harness sent, such as a shared mission. */
  content: string | Blob;
  type: string;
}

export interface PageRun {
  app: FakeNode;
  crumbs: FakeNode;
  html: FakeNode;
  document: { title: string; hidden: boolean; readonly activeElement: FakeNode | null; readonly documentElement: FakeNode };
  /** Fires a listener registered on `document`, such as keydown Escape or mousedown. */
  fireDocument(type: string, init?: Record<string, unknown>): Promise<void>;
  /** The files the page gave to the browser, in order. */
  downloads: Download[];
  /** The path of the address of the page now. */
  path(): string;
  text(): string;
  find(test: (n: FakeNode) => boolean): FakeNode | undefined;
  byId(id: string): FakeNode;
  button(label: string): FakeNode;
  waitForText(part: string, timeoutMs?: number): Promise<void>;
  /** Every tag name the scripts created. */
  tags: Set<string>;
}

/** Runs common.js and one page script in a fresh context, with fetch going to the rig's harness. */
export async function runPageScript(r: Pick<PagesRig, 'base' | 'token'>, scripts: string[], extra: Record<string, unknown> = {}): Promise<PageRun> {
  const { createContext, Script } = await import('node:vm');
  const tags = new Set<string>();
  const app = new FakeNode('MAIN');
  const crumbs = new FakeNode('OL');
  crumbs.id = 'crumbs';
  const html = new FakeNode('HTML');
  const docListeners = new Map<string, Listener[]>();
  const document = {
    title: '',
    hidden: false,
    documentElement: html,
    createElement(tag: string) {
      tags.add(tag.toLowerCase());
      return new FakeNode(tag.toUpperCase());
    },
    createElementNS(_ns: string, tag: string) {
      tags.add(tag.toLowerCase());
      return new FakeNode(tag.toLowerCase());
    },
    createTextNode: textNode,
    getElementById: (id: string) => (id === 'app' ? app : id === 'crumbs' ? crumbs : app.all().find((n) => n.id === id) ?? null),
    addEventListener(type: string, fn: Listener) {
      docListeners.set(type, [...(docListeners.get(type) ?? []), fn]);
    },
    get activeElement() {
      return focused;
    },
  };
  focused = null;
  // The Settings page reads its section from the address, and opens another one with pushState.
  const location = { assign: () => undefined, href: '', pathname: '/settings', search: '' };
  const setLocationPath = (raw: string) => {
    const q = raw.indexOf('?');
    const loc = ctx.location as { pathname: string; search: string };
    loc.pathname = q === -1 ? raw : raw.slice(0, q);
    loc.search = q === -1 ? '' : raw.slice(q);
  };
  const downloads: Download[] = [];
  const ctx: Record<string, unknown> = {
    document,
    console,
    navigator: { clipboard: { writeText: async () => undefined } },
    confirm: () => true,
    setTimeout,
    clearTimeout,
    // The dashboard refreshes on a timer. The test refreshes by hand instead.
    setInterval: () => 0,
    fetch: (path: string, init: RequestInit = {}) =>
      fetch(`${r.base}${path}`, { ...init, headers: { ...(init.headers as Record<string, string>), authorization: `Bearer ${r.token}` } }),
    URL,
    URLSearchParams,
    Blob,
    location,
    history: {
      pushState(_state: unknown, _title: string, path: string) {
        setLocationPath(path);
      },
      replaceState(_state: unknown, _title: string, path: string) {
        setLocationPath(path);
      },
    },
    addEventListener() {},
    scrollTo() {},
    ...extra,
  };
  ctx.window = ctx;
  createContext(ctx);
  // The scripts of a page run in order. The last one starts the page, so the files a page saves are
  // caught before it: each call of MA.download is kept in `downloads`.
  scripts.forEach((code, i) => {
    if (i === scripts.length - 1 && ctx.MA !== undefined) {
      (ctx.MA as Record<string, unknown>).download = (name: string, content: string | Blob, type: string) => downloads.push({ name, content, type });
    }
    new Script(code).runInContext(ctx);
  });
  const run: PageRun = {
    app,
    crumbs,
    html,
    document,
    async fireDocument(type, init = {}) {
      for (const fn of docListeners.get(type) ?? []) {
        await fn({ preventDefault() {}, target: app, ...init });
      }
    },
    downloads,
    path: () => String((ctx.location as { pathname?: string }).pathname ?? ''),
    tags,
    text: () => app.textContent,
    find: (test) => app.all().find(test),
    byId(id) {
      const n = app.all().find((x) => x.id === id);
      if (n === undefined) throw new Error(`No node with id ${id}. The page says: ${app.textContent.slice(0, 500)}`);
      return n;
    },
    button(label) {
      const n = app.all().find((x) => x.tagName === 'BUTTON' && x.textContent === label);
      if (n === undefined) throw new Error(`No button "${label}". The page says: ${app.textContent.slice(0, 800)}`);
      return n;
    },
    async waitForText(part, timeoutMs = 4000) {
      try {
        await until(() => app.textContent.includes(part), `the text "${part}"`, timeoutMs);
      } catch (err) {
        throw new Error(`${(err as Error).message} The page says: ${app.textContent.slice(0, 1500)}`);
      }
    },
  };
  return run;
}

/** Opens an MA.info control whose aria-label matches (exact or substring), reads its panel text, and closes it. */
export async function infoText(page: PageRun, labelMatch: string): Promise<string> {
  const buttons = page.app.all().filter((n) => n.tagName === 'BUTTON' && typeof n.className === 'string' && n.className.split(' ').includes('info-button'));
  const btn = buttons.find((b) => b.getAttribute('aria-label') === labelMatch)
    ?? buttons.find((b) => (b.getAttribute('aria-label') ?? '').includes(labelMatch));
  if (btn === undefined) {
    throw new Error(`No info button matching "${labelMatch}". Available: ${buttons.map((b) => b.getAttribute('aria-label')).join(', ')}`);
  }
  await btn.fire('click');
  const id = btn.getAttribute('aria-describedby');
  if (!id) throw new Error(`Info button "${btn.getAttribute('aria-label')}" did not open a panel.`);
  const text = page.byId(id).textContent;
  await btn.fire('keydown', { key: 'Escape' });
  return text;
}

/** The round "i" buttons of MA.info in the drawn page. */
export function infoButtons(page: PageRun): FakeNode[] {
  return page.app.all().filter((n) => n.tagName === 'BUTTON' && typeof n.className === 'string' && n.className.split(' ').includes('info-button'));
}

/** The buttons of MA.guide in the drawn page. */
export function guideButtons(page: PageRun): FakeNode[] {
  return page.app.all().filter((n) => n.tagName === 'BUTTON' && typeof n.className === 'string' && n.className.split(' ').includes('guide-button'));
}

/** The panel of the open guide, or undefined. The page puts it in the document, outside the app. */
export function guidePanel(page: PageRun): FakeNode | undefined {
  return page.html.all().find((n) => n.id === 'guide-panel');
}

/** Opens the one guide of the page, reads the text of its panel, and closes it. */
export async function guideText(page: PageRun): Promise<string> {
  const buttons = guideButtons(page);
  if (buttons.length !== 1) throw new Error(`Expected one guide button, found ${buttons.length}. The page says: ${page.text().slice(0, 500)}`);
  const button = buttons[0]!;
  await button.fire('click');
  const panel = guidePanel(page);
  if (panel === undefined) throw new Error('The guide button did not open a panel.');
  const text = panel.textContent;
  await button.fire('click');
  return text;
}

/** The entries of a zip file by name, in their order. For tests that look into a shared file. */
export function zipContents(bytes: Buffer): Map<string, Buffer> {
  const listed = listZip(bytes, { maxBytes: bytes.length, maxEntries: 100_000 });
  if (!listed.ok) throw new Error(listed.error);
  const out = new Map<string, Buffer>();
  for (const e of listed.value) {
    const r = readZipEntry(bytes, e);
    if (!r.ok) throw new Error(r.error);
    out.set(e.name, r.value);
  }
  return out;
}

/** The descriptor of a shared zip file, mission-agent.json, as an object. */
export function descriptorOf(bytes: Buffer): Record<string, unknown> {
  const text = zipContents(bytes).get('mission-agent.json');
  if (text === undefined) throw new Error('The zip file has no mission-agent.json.');
  return JSON.parse(text.toString('utf8')) as Record<string, unknown>;
}


/** Writes a zip file from entries, in their order. A test changes a shared file with it. */
export function rezip(entries: Map<string, Buffer> | [string, Buffer][]): Buffer {
  const z = zipWriter(new Date('2026-11-28T10:00:00Z'));
  for (const [name, data] of entries) z.add(name, data);
  return Buffer.concat(z.finish());
}

/** A shared zip file with its descriptor changed by edit. The other entries stay. */
export function withDescriptor(bytes: Buffer, edit: (d: Record<string, any>) => void): Buffer {
  const entries = zipContents(bytes);
  const d = JSON.parse(entries.get('mission-agent.json')?.toString('utf8') ?? '{}') as Record<string, any>;
  edit(d);
  entries.set('mission-agent.json', Buffer.from(JSON.stringify(d)));
  return rezip(entries);
}

/** One entry of a zip file that a test writes by hand. Each field changes one thing a reader checks. */
export interface HandEntry {
  name: string;
  data?: Buffer;
  /** 0 stored, 8 deflate, or any other number. */
  method?: number;
  flags?: number;
  crc?: number;
  /** The size that the headers state, instead of the real one. */
  size?: number;
  /** The compressed size that the headers state, instead of the real one. */
  compressedSize?: number;
  /** The Unix mode in the external attributes, such as 0o120777 for a link. */
  mode?: number;
  /** The name in the local header, instead of the name. */
  localName?: string;
  localSignature?: number;
  centralExtra?: Buffer;
  diskStart?: number;
}

export interface HandZip {
  entries: HandEntry[];
  comment?: Buffer;
  /** The disk numbers of the end record. */
  disk?: number;
  /** The number of entries that the end record states. */
  total?: number;
  /** Bytes put between the central directory and the end record. */
  between?: Buffer;
  /** A zip64 locator before the end record. */
  zip64Locator?: boolean;
}

/**
 * Writes a zip file by hand, for the tests of the reader. Unlike zipWriter, it can write anything
 * that a hostile file holds.
 */
export function handZip(spec: HandZip): Buffer {
  const { crc32, deflateRawSync } = zlibForTests;
  const parts: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  for (const e of spec.entries) {
    const data = e.data ?? Buffer.alloc(0);
    const method = e.method ?? 0;
    const body = method === 8 ? deflateRawSync(data) : data;
    const name = Buffer.from(e.name, 'utf8');
    const localName = Buffer.from(e.localName ?? e.name, 'utf8');
    const crc = e.crc ?? crc32(data);
    const size = e.size ?? data.length;
    const flags = e.flags ?? 0x0800;
    const compressed = e.compressedSize ?? (method === 0 && e.size !== undefined ? e.size : body.length);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(e.localSignature ?? 0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(flags, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(compressed, 18);
    local.writeUInt32LE(size, 22);
    local.writeUInt16LE(localName.length, 26);
    const extra = e.centralExtra ?? Buffer.alloc(0);
    const head = Buffer.alloc(46);
    head.writeUInt32LE(0x02014b50, 0);
    head.writeUInt16LE((3 << 8) | 20, 4);
    head.writeUInt16LE(20, 6);
    head.writeUInt16LE(flags, 8);
    head.writeUInt16LE(method, 10);
    head.writeUInt32LE(crc, 16);
    head.writeUInt32LE(compressed, 20);
    head.writeUInt32LE(size, 24);
    head.writeUInt16LE(name.length, 28);
    head.writeUInt16LE(extra.length, 30);
    head.writeUInt16LE(e.diskStart ?? 0, 34);
    head.writeUInt32LE(((e.mode ?? 0o100644) << 16) >>> 0, 38);
    head.writeUInt32LE(offset, 42);
    parts.push(local, localName, body);
    central.push(head, name, extra);
    offset += 30 + localName.length + body.length;
  }
  const cd = Buffer.concat(central);
  const between = spec.between ?? Buffer.alloc(0);
  const locator = Buffer.alloc(spec.zip64Locator ? 20 : 0);
  if (spec.zip64Locator) locator.writeUInt32LE(0x07064b50, 0);
  const comment = spec.comment ?? Buffer.alloc(0);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(spec.disk ?? 0, 4);
  end.writeUInt16LE(spec.disk ?? 0, 6);
  end.writeUInt16LE(spec.total ?? spec.entries.length, 8);
  end.writeUInt16LE(spec.total ?? spec.entries.length, 10);
  end.writeUInt32LE(cd.length + between.length + locator.length, 12);
  end.writeUInt32LE(offset, 16);
  end.writeUInt16LE(comment.length, 20);
  return Buffer.concat([...parts, cd, between, locator, end, comment]);
}
