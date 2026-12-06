import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import type { PageState } from '@aside-tether/protocol';
import { toRequestError } from '../server/client-session.ts';
import { navFailure } from './driver.ts';
import { fakeRepl, viewport, waitFor } from './fake-repl-testkit.ts';
import { ReplDriver } from './repl-driver.ts';

const stream = { tabId: 'a', viewport, quality: 60, maxFps: 15 };
const tap = (driver: ReplDriver, x: number, y: number) =>
  driver.input({ type: 'touch', phase: 'start', points: [{ id: 1, x, y }] }).then(() => driver.input({ type: 'touch', phase: 'end', points: [{ id: 1, x, y }] }));

/** `patchedHosts`: sites with a phone patch (site-patches.ts). */
async function setup(t: TestContext, patchedHosts: string[] = []) {
  const fake = fakeRepl();
  const sitePatchesDir = join(fake.dir, 'patches');
  if (patchedHosts.length) mkdirSync(sitePatchesDir);
  for (const host of patchedHosts) writeFileSync(join(sitePatchesDir, host + '.css'), 'body{zoom:2}');
  const driver = new ReplDriver({ asideBin: fake.asideBin, profile: null, maxFps: 15, ...(patchedHosts.length ? { sitePatchesDir } : {}) });
  const pages: PageState[] = [];
  driver.on('page', (page) => pages.push(page));
  t.after(async () => {
    await driver.close();
    fake.cleanup();
  });
  await driver.connect();
  await driver.startStream(stream);
  /** The streamed tab's next goto behaves as `mode` says (the fake reads it at its next call). */
  const arm = async (mode: 'nav-hang' | 'nav-unready' | 'nav-fail' | 'nav-fail-page' | 'history-back' | 'nav-uncommitted' | 'nav-commit' | 'nav-commit-loading' | 'nav-subframe' | 'nav-invalid' | 'nav-stuck' | 'nav-aged' | 'timeout-shot') => {
    fake.command(mode);
    await driver.listTabs();
  };
  return { fake, driver, pages, arm };
}

/** How long `run` takes, in ms. */
async function timed(run: () => Promise<unknown>): Promise<number> {
  const t0 = performance.now();
  await run();
  return Math.round(performance.now() - t0);
}

test('T1 B-041/B-045 a goto that never becomes ready is answered early; tabs and taps are answered meanwhile', { timeout: 8000 }, async (t) => {
  const { fake, driver, arm } = await setup(t);
  await arm('nav-hang');
  const t0 = performance.now();
  const nav = driver.navigate('goto', 'https://slow.test/');
  nav.catch(() => {});
  await sleep(100);
  const listMs = await timed(() => driver.listTabs());
  assert.ok(listMs < 2000, `tabs.list waited ${listMs} ms behind the goto`);
  const page = await nav;
  const navMs = Math.round(performance.now() - t0);
  assert.ok(navMs < 2500, `nav answered after ${navMs} ms`);
  assert.equal(page?.url, 'https://slow.test/');
  const tapMs = await timed(() => tap(driver, 10, 20));
  assert.ok(tapMs < 500, `the tap took ${tapMs} ms`);
  assert.equal(fake.count('click a 10,20'), 1);
  await driver.input({ type: 'text', text: 'x' });
  assert.equal(fake.count('text x'), 1);
  // The goto's own late readiness error (4 s in the fake) is nobody's business any more.
  await sleep(3200);
  assert.deepEqual((await driver.listTabs()).map((tab) => tab.id), ['a', 'b']);
});

test('T2 B-043 frames keep flowing during a pending goto, and the tab is not reloaded', { timeout: 8000 }, async (t) => {
  const { fake, driver, arm } = await setup(t);
  driver.setFrameDemand(true);
  await waitFor(t, () => fake.count('picture a') > 0, 'first picture', 2000);
  await arm('nav-hang');
  const answered = await Promise.race([driver.navigate('goto', 'https://slow.test/').then(() => true), sleep(2500).then(() => false)]);
  assert.equal(answered, true, 'nav is answered while the goto is still pending');
  const before = fake.count('picture a');
  await waitFor(t, () => fake.count('picture a') >= before + 5, 'five more pictures within 1.5 s of the answer', 1500);
  assert.equal(fake.count('reload a'), 0);
});

test('T2 B-043 a navigation the server has not answered does not hold the lane: tabs, keys and taps are answered, no reload', { timeout: 20000 }, async (t) => {
  const { fake, driver, pages, arm } = await setup(t);
  driver.setFrameDemand(true);
  await waitFor(t, () => fake.count('picture a') > 0, 'first picture', 2000);
  await arm('nav-uncommitted');
  const page = await Promise.race([driver.navigate('goto', 'https://silent.test/'), sleep(2500).then(() => 'late' as const)]);
  assert.notEqual(page, 'late', 'nav is answered although the server has not');
  assert.equal((page as PageState).loading, true, 'the page is reported as loading');
  // The capture hangs too (in the fake as on a live emulated tab): one frame call gives it up after
  // a second, the following ones do not try again until the page commits.
  for (let i = 0; i < 4; i++) {
    const listMs = await timed(() => driver.listTabs());
    assert.ok(listMs < (i === 0 ? 2000 : 700), `tabs.list #${i + 1} took ${listMs} ms`);
  }
  await driver.input({ type: 'key', key: 'Enter', modifiers: 0 });
  assert.equal(fake.count('key Enter'), 1);
  // The mouse does not answer before the page commits: the tap is given up, not waited for.
  const tapMs = await timed(() => tap(driver, 10, 20));
  assert.ok(tapMs < 3000, `a tap on the page that has not committed took ${tapMs} ms`);
  const calls = fake.count('call Frame');
  await waitFor(t, () => fake.count('call Frame') >= calls + 2, 'frame calls keep running', 3000);
  assert.equal(fake.count('reload a'), 0, 'a navigating tab is not "a tab that stopped drawing"');
  assert.equal(pages.at(-1)?.loading, true);
});

test('T3 B-045 a readiness timeout is not an error: the page did load', { timeout: 5000 }, async (t) => {
  const { driver, arm } = await setup(t);
  await arm('nav-unready');
  const page = await driver.navigate('goto', 'https://empty.test/');
  assert.equal(page?.url, 'https://empty.test/');
  assert.equal(page?.loading, false);
  assert.equal(navFailure('NavigationReadinessTimeoutError: Timed out waiting for interactive page after 30000ms', 'https://empty.test/'), null);
  assert.equal(navFailure('CDP command timeout: Page.navigate', 'https://slow.test/'), null);
  assert.equal(navFailure('page.goto: Protocol error (Page.navigate): Timed out after 30000ms', 'https://slow.test/'), null);
  // What the REPL says of a wait it let go of when the call returned.
  assert.equal(navFailure('Operation aborted', 'https://slow.test/'), null);
});

test('T4 an early net::ERR_* failure reaches the phone as a plain message', { timeout: 5000 }, async (t) => {
  const { driver, arm } = await setup(t);
  await arm('nav-fail');
  const err = await driver.navigate('goto', 'https://nope.test/x').then(() => null, (e: Error) => e);
  assert.match(err?.message ?? 'no error', /^NAV_FAILED: Couldn't open nope\.test: name not resolved$/);
  const sent = toRequestError(err);
  assert.equal(sent.message, "Couldn't open nope.test: name not resolved");
  assert.equal(sent.code, 'internal');
  assert.equal(navFailure('net::ERR_CONNECTION_REFUSED', 'http://127.0.0.1:47109/'), "Couldn't open 127.0.0.1: connection refused");
  assert.equal(navFailure('page.goto: net::ERR_CERT_AUTHORITY_INVALID at https://self.test/', 'https://self.test/'), "Couldn't open self.test: cert authority invalid");
  assert.equal(navFailure('Cannot navigate to invalid URL', 'foo:bar'), "Couldn't open foo:bar");
});

test('T4 a Page.navigate error that is not a timeout reaches the phone as a failure', { timeout: 5000 }, async (t) => {
  const { driver, arm } = await setup(t);
  await arm('nav-invalid');
  // An unknown scheme with `//` stays a URL (`foo:bar` alone is a search since B-037).
  const err = await driver.navigate('goto', 'foo://bar').then(() => null, (e: Error) => e);
  assert.equal(err?.message ?? 'no error', "NAV_FAILED: Couldn't open bar");
  assert.equal(toRequestError(err).message, "Couldn't open bar");
  // Aside's wording names the CDP method in every goto error, not only in the timeout.
  assert.equal(navFailure('page.goto: Protocol error (Page.navigate): Cannot navigate to invalid URL', 'foo:bar'), "Couldn't open foo:bar");
  assert.equal(navFailure('Protocol error (Page.navigate): Target closed', 'https://gone.test/x'), "Couldn't open gone.test");
  assert.equal(navFailure('Protocol error (Page.navigate): net::ERR_NAME_NOT_RESOLVED', 'https://nope.test/'), "Couldn't open nope.test: name not resolved");
  // A network error is a failure whatever else the text says.
  assert.equal(navFailure('net::ERR_CONNECTION_TIMED_OUT (CDP command timeout: Page.navigate)', 'https://far.test/'), "Couldn't open far.test: connection timed out");
});

test('T5 nav stop during a pending goto is answered at once and its ERR_ABORTED is swallowed', { timeout: 8000 }, async (t) => {
  const { fake, driver, arm } = await setup(t);
  const rejections: unknown[] = [];
  const onRejection = (e: unknown) => rejections.push(e);
  process.on('unhandledRejection', onRejection);
  t.after(() => process.off('unhandledRejection', onRejection));
  await arm('nav-hang');
  await driver.navigate('goto', 'https://slow.test/');
  let page: PageState | null = null;
  const stopMs = await timed(async () => { page = await driver.navigate('stop'); });
  assert.ok(stopMs < 1000, `stop took ${stopMs} ms`);
  assert.equal(fake.count('stop a'), 1);
  assert.equal(page!.loading, false);
  await sleep(50);
  assert.deepEqual(rejections, []);
  assert.deepEqual((await driver.listTabs()).map((tab) => tab.id), ['a', 'b']);
});

test('T5 nav stop is answered within a second even when the page cannot run it (navigation not committed)', { timeout: 8000 }, async (t) => {
  const { driver, arm } = await setup(t);
  await arm('nav-uncommitted');
  await driver.navigate('goto', 'https://silent.test/');
  const stopMs = await timed(() => driver.navigate('stop'));
  assert.ok(stopMs < 2000, `stop took ${stopMs} ms`);
});

test('T6 B-056 a /res fetch that never answers holds the lane for 3 s at most, once: the URL is remembered', { timeout: 10000 }, async (t) => {
  const { fake, driver } = await setup(t);
  const url = 'https://cdn.test/never.css';
  const res = driver.fetchResource(url).then(() => null, (e: Error) => e);
  await sleep(50);
  const tapMs = await timed(() => tap(driver, 10, 20));
  assert.ok(tapMs < 3500, `a tap behind the fetch took ${tapMs} ms`);
  assert.match((await res)?.message ?? 'no error', /timed out/);
  // Asked again (the phone's next snapshot): no REPL call at all, so a tap is answered at once.
  const againMs = await timed(() => assert.rejects(driver.fetchResource(url), /did not answer/));
  assert.ok(againMs < 100, `the second ask took ${againMs} ms`);
  assert.equal(fake.count('fetch ' + url), 1);
  const tap2Ms = await timed(() => tap(driver, 30, 40));
  assert.ok(tap2Ms < 500, `the next tap took ${tap2Ms} ms`);
  // A resource that answers still comes through.
  const ok = await driver.fetchResource('https://cdn.test/site.css');
  assert.equal(ok?.status, 200);
  assert.equal(ok?.body.toString(), 'body{}');
});

test('T7 a navigation that never commits gives the mouse back after a minute', { timeout: 15000 }, async (t) => {
  const { fake, driver, arm } = await setup(t);
  await arm('nav-stuck');
  const page = await driver.navigate('goto', 'https://files.test/big.zip');
  assert.equal(page?.loading, true);
  // Inside the minute a mouse step slower than 600 ms is given up: the tap does not arrive.
  const tapMs = await timed(() => tap(driver, 10, 20));
  assert.ok(tapMs < 2000, `the tap that is given up took ${tapMs} ms`);
  await sleep(500);
  assert.equal(fake.count('click a 10,20'), 0);
  // After it the navigation no longer counts as pending: the slow page gets its tap, as before the goto.
  await arm('nav-aged');
  await tap(driver, 30, 40);
  assert.equal(fake.count('click a 30,40'), 1, 'the tap arrives once the navigation is a minute old');
});

/** `run`'s outcome, or 'late' when it has not settled after `ms` (on a REPL that hangs it never does). */
function within<T>(run: Promise<T>, ms: number): Promise<{ value: T } | { error: Error } | 'late'> {
  return Promise.race([run.then((value) => ({ value }), (error: Error) => ({ error })), sleep(ms).then(() => 'late' as const)]);
}

test('T1 B-075 a screenshot during a navigation the server has not answered is refused within a second; frames and tabs go on', { timeout: 15000 }, async (t) => {
  const { fake, driver, arm } = await setup(t);
  driver.setFrameDemand(true);
  await waitFor(t, () => fake.count('picture a') > 0, 'first picture', 2000);
  await arm('nav-uncommitted');
  await driver.navigate('goto', 'https://silent.test/');
  await sleep(500);
  const t0 = performance.now();
  const shot = await within(driver.captureScreenshot({ viewport: 'phone' }), 5000);
  const shotMs = Math.round(performance.now() - t0);
  assert.notEqual(shot, 'late', 'the screenshot is answered, not waited for');
  assert.match((shot as { error?: Error }).error?.message ?? 'no error', /Cannot take a screenshot while the page is still loading/);
  assert.ok(shotMs < 1000, `the refusal took ${shotMs} ms`);
  // The message reaches the phone as it is.
  assert.equal(toRequestError((shot as { error: Error }).error).message, 'Cannot take a screenshot while the page is still loading');
  // Asked again: the frame loop already knows the page gives no picture, so nothing is waited for.
  const againMs = await timed(() => assert.rejects(driver.captureScreenshot({ viewport: 'phone' }), /still loading/));
  assert.ok(againMs < 500, `the second refusal took ${againMs} ms`);
  const listMs = await timed(() => driver.listTabs());
  assert.ok(listMs < 700, `tabs.list took ${listMs} ms`);
  const calls = fake.count('call Frame');
  await waitFor(t, () => fake.count('call Frame') >= calls + 5, 'frame calls keep running', 1500);
  assert.equal(fake.count('reload a'), 0);
});

test('T1 B-075 a page that still answers during a navigation (a download) keeps its screenshot', { timeout: 8000 }, async (t) => {
  const { driver, arm } = await setup(t);
  await arm('nav-stuck');
  const page = await driver.navigate('goto', 'https://files.test/big.zip');
  assert.equal(page?.loading, true);
  const shot = await driver.captureScreenshot({ viewport: 'phone' });
  assert.equal(shot.data.toString(), 'a 390x700');
});

test('T2 B-075 a resize during a navigation the server has not answered returns fast and is applied once the page commits', { timeout: 15000 }, async (t) => {
  const { fake, driver, pages, arm } = await setup(t);
  driver.setFrameDemand(true);
  await waitFor(t, () => fake.count('picture a') > 0, 'first picture', 2000);
  assert.equal(fake.count('viewport a 390x700'), 1);
  await arm('nav-uncommitted');
  await driver.navigate('goto', 'https://silent.test/');
  // The keyboard closes right after Go: the stage grows.
  const t0 = performance.now();
  const resized = await within(driver.updateViewport({ ...viewport, height: 480 }), 5000);
  const resizeMs = Math.round(performance.now() - t0);
  assert.notEqual(resized, 'late', 'the resize is answered, not waited for');
  assert.equal((resized as { error?: Error }).error, undefined);
  assert.ok(resizeMs < 2500, `the resize took ${resizeMs} ms`);
  const listMs = await timed(() => driver.listTabs());
  assert.ok(listMs < 700, `tabs.list after the resize took ${listMs} ms`);
  // Not applied, and not tried again by the frame calls, while the page has not committed.
  const calls = fake.count('call Frame');
  await waitFor(t, () => fake.count('call Frame') >= calls + 5, 'frame calls keep running after the resize', 1500);
  assert.equal(fake.count('viewport a 390x480'), 0);
  // The server answers: the next frame call gives the page the size the phone asked for.
  await arm('nav-commit');
  await waitFor(t, () => fake.count('viewport a 390x480') === 1, 'the deferred size is applied after the commit', 2000);
  await waitFor(t, () => pages.at(-1)?.loading === false && pages.at(-1)?.url === 'https://silent.test/', 'the committed page is reported', 2000);
  const pictures = fake.count('picture a');
  await waitFor(t, () => fake.count('picture a') >= pictures + 3, 'pictures come again', 2000);
  assert.equal(fake.count('viewport a 390x480'), 1, 'the size is set once');
  assert.equal(fake.count('reload a'), 0);
});

test('T2 B-075 a Display switch during such a navigation is not waited for either; size and site patch follow the commit', { timeout: 20000 }, async (t) => {
  const { fake, driver, arm } = await setup(t, ['a.test']);
  driver.setFrameDemand(true);
  await waitFor(t, () => fake.count('picture a') > 0, 'first picture', 2000);
  assert.equal(fake.count('patch on a'), 1, 'the phone view has its patch');
  // Phone -> Desktop.
  await arm('nav-uncommitted');
  await driver.navigate('goto', 'https://silent.test/');
  let t0 = performance.now();
  let resized = await within(driver.updateViewport({ ...viewport, desktop: true }), 5000);
  let resizeMs = Math.round(performance.now() - t0);
  assert.notEqual(resized, 'late', 'the switch to Desktop is answered, not waited for');
  assert.equal((resized as { error?: Error }).error, undefined);
  assert.ok(resizeMs < 2500, `the switch to Desktop took ${resizeMs} ms`);
  let listMs = await timed(() => driver.listTabs());
  assert.ok(listMs < 700, `tabs.list after the switch took ${listMs} ms`);
  await arm('nav-commit');
  // Desktop: the size the tab has in its laptop window, and the site as the laptop has it.
  await waitFor(t, () => fake.count('viewport a 1520x1008') === 1, 'the desktop size is applied after the commit', 2000);
  // Desktop -> Phone, on the way back to the patched site.
  await arm('nav-uncommitted');
  await driver.navigate('goto', 'https://a.test/again');
  t0 = performance.now();
  resized = await within(driver.updateViewport(viewport), 5000);
  resizeMs = Math.round(performance.now() - t0);
  assert.notEqual(resized, 'late', 'the switch to Phone is answered, not waited for');
  assert.ok(resizeMs < 2500, `the switch to Phone took ${resizeMs} ms`);
  listMs = await timed(() => driver.listTabs());
  assert.ok(listMs < 700, `tabs.list after the switch back took ${listMs} ms`);
  assert.equal(fake.count('patch on a'), 1, 'nothing ran in the page that has not committed');
  await arm('nav-commit');
  await waitFor(t, () => fake.count('viewport a 390x700') === 2, 'the phone size is applied after the commit', 2000);
  await waitFor(t, () => fake.count('patch on a') === 2, 'the new document gets the phone patch', 2000);
  assert.equal(fake.count('reload a'), 0);
});

test('T3 B-076 Stop on a navigation that cannot be stopped ends the spinner at once; the guards stay until the page commits', { timeout: 20000 }, async (t) => {
  const { fake, driver, pages, arm } = await setup(t);
  driver.setFrameDemand(true);
  await waitFor(t, () => fake.count('picture a') > 0, 'first picture', 2000);
  await arm('nav-uncommitted');
  const going = await driver.navigate('goto', 'https://silent.test/');
  assert.equal(going?.loading, true);
  let stopped: PageState | null = null;
  const stopMs = await timed(async () => { stopped = await driver.navigate('stop'); });
  assert.ok(stopMs < 2500, `stop took ${stopMs} ms`);
  assert.equal(stopped!.loading, false, 'Stop answers with loading: false');
  assert.equal(stopped!.url, 'https://a.test', 'the page is still the old one');
  // The frame calls say the same from now on.
  await sleep(300);
  assert.equal(pages.at(-1)?.loading, false);
  // Still guarded: a tap is given up (not waited for), a screenshot refused, tabs answered, no reload.
  const tapMs = await timed(() => tap(driver, 10, 20));
  assert.ok(tapMs < 3000, `a tap after the Stop took ${tapMs} ms`);
  assert.equal(fake.count('click a 10,20'), 0);
  const shot = await within(driver.captureScreenshot({ viewport: 'phone' }), 5000);
  assert.match((shot as { error?: Error }).error?.message ?? 'no error', /still loading/);
  // B-083: the spinner is off, so the refusal says why the page still gives no screenshot.
  assert.equal(toRequestError((shot as { error: Error }).error).message, 'Cannot take a screenshot while the page is still loading (Stop could not cancel the navigation)');
  for (let i = 0; i < 3; i++) {
    const listMs = await timed(() => driver.listTabs());
    assert.ok(listMs < 700, `tabs.list #${i + 1} after the Stop took ${listMs} ms`);
  }
  assert.equal(fake.count('reload a'), 0);
  assert.equal(pages.at(-1)?.loading, false);
  // A new goto is a new navigation: it loads again.
  await arm('nav-commit');
  await waitFor(t, () => pages.at(-1)?.url === 'https://silent.test/', 'the page commits after all', 2000);
  await arm('nav-hang');
  const next = await driver.navigate('goto', 'https://slow.test/');
  assert.equal(next?.url, 'https://slow.test/');
  await tap(driver, 30, 40);
  assert.equal(fake.count('click a 30,40'), 1, 'the committed page takes taps again');
  assert.ok((await driver.captureScreenshot({ viewport: 'phone' })).data.length > 0, 'and gives its screenshot');
});

/**
 * The first frame call of a navigation that has not committed waits a second for its screenshot
 * (NAV_BUSY_SHOT_MS) and holds whatever is asked meanwhile: the timings below start after it.
 */
async function pastFirstFrame(t: TestContext, fake: ReturnType<typeof fakeRepl>): Promise<void> {
  const calls = fake.count('call Frame');
  await waitFor(t, () => fake.count('call Frame') >= calls + 2, 'the frame calls go on after the goto', 4000);
}

test('T1 B-079 leaving a tab whose navigation has not committed is not waited for: the other tab is attached within 2 s', { timeout: 30000 }, async (t) => {
  const { fake, driver, pages, arm } = await setup(t, ['a.test']);
  driver.setFrameDemand(true);
  await waitFor(t, () => fake.count('picture a') > 0, 'first picture', 2000);
  assert.equal(fake.count('patch on a'), 1, 'the phone view has its patch');
  await arm('nav-uncommitted');
  await driver.navigate('goto', 'https://a.test/next');
  await pastFirstFrame(t, fake);
  // The tab sheet: pick another tab (tabs.activate and view.start {tabId} both attach it).
  let t0 = performance.now();
  let started = await within(driver.startStream({ ...stream, tabId: 'b' }), 5000);
  let startMs = Math.round(performance.now() - t0);
  assert.notEqual(started, 'late', 'the other tab is attached, not waited for');
  assert.deepEqual((started as { value?: unknown }).value, { tabId: 'b' });
  assert.ok(startMs < 2000, `the switch to the other tab took ${startMs} ms`);
  const listMs = await timed(() => driver.listTabs());
  assert.ok(listMs < 700, `tabs.list after the switch took ${listMs} ms`);
  // The other tab is a page like any other: its taps arrive.
  const tapMs = await timed(() => tap(driver, 10, 20));
  assert.ok(tapMs < 500, `a tap on the other tab took ${tapMs} ms`);
  assert.equal(fake.count('click b 10,20'), 1);
  // Back to the tab that is still loading: its patch is not waited for either.
  t0 = performance.now();
  started = await within(driver.startStream(stream), 5000);
  startMs = Math.round(performance.now() - t0);
  assert.notEqual(started, 'late', 'the loading tab is attached again, not waited for');
  assert.deepEqual((started as { value?: unknown }).value, { tabId: 'a' });
  assert.ok(startMs < 2000, `the switch back took ${startMs} ms`);
  assert.equal(fake.count('patch on a'), 1, 'nothing ran in the page that has not committed');
  // The server answers: the new document gets the phone patch.
  await arm('nav-commit');
  await waitFor(t, () => fake.count('patch on a') === 2, 'the new document gets the phone patch', 3000);
  await waitFor(t, () => pages.at(-1)?.url === 'https://a.test/next' && pages.at(-1)?.loading === false, 'the committed page is reported', 3000);
  assert.equal(fake.count('reload a'), 0);
});

test('T1 B-079 the same without site patches: the tab the phone leaves is not asked anything it cannot answer', { timeout: 30000 }, async (t) => {
  const { fake, driver, arm } = await setup(t);
  await arm('nav-uncommitted');
  await driver.navigate('goto', 'https://silent.test/');
  const t0 = performance.now();
  const started = await within(driver.startStream({ ...stream, tabId: 'b' }), 5000);
  const startMs = Math.round(performance.now() - t0);
  assert.notEqual(started, 'late', 'the other tab is attached, not waited for');
  assert.equal((started as { error?: Error }).error, undefined);
  assert.ok(startMs < 2000, `the switch to the other tab took ${startMs} ms`);
  await tap(driver, 10, 20);
  assert.equal(fake.count('click b 10,20'), 1);
});

test('T2 B-079 Stop viewing during such a navigation is answered within 2 s and the next call is not held up', { timeout: 30000 }, async (t) => {
  const { fake, driver, arm } = await setup(t, ['a.test']);
  assert.equal(fake.count('patch on a'), 1, 'the phone view has its patch');
  await arm('nav-uncommitted');
  await driver.navigate('goto', 'https://silent.test/');
  const t0 = performance.now();
  const stopped = await within(driver.stopStream(), 5000);
  const stopMs = Math.round(performance.now() - t0);
  assert.notEqual(stopped, 'late', 'view.stop is answered, not waited for');
  assert.ok(stopMs < 2000, `view.stop took ${stopMs} ms`);
  for (let i = 0; i < 2; i++) {
    const listMs = await timed(() => driver.listTabs());
    assert.ok(listMs < 700, `tabs.list #${i + 1} after view.stop took ${listMs} ms`);
  }
  // Another tab can be viewed right away.
  const startMs = await timed(() => driver.startStream({ ...stream, tabId: 'b' }));
  assert.ok(startMs < 2000, `view.start on another tab took ${startMs} ms`);
  assert.equal(fake.count('reload a'), 0);
});

test('T3 B-079 a phone that comes back during such a navigation is attached within 3 s; the patch follows the commit', { timeout: 30000 }, async (t) => {
  const { fake, driver, pages, arm } = await setup(t, ['a.test']);
  driver.setFrameDemand(true);
  await waitFor(t, () => fake.count('picture a') > 0, 'first picture', 2000);
  assert.equal(fake.count('patch on a'), 1, 'the phone view has its patch');
  await arm('nav-uncommitted');
  await driver.navigate('goto', 'https://a.test/next');
  await pastFirstFrame(t, fake);
  // The screen locks (the last viewer leaves), then the phone wakes up and views the same tab.
  const t0 = performance.now();
  const back = await within(driver.stopStream().then(() => driver.startStream(stream)), 8000);
  const backMs = Math.round(performance.now() - t0);
  assert.notEqual(back, 'late', 'the phone is attached again, not waited for');
  assert.deepEqual((back as { value?: unknown }).value, { tabId: 'a' });
  assert.ok(backMs < 3000, `leaving and coming back took ${backMs} ms`);
  assert.equal(pages.at(-1)?.loading, true, 'the page is still reported as loading');
  const listMs = await timed(() => driver.listTabs());
  assert.ok(listMs < 2000, `tabs.list after coming back took ${listMs} ms`);
  assert.equal(fake.count('patch on a'), 1, 'nothing ran in the page that has not committed');
  // The server answers: pictures come again, and the new document gets the phone patch.
  await arm('nav-commit');
  await waitFor(t, () => fake.count('patch on a') === 2, 'the new document gets the phone patch', 3000);
  const pictures = fake.count('picture a');
  await waitFor(t, () => fake.count('picture a') >= pictures + 3, 'pictures come again', 3000);
  assert.equal(fake.count('reload a'), 0);
});

test('T4 B-081 taps on a page that has not committed do not queue up in front of Stop: 8 taps, then Stop within 3 s', { timeout: 30000 }, async (t) => {
  const { fake, driver, arm } = await setup(t);
  await arm('nav-uncommitted');
  await driver.navigate('goto', 'https://silent.test/');
  // The user hammers the picture that does nothing, then presses Stop.
  const t0 = performance.now();
  const taps: Promise<void>[] = [];
  for (let i = 0; i < 8; i++) {
    taps.push(driver.input({ type: 'touch', phase: 'start', points: [{ id: 1, x: 10 + i, y: 20 }] }));
    taps.push(driver.input({ type: 'touch', phase: 'end', points: [{ id: 1, x: 10 + i, y: 20 }] }));
  }
  await sleep(50);
  let stopped: PageState | null = null;
  const stop = await within(driver.navigate('stop').then((page) => { stopped = page; }), 15000);
  const stopMs = Math.round(performance.now() - t0);
  assert.notEqual(stop, 'late', 'Stop is answered');
  assert.ok(stopMs < 3000, `Stop after 8 taps was answered after ${stopMs} ms`);
  assert.equal(stopped!.loading, false);
  await Promise.all(taps);
  assert.equal(fake.lines().filter((line) => line.startsWith('click a')).length, 0, 'no tap reaches the page that has not committed');
  // More taps cost nothing now: only the first mouse step of the navigation was waited for.
  const tapMs = await timed(() => tap(driver, 50, 60));
  assert.ok(tapMs < 500, `a later tap took ${tapMs} ms`);
  const listMs = await timed(() => driver.listTabs());
  assert.ok(listMs < 700, `tabs.list took ${listMs} ms`);
  // The page commits: the mouse is back.
  await arm('nav-commit');
  await tap(driver, 30, 40);
  assert.equal(fake.count('click a 30,40'), 1, 'the committed page takes taps again');
});

test('T4 B-081 a new navigation gets its own try: the mouse is not kept off by the one before', { timeout: 30000 }, async (t) => {
  const { fake, driver, arm } = await setup(t);
  await arm('nav-uncommitted');
  await driver.navigate('goto', 'https://silent.test/');
  await tap(driver, 10, 20);
  assert.equal(fake.count('click a 10,20'), 0);
  await arm('nav-commit');
  // A download or a 204: the old page lives on and its (slow) mouse is tried once, then left alone.
  await arm('nav-stuck');
  await driver.navigate('goto', 'https://files.test/big.zip');
  const firstMs = await timed(() => driver.input({ type: 'touch', phase: 'start', points: [{ id: 1, x: 30, y: 40 }] }));
  assert.ok(firstMs >= 400, `the first mouse step of the new navigation was tried (${firstMs} ms)`);
  const nextMs = await timed(() => tap(driver, 30, 40));
  assert.ok(nextMs < 500, `the following tap took ${nextMs} ms`);
  // After a minute the navigation no longer counts: the page gets its taps, as before the goto.
  await arm('nav-aged');
  await tap(driver, 50, 60);
  assert.equal(fake.count('click a 50,60'), 1, 'the tap arrives once the navigation is a minute old');
});

test('T4 B-081 a goto of the same address takes taps again as soon as it has committed, before DOMContentLoaded', { timeout: 30000 }, async (t) => {
  const { fake, driver, arm } = await setup(t);
  await driver.navigate('goto', 'https://same.test/');
  // The same address again (a reload looks the same): the URL does not change when it commits.
  await arm('nav-uncommitted');
  await driver.navigate('goto', 'https://same.test/');
  await tap(driver, 10, 20);
  const droppedMs = await timed(() => tap(driver, 10, 20));
  assert.ok(droppedMs < 500, `a tap after the first give-up took ${droppedMs} ms`);
  // An iframe of the old page navigates: that is not the page's commit, taps stay dropped.
  await arm('nav-subframe');
  const frameMs = await timed(() => tap(driver, 15, 25));
  assert.ok(frameMs < 500, `a tap after an iframe navigated took ${frameMs} ms`);
  assert.equal(fake.lines().filter((line) => line.startsWith('click a')).length, 0, 'no tap reaches the page that has not committed');
  // The new document is there and answers the mouse; it is still loading.
  await arm('nav-commit-loading');
  await tap(driver, 30, 40);
  assert.equal(fake.count('click a 30,40'), 1, 'the committed page takes the tap before DOMContentLoaded');
});

/** Tab a's goto has not committed and the phone looks at tab b meanwhile (B-084). */
async function awayFromUncommitted(t: TestContext, onB: 'goto' | 'reload' | 'failed goto' | 'nothing') {
  const ctx = await setup(t, ['a.test']);
  const { fake, driver, arm } = ctx;
  driver.setFrameDemand(true);
  await waitFor(t, () => fake.count('picture a') > 0, 'first picture', 2000);
  await arm('nav-uncommitted');
  const going = await driver.navigate('goto', 'https://a.test/next');
  assert.equal(going?.loading, true);
  await pastFirstFrame(t, fake);
  await driver.startStream({ ...stream, tabId: 'b' });
  if (onB === 'goto') assert.equal((await driver.navigate('goto', 'https://fast-b.test/'))?.url, 'https://fast-b.test/');
  if (onB === 'reload') assert.equal((await driver.navigate('reload'))?.loading, false);
  if (onB === 'failed goto') {
    await arm('nav-fail');
    await assert.rejects(driver.navigate('goto', 'https://nope.test/'), /NAV_FAILED/);
  }
  return ctx;
}

for (const onB of ['goto', 'reload', 'failed goto'] as const) {
  test(`N1 B-084 a ${onB} in another tab leaves the guards of the tab that has not committed: coming back is answered within 3 s`, { timeout: 30000 }, async (t) => {
    const { fake, driver, pages, arm } = await awayFromUncommitted(t, onB);
    const t0 = performance.now();
    const back = await within(driver.startStream(stream), 5000);
    const backMs = Math.round(performance.now() - t0);
    assert.notEqual(back, 'late', 'the tab that is still loading is attached again, not waited for');
    assert.deepEqual((back as { value?: unknown }).value, { tabId: 'a' });
    assert.ok(backMs < 3000, `coming back took ${backMs} ms`);
    assert.equal(pages.at(-1)?.tabId, 'a');
    assert.equal(pages.at(-1)?.loading, true, 'the tab is still reported as loading');
    await pastFirstFrame(t, fake);
    for (let i = 0; i < 2; i++) {
      const listMs = await timed(() => driver.listTabs());
      assert.ok(listMs < 700, `tabs.list #${i + 1} after coming back took ${listMs} ms`);
    }
    assert.equal(fake.count('patch on a'), 1, 'nothing ran in the page that has not committed');
    assert.equal(fake.count('viewport a 390x700'), 1, 'no resize of the page that has not committed');
    // Still guarded: a tap is given up (not waited for), a screenshot refused, no reload.
    const tapMs = await timed(() => tap(driver, 10, 20));
    assert.ok(tapMs < 3000, `a tap on the page that has not committed took ${tapMs} ms`);
    assert.equal(fake.count('click a 10,20'), 0);
    const shot = await within(driver.captureScreenshot({ viewport: 'phone' }), 5000);
    assert.match((shot as { error?: Error }).error?.message ?? 'no error', /still loading/);
    await sleep(1500);
    assert.equal(fake.count('reload a'), 0, 'a navigating tab is not "a tab that stopped drawing"');
    // The server answers: the page is reported, patched and takes taps again.
    await arm('nav-commit');
    await waitFor(t, () => pages.at(-1)?.url === 'https://a.test/next' && pages.at(-1)?.loading === false, 'the committed page is reported', 3000);
    await waitFor(t, () => fake.count('patch on a') === 2, 'the new document gets the phone patch', 3000);
    await tap(driver, 30, 40);
    assert.equal(fake.count('click a 30,40'), 1, 'the committed page takes taps again');
    assert.equal(fake.count('reload a'), 0);
  });
}

test('N4 B-084 Stop on the tab that has not committed still ends its spinner after another tab navigated; the guards stay', { timeout: 30000 }, async (t) => {
  const { fake, driver, pages } = await awayFromUncommitted(t, 'goto');
  const back = await within(driver.startStream(stream), 5000);
  assert.notEqual(back, 'late', 'the tab that is still loading is attached again, not waited for');
  let stopped: PageState | null = null;
  const stopMs = await timed(async () => { stopped = await driver.navigate('stop'); });
  assert.ok(stopMs < 2500, `stop took ${stopMs} ms`);
  assert.equal(stopped!.loading, false, 'Stop answers with loading: false');
  await sleep(300);
  assert.equal(pages.at(-1)?.loading, false);
  const tapMs = await timed(() => tap(driver, 10, 20));
  assert.ok(tapMs < 3000, `a tap after the Stop took ${tapMs} ms`);
  assert.equal(fake.count('click a 10,20'), 0);
  const shot = await within(driver.captureScreenshot({ viewport: 'phone' }), 5000);
  assert.match((shot as { error?: Error }).error?.message ?? 'no error', /still loading/);
  assert.equal(fake.count('reload a'), 0);
});

test('N5 B-084 a tab whose navigation is pending is still "navigating, not stalled" after a look at another tab: no reload', { timeout: 30000 }, async (t) => {
  const { fake, driver, arm } = await setup(t);
  driver.setFrameDemand(true);
  await waitFor(t, () => fake.count('picture a') > 0, 'first picture', 2000);
  // A download: the page lives on and its navigation never commits.
  await arm('nav-stuck');
  assert.equal((await driver.navigate('goto', 'https://files.test/big.zip'))?.loading, true);
  await driver.startStream({ ...stream, tabId: 'b' });
  await driver.startStream(stream);
  const stalled: boolean[] = [];
  driver.on('stalled', (_tabId, reloaded) => stalled.push(reloaded));
  const pictures = fake.count('picture a');
  await waitFor(t, () => fake.count('picture a') > pictures, 'pictures of the tab again', 3000);
  // One capture times out: for a tab that navigates this is no reason to reload it.
  await arm('timeout-shot');
  await sleep(1500);
  assert.equal(fake.count('reload a'), 0, 'the reload would cancel the navigation');
  assert.deepEqual(stalled, []);
});

test('N6 B-085 the helper is installed again during a navigation that has not committed: the next call is answered, the stream survives', { timeout: 30000 }, async (t) => {
  const { fake, driver, pages, arm } = await setup(t, ['a.test']);
  const lost: string[] = [];
  driver.on('streamLost', (tabId) => lost.push(tabId));
  driver.on('down', () => lost.push('down'));
  driver.setFrameDemand(true);
  await waitFor(t, () => fake.count('picture a') > 0, 'first picture', 2000);
  await arm('nav-uncommitted');
  await driver.navigate('goto', 'https://a.test/next');
  await pastFirstFrame(t, fake);
  fake.command('reset');
  const t0 = performance.now();
  const listed = await within(driver.listTabs(), 5000);
  const listMs = Math.round(performance.now() - t0);
  assert.notEqual(listed, 'late', 'tabs.list after the reset is answered, not waited for');
  assert.equal((listed as { error?: Error }).error, undefined);
  assert.ok(listMs < 3000, `tabs.list after the reset took ${listMs} ms`);
  await waitFor(t, () => fake.count('call Attach tab for Aside Tether') === 2, 'the helper restored the stream', 3000);
  await pastFirstFrame(t, fake);
  const againMs = await timed(() => driver.listTabs());
  assert.ok(againMs < 700, `the next tabs.list took ${againMs} ms`);
  assert.deepEqual(lost, [], 'no driver restart, the stream is kept');
  assert.equal(pages.at(-1)?.loading, true, 'the tab is still reported as loading');
  assert.equal(fake.count('patch on a'), 1, 'nothing ran in the page that has not committed');
  // Still guarded: a tap is given up, a screenshot refused.
  const tapMs = await timed(() => tap(driver, 10, 20));
  assert.ok(tapMs < 3000, `a tap on the page that has not committed took ${tapMs} ms`);
  assert.equal(fake.count('click a 10,20'), 0);
  const shot = await within(driver.captureScreenshot({ viewport: 'phone' }), 5000);
  assert.match((shot as { error?: Error }).error?.message ?? 'no error', /still loading/);
  // The server answers: the committed page is reported and gets its patch.
  await arm('nav-commit');
  await waitFor(t, () => pages.at(-1)?.url === 'https://a.test/next' && pages.at(-1)?.loading === false, 'the committed page is reported', 3000);
  await waitFor(t, () => fake.count('patch on a') === 2, 'the new document gets the phone patch', 3000);
  assert.equal(fake.count('reload a'), 0);
  assert.deepEqual(lost, []);
});

test('N7 B-085 the same after Stop: the restored tab is not shown as loading again, and a page that committed meanwhile is not guarded', { timeout: 30000 }, async (t) => {
  const { fake, driver, pages, arm } = await setup(t);
  driver.setFrameDemand(true);
  await waitFor(t, () => fake.count('picture a') > 0, 'first picture', 2000);
  await arm('nav-uncommitted');
  await driver.navigate('goto', 'https://silent.test/');
  assert.equal((await driver.navigate('stop'))?.loading, false);
  await pastFirstFrame(t, fake);
  fake.command('reset');
  const listed = await within(driver.listTabs(), 5000);
  assert.notEqual(listed, 'late', 'tabs.list after the reset is answered, not waited for');
  await waitFor(t, () => fake.count('call Attach tab for Aside Tether') === 2, 'the helper restored the stream', 3000);
  await pastFirstFrame(t, fake);
  assert.equal(pages.at(-1)?.loading, false, 'a stopped navigation stays stopped for the phone');
  const tapMs = await timed(() => tap(driver, 10, 20));
  assert.ok(tapMs < 3000, `a tap after the reset took ${tapMs} ms`);
  assert.equal(fake.count('click a 10,20'), 0, 'the page has still not committed');
  // The page commits while nobody looks (no frame call reports it), then the helper is lost once
  // more: the page is no longer at the address the navigation left from, so nothing is guarded.
  driver.setFrameDemand(false);
  await sleep(300);
  await arm('nav-commit');
  fake.command('reset');
  await driver.listTabs();
  await tap(driver, 30, 40);
  assert.equal(fake.count('click a 30,40'), 1, 'the committed page takes taps');
});

test('N8 B-086 Go again on the address that is still loading changes nothing: answered as loading, guards kept, no reload, the page commits', { timeout: 30000 }, async (t) => {
  const { fake, driver, pages, arm } = await setup(t);
  const stalled: boolean[] = [];
  driver.on('stalled', (_tabId, reloaded) => stalled.push(reloaded));
  driver.setFrameDemand(true);
  await waitFor(t, () => fake.count('picture a') > 0, 'first picture', 2000);
  await arm('nav-uncommitted');
  assert.equal((await driver.navigate('goto', 'https://slow.test/'))?.loading, true);
  await pastFirstFrame(t, fake);
  // Nothing moves on the screen, so the user presses Go once more (typed without the scheme this time).
  const t0 = performance.now();
  const again = await within(driver.navigate('goto', 'slow.test'), 5000);
  const againMs = Math.round(performance.now() - t0);
  assert.notEqual(again, 'late', 'the second Go is answered');
  assert.equal((again as { error?: Error }).error, undefined, 'the second Go is not an error');
  assert.equal((again as { value: PageState | null }).value?.loading, true, 'it is answered like the first: loading');
  assert.equal((again as { value: PageState | null }).value?.url, 'https://a.test', 'the page is still the old one');
  assert.ok(againMs < 2000, `the second Go took ${againMs} ms`);
  assert.equal(fake.lines().filter((line) => line.startsWith('goto a')).length, 1, 'the browser is not asked again');
  // Still guarded: tabs answered, a tap given up (not waited for), a screenshot refused, no reload.
  for (let i = 0; i < 3; i++) {
    const listMs = await timed(() => driver.listTabs());
    assert.ok(listMs < 700, `tabs.list #${i + 1} after the second Go took ${listMs} ms`);
  }
  const tapMs = await timed(() => tap(driver, 10, 20));
  assert.ok(tapMs < 3000, `a tap on the page that has not committed took ${tapMs} ms`);
  assert.equal(fake.count('click a 10,20'), 0);
  const shot = await within(driver.captureScreenshot({ viewport: 'phone' }), 5000);
  assert.match((shot as { error?: Error }).error?.message ?? 'no error', /still loading/);
  await sleep(4500);
  assert.equal(fake.count('reload a'), 0, 'the reload would cancel the navigation');
  assert.deepEqual(stalled, []);
  assert.equal(pages.at(-1)?.loading, true);
  // The server answers the first (and only) request.
  await arm('nav-commit');
  await waitFor(t, () => pages.at(-1)?.url === 'https://slow.test/' && pages.at(-1)?.loading === false, 'the committed page is reported', 3000);
  await tap(driver, 30, 40);
  assert.equal(fake.count('click a 30,40'), 1, 'the committed page takes taps again');
  assert.equal(fake.count('reload a'), 0);
});

test('N8 B-086 Go again after a Stop that could not cancel the navigation shows it as loading again', { timeout: 15000 }, async (t) => {
  const { fake, driver, arm } = await setup(t);
  await arm('nav-uncommitted');
  await driver.navigate('goto', 'https://slow.test/');
  assert.equal((await driver.navigate('stop'))?.loading, false);
  const again = await within(driver.navigate('goto', 'https://slow.test/'), 5000);
  assert.equal((again as { value?: PageState | null }).value?.loading, true, 'the browser is still loading it');
  assert.equal(fake.count('goto a https://slow.test/'), 1, 'the browser is not asked again');
  assert.equal((await driver.navigate('stop'))?.loading, false, 'Stop still ends the spinner');
});

test('N8 B-086 another address while one is loading is a new navigation, as before: the browser is asked, its failure reported, the first one let go', { timeout: 15000 }, async (t) => {
  const { fake, driver, arm } = await setup(t);
  await arm('nav-uncommitted');
  await driver.navigate('goto', 'https://slow.test/');
  await arm('nav-fail');
  await assert.rejects(driver.navigate('goto', 'https://nope.test/'), /NAV_FAILED: Couldn't open nope\.test: name not resolved/);
  assert.equal(fake.count('goto a https://nope.test/'), 1);
  // The browser dropped the first request for the second: the old page answers again, unguarded.
  const tapMs = await timed(() => tap(driver, 10, 20));
  assert.ok(tapMs < 500, `a tap on the old page took ${tapMs} ms`);
  assert.equal(fake.count('click a 10,20'), 1);
  // And one that works replaces it too.
  await arm('nav-uncommitted');
  await driver.navigate('goto', 'https://slow.test/');
  assert.equal((await driver.navigate('goto', 'https://fast.test/'))?.url, 'https://fast.test/');
  await tap(driver, 30, 40);
  assert.equal(fake.count('click a 30,40'), 1);
});

test('N9 B-086 a Go the browser refuses as aborted while the navigation before it is still on its way does not end that one: no reload within 10 s, the page commits', { timeout: 40000 }, async (t) => {
  const { fake, driver, pages, arm } = await setup(t);
  const stalled: boolean[] = [];
  driver.on('stalled', (_tabId, reloaded) => stalled.push(reloaded));
  driver.setFrameDemand(true);
  await waitFor(t, () => fake.count('picture a') > 0, 'first picture', 2000);
  await arm('nav-uncommitted');
  assert.equal((await driver.navigate('goto', 'https://slow.test/'))?.loading, true);
  await pastFirstFrame(t, fake);
  // The helper is installed again and no longer knows which address is on its way, so the second
  // Go of the same address reaches the browser, which keeps its first request and answers "aborted".
  fake.command('reset');
  await driver.listTabs();
  await waitFor(t, () => fake.count('call Attach tab for Aside Tether') === 2, 'the helper restored the stream', 3000);
  await assert.rejects(driver.navigate('goto', 'https://slow.test/'), /NAV_FAILED: Couldn't open slow\.test: aborted/);
  assert.equal(fake.count('goto a https://slow.test/'), 2, 'the browser was asked and refused');
  const t0 = performance.now();
  await pastFirstFrame(t, fake);
  for (let i = 0; i < 2; i++) {
    const listMs = await timed(() => driver.listTabs());
    assert.ok(listMs < 700, `tabs.list #${i + 1} after the refused Go took ${listMs} ms`);
  }
  const tapMs = await timed(() => tap(driver, 10, 20));
  assert.ok(tapMs < 3000, `a tap on the page that has not committed took ${tapMs} ms`);
  assert.equal(fake.count('click a 10,20'), 0);
  const shot = await within(driver.captureScreenshot({ viewport: 'phone' }), 5000);
  assert.match((shot as { error?: Error }).error?.message ?? 'no error', /still loading/);
  await sleep(Math.max(0, 10_000 - (performance.now() - t0)));
  assert.equal(fake.count('reload a'), 0, 'the reload would cancel the navigation');
  assert.deepEqual(stalled, []);
  assert.equal(pages.at(-1)?.loading, true, 'the tab is still reported as loading');
  await arm('nav-commit');
  await waitFor(t, () => pages.at(-1)?.url === 'https://slow.test/' && pages.at(-1)?.loading === false, 'the committed page is reported', 3000);
  await tap(driver, 30, 40);
  assert.equal(fake.count('click a 30,40'), 1, 'the committed page takes taps again');
  assert.equal(fake.count('reload a'), 0);
});

test('N10 B-086 a capture that times out does not reload a tab the helper still knows as navigating, whatever the bridge has noted', { timeout: 30000 }, async (t) => {
  const { fake, driver, arm } = await setup(t);
  const stalled: boolean[] = [];
  driver.on('stalled', (_tabId, reloaded) => stalled.push(reloaded));
  driver.setFrameDemand(true);
  await waitFor(t, () => fake.count('picture a') > 0, 'first picture', 2000);
  // A download: the page lives on and its navigation never commits.
  await arm('nav-stuck');
  assert.equal((await driver.navigate('goto', 'https://files.test/big.zip'))?.loading, true);
  // The bridge lost its own note of it (the two have disagreed before: B-084, B-086).
  const noted = (driver as unknown as { navPending: Map<string, unknown> }).navPending;
  assert.equal(noted.has('a'), true);
  noted.clear();
  for (let i = 0; i < 2; i++) {
    await arm('timeout-shot');
    await sleep(1500);
  }
  assert.equal(fake.count('reload a'), 0, 'the reload would cancel the navigation');
  assert.deepEqual(stalled, []);
  assert.equal(noted.has('a'), true, 'the bridge notes the navigation again');
  const pictures = fake.count('picture a');
  await waitFor(t, () => fake.count('picture a') > pictures, 'pictures go on', 3000);
});

test('T7 B-082 past the minute, taps on a page that still has not committed are given up within 3 s, then dropped: tabs.list after two taps within 5 s', { timeout: 40000 }, async (t) => {
  const { fake, driver, arm } = await setup(t);
  await arm('nav-uncommitted');
  assert.equal((await driver.navigate('goto', 'https://silent.test/'))?.loading, true);
  await arm('nav-aged');
  const t0 = performance.now();
  const taps = [tap(driver, 10, 20), tap(driver, 11, 21)];
  for (const one of taps) one.catch(() => {});
  await sleep(20);
  const listed = await within(driver.listTabs(), 12000);
  const listMs = Math.round(performance.now() - t0);
  assert.notEqual(listed, 'late', 'tabs.list behind two taps is answered');
  assert.equal((listed as { error?: Error }).error, undefined);
  assert.ok(listMs < 5000, `tabs.list behind two taps was answered after ${listMs} ms`);
  await Promise.all(taps);
  // The first step was waited for, the following ones are not.
  const nextMs = await timed(() => tap(driver, 12, 22));
  assert.ok(nextMs < 500, `a later tap took ${nextMs} ms`);
  const stopMs = await timed(() => driver.navigate('stop'));
  assert.ok(stopMs < 3000, `Stop took ${stopMs} ms`);
  assert.equal(fake.lines().filter((line) => line.startsWith('click a')).length, 0, 'no tap reaches the page that has not committed');
  // The page commits after all: the mouse is back.
  await arm('nav-commit');
  await tap(driver, 30, 40);
  assert.equal(fake.count('click a 30,40'), 1, 'the committed page takes taps again');
});

test('N11 B-087 after a failed open, a goto of the phone leaves nothing ahead: Forward is off again, and on after Back', { timeout: 15000 }, async (t) => {
  const { driver, pages, arm } = await setup(t);
  assert.equal((await driver.navigate('goto', 'https://f1.test/'))?.canGoForward, false);
  assert.equal((await driver.navigate('goto', 'https://f2.test/'))?.canGoForward, false);
  // The host refuses: Chrome's error page commits, and the Navigation API loses sight of the entries before it.
  await arm('nav-fail-page');
  await assert.rejects(driver.navigate('goto', 'http://127.0.0.1:9/'), /NAV_FAILED: Couldn't open 127\.0\.0\.1: connection refused/);
  const f3 = await driver.navigate('goto', 'https://f3.test/');
  assert.deepEqual({ url: f3?.url, back: f3?.canGoBack, forward: f3?.canGoForward }, { url: 'https://f3.test/', back: true, forward: false });
  assert.equal((await driver.navigate('goto', 'https://f4.test/'))?.canGoForward, false, 'the next goto');
  assert.equal((await driver.navigate('reload'))?.canGoForward, false, 'a reload makes no entry and leaves none ahead');
  // The frame loop's later reads say the same.
  driver.setFrameDemand(true);
  await sleep(1300);
  assert.equal(pages.at(-1)?.url, 'https://f4.test/');
  assert.equal(pages.at(-1)?.canGoForward, false, 'a later read of the same page');
  driver.setFrameDemand(false);
  // Back: f4 is ahead now.
  const back = await driver.navigate('back');
  assert.deepEqual({ url: back?.url, forward: back?.canGoForward }, { url: 'https://f3.test/', forward: true });
  assert.equal((await driver.navigate('reload'))?.canGoForward, true, 'a reload after Back keeps what is ahead');
  // A goto from there cuts it off again.
  assert.equal((await driver.navigate('goto', 'https://f5.test/'))?.canGoForward, false, 'a goto after Back');
});

test('N11 B-087 a Back the phone did not ask for (the laptop, the page itself) turns Forward on again; a goto that made no entry leaves it on', { timeout: 15000 }, async (t) => {
  const { driver, pages, arm } = await setup(t);
  await driver.navigate('goto', 'https://f1.test/');
  await arm('nav-fail-page');
  await assert.rejects(driver.navigate('goto', 'http://127.0.0.1:9/'), /NAV_FAILED/);
  await driver.navigate('goto', 'https://f2.test/');
  assert.equal((await driver.navigate('goto', 'https://f3.test/'))?.canGoForward, false);
  await arm('history-back');
  driver.setFrameDemand(true);
  await waitFor(t, () => pages.at(-1)?.url === 'https://f2.test/', 'the frame loop should report the page Back landed on', 3000);
  assert.equal(pages.at(-1)?.canGoForward, true, 'f3 is ahead');
  driver.setFrameDemand(false);
  // A goto that fails without a page of its own (the name does not resolve here: no entry) changes nothing ahead.
  await arm('nav-fail');
  await assert.rejects(driver.navigate('goto', 'https://typo.test/'), /NAV_FAILED/);
  assert.equal((await driver.navigate('reload'))?.canGoForward, true, 'still on f2 with f3 ahead');
});
