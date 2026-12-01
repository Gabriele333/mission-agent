import { afterEach, describe, expect, it } from 'vitest';
import type { MissionId, Subscription, ToolSettings, TriggerEvent, TriggerInstance } from '../../../types.js';
import { createOwnWrites } from '../own-writes.js';
import { googleRig, signIn, type GoogleRig } from '../test-helpers.js';
import type { DriveFolder } from './folders.js';
import { createFolderCache } from './locate.js';
import { driveOperationsOf, limitsOf } from './tool.js';
import { checkDriveManifest, createDriveTrigger, drivePositionKey, MAX_DRIVE_EVENTS_PER_CHECK, validateDriveParams } from './trigger.js';

/** The trigger trigger:drive.changed (§A.6, §B.2), against the fake Google. No test reaches the real service. */

let rigs: GoogleRig[] = [];
let instances: TriggerInstance[] = [];
afterEach(async () => {
  for (const i of instances) await i.stop();
  instances = [];
  for (const r of rigs) await r.stop();
  rigs = [];
});

const A = 'm_watcher_a';
const B = 'm_watcher_b';

async function setup() {
  const r = await googleRig();
  rigs.push(r);
  const invoices = r.fake.addDriveFolder('Invoices');
  const year = r.fake.addDriveFolder('2026', [invoices.id]);
  const priv = r.fake.addDriveFolder('Private');
  const old = r.fake.addDriveFile({ name: 'old.txt', parents: [invoices.id], text: 'old' });
  const folders: DriveFolder[] = [{ key: 'invoices', id: invoices.id, name: 'Invoices', level: 'write', driveId: null }];
  await signIn(r, 'work', { drive: 'write' }, { driveFolders: folders });
  const settings = new Map<MissionId, ToolSettings | undefined>([
    [A, { folders: { invoices: 'write' } }],
    [B, { folders: { invoices: 'read' } }],
  ]);
  const clock = { ms: 1_000_000 };
  const cache = createFolderCache(() => clock.ms);
  const ownWrites = createOwnWrites(() => clock.ms);
  const events: { missionId: MissionId; event: TriggerEvent }[] = [];
  const notices: { text: string; missions: MissionId[] }[] = [];
  const saved = new Map<string, string>();
  const t = createDriveTrigger({ manager: r.manager, cacheOf: () => cache, settingsOf: (m) => settings.get(m), ownWrites, setTimer: () => 0, clearTimer: () => {} });
  const inst = t.definition.create({
    emit: (missionId, event) => events.push({ missionId, event }),
    credentials: {},
    position: { get: (k) => saved.get(k), set: (k, v) => void saved.set(k, v), delete: (k) => void saved.delete(k) },
    notify: (text, missions) => notices.push({ text, missions }),
  });
  if (inst === null || inst === undefined) throw new Error('no instance');
  instances.push(inst);
  const sub = (missionId: MissionId, extra: Record<string, unknown> = {}): Subscription => ({ missionId, triggerId: 'trigger:drive.changed', params: { account: 'work', folder: 'invoices', ...extra } }) as Subscription;
  const driveRequests = () => r.fake.requests.filter((x) => x.path.startsWith('/drive/v3/changes'));
  return { r, t, inst, events, notices, saved, settings, sub, invoices, year, priv, old, cache, ownWrites, driveRequests };
}

describe('the parameters of trigger:drive.changed (§B.2)', () => {
  it('checks the account, the folder key and the name filter', () => {
    const exists = (n: string) => n === 'work';
    expect(validateDriveParams({ account: 'work', folder: 'invoices' }, exists)).toBeNull();
    expect(validateDriveParams({ account: 'work', folder: 'invoices', name_contains: 'march' }, exists)).toBeNull();
    expect(validateDriveParams({ account: 'work' }, exists)).toContain('needs "folder"');
    expect(validateDriveParams({ folder: 'invoices' }, exists)).toContain('needs "account"');
    expect(validateDriveParams({ account: 'home', folder: 'invoices' }, exists)).toContain('there is no Google account with that name');
    expect(validateDriveParams({ account: 'work', folder: 'Invoices' }, exists)).toContain('"folder" must be the key');
    expect(validateDriveParams({ account: 'work', folder: 'invoices', name_contains: '' }, exists)).toContain('"name_contains"');
    expect(validateDriveParams({ account: 'work', folder: 'invoices', path: 'x' }, exists)).toContain('unknown parameters: path');
  });

  it("needs the account's Drive tool with get_file not off, and the folder among its folders", () => {
    const params = { account: 'work', folder: 'invoices' };
    const gate = { use: 'gate:allow' as const, for: 'action:drive_work.get_file' };
    expect(checkDriveManifest(params, { tools: [], gates: [] })).toContain('needs the tool tool:drive_work');
    expect(checkDriveManifest(params, { tools: ['tool:drive_work'], gates: [{ use: 'gate:allow', for: 'action:drive_work.read_file' }], toolSettings: { 'tool:drive_work': { folders: { invoices: 'read' } } } })).toContain('get_file set to Ask or Allowed');
    expect(checkDriveManifest(params, { tools: ['tool:drive_work'], gates: [gate] })).toBe('needs the folder invoices among the folders of tool:drive_work: the mission reads the file in that folder.');
    expect(checkDriveManifest(params, { tools: ['tool:drive_work'], gates: [gate], toolSettings: { 'tool:drive_work': { folders: { reports: 'read' } } } })).toContain('needs the folder invoices');
    expect(checkDriveManifest(params, { tools: ['tool:drive_work'], gates: [gate], toolSettings: { 'tool:drive_work': { folders: { invoices: 'read' } } } })).toBeNull();
  });
});

describe('the watcher of trigger:drive.changed (§A.6)', () => {
  it('makes no request without a subscription, and gives nothing old at its first start', async () => {
    const s = await setup();
    await s.inst.setSubscriptions([]);
    expect(s.driveRequests()).toEqual([]);
    await s.inst.setSubscriptions([s.sub(A)]);
    await s.t.control.tick('work');
    expect(s.saved.get(`${drivePositionKey('work')}`)).toBeDefined();
    expect(s.events).toEqual([]);
    expect(s.t.control.watching()).toEqual(['work']);
  });

  it('gives one event for each file that is added, changed, renamed, moved in or trashed in the folder, and none for one outside', async () => {
    const s = await setup();
    await s.inst.setSubscriptions([s.sub(A)]);
    await s.t.control.tick('work');
    const added = s.r.fake.addDriveFile({ name: 'march.txt', parents: [s.year.id], text: 'March', lastModifyingUser: { displayName: 'Anna', emailAddress: 'anna@example.com' } });
    s.r.fake.addDriveFile({ name: 'outside.txt', parents: [s.priv.id], text: 'x' });
    await s.t.control.tick('work');
    expect(s.events.map((e) => [e.missionId, e.event.summary])).toEqual([[A, 'File changed in invoices: march.txt']]);
    const e = s.events[0]?.event;
    expect(e?.key).toBe(`drive:work:${added.id}:${s.r.fake.driveChanges.find((c) => c.fileId === added.id)?.time}`);
    expect(e?.data).toMatchObject({ account: 'work', folder: 'invoices', file_id: added.id, name: 'march.txt', type: 'text/plain', changed_by: 'Anna <anna@example.com>', in_trash: false });
    s.events.length = 0;
    s.r.fake.changeDriveFile(s.old.id, { text: 'changed' });
    await s.t.control.tick('work');
    s.r.fake.changeDriveFile(s.old.id, { name: 'renamed.txt' });
    await s.t.control.tick('work');
    const moved = s.r.fake.addDriveFile({ name: 'moved-in.txt', parents: [s.priv.id], text: 'x' });
    await s.t.control.tick('work');
    // Made outside the folder: no event yet.
    expect(s.events.map((x) => x.event.summary)).not.toContain('File changed in invoices: moved-in.txt');
    s.r.fake.changeDriveFile(moved.id, { parents: [s.invoices.id] });
    await s.t.control.tick('work');
    s.r.fake.changeDriveFile(s.old.id, { trashed: true });
    await s.t.control.tick('work');
    expect(s.events.map((x) => x.event.summary)).toEqual(['File changed in invoices: old.txt', 'File changed in invoices: renamed.txt', 'File changed in invoices: moved-in.txt', 'File changed in invoices: renamed.txt']);
    expect(s.events.at(-1)?.event.data).toMatchObject({ in_trash: true });
  });

  it('takes a new position when Google no longer accepts the saved one, gives nothing, and says so', async () => {
    const s = await setup();
    await s.inst.setSubscriptions([s.sub(A)]);
    await s.t.control.tick('work');
    s.r.fake.addDriveFile({ name: 'lost.txt', parents: [s.invoices.id], text: 'x' });
    s.r.fake.minDriveSeq = s.r.fake.driveSeq;
    await s.t.control.tick('work');
    expect(s.events).toEqual([]);
    expect(s.notices[0]?.text).toContain('Google no longer accepts the saved position. The agent starts again from now.');
    expect(s.notices[0]?.missions).toEqual([A]);
    s.r.fake.addDriveFile({ name: 'after.txt', parents: [s.invoices.id], text: 'x' });
    await s.t.control.tick('work');
    expect(s.events.map((x) => x.event.summary)).toEqual(['File changed in invoices: after.txt']);
  });

  it('skips a change that a mission made with its own tool, for that mission only', async () => {
    const s = await setup();
    await s.inst.setSubscriptions([s.sub(A), s.sub(B)]);
    await s.t.control.tick('work');
    const ops = driveOperationsOf('work', { manager: s.r.manager, paths: s.r.paths, cacheOf: () => s.cache, ownWrites: s.ownWrites }, A, () => limitsOf(s.r.manager.get('work'), s.settings.get(A)));
    await ops.rename({ file_id: s.old.id, new_name: 'mine.txt' });
    await s.t.control.tick('work');
    expect(s.events.map((x) => [x.missionId, x.event.summary])).toEqual([[B, 'File changed in invoices: mine.txt']]);
  });

  it('gives nothing to a mission that lost the folder, and keeps to name_contains', async () => {
    const s = await setup();
    await s.inst.setSubscriptions([s.sub(A), s.sub(B, { name_contains: 'MARCH' })]);
    await s.t.control.tick('work');
    s.settings.set(A, undefined);
    s.r.fake.addDriveFile({ name: 'april.txt', parents: [s.invoices.id], text: 'x' });
    s.r.fake.addDriveFile({ name: 'March totals.txt', parents: [s.invoices.id], text: 'x' });
    await s.t.control.tick('work');
    expect(s.events.map((x) => [x.missionId, x.event.summary])).toEqual([[B, 'File changed in invoices: March totals.txt']]);
  });

  it('gives at most a fixed number of events in one check, with a notice', async () => {
    const s = await setup();
    await s.inst.setSubscriptions([s.sub(A)]);
    await s.t.control.tick('work');
    for (let i = 0; i < MAX_DRIVE_EVENTS_PER_CHECK + 5; i++) s.r.fake.addDriveFile({ name: `f${i}.txt`, parents: [s.invoices.id], text: 'x' });
    await s.t.control.tick('work');
    expect(s.events).toHaveLength(MAX_DRIVE_EVENTS_PER_CHECK);
    expect(s.notices[0]?.text).toContain(`gave the last ${MAX_DRIVE_EVENTS_PER_CHECK} and skipped 5 others`);
  });
});
