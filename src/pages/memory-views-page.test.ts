import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { pathsFor } from '../paths.js';
import { COMMON_JS } from './assets/common.js';
import { SETTINGS_JS, SETTINGS_START_JS } from './assets/settings.js';
import { SETTINGS_MISSIONS_JS } from './assets/settings-missions.js';
import { SETTINGS_RECORDS_JS } from './assets/settings-records.js';
import { SETTINGS_MEMORY_JS } from './assets/settings-memory.js';
import { SETTINGS_TOOLS_JS } from './assets/settings-tools.js';
import { SETTINGS_MCP_JS } from './assets/settings-mcp.js';
import { infoText, pagesRig, runPageScript, until, type PageRun, type PagesRig } from './test-helpers.js';

/** The page script of the three views of the memory (chapter 5.3), in the fake DOM against a real harness. */

const SETTINGS = [COMMON_JS, SETTINGS_JS, SETTINGS_MISSIONS_JS, SETTINGS_MEMORY_JS, SETTINGS_TOOLS_JS, SETTINGS_MCP_JS, SETTINGS_RECORDS_JS, SETTINGS_START_JS];
const HOSTILE = '<img src=x onerror=alert(1)></script><script>alert(1)</script> "q" \'s\'';

let rigs: PagesRig[] = [];
afterEach(async () => {
  for (const r of rigs) await r.stop();
  rigs = [];
});

async function rig(): Promise<PagesRig> {
  const r = await pagesRig({ agentYaml: 'agent_name: Ada\nmodel_login: subscription\n' });
  rigs.push(r);
  await r.harness.settle();
  return r;
}
function mission(r: PagesRig, name: string) {
  return r.harness.registry.create({ name, description: 'd', triggers: [{ use: 'trigger:chat' }], tools: [], context: { instructions: 'x' }, signals: [], gates: [] });
}
function page(r: PagesRig, path: string): Promise<PageRun> {
  return runPageScript(r, SETTINGS, { location: { assign: () => undefined, href: '', pathname: path } });
}
function link(p: PageRun, text: string) {
  const n = p.find((x) => x.tagName === 'A' && x.textContent === text);
  if (n === undefined) throw new Error(`No link "${text}". The page says: ${p.text().slice(0, 800)}`);
  return n;
}
function noElementFrom(p: PageRun): void {
  expect(p.tags.has('img')).toBe(false);
  expect(p.tags.has('script')).toBe(false);
}

describe('the map', () => {
  it('shows core memory, one card per mission by name with its notes, a mission with none, and collapses a long list', async () => {
    const r = await rig();
    const paths = pathsFor(r.root);
    writeFileSync(paths.coreMemoryFile, `${Array.from({ length: 20 }, (_, i) => `fact ${i}`).join('\n')}\n${HOSTILE}\n`);
    const big = mission(r, 'big-one');
    mission(r, 'empty-one');
    const dir = paths.memoryDir(big.id);
    const index: string[] = [];
    for (let i = 0; i < 12; i++) {
      writeFileSync(join(dir, `n${i}.md`), `---\nname: Note ${i}\ndescription: d\nmetadata:\n  type: project\n---\n\nbody ${i}\n`);
      index.push(`- [Note ${i}](n${i}.md): line ${i}`);
    }
    writeFileSync(join(dir, 'h.md'), `---\nname: ${HOSTILE}\ndescription: d\nmetadata:\n  type: project\n---\n\n${HOSTILE}\n`);
    index.push(`- [${HOSTILE}](h.md): ${HOSTILE}`);
    writeFileSync(join(dir, 'MEMORY.md'), `${index.join('\n')}\n`);
    const p = await page(r, '/settings/memory');
    await p.waitForText('What every mission knows');
    expect(p.text()).toContain('21 of 50 lines');
    expect(p.text()).toContain('big-one');
    expect(p.text()).toContain('13 notes');
    expect(p.text()).toContain('No notes. This mission knows only core memory.');
    expect(p.text()).toContain('Show the other 9 lines');
    expect(p.text()).toContain('Show the other 5 notes');
    expect(p.find((n) => n.tagName === 'DETAILS')).toBeDefined();
    expect(p.text()).toContain(HOSTILE);
    noElementFrom(p);
    // A note links to its page, which opens its editor.
    await link(p, 'Note 0').fire('click');
    expect(p.path()).toBe(`/settings/memory/${big.id}/n0.md`);
    await until(() => p.find((n) => n.id === 'note-text') !== undefined, 'the editor of the note');
    expect(p.byId('note-text').value).toContain('body 0');
  });
});

describe('what the model sees', () => {
  it('marks the lines past the limits as not loaded, and lists the notes as files the model opens', async () => {
    const r = await rig();
    const paths = pathsFor(r.root);
    writeFileSync(paths.coreMemoryFile, `${Array.from({ length: 51 }, (_, i) => `fact ${i}`).join('\n')}\n`);
    const m = mission(r, 'heavy');
    const dir = paths.memoryDir(m.id);
    writeFileSync(join(dir, 'MEMORY.md'), `${Array.from({ length: 202 }, (_, i) => `- [N${i}](n${i}.md): ${i === 0 ? HOSTILE : 'x'}`).join('\n')}\n`);
    writeFileSync(join(dir, 'n0.md'), HOSTILE);
    const p = await page(r, `/settings/memory/model/${m.id}`);
    await p.waitForText('# Core memory');
    const notLoaded = p.app.all().filter((n) => n.tagName === 'LI' && n.className === 'not-loaded');
    // One line of core memory and two lines of the index.
    expect(notLoaded).toHaveLength(3);
    expect(p.text()).toContain('not loaded: past 50 lines');
    expect(p.text()).toContain('not loaded: past 200 lines');
    expect(p.text()).toContain('2 line(s) not loaded');
    expect(await infoText(p, 'About The notes')).toContain('The model opens a note when it needs it');
    expect(p.text()).toContain('n0.md');
    expect(p.text()).toContain(HOSTILE);
    noElementFrom(p);
  });
});

describe('the search', () => {
  it('shows each result with its mission, note and lines, and marks the matches with mark elements and text', async () => {
    const r = await rig();
    const paths = pathsFor(r.root);
    const m = mission(r, 'finder');
    mkdirSync(paths.archivedMemoryDir(m.id), { recursive: true });
    writeFileSync(join(paths.archivedMemoryDir(m.id), 'old.md'), 'an old Needle\n');
    writeFileSync(join(paths.archivedMemoryDir(m.id), 'archived.json'), '[]\n');
    writeFileSync(join(paths.memoryDir(m.id), 'h.md'), `${HOSTILE} needle ${HOSTILE}\n`);
    const p = await page(r, '/settings/memory/search');
    await p.waitForText('Search the memory');
    p.byId('memory-search-q').value = 'NEEDLE';
    const form = p.find((n) => n.tagName === 'FORM')!;
    await form.fire('submit');
    await p.waitForText('1 file(s) hold the text.');
    expect(p.text()).toContain('finder');
    expect(p.text()).toContain('h.md');
    const marks = p.app.all().filter((n) => n.tagName === 'MARK');
    expect(marks.map((n) => n.textContent)).toEqual(['needle']);
    const line = marks[0]!.parent!;
    expect(line.children.map((c) => (c.nodeType === 3 ? 'text' : c.tagName))).toEqual(['text', 'MARK', 'text']);
    expect(line.textContent).toBe(`${HOSTILE} needle ${HOSTILE}`);
    noElementFrom(p);

    p.byId('memory-search-archived').checked = true;
    await form.fire('submit');
    await p.waitForText('2 file(s) hold the text.');
    expect(p.text()).toContain('archived');

    p.byId('memory-search-q').value = 'x';
    await form.fire('submit');
    await p.waitForText('Type at least 2 characters to search.');
  });
});
