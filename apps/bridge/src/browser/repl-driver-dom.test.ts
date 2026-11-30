import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import type { DialogInfo } from '@aside-tether/protocol';
import type { RawDom } from './driver.ts';
import { fakeRepl, viewport, waitFor } from './fake-repl-testkit.ts';
import { ReplDriver } from './repl-driver.ts';

const stream = { tabId: 'a', viewport, quality: 60, maxFps: 15 };

function setup(t: TestContext, opts: { dom?: boolean; domTakeMs?: number } = {}) {
  const fake = fakeRepl();
  const driver = new ReplDriver({ asideBin: fake.asideBin, profile: null, maxFps: 15, dom: opts.dom ?? true, domTakeMs: opts.domTakeMs });
  const doms: RawDom[] = [];
  driver.on('dom', (d) => doms.push(d));
  t.after(async () => {
    driver.setDomDemand(false);
    driver.setFrameDemand(false);
    await driver.close();
    fake.cleanup();
  });
  const takes = () => fake.lines().filter((l) => l.startsWith('dom ')).length;
  return { fake, driver, doms, takes };
}

test('M16 capabilities.dom follows the --dom option', () => {
  assert.equal(new ReplDriver({ asideBin: 'unused', profile: null, maxFps: 15, dom: true }).capabilities.dom, true);
  assert.equal(new ReplDriver({ asideBin: 'unused', profile: null, maxFps: 15 }).capabilities.dom, undefined);
});

test('M16 DOM-only demand: one REPL call per take, no screenshots, snapshot first then patches', { timeout: 5000 }, async (t) => {
  const { fake, driver, doms, takes } = setup(t);
  await driver.connect();
  await driver.startStream(stream);
  driver.setDomDemand(true);
  await waitFor(t, () => doms.length === 1, 'the first take is a snapshot', 2000);
  assert.equal(doms[0]!.kind, 'snap');
  assert.equal(doms[0]!.kind === 'snap' && doms[0]!.url, 'https://a.test');
  assert.deepEqual(doms[0]!.viewport, { width: 390, height: 700 });
  fake.command('dom-mutate');
  await waitFor(t, () => doms.length === 2, 'a change becomes a patch', 2000);
  assert.equal(doms[1]!.kind, 'patch');
  assert.deepEqual(doms[1]!.kind === 'patch' && doms[1]!.ops, [{ o: 'text', i: 4, v: 'changed 1' }]);
  driver.setDomDemand(false);
  await sleep(150);
  // Every Frame call carried exactly one take, and none took a picture.
  assert.equal(fake.count('call Frame'), takes());
  assert.equal(fake.count('picture a'), 0);
});

test('M16 a new document and a REPL that lost its helper both start over with a snapshot', { timeout: 5000 }, async (t) => {
  const { fake, driver, doms } = setup(t);
  await driver.connect();
  await driver.startStream(stream);
  driver.setDomDemand(true);
  await waitFor(t, () => doms.length === 1, 'first snapshot', 2000);
  const first = doms[0]!.doc;
  fake.command('dom-navigate');
  await waitFor(t, () => doms.length === 2, 'snapshot of the new document', 2000);
  assert.equal(doms[1]!.kind, 'snap');
  assert.notEqual(doms[1]!.doc, first);
  fake.command('delete-helper');
  await waitFor(t, () => fake.count('call Aside Tether bridge setup') === 2, 'the helper is installed again', 2000);
  await waitFor(t, () => doms.length === 3, 'snapshot after the helper came back', 2000);
  assert.equal(doms[2]!.kind, 'snap');
  assert.equal(doms[2]!.doc, doms[1]!.doc, 'same document: only the REPL restarted');
});

test('M16 requestDomSnapshot makes the next take a snapshot of the same document', { timeout: 5000 }, async (t) => {
  const { driver, doms } = setup(t);
  await driver.connect();
  await driver.startStream(stream);
  driver.setDomDemand(true);
  await waitFor(t, () => doms.length === 1, 'first snapshot', 2000);
  driver.requestDomSnapshot();
  await waitFor(t, () => doms.length === 2, 'requested snapshot', 2000);
  assert.equal(doms[1]!.kind, 'snap');
  assert.equal(doms[1]!.doc, doms[0]!.doc);
});

test('M16 no take while a dialog is open; takes resume after the answer', { timeout: 5000 }, async (t) => {
  const { fake, driver, doms, takes } = setup(t);
  const dialogs: DialogInfo[] = [];
  driver.on('dialog', (d) => dialogs.push(d));
  await driver.connect();
  await driver.startStream(stream);
  driver.setDomDemand(true);
  await waitFor(t, () => doms.length === 1, 'first snapshot', 2000);
  fake.command('dialog');
  await waitFor(t, () => dialogs.length === 1, 'the dialog is reported by the take calls', 2000);
  const before = takes();
  const calls = fake.count('call Frame');
  await sleep(600);
  assert.ok(fake.count('call Frame') > calls, 'page state is still polled');
  assert.ok(fake.count('call Frame') - calls <= 3, 'at the idle pace, not in a tight loop');
  assert.equal(takes(), before, 'no take reaches a page that shows a dialog');
  await driver.respondDialog(dialogs[0]!.id, true);
  fake.command('dom-mutate');
  await waitFor(t, () => doms.length === 2, 'takes resume after the answer', 2000);
});

test('M16 pacing: 120 ms while the page changes, 400 ms once it stays still', { timeout: 6000 }, async (t) => {
  const { fake, driver, doms } = setup(t);
  await driver.connect();
  await driver.startStream(stream);
  driver.setDomDemand(true);
  await waitFor(t, () => doms.length === 1, 'first snapshot', 2000);
  // Five empty takes at the busy pace (~0.6 s), then the idle pace.
  await sleep(1000);
  const idleFrom = fake.count('call Frame');
  await sleep(1200);
  const idleCalls = fake.count('call Frame') - idleFrom;
  assert.ok(idleCalls >= 2 && idleCalls <= 4, `about one take per 400 ms when still, got ${idleCalls} in 1.2 s`);
  // Input wakes the loop at once instead of waiting out the idle pause.
  const before = fake.count('call Frame');
  await driver.input({ type: 'key', key: 'Tab', modifiers: 0 });
  await waitFor(t, () => fake.count('call Frame') > before, 'a take right after input', 150);
});

test('M16 a page that stops answering takes is reported once and never reloaded', { timeout: 5000 }, async (t) => {
  const { fake, driver, doms } = setup(t, { domTakeMs: 100 });
  const fails: string[] = [];
  const stalls: unknown[] = [];
  driver.on('domFail', (r) => fails.push(r));
  driver.on('stalled', (...a) => stalls.push(a));
  await driver.connect();
  await driver.startStream(stream);
  driver.setDomDemand(true);
  await waitFor(t, () => doms.length === 1, 'first snapshot', 2000);
  fake.command('dom-hang');
  await waitFor(t, () => fails.length === 1, 'three timed-out takes are reported', 3000);
  assert.deepEqual(fails, ['timeout']);
  await sleep(500);
  assert.equal(fails.length, 1, 'reported once');
  assert.equal(fake.count('reload a'), 0, 'a slow take is not a tab that stopped drawing');
  assert.deepEqual(stalls, []);
});

test('M16 frames and DOM together: the take rides on the screenshot call', { timeout: 5000 }, async (t) => {
  const { fake, driver, doms, takes } = setup(t);
  const frames: unknown[] = [];
  driver.on('frame', (f) => frames.push(f));
  await driver.connect();
  await driver.startStream(stream);
  driver.setFrameDemand(true);
  driver.setDomDemand(true);
  await waitFor(t, () => doms.length >= 1 && frames.length >= 3, 'pictures and the snapshot', 2000);
  driver.setFrameDemand(false);
  driver.setDomDemand(false);
  await sleep(150);
  assert.ok(takes() <= fake.count('call Frame'), 'no call of its own for a take');
  assert.ok(fake.count('picture a') >= 3);
});

test('M16 without --dom, DOM demand does nothing and frame calls carry no take', { timeout: 5000 }, async (t) => {
  const { fake, driver, doms, takes } = setup(t, { dom: false });
  const frames: unknown[] = [];
  driver.on('frame', (f) => frames.push(f));
  await driver.connect();
  await driver.startStream(stream);
  driver.setDomDemand(true);
  await sleep(200);
  assert.equal(fake.count('call Frame'), 0, 'no loop for DOM demand alone');
  driver.setFrameDemand(true);
  await waitFor(t, () => frames.length >= 2, 'pictures as before', 2000);
  driver.setFrameDemand(false);
  assert.equal(takes(), 0);
  assert.equal(doms.length, 0);
});

test('M16 a helper that throws in the page is reported once with its error, not retried silently forever', { timeout: 5000 }, async (t) => {
  const { fake, driver, doms } = setup(t);
  const fails: [string, string][] = [];
  driver.on('domFail', (r, detail) => fails.push([r, detail]));
  await driver.connect();
  await driver.startStream(stream);
  driver.setDomDemand(true);
  await waitFor(t, () => doms.length === 1, 'first snapshot', 2000);
  fake.command('dom-error');
  await waitFor(t, () => fails.length === 1, 'three failed takes are reported', 3000);
  assert.equal(fails[0]![0], 'error');
  assert.match(fails[0]![1], /reading 'set'/);
  await sleep(400);
  assert.equal(fails.length, 1, 'reported once');
});
