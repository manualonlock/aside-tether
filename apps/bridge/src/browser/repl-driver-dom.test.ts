import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { FRAME_ID_BASE, type DialogInfo } from '@aside-tether/protocol';
import type { RawDom } from './driver.ts';
import { fakeRepl, viewport, waitFor } from './fake-repl-testkit.ts';
import { ReplDriver } from './repl-driver.ts';

const stream = { tabId: 'a', viewport, quality: 60, maxFps: 15 };

function setup(t: TestContext, opts: { dom?: boolean; domTakeMs?: number } = {}) {
  // A hanging tab (dom-hang) is given up quickly when the driver closes.
  const fake = fakeRepl();
  const driver = new ReplDriver({ asideBin: fake.asideBin, profile: null, maxFps: 15, dom: opts.dom ?? true, domTakeMs: opts.domTakeMs, closeCleanupMs: 200 });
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
  // B-031: the base and URL the page has at the patch travel with it (pushState changes both).
  assert.deepEqual(doms[1]!.kind === 'patch' && [doms[1]!.base, doms[1]!.url], ['https://a.test/pushed/', 'https://a.test/pushed/1']);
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

test('B-110 a snapshot over Aside\'s 32 KB output cut reaches the phone whole (through a file of the REPL session)', { timeout: 5000 }, async (t) => {
  const { fake, driver, doms } = setup(t);
  await driver.connect();
  await driver.startStream(stream);
  fake.command('dom-large');
  driver.setDomDemand(true);
  await waitFor(t, () => doms.length === 1, 'the big page\'s snapshot arrives', 2000);
  assert.equal(doms[0]!.kind, 'snap');
  const text = doms[0]!.kind === 'snap' ? JSON.stringify(doms[0]!.root) : '';
  assert.ok(text.length > 100_000, `the whole document (${text.length} chars)`);
  assert.ok(text.includes('END'), 'its last text node is there');
  assert.equal(fake.count('output capped Frame'), 0, 'no frame call output was cut');
  // The take after it is small again, and printed as before.
  fake.command('dom-mutate');
  await waitFor(t, () => doms.length === 2, 'a patch follows', 2000);
  assert.equal(doms[1]!.kind, 'patch');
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

test('B-108 a page restored from the back/forward cache at the rev the bridge acked last is sent as a snapshot', { timeout: 5000 }, async (t) => {
  const { fake, driver, doms } = setup(t);
  await driver.connect();
  await driver.startStream(stream);
  driver.setDomDemand(true);
  await waitFor(t, () => doms.length === 1, 'first snapshot', 2000);
  const first = doms[0]!.doc;
  fake.command('dom-navigate');
  await waitFor(t, () => doms.length === 2, 'snapshot of the new document', 2000);
  // Back: the first document comes back with its helper state (same rev as the second one's).
  fake.command('dom-restore');
  await waitFor(t, () => doms.length === 3, 'snapshot of the restored document', 2000);
  assert.equal(doms[2]!.kind, 'snap');
  assert.equal(doms[2]!.doc, first);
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

// ---------------------------------------------------------------- Phase 2: interaction

async function mirrored(t: TestContext) {
  const ctx = setup(t);
  await ctx.driver.connect();
  await ctx.driver.startStream(stream);
  ctx.driver.setDomDemand(true);
  await waitFor(t, () => ctx.doms.length === 1, 'first snapshot', 2000);
  const clicks = () => ctx.fake.lines().filter((l) => l.startsWith('click '));
  return { ...ctx, doc: ctx.doms[0]!.doc, clicks };
}

test('M16b a tap is checked in the page and clicked in one input job, then the page is looked at at once', { timeout: 5000 }, async (t) => {
  const { fake, driver, doc, doms, clicks } = await mirrored(t);
  await sleep(700); // idle pace from here on
  const takes = doms.length;
  const calls = fake.count('call Tap node');
  const r = await driver.domTap({ tabId: 'a', doc, node: 3, fx: 0.5, fy: 0.2, text: 'hello a' });
  assert.deepEqual(r, { ok: true });
  assert.equal(fake.count('call Tap node') - calls, 1, 'one REPL call');
  assert.deepEqual(clicks(), ['click a 60,30'], 'trusted mouse input at the point the page chose');
  fake.command('dom-mutate');
  const tappedAt = performance.now();
  await waitFor(t, () => doms.length > takes, 'a take right after the tap', 300);
  assert.ok(performance.now() - tappedAt < 300, 'not at the idle pace');
});

test('M16b stale document, removed node, recycled node and an overlay are refused without a click', { timeout: 6000 }, async (t) => {
  const { fake, driver, doc, clicks } = await mirrored(t);
  // The page moved on to another document after the phone's last snapshot (no take in between).
  fake.command('dom-navigate');
  assert.deepEqual(await driver.domTap({ tabId: 'a', doc, node: 3, fx: 0.5, fy: 0.5 }), { ok: false, reason: 'stale' }, 'checked when it runs, not on arrival');
  const fresh = await mirrored(t);
  fresh.fake.command('dom-remove');
  assert.deepEqual(await fresh.driver.domTap({ tabId: 'a', doc: fresh.doc, node: 5, fx: 0.5, fy: 0.5, text: '' }), { ok: false, reason: 'gone' });
  fresh.fake.command('dom-recycle');
  assert.deepEqual(await fresh.driver.domTap({ tabId: 'a', doc: fresh.doc, node: 3, fx: 0.5, fy: 0.5, text: 'hello a' }), { ok: false, reason: 'changed' }, 'a reused node shows another row');
  fresh.fake.command('dom-cover');
  assert.deepEqual(await fresh.driver.domTap({ tabId: 'a', doc: fresh.doc, node: 3, fx: 0.5, fy: 0.5 }), { ok: false, reason: 'covered' });
  assert.deepEqual([...clicks(), ...fresh.clicks()], [], 'nothing was clicked');
});

test('M16b a tap for another tab is refused, also when it was queued before the switch', { timeout: 6000 }, async (t) => {
  const { fake, driver, doc, clicks } = await mirrored(t);
  await driver.startStream({ ...stream, tabId: 'b' });
  assert.deepEqual(await driver.domTap({ tabId: 'a', doc, node: 3, fx: 0.5, fy: 0.5 }), { ok: false, reason: 'stale' });
  assert.equal(fake.count('call Tap node'), 0, 'refused before the REPL');
  // Queued for tab b's document while the switch back to a is in flight: the page check refuses it.
  const bdoc = (await waitForSnap(t, driver)).doc;
  const switching = driver.startStream(stream);
  const tap = driver.domTap({ tabId: 'b', doc: bdoc, node: 3, fx: 0.5, fy: 0.5 });
  await switching;
  assert.equal((await tap).ok, false);
  assert.deepEqual(clicks(), []);
});

async function waitForSnap(t: TestContext, driver: ReplDriver): Promise<Extract<RawDom, { kind: 'snap' }>> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('no snapshot')), 2000);
    t.after(() => clearTimeout(timer));
    const on = (d: RawDom) => {
      if (d.kind !== 'snap') return;
      clearTimeout(timer);
      driver.off('dom', on);
      resolve(d);
    };
    driver.on('dom', on);
  });
}

test('M16b mirrored scrolling: latest position per node, one REPL call for a burst, a take after it', { timeout: 5000 }, async (t) => {
  const { fake, driver, doc } = await mirrored(t);
  await sleep(700);
  // A burst: the first one runs at once, the rest wait for it and coalesce (nested scrollers keep their own).
  for (let y = 10; y <= 300; y += 10) driver.domScroll({ tabId: 'a', doc, node: 0, x: 0, y });
  driver.domScroll({ tabId: 'a', doc, node: 42, x: 0, y: 120 });
  driver.domScroll({ tabId: 'a', doc, node: 42, x: 5, y: 160 });
  const scrolls = () => fake.lines().filter((l) => l.startsWith('domscroll '));
  const final = `domscroll a doc ${doc} 0:0,300 42:5,160`;
  await waitFor(t, () => scrolls().includes(final), 'the page is scrolled to the latest positions', 1000);
  assert.deepEqual(scrolls(), [`domscroll a doc ${doc} 0:0,10`, final], 'two REPL calls for 32 positions');
  const after = () => fake.lines().slice(fake.lines().indexOf(final) + 1);
  await waitFor(t, () => after().some((l) => l.startsWith('dom ')), 'a take follows the scroll at once', 250);
  // Another tab's scroll never reaches this page.
  driver.domScroll({ tabId: 'b', doc, node: 0, x: 0, y: 999 });
  await sleep(200);
  assert.equal(scrolls().length, 2);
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

test('B-088 HTML demand that comes back on the same stream reports a page that still fails again', { timeout: 10_000 }, async (t) => {
  const { fake, driver, doms } = setup(t);
  const fails: string[] = [];
  driver.on('domFail', (r) => fails.push(r));
  await driver.connect();
  await driver.startStream(stream);
  driver.setDomDemand(true);
  await waitFor(t, () => doms.length === 1, 'first snapshot', 2000);
  fake.command('dom-error');
  await waitFor(t, () => fails.length === 1, 'three failed takes are reported', 3000);
  // The hub stops asking (its viewers show pictures); then a phone tries HTML again, same stream.
  driver.setDomDemand(false);
  await sleep(150);
  driver.requestDomSnapshot();
  driver.setDomDemand(true);
  await waitFor(t, () => fails.length === 2, 'the next three failed takes are reported again', 3000);
  assert.deepEqual(fails, ['error', 'error']);
  await sleep(400);
  assert.equal(fails.length, 2, 'still once per run of failures');
});

const takeLines = (lines: string[], tab: string) => lines.map((l, i) => (new RegExp(`^dom (snap|patch|none) ${tab}\\b`).test(l) ? i : -1)).filter((i) => i >= 0);

test('B-002 the last HTML viewer leaving releases the page (once), and the next viewer starts at a snapshot', { timeout: 5000 }, async (t) => {
  const { fake, driver, doms } = setup(t);
  await driver.connect();
  await driver.startStream(stream);
  driver.setDomDemand(true);
  await waitFor(t, () => doms.length === 1, 'first snapshot', 2000);
  driver.setDomDemand(false);
  await driver.releaseDom();
  assert.equal(fake.count('dom-release a'), 1);
  const lines = fake.lines();
  assert.ok(lines.indexOf('dom-release a') > takeLines(lines, 'a').at(-1)!, 'released after the last take');
  await driver.releaseDom();
  await driver.stopStream();
  assert.equal(fake.count('dom-release a'), 1, 'nothing left to release: no second call');
  assert.equal(fake.count('call Leave HTML mode'), 1);
  // A viewer comes back: a new helper state, so a snapshot of another doc id.
  await driver.startStream(stream);
  driver.setDomDemand(true);
  await waitFor(t, () => doms.length === 2, 'snapshot after the release', 2000);
  assert.equal(doms[1]!.kind, 'snap');
  assert.notEqual(doms[1]!.doc, doms[0]!.doc);
});

test('B-002 stopStream alone releases the page, with site patches off', { timeout: 5000 }, async (t) => {
  const { fake, driver, doms } = setup(t);
  await driver.connect();
  await driver.startStream(stream);
  driver.setDomDemand(true);
  await waitFor(t, () => doms.length === 1, 'first snapshot', 2000);
  await driver.stopStream();
  assert.equal(fake.count('dom-release a'), 1);
  assert.equal(fake.count('call Remove site patch'), 0, 'no site patches configured');
});

test('B-002 a stream that never mirrored is not touched: no release call', { timeout: 5000 }, async (t) => {
  const { fake, driver } = setup(t);
  await driver.connect();
  await driver.startStream(stream);
  driver.setFrameDemand(true);
  await waitFor(t, () => fake.count('picture a') > 0, 'a picture', 2000);
  driver.setFrameDemand(false);
  await driver.releaseDom();
  await driver.stopStream();
  assert.equal(fake.count('call Leave HTML mode'), 0);
  assert.equal(fake.count('dom-release a'), 0);
});

test('B-002 switching tabs in HTML mode releases the tab mirrored before', { timeout: 5000 }, async (t) => {
  const { fake, driver, doms } = setup(t);
  await driver.connect();
  await driver.startStream(stream);
  driver.setDomDemand(true);
  await waitFor(t, () => doms.length === 1, 'snapshot of a', 2000);
  await driver.startStream({ ...stream, tabId: 'b' });
  await waitFor(t, () => doms.some((d) => d.kind === 'snap' && d.url === 'https://b.test'), 'snapshot of b', 2000);
  assert.equal(fake.count('dom-release a'), 1, 'tab a got its page back');
  assert.equal(fake.count('dom-release b'), 0, 'tab b is still mirrored');
  const lines = fake.lines();
  assert.ok(lines.indexOf('dom-release a') < takeLines(lines, 'b')[0]!, 'before the first take of b');
  await driver.stopStream();
  assert.equal(fake.count('dom-release b'), 1);
  assert.equal(fake.count('dom-release a'), 1);
});

test('B-002 a take queued before the release runs first: nothing re-installs the helper afterwards', { timeout: 5000 }, async (t) => {
  const { fake, driver, doms } = setup(t);
  await driver.connect();
  await driver.startStream(stream);
  driver.setDomDemand(true);
  await waitFor(t, () => doms.length === 1, 'first snapshot', 2000);
  // Hold the REPL so the next take sits in the queue when the last viewer leaves.
  const queue = (driver as unknown as { queue: { input(run: () => Promise<void>): Promise<void>; lo: unknown[] } }).queue;
  const held = queue.input(() => sleep(250));
  driver.requestDomSnapshot();
  await waitFor(t, () => queue.lo.length === 1, 'a take is queued behind the held call', 2000);
  driver.setDomDemand(false);
  await driver.releaseDom();
  await held;
  await sleep(100);
  const lines = fake.lines();
  assert.equal(fake.count('dom-release a'), 1);
  assert.equal(takeLines(lines, 'a').length, 2, 'the queued take did run');
  assert.ok(lines.indexOf('dom-release a') > takeLines(lines, 'a').at(-1)!, 'and the release came after it');
});

test('B-002/B-005 close releases the mirror before the REPL goes away; a tab that hangs cannot hold the close', { timeout: 5000 }, async (t) => {
  const { fake, driver, doms } = setup(t);
  await driver.connect();
  await driver.startStream(stream);
  driver.setDomDemand(true);
  await waitFor(t, () => doms.length === 1, 'first snapshot', 2000);
  await driver.close();
  assert.equal(fake.count('dom-release a'), 1);

  const second = setup(t, { domTakeMs: 60 });
  await second.driver.connect();
  await second.driver.startStream(stream);
  second.driver.setDomDemand(true);
  await waitFor(t, () => second.doms.length === 1, 'first snapshot', 2000);
  second.fake.command('dom-hang');
  await waitFor(t, () => second.fake.lines().filter((l) => l === 'call Frame').length >= 3, 'takes go on', 2000);
  const t0 = performance.now();
  await second.driver.close();
  assert.ok(performance.now() - t0 < 900, `close is bounded (${Math.round(performance.now() - t0)} ms)`);
  assert.equal(second.fake.count('dom-release a'), 0, 'the hanging tab could not be released');
});

test('F1 blocked: Aside refusing the tab ("values filled by Aside Vault") is one domFail blocked at the first take', { timeout: 5000 }, async (t) => {
  const { fake, driver, doms } = setup(t);
  const fails: string[] = [];
  driver.on('domFail', (r) => fails.push(r));
  await driver.connect();
  await driver.startStream(stream);
  fake.command('dom-vault');
  driver.setDomDemand(true);
  await waitFor(t, () => fails.length === 1, 'reported at once', 1000);
  assert.deepEqual(fails, ['blocked']);
  assert.equal(fake.count('call Frame'), 1, 'no three-take wait');
  await sleep(400);
  assert.deepEqual(fails, ['blocked'], 'reported once');
  assert.equal(doms.length, 0);
});

test('F1 a frame of another origin: one REPL call per tick, its snapshot goes into the page snapshot, its changes are remapped ops; taps and scroll go through it', { timeout: 6000 }, async (t) => {
  const { fake, driver, doms } = setup(t);
  await driver.connect();
  await driver.startStream(stream);
  fake.command('dom-frame');
  driver.setDomDemand(true);
  await waitFor(t, () => doms.length === 1, 'first snapshot', 2000);
  const snap = doms[0]!;
  assert.equal(snap.kind, 'snap');
  const K = FRAME_ID_BASE;
  const host = snap.kind === 'snap' ? JSON.stringify(snap.root) : '';
  assert.match(host, new RegExp(`"i":8,"n":"iframe","c":\\[\\{"i":${K + 9},"n":"#doc"`), 'the frame document is the host child, its ids remapped');
  assert.doesNotMatch(host, /"i":8,"n":"iframe","box"/, 'no placeholder any more');
  fake.command('dom-frame-mutate');
  await waitFor(t, () => doms.length === 2, 'a frame change', 2000);
  assert.deepEqual(doms[1]!.kind === 'patch' && doms[1]!.ops, [{ o: 'text', i: K + 3, v: 'accepted' }]);
  driver.setDomDemand(false);
  await sleep(150);
  assert.equal(fake.count('call Frame'), fake.lines().filter((l) => l.startsWith('dom ')).length, 'the frame takes ride on the page take: one MCP call per tick');
  // A tap on a node of the frame: the frame's helper, then the page's at the host, then the mouse.
  const r = await driver.domTap({ tabId: 'a', doc: snap.doc, node: K + 2, fx: 0.5, fy: 0.5 });
  assert.deepEqual(r, { ok: true });
  assert.ok(fake.lines().includes('frame tap a node 2'));
  assert.ok(fake.lines().includes('host tap a node 8 at 5,6'));
  assert.ok(fake.lines().includes('click a 105,206'));
  driver.domScroll({ tabId: 'a', doc: snap.doc, node: K + 9, x: 0, y: 40 });
  await waitFor(t, () => fake.lines().includes('frame scroll a 0:0,40'), 'the frame window scrolls in its frame', 1000);
});

test('P-html-framecanvas an unreadable canvas in a mirrored frame: its take asks for the viewport shot and the canvas is a crop of it at the frame offset', { timeout: 6000 }, async (t) => {
  const { fake, driver, doms } = setup(t);
  await driver.connect();
  await driver.startStream(stream);
  fake.command('dom-frame-canvas');
  driver.setDomDemand(true);
  await waitFor(t, () => doms.some((d) => d.pics?.some((p) => p.shot)), 'a crop of the viewport shot', 3000);
  const d = doms.find((x) => x.pics?.some((p) => p.shot))!;
  assert.deepEqual(d.pics!.filter((p) => p.shot), [{ i: FRAME_ID_BASE + 4, shot: true, w: 300, h: 150, crop: [10, 40, viewport.width, viewport.height] }], 'the canvas placeholder of the frame, not its body');
  const sent = JSON.stringify(doms.map((x) => (x.kind === 'snap' ? x.root : x.ops)));
  assert.ok(sent.includes(`{"i":${FRAME_ID_BASE + 4},"n":"canvas"`), 'the crop targets a canvas placeholder the phone has');
  assert.ok(d.shot && d.shot.length > 0, 'the shot goes with it');
});

test('P-html-framecanvas the same shot bytes go out again once a frame canvas comes into view (the pacer keys on the crops as sent)', { timeout: 9000 }, async (t) => {
  const { fake, driver, doms } = setup(t);
  await driver.connect();
  await driver.startStream(stream);
  fake.command('dom-frame-canvas-off');
  driver.setDomDemand(true);
  await waitFor(t, () => fake.count('picture a') >= 1, 'a viewport shot while the frame is out of view', 3000);
  await sleep(300);
  assert.ok(!doms.some((d) => d.pics?.some((p) => p.shot)), 'no crop: the frame is below the viewport');
  fake.command('dom-frame-move');
  await waitFor(t, () => doms.some((d) => d.pics?.some((p) => p.shot)), 'the crop with the next (identical) shot', 6000);
  const d = doms.find((x) => x.pics?.some((p) => p.shot))!;
  assert.deepEqual(d.pics!.filter((p) => p.shot)[0]?.crop, [10, 40, viewport.width, viewport.height]);
});

test('P-html-framecanvas a mirrored frame without unreadable boxes takes no viewport shot', { timeout: 6000 }, async (t) => {
  const { fake, driver, doms } = setup(t);
  await driver.connect();
  await driver.startStream(stream);
  fake.command('dom-frame');
  driver.setDomDemand(true);
  await waitFor(t, () => doms.length >= 1, 'first snapshot', 2000);
  await sleep(300);
  assert.ok(!doms.some((d) => d.shot || d.pics?.length), 'no pictures, no shot');
});
