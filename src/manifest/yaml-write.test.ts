import { describe, expect, it } from 'vitest';
import YAML from 'yaml';
import { checkManifestData } from './schema.js';
import { EXAMPLE_YAML, exampleManifest } from './test-helpers.js';
import { bumpVersionText, convertManifestText, manifestToPlain, serializeManifest, updateManifestText } from './yaml-write.js';

const reparse = (text: string) => {
  const r = checkManifestData(YAML.parse(text));
  if (!r.ok) throw new Error(r.errors.join('\n'));
  return r.manifest;
};

describe('serializeManifest', () => {
  it('keeps the key order of §A.4 and loads back to the same manifest', () => {
    const m = exampleManifest();
    const text = serializeManifest(m);
    const keys = Object.keys(YAML.parse(text) as object);
    expect(keys).toEqual([
      'format', 'id', 'name', 'description', 'version', 'status', 'triggers', 'tools',
      'context', 'signals', 'gates', 'model', 'effort', 'limits',
    ]);
    expect(reparse(text)).toEqual(m);
    expect(text).toContain('context:\n  instructions: |\n    You are my inbox curator.');
    expect(text).toContain('  - use: trigger:cron\n    at: 0 7 * * *');
    expect(text).toContain('limits:\n  max_steps: 20\n  max_cost_usd: 0.5\n  max_minutes: 10');
  });

  it('leaves out optional fields that are not set', () => {
    const m = exampleManifest();
    delete m.model;
    delete m.effort;
    delete m.limits;
    const text = serializeManifest(m);
    expect(text).not.toMatch(/^(model|effort|limits):/m);
    expect(reparse(text)).toEqual(m);
  });
});

describe('bumpVersionText', () => {
  it('changes only the version and keeps comments and spacing', () => {
    const out = bumpVersionText(EXAMPLE_YAML, 4);
    expect(out).toBe(
      EXAMPLE_YAML.replace('version: 3                             #', 'version: 4                             #'),
    );
  });
});

describe('updateManifestText', () => {
  it('keeps the exact text when only scalar values change', () => {
    const m = exampleManifest({ status: 'frozen', version: 4, description: 'Sorts my inbox: fast' });
    const out = updateManifestText(EXAMPLE_YAML, m);
    expect(out).toContain('status: frozen\n');
    expect(out).toContain('description: "Sorts my inbox: fast"   # one line, read by the chat mission (§B.3)');
    expect(out).toContain('version: 4                             # increases on every edit');
    expect(reparse(out)).toEqual(m);
  });

  it('keeps the comments of untouched keys when a list changes', () => {
    const m = exampleManifest({ tools: ['tool:gmail'], version: 4 });
    const out = updateManifestText(EXAMPLE_YAML, m);
    expect(out).toContain('# a schedule is a trigger that fires on a timer');
    expect(out).toContain('# optional: a cheap model is enough for sorting mail');
    expect(reparse(out)).toEqual(m);
  });

  it('keeps the comments of the other keys when a key is added or removed', () => {
    const m = exampleManifest({ version: 4 });
    delete m.effort;
    const out = updateManifestText(EXAMPLE_YAML, m);
    expect(out).not.toMatch(/^effort:/m);
    expect(out).toContain('# shown to the user; unique');
    expect(out).toContain('# a ban: the action never runs');
    expect(manifestToPlain(reparse(out))).toEqual(manifestToPlain(m));
    // A key that is new goes to its place in the order of §A.4.
    const legacy = EXAMPLE_YAML.split('\n').slice(1).join('\n');
    const back = updateManifestText(legacy, exampleManifest());
    expect(back.startsWith('format: 2\nid: m_k7q3zp2xw9ha')).toBe(true);
    expect(manifestToPlain(reparse(back))).toEqual(manifestToPlain(exampleManifest()));
  });

  it('returns the old text when nothing changed', () => {
    expect(updateManifestText(EXAMPLE_YAML, exampleManifest())).toBe(EXAMPLE_YAML);
  });
});

describe('convertManifestText (§D.3)', () => {
  const legacy = EXAMPLE_YAML.split('\n').slice(1).join('\n');
  const added = [
    { use: 'gate:allow' as const, for: 'action:email.search' },
    { use: 'gate:require_approval' as const, for: 'action:calendar.create' },
  ];
  const converted = exampleManifest({ gates: [...exampleManifest().gates, ...added] });

  it('adds format: 2 as the first line and the gates after the last one, and keeps every other line as it is', () => {
    const out = convertManifestText(legacy, converted, added);
    // Every line of the old file is still there, in the same order, with its comment and its spacing.
    const inserted = '  - use: gate:allow\n    for: action:email.search\n  - use: gate:require_approval\n    for: action:calendar.create\n';
    expect(out).toBe(`format: 2\n${legacy.replace('    for: action:email.delete\n', `    for: action:email.delete\n${inserted}`)}`);
    expect(manifestToPlain(reparse(out))).toEqual(manifestToPlain(converted));
  });

  it('fills an empty list of gates, keeps its comment, and adds a list that is missing', () => {
    const one = [{ use: 'gate:allow' as const, for: 'action:web.search' }];
    const base = exampleManifest({ gates: [] });
    const empty = serializeManifest({ ...base, format: undefined }).replace('gates: []', 'gates: []        # the default applies');
    const m = { ...base, gates: one };
    const out = convertManifestText(empty, m, one);
    expect(out).toContain('gates:        # the default applies\n  - use: gate:allow\n    for: action:web.search\n');
    expect(manifestToPlain(reparse(out))).toEqual(manifestToPlain(m));
    const without = serializeManifest({ ...base, format: undefined }).replace('\ngates: []\n', '\n');
    const out2 = convertManifestText(without, m, one);
    expect(manifestToPlain(reparse(out2))).toEqual(manifestToPlain(m));
  });

  it('adds only format: 2 when no gate is needed', () => {
    const out = convertManifestText(legacy, exampleManifest(), []);
    expect(out).toBe(`format: 2\n${legacy}`);
  });
});
