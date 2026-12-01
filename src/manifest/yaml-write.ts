import { isDeepStrictEqual } from 'node:util';
import YAML from 'yaml';
import type { GateRule, Manifest } from '../types.js';
import { checkManifestData } from './schema.js';

/** Keys that get an empty line before them, as in the example of §A.4. */
const SECTION_KEYS = new Set(['triggers', 'tools', 'skills', 'context', 'signals', 'gates', 'model', 'limits']);

/**
 * The entries of `tools` in a file: the plain id for a tool with no settings, and the mapping form
 * `{use: <id>, ...settings}` for a tool with settings (§A.4). Settings of a tool that is not listed
 * are left out.
 */
export function toolEntries(tools: readonly string[], settings: Manifest['toolSettings']): (string | Record<string, unknown>)[] {
  return tools.map((id) => {
    const s = settings?.[id];
    return s === undefined || Object.keys(s).length === 0 ? id : { use: id, ...structuredClone(s) };
  });
}

/** The manifest as a plain object, with the key order of the example in §A.4. */
export function manifestToPlain(m: Manifest): Record<string, unknown> {
  const out: Record<string, unknown> = {
    ...(m.format !== undefined ? { format: m.format } : {}),
    id: m.id,
    name: m.name,
    description: m.description,
    version: m.version,
    status: m.status,
    triggers: m.triggers.map(({ use, ...params }) => ({ use, ...params })),
    tools: toolEntries(m.tools, m.toolSettings),
    ...(m.skills !== undefined && m.skills.length > 0 ? { skills: [...m.skills] } : {}),
    context: { instructions: m.context.instructions },
    signals: [...m.signals],
    gates: m.gates.map((g) => (g.note === undefined ? { use: g.use, for: g.for } : { use: g.use, for: g.for, note: g.note })),
  };
  if (m.model !== undefined) out.model = m.model;
  if (m.effort !== undefined) out.effort = m.effort;
  if (m.limits !== undefined) {
    const limits: Record<string, number> = {};
    if (m.limits.max_steps !== undefined) limits.max_steps = m.limits.max_steps;
    if (m.limits.max_cost_usd !== undefined) limits.max_cost_usd = m.limits.max_cost_usd;
    if (m.limits.max_minutes !== undefined) limits.max_minutes = m.limits.max_minutes;
    out.limits = limits;
  }
  return out;
}

function createNode(doc: YAML.Document, key: string, value: unknown): YAML.Node {
  const node = doc.createNode(value) as YAML.Node;
  if (key === 'context' && YAML.isMap(node)) {
    const instructions = node.get('instructions', true);
    if (YAML.isScalar(instructions)) instructions.type = 'BLOCK_LITERAL';
  }
  return node;
}

/** Writes a manifest as a new file. */
export function serializeManifest(m: Manifest): string {
  const plain = manifestToPlain(m);
  const doc = new YAML.Document({});
  for (const [key, value] of Object.entries(plain)) {
    const pair = doc.createPair(key, createNode(doc, key, value));
    if (SECTION_KEYS.has(key) && YAML.isScalar(pair.key)) pair.key.spaceBefore = true;
    (doc.contents as YAML.YAMLMap).items.push(pair);
  }
  return doc.toString({ lineWidth: 0 });
}

function parsesTo(text: string, plain: Record<string, unknown>): boolean {
  const doc = YAML.parseDocument(text);
  return doc.errors.length === 0 && isDeepStrictEqual(doc.toJS(), plain);
}

/**
 * Replaces the values of top-level scalar keys in the source text and changes nothing else,
 * so comments and formatting stay as the user wrote them. Returns null when that is not possible.
 */
export function replaceTopLevelScalars(text: string, changes: Record<string, string | number>): string | null {
  const doc = YAML.parseDocument(text);
  if (doc.errors.length > 0 || !YAML.isMap(doc.contents)) return null;
  const edits: { start: number; end: number; text: string }[] = [];
  for (const [key, value] of Object.entries(changes)) {
    const node = doc.contents.get(key, true);
    if (!YAML.isScalar(node) || node.range === undefined || node.range === null) return null;
    const rendered = YAML.stringify(value, { lineWidth: 0 }).trimEnd();
    if (rendered.includes('\n')) return null;
    edits.push({ start: node.range[0], end: node.range[1], text: rendered });
  }
  // Apply from the end of the text, so the earlier offsets stay valid.
  edits.sort((a, b) => b.start - a.start);
  let out = text;
  for (const e of edits) out = out.slice(0, e.start) + e.text + out.slice(e.end);
  const expected = { ...(doc.toJS() as Record<string, unknown>), ...changes };
  return parsesTo(out, expected) ? out : null;
}

/** Sets `version` in a manifest file and keeps the rest of the text as it is (§A.4). */
export function bumpVersionText(text: string, version: number): string | null {
  return replaceTopLevelScalars(text, { version });
}

/**
 * The text of a manifest file after a programmatic change. It keeps as much of the old text as it can:
 * the exact text when only scalar values change, and the comments of untouched keys otherwise. A key
 * that is new is put in the place it has in the example of §A.4, and a key that is gone is removed.
 * A new file is written only when the old text cannot be changed in place.
 */
export function updateManifestText(oldText: string | undefined, m: Manifest): string {
  const plain = manifestToPlain(m);
  if (oldText === undefined) return serializeManifest(m);
  const doc = YAML.parseDocument(oldText);
  if (doc.errors.length > 0 || !YAML.isMap(doc.contents)) return serializeManifest(m);
  const old = doc.toJS() as Record<string, unknown>;
  const newKeys = Object.keys(plain);
  const sameKeys = isDeepStrictEqual(Object.keys(old).sort(), [...newKeys].sort());

  const changed = newKeys.filter((k) => !isDeepStrictEqual(old[k], plain[k]));
  if (sameKeys && changed.length === 0) return oldText;

  if (sameKeys) {
    const scalarChanges: Record<string, string | number> = {};
    let allScalar = true;
    for (const k of changed) {
      const v = plain[k];
      if (typeof v === 'string' || typeof v === 'number') scalarChanges[k] = v;
      else allScalar = false;
    }
    if (allScalar) {
      const spliced = replaceTopLevelScalars(oldText, scalarChanges);
      if (spliced !== null) return spliced;
    }
  }

  const map = doc.contents as YAML.YAMLMap;
  for (const k of Object.keys(old)) if (!(k in plain)) doc.delete(k);
  for (const [i, k] of newKeys.entries()) {
    if (k in old) {
      if (changed.includes(k)) {
        const node = createNode(doc, k, plain[k]);
        // A tool that stays as it was keeps its own item, with its comments.
        const before = doc.get(k, true);
        if (k === 'tools' && YAML.isSeq(before) && YAML.isSeq(node)) {
          const unused = [...before.items];
          node.items = node.items.map((item) => {
            const value = YAML.isNode(item) ? item.toJSON() : item;
            const at = unused.findIndex((x) => YAML.isNode(x) && isDeepStrictEqual(x.toJSON(), value));
            if (at === -1) return item;
            return unused.splice(at, 1)[0] as typeof item;
          });
        }
        doc.set(k, node);
      }
      continue;
    }
    const pair = doc.createPair(k, createNode(doc, k, plain[k]));
    if (SECTION_KEYS.has(k) && YAML.isScalar(pair.key)) pair.key.spaceBefore = true;
    // After the nearest key before it in the order of §A.4, or first.
    let at = 0;
    for (let j = i - 1; j >= 0; j--) {
      const idx = map.items.findIndex((p) => YAML.isScalar(p.key) && p.key.value === newKeys[j]);
      if (idx !== -1) {
        at = idx + 1;
        break;
      }
    }
    if (at === 0 && map.items.length > 0) {
      // A comment before the first key belongs to the top of the file, so it stays at the top.
      const first = map.items[0]?.key;
      if (YAML.isNode(first) && first.commentBefore !== undefined && first.commentBefore !== null && YAML.isScalar(pair.key)) {
        pair.key.commentBefore = first.commentBefore;
        first.commentBefore = undefined;
      }
    }
    map.items.splice(at, 0, pair as YAML.Pair<unknown, unknown>);
  }
  const out = doc.toString({ lineWidth: 0 });
  return parsesTo(out, plain) ? out : serializeManifest(m);
}

/**
 * The text of a legacy manifest converted to format 2 (§D.3): `format: 2` as a new first line, and
 * the added gates after the last gate of the file. Every other line stays as the user wrote it,
 * comments and alignment included. Falls back to `updateManifestText` when that is not possible.
 */
export function convertManifestText(oldText: string, m: Manifest, added: readonly GateRule[]): string {
  const fallback = () => updateManifestText(oldText, m);
  const doc = YAML.parseDocument(oldText);
  if (doc.errors.length > 0 || !YAML.isMap(doc.contents)) return fallback();
  const old = doc.toJS() as Record<string, unknown>;
  if ('format' in old) return fallback();
  const render = (ind: string) => added.map((g) => `${ind}- use: ${g.use}\n${ind}  for: ${g.for}\n`).join('');
  let text = oldText.endsWith('\n') ? oldText : `${oldText}\n`;
  if (added.length > 0) {
    const gates = doc.contents.get('gates', true);
    if (gates === undefined) {
      text = `${text}\ngates:\n${render('  ')}`;
    } else if (YAML.isSeq(gates) && gates.range) {
      if (gates.flow === true || gates.items.length === 0) {
        if (gates.items.length > 0) return fallback();
        // `gates: []`, maybe with a comment after it: the list goes, and the items follow the line.
        const [start, end] = gates.range;
        const lineEnd = text.indexOf('\n', end);
        const head = text.slice(0, start).replace(/[ \t]+$/, '') + text.slice(end, lineEnd);
        text = `${head}\n${render('  ')}${text.slice(lineEnd + 1)}`;
      } else {
        const first = gates.items[0] as YAML.Node | undefined;
        if (first?.range === undefined || first.range === null) return fallback();
        const lineStart = text.lastIndexOf('\n', first.range[0]) + 1;
        const dash = text.indexOf('-', lineStart);
        if (dash === -1 || dash > first.range[0]) return fallback();
        const ind = ' '.repeat(dash - lineStart);
        const lineEnd = text.indexOf('\n', gates.range[1] - 1);
        const at = lineEnd === -1 ? text.length : lineEnd + 1;
        text = `${text.slice(0, at)}${render(ind)}${text.slice(at)}`;
      }
    } else {
      return fallback();
    }
  }
  text = `format: ${m.format ?? 2}\n${text}`;
  // A list that the old file leaves out, such as `signals`, is empty in the manifest, so the check reads the text as a manifest.
  const back = checkManifestData(YAML.parse(text));
  return back.ok && isDeepStrictEqual(manifestToPlain(back.manifest), manifestToPlain(m)) ? text : fallback();
}
